// Approved earnings: the shifts a business has approved and the exact amount
// to pay for each. Every source (spreadsheet upload, API push, connector)
// ends up here through `ingest`, with the same rules:
//
// - Amounts are stored exactly as the business sent them. Tax and wage math
//   is the business's responsibility; we never recalculate pay.
// - Each shift has a stable key (business + source + source's shift id), so
//   sending the same shift twice never creates a second payment.
// - A shift can be updated or cancelled only while it is still "available".
//   Once requested or paid it is locked; a conflicting update is reported,
//   not applied.
// - Every change is recorded in an audit trail with who made it.

import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { Accounts, User } from "./accounts.ts";
import { formatUsd } from "./money.ts";

export type EarningStatus = "available" | "requested" | "sending" | "paid" | "cancelled";

/** One approved shift as a source describes it. */
export interface IncomingEarning {
  /** The source's own id for this shift (or a stable fingerprint for spreadsheets). */
  sourceRef: string;
  worker: { email?: string; externalId?: string; name?: string };
  workDate: string; // YYYY-MM-DD
  hours?: bigint | null;
  rate?: bigint | null;
  /** Exact amount to send, in USDC millionths. */
  amount: bigint;
  /** "net": amount is the business's take-home figure for the shift. "gross": before taxes. Default net. */
  basis?: "net" | "gross";
  /** Gross pay for the shift, when the source states or implies it. */
  gross?: bigint | null;
  cancelled?: boolean;
  note?: string;
}

export interface Earning {
  id: string;
  businessId: string;
  workerId: string;
  workerName: string;
  source: string;
  sourceRef: string;
  workDate: string;
  hours: bigint | null;
  rate: bigint | null;
  amount: bigint;
  basis: "net" | "gross";
  gross: bigint | null;
  status: EarningStatus;
  approvedAt: string;
  updatedAt: string;
}

export type IngestOutcome =
  | { ref: string; result: "added" | "updated" | "unchanged" | "cancelled"; earningId: string }
  | { ref: string; result: "rejected" | "conflict"; reason: string };

export interface IngestSummary {
  importId: string;
  added: number; updated: number; unchanged: number; cancelled: number; rejected: number; conflicts: number;
  outcomes: IngestOutcome[];
}

/** Safety limit per shift. Larger amounts are refused until confirmed with the business. */
export const DEFAULT_MAX_SHIFT_PAY = 2_000n * 1_000_000n;

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const now = () => new Date().toISOString();

export class Earnings {
  readonly db: DatabaseSync;
  readonly accounts: Accounts;
  maxShiftPay = DEFAULT_MAX_SHIFT_PAY;
  /** Set by Payroll: returns a reason if this worker's pay period for that date is closed. */
  periodLock: (workerId: string, workDate: string) => string | null = () => null;

