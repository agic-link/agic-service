import "dotenv/config";

export interface SourceInput {
  address: `0x${string}`;
  label: string;
  /** 风险权重：0-10000，10000 表示不折价 */
  riskBps: number;
  /** 可选：手工指定年化（bps）。不填则用链上观测值 */
  apyOverrideBps?: number;
}

export interface Policy {
  /** 保留在 vault 里的闲置资金比例（默认 0：不留闲置，应需赎回时从各池抽回） */
  idleBufferBps: number;
  /** 小于该比例的调仓直接忽略，避免搬砖 */
  minMoveBps: number;
  /** 单次最多搬动总资产的多少 */
  maxMovePerCycleBps: number;
  /**
   * 单个收益源最多占总资产的比例。
   * 没有这条限制时，planner 会把钱全塞给年化最高的那个池，等于把分散风险又收了回去。
   */
  maxSourceShareBps: number;
}

/**
 * 运行模式：
 * - observe：只采集数据，不动链上
 * - propose：采集 + 生成「建议分配方案」并落盘供后台审阅，不动链上（默认）
 * - auto：按规则自动执行调仓（仍需 --execute + LIVE_TRADING=1 双确认）
 */
export type KeeperMode = "observe" | "propose" | "auto";

export interface KeeperConfig {
  rpcUrl: string;
  chainId: number;
  vault: `0x${string}`;
  privateKey?: `0x${string}`;
  /** 运行模式（observe / propose / auto） */
  mode: KeeperMode;
  /** 干跑：true 时本轮不发送任何交易 */
  dryRun: boolean;
  once: boolean;
  intervalMs: number;
  stateFile: string;
  /** 建议方案落盘位置，后台接口读它 */
  proposalFile: string;
  sources: SourceInput[];
  policy: Policy;
  /** 有效 APY 差小于该值时不从旧池撤资（bps） */
  minApyDeltaBps: number;
  /**
   * 超过这个年化就当读数异常（bps）。
   * 实测 Yearn 这类老适配器会算出 50% 这种数字，不过滤会直接污染分析与排序。
   */
  maxPlausibleApyBps: number;
  harvestThresholdBps: number;
  /** 可选：分红路由 */
  feeRouter?: `0x${string}`;

  // ---- 以下开关全部默认 false：默认行为是「只观测，不改链上状态」 ----
  /** 是否允许自动拉闸（setTradingHalted）。默认 false，只告警不动手 */
  autoHalt: boolean;
  /** 是否允许写链上采样 record()。默认 false */
  writeSamples: boolean;
  /** 是否允许自动 distribute()。默认 false */
  autoDistribute: boolean;
  /** 观测日志（JSONL），每轮追加一行，供事后分析各池表现 */
  observeFile: string;
  /** 观测日志里每个池保留的最大样本数（超出后按天聚合，防止无限增长） */
  observeMaxRows: number;
}

function num(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) throw new Error(`${name} 不是有效数字: ${raw}`);
  return value;
}

function required(name: string): string {
  const raw = process.env[name];
  if (!raw) throw new Error(`缺少环境变量 ${name}`);
  return raw;
}

function address(name: string, fallback?: string): `0x${string}` {
  const raw = process.env[name] || fallback;
  if (!raw || !/^0x[0-9a-fA-F]{40}$/.test(raw)) {
    throw new Error(`${name} 不是合法地址: ${raw}`);
  }
  return raw as `0x${string}`;
}

export function loadConfig(argv: string[] = process.argv.slice(2)): KeeperConfig {
  const sourcesRaw = process.env.SOURCES_JSON ?? "[]";
  let sources: SourceInput[];
  try {
    sources = JSON.parse(sourcesRaw) as SourceInput[];
  } catch {
    throw new Error("SOURCES_JSON 不是合法 JSON");
  }
  for (const source of sources) {
    if (!/^0x[0-9a-fA-F]{40}$/.test(source.address)) {
      throw new Error(`收益源地址非法: ${source.address}`);
    }
    if (source.riskBps < 0 || source.riskBps > 10_000) {
      throw new Error(`riskBps 必须在 0-10000: ${source.label}`);
    }
  }

  const pk = process.env.PRIVATE_KEY;
  const stateFile = process.env.STATE_FILE ?? ".keeper-state.json";

  // 三档模式：默认 propose —— 采集 + 出建议，但不自己动手。
  // 只有 auto 且同时给出 --execute 与 LIVE_TRADING=1 才会真的发交易（双确认防手滑）。
  const modeRaw = (process.env.KEEPER_MODE ?? "propose").toLowerCase();
  const mode: KeeperMode = modeRaw === "auto" || modeRaw === "observe" ? modeRaw : "propose";
  const confirmed = argv.includes("--execute") && process.env.LIVE_TRADING === "1" && Boolean(pk && pk !== "0x");
  const dryRun = mode !== "auto" || !confirmed;

  return {
    rpcUrl: required("BASE_RPC_URL"),
    chainId: num("CHAIN_ID", 8453),
    vault: address("VAULT_ADDRESS"),
    privateKey: pk && pk !== "0x" ? (pk as `0x${string}`) : undefined,
    mode,
    dryRun,
    once: argv.includes("--once"),
    intervalMs: num("INTERVAL_MS", 60_000),
    stateFile,
    proposalFile: process.env.PROPOSAL_FILE ?? `${stateFile}.proposal.json`,
    sources,
    policy: {
      idleBufferBps: num("IDLE_BUFFER_BPS", 0),
      minMoveBps: num("MIN_MOVE_BPS", 100),
      maxMovePerCycleBps: num("MAX_MOVE_PER_CYCLE_BPS", 3_000),
      maxSourceShareBps: num("MAX_SOURCE_SHARE_BPS", 3_400),
    },
    minApyDeltaBps: num("MIN_APY_DELTA_BPS", 50),
    maxPlausibleApyBps: num("MAX_PLAUSIBLE_APY_BPS", 3_000),
    harvestThresholdBps: num("HARVEST_THRESHOLD_BPS", 0),
    feeRouter: process.env.FEE_ROUTER ? address("FEE_ROUTER") : undefined,

    autoHalt: process.env.AUTO_HALT === "1",
    writeSamples: process.env.WRITE_SAMPLES === "1",
    autoDistribute: process.env.AUTO_DISTRIBUTE === "1",
    observeFile: process.env.OBSERVE_FILE ?? `${stateFile}.observe.jsonl`,
    observeMaxRows: num("OBSERVE_MAX_ROWS", 20_000),
  };
}
