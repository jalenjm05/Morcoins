// Businesses, people, passkeys, invites and sign-in sessions.
//
// Kept in its own database file, separate from the ledger: the ledger can be
// rebuilt from the blockchain at any time, accounts cannot.
//
// Secrets (invite and session tokens) are random 256-bit values. Only their
// SHA-256 hashes are stored, so a copy of this database can't be used to sign in.

import { DatabaseSync } from "node:sqlite";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { getAddress, isAddress } from "viem";
import type { Address } from "./config.ts";

export type Role = "worker" | "manager" | "admin";
export const ROLES: Role[] = ["worker", "manager", "admin"];

export interface Business {
  id: string;
  name: string;
  /** Code workers use to sign themselves up, e.g. BEAN-7K2Q. Not a secret on its own: signing up also needs email verification. */
  joinCode: string;
  /** The payout wallet Morcoin operates for this business. */
  payoutWallet: Address;
}

export interface User {
  id: string;
  email: string;
  name: string;
  role: Role;
  /** Workers and managers belong to one business; Morcoin admins to none. */
  businessId: string | null;
  /** Where a worker's pay is sent. Workers add it themselves after signing up. */
  wallet: Address | null;
  /** A new wallet waiting out the safety delay before it replaces `wallet`. */
  pendingWallet: Address | null;
  pendingWalletAt: string | null;
  /** "pending": signed up but the business hasn't confirmed they work there yet. */
  status: "active" | "pending";
  disabled: boolean;
}

export interface Passkey {
  id: string; // base64url credential id
  userId: string;
  publicKey: Uint8Array<ArrayBuffer>;
  counter: number;
  transports: string[];
}

export const INVITE_HOURS = 72;
export const SESSION_HOURS = 12;
/** A changed wallet takes effect after this long, so a stolen account can't redirect pay instantly. */
export const WALLET_CHANGE_HOURS = 48;
export const SIGNUP_CODE_MINUTES = 15;
const SIGNUP_CODE_TRIES = 5;

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const token = () => randomBytes(32).toString("base64url");
const nowIso = () => new Date().toISOString();
const plusHours = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();

function normalizeEmail(e: string): string {
  const v = e.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) throw new Error(`"${e}" is not a valid email address`);
  return v;
}

function normalizeWallet(w: string): Address {
  if (!isAddress(w, { strict: false })) throw new Error(`"${w}" is not a valid wallet address`);
  return getAddress(w);
}

/** Readable join code: business initials + 4 random characters (no look-alikes). */
function newJoinCode(name: string): string {
  const prefix = (name.replace(/[^a-z]/gi, "").toUpperCase().slice(0, 4) || "JOIN").padEnd(4, "X");
  const alphabet = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
  const bytes = randomBytes(4);
  return `${prefix}-${[...bytes].map((b) => alphabet[b % alphabet.length]).join("")}`;
}

export class AccountError extends Error {}

