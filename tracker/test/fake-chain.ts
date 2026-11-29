import type { Address } from "../src/config.ts";
import type { ChainReader, RawTransfer, TxFee } from "../src/chain.ts";

/** In-memory chain: tokens, balances and transfers, queryable like an RPC node. */
export class FakeChain implements ChainReader {
  height = 0n;
  logs: (RawTransfer & { token: Address })[] = [];
  initial = new Map<string, bigint>(); // `${token}:${holder}` -> balance at block 0
  fees = new Map<string, TxFee>();
  /** Balance changes that happen without a Transfer event (simulates missed data). */
  hidden: { token: Address; holder: Address; block: bigint; delta: bigint }[] = [];
  calls = { transfers: 0, txFee: 0 };
  failNext = 0;
  private nextLog = new Map<string, number>();

  fund(token: Address, holder: Address, amount: bigint) {
    this.initial.set(`${token}:${holder}`.toLowerCase(), amount);
  }

  transfer(token: Address, from: Address, to: Address, value: bigint, opts: { block?: bigint | number; tx?: `0x${string}`; payer?: Address; feeWei?: bigint } = {}) {
    const blockNumber = BigInt(opts.block ?? this.height);
    const txHash = opts.tx ?? (`0x${(this.logs.length + 1).toString(16).padStart(64, "0")}` as `0x${string}`);
    const logIndex = this.nextLog.get(txHash) ?? 0;
    this.nextLog.set(txHash, logIndex + 1);
    this.logs.push({ token, blockNumber, txHash, logIndex, from, to, value });
    if (!this.fees.has(txHash)) this.fees.set(txHash, { payer: opts.payer ?? from, feeWei: opts.feeWei ?? 1000n });
    return txHash;
  }

  async head() {
    if (this.failNext > 0) { this.failNext--; throw new Error("simulated RPC outage"); }
    return this.height;
  }

  async transfers(token: Address, fromBlock: bigint, toBlock: bigint, wallets: Address[]) {
    this.calls.transfers++;
    const ws = new Set(wallets.map((w) => w.toLowerCase()));
    return this.logs
      .filter((l) => l.token.toLowerCase() === token.toLowerCase())
      .filter((l) => l.blockNumber >= fromBlock && l.blockNumber <= toBlock)
      .filter((l) => ws.has(l.from.toLowerCase()) || ws.has(l.to.toLowerCase()))
      .map(({ token: _t, ...l }) => l);
  }

  async blockTime(block: bigint) { return 1_764_000_000n + block * 2n; }

  async txFee(hash: `0x${string}`) {
    this.calls.txFee++;
    const f = this.fees.get(hash);
    if (!f) throw new Error("unknown tx");
    return f;
  }

  async balanceOf(token: Address, holder: Address, block: bigint) {
    let bal = this.initial.get(`${token}:${holder}`.toLowerCase()) ?? 0n;
    const h = holder.toLowerCase();
    for (const l of this.logs) {
      if (l.token.toLowerCase() !== token.toLowerCase() || l.blockNumber > block) continue;
      if (l.to.toLowerCase() === h) bal += l.value;
      if (l.from.toLowerCase() === h) bal -= l.value;
    }
    for (const x of this.hidden) {
      if (x.token.toLowerCase() === token.toLowerCase() && x.holder.toLowerCase() === h && x.block <= block) bal += x.delta;
    }
    return bal;
  }
}
