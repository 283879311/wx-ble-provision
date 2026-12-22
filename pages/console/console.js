const { ble, protocol } = require('../../utils/session');
const { describe } = require('../../utils/errors');
const { stamp } = require('../../utils/util');
const { withLoopback } = require('../../utils/loopback');
const { equals } = require('../../utils/bytes');

const PRESETS = [
  { label: 'device.info', text: '{"cmd":"device.info","args":{}}' },
  { label: 'network.status', text: '{"cmd":"network.status","args":{}}' },
  { label: 'io.get', text: '{"cmd":"io.get","args":{}}' },
  { label: 'io.set relay_on', text: '{"cmd":"io.set","args":{"relay_on":true}}' },
  { label: 'config.get(all)', text: '{"cmd":"config.get","args":{}}' },
  { label: 'config.get(network)', text: '{"cmd":"config.get","args":{"domains":["network"]}}' },
  { label: 'network.scan', text: '{"cmd":"network.scan","args":{}}' },
  { label: 'profile.list', text: '{"cmd":"network.profile.list","args":{}}' },
  { label: 'loopback on', text: '{"cmd":"data.loopback","args":{"enabled":true}}' },
  { label: 'loopback off', text: '{"cmd":"data.loopback","args":{"enabled":false}}' },
  { label: 'config.get(datapipe)', text: '{"cmd":"config.get","args":{"domains":["datapipe"]}}' },
  { label: 'uart.runtime', text: '{"cmd":"uart.runtime","args":{}}' },
];

