import { createPublicClient, createWalletClient, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { base } from "viem/chains";

import type { KeeperConfig } from "./config.js";

export function createClients(config: KeeperConfig) {
  const chain = config.chainId === base.id ? base : { ...base, id: config.chainId };
  const transport = http(config.rpcUrl, { timeout: 20_000, retryCount: 3 });

  const publicClient = createPublicClient({ chain, transport });
  const walletClient = config.privateKey
    ? createWalletClient({ chain, transport, account: privateKeyToAccount(config.privateKey) })
    : undefined;

  return { publicClient, walletClient };
}

export type Clients = ReturnType<typeof createClients>;
