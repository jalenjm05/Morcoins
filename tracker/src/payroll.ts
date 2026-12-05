// Pay periods, early pulls, and what's left of each paycheck.
//
// The rule that keeps this accurate: taxes are withheld per PAYCHECK, on the
// whole pay period's gross, by the business's payroll. A shift doesn't have a
// final tax amount of its own. So an early pull is an advance against the
// paycheck, and the paycheck is settled once payroll confirms its real numbers:
//
//   left on payday = confirmed take-home pay − everything already pulled
//
// Before payroll confirms, take-home pay can only be estimated. Workers can
// pull a capped share of a deliberately cautious estimate, so the advances
// should never exceed the real paycheck. If they ever do (e.g. a large one-off
// deduction), the shortfall is recorded and shown, never silently taken.
//
// All amounts are integer millionths of a dollar (USDC precision); every
// amount a worker can receive is rounded DOWN to the cent.

import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { Accounts } from "./accounts.ts";
import type { Earnings, IncomingEarning } from "./earnings.ts";
import { formatUsd } from "./money.ts";

export type Frequency = "weekly" | "biweekly" | "semimonthly" | "monthly";
export const FREQUENCIES: Frequency[] = ["weekly", "biweekly", "semimonthly", "monthly"];

export interface PaySchedule {
  businessId: string;
  frequency: Frequency;
  /** First day of any one pay period (YYYY-MM-DD); sets the cycle for weekly/biweekly. */
  anchor: string;
  /** Days from the period's last day to payday (Sun–Sat weeks paid the next Friday: 6). */
  paydayLagDays: number;
  /** Share of estimated take-home pay a worker may pull early, in basis points (5000 = 50%). */
  accessBps: number;
  /** Assumed share of gross withheld (taxes + deductions) until a worker has confirmed paychecks, in basis points. */
  defaultWithholdingBps: number;
}

/** Workers can pull this share of their estimated take-home pay early; the rest arrives at once on payday. */
export const DEFAULT_ACCESS_BPS = 9000;
/** Share of gross assumed withheld (taxes + deductions) until a worker has confirmed paychecks. */
export const DEFAULT_WITHHOLDING_BPS = 3000;
/** Smallest early pull, to keep network fees and noise sensible. */
export const MIN_PULL = 1_000_000n;
const CENT = 10_000n;
const BPS = 10_000n;

export interface Period { start: string; end: string; payday: string }

/** A deduction the business takes from this worker's paycheck. */
export type DeductionItem = { name: string; perPaycheck: bigint } | { name: string; percentBps: number };

/**
 * Pay above a worker's usual paycheck (overtime, an extra shift) can be taxed
 * at a higher bracket. Until payroll confirms, that extra is assumed taxed at
 * least this much (22% federal + 7.65% Social Security/Medicare + room for state).
 */
export const EXTRA_PAY_TAX_BPS = 4000;

export interface PaycheckInput {
  worker: IncomingEarning["worker"];
  /** Any date inside the pay period (its end date is typical on a payroll register). */
  periodDate: string;
  gross: bigint;
  /** Taxes withheld. Optional, but with taxes and deductions separate, estimates get better. */
  taxes?: bigint | null;
  /** Other deductions (benefits, retirement, garnishments). */
  deductions?: bigint | null;
  net: bigint;
}

export interface Paycheck {
  workerId: string;
  workerName: string;
  period: Period;
  state: "open" | "awaiting_payroll" | "confirmed";
  shifts: number;
  /** Gross approved so far, from shifts that state it. */
  approvedGross: bigint;
  /** Shifts whose gross isn't known (sources that only gave take-home pay). */
  shiftsWithoutGross: number;
  /** Day by day: what each day's work comes to after taxes, at this worker's rate. */
  days: { date: string; hours: bigint | null; gross: bigint | null; takeHome: bigint }[];
  estimate: {
    /** Share of gross assumed taken out in total (taxes + deductions), the cross-check model. */
    withholdingBps: number;
    withholdingSource: "worker setting" | "recent paychecks" | "business default";
    /** Tax share of gross, when the business has told us taxes separately. */
    taxBps: number | null;
    /** Each deduction as it applies to this paycheck so far. */
    deductions: { name: string; kind: "per paycheck" | "percent"; amount: bigint }[];
    fixedDeductions: bigint;
    takeHome: bigint;
    accessBps: number;
    pullable: bigint;
    lines: string[];
  };
  pulled: bigint;
  /** What the worker can still pull right now. Zero unless the period is open. */
  available: bigint;
  confirmed: null | {
    gross: bigint; taxes: bigint | null; deductions: bigint | null; net: bigint;
    leftOnPayday: bigint; shortfall: bigint; warnings: string[]; confirmedAt: string;
  };
}

export type PaycheckOutcome =
  | { result: "confirmed" | "unchanged"; workerName: string; period: Period; leftOnPayday: bigint; shortfall: bigint; warnings: string[] }
  | { result: "rejected" | "conflict"; reason: string };

// ---- Calendar math on plain dates (no time zones involved) ----

const dayNum = (iso: string) => Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10)) / 86_400_000;
const isoOf = (n: number) => new Date(n * 86_400_000).toISOString().slice(0, 10);
const lastOfMonth = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate(); // m is 1-based
const validDate = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s) && isoOf(dayNum(s)) === s;

