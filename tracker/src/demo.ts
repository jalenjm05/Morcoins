// Demo mode: a simulated Base chain with a month of activity for two partner
// businesses, each with its own Morcoin-operated payout wallet and workers,
// plus demo accounts with invite links. New shifts are paid every ~30 seconds.
// Everything here is fake and labeled as demo data in the dashboard.

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAddress } from "viem";
import { parseConfig, type Address, type Config } from "./config.ts";
import { NETWORKS } from "./networks.ts";
import { SimulatedChain } from "./simulated-chain.ts";
import type { Accounts } from "./accounts.ts";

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

const BUSINESSES = [
  {
    name: "Bean There Coffee", manager: { name: "Rosa Diaz", email: "rosa@beanthere.example" },
    workers: [{ name: "Maya Johnson", rate: 22 }, { name: "Luis Ortega", rate: 19.5 }, { name: "Priya Shah", rate: 24 }],
  },
  {
    name: "Northside Fitness", manager: { name: "Sam Okafor", email: "sam@northside.example" },
    workers: [{ name: "Devon Carter", rate: 18 }, { name: "Aisha Bello", rate: 21 }, { name: "Tom Nguyen", rate: 20 }],
  },
];

export interface DemoInvite { label: string; token: string }

export interface Demo {
  cfg: Config;
  chain: SimulatedChain;
  /** Creates the demo businesses and people; returns one-time invite tokens to print. */
  setupAccounts(accounts: Accounts): DemoInvite[];
  /** Advances the simulated chain to the current time and maybe pays a new shift. */
  tick(): Promise<void>;
}

export async function createDemo(): Promise<Demo> {
  const rand = rng(42);
  const hex = (n: number) => Array.from({ length: n }, () => Math.floor(rand() * 16).toString(16)).join("");
  const addr = () => getAddress("0x" + hex(40)) as Address;

  const bizzes = BUSINESSES.map((b) => ({
    ...b,
    payout: addr(),
    funding: addr(),
    workers: b.workers.map((w) => ({ ...w, address: addr(), email: `${w.name.split(" ")[0].toLowerCase()}@example.com` })),
  }));
  const dir = mkdtempSync(join(tmpdir(), "morcoin-demo-"));

  const cfg = parseConfig({
    network: "base-sepolia",
    startBlock: 1,
    confirmations: 5,
    maxBlockRange: 500_000,
    pollSeconds: 3,
    dbPath: join(dir, "demo.db"),
    accountsDbPath: join(dir, "demo-accounts.db"),
    wallets: bizzes.map((b) => ({ name: `${b.name} payout`, kind: "payout", address: b.payout })),
    contacts: bizzes.flatMap((b) => [
      { name: `${b.name} funding account`, kind: "funding", address: b.funding },
      ...b.workers.map((w) => ({ name: w.name, kind: "employee", address: w.address })),
    ]),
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
  const txid = () => `0x${(++txCounter).toString(16).padStart(8, "0")}${hex(56)}` as `0x${string}`;
  const fee = () => BigInt(Math.floor(2e12 + rand() * 6e12));

  const balance = new Map<string, bigint>();
  const send = (from: Address, to: Address, amount: bigint, block: bigint, tx = txid()) => {
    chain.transfer(USDC, from, to, amount, { block, tx, payer: from, feeWei: fee() });
    balance.set(from, (balance.get(from) ?? 0n) - amount);
    balance.set(to, (balance.get(to) ?? 0n) + amount);
  };
  // Businesses keep their payout wallet funded; Morcoin pays workers from it.
  const fund = (b: (typeof bizzes)[number], block: bigint) => {
    if ((balance.get(b.payout) ?? 0n) < cents(1_000)) send(b.funding, b.payout, cents(4_000), block);
  };
  const payShifts = (b: (typeof bizzes)[number], block: bigint, count: number) => {
    const tx = txid(); // everyone approved together is paid in one transaction
    for (const w of [...b.workers].sort(() => rand() - 0.5).slice(0, count)) {
      const hours = 4 + Math.round(rand() * 8) / 2;
      send(b.payout, w.address, cents(hours * w.rate), block, tx);
    }
  };

  for (const b of bizzes) chain.fund(USDC, b.funding, cents(10_000_000));
  for (let d = 30; d >= 1; d--) {
    const day = dayStart(d);
    const weekday = new Date(Number(day) * 1000).getDay();
    bizzes.forEach((b, i) => {
      fund(b, blockAt(day + BigInt(16 + i) * 3600n));
      const shifts = weekday === 0 ? 1 : 1 + Math.floor(rand() * b.workers.length);
      payShifts(b, blockAt(day + BigInt(18 + i) * 3600n + BigInt(Math.floor(rand() * 3600))), shifts);
    });
  }
  // Two transfers worth a closer look, both at Bean There.
  const bean = bizzes[0];
  send(addr(), bean.payout, cents(25), blockAt(dayStart(6) + 14n * 3600n));
  const target = bean.workers[0].address;
  const lookalike = getAddress(target.slice(0, 6) + hex(32) + target.slice(-4)) as Address;
  chain.transfer(USDC, lookalike, bean.payout, 0n, { block: blockAt(dayStart(2) + 15n * 3600n), tx: txid(), payer: lookalike });

  chain.height = blockAt(now);
  let ticks = 0;

  return {
    cfg,
    chain,
    setupAccounts(accounts) {
      const invites: DemoInvite[] = [];
      const admin = accounts.addUser({ email: "admin@morcoin.example", name: "Morcoin Admin", role: "admin" });
      invites.push({ label: "Morcoin admin (sees everything)", token: accounts.createInvite(admin.id) });
      for (const b of bizzes) {
        const biz = accounts.addBusiness(b.name, b.payout);
        const m = accounts.addUser({ ...b.manager, role: "manager", businessId: biz.id });
        invites.push({ label: `${b.manager.name}, manager at ${b.name}`, token: accounts.createInvite(m.id) });
        b.workers.forEach((w, i) => {
          const u = accounts.addUser({ email: w.email, name: w.name, role: "worker", businessId: biz.id, wallet: w.address });
          if (i === 0) invites.push({ label: `${w.name}, worker at ${b.name}`, token: accounts.createInvite(u.id) });
        });
      }
      return invites;
    },
    async tick() {
      const head = blockAt(BigInt(Math.floor(Date.now() / 1000)));
      if (head <= chain.height) return;
      chain.height = head;
      if (++ticks % 15 === 0) {
        const b = bizzes[Math.floor(rand() * bizzes.length)];
        fund(b, head);
        payShifts(b, head, 1);
      }
    },
  };
}
