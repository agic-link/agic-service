import type { Policy } from "./config.js";

export interface SourceState {
  address: `0x${string}`;
  label: string;
  /** 当前在该池里的资产 */
  current: bigint;
  /** 协议允许的上限（绝对量） */
  cap: bigint;
  /** 当前可立即取回的量 */
  maxWithdraw: bigint;
  /** exit-only 的池只减不增 */
  exitOnly: boolean;
  /** 年化，bps */
  apyBps: number;
  /** 风险权重，0-10000 */
  riskBps: number;
}

export interface PlanCall {
  source: `0x${string}`;
  delta: bigint;
}

export interface Target {
  address: `0x${string}`;
  label: string;
  current: bigint;
  target: bigint;
  effectiveApyBps: number;
}

export interface PlanResult {
  calls: PlanCall[];
  targets: Target[];
  notes: string[];
}

export type { Policy };
