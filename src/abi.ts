import { parseAbi } from "viem";

export const vaultAbi = parseAbi([
  "function asset() view returns (address)",
  "function totalAssets() view returns (uint256)",
  "function totalSupply() view returns (uint256)",
  "function accountedAssets() view returns (uint256)",
  "function sources() view returns (address[])",
  "function isSource(address source) view returns (bool)",
  "function rebalance((address source, int256 delta)[] calls)",
  "function rebalanceTo(address[] sources, uint16[] targetBps)",
  "function harvest() returns (uint256)",
  "function registry() view returns (address)",
]);

export const registryAbi = parseAbi([
  "function capOf(address vault, address source) view returns (uint256)",
  "function isExitOnly(address vault, address source) view returns (bool)",
  "function isListed(address vault, address source) view returns (bool)",
]);

export const yieldSourceAbi = parseAbi([
  "function totalAssets() view returns (uint256)",
  "function maxWithdraw() view returns (uint256)",
]);

export const erc20Abi = parseAbi([
  "function balanceOf(address owner) view returns (uint256)",
  "function decimals() view returns (uint8)",
]);

/** AgicFeeRouter：把各金库攺积的绩效费份额按周期结算给分红卡与 treasury */
export const feeRouterAbi = parseAbi([
  "function pendingShares() view returns (uint256[])",
  "function distribute() returns (uint256, uint256)",
]);

/** 适配器身份探测：命中哪个 getter 就是哪种适配器 */
export const adapterKindAbi = parseAbi([
  "function pool() view returns (address)",
  "function comet() view returns (address)",
  "function cToken() view returns (address)",
  "function target() view returns (address)",
  "function underlying() view returns (address)",
  "function apyBps() view returns (uint256)",
]);

export const aavePoolAbi = parseAbi([
  "function getReserveData(address asset) view returns ((uint256 configuration, uint128 liquidityIndex, uint128 currentLiquidityRate, uint128 variableBorrowIndex, uint128 currentVariableBorrowRate, uint128 currentStableBorrowRate, uint40 lastUpdateTimestamp, uint16 id, address aTokenAddress, address stableDebtTokenAddress, address variableDebtTokenAddress, address interestRateStrategyAddress, uint128 accruedToTreasury, uint128 unbacked, uint128 isolationModeTotalDebt))",
]);

export const cometAbi = parseAbi([
  "function getUtilization() view returns (uint64)",
  "function getSupplyRate(uint256 utilization) view returns (uint64)",
]);

export const cTokenAbi = parseAbi(["function supplyRatePerBlock() view returns (uint256)"]);

export const erc4626Abi = parseAbi(["function convertToAssets(uint256 shares) view returns (uint256)"]);

/** 部分适配器提供份额价采样（ERC4626Adapter），未到间隔或不支持会直接 revert */
export const recordAbi = parseAbi(["function record()"]);

