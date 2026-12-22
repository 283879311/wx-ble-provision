# IotHub BLE 配网与固件功能验证工具（微信小程序）

面向固件 v1 Contract 的微信小程序工具，定位为**固件功能验证与内部调试工具**：BLE 扫描 → 连接 → 订阅 → 登录 → Wi-Fi 扫描 → 试连 → apply → 确认上线，并覆盖配置中心（网络/MQTT/BLE/UART/数据路由）、运行态回读和基础 DATA 收发调试。

> **项目状态：MAINTENANCE（维护模式，2026-12-22 起）**。功能补齐、PC-03 精简、PC-06 设备侧基础验收（设备侧 6/6 PASS；微信真机 UI `NOT_COVERED`）及 PC-07 会话/回环加固已完成。后续仅修复影响实际使用的缺陷，不新增大规模自动化测试、验收中心、T3–T6/压测页面或新的调试功能；固件完整自动化测试、真机验收脚本和历史缺陷证据保留在固件仓。

STA-only，AP 配置 schema 已删除。

项目协作与授权规则见 [AGENTS.md](AGENTS.md)；专项文档和验收记录见 [docs/README.md](docs/README.md)。

## 三个底部导航入口

| 页面 | 作用 |
| --- | --- |
| 设备 | 扫描（只认本窗口广播）、连接、特征解析结果与属性、`device.info`、`auth.login`、断连重连 |
| 配置 | 配置中心：网络配置（`network.status` 判读、Wi-Fi 扫描配网、诊断导出、profile 清理）、MQTT 配置（服务器查询与配置）、BLE 配置（状态查询与判读，固件只读）、UART 配置（参数读写、运行态回读 + 基础 DATA 收发窗口）、数据路由（六方向开关与位图回读）；联网失败时网络配置页直接当救援通道用 |
| 调试 | v1 原始 JSON 命令（含 `config.get(datapipe)` / `uart.runtime` 等预设）、分片统计、DATA 回环逐字节比对 |

## 目录

```
app.js / app.json / app.wxss        全局入口、tabBar、样式
project.config.json                 项目配置（appid 为 touristappid，需替换）
utils/
  ble.js        GATT 传输层：扫描/连接/特征解析/订阅/20B 分片串行写/通道分流
  protocol.js   CMD 命令层：v1 封装、id 匹配、超时、token、重试、日志脱敏
  json-stream.js CMD TX 字节流 → JSON 对象（字节级括号配对）
  bytes.js      UTF-8 编解码（不依赖 TextDecoder）
  config.js     默认管理员账号（admin/123456）与目标设备记忆 key
  link.js       一键拉起链路：扫描 → 连接 → 发现 → 订阅 → 登录
  provision.js  配网状态机
  netdiag.js    网络诊断：运行态 SSID 判读、证据导出、profile 清理
  loopback.js   DATA 自测前读取回环状态，同一连接内恢复并确认
  data_routes.js 三通道六方向位图换算与部分 patch（保留未编辑位）
  uart_runtime.js UART 保存参数 / 驱动实际参数 / 收发序号 / 最近发送显示
  pframe.js     PST v1 帧协议：编解码 + LCG + CRC16 + 流解析（协议冻结层）
  errors.js     错误码 → 中文提示
  session.js    ble/protocol 单例
  busy.js       跨页互斥标志（配网/清理进行中时其它配置页写操作暂缓）
  util.js       时间戳、幂等键、RSSI/auth 文案、UUID 缩写
pages/{index,provision,console}             设备、配置中心、调试
pages/{netcfg,mqttcfg,blecfg,uartcfg,routes} 配置中心五个独立子页：网络 / MQTT / BLE / UART / 数据路由
tools/uart_bridge.py                         电脑侧回显/监听/灌流桥（零第三方依赖）
tools/gen_vectors.py                         生成跨语言帧测试向量与灌流样本
_verify/contract-selftest.js                 协议契约镜像与派生数据自检
_verify/basic-selftest.js                    PC-02/03 路由、UART 运行态与重启回读基础自测
_verify/ble-session-selftest.js              PC-07 BLE 会话、页面切换与 DATA 回环自检
```

