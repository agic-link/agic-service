import { parseAbi, type Address } from "viem";

/**
 * 探测「上游还能不能存钱」。
 *
 * vault 自己不再给每个池设绝对上限（那只是我们拍的数字），真正决定能不能存进去的是
 * 上游市场：Compound V3 有 supplyCap、Morpho/Yearn 这类 ERC-4626 有 maxDeposit。
 * 所以这里直接问上游，读不到（例如 Aave）就返回 null，表示不做限制。
 */
const PROBE_ABI = parseAbi([
  "function comet() view returns (address)",
  "function target() view returns (address)",
  "function pool() view returns (address)",
  "function cToken() view returns (address)",
  "function supplyCap() view returns (uint256)",
  "function totalSupply() view returns (uint256)",
  "function maxDeposit(address receiver) view returns (uint256)",
]);

const UINT256_MAX = (1n << 256n) - 1n;
const ZERO = "0x0000000000000000000000000000000000000000";

/** 返回上游剩余可存入量；null = 读不到上限（不限制）；0n = 已满 */
export async function probeDepositRoom(
  // keep 的客户端带自定义扩展，与 PublicClient 泛型不完全兼容，这里只需要 readContract
  client: { readContract: (args: never) => Promise<unknown> },
  adapter: Address,
): Promise<bigint | null> {
  const read = (args: unknown) => client.readContract(args as never);

  let upstream: Address | undefined;
  for (const functionName of ["comet", "target", "pool", "cToken"] as const) {
    try {
      upstream = (await read({
        address: adapter,
        abi: PROBE_ABI,
        functionName,
      })) as Address;
      break;
    } catch {
      /* 不是这种适配器，继续试下一个 */
    }
  }
  if (!upstream || upstream.toLowerCase() === ZERO) return null;

  // Compound V3：supplyCap 为 0 表示不设上限
  try {
    const [cap, total] = await Promise.all([
      read({ address: upstream, abi: PROBE_ABI, functionName: "supplyCap" }),
      read({ address: upstream, abi: PROBE_ABI, functionName: "totalSupply" }),
    ]);
    const supplyCap = cap as bigint;
    const supplyTotal = total as bigint;
    if (supplyCap === 0n) return null;
    return supplyCap > supplyTotal ? supplyCap - supplyTotal : 0n;
  } catch {
    /* 不是 Comet */
  }

  try {
    const room = (await read({
      address: upstream,
      abi: PROBE_ABI,
      functionName: "maxDeposit",
      args: [adapter],
    })) as bigint;
    return room === UINT256_MAX ? null : room;
  } catch {
    return null;
  }
}
