// Network settings. Token addresses are Circle's official USDC contracts.
// Only transfers from these exact contracts are ever recorded, so look-alike
// "USDC" tokens sent to our wallets are ignored.
// Source: https://developers.circle.com/stablecoins/usdc-contract-addresses

export type NetworkName = "base" | "base-sepolia";

export interface Network {
  name: NetworkName;
  chainId: number;
  defaultRpcUrl: string;
  usdc: `0x${string}`;
  usdcDecimals: number;
  explorerTxUrl: string;
}

export const NETWORKS: Record<NetworkName, Network> = {
  base: {
    name: "base",
    chainId: 8453,
    defaultRpcUrl: "https://mainnet.base.org",
    usdc: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    usdcDecimals: 6,
    explorerTxUrl: "https://basescan.org/tx/",
  },
  "base-sepolia": {
    name: "base-sepolia",
    chainId: 84532,
    defaultRpcUrl: "https://sepolia.base.org",
    usdc: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
    usdcDecimals: 6,
    explorerTxUrl: "https://sepolia.basescan.org/tx/",
  },
};
