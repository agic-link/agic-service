param(
  [string]$Rpc = "http://127.0.0.1:8545",
  [string]$Registry = "0xa0ED8fF04940bDD64BA4010189fbeBdF82E2A6e4",
  [string]$WethVault = "0x0Fce4b52b47c872E8BF83A9c53209606b0dFE98B",
  [string]$UsdcVault = "0xd4d368E522090d3D7C8CeBB17D8733F3426F0C23",
  [string]$Card = "0x52A7cbf2433b6fa9477fccf9705f1716759984b5",
  [string]$UsdcAave = "0xdd9806a6A669581F69D17812039DA1E834ee3491",
  [string]$UsdcComet = "0xaCb7dddc20eEe6B2B6A35E6aCD57D0376b9166EC",
  [string]$UsdcMorpho = "0x519C63b45CF1A05B81bFA0c9DA6717dC4Dc0F591",
  [string]$UsdcSteakhouse = "0x4b8AF3cB25EC5d43CE9Fd164759ee7493e805f9a",
  [string]$UsdcYearn = "0xc953eb4E26eD5a1D814664F60D9b677A820bc6a0"
)

$env:Path += ";C:\Users\wzm\.foundry\bin"
$pk = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"
$me = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266"
$weth = "0x4200000000000000000000000000000000000006"
$usdc = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"
$whale = "0x4e65fE4DbA92790696d040ac24Aa414708F5c0AB"

cast send $weth "deposit()" --value 30ether --private-key $pk --rpc-url $Rpc | Out-Null
cast send $weth "approve(address,uint256)" $WethVault 20ether --private-key $pk --rpc-url $Rpc | Out-Null
cast send $WethVault "deposit(uint256,address)" 20ether $me --private-key $pk --rpc-url $Rpc | Out-Null
cast send $weth "approve(address,uint256)" $Card 1ether --private-key $pk --rpc-url $Rpc | Out-Null
cast send $Card "mint(uint8)" 0 --private-key $pk --rpc-url $Rpc | Out-Null

cast rpc anvil_impersonateAccount $whale --rpc-url $Rpc | Out-Null
cast rpc anvil_setBalance $whale 0x56BC75E2D63100000 --rpc-url $Rpc | Out-Null
cast send $usdc "transfer(address,uint256)" $me 6000e6 --unlocked --from $whale --rpc-url $Rpc --timeout 120 | Out-Null
cast send $usdc "approve(address,uint256)" $UsdcVault 5000e6 --private-key $pk --rpc-url $Rpc | Out-Null
cast send $UsdcVault "deposit(uint256,address)" 5000e6 $me --private-key $pk --rpc-url $Rpc | Out-Null

foreach ($s in @($UsdcAave, $UsdcComet, $UsdcMorpho, $UsdcSteakhouse, $UsdcYearn)) {
  cast send $Registry "setCap(address,address,uint96)" $UsdcVault $s 2100e6 --private-key $pk --rpc-url $Rpc | Out-Null
}

cast rpc evm_increaseTime 43200 --rpc-url $Rpc | Out-Null
cast rpc evm_mine --rpc-url $Rpc | Out-Null
foreach ($a in @($UsdcMorpho, $UsdcSteakhouse, $UsdcYearn)) {
  cast send $a "record()" --private-key $pk --rpc-url $Rpc | Out-Null
}

Write-Output ("USDC vault = " + $UsdcVault)
Write-Output ("block = " + (cast block-number --rpc-url $Rpc))
