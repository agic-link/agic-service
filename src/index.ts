import { formatUnits, type Address } from "viem";

import { erc20Abi, feeRouterAbi, recordAbi, registryAbi, vaultAbi, yieldSourceAbi } from "./abi.js";
import { observedApyBps, onchainApyBps, prepareApyContext } from "./apy.js";
import { probeDepositRoom } from "./capacity.js";
import { createClients, type Clients } from "./chain.js";
import { loadConfig, type KeeperConfig } from "./config.js";
import { autoHalt, checkGuardrails, logAlerts, type GuardrailConfig } from "./monitor.js";
import { appendObserveRow, buildObserveRow, buildProposal, saveProposal } from "./observe.js";
import { plan } from "./planner.js";
import { startAdminServer } from "./server.js";
import { loadState, saveState } from "./state.js";
import type { SourceState } from "./types.js";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** 上一轮看到的 NAV，用来发现单轮跳变（进程内即可，不需要落盘） */
let lastSeenTotalAssets: bigint | undefined;

/** 护栏配置全部来自环境变量，没配就只做 fund 流向与闸门检查 */
function guardrailConfig(config: KeeperConfig, operator?: Address): GuardrailConfig {
  return {
    expectedTreasury: config.feeRouter,
    expectedOperator: operator,
    maxAssetsJumpBps: Number(process.env.MAX_ASSETS_JUMP_BPS ?? 1_000),
  };
}