export function periodFor(s: Pick<PaySchedule, "frequency" | "anchor" | "paydayLagDays">, date: string): Period {
  if (!validDate(date)) throw new Error(`invalid date ${date}`);
  let start: number, end: number;
  const y = +date.slice(0, 4), m = +date.slice(5, 7), d = +date.slice(8, 10);
  switch (s.frequency) {
    case "weekly":
    case "biweekly": {
      const len = s.frequency === "weekly" ? 7 : 14;
      const k = Math.floor((dayNum(date) - dayNum(s.anchor)) / len);
      start = dayNum(s.anchor) + k * len;
      end = start + len - 1;
      break;
    }
    case "semimonthly":
      start = dayNum(`${date.slice(0, 8)}${d <= 15 ? "01" : "16"}`);
      end = d <= 15 ? dayNum(`${date.slice(0, 8)}15`) : dayNum(`${date.slice(0, 8)}${lastOfMonth(y, m)}`);
      break;
    case "monthly":
      start = dayNum(`${date.slice(0, 8)}01`);
      end = dayNum(`${date.slice(0, 8)}${lastOfMonth(y, m)}`);
      break;
  }
  return { start: isoOf(start), end: isoOf(end), payday: isoOf(end + s.paydayLagDays) };
}

// ---- Exact rounding ----

const floorCent = (v: bigint) => (v <= 0n ? 0n : (v / CENT) * CENT);
/** v × (bps / 10000), rounded down to the cent. */
const shareDown = (v: bigint, bps: bigint) => floorCent((v * bps) / BPS);
/** part / whole in basis points, rounded UP (so estimates err toward withholding more). */
const bpsUp = (part: bigint, whole: bigint) => (whole <= 0n ? 0n : (part * BPS + whole - 1n) / whole);
const pct = (bps: number | bigint) => `${(Number(bps) / 100).toFixed(2).replace(/\.?0+$/, "")}%`;
const isCents = (v: bigint) => v % CENT === 0n;
const ceilDiv = (a: bigint, b: bigint) => (a <= 0n ? 0n : (a + b - 1n) / b);
const ceilCent = (v: bigint) => (v <= 0n ? 0n : ((v + CENT - 1n) / CENT) * CENT);
/** (v / div) rounded half up to the cent; v and the result in millionths. */
const roundCentHalfUp = (v: bigint, div: bigint) => ((v * 2n + div * CENT) / (div * CENT * 2n)) * CENT;
const itemJson = (i: DeductionItem) => ("perPaycheck" in i ? { name: i.name, perPaycheck: i.perPaycheck.toString() } : { name: i.name, percentBps: i.percentBps });

const now = () => new Date().toISOString();
const today = () => now().slice(0, 10);

export class Payroll {
  readonly db: DatabaseSync;
  readonly accounts: Accounts;
  readonly earnings: Earnings;

