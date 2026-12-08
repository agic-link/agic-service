import type { Address } from "viem";

import { aavePoolAbi, adapterKindAbi, cometAbi, cTokenAbi, erc4626Abi } from "./abi.js";
import type { Clients } from "./chain.js";

type Reader = Clients["publicClient"];

const SECONDS_PER_YEAR = 31_536_000;
/** Base 2 秒出块；Compound V2 的 supplyRatePerBlock 需要它换算年化 */
const BLOCKS_PER_YEAR = SECONDS_PER_YEAR / 2;
const UNIT_SHARES = 10n ** 18n;
/** ERC-4626 没有利率视图，用 24 小时前的份额价对比现在 */
const APY_WINDOW_SECONDS = 86_400;

/**
 * 用两次快照的资产变化推算实际年化（bps）。
 * 对任何适配器都适用，不依赖协议自己的利率接口；拿不到直接利率时作为兜底。
 */
export function observedApyBps(prevAssets: bigint, currAssets: bigint, elapsedSec: number): number {
  if (prevAssets <= 0n || elapsedSec <= 0) return 0;

  const delta = currAssets - prevAssets;
  // 用浮点算比率即可：这里只用于排序，不需要 wei 级精度
  const ratio = Number(delta) / Number(prevAssets);
  const annualized = ratio * (31_536_000 / elapsedSec);
  const bps = Math.round(annualized * 10_000);

  // 裁剪到 [-100%, +1000%]，防止异常数据把分配打满
  return Math.max(-10_000, Math.min(100_000, bps));
}

export interface ApyContext {
  /** 当前最新区块 */
  head: bigint;
  /** APY_WINDOW_SECONDS 之前的区块 */
  past: bigint;
  /** 两个区块之间的真实秒数 */
  windowSeconds: number;
}

function clampBps(apy: number): number {
  if (!Number.isFinite(apy) || apy <= 0) return 0;
  return Math.round(Math.min(apy, 10) * 10_000);
}

function compound(ratePerPeriod: number, periods: number): number {
  if (!Number.isFinite(ratePerPeriod) || ratePerPeriod <= 0) return 0;
  return Math.pow(1 + ratePerPeriod, periods) - 1;
}

async function tryRead<T>(run: () => Promise<T>): Promise<T | null> {
  try {
    return await run();
  } catch {
    return null;
  }
}

/** 估算出块时间并定位 24 小时前的区块，供 ERC-4626 历史回推使用 */
export async function prepareApyContext(client: Reader): Promise<ApyContext | null> {
  try {
    const head = await client.getBlockNumber();
    const probeOffset = 20_000n;
    const probe = head > probeOffset ? head - probeOffset : 0n;
    const [headBlock, probeBlock] = await Promise.all([
      client.getBlock({ blockNumber: head }),
      client.getBlock({ blockNumber: probe }),
    ]);

    const probeSpan = Number(headBlock.timestamp - probeBlock.timestamp);
    const secondsPerBlock = probeSpan > 0 ? probeSpan / Number(head - probe) : 2;
    const offset = Math.round(APY_WINDOW_SECONDS / secondsPerBlock);
    if (!Number.isFinite(offset) || offset < 1_000) return null;

    const past = head - BigInt(Math.min(offset, Number(head - 1n)));
    const pastBlock = await client.getBlock({ blockNumber: past });
    return { head, past, windowSeconds: Number(headBlock.timestamp - pastBlock.timestamp) };
  } catch {
    return null;
  }
}

/**
 * 直接读协议利率（bps 口径）。
 * Aave 读 liquidityRate、Comet 读 getSupplyRate、Compound V2 读 supplyRatePerBlock；
 * ERC-4626（Morpho/Yearn 等）没有利率视图，用 24 小时前的份额价回推。
 */
export async function onchainApyBps(
  client: Reader,
  source: Address,
  context?: ApyContext | null,
): Promise<number | null> {
  const [selfApy, pool, comet, cToken, target, underlying] = await Promise.all([
    tryRead(() => client.readContract({ address: source, abi: adapterKindAbi, functionName: "apyBps" })),
    tryRead(() => client.readContract({ address: source, abi: adapterKindAbi, functionName: "pool" })),
    tryRead(() => client.readContract({ address: source, abi: adapterKindAbi, functionName: "comet" })),
    tryRead(() => client.readContract({ address: source, abi: adapterKindAbi, functionName: "cToken" })),
    tryRead(() => client.readContract({ address: source, abi: adapterKindAbi, functionName: "target" })),
    tryRead(() => client.readContract({ address: source, abi: adapterKindAbi, functionName: "underlying" })),
  ]);

  // 适配器自己已经算好的年化（ERC-4626 靠份额价采样）优先，避免再回推历史区块
  if (selfApy !== null && Number(selfApy) > 0) return Number(selfApy);

  try {
    if (pool && underlying) {
      const data = await client.readContract({
        address: pool,
        abi: aavePoolAbi,
        functionName: "getReserveData",
        args: [underlying],
      });
      const apr = Number(data.currentLiquidityRate) / 1e27;
      return clampBps(compound(apr / SECONDS_PER_YEAR, SECONDS_PER_YEAR));
    }

    if (comet) {
      const utilization = await client.readContract({ address: comet, abi: cometAbi, functionName: "getUtilization" });
      const rate = await client.readContract({
        address: comet,
        abi: cometAbi,
        functionName: "getSupplyRate",
        args: [utilization],
      });
      return clampBps(compound(Number(rate) / 1e18, SECONDS_PER_YEAR));
    }

    if (cToken) {
      const rate = await client.readContract({ address: cToken, abi: cTokenAbi, functionName: "supplyRatePerBlock" });
      return clampBps(compound(Number(rate) / 1e18, BLOCKS_PER_YEAR));
    }

    if (target && context && context.windowSeconds > 0) {
      const [nowPrice, pastPrice] = await Promise.all([
        client.readContract({ address: target, abi: erc4626Abi, functionName: "convertToAssets", args: [UNIT_SHARES] }),
        client.readContract({
          address: target,
          abi: erc4626Abi,
          functionName: "convertToAssets",
          args: [UNIT_SHARES],
          blockNumber: context.past,
        }),
      ]);
      if (nowPrice > 0n && pastPrice > 0n) {
        const growth = Number(nowPrice) / Number(pastPrice) - 1;
        return clampBps(compound(growth, SECONDS_PER_YEAR / context.windowSeconds));
      }
    }
  } catch {
    return null;
  }

  return null;
}

