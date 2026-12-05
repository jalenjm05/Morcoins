import { readFileSync, writeFileSync } from "node:fs";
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
import { Earnings } from "./earnings.ts";
import { analyzeFile } from "./sheet.ts";
import { CONNECTORS } from "./connectors.ts";
import { formatHours, formatUsd, parseMoney } from "./money.ts";
import { FREQUENCIES, Payroll, type DeductionItem, type Frequency } from "./payroll.ts";

/** --item "Health insurance=50.00" or --item "401(k)=5%" */
function parseItems(list: string[] | undefined): DeductionItem[] {
  return (list ?? []).map((raw) => {
    const i = raw.lastIndexOf("=");
    if (i <= 0) throw new Error(`--item "${raw}": use "Name=50.00" (per paycheck) or "Name=5%" (of gross)`);
    const name = raw.slice(0, i).trim(), v = raw.slice(i + 1).trim();
    if (v.endsWith("%")) {
      const m = /^(\d{1,3})(?:\.(\d{1,2}))?%$/.exec(v);
      if (!m) throw new Error(`--item "${raw}": bad percent`);
      return { name, percentBps: Number(m[1]) * 100 + Number((m[2] ?? "").padEnd(2, "0")) };
    }
    const a = parseMoney(v);
    if (a === null) throw new Error(`--item "${raw}": bad amount`);
    return { name, perPaycheck: a };
  });
}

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
                      Workers usually sign themselves up at /join/<join code> instead.
  accounts invite --email a@b.com     New invite link, e.g. to add a passkey on a new phone
  accounts disable --email a@b.com    Blocks sign-in immediately

Approved earnings (Morcoin staff; managers use the Import page instead):
  earnings import --business "Bean There Coffee" --file hours.csv [--date 2026-12-04] [--commit]
                      Check a spreadsheet's math; with --commit, approve the clean rows
  earnings list [--business …]
  earnings api-key --business … [--name "Gusto via Zapier"]   Key for systems that send hours
  earnings link --business … --source square --external-id TM_123 --email maya@…
  earnings connectors   Which systems can send hours today

