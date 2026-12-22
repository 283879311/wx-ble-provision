// node tools/t4-reconnect-selftest.js
// 使用真实的广播匹配 / 扫描生命周期和 #11，模拟微信 API、业务响应和时间。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const util = require('../utils/util');
let tick;
util.sleep = async ms => tick(ms);
const BleManager = require('../utils/ble');
const { runCheck } = require('../utils/acceptance');

function fixture(t, windows, opts = {}) {
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  const target = { deviceId: 'A', name: 'IotHubBLE-C8E4' };
  const events = [];
  let start = 0;
  let loopback = false;
  let ble;
  tick = ms => {
    now += ms;
    if (ms === 2000) {
      events.push('gap');
      if (opts.switchDuringGap) {
        ble.deviceId = 'B';
        ble.connected = true;
        ble.sessionId++;
      }
    }
  };
  global.wx = {
    onBLECharacteristicValueChange() {}, onBluetoothDeviceFound() {},
    onBLEConnectionStateChange() {}, onBluetoothAdapterStateChange() {},
    startBluetoothDevicesDiscovery(o) {
      const mode = windows[start++];
      events.push('scan');
      if (mode === 'error') return o.fail({ errCode: 10008 });
      o.success({});
      if (mode === 'hit') ble.emit('devices', [{ ...target, RSSI: -46 }]);
      if (mode === 'other') ble.emit('devices', [{ ...target, deviceId: 'B' }]);
    },
    stopBluetoothDevicesDiscovery(o) {
      events.push('stop');
      if (opts.late) ble.emit('devices', [target]);
      o.success({});
    },
  };
  t.after(() => { delete global.wx; });
  ble = new BleManager();
  Object.assign(ble, {
    deviceId: 'A', connected: true, sessionId: 5,
    async disconnect() {
      events.push('disconnect');
      this.connected = false;
      this.deviceId = '';
      return { closed: true, eventSeen: true, attempts: 1 };
    },
    async connect(id) {
      events.push('connect-' + id);
      this.deviceId = id;
      this.connected = true;
      this.sessionId++;
    },
    async discover() { return { missing: [], total: 4 }; },
    async subscribe(key) { events.push(key); },
    async write(key, bytes) {
      events.push('marker');
      if (loopback) this.emit('data', bytes);
    },
  });
  const protocol = {
    token: 'old',
    hasCredentials: () => true,
    snapshot: () => ({ unmatched: 0, pending: 0 }),
    async rawCall(cmd, args, o) {
      if (o.token === 'old') {
        events.push('probe-old');
        if (opts.acceptOld) return { id: '3' };
      }
      throw Object.assign(new Error('unauthorized'), {code: 'unauthorized', requestId: '3', responseId: '3'});
    },
    async relogin() {
      events.push('login');
      if (opts.rejectLogin) throw new Error('login failed');
      this.token = 'new';
    },
    async configGet() { return { datapipe: { loopback }, network: {} }; },
    async dataLoopback(on) { loopback = on; return { loopback }; },
    async deviceInfo() { return { device_id: 'IotHub-C8E4' }; },
  };
  return { ble, protocol, target, events };
}

test('首窗命中，立即走完整旧 token 和 marker 核验', async t => {
  const ctx = fixture(t, ['hit']);
  const r = await runCheck('reconnect', ctx);
  assert.equal(r.state, 'pass', r.detail);
  assert.deepEqual(ctx.events, ['disconnect','scan','stop','connect-A','CMD_TX','DATA_TX','probe-old','login','marker']);
  assert.equal(ctx.ble.snapshot().advConfirmed, 1);
});

test('首窗超时，等待 2 秒复扫同一设备，命中后才直连', async t => {
  const ctx = fixture(t, ['miss','hit']);
  const r = await runCheck('reconnect', ctx);
  assert.equal(r.state, 'pass', r.detail);
  assert.match(r.detail, /12\.0s 未扫到目标.*2000ms.*第 2 窗.*命中目标.*unauthorized.*marker/);
  assert.deepEqual(ctx.events.slice(0,7), ['disconnect','scan','stop','gap','scan','stop','connect-A']);
  assert.equal(ctx.ble.snapshot().advConfirmed, 1);
  assert.equal(ctx.ble.listeners.devices.length, 0);
});

