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
}

export interface KeeperConfig {
  rpcUrl: string;
  chainId: number;
  vault: `0x${string}`;
  privateKey?: `0x${string}`;
  dryRun: boolean;
  once: boolean;
  intervalMs: number;
  stateFile: string;
  sources: SourceInput[];
  policy: Policy;
  /** 有效 APY 差小于该值时不从旧池撤资（bps） */
  minApyDeltaBps: number;
  harvestThresholdBps: number;
  /** 可选：分红路由，有未分发份额时自动 distribute() */
  feeRouter?: `0x${string}`;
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
  const dryRun = !argv.includes("--execute") || !pk;

  return {
    rpcUrl: required("BASE_RPC_URL"),
    chainId: num("CHAIN_ID", 8453),
    vault: address("VAULT_ADDRESS"),
    privateKey: pk && pk !== "0x" ? (pk as `0x${string}`) : undefined,
    dryRun,
    once: argv.includes("--once"),
    intervalMs: num("INTERVAL_MS", 60_000),
    stateFile: process.env.STATE_FILE ?? ".keeper-state.json",
    sources,
    policy: {
      idleBufferBps: num("IDLE_BUFFER_BPS", 0),
      minMoveBps: num("MIN_MOVE_BPS", 100),
      maxMovePerCycleBps: num("MAX_MOVE_PER_CYCLE_BPS", 3_000),
    },
    minApyDeltaBps: num("MIN_APY_DELTA_BPS", 50),
    harvestThresholdBps: num("HARVEST_THRESHOLD_BPS", 0),
    feeRouter: process.env.FEE_ROUTER ? address("FEE_ROUTER") : undefined,
  };
}
