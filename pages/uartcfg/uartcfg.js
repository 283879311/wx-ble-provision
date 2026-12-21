const { ble, protocol } = require('../../utils/session');
const { describe } = require('../../utils/errors');
const { stamp } = require('../../utils/util');
const busy = require('../../utils/busy');
const { ensureLink } = require('../../utils/link');
const { PARITY, parityIndex, parityValue, frameText, baudNear, buildRuntimeRows } = require('../../utils/uart_runtime');

/**
 * UART 配置（配置中心 · 独立页）
 *
 * 固件能力（config_apply.c / cmd.c 核实）：
 * - 读 config.get(['uart'])：uart_baudrate / uart_data_bits / uart_stop_bits /
 *   uart_parity_mode（**字符串** none|even|odd）/ uart_rx_gpio / uart_tx_gpio
 * - 写 config.set(uart 域)：uart_baudrate(1..4000000) / uart_data_bits(5..8) /
 *   uart_stop_bits(1..2) / uart_parity_mode（数值 0|2|3）
 *   生效方式 = 保存后设备延迟重启；重连后回读 config.get(['uart']) 与 uart.runtime.active
 * - 读 uart.runtime：保存参数、驱动实际参数、RX/TX 序号及最近发送信息
 * - RX/TX 引脚由固件固定，不可配置，只做展示
 *
 * 注意读写不对称：parity 读出来是字符串、写进去必须是数字，这里统一在
 * PARITY 表里做双向映射，避免把 "even" 当数字发下去被固件判非法。
 *
 * 收发窗口走 BLE DATA 通道（裸字节，无 ACK/重传）：能否到达串口取决于设备
 * 数据面路由 data_route_uart1 / data_route_ble，固件默认 UART1↔BLE↔MQTT。
 */

const BAUDS = [9600, 19200, 38400, 57600, 74880, 115200, 230400, 460800, 921600];
const DATA_BITS = [5, 6, 7, 8];
const STOP_BITS = [1, 2];
const FMT_KEY = 'uart_console_fmt_v1';
const RX_CAP = 2048; // 接收缓冲上限（字节）；控制台只做人工观察，不做长期留档

/** UTF-8 解码（小程序环境没有可靠的 TextDecoder，自己实现，非法字节用 · 代替） */
function utf8Decode(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length;) {
    const b = bytes[i];
    if (b < 0x80) {
      out += String.fromCharCode(b);
      i += 1;
    } else if (b >= 0xc0 && b < 0xe0 && i + 1 < bytes.length) {
      out += String.fromCharCode(((b & 0x1f) << 6) | (bytes[i + 1] & 0x3f));
      i += 2;
    } else if (b >= 0xe0 && b < 0xf0 && i + 2 < bytes.length) {
      out += String.fromCharCode(((b & 0x0f) << 12) | ((bytes[i + 1] & 0x3f) << 6) | (bytes[i + 2] & 0x3f));
      i += 3;
    } else if (b >= 0xf0 && i + 3 < bytes.length) {
      const cp = ((b & 0x07) << 18) | ((bytes[i + 1] & 0x3f) << 12) |
        ((bytes[i + 2] & 0x3f) << 6) | (bytes[i + 3] & 0x3f);
      out += String.fromCodePoint(cp);
      i += 4;
    } else {
      out += '·';
      i += 1;
    }
  }
  return out;
}

function utf8Encode(str) {
  const out = [];
  for (const ch of str) {
    const cp = ch.codePointAt(0);
    if (cp < 0x80) {
      out.push(cp);
    } else if (cp < 0x800) {
      out.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    } else if (cp < 0x10000) {
      out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    } else {
      out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f),
        0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    }
  }
  return out;
}

/** hex 渲染：每行 32 字节，便于人工对帧 */
function hexDump(bytes) {
  const lines = [];
  for (let i = 0; i < bytes.length; i += 32) {
    const chunk = [];
    for (let j = i; j < Math.min(i + 32, bytes.length); j++) {
      chunk.push(('0' + bytes[j].toString(16)).slice(-2).toUpperCase());
    }
    lines.push(chunk.join(' '));
  }
  return lines.join('\n');
}

