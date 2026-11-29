import { writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { loadConfig, type Config } from "./config.ts";
import { viemReader } from "./chain.ts";
import { Ledger, type StoredTransfer } from "./db.ts";
import { Tracker } from "./tracker.ts";
import { AddressBook, formatUnits } from "./classify.ts";
import { describe, rows, toCsv, toRow } from "./report.ts";

const HELP = `Morcoin USDC tracker (read-only)

Usage: npm run tracker -- <command> [--config path]

Commands:
  watch            Follow the chain live and print new transfers as they finalize
  sync             Catch up once, then exit
  list [--limit n] Show recorded transfers, newest first
  export [--out f] Write all transfers to CSV (default: transfers.csv)
  balances         Ledger balance vs on-chain balance for each wallet

Options:
  --config path    Address book and settings (default: config/wallets.json)
  RPC URL can be overridden with the MORCOIN_RPC_URL environment variable.`;

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    config: { type: "string", default: "config/wallets.json" },
    limit: { type: "string", default: "50" },
    out: { type: "string", default: "transfers.csv" },
    help: { type: "boolean", short: "h" },
  },
});

const cmd = positionals[0];
if (!cmd || values.help) { console.log(HELP); process.exit(0); }

const cfg = loadConfig(values.config!);
const ledger = new Ledger(cfg.dbPath);

function printNew(cfg: Config, fresh: StoredTransfer[]) {
  const book = new AddressBook(cfg);
  for (const t of fresh) console.log(describe(toRow(cfg, book, t, false)));
}

function printReconciliation(results: Awaited<ReturnType<Tracker["reconcile"]>>) {
  const book = new AddressBook(cfg);
  for (const r of results) {
    if (r.ok) continue;
    console.error(`!! BALANCE MISMATCH at block ${r.block} for ${book.wallet(r.wallet)?.name}: ` +
      `ledger ${formatUnits(r.expected, 6)} vs chain ${formatUnits(r.actual, 6)} USDC. Some activity is not in the ledger.`);
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  switch (cmd) {
    case "sync":
    case "watch": {
      const tracker = new Tracker(cfg, viemReader(cfg.network, cfg.rpcUrl), ledger);
      console.log(`Tracking ${cfg.wallets.length} wallet(s) on ${cfg.network.name}, USDC ${cfg.network.usdc}, ${cfg.confirmations} confirmations`);
      let failures = 0;
      while (true) {
        try {
          const r = await tracker.syncOnce();
          printNew(cfg, r.newTransfers);
          printReconciliation(r.reconciliations);
          if (cmd === "sync") {
            console.log(`Synced through block ${ledger.checkpoint()}. ${r.newTransfers.length} new transfer(s).`);
            return;
          }
          failures = 0;
        } catch (e) {
          if (cmd === "sync") throw e;
          failures++;
          console.error(`sync failed (attempt ${failures}): ${(e as Error).message}`);
        }
        await sleep(Math.min(cfg.pollSeconds * 1000 * 2 ** failures, 5 * 60_000));
      }
    }
    case "list": {
      const rs = rows(cfg, ledger, Number(values.limit));
      if (rs.length === 0) console.log("No transfers recorded yet. Run sync or watch first.");
      for (const r of rs) console.log(describe(r));
      return;
    }
    case "export": {
      const rs = rows(cfg, ledger);
      writeFileSync(values.out!, toCsv(rs));
      console.log(`Wrote ${rs.length} transfer(s) to ${values.out}`);
      return;
    }
    case "balances": {
      const last = ledger.checkpoint();
      if (last === undefined) { console.log("Nothing synced yet."); return; }
      const chain = viemReader(cfg.network, cfg.rpcUrl);
      for (const w of cfg.wallets) {
        const mine = ledger.computedBalance(w.address, last);
        const real = await chain.balanceOf(cfg.network.usdc, w.address, last);
        console.log(`${w.name.padEnd(20)} ledger ${formatUnits(mine, 6).padStart(14)}  chain ${formatUnits(real, 6).padStart(14)}  ${mine === real ? "OK" : "MISMATCH"}`);
      }
      return;
    }
    default:
      console.error(`Unknown command "${cmd}".\n\n${HELP}`);
      process.exitCode = 1;
  }
}

main().catch((e) => { console.error((e as Error).message); process.exitCode = 1; }).finally(() => ledger.close());
