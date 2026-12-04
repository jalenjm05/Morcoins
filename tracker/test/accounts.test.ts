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
  assert.throws(() => accounts.addUser({ email: "x@y.com", name: "X", role: "worker", businessId: bean.id }), /wallet/);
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
  const server = await startServer({ cfg, ledger, accounts, status: newStatus(true), demo: false, host: "127.0.0.1", port, origin });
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
  const server = await startServer({ cfg, ledger, accounts, status: newStatus(true), demo: false, host: "127.0.0.1", port, origin });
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
