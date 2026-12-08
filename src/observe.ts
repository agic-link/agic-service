import { appendFile, readFile, rename, writeFile } from "node:fs/promises";

import type { Policy, SourceState, Target } from "./types.js";

/**
 * 观测记录：每轮把「看到的真实情况 + 建议分配」追加成一行 JSON。
 * 这是 keeper 的主职责——持续收集各池的 APY / 容量 / 风险，
 * 供事后分析出「一段时间内更稳的组合」，而不是立刻去动链上资金。
 */
export interface ObserveSourceRow {
  address: string;
  label: string;
  /** 当前实际在该池里的资产 */
  current: string;
  /** 有效上限（registry cap 与上游存款余量取小） */
  cap: string;
  /** 当前可立即赎回量 */
  maxWithdraw: string;
  exitOnly: boolean;
  /** 原始 APY（bps） */
  apyBps: number;
  /** 风险权重（bps） */
  riskBps: number;
  /** 风险加权后的有效 APY（bps） */
  effectiveApyBps: number;
  /** 建议目标（绝对量） */
  target: string;
}

export interface ObserveRow {
  version: 1;
  ts: number;
  vault: string;
  /** 底层资产小数位，后台格式化金额时用 */
  decimals: number;
  totalAssets: string;
  idle: string;
  policy: Pick<Policy, "minMoveBps" | "maxMovePerCycleBps" | "maxSourceShareBps"> & {
    minApyDeltaBps: number;
  };
  /** 本轮 planner 是否认为需要动手（仅建议，不代表已执行） */
  recommendsRebalance: boolean;
  sources: ObserveSourceRow[];
}

export function buildObserveRow(params: {
  vault: string;
  decimals: number;
  totalAssets: bigint;
  idle: bigint;
  sources: SourceState[];
  targets: Target[];
  policy: Policy;
  minApyDeltaBps: number;
  recommendsRebalance: boolean;
}): ObserveRow {
  const { vault, decimals, totalAssets, idle, sources, targets, policy, minApyDeltaBps, recommendsRebalance } = params;

  const rows: ObserveSourceRow[] = sources.map((source, index) => {
    const target = targets[index];
    return {
      address: source.address.toLowerCase(),
      label: source.label,
      current: source.current.toString(),
      cap: source.cap.toString(),
      maxWithdraw: source.maxWithdraw.toString(),
      exitOnly: source.exitOnly,
      apyBps: source.apyBps,
      riskBps: source.riskBps,
      effectiveApyBps: target?.effectiveApyBps ?? 0,
      target: (target?.target ?? 0n).toString(),
    };
  });

  return {
    version: 1,
    ts: Math.floor(Date.now() / 1000),
    vault: vault.toLowerCase(),
    decimals,
    totalAssets: totalAssets.toString(),
    idle: idle.toString(),
    policy: {
      minMoveBps: policy.minMoveBps,
      maxMovePerCycleBps: policy.maxMovePerCycleBps,
      maxSourceShareBps: policy.maxSourceShareBps,
      minApyDeltaBps,
    },
    recommendsRebalance,
    sources: rows,
  };
}

/** 追加一行；文件过长时就地裁剪到最近 maxRows 行（避免长期运行把磁盘写满） */
export async function appendObserveRow(file: string, row: ObserveRow, maxRows: number): Promise<void> {
  await appendFile(file, `${JSON.stringify(row)}\n`, "utf8");
  if (maxRows <= 0) return;

  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch {
    return;
  }
  const lines = raw.split("\n").filter((line) => line.trim() !== "");
  if (lines.length <= maxRows) return;

  const kept = `${lines.slice(lines.length - maxRows).join("\n")}\n`;
  const tmp = `${file}.tmp`;
  await writeFile(tmp, kept, "utf8");
  await rename(tmp, file);
}

export async function loadObserveRows(file: string): Promise<ObserveRow[]> {
  const raw = await readFile(file, "utf8");
  const rows: ObserveRow[] = [];
  for (const line of raw.split("\n")) {
    if (line.trim() === "") continue;
    try {
      const parsed = JSON.parse(line) as ObserveRow;
      if (parsed.version === 1) rows.push(parsed);
    } catch {
      // 半行（进程被杀）直接跳过
    }
  }
  return rows;
}

/** 一条待人工确认的调仓建议。keeper 只负责算，是否执行由人决定。 */
export interface Proposal {
  version: 1;
  id: string;
  ts: number;
  vault: string;
  decimals: number;
  /** 建议时的总资产与闲置 */
  totalAssets: string;
  idle: string;
  /** 建议动作（正=存入，负=撤出） */
  calls: { address: string; label: string; delta: string; shareDeltaBps: number }[];
  /** 建议后的目标权重，供 rebalanceTo 直接使用 */
  targets: { address: string; label: string; targetBps: number }[];
  /** 当前加权 APY 与建议后加权 APY（bps，已含风险折价） */
  currentBlendedApyBps: number;
  proposedBlendedApyBps: number;
  /** 建议执行后的单池最大占比（bps），用于人工判断集中度是否可接受 */
  maxShareAfterBps: number;
  reasons: string[];
}

function blendedApy(totalAssets: bigint, legs: { amount: bigint; apyBps: number }[]): number {
  if (totalAssets === 0n) return 0;
  let weighted = 0n;
  for (const leg of legs) weighted += leg.amount * BigInt(leg.apyBps);
  return Number(weighted / totalAssets);
}

