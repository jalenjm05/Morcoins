import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer as netServer } from "node:net";
import { request } from "node:http";
import { parseConfig, type Address } from "../src/config.ts";
import { Ledger } from "../src/db.ts";
import { Tracker } from "../src/tracker.ts";
import { Accounts } from "../src/accounts.ts";
import { Earnings } from "../src/earnings.ts";
import { scopeFor } from "../src/scope.ts";
import { buildSummary } from "../src/summary.ts";
import { newStatus } from "../src/live.ts";
import { startServer } from "../src/server.ts";
import { NETWORKS } from "../src/networks.ts";
import { SimulatedChain } from "../src/simulated-chain.ts";

const USDC = NETWORKS["base-sepolia"].usdc;
const A = (n: number) => `0x${n.toString(16).padStart(2, "0").repeat(20)}` as Address;
const BEAN = A(0x11), GYM = A(0x22), BEAN_FUND = A(0x33), GYM_FUND = A(0x44);
const MAYA = A(0x55), LUIS = A(0x66), DEVON = A(0x77), STRANGER = A(0x99);
const usdc = (n: number) => BigInt(Math.round(n * 1e6));
const tmp = () => mkdtempSync(join(tmpdir(), "morcoin-acct-"));

/** Two businesses, three workers, a month of pay, and accounts for everyone. */
async function world() {
  const dir = tmp();
  const cfg = parseConfig({
    network: "base-sepolia", startBlock: 1, confirmations: 2,
    dbPath: join(dir, "l.db"), accountsDbPath: join(dir, "a.db"),
    wallets: [{ name: "Bean payout", kind: "payout", address: BEAN }, { name: "Gym payout", kind: "payout", address: GYM }],
    contacts: [{ name: "Bean funding", kind: "funding", address: BEAN_FUND }, { name: "Gym funding", kind: "funding", address: GYM_FUND }],
  }, {});
  const chain = new SimulatedChain();
  chain.fund(USDC, BEAN_FUND, usdc(10_000)); chain.fund(USDC, GYM_FUND, usdc(10_000));
  chain.transfer(USDC, BEAN_FUND, BEAN, usdc(1_000), { block: 2 });
  chain.transfer(USDC, GYM_FUND, GYM, usdc(1_000), { block: 2 });
  chain.transfer(USDC, BEAN, MAYA, usdc(165), { block: 3 });
  chain.transfer(USDC, BEAN, LUIS, usdc(97.5), { block: 4 });
  chain.transfer(USDC, GYM, DEVON, usdc(144), { block: 5 });
  chain.transfer(USDC, GYM, MAYA, usdc(80), { block: 6 });       // Maya also works at the gym
  chain.transfer(USDC, STRANGER, BEAN, usdc(5), { block: 7 });
  chain.height = 20n;
  const ledger = new Ledger(cfg.dbPath);
  await new Tracker(cfg, chain, ledger).syncOnce();

  const accounts = new Accounts(cfg.accountsDbPath);
  const bean = accounts.addBusiness("Bean There Coffee", BEAN);
  const gym = accounts.addBusiness("Northside Fitness", GYM);
  const people = {
    admin: accounts.addUser({ email: "admin@morcoin.example", name: "Admin", role: "admin" }),
    rosa: accounts.addUser({ email: "rosa@bean.example", name: "Rosa Diaz", role: "manager", businessId: bean.id }),
    sam: accounts.addUser({ email: "sam@gym.example", name: "Sam Okafor", role: "manager", businessId: gym.id }),
    maya: accounts.addUser({ email: "maya@example.com", name: "Maya Johnson", role: "worker", businessId: bean.id, wallet: MAYA }),
    luis: accounts.addUser({ email: "luis@example.com", name: "Luis Ortega", role: "worker", businessId: bean.id, wallet: LUIS }),
    devon: accounts.addUser({ email: "devon@example.com", name: "Devon Carter", role: "worker", businessId: gym.id, wallet: DEVON }),
  };
  return { cfg, ledger, accounts, people, bean, gym };
}

