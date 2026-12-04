import type { Config } from "./config.ts";
import type { Ledger, StoredTransfer } from "./db.ts";
import { AddressBook, classify, formatUnits } from "./classify.ts";

export interface Row {
  time: string; // ISO 8601, UTC
  block: string;
  direction: string;
  wallet: string;
  counterparty: string;
  counterpartyKind: string;
  counterpartyAddress: string;
  amountUsdc: string;
  /** Exact amount in the token's smallest unit (USDC: millionths). */
  amountRaw: string;
  gasFeeEth: string;
  flags: string[];
  txHash: string;
  logIndex: number;
  explorer: string;
}

export function toRow(cfg: Config, book: AddressBook, t: StoredTransfer & { feeWei?: bigint | null }, showFee: boolean): Row {
  const c = classify(book, t.from, t.to, t.value);
  return {
    time: new Date(Number(t.blockTime) * 1000).toISOString(),
    block: t.blockNumber.toString(),
    direction: c.direction,
    wallet: c.wallet.name,
    counterparty: c.counterpartyName ?? "UNKNOWN",
    counterpartyKind: c.counterpartyKind ?? "",
    counterpartyAddress: c.counterpartyAddress,
    amountUsdc: formatUnits(t.value, cfg.network.usdcDecimals),
    amountRaw: t.value.toString(),
    gasFeeEth: showFee && t.feeWei != null ? formatUnits(t.feeWei, 18) : "",
    flags: c.flags,
    txHash: t.txHash,
    logIndex: t.logIndex,
    explorer: cfg.network.explorerTxUrl + t.txHash,
  };
}

/**
 * All ledger rows, newest first. A transaction's gas fee is shown on one row
 * only (its first transfer), so a batch payroll's fee is not counted per employee.
 */
export function rows(cfg: Config, ledger: Ledger, limit?: number, allows: (t: StoredTransfer) => boolean = () => true): Row[] {
  const book = new AddressBook(cfg);
  const all = ledger.transfers().filter(allows);
  const firstLog = new Map<string, number>();
  for (const t of all) firstLog.set(t.txHash, Math.min(firstLog.get(t.txHash) ?? Infinity, t.logIndex));
  const out = all.map((t) => toRow(cfg, book, t, firstLog.get(t.txHash) === t.logIndex));
  return limit ? out.slice(0, limit) : out;
}

const COLUMNS: (keyof Row)[] = [
  "time", "block", "direction", "wallet", "counterparty", "counterpartyKind", "counterpartyAddress",
  "amountUsdc", "gasFeeEth", "flags", "txHash", "logIndex", "explorer",
];

function csvCell(v: unknown): string {
  let s = Array.isArray(v) ? v.join("; ") : String(v);
  // Stop spreadsheet apps from treating names as formulas.
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCsv(rs: Row[]): string {
  const lines = [COLUMNS.join(",")];
  // Oldest first reads like a bank statement.
  for (const r of [...rs].reverse()) lines.push(COLUMNS.map((c) => csvCell(r[c])).join(","));
  return lines.join("\n") + "\n";
}

export function describe(r: Row): string {
  const arrow = r.direction === "incoming" ? `${r.counterparty} -> ${r.wallet}` : `${r.wallet} -> ${r.counterparty}`;
  const tag = { incoming: "IN ", outgoing: "OUT", internal: "INT" }[r.direction];
  const warn = r.flags.length ? `  !! ${r.flags.join(", ")}` : "";
  return `${r.time}  ${tag}  ${r.amountUsdc.padStart(12)} USDC  ${arrow}  ${r.txHash.slice(0, 10)}…${warn}`;
}
