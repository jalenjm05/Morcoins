// Read-only access to the blockchain. This module never holds keys and never
// sends transactions.

import { createPublicClient, http, parseAbiItem, erc20Abi } from "viem";
import { base, baseSepolia } from "viem/chains";
import type { Address } from "./config.ts";
import type { Network } from "./networks.ts";

export interface RawTransfer {
  blockNumber: bigint;
  txHash: `0x${string}`;
  logIndex: number;
  from: Address;
  to: Address;
  value: bigint;
}

export interface TxFee {
  payer: Address;
  feeWei: bigint;
}

/** Everything the tracker needs from a chain. Tests supply a fake. */
export interface ChainReader {
  head(): Promise<bigint>;
  /** USDC Transfer events in [fromBlock, toBlock] sent by or to any of `wallets`. */
  transfers(token: Address, fromBlock: bigint, toBlock: bigint, wallets: Address[]): Promise<RawTransfer[]>;
  blockTime(block: bigint): Promise<bigint>;
  txFee(txHash: `0x${string}`): Promise<TxFee>;
  balanceOf(token: Address, holder: Address, block: bigint): Promise<bigint>;
}

const TRANSFER = parseAbiItem("event Transfer(address indexed from, address indexed to, uint256 value)");

export function viemReader(network: Network, rpcUrl: string): ChainReader {
  const chain = network.name === "base" ? base : baseSepolia;
  const client = createPublicClient({ chain, transport: http(rpcUrl, { retryCount: 3 }) });

  return {
    async head() {
      const id = await client.getChainId();
      if (id !== network.chainId) throw new Error(`RPC ${rpcUrl} is chain ${id}, expected ${network.chainId} (${network.name})`);
      return client.getBlockNumber();
    },

    async transfers(token, fromBlock, toBlock, wallets) {
      const [sent, received] = await Promise.all([
        client.getLogs({ address: token, event: TRANSFER, args: { from: wallets }, fromBlock, toBlock, strict: true }),
        client.getLogs({ address: token, event: TRANSFER, args: { to: wallets }, fromBlock, toBlock, strict: true }),
      ]);
      // A wallet-to-wallet transfer matches both queries; keep one copy.
      const byKey = new Map<string, RawTransfer>();
      for (const l of [...sent, ...received]) {
        if (l.removed) continue;
        byKey.set(`${l.transactionHash}:${l.logIndex}`, {
          blockNumber: l.blockNumber,
          txHash: l.transactionHash,
          logIndex: l.logIndex,
          from: l.args.from,
          to: l.args.to,
          value: l.args.value,
        });
      }
      return [...byKey.values()];
    },

    async blockTime(block) {
      return (await client.getBlock({ blockNumber: block })).timestamp;
    },

    async txFee(txHash) {
      const r = await client.getTransactionReceipt({ hash: txHash });
      // Base fee = L2 execution fee + L1 data fee.
      const l1Fee = (r as { l1Fee?: bigint | null }).l1Fee ?? 0n;
      return { payer: r.from, feeWei: r.gasUsed * r.effectiveGasPrice + l1Fee };
    },

    async balanceOf(token, holder, block) {
      return client.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [holder], blockNumber: block });
    },
  };
}