const pk = (id: string) => ({ id, publicKey: new Uint8Array([1, 2, 3]), counter: 0, transports: ["internal"] });

test("accounts: an invite works exactly once", async () => {
  const { accounts, people } = await world();
  const t = accounts.createInvite(people.maya.id);
  assert.equal(accounts.checkInvite(t)?.email, "maya@example.com");
  accounts.redeemInvite(t, pk("cred-1"));
  assert.equal(accounts.checkInvite(t), undefined);
  assert.throws(() => accounts.redeemInvite(t, pk("cred-2")), /already used/);
  assert.equal(accounts.passkeysOf(people.maya.id).length, 1);
  assert.equal(accounts.checkInvite("not-a-real-token"), undefined);
});

test("accounts: expired invites and sessions are refused", async () => {
  const { accounts, people } = await world();
  const t = accounts.createInvite(people.maya.id);
  const s = accounts.createSession(people.maya.id);
  accounts.db.exec("UPDATE invites SET expires_at = '2000-01-01T00:00:00.000Z'");
  accounts.db.exec("UPDATE sessions SET expires_at = '2000-01-01T00:00:00.000Z'");
  assert.equal(accounts.checkInvite(t), undefined);
  assert.equal(accounts.sessionUser(s), undefined);
});

test("accounts: secrets are stored only as hashes", async () => {
  const { accounts, people } = await world();
  const t = accounts.createInvite(people.maya.id);
  const s = accounts.createSession(people.maya.id);
  const dump = JSON.stringify([...accounts.db.prepare("SELECT * FROM invites").all(), ...accounts.db.prepare("SELECT * FROM sessions").all()]);
  assert.ok(!dump.includes(t) && !dump.includes(s));
});

test("accounts: disabling someone ends their sessions and voids invites", async () => {
  const { accounts, people } = await world();
  const s = accounts.createSession(people.luis.id);
  const t = accounts.createInvite(people.luis.id);
  accounts.disableUser(people.luis.id);
  assert.equal(accounts.sessionUser(s), undefined);
  assert.equal(accounts.checkInvite(t), undefined);
  assert.throws(() => accounts.createInvite(people.luis.id), /disabled/);
});

test("accounts: rejects inconsistent people", async () => {
  const { accounts, bean } = await world();
  // Workers can exist before they've added a wallet (they add it after signing up).
  assert.equal(accounts.addUser({ email: "nowallet@y.com", name: "No Wallet", role: "worker", businessId: bean.id }).wallet, null);
  assert.throws(() => accounts.addUser({ email: "x@y.com", name: "X", role: "manager" }), /business/);
  assert.throws(() => accounts.addUser({ email: "x@y.com", name: "X", role: "admin", businessId: bean.id }), /don't belong/);
  assert.throws(() => accounts.addUser({ email: "x@y.com", name: "X", role: "worker", businessId: bean.id, wallet: GYM }), /payout wallet/);
  assert.throws(() => accounts.addUser({ email: "MAYA@example.com", name: "Dup", role: "manager", businessId: bean.id }), /already has an account/);
  assert.throws(() => accounts.addUser({ email: "not-an-email", name: "X", role: "admin" }), /valid email/);
  assert.throws(() => accounts.addBusiness("Copy", BEAN), /already belongs/);
});

test("scope: a worker sees only their own pay from their own employer", async () => {
  const { cfg, ledger, accounts, people } = await world();
  const s = buildSummary(cfg, ledger, newStatus(true), false, scopeFor(cfg, accounts, people.maya));
  assert.deepEqual(s.transfers.map((r) => [r.direction, r.counterparty, r.amountUsdc]), [["incoming", "Bean There Coffee", "165"]]);
  assert.equal(s.wallets.length, 0);
  assert.equal(s.attention.length, 0);
  assert.equal(s.totalBalanceRaw, "0");
  assert.ok(s.transfers.every((r) => r.gasFeeEth === ""));
  const text = JSON.stringify(s);
  for (const secret of [LUIS, DEVON, GYM, BEAN_FUND, "Luis", "Devon", "97.5", "80"]) assert.ok(!text.includes(secret), `worker view leaked ${secret}`);
});

test("scope: a manager sees only their own business", async () => {
  const { cfg, ledger, accounts, people } = await world();
  const s = buildSummary(cfg, ledger, newStatus(true), false, scopeFor(cfg, accounts, people.rosa));
  assert.deepEqual(s.wallets.map((w) => [w.name, w.balance, w.matchesChain]), [["Payout wallet", "742.5", true]]);
  assert.deepEqual(s.transfers.map((r) => r.counterparty).sort(), ["Bean funding", "Luis Ortega", "Maya Johnson", "UNKNOWN"]);
  assert.equal(s.attention.length, 1);
  const text = JSON.stringify(s);
  for (const secret of [GYM, DEVON, "Devon", "Northside", "144"]) assert.ok(!text.includes(secret), `manager view leaked ${secret}`);
});

test("scope: Morcoin admins see every business", async () => {
  const { cfg, ledger, accounts, people } = await world();
  const s = buildSummary(cfg, ledger, newStatus(true), false, scopeFor(cfg, accounts, people.admin));
  assert.equal(s.transfers.length, 7);
  assert.equal(s.wallets.length, 2);
  // Workers known only from accounts still get their names.
  assert.ok(s.transfers.some((r) => r.counterparty === "Devon Carter"));
});

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = netServer().listen(0, "127.0.0.1", () => { const p = (s.address() as any).port; s.close(() => resolve(p)); });
  });
}

