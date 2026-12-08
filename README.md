# 柑橘装柜交接台

用于离线核对仓库分选、装箱和装柜设备送来的二进制交接包。分选机登记可供应的筐，装箱机逐筐扣减果数与重量，装柜机按箱序占用货物。经办人核对封签、装柜包摘要和申报时间后签放，接收方可离线解码回执，逐箱核对来源。所有内置样本和规则都是合成示例。

## 运行

使用 Node.js 22.15 或本系列更新版本。按锁文件预装开发依赖后执行：

    npm test
    npm run build
    npm run demo
    npm start

服务只监听 127.0.0.1，默认端口 4176。可以设置 `PORT` 和独立的 `CITRUS_QUAY_DB` 文件路径。业务数据使用随 Node.js 提供的 SQLite。外部网络无需可用。

## 数据交接

- `POST /shipments` 接收 JSON 出口批次、设备角色和办理窗口。
- `POST /packets/inspect` 检查二进制格式。 `POST /packets` 核验并记账，两者接收 `application/octet-stream`。
- `GET /shipments/{shipment}` 查询库存与装柜状态。其下 `bins`、`cartons`、`packets` 和 `loads` 支持用 `after`、`limit` 分页。
- `POST /shipments/{shipment}/loads/{load}/cancel` 撤销未签放装柜。 `POST /shipments/{shipment}/loads/{load}/release` 签放，额外提交经办人编号。
- `GET /shipments/{shipment}/loads/{load}/receipt` 下载二进制回执。 `POST /receipts/verify` 解码和核验回执内容及内部一致性。

同包号已确认的同字节重投返回原接收结果。内容冲突、未报前序或无效状态用业务错误区分，失败事务不侦测为已入账。单份二进制输入最多 512 KiB，内层记录和记录数也各有预算。设备包标记为 CQP1，放行回执标记为 CQR1。校验和与摘要用于运输完整性检查；经办人及设备角色来自交接台的登记数据。

## 混级订单与货位注记

旧装柜机仍只上报货位（箱序）和重量：CQP1 的 load 包中每个货位是 tag 18 记录（`position`、`cartonId`、`grams`），台账按装箱记录核对重量与等级，回执继续使用原 CQR1 的 tag 33 货位证据（等级码 0/1 对应 A/B），旧版只读接收方可按原格式读取单级柜（以及 A/B 柜）回执，既有字节布局不变。

新的混级订单允许 `allowedGrades` 为 A/B/C 的 1 至 3 项，新装柜机的 load 包对每个货位使用 tag 19 注记记录，在原三字段后追加：

- `grade`：该货位的适用等级码（0=A、1=B、2=C），必须与装箱/分选证据等级一致，否则以 `SLOT_GRADE_MISMATCH` 回滚整包并在 `detail.position`/上下文中指明货位；
- `weightSource`：称重来源码（1=`PACK_SCALE` 装箱秤申报、2=`LOAD_SCALE` 装柜机现场秤）。

等级码或来源码无法辨认时，解码直接抛出 `SLOT_GRADE_UNKNOWN` / `SLOT_SOURCE_UNKNOWN`，错误明细带 `position`（货位序号）、`frame`、`field` 和绝对偏移；该包事务不入账，对应装柜不存在，签放只能得到 `LOAD_UNKNOWN`，因此任何一条必需注记不可辨认都不会让整柜看起来可以签放。值班员可凭错误中的货位定位，纠正后重投同一合规包。

签放时按货位证据选择回执格式：所有货位均为 A/B 且无来源注记时，签发与初始版本逐字节一致的 CQR1/tag 33 回执；只要出现 C 等级或称重来源注记，即签发 CQR2 混级回执，每个货位为 tag 34 记录（等级码覆盖 A/B/C，来源码 0 表示旧证据推导未标注、1/2 同上）。`POST /receipts/verify` 与 `decodeReceipt` 同时接受 CQR1（tag 33，亦前向接受 tag 34）和 CQR2；`decodeMixedReceipt` 仅用于 CQR2。`GET /shipments/{shipment}/loads/{load}` 的货位行额外返回 `grade`（证据等级）、`annotated_grade`（装柜注记等级）与 `weight_source`，其余 bins/cartons/packets/loads 查询和箱详情对可理解的补充信息保持原分页与详情行为。台账文件从 user_version 1 升级到 2 时自动为 `slots` 补齐注记列。
