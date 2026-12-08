/**
 * 候选收益源体检：读资产、规模、24h 份额价年化、存取能力。
 * 用法：npx tsx scripts/probe-sources.mts [rpcUrl]
 */
import { createPublicClient, formatUnits, http, parseAbi, type Address } from "viem";

const RPC = process.argv[2] ?? "https://base-rpc.publicnode.com";
const SECONDS_PER_YEAR = 31_536_000;
const UNIT = 10n ** 18n;

const erc4626 = parseAbi([
  "function symbol() view returns (string)",
  "function asset() view returns (address)",
  "function decimals() view returns (uint8)",
  "function totalAssets() view returns (uint256)",
  "function totalSupply() view returns (uint256)",
  "function convertToAssets(uint256 shares) view returns (uint256)",
  "function maxDeposit(address receiver) view returns (uint256)",
]);

const erc20 = parseAbi(["function symbol() view returns (string)", "function decimals() view returns (uint8)"]);

const CANDIDATES: { name: string; chain: string; address: Address }[] = [
  { name: "Steakhouse High Yield USDC v1.1", chain: "Morpho", address: "0xBEEFA7B88064FeEF0cEe02AAeBBd95D30df3878F" },
  { name: "Gauntlet USDC Frontier", chain: "Morpho", address: "0x236919F11ff9eA9550A4287696C2FC9e18E6e890" },
  { name: "Yearn OG USDC", chain: "Morpho", address: "0xef417a2512C5a41f69AE4e021648b69a7CdE5D03" },
  { name: "Gauntlet USDC Prime (current)", chain: "Morpho", address: "0xeE8F4eC5672F09119b96Ab6fB59C27E1b7e44b61" },
  { name: "Moonwell Flagship USDC", chain: "Morpho", address: "0xc1256Ae5FF1cf2719D4937adb3bbCCab2E00A2Ca" },
  { name: "Yearn OG WETH", chain: "Morpho", address: "0x1D795E29044A62Da42D927c4b179269139A28A6B" },
  { name: "yoUSD", chain: "yo", address: "0x0000000f2eB9f69274678c76222B35eEc7588a65" },
  { name: "yoUSDEdge", chain: "yo", address: "0x5DD8BFa6C5C68D05d25EF6143E05C11E26c4cDB7" },
  { name: "yoETH", chain: "yo", address: "0x3A43AEC53490CB9Fa922847385D82fe25d0E9De7" },
  { name: "Clearstar cbAssets USDC", chain: "Morpho", address: "0x91C056B6d4311a743614FBc03ac32d4E6A2d3a3c" },
];

/** 额外地址可通过命令行追加：npx tsx scripts/probe-sources.mts <rpc> <addr>... */
for (const extra of process.argv.slice(3)) {
  CANDIDATES.push({ name: extra, chain: "cli", address: extra as Address });
}

const client = createPublicClient({ transport: http(RPC, { timeout: 20_000 }) });

async function main() {
  const head = await client.getBlockNumber();
  const probe = head - 20_000n;
  const [headBlock, probeBlock] = await Promise.all([
    client.getBlock({ blockNumber: head }),
    client.getBlock({ blockNumber: probe }),
  ]);
  const perBlock = Number(headBlock.timestamp - probeBlock.timestamp) / 20_000;
  const pastWindows = await Promise.all(
    [86_400, 7 * 86_400].map(async (window) => {
      const offset = BigInt(Math.round(window / perBlock));
      const block = await client.getBlock({ blockNumber: head - offset });
      return { blockNumber: head - offset, seconds: Number(headBlock.timestamp - block.timestamp) };
    }),
  );

  console.log(`head=${head} (${perBlock.toFixed(3)}s/block)\n`);

  for (const c of CANDIDATES) {
    try {
      const [symbol, asset, decimals, totalAssets, priceNow, maxDeposit] = await Promise.all([
        client.readContract({ address: c.address, abi: erc4626, functionName: "symbol" }),
        client.readContract({ address: c.address, abi: erc4626, functionName: "asset" }),
        client.readContract({ address: c.address, abi: erc4626, functionName: "decimals" }),
        client.readContract({ address: c.address, abi: erc4626, functionName: "totalAssets" }),
        client.readContract({ address: c.address, abi: erc4626, functionName: "convertToAssets", args: [UNIT] }),
        client.readContract({
          address: c.address,
          abi: erc4626,
          functionName: "maxDeposit",
          args: ["0x0000000000000000000000000000000000000000"],
        }),
      ]);

      const pastPrices = await Promise.all(
        pastWindows.map((w) =>
          client.readContract({
            address: c.address,
            abi: erc4626,
            functionName: "convertToAssets",
            args: [UNIT],
            blockNumber: w.blockNumber,
          }),
        ),
      );

      const [assetSymbol, assetDecimals] = await Promise.all([
        client.readContract({ address: asset, abi: erc20, functionName: "symbol" }).catch(() => "?"),
        client.readContract({ address: asset, abi: erc20, functionName: "decimals" }).catch(() => 18),
      ]);

      const apys = pastPrices.map((price, i) => {
        const growth = Number(priceNow) / Number(price) - 1;
        return Math.pow(1 + growth, SECONDS_PER_YEAR / pastWindows[i].seconds) - 1;
      });
      const tvl = Number(formatUnits(totalAssets, assetDecimals));

      console.log(
        [
          c.name.padEnd(32),
          `${symbol.padEnd(10)}`,
          `${assetSymbol}/${assetDecimals}`.padEnd(10),
          `shareDec=${decimals}`.padEnd(10),
          `TVL=${tvl.toLocaleString("en-US", { maximumFractionDigits: 0 })}`.padEnd(22),
          `1d=${(apys[0] * 100).toFixed(2)}%`.padEnd(10),
          `7d=${(apys[1] * 100).toFixed(2)}%`.padEnd(10),
          `maxDeposit=${maxDeposit > 10n ** 30n ? "unlimited" : formatUnits(maxDeposit, assetDecimals)}`,
        ].join("  "),
      );
    } catch (cause) {
      console.log(`${c.name.padEnd(32)}  ERR ${(cause as Error).message.split("\n")[0].slice(0, 90)}`);
    }
  }
}

main();