/** 文本渲染：原样输出，行尾统一（保留设备侧换行） */
function plainDump(bytes) {
  return utf8Decode(bytes);
}

function dump(bytes, fmt) {
  return fmt === 'hex' ? hexDump(bytes) : plainDump(bytes);
}

/** 解析待发送数据：hex 模式忽略空白并按字节配对 */
function parseTx(text, fmt) {
  if (fmt === 'hex') {
    const clean = (text || '').replace(/\s+/g, '');
    if (clean.length === 0) return { bytes: [] };
    if (!/^[0-9a-fA-F]+$/.test(clean)) return { error: 'hex 模式只能输入 0-9/A-F 和空格' };
    if (clean.length % 2 !== 0) return { error: 'hex 位数必须是偶数（两个字符一个字节）' };
    const bytes = [];
    for (let i = 0; i < clean.length; i += 2) bytes.push(parseInt(clean.slice(i, i + 2), 16));
    return { bytes: bytes };
  }
  return { bytes: utf8Encode(text || '') };
}

Page({
  data: {
    ready: false,
    loggedIn: false,
    querying: false,
    saving: false,

    /* 探测结果（引脚由固件固定，只读） */
    rxGpio: '-',
    txGpio: '-',

    /* 串口参数表单 */
    baudLabels: BAUDS.map(String).concat(['自定义…']),
    baudIndex: 5, // 默认 115200，与固件默认值一致
    customBaud: '',
    isCustomBaud: false,
    dataBitsLabels: DATA_BITS.map(String),
    dataBitsIndex: 3,
    stopBitsLabels: STOP_BITS.map(String),
    stopBitsIndex: 0,
    parityLabels: PARITY.map(function (p) { return p.label; }),
    parityIndex: 0,

    /* 收发窗口 */
    fmtLabels: ['Plain（文本）', 'Hex（十六进制）'],
    rxFormat: 'plain',
    txFormat: 'plain',
    rxFmtIndex: 0,
    txFmtIndex: 0,
    rxText: '',
    rxBytes: 0,
    rxFrames: 0,
    rxScrollTo: '',
    txData: '',
    sending: false,

    saveResult: '',
    runtimeRows: [],
    runtimeRefreshing: false,
    runtimeState: '运行态尚未读取',
    runtimeKind: '',
    trace: '等待加载 UART 配置…',
    traceKind: '',

    logs: [],
    scrollTo: '',
  },

  onLoad() {
    let fmt = {};
    try {
      const raw = wx.getStorageSync(FMT_KEY);
      if (raw && typeof raw === 'object') fmt = raw;
    } catch (e) { /* 读不到就用默认 */ }
    const rxFormat = fmt.rx === 'hex' ? 'hex' : 'plain';
    const txFormat = fmt.tx === 'hex' ? 'hex' : 'plain';
    this.setData({
      rxFormat: rxFormat,
      txFormat: txFormat,
      rxFmtIndex: rxFormat === 'hex' ? 1 : 0,
      txFmtIndex: txFormat === 'hex' ? 1 : 0,
    });
    this._rxBuf = [];
    this._onData = (bytes) => this.appendRx(bytes);
  },

  onShow() {
    const ready = !!ble.connected;
    const loggedIn = ready && protocol.loggedIn;
    this.setData({ ready: ready, loggedIn: loggedIn });
    if (!ready) return;
    ble.on('data', this._onData);
    this.ensureDataSubscribed();
    if (loggedIn && !this._loaded && !this.data.querying) {
      this.onQuery();
    }
  },

  onHide() {
    ble.off('data', this._onData);
  },

  onUnload() {
    ble.off('data', this._onData);
  },

  /* ---------------- 日志 ---------------- */

  log(kind, text) {
    this._logSeq = (this._logSeq || 0) + 1;
    const logs = this.data.logs
      .concat([{ id: this._logSeq, kind: kind, t: stamp(), text: text }])
      .slice(-60);
    this.setData({ logs: logs, scrollTo: 'log-bottom' });
  },

  /* 复制日志：每行「时间  文本」，方便贴给硬件侧/存档 */
  onCopyLog() {
    const logs = this.data.logs || [];
    if (logs.length === 0) {
      wx.showToast({ title: '暂无日志可复制', icon: 'none' });
      return;
    }
    const text = logs.map(function (l) { return l.t + '  ' + l.text; }).join('\n');
    wx.setClipboardData({
      data: text,
      success: () => wx.showToast({ title: '已复制 ' + logs.length + ' 行', icon: 'none' }),
    });
  },

  onClearLog() {
    this.setData({ logs: [] });
  },

  goDevice() {
    wx.switchTab({ url: '/pages/index/index' });
  },

  /* ---------------- UART 配置：查询 ---------------- */

  async _fetchUartState() {
    const cfg = await protocol.configGet(['uart']);
    const u = (cfg && cfg.uart) || null;
    let rt = null;
    let rtErr = null;
    try {
      rt = await protocol.uartRuntime();
    } catch (e) {
      rtErr = describe(e);
    }
    return { u: u, rt: rt, rtErr: rtErr };
  },

  _applyUartConfig(u) {
    if (!u || u.uart_baudrate === undefined) return false;
    const baud = Number(u.uart_baudrate) || 0;
    const bits = Number(u.uart_data_bits) || 8;
    const stop = Number(u.uart_stop_bits) || 1;
    const pIdx = parityIndex(u.uart_parity_mode);
    const inList = BAUDS.indexOf(baud);
    const isCustom = inList < 0;
    this.setData({
      rxGpio: 'GPIO' + (u.uart_rx_gpio !== undefined ? u.uart_rx_gpio : '-'),
      txGpio: 'GPIO' + (u.uart_tx_gpio !== undefined ? u.uart_tx_gpio : '-'),
      baudIndex: isCustom ? BAUDS.length : inList,
      customBaud: isCustom ? String(baud) : '',
      isCustomBaud: isCustom,
      dataBitsIndex: Math.max(0, DATA_BITS.indexOf(bits)),
      stopBitsIndex: Math.max(0, STOP_BITS.indexOf(stop)),
      parityIndex: pIdx,
    });
    this._baseline = { baud: baud, dataBits: bits, stopBits: stop, parity: pIdx };
    this._loaded = true;
    return true;
  },

  _applyRuntime(rt, rtErr, u) {
    this._runtime = rt || null;
    this.setData({
      runtimeRows: buildRuntimeRows(u, rt, rtErr),
      runtimeState: rtErr ? '运行态读取失败：' + rtErr.text : (rt ? '已读取设备运行态' : '运行态尚未读取'),
      runtimeKind: rtErr ? 'err' : (rt ? 'ok' : ''),
    });
  },

  async onQuery() {
    if (this.data.querying || this.data.saving || busy.isBusy()) return;
    this.setData({ querying: true, saveResult: '' });
    try {
      const state = await this._fetchUartState();
      const u = state.u;
      if (!u || u.uart_baudrate === undefined) {
        this.setData({ querying: false, trace: '设备未返回 uart 域（固件版本过旧）', traceKind: 'err' });
        this.log('err', 'config.get(uart) 返回中没有 uart 域');
        return;
      }
      this._applyUartConfig(u);
      this._applyRuntime(state.rt, state.rtErr, u);
      this.setData({
        querying: false,
        trace: '已加载设备当前 UART 保存参数' + (state.rtErr ? '；运行态读取失败' : '与运行态'),
        traceKind: state.rtErr ? 'err' : 'ok',
      });
      this.log('sys', 'config.get(uart)：baud=' + u.uart_baudrate + ' data=' + u.uart_data_bits +
        ' stop=' + u.uart_stop_bits + ' parity=' + PARITY[parityIndex(u.uart_parity_mode)].text +
        ' rx=GPIO' + u.uart_rx_gpio + ' tx=GPIO' + u.uart_tx_gpio);
      if (state.rtErr) {
        this.log('err', 'uart.runtime 失败 [' + state.rtErr.code + '] ' + state.rtErr.text);
      } else {
        const rt = state.rt || {};
        const active = rt.active || {};
        this.log('sys', 'uart.runtime：saved=' + (rt.baudrate !== undefined ? rt.baudrate : '-') + ' ' + (rt.frame || '-') +
          ' active=' + (active.baudrate !== undefined ? active.baudrate + ' ' + (active.frame || '-') : 'null') +
          ' rx_seq=' + (rt.rx_sequence !== undefined ? rt.rx_sequence : '-') +
          ' tx_seq=' + (rt.tx_sequence !== undefined ? rt.tx_sequence : '-'));
      }
    } catch (err) {
      const d = describe(err);
      this.setData({ querying: false, trace: '查询失败：' + d.text, traceKind: 'err' });
      this.log('err', 'config.get(uart) 失败 [' + d.code + '] ' + d.text);
      wx.showToast({ title: d.text, icon: 'none' });
    }
  },

  async onRefreshRuntime() {
    if (this.data.runtimeRefreshing || this.data.querying || this.data.saving || busy.isBusy()) return;
    if (!this.data.ready || !this.data.loggedIn) return;
    this.setData({ runtimeRefreshing: true });
    try {
      const rt = await protocol.uartRuntime();
      const saved = this._baseline ? {
        uart_baudrate: this._baseline.baud,
        uart_data_bits: this._baseline.dataBits,
        uart_stop_bits: this._baseline.stopBits,
        uart_parity_mode: PARITY[this._baseline.parity].text,
      } : null;
      this._applyRuntime(rt, null, saved);
      this.setData({ runtimeRefreshing: false, runtimeState: '已刷新设备运行态', runtimeKind: 'ok' });
      this.log('sys', 'uart.runtime 刷新：rx_seq=' + (rt.rx_sequence !== undefined ? rt.rx_sequence : '-') +
        ' tx_seq=' + (rt.tx_sequence !== undefined ? rt.tx_sequence : '-'));
    } catch (err) {
      const d = describe(err);
      this.setData({
        runtimeRefreshing: false,
        runtimeRows: buildRuntimeRows(null, null, d),
        runtimeState: '运行态读取失败：' + d.text,
        runtimeKind: 'err',
      });
      this.log('err', 'uart.runtime 失败 [' + d.code + '] ' + d.text);
      wx.showToast({ title: d.text, icon: 'none' });
    }
  },

  /* ---------------- 表单交互 ---------------- */

  onBaudChange(e) {
    const idx = Number(e.detail.value) || 0;
    const custom = idx >= BAUDS.length;
    this.setData({ baudIndex: idx, isCustomBaud: custom });
  },
  onCustomBaudInput(e) {
    this.setData({ customBaud: e.detail.value });
  },
  onDataBitsChange(e) {
    this.setData({ dataBitsIndex: Number(e.detail.value) || 0 });
  },
  onStopBitsChange(e) {
    this.setData({ stopBitsIndex: Number(e.detail.value) || 0 });
  },
  onParityChange(e) {
    this.setData({ parityIndex: Number(e.detail.value) || 0 });
  },

  /** 当前表单值 → 规范化数值（自定义波特率走输入框） */
  formValues() {
    const f = this.data;
    let baud = BAUDS[f.baudIndex];
    if (f.isCustomBaud) {
      baud = parseInt(f.customBaud, 10);
    }
    return {
      baud: baud,
      dataBits: DATA_BITS[f.dataBitsIndex],
      stopBits: STOP_BITS[f.stopBitsIndex],
      parity: f.parityIndex,
    };
  },

  /* ---------------- UART 配置：保存 ---------------- */

  async _waitForDisconnect(timeoutMs) {
    const started = Date.now();
    while (ble.connected && Date.now() - started < timeoutMs) {
      await new Promise((r) => setTimeout(r, 500));
    }
    return !ble.connected;
  },

  async _relinkOnce(reason, target) {
    this.log('sys', reason + '，尝试自动重连…');
    try {
      if (ble.connected) await ble.disconnect();
    } catch (e) { /* 已断则忽略 */ }
    const cred = protocol.credentials || {};
    const t = target || ble.lastTarget() || { deviceId: ble.deviceId, name: ble.deviceName };
    const r = await ensureLink(ble, protocol, {
      target: { deviceId: t.deviceId || ble.deviceId, name: t.name || ble.deviceName },
      username: cred.username,
      password: cred.password,
    });
    if (r.ok && r.loggedIn) {
      this.log('sys', '自动重连成功并重新登录（' + r.ms + 'ms）');
      this.setData({ ready: true, loggedIn: true });
      return true;
    }
    this.log('err', '自动重连失败（stage=' + r.stage + '）：' + (r.error || r.code || '未知原因'));
    return false;
  },

  async _waitRebootAndVerify(v, resp, target) {
    this.setData({ trace: '配置已保存，设备重启生效中，等待断开与重连…', traceKind: '' });
    this.log('sys', 'config.set(uart) 已受理（restart_required=true），等待设备重启…');
    const down = await this._waitForDisconnect(15000);
    if (!down) this.log('sys', '15s 内未观察到 BLE 断链事件，继续尝试重连与回读');
    const rl = await this._relinkOnce('设备重启后', target);
    if (!rl) {
      this.setData({
        saving: false,
        trace: '设备已重启但自动重连未成功；配置大概率已写入，请手动重连后点「查询」核对',
        traceKind: 'err',
        saveResult: 'saved=' + (resp && resp.saved ? 'true' : 'false') +
          ' · restart_required=' + (resp && resp.restart_required ? 'true' : 'false'),
      });
      return;
    }
    try {
      const state = await this._fetchUartState();
      const u = state.u;
      if (!u || u.uart_baudrate === undefined) throw new Error('重启后 config.get 未返回 uart 域');
      this._applyUartConfig(u);
      this._applyRuntime(state.rt, state.rtErr, u);
      const savedOk = Number(u.uart_baudrate) === v.baud &&
        Number(u.uart_data_bits) === v.dataBits &&
        Number(u.uart_stop_bits) === v.stopBits &&
        parityIndex(u.uart_parity_mode) === v.parity;
      const rt = state.rt;
      const active = rt && rt.active;
      const frameOk = !!(rt && rt.runtime_available && rt.driver_installed && active &&
        Number(active.data_bits) === v.dataBits && Number(active.stop_bits) === v.stopBits &&
        Number(active.parity) === PARITY[v.parity].value);
      const baudOk = !!(active && baudNear(Number(active.baudrate), v.baud));
      const activeOk = frameOk && baudOk;
      const line = 'saved=' + (resp && resp.saved ? 'true' : 'false') +
        ' · applied=' + (resp && resp.applied ? 'true' : 'false') +
        ' · restart_required=' + (resp && resp.restart_required ? 'true' : 'false') +
        ' · changed=[' + ((resp && resp.changed && resp.changed.join('、')) || Object.keys(v.patch || {}).join('、') || '无') + ']' +
        ' · 重启后回读 ' + (savedOk ? '一致' : '不一致') +
        ' · 驱动实际 ' + (active ? frameText(active) : '不可用') +
        (activeOk ? '（一致）' : (rt && rt.runtime_available && active ? '（需检查）' : ''));
      this.setData({
        saving: false,
        saveResult: line,
        trace: savedOk && activeOk
          ? '重启后回读成功：配置已保存，驱动实际参数与保存值一致'
          : '重启后回读完成，但' + (!savedOk ? '保存值不一致' : '驱动实际参数未确认一致') + '，请检查运行态',
        traceKind: savedOk && activeOk ? 'ok' : 'err',
      });
      this.log('sys', '重启后回读：config.get uart=' + frameText({
        baudrate: u.uart_baudrate,
        data_bits: u.uart_data_bits,
        stop_bits: u.uart_stop_bits,
        parity: parityValue(u.uart_parity_mode),
      }) + '；uart.runtime active=' + (active ? frameText(active) : 'null'));
    } catch (err) {
      const d = describe(err);
      this.setData({
        saving: false,
        trace: '重启后回读失败：' + d.text + '；请点「查询」重试',
        traceKind: 'err',
        saveResult: 'saved=' + (resp && resp.saved ? 'true' : 'false') +
          ' · restart_required=' + (resp && resp.restart_required ? 'true' : 'false'),
      });
      this.log('err', '重启后回读失败 [' + d.code + '] ' + d.text);
    }
  },

  async onSave() {
    if (this.data.saving || busy.isBusy()) return;
    const v = this.formValues();
    if (!(v.baud >= 1 && v.baud <= 4000000)) {
      wx.showToast({ title: '波特率必须是 1–4000000', icon: 'none' });
      this.setData({ trace: '波特率必须是 1–4000000', traceKind: 'err' });
      return;
    }
    const baseline = this._baseline || null;
    const patch = {};
    if (!baseline || v.baud !== baseline.baud) patch.uart_baudrate = v.baud;
    if (!baseline || v.dataBits !== baseline.dataBits) patch.uart_data_bits = v.dataBits;
    if (!baseline || v.stopBits !== baseline.stopBits) patch.uart_stop_bits = v.stopBits;
    /* 固件写侧兼容数字枚举 0/2/3；读侧仍按字符串显示 */
    if (!baseline || v.parity !== baseline.parity) patch.uart_parity_mode = PARITY[v.parity].value;
    if (Object.keys(patch).length === 0) {
      wx.showToast({ title: '没有要保存的修改', icon: 'none' });
      return;
    }

    const target = { deviceId: ble.deviceId, name: ble.deviceName };
    this.setData({ saving: true, saveResult: '' });
    this.log('sys', 'config.set(uart)：' + Object.keys(patch).join('、'));
    try {
      const resp = await protocol.configSet(patch);
      const changed = resp && resp.changed ? resp.changed.join('、') : '';
      if (resp && (resp.restart_required === true || resp.effect === 'reboot')) {
        await this._waitRebootAndVerify(Object.assign({ patch: patch }, v), resp, target);
        return;
      }
      if (!resp || resp.saved === false) throw new Error('设备未确认保存成功');
      const state = await this._fetchUartState();
      if (!state.u || state.u.uart_baudrate === undefined) throw new Error('回读未返回 uart 域');
      this._applyUartConfig(state.u);
      this._applyRuntime(state.rt, state.rtErr, state.u);
      const line = 'saved=' + (resp && resp.saved ? 'true' : 'false') +
        ' · applied=' + (resp && resp.applied ? 'true' : 'false') +
        ' · restart_required=' + (resp && resp.restart_required ? 'true' : 'false') +
        ' · changed=[' + (changed || '无') + ']';
      this.setData({ saving: false, saveResult: line, trace: '配置已保存并回读', traceKind: 'ok' });
      this.log('sys', 'config.set(uart) 完成并回读：' + line);
    } catch (err) {
      const d = describe(err);
      this.setData({ saving: false, trace: '保存失败：' + d.text, traceKind: 'err' });
      this.log('err', 'config.set(uart) 失败 [' + d.code + '] ' + d.text + (d.hint ? ' · ' + d.hint : ''));
      wx.showModal({ title: 'UART 配置失败', content: d.text + (d.hint ? '\n\n' + d.hint : ''), showCancel: false });
    }
  },

  /* ---------------- 收发窗口（BLE DATA 通道） ---------------- */

  async ensureDataSubscribed() {
    if (!ble.connected || !ble.hasChar('DATA_TX')) return;
    if (ble.isSubscribed('DATA_TX')) return;
    try {
      await ble.subscribe('DATA_TX');
    } catch (e) {
      this.log('err', 'DATA_TX 订阅失败：' + (e && e.message ? e.message : e));
    }
  },

  /** DATA 通道收到字节：缓冲并渲染（只做人工观察，超上限丢最旧） */
  appendRx(bytes) {
    if (!bytes || !bytes.length) return;
    const buf = this._rxBuf || (this._rxBuf = []);
    for (let i = 0; i < bytes.length; i++) buf.push(bytes[i]);
    if (buf.length > RX_CAP) buf.splice(0, buf.length - RX_CAP);
    const text = dump(buf, this.data.rxFormat);
    this.setData({
      rxText: text,
      rxBytes: buf.length,
      rxFrames: this.data.rxFrames + 1,
      rxScrollTo: 'rx-bottom',
    });
  },

  onClearRx() {
    this._rxBuf = [];
    this.setData({ rxText: '', rxBytes: 0, rxFrames: 0 });
  },

  /** 接收显示格式：本地偏好，存 storage（设备侧无此配置） */
  onRxFmtChange(e) {
    const idx = Number(e.detail.value) || 0;
    const fmt = idx === 1 ? 'hex' : 'plain';
    this.setData({ rxFmtIndex: idx, rxFormat: fmt, rxText: dump(this._rxBuf || [], fmt) });
    this.saveFmt();
  },

  onTxFmtChange(e) {
    const idx = Number(e.detail.value) || 0;
    this.setData({ txFmtIndex: idx, txFormat: idx === 1 ? 'hex' : 'plain' });
    this.saveFmt();
  },

  saveFmt() {
    try {
      wx.setStorageSync(FMT_KEY, { rx: this.data.rxFormat, tx: this.data.txFormat });
    } catch (e) { /* 存不下不影响功能 */ }
  },

  onTxInput(e) {
    this.setData({ txData: e.detail.value });
  },

  async onSend() {
    if (this.data.sending) return;
    if (!ble.connected) {
      wx.showToast({ title: '蓝牙未连接', icon: 'none' });
      return;
    }
    if (!ble.hasChar('DATA_RX')) {
      wx.showToast({ title: '当前链路没有 DATA 写特征', icon: 'none' });
      return;
    }
    const parsed = parseTx(this.data.txData, this.data.txFormat);
    if (parsed.error) {
      wx.showToast({ title: parsed.error, icon: 'none' });
      return;
    }
    if (!parsed.bytes.length) {
      wx.showToast({ title: '没有要发送的数据', icon: 'none' });
      return;
    }
    this.setData({ sending: true });
    try {
      await this.ensureDataSubscribed();
      await ble.write('DATA_RX', new Uint8Array(parsed.bytes));
      this.log('tx', '发送 ' + parsed.bytes.length + 'B（' + (this.data.txFormat === 'hex' ? 'hex' : 'plain') + '）：' +
        preview(parsed.bytes, this.data.txFormat));
    } catch (err) {
      const d = describe(err);
      this.log('err', '发送失败 [' + d.code + '] ' + d.text);
      wx.showToast({ title: d.text, icon: 'none' });
    } finally {
      this.setData({ sending: false });
    }
  },
});

/** 日志里的发送预览：只留前 24 字节，避免长报文刷屏 */
function preview(bytes, fmt) {
  const head = bytes.slice(0, 24);
  const body = fmt === 'hex'
    ? head.map(function (b) { return ('0' + b.toString(16)).slice(-2).toUpperCase(); }).join(' ')
    : utf8Decode(head);
  return body + (bytes.length > 24 ? ' …' : '');
}
