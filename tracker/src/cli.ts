import { writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { loadConfig, type Config } from "./config.ts";
import { viemReader } from "./chain.ts";
import { Ledger, type StoredTransfer } from "./db.ts";
import { Tracker } from "./tracker.ts";
import { AddressBook, formatUnits } from "./classify.ts";
import { describe, rows, toCsv, toRow } from "./report.ts";
import { newStatus, runLive } from "./live.ts";
import { startServer } from "./server.ts";
import { createDemo } from "./demo.ts";

const HELP = `Morcoin USDC tracker (read-only)

Usage: npm run tracker -- <command> [--config path]

Commands:
  watch            Follow the chain live and print new transfers as they finalize
  sync             Catch up once, then exit
  list [--limit n] Show recorded transfers, newest first
  export [--out f] Write all transfers to CSV (default: transfers.csv)
  balances         Ledger balance vs on-chain balance for each wallet
  dashboard        Live web dashboard for managers and owners (also keeps syncing)
    --demo         Use simulated demo data instead of a real chain
    --port n       Port to serve on (default 4000)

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
    demo: { type: "boolean", default: false },
    port: { type: "string", default: "4000" },
    host: { type: "string", default: "127.0.0.1" },
  },
});

const cmd = positionals[0];
if (!cmd || values.help) { console.log(HELP); process.exit(0); }

const demo = cmd === "dashboard" && values.demo ? await createDemo() : null;
const cfg = demo ? demo.cfg : loadConfig(values.config!);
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

async function main() {
  switch (cmd) {
    case "sync": {
      const tracker = new Tracker(cfg, viemReader(cfg.network, cfg.rpcUrl), ledger);
      const r = await tracker.syncOnce();
      printNew(cfg, r.newTransfers);
      printReconciliation(r.reconciliations);
      console.log(`Synced through block ${ledger.checkpoint()}. ${r.newTransfers.length} new transfer(s).`);
      return;
    }
    case "watch": {
      const tracker = new Tracker(cfg, viemReader(cfg.network, cfg.rpcUrl), ledger);
      console.log(`Tracking ${cfg.wallets.length} wallet(s) on ${cfg.network.name}, USDC ${cfg.network.usdc}, ${cfg.confirmations} confirmations`);
      await runLive(tracker, newStatus(true), cfg.pollSeconds, (r) => {
        printNew(cfg, r.newTransfers);
        printReconciliation(r.reconciliations);
      });
      return;
    }
    case "dashboard": {
      const chain = demo ? demo.chain : viemReader(cfg.network, cfg.rpcUrl);
      const tracker = new Tracker(cfg, chain, ledger);
      const status = newStatus(true);
      const port = Number(values.port);
      await startServer({ cfg, ledger, status, demo: !!demo, host: values.host!, port });
      console.log(`Dashboard${demo ? " (DEMO DATA)" : ""}: http://${values.host === "0.0.0.0" ? "localhost" : values.host}:${port}`);
      if (values.host !== "127.0.0.1" && values.host !== "localhost") {
        console.log("!! The dashboard has no login. Anyone who can reach this address can see wallet activity.");
      }
      if (demo) setInterval(() => void demo.tick(), 2000);
      await runLive(tracker, status, cfg.pollSeconds, (r) => {
        printNew(cfg, r.newTransfers.slice(-5));
        printReconciliation(r.reconciliations);
      });
      return;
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