test("server: everything requires sign-in, and each person gets their own scope", async () => {
  const { cfg, ledger, accounts, people } = await world();
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const server = await startServer({ cfg, ledger, accounts, earnings: new Earnings(accounts), status: newStatus(true), demo: false, host: "127.0.0.1", port, origin });
  const as = (userId?: string) => ({ headers: (userId ? { cookie: `morcoin_session=${accounts.createSession(userId)}` } : {}) as Record<string, string>, redirect: "manual" as const });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(origin + path, { method: "POST", headers: { "content-type": "application/json", origin, ...headers }, body: JSON.stringify(body) });
  try {
    // Signed out.
    const home = await fetch(origin + "/", as());
    assert.equal(home.status, 302);
    assert.equal(home.headers.get("location"), "/login");
    assert.equal((await fetch(origin + "/api/summary", as())).status, 401);
    assert.equal((await fetch(origin + "/export.csv", as())).status, 401);
    assert.equal((await fetch(origin + "/login")).status, 200);
    assert.equal((await fetch(origin + "/assets/webauthn.js")).status, 200);
    assert.equal((await fetch(origin + "/api/summary", { headers: { cookie: "morcoin_session=forged" } })).status, 401);

    // Signed in: each person's own scope.
    const maya = await (await fetch(origin + "/api/summary", as(people.maya.id))).json();
    assert.equal(maya.viewer.scope, "worker");
    assert.equal(maya.transfers.length, 1);
    const rosa = await (await fetch(origin + "/api/summary", as(people.rosa.id))).json();
    assert.equal(rosa.viewer.businessName, "Bean There Coffee");
    assert.equal(rosa.transfers.length, 4);
    const csv = await (await fetch(origin + "/export.csv", as(people.devon.id))).text();
    assert.equal(csv.trim().split("\n").length, 2);
    assert.ok(!csv.includes("Maya"));

    // Cross-site and malformed requests.
    assert.equal((await post("/auth/login/options", {}, { origin: "https://evil.example" })).status, 403);
    assert.equal((await fetch(origin + "/auth/login/options", { method: "POST", headers: { origin }, body: "x=1" })).status, 415);
    // DNS rebinding: a request whose Host isn't ours is refused (fetch can't set Host, so use http directly).
    const rebound = await new Promise<number>((resolve, reject) =>
      request({ host: "127.0.0.1", port, path: "/api/summary", headers: { host: "evil.example" } }, (r) => { r.resume(); resolve(r.statusCode!); }).on("error", reject).end());
    assert.equal(rebound, 421);
    assert.equal((await post("/auth/invite", { token: "bogus" })).status, 400);
    assert.equal((await post("/auth/login/verify", { flowId: "nope", response: {} })).status, 400);
    const opts = await (await post("/auth/login/options", {})).json();
    assert.equal(opts.options.userVerification, "required");
    assert.equal(opts.options.rpId, "127.0.0.1");
    assert.equal((await post("/auth/login/verify", { flowId: opts.flowId, response: { id: "unknown" } })).status, 401);
    assert.equal((await post("/auth/login/verify", { flowId: opts.flowId, response: { id: "unknown" } })).status, 400, "challenge is single-use");

    // Sign out ends the session server-side.
    const token = accounts.createSession(people.sam.id);
    const out = await post("/auth/logout", {}, { cookie: `morcoin_session=${token}` });
    assert.match(out.headers.get("set-cookie")!, /Max-Age=0/);
    assert.equal(accounts.sessionUser(token), undefined);
  } finally {
    server.close();
  }
});

