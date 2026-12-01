# 雪具跨店领取与尺码替换

## 本地资料服务

资料使用模拟编号、组织和时点，供合作方在本机联调。它们记录各方分别报告的事实。准备 Node.js 22.23.4 与 npm 后，可直接运行：

```sh
npm ci --offline
npm test
npm run sources
```

默认在本机 8040 端口读取演练资料，环境变量 `PORT` 可更改监听端口。
`GET /feeds` 返回资料名称清单，`GET /feeds/资料名` 返回对应原始记录的 JSON 数组。所有资料也可直接从 `samples` 读取。
测试检查资料与读取接口、来源记录之间的关联和原始记录内容。

## 柜台协同服务

三个柜台（车站、两座雪场）共用同一个 Node.js 服务办理选套、领用、换件与归还。服务以演练资料为初始事实，运行期命令只追加事实、不改写来源记录：

```sh
npm run counter          # 默认 127.0.0.1:8050，PORT 可改端口
npm test                 # 含领域规则、命令场景与 HTTP 冒烟测试
```

所有业务接口都是 `POST` + JSON，时间字段必须带时区（半开区间 `[from, to)`），金额为整数分。校验失败返回 `422` 与稳定错误码（如 `asset_unavailable`、`damage_dispute_open`、`shop_closed`），失败不产生部分写入。

写命令（`/commands/...`）：

| 接口 | 对应业务动作与关键约束 |
| --- | --- |
| `lock-kit` | 选套/锁套：鞋、固定器、板须落在同一 `pairing` 行且板级不低于订单；通用件被其他订单在重叠时段占用时拒绝 |
| `change-prepared-kit` | 待领取改尺码/换件，支持整套或按位置换；旧 `prepared` 事实标记 `superseded_by`，不伪造归还；升级须带已接受报价 |
| `pick-up` | 逐件领用确认；关场门店（`closures` 的 `no_rentals`）不得发放 |
| `register-return` | 由实际接收实物的门店核验，可逐件登记跨店押金扣留，扣留受该件本次签借上限约束 |
| `confirm-exchange` | 已领件替换：交回事实与替换件领用事实逐件对应、同位置；缺交回事实优先报错，不能把客户手上的件结为已回库 |
| `close-inspection` | 回库件检修关闭后才能再次承诺；可带归责结论 |
| `report-fault` / `clear-fault` | 门店报故障只停用这一件，不影响同型号其他件 |
| `maintenance-hold` | 维护方按序列号区间登记复查（`inspect`/`release`），只阻止新套承诺，不撤回既有交接 |
| `make-offer` / `decide-offer` | 临时升级报价与租客答复；待复不占用，接受时再核对占用与逐件押金上限，接受后才物化为承诺 |
| `closure-decision` | 关场后 `relocate`（目标店可承接全部余件）或 `terminate`（取消未确认余件，已领已退事实保留） |
| `resolve-damage` | 晚到照片/检修结论更正划痕责任（`renter`/`wear`）；争议只冻结相关件押金 |
| `release-deposit` | 按件释放押金；争议未结清或超过逐件上限时拒绝，不影响其他件 |

查询（`/queries/...` 与 `POST /commands/availability`）：

- `availability`：枚举某订单在指定时点可组成的整套候选，逐件给出不可承诺理由（故障、维护复查、已占用、回库待检）。
- `shop-view`：本店尚欠交付、待退、待检（含转送维护理由）与不能继续承诺的器材清单。
- `renter-view`：同一订单还剩什么要还、哪项费用在等确认（待复报价、损坏争议）、下一步去哪取。

### 关键规则落点

- 一件器材同一时段只能有一个生效承诺：`prepared`/`accepted` 交接与已接受报价都计入占用，待复报价不计入。
- 维护批次按厂牌前缀 + 数字序列号区间判定（如 M1 的 `H-500`–`H-509` 覆盖 H-505、H-507，不波及 J 板）；`release` 批次按区间抵消此前的 `inspect`。
- 回库件在 `inspection_closed` 前对新订单显示 `awaiting_inspection`，当晚不能再租，避免复借承诺无限占用。
- 押金按“订单 + 件”分别约定与核对；换同位置器材时，待确定损坏只留在原件约定上，新件押金不补旧件。
- 损坏争议只能阻止相关押金释放，不阻塞同单其他已收好且适用件的处理。

## 资料约定

equipment.serial 在每个厂牌内唯一，asset id 跨店唯一。pairing 的 boot_class 和 binding_class 来自供货配置表，board_class 表示客户可以选择的装备等级。handoffs 的 accepted 表示柜台或租客实际接手，inspection_closed 表示维护检验已确认完成。金额使用整数分，时段包含起点、不包含终点。asset_deposits 由本次签借所涉各件分别约定。检修归责前，damage_reports 的 scratch_dispute 表示需另行厘清损坏人，不表示已同意扣款。
原始资料的空值以 JSON null 表示，编号按各表的来源解释。除另有说明外，带时区的时间戳按实际时点比较。

- `equipment` 包含 `id`、`kind`、`serial`、`class`、`shop`。
- `pairing` 包含 `id`、`boot_class`、`binding_class`、`board_class`。
- `booking` 包含 `id`、`customer`、`shop`、`requested_class`、`use_from`、`use_to`、`deposit_cents`。
- `handoffs` 包含 `id`、`booking`、`asset`、`shop`、`state`、`fact_at`。
- `maintenance` 包含 `id`、`serial_from`、`serial_to`、`action`、`notified_at`。
- `closures` 包含 `id`、`shop`、`event`、`begin`、`end`。
- `asset_deposits` 包含 `id`、`booking`、`asset`、`cents`。
- `damage_reports` 包含 `id`、`asset`、`record_kind`、`reported_at`。

`counter_offers` 来自柜台。entries 是本次报价涉及的单件编号，rent_cents 是该报价覆盖的剩余时段租金，state 为顾客答复。尚未回复的报价与顾客确认属于不同来源事实。
- `counter_offers` 包含 `id`、`booking`、`entries`、`rent_cents`、`state`、`at`。
