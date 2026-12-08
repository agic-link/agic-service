import { describe, expect, it } from "vitest";

import { effectiveApyBps, plan } from "../src/planner.js";
import type { SourceState } from "../src/types.js";

const A = "0x0000000000000000000000000000000000000001" as const;
const B = "0x0000000000000000000000000000000000000002" as const;

const policy = {
  idleBufferBps: 0,
  minMoveBps: 0,
  maxMovePerCycleBps: 10_000,
  // 测试里默认不限制单池占比，单独用用例覆盖集中度限制
  maxSourceShareBps: 10_000,
};

function source(address: `0x${string}`, overrides: Partial<SourceState> = {}): SourceState {
  return {
    address,
    label: address.slice(-2),
    current: 0n,
    cap: 1_000_000n,
    maxWithdraw: 1_000_000n,
    exitOnly: false,
    apyBps: 0,
    riskBps: 10_000,
    ...overrides,
  };
}

describe("effectiveApyBps", () => {
  it("按风险权重折价", () => {
    expect(effectiveApyBps(600, 5_000)).toBe(300);
    expect(effectiveApyBps(400, 10_000)).toBe(400);
  });
});

describe("plan", () => {
  it("池子不够时按均分兜底，宁可超上限也不留闲置", () => {
    const capped = { ...policy, maxSourceShareBps: 3_400 };
    const result = plan(1_000n, 0n, [source(A, { apyBps: 900 }), source(B, { apyBps: 500 })], capped);
    const targets = Object.fromEntries(result.targets.map((t) => [t.address, t.target]));
    // 只有两个池，34% 上限装不下全部资金 → 均分 50/50
    expect(targets[A]).toBe(500n);
    expect(targets[B]).toBe(500n);
  });

  it("池子足够时单池上限生效", () => {
    const capped = { ...policy, maxSourceShareBps: 3_400 };
    const C = "0x0000000000000000000000000000000000000003" as const;
    const D = "0x0000000000000000000000000000000000000004" as const;
    const result = plan(
      1_000n,
      0n,
      [
        source(A, { apyBps: 900 }),
        source(B, { apyBps: 500 }),
        source(C, { apyBps: 400 }),
        source(D, { apyBps: 300 }),
      ],
      capped,
    );
    const targets = Object.fromEntries(result.targets.map((t) => [t.address, t.target]));
    // 每个池最多 34%，前三个就吃完了
    expect(targets[A]).toBe(340n);
    expect(targets[B]).toBe(340n);
    expect(targets[C]).toBe(320n);
    expect(targets[D]).toBe(0n);
  });

  it("空 vault 不产生调用", () => {
    const result = plan(0n, 0n, [source(A)], policy);
    expect(result.calls).toHaveLength(0);
  });

  it("按有效 APY 从高到低填满 cap", () => {
    const result = plan(1_000n, 1_000n, [source(A, { apyBps: 500, cap: 400n }), source(B, { apyBps: 300 })], policy);
    expect(result.calls).toEqual([
      { source: A, delta: 400n },
      { source: B, delta: 600n },
    ]);
  });

  it("风险折价会改变排序", () => {
    const result = plan(
      1_000n,
      1_000n,
      [source(A, { apyBps: 600, riskBps: 5_000 }), source(B, { apyBps: 400, riskBps: 10_000 })],
      policy,
    );
    expect(result.calls).toEqual([{ source: B, delta: 1_000n }]);
  });

  it("保留 idle buffer", () => {
    const result = plan(1_000n, 1_000n, [source(A, { apyBps: 500 })], {
      ...policy,
      idleBufferBps: 500,
    });
    expect(result.calls).toEqual([{ source: A, delta: 950n }]);
  });

  it("exit-only 池只撤不进，并在同一轮投出去", () => {
    const result = plan(
      1_000n,
      0n,
      [source(A, { current: 1_000n, exitOnly: true, apyBps: 500 }), source(B, { apyBps: 400 })],
      policy,
    );
    expect(result.calls).toEqual([
      { source: A, delta: -1_000n },
      { source: B, delta: 1_000n },
    ]);
  });

  it("单轮搬动不超过 maxMovePerCycleBps", () => {
    const result = plan(1_000n, 1_000n, [source(A, { apyBps: 500 })], {
      ...policy,
      maxMovePerCycleBps: 3_000,
    });
    expect(result.calls).toEqual([{ source: A, delta: 300n }]);
  });

  it("撤资受 maxWithdraw 限制", () => {
    const result = plan(
      1_000n,
      0n,
      [
        source(A, { current: 1_000n, exitOnly: true, apyBps: 500, maxWithdraw: 400n }),
        source(B, { apyBps: 400 }),
      ],
      policy,
    );
    expect(result.calls).toEqual([
      { source: A, delta: -400n },
      { source: B, delta: 400n },
    ]);
  });

  it("收益差不够时不做无意义搬迁", () => {
    const result = plan(1_000n, 0n, [source(A, { current: 1_000n, apyBps: 500 })], {
      ...policy,
      idleBufferBps: 5_000,
    }, 200);
    // 目标降到 500，但与最优池差 0bps，不撤
    expect(result.calls).toHaveLength(0);
    expect(result.notes.join(" ")).toContain("不撤资");
  });

  it("小于最小变动直接忽略", () => {
    const result = plan(1_000n, 1_000n, [source(A, { apyBps: 500, cap: 5n })], {
      ...policy,
      minMoveBps: 100,
    });
    expect(result.calls).toHaveLength(0);
  });

  it("cap 被下调时即使收益差不大也要撤资", () => {
    const result = plan(
      1_000n,
      0n,
      [source(A, { current: 1_000n, cap: 400n, apyBps: 500 }), source(B, { cap: 600n, apyBps: 400 })],
      policy,
      200,
    );
    expect(result.calls).toEqual([
      { source: A, delta: -600n },
      { source: B, delta: 600n },
    ]);
  });

  it("先撤后存", () => {
    const result = plan(
      1_000n,
      0n,
      [source(A, { current: 500n, apyBps: 100 }), source(B, { apyBps: 500 })],
      policy,
    );
    const negatives = result.calls.filter((call) => call.delta < 0n);
    const positives = result.calls.filter((call) => call.delta > 0n);
    expect(negatives).toHaveLength(1);
    expect(positives).toHaveLength(1);
    expect(result.calls[0]?.delta).toBeLessThan(0n);
  });
});