## 运行

1. 微信开发者工具 → 导入项目 → 选择本目录。
2. 把 `project.config.json` 的 `appid` 换成你的小程序 AppID（`touristappid` 只能开工具预览，真机 BLE 需真实 AppID）。
3. 真机调试（模拟器没有蓝牙）：预览 → 扫码。
4. Android 需开启系统定位开关并允许微信定位，否则扫不到设备。
5. iOS 扫不到时，先在系统蓝牙里「忽略此设备」清缓存。

管理员账号默认填好 `admin / 123456`（`utils/config.js` 里改）：连上设备后会自动登录一次；断开后会自动回填，重连不用再手输。

## 关键实现口径

| 要求 | 做法 |
| --- | --- |
| 不凭 UUID 写死流程 | `discover()` 先按 UUID 命中**并校验属性**（RX 必须 write/writeNoResponse，TX 必须 notify/indicate）；不满足时在同服务内按属性回退；每条特征的解析依据（`uuid` / `property` / `uuid-weak`）都显示在设备页 |
| 服务定位 | 优先 NUS Service UUID；找不到时退化为「具备 ≥2 可写 + ≥2 可通知特征」的服务，并标注「按特征布局定位」 |
| 通知分流 | 用**实际解析出的特征 ID** 建分流表，不写死 UUID；其它特征的通知只计数，不进重组缓冲 |
| 扫描时序 | 连接前扫描才作数；连接态点「扫描」会先提示「设备已停止广播」，确认后**断开再扫**（§2.1：连接态 0 台不是故障） |
| 扫描不依赖缓存 | 不调用 `getBluetoothDevices` 补种历史列表；只渲染本次扫描窗口内的广播，显示「刚刚 / Ns 前」，>12s 标灰 |
| 20 字节分包 | 固定 20B、串行等 success、片间 20ms；**不主动协商 MTU**（`ENABLE_MTU_NEGOTIATION=false`），真机 MTU 更大也不改基线 |
| 订阅顺序 | 连接后先订阅 CMD TX，再订阅 DATA TX，最后才发命令 |
| 长响应 | 字节级括号配对重组，配对完整后才整体 UTF-8 解码；`config.get` / `network.scan` 超时 30s，其余 ≥10s |
| 超时计时 | 从**写入完成**开始计（275B 命令光分片写入就要约 300ms） |
| 命令节流 | 两条命令之间 ≥210ms（设备 5 次/秒、最短 200ms） |
| 断连重连 | 断开要**确认链路真的断了**（等系统断连事件，收不到就探测 `getBLEDeviceServices`，仍不通再 close 一次），不是改个标志位就算；重连后重新发现/订阅/登录，旧响应无处可落 |
| 错误处理 | `unauthorized` 自动重登录重试一次、`rate_limited` 退避 350ms、`busy` 先取消旧 operation、`no_slot` 单独提示不当密码错误 |
| 目标设备记忆 | `ble.connect()` 把 `{deviceId,name}` 存 storage；`disconnect()` 会清空内存里的 `deviceId`，重连和报告都靠这条记录回填 |
| 链路判读 | **不用 `sta_connected` + 正式 `sta_ssid` 判「当前 Wi-Fi 还连着」**：自动回退时两者都为 true/正式值，但设备连的其实是别的 profile。判定顺序固定为 `sta_has_ip`+`sta_ip`（在线/断网）→ `connected_ssid`（连的哪个 SSID）→ `mqtt_connected`（是否真上线）→ `last_disconnect`（为什么掉/为什么切） |
| 回退识别 | 固件新增加法字段 `connected_ssid` / `connected_profile`（运行态，取 `esp_wifi_sta_get_ap_info()` 并按 SSID 反查 profile 下标）；只有 `connected_ssid === sta_ssid` 才算「正式网络在线」。旧固件没有该字段时记「未取证」：存在其它 profile 一律不给 PASS，只有正式 profile 才允许按「回退不可能」推断 |
| 日志脱敏 | 收发日志里 `token` / `password` / `sta_password` 统一替换为 `<redacted:N>`，报告与日志都不出现明文 |

