// Web server for the dashboard. It can show data and sign people in; it has no
// way to move money.
//
// Security model:
// - Sign-in is passkey-only (WebAuthn). Passkeys are attached to an account
//   only through a one-time invite link created by Morcoin staff.
// - Sessions are random tokens in an HttpOnly, SameSite=Strict cookie
//   (Secure when served over HTTPS); only a hash is stored.
// - Every data request is answered through the viewer's Scope (scope.ts).
// - State-changing requests must come from our own origin with a JSON body,
//   and the Host header must match, which blocks cross-site and DNS-rebinding requests.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from "@simplewebauthn/server";
import type { Config } from "./config.ts";
import type { Ledger } from "./db.ts";
import { AccountError, SESSION_HOURS, WALLET_CHANGE_HOURS, type Accounts, type User } from "./accounts.ts";
import { consoleMailer, type Mailer } from "./mailer.ts";
import { scopeFor } from "./scope.ts";
import { buildSummary, type SyncStatus } from "./summary.ts";
import { rows, toCsv } from "./report.ts";
import type { Earning, Earnings } from "./earnings.ts";
import { analyzeFile, ROLE_LABELS, type Mapping, type SheetReport } from "./sheet.ts";
import { CONNECTORS, translate } from "./connectors.ts";
import { formatHours, formatUsd, parseMoney } from "./money.ts";
import { Payroll, PayrollError, type DeductionItem, type Paycheck } from "./payroll.ts";

/** [{"name":"Health insurance","amount":"50.00"},{"name":"401(k)","percent":"5"}] -> items, or an error message. */
function parseDeductionItems(v: unknown): DeductionItem[] | string {
  if (!Array.isArray(v)) return 'deductions must be a list like [{"name":"Health insurance","amount":"50.00"},{"name":"401(k)","percent":"5"}]';
  const out: DeductionItem[] = [];
  for (const d of v) {
    const name = typeof d?.name === "string" ? d.name : "";
    if (d?.amount !== undefined) {
      const a = parseMoney(String(d.amount));
      if (a === null) return `${name || "deduction"}: can't read amount`;
      out.push({ name, perPaycheck: a });
    } else if (d?.percent !== undefined) {
      const m = /^(\d{1,3})(?:\.(\d{1,2}))?$/.exec(String(d.percent).trim());
      if (!m) return `${name || "deduction"}: percent must be a number like "5" or "2.5"`;
      out.push({ name, percentBps: Number(m[1]) * 100 + Number((m[2] ?? "").padEnd(2, "0")) });
    } else return `${name || "deduction"}: give "amount" (per paycheck) or "percent" (of gross)`;
  }
  return out;
}
import type { IncomingEarning } from "./earnings.ts";

const page = (name: string) => new URL(`./${name}`, import.meta.url);
// The package exports only its main entry, so find its folder from there.
const WEBAUTHN_JS = join(dirname(createRequire(import.meta.url).resolve("@simplewebauthn/browser")), "..", "dist", "bundle", "index.umd.min.js");
const COOKIE = "morcoin_session";
const FLOW_MINUTES = 5;
const MAX_BODY = 64 * 1024;
const MAX_UPLOAD = 12 * 1024 * 1024; // spreadsheets arrive base64-encoded in JSON
const MAX_API_BODY = 4 * 1024 * 1024;
const PREVIEW_MINUTES = 30;

const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Content-Security-Policy": "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};

export interface ServerOptions {
  cfg: Config;
  ledger: Ledger;
  accounts: Accounts;
  earnings: Earnings;
  status: SyncStatus;
  demo: boolean;
  host: string;
  port: number;
  /** Public URL people open, e.g. https://dash.morcoin.com. Passkeys are bound to its domain. */
  origin: string;
  /** Sends sign-up codes and wallet alerts. Defaults to printing them in the terminal. */
  mailer?: Mailer;
}

interface Preview { businessId: string; userId: string; label: string; items: IncomingEarning[]; payBasis: SheetReport["payBasis"]; expires: number }

const earningJson = (e: Earning) => ({
  id: e.id, worker: e.workerName, date: e.workDate, hours: e.hours === null ? null : formatHours(e.hours),
  amount: formatUsd(e.amount), basis: e.basis, gross: e.gross === null ? null : formatUsd(e.gross), status: e.status, source: e.source, approvedAt: e.approvedAt, updatedAt: e.updatedAt,
});