Page({
  data: {
    connected: false,
    loggedIn: false,
    presets: PRESETS,
    input: PRESETS[0].text,
    sending: false,
    testing: false,
    logs: [],
    scrollTo: '',
    stats: { notifyCount: 0, notifyBytes: 0, fragments: '-', chunks: 0, objects: 0, dataFrames: 0 },
    dataSubscribed: false,
    dataResult: '',
    dataResultKind: '',
  },

  onLoad() {
    this._viewEpoch = 0;
    this._onData = (bytes) => this.collectData(bytes);
  },

  onShow() {
    protocol.onLog = (dir, text, extra) => this.logProtocol(dir, text, extra);
    // G1：会话被作废时给出可见提示（协议层日志已落 logProtocol）
    protocol.onSessionInvalidated = () => {
      this.setData({ loggedIn: false });
      wx.showToast({ title: '会话已失效，请重新登录', icon: 'none' });
    };
    ble.on('data', this._onData);
    this.setData({
      connected: ble.connected,
      loggedIn: protocol.loggedIn,
      dataSubscribed: ble.isSubscribed('DATA_TX'),
    });
    this.updateStats();
    this._statsTimer = setInterval(() => this.updateStats(), 1000);
  },

  onHide() {
    this._viewEpoch++;
    protocol.onLog = null;
    protocol.onSessionInvalidated = null;
    ble.off('data', this._onData);
    this.clearStatsTimer();
  },

  onUnload() {
    this._viewEpoch++;
    protocol.onLog = null;
    protocol.onSessionInvalidated = null;
    ble.off('data', this._onData);
    this.clearStatsTimer();
  },

  clearStatsTimer() {
    if (this._statsTimer) {
      clearInterval(this._statsTimer);
      this._statsTimer = null;
    }
  },

  /* ---------------- 日志 ---------------- */

  log(kind, text) {
    this._logSeq = (this._logSeq || 0) + 1;
    const logs = this.data.logs
      .concat([{ id: this._logSeq, kind: kind, t: stamp(), text: text }])
      .slice(-200);
    this.setData({ logs: logs, scrollTo: 'log-bottom' });
  },

  logProtocol(dir, text, extra) {
    const kind = dir === 'tx' ? 'tx' : extra && extra.error ? 'err' : 'rx';
    this.log(kind, (dir === 'tx' ? '→ ' : '← ') + (text.length > 500 ? text.slice(0, 500) + ' …' : text));
  },

  onClearLog() {
    this.setData({ logs: [] });
  },

  onCopyLog() {
    const text = this.data.logs
      .map(function (l) {
        return l.t + ' ' + l.text;
      })
      .join('\n');
    if (!text) {
      wx.showToast({ title: '暂无日志', icon: 'none' });
      return;
    }
    wx.setClipboardData({
      data: text,
      success: () => wx.showToast({ title: '已复制', icon: 'none' }),
    });
  },

  /* ---------------- 统计 ---------------- */

  updateStats() {
    const fs = ble.fragmentStats();
    this.setData({
      connected: ble.connected,
      loggedIn: protocol.loggedIn,
      dataSubscribed: ble.isSubscribed('DATA_TX'),
      stats: {
        notifyCount: ble.stats.notifyCount,
        notifyBytes: ble.stats.notifyBytes,
        fragments: fs.count ? fs.min + '~' + fs.max + '（均 ' + fs.avg + '）' : '-',
        chunks: ble.stats.chunksWritten,
        objects: ble.stats.objects,
        dataFrames: ble.stats.dataFrames,
      },
    });
  },

  /* ---------------- 原始命令 ---------------- */

  onInput(e) {
    this.setData({ input: e.detail.value });
  },

  onPickPreset(e) {
    const index = e.currentTarget.dataset.index;
    const preset = PRESETS[index];
    if (!preset) return;
    this.setData({ input: preset.text });
  },

  async onSend() {
    if (this.data.sending || this.data.testing) return;
    if (!ble.connected) {
      wx.showToast({ title: '蓝牙未连接', icon: 'none' });
      return;
    }
    this.setData({ sending: true });
    try {
      const data = await protocol.sendRaw(this.data.input);
      this.log('sys', '✔ 返回 ' + JSON.stringify(data).slice(0, 500));
    } catch (err) {
      const d = describe(err);
      this.log('err', '✘ [' + d.code + '] ' + d.text);
    } finally {
      this.setData({ sending: false });
      this.updateStats();
    }
  },

  async onRelogin() {
    if (this.data.testing) return;
    try {
      await protocol.relogin();
      this.log('sys', '重新登录成功');
      this.setData({ loggedIn: true });
    } catch (err) {
      const d = describe(err);
      this.log('err', '重新登录失败 [' + d.code + '] ' + d.text);
      wx.showToast({ title: '请到「设备」页登录', icon: 'none' });
    }
  },

  /* ---------------- DATA 通道 ---------------- */

  async ensureDataSubscribed() {
    if (ble.isSubscribed('DATA_TX')) return true;
    await ble.subscribe('DATA_TX');
    this.log('sys', '已订阅 DATA TX(0003)');
    this.setData({ dataSubscribed: true });
    return true;
  },

  collectData(bytes) {
    if (!this._dataExpect) return;
    const merged = new Uint8Array((this._dataGot ? this._dataGot.length : 0) + bytes.length);
    if (this._dataGot) merged.set(this._dataGot, 0);
    merged.set(bytes, this._dataGot ? this._dataGot.length : 0);
    this._dataGot = merged;
  },

  async onLoopback(e) {
    if (this.data.testing || this.data.sending) return;
    this.setData({ sending: true });
    const enabled = e.currentTarget.dataset.enabled === true || e.currentTarget.dataset.enabled === 'true';
    try {
      const data = await protocol.dataLoopback(enabled);
      this.log('sys', 'data.loopback=' + enabled + ' → ' + JSON.stringify(data));
    } catch (err) {
      const d = describe(err);
      this.log('err', 'data.loopback 失败 [' + d.code + '] ' + d.text);
    } finally {
      this.setData({ sending: false });
    }
  },

  /**
   * DATA 回环测试：写入 N 字节，等 DATA TX 回来，逐字节比较。
   * 注意：DATA 无帧头/序号/ACK，失败是已知边界，不代表协议异常。
   */
  async onDataTest(e) {
    if (this.data.testing || this.data.sending) return;
    if (!ble.connected || !protocol.loggedIn) {
      wx.showToast({ title: '请先连接并登录', icon: 'none' });
      return;
    }
    const epoch = this._viewEpoch;
    const session = ble.sessionId;
    const cancelled = () => epoch !== this._viewEpoch;
    const size = Number(e.currentTarget.dataset.size) || 20;
    this.setData({ testing: true, dataResult: '进行中…', dataResultKind: '' });
    try {
      await this.ensureDataSubscribed();
      if (cancelled() || ble.sessionId !== session) throw new Error('页面或连接已变化，测试中止');
      const { result, original } = await withLoopback(ble, protocol, async check => {
        const payload = new Uint8Array(size);
        for (let i = 0; i < size; i++) payload[i] = (i * 7 + 13) & 0xff;
        this._dataExpect = payload;
        this._dataGot = new Uint8Array(0);
        try {
          const started = Date.now();
          await ble.write('DATA_RX', payload);
          check();
          const arrived = await this.waitData(size, 3000, check);
          if (!arrived) throw new Error('回环超时，收到 ' + this._dataGot.length + '/' + size + ' B');
          if (!equals(payload, this._dataGot)) throw new Error('回环长度或内容不一致');
          return Date.now() - started;
        } finally {
          this._dataExpect = null;
          this._dataGot = null;
        }
      }, cancelled);
      const text = 'PASS · ' + size + ' B · ' + result + ' ms · 已核对原回环状态为' + (original ? '开' : '关');
      this.setData({ dataResult: text, dataResultKind: 'ok' });
      this.log('sys', text);
    } catch (err) {
      const text = '回环测试未通过：' + describe(err).text;
      this.setData({ dataResult: text, dataResultKind: 'err' });
      this.log('err', text);
    } finally {
      this.setData({ testing: false });
      this.updateStats();
    }
  },

  waitData(size, timeoutMs, check) {
    const self = this;
    return new Promise(function (resolve, reject) {
      const started = Date.now();
      const tick = function () {
        try { check(); } catch (err) { reject(err); return; }
        if (self._dataGot && self._dataGot.length >= size) {
          resolve(true);
          return;
        }
        if (Date.now() - started > timeoutMs) {
          resolve(false);
          return;
        }
        setTimeout(tick, 40);
      };
      tick();
    });
  },
});
