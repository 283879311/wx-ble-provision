# contract/v1 —— 协议契约镜像（客户端仓）

单一事实源在硬件侧仓 `contract/v1/`，本目录按固件契约同步，供小程序代码与 Node 自测消费。`states.json` 本轮按固件 P1 审查分支同步；`commands.json` 的 wire envelope 与共享命令定义以固件契约为准，同时保留固件 `cmd.c` 已实现但固件契约尚漏登记的 `io.get/io.set` 定义。该两项属于已知源契约文档缺口，不代表客户端自行扩展设备协议。

| 项 | 值 |
| --- | --- |
| contract_version | 1.1-draft |
| firmware_baseline | `1.3-9e1d6c5 / build_sha 8cc566bd0 (2026-11-10)`（随源 JSON 原样镜像） |
| 镜像时间 | 2026-12-21，自固件仓 `main@4b6c4364e5228315c8076117f1ef875137c1484d` 的 `contract/v1/` 同步；四个 JSON 与源逐字节一致，`data.js` 已重新生成 |

## 同步规则

- **改契约只在硬件侧仓改**，改完同步到本目录（cp 四个 json + 更新本文件的版本/时间戳）；
- 同步后**必须重跑 `node tools/gen_contract_data.js`** 生成 `data.js`——小程序运行时不直接消费 json
  （运行时对 require('.json') 支持无保证 + 「过滤无依赖文件」会把静态分析扫不到的 json 剔出代码包，
  2026-11-10 真机事故：t3/t4/t5/t6 整页空白）。`data.js` 是确定性派生物，禁止手改；
- 客户端代码**只准经 `utils/contract.js` 消费**，不得散落硬编码同一常量；
- 自测 `_verify/contract-selftest.js` 同时校验：契约自洽、data.js 与 json 派生一致（新鲜度）、
  运行时代码无 .json require、客户端实现与契约一致（TIMEOUTS 表、终态集合、瞬态预算）；
- 镜像与源不一致 = 测试红，不许合（Phase 3 CI 闸的客户端半边）。

## 2026-12-21 同步（PC-02A）

- 来源：固件仓 `main@4b6c4364e5228315c8076117f1ef875137c1484d` 的 `contract/v1/`。
- 本次同步 `commands.json`、`errors.json`、`states.json`、`timing.json` 与源逐字节一致，`data.js` 由 `node tools/gen_contract_data.js` 重新生成并校验。
- 新增覆盖：`uart.runtime`、`uart.send`、`config.get` 的 `datapipe/uart` 域说明与 `config.set` 的 UART/路由字段及事务字段（`saved/applied/restart_required`）、`network.status` 的 `mode/ip_conflict`、`guard_rejected` 的 MQTT 独占说明等。
- 客户端已补齐 `protocol.uartRuntime()` / `protocol.uartSend()` 封装与错误提示；旧的 v0 降级路径已删除。

## 客户端已消费的点（Phase 2）

1. `terminal_states`（含 expired）→ `bmirror.js OP_TERMINAL`、`acceptance.js waitOpTerminal`；
2. `busy/wifi_config_offline/rate_limited` 的 class 与 retry_after_ms → `acceptance.js` 瞬态重试；
3. `wifi.scan_throttle_s=3` 残余冷却（自扫描结束起算，客户端记 scanDoneAt）→ `checkScanRepeat`；
4. `got_ip_semantics` → provision 成功判据与 #13 核验统一为 `internet_verified && mqtt_connected`。

## P1 cleanup_state 同步（2026-11-23，历史记录）

- 来源：固件仓 `review/p1-operation-finish`，提交 `badda47b532fcecd6a97ada2fb805a2475febf33`（历史同步，2026-12-21 已再次与 `main@4b6c4364` 对齐）。
- `operation.get` 的 `cleanup_state` 为 `none|running|ok|fail`，只描述 cleanup claim/派发状态；`state` 仍是 operation 生命周期终态的唯一判断依据。
- 客户端不得因 `cleanup_state=running` 延长终态轮询，不得把 `cleanup_state=ok` 当作网络恢复；网络成功仍以 `network.status` 的运行态字段独立确认。
- 本同步不改变 `firmware_baseline`：P1 提交 SHA 不是固件版本/build SHA，且 P1 设备验收仍待完成。
- `commands.json` 已同步固件 envelope 的 ID/UTF-8/`\\u0000` 约束和共享命令定义；客户端保留 `io.get/io.set` 详细定义（固件 `main/cmd_v1.c` 已注册且 `main/cmd.c` 有实现，但固件 Contract 文件尚未登记）；同时将 `network.profile.delete.args` 修正为固件实际接收的 `ssid`（固件 Contract 仍写 `profile_id`），将 `data.loopback.args` 修正为固件实际接收的 `enabled`（固件 Contract 仍写 `on`）。客户端实现 `protocol.profileDelete(ssid)` / `dataLoopback(enabled)` 与设备代码一致；固件 Contract 的这两处旧字段名需后续在固件仓修正，本次未越权修改固件仓。因此本轮不宣称 commands.json 与固件文件逐字节一致；完整源契约漂移仍需固件侧单独修正。
- 自检入口：`node _verify/contract-selftest.js`。