## 网络诊断（AP 关停后到底连在哪）

`sta_connected=true` 只说明 STA 链路起来了。非静态模式下正式 AP 关停后，设备会自动复用另一个已保存 profile（例如 CMCC-502 关掉后连到 TQ2018），此时：

- `sta_connected=true`、`sta_ssid` 仍是正式配置 → 只看这两个字段会误判「还连着」；
- `sta_ip` 已经变成另一个网段；
- `connected_ssid`（运行态）才是真正连着的网络。

网络配置页「设备状态」会逐项显示：当前链路判读、**实际连接 SSID**、正式配置 SSID、IP、STA 关联、MQTT、最近断开（含 `reason xx(NAME)` 解释）、已保存 profile、回退候选。判读分四种：

| 判定 | 条件 | 含义 |
| --- | --- | --- |
| 在线 · 正式网络 | 有 IP 且 `connected_ssid === sta_ssid` | 唯一可以作为「配网成功」的状态 |
| 在线 · 已连接其他已保存网络 | 有 IP 但 `connected_ssid ≠ sta_ssid` | `sta_connected`/`sta_ssid` 都是真的，但不代表正式 AP 恢复 |
| 在线 · 但无法确认 SSID | 有 IP 但没有 `connected_ssid`（旧固件） | 有其它 profile 时按「疑似回退」处理，不给 PASS |
| 断网 | 无 IP / `sta_ip=0.0.0.0` | 按 `last_disconnect` 说明原因 |

页面顶部固定两行定调，直接对应现场口径：

```
正式配置：TQ2018
当前连接：CMCC-502（192.168.1.28）
```

只有当这两行的 SSID 相同、且 `mqtt_connected=true` 时，才算「正式网络在线」。不同则显示「已连接其他已保存网络」并标红——`sta_connected=true`、`sta_ssid=TQ2018`、有 IP、MQTT 通，全都不构成证据。

profile 列表里形如 `P0-NOAP-*` 的条目会被单列为**测试残留**，它们同样会被自动回退选中，清理时和普通回退候选一起删。

**一键诊断**：点「采集并复制」，串行读 `network.status` + `config.get(network)` + `network.profile.list`，生成可直接粘贴的文本：

```
=== BLE 网络诊断 ===
结论: 在线 · 已连接其他已保存网络
正式配置：TQ2018
当前连接：CMCC-502（192.168.1.28）
解读: sta_ip=192.168.31.7 · mqtt_connected=true · connected_ssid=TQ2018 · 正式 sta_ssid=CMCC-502 · last_disconnect=none。…
--- network.status (raw) ---
{"sta_connected":true,...,"connected_ssid":"TQ2018","connected_profile":1,...}
--- config.get(network) (raw) ---
{"net_mode":"sta","sta_ssid":"CMCC-502",...}
--- network.profile.list (raw) ---
{"profiles":[{"ssid":"CMCC-502","password_set":true},{"ssid":"TQ2018","password_set":true}]}
--- 判读 ---
last_disconnect=none（正常（当前无断开原因））
非正式 profile（自动回退候选）: TQ2018
风险: 存在自动回退可能，当前「在线」不能证明正式 AP 连着。
```

原始 JSON 一律保留（口令只以 `*_set` 出现），因为「回退」还是「DHCP 没起来」只能从原文判断。


**profile 清理**需要二次确认。删除备用网络后，设备无法再回退到这些网络。仅在确认不再使用相应网络时清理。

## MQTT 服务器配置与查询（配置中心 · MQTT 配置页）

