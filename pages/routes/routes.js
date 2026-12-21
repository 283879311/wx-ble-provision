const { ble, protocol } = require('../../utils/session');
const { describe } = require('../../utils/errors');
const { stamp } = require('../../utils/util');
const busy = require('../../utils/busy');
const dr = require('../../utils/data_routes');

Page({
  data: {
    ready: false,
    loggedIn: false,
    loading: false,
    saving: false,
    loaded: false,
    rows: dr.emptyRows(),
    savedText: '-',
    effectiveText: '-',
    loopback: false,
    mqttExclusive: false,
    mismatch: false,
    trace: '等待读取路由配置…',
    traceKind: '',
    saveResult: '',
    logs: [],
    scrollTo: '',
  },

  onShow() {
    const ready = !!ble.connected;
    const loggedIn = ready && protocol.loggedIn;
    this.setData({ ready: ready, loggedIn: loggedIn });
    if (ready && loggedIn && !this._loaded && !this.data.loading) this.onQuery();
  },

  log(kind, text) {
    this._logSeq = (this._logSeq || 0) + 1;
    const logs = this.data.logs
      .concat([{ id: this._logSeq, kind: kind, t: stamp(), text: text }])
      .slice(-60);
    this.setData({ logs: logs, scrollTo: 'log-bottom' });
  },

  goDevice() {
    wx.switchTab({ url: '/pages/index/index' });
  },

  _applyDatapipe(dp) {
    if (!dp || !dp.saved || !dp.effective) throw new Error('config.get 返回缺少 datapipe 域');
    const saved = dr.normalizeMasks(dp.saved);
    const effective = dr.normalizeMasks(dp.effective);
    this._baseline = saved;
    this._loaded = true;
    this.setData({
      loaded: true,
      rows: dr.rowsFromMasks(saved),
      savedText: dr.formatMasks(saved),
      effectiveText: dr.formatMasks(effective),
      loopback: !!dp.loopback,
      mqttExclusive: !!dp.mqtt_exclusive,
      mismatch: dr.formatMasks(saved) !== dr.formatMasks(effective),
    });
    return { saved: saved, effective: effective, raw: dp };
  },

  async onQuery() {
    if (this.data.loading || this.data.saving || busy.isBusy()) return;
    this.setData({ loading: true, saveResult: '' });
    try {
      const cfg = await protocol.configGet(['datapipe']);
      const dp = cfg && cfg.datapipe;
      this._applyDatapipe(dp);
      this.setData({
        loading: false,
        trace: '已读取设备当前路由配置' + (dp.loopback ? '（回环开启，生效位图按回环运行）' : ''),
        traceKind: 'ok',
      });
      this.log('sys', 'config.get(datapipe)：saved=' + dr.formatMasks(dp.saved) +
        ' effective=' + dr.formatMasks(dp.effective) + ' loopback=' + !!dp.loopback +
        ' mqtt_exclusive=' + !!dp.mqtt_exclusive);
    } catch (err) {
      const d = describe(err);
      this.setData({ loading: false, trace: '查询失败：' + d.text, traceKind: 'err' });
      this.log('err', 'config.get(datapipe) 失败 [' + d.code + '] ' + d.text);
      wx.showToast({ title: d.text, icon: 'none' });
    }
  },

  onToggle(e) {
    if (this.data.saving || this.data.loading || !this._baseline) return;
    const source = e.currentTarget.dataset.source;
    const dest = e.currentTarget.dataset.dest;
    const on = !!e.detail.value;
    this.setData({ rows: dr.toggle(this.data.rows, source, dest, on), saveResult: '' });
    this.log('sys', dr.summarizeLabel(source, dest) + ' 开关 → ' + (on ? '开' : '关'));
  },

  onClearLog() {
    this.setData({ logs: [] });
  },

  async onSave() {
    if (this.data.saving || this.data.loading || busy.isBusy()) return;
    if (!this._baseline) {
      wx.showToast({ title: '请先读取当前路由配置', icon: 'none' });
      return;
    }
    const built = dr.buildPatch(this._baseline, this.data.rows);
    if (!built.changedFields.length) {
      wx.showToast({ title: '没有要保存的修改', icon: 'none' });
      return;
    }
    this.setData({ saving: true, saveResult: '' });
    this.log('sys', 'config.set(datapipe)：' + built.changedFields.join('、'));
    try {
      const resp = await protocol.configSet(built.patch);
      if (!resp || resp.saved === false) throw new Error('设备未确认保存成功');
      const cfg = await protocol.configGet(['datapipe']);
      const loaded = this._applyDatapipe(cfg && cfg.datapipe);
      for (const key of ['uart1', 'ble', 'mqtt']) {
        if (loaded.saved[key] !== built.expected[key]) {
          throw new Error('回读不一致：' + key + ' 保存值 ' + loaded.saved[key] + '，期望 ' + built.expected[key]);
        }
      }
      const changed = resp && resp.changed ? resp.changed.join('、') : built.changedFields.join('、');
      const line = 'saved=' + (resp && resp.saved ? 'true' : 'false') +
        ' · applied=' + (resp && resp.applied ? 'true' : 'false') +
        ' · restart_required=' + (resp && resp.restart_required ? 'true' : 'false') +
        ' · changed=[' + (changed || '无') + ']';
      this.setData({
        saving: false,
        saveResult: line,
        trace: '保存成功并已回读' + (this.data.loopback ? '；回环开启，退出回环后恢复保存路由' : ''),
        traceKind: 'ok',
      });
      this.log('sys', 'config.set(datapipe) 完成并回读：' + dr.formatMasks(loaded.saved));
    } catch (err) {
      const d = describe(err);
      this.setData({ saving: false, trace: '保存失败：' + d.text, traceKind: 'err' });
      this.log('err', 'config.set(datapipe) 失败 [' + d.code + '] ' + d.text + (d.hint ? ' · ' + d.hint : ''));
      wx.showModal({ title: '路由配置失败', content: d.text + (d.hint ? '\n\n' + d.hint : ''), showCancel: false });
    }
  },
});
