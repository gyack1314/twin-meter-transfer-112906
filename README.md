# 双端流量计的交付区间与差额签收（Node.js 本地设备接入项目）

台架用水模拟**船岸交付**：出端（下发侧）与收端（实收侧）各有一块累计表，采样频率不同；
出端换表会归零并产生新的计数代次；船端可能晚回一份已经见过的计数。
本项目用零依赖 Node.js 22 ESM 实现：**本地设备接入 → 代次/区间台账 → 证据化匹配 →
部分签收与差额分桶 → 清回重核 → 下一单管线占用核对 → 依据与占用量查询**。

只操作模拟水。所有体积在同一案例内单位一致。

## 不可违背的业务纪律

1. **差额不是遗失**：出端与收端累计表之差，在稳定前可能是软管/管内留量。
   只有表计区间、窗口与起止条件都有凭据时才拆段归属；管内留量或回收量未知时，
   仍给出**可证明的收水量**，差额保持 `pending_verification`，绝不直接记为损失。
2. **流量只来自表计区间算术**：累计值只在同一计数代次（`boot`）内做差；
   `reset` 事件绑定换表归零与新代次边界；`interval` 一律**左闭右开** `[start,end)`。
   事件到达顺序、确认回传顺序都**不能修正真实流量**；乱序读数按时间归位。
3. **同一次交付的记录按四个辨据识别**：设备代次、计数区间、时间窗口、是否实际流过
   （区间增量为正或显式 `flowed`）。两个读数数值碰巧相同（例如两边都出现 100）
   **不等于**来自同一作业，数值相等永远不是匹配键。
4. **分段必须有凭据**：窗口边缘与采样点重合时区间可直接归属；边缘穿入两个采样点之间时，
   必须有该时刻的起止条件读数（checkpoint，且按设备区分）才能从总量拆出某段，
   否则返回 `blocked`、体积为 `null`。
5. **确认绑定原作业**：签收/确认带稳定 `ref` 时按 `(作业, ref)` 幂等去重，
   晚到的同一份计数只识别为重复；晚到的**新 ref 旧确认**可以增加原单签收、减少原单争议，
   但只有 `startNext` 申请、没有交付依据的新单收到签收会被**拒收**，不能凭空签一次。
6. **下一单占用同一管线**：值班员按当前管内保留区间（保守取上界 `hi`）+ 新单需求
   与共同容量 `limit` 核对：`hi + need <= limit` 才证明容量够；同时要求清回状态不是
   `not_cleared`。保留量无凭据时决定为 `deferred`（不得假设管内为空）。
7. **清回是实际回收确认**：`reclaim` 数量是已实际回收量；原保留区间 `[lo,hi]` 重核为
   `[max(0,lo-q), max(0,hi-q)]`。例如内置案例 `[1,3]` 回收 `2` → `[0,1]`。

## 目录结构

```
delivery.mjs                 根 CLI 入口（node delivery.mjs [案例] [选项]）
verify.mjs                   内置案例关键锚点的确定性核对（npm run verify）
inspect-inputs.mjs           资料目录/JSON 外层格式检查（脚手架原有）
src/
  domain.mjs                 事件归一化、区间数学、启动闸门策略
  meters.mjs                 累计表代次台账、区间归属、证据分段、记录匹配
  service.mjs                DeliveryService：事件溯源编排、签收/清回/闸门、对账与报告
  render.mjs                 中文文本报告
  cli.mjs                    CLI 参数与输出
  server.mjs                 本地 HTTP 设备接入服务（仅 node:http）
  index.mjs                  库统一出口
bin/twin-delivery.mjs        npm bin 入口
inputs/case.json             内置离线案例（唯一资料文件，供 inspect 测试断言）
examples/synthetic-case.json 多作业/多管线/阻塞拆段/伪造签收的合成案例
scripts/synthetic-demo.mjs   合成交付与清回事件演示（npm run synthetic）
test/*.test.mjs              node:test 套件（53 个测试，含脚手架资料检查 3 个）
```

## 本地运行

要求 Node.js 22（仓库 `package.json` 声明 `engines.node = 22.x`），无外部依赖。

```sh
npm ci --ignore-scripts --no-audit --no-fund   # 锁定环境（零依赖，离线可装）
node inspect-inputs.mjs                         # 检查 inputs/ 文件与 JSON 外层格式
npm test                                        # node --test，全部测试
npm run verify                                  # 内置案例 19 项关键锚点核对
npm start                                       # 处理内置 inputs/case.json，输出 JSON 报告
npm run demo                                    # 内置案例的中文文本核对报告
npm run synthetic                               # 合成多单场景 + 晚到确认演示
npm run serve -- --port 8787                    # 启动本地 HTTP 接入服务
```