  constructor(earnings: Earnings) {
    this.earnings = earnings;
    this.accounts = earnings.accounts;
    this.db = earnings.db;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS pay_schedules (
        business_id TEXT PRIMARY KEY REFERENCES businesses(id),
        frequency TEXT NOT NULL CHECK (frequency IN ('weekly', 'biweekly', 'semimonthly', 'monthly')),
        anchor TEXT NOT NULL,
        payday_lag_days INTEGER NOT NULL,
        access_bps INTEGER NOT NULL,
        default_withholding_bps INTEGER NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS worker_pay_settings (
        worker_id TEXT PRIMARY KEY REFERENCES users(id),
        withholding_bps INTEGER,
        fixed_deductions_raw TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS worker_deductions (
        worker_id TEXT NOT NULL REFERENCES users(id),
        name TEXT NOT NULL,
        per_paycheck_raw TEXT,
        percent_bps INTEGER,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (worker_id, name),
        CHECK ((per_paycheck_raw IS NULL) != (percent_bps IS NULL))
      );
      CREATE TABLE IF NOT EXISTS pulls (
        id TEXT PRIMARY KEY,
        worker_id TEXT NOT NULL REFERENCES users(id),
        amount_raw TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('requested', 'sending', 'paid', 'failed')),
        tx_hash TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS pull_allocations (
        pull_id TEXT NOT NULL REFERENCES pulls(id),
        worker_id TEXT NOT NULL REFERENCES users(id),
        period_start TEXT NOT NULL,
        amount_raw TEXT NOT NULL,
        PRIMARY KEY (pull_id, period_start)
      );
      CREATE TABLE IF NOT EXISTS paychecks (
        worker_id TEXT NOT NULL REFERENCES users(id),
        period_start TEXT NOT NULL,
        period_end TEXT NOT NULL,
        payday TEXT NOT NULL,
        gross_raw TEXT NOT NULL,
        taxes_raw TEXT,
        deductions_raw TEXT,
        net_raw TEXT NOT NULL,
        pulled_raw TEXT NOT NULL,
        left_raw TEXT NOT NULL,
        shortfall_raw TEXT NOT NULL,
        warnings TEXT NOT NULL,
        payout_status TEXT NOT NULL CHECK (payout_status IN ('due', 'sending', 'paid', 'nothing_due')),
        actor TEXT NOT NULL,
        confirmed_at TEXT NOT NULL,
        PRIMARY KEY (worker_id, period_start)
      );
      CREATE TABLE IF NOT EXISTS payroll_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        at TEXT NOT NULL,
        actor TEXT NOT NULL,
        worker_id TEXT,
        action TEXT NOT NULL,
        detail TEXT NOT NULL
      );
    `);
    const cols = (this.db.prepare("PRAGMA table_info(worker_pay_settings)").all() as any[]).map((c) => c.name);
    if (!cols.includes("tax_bps")) this.db.exec("ALTER TABLE worker_pay_settings ADD COLUMN tax_bps INTEGER");
    if (!cols.includes("usual_gross_raw")) this.db.exec("ALTER TABLE worker_pay_settings ADD COLUMN usual_gross_raw TEXT");
    earnings.periodLock = (workerId, workDate) => {
      const p = this.periodOf(workerId, workDate);
      if (!p) return null;
      return this.db.prepare("SELECT 1 FROM paychecks WHERE worker_id = ? AND period_start = ?").get(workerId, p.start)
        ? `the pay period ${p.start} to ${p.end} is closed: payroll already confirmed that paycheck. Contact Morcoin support to correct it.`
        : null;
    };
  }

  /**
   * Sets up a worker's taxes and deductions from a regular paycheck the
   * business already ran for them (e.g. their last one before Morcoin).
   * The paycheck must add up to the cent. If the deductions are itemized,
   * each item must add up to the deductions total too.
   *
   * From it Morcoin keeps: the tax share of gross, each deduction (a flat
   * amount per paycheck, or a percent of gross), the worker's usual paycheck
   * gross, and the overall take-home share as a cross-check.
   */
  setRateFromPaycheck(workerId: string, p: { gross: bigint; taxes?: bigint | null; deductions?: bigint | null; net: bigint; items?: DeductionItem[] }) {
    const u = this.accounts.user(workerId);
    if (!u || u.role !== "worker") throw new Error("not a worker");
    const { gross, net } = p;
    const taxes = p.taxes ?? null;
    const items = p.items ?? [];
    let deductions = p.deductions ?? null;
    for (const v of [gross, net, taxes, deductions]) {
      if (v !== null && (v < 0n || !isCents(v))) throw new PayrollError("Amounts must be whole cents and not negative.");
    }
    if (gross <= 0n) throw new PayrollError("Gross pay must be more than $0.");
    if (net > gross) throw new PayrollError(`Take-home pay ${formatUsd(net)} is more than gross ${formatUsd(gross)}.`);
    const names = new Set<string>();
    let itemTotal = 0n;
    for (const it of items) {
      const name = it.name.trim();
      if (!name || name.length > 80) throw new PayrollError("Every deduction needs a name.");
      if (names.has(name.toLowerCase())) throw new PayrollError(`"${name}" is listed twice.`);
      names.add(name.toLowerCase());
      if ("perPaycheck" in it) {
        if (it.perPaycheck < 0n || !isCents(it.perPaycheck)) throw new PayrollError(`${name}: amount must be whole cents.`);
        itemTotal += it.perPaycheck;
      } else {
        if (!Number.isInteger(it.percentBps) || it.percentBps <= 0 || it.percentBps > 10_000) throw new PayrollError(`${name}: percent must be more than 0 and at most 100.`);
        itemTotal += roundCentHalfUp((gross * BigInt(it.percentBps)) / 1n, BPS);
      }
    }
    if (items.length > 0) {
      if (deductions === null) deductions = itemTotal;
      else if (itemTotal !== deductions) throw new PayrollError(`The deductions listed add up to ${formatUsd(itemTotal)} on this paycheck, but the deductions total is ${formatUsd(deductions)}.`);
    }
    if (taxes !== null || deductions !== null) {
      const expect = gross - (taxes ?? 0n) - (deductions ?? 0n);
      if (expect !== net) throw new PayrollError(`That paycheck doesn't add up: gross ${formatUsd(gross)} − taxes ${formatUsd(taxes ?? 0n)} − deductions ${formatUsd(deductions ?? 0n)} = ${formatUsd(expect)}, not ${formatUsd(net)}.`);
    }
    if (taxes === null && deductions !== null) throw new PayrollError("With deductions listed, also give the taxes withheld.");
    const overall = Number(bpsUp(gross - net, gross));
    const taxBps = taxes === null ? null : Number(bpsUp(taxes, gross));
    // Deductions given as one total with no breakdown are treated as a flat amount per paycheck.
    const saved: DeductionItem[] = items.length > 0 ? items.map((i) => ({ ...i, name: i.name.trim() })) : deductions ? [{ name: "Deductions", perPaycheck: deductions }] : [];

    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare(`INSERT INTO worker_pay_settings (worker_id, withholding_bps, fixed_deductions_raw, tax_bps, usual_gross_raw, updated_at) VALUES (?, ?, NULL, ?, ?, ?)
        ON CONFLICT (worker_id) DO UPDATE SET withholding_bps = excluded.withholding_bps, fixed_deductions_raw = NULL, tax_bps = excluded.tax_bps,
        usual_gross_raw = excluded.usual_gross_raw, updated_at = excluded.updated_at`).run(workerId, overall, taxBps, gross.toString(), now());
      this.replaceDeductions(workerId, saved);
      this.log("settings", workerId, "rate from paycheck", { gross: gross.toString(), taxes: taxes?.toString() ?? null, deductions: deductions?.toString() ?? null, net: net.toString(), overallBps: overall, taxBps, items: saved.map(itemJson) });
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
    return { withholdingBps: overall, takeHomeBps: 10_000 - overall, taxBps, deductions: saved };
  }

