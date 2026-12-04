import { readFileSync } from "node:fs";
import { getAddress, isAddress } from "viem";
import { NETWORKS, type Network, type NetworkName } from "./networks.ts";

export type Address = `0x${string}`;

export interface Entry {
  address: Address; // checksummed
  name: string;
  kind: string; // e.g. treasury, payroll, employee, vendor, customer, exchange
}

export interface Config {
  network: Network;
  rpcUrl: string;
  /** Blocks to wait before a transfer is treated as final. */
  confirmations: number;
  /** First block to scan. Opening balances are read just before it. */
  startBlock: bigint;
  /** Largest block range per log query (public RPCs cap this). */
  maxBlockRange: bigint;
  pollSeconds: number;
  dbPath: string;
  /** Accounts database (businesses, people, passkeys). Not rebuildable: back it up. */
  accountsDbPath: string;
  /** Wallets the business controls. */
  wallets: Entry[];
  /** Known outside parties: employees, vendors, customers, exchanges. */
  contacts: Entry[];
}

function parseEntries(raw: unknown, field: string): Entry[] {
  if (!Array.isArray(raw)) throw new Error(`config: "${field}" must be a list`);
  return raw.map((e, i) => {
    const where = `config: ${field}[${i}]`;
    if (!e || typeof e.address !== "string" || !isAddress(e.address, { strict: false })) {
      throw new Error(`${where}: invalid address ${JSON.stringify(e?.address)}`);
    }
    if (typeof e.name !== "string" || e.name.trim() === "") throw new Error(`${where}: missing name`);
    return { address: getAddress(e.address), name: e.name.trim(), kind: String(e.kind ?? "other") };
  });
}

export function parseConfig(raw: any, env: NodeJS.ProcessEnv = process.env): Config {
  const network = NETWORKS[raw.network as NetworkName];
  if (!network) throw new Error(`config: unknown network ${JSON.stringify(raw.network)} (use "base" or "base-sepolia")`);
  if (raw.startBlock === undefined) throw new Error(`config: "startBlock" is required (the block your wallets' history starts at)`);

  const wallets = parseEntries(raw.wallets, "wallets");
  const contacts = parseEntries(raw.contacts ?? [], "contacts");
  if (wallets.length === 0) throw new Error("config: add at least one wallet");

  const seen = new Map<string, string>();
  for (const e of [...wallets, ...contacts]) {
    const prev = seen.get(e.address);
    if (prev) throw new Error(`config: address ${e.address} is listed twice (${prev} and ${e.name})`);
    seen.set(e.address, e.name);
  }

  return {
    network,
    rpcUrl: env.MORCOIN_RPC_URL || raw.rpcUrl || network.defaultRpcUrl,
    confirmations: Number(raw.confirmations ?? 10),
    startBlock: BigInt(raw.startBlock),
    maxBlockRange: BigInt(raw.maxBlockRange ?? 2000),
    pollSeconds: Number(raw.pollSeconds ?? 10),
    dbPath: raw.dbPath ?? `morcoin-${network.name}.db`,
    accountsDbPath: raw.accountsDbPath ?? "morcoin-accounts.db",
    wallets,
    contacts,
  };
}

export function loadConfig(path: string): Config {
  return parseConfig(JSON.parse(readFileSync(path, "utf8")));
}
