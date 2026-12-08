/**
 * 抵押物可靠性体检：读 Morpho 金库的逐市场配置，看这笔 USDC 到底借给了谁。
 * 用法：npx tsx scripts/risk-report.mts [chainId]
 */
import { formatUnits } from "viem";

const CHAIN_ID = Number(process.argv[2] ?? 8453);
const API = "https://blue-api.morpho.org/graphql";

/** 允许的抵押物白名单：稳定币 + 主流 ETH/BTC 衍生品 */
const BLUE_CHIP = new Set(["USDC", "USDT", "DAI", "WETH", "wstETH", "cbETH", "weETH", "cbBTC", "WBTC"]);

const VAULTS: { name: string; address: string }[] = [
  { name: "Morpho Gauntlet USDC Prime", address: "0xeE8F4eC5672F09119b96Ab6fB59C27E1b7e44b61" },
  { name: "Morpho Steakhouse High Yield USDC", address: "0xBEEFA7B88064FeEF0cEe02AAeBBd95D30df3878F" },
  { name: "Yearn OG USDC", address: "0xef417a2512C5a41f69AE4e021648b69a7CdE5D03" },
  { name: "Clearstar cbAssets Vault", address: "0x91C056B6d4311a743614FBc03ac32d4E6A2d3a3c" },
];

interface Allocation {
  supplyAssetsUsd: number;
  market: { lltv: string; collateralAsset: { symbol: string } | null };
}

const QUERY = `query($address: String!, $chainId: Int!) {
  vaultByAddress(address: $address, chainId: $chainId) {
    name
    symbol
    state {
      totalAssetsUsd
      allocation { supplyAssetsUsd market { lltv collateralAsset { symbol } } }
    }
  }
}`;

async function fetchVault(address: string) {
  const res = await fetch(API, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ query: QUERY, variables: { address, chainId: CHAIN_ID } }),
  });
  const json = (await res.json()) as {
    data?: { vaultByAddress: { symbol: string; state: { totalAssetsUsd: number; allocation: Allocation[] } } };
    errors?: { message: string }[];
  };
  if (json.errors?.length) throw new Error(json.errors[0]?.message ?? "graphql error");
  const vault = json.data?.vaultByAddress;
  if (!vault) throw new Error("vault not found");
  return vault;
}

function pct(part: number, total: number): string {
  if (total <= 0) return "0.0%";
  return `${((part / total) * 100).toFixed(1)}%`;
}

/** 粗粒度打分：白名单占比 + 单一市场集中度 + 最低 LLTV */
function suggestRiskBps(blueChipShare: number, maxMarketShare: number, minLltv: number): number {
  let score = 1;
  if (blueChipShare < 0.5) score -= 0.4;
  else if (blueChipShare < 0.8) score -= 0.2;
  if (maxMarketShare > 0.5) score -= 0.2;
  else if (maxMarketShare > 0.3) score -= 0.1;
  if (minLltv > 0.86) score -= 0.1;
  return Math.max(5_000, Math.round(score * 10_000));
}

async function main() {
  for (const item of VAULTS) {
    try {
      const vault = await fetchVault(item.address);
      const total = vault.state.totalAssetsUsd;
      const byCollateral = new Map<string, number>();
      let blueChipUsd = 0;
      let maxMarketUsd = 0;
      let minLltv = 1;

      for (const alloc of vault.state.allocation) {
        const usd = alloc.supplyAssetsUsd ?? 0;
        if (usd > 0) {
          const symbol = alloc.market.collateralAsset?.symbol ?? "（无抵押/闲置）";
          byCollateral.set(symbol, (byCollateral.get(symbol) ?? 0) + usd);
          if (BLUE_CHIP.has(symbol)) blueChipUsd += usd;
          if (usd > maxMarketUsd) maxMarketUsd = usd;
          const lltv = Number(alloc.market.lltv) / 1e18;
          if (lltv > 0 && lltv < minLltv) minLltv = lltv;
        }
      }

      const rows = [...byCollateral.entries()].sort((a, b) => b[1] - a[1]);
      const blueChipShare = total > 0 ? blueChipUsd / total : 0;
      const maxMarketShare = total > 0 ? maxMarketUsd / total : 0;

      console.log(`\n=== ${item.name}  (${vault.symbol})`);
      console.log(`   规模 $${total.toLocaleString("en-US", { maximumFractionDigits: 0 })}`);
      for (const [symbol, usd] of rows.slice(0, 6)) {
        const flag = BLUE_CHIP.has(symbol) ? " " : "!";
        console.log(`   ${flag} ${symbol.padEnd(12)} $${usd.toLocaleString("en-US", { maximumFractionDigits: 0 }).padStart(12)}  ${pct(usd, total)}`);
      }
      if (rows.length > 6) console.log(`     … 其余 ${rows.length - 6} 种`);
      console.log(
        `   白名单抵押占比 ${(blueChipShare * 100).toFixed(1)}% | 单一市场最大 ${(maxMarketShare * 100).toFixed(1)}% | 最低 LLTV ${(minLltv * 100).toFixed(0)}%`,
      );
      console.log(`   建议 riskBps ≈ ${suggestRiskBps(blueChipShare, maxMarketShare, minLltv)}`);
    } catch (cause) {
      console.log(`\n=== ${item.name}\n   ERR ${(cause as Error).message}`);
    }
  }
  void formatUnits;
}

main();