Pay periods and paychecks (Morcoin staff):
  payroll schedule --business … --frequency weekly|biweekly|semimonthly|monthly --anchor 2026-11-29
                   --payday-lag 5 [--access 90] [--withholding 30]
                   Pay calendar, the share of estimated take-home pay workers can pull early,
                   and the withholding assumed until a worker has confirmed paychecks
  payroll worker --email … [--withholding 0] [--deductions 25.00]   Per-worker estimate settings
  payroll rate --email … --gross 1600.00 --taxes 286.00 --net 1184.00
               [--item "Health insurance=50.00" --item "401(k)=5%"] [--deductions 130.00]
                  Worker's taxes and deductions, from a regular paycheck the business already ran
  payroll deductions --email … --item "Wage garnishment=200.00" …   Replace the deduction list
  payroll show --email … [--date 2026-12-04]      A worker's paycheck: estimate, pulled, what's left
  payroll confirm --business … --email … --date <period end> --gross 418.00 --net 329.82
                  [--taxes 63.18] [--deductions 25.00]   Final numbers from payroll; settles the paycheck
  payroll due [--date …]                          Paychecks with money left to send on payday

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
    file: { type: "string" },
    date: { type: "string" },
    commit: { type: "boolean", default: false },
    source: { type: "string" },
    "external-id": { type: "string" },
    frequency: { type: "string" },
    anchor: { type: "string" },
    "payday-lag": { type: "string" },
    access: { type: "string" },
    withholding: { type: "string" },
    deductions: { type: "string" },
    gross: { type: "string" },
    net: { type: "string" },
    taxes: { type: "string" },
    item: { type: "string", multiple: true },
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
      const earnings = new Earnings(accounts);
      await startServer({ cfg, ledger, accounts, earnings, status, demo: !!demo, host: values.host!, port, origin });
      console.log(`Dashboard${demo ? " (DEMO DATA)" : ""}: ${origin}`);
      if (demo) {
        console.log("\nDemo sign-in links (each works once; open in a private window to try another person):");
        for (const i of demo.setupAccounts(accounts)) console.log(`  ${i.label}:\n    ${inviteLink(i.token)}`);
        const bean = accounts.findBusiness("Bean There Coffee")!;
        const payroll = new Payroll(earnings);
        for (const b of accounts.businesses()) {
          if (!payroll.schedule(b.id)) payroll.setSchedule({ businessId: b.id, frequency: "biweekly", anchor: "2026-11-29", paydayLagDays: 5, accessBps: 9000, defaultWithholdingBps: 3000 });
        }
        console.log("\nNew workers can sign themselves up (codes are printed here instead of emailed in the demo):");
        for (const b of accounts.businesses()) console.log(`  ${b.name}: ${origin}/join/${b.joinCode}`);
        console.log(`\nManagers can upload examples/timesheet-clean.csv or examples/timesheet-with-mistakes.csv at ${origin}/import`);
        console.log(`Demo API key for Bean There Coffee (shown once):\n  ${earnings.createApiKey(bean.id, "demo")}`);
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
    case "earnings": {
      const accounts = new Accounts(cfg.accountsDbPath);
      try { await earningsCommand(accounts, new Earnings(accounts), positionals[1]); } finally { accounts.close(); }
      return;
    }
    case "payroll": {
      const accounts = new Accounts(cfg.accountsDbPath);
      try { payrollCommand(accounts, new Payroll(new Earnings(accounts)), positionals[1]); } finally { accounts.close(); }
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

async function earningsCommand(accounts: Accounts, earnings: Earnings, sub: string | undefined) {
  const need = (v: string | undefined, flag: string) => { if (!v) throw new Error(`--${flag} is required`); return v; };
  const business = () => {
    const b = accounts.findBusiness(need(values.business, "business"));
    if (!b) throw new Error(`no business matches "${values.business}". See: accounts list`);
    return b;
  };
  switch (sub) {
    case "import": {
      const b = business();
      const file = need(values.file, "file");
      const r = await analyzeFile(readFileSync(file), file, { businessId: b.id, earnings, defaultDate: values.date });
      if (r.error) throw new Error(r.error);
      console.log(`${file}: header on row ${r.headerRow}; paying from ${r.payBasis === "net" ? "take-home pay" : r.payBasis === "gross" ? "GROSS pay" : "hours × rate"}`);
      for (const n of r.notices) console.log(`  note: ${n}`);
      for (const row of r.rows) {
        const mark = row.status === "ok" ? "ok  " : row.status === "warning" ? "WARN" : "ERR ";
        console.log(`  ${mark} row ${String(row.line).padEnd(4)} ${(row.matchedWorker ?? row.worker).padEnd(18)} ${(row.date ?? "?").padEnd(11)} ${(row.pay ?? "").padStart(10)}  ${row.messages.join(" ")}`);
      }
      console.log(`  ${r.totals.importable} of ${r.totals.rows} rows can be approved, ${r.totals.payTotal}. ${r.totals.errors} with errors (skipped).`);
      if (!values.commit) { console.log("Nothing saved. Re-run with --commit to approve the clean rows."); return; }
      const s = earnings.ingest(b.id, "spreadsheet", r.items, "cli", file);
      console.log(`Saved: ${s.added} added, ${s.updated} updated, ${s.unchanged} already there, ${s.cancelled} cancelled, ${s.conflicts} locked (already requested or paid), ${s.rejected} rejected.`);
      for (const o of s.outcomes) if (o.result === "rejected" || o.result === "conflict") console.log(`  ${o.result}: ${o.reason}`);
      return;
    }
    case "list": {
      const b = values.business ? business() : undefined;
      const list = earnings.list({ businessId: b?.id }).slice(0, Number(values.limit));
      if (list.length === 0) return console.log("No approved earnings yet.");
      for (const e of list) console.log(`${e.workDate}  ${e.workerName.padEnd(18)} ${(e.hours === null ? "" : formatHours(e.hours) + " h").padStart(8)} ${formatUsd(e.amount).padStart(10)}  ${e.status.padEnd(9)} ${e.source}`);
      return;
    }
    case "api-key": {
      const b = business();
      const key = earnings.createApiKey(b.id, values.name ?? "API key");
      console.log(`API key for ${b.name} (shown once; store it in the sending system):\n  ${key}\n\nSend approved shifts:\n  curl -X POST <dashboard>/api/v1/earnings -H "Authorization: Bearer ${key.slice(0, 6)}…" -H "Content-Type: application/json" \\\n    -d '{"shifts":[{"id":"shift-1","worker":{"email":"maya@example.com"},"date":"2026-12-04","hours":"7.5","amount":"153.00"}]}'`);
      return;
    }
    case "revoke-keys": {
      const b = business();
      console.log(`Revoked ${earnings.revokeApiKeys(b.id)} key(s) for ${b.name}.`);
      return;
    }
    case "link": {
      const b = business();
      const u = accounts.userByEmail(need(values.email, "email"));
      if (!u) throw new Error(`no person with email ${values.email}`);
      earnings.linkWorker(b.id, need(values.source, "source"), need(values["external-id"], "external-id"), u.id);
      console.log(`Linked ${values.source} id ${values["external-id"]} to ${u.name}.`);
      return;
    }
    case "connectors": {
      for (const c of CONNECTORS) console.log(`${c.status === "ready" ? "ready  " : "planned"}  ${c.name}\n         ${c.howTo}`);
      return;
    }
    default:
      throw new Error("usage: earnings import|list|api-key|revoke-keys|link|connectors (see --help)");
  }
}

/** "30" or "30%" or "12.5" -> basis points. */
function percentToBps(v: string, flag: string): number {
  const m = /^(\d{1,3})(?:\.(\d{1,2}))?%?$/.exec(v.trim());
  const bps = m ? Number(m[1]) * 100 + Number((m[2] ?? "").padEnd(2, "0")) : NaN;
  if (!(bps >= 0 && bps <= 10_000)) throw new Error(`--${flag} must be a percentage from 0 to 100`);
  return bps;
}

function payrollCommand(accounts: Accounts, payroll: Payroll, sub: string | undefined) {
  const need = (v: string | undefined, flag: string) => { if (!v) throw new Error(`--${flag} is required`); return v; };
  const money = (v: string | undefined, flag: string) => { const x = parseMoney(need(v, flag)); if (x === null) throw new Error(`--${flag}: not an amount`); return x; };
  const business = () => {
    const b = accounts.findBusiness(need(values.business, "business"));
    if (!b) throw new Error(`no business matches "${values.business}"`);
    return b;
  };
  const worker = () => {
    const u = accounts.userByEmail(need(values.email, "email"));
    if (!u || u.role !== "worker") throw new Error(`no worker with email ${values.email}`);
    return u;
  };
  switch (sub) {
    case "schedule": {
      const b = business();
      const frequency = need(values.frequency, "frequency") as Frequency;
      if (!FREQUENCIES.includes(frequency)) throw new Error(`--frequency must be ${FREQUENCIES.join(", ")}`);
      payroll.setSchedule({
        businessId: b.id, frequency, anchor: need(values.anchor, "anchor"), paydayLagDays: Number(need(values["payday-lag"], "payday-lag")),
        accessBps: percentToBps(values.access ?? "90", "access"), defaultWithholdingBps: percentToBps(values.withholding ?? "30", "withholding"),
      });
      console.log(`${b.name}: ${frequency} pay periods from ${values.anchor}, payday ${values["payday-lag"]} days after each period ends.`);
      return;
    }
    case "worker": {
      const u = worker();
      payroll.setWorkerSettings(u.id, {
        withholdingBps: values.withholding === undefined ? null : percentToBps(values.withholding, "withholding"),
        fixedDeductions: values.deductions === undefined ? null : money(values.deductions, "deductions"),
      });
      console.log(`Saved estimate settings for ${u.name}.`);
      return;
    }
    case "rate": {
      const u = worker();
      const items = parseItems(values.item);
      const r = payroll.setRateFromPaycheck(u.id, {
        gross: money(values.gross, "gross"), net: money(values.net, "net"),
        taxes: values.taxes === undefined ? null : money(values.taxes, "taxes"),
        deductions: values.deductions === undefined ? null : money(values.deductions, "deductions"),
        items: items.length ? items : undefined,
      });
      for (const d of r.deductions) console.log(`  deduction: ${d.name}, ${"perPaycheck" in d ? `${formatUsd(d.perPaycheck)} per paycheck` : `${d.percentBps / 100}% of gross`}`);
      console.log(`${u.name}: ${r.taxBps === null ? "" : `taxes ${r.taxBps / 100}% of gross; `}takes home ${r.takeHomeBps / 100}% of gross overall.`);
      return;
    }
    case "deductions": {
      const u = worker();
      payroll.setDeductions(u.id, parseItems(values.item));
      console.log(`Saved ${values.item?.length ?? 0} deduction(s) for ${u.name}.`);
      return;
    }
    case "show": {
      const u = worker();
      const p = payroll.paycheck(u.id, values.date ?? new Date().toISOString().slice(0, 10));
      console.log(`${u.name}: pay period ${p.period.start} to ${p.period.end}, payday ${p.period.payday} (${p.state.replace("_", " ")})`);
      console.log(`  ${p.shifts} approved shift(s), ${formatUsd(p.approvedGross)} gross${p.shiftsWithoutGross ? ` (+${p.shiftsWithoutGross} without gross)` : ""}`);
      for (const d of p.days) console.log(`  ${d.date}  ${d.hours === null ? "" : formatHours(d.hours) + " h  "}${d.gross === null ? "" : formatUsd(d.gross) + " gross → "}${formatUsd(d.takeHome)} after taxes`);
      for (const l of p.estimate.lines) console.log(`  ${l}`);
      console.log(`  Pulled early: ${formatUsd(p.pulled)}. Can pull now: ${formatUsd(p.available)}.`);
      if (p.confirmed) {
        const c = p.confirmed;
        console.log(`  Confirmed by payroll: gross ${formatUsd(c.gross)}${c.taxes !== null ? ` − taxes ${formatUsd(c.taxes)}` : ""}${c.deductions !== null ? ` − deductions ${formatUsd(c.deductions)}` : ""} = take-home ${formatUsd(c.net)}`);
        console.log(`  Left to send on payday: ${formatUsd(c.net)} − ${formatUsd(p.pulled)} pulled = ${formatUsd(c.leftOnPayday)}${c.shortfall ? ` (SHORTFALL ${formatUsd(c.shortfall)})` : ""}`);
        for (const w of c.warnings) console.log(`  note: ${w}`);
      }
      return;
    }
    case "confirm": {
      const b = business();
      const r = payroll.confirmPaycheck(b.id, "cli", {
        worker: { email: need(values.email, "email") }, periodDate: need(values.date, "date"),
        gross: money(values.gross, "gross"), net: money(values.net, "net"),
        taxes: values.taxes === undefined ? null : money(values.taxes, "taxes"),
        deductions: values.deductions === undefined ? null : money(values.deductions, "deductions"),
      }, "cli");
      if ("reason" in r) throw new Error(`${r.result}: ${r.reason}`);
      console.log(`${r.result === "unchanged" ? "Already confirmed" : "Confirmed"}: ${r.workerName}, ${r.period.start} to ${r.period.end}. Left to send on ${r.period.payday}: ${formatUsd(r.leftOnPayday)}.`);
      for (const w of r.warnings) console.log(`  note: ${w}`);
      return;
    }
    case "due": {
      const due = payroll.dueOnPayday(values.date);
      if (due.length === 0) return console.log("Nothing due.");
      for (const d of due) console.log(`${d.payday}  ${d.workerName.padEnd(18)} ${formatUsd(d.amount).padStart(10)}  (period from ${d.periodStart})`);
      return;
    }
    default:
      throw new Error("usage: payroll schedule|worker|show|confirm|due (see --help)");
  }
}

function accountsCommand(accounts: Accounts, sub: string | undefined) {
  const printInvite = (email: string, token: string) =>
    console.log(`Invite for ${email} (works once, expires in ${INVITE_HOURS} hours). Send it privately:\n  ${inviteLink(token)}`);
  switch (sub) {
    case "list": {
      const biz = new Map(accounts.businesses().map((b) => [b.id, b]));
      for (const b of biz.values()) console.log(`Business  ${b.name.padEnd(28)} payout wallet ${b.payoutWallet}  join code ${b.joinCode}`);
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
