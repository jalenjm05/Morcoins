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
import { SESSION_HOURS, type Accounts, type User } from "./accounts.ts";
import { scopeFor } from "./scope.ts";
import { buildSummary, type SyncStatus } from "./summary.ts";
import { rows, toCsv } from "./report.ts";

const page = (name: string) => new URL(`./${name}`, import.meta.url);
// The package exports only its main entry, so find its folder from there.
const WEBAUTHN_JS = join(dirname(createRequire(import.meta.url).resolve("@simplewebauthn/browser")), "..", "dist", "bundle", "index.umd.min.js");
const COOKIE = "morcoin_session";
const FLOW_MINUTES = 5;
const MAX_BODY = 64 * 1024;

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
  status: SyncStatus;
  demo: boolean;
  host: string;
  port: number;
  /** Public URL people open, e.g. https://dash.morcoin.com. Passkeys are bound to its domain. */
  origin: string;
}

interface Flow { kind: "register" | "login"; challenge: string; inviteToken?: string; expires: number }

export function startServer(opts: ServerOptions): Promise<Server> {
  const { cfg, ledger, accounts, status, demo } = opts;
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

    if (req.method === "GET" || req.method === "HEAD") {
      switch (path) {
        case "/login":
        case "/invite":
          return send(200, "text/html; charset=utf-8", readFileSync(page("auth.html"), "utf8"));
        case "/assets/webauthn.js":
          return send(200, "text/javascript; charset=utf-8", readFileSync(WEBAUTHN_JS), { "Cache-Control": "public, max-age=3600" });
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
    if (req.headers.origin !== origin.origin) return json(403, { error: "Request blocked: wrong origin." });
    if (!String(req.headers["content-type"]).startsWith("application/json")) return json(415, { error: "Expected JSON." });
    if (path.startsWith("/auth/") && rateLimited(req)) return json(429, { error: "Too many attempts. Wait a few minutes and try again." });
    const body = await readJson(req);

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

async function readJson(req: IncomingMessage): Promise<any> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const c of req) {
    size += c.length;
    if (size > MAX_BODY) throw new HttpError(413, "Request too large.");
    chunks.push(c);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); } catch { throw new HttpError(400, "Invalid JSON."); }
}
