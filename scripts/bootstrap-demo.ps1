# 演示数据引导脚本：给本地 fork 灌入一笔 WETH / USDC 存款，铸造一张卡，跑一轮采样。
#
# 地址全部来自 agic-protocol 的部署清单，不再硬编码：
#   agic-protocol:  forge script script/Deploy.s.sol --rpc-url $env:BASE_RPC_URL --broadcast
#   agic-service:   pwsh scripts/bootstrap-demo.ps1
param(
  [string]$Rpc = "http://127.0.0.1:8545",
  [int]$ChainId = 0,
  [string]$Manifest = "",
  [string]$WethAmount = "20ether",
  [string]$UsdcAmount = "5000e6"
)

$ErrorActionPreference = "Stop"
$env:Path += ";C:\Users\wzm\.foundry\bin"

$pk = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"
$me = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266"
$weth = "0x4200000000000000000000000000000000000006"
$usdc = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"
$whale = "0x4e65fE4DbA92790696d040ac24Aa414708F5c0AB"

function Send-Or-Throw {
  param([string[]]$CastArgs)
  $out = & cast @CastArgs 2>&1
  if ($LASTEXITCODE -ne 0) { throw "cast $($CastArgs[0..2] -join ' ') 失败：`n$out" }
  return $out
}

if (-not $ChainId) { $ChainId = [int](& cast chain-id --rpc-url $Rpc) }
if (-not $Manifest) { $Manifest = Join-Path $PSScriptRoot "..\..\agic-protocol\deployments\$ChainId.json" }
if (-not (Test-Path $Manifest)) {
  throw "找不到部署清单：$Manifest`n先在 agic-protocol 里跑 forge script script/Deploy.s.sol --broadcast"
}

$d = Get-Content $Manifest -Raw | ConvertFrom-Json
if ($d.chainId -ne $ChainId) { throw "清单 chainId=$($d.chainId) 与 RPC chainId=$ChainId 不一致" }

$registry = $d.poolRegistry
$wethVault = $d.wethVault
$usdcVault = $d.usdcVault
$card = $d.dividendCard
$zero = "0x0000000000000000000000000000000000000000"
$usdcSources = @(
  $d.usdcAaveAdapter, $d.usdcCometAdapter, $d.usdcMorphoAdapter, $d.usdcSteakhouseAdapter, $d.usdcYearnAdapter
) | Where-Object { $_ -and $_ -ne $zero }

foreach ($k in @("poolRegistry", "wethVault", "usdcVault", "dividendCard")) {
  if (-not $d.$k -or $d.$k -eq $zero) { throw "清单缺字段 $k" }
}
if ($usdcSources.Count -eq 0) { throw "清单里没有 USDC 适配器，无法设置 cap" }

Write-Host "清单：$Manifest（salt $($d.saltNamespace)，部署块 $($d.blockNumber)）"

# ---- WETH 侧：存款 + 铸一张 1x 卡 ----
Send-Or-Throw @("send", $weth, "deposit()", "--value", "30ether", "--private-key", $pk, "--rpc-url", $Rpc) | Out-Null
Send-Or-Throw @("send", $weth, "approve(address,uint256)", $wethVault, $WethAmount, "--private-key", $pk, "--rpc-url", $Rpc) | Out-Null
Send-Or-Throw @("send", $wethVault, "deposit(uint256,address)", $WethAmount, $me, "--private-key", $pk, "--rpc-url", $Rpc) | Out-Null
Send-Or-Throw @("send", $weth, "approve(address,uint256)", $card, "1ether", "--private-key", $pk, "--rpc-url", $Rpc) | Out-Null
Send-Or-Throw @("send", $card, "mint(uint8)", "0", "--private-key", $pk, "--rpc-url", $Rpc) | Out-Null

# ---- USDC 侧：从 Aave aToken 持有者那里借点余额 ----
& cast rpc anvil_impersonateAccount $whale --rpc-url $Rpc | Out-Null
& cast rpc anvil_setBalance $whale 0x56BC75E2D63100000 --rpc-url $Rpc | Out-Null
Send-Or-Throw @("send", $usdc, "transfer(address,uint256)", $me, "6000e6", "--unlocked", "--from", $whale, "--rpc-url", $Rpc, "--timeout", "120") | Out-Null
Send-Or-Throw @("send", $usdc, "approve(address,uint256)", $usdcVault, $UsdcAmount, "--private-key", $pk, "--rpc-url", $Rpc) | Out-Null
Send-Or-Throw @("send", $usdcVault, "deposit(uint256,address)", $UsdcAmount, $me, "--private-key", $pk, "--rpc-url", $Rpc) | Out-Null

# ---- 每个 USDC 适配器给 2100 USDC 的 cap，避免 poke 把资金全塞进单一池 ----
foreach ($s in $usdcSources) {
  Send-Or-Throw @("send", $registry, "setCap(address,address,uint96)", $usdcVault, $s, "2100e6", "--private-key", $pk, "--rpc-url", $Rpc) | Out-Null
}

# ---- 把时间推 12 小时，让 ERC4626 适配器能算出第二笔份额价采样 ----
& cast rpc evm_increaseTime 43200 --rpc-url $Rpc | Out-Null
& cast rpc evm_mine --rpc-url $Rpc | Out-Null
foreach ($s in @($d.usdcMorphoAdapter, $d.usdcSteakhouseAdapter, $d.usdcYearnAdapter)) {
  if ($s -and $s -ne $zero) {
    Send-Or-Throw @("send", $s, "record()", "--private-key", $pk, "--rpc-url", $Rpc) | Out-Null
  }
}

Write-Host "USDC vault = $usdcVault"
Write-Host "WETH vault = $wethVault"
Write-Host "card       = $card"
Write-Host ("block = " + (& cast block-number --rpc-url $Rpc))
