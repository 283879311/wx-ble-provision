const core = require('../../utils/accept-core');
const store = require('../../utils/accept-store');
const check = require('../../utils/gateway-check');
const busy = require('../../utils/busy');
const { describe } = require('../../utils/errors');

// BLE 会话号在小程序冷启动后可能重复。
const launch = Date.now();
const formats = [
  { label: '数据位', values: [5, 6, 7, 8] },
  { label: '校验', values: ['none', 'even', 'odd'] },
  { label: '停止位', values: [1, 2] },
];
function pickers(uart) {
  return formats.map((f, i) => Object.assign({ selected: f.values.indexOf(uart[i + 1]) }, f));
}
const names = { route: '路由', uart: 'UART' };
function key(s, kind) {
  return ['gateway_v1', s.device, s.id, kind].join('/');
}
function format(kind, v) {
  return kind === 'route' ? v.join('/') : check.frame(v);
}
function sameDevice(a, b) {
  return a.id === b.id && a.device === b.device && a.build === b.build && a.session === b.session;
}
function confirmWrite(s, kind, to, restore) {
  return new Promise(resolve => wx.showModal({
    title: (restore ? '恢复' : '写入') + names[kind],
    content: s.device + ' · ' + format(kind, s[kind]) + ' → ' + format(kind, to) +
      (kind === 'uart' ? '\n设备将重启，稍后重新连接并核验。' : '\n立即改变数据流向，请先停止业务流量。'),
    confirmText: '确认' + (restore ? '恢复' : '写入'),
    success: r => resolve(r.confirm), fail: () => resolve(false),
  }));
}

