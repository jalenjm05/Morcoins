import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseConfig, type Address } from "../src/config.ts";
import { Ledger } from "../src/db.ts";
import { Tracker } from "../src/tracker.ts";
import { rows, toCsv } from "../src/report.ts";
import { AddressBook, classify, formatUnits } from "../src/classify.ts";
import { NETWORKS } from "../src/networks.ts";
import { SimulatedChain as FakeChain } from "../src/simulated-chain.ts";

const USDC = NETWORKS["base-sepolia"].usdc;
const FAKE_USDC = "0x00000000000000000000000000000000000fa4e0" as Address;

const TREASURY = "0x1111111111111111111111111111111111111111" as Address;
const PAYROLL = "0x2222222222222222222222222222222222222222" as Address;
const JANE = "0x3333333333333333333333333333333333333333" as Address;
const SAM = "0x4444444444444444444444444444444444444444" as Address;
const CUSTOMER = "0x5555555555555555555555555555555555555555" as Address;
const STRANGER = "0x9999999999999999999999999999999999999999" as Address;
// Same first 4 and last 4 hex characters as JANE, different address.
const JANE_LOOKALIKE = "0x3333abababababababababababababababab3333" as Address;

const usdc = (n: number) => BigInt(Math.round(n * 1e6));

function setup(over: Record<string, unknown> = {}, dbPath?: string) {
  const dir = mkdtempSync(join(tmpdir(), "morcoin-"));
  const cfg = parseConfig({
    network: "base-sepolia",
    startBlock: 100,
    confirmations: 5,
    maxBlockRange: 50,
    dbPath: dbPath ?? join(dir, "ledger.db"),
    wallets: [
      { name: "Treasury", kind: "treasury", address: TREASURY },
      { name: "Payroll", kind: "payroll", address: PAYROLL },
    ],
    contacts: [
      { name: "Jane Doe", kind: "employee", address: JANE },
      { name: "Sam Lee", kind: "employee", address: SAM },
      { name: "Acme Corp", kind: "customer", address: CUSTOMER },
    ],
    ...over,
  }, {});
  const chain = new FakeChain();
  const ledger = new Ledger(cfg.dbPath);
  return { cfg, chain, ledger, tracker: new Tracker(cfg, chain, ledger) };
}

test("formats amounts exactly, without floating point", () => {
  assert.equal(formatUnits(4_000_000_000n, 6), "4000");
  assert.equal(formatUnits(1n, 6), "0.000001");
  assert.equal(formatUnits(123_456_789n, 6), "123.456789");
  assert.equal(formatUnits(0n, 6), "0");
  assert.equal(formatUnits(-1_500_000n, 6), "-1.5");
});

test("records incoming, outgoing and internal transfers with names", async () => {
  const { cfg, chain, ledger, tracker } = setup();
  chain.fund(USDC, CUSTOMER, usdc(50_000));
  chain.transfer(USDC, CUSTOMER, TREASURY, usdc(10_000), { block: 101 });
  chain.transfer(USDC, TREASURY, PAYROLL, usdc(6_000), { block: 102 });
  chain.transfer(USDC, PAYROLL, JANE, usdc(4_000), { block: 103 });
  chain.height = 120n;

  const r = await tracker.syncOnce();
  assert.equal(r.newTransfers.length, 3);
  assert.ok(r.reconciliations.every((x) => x.ok));

  const rs = rows(cfg, ledger).reverse();
  assert.deepEqual(rs.map((x) => [x.direction, x.wallet, x.counterparty, x.amountUsdc]), [
    ["incoming", "Treasury", "Acme Corp", "10000"],
    ["internal", "Treasury", "Payroll", "6000"],
    ["outgoing", "Payroll", "Jane Doe", "4000"],
  ]);
  assert.equal(ledger.computedBalance(TREASURY, 120n), usdc(4_000));
  assert.equal(ledger.computedBalance(PAYROLL, 120n), usdc(2_000));
});

test("waits for confirmations before recording a transfer", async () => {
  const { chain, tracker } = setup();
  chain.transfer(USDC, CUSTOMER, TREASURY, usdc(5), { block: 118 });
  chain.height = 120n; // 118 has only 2 confirmations; 5 are required
  assert.equal((await tracker.syncOnce()).newTransfers.length, 0);
  chain.height = 123n;
  assert.equal((await tracker.syncOnce()).newTransfers.length, 1);
});

test("never records a transfer twice, including across restarts", async () => {
  const first = setup();
  first.chain.transfer(USDC, CUSTOMER, TREASURY, usdc(5), { block: 101 });
  first.chain.height = 200n;
  await first.tracker.syncOnce();
  await first.tracker.syncOnce();
  first.ledger.close();

  // Restart: new process, same database file, same chain.
  const ledger = new Ledger(first.cfg.dbPath);
  const again = new Tracker(first.cfg, first.chain, ledger);
  first.chain.transfer(USDC, TREASURY, JANE, usdc(1), { block: 250 });
  first.chain.height = 300n;
  const r = await again.syncOnce();
  assert.equal(r.newTransfers.length, 1);
  assert.equal(ledger.transfers().length, 2);

  // Even a forced rescan of old blocks inserts nothing new.
  assert.equal(ledger.commitRange(300n, ledger.transfers(), new Map()).length, 0);
});

