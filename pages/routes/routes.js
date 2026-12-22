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
    if (ready && loggedIn && (!this.data.loaded || this._session !== ble.sessionId) && !this.data.loading) this.onQuery();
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

  async _readRoutes() {
    const session = ble.sessionId;
    const cfg = await protocol.configGet(['datapipe']);
    if (!ble.connected || session !== ble.sessionId) throw new Error('连接已变化，请重新读取路由');
    return dr.readDatapipe(cfg);
  },

  _showRoutes(dp, message, result = '') {
    this._baseline = dp.saved;
    this._session = ble.sessionId;
    const abnormal = dp.issues.length > 0;
    const suffix = abnormal ? '，' + dp.issues.join('，') :
      dp.loopback ? '，回环结束后恢复保存的路由' : '';
    this.setData({
      loaded: true,
      rows: dr.rowsFromMasks(dp.saved),
      savedText: dr.formatMasks(dp.saved),
      effectiveText: dr.formatMasks(dp.effective),
      loopback: dp.loopback,
      mqttExclusive: dp.exclusive,
      mismatch: dp.mismatch,
      inconsistent: abnormal,
      saveResult: result,
      trace: message + suffix,
      traceKind: abnormal ? 'err' : dp.loopback ? 'warn' : 'ok',
    });
    this.log(abnormal ? 'err' : 'sys', this.data.trace + ' saved=' + this.data.savedText +
      ' effective=' + this.data.effectiveText);
  },

  async onQuery() {
    if (this.data.loading || this.data.saving || busy.isBusy()) return;
    this.setData({ loading: true, loaded: false, saveResult: '' });
    try {
      this._showRoutes(await this._readRoutes(), '已读取设备当前路由');
    } catch (err) {
      const d = describe(err);
      this.setData({ trace: '查询失败：' + d.text, traceKind: 'err' });
      this.log('err', this.data.trace);
      wx.showToast({ title: d.text, icon: 'none' });
    } finally {
      this.setData({ loading: false });
    }
  },

  onToggle(e) {
    if (this.data.saving || this.data.loading || !this.data.loaded) return;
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
    if (!this.data.loaded || !this._baseline || !ble.connected || this._session !== ble.sessionId) {
      wx.showToast({ title: '请先读取当前路由配置', icon: 'none' });
      return;
    }
    const rows = this.data.rows;
    const base = this._baseline;
    if (!dr.buildPatch(base, rows).changedFields.length) {
      wx.showToast({ title: '没有要保存的修改', icon: 'none' });
      return;
    }
    this.setData({ saving: true, saveResult: '' });
    let stage = '保存前读取失败，未写入';
    try {
      const current = await this._readRoutes();
      const built = dr.buildPatch(base, rows, current.saved);
      if (!built.changedFields.length) {
        this._showRoutes(current, '设备已是所选配置，无需写入');
        return;
      }
      stage = '写入未确认，请刷新核对';
      this.log('sys', 'config.set(datapipe)：' + built.changedFields.join('、'));
      const resp = await protocol.configSet(built.patch);
      if (!resp || resp.saved !== true) throw new Error('设备未确认保存成功');
      stage = '设备已保存，回读未确认';
      const loaded = await this._readRoutes();
      // 回读只核验用户编辑过的位，其他来源可能同时由 MQTT 更新。
      const conflict = dr.SOURCES.find(({ key }) =>
        ((loaded.saved[key] ^ built.expected[key]) & built.edits[key]) !== 0);
      if (conflict) {
        this._showRoutes(loaded, '已读取设备最新路由');
        throw new Error(conflict.label + ' 的目标与本次选择不一致');
      }
      const line = 'saved=true · applied=' + resp.applied +
        ' · restart_required=' + resp.restart_required +
        ' · changed=[' + ((resp.changed || built.changedFields).join('、') || '无') + ']';
      this._showRoutes(loaded, loaded.loopback || loaded.issues.length ? '配置已保存' : '路由已保存并生效', line);
    } catch (err) {
      const message = stage + '：' + describe(err).text;
      this.setData({ trace: message, traceKind: 'err', loaded: false });
      this.log('err', message);
      wx.showModal({ title: '请检查路由配置', content: message, showCancel: false });
    } finally {
      this.setData({ saving: false });
    }
  },
});
