const { ble, protocol } = require('../../utils/session');
const {
  CHECKS, QUICK_GROUPS, QUICK_IDS,
  runAll,
  skipRest,
  buildReport,
  scanDisconnected,
  STATE_TEXT: MODEL_TEXT,
  stateOf,
  tierOf,
  verdictOf,
} = require('../../utils/acceptance');
const netdiag = require('../../utils/netdiag');
const { DEFAULT_USERNAME } = require('../../utils/config');
const { describe } = require('../../utils/errors');
const core = require('../../utils/accept-core');
const store = require('../../utils/accept-store');
const netBusy = require('../../utils/busy');

/* v2（2026-11-08）：条目显示 5 状态；内部 status 仍保留 pass/fail/expected/skip，
 * 由 stateOf 投影，避免老存档/自测读数断裂。 */
const STATUS_TEXT = Object.assign({ idle: '未运行', running: '进行中' }, MODEL_TEXT);

const AUTO = CHECKS.filter(c => !c.manual);
const FULL_GROUPS = AUTO.map(c => ({ name: c.name, ids: [c.id] }));

function cardsFor(mode, items) {
  const groups = mode === 'quick' ? QUICK_GROUPS : FULL_GROUPS;
  return groups.map(g => {
    const members = g.ids.map(id => items.find(it => it.id === id));
    const state = ['running', 'fail', 'blocked', 'incomplete', 'not_run', 'expected', 'idle']
      .find(st => members.some(m => m.state === st)) || 'pass';
    return {
      id: g.ids[0], ids: g.ids, tier: members[0].tier, name: g.name, state, statusText: STATUS_TEXT[state],
      no: members.map(m => '#' + m.no).join(' / '),
      desc: members.map(m => m.desc).join(' · '),
      detail: members.filter(m => m.detail).map(m => '#' + m.no + ' ' + m.statusText + ' · ' + m.detail).join('\n'),
      ms: members.reduce((sum, m) => sum + m.ms, 0),
    };
  });
}

