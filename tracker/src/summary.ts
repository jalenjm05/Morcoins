// Builds everything the dashboard shows from the ledger. Plain-language text is
// produced here (not in the browser) so it is tested and consistent.

import type { Config } from "./config.ts";
import type { Ledger } from "./db.ts";
import { formatUnits } from "./classify.ts";
import { rows, type Row } from "./report.ts";
import type { Scope } from "./scope.ts";

export interface SyncStatus {
  /** Whether a live sync loop is running in this process. */
  live: boolean;
  lastAttemptAt: string | null;
  lastSuccessAt: string | null;
  lastError: string | null;
  consecutiveFailures: number;
}

export interface AttentionItem {
  severity: "critical" | "warning";
  title: string;
  detail: string;
  time: string | null;
  txHash: string | null;
  explorer: string | null;
}

export interface WalletCard {
  name: string;
  kind: string;
  address: string;
  balanceRaw: string;
  balance: string;
  matchesChain: boolean | null; // null = not checked yet
  checkedAt: string | null;
}

export interface Summary {
  generatedAt: string;
  /** Who is looking and how much they may see. Absent only for unscoped (tests/CLI) summaries. */
  viewer: (Scope["viewer"] & { scope: Scope["kind"] }) | null;
  demo: boolean;
  network: { name: string; isTestnet: boolean; token: string; confirmations: number };
  status: SyncStatus & { syncedThroughBlock: string | null };
  health: { ok: boolean; headline: string; detail: string };
  totalBalanceRaw: string;
  wallets: WalletCard[];
  attention: AttentionItem[];
  transfers: Row[];
}

const FLAG_TEXT: Record<string, (r: Row, arg: string) => { severity: AttentionItem["severity"]; title: string; detail: string }> = {
  lookalike_of: (r, name) => ({
    severity: "critical",
    title: `Possible scam: address imitating ${name}`,
    detail: `An unknown address made to look like ${name}'s ${r.direction === "incoming" ? "sent" : "received"} ${r.amountUsdc} USDC ` +
      `${r.direction === "incoming" ? "to" : "from"} ${r.wallet}. Never copy addresses from this transfer. Always pay from the saved address book.`,
  }),
  unknown_counterparty: (r) => ({
    severity: "warning",
    title: r.direction === "incoming" ? `Payment from an unknown sender` : `Payment to an unknown recipient`,
    detail: `${r.amountUsdc} USDC ${r.direction === "incoming" ? "came into" : "left"} ${r.wallet} ` +
      `${r.direction === "incoming" ? "from" : "to"} ${r.counterpartyAddress}, which isn't in the address book. ` +
      `If you recognize it, add it to the address book; otherwise look into it.`,
  }),
};

export function attentionFor(r: Row, explorerBase: string): AttentionItem | null {
  const flags = r.flags;
  // The most serious flag describes the transfer; others are implied by it.
  const order = ["lookalike_of", "unknown_counterparty"];
  for (const key of order) {
    const f = flags.find((x) => x === key || x.startsWith(key + ":"));
    if (f) {
      const t = FLAG_TEXT[key](r, f.split(":").slice(1).join(":"));
      return { ...t, time: r.time, txHash: r.txHash, explorer: explorerBase + r.txHash };
    }
  }
  return null;
}

export function buildSummary(baseCfg: Config, ledger: Ledger, status: SyncStatus, demo = false, scope?: Scope): Summary {
  const cfg = scope ? scope.cfg : baseCfg;
  const isWorker = scope?.kind === "worker";
  const last = ledger.checkpoint();
  const recs = new Map(ledger.latestReconciliations().map((r) => [r.wallet, r]));
  const dec = cfg.network.usdcDecimals;

  // Workers see payments, not wallet balances or company-wide checks.
  const wallets: WalletCard[] = isWorker ? [] : cfg.wallets.map((w) => {
    const bal = last === undefined ? 0n : ledger.computedBalance(w.address, last);
    const rec = recs.get(w.address);
    return {
      name: w.name, kind: w.kind, address: w.address,
      balanceRaw: bal.toString(), balance: formatUnits(bal, dec),
      matchesChain: rec ? rec.ok : null,
      checkedAt: rec ? rec.checkedAt : null,
    };
  });
  const total = wallets.reduce((s, w) => s + BigInt(w.balanceRaw), 0n);

  const transfers = rows(cfg, ledger, undefined, scope?.allows).map((r) => (isWorker ? { ...r, gasFeeEth: "" } : r));

  const attention: AttentionItem[] = [];
  for (const w of wallets) {
    if (w.matchesChain === false) {
      const rec = recs.get(w.address as `0x${string}`)!;
      attention.push({
        severity: "critical",
        title: `${w.name}: our records don't match the blockchain`,
        detail: `Our ledger says ${formatUnits(rec.expected, dec)} USDC but the blockchain says ${formatUnits(rec.actual, dec)} USDC ` +
          `(a difference of ${formatUnits(rec.actual - rec.expected, dec)}). Some money moved in a way the tracker didn't record. Check this before making payments.`,
        time: rec.checkedAt, txHash: null, explorer: null,
      });
    }
  }
  if (!isWorker) {
    for (const r of transfers) {
      const a = attentionFor(r, cfg.network.explorerTxUrl);
      if (a) attention.push(a);
    }
  }

  const mismatched = wallets.filter((w) => w.matchesChain === false);
  const unchecked = wallets.filter((w) => w.matchesChain === null);
  let health: Summary["health"];
  if (isWorker) {
    health = status.consecutiveFailures > 0
      ? { ok: false, headline: "Updates are delayed", detail: "We can't reach the blockchain right now. Your payments are safe; new ones will appear as soon as we reconnect." }
      : { ok: true, headline: "Your pay is up to date", detail: "Every payment below is confirmed on the blockchain. Tap Proof to see its public record." };
  } else if (mismatched.length) {
    health = { ok: false, headline: "Our records don't match the blockchain", detail: `${mismatched.map((w) => w.name).join(", ")} ${mismatched.length === 1 ? "has" : "have"} a balance difference. See "Needs attention".` };
  } else if (status.consecutiveFailures > 0 && status.lastError) {
    health = { ok: false, headline: "Can't reach the blockchain right now", detail: `Showing the last data we have. The tracker keeps retrying automatically. (${status.lastError.split("\n")[0]})` };
  } else if (unchecked.length) {
    health = { ok: true, headline: "Getting started", detail: "The tracker is catching up with the blockchain. Balances will be checked shortly." };
  } else {
    health = { ok: true, headline: "Everything checks out", detail: wallets.length === 1 ? "Our records match the blockchain." : `Our records match the blockchain for all ${wallets.length} wallets.` };
  }

  return {
    generatedAt: new Date().toISOString(),
    viewer: scope ? { ...scope.viewer, scope: scope.kind } : null,
    demo,
    network: { name: cfg.network.name, isTestnet: cfg.network.name !== "base", token: cfg.network.usdc, confirmations: cfg.confirmations },
    status: { ...status, syncedThroughBlock: last === undefined ? null : last.toString() },
    health,
    totalBalanceRaw: total.toString(),
    wallets,
    attention,
    transfers,
  };
}
