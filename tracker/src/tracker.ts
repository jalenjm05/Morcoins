// The sync engine. Same chain data in, same ledger out, every time.

import type { Address, Config } from "./config.ts";
import type { ChainReader, TxFee } from "./chain.ts";
import type { Ledger, Reconciliation, StoredTransfer } from "./db.ts";

export interface SyncResult {
  fromBlock: bigint;
  toBlock: bigint;
  newTransfers: StoredTransfer[];
  reconciliations: Reconciliation[];
}

export class Tracker {
  readonly cfg: Config;
  readonly chain: ChainReader;
  readonly ledger: Ledger;
  readonly walletAddrs: Address[];

  constructor(cfg: Config, chain: ChainReader, ledger: Ledger) {
    this.cfg = cfg;
    this.chain = chain;
    this.ledger = ledger;
    this.walletAddrs = cfg.wallets.map((w) => w.address);
    this.checkLedgerMatchesConfig();
  }

  /** Wallets added to the config since the ledger last caught up; their history is back-filled. */
  private newWallets: Address[] = [];

  /**
   * A ledger is tied to one network, token and start block. If any of these
   * changed, its history would be wrong, so refuse instead of silently
   * producing wrong books. New wallets are fine: their history is back-filled
   * (onboarding a business). Removing a wallet is refused, because its past
   * activity would silently vanish from the books. The ledger can always be
   * rebuilt from the chain by deleting the database file.
   */
  private checkLedgerMatchesConfig() {
    const want = {
      network: this.cfg.network.name,
      token: this.cfg.network.usdc,
      start_block: this.cfg.startBlock.toString(),
    };
    const known = this.ledger.getMeta("wallets");
    if (known === undefined) {
      this.ledger.setMeta("wallets", [...this.walletAddrs].sort().join(","));
    } else {
      const had = known.split(",").filter(Boolean);
      const removed = had.filter((w) => !this.walletAddrs.includes(w as Address));
      if (removed.length) {
        throw new Error(
          `ledger ${this.cfg.dbPath} tracks wallet(s) no longer in the config: ${removed.join(", ")}.\n` +
          `Put them back, or delete the database file to rebuild it from the chain without them.`,
        );
      }
      this.newWallets = this.walletAddrs.filter((w) => !had.includes(w));
    }
    for (const [k, v] of Object.entries(want)) {
      const have = this.ledger.getMeta(k);
      if (have === undefined) this.ledger.setMeta(k, v);
      else if (have !== v) {
        throw new Error(
          `ledger ${this.cfg.dbPath} was built with a different ${k}.\n  ledger: ${have}\n  config: ${v}\n` +
          `Delete the database file to rebuild it from the chain, or point dbPath at a new file.`,
        );
      }
    }
  }

  /** Reads opening balances once, just before startBlock. */
  private async ensureOpeningBalances() {
    const at = this.cfg.startBlock - 1n;
    for (const w of this.walletAddrs) {
      if (this.ledger.openingBalance(w) !== undefined) continue;
      const bal = at < 0n ? 0n : await this.chain.balanceOf(this.cfg.network.usdc, w, at);
      this.ledger.setOpeningBalance(w, at, bal);
    }
  }

  /** Scans every final block not yet processed. Safe to call repeatedly or after a crash. */
  async syncOnce(): Promise<SyncResult> {
    await this.ensureOpeningBalances();
    await this.backfillNewWallets();
    const head = await this.chain.head();
    const safeHead = head - BigInt(this.cfg.confirmations);
    const last = this.ledger.checkpoint();
    const fromBlock = last === undefined ? this.cfg.startBlock : last + 1n;

    const result: SyncResult = { fromBlock, toBlock: fromBlock - 1n, newTransfers: [], reconciliations: [] };
    if (safeHead < fromBlock) return result;

    for (let start = fromBlock; start <= safeHead; start += this.cfg.maxBlockRange) {
      const end = start + this.cfg.maxBlockRange - 1n < safeHead ? start + this.cfg.maxBlockRange - 1n : safeHead;
      const fresh = await this.scanRange(start, end);
      result.newTransfers.push(...fresh);
      result.toBlock = end;
    }

    result.reconciliations = await this.reconcile(result.toBlock);
    return result;
  }

  /**
   * Scans already-processed blocks for wallets added since the last run, so a
   * newly onboarded wallet's books are complete. Safe to interrupt: the wallet
   * list is only updated once the back-fill finishes, and re-scanning never
   * creates duplicates.
   */
  private async backfillNewWallets() {
    if (this.newWallets.length === 0) return;
    const last = this.ledger.checkpoint();
    if (last !== undefined) {
      for (let start = this.cfg.startBlock; start <= last; start += this.cfg.maxBlockRange) {
        const end = start + this.cfg.maxBlockRange - 1n < last ? start + this.cfg.maxBlockRange - 1n : last;
        await this.scanRange(start, end, this.newWallets, false);
      }
    }
    this.ledger.setMeta("wallets", [...this.walletAddrs].sort().join(","));
    this.newWallets = [];
  }

  private async scanRange(start: bigint, end: bigint, wallets: Address[] = this.walletAddrs, advance = true): Promise<StoredTransfer[]> {
    const token = this.cfg.network.usdc;
    const raw = await this.chain.transfers(token, start, end, wallets);
    const ours = new Set(this.walletAddrs.map((a) => a.toLowerCase()));

    const times = new Map<bigint, bigint>();
    const stored: StoredTransfer[] = [];
    for (const t of raw) {
      if (t.blockNumber < start || t.blockNumber > end) throw new Error(`RPC returned block ${t.blockNumber} outside ${start}-${end}`);
      if (!wallets.some((w) => w.toLowerCase() === t.from.toLowerCase() || w.toLowerCase() === t.to.toLowerCase())) throw new Error(`RPC returned unrelated transfer ${t.txHash}`);
      if (!times.has(t.blockNumber)) times.set(t.blockNumber, await this.chain.blockTime(t.blockNumber));
      stored.push({ ...t, from: normalize(t.from, this.walletAddrs), to: normalize(t.to, this.walletAddrs), blockTime: times.get(t.blockNumber)! });
    }
    stored.sort((a, b) => (a.blockNumber === b.blockNumber ? a.logIndex - b.logIndex : a.blockNumber < b.blockNumber ? -1 : 1));

    // Gas fees: only for transactions one of our wallets paid for.
    const fees = new Map<string, TxFee>();
    for (const t of stored) {
      if (!ours.has(t.from.toLowerCase()) || fees.has(t.txHash) || this.ledger.hasFee(t.txHash)) continue;
      const fee = await this.chain.txFee(t.txHash);
      if (ours.has(fee.payer.toLowerCase())) fees.set(t.txHash, { payer: normalize(fee.payer, this.walletAddrs), feeWei: fee.feeWei });
    }

    return this.ledger.commitRange(advance ? end : null, stored, fees);
  }

  /** Compares each wallet's ledger balance with its real on-chain balance. */
  async reconcile(block: bigint): Promise<Reconciliation[]> {
    const out: Reconciliation[] = [];
    for (const w of this.walletAddrs) {
      const expected = this.ledger.computedBalance(w, block);
      const actual = await this.chain.balanceOf(this.cfg.network.usdc, w, block);
      const r = { block, wallet: w, expected, actual, ok: expected === actual };
      this.ledger.recordReconciliation(r);
      out.push(r);
    }
    return out;
  }
}

/** Store our own wallet addresses in their configured (checksummed) form. */
function normalize(a: Address, wallets: Address[]): Address {
  return wallets.find((w) => w.toLowerCase() === a.toLowerCase()) ?? a;
}