- **查询**：`config.get(['mqtt'])` + `network.status` 一并取回——配置段 `mqtt_backend/mqtt_host/mqtt_port/mqtt_use_tls/mqtt_token_set`，运行态 `connected/publish_count/outbox/last_error` 与 `mqtt_connected/mqtt_last_error`。查完回填表单（token 只回显「已设置」）。
- **配置**：仅走 v1 `config.set` mqtt 域（`protocol.configSet` 通用封装；已删除 v0 降级重试）。固件语义：`mqtt_backend/mqtt_host/mqtt_token` 留空=保留原值（empty_keeps），`mqtt_port` 1–65535，`mqtt_use_tls` 布尔，`token_clear=true` 清已存 token；生效=子系统重连（`applied=true`、不整机重启）。
- **backend 三选项（与固件 `mqtt.c` 对齐）**：`tb_cloud`（ThingsBoard 云，固件默认）、`tb_selfhost`（自建 ThingsBoard，两者都走 `v1/devices/me/*` 主题）、`custom`（通用自定义，走 `iothub/telemetry` 等通用主题；固件对非 tb_* 值统一按此处理）。下拉选择，设备侧未知值显示为 custom 但未主动改动前不会下发（不覆盖原值）。
- **口令小眼睛**：配网页两个口令输入框（弹窗 + 底部表单）均带可见切换（SVG 眼睛图标，掩码/明文）；记忆口令预填时弹窗不自动抬键盘。
- **回填口径**：只有本机之前配网成功过的 SSID 才会自动回填口令（`utils/pwstore.js`）；设备侧「已保存 profile」不等于本机有口令记忆——口令在设备侧不可读，此时弹窗会提示手动输入。
- **保守策略**：保存只下发与查询基线有差异的字段（未查询时只发非空输入，绝不主动发 `mqtt_use_tls=false` 误关 TLS）；token 与 token_clear 互斥；token 在请求日志与流程日志中由 `redactBody` 自动脱敏。
- **保存后**：显示统一事务字段 `saved/applied/restart_required/changed`，约 2.5s 自动复查运行态——保存只表示配置已受理，连接结果以查询的运行态为准。

## 数据路由配置（配置中心 · 数据路由页）

- **读取**：显式请求 `config.get(['datapipe'])`（省略 `domains` 不返回该域），解析 `saved/effective` 中 `data_route_uart1/data_route_ble/data_route_mqtt` 三个目的位图；目的位 UART1=1、BLE=2、MQTT=4。
- **六方向开关**：以表格展示 UART1 / BLE / MQTT 三个来源到另外两个目的的方向开关；只修改有变化的来源字段。
- **保留未编辑位**。保存前重新读取设备的 `saved`，只将用户改动的目的位合并到最新位图。如果目标已满足，跳过写入。固件按来源写整个位图，预读到写入之间的并发更新仍有竞争窗口。
- **状态显示**：同时展示 `saved`、`effective` 位图文本、`loopback`（回环）和 `mqtt_exclusive`（MQTT 独占 UART1）状态；回环中保存值与生效值不一致时给出提示，退出回环后恢复保存路由。
- **保存与回读**。写入后检查本次编辑的位。回环关闭时若 `saved` 与 `effective` 不一致，页面显示异常。回环中提示退出后生效。路由切换会丢弃受影响来源的旧排队数据，建议在帧边界操作。

## UART 配置（配置中心 · UART 配置页）

