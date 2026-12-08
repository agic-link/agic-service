import { parseAbi, type Address } from "viem";

import type { Clients } from "./chain.js";

/** 只读护栏所需的视图（不属于正常调仓逻辑，单独放一份） */
export const guardrailAbi = parseAbi([
  "function totalAssets() view returns (uint256)",
  "function treasury() view returns (address)",
  "function sources() view returns (address[])",
  "function tradingHalted() view returns (bool)",
  "function depositsPaused() view returns (bool)",
  "function hasRole(bytes32 role, address account) view returns (bool)",
  "function setTradingHalted(bool halted)",
  "function setDepositsPaused(bool paused)",
  "function performanceFeeBps() view returns (uint16)",
  "function owner() view returns (address)",
]);

export interface GuardrailConfig {
  /** 期望的绩效费接收方（应该是 FeeRouter） */
  expectedTreasury?: Address;
  /** 期望的收益源白名单；配置了就做全等比对 */
  expectedSources?: readonly Address[];
  /** 一次 tick 里总资产相对上轮的变化上限（bps），超过就当作异常 */
  maxAssetsJumpBps: number;
  /** 期望的 OPERATOR 地址（keeper 自己） */
  expectedOperator?: Address;
}

export type Severity = "critical" | "warn";

export interface Alert {
  code: string;
  severity: Severity;
  message: string;
}

export interface GuardrailSnapshot {
  totalAssets: bigint;
  treasury: Address;
  sources: readonly Address[];
  tradingHalted: boolean;
  depositsPaused: boolean;
  /** 已发现的问题 */
  alerts: Alert[];
}

