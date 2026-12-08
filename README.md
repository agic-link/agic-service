# agic-service

AGIC 的策略执行器（keeper）：读各池资产 → 算风险加权收益 → 生成调仓计划 → 上链执行，
并在收益达到阈值时 harvest、把绩效费经 `AgicFeeRouter` 分给利息卡池。

不对外提供 HTTP 接口，常驻运行、只持私钥发交易。

## 运行

```bash
cp .env.example .env
# 填 BASE_RPC_URL / VAULT_ADDRESS / SOURCES_JSON
npm install
npm run dev          # 单轮 dry-run
npm start            # 循环 + 真正发交易
```

命令行：

- 默认 dry-run（只打印计划）
- `--execute` 且配置了 `PRIVATE_KEY` 才会发交易
- `--once` 只跑一轮

## 策略

1. 默认 **不留闲置**（`IDLE_BUFFER_BPS=0`），全部投放
2. 按 `APY × 风险权重` 从高到低填满各池 cap
3. `exit-only` 池目标归零
4. 与最优池差距小于 `MIN_APY_DELTA_BPS` 不撤资（防搬砖）
5. 单笔小于 `MIN_MOVE_BPS` 忽略
6. 单轮总搬动 ≤ `MAX_MOVE_PER_CYCLE_BPS`（想一笔搬完就设 10000）
7. 撤资量不超过链上 `maxWithdraw`
8. 先撤后存，撤出的钱同轮可投

## 一次交易完成多池搬运

计划算完后会转成**目标权重**（bps）调用 `vault.rebalanceTo(sources, targetBps)`：

- 合约先集中撤资、再集中存入，一笔交易完成「N 个池撤 → M 个池存」
- 权重按执行时的 NAV 现场换算，计划不会因为行情变化而失效
- 超出 registry cap 的部分自动截断，剩下的留在 vault（下一轮继续）
- 需要逐笔增量时仍可用 `vault.rebalance(calls)`（同样顺序无关）

## 支持的收益源

- Aave V3（aToken）
- Compound V3（Comet）
- 任意 ERC-4626（Morpho / Yearn / Euler 等）
- Compound V2 系（Moonwell / Venus 等，需确认 `getCash`）

## APY 来源

- 优先用 `SOURCES_JSON` 里的 `apyOverrideBps`（人工维护）
- 否则直接读链上利率（Aave / Comet / Compound V2），ERC-4626 用适配器 `apyBps()`（`record()` 采样）
- 都拿不到时退回两次快照的资产变化推算（`.keeper-state.json`）

## 安全

- 合约侧还有 cap / NAV 偏差 / 冷却期校验，keeper 只是第一道
- `simulateContract` 通过才发送
- 建议 `OPERATOR_ROLE` 单独一把热钱包，权限仅限 `rebalance` / `rebalanceTo`
- 每轮会尝试调用适配器的 `record()`，维护 ERC-4626 的链上年化样本（未到间隔会跳过）