const m = (v: bigint | null) => (v === null ? null : formatUsd(v));
export const paycheckJson = (p: Paycheck) => ({
  period: p.period, state: p.state, shifts: p.shifts,
  days: p.days.map((d) => ({ date: d.date, hours: d.hours === null ? null : formatHours(d.hours), gross: m(d.gross), takeHome: m(d.takeHome) })), approvedGross: m(p.approvedGross), shiftsWithoutGross: p.shiftsWithoutGross,
  estimate: { ...p.estimate, deductions: p.estimate.deductions.map((d) => ({ ...d, amount: formatUsd(d.amount) })), fixedDeductions: m(p.estimate.fixedDeductions), takeHome: m(p.estimate.takeHome), pullable: m(p.estimate.pullable) },
  pulled: m(p.pulled), available: m(p.available),
  confirmed: p.confirmed && { ...p.confirmed, gross: m(p.confirmed.gross), taxes: m(p.confirmed.taxes), deductions: m(p.confirmed.deductions), net: m(p.confirmed.net), leftOnPayday: m(p.confirmed.leftOnPayday), shortfall: m(p.confirmed.shortfall) },
});

interface Flow { kind: "register" | "login" | "signup" | "stepup"; challenge: string; inviteToken?: string; signupId?: string; userId?: string; expires: number }