CLI 也可以处理任意新案例：

```sh
node delivery.mjs path/to/case.json                     # JSON 报告（默认）
node delivery.mjs path/to/case.json --format text       # 中文报告
node delivery.mjs path/to/case.json --out report.json   # 写报告文件
node delivery.mjs --help
```

CLI 退出码：`0` 成功（含业务告警/拒收，报告内可见）；`1` 读文件/JSON/办理致命错误；
`2` 资料自带 `control` 对照锚点未全部匹配。

## 内置案例 inputs/case.json 的预期结论

| 环节 | 计算 | 结论 |
| --- | --- | --- |
| 出端代次 boot=1 | t=0→4：96→99 | 区间流量 `3`（历史基数 96 不计） |
| 换表归零 | `reset out @t=4`，boot 1→2 | 边界凭据：旧末值 99 / 新起值 0 |
| 出端代次 boot=2 | t=4→8：0→7 | 区间流量 `7`；J1 可证明下发 `10` |
| 收端 boot=4（稀疏采样） | t=0→8：5→13 | 区间流量 `8`；J1 可证明实收 `8` |
| 船端计数回传 | `receive J1 8 x` 两次 | 同一 ref `x` 第二次为晚到重复，幂等忽略，签收 `8` → **部分签收** |
| 止点管内保留 | `hold=[1,3]` | 差额 `10-8=2` 落在区间内，**不判定遗失** |
| 清回 | `reclaim J1 2` | 保留区间重核 `[0,1]`（= `control.confirmedAfterReclaim.remaining`） |
| 第一次 startNext J2（清回前） | `hi 3 + need 3 = 6 > limit 4`，且未清回 | **denied**（容量 + 清回双原因） |
| 第二次 startNext J2（清回后） | `hi 1 + need 3 = 4 = limit 4`，已部分清回 | **approved**（附“恰好占满/残余上界 1”告警） |
| 独立管线对照 | `control.independentLine {limit:3, hold:[0,0]}`，need=3 | `0+3=3` → **approved** |
| 三桶 | 已经实收 `8`；只有下发 `2`；差额待核 `2`（已由 hold+reclaim 解释到残余区间） | 依据条目 8 条可查 |

## 案例 JSON 格式（加载新两端表 / 合成事件）

顶层字段均可选（除事件语义外），未知字段保留不报错：

```jsonc
{
  "limit": 4,                 // 默认管线“本轮新单 + 管内遗留”共同容量
  "line": "main",             // 默认管线 id
  "nextNeeds": 3,             // startNext 未显式给需求时的默认需求
  "hold": [1, 3],            // 默认管线当前保留上下界（也可用 {lo,hi}）
  "out": [ { "boot": 1, "time": 0, "total": 96 } ],  // 出端累计读数
  "in":  [ { "boot": 4, "time": 0, "total": 5 } ],   // 收端累计读数（频率可不同）
  "meters": { },              // 可选：更多表，值为读数数组或 {id,role,line,readings}
  "lines": [ { "id": "L2", "limit": 3, "hold": [0, 0] } ], // 多条独立管线
  "orders": [                 // 可选：显式作业单与有凭据窗口
    {
      "id": "J1", "line": "main", "kind": "delivery",
      "window": {
        "start": 0, "end": 8,
        "checkpoints": {      // 可选：按设备的切分起止读数（边缘穿入采样区间时必需）
          "out": { "start": { "time": 0, "total": 96 }, "end": { "time": 8, "total": 7 } },
          "in":  { "start": { "time": 0, "total": 5 },  "end": { "time": 8, "total": 13 } }
        }
      }
    }
  ],
  "events": [ /* 事件元组或对象，见下 */ ],
  "control": { /* 可选：资料自带的对照锚点，报告会核对 */ }
}
```

事件元组（数组形式，与内置案例一致；对象形式同样支持，字段别名见 `src/domain.mjs`）：

- `["reset", "out", 4, "boot2"?]` — 换表归零，绑定计数代次边界；
- `["open", "J1", 0]` / `["closeIn", "J1", 8]` — 作业起止条件（时间可省）；
- `["receive", "J1", 8, "ref-x"]` — 船端计数回传/签收（`ref` 是确认身份，用于去重）；
  别名 `sign` / `confirm`；对象形式 `{type:"receive", order:"J1", amount:8, ref:"x"}`；
