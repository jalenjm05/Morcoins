import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Accounts } from "../src/accounts.ts";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);

const pk = (id: string) => ({ id, publicKey: new Uint8Array([1, 2, 3]) as Uint8Array<ArrayBuffer>, counter: 0, transports: [] });

function world() {
  const accounts = new Accounts(join(mkdtempSync(join(tmpdir(), "morcoin-onb-")), "a.db"));
  const bean = accounts.addBusiness("Bean There Coffee", "0x1111111111111111111111111111111111111111");
  const gym = accounts.addBusiness("Northside Fitness", "0x2222222222222222222222222222222222222222");
  return { accounts, bean, gym };
}

test("signup: join code + emailed code + passkey; roster matches are active at once", () => {
  const { accounts, bean } = world();
  assert.match(bean.joinCode, /^BEAN-[2-9A-HJ-NP-Z]{4}$/);
  // Rosa put Maya on the roster (or Maya's email came in with her hours).
  const roster = accounts.addUser({ email: "maya@example.com", name: "Maya Johnson", role: "worker", businessId: bean.id });
  assert.throws(() => accounts.startSignup("NOPE-1234", "Maya", "maya@example.com"), /join code isn't valid/);
  const s = accounts.startSignup(bean.joinCode.toLowerCase(), "Maya J", "Maya@Example.com");
  assert.match(s.code, /^\d{6}$/);
  assert.throws(() => accounts.finishSignup(s.signupId, pk("k1")), /expired/, "can't skip the email code");
  assert.throws(() => accounts.verifySignup(s.signupId, s.code === "000000" ? "111111" : "000000"), /isn't right/);
  const v = accounts.verifySignup(s.signupId, s.code);
  assert.deepEqual([v.outcome, v.userId], ["claim", roster.id]);
  const u = accounts.finishSignup(s.signupId, pk("k1"));
  assert.equal(u.id, roster.id);
  assert.equal(u.status, "active");
  assert.equal(u.wallet, null, "the wallet comes later");
  assert.throws(() => accounts.finishSignup(s.signupId, pk("k2")), /expired/, "a sign-up finishes once");
  // Signing up again with the same email: told to sign in instead.
  const again = accounts.startSignup(bean.joinCode, "Maya", "maya@example.com");
  assert.equal(accounts.verifySignup(again.signupId, again.code).outcome, "existing");
});

test("signup: strangers wait for the business to confirm them", () => {
  const { accounts, bean, gym } = world();
  const s = accounts.startSignup(bean.joinCode, "Jordan Lee", "jordan@example.com");
  accounts.verifySignup(s.signupId, s.code);
  const u = accounts.finishSignup(s.signupId, pk("k1"));
  assert.equal(u.status, "pending");
  assert.equal(u.businessId, bean.id);
  accounts.approveWorker(u.id, "rosa");
  assert.equal(accounts.user(u.id)!.status, "active");
  assert.throws(() => accounts.approveWorker(u.id, "rosa"), /No one is waiting/);

  const s2 = accounts.startSignup(bean.joinCode, "Faker", "faker@example.com");
  accounts.verifySignup(s2.signupId, s2.code);
  const f = accounts.finishSignup(s2.signupId, pk("k2"));
  accounts.rejectWorker(f.id, "rosa");
  assert.equal(accounts.user(f.id)!.disabled, true);

  // An email that belongs to another business's worker can't be claimed through this join code.
  accounts.addUser({ email: "devon@example.com", name: "Devon Carter", role: "worker", businessId: gym.id });
  const s3 = accounts.startSignup(bean.joinCode, "Devon", "devon@example.com");
  assert.throws(() => accounts.verifySignup(s3.signupId, s3.code), /different account/);
});

test("signup: wrong codes and code spam are limited", () => {
  const { accounts, bean } = world();
  const s = accounts.startSignup(bean.joinCode, "Maya", "maya@example.com");
  const wrong = s.code === "999999" ? "888888" : "999999";
  for (let i = 0; i < 5; i++) assert.throws(() => accounts.verifySignup(s.signupId, wrong), /isn't right/);
  assert.throws(() => accounts.verifySignup(s.signupId, s.code), /Too many wrong codes/, "even the right code fails after 5 misses");
  for (let i = 0; i < 4; i++) accounts.startSignup(bean.joinCode, "Maya", "maya@example.com");
  assert.throws(() => accounts.startSignup(bean.joinCode, "Maya", "maya@example.com"), /Too many codes/);
  const old = bean.joinCode;
  const fresh = accounts.newJoinCode(bean.id);
  assert.notEqual(fresh, old);
  assert.throws(() => accounts.startSignup(old, "X", "x@example.com"), /join code isn't valid/);
});

test("wallet: first one is instant; changes wait 48 hours; bad addresses refused", () => {
  const { accounts, bean } = world();
  const u = accounts.addUser({ email: "maya@example.com", name: "Maya Johnson", role: "worker", businessId: bean.id });
  const other = accounts.addUser({ email: "luis@example.com", name: "Luis", role: "worker", businessId: bean.id, wallet: "0x6666666666666666666666666666666666666666" });
  assert.throws(() => accounts.setWallet(u.id, "0x123"), /isn't a valid wallet/);
  assert.throws(() => accounts.setWallet(u.id, "0x0000000000000000000000000000000000000000"), /zero address/);
  assert.throws(() => accounts.setWallet(u.id, bean.payoutWallet), /business payout wallet/);
  assert.throws(() => accounts.setWallet(u.id, other.wallet!), /already used/);
  // A checksummed address with one letter's case flipped is a typo.
  assert.throws(() => accounts.setWallet(u.id, "0x5AAeb6053F3E94C9b9A09f33669435E7Ef1BeAed"), /typo/);
  assert.equal(accounts.setWallet(u.id, "0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed").wallet, "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed", "all-lowercase is accepted and checksummed");
});

test("wallet: changes are delayed, cancellable, and take effect on time", () => {
  const { accounts, bean } = world();
  const u = accounts.addUser({ email: "maya@example.com", name: "Maya Johnson", role: "worker", businessId: bean.id });
  const first = accounts.setWallet(u.id, "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed");
  assert.equal(first.effectiveAt, null);
  assert.equal(accounts.user(u.id)!.wallet, "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed");
  const change = accounts.setWallet(u.id, "0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359");
  const hours = (Date.parse(change.effectiveAt!) - Date.now()) / 3_600_000;
  assert.ok(hours > 47.9 && hours <= 48);
  let now = accounts.user(u.id)!;
  assert.equal(now.wallet, "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed", "pay still goes to the old wallet");
  assert.equal(now.pendingWallet, "0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359");
  accounts.cancelWalletChange(u.id);
  assert.equal(accounts.user(u.id)!.pendingWallet, null);
  // Once the delay has passed, the new wallet takes over.
  accounts.setWallet(u.id, "0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359");
  accounts.db.prepare("UPDATE users SET pending_wallet_at = ? WHERE id = ?").run(new Date(Date.now() - 1000).toISOString(), u.id);
  now = accounts.user(u.id)!;
  assert.equal(now.wallet, "0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359");
  assert.equal(now.pendingWallet, null);
  assert.deepEqual(accounts.events(u.id).map((e) => e.action), ["wallet added", "wallet change requested", "wallet change cancelled", "wallet change requested", "wallet change took effect"]);
});

test("migration: an older accounts database with required worker wallets still opens", () => {
  const dir = mkdtempSync(join(tmpdir(), "morcoin-mig-"));
  const path = join(dir, "a.db");
  const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite");
  const db = new DatabaseSync(path);
  db.exec(`CREATE TABLE businesses (id TEXT PRIMARY KEY, name TEXT NOT NULL, payout_wallet TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL);
    CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, name TEXT NOT NULL, role TEXT NOT NULL CHECK (role IN ('worker', 'manager', 'admin')),
      business_id TEXT REFERENCES businesses(id), wallet TEXT, disabled INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL,
      CHECK ((role = 'admin') = (business_id IS NULL)), CHECK (role != 'worker' OR wallet IS NOT NULL));
    INSERT INTO businesses VALUES ('b1', 'Bean There Coffee', '0x1111111111111111111111111111111111111111', '2026-01-01');
    INSERT INTO users VALUES ('u1', 'maya@example.com', 'Maya', 'worker', 'b1', '0x5555555555555555555555555555555555555555', 0, '2026-01-01');`);
  db.close();
  const accounts = new Accounts(path);
  assert.equal(accounts.user("u1")!.wallet, "0x5555555555555555555555555555555555555555");
  assert.match(accounts.business("b1")!.joinCode, /^BEAN-/);
  accounts.addUser({ email: "new@example.com", name: "New", role: "worker", businessId: "b1" });
});