test("ignores fake tokens and transfers between other people", async () => {
  const { chain, ledger, tracker } = setup();
  chain.transfer(FAKE_USDC, STRANGER, TREASURY, usdc(1_000_000), { block: 101 });
  chain.transfer(USDC, STRANGER, JANE, usdc(7), { block: 102 });
  chain.height = 200n;
  await tracker.syncOnce();
  assert.equal(ledger.transfers().length, 0);
});

test("flags unknown, look-alike and zero-value transfers", async () => {
  const { cfg, chain, ledger, tracker } = setup();
  chain.transfer(USDC, STRANGER, TREASURY, usdc(3), { block: 101 });
  chain.transfer(USDC, JANE_LOOKALIKE, PAYROLL, 0n, { block: 102 });
  chain.height = 200n;
  await tracker.syncOnce();
  const byAddr = Object.fromEntries(rows(cfg, ledger).map((r) => [r.counterpartyAddress, r]));
  assert.deepEqual(byAddr[STRANGER].flags, ["unknown_counterparty"]);
  assert.equal(byAddr[STRANGER].counterparty, "UNKNOWN");
  assert.deepEqual(byAddr[JANE_LOOKALIKE].flags, ["unknown_counterparty", "lookalike_of:Jane Doe", "zero_value"]);
});

test("a batch payroll in one transaction records each payment and the fee once", async () => {
  const { cfg, chain, ledger, tracker } = setup();
  chain.fund(USDC, PAYROLL, usdc(10_000));
  const tx = "0x" + "ab".repeat(32) as `0x${string}`;
  chain.transfer(USDC, PAYROLL, JANE, usdc(4_000), { block: 110, tx, payer: PAYROLL, feeWei: 21_000_000_000n });
  chain.transfer(USDC, PAYROLL, SAM, usdc(3_500), { block: 110, tx });
  chain.height = 200n;
  await tracker.syncOnce();

  const rs = rows(cfg, ledger).filter((r) => r.txHash === tx);
  assert.equal(rs.length, 2);
  assert.equal(rs.filter((r) => r.gasFeeEth !== "").length, 1);
  assert.equal(rs.find((r) => r.gasFeeEth)!.gasFeeEth, "0.000000021");
  assert.equal(chain.calls.txFee, 1);
});

test("does not book a fee paid by someone else", async () => {
  const { cfg, chain, ledger, tracker } = setup();
  chain.fund(USDC, PAYROLL, usdc(100));
  chain.transfer(USDC, PAYROLL, JANE, usdc(10), { block: 101, payer: STRANGER });
  chain.height = 200n;
  await tracker.syncOnce();
  assert.equal(rows(cfg, ledger)[0].gasFeeEth, "");
});

test("uses opening balances so history before startBlock is accounted for", async () => {
  const { chain, ledger, tracker } = setup();
  chain.fund(USDC, TREASURY, usdc(1_000));
  chain.transfer(USDC, TREASURY, JANE, usdc(200), { block: 50 }); // before startBlock
  chain.transfer(USDC, TREASURY, JANE, usdc(100), { block: 150 });
  chain.height = 200n;
  const r = await tracker.syncOnce();
  assert.equal(ledger.transfers().length, 1);
  assert.equal(ledger.computedBalance(TREASURY, 195n), usdc(700));
  assert.ok(r.reconciliations.every((x) => x.ok));
});

test("raises a mismatch when the chain balance moves without a recorded transfer", async () => {
  const { chain, tracker } = setup();
  chain.hidden.push({ token: USDC, holder: TREASURY, block: 130n, delta: -usdc(25) });
  chain.height = 200n;
  const r = await tracker.syncOnce();
  const t = r.reconciliations.find((x) => x.wallet === TREASURY)!;
  assert.equal(t.ok, false);
  assert.equal(t.expected - t.actual, usdc(25));
});

test("scans long histories in chunks and resumes from the checkpoint", async () => {
  const { chain, ledger, tracker } = setup();
  chain.height = 405n; // final through 400; 301 blocks / 50 per query = 7 chunks
  await tracker.syncOnce();
  assert.equal(ledger.checkpoint(), 400n);
  assert.equal(chain.calls.transfers, 7);
  chain.height = 406n;
  await tracker.syncOnce();
  assert.equal(chain.calls.transfers, 8);
});

test("a failed sync leaves the ledger unchanged and the next one recovers", async () => {
  const { chain, ledger, tracker } = setup();
  chain.transfer(USDC, CUSTOMER, TREASURY, usdc(5), { block: 101 });
  chain.height = 200n;
  chain.failNext = 1;
  await assert.rejects(tracker.syncOnce(), /outage/);
  assert.equal(ledger.checkpoint(), undefined);
  await tracker.syncOnce();
  assert.equal(ledger.transfers().length, 1);
});

