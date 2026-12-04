// Demo mode: a simulated Base chain with a month of realistic Morcoin activity
// (same-day wage payouts, treasury top-ups, a vendor, and two suspicious
// transfers), plus new shifts approved and paid every few seconds.
// Everything here is fake and clearly labeled as demo data in the dashboard.

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAddress } from "viem";
import { parseConfig, type Address, type Config } from "./config.ts";
import { NETWORKS } from "./networks.ts";
import { SimulatedChain } from "./simulated-chain.ts";

const USDC = NETWORKS["base-sepolia"].usdc;
const BLOCK_SECONDS = 2;

function rng(seed: number) {
  return () => {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const EMPLOYEES = [
  { name: "Maya Johnson", rate: 22 },
  { name: "Luis Ortega", rate: 19.5 },
  { name: "Priya Shah", rate: 24 },
  { name: "Devon Carter", rate: 18 },
  { name: "Aisha Bello", rate: 21 },
  { name: "Tom Nguyen", rate: 20 },
];

export interface Demo {
  cfg: Config;
  chain: SimulatedChain;
  /** Advances the simulated chain to the current time and maybe pays a new shift. */
  tick(): Promise<void>;
}

export async function createDemo(): Promise<Demo> {
  const rand = rng(42);
  const addr = () => getAddress("0x" + Array.from({ length: 40 }, () => Math.floor(rand() * 16).toString(16)).join("")) as Address;

  const treasury = addr(), payroll = addr(), coinbase = addr(), hosting = addr();
  const people = EMPLOYEES.map((e) => ({ ...e, address: addr() }));
  const dir = mkdtempSync(join(tmpdir(), "morcoin-demo-"));

  const cfg = parseConfig({
    network: "base-sepolia",
    startBlock: 1,
    confirmations: 5,
    maxBlockRange: 500_000,
    pollSeconds: 3,
    dbPath: join(dir, "demo.db"),
    wallets: [
      { name: "Treasury", kind: "treasury", address: treasury },
      { name: "Payroll", kind: "payroll", address: payroll },
    ],
    contacts: [
      { name: "Coinbase (our exchange account)", kind: "exchange", address: coinbase },
      { name: "CloudHost Inc.", kind: "vendor", address: hosting },
      ...people.map((p) => ({ name: p.name, kind: "employee", address: p.address })),
    ],
  }, {});

  const chain = new SimulatedChain();
  const now = BigInt(Math.floor(Date.now() / 1000));
  chain.genesisTime = now - 31n * 86400n;
  const blockAt = (unix: bigint) => (unix - chain.genesisTime) / BigInt(BLOCK_SECONDS);
  const dayStart = (daysAgo: number) => {
    const d = new Date(); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() - daysAgo);
    return BigInt(Math.floor(d.getTime() / 1000));
  };
  const cents = (dollars: number) => BigInt(Math.round(dollars * 100)) * 10_000n;
  let txCounter = 0;
  const txid = () => `0x${(++txCounter).toString(16).padStart(8, "0")}${Array.from({ length: 56 }, () => Math.floor(rand() * 16).toString(16)).join("")}` as `0x${string}`;
  const fee = () => BigInt(Math.floor(2e12 + rand() * 6e12)); // ~0.000002-0.000008 ETH

  chain.fund(USDC, coinbase, cents(10_000_000));
  let payrollBal = 0n;

  const send = (from: Address, to: Address, amount: bigint, block: bigint, tx = txid()) => {
    chain.transfer(USDC, from, to, amount, { block, tx, payer: from, feeWei: fee() });
    if (from === payroll) payrollBal -= amount;
    if (to === payroll) payrollBal += amount;
    return tx;
  };
  const topUp = (block: bigint) => {
    if (payrollBal < cents(1_500)) send(treasury, payroll, cents(5_000), block);
  };
  const payShifts = (block: bigint, count: number) => {
    const tx = txid(); // one batch transaction pays everyone approved together
    const picked = [...people].sort(() => rand() - 0.5).slice(0, count);
    for (const p of picked) {
      const hours = 4 + Math.round(rand() * 8) / 2; // 4 - 8 hours, half-hour steps
      send(payroll, p.address, cents(hours * p.rate), block, tx);
    }
  };

  // A month of history.
  send(coinbase, treasury, cents(60_000), blockAt(dayStart(30) + 9n * 3600n));
  for (let d = 30; d >= 1; d--) {
    const day = dayStart(d);
    const weekday = new Date(Number(day) * 1000).getDay();
    if (weekday === 1) send(treasury, hosting, cents(420), blockAt(day + 10n * 3600n));
    if (d === 15) send(coinbase, treasury, cents(25_000), blockAt(day + 11n * 3600n));
    const shifts = weekday === 0 ? 2 : weekday === 6 ? 3 : 4 + Math.floor(rand() * 3);
    topUp(blockAt(day + 17n * 3600n));
    payShifts(blockAt(day + 18n * 3600n + BigInt(Math.floor(rand() * 7200))), shifts);
  }
  // Two transfers worth a closer look.
  const stranger = addr();
  send(stranger, treasury, cents(25), blockAt(dayStart(6) + 14n * 3600n));
  const target = people[0].address;
  const lookalike = getAddress(target.slice(0, 6) + addr().slice(6, -4) + target.slice(-4)) as Address;
  chain.transfer(USDC, lookalike, payroll, 0n, { block: blockAt(dayStart(2) + 15n * 3600n), tx: txid(), payer: lookalike });
  // Earlier today.
  topUp(blockAt(dayStart(0) + 8n * 3600n));
  if (blockAt(dayStart(0) + 9n * 3600n) < blockAt(now) - 10n) payShifts(blockAt(dayStart(0) + 9n * 3600n), 2);

  chain.height = blockAt(now);
  let ticks = 0;

  return {
    cfg,
    chain,
    async tick() {
      const head = blockAt(BigInt(Math.floor(Date.now() / 1000)));
      if (head <= chain.height) return;
      chain.height = head;
      if (++ticks % 15 === 0) { // about every 30 seconds a manager approves a shift
        topUp(head);
        payShifts(head, 1);
      }
    },
  };
}
