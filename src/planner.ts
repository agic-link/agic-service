import type { PlanCall, PlanResult, Policy, SourceState, Target } from "./types.js";

export function effectiveApyBps(apyBps: number, riskBps: number): number {
  return Math.round((apyBps * riskBps) / 10_000);
}

/**
 * 贪心分配 + 多重安全阀：
 * 1. 先留 idleBuffer
 * 2. 按风险加权 APY 从高到低填满各池 cap
 * 3. exit-only 池目标归零（只撤不进）
 * 4. 单笔小于 minMoveBps 不动（防搬砖）
 * 5. 与最优池差距小于 minApyDeltaBps 时不撤资（除非是 cap 超限）
 * 6. 单轮新投入不超过 maxMovePerCycleBps（撤出再投不重复计）
 * 7. 撤资受 adapter.maxWithdraw 限制
 * 8. 先撤后存，撤出的资金可在同一轮里投出去
 */
export function plan(
  totalAssets: bigint,
  idle: bigint,
  sources: SourceState[],
  policy: Policy,
  minApyDeltaBps = 0,
): PlanResult {
  const notes: string[] = [];
  const targets: Target[] = sources.map((source) => ({
    address: source.address,
    label: source.label,
    current: source.current,
    target: 0n,
    effectiveApyBps: effectiveApyBps(source.apyBps, source.riskBps),
  }));

  if (totalAssets === 0n) {
    return { calls: [], targets, notes: ["vault 为空，跳过"] };
  }

  const targetIdle = (totalAssets * BigInt(policy.idleBufferBps)) / 10_000n;
  const allocatable = totalAssets > targetIdle ? totalAssets - targetIdle : 0n;

  const order = sources
    .map((source, index) => ({ index, eff: effectiveApyBps(source.apyBps, source.riskBps) }))
    .sort((a, b) => b.eff - a.eff);

  let remaining = allocatable;
  for (const { index } of order) {
    const source = sources[index];
    const target = targets[index];
    if (!source || !target) continue;
    if (source.exitOnly || remaining <= 0n) continue;

    const want = source.cap < remaining ? source.cap : remaining;
    target.target = want;
    remaining -= want;
  }

  const bestEff = order[0]?.eff ?? 0;
  const minMove = (totalAssets * BigInt(policy.minMoveBps)) / 10_000n;
  let budget = (totalAssets * BigInt(policy.maxMovePerCycleBps)) / 10_000n;

  const withdrawals: PlanCall[] = [];
  let released = 0n;

  for (const [index, source] of sources.entries()) {
    const target = targets[index];
    if (!target) continue;

    const delta = target.target - source.current;
    if (delta >= 0n) continue;

    const gap = bestEff - target.effectiveApyBps;
    const capBreach = source.current > source.cap;
    if (!source.exitOnly && !capBreach && gap < minApyDeltaBps) {
      notes.push(`${source.label}: 与最优池仅差 ${gap}bps，不撤资`);
      continue;
    }

    let out = -delta;
    if (out < minMove) {
      notes.push(`${source.label}: 撤资 ${out} 低于最小变动 ${minMove}`);
      continue;
    }
    if (out > source.maxWithdraw) {
      notes.push(`${source.label}: 流动性限制，撤资 ${out} -> ${source.maxWithdraw}`);
      out = source.maxWithdraw;
    }
    if (out > budget) {
      notes.push(`${source.label}: 单轮预算限制，撤资 ${out} -> ${budget}`);
      out = budget;
    }
    if (out <= 0n) continue;

    budget -= out;
    released += out;
    withdrawals.push({ source: source.address, delta: -out });
  }

  const deposits: PlanCall[] = [];
  let releasedAvailable = released;
  let idleAvailable = idle;

  for (const [index, source] of sources.entries()) {
    const target = targets[index];
    if (!target) continue;

    const delta = target.target - source.current;
    if (delta <= 0n) continue;

    let amount = delta;
    if (amount < minMove) {
      notes.push(`${source.label}: 存入 ${amount} 低于最小变动 ${minMove}`);
      continue;
    }

    const room = source.cap > source.current ? source.cap - source.current : 0n;
    if (amount > room) amount = room;

    const available = releasedAvailable + idleAvailable;
    if (amount > available) {
      notes.push(`${source.label}: 可用资金限制，存入 ${amount} -> ${available}`);
      amount = available;
    }

    // 撤出的资金同轮回投不消耗预算；真正从闲置资金新投入的部分才计预算
    const fromReleased = amount < releasedAvailable ? amount : releasedAvailable;
    let fromIdle = amount - fromReleased;
    if (fromIdle > budget) {
      const allowed = fromReleased + budget;
      notes.push(`${source.label}: 单轮预算限制，存入 ${amount} -> ${allowed}`);
      amount = allowed;
      fromIdle = budget;
    }
    if (amount <= 0n) continue;

    releasedAvailable -= fromReleased;
    budget -= fromIdle;
    idleAvailable -= fromIdle;
    deposits.push({ source: source.address, delta: amount });
  }

  return { calls: [...withdrawals, ...deposits], targets, notes };
}
