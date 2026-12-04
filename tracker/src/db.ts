// Local ledger. Stores only facts read from the chain; names and categories
// are applied when reading, so editing the address book relabels history.

import { DatabaseSync } from "node:sqlite";
import type { Address } from "./config.ts";
import type { RawTransfer, TxFee } from "./chain.ts";

export interface StoredTransfer extends RawTransfer {
  blockTime: bigint;
}

export interface Reconciliation {
  block: bigint;
  wallet: Address;
  expected: bigint;
  actual: bigint;
  ok: boolean;
}

export class Ledger {
  readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS transfers (
        tx_hash TEXT NOT NULL,
        log_index INTEGER NOT NULL,
        block_number INTEGER NOT NULL,
        block_time INTEGER NOT NULL,
        from_address TEXT NOT NULL,
        to_address TEXT NOT NULL,
        amount_raw TEXT NOT NULL,
        PRIMARY KEY (tx_hash, log_index)
      );
      CREATE INDEX IF NOT EXISTS transfers_block ON transfers (block_number, log_index);
      CREATE TABLE IF NOT EXISTS tx_fees (
        tx_hash TEXT PRIMARY KEY,
        payer_address TEXT NOT NULL,
        fee_wei TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS opening_balances (
        wallet_address TEXT PRIMARY KEY,
        block_number INTEGER NOT NULL,
        amount_raw TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS reconciliations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        block_number INTEGER NOT NULL,
        wallet_address TEXT NOT NULL,
        expected_raw TEXT NOT NULL,
        actual_raw TEXT NOT NULL,
        ok INTEGER NOT NULL,
        checked_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
    `);
  }

  close() { this.db.close(); }

  getMeta(key: string): string | undefined {
    return (this.db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as any)?.value;
  }
  setMeta(key: string, value: string) {
    this.db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
  }

  /** Last block fully processed, or undefined before the first sync. */
  checkpoint(): bigint | undefined {
    const v = this.getMeta("last_block");
    return v === undefined ? undefined : BigInt(v);
  }

  hasFee(txHash: string): boolean {
    return this.db.prepare("SELECT 1 FROM tx_fees WHERE tx_hash = ?").get(txHash) !== undefined;
  }

  /**
   * Records one scanned block range atomically: either all of its transfers,
   * fees and the new checkpoint are saved, or none are. `toBlock` null saves
   * without moving the checkpoint (used when back-filling a new wallet). Returns transfers that
   * were new (re-scanning a range never creates duplicates).
   */
  commitRange(toBlock: bigint | null, transfers: StoredTransfer[], fees: Map<string, TxFee>): StoredTransfer[] {
    const insert = this.db.prepare(`INSERT OR IGNORE INTO transfers
      (tx_hash, log_index, block_number, block_time, from_address, to_address, amount_raw)
      VALUES (?, ?, ?, ?, ?, ?, ?)`);
    const insertFee = this.db.prepare("INSERT OR IGNORE INTO tx_fees (tx_hash, payer_address, fee_wei) VALUES (?, ?, ?)");
    const fresh: StoredTransfer[] = [];
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const t of transfers) {
        const r = insert.run(t.txHash, t.logIndex, Number(t.blockNumber), Number(t.blockTime), t.from, t.to, t.value.toString());
        if (r.changes > 0) fresh.push(t);
      }
      for (const [hash, f] of fees) insertFee.run(hash, f.payer, f.feeWei.toString());
      if (toBlock !== null) this.setMeta("last_block", toBlock.toString());
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
    return fresh;
  }

  setOpeningBalance(wallet: Address, block: bigint, amount: bigint) {
    this.db.prepare("INSERT OR IGNORE INTO opening_balances (wallet_address, block_number, amount_raw) VALUES (?, ?, ?)")
      .run(wallet, Number(block), amount.toString());
  }

  openingBalance(wallet: Address): bigint | undefined {
    const r = this.db.prepare("SELECT amount_raw FROM opening_balances WHERE wallet_address = ?").get(wallet) as any;
    return r ? BigInt(r.amount_raw) : undefined;
  }

  /** Balance implied by the ledger: opening balance + received - sent, up to `block`. */
  computedBalance(wallet: Address, block: bigint): bigint {
    let bal = this.openingBalance(wallet) ?? 0n;
    const rows = this.db.prepare(
      "SELECT from_address, to_address, amount_raw FROM transfers WHERE block_number <= ? AND (from_address = ? OR to_address = ?)",
    ).all(Number(block), wallet, wallet) as any[];
    for (const r of rows) {
      const v = BigInt(r.amount_raw);
      if (r.to_address === wallet) bal += v;
      if (r.from_address === wallet) bal -= v;
    }
    return bal;
  }

  recordReconciliation(r: Reconciliation) {
    this.db.prepare("INSERT INTO reconciliations (block_number, wallet_address, expected_raw, actual_raw, ok) VALUES (?, ?, ?, ?, ?)")
      .run(Number(r.block), r.wallet, r.expected.toString(), r.actual.toString(), r.ok ? 1 : 0);
  }

  /** Most recent balance check for each wallet. */
  latestReconciliations(): (Reconciliation & { checkedAt: string })[] {
    const rs = this.db.prepare(`SELECT r.* FROM reconciliations r
      JOIN (SELECT wallet_address, MAX(id) AS id FROM reconciliations GROUP BY wallet_address) m ON m.id = r.id`).all() as any[];
    return rs.map((r) => ({
      block: BigInt(r.block_number),
      wallet: r.wallet_address,
      expected: BigInt(r.expected_raw),
      actual: BigInt(r.actual_raw),
      ok: r.ok === 1,
      checkedAt: r.checked_at.replace(" ", "T") + "Z",
    }));
  }

  transfers(limit?: number): (StoredTransfer & { feeWei: bigint | null; feePayer: Address | null })[] {
    const sql = `SELECT t.*, f.fee_wei, f.payer_address FROM transfers t LEFT JOIN tx_fees f ON f.tx_hash = t.tx_hash
      ORDER BY t.block_number DESC, t.log_index DESC ${limit ? "LIMIT " + Math.floor(limit) : ""}`;
    return (this.db.prepare(sql).all() as any[]).map((r) => ({
      txHash: r.tx_hash,
      logIndex: r.log_index,
      blockNumber: BigInt(r.block_number),
      blockTime: BigInt(r.block_time),
      from: r.from_address,
      to: r.to_address,
      value: BigInt(r.amount_raw),
      feeWei: r.fee_wei === null ? null : BigInt(r.fee_wei),
      feePayer: r.payer_address,
    }));
  }
}