function sameAddress(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

function sameSet(a: readonly Address[], b: readonly Address[]): boolean {
  if (a.length !== b.length) return false;
  const left = a.map((x) => x.toLowerCase()).sort();
  const right = b.map((x) => x.toLowerCase()).sort();
  return left.every((value, i) => value === right[i]);
}

/**
 * 每轮巡检一次关键不变量。
 * 目的：一旦私钥/权限被盗，攻击者做的第一件事往往是「改 treasury 收钱」或「加一个恶意 source」，
 * 而不是直接搬本金（OPERATOR 没有这个能力）。这两个信号必须第一时间喊出来。
 */
export async function checkGuardrails(
  publicClient: Clients["publicClient"],
  vault: Address,
  config: GuardrailConfig,
  previousTotalAssets?: bigint,
): Promise<GuardrailSnapshot> {
  // 逐项容错：老版本合约可能没有 tradingHalted 这类视图，读不到就跳过该项检查
  const read = <T>(run: () => Promise<T>) => run().catch(() => undefined as T | undefined);

  const [totalAssets, treasury, sources, tradingHalted, depositsPaused] = await Promise.all([
    read(() => publicClient.readContract({ address: vault, abi: guardrailAbi, functionName: "totalAssets" }) as Promise<bigint>),
    read(() => publicClient.readContract({ address: vault, abi: guardrailAbi, functionName: "treasury" }) as Promise<Address>),
    read(() => publicClient.readContract({ address: vault, abi: guardrailAbi, functionName: "sources" }) as Promise<readonly Address[]>),
    read(() => publicClient.readContract({ address: vault, abi: guardrailAbi, functionName: "tradingHalted" }) as Promise<boolean>),
    read(() => publicClient.readContract({ address: vault, abi: guardrailAbi, functionName: "depositsPaused" }) as Promise<boolean>),
  ]);

  const alerts: Alert[] = [];

  // 1. 绩效费流向被改 = 有人在收钱，最高优先级
  if (config.expectedTreasury && treasury && !sameAddress(treasury, config.expectedTreasury)) {
    alerts.push({
      code: "TREASURY_CHANGED",
      severity: "critical",
      message: `treasury 被改：期望 ${config.expectedTreasury}，实际 ${treasury}`,
    });
  }

  // 2. 收益源白名单被改 = 可能挂了恶意适配器
  if (config.expectedSources && sources && !sameSet(sources, config.expectedSources)) {
    alerts.push({
      code: "SOURCES_CHANGED",
      severity: "critical",
      message: `收益源集合被改：期望 ${config.expectedSources.length} 个，实际 ${sources.length} 个（${sources.join(", ")}）`,
    });
  }

  // 3. OPERATOR 权限被摘掉 = keeper 失效，可能被人接管
  if (config.expectedOperator) {
    const operatorRole = await publicClient.readContract({
      address: vault,
      abi: guardrailAbi,
      functionName: "hasRole",
      args: [
        // keccak256("AGIC_OPERATOR_ROLE")
        "0xb05e1c25b458a85b023d0b68e5bbfeae1f3a3477eeee3441462e4c7a77d2b622",
        config.expectedOperator,
      ],
    }).catch(() => true);
    if (operatorRole === false) {
      alerts.push({
        code: "OPERATOR_REVOKED",
        severity: "critical",
        message: `keeper 的 OPERATOR 权限被摘除（${config.expectedOperator}）`,
      });
    }
  }

  // 4. 总资产跳变 = 可能是异常赎回、黑客抽资，也可能是价格源被操纵
  if (totalAssets !== undefined && previousTotalAssets !== undefined && previousTotalAssets > 0n) {
    const delta = totalAssets > previousTotalAssets ? totalAssets - previousTotalAssets : previousTotalAssets - totalAssets;
    const deltaBps = Number((delta * 10_000n) / previousTotalAssets);
    if (deltaBps > config.maxAssetsJumpBps) {
      alerts.push({
        code: "ASSETS_JUMP",
        severity: "critical",
        message: `总资产单轮变化 ${(deltaBps / 100).toFixed(2)}%，超过阈值 ${(config.maxAssetsJumpBps / 100).toFixed(2)}%`,
      });
    }
  }

  // 5. 闸门状态：有人拉闸说明出过事，至少要让人知道
  if (tradingHalted) {
    alerts.push({ code: "TRADING_HALTED", severity: "warn", message: "交易总闸处于关闭状态（tradingHalted = true）" });
  }
  if (depositsPaused) {
    alerts.push({ code: "DEPOSITS_PAUSED", severity: "warn", message: "存款处于暂停状态（depositsPaused = true）" });
  }

  return {
    totalAssets: totalAssets ?? 0n,
    treasury: treasury ?? ("0x0000000000000000000000000000000000000000" as Address),
    sources: sources ?? [],
    tradingHalted: tradingHalted ?? false,
    depositsPaused: depositsPaused ?? false,
    alerts,
  };
}

/** 把告警打成人能看的日志；critical 用醒目前缀方便 grep */
export function logAlerts(alerts: Alert[]): void {
  for (const alert of alerts) {
    const tag = alert.severity === "critical" ? "🚨 SECURITY ALERT" : "⚠️ warning";
    console.log(`  ${tag} [${alert.code}] ${alert.message}`);
  }
}

/**
 * 自动熔断：发现 critical 告警时拉总闸。
 * 需要调用方私钥持有 GUARDIAN_ROLE（建议单独一把，只给暂停权限）。
 */
export async function autoHalt(
  publicClient: Clients["publicClient"],
  walletClient: Clients["walletClient"] | undefined,
  vault: Address,
  alerts: Alert[],
): Promise<boolean> {
  if (!walletClient?.account) return false;
  if (!alerts.some((alert) => alert.severity === "critical")) return false;

  try {
    const { request } = await publicClient.simulateContract({
      account: walletClient.account,
      address: vault,
      abi: guardrailAbi,
      functionName: "setTradingHalted",
      args: [true],
    });
    const hash = await walletClient.writeContract(request);
    await publicClient.waitForTransactionReceipt({ hash });
    console.log(`  已自动拉闸 tradingHalted=true (tx ${hash})`);
    return true;
  } catch (cause) {
    console.log(`  自动拉闸失败（私钥可能没有 GUARDIAN 权限）：${String(cause).slice(0, 120)}`);
    return false;
  }
}