  /** Replaces a worker's list of deductions, e.g. when a garnishment starts or benefits change. */
  setDeductions(workerId: string, items: DeductionItem[]) {
    const u = this.accounts.user(workerId);
    if (!u || u.role !== "worker") throw new Error("not a worker");
    const names = new Set<string>();
    for (const it of items) {
      const name = it.name.trim();
      if (!name || name.length > 80) throw new PayrollError("Every deduction needs a name.");
      if (names.has(name.toLowerCase())) throw new PayrollError(`"${name}" is listed twice.`);
      names.add(name.toLowerCase());
      if ("perPaycheck" in it ? it.perPaycheck < 0n || !isCents(it.perPaycheck) : !Number.isInteger(it.percentBps) || it.percentBps <= 0 || it.percentBps > 10_000) {
        throw new PayrollError(`${name}: amount must be whole cents, or a percent above 0 and at most 100.`);
      }
    }
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.replaceDeductions(workerId, items.map((i) => ({ ...i, name: i.name.trim() })));
      this.log("settings", workerId, "deductions", items.map(itemJson));
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  deductionsOf(workerId: string): DeductionItem[] {
    return (this.db.prepare("SELECT * FROM worker_deductions WHERE worker_id = ? ORDER BY name").all(workerId) as any[])
      .map((r) => (r.per_paycheck_raw !== null ? { name: r.name, perPaycheck: BigInt(r.per_paycheck_raw) } : { name: r.name, percentBps: r.percent_bps }));
  }

  private replaceDeductions(workerId: string, items: DeductionItem[]) {
    this.db.prepare("DELETE FROM worker_deductions WHERE worker_id = ?").run(workerId);
    for (const it of items) {
      this.db.prepare("INSERT INTO worker_deductions (worker_id, name, per_paycheck_raw, percent_bps, updated_at) VALUES (?, ?, ?, ?, ?)")
        .run(workerId, it.name, "perPaycheck" in it ? it.perPaycheck.toString() : null, "percentBps" in it ? it.percentBps : null, now());
    }
  }

  // ---- Settings ----

  setSchedule(s: PaySchedule) {
    if (!this.accounts.business(s.businessId)) throw new Error("unknown business");
    if (!FREQUENCIES.includes(s.frequency)) throw new Error(`frequency must be one of ${FREQUENCIES.join(", ")}`);
    if (!validDate(s.anchor)) throw new Error("anchor must be a date (YYYY-MM-DD) that starts a pay period");
    if (!Number.isInteger(s.paydayLagDays) || s.paydayLagDays < 0 || s.paydayLagDays > 31) throw new Error("payday must be 0 to 31 days after the period ends");
    if (!Number.isInteger(s.accessBps) || s.accessBps < 0 || s.accessBps > 10_000) throw new Error("access share must be 0% to 100%");
    if (!Number.isInteger(s.defaultWithholdingBps) || s.defaultWithholdingBps < 0 || s.defaultWithholdingBps > 10_000) throw new Error("default withholding must be 0% to 100%");
    const existing = this.schedule(s.businessId);
    if (existing && (existing.frequency !== s.frequency || existing.anchor !== s.anchor || existing.paydayLagDays !== s.paydayLagDays)) {
      const n = this.db.prepare(`SELECT COUNT(*) AS n FROM paychecks p JOIN users u ON u.id = p.worker_id WHERE u.business_id = ?`).get(s.businessId) as any;
      const open = this.db.prepare(`SELECT COUNT(*) AS n FROM pull_allocations a JOIN users u ON u.id = a.worker_id
        WHERE u.business_id = ? AND NOT EXISTS (SELECT 1 FROM paychecks p WHERE p.worker_id = a.worker_id AND p.period_start = a.period_start)`).get(s.businessId) as any;
      if (n.n > 0 || open.n > 0) throw new Error("this business already has pulls or confirmed paychecks on the current calendar; changing pay periods needs Morcoin support");
    }
    this.db.prepare(`INSERT INTO pay_schedules (business_id, frequency, anchor, payday_lag_days, access_bps, default_withholding_bps, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (business_id) DO UPDATE SET frequency = excluded.frequency, anchor = excluded.anchor,
      payday_lag_days = excluded.payday_lag_days, access_bps = excluded.access_bps, default_withholding_bps = excluded.default_withholding_bps, updated_at = excluded.updated_at`)
      .run(s.businessId, s.frequency, s.anchor, s.paydayLagDays, s.accessBps, s.defaultWithholdingBps, now());
    this.log("settings", null, "schedule", s);
  }

  schedule(businessId: string): PaySchedule | undefined {
    const r = this.db.prepare("SELECT * FROM pay_schedules WHERE business_id = ?").get(businessId) as any;
    return r && { businessId, frequency: r.frequency, anchor: r.anchor, paydayLagDays: r.payday_lag_days, accessBps: r.access_bps, defaultWithholdingBps: r.default_withholding_bps };
  }

  /** Per-worker overrides, e.g. 0% for a contractor, or a known benefits deduction per paycheck. */
  setWorkerSettings(workerId: string, s: { withholdingBps?: number | null; fixedDeductions?: bigint | null }) {
    const u = this.accounts.user(workerId);
    if (!u || u.role !== "worker") throw new Error("not a worker");
    if (s.withholdingBps != null && (!Number.isInteger(s.withholdingBps) || s.withholdingBps < 0 || s.withholdingBps > 10_000)) throw new Error("withholding must be 0% to 100%");
    if (s.fixedDeductions != null && (s.fixedDeductions < 0n || !isCents(s.fixedDeductions))) throw new Error("deductions must be whole cents");
    this.db.prepare(`INSERT INTO worker_pay_settings (worker_id, withholding_bps, fixed_deductions_raw, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT (worker_id) DO UPDATE SET withholding_bps = excluded.withholding_bps, fixed_deductions_raw = excluded.fixed_deductions_raw, updated_at = excluded.updated_at`)
      .run(workerId, s.withholdingBps ?? null, s.fixedDeductions?.toString() ?? null, now());
    this.log("settings", workerId, "worker settings", { withholdingBps: s.withholdingBps ?? null, fixedDeductions: s.fixedDeductions?.toString() ?? null });
  }

  private periodOf(workerId: string, date: string): Period | undefined {
    const u = this.accounts.user(workerId);
    const s = u?.businessId ? this.schedule(u.businessId) : undefined;
    return s && validDate(date) ? periodFor(s, date) : undefined;
  }

  // ---- The estimate ----

  /**
   * Everything Morcoin knows about what comes out of this worker's pay, always
   * taking the more cautious number when sources disagree:
   * - tax share: the HIGHEST of the business's setting and the last three
   *   confirmed paychecks (rounded up);
   * - deductions: the business's list, plus any deductions recent paychecks
   *   showed that the list doesn't explain;
   * - overall take-home share (cross-check): the HIGHEST withheld share among
   *   the setting and recent paychecks, else the business default.
   */
  private profileFor(workerId: string, sched: PaySchedule) {
    const set = this.db.prepare("SELECT * FROM worker_pay_settings WHERE worker_id = ?").get(workerId) as any;
    const items = this.deductionsOf(workerId);
    // Old-style single fixed amount, if set directly.
    if (set?.fixed_deductions_raw != null && BigInt(set.fixed_deductions_raw) > 0n) items.push({ name: "Deductions", perPaycheck: BigInt(set.fixed_deductions_raw) });
    const recent = this.db.prepare("SELECT gross_raw, taxes_raw, deductions_raw, net_raw FROM paychecks WHERE worker_id = ? ORDER BY period_start DESC LIMIT 3").all(workerId) as any[];
    let taxBps: bigint | null = set?.tax_bps != null ? BigInt(set.tax_bps) : null;
    let overall: bigint | null = set?.withholding_bps != null ? BigInt(set.withholding_bps) : null;
    let source: Paycheck["estimate"]["withholdingSource"] = overall !== null ? "worker setting" : "business default";
    let unexplained = 0n;
    for (const r of recent) {
      const gross = BigInt(r.gross_raw);
      if (gross <= 0n) continue;
      const o = bpsUp(gross - BigInt(r.net_raw), gross);
      if (overall === null || o > overall) { overall = o; source = "recent paychecks"; }
      if (r.taxes_raw !== null) {
        const t = bpsUp(BigInt(r.taxes_raw), gross);
        if (taxBps === null || t > taxBps) taxBps = t;
      }
      if (r.deductions_raw !== null) {
        const extra = BigInt(r.deductions_raw) - this.deductionTotal(items, gross).total;
        if (extra > unexplained) unexplained = extra;
      }
    }
    if (unexplained > 0n) items.push({ name: "Other deductions seen on recent paychecks", perPaycheck: unexplained });
    if (overall === null) overall = BigInt(sched.defaultWithholdingBps);
    if (overall > BPS) overall = BPS;
    if (taxBps !== null && taxBps > BPS) taxBps = BPS;
    const usualGross = set?.usual_gross_raw != null ? BigInt(set.usual_gross_raw) : null;
    return { overall, source, taxBps, items, usualGross };
  }

  /** Deductions on a paycheck of this gross. Percent items round UP to the cent (cautious). */
  private deductionTotal(items: DeductionItem[], gross: bigint) {
    const lines = items.map((it) => "perPaycheck" in it
      ? { name: it.name, kind: "per paycheck" as const, amount: it.perPaycheck }
      : { name: it.name, kind: "percent" as const, amount: ceilCent((gross * BigInt(it.percentBps)) / BPS + ((gross * BigInt(it.percentBps)) % BPS ? 1n : 0n)) });
    return { lines, total: lines.reduce((t, l) => t + l.amount, 0n) };
  }

  private pulledIn(workerId: string, periodStart: string): bigint {
    const rows = this.db.prepare(`SELECT a.amount_raw FROM pull_allocations a JOIN pulls p ON p.id = a.pull_id
      WHERE a.worker_id = ? AND a.period_start = ? AND p.status != 'failed'`).all(workerId, periodStart) as any[];
    return rows.reduce((t, r) => t + BigInt(r.amount_raw), 0n);
  }

  paycheck(workerId: string, periodDate: string, asOf = today()): Paycheck {
    const u = this.accounts.user(workerId);
    if (!u || u.role !== "worker" || !u.businessId) throw new Error("not a worker");
    const sched = this.schedule(u.businessId);
    if (!sched) throw new Error(`${this.accounts.business(u.businessId)?.name ?? "This business"} has no pay schedule yet`);
    const period = periodFor(sched, periodDate);
    const shifts = this.earnings.list({ workerId }).filter((e) => e.status !== "cancelled" && e.workDate >= period.start && e.workDate <= period.end);

    let netBasis = 0n, grossBasis = 0n, approvedGross = 0n, withoutGross = 0;
    for (const e of shifts) {
      if (e.basis === "net") netBasis += e.amount; else grossBasis += e.amount;
      if (e.gross !== null) approvedGross += e.gross; else withoutGross++;
    }
    const prof = this.profileFor(workerId, sched);
    const G = grossBasis;
    const lines: string[] = [];

    // Model A (itemized): gross − taxes − each deduction. Taxes and percent
    // deductions round UP; per-paycheck deductions come out in full right away.
    let modelA: bigint | null = null;
    const ded = this.deductionTotal(prof.items, G);
    if (prof.taxBps !== null) {
      let tax = ceilCent(ceilDiv(G * prof.taxBps, BPS));
      let extraTax = 0n;
      if (prof.usualGross !== null && G > prof.usualGross && EXTRA_PAY_TAX_BPS > Number(prof.taxBps)) {
        extraTax = ceilCent(ceilDiv((G - prof.usualGross) * (BigInt(EXTRA_PAY_TAX_BPS) - prof.taxBps), BPS));
      }
      modelA = netBasis + G - tax - extraTax - ded.total;
      if (G > 0n) lines.push(`${formatUsd(G)} gross`);
      if (G > 0n) lines.push(`− ${formatUsd(tax)} taxes (${pct(prof.taxBps)} of gross)`);
      if (extraTax > 0n) lines.push(`− ${formatUsd(extraTax)} extra tax assumed on ${formatUsd(G - prof.usualGross!)} above the usual ${formatUsd(prof.usualGross!)} paycheck (at least ${pct(EXTRA_PAY_TAX_BPS)})`);
      for (const l of ded.lines) if (l.amount > 0n) lines.push(`− ${formatUsd(l.amount)} ${l.name} (${l.kind === "per paycheck" ? "per paycheck, taken out in full up front" : "percent of gross"})`);
      if (netBasis > 0n) lines.push(`+ ${formatUsd(netBasis)} take-home pay as stated by the business`);
    }
    // Model B (cross-check): the highest overall take-home share seen.
    const modelB = netBasis + shareDown(G, BPS - prof.overall) - (prof.taxBps === null ? ded.total : 0n);
    let takeHome = modelA !== null && modelA < modelB ? modelA : modelB;
    if (modelA === null) {
      if (G > 0n) lines.push(`${formatUsd(G)} gross − ${pct(prof.overall)} taken out (${prof.source}) = ${formatUsd(shareDown(G, BPS - prof.overall))}`);
      if (netBasis > 0n) lines.push(`+ ${formatUsd(netBasis)} take-home pay as stated by the business`);
      for (const l of ded.lines) if (l.amount > 0n) lines.push(`− ${formatUsd(l.amount)} ${l.name} (${l.kind === "per paycheck" ? "per paycheck, taken out in full up front" : "percent of gross"})`);
    }
    if (takeHome < 0n) takeHome = 0n;
    takeHome = floorCent(takeHome);
    lines.push(modelA !== null && modelB < modelA
      ? `= ${formatUsd(takeHome)} estimated take-home pay (lower than the itemized ${formatUsd(floorCent(modelA))}, using the ${pct(BPS - prof.overall)} take-home share from ${prof.source})`
      : `= ${formatUsd(takeHome)} estimated take-home pay`);
    const access = BigInt(sched.accessBps);
    // A share of TAKE-HOME pay, not gross: taxes are never handed out early.
    const pullable = shareDown(takeHome, access);
    lines.push(`Can pull early: ${pct(access)} of ${formatUsd(takeHome)} = ${formatUsd(pullable)}; the rest arrives on payday`);

    // Day by day: each day's gross after taxes (per-paycheck deductions are shown once, above).
    const dayShare = prof.taxBps !== null ? prof.taxBps : prof.overall;
    const byDay = new Map<string, { hours: bigint | null; gross: bigint | null; takeHome: bigint }>();
    for (const e of shifts) {
      const d = byDay.get(e.workDate) ?? { hours: 0n, gross: 0n, takeHome: 0n };
      d.hours = d.hours === null || e.hours === null ? null : d.hours + e.hours;
      d.gross = d.gross === null || e.gross === null ? null : d.gross + e.gross;
      d.takeHome += e.basis === "net" ? e.amount : shareDown(e.amount, BPS - dayShare);
      byDay.set(e.workDate, d);
    }
    const days = [...byDay].sort(([a], [b]) => a.localeCompare(b)).map(([date, d]) => ({ date, ...d }));
    const w = { bps: prof.overall, source: prof.source, fixed: ded.lines.filter((l) => l.kind === "per paycheck").reduce((t, l) => t + l.amount, 0n) };

    const pc = this.db.prepare("SELECT * FROM paychecks WHERE worker_id = ? AND period_start = ?").get(workerId, period.start) as any;
    const pulled = this.pulledIn(workerId, period.start);
    const state: Paycheck["state"] = pc ? "confirmed" : asOf >= period.payday ? "awaiting_payroll" : "open";
    const available = state === "open" && pullable > pulled ? pullable - pulled : 0n;
    return {
      workerId, workerName: u.name, period, state, shifts: shifts.length, approvedGross, shiftsWithoutGross: withoutGross, days,
      estimate: { withholdingBps: Number(w.bps), withholdingSource: w.source, taxBps: prof.taxBps === null ? null : Number(prof.taxBps), deductions: ded.lines, fixedDeductions: w.fixed, takeHome, accessBps: sched.accessBps, pullable, lines },
      pulled, available,
      confirmed: pc ? {
        gross: BigInt(pc.gross_raw), taxes: pc.taxes_raw === null ? null : BigInt(pc.taxes_raw), deductions: pc.deductions_raw === null ? null : BigInt(pc.deductions_raw),
        net: BigInt(pc.net_raw), leftOnPayday: BigInt(pc.left_raw), shortfall: BigInt(pc.shortfall_raw), warnings: JSON.parse(pc.warnings), confirmedAt: pc.confirmed_at,
      } : null,
    };
  }

  /** Every pay period this worker has shifts or pulls in, newest first. */
  paychecks(workerId: string, asOf = today()): Paycheck[] {
    const u = this.accounts.user(workerId);
    const sched = u?.businessId ? this.schedule(u.businessId) : undefined;
    if (!sched) return [];
    const starts = new Set<string>();
    for (const e of this.earnings.list({ workerId })) if (e.status !== "cancelled") starts.add(periodFor(sched, e.workDate).start);
    for (const r of this.db.prepare("SELECT DISTINCT period_start FROM pull_allocations WHERE worker_id = ?").all(workerId) as any[]) starts.add(r.period_start);
    for (const r of this.db.prepare("SELECT period_start FROM paychecks WHERE worker_id = ?").all(workerId) as any[]) starts.add(r.period_start);
    return [...starts].sort().reverse().map((s) => this.paycheck(workerId, s, asOf));
  }

  /** Total a worker can pull right now, across open pay periods. */
  available(workerId: string, asOf = today()): bigint {
    return this.paychecks(workerId, asOf).reduce((t, p) => t + p.available, 0n);
  }

  // ---- Pulling early ----

  /**
   * Records a pull of `amount`, taken from the oldest open pay period first.
   * Checked and recorded in one transaction, so two requests at once can't
   * both spend the same pay.
   */
  requestPull(workerId: string, amount: bigint, asOf = today()): { pullId: string; allocations: { periodStart: string; amount: bigint }[] } {
    const u = this.accounts.user(workerId);
    if (!u || u.role !== "worker") throw new PayrollError("Only workers can cash out.");
    if (u.status !== "active") throw new PayrollError(`${this.accounts.business(u.businessId ?? "")?.name ?? "Your employer"} hasn't confirmed your account yet.`);
    if (!u.wallet) throw new PayrollError("Add your wallet address first, so we know where to send your money.");
    if (u.pendingWallet) throw new PayrollError(`Your new wallet becomes active on ${new Date(u.pendingWalletAt!).toUTCString()}. Cash-outs resume then, to the new wallet.`);
    if (amount < MIN_PULL) throw new PayrollError(`The smallest pull is ${formatUsd(MIN_PULL)}.`);
    if (!isCents(amount)) throw new PayrollError("Amounts must be whole cents.");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const open = this.paychecks(workerId, asOf).filter((p) => p.available > 0n).reverse();
      const total = open.reduce((t, p) => t + p.available, 0n);
      if (amount > total) throw new PayrollError(`You can pull up to ${formatUsd(total)} right now.`);
      const pullId = randomUUID();
      const t = now();
      this.db.prepare("INSERT INTO pulls (id, worker_id, amount_raw, status, created_at, updated_at) VALUES (?, ?, ?, 'requested', ?, ?)").run(pullId, workerId, amount.toString(), t, t);
      const allocations: { periodStart: string; amount: bigint }[] = [];
      let left = amount;
      for (const p of open) {
        if (left === 0n) break;
        const take = left < p.available ? left : p.available;
        this.db.prepare("INSERT INTO pull_allocations (pull_id, worker_id, period_start, amount_raw) VALUES (?, ?, ?, ?)").run(pullId, workerId, p.period.start, take.toString());
        allocations.push({ periodStart: p.period.start, amount: take });
        left -= take;
      }
      this.log(`worker:${workerId}`, workerId, "pull requested", { pullId, amount: amount.toString(), allocations: allocations.map((a) => ({ ...a, amount: a.amount.toString() })) });
      this.db.exec("COMMIT");
      return { pullId, allocations };
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  /** Moves a pull along as the payout happens. A failed pull frees its amount again. */
  setPullStatus(pullId: string, status: "sending" | "paid" | "failed", txHash?: string) {
    const r = this.db.prepare("SELECT * FROM pulls WHERE id = ?").get(pullId) as any;
    if (!r) throw new Error("unknown pull");
    const allowed: Record<string, string[]> = { requested: ["sending", "failed"], sending: ["paid", "failed"], paid: [], failed: [] };
    if (!allowed[r.status].includes(status)) throw new Error(`a ${r.status} pull can't become ${status}`);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("UPDATE pulls SET status = ?, tx_hash = COALESCE(?, tx_hash), updated_at = ? WHERE id = ?").run(status, txHash ?? null, now(), pullId);
      if (status === "failed") {
        // If payroll already settled a period this pull counted against, give the money back to that payday.
        for (const a of this.db.prepare("SELECT period_start FROM pull_allocations WHERE pull_id = ?").all(pullId) as any[]) {
          const pc = this.db.prepare("SELECT * FROM paychecks WHERE worker_id = ? AND period_start = ?").get(r.worker_id, a.period_start) as any;
          if (!pc || (pc.payout_status !== "due" && pc.payout_status !== "nothing_due")) continue;
          const pulled = this.pulledIn(r.worker_id, a.period_start);
          const left = BigInt(pc.net_raw) - pulled;
          this.db.prepare("UPDATE paychecks SET pulled_raw = ?, left_raw = ?, shortfall_raw = ?, payout_status = ? WHERE worker_id = ? AND period_start = ?")
            .run(pulled.toString(), (left > 0n ? left : 0n).toString(), (left < 0n ? -left : 0n).toString(), left > 0n ? "due" : "nothing_due", r.worker_id, a.period_start);
        }
      }
      this.log("payouts", r.worker_id, `pull ${status}`, { pullId, txHash: txHash ?? null });
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  pulls(workerId: string) {
    return (this.db.prepare("SELECT * FROM pulls WHERE worker_id = ? ORDER BY created_at DESC").all(workerId) as any[])
      .map((r) => ({ id: r.id, amount: BigInt(r.amount_raw), status: r.status as string, txHash: r.tx_hash as string | null, createdAt: r.created_at as string }));
  }

  // ---- Payroll confirms the real paycheck ----

  /**
   * Records the business's final paycheck numbers for one worker and pay
   * period, and works out what's left to send on payday. The numbers must add
   * up exactly: gross − taxes − deductions = take-home pay.
   */
  confirmPaycheck(businessId: string, source: string, input: PaycheckInput, actor: string): PaycheckOutcome {
    const reject = (reason: string): PaycheckOutcome => ({ result: "rejected", reason });
    const sched = this.schedule(businessId);
    if (!sched) return reject("set the business's pay schedule first");
    const { worker, problem } = this.earnings.resolveWorker(businessId, source, input.worker);
    if (!worker) return reject(problem!);
    if (!validDate(input.periodDate)) return reject("missing or invalid pay period date");
    const { gross, net } = input;
    const taxes = input.taxes ?? null, deductions = input.deductions ?? null;
    for (const [label, v] of [["gross", gross], ["take-home", net], ["taxes", taxes], ["deductions", deductions]] as const) {
      if (v === null) continue;
      if (v < 0n) return reject(`${label} pay can't be negative`);
      if (!isCents(v)) return reject(`${label} has fractions of a cent`);
    }
    if (net > gross) return reject(`take-home pay ${formatUsd(net)} is more than gross ${formatUsd(gross)}`);
    if (taxes !== null || deductions !== null) {
      const expect = gross - (taxes ?? 0n) - (deductions ?? 0n);
      if (expect !== net) {
        return reject(`the paycheck doesn't add up: gross ${formatUsd(gross)} − taxes ${formatUsd(taxes ?? 0n)} − deductions ${formatUsd(deductions ?? 0n)} = ${formatUsd(expect)}, but take-home pay says ${formatUsd(net)} (off by ${formatUsd(expect > net ? expect - net : net - expect)})`);
      }
    }
    const period = periodFor(sched, input.periodDate);

    this.db.exec("BEGIN IMMEDIATE");
    try {
      const existing = this.db.prepare("SELECT * FROM paychecks WHERE worker_id = ? AND period_start = ?").get(worker.id, period.start) as any;
      if (existing) {
        const same = existing.gross_raw === gross.toString() && existing.net_raw === net.toString()
          && existing.taxes_raw === (taxes?.toString() ?? null) && existing.deductions_raw === (deductions?.toString() ?? null);
        this.db.exec("COMMIT");
        if (same) return { result: "unchanged", workerName: worker.name, period, leftOnPayday: BigInt(existing.left_raw), shortfall: BigInt(existing.shortfall_raw), warnings: JSON.parse(existing.warnings) };
        return { result: "conflict", reason: `${worker.name}'s paycheck for ${period.start} to ${period.end} was already confirmed with different numbers. Contact Morcoin support to correct it.` };
      }

      const pc = this.paycheck(worker.id, period.start);
      const warnings: string[] = [];
      if (pc.shiftsWithoutGross === 0 && pc.shifts > 0 && pc.approvedGross !== gross) {
        const diff = gross - pc.approvedGross;
        warnings.push(`Payroll gross ${formatUsd(gross)} is ${formatUsd(diff < 0n ? -diff : diff)} ${diff > 0n ? "more" : "less"} than the ${formatUsd(pc.approvedGross)} of shifts approved in Morcoin (e.g. PTO, a bonus, or a missing shift).`);
      } else if (pc.shiftsWithoutGross > 0) {
        warnings.push(`${pc.shiftsWithoutGross} shift(s) in this period came without gross pay, so payroll's gross couldn't be compared to the approved shifts.`);
      }
      if (pc.shifts === 0) warnings.push("No approved shifts in Morcoin for this period.");
      if (taxes !== null && pc.estimate.taxBps !== null) {
        const expectTax = ceilCent(ceilDiv(gross * BigInt(pc.estimate.taxBps), BPS));
        if (taxes > expectTax) warnings.push(`Taxes were ${formatUsd(taxes - expectTax)} more than Morcoin's ${pct(pc.estimate.taxBps)} estimate; future estimates use the higher rate.`);
      }
      if (deductions !== null) {
        const onFile = this.profileFor(worker.id, sched).items;
        const expectDed = this.deductionTotal(onFile, gross).total;
        if (onFile.length > 0 && deductions > expectDed) warnings.push(`Deductions were ${formatUsd(deductions - expectDed)} more than the deductions on file (${formatUsd(expectDed)}); future estimates include the difference until the list is updated.`);
      }
      if (net < pc.estimate.takeHome) warnings.push(`Take-home pay ${formatUsd(net)} came in below Morcoin's estimate of ${formatUsd(pc.estimate.takeHome)}.`);

      const pulled = pc.pulled;
      const left = net - pulled;
      const leftOnPayday = left > 0n ? left : 0n;
      const shortfall = left < 0n ? -left : 0n;
      if (shortfall > 0n) {
        warnings.push(`${worker.name} pulled ${formatUsd(pulled)} early but the confirmed take-home pay is ${formatUsd(net)}: ${formatUsd(shortfall)} more than the paycheck. Nothing will be taken from future pay automatically; this needs to be resolved with the business.`);
      }
      this.db.prepare(`INSERT INTO paychecks (worker_id, period_start, period_end, payday, gross_raw, taxes_raw, deductions_raw, net_raw, pulled_raw, left_raw, shortfall_raw, warnings, payout_status, actor, confirmed_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        worker.id, period.start, period.end, period.payday, gross.toString(), taxes?.toString() ?? null, deductions?.toString() ?? null, net.toString(),
        pulled.toString(), leftOnPayday.toString(), shortfall.toString(), JSON.stringify(warnings), leftOnPayday > 0n ? "due" : "nothing_due", actor, now());
      this.log(actor, worker.id, "paycheck confirmed", { period, gross: gross.toString(), taxes: taxes?.toString() ?? null, deductions: deductions?.toString() ?? null, net: net.toString(), pulled: pulled.toString(), leftOnPayday: leftOnPayday.toString(), shortfall: shortfall.toString(), source });
      this.db.exec("COMMIT");
      return { result: "confirmed", workerName: worker.name, period, leftOnPayday, shortfall, warnings };
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  /** Paychecks with money left to send, whose payday has arrived. */
  dueOnPayday(asOf = today()) {
    return (this.db.prepare("SELECT p.*, u.name FROM paychecks p JOIN users u ON u.id = p.worker_id WHERE p.payout_status = 'due' AND p.payday <= ? ORDER BY p.payday").all(asOf) as any[])
      .map((r) => ({ workerId: r.worker_id, workerName: r.name, periodStart: r.period_start, payday: r.payday, amount: BigInt(r.left_raw) }));
  }

  /** Workers whose payday passed without confirmed payroll numbers: their remaining pay can't be worked out yet. */
  awaitingPayroll(businessId: string, asOf = today()) {
    return this.accounts.workersOf(businessId).flatMap((w) => this.paychecks(w.id, asOf).filter((p) => p.state === "awaiting_payroll"));
  }

  history(workerId?: string) {
    return ((workerId
      ? this.db.prepare("SELECT * FROM payroll_events WHERE worker_id = ? ORDER BY id").all(workerId)
      : this.db.prepare("SELECT * FROM payroll_events ORDER BY id").all()) as any[]).map((r) => ({ at: r.at, actor: r.actor, action: r.action, detail: JSON.parse(r.detail) }));
  }

  private log(actor: string, workerId: string | null, action: string, detail: unknown) {
    this.db.prepare("INSERT INTO payroll_events (at, actor, worker_id, action, detail) VALUES (?, ?, ?, ?, ?)").run(now(), actor, workerId, action, JSON.stringify(detail));
  }
}

/** A refusal whose message is safe to show the worker. */
export class PayrollError extends Error {}