Page(Object.assign({}, core.shared, {
  data: {
    ready: false, loggedIn: false, linking: false, linkText: '', busy: false,
    defaultUser: DEFAULT_USERNAME, deviceId: '', deviceName: '', sessionId: 0,
    mode: 'quick', running: false, items: [], cards: [], report: '', verdict: '',
    verdictKind: '', executionText: '', signoffText: '', signoffKind: '', summary: {}, progress: '',
  },

  onLoad() { this._resetItems(); },
  onShow() { this._syncState(); },

  onMode(e) {
    const mode = e.currentTarget.dataset.mode;
    if (this.data.busy || mode === this.data.mode) return;
    this._resetItems(mode);
  },

  _resetItems(mode) {
    mode = mode || this.data.mode;
    const items = AUTO.map(c => ({
      no: CHECKS.indexOf(c) + 1, tier: tierOf(c), id: c.id, name: c.name, desc: c.desc,
      status: 'idle', state: 'idle', statusText: STATUS_TEXT.idle, ms: 0, detail: '',
    }));
    this.setData({
      mode, items, cards: cardsFor(mode, items), report: '', verdict: '', verdictKind: '', progress: '',
      executionText: '', signoffText: '', signoffKind: '',
      summary: { pass: 0, fail: 0, expected: 0, incomplete: 0, blocked: 0, not_run: 0 },
    });
  },

  _update(rows, runningId) {
    const items = this.data.items.map(it => {
      const r = rows.find(row => row.id === it.id);
      if (!r && it.id !== runningId) return it;
      const state = r ? stateOf(r) : 'running';
      return Object.assign({}, it, r || { status: 'running' }, { state, statusText: STATUS_TEXT[state] });
    });
    this.setData({ items, cards: cardsFor(this.data.mode, items) });
  },

  _finish(rows, partial) {
    const mode = this.data.mode;
    const results = rows.map(r => Object.assign({}, r, { no: CHECKS.findIndex(c => c.id === r.id) + 1 }));
    this._update(results);
    const summary = { pass: 0, fail: 0, expected: 0, incomplete: 0, blocked: 0, not_run: 0 };
    results.forEach(r => { summary[stateOf(r)]++; });
    const v = verdictOf(results, { mode, partial });
    const meta = Object.assign(this._meta(), { mode, partial });
    this.setData({
      summary, verdict: v.text, verdictKind: v.kind, executionText: v.executionText || v.text,
      signoffText: v.signoffText || '', signoffKind: v.signoffKind || '',
      report: buildReport(results, meta), progress: '',
    });
    store.save('t4', Object.assign({}, summary, {
      mode, partial, verdict: v.text, verdictKind: v.kind, deviceId: meta.deviceId,
      autoPassed: v.autoPassed, autoTotal: v.autoTotal, signoffKind: v.signoffKind,
      label: partial ? '单项' : mode === 'quick' ? '快速' : '回归',
    }));
  },

  onRunAll() {
    return this._run(this.data.mode === 'quick' ? QUICK_IDS : CHECKS.map(c => c.id), false);
  },

  onRunOne(e) {
    const card = this.data.cards[e.currentTarget.dataset.index];
    if (card) return this._run(card.ids, true);
  },

  async _run(ids, partial) {
    if (this._anyRunning() || this.data.linking) return;
    const app = typeof getApp === 'function' && getApp();
    if (netBusy.isBusy() || (app && app.globalData && app.globalData.stressRunning)) {
      wx.showToast({ title: '请先结束配网或压测', icon: 'none' });
      return;
    }
    this.setData({ running: true });
    this._syncBusy();
    this._resetItems();
    this._netLine = '';
    this._logMark = protocol.logMark();
    const rows = [];
    const wanted = id => ids.includes(id);
    const excluded = CHECKS.filter(c => !wanted(c.id)).map(c => c.id);
    const total = AUTO.filter(c => wanted(c.id)).length;
    const mark = id => {
      const c = AUTO.find(c => c.id === id);
      if (!c) return;
      this._update([], id);
      this.setData({ progress: (rows.filter(r => !r.manual).length + 1) + '/' + total + '  ' + c.name });
    };
    try {
      let scanFirst = wanted('scan') && !ble.connected;
      if (wanted('scan') && ble.connected) {
        scanFirst = await new Promise(resolve => wx.showModal({
          title: '验证设备广播',
          content: '断开后扫描并自动重连，可取得 #1 的广播证据。保持连接运行时，此项可能记为 EXPECTED。' +
            (wanted('reconnect') ? '本轮 #11 仍会主动重连一次。' : ''),
          confirmText: '断开后跑', cancelText: '保持连接',
          success: r => resolve(r.confirm), fail: () => resolve(false),
        }));
      }
      if (scanFirst) {
        mark('scan');
        const prep = await scanDisconnected(this._ctx());
        const row = Object.assign({}, CHECKS[0], { ms: prep.ms || 0 }, prep.result);
        rows.push(row);
        this._update([row]);
        excluded.push('scan');
      }
      if (total > rows.length) {
        const link = !ble.connected ? await this._autoLink({ silent: true }) :
          !protocol.loggedIn ? await this._autoLogin() : { ok: true };
        if (!link.ok) {
          const reason = (link.linked || ble.connected ? '登录失败' : '自动连接失败') + '，本项未执行：' + link.error;
          rows.push(...skipRest(reason, excluded));
          this._finish(rows, partial);
          wx.showModal({ title: link.linked || ble.connected ? '登录失败' : '连接失败', content: reason, showCancel: false });
          return;
        }
      }
      const rest = await runAll(this._ctx(), (id, status, previous, row) => {
        if (status === 'running') mark(id);
        else {
          rows.push(row);
          if (!row.manual) this._update([row]);
        }
      }, { except: excluded, quick: this.data.mode === 'quick' });
      this._finish(scanFirst ? [rows[0]].concat(rest) : rest, partial);
      wx.showToast({ title: '自检完成', icon: 'none' });
    } catch (err) {
      const reason = '自检中断：' + describe(err).text;
      const omitted = excluded.concat(rows.map(r => r.id));
      this._finish(rows.concat(skipRest(reason, omitted)), partial);
      wx.showToast({ title: reason, icon: 'none' });
    } finally {
      this.setData({ running: false });
      this._syncBusy();
      this._syncState();
    }
  },

  /** 顶部一键导出网络诊断（status + config + profile.list），用于粘贴给固件侧 */
  async onNetDiag() {
    if (this._anyRunning()) return;
    if (!(await this._ensureForManual())) return;
    try {
      const d = await netdiag.collect(this._ctx());
      const v = d.verdict;
      this._netLine =
        v.label + ' · connected_ssid=' + (v.connectedSsid || '未暴露') +
        ' · sta_ip=' + ((d.status && d.status.sta_ip) || '-') +
        ' · mqtt_connected=' + (v.mqtt ? 'true' : 'false') +
        ' · last_disconnect=' + ((d.status && d.status.last_disconnect) || '-') +
        ' · 正式 sta_ssid=' + (v.formalSsid || '(空)') +
        (v.others.length ? ' · 其它 profile=' + v.othersText : '');
      const text = netdiag.renderText(d, this._meta());
      wx.setClipboardData({
        data: text,
        success: () => wx.showToast({ title: '诊断已复制', icon: 'none' }),
      });
    } catch (err) {
      const d2 = describe(err);
      wx.showToast({ title: '诊断失败：' + d2.text, icon: 'none' });
    }
  },

  onCopyReport() {
    if (!this.data.report) {
      wx.showToast({ title: '先运行一次自检', icon: 'none' });
      return;
    }
    wx.setClipboardData({
      data: this.data.report,
      success: () => wx.showToast({ title: '报告已复制', icon: 'none' }),
    });
  },


}));
