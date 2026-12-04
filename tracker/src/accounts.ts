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
  /** Where a worker's pay is sent. */
  wallet: Address | null;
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
        CHECK ((role = 'admin') = (business_id IS NULL)),
        CHECK (role != 'worker' OR wallet IS NOT NULL)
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
    `);
  }

  close() { this.db.close(); }

  // ---- Businesses ----

  addBusiness(name: string, payoutWallet: string): Business {
    if (!name.trim()) throw new Error("business name is required");
    const b = { id: randomUUID(), name: name.trim(), payoutWallet: normalizeWallet(payoutWallet) };
    if (this.businessByWallet(b.payoutWallet)) throw new Error(`wallet ${b.payoutWallet} already belongs to a business`);
    this.db.prepare("INSERT INTO businesses (id, name, payout_wallet, created_at) VALUES (?, ?, ?, ?)").run(b.id, b.name, b.payoutWallet, nowIso());
    return b;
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
    if (input.role === "worker" && !input.wallet) throw new Error("workers need a wallet address to be paid to");
    const wallet = input.wallet ? normalizeWallet(input.wallet) : null;
    if (wallet && this.businessByWallet(wallet)) throw new Error(`${wallet} is a business payout wallet, not a personal one`);
    const u: User = { id: randomUUID(), email: normalizeEmail(input.email), name: input.name.trim(), role: input.role, businessId, wallet, disabled: false };
    if (this.userByEmail(u.email)) throw new Error(`${u.email} already has an account`);
    this.db.prepare("INSERT INTO users (id, email, name, role, business_id, wallet, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(u.id, u.email, u.name, u.role, u.businessId, u.wallet, nowIso());
    return u;
  }

  user(id: string): User | undefined {
    const r = this.db.prepare("SELECT * FROM users WHERE id = ?").get(id);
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
    return (this.db.prepare("SELECT * FROM users WHERE business_id = ? AND role = 'worker' ORDER BY name").all(businessId) as any[]).map(rowToUser);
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
  return { id: r.id, name: r.name, payoutWallet: r.payout_wallet };
}
function rowToUser(r: any): User {
  return { id: r.id, email: r.email, name: r.name, role: r.role, businessId: r.business_id, wallet: r.wallet, disabled: r.disabled === 1 };
}
