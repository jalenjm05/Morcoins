import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { parseConfig, type Address } from "../src/config.ts";
import { Ledger } from "../src/db.ts";
import { Tracker } from "../src/tracker.ts";
import { buildSummary } from "../src/summary.ts";
import { newStatus } from "../src/live.ts";
import { startServer } from "../src/server.ts";
import { createDemo } from "../src/demo.ts";
import { NETWORKS } from "../src/networks.ts";
import { SimulatedChain } from "../src/simulated-chain.ts";

const USDC = NETWORKS["base-sepolia"].usdc;
const TREASURY = "0x1111111111111111111111111111111111111111" as Address;
const PAYROLL = "0x2222222222222222222222222222222222222222" as Address;
const JANE = "0x3333333333333333333333333333333333333333" as Address;
const STRANGER = "0x9999999999999999999999999999999999999999" as Address;
const JANE_LOOKALIKE = "0x3333abababababababababababababababab3333" as Address;
const usdc = (n: number) => BigInt(Math.round(n * 1e6));

function setup() {
  const cfg = parseConfig({
    network: "base-sepolia", startBlock: 1, confirmations: 2,
    dbPath: join(mkdtempSync(join(tmpdir(), "morcoin-dash-")), "l.db"),
    wallets: [{ name: "Treasury", kind: "treasury", address: TREASURY }, { name: "Payroll", kind: "payroll", address: PAYROLL }],
    contacts: [{ name: "Jane Doe", kind: "employee", address: JANE }],
  }, {});
  const chain = new SimulatedChain();
  const ledger = new Ledger(cfg.dbPath);
  return { cfg, chain, ledger, tracker: new Tracker(cfg, chain, ledger) };
}

test("summary: healthy books read as 'Everything checks out'", async () => {
  const { cfg, chain, ledger, tracker } = setup();
  chain.fund(USDC, TREASURY, usdc(1000));
  chain.transfer(USDC, TREASURY, PAYROLL, usdc(300), { block: 2 });
  chain.transfer(USDC, PAYROLL, JANE, usdc(120.5), { block: 3 });
  chain.height = 10n;
  await tracker.syncOnce();
  const s = buildSummary(cfg, ledger, { ...newStatus(true), lastSuccessAt: new Date().toISOString() });
  assert.equal(s.health.headline, "Everything checks out");
  assert.deepEqual(s.wallets.map((w) => [w.name, w.balance, w.matchesChain]), [["Treasury", "700", true], ["Payroll", "179.5", true]]);
  assert.equal(s.totalBalanceRaw, usdc(879.5).toString());
  assert.equal(s.attention.length, 0);
  assert.equal(s.transfers[0].amountRaw, usdc(120.5).toString());
});

test("summary: a balance mismatch turns the banner red and explains the difference", async () => {
  const { cfg, chain, ledger, tracker } = setup();
  chain.hidden.push({ token: USDC, holder: PAYROLL, block: 4n, delta: -usdc(40) });
  chain.height = 10n;
  await tracker.syncOnce();
  const s = buildSummary(cfg, ledger, newStatus(true));
  assert.equal(s.health.ok, false);
  assert.equal(s.health.headline, "Our records don't match the blockchain");
  const a = s.attention.find((x) => x.title.startsWith("Payroll"))!;
  assert.equal(a.severity, "critical");
  assert.match(a.detail, /ledger says 0 USDC but the blockchain says -40 USDC/);
});

test("summary: scam and unknown transfers become plain-English alerts, names with spaces intact", async () => {
  const { cfg, chain, ledger, tracker } = setup();
  chain.transfer(USDC, JANE_LOOKALIKE, PAYROLL, 0n, { block: 2 });
  chain.transfer(USDC, STRANGER, TREASURY, usdc(25), { block: 3 });
  chain.height = 10n;
  await tracker.syncOnce();
  const s = buildSummary(cfg, ledger, newStatus(true));
  const titles = s.attention.map((a) => [a.severity, a.title]);
  assert.deepEqual(titles.sort(), [
    ["critical", "Possible scam: address imitating Jane Doe"],
    ["warning", "Payment from an unknown sender"],
  ]);
  assert.ok(s.attention.every((a) => a.explorer?.startsWith("https://sepolia.basescan.org/tx/")));
});

test("summary: an unreachable blockchain is reported, not hidden", () => {
  const { cfg, ledger } = setup();
  const s = buildSummary(cfg, ledger, { ...newStatus(true), consecutiveFailures: 3, lastError: "HTTP request failed.\nURL: …" });
  assert.equal(s.health.headline, "Can't reach the blockchain right now");
  assert.match(s.health.detail, /HTTP request failed\.\)$/);
});

test("server: serves the page, summary and CSV, and refuses writes", async () => {
  const { cfg, chain, ledger, tracker } = setup();
  chain.transfer(USDC, STRANGER, TREASURY, usdc(5), { block: 2 });
  chain.height = 10n;
  await tracker.syncOnce();
  const server = await startServer({ cfg, ledger, status: newStatus(true), demo: false, host: "127.0.0.1", port: 0 });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const page = await fetch(base + "/");
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-security-policy")!, /default-src 'none'/);
    assert.match(await page.text(), /<title>Morcoin Wallets<\/title>/);

    const sum = await (await fetch(base + "/api/summary")).json();
    assert.equal(sum.transfers.length, 1);
    assert.equal(sum.demo, false);

    const csv = await fetch(base + "/export.csv");
    assert.match(csv.headers.get("content-disposition")!, /attachment; filename="morcoin-transfers-/);
    assert.equal((await csv.text()).trim().split("\n").length, 2);

    assert.equal((await fetch(base + "/api/summary", { method: "POST" })).status, 405);
    assert.equal((await fetch(base + "/nope")).status, 404);
  } finally {
    server.close();
  }
});

test("demo: builds a month of activity whose books balance", async () => {
  const demo = await createDemo();
  const ledger = new Ledger(demo.cfg.dbPath);
  const tracker = new Tracker(demo.cfg, demo.chain, ledger);
  const r = await tracker.syncOnce();
  assert.ok(r.newTransfers.length > 100);
  assert.ok(r.reconciliations.every((x) => x.ok));
  const s = buildSummary(demo.cfg, ledger, newStatus(true), true);
  assert.equal(s.demo, true);
  assert.equal(s.attention.length, 2);
});