Page(Object.assign({}, core.shared, {
  data: {
    busy: false, linking: false, ready: false, snap: null, report: '', verdictKind: '',
    rows: [], route: [], uart: [], backups: {}, formats: [],
  },

  onShow() { this._syncState(); },

  async onAutoLink() {
    if (this.data.busy || this.data.linking) return;
    this.setData({ snap: null });
    await this._guard(() => this._autoLink({ force: true }));
  },

  _result(kind, text, s, label) {
    const header = new Date().toISOString() + (s ? ' · ' + s.device + ' / ' + s.id +
      ' · 构建 ' + s.build + ' · 会话 #' + s.session : '');
    const detail = s ? [
      '路由 UART1/BLE/MQTT 保存 ' + s.route.join('/') + '，生效 ' + s.active.join('/'),
      '回环 ' + s.loopback + ' · MQTT 独占 ' + s.exclusive,
      'UART 保存 ' + s.savedFrame + ' · 驱动 ' + s.driver,
    ] : [];
    const report = [label + ' · ' + ({ok:'通过', warn:'待核验', fail:'失败'})[kind], header]
      .concat(detail, text, '仅核验配置。六向实际收发需 PC 与 Broker 配合验证。').join('\n');
    this.setData({ verdictKind: kind, report });
    store.save('gateway', { label, verdictKind: kind, deviceId: s ? s.id : '' });
  },

  async _guard(task) {
    if (this.data.busy || this.data.linking) return;
    const app = getApp();
    if (busy.isBusy() || (app && app.globalData && app.globalData.stressRunning)) {
      wx.showToast({ title: '请先结束配网或压测', icon: 'none' });
      return;
    }
    this.setData({ busy: true });
    try {
      await task();
    } catch (e) {
      this.setData({ snap: null });
      this._result('fail', (e.message || describe(e).text) + '\n请重新读取配置核对结果。', null, '网关核验');
    } finally {
      this.setData({ busy: false });
      this._syncState();
    }
  },

  onRead() {
    return this._guard(async () => {
      if (!await this._ensureForManual()) throw new Error('连接或登录失败');
      this._show(await check.read(this._ctx()));
    });
  },

  _show(s) {
    const errors = [];
    const notes = [];
    const backups = {};
    let pending = false;
    for (const kind of ['route', 'uart']) {
      const k = key(s, kind);
      const b = wx.getStorageSync(k);
      if (b) backups[kind] = format(kind, b.original);
      if (kind === 'uart' && b && b.launch === launch && b.session === s.session) {
        // 重启前保存值可能已更新、驱动仍是旧值，此时不能判定改参失败。
        notes.push('UART 目标 ' + format(kind, b.target) + '，请在设备重启后重连核验');
        pending = true;
        continue;
      }
      const issues = kind === 'uart' ? s.uartErrors : s.routeErrors;
      errors.push(...issues);
      if (!b) continue;
      const name = names[kind];
      if (!check.same(s[kind], b.target)) {
        errors.push(name + ' 与目标 ' + format(kind, b.target) + ' 不符');
      } else if (kind === 'route' && s.loopback) {
        notes.push('回环覆盖路由，退出回环后再核验');
        pending = true;
      } else if (!issues.length) {
        const restored = check.same(b.target, b.original);
        notes.push(name + (restored ? ' 已恢复' : ' 目标值已核验，原值 ' + backups[kind]));
        if (restored) {
          wx.removeStorageSync(k);
          delete backups[kind];
        }
      }
    }
    this.setData({ snap: s, rows: s.rows, route: s.route, uart: s.uart, formats: pickers(s.uart), backups });
    this._result(errors.length ? 'fail' : pending ? 'warn' : 'ok',
      errors.concat(notes).join('\n') || '保存值与当前运行状态一致', s,
      notes.length || Object.keys(backups).length ? '配置回读' : '只读检查');
  },

  onToggle(e) {
    const { src, bit } = this.data.rows[e.currentTarget.dataset.index];
    const route = this.data.route.slice();
    route[src] = e.detail.value ? route[src] | bit : route[src] & ~bit;
    this.setData({ route, rows: check.directions(route, this.data.snap.active) });
  },

  onUart(e) {
    const uart = this.data.uart.slice();
    const i = Number(e.currentTarget.dataset.index);
    uart[i] = i ? formats[i - 1].values[Number(e.detail.value)] : Number(e.detail.value);
    this.setData({ uart, formats: pickers(uart) });
  },

  onWrite(e) {
    const { kind, restore } = e.currentTarget.dataset;
    return this._guard(async () => {
      const s = this.data.snap;
      if (!s || !['route', 'uart'].includes(kind)) return;
      const k = key(s, kind);
      const old = wx.getStorageSync(k);
      if (restore && !old) throw new Error('未找到原配置');
      const to = restore ? old.original : this.data[kind];
      const patch = check.diff(kind, s[kind], to);
      if (!Object.keys(patch).length) {
        if (restore) {
          const fresh = await check.read(this._ctx());
          if (!sameDevice(s, fresh) || !check.same(fresh[kind], to)) throw new Error('配置或会话已变化');
          wx.setStorageSync(k, Object.assign({}, old, { target: to }));
          this._show(fresh);
        } else wx.showToast({ title: '配置未变化', icon: 'none' });
        return;
      }
      if (!await confirmWrite(s, kind, to, restore)) return;
      const ctx = this._ctx();
      const fresh = await check.read(ctx);
      if (!sameDevice(s, fresh) || !check.same(fresh[kind], s[kind])) throw new Error('设备、会话或配置已变化，未写入');
      if (fresh.loopback) throw new Error('请先退出回环，未写入');
      const uartBackup = wx.getStorageSync(key(s, 'uart'));
      if (uartBackup && uartBackup.launch === launch && uartBackup.session === s.session) {
        throw new Error('请先等待重启并重连，未写入');
      }
      // 先持久化原值，即使设备先重启、应答丢失，也可以再次读取并恢复。
      const backup = { original: old ? old.original : s[kind], target: to, session: s.session, launch };
      wx.setStorageSync(k, backup);
      const ack = await ctx.protocol.configSet(patch);
      const reboot = kind === 'uart';
      if (!ack || ack.saved !== true || ack.restart_required !== reboot || ack.applied !== !reboot) {
        throw new Error('保存或生效应答不符合预期，原配置已保留');
      }
      if (reboot) {
        this.setData({ snap: null });
        this._result('warn', '已保存 ' + check.frame(to) + '，等待设备重启。请重连并重新读取。', s, 'UART 写入前快照');
      } else {
        const after = await check.read(ctx);
        if (!sameDevice(s, after)) throw new Error('写入后会话变化，需重新读取');
        this._show(after);
      }
    });
  },

  onCopy() { wx.setClipboardData({ data: this.data.report }); },
}));