- **探测**：`config.get(['uart'])` 取回 `uart_baudrate / uart_data_bits / uart_stop_bits / uart_parity_mode / uart_rx_gpio / uart_tx_gpio`；RX/TX 引脚由固件固定，只读展示。
- **配置**。首次查询取得完整的四项保存值后才可编辑并提交差异字段。波特率为 1–4,000,000 的整数，数据位 5–8，停止位 1 或 2，校验为无、偶或奇。设备返回 `restart_required=true` 或 `effect=reboot` 时等待断链，再重连并登录。15 秒内未观察到断链时保持连接并回读，提示重启状态未确认。
- **生效核对**。两条保存路径均核对 `config.get(["uart"])` 和 `uart.runtime.active`，要求驱动已安装并可用，帧参数一致，允许最多 2% 的波特率分频差（最低容差 2）。结果未确认时先重新查询，页面不会自动重发写请求。
- **读写不对称（易踩）**：`config.get` 的 `uart_parity_mode` 是字符串 `none/even/odd`，`config.set` 发数字 `0/2/3`；页面用 parity 表双向映射。
- **波特率**：下拉常用值（9600–921600）+「自定义」；设备侧值不在表内自动回填原值，保存前按 1–4,000,000 校验。
- **运行状态**：页面读取 `uart.runtime`，显示保存参数、`active` 驱动实际参数、`driver_installed/last_apply_error`、`rx_sequence`/`tx_sequence` 以及最近发送信息（字节数/编码/预览/时间）；支持单独「刷新运行态」。
- **基础收发**：走 BLE DATA 通道（`DATA_RX` 写 / `DATA_TX` 通知），提供 Plain/Hex 显示与发送。接收按 BLE 通知次数计数，接收缓冲上限 2048B（只做基础观察，超限丢最旧），发送输入单行上限 255 字符；本机格式偏好存 `uart_console_fmt_v1`。4096B 长消息、压力测试和大规模收发由固件自动化覆盖，本工具不再扩展。
- **路由前提**：能否到达串口取决于数据路由；在配置中心「数据路由」页查看/修改，页面提示当前路由状态。
- **口径**：DATA 是裸字节通道，无帧头/序号/ACK/重传，收发成功只代表字节已写入链路，不代表对端业务已处理。

## 已知边界

- 链路不加密、不配对，token 是应用层鉴权，明文链路上可被本机嗅探。
- Android 上 `closeBLEConnection` 后立刻重连，系统可能复用同一条 ACL 链路：外设收不到断连事件，连接级 token 也就不会作废。这时「旧 token 仍被接受」是**测试没断成**，不是固件问题。
- 因此本项的取证只认**设备侧信号**：断开后等外设重新广播（固件收到断连才会 `restart_advertising`）。等待窗口本身也让 ACL 自然超时（连接参数 supervision 6s），避免立刻重连又把它续上。
- 管理凭据和 Wi-Fi 口令默认仅内存；勾选「记住密码」/配网成功后按 `utils/credstore.js`、`utils/pwstore.js` 策略写本机 storage，均不进入日志/报告；主动断开清内存凭据。
- DATA 通道没有帧头/序号/ACK/重传，**只签收功能与边界，未签收端到端可靠性**。
- 隐藏 SSID（空 SSID）无法从列表选择。
- WPA2-企业 / WPA3 是否可用取决于设备侧支持，列表只做「需设备支持」提示。
- UART 与静态 IP 改参按 `restart_required` 等待重启并自动重连回读；当前固件已删除 v0 协议入口，客户端不再提供 v0 降级/预置。工具进入维护模式，不新增 MQTT/TB 客户端直连、实时统计图表、数据导出/历史、高并发压测页面或界面重构。

## PC-07 维护范围

- **设备页**离开时停止心跳和自动重试。返回时重新核对连接与命令订阅。自动连接后发现服务或订阅命令通道失败时，确认原连接已关闭后恢复观察。未确认关闭时提示手动检查。用户主动断开时取消本次重试。“断开并扫描”需要确认本机已断开，离页、换链或已有新扫描时取消旧请求。已失效的扫描、弹窗和 RSSI 回调不能接管后续会话。写入分片和等待节流的命令在换链后中止。
- **调试页**进行 DATA 回环自测前先查询原开关。原本已开启时保持开启。原本关闭时临时开启，测试失败或离页后也在原连接中尝试恢复。字节比对与状态回读均通过才显示 PASS。断链后不向新连接补发恢复命令，请重新查询路由。
- **路由页**回环关闭时核对保存值与生效值，开启时核对生效位图为 `1/2/4`。MQTT 独占要求保存位图中 MQTT 指向 UART1 且 BLE 不指向 UART1。
- **UART 页**核对配置保存值、`uart.runtime` 顶层保存值和驱动实际值。仅驱动波特率允许约 2% 分频偏差。驱动不可用或存在应用错误时显示异常。
- 继续使用三个导航和八个页面。旧 T4、网关验收页及批量测试运行器不重新引入。PC-07 的 Node 模拟检查不覆盖微信真机交互、蓝牙系统回调时序或 ESP32 实测。