export function startServer(opts: ServerOptions): Promise<Server> {
  const { cfg, ledger, accounts, earnings, status, demo } = opts;
  const mailer = opts.mailer ?? consoleMailer;
  const previews = new Map<string, Preview>();
  const payroll = new Payroll(earnings);
  const apiCalls = new Map<string, number[]>();
  const origin = new URL(opts.origin);
  const rpID = origin.hostname;
  const secureCookie = origin.protocol === "https:";
  const flows = new Map<string, Flow>();
  const attempts = new Map<string, number[]>();

  const newFlow = (f: Omit<Flow, "expires">) => {
    const now = Date.now();
    for (const [k, v] of flows) if (v.expires < now) flows.delete(k);
    if (flows.size > 10_000) throw new HttpError(503, "Too many sign-ins in progress. Try again shortly.");
    const id = randomBytes(16).toString("base64url");
    flows.set(id, { ...f, expires: now + FLOW_MINUTES * 60_000 });
    return id;
  };
  /** Each challenge can be used once. */
  const takeFlow = (id: unknown, kind: Flow["kind"]) => {
    const f = typeof id === "string" ? flows.get(id) : undefined;
    if (typeof id === "string") flows.delete(id);
    if (!f || f.kind !== kind || f.expires < Date.now()) throw new HttpError(400, "This sign-in attempt expired. Please try again.");
    return f;
  };

  const rateLimited = (req: IncomingMessage) => {
    const ip = req.socket.remoteAddress ?? "?";
    const now = Date.now();
    const recent = (attempts.get(ip) ?? []).filter((t) => t > now - 5 * 60_000);
    recent.push(now);
    attempts.set(ip, recent);
    if (attempts.size > 50_000) attempts.clear();
    return recent.length > 30;
  };

  /** The business a manager or admin is acting for. Managers can only act for their own. */
  const businessFor = (u: User | undefined, requested: unknown) => {
    if (!u) throw new HttpError(401, "Please sign in.");
    if (u.role === "worker") throw new HttpError(403, "Only managers can import hours.");
    const id = u.role === "manager" ? u.businessId : typeof requested === "string" ? requested : "";
    const b = id ? accounts.business(id) : undefined;
    if (!b) throw new HttpError(400, u.role === "admin" ? "Choose a business." : "Your account isn't linked to a business.");
    return b;
  };

  /** Systems pushing approved shifts: API key in the Authorization header, no cookies. */
  async function handleApi(req: IncomingMessage, path: string) {
    const auth = String(req.headers.authorization ?? "");
    const key = auth.startsWith("Bearer ") ? auth.slice(7).trim() : undefined;
    const businessId = earnings.businessForApiKey(key);
    if (!businessId) throw new HttpError(401, "Missing or invalid API key. Send: Authorization: Bearer mk_...");
    const now = Date.now();
    const recent = (apiCalls.get(businessId) ?? []).filter((t) => t > now - 60_000);
    recent.push(now);
    apiCalls.set(businessId, recent);
    if (recent.length > 120) throw new HttpError(429, "Too many requests. Max 120 per minute.");
    if (!String(req.headers["content-type"]).startsWith("application/json")) throw new HttpError(415, "Expected JSON.");
    const body = await readJson(req, MAX_API_BODY);
    if (path === "/api/v1/worker-rates") {
      const list = Array.isArray(body.workers) ? body.workers : null;
      if (!list || list.length > 5000) throw new HttpError(400, 'Expected { "workers": [ ... ] } with at most 5,000 entries.');
      const money = (v: unknown) => (v === undefined || v === null ? null : parseMoney(String(v)));
      return {
        results: list.map((p: any, i: number) => {
          const w = p?.worker ?? {};
          const { worker, problem } = earnings.resolveWorker(businessId, "api", {
            email: typeof w.email === "string" ? w.email : undefined, externalId: typeof w.employeeId === "string" ? w.employeeId : undefined, name: typeof w.name === "string" ? w.name : undefined,
          });
          if (!worker) return { index: i, result: "rejected", reason: problem };
          const gross = money(p.gross), net = money(p.net);
          if (gross === null || net === null) return { index: i, result: "rejected", reason: 'needs "gross" and "net" from a recent paycheck' };
          let items: DeductionItem[] | undefined, dedTotal: bigint | null = null;
          if (Array.isArray(p.deductions)) {
            const parsed = parseDeductionItems(p.deductions);
            if (typeof parsed === "string") return { index: i, result: "rejected", reason: parsed };
            items = parsed;
          } else dedTotal = money(p.deductions);
          try {
            const r = payroll.setRateFromPaycheck(worker.id, { gross, net, taxes: money(p.taxes), deductions: dedTotal, items });
            return { index: i, result: "saved", worker: worker.name, takeHomePercent: r.takeHomeBps / 100 };
          } catch (e) {
            if (e instanceof PayrollError) return { index: i, result: "rejected", reason: e.message };
            throw e;
          }
        }),
      };
    }
    if (path === "/api/v1/deductions") {
      const list = Array.isArray(body.workers) ? body.workers : null;
      if (!list || list.length > 5000) throw new HttpError(400, 'Expected { "workers": [ { "worker": {...}, "deductions": [...] } ] }.');
      return {
        results: list.map((p: any, i: number) => {
          const w = p?.worker ?? {};
          const { worker, problem } = earnings.resolveWorker(businessId, "api", {
            email: typeof w.email === "string" ? w.email : undefined, externalId: typeof w.employeeId === "string" ? w.employeeId : undefined, name: typeof w.name === "string" ? w.name : undefined,
          });
          if (!worker) return { index: i, result: "rejected", reason: problem };
          const items = parseDeductionItems(p.deductions);
          if (typeof items === "string") return { index: i, result: "rejected", reason: items };
          try { payroll.setDeductions(worker.id, items); } catch (e) {
            if (e instanceof PayrollError) return { index: i, result: "rejected", reason: e.message };
            throw e;
          }
          return { index: i, result: "saved", worker: worker.name, deductions: items.length };
        }),
      };
    }
    if (path === "/api/v1/paychecks") {
      const list = Array.isArray(body.paychecks) ? body.paychecks : null;
      if (!list || list.length > 5000) throw new HttpError(400, 'Expected { "paychecks": [ ... ] } with at most 5,000 entries.');
      const money = (v: unknown) => (v === undefined || v === null ? null : parseMoney(String(v)));
      return {
        results: list.map((p: any, i: number) => {
          const gross = money(p?.gross), net = money(p?.net), taxes = money(p?.taxes), deductions = money(p?.deductions);
          if (gross === null || net === null) return { index: i, result: "rejected", reason: 'every paycheck needs "gross" and "net" as decimal strings' };
          if ((p.taxes != null && taxes === null) || (p.deductions != null && deductions === null)) return { index: i, result: "rejected", reason: "can't read taxes or deductions" };
          const w = p.worker ?? {};
          const r = payroll.confirmPaycheck(businessId, "api", {
            worker: { email: typeof w.email === "string" ? w.email : undefined, externalId: typeof w.employeeId === "string" ? w.employeeId : undefined, name: typeof w.name === "string" ? w.name : undefined },
            periodDate: String(p.periodEnd ?? p.periodDate ?? ""), gross, net, taxes, deductions,
          }, "api:paychecks");
          if ("reason" in r) return { index: i, ...r };
          return { index: i, result: r.result, worker: r.workerName, period: r.period, leftOnPayday: formatUsd(r.leftOnPayday), shortfall: formatUsd(r.shortfall), warnings: r.warnings };
        }),
      };
    }
    const id = path === "/api/v1/earnings" ? "morcoin" : path.slice("/api/v1/connectors/".length);
    let r;
    try { r = translate(id, body); } catch (e) { throw new HttpError(400, e instanceof Error ? e.message : "Bad request."); }
    const summary = earnings.ingest(businessId, id === "morcoin" ? "api" : id, r.items, `api:${id}`, `${id} API`);
    const { importId, outcomes, ...counts } = summary;
    return {
      importId, basis: r.basis, ...counts, skipped: r.skipped.length,
      results: [...r.skipped.map((x) => ({ id: x.ref, result: "rejected", reason: x.reason })), ...outcomes.map((o) => ({ id: o.ref, ...o, ref: undefined }))],
    };
  }

  /** The worker a manager (or admin) is acting on, checked to be in their business. */
  const workerFor = (u: User | undefined, workerId: unknown) => {
    const w = typeof workerId === "string" ? accounts.user(workerId) : undefined;
    if (!w || w.role !== "worker") throw new HttpError(404, "No such worker.");
    businessFor(u, w.businessId);
    if (u!.role === "manager" && w.businessId !== u!.businessId) throw new HttpError(404, "No such worker.");
    return w;
  };
  const teamJson = (businessId: string) => {
    const b = accounts.business(businessId)!;
    return {
      business: { id: b.id, name: b.name }, joinCode: b.joinCode, joinLink: `${origin.origin}/join/${b.joinCode}`,
      workers: accounts.workersOf(b.id).map((w) => ({
        id: w.id, name: w.name, email: w.email,
        state: w.disabled ? "disabled" : w.status === "pending" ? "waiting for approval" : accounts.passkeysOf(w.id).length === 0 ? "not signed up yet" : !w.wallet ? "no wallet yet" : w.pendingWallet ? "wallet changing" : "ready",
        wallet: w.wallet, pendingWallet: w.pendingWallet, pendingWalletAt: w.pendingWalletAt,
      })),
    };
  };
  const meJson = (u: User) => {
    const b = u.businessId ? accounts.business(u.businessId) : undefined;
    return {
      name: u.name, email: u.email, role: u.role, status: u.status, businessName: b?.name ?? null,
      wallet: u.wallet, pendingWallet: u.pendingWallet, pendingWalletAt: u.pendingWalletAt, walletChangeHours: WALLET_CHANGE_HOURS,
    };
  };
  const passkeyOptions = async (u: User) => {
    const options = await generateAuthenticationOptions({ rpID, userVerification: "required", allowCredentials: accounts.passkeysOf(u.id).map((p) => ({ id: p.id, transports: p.transports as any })) });
    return { flowId: newFlow({ kind: "stepup", challenge: options.challenge, userId: u.id }), options };
  };
  /** Re-checks the signed-in person's passkey (Face ID / fingerprint) before a sensitive change. */
  const stepUp = async (u: User, body: any) => {
    const flow = takeFlow(body.flowId, "stepup");
    const pk = typeof body.response?.id === "string" ? accounts.passkey(body.response.id) : undefined;
    if (flow.userId !== u.id || !pk || pk.userId !== u.id) throw new HttpError(401, "Please confirm with your passkey.");
    let v;
    try {
      v = await verifyAuthenticationResponse({
        response: body.response, expectedChallenge: flow.challenge, expectedOrigin: origin.origin, expectedRPID: rpID,
        credential: { id: pk.id, publicKey: pk.publicKey, counter: pk.counter, transports: pk.transports as any }, requireUserVerification: true,
      });
    } catch { throw new HttpError(401, "Please confirm with your passkey."); }
    if (!v.verified) throw new HttpError(401, "Please confirm with your passkey.");
    accounts.recordPasskeyUse(pk.id, v.authenticationInfo.newCounter);
  };
  const accountError = (e: unknown) => { if (e instanceof AccountError) throw new HttpError(400, e.message); throw e; };

  const sessionCookie = (token: string) =>
    `${COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_HOURS * 3600}${secureCookie ? "; Secure" : ""}`;
  const clearCookie = `${COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secureCookie ? "; Secure" : ""}`;

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const send = (code: number, type: string, body: string | Buffer, extra: Record<string, string> = {}) => {
      res.writeHead(code, { "Content-Type": type, ...SECURITY_HEADERS, ...extra });
      res.end(body);
    };
    const json = (code: number, body: unknown, extra: Record<string, string> = {}) => send(code, "application/json", JSON.stringify(body), extra);

    if (req.headers.host !== origin.host) {
      return send(421, "text/plain", `Open the dashboard at ${origin.origin}`);
    }
    const path = new URL(req.url ?? "/", origin).pathname;
    const token = parseCookies(req.headers.cookie)[COOKIE];
    const user = accounts.sessionUser(token);

    if ((req.method === "GET" || req.method === "HEAD") && /^\/join\/[A-Za-z0-9-]{4,20}$/.test(path)) {
      return send(200, "text/html; charset=utf-8", readFileSync(page("join.html"), "utf8"));
    }
    if (req.method === "GET" || req.method === "HEAD") {
      switch (path) {
        case "/join":
          return send(200, "text/html; charset=utf-8", readFileSync(page("join.html"), "utf8"));
        case "/api/me":
          if (!user) return json(401, { error: "Please sign in." });
          return json(200, meJson(user));
        case "/api/team": {
          const b = businessFor(user, new URL(req.url ?? "/", origin).searchParams.get("business") ?? undefined);
          return json(200, teamJson(b.id));
        }
        case "/login":
        case "/invite":
          return send(200, "text/html; charset=utf-8", readFileSync(page("auth.html"), "utf8"));
        case "/assets/webauthn.js":
          return send(200, "text/javascript; charset=utf-8", readFileSync(WEBAUTHN_JS), { "Cache-Control": "public, max-age=3600" });
        case "/import":
          if (!user) return send(302, "text/plain", "", { Location: "/login" });
          if (user.role === "worker") return send(302, "text/plain", "", { Location: "/" });
          return send(200, "text/html; charset=utf-8", readFileSync(page("import.html"), "utf8"));
        case "/api/earnings": {
          if (!user) return json(401, { error: "Please sign in." });
          if (user.role === "worker") {
            return json(200, { viewer: { role: "worker", name: user.name }, earnings: user.status === "active" ? earnings.list({ workerId: user.id }).slice(0, 500).map(earningJson) : [] });
          }
          const all = user.role === "admin" ? accounts.businesses() : accounts.businesses().filter((b) => b.id === user.businessId);
          const want = new URL(req.url ?? "/", origin).searchParams.get("business") ?? (user.role === "manager" ? user.businessId : all[0]?.id);
          const b = all.find((x) => x.id === want);
          return json(200, {
            viewer: { role: user.role, name: user.name },
            businesses: all.map((x) => ({ id: x.id, name: x.name })),
            business: b ? { id: b.id, name: b.name, workers: accounts.workersOf(b.id).map((w) => ({ name: w.name, email: w.email })) } : null,
            roles: ROLE_LABELS,
            connectors: CONNECTORS.map(({ id, name, status, howTo }) => ({ id, name, status, howTo })),
            imports: b ? earnings.imports(b.id).slice(0, 20) : [],
            earnings: b ? earnings.list({ businessId: b.id }).slice(0, 500).map(earningJson) : [],
          });
        }
        case "/api/paycheck": {
          if (!user) return json(401, { error: "Please sign in." });
          if (user.role === "worker") {
            if (user.status !== "active") return json(200, { scheduled: false, pending: true });
            if (!user.businessId || !payroll.schedule(user.businessId)) return json(200, { scheduled: false });
            return json(200, {
              scheduled: true, available: formatUsd(payroll.available(user.id)),
              paychecks: payroll.paychecks(user.id).slice(0, 12).map(paycheckJson),
              pulls: payroll.pulls(user.id).slice(0, 50).map((p) => ({ ...p, amount: formatUsd(p.amount) })),
            });
          }
          const b = user.role === "manager" ? accounts.business(user.businessId ?? "") : accounts.business(new URL(req.url ?? "/", origin).searchParams.get("business") ?? "");
          if (!b) return json(400, { error: "Choose a business." });
          const sched = payroll.schedule(b.id);
          return json(200, {
            business: { id: b.id, name: b.name }, schedule: sched ?? null,
            workers: sched ? accounts.workersOf(b.id).map((w) => ({ name: w.name, paychecks: payroll.paychecks(w.id).slice(0, 3).map(paycheckJson) })) : [],
          });
        }
        case "/":
          if (!user) return send(302, "text/plain", "", { Location: "/login" });
          return send(200, "text/html; charset=utf-8", readFileSync(page("dashboard.html"), "utf8"));
        case "/api/summary":
          if (!user) return json(401, { error: "Please sign in." });
          return json(200, buildSummary(cfg, ledger, status, demo, scopeFor(cfg, accounts, user)));
        case "/export.csv": {
          if (!user) return send(401, "text/plain", "Please sign in.");
          const s = scopeFor(cfg, accounts, user);
          const day = new Date().toISOString().slice(0, 10);
          return send(200, "text/csv; charset=utf-8", toCsv(rows(s.cfg, ledger, undefined, s.allows)), {
            "Content-Disposition": `attachment; filename="morcoin-${s.kind === "worker" ? "my-pay" : "transfers"}-${day}.csv"`,
          });
        }
        default:
          return send(404, "text/plain", "Not found");
      }
    }

    if (req.method !== "POST") return send(405, "text/plain", "Method not allowed", { Allow: "GET, POST" });
    if (path === "/api/v1/earnings" || path === "/api/v1/paychecks" || path === "/api/v1/worker-rates" || path === "/api/v1/deductions" || path.startsWith("/api/v1/connectors/")) return json(200, await handleApi(req, path));
    if (req.headers.origin !== origin.origin) return json(403, { error: "Request blocked: wrong origin." });
    if (!String(req.headers["content-type"]).startsWith("application/json")) return json(415, { error: "Expected JSON." });
    if (path.startsWith("/auth/") && rateLimited(req)) return json(429, { error: "Too many attempts. Wait a few minutes and try again." });
    const body = await readJson(req, path === "/api/import/preview" ? MAX_UPLOAD : MAX_BODY);

    switch (path) {
      case "/auth/invite": {
        const u = typeof body.token === "string" ? accounts.checkInvite(body.token) : undefined;
        if (!u) return json(400, { error: "This invite link is invalid, expired or already used. Ask for a new one." });
        return json(200, { name: u.name, email: u.email, role: u.role, businessName: u.businessId ? accounts.business(u.businessId)?.name ?? null : null });
      }
      case "/auth/register/options": {
        const u = typeof body.token === "string" ? accounts.checkInvite(body.token) : undefined;
        if (!u) return json(400, { error: "This invite link is invalid, expired or already used. Ask for a new one." });
        const options = await generateRegistrationOptions({
          rpName: "Morcoin",
          rpID,
          userName: u.email,
          userDisplayName: u.name,
          userID: new TextEncoder().encode(u.id),
          attestationType: "none",
          excludeCredentials: accounts.passkeysOf(u.id).map((p) => ({ id: p.id, transports: p.transports })),
          authenticatorSelection: { residentKey: "required", userVerification: "required" },
        });
        return json(200, { flowId: newFlow({ kind: "register", challenge: options.challenge, inviteToken: body.token }), options });
      }
      case "/auth/register/verify": {
        const flow = takeFlow(body.flowId, "register");
        let v;
        try {
          v = await verifyRegistrationResponse({
            response: body.response, expectedChallenge: flow.challenge, expectedOrigin: origin.origin, expectedRPID: rpID, requireUserVerification: true,
          });
        } catch { v = { verified: false as const }; }
        if (!v.verified) return json(400, { error: "We couldn't verify that passkey. Please try again." });
        const c = v.registrationInfo.credential;
        let u: User;
        try {
          u = accounts.redeemInvite(flow.inviteToken!, { id: c.id, publicKey: c.publicKey, counter: c.counter, transports: c.transports ?? [] });
        } catch (e) {
          return json(400, { error: "This invite link is invalid, expired or already used. Ask for a new one." });
        }
        return json(200, { ok: true }, { "Set-Cookie": sessionCookie(accounts.createSession(u.id)) });
      }
      case "/auth/login/options": {
        const options = await generateAuthenticationOptions({ rpID, userVerification: "required" });
        return json(200, { flowId: newFlow({ kind: "login", challenge: options.challenge }), options });
      }
      case "/auth/login/verify": {
        const flow = takeFlow(body.flowId, "login");
        const fail = () => json(401, { error: "Sign-in failed. If you haven't set up a passkey yet, use your invite link." });
        const pk = typeof body.response?.id === "string" ? accounts.passkey(body.response.id) : undefined;
        const owner = pk ? accounts.user(pk.userId) : undefined;
        if (!pk || !owner || owner.disabled) return fail();
        let v;
        try {
          v = await verifyAuthenticationResponse({
            response: body.response, expectedChallenge: flow.challenge, expectedOrigin: origin.origin, expectedRPID: rpID,
            credential: { id: pk.id, publicKey: pk.publicKey, counter: pk.counter, transports: pk.transports }, requireUserVerification: true,
          });
        } catch { return fail(); }
        if (!v.verified) return fail();
        accounts.recordPasskeyUse(pk.id, v.authenticationInfo.newCounter);
        return json(200, { ok: true }, { "Set-Cookie": sessionCookie(accounts.createSession(owner.id)) });
      }
      case "/api/import/preview": {
        const b = businessFor(user, body.businessId);
        if (typeof body.data !== "string" || typeof body.filename !== "string") return json(400, { error: "Choose a file to upload." });
        const filename = body.filename.slice(0, 200);
        const mapping: Mapping | undefined = body.mapping && typeof body.mapping === "object" ? Object.fromEntries(
          Object.entries(body.mapping).filter(([k, v]) => k in ROLE_LABELS && Number.isInteger(v) && (v as number) >= -1 && (v as number) < 200),
        ) as Mapping : undefined;
        const defaultDate = typeof body.defaultDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(body.defaultDate) ? body.defaultDate : undefined;
        const report = await analyzeFile(Buffer.from(body.data, "base64"), filename, { businessId: b.id, earnings, mapping, defaultDate });
        const now = Date.now();
        for (const [k, v] of previews) if (v.expires < now) previews.delete(k);
        let previewId: string | null = null;
        if (report.items.length > 0) {
          if (previews.size > 1000) throw new HttpError(503, "Too many imports in progress. Try again shortly.");
          previewId = randomBytes(16).toString("base64url");
          previews.set(previewId, { businessId: b.id, userId: user!.id, label: filename, items: report.items, payBasis: report.payBasis, expires: now + PREVIEW_MINUTES * 60_000 });
        }
        const { items, ...shown } = report;
        return json(200, { ...shown, previewId });
      }
      case "/api/import/commit": {
        const p = typeof body.previewId === "string" ? previews.get(body.previewId) : undefined;
        if (!p || p.userId !== user?.id || p.expires < Date.now()) return json(400, { error: "This preview expired. Upload the file again." });
        businessFor(user, p.businessId);
        previews.delete(body.previewId);
        const { importId, outcomes, ...counts } = earnings.ingest(p.businessId, "spreadsheet", p.items, user!.email, p.label);
        return json(200, { importId, ...counts, problems: outcomes.filter((o) => o.result === "rejected" || o.result === "conflict") });
      }
      case "/api/pull": {
        if (!user) return json(401, { error: "Please sign in." });
        if (user.role !== "worker") return json(403, { error: "Only workers can pull their own pay." });
        const amount = typeof body.amount === "string" ? parseMoney(body.amount) : null;
        if (amount === null) return json(400, { error: 'Send the amount as a string, e.g. "50.00".' });
        try {
          const r = payroll.requestPull(user.id, amount);
          return json(200, { pullId: r.pullId, amount: formatUsd(amount), available: formatUsd(payroll.available(user.id)) });
        } catch (e) {
          if (e instanceof PayrollError) return json(400, { error: e.message });
          throw e;
        }
      }
      case "/api/api-key": {
        const b = businessFor(user, body.businessId);
        const label = typeof body.label === "string" && body.label.trim() ? body.label.trim().slice(0, 80) : "API key";
        return json(200, { key: earnings.createApiKey(b.id, `${label} (created by ${user!.email})`) });
      }
      case "/auth/signup/start": {
        const joinCode = typeof body.joinCode === "string" ? body.joinCode : "";
        let r;
        try { r = accounts.startSignup(joinCode, String(body.name ?? ""), String(body.email ?? "")); } catch (e) { return accountError(e); }
        await mailer.send(String(body.email).trim().toLowerCase(), `Your Morcoin code: ${r.code}`,
          `Your code to join ${r.business.name} on Morcoin is ${r.code}.\nIt expires in 15 minutes. If you didn't ask for this, ignore this email.`);
        return json(200, { signupId: r.signupId, businessName: r.business.name });
      }
      case "/auth/signup/verify": {
        let v;
        try { v = accounts.verifySignup(String(body.signupId ?? ""), String(body.code ?? "")); } catch (e) { return accountError(e); }
        if (v.outcome === "existing") return json(409, { error: "You already have a Morcoin account. Sign in instead." });
        const options = await generateRegistrationOptions({
          rpName: "Morcoin", rpID, userName: v.email, userDisplayName: v.name,
          userID: new TextEncoder().encode(v.userId ?? randomBytes(16).toString("hex")),
          attestationType: "none", authenticatorSelection: { residentKey: "required", userVerification: "required" },
        });
        return json(200, { flowId: newFlow({ kind: "signup", challenge: options.challenge, signupId: String(body.signupId) }), options, onRoster: v.outcome === "claim" });
      }
      case "/auth/signup/finish": {
        const flow = takeFlow(body.flowId, "signup");
        let v;
        try {
          v = await verifyRegistrationResponse({ response: body.response, expectedChallenge: flow.challenge, expectedOrigin: origin.origin, expectedRPID: rpID, requireUserVerification: true });
        } catch { v = { verified: false as const }; }
        if (!v.verified) return json(400, { error: "We couldn't verify that passkey. Please try again." });
        const c = v.registrationInfo.credential;
        let u: User;
        try { u = accounts.finishSignup(flow.signupId!, { id: c.id, publicKey: c.publicKey, counter: c.counter, transports: c.transports ?? [] }); } catch (e) { return accountError(e); }
        return json(200, { ok: true, status: u.status }, { "Set-Cookie": sessionCookie(accounts.createSession(u.id)) });
      }
      case "/api/wallet/options": {
        if (!user) return json(401, { error: "Please sign in." });
        if (user.role !== "worker") return json(403, { error: "Only workers have a pay wallet." });
        return json(200, await passkeyOptions(user));
      }
      case "/api/wallet": {
        if (!user) return json(401, { error: "Please sign in." });
        if (user.role !== "worker") return json(403, { error: "Only workers have a pay wallet." });
        if (typeof body.wallet !== "string") return json(400, { error: "Enter your wallet address." });
        await stepUp(user, body);
        let r;
        try { r = accounts.setWallet(user.id, body.wallet); } catch (e) { return accountError(e); }
        if (r.effectiveAt) {
          await mailer.send(user.email, "Your Morcoin pay wallet is changing",
            `Your pay wallet will change to ${r.wallet} on ${new Date(r.effectiveAt).toUTCString()}.\nUntil then, pay keeps going to your current wallet and early cash-outs are paused.\nIf you didn't do this, sign in and cancel the change right away, then contact Morcoin support.`);
        }
        return json(200, meJson(accounts.user(user.id)!));
      }
      case "/api/wallet/cancel": {
        if (!user) return json(401, { error: "Please sign in." });
        accounts.cancelWalletChange(user.id);
        return json(200, meJson(accounts.user(user.id)!));
      }
      case "/api/team/add": {
        const b = businessFor(user, body.businessId);
        try {
          accounts.addUser({ email: String(body.email ?? ""), name: String(body.name ?? ""), role: "worker", businessId: b.id });
        } catch (e) { return json(400, { error: e instanceof Error ? e.message : "Couldn't add that person." }); }
        return json(200, teamJson(b.id));
      }
      case "/api/team/approve":
      case "/api/team/reject": {
        const w = workerFor(user, body.workerId);
        try {
          if (path.endsWith("approve")) accounts.approveWorker(w.id, user!.email); else accounts.rejectWorker(w.id, user!.email);
        } catch (e) { return accountError(e); }
        return json(200, teamJson(w.businessId!));
      }
      case "/api/team/join-code": {
        const b = businessFor(user, body.businessId);
        accounts.newJoinCode(b.id);
        return json(200, teamJson(b.id));
      }
      case "/auth/logout":
        if (token) accounts.endSession(token);
        return json(200, { ok: true }, { "Set-Cookie": clearCookie });
      default:
        return json(404, { error: "Not found" });
    }
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((e) => {
      const code = e instanceof HttpError ? e.status : 500;
      if (code === 500) console.error(e);
      if (!res.headersSent) {
        res.writeHead(code, { "Content-Type": "application/json", ...SECURITY_HEADERS });
        res.end(JSON.stringify({ error: code === 500 ? "Something went wrong. Check the tracker's terminal output." : e.message }));
      }
    });
  });
  return new Promise((resolve) => server.listen(opts.port, opts.host, () => resolve(server)));
}

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (header ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

async function readJson(req: IncomingMessage, limit = MAX_BODY): Promise<any> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw new HttpError(413, "Request too large.");
    chunks.push(c);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); } catch { throw new HttpError(400, "Invalid JSON."); }
}