export function buildProposal(params: {
  vault: string;
  decimals: number;
  totalAssets: bigint;
  idle: bigint;
  sources: SourceState[];
  targets: Target[];
  policy: Policy;
  notes: string[];
}): Proposal | null {
  const { vault, decimals, totalAssets, idle, sources, targets, policy, notes } = params;
  if (totalAssets === 0n) return null;

  const calls: Proposal["calls"] = [];
  for (const [index, source] of sources.entries()) {
    const target = targets[index];
    if (!target) continue;
    const delta = target.target - source.current;
    if (delta === 0n) continue;
    calls.push({
      address: source.address,
      label: source.label,
      delta: delta.toString(),
      shareDeltaBps: Number((delta * 10_000n) / totalAssets),
    });
  }
  if (calls.length === 0) return null;

  const targetBpsList = targets.map((target) => ({
    address: target.address,
    label: target.label,
    targetBps: Number((target.target * 10_000n) / totalAssets),
  }));

  const currentBlended = blendedApy(
    totalAssets,
    sources.map((source, index) => ({
      amount: source.current,
      apyBps: targets[index]?.effectiveApyBps ?? 0,
    })),
  );
  const proposedBlended = blendedApy(
    totalAssets,
    targets.map((target) => ({ amount: target.target, apyBps: target.effectiveApyBps })),
  );
  const maxShareAfter = targetBpsList.reduce((max, row) => (row.targetBps > max ? row.targetBps : max), 0);

  const reasons = [...notes];
  const gain = proposedBlended - currentBlended;
  if (gain > 0) reasons.unshift(`预计加权 APY +${(gain / 100).toFixed(2)}%（已按风险折价）`);
  if (maxShareAfter > policy.maxSourceShareBps) {
    reasons.push(
      `⚠️ 建议后单池占比 ${(maxShareAfter / 100).toFixed(1)}% 仍高于上限 ${(policy.maxSourceShareBps / 100).toFixed(1)}%（可用资金/容量受限）`,
    );
  }
  if (idle > 0n) reasons.push(`闲置 ${idle} 未投出`);

  return {
    version: 1,
    id: `${Math.floor(Date.now() / 1000)}`,
    ts: Math.floor(Date.now() / 1000),
    vault: vault.toLowerCase(),
    decimals,
    totalAssets: totalAssets.toString(),
    idle: idle.toString(),
    calls,
    targets: targetBpsList,
    currentBlendedApyBps: currentBlended,
    proposedBlendedApyBps: proposedBlended,
    maxShareAfterBps: maxShareAfter,
    reasons,
  };
}

export async function saveProposal(file: string, proposal: Proposal): Promise<void> {
  const tmp = `${file}.tmp`;
  await writeFile(tmp, JSON.stringify(proposal, null, 2), "utf8");
  await rename(tmp, file);
}

export async function loadProposal(file: string): Promise<Proposal | undefined> {
  try {
    const parsed = JSON.parse(await readFile(file, "utf8")) as Proposal;
    return parsed.version === 1 ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** 一段时间内的池子表现汇总：每个池的 APY 分布、容量、被建议次数 */
export interface SourceSummary {
  address: string;
  label: string;
  samples: number;
  apyMeanBps: number;
  apyMinBps: number;
  apyMaxBps: number;
  apyLastBps: number;
  effectiveApyMeanBps: number;
  capMedian: string;
  currentMedian: string;
  targetMeanShareBps: number;
  exitOnlySamples: number;
}

export function summarize(rows: ObserveRow[]): { vault: string; from: number; to: number; sources: SourceSummary[] } {
  // 连 totalAssets 一起存，算占比时分母必须是那一轮的总资产，不能用单个池的钱
  const bySource = new Map<string, { item: ObserveSourceRow; total: bigint }[]>();
  for (const row of rows) {
    const total = row.totalAssets ? BigInt(row.totalAssets) : 0n;
    for (const source of row.sources) {
      const list = bySource.get(source.address) ?? [];
      list.push({ item: source, total });
      bySource.set(source.address, list);
    }
  }

  const median = (values: bigint[]): bigint => {
    if (values.length === 0) return 0n;
    const sorted = [...values].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    return sorted[Math.floor(sorted.length / 2)] ?? 0n;
  };

  const sources: SourceSummary[] = [];
  for (const [address, entries] of bySource) {
    const items = entries.map((entry) => entry.item);
    const apys = items.map((item) => item.apyBps);
    const effs = items.map((item) => item.effectiveApyBps);
    const avg = (values: number[]) => Math.round(values.reduce((a, b) => a + b, 0) / values.length);
    const last = items[items.length - 1];
    sources.push({
      address,
      label: last?.label ?? address,
      samples: items.length,
      apyMeanBps: avg(apys),
      apyMinBps: Math.min(...apys),
      apyMaxBps: Math.max(...apys),
      apyLastBps: last?.apyBps ?? 0,
      effectiveApyMeanBps: avg(effs),
      capMedian: median(items.map((item) => BigInt(item.cap))).toString(),
      currentMedian: median(items.map((item) => BigInt(item.current))).toString(),
      targetMeanShareBps: avg(
        entries.map(({ item, total }) => {
          const base = total > 0n ? total : 1n;
          return Number((BigInt(item.target) * 10_000n) / base);
        }),
      ),
      exitOnlySamples: items.filter((item) => item.exitOnly).length,
    });
  }

  sources.sort((a, b) => b.effectiveApyMeanBps - a.effectiveApyMeanBps);

  return {
    vault: rows[0]?.vault ?? "",
    from: rows[0]?.ts ?? 0,
    to: rows[rows.length - 1]?.ts ?? 0,
    sources,
  };
}