test("server: repeated sign-in attempts are rate-limited", async () => {
  const { cfg, ledger, accounts } = await world();
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const server = await startServer({ cfg, ledger, accounts, earnings: new Earnings(accounts), status: newStatus(true), demo: false, host: "127.0.0.1", port, origin });
  try {
    let last = 0;
    for (let i = 0; i < 32; i++) {
      last = (await fetch(origin + "/auth/invite", { method: "POST", headers: { "content-type": "application/json", origin }, body: '{"token":"x"}' })).status;
    }
    assert.equal(last, 429);
  } finally {
    server.close();
  }
});

test("server: managers import spreadsheets for their own business only", async () => {
  const { cfg, ledger, accounts, people } = await world();
  const earnings = new Earnings(accounts);
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const server = await startServer({ cfg, ledger, accounts, earnings, status: newStatus(true), demo: false, host: "127.0.0.1", port, origin });
  const cookie = (u: { id: string }) => `morcoin_session=${accounts.createSession(u.id)}`;
  const post = (path: string, body: unknown, who: { id: string }, extra: Record<string, string> = {}) =>
    fetch(origin + path, { method: "POST", headers: { "content-type": "application/json", origin, cookie: cookie(who), ...extra }, body: JSON.stringify(body) });
  const sheet = (csv: string) => Buffer.from(csv).toString("base64");
  try {
    // Workers can't import, and can't open the page.
    assert.equal((await post("/api/import/preview", { filename: "a.csv", data: sheet("x") }, people.maya)).status, 403);
    assert.equal((await fetch(origin + "/import", { headers: { cookie: cookie(people.maya) }, redirect: "manual" })).status, 302);
    assert.equal((await fetch(origin + "/import", { headers: { cookie: cookie(people.rosa) } })).status, 200);

    // Rosa's file names a worker from another business: refused, and her businessId choice is ignored.
    const file = "Name,Date,Hours,Rate,Gross Pay,Net Pay\nMaya Johnson,2026-12-04,5,22,110.00,100.00\nDevon Carter,2026-12-04,4,20,80.00,70.00\n";
    const gymId = accounts.findBusiness("Northside Fitness")!.id;
    const prev = await (await post("/api/import/preview", { filename: "week.csv", data: sheet(file), businessId: gymId }, people.rosa)).json();
    assert.equal(prev.totals.importable, 1);
    assert.match(prev.rows[1].messages[0], /isn't a worker at this business/);
    assert.equal(prev.items, undefined, "raw items never leave the server");

    // Another person can't commit Rosa's preview; cross-site commit is blocked.
    assert.equal((await post("/api/import/commit", { previewId: prev.previewId }, people.sam)).status, 400);
    assert.equal((await post("/api/import/commit", { previewId: prev.previewId }, people.rosa, { origin: "https://evil.example" })).status, 403);
    const done = await (await post("/api/import/commit", { previewId: prev.previewId }, people.rosa)).json();
    assert.equal(done.added, 1);
    assert.equal((await post("/api/import/commit", { previewId: prev.previewId }, people.rosa)).status, 400, "a preview commits once");

    // Gross-only sheets are stored as gross, so only an estimated share can be pulled early.
    const gross = await (await post("/api/import/preview", { filename: "g.csv", data: sheet("Name,Date,Gross Pay\nLuis Ortega,2026-12-04,90\n") }, people.rosa)).json();
    assert.equal(gross.payBasis, "gross");
    assert.equal((await (await post("/api/import/commit", { previewId: gross.previewId }, people.rosa)).json()).added, 1);
    assert.equal(earnings.list({ workerId: people.luis.id })[0].basis, "gross");

    // What each person can read.
    const rosaView = await (await fetch(origin + "/api/earnings", { headers: { cookie: cookie(people.rosa) } })).json();
    assert.deepEqual(rosaView.businesses.map((b: any) => b.name), ["Bean There Coffee"]);
    assert.equal(rosaView.earnings.length, 2);
    const samView = await (await fetch(origin + `/api/earnings?business=${rosaView.business.id}`, { headers: { cookie: cookie(people.sam) } })).json();
    assert.equal(samView.business, null, "a manager can't read another business by changing the URL");
    assert.equal(samView.earnings.length, 0);
    const mayaView = await (await fetch(origin + "/api/earnings", { headers: { cookie: cookie(people.maya) } })).json();
    assert.deepEqual(mayaView.earnings.map((e: any) => [e.worker, e.amount, e.status]), [["Maya Johnson", "$100.00", "available"]]);
    assert.equal(mayaView.businesses, undefined);
  } finally {
    server.close();
  }
});

test("server: systems push shifts with a business API key", async () => {
  const { cfg, ledger, accounts, people } = await world();
  const earnings = new Earnings(accounts);
  const bean = accounts.findBusiness("Bean There Coffee")!;
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const server = await startServer({ cfg, ledger, accounts, earnings, status: newStatus(true), demo: false, host: "127.0.0.1", port, origin });
  const key = earnings.createApiKey(bean.id, "test");
  const push = (path: string, body: unknown, k = key) =>
    fetch(origin + path, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${k}` }, body: JSON.stringify(body) });
  try {
    assert.equal((await push("/api/v1/earnings", { shifts: [] }, "mk_nope")).status, 401);
    const shifts = [
      { id: "s-1", worker: { email: "maya@example.com" }, date: "2026-12-04", hours: "7.5", amount: "153.00" },
      { id: "s-2", worker: { email: "devon@example.com" }, date: "2026-12-04", amount: "80" },
      { id: "s-3", worker: { email: "luis@example.com" }, date: "12/04/2026", amount: "12,50" },
    ];
    const r = await (await push("/api/v1/earnings", { shifts })).json();
    assert.equal(r.added, 1);
    assert.deepEqual(r.results.map((x: any) => [x.id, x.result]), [["s-3", "rejected"], ["s-1", "added"], ["s-2", "rejected"]]);
    const again = await (await push("/api/v1/earnings", { shifts: shifts.slice(0, 1) })).json();
    assert.equal(again.unchanged, 1, "re-sending never pays twice");

    // Square timecards, linked by team member id.
    earnings.linkWorker(bean.id, "square", "TM_luis", people.luis.id);
    const sq = await (await push("/api/v1/connectors/square", { timecards: [{
      id: "TC1", team_member_id: "TM_luis", status: "CLOSED", start_at: "2026-12-04T09:00:00-05:00", end_at: "2026-12-04T17:00:00-05:00",
      breaks: [{ start_at: "2026-12-04T12:00:00-05:00", end_at: "2026-12-04T12:30:00-05:00", is_paid: false }],
      wage: { hourly_rate: { amount: 1950, currency: "USD" } }, declared_cash_tip_money: { amount: 1200, currency: "USD" },
    }] })).json();
    assert.equal(sq.basis, "gross");
    assert.equal(sq.added, 1);
    const luis = earnings.list({ workerId: people.luis.id });
    assert.equal(luis[0].amount, 158_250_000n, "7.5 h × $19.50 + $12.00 tips = $158.25");
    assert.equal((await push("/api/v1/connectors/gusto", {})).status, 400, "planned connectors say so");
    // Keys only work for their own business, and cookies/origin don't matter for this route.
    assert.equal(earnings.list({ businessId: accounts.findBusiness("Northside Fitness")!.id }).length, 0);
  } finally {
    server.close();
  }
});

test("server: workers pull from their own paycheck; payroll confirms by API", async () => {
  const { cfg, ledger, accounts, people } = await world();
  const earnings = new Earnings(accounts);
  const { Payroll } = await import("../src/payroll.ts");
  const payroll = new Payroll(earnings);
  const bean = accounts.findBusiness("Bean There Coffee")!;
  const today = new Date().toISOString().slice(0, 10);
  payroll.setSchedule({ businessId: bean.id, frequency: "monthly", anchor: "2026-01-01", paydayLagDays: 28, accessBps: 5000, defaultWithholdingBps: 2000 });
  earnings.ingest(bean.id, "api", [{ sourceRef: "s1", worker: { email: "maya@example.com" }, workDate: today, amount: 200_000_000n, basis: "gross" }], "t", "t");
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const server = await startServer({ cfg, ledger, accounts, earnings, status: newStatus(true), demo: false, host: "127.0.0.1", port, origin });
  const cookie = (u: { id: string }) => `morcoin_session=${accounts.createSession(u.id)}`;
  const post = (path: string, body: unknown, who: { id: string }) =>
    fetch(origin + path, { method: "POST", headers: { "content-type": "application/json", origin, cookie: cookie(who) }, body: JSON.stringify(body) });
  try {
    const mine = await (await fetch(origin + "/api/paycheck", { headers: { cookie: cookie(people.maya) } })).json();
    assert.equal(mine.available, "$80.00"); // 200 × 80% × 50% (this test's business allows 50%)
    assert.equal((await post("/api/pull", { amount: "80.01" }, people.maya)).status, 400);
    assert.equal((await post("/api/pull", { amount: "50" }, people.rosa)).status, 403, "managers can't pull for workers");
    const pulled = await (await post("/api/pull", { amount: "50.00" }, people.maya)).json();
    assert.equal(pulled.available, "$30.00");
    const luis = await (await fetch(origin + "/api/paycheck", { headers: { cookie: cookie(people.luis) } })).json();
    assert.equal(luis.available, "$0.00", "one worker's pulls never touch another's pay");

    const key = earnings.createApiKey(bean.id, "payroll");
    const res = await (await fetch(origin + "/api/v1/paychecks", {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      body: JSON.stringify({ paychecks: [
        { worker: { email: "maya@example.com" }, periodEnd: today, gross: "200.00", taxes: "15.30", deductions: "0", net: "184.70" },
        { worker: { email: "luis@example.com" }, periodEnd: today, gross: "100.00", taxes: "10", net: "80.00" },
      ] }),
    })).json();
    assert.equal(res.results[0].leftOnPayday, "$134.70");
    assert.match(res.results[1].reason, /doesn't add up/);
  } finally {
    server.close();
  }
});

test("server: self sign-up, team management and what pending workers can see", async () => {
  const { cfg, ledger, accounts, people } = await world();
  const earnings = new Earnings(accounts);
  const { memoryMailer } = await import("../src/mailer.ts");
  const { mailer, sent } = memoryMailer();
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const server = await startServer({ cfg, ledger, accounts, earnings, status: newStatus(true), demo: false, host: "127.0.0.1", port, origin, mailer });
  const bean = accounts.findBusiness("Bean There Coffee")!;
  const gym = accounts.findBusiness("Northside Fitness")!;
  const cookie = (u: { id: string }) => `morcoin_session=${accounts.createSession(u.id)}`;
  const post = (path: string, body: unknown, who?: { id: string }) =>
    fetch(origin + path, { method: "POST", headers: { "content-type": "application/json", origin, ...(who ? { cookie: cookie(who) } : {}) }, body: JSON.stringify(body) });
  const get = (path: string, who: { id: string }) => fetch(origin + path, { headers: { cookie: cookie(who) } });
  try {
    assert.equal((await fetch(origin + `/join/${bean.joinCode}`)).status, 200);
    assert.equal((await post("/auth/signup/start", { joinCode: "NOPE-0000", name: "A", email: "a@b.com" })).status, 400);
    const start = await (await post("/auth/signup/start", { joinCode: bean.joinCode, name: "Jordan Lee", email: "jordan@example.com" })).json();
    assert.equal(start.businessName, "Bean There Coffee");
    assert.equal(sent.length, 1);
    const code = sent[0].text.match(/\b(\d{6})\b/)![1];
    assert.equal((await post("/auth/signup/verify", { signupId: start.signupId, code: code === "000000" ? "111111" : "000000" })).status, 400);
    const v = await (await post("/auth/signup/verify", { signupId: start.signupId, code })).json();
    assert.equal(v.options.authenticatorSelection.userVerification, "required");
    assert.equal(v.onRoster, false);

    // An existing worker (with a passkey) trying again is told to sign in.
    accounts.db.prepare("INSERT INTO passkeys (id, user_id, public_key, counter, transports, created_at) VALUES ('pk-maya', ?, x'00', 0, '[]', 'now')").run(people.maya.id);
    const again = await (await post("/auth/signup/start", { joinCode: bean.joinCode, name: "Maya", email: "maya@example.com" })).json();
    const code2 = sent[1].text.match(/\b(\d{6})\b/)![1];
    assert.equal((await post("/auth/signup/verify", { signupId: again.signupId, code: code2 })).status, 409);

    // A pending worker sees nothing but the waiting screen.
    const pending = accounts.addUser({ email: "pending@example.com", name: "Pat Pending", role: "worker", businessId: bean.id });
    accounts.db.prepare("UPDATE users SET status = 'pending' WHERE id = ?").run(pending.id);
    earnings.ingest(bean.id, "api", [{ sourceRef: "p1", worker: { email: "pending@example.com" }, workDate: "2026-12-01", amount: 50_000_000n }], "t", "t");
    assert.equal((await (await get("/api/me", pending)).json()).status, "pending");
    assert.deepEqual((await (await get("/api/earnings", pending)).json()).earnings, []);
    assert.equal((await (await get("/api/summary", pending)).json()).transfers.length, 0);

    // Managers see and manage only their own team.
    const team = await (await get("/api/team", people.rosa)).json();
    assert.equal(team.joinLink, `${origin}/join/${bean.joinCode}`);
    assert.ok(team.workers.some((w: any) => w.name === "Pat Pending" && w.state === "waiting for approval"));
    assert.equal((await post("/api/team/approve", { workerId: pending.id }, people.sam)).status, 404, "another business's manager can't approve");
    assert.equal((await post("/api/team/approve", { workerId: pending.id }, people.maya)).status, 403);
    const after = await (await post("/api/team/approve", { workerId: pending.id }, people.rosa)).json();
    assert.ok(after.workers.some((w: any) => w.name === "Pat Pending" && w.state === "not signed up yet"));
    assert.equal((await (await get("/api/earnings", pending)).json()).earnings.length, 1, "confirmed: their pay shows up");
    const added = await (await post("/api/team/add", { name: "New Person", email: "new@example.com", businessId: gym.id }, people.rosa)).json();
    assert.equal(added.business.name, "Bean There Coffee", "a manager always acts for their own business");
    const rotated = await (await post("/api/team/join-code", {}, people.rosa)).json();
    assert.notEqual(rotated.joinCode, bean.joinCode);

    // Saving a wallet needs a fresh passkey check, not just the session.
    assert.equal((await post("/api/wallet", { wallet: "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed" }, pending)).status, 400);
    const opts = await (await post("/api/wallet/options", {}, pending)).json();
    assert.equal((await post("/api/wallet", { flowId: opts.flowId, response: { id: "nope" }, wallet: "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed" }, pending)).status, 401);
    assert.equal(accounts.user(pending.id)!.wallet, null);
    assert.equal((await post("/api/wallet/options", {}, people.rosa)).status, 403);
  } finally {
    server.close();
  }
});