async function tick(
  config: KeeperConfig,
  publicClient: Clients["publicClient"],
  walletClient?: Clients["walletClient"],
): Promise<void> {
  const vault = config.vault;

  // 先巡检护栏：私钥被盗后攻击者通常先改 treasury / 加恶意 source，这两项必须每轮盯住
  const guard = await checkGuardrails(publicClient, vault, guardrailConfig(config, walletClient?.account?.address), lastSeenTotalAssets);
  if (guard.alerts.length > 0) logAlerts(guard.alerts);
  const critical = guard.alerts.some((alert) => alert.severity === "critical");
  if (critical) {
    // 默认只告警不动手；必须显式 AUTO_HALT=1 且处于 auto 模式才会真的拉闸
    if (config.autoHalt && !config.dryRun) {
      await autoHalt(publicClient, walletClient, vault, guard.alerts);
    } else {
      console.log("  （未开自动熔断，仅告警；需要自动拉闸请设 AUTO_HALT=1 并使用 auto 模式）");
    }
    // 重要：告警不等于跳过后面的采集。继续读数、继续写观测，只是本轮不建议也不执行。
    console.log("  本轮建议与执行已暂停，但仍会采集数据");
  }
  lastSeenTotalAssets = guard.totalAssets;

  const [asset, totalAssets, accounted, registry, onchainSources] = await Promise.all([
    publicClient.readContract({ address: vault, abi: vaultAbi, functionName: "asset" }),
    publicClient.readContract({ address: vault, abi: vaultAbi, functionName: "totalAssets" }),
    publicClient.readContract({ address: vault, abi: vaultAbi, functionName: "accountedAssets" }),
    publicClient.readContract({ address: vault, abi: vaultAbi, functionName: "registry" }),
    publicClient.readContract({ address: vault, abi: vaultAbi, functionName: "sources" }),
  ]);

  const [decimals, idle] = await Promise.all([
    publicClient.readContract({ address: asset, abi: erc20Abi, functionName: "decimals" }),
    publicClient.readContract({ address: asset, abi: erc20Abi, functionName: "balanceOf", args: [vault] }),
  ]);

  const fmt = (value: bigint) => formatUnits(value, decimals);
  const fmtSigned = (value: bigint) => `${value < 0n ? "-" : "+"}${fmt(value < 0n ? -value : value)}`;

  const state = await loadState(config.stateFile);
  const now = Math.floor(Date.now() / 1000);
  const apyContext = await prepareApyContext(publicClient);
  const sources: SourceState[] = [];

  for (const address of onchainSources as Address[]) {
    const known = config.sources.find((source) => source.address.toLowerCase() === address.toLowerCase());

    const [current, maxWithdraw, cap, exitOnly, room] = await Promise.all([
      publicClient.readContract({ address, abi: yieldSourceAbi, functionName: "totalAssets" }),
      publicClient.readContract({ address, abi: yieldSourceAbi, functionName: "maxWithdraw" }),
      publicClient.readContract({ address: registry, abi: registryAbi, functionName: "capOf", args: [vault, address] }),
      publicClient.readContract({
        address: registry,
        abi: registryAbi,
        functionName: "isExitOnly",
        args: [vault, address],
      }),
      probeDepositRoom(publicClient, address).catch(() => null),
    ]);

    // 上游存不下了就把有效上限压到当前值，planner 自然不会再把钱搬进去；
    // room 为 null 表示读不到上游上限（如 Aave），仍用 registry 的 cap。
    const upstreamCap = room === null ? cap : current + room;
    const effectiveCap = upstreamCap < cap ? upstreamCap : cap;

    const key = address.toLowerCase();
    const previous = state[key];
    const observed = previous ? observedApyBps(BigInt(previous.assets), current, now - previous.at) : 0;
    state[key] = { assets: current.toString(), at: now };

    // 优先用链上直接利率，拿不到再退回两次快照的观测值
    const onchain = known?.apyOverrideBps === undefined ? await onchainApyBps(publicClient, address, apyContext) : null;
    const rawApy = known?.apyOverrideBps ?? onchain ?? observed;
    // 明显不现实的读数（例如老适配器算出 50% 年化）按 0 处理，否则会污染排序与建议
    const implausible = rawApy > config.maxPlausibleApyBps;
    const apyBps = implausible ? 0 : rawApy;
    const label = known?.label ?? `${address.slice(0, 6)}…${address.slice(-4)}`;

    if (implausible) {
      console.log(`  ${label}: APY ${(rawApy / 100).toFixed(2)}% 超出合理范围，本轮按 0 计`);
    }
    // 链上有、配置里没有：多半是地址写错或漏配。这种池子本轮完全不碰，只报警。
    const unmanaged = known === undefined;
    if (unmanaged) {
      console.log(`  ⚠️ ${label}: 不在 SOURCES_JSON 里，本轮保持原样（不投不撤，请核对地址）`);
    }
    if (room === 0n) console.log(`  ${label}: 上游已满，本轮不再存入`);

    sources.push({
      address,
      label,
      current,
      cap: effectiveCap,
      maxWithdraw,
      exitOnly,
      apyBps,
      riskBps: known?.riskBps ?? 5_000,
      unmanaged,
    });
  }

  const result = plan(totalAssets, idle, sources, config.policy, config.minApyDeltaBps);

  console.log(`[tick] total=${fmt(totalAssets)} idle=${fmt(idle)} supply=${sources.length}`);
  for (const target of result.targets) {
    console.log(
      `  ${target.label}: ${fmt(target.current)} -> ${fmt(target.target)} (eff ${target.effectiveApyBps}bps)`,
    );
  }
  for (const note of result.notes) console.log(`  note: ${note}`);

  if (result.calls.length > 0) {
    console.log(`  计划: ${result.calls.map((call) => `${call.source}:${fmtSigned(call.delta)}`).join(" ")}`);
  } else {
    console.log("  无需调仓");
  }

  // --- 采集：每轮都把「看到的」和「建议的」写进观测日志，供后台看趋势 ---
  {
    try {
      const row = buildObserveRow({
        vault,
        decimals,
        totalAssets,
        idle,
        sources,
        targets: result.targets,
        policy: config.policy,
        minApyDeltaBps: config.minApyDeltaBps,
        recommendsRebalance: result.calls.length > 0,
      });
      await appendObserveRow(config.observeFile, row, config.observeMaxRows);
    } catch (cause) {
      console.log(`  观测写入失败: ${String(cause).slice(0, 120)}`);
    }
  }

  // --- 建议：propose 模式下把本轮方案落盘，等人在后台确认，绝不自动执行 ---
  if (config.mode === "propose" && !critical && result.calls.length > 0) {
    const proposal = buildProposal({
      vault,
      decimals,
      totalAssets,
      idle,
      sources,
      targets: result.targets,
      policy: config.policy,
      notes: result.notes,
    });
    if (proposal) {
      try {
        await saveProposal(config.proposalFile, proposal);
        console.log(
          `  建议方案已存盘 id=${proposal.id} 预计加权 APY ${(proposal.currentBlendedApyBps / 100).toFixed(2)}% -> ${(
            proposal.proposedBlendedApyBps / 100
          ).toFixed(2)}%，单池最高占比 ${(proposal.maxShareAfterBps / 100).toFixed(1)}%`,
        );
        for (const reason of proposal.reasons.slice(0, 6)) console.log(`    · ${reason}`);
      } catch (cause) {
        console.log(`  建议方案写入失败: ${String(cause).slice(0, 120)}`);
      }
    }
  }

  const gain = totalAssets > accounted ? totalAssets - accounted : 0n;
  const shouldHarvest =
    config.harvestThresholdBps > 0 &&
    accounted > 0n &&
    gain * 10_000n >= accounted * BigInt(config.harvestThresholdBps);

  if (config.dryRun || critical) {
    const label = critical
      ? "护栏告警，本轮不执行"
      : config.mode === "propose"
        ? "propose 模式，仅出建议不执行"
        : "dry-run，不发送交易";
    console.log(`  ${label}`);
    await saveState(config.stateFile, state);
    return;
  }

  if (!walletClient?.account) throw new Error("缺少 PRIVATE_KEY，无法发送交易");
  const account = walletClient.account;

  // 维护 ERC4626 适配器的份额价采样，poke 的链上年化靠它们
  // 默认关闭：采样也是交易，只在显式 WRITE_SAMPLES=1 时执行
  if (config.writeSamples) {
    for (const address of onchainSources as Address[]) {
      try {
        const { request } = await publicClient.simulateContract({
          account,
          address,
          abi: recordAbi,
          functionName: "record",
        });
        const hash = await walletClient.writeContract(request);
        await publicClient.waitForTransactionReceipt({ hash });
        console.log(`  record tx: ${hash}`);
      } catch {
        /* 不支持 record 或未到采样间隔，跳过 */
      }
    }
  }

  if (result.calls.length > 0) {
    // 用目标权重而不是绝对金额：一笔交易完成多池撤资 + 多池存入
    const sources: Address[] = [];
    const targetBps: number[] = [];
    for (const target of result.targets) {
      sources.push(target.address as Address);
      const bps = totalAssets > 0n ? Number((target.target * 10_000n) / totalAssets) : 0;
      targetBps.push(Math.min(bps, 10_000));
    }
    console.log(
      `  权重: ${sources.map((source, i) => `${source}:${targetBps[i]}bps`).join(" ")}`,
    );

    const { request } = await publicClient.simulateContract({
      account,
      address: vault,
      abi: vaultAbi,
      functionName: "rebalanceTo",
      args: [sources, targetBps],
    });
    const hash = await walletClient.writeContract(request);
    console.log(`  rebalanceTo tx: ${hash}`);
    await publicClient.waitForTransactionReceipt({ hash });
  }

  if (shouldHarvest) {
    const { request } = await publicClient.simulateContract({
      account,
      address: vault,
      abi: vaultAbi,
      functionName: "harvest",
    });
    const hash = await walletClient.writeContract(request);
    console.log(`  harvest tx: ${hash}`);
    await publicClient.waitForTransactionReceipt({ hash });
  }

  await maybeDistribute(config, publicClient, walletClient, account);

  await saveState(config.stateFile, state);
}