## 回归测试（Node，无需真机）

使用 Node.js 22 在仓库根目录执行以下离线检查。三项检查均不连接设备。

```bash
node _verify/contract-selftest.js   # contract/v1 镜像、data.js 派生、配网终态/cleanup_state 契约
node _verify/basic-selftest.js      # 路由位图/页面流程、UART 运行态、v1 协议封装与重启回读
node --test _verify/ble-session-selftest.js  # 会话切换、扫描归属与回环恢复
```

说明：

- `contract/v1` 仍是固件仓镜像；改契约先在固件仓完成并同步，再运行 `node tools/gen_contract_data.js` 和上述三项自检。
- 旧的外部 `../_verify/` 脚本不属于当前仓库提交，也不再作为维护入口；历史测试材料/证据继续保留，但其中旧的 v0 假设不再适用。
- 旧版 T3–T6、验收中心和压测页已移除。历史 [压测方案](STRESS-PLAN.md)、串口桥、帧协议和并发 401 取证模块留在仓库供追溯，不打入小程序包。

## 输入框与已保存网络

- `.input` 固定 `height/line-height: 92rpx`、垂直 padding 为 0：Android 原生 input 在有垂直 padding 时文字与占位符会基线错位出现「重影」。
- 切换到设备已保存过的 Wi-Fi 时自动填入口令（见上文 pwstore），无需手输。

## 维护状态

2026-12-22 起进入 **MAINTENANCE（维护模式）**：

- 已完成：v1 Contract 镜像同步、三通道数据路由与 UART 配置、PC-03 页面精简（8 页面 / 3 个底部导航）、PC-06 设备侧六项最小验收（设备侧 6/6 PASS）、PC-07 BLE 会话与 DATA 回环恢复加固。
- 保留未验证项：微信真机 UI、Android/iOS 权限与 UI 显示层（独立待验证项）。
- 维护边界：仅修复影响实际使用的缺陷；不新增大型自动化测试、验收中心、T3–T6/压测页面或新调试功能；批量/长稳/多通道测试继续在固件仓维护。历史记录见 [PC-06 设备侧验收记录](docs/PC-06_设备侧验收_2026-12-22.md) 与 [PC-07 维护范围](#pc-07-维护范围)。

## PC-06 最小真机验收清单

**设备侧验收已通过（2026-12-22，6/6 PASS）**，详见 [PC-06 设备侧验收记录](docs/PC-06_设备侧验收_2026-12-22.md)。本轮通过 PC BLE central 与 UART1 串口对端执行；微信真机 UI、手机平台及微信版本仍为 **NOT_COVERED**，保留为独立待验证项。测试后设备恢复基线：数据路由 `2/5/1`、UART `9600 8N1`、网络/MQTT 在线、loopback 关闭、trial idle。

设备侧验收内容：

1. BLE 扫描、身份、登录、断开及重连。
2. Wi-Fi 配网和实际联网状态。
3. MQTT 配置与连接状态回读。
4. 数据路由六个开关、保存与生效值、回环和远程改位后的合并。
5. UART 差异保存、重启重连、无需重启的回读及恢复原参数。
6. BLE DATA 与 UART 双向短消息，分别核对文本和 HEX 字节。

重载、长稳和多通道并发继续用固件自动化验证。后续只修复实际使用缺陷，不再扩展大型自动化测试功能。