test("refuses to drop a wallet from an existing ledger", async () => {
  const a = setup();
  a.ledger.close();
  assert.throws(
    () => setup({ wallets: [{ name: "Treasury", address: TREASURY }] }, a.cfg.dbPath),
    /no longer in the config/,
  );
});

test("a newly added wallet gets its full history back-filled", async () => {
  const NEW = "0x6666666666666666666666666666666666666666" as Address;
  const a = setup();
  a.chain.fund(USDC, CUSTOMER, usdc(1_000));
  a.chain.transfer(USDC, CUSTOMER, NEW, usdc(300), { block: 120 });          // only the new wallet
  a.chain.transfer(USDC, TREASURY, NEW, usdc(50), { block: 130 });           // between old and new
  a.chain.transfer(USDC, NEW, JANE, usdc(40), { block: 140, payer: NEW, feeWei: 7n });
  a.chain.height = 200n;
  await a.tracker.syncOnce();
  assert.equal(a.ledger.transfers().length, 1);
  a.ledger.close();

  // Onboard the new wallet: same ledger file, config now includes it.
  const wallets = [
    { name: "Treasury", kind: "treasury", address: TREASURY },
    { name: "Payroll", kind: "payroll", address: PAYROLL },
    { name: "New Biz", kind: "payout", address: NEW },
  ];
  const b = setup({ wallets }, a.cfg.dbPath);
  b.chain.logs = a.chain.logs; b.chain.initial = a.chain.initial; b.chain.fees = a.chain.fees; b.chain.height = 200n;
  const r = await b.tracker.syncOnce();
  assert.equal(b.ledger.transfers().length, 3, "old + two back-filled, no duplicate of the shared one");
  assert.ok(r.reconciliations.every((x) => x.ok));
  assert.equal(b.ledger.computedBalance(NEW, 195n), usdc(310));
  assert.ok(b.ledger.hasFee(b.ledger.transfers().find((t) => t.from === NEW)!.txHash));
  b.ledger.close();
  // Next start: nothing left to back-fill and the config is accepted.
  const c = setup({ wallets }, a.cfg.dbPath);
  assert.equal(c.ledger.getMeta("wallets")!.split(",").length, 3);
});

test("renaming a contact relabels past transfers", async () => {
  const { cfg, chain, ledger, tracker } = setup();
  chain.transfer(USDC, STRANGER, TREASURY, usdc(3), { block: 101 });
  chain.height = 200n;
  await tracker.syncOnce();
  assert.equal(rows(cfg, ledger)[0].counterparty, "UNKNOWN");
  const updated = { ...cfg, contacts: [...cfg.contacts, { name: "New Client", kind: "customer", address: STRANGER }] };
  assert.equal(rows(updated, ledger)[0].counterparty, "New Client");
  assert.deepEqual(rows(updated, ledger)[0].flags, []);
});

test("config rejects bad input", () => {
  const base = { network: "base-sepolia", startBlock: 1, wallets: [{ name: "T", address: TREASURY }] };
  assert.throws(() => parseConfig({ ...base, network: "ethereum" }, {}), /unknown network/);
  assert.throws(() => parseConfig({ ...base, startBlock: undefined }, {}), /startBlock/);
  assert.throws(() => parseConfig({ ...base, wallets: [{ name: "T", address: "0x123" }] }, {}), /invalid address/);
  assert.throws(() => parseConfig({ ...base, contacts: [{ name: "Dup", address: TREASURY }] }, {}), /listed twice/);
});

test("CSV export is oldest-first and safe to open in spreadsheets", () => {
  const book = new AddressBook({ wallets: [{ name: "T", kind: "treasury", address: TREASURY }], contacts: [] });
  assert.equal(classify(book, STRANGER, TREASURY, 1n).direction, "incoming");
  const csv = toCsv([
    { time: "2", block: "2", direction: "incoming", wallet: "T", counterparty: "=HYPERLINK(\"x\")", counterpartyKind: "", counterpartyAddress: STRANGER, amountUsdc: "1", amountRaw: "1000000", gasFeeEth: "", flags: [], txHash: "0xb", logIndex: 0, explorer: "" },
    { time: "1", block: "1", direction: "incoming", wallet: "T", counterparty: "A, Inc", counterpartyKind: "", counterpartyAddress: STRANGER, amountUsdc: "1", amountRaw: "1000000", gasFeeEth: "", flags: [], txHash: "0xa", logIndex: 0, explorer: "" },
  ]);
  const lines = csv.trim().split("\n");
  assert.ok(lines[1].startsWith("1,"));
  assert.ok(lines[1].includes('"A, Inc"'));
  assert.ok(lines[2].includes(`"'=HYPERLINK(""x"")"`));
});
