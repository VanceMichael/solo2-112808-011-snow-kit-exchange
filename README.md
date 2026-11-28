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