/**
 * 若配置了 FEE_ROUTER，且任一金库已累积绩效费份额，就把它们拆给分红卡与 treasury。
 * 任何地址都可以调用，这里只是把它纳入 keeper 的常规循环。
 */
async function maybeDistribute(
  config: KeeperConfig,
  publicClient: Clients["publicClient"],
  walletClient: Clients["walletClient"] | undefined,
  account: NonNullable<Clients["walletClient"]>["account"],
): Promise<void> {
  const router = config.feeRouter;
  if (!router) return;
  // 分账同样是写操作，默认关闭
  if (!config.autoDistribute) return;

  const shares = (await publicClient.readContract({
    address: router,
    abi: feeRouterAbi,
    functionName: "pendingShares",
  })) as bigint[];

  if (!shares.some((value) => value > 0n)) return;

  console.log(`  分红路由待分账份额: [${shares.map(String).join(", ")}]`);
  if (!walletClient || config.dryRun) return;

  const { request } = await publicClient.simulateContract({
    account,
    address: router,
    abi: feeRouterAbi,
    functionName: "distribute",
  });
  const hash = await walletClient.writeContract(request);
  console.log(`  distribute tx: ${hash}`);
  await publicClient.waitForTransactionReceipt({ hash });
}

export async function run(config: KeeperConfig, clients: Clients) {
  const modeLabel = config.dryRun ? `${config.mode.toUpperCase()}（不发交易）` : "AUTO（会执行调仓）";
  console.log(`AGIC keeper | vault=${config.vault} chain=${config.chainId} ${modeLabel}`);

  for (;;) {
    try {
      await tick(config, clients.publicClient, clients.walletClient);
    } catch (error) {
      console.error("[tick] 失败:", error);
    }

    if (config.once) break;
    await sleep(config.intervalMs);
  }
}

async function main(): Promise<void> {
  const config = loadConfig();
  // 只读观测接口：默认开，方便后台随时查看采集到的池子表现
  if (process.env.ADMIN !== "0") startAdminServer();
  const clients = createClients(config);
  await run(config, clients);
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});