- `["reclaim", "J1", 2]` — 绑定原作业的实际清回回收量；
- `["hold", "L1", [1, 3], 8?]` — 管内保留上下界观测；
- `["clear", "L1", 2?]` / `["clearBack", ...]` — 清空/清回完成凭据；
- `["startNext", "J2", 3?| "L1"?]` — 下一单启动**申请**（服务给出闸门决定，不产生签收）；
- `["reading", "out", "boot3", 12, 40]` — 事件流内接入一条表读数。

事件按数组顺序办理（顺序只影响办理时点的管线状态与闸门），但流量台账先于/独立于事件顺序构建。

## 报告契约（JSON）

`runCase(input)` 与 CLI 默认输出返回 `twin-meter-delivery/report@1`，主要节点：

- `meters.<device>.generations[].intervals[]`：代次、`[start,end)`、开/闭累计值、`delta`、
  `flowed`、异常；`resetBounds[]`；`observedFlow`；
- `orders[]`：`kind`（`delivery`/`nextApplication`）、`window`（含 `evidenced`）、
  `attribution`（每端 `volume/exact/included/split/blocked`）、
  `recordMatching.usable[]`（每条可用记录的四个匹配键与理由）、
  `confirmations[]`、`duplicateConfirmations[]`、`rejectedConfirmations[]`、
  `signOff`（`none/partial/complete/signed_unverified`）、
  `reconciliation`（`dispatched/receivedMeter/provableReceived/gap/disputeStatus/reassessedHold`）、
  `buckets.actuallyReceived | dispatchedOnly | differencePending`、`basis[]`（依据链）；
- `lines[]`：`limit`、`currentRetention`、`reclaimedTotal`、`clearanceState`、
  `occupancy`（`retainedInterval/conservativeOccupied/availableForNewOrderWorstCase`）、
  `startDecisions[]`（每个申请的 `approved/denied/deferred` 与逐条 `checks`）；
- `startNextSequence[]`、`ingestionLog[]`（每条事件的 `accepted/duplicate/rejected/...`）、
- `evidence[]`、`warnings[]`、`errors[]`、`controlVerification`、`summary`。

## 本地 HTTP 设备接入服务

```sh
node src/server.mjs --port 8787 --case inputs/case.json   # 或 npm run serve -- --port 8787
```

| 方法与路径 | 作用 |
| --- | --- |
| `GET /health` | 健康检查 |
| `GET /api/report` | 当前完整报告 |
| `POST /api/case` | 载入完整案例（替换状态并重算） |
| `POST /api/readings` | 接入读数 `{device, readings:[...]}` 或单条 |
| `POST /api/events` | 接入事件 `{events:[...]}` 或单个事件 |
| `POST /api/orders/:id/sign` | 办理签收 `{amount, ref}` |
| `POST /api/orders/:id/reclaim` | 办理清回 `{amount}` |
| `POST /api/lines/:id/start-next` | 核对下一单 `{order, need}` |
| `GET /api/orders` / `GET /api/orders/:id` | 作业列表/详情（含依据） |
| `GET /api/lines/:id/occupancy` | 查询管线仍占用量区间 |
| `GET /api/basis/:orderId` | 查询某作业的依据链与相关摄入日志 |

服务为事件溯源：任何增量接入都把原始记录追加进案例并整体确定性重算，重复 `ref` 幂等。

## 测试

`npm test` 运行 Node 内置测试运行器（无需第三方依赖），覆盖：

- 内置案例全部锚点与 CLI 子进程行为（`test/canonical.test.mjs`）；
- 代次/reset/左闭右开/采样频率/零流/回退/重复读数/乱序/数值相同不串单（`test/meters.test.mjs`）；
- 分段凭据与 checkpoint、窗口证据门控（`test/segments.test.mjs`）；
- 签收去重、晚到新确认减争议、新单签收拒收、ref 冲突、跨单同额、增量重算（`test/signoff.test.mjs`）；
- 闸门真值表、区间重核、多管线独立、清回驱动决定翻转（`test/gate.test.mjs`）；
- HTTP 端点与增量办理（`test/server.test.mjs`）；
- 脚手架自带的资料检查测试（`inspect-inputs.test.mjs`）。

`node verify.mjs [案例.json]` 是不依赖测试框架的一键锚点校验，失败时退出码 1。