export class Accounts {
  readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS businesses (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        payout_wallet TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        email TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('worker', 'manager', 'admin')),
        business_id TEXT REFERENCES businesses(id),
        wallet TEXT,
        disabled INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        CHECK ((role = 'admin') = (business_id IS NULL))
      );
      CREATE UNIQUE INDEX IF NOT EXISTS users_worker_wallet ON users (business_id, wallet) WHERE wallet IS NOT NULL;
      CREATE TABLE IF NOT EXISTS passkeys (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id),
        public_key BLOB NOT NULL,
        counter INTEGER NOT NULL,
        transports TEXT NOT NULL,
        created_at TEXT NOT NULL,
        last_used_at TEXT
      );
      CREATE TABLE IF NOT EXISTS invites (
        token_hash TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id),
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        used_at TEXT
      );
      CREATE TABLE IF NOT EXISTS sessions (
        token_hash TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id),
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS signup_codes (
        id TEXT PRIMARY KEY,
        business_id TEXT NOT NULL REFERENCES businesses(id),
        email TEXT NOT NULL,
        name TEXT NOT NULL,
        code_hash TEXT NOT NULL,
        tries INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        verified_at TEXT,
        used_at TEXT
      );
      CREATE TABLE IF NOT EXISTS account_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        at TEXT NOT NULL,
        user_id TEXT,
        actor TEXT NOT NULL,
        action TEXT NOT NULL,
        detail TEXT NOT NULL
      );
    `);
    this.migrate();
  }

  private migrate() {
    // Workers used to need a wallet at creation; now they add it after signing up.
    const usersSql = (this.db.prepare("SELECT sql FROM sqlite_master WHERE name = 'users'").get() as any).sql as string;
    if (usersSql.includes("wallet IS NOT NULL")) {
      this.db.exec("PRAGMA foreign_keys = OFF");
      this.db.exec("BEGIN IMMEDIATE");
      try {
        this.db.exec(`CREATE TABLE users_new (
          id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
          role TEXT NOT NULL CHECK (role IN ('worker', 'manager', 'admin')),
          business_id TEXT REFERENCES businesses(id), wallet TEXT, disabled INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL,
          CHECK ((role = 'admin') = (business_id IS NULL)));
          INSERT INTO users_new (id, email, name, role, business_id, wallet, disabled, created_at) SELECT id, email, name, role, business_id, wallet, disabled, created_at FROM users;
          DROP TABLE users; ALTER TABLE users_new RENAME TO users;
          CREATE UNIQUE INDEX IF NOT EXISTS users_worker_wallet ON users (business_id, wallet) WHERE wallet IS NOT NULL;`);
        this.db.exec("COMMIT");
      } catch (e) { this.db.exec("ROLLBACK"); throw e; } finally { this.db.exec("PRAGMA foreign_keys = ON"); }
    }
    const ucols = (this.db.prepare("PRAGMA table_info(users)").all() as any[]).map((c) => c.name);
    if (!ucols.includes("status")) this.db.exec("ALTER TABLE users ADD COLUMN status TEXT NOT NULL DEFAULT 'active'");
    if (!ucols.includes("pending_wallet")) this.db.exec("ALTER TABLE users ADD COLUMN pending_wallet TEXT");
    if (!ucols.includes("pending_wallet_at")) this.db.exec("ALTER TABLE users ADD COLUMN pending_wallet_at TEXT");
    const bcols = (this.db.prepare("PRAGMA table_info(businesses)").all() as any[]).map((c) => c.name);
    if (!bcols.includes("join_code")) {
      this.db.exec("ALTER TABLE businesses ADD COLUMN join_code TEXT");
      for (const r of this.db.prepare("SELECT id, name FROM businesses").all() as any[]) {
        this.db.prepare("UPDATE businesses SET join_code = ? WHERE id = ?").run(newJoinCode(r.name), r.id);
      }
    }
    this.db.exec("CREATE UNIQUE INDEX IF NOT EXISTS businesses_join_code ON businesses (join_code)");
  }

  private log(userId: string | null, actor: string, action: string, detail: unknown = {}) {
    this.db.prepare("INSERT INTO account_events (at, user_id, actor, action, detail) VALUES (?, ?, ?, ?, ?)").run(nowIso(), userId, actor, action, JSON.stringify(detail));
  }
  events(userId: string) {
    return (this.db.prepare("SELECT * FROM account_events WHERE user_id = ? ORDER BY id").all(userId) as any[]).map((r) => ({ at: r.at, actor: r.actor, action: r.action, detail: JSON.parse(r.detail) }));
  }

  close() { this.db.close(); }

  // ---- Businesses ----

  addBusiness(name: string, payoutWallet: string): Business {
    if (!name.trim()) throw new Error("business name is required");
    const b: Business = { id: randomUUID(), name: name.trim(), payoutWallet: normalizeWallet(payoutWallet), joinCode: newJoinCode(name) };
    if (this.businessByWallet(b.payoutWallet)) throw new Error(`wallet ${b.payoutWallet} already belongs to a business`);
    this.db.prepare("INSERT INTO businesses (id, name, payout_wallet, created_at, join_code) VALUES (?, ?, ?, ?, ?)").run(b.id, b.name, b.payoutWallet, nowIso(), b.joinCode);
    return b;
  }

  businessByJoinCode(code: string): Business | undefined {
    const r = this.db.prepare("SELECT * FROM businesses WHERE join_code = ?").get(code.trim().toUpperCase());
    return r ? rowToBusiness(r) : undefined;
  }

  /** A new join code; the old one stops working (e.g. if it was posted somewhere public). */
  newJoinCode(businessId: string): string {
    const b = this.business(businessId);
    if (!b) throw new Error("unknown business");
    const code = newJoinCode(b.name);
    this.db.prepare("UPDATE businesses SET join_code = ? WHERE id = ?").run(code, businessId);
    return code;
  }

  businesses(): Business[] {
    return (this.db.prepare("SELECT * FROM businesses ORDER BY name").all() as any[]).map(rowToBusiness);
  }
  business(id: string): Business | undefined {
    const r = this.db.prepare("SELECT * FROM businesses WHERE id = ?").get(id);
    return r ? rowToBusiness(r) : undefined;
  }
  businessByWallet(w: string): Business | undefined {
    const r = this.db.prepare("SELECT * FROM businesses WHERE payout_wallet = ?").get(normalizeWallet(w));
    return r ? rowToBusiness(r) : undefined;
  }
  /** Finds a business by id, exact name, or payout wallet. */
  findBusiness(ref: string): Business | undefined {
    return this.business(ref)
      ?? this.businesses().find((b) => b.name.toLowerCase() === ref.trim().toLowerCase())
      ?? (isAddress(ref, { strict: false }) ? this.businessByWallet(ref) : undefined);
  }

  // ---- People ----

  addUser(input: { email: string; name: string; role: Role; businessId?: string | null; wallet?: string | null }): User {
    if (!ROLES.includes(input.role)) throw new Error(`role must be one of ${ROLES.join(", ")}`);
    if (!input.name.trim()) throw new Error("name is required");
    const businessId = input.role === "admin" ? null : input.businessId ?? null;
    if (input.role !== "admin" && (!businessId || !this.business(businessId))) throw new Error(`${input.role}s must belong to an existing business`);
    if (input.role === "admin" && input.businessId) throw new Error("Morcoin admins don't belong to a business");
    const wallet = input.wallet ? normalizeWallet(input.wallet) : null;
    if (wallet) this.checkWalletUsable(wallet, null);
    const u: User = { id: randomUUID(), email: normalizeEmail(input.email), name: input.name.trim(), role: input.role, businessId, wallet, pendingWallet: null, pendingWalletAt: null, status: "active", disabled: false };
    if (this.userByEmail(u.email)) throw new Error(`${u.email} already has an account`);
    this.db.prepare("INSERT INTO users (id, email, name, role, business_id, wallet, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(u.id, u.email, u.name, u.role, u.businessId, u.wallet, nowIso());
    return u;
  }

  user(id: string): User | undefined {
    const r = this.db.prepare("SELECT * FROM users WHERE id = ?").get(id) as any;
    if (r && r.pending_wallet && r.pending_wallet_at <= nowIso()) {
      // The safety delay is over: the new wallet takes effect.
      this.db.prepare("UPDATE users SET wallet = pending_wallet, pending_wallet = NULL, pending_wallet_at = NULL WHERE id = ? AND pending_wallet = ?").run(id, r.pending_wallet);
      this.log(id, "system", "wallet change took effect", { wallet: r.pending_wallet });
      return this.user(id);
    }
    return r ? rowToUser(r) : undefined;
  }
  userByEmail(email: string): User | undefined {
    const r = this.db.prepare("SELECT * FROM users WHERE email = ?").get(email.trim().toLowerCase());
    return r ? rowToUser(r) : undefined;
  }
  users(): User[] {
    return (this.db.prepare("SELECT * FROM users ORDER BY business_id, role, name").all() as any[]).map(rowToUser);
  }
  workersOf(businessId: string): User[] {
    return (this.db.prepare("SELECT id FROM users WHERE business_id = ? AND role = 'worker' ORDER BY name").all(businessId) as any[]).map((r) => this.user(r.id)!);
  }

  // ---- Self sign-up ----

  /**
   * Starts a worker's own sign-up: checks the join code and returns a
   * 6-digit code to email to them. The same answer comes back whether or not
   * the email already has an account, so this can't be used to find out who
   * works where.
   */
  startSignup(joinCode: string, name: string, email: string): { signupId: string; code: string; business: Business } {
    const business = this.businessByJoinCode(joinCode);
    if (!business) throw new AccountError("That join code isn't valid. Check it with your manager.");
    if (!name.trim() || name.trim().length > 100) throw new AccountError("Enter your name.");
    let e: string;
    try { e = normalizeEmail(email); } catch { throw new AccountError("Enter a valid email address."); }
    const recent = this.db.prepare("SELECT COUNT(*) AS n FROM signup_codes WHERE email = ? AND created_at > ?").get(e, new Date(Date.now() - 3_600_000).toISOString()) as any;
    if (recent.n >= 5) throw new AccountError("Too many codes sent to this email. Try again in an hour.");
    const code = String(randomBytes(4).readUInt32BE() % 1_000_000).padStart(6, "0");
    const signupId = token();
    this.db.prepare("INSERT INTO signup_codes (id, business_id, email, name, code_hash, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(sha256(signupId), business.id, e, name.trim(), sha256(signupId + code), nowIso(), new Date(Date.now() + SIGNUP_CODE_MINUTES * 60_000).toISOString());
    return { signupId, code, business };
  }

  /**
   * Checks the emailed code. On success says what happens next: the person
   * claims the spot their employer already set up for them, becomes a new
   * worker awaiting their employer's confirmation, or already has an account.
   */
  verifySignup(signupId: string, code: string): { email: string; name: string; businessId: string; outcome: "claim" | "new" | "existing"; userId?: string } {
    const r = this.db.prepare("SELECT * FROM signup_codes WHERE id = ?").get(sha256(signupId)) as any;
    if (!r || r.used_at || r.expires_at <= nowIso()) throw new AccountError("This code expired. Start again to get a new one.");
    if (r.tries >= SIGNUP_CODE_TRIES) throw new AccountError("Too many wrong codes. Start again to get a new one.");
    if (sha256(signupId + String(code).trim()) !== r.code_hash) {
      this.db.prepare("UPDATE signup_codes SET tries = tries + 1 WHERE id = ?").run(r.id);
      throw new AccountError("That code isn't right. Check your email and try again.");
    }
    this.db.prepare("UPDATE signup_codes SET verified_at = COALESCE(verified_at, ?) WHERE id = ?").run(nowIso(), r.id);
    const u = this.userByEmail(r.email);
    if (u && this.passkeysOf(u.id).length > 0) return { email: r.email, name: r.name, businessId: r.business_id, outcome: "existing", userId: u.id };
    if (u && (u.role !== "worker" || u.businessId !== r.business_id || u.disabled)) {
      throw new AccountError("This email is set up for a different account. Ask your manager or Morcoin support for help.");
    }
    return u ? { email: r.email, name: r.name, businessId: r.business_id, outcome: "claim", userId: u.id } : { email: r.email, name: r.name, businessId: r.business_id, outcome: "new" };
  }

  /**
   * Finishes sign-up once the person has created a passkey: claims their
   * roster spot (active right away) or creates them as a pending worker.
   * The code can only be used once.
   */
  finishSignup(signupId: string, pk: Omit<Passkey, "userId">): User {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const r = this.db.prepare("SELECT * FROM signup_codes WHERE id = ?").get(sha256(signupId)) as any;
      if (!r || !r.verified_at || r.used_at || r.expires_at <= nowIso()) throw new AccountError("This sign-up expired. Start again.");
      this.db.prepare("UPDATE signup_codes SET used_at = ? WHERE id = ?").run(nowIso(), r.id);
      let u = this.userByEmail(r.email);
      if (u && this.passkeysOf(u.id).length > 0) throw new AccountError("You already have an account. Sign in instead.");
      if (u && (u.role !== "worker" || u.businessId !== r.business_id || u.disabled)) throw new AccountError("This email is set up for a different account.");
      if (!u) {
        const id = randomUUID();
        this.db.prepare("INSERT INTO users (id, email, name, role, business_id, wallet, created_at, status) VALUES (?, ?, ?, 'worker', ?, NULL, ?, 'pending')")
          .run(id, r.email, r.name, r.business_id, nowIso());
        u = this.user(id)!;
        this.log(id, r.email, "signed up", { businessId: r.business_id, status: "pending" });
      } else {
        this.log(u.id, r.email, "claimed account", { businessId: r.business_id });
      }
      this.db.prepare("INSERT INTO passkeys (id, user_id, public_key, counter, transports, created_at) VALUES (?, ?, ?, ?, ?, ?)")
        .run(pk.id, u.id, pk.publicKey, pk.counter, JSON.stringify(pk.transports), nowIso());
      this.db.exec("COMMIT");
      return u;
    } catch (e) { this.db.exec("ROLLBACK"); throw e; }
  }

  /** The business confirms a self-signed-up worker really works there. */
  approveWorker(userId: string, actor: string) {
    const u = this.user(userId);
    if (!u || u.role !== "worker" || u.status !== "pending") throw new AccountError("No one is waiting for approval with that account.");
    this.db.prepare("UPDATE users SET status = 'active' WHERE id = ?").run(userId);
    this.log(userId, actor, "approved");
  }

  /** The business says this person doesn't work there: the account is closed. */
  rejectWorker(userId: string, actor: string) {
    const u = this.user(userId);
    if (!u || u.role !== "worker" || u.status !== "pending") throw new AccountError("No one is waiting for approval with that account.");
    this.disableUser(userId);
    this.log(userId, actor, "rejected");
  }

  // ---- Wallets ----

  private checkWalletUsable(w: Address, userId: string | null) {
    if (/^0x0{40}$/i.test(w)) throw new AccountError("That's the zero address; funds sent there are lost forever.");
    if (this.businessByWallet(w)) throw new AccountError("That's a business payout wallet, not a personal one.");
    const other = this.db.prepare("SELECT id FROM users WHERE (wallet = ? OR pending_wallet = ?) AND id != ?").get(w, w, userId ?? "") as any;
    if (other) throw new AccountError("That wallet is already used by another Morcoin account.");
  }

  /**
   * Sets where a worker's pay goes. The first wallet takes effect right away.
   * Changing it later takes effect after WALLET_CHANGE_HOURS, so if someone
   * ever got into the account they couldn't redirect pay before the worker
   * notices. Callers must have re-checked the worker's passkey first.
   */
  setWallet(userId: string, wallet: string): { wallet: Address; effectiveAt: string | null } {
    const u = this.user(userId);
    if (!u || u.role !== "worker") throw new AccountError("Only workers have a pay wallet.");
    let w: Address;
    try { w = normalizeWallet(wallet); } catch { throw new AccountError("That isn't a valid wallet address. It should start with 0x and have 40 more letters and numbers."); }
    // Mixed-case addresses carry a checksum; a typo in one is caught here.
    if (/[a-f]/.test(wallet.slice(2)) && /[A-F]/.test(wallet.slice(2)) && wallet.trim() !== w) {
      throw new AccountError("That address has a typo (its checksum doesn't match). Copy it again from your wallet app.");
    }
    this.checkWalletUsable(w, userId);
    if (u.wallet === w) {
      this.db.prepare("UPDATE users SET pending_wallet = NULL, pending_wallet_at = NULL WHERE id = ?").run(userId);
      return { wallet: w, effectiveAt: null };
    }
    if (!u.wallet) {
      this.db.prepare("UPDATE users SET wallet = ?, pending_wallet = NULL, pending_wallet_at = NULL WHERE id = ?").run(w, userId);
      this.log(userId, u.email, "wallet added", { wallet: w });
      return { wallet: w, effectiveAt: null };
    }
    const at = plusHours(WALLET_CHANGE_HOURS);
    this.db.prepare("UPDATE users SET pending_wallet = ?, pending_wallet_at = ? WHERE id = ?").run(w, at, userId);
    this.log(userId, u.email, "wallet change requested", { from: u.wallet, to: w, effectiveAt: at });
    return { wallet: w, effectiveAt: at };
  }

  cancelWalletChange(userId: string) {
    this.db.prepare("UPDATE users SET pending_wallet = NULL, pending_wallet_at = NULL WHERE id = ?").run(userId);
    this.log(userId, "worker", "wallet change cancelled");
  }

  /** Blocks sign-in immediately: ends every session and voids open invites. */
  disableUser(id: string) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("UPDATE users SET disabled = 1 WHERE id = ?").run(id);
      this.db.prepare("DELETE FROM sessions WHERE user_id = ?").run(id);
      this.db.prepare("UPDATE invites SET used_at = ? WHERE user_id = ? AND used_at IS NULL").run(nowIso(), id);
      this.db.exec("COMMIT");
    } catch (e) { this.db.exec("ROLLBACK"); throw e; }
  }

  // ---- Invites: the only way to attach a passkey to an account ----

  /** Returns the secret invite token. Show it once; only its hash is kept. */
  createInvite(userId: string): string {
    const u = this.user(userId);
    if (!u) throw new Error("no such user");
    if (u.disabled) throw new Error(`${u.email} is disabled`);
    const t = token();
    this.db.prepare("INSERT INTO invites (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)").run(sha256(t), userId, nowIso(), plusHours(INVITE_HOURS));
    return t;
  }

  /** The user an invite is for, if it is unused, unexpired and the user is active. Does not use it up. */
  checkInvite(t: string): User | undefined {
    const r = this.db.prepare("SELECT * FROM invites WHERE token_hash = ?").get(sha256(t)) as any;
    if (!r || r.used_at || r.expires_at <= nowIso()) return undefined;
    const u = this.user(r.user_id);
    return u && !u.disabled ? u : undefined;
  }

  /**
   * Uses up the invite and stores the new passkey, atomically. If the invite
   * was already used (e.g. two tabs racing), nothing is stored.
   */
  redeemInvite(t: string, pk: Omit<Passkey, "userId">): User {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const u = this.checkInvite(t);
      if (!u) throw new Error("invite is invalid, expired or already used");
      const r = this.db.prepare("UPDATE invites SET used_at = ? WHERE token_hash = ? AND used_at IS NULL").run(nowIso(), sha256(t));
      if (r.changes !== 1) throw new Error("invite is invalid, expired or already used");
      this.db.prepare("INSERT INTO passkeys (id, user_id, public_key, counter, transports, created_at) VALUES (?, ?, ?, ?, ?, ?)")
        .run(pk.id, u.id, pk.publicKey, pk.counter, JSON.stringify(pk.transports), nowIso());
      this.db.exec("COMMIT");
      return u;
    } catch (e) { this.db.exec("ROLLBACK"); throw e; }
  }

  // ---- Passkeys ----

  passkey(id: string): Passkey | undefined {
    const r = this.db.prepare("SELECT * FROM passkeys WHERE id = ?").get(id) as any;
    return r ? { id: r.id, userId: r.user_id, publicKey: new Uint8Array(r.public_key), counter: r.counter, transports: JSON.parse(r.transports) } : undefined;
  }
  passkeysOf(userId: string): Passkey[] {
    return (this.db.prepare("SELECT id FROM passkeys WHERE user_id = ?").all(userId) as any[]).map((r) => this.passkey(r.id)!);
  }
  recordPasskeyUse(id: string, counter: number) {
    this.db.prepare("UPDATE passkeys SET counter = ?, last_used_at = ? WHERE id = ?").run(counter, nowIso(), id);
  }

  // ---- Sessions ----

  /** Returns the secret session token for the cookie. */
  createSession(userId: string): string {
    const t = token();
    this.db.prepare("INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)").run(sha256(t), userId, nowIso(), plusHours(SESSION_HOURS));
    return t;
  }

  /** The signed-in user for a session token, or undefined if expired, unknown or disabled. */
  sessionUser(t: string | undefined): User | undefined {
    if (!t) return undefined;
    const r = this.db.prepare("SELECT * FROM sessions WHERE token_hash = ?").get(sha256(t)) as any;
    if (!r) return undefined;
    if (r.expires_at <= nowIso()) { this.endSession(t); return undefined; }
    const u = this.user(r.user_id);
    return u && !u.disabled ? u : undefined;
  }

  endSession(t: string) {
    this.db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(sha256(t));
  }
}

function rowToBusiness(r: any): Business {
  return { id: r.id, name: r.name, payoutWallet: r.payout_wallet, joinCode: r.join_code };
}
function rowToUser(r: any): User {
  return {
    id: r.id, email: r.email, name: r.name, role: r.role, businessId: r.business_id, wallet: r.wallet,
    pendingWallet: r.pending_wallet ?? null, pendingWalletAt: r.pending_wallet_at ?? null, status: r.status ?? "active", disabled: r.disabled === 1,
  };
}
