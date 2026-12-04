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
import { Accounts, INVITE_HOURS, ROLES, type Role } from "./accounts.ts";

const HELP = `Morcoin USDC tracker (read-only)

Usage: npm run tracker -- <command> [--config path]

Commands:
  watch            Follow the chain live and print new transfers as they finalize
  sync             Catch up once, then exit
  list [--limit n] Show recorded transfers, newest first
  export [--out f] Write all transfers to CSV (default: transfers.csv)
  balances         Ledger balance vs on-chain balance for each wallet
  dashboard        Live web dashboard with sign-in (also keeps syncing)
    --demo         Use simulated demo data and demo accounts
    --port n       Port to serve on (default 4000)
    --origin url   Public address people open (default http://localhost:<port>)

Accounts (Morcoin staff only; run on the server):
  accounts list
  accounts add-business --name "Bean There Coffee" --wallet 0x…
  accounts add-person --email a@b.com --name "Maya Johnson" --role worker|manager|admin
                      [--business "Bean There Coffee"] [--wallet 0x…]   (prints an invite link)
  accounts invite --email a@b.com     New invite link, e.g. to add a passkey on a new phone
  accounts disable --email a@b.com    Blocks sign-in immediately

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
    origin: { type: "string" },
    email: { type: "string" },
    name: { type: "string" },
    role: { type: "string" },
    business: { type: "string" },
    wallet: { type: "string" },
  },
});

const cmd = positionals[0];
if (!cmd || values.help) { console.log(HELP); process.exit(0); }

const demo = cmd === "dashboard" && values.demo ? await createDemo() : null;
const cfg = demo ? demo.cfg : loadConfig(values.config!);
const ledger = new Ledger(cfg.dbPath);
const origin = values.origin ?? `http://localhost:${values.port}`;
const inviteLink = (token: string) => `${origin.replace(/\/$/, "")}/invite#${token}`;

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
      const accounts = new Accounts(cfg.accountsDbPath);
      const status = newStatus(true);
      const port = Number(values.port);
      if (!origin.startsWith("https://") && !/^http:\/\/localhost(:\d+)?\/?$/.test(origin)) {
        throw new Error(`--origin must be https:// (passkeys require it), or http://localhost for local use. Got ${origin}`);
      }
      await startServer({ cfg, ledger, accounts, status, demo: !!demo, host: values.host!, port, origin });
      console.log(`Dashboard${demo ? " (DEMO DATA)" : ""}: ${origin}`);
      if (demo) {
        console.log("\nDemo sign-in links (each works once; open in a private window to try another person):");
        for (const i of demo.setupAccounts(accounts)) console.log(`  ${i.label}:\n    ${inviteLink(i.token)}`);
        console.log("");
      } else {
        if (accounts.users().length === 0) {
          console.log("No accounts yet. Create the first Morcoin admin:\n  npm run tracker -- accounts add-person --role admin --email you@morcoin.com --name \"Your Name\"");
        }
        warnUntrackedPayoutWallets(accounts);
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
    case "accounts": {
      const accounts = new Accounts(cfg.accountsDbPath);
      try { accountsCommand(accounts, positionals[1]); } finally { accounts.close(); }
      return;
    }
    default:
      console.error(`Unknown command "${cmd}".\n\n${HELP}`);
      process.exitCode = 1;
  }
}

/** A business's payout wallet must be in the tracker config, or its activity is never recorded. */
function warnUntrackedPayoutWallets(accounts: Accounts) {
  const tracked = new Set(cfg.wallets.map((w) => w.address.toLowerCase()));
  for (const b of accounts.businesses()) {
    if (!tracked.has(b.payoutWallet.toLowerCase())) {
      console.log(`!! ${b.name}'s payout wallet ${b.payoutWallet} isn't in ${values.config}. Add it under "wallets" so its activity is tracked.`);
    }
  }
}

function need(v: string | undefined, flag: string): string {
  if (!v) throw new Error(`missing --${flag}`);
  return v;
}

function accountsCommand(accounts: Accounts, sub: string | undefined) {
  const printInvite = (email: string, token: string) =>
    console.log(`Invite for ${email} (works once, expires in ${INVITE_HOURS} hours). Send it privately:\n  ${inviteLink(token)}`);
  switch (sub) {
    case "list": {
      const biz = new Map(accounts.businesses().map((b) => [b.id, b]));
      for (const b of biz.values()) console.log(`Business  ${b.name.padEnd(28)} payout wallet ${b.payoutWallet}`);
      for (const u of accounts.users()) {
        const where = u.businessId ? biz.get(u.businessId)?.name : "Morcoin";
        const keys = accounts.passkeysOf(u.id).length;
        console.log(`${u.role.padEnd(8)}  ${u.name.padEnd(20)} ${u.email.padEnd(28)} ${String(where).padEnd(20)} ${keys ? `${keys} passkey(s)` : "not set up"}${u.disabled ? "  DISABLED" : ""}${u.wallet ? `  pays to ${u.wallet}` : ""}`);
      }
      return;
    }
    case "add-business": {
      const b = accounts.addBusiness(need(values.name, "name"), need(values.wallet, "wallet"));
      console.log(`Added ${b.name}.`);
      warnUntrackedPayoutWallets(accounts);
      return;
    }
    case "add-person": {
      const role = need(values.role, "role") as Role;
      if (!ROLES.includes(role)) throw new Error(`--role must be one of ${ROLES.join(", ")}`);
      let businessId: string | null = null;
      if (role !== "admin") {
        const b = accounts.findBusiness(need(values.business, "business"));
        if (!b) throw new Error(`no business matches "${values.business}". See: accounts list`);
        businessId = b.id;
      }
      const u = accounts.addUser({ email: need(values.email, "email"), name: need(values.name, "name"), role, businessId, wallet: values.wallet ?? null });
      printInvite(u.email, accounts.createInvite(u.id));
      return;
    }
    case "invite": {
      const u = accounts.userByEmail(need(values.email, "email"));
      if (!u) throw new Error(`no account for ${values.email}`);
      printInvite(u.email, accounts.createInvite(u.id));
      return;
    }
    case "disable": {
      const u = accounts.userByEmail(need(values.email, "email"));
      if (!u) throw new Error(`no account for ${values.email}`);
      accounts.disableUser(u.id);
      console.log(`${u.email} can no longer sign in. Their sessions and open invites were cancelled.`);
      return;
    }
    default:
      throw new Error(`Unknown accounts command "${sub ?? ""}". Use list, add-business, add-person, invite or disable.`);
  }
}

main().catch((e) => { console.error((e as Error).message); process.exitCode = 1; }).finally(() => ledger.close());