test('复扫命中也不能豁免旧 token 被接受', async t => {
  const ctx = fixture(t, ['miss','hit'], {acceptOld:true});
  const r = await runCheck('reconnect', ctx);
  assert.equal(r.state, 'fail');
  assert.match(r.detail, /第 2 窗.*连接级 token 未作废/);
});

test('同名异机和停扫期间迟到的广播都不能补证，直连恢复仍为 INCOMPLETE', async t => {
  const ctx = fixture(t, ['other','miss'], {late:true});
  const r = await runCheck('reconnect', ctx);
  assert.equal(r.state, 'incomplete', r.detail);
  assert.match(r.detail, /收到 1 台.*收到 0 台.*恢复订阅并重新登录/);
  assert.equal(ctx.ble.snapshot().advConfirmed, 0);
  assert.deepEqual(ctx.events.slice(-4), ['connect-A','CMD_TX','DATA_TX','login']);
  assert.equal(ctx.events.includes('probe-old'), false);
  assert.equal(ctx.ble.snapshot().scanStarts, 2);
});

test('扫描 API 报错记录错误码，区分两次底层启动与两个完整扫描窗', async t => {
  const ctx = fixture(t, ['error','error']);
  const r = await runCheck('reconnect', ctx);
  assert.equal(r.state, 'incomplete');
  assert.match(r.detail, /扫描异常 ble_10008/);
  assert.doesNotMatch(r.detail, /第 2 窗/);
  assert.equal(ctx.ble.snapshot().scanFailures, 2);
  assert.equal(ctx.ble.listeners.devices.length, 0);
});

test('复扫间隙切设备，不拆除新连接，也不向新设备发送旧 token', async t => {
  const ctx=fixture(t, ['miss','hit'], {switchDuringGap:true});
  const r=await runCheck('reconnect', ctx);
  assert.equal(r.state,'incomplete');
  assert.match(r.detail,/会话已切换/);
  assert.deepEqual(ctx.events,['disconnect','scan','stop','gap']);
  assert.equal(ctx.ble.deviceId,'B');
});

test('两窗都超时且恢复登录失败，不声称已恢复', async t => {
  const ctx=fixture(t,['miss','miss'],{rejectLogin:true});
  const r=await runCheck('reconnect',ctx);
  assert.equal(r.state,'incomplete');
  assert.match(r.detail,/恢复未完成/);
  assert.doesNotMatch(r.detail,/已直连原设备/);
});

test('复扫命中后重连失败，保留两轮扫描和连接错误码', async t => {
  const ctx = fixture(t, ['miss','hit']);
  ctx.ble.connect = async () => { throw Object.assign(new Error('连接失败'), {code:'ble_10003'}); };
  const r = await runCheck('reconnect',ctx);
  assert.equal(r.state,'fail');
  assert.match(r.detail,/第 1 窗.*未扫到目标.*第 2 窗.*命中目标.*ble_10003/);
});

test('订阅中切换设备，停止取证且不发送旧 token', async t => {
  const ctx = fixture(t, ['hit']);
  ctx.ble.subscribe = async key => {
    if (key === 'DATA_TX') {
      ctx.ble.deviceId = 'B';
      ctx.ble.sessionId++;
    }
  };
  const r = await runCheck('reconnect',ctx);
  assert.equal(r.state,'incomplete');
  assert.equal(ctx.events.includes('probe-old'),false);
});

test('缺证后直连恢复期间换机，不在另一台设备登录', async t => {
  const ctx = fixture(t, ['miss','miss']);
  ctx.ble.subscribe = async () => { ctx.ble.deviceId = 'B'; };
  const r = await runCheck('reconnect',ctx);
  assert.equal(r.state,'incomplete');
  assert.match(r.detail,/未重新登录/);
  assert.equal(ctx.events.includes('login'),false);
});