  constructor(accounts: Accounts) {
    this.accounts = accounts;
    this.db = accounts.db;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS imports (
        id TEXT PRIMARY KEY,
        business_id TEXT NOT NULL REFERENCES businesses(id),
        source TEXT NOT NULL,
        label TEXT NOT NULL,
        actor TEXT NOT NULL,
        created_at TEXT NOT NULL,
        summary TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS earnings (
        id TEXT PRIMARY KEY,
        business_id TEXT NOT NULL REFERENCES businesses(id),
        worker_id TEXT NOT NULL REFERENCES users(id),
        source TEXT NOT NULL,
        source_ref TEXT NOT NULL,
        work_date TEXT NOT NULL,
        hours_micro TEXT,
        rate_micro TEXT,
        amount_raw TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('available', 'requested', 'sending', 'paid', 'cancelled')),
        import_id TEXT REFERENCES imports(id),
        approved_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (business_id, source, source_ref)
      );
      CREATE INDEX IF NOT EXISTS earnings_worker ON earnings (worker_id, status);
      CREATE TABLE IF NOT EXISTS earning_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        earning_id TEXT NOT NULL REFERENCES earnings(id),
        at TEXT NOT NULL,
        actor TEXT NOT NULL,
        action TEXT NOT NULL,
        detail TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS worker_links (
        business_id TEXT NOT NULL REFERENCES businesses(id),
        source TEXT NOT NULL,
        external_id TEXT NOT NULL,
        worker_id TEXT NOT NULL REFERENCES users(id),
        PRIMARY KEY (business_id, source, external_id)
      );
      CREATE TABLE IF NOT EXISTS api_keys (
        id TEXT PRIMARY KEY,
        business_id TEXT NOT NULL REFERENCES businesses(id),
        key_hash TEXT NOT NULL UNIQUE,
        label TEXT NOT NULL,
        created_at TEXT NOT NULL,
        last_used_at TEXT,
        revoked_at TEXT
      );
    `);
    const cols = (this.db.prepare("PRAGMA table_info(earnings)").all() as any[]).map((c) => c.name);
    if (!cols.includes("basis")) this.db.exec("ALTER TABLE earnings ADD COLUMN basis TEXT NOT NULL DEFAULT 'net'");
    if (!cols.includes("gross_raw")) this.db.exec("ALTER TABLE earnings ADD COLUMN gross_raw TEXT");
  }

  // ---- Matching people in a source to Morcoin workers ----

  /** Links a person's id in an outside system (e.g. their Square team member id) to a worker. */
  linkWorker(businessId: string, source: string, externalId: string, workerId: string) {
    const w = this.accounts.user(workerId);
    if (!w || w.role !== "worker" || w.businessId !== businessId) throw new Error("that person isn't a worker at this business");
    this.db.prepare(`INSERT INTO worker_links (business_id, source, external_id, worker_id) VALUES (?, ?, ?, ?)
      ON CONFLICT (business_id, source, external_id) DO UPDATE SET worker_id = excluded.worker_id`).run(businessId, source, externalId, workerId);
  }

  /**
   * Finds the worker a row refers to, in order of reliability: linked
   * external id, then email, then an exact (case-insensitive) full name that
   * matches exactly one worker at this business. Never guesses beyond that.
   */
  resolveWorker(businessId: string, source: string, w: IncomingEarning["worker"]): { worker?: User; problem?: string } {
    const workers = this.accounts.workersOf(businessId).filter((u) => !u.disabled);
    if (w.externalId) {
      const r = this.db.prepare("SELECT worker_id FROM worker_links WHERE business_id = ? AND source = ? AND external_id = ?").get(businessId, source, w.externalId) as any;
      const u = r && workers.find((x) => x.id === r.worker_id);
      if (u) return { worker: u };
    }
    if (w.email) {
      const u = workers.find((x) => x.email === w.email!.trim().toLowerCase());
      if (u) return { worker: u };
      return { problem: `no worker with email ${w.email} at this business` };
    }
    if (w.name) {
      const key = w.name.trim().replace(/\s+/g, " ").toLowerCase();
      const matches = workers.filter((x) => x.name.toLowerCase() === key);
      if (matches.length === 1) return { worker: matches[0] };
      if (matches.length > 1) return { problem: `more than one worker is named "${w.name}"; add an email or employee id column` };
      return { problem: `"${w.name}" isn't a worker at this business yet` };
    }
    if (w.externalId) return { problem: `employee id "${w.externalId}" isn't linked to a worker yet` };
    return { problem: "no worker name, email or id" };
  }

  // ---- Ingest ----

  ingest(businessId: string, source: string, items: IncomingEarning[], actor: string, label: string): IngestSummary {
    if (!this.accounts.business(businessId)) throw new Error("unknown business");
    const importId = randomUUID();
    const s: IngestSummary = { importId, added: 0, updated: 0, unchanged: 0, cancelled: 0, rejected: 0, conflicts: 0, outcomes: [] };
    const seen = new Set<string>();
    const t = now();

    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("INSERT INTO imports (id, business_id, source, label, actor, created_at, summary) VALUES (?, ?, ?, ?, ?, ?, '{}')")
        .run(importId, businessId, source, label, actor, t);

      for (const it of items) {
        const reject = (reason: string) => { s.rejected++; s.outcomes.push({ ref: it.sourceRef, result: "rejected", reason }); };
        if (!it.sourceRef) { reject("missing shift id"); continue; }
        if (seen.has(it.sourceRef)) { reject("the same shift appears twice in this batch"); continue; }
        seen.add(it.sourceRef);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(it.workDate)) { reject("missing or invalid work date"); continue; }
        if (!it.cancelled) {
          if (it.amount <= 0n) { reject("amount to pay must be more than $0"); continue; }
          if (it.amount > this.maxShiftPay) { reject(`${formatUsd(it.amount)} is over the ${formatUsd(this.maxShiftPay)} per-shift safety limit; confirm with the business`); continue; }
          if (it.amount % 10_000n !== 0n) { reject("amount has fractions of a cent"); continue; }
          if (it.gross != null && (it.gross < 0n || it.gross % 10_000n !== 0n)) { reject("gross pay must be a whole number of cents"); continue; }
          if (it.gross != null && (it.basis ?? "net") === "net" && it.amount > it.gross) { reject("take-home pay is more than gross pay"); continue; }
        }
        const { worker, problem } = this.resolveWorker(businessId, source, it.worker);
        if (!worker) { reject(problem!); continue; }

        const existing = this.db.prepare("SELECT * FROM earnings WHERE business_id = ? AND source = ? AND source_ref = ?").get(businessId, source, it.sourceRef) as any;
        const fields = {
          worker_id: worker.id, work_date: it.workDate,
          hours_micro: it.hours?.toString() ?? null, rate_micro: it.rate?.toString() ?? null, amount_raw: it.amount.toString(),
          basis: it.basis ?? "net", gross_raw: it.basis === "gross" ? it.amount.toString() : it.gross?.toString() ?? null,
        };
        const lockNew = this.periodLock(worker.id, it.workDate);
        const lockOld = existing ? this.periodLock(existing.worker_id, existing.work_date) : null;

        if (lockNew || lockOld) {
          const same0 = existing && !it.cancelled && Object.entries(fields).every(([k, v]) => existing[k] === v);
          if (same0) { s.unchanged++; s.outcomes.push({ ref: it.sourceRef, result: "unchanged", earningId: existing.id }); continue; }
          s.conflicts++; s.outcomes.push({ ref: it.sourceRef, result: "conflict", reason: (lockOld ?? lockNew)! });
          continue;
        }
        if (!existing) {
          if (it.cancelled) { reject("can't cancel a shift we never received"); continue; }
          const id = randomUUID();
          this.db.prepare(`INSERT INTO earnings (id, business_id, worker_id, source, source_ref, work_date, hours_micro, rate_micro, amount_raw, status, import_id, approved_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'available', ?, ?, ?)`)
            .run(id, businessId, fields.worker_id, source, it.sourceRef, fields.work_date, fields.hours_micro, fields.rate_micro, fields.amount_raw, importId, t, t);
          this.db.prepare("UPDATE earnings SET basis = ?, gross_raw = ? WHERE id = ?").run(fields.basis, fields.gross_raw, id);
          this.event(id, actor, "approved", { ...fields, note: it.note ?? null, importId });
          s.added++; s.outcomes.push({ ref: it.sourceRef, result: "added", earningId: id });
          continue;
        }

        const same = !it.cancelled && existing.status !== "cancelled" && Object.entries(fields).every(([k, v]) => existing[k] === v);
        if (same) { s.unchanged++; s.outcomes.push({ ref: it.sourceRef, result: "unchanged", earningId: existing.id }); continue; }
        if (existing.status !== "available" && !(existing.status === "cancelled" && !it.cancelled)) {
          s.conflicts++;
          s.outcomes.push({ ref: it.sourceRef, result: "conflict", reason: `this shift is already ${existing.status}; the change was not applied. Contact Morcoin support if the amount was wrong.` });
          continue;
        }
        if (it.cancelled) {
          this.db.prepare("UPDATE earnings SET status = 'cancelled', updated_at = ?, import_id = ? WHERE id = ?").run(t, importId, existing.id);
          this.event(existing.id, actor, "cancelled", { importId });
          s.cancelled++; s.outcomes.push({ ref: it.sourceRef, result: "cancelled", earningId: existing.id });
          continue;
        }
        const before = { worker_id: existing.worker_id, work_date: existing.work_date, hours_micro: existing.hours_micro, rate_micro: existing.rate_micro, amount_raw: existing.amount_raw, basis: existing.basis, gross_raw: existing.gross_raw, status: existing.status };
        this.db.prepare("UPDATE earnings SET worker_id = ?, work_date = ?, hours_micro = ?, rate_micro = ?, amount_raw = ?, basis = ?, gross_raw = ?, status = 'available', updated_at = ?, import_id = ? WHERE id = ?")
          .run(fields.worker_id, fields.work_date, fields.hours_micro, fields.rate_micro, fields.amount_raw, fields.basis, fields.gross_raw, t, importId, existing.id);
        this.event(existing.id, actor, "changed", { before, after: fields, importId });
        s.updated++; s.outcomes.push({ ref: it.sourceRef, result: "updated", earningId: existing.id });
      }

      const { outcomes: _o, ...counts } = s;
      this.db.prepare("UPDATE imports SET summary = ? WHERE id = ?").run(JSON.stringify(counts), importId);
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
    return s;
  }

  private event(earningId: string, actor: string, action: string, detail: unknown) {
    this.db.prepare("INSERT INTO earning_events (earning_id, at, actor, action, detail) VALUES (?, ?, ?, ?, ?)").run(earningId, now(), actor, action, JSON.stringify(detail));
  }

  history(earningId: string): { at: string; actor: string; action: string; detail: any }[] {
    return (this.db.prepare("SELECT at, actor, action, detail FROM earning_events WHERE earning_id = ? ORDER BY id").all(earningId) as any[])
      .map((r) => ({ ...r, detail: JSON.parse(r.detail) }));
  }

  // ---- Reading ----

  list(filter: { businessId?: string; workerId?: string; status?: EarningStatus } = {}): Earning[] {
    const where: string[] = [];
    const args: string[] = [];
    if (filter.businessId) { where.push("e.business_id = ?"); args.push(filter.businessId); }
    if (filter.workerId) { where.push("e.worker_id = ?"); args.push(filter.workerId); }
    if (filter.status) { where.push("e.status = ?"); args.push(filter.status); }
    const rows = this.db.prepare(`SELECT e.*, u.name AS worker_name FROM earnings e JOIN users u ON u.id = e.worker_id
      ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY e.work_date DESC, e.approved_at DESC`).all(...args) as any[];
    return rows.map((r) => ({
      id: r.id, businessId: r.business_id, workerId: r.worker_id, workerName: r.worker_name, source: r.source, sourceRef: r.source_ref,
      workDate: r.work_date, hours: r.hours_micro === null ? null : BigInt(r.hours_micro), rate: r.rate_micro === null ? null : BigInt(r.rate_micro),
      amount: BigInt(r.amount_raw), basis: r.basis, gross: r.gross_raw === null ? null : BigInt(r.gross_raw), status: r.status, approvedAt: r.approved_at, updatedAt: r.updated_at,
    }));
  }

  imports(businessId?: string): { id: string; businessId: string; source: string; label: string; actor: string; createdAt: string; summary: any }[] {
    const rows = (businessId
      ? this.db.prepare("SELECT * FROM imports WHERE business_id = ? ORDER BY created_at DESC LIMIT 50").all(businessId)
      : this.db.prepare("SELECT * FROM imports ORDER BY created_at DESC LIMIT 50").all()) as any[];
    return rows.map((r) => ({ id: r.id, businessId: r.business_id, source: r.source, label: r.label, actor: r.actor, createdAt: r.created_at, summary: JSON.parse(r.summary) }));
  }

  // ---- API keys for systems that push approved shifts to us ----

  /** Returns the secret key. Show it once; only its hash is kept. */
  createApiKey(businessId: string, label: string): string {
    if (!this.accounts.business(businessId)) throw new Error("unknown business");
    const key = "mk_" + randomBytes(32).toString("base64url");
    this.db.prepare("INSERT INTO api_keys (id, business_id, key_hash, label, created_at) VALUES (?, ?, ?, ?, ?)").run(randomUUID(), businessId, sha256(key), label, now());
    return key;
  }

  /** The business an API key belongs to, if the key is valid and not revoked. */
  businessForApiKey(key: string | undefined): string | undefined {
    if (!key || !key.startsWith("mk_")) return undefined;
    const r = this.db.prepare("SELECT id, business_id FROM api_keys WHERE key_hash = ? AND revoked_at IS NULL").get(sha256(key)) as any;
    if (!r) return undefined;
    this.db.prepare("UPDATE api_keys SET last_used_at = ? WHERE id = ?").run(now(), r.id);
    return r.business_id;
  }

  revokeApiKeys(businessId: string): number {
    return Number(this.db.prepare("UPDATE api_keys SET revoked_at = ? WHERE business_id = ? AND revoked_at IS NULL").run(now(), businessId).changes);
  }
}
