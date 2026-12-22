'use strict';

/**
 * PC-02A/02B/03 基础功能自检（Node，无设备/网络 IO）。
 * 覆盖：契约镜像与派生数据、路由六方向位图换算、UART 运行态显示、协议 v1 封装，
 *      以及配置中心「数据路由」与 UART 配置页在假协议下的关键流程。
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const Module = require('module');

const ROOT = path.join(__dirname, '..');
const contract = require(path.join(ROOT, 'utils/contract'));
const generator = require(path.join(ROOT, 'tools/gen_contract_data'));
const routes = require(path.join(ROOT, 'utils/data_routes'));
const uartRuntime = require(path.join(ROOT, 'utils/uart_runtime'));
const Protocol = require(path.join(ROOT, 'utils/protocol'));

let passed = 0;
function check(name, cond, extra) {
  if (!cond) throw new Error('FAIL ' + name + (extra === undefined ? '' : ': ' + JSON.stringify(extra)));
  passed += 1;
  process.stdout.write('  PASS ' + name + '\n');
}

function installWx() {
  const mem = {};
  const ui = { toasts: [], modals: [], nav: [], clipboard: [] };
  global.wx = {
    setStorageSync(k, v) { mem[k] = v; },
    getStorageSync(k) { return mem[k] || ''; },
    removeStorageSync(k) { delete mem[k]; },
    showToast(o) { ui.toasts.push(o && o.title); },
    showModal(o) { ui.modals.push(o); if (o && o.success) o.success({ confirm: false }); },
    setClipboardData(o) { ui.clipboard.push(o && o.data); if (o && o.success) o.success({}); },
    switchTab(o) { ui.nav.push('tab:' + (o && o.url)); },
    navigateTo(o) { ui.nav.push(o && o.url); },
  };
  global.getApp = function () { return { globalData: {} }; };
  return ui;
}

function loadPage(rel, stubs) {
  const file = path.join(ROOT, rel);
  let captured = null;
  global.Page = function (def) { captured = def; };
  const originalLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (parent && parent.filename === file && stubs && Object.prototype.hasOwnProperty.call(stubs, request)) {
      return stubs[request];
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  delete require.cache[require.resolve(file)];
  try {
    require(file);
  } finally {
    Module._load = originalLoad;
  }
  assert(captured, 'Page() not captured for ' + rel);
  return captured;
}

function makePage(def) {
  const p = Object.create(def);
  p.data = JSON.parse(JSON.stringify(def.data));
  p.setData = function (patch) {
    Object.keys(patch || {}).forEach(function (k) {
      if (k.indexOf('.') >= 0) {
        const parts = k.split('.');
        let target = p.data;
        while (parts.length > 1) target = target[parts.shift()];
        target[parts[0]] = patch[k];
      } else {
        p.data[k] = patch[k];
      }
    });
  };
  return p;
}

function makeMockBle() {
  const handlers = {};
  const sent = [];
  return {
    sent: sent,
    on(event, fn) { handlers[event] = fn; },
    async write(channel, bytes) {
      const text = Buffer.from(bytes).toString('utf8');
      const obj = JSON.parse(text);
      sent.push({ channel: channel, obj: obj });
      setImmediate(function () {
        if (handlers.message) handlers.message({ id: obj.id, ok: true, data: { echo: obj.cmd, args: obj.args } });
      });
      return true;
    },
  };
}

async function testContract() {
  process.stdout.write('\n[1] Contract 同步与派生数据\n');
  const cmds = contract.commands.commands;
  check('uart.runtime / uart.send 已进入客户端 contract', !!cmds['uart.runtime'] && !!cmds['uart.send']);
  check('config.get 支持 domains 与 datapipe 定义', !!(cmds['config.get'].args.domains) && !!cmds['config.get'].datapipe);
  check('config.set 含 patch / route / uart 事务语义', !!(cmds['config.set'].args.patch) &&
    !!cmds['config.set'].route_patch && !!cmds['config.set'].uart_semantics &&
    !!cmds['config.set'].data.saved && !!cmds['config.set'].data.restart_required);
  check('network.status 字段为 mode/ip_conflict', !!cmds['network.status'].data.mode && !!cmds['network.status'].data.ip_conflict);
  const v1Dir = path.join(ROOT, 'contract', 'v1');
  check('data.js 与四个 JSON 派生一致', fs.readFileSync(path.join(v1Dir, 'data.js'), 'utf8') === generator.build(v1Dir));
  check('错误码映射含 guard_rejected', !!contract.errors.codes.find(function (c) { return c.code === 'guard_rejected'; }));
}

async function testRoutesPure() {
  process.stdout.write('\n[2] 路由位图换算\n');
  const masks = { data_route_uart1: 1, data_route_ble: 1, data_route_mqtt: 4 };
  const rows = routes.rowsFromMasks(masks);
  check('六方向初始值', rows[0].key === 'uart1' && rows[0].toBle === false && rows[0].toMqtt === false &&
    rows[1].toUart1 === true && rows[2].toMqtt === true, rows);
  const toggled = routes.toggle(rows, 'uart1', 'ble', true);
  const built = routes.buildPatch({ uart1: 1, ble: 1, mqtt: 4 }, toggled);
  check('仅下发编辑过的来源字段', Object.keys(built.patch).length === 1 && built.patch.data_route_uart1 === 3, built);
  check('位图中未编辑位（UART1 自位=1）被保留', built.expected.uart1 === 3 && built.expected.ble === 1 && built.expected.mqtt === 4, built);
  const noop = routes.buildPatch({ uart1: 1, ble: 1, mqtt: 4 }, routes.rowsFromMasks({ data_route_uart1: 1, data_route_ble: 1, data_route_mqtt: 4 }));
  check('无修改不产生 patch', noop.changedFields.length === 0, noop);
  check('格式汇总', routes.formatMasks({ data_route_uart1: 2, data_route_ble: 5, data_route_mqtt: 2 }) === 'UART1=2 / BLE=5 / MQTT=2');
}

async function testUartRuntimePure() {
  process.stdout.write('\n[3] UART 运行态显示\n');
  const saved = { uart_baudrate: 115200, uart_data_bits: 8, uart_stop_bits: 1, uart_parity_mode: 'none', uart_rx_gpio: 18, uart_tx_gpio: 17 };
  const rt = { runtime_available: true, driver_installed: true,
    baudrate: 115200, data_bits: 8, stop_bits: 1, parity: 0, last_apply_error: '',
    active: { baudrate: 115201, data_bits: 8, stop_bits: 1, parity: 0, frame: '8N1' },
    rx_sequence: 47, tx_sequence: 12, last_bytes_sent: 5, last_send_at_ms: 1234,
    last_tx_encoding: 'hex', last_tx_preview: 'A\\x00' };
  const rows = uartRuntime.buildRuntimeRows(saved, rt, null);
  const map = {};
  rows.forEach(function (r) { map[r.k] = r.v; });
  check('显示保存参数 115200 8N1', /115200 8N1/.test(map['保存参数']) && /GPIO18\/17/.test(map['保存参数']), map);
  check('显示驱动实际并容忍 115201 分频差', /115201 8N1/.test(map['驱动实际参数']) && /与保存一致/.test(map['驱动实际参数']), map);
  check('显示 RX/TX 序号与最近发送', map['RX 序号'] === '47' && map['TX 序号'] === '12' && /5 B/.test(map['最近发送']) && /A\\x00/.test(map['最近发送']), map);
  const bad = uartRuntime.buildRuntimeRows(saved, Object.assign({}, rt, { active: { baudrate: 9600, data_bits: 8, stop_bits: 1, parity: 2, frame: '8E1' } }), null);
  check('驱动校验不一致标红', bad.filter(function (r) { return r.k === '驱动实际参数'; })[0].tone === 'err', bad);
  check('驱动正常也需校验运行态顶层保存参数', /保存参数/.test(uartRuntime.runtimeIssue(saved, { ...rt, baudrate: 9600 })));
  check('驱动最近应用失败不可标为一致', /uart_busy/.test(uartRuntime.runtimeIssue(saved, { ...rt, last_apply_error: 'uart_busy' })));
  check('驱动未安装不可标为一致', !!uartRuntime.runtimeIssue(saved, { ...rt, driver_installed: false }));
  const errRows = uartRuntime.buildRuntimeRows(saved, null, { code: 'timeout', text: '超时' });
  check('运行态读取失败仍显示错误行', errRows.some(function (r) { return r.tone === 'err' && /超时/.test(r.v); }), errRows);
}

async function testProtocol() {
  process.stdout.write('\n[4] 协议封装与 v1-only\n');
  const mockBle = makeMockBle();
  const p = new Protocol(mockBle);
  p.token = 'TOK';
  p.tokenExpiresAt = Date.now() + 600000;
  const rt = await p.uartRuntime();
  check('uart.runtime v1 请求与响应', rt.echo === 'uart.runtime' &&
    mockBle.sent[0].obj.cmd === 'uart.runtime' && mockBle.sent[0].obj.version === '1.0' && mockBle.sent[0].obj.token === 'TOK', mockBle.sent[0]);
  const sentBefore = mockBle.sent.length;
  const sentResp = await p.uartSend('41 00', 'hex');
  check('uart.send v1 请求与编码参数', sentResp.echo === 'uart.send' &&
    mockBle.sent[sentBefore].obj.cmd === 'uart.send' &&
    mockBle.sent[sentBefore].obj.args.data === '41 00' &&
    mockBle.sent[sentBefore].obj.args.encoding === 'hex', mockBle.sent[sentBefore]);
  const beforeV0 = mockBle.sent.length;
  let v0Err = null;
  try { await p.sendRaw('{"method":"config.set","params":{}}'); } catch (e) { v0Err = e; }
  check('sendRaw 拒绝 v0 帧且不写链路', v0Err && v0Err.code === 'invalid_argument' && mockBle.sent.length === beforeV0, v0Err && v0Err.code);
  check('configSetNetwork 已删除', typeof p.configSetNetwork === 'undefined');
  const raw = await p.sendRaw('{"cmd":"device.info","args":{}}');
  check('sendRaw 自动补 v1 信封', raw.echo === 'device.info' &&
    mockBle.sent[mockBle.sent.length - 1].obj.version === '1.0', mockBle.sent[mockBle.sent.length - 1]);
}

async function testRoutesPage() {
  process.stdout.write('\n[5] 数据路由页面流程\n');
  const ui = installWx();
  const fakeBle = { connected: true };
  let currentSaved = { data_route_uart1: 2, data_route_ble: 5, data_route_mqtt: 2 };
  let currentEffective = Object.assign({}, currentSaved);
  let loopback = false;
  let exclusive = false;
  const calls = { get: [], set: [] };
  const fakeProtocol = {
    loggedIn: true,
    async configGet(domains) {
      calls.get.push(domains);
      return { datapipe: { saved: Object.assign({}, currentSaved), effective: Object.assign({}, currentEffective), loopback: loopback, mqtt_exclusive: exclusive } };
    },
    async configSet(patch) {
      calls.set.push(patch);
      Object.keys(patch).forEach(function (k) { currentSaved[k] = patch[k]; if (!loopback) currentEffective[k] = patch[k]; });
      return { saved: true, applied: true, restart_required: false, changed: Object.keys(patch) };
    },
  };
  const def = loadPage('pages/routes/routes.js', { '../../utils/session': { ble: fakeBle, protocol: fakeProtocol } });
  const page = makePage(def);
  page.onShow();
  await new Promise((r) => setTimeout(r, 0));
  check('读取 datapipe 并显示 saved/effective', calls.get[0].length === 1 && calls.get[0][0] === 'datapipe' &&
    page.data.savedText === 'UART1=2 / BLE=5 / MQTT=2' && page.data.loaded === true, page.data);
  check('六方向开关值映射正确', page.data.rows[0].toBle === true && page.data.rows[1].toUart1 === true && page.data.rows[1].toMqtt === true && page.data.rows[2].toBle === true);
  page.onToggle({ currentTarget: { dataset: { source: 'mqtt', dest: 'uart1' } }, detail: { value: true } });
  await page.onSave();
  check('保存只下发编辑字段且保留未编辑位', calls.set.length === 1 &&
    Object.keys(calls.set[0]).length === 1 && calls.set[0].data_route_mqtt === 3, calls.set);
  check('保存后回读更新显示与日志', currentSaved.data_route_mqtt === 3 && page.data.savedText === 'UART1=2 / BLE=5 / MQTT=3' &&
    /saved=true/.test(page.data.saveResult) && page.data.traceKind === 'ok', page.data.saveResult);
  const toggle = (source, dest, value) => page.onToggle({
    currentTarget: { dataset: { source, dest } }, detail: { value },
  });
  // BLE 5 -> 4 来自远端，页面只关闭 MQTT。不能把 UART 位恢复为 1。
  toggle('ble', 'mqtt', false);
  currentSaved.data_route_ble = currentEffective.data_route_ble = 4;
  exclusive = true;
  currentSaved.data_route_uart1 = currentEffective.data_route_uart1 = 6;
  await page.onSave();
  assert.deepStrictEqual(calls.set[1], { data_route_ble: 0 });
  check('同来源并发改位与其他来源更新均保留', page.data.traceKind === 'ok' &&
    page.data.savedText === 'UART1=6 / BLE=0 / MQTT=3');
  toggle('ble', 'uart1', true);
  currentSaved.data_route_ble = currentEffective.data_route_ble = 1;
  exclusive = false;
  await page.onSave();
  check('远端已达到目标时不重复写入', calls.set.length === 2 && page.data.traceKind === 'ok');
  currentEffective.data_route_uart1 = 0;
  toggle('mqtt', 'uart1', false);
  await page.onSave();
  check('非回环生效值不一致必须报错', page.data.traceKind === 'err' && page.data.mismatch);
  const initialGet = fakeProtocol.configGet;
  toggle('mqtt', 'uart1', true);
  fakeProtocol.configGet = async () => ({ datapipe: { saved: { data_route_uart1: 2 } } });
  await page.onSave();
  check('保存前读取不完整不写入', calls.set.length === 3 && !page.data.loaded && !page.data.saving);
  fakeProtocol.configGet = initialGet;
  // 固件按保存位图判独占。先故意返回错误的独占标志，再换成匹配的位图。
  currentSaved.data_route_mqtt = 1;
  currentSaved.data_route_ble = 0;
  currentEffective = Object.assign({}, currentSaved);
  await page.onQuery();
  check('独占标志异常必须报错', page.data.traceKind === 'err' && /独占/.test(page.data.trace));
  exclusive = true;
  loopback = true;
  await page.onQuery();
  check('回环开启时仅接受 1/2/4', page.data.traceKind === 'err' && /1\/2\/4/.test(page.data.trace));
  // 回环状态显示
  loopback = true; currentEffective = { data_route_uart1: 1, data_route_ble: 2, data_route_mqtt: 4 }; exclusive = true;
  await page.onQuery();
  check('显示回环、MQTT 独占与保存/生效不一致', page.data.loopback === true && page.data.mqttExclusive === true && page.data.mismatch === true &&
    page.data.effectiveText === 'UART1=1 / BLE=2 / MQTT=4', page.data);
  toggle('mqtt', 'ble', true);
  await page.onSave();
  check('回环期间保存只提示待恢复', page.data.traceKind === 'warn' && page.data.loopback &&
    currentSaved.data_route_mqtt === 3 && currentEffective.data_route_mqtt === 4);
  loopback = false;
  currentEffective = Object.assign({}, currentSaved);
  fakeProtocol.configSet = async () => ({ saved: true, applied: true });
  toggle('ble', 'mqtt', true);
  await page.onSave();
  check('确认保存但目标位未写入必须报错', page.data.traceKind === 'err' && !page.data.loaded);
  check('页面已注册 app.json', JSON.parse(fs.readFileSync(path.join(ROOT, 'app.json'), 'utf8')).pages.indexOf('pages/routes/routes') >= 0);
}

async function testUartPage() {
  process.stdout.write('\n[6] UART 配置页：运行态与重启回读\n');
  installWx();
  let connected = true;
  const handlers = {};
  const fakeBle = {
    connected: true,
    deviceId: 'dev-1',
    deviceName: 'IH-C8E4',
    hasChar() { return true; },
    isSubscribed() { return true; },
    on(ev, fn) { handlers[ev] = fn; },
    off() {},
    async subscribe() {},
    lastTarget() { return { deviceId: 'dev-1', name: 'IH-C8E4' }; },
    async disconnect() { connected = false; fakeBle.connected = false; },
  };
  let cfg = { uart: { uart_baudrate: 115200, uart_data_bits: 8, uart_stop_bits: 1, uart_parity_mode: 'none', uart_rx_gpio: 18, uart_tx_gpio: 17 } };
  let runtime = { runtime_available: true, driver_installed: true,
    baudrate: 115200, data_bits: 8, stop_bits: 1, parity: 0, frame: '8N1',
    active: { baudrate: 115201, data_bits: 8, stop_bits: 1, parity: 0, frame: '8N1' },
    rx_sequence: 7, tx_sequence: 3, last_bytes_sent: 0, last_send_at_ms: 0,
    last_tx_encoding: '', last_tx_preview: '' };
  const calls = { set: [], link: 0 };
  const fakeProtocol = {
    loggedIn: true,
    credentials: { username: 'admin', password: 'test' },
    async configGet(domains) {
      assert.deepStrictEqual(domains, ['uart']);
      return JSON.parse(JSON.stringify(cfg));
    },
    async uartRuntime() { return JSON.parse(JSON.stringify(runtime)); },
    async configSet(patch) {
      calls.set.push(patch);
      const baud = Object.prototype.hasOwnProperty.call(patch, 'uart_baudrate') ? patch.uart_baudrate : cfg.uart.uart_baudrate;
      const bits = Object.prototype.hasOwnProperty.call(patch, 'uart_data_bits') ? patch.uart_data_bits : cfg.uart.uart_data_bits;
      const stop = Object.prototype.hasOwnProperty.call(patch, 'uart_stop_bits') ? patch.uart_stop_bits : cfg.uart.uart_stop_bits;
      const pv = Object.prototype.hasOwnProperty.call(patch, 'uart_parity_mode') ? patch.uart_parity_mode : 0;
      const ptxt = pv === 0 ? 'none' : pv === 2 ? 'even' : 'odd';
      // 模拟设备延迟重启：本次返回后连接断开，重连后回读新参数
      cfg = { uart: { uart_baudrate: baud, uart_data_bits: bits, uart_stop_bits: stop, uart_parity_mode: ptxt, uart_rx_gpio: 18, uart_tx_gpio: 17 } };
      runtime = Object.assign({}, runtime, {
        baudrate: baud, data_bits: bits, stop_bits: stop, parity: pv,
        frame: String(bits) + (pv === 0 ? 'N' : pv === 2 ? 'E' : 'O') + String(stop),
        active: { baudrate: baud + 1, data_bits: bits, stop_bits: stop, parity: pv, frame: String(bits) + (pv === 0 ? 'N' : pv === 2 ? 'E' : 'O') + String(stop) },
      });
      fakeBle.connected = false; connected = false;
      return { saved: true, applied: false, restart_required: true, effect: 'reboot', changed: Object.keys(patch) };
    },
  };
  const fakeLink = {
    async ensureLink() {
      calls.link += 1;
      fakeBle.connected = true; connected = true;
      return { ok: true, loggedIn: true, ms: 50 };
    },
  };
  const def = loadPage('pages/uartcfg/uartcfg.js', {
    '../../utils/session': { ble: fakeBle, protocol: fakeProtocol },
    '../../utils/link': fakeLink,
    '../../utils/busy': { isBusy: function () { return false; } },
  });
  const page = makePage(def);
  page.setData({ ready: true, loggedIn: true });
  const initialGet = fakeProtocol.configGet;
  await page.onSave();
  fakeProtocol.configGet = async () => { throw new Error('读取失败'); };
  await page.onQuery();
  await page.onSave();
  check('UART 未查询或查询失败禁止写入', !page.data.loaded && calls.set.length === 0);
  fakeProtocol.configGet = async () => ({ uart: { uart_baudrate: 9600 } });
  await page.onQuery();
  await page.onSave();
  check('UART 缺少帧参数不能沿用页面默认值', !page.data.loaded && calls.set.length === 0);
  fakeProtocol.configGet = initialGet;
  await page.onQuery();
  check('查询同时读取 uart 与 uart.runtime', page.data.rxGpio === 'GPIO18' && page.data.runtimeRows.length >= 6 &&
    page.data.runtimeRows.some(function (r) { return r.k === 'RX 序号' && r.v === '7'; }), page.data.runtimeRows);
  // 改波特率为 9600（第一个下拉项）
  page.setData({ baudIndex: 0 });
  await page.onSave();
  check('保存 UART 一次 v1 config.set（无 v0 降级）', calls.set.length === 1 && calls.set[0].uart_baudrate === 9600, calls.set);
  check('保存后等待重启并自动重连重登', calls.link === 1 && page.data.ready === true && page.data.loggedIn === true);
  check('重启后回读保存值与驱动实际并标记一致', page.data.saving === false &&
    /重启后回读 一致/.test(page.data.saveResult) && /驱动实际 9601 8N1/.test(page.data.saveResult) &&
    page.data.traceKind === 'ok', [page.data.saveResult, page.data.trace]);
  check('运行态显示更新为 9600 与驱动实际', page.data.runtimeRows.some(function (r) { return r.k === '保存参数' && /9600 8N1/.test(r.v); }) &&
    page.data.runtimeRows.some(function (r) { return r.k === '驱动实际参数' && /9601 8N1/.test(r.v) && /与保存一致/.test(r.v); }), page.data.runtimeRows);
  page.setData({ baudIndex: 1 });
  const querying = page.onQuery();
  await page.onSave();
  await querying;
  check('UART 查询与保存互斥', calls.set.length === 1 && page.data.loaded);
  page.setData({ isCustomBaud: true, customBaud: '9600.5' });
  await page.onSave();
  check('非整数波特率不会被截断写入', calls.set.length === 1);
  const choose19200 = () => page.setData({ isCustomBaud: false, baudIndex: 1 });
  const noReboot = { saved: true, applied: true, restart_required: false, effect: 'none' };
  fakeProtocol.configSet = async () => noReboot;
  choose19200();
  await page.onSave();
  check('无重启回读保存值不符禁止报成功', page.data.traceKind === 'err' && !page.data.loaded);
  await page.onQuery();
  fakeProtocol.configSet = async () => { cfg.uart.uart_baudrate = 19200; return noReboot; };
  choose19200();
  await page.onSave();
  check('无重启驱动仍为旧波特率时失败', page.data.traceKind === 'err' && !page.data.loaded &&
    /不一致/.test(page.data.trace));
  runtime.baudrate = 19200;
  runtime.active.baudrate = 19201;
  async function resetForm() {
    cfg.uart.uart_baudrate = 9600;
    await page.onQuery();
    choose19200();
  }
  await resetForm();
  await page.onSave();
  check('无重启保存值与驱动一致通过', page.data.traceKind === 'ok' && page.data.loaded && calls.link === 1);
  await resetForm();
  const initialRuntime = fakeProtocol.uartRuntime;
  fakeProtocol.uartRuntime = async () => { throw new Error('运行态不可用'); };
  await page.onSave();
  check('运行态读取异常不报成功', page.data.traceKind === 'err' && !page.data.loaded && !page.data.saving);
  fakeProtocol.uartRuntime = initialRuntime;
  await resetForm();
  fakeProtocol.configSet = async () => {
    cfg.uart.uart_baudrate = 19200;
    return { saved: true, applied: false, restart_required: true, effect: 'reboot' };
  };
  page._waitForDisconnect = async () => false;
  let forced = false;
  fakeBle.disconnect = async () => { forced = true; };
  await page.onSave();
  check('未观察到断链不强制重连，不宣称重启完成', !forced && calls.link === 1 && page.data.traceKind === 'err' &&
    /重启状态未确认/.test(page.data.trace) && !page.data.loaded);
  await resetForm();
  page._waitForDisconnect = async () => { fakeBle.connected = false; return true; };
  const linkPage = makePage(loadPage('pages/uartcfg/uartcfg.js', {
    '../../utils/session': { ble: fakeBle, protocol: fakeProtocol },
    '../../utils/link': { async ensureLink() { return { ok: false, stage: 'scan' }; } },
  }));
  linkPage._waitForDisconnect = page._waitForDisconnect;
  await linkPage.onQuery();
  linkPage.setData({ baudIndex: 1 });
  await linkPage.onSave();
  check('重连失败不宣称重启成功，释放保存状态', /重启状态未确认/.test(linkPage.data.trace) &&
    !linkPage.data.saving && !linkPage.data.loaded && !linkPage.data.ready);

}

async function testCleanup() {
  process.stdout.write('\n[7] v0 降级与过期入口清理\n');
  const netSrc = fs.readFileSync(path.join(ROOT, 'pages/netcfg/netcfg.js'), 'utf8');
  const mqttSrc = fs.readFileSync(path.join(ROOT, 'pages/mqttcfg/mqttcfg.js'), 'utf8');
  const consoleSrc = fs.readFileSync(path.join(ROOT, 'pages/console/console.js'), 'utf8');
  const uartWxml = fs.readFileSync(path.join(ROOT, 'pages/uartcfg/uartcfg.wxml'), 'utf8');
  check('netcfg 引入 ensureLink 且没有 v0 降级调用',
    netSrc.indexOf("require('../../utils/link')") >= 0 && netSrc.indexOf("method: 'config.set'") < 0);
  check('mqttcfg 没有 v0 降级调用', mqttSrc.indexOf("method: 'config.set'") < 0 && mqttSrc.indexOf('configSetNetwork') < 0 && mqttSrc.indexOf('sendRaw') < 0);
  check('console 不再包含静态 IP/v0 预置', consoleSrc.indexOf('method') < 0 && consoleSrc.indexOf('静态IP') < 0 && consoleSrc.indexOf('configSetNetwork') < 0);
  check('UART 页面不再宣称子系统重应用/不重启', uartWxml.indexOf('不整机重启') < 0 && uartWxml.indexOf('子系统重应用') < 0 && uartWxml.indexOf('重启生效') >= 0);
  check('协议层不再暴露 configSetNetwork', typeof Protocol.prototype.configSetNetwork === 'undefined');
  const app = JSON.parse(fs.readFileSync(path.join(ROOT, 'app.json'), 'utf8'));
  const entries = ['index', 'provision', 'console'];
  const route = name => 'pages/' + name + '/' + name;
  assert.deepStrictEqual(app.tabBar.list.map(t => t.pagePath), entries.map(route));
  assert.deepStrictEqual(app.pages.slice().sort(), entries.concat(
    ['netcfg', 'mqttcfg', 'blecfg', 'uartcfg', 'routes']).map(route).sort());
  check('三导航八页面注册完整', app.pages.every(page =>
    ['.js', '.wxml', '.json'].every(ext => fs.existsSync(path.join(ROOT, page + ext)))));
  const track = ['_verify/contract-selftest.js', '_verify/basic-selftest.js', '_verify/ble-session-selftest.js'];
  check('保留三份维护测试入口', track.every(function (f) { return fs.existsSync(path.join(ROOT, f)); }), track);
}

async function main() {
  await testContract();
  await testRoutesPure();
  await testUartRuntimePure();
  await testProtocol();
  await testRoutesPage();
  await testUartPage();
  await testCleanup();
  process.stdout.write('\nbasic-selftest: PASS (' + passed + ' checks)\n');
}

main().catch(function (err) {
  process.stderr.write((err && err.stack) || String(err));
  process.exitCode = 1;
});
