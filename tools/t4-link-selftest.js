// node tools/t4-link-selftest.js
// 独立进程运行。只替换微信 API 和等待，不访问真实设备。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const util = require('../utils/util');
let onWait;
util.sleep = async (ms) => { if (onWait) await onWait(ms); };

const { ble, protocol } = require('../utils/session');
const BleManager = require('../utils/ble');
const Protocol = require('../utils/protocol');
const { CHECKS, runCheck, runAll } = require('../utils/acceptance');
const { attemptAutoConnect, _resetForTest } = require('../utils/autoconnect');

let page;
global.Page = (config) => {
  page = Object.assign(config, { setData(values) { Object.assign(this.data, values); } });
};
global.wx = {
  showToast() {}, stopBluetoothDevicesDiscovery(o) { o.success({}); },
  onBLECharacteristicValueChange() {}, onBLEConnectionStateChange() {},
  onBluetoothDeviceFound() {}, onBluetoothAdapterStateChange() {},
};
require('../pages/index/index');

function linked(b) {
  b.available = b.connected = true;
  b.deviceId = 'C8E4';
  b.deviceName = 'IotHubBLE-C8E4';
  b.sessionId = 9;
}

test('离页后主动断开只记一次，不触发后台自动扫描，仍清除 token', async () => {
  linked(ble);
  protocol.token = 'test';
  page.onLoad();
  page.onHide();
  wx.closeBLEConnection = (o) => {
    ble._onConnState({ deviceId: o.deviceId, connected: false });
    o.success({});
  };
  const close = await ble.disconnect();
  assert.equal(close.eventSeen, true);
  assert.equal(ble.snapshot().manualDisconnects, 1);
  assert.equal(ble.snapshot().disconnects, 0);
  assert.equal(protocol.loggedIn, false);
  delete wx.closeBLEConnection;
  assert.ok(!page._acRetryTimer);
  ble.emit('adapter', { available: true });
  await page._maybeAutoConnect();
  assert.equal(ble.stats.scanStarts, 0);
  page.onUnload();
});

test('离页前排队的重试及心跳失效，旧 RSSI 失败不关闭 T4 的新会话', async () => {
  page.onLoad();
  page._scheduleAcRetry(3000);
  assert.ok(page._acRetryTimer);
  linked(ble);
  let rejectRssi;
  wx.getBLEDeviceRSSI = o => { rejectRssi = o.fail; };
  page._startHeartbeat();
  page.onHide();
  assert.ok(!page._acRetryTimer && !page._hbTimer);
  ble.sessionId++;
  page._probeFails = 1;
  rejectRssi({ errCode: 10006 });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(ble.connected, true);
  assert.equal(page._probeFails, 1);
  page.onUnload();
});

test('离页后旧扫描窗口结束，不停止新扫描，不连接旧候选', async () => {
  _resetForTest();
  let active = true;
  const events = [];
  const result = await attemptAutoConnect({
    available: true,
    startScan: async () => events.push('start'),
    stopScan: async () => events.push('stop'),
    connect: async () => events.push('connect'),
  }, {
    active: () => active,
    _collect: async () => {
      active = false;
      return [{ deviceId: 'C8E4', name: 'IotHubBLE-C8E4' }];
    },
  });
  assert.equal(result.reason, 'cancelled');
  assert.deepEqual(events, ['start']);
});

test('系统断开和本地心跳判离线分别统计', () => {
  const b = new BleManager();
  linked(b);
  b._onConnState({ deviceId: b.deviceId, connected: false });
  b._onConnState({ deviceId: b.deviceId, connected: false });
  assert.equal(b.snapshot().disconnects, 1);
  linked(b);
  b.notifyLinkLost('link_lost');
  assert.equal(b.snapshot().localLinkLosses, 1);
  assert.equal(b.snapshot().disconnects, 1);
});

function fixture() {
  onWait = null;
  const b = new BleManager();
  linked(b);
  const p = new Protocol(b);
  p.token = 'test';
  let attempts = 0;
  p.networkScan = async () => {
    if (++attempts === 1) {
      b.stats.chunksWritten += 5;
      throw Object.assign(new Error('timeout'), { code: 'timeout', requestId: '81' });
    }
    return { count: 0, aps: [] };
  };
  return { ble: b, protocol: p };
}

test('批量先执行 P0，再模拟 #4 超时及两窗未发现，报告仍按原编号排列', async () => {
  const ctx = fixture();
  const p = ctx.protocol;
  let echo = false;
  p.configGet = async () => ({ datapipe: { loopback: echo } });
  p.dataLoopback = async enabled => { echo = enabled; };
  p.networkStatus = async () => { p.lastTxHasToken = true; return {}; };
  onWait = ms => { if (ms === 4000) ctx.ble.notifyLinkLost('link_lost'); };
  const targets = [];
  ctx.ble.findDevice = async o => { targets.push(o.deviceId); return null; };
  const ids = ['scanRepeat', 'loopback-status'];
  const order = [];
  const rows = await runAll(ctx, (id, status) => {
    if (status === 'running') order.push(id);
  }, { except: CHECKS.map(c => c.id).filter(id => !ids.includes(id)) });
  assert.deepEqual(order, ids.slice().reverse());
  assert.deepEqual(rows.map(r => r.id), ids);
  assert.equal(rows[1].status, 'pass');
  assert.equal(rows[0].status, 'fail');
  assert.match(rows[0].detail, /请求 id=81.*会话 #9.*写 \+5 片.*心跳判离线.*两次扫描共 26s/);
  assert.deepEqual(targets, ['C8E4', 'C8E4']);
});

test('同 id 迟到不拆链，不将超时计为 PASS', async () => {
  const ctx = fixture();
  onWait = ms => {
    if (ms === 4000) ctx.ble.emit('message', { id: '81', ok: true, data: {} });
  };
  const row = await runCheck('scanRepeat', ctx);
  assert.equal(row.status, 'fail');
  assert.match(row.detail, /同 id 迟到响应 1 次/);
  assert.equal(ctx.ble.stats.manualDisconnects, 0);
});

test('无匹配响应时先探测命令通道，其他 id 不能充当迟到响应', async () => {
  for (const unrelated of [false, true]) {
    const ctx = fixture();
    let probes = 0;
    ctx.protocol.rawCall = async cmd => { assert.equal(cmd, 'device.info'); probes++; };
    onWait = ms => {
      if (ms === 4000 && unrelated) ctx.ble.emit('message', { id: '80', ok: true, data: {} });
    };
    const row = await runCheck('scanRepeat', ctx);
    assert.equal(probes, 1);
    assert.equal(row.status, unrelated ? 'fail' : 'expected');
    assert.match(row.detail, /device.info 探测成功/);
    assert.equal(ctx.ble.stats.manualDisconnects, 0);
  }
});

test('设备返回业务错误时保留连接，不等待迟到响应或重扫', async () => {
  const ctx = fixture();
  ctx.protocol.networkScan = async () => { throw { code: 'unauthorized', requestId: '81', responseId: '81' }; };
  onWait = () => assert.fail('不应等待重连');
  const row = await runCheck('scanRepeat', ctx);
  assert.equal(row.status, 'fail');
  assert.match(row.detail, /unauthorized.*请求 id=81/);
  assert.equal(ctx.ble.connected, true);
});

test('离页后旧发现请求返回失败，不拆除新会话', async (t) => {
  linked(ble);
  page.onLoad();
  let rejectDiscovery;
  t.mock.method(ble, 'discover', () => new Promise((resolve, reject) => { rejectDiscovery = reject; }));
  const close = t.mock.method(ble, 'disconnect', async () => {});
  const pending = page._link(ble.deviceId, ble.deviceName, true);
  await new Promise(resolve => setImmediate(resolve));
  page.onHide();
  ble.sessionId++;
  rejectDiscovery(new Error('old GATT'));
  await pending;
  assert.equal(close.mock.callCount(), 0);
  assert.equal(page.data.connecting, '');
  page.onUnload();
});

test('旧扫描启动回调晚于新窗口，不停止新扫描', async () => {
  const b = new BleManager();
  const events = [];
  let active = true;
  let finish;
  wx.startBluetoothDevicesDiscovery = o => {
    if (active) finish = o.success;
    else o.success({});
  };
  wx.stopBluetoothDevicesDiscovery = o => { events.push('stop'); o.success({}); };
  const before = b.startScan(() => active);
  active = false;
  await b.startScan();
  finish({});
  await before;
  assert.equal(b.scanning, true);
  assert.deepEqual(events, []);
  await b.stopScan();
  assert.deepEqual(events, ['stop']);
});

test('真实协议计时器超时，命令探测无回包时仅重连原目标', async (t) => {
  const ctx = fixture();
  const b = ctx.ble;
  const p = ctx.protocol;
  delete p.networkScan;
  p.seq = 80;
  const sends = [];
  b.write = async (key, bytes) => {
    const msg = JSON.parse(Buffer.from(bytes).toString());
    sends.push([msg.cmd, String(msg.id)]);
    b.stats.chunksWritten++;
  };
  b.findDevice = async o => {
    assert.equal(o.deviceId, 'C8E4');
    throw Object.assign(new Error('adapter'), { code: 'ble_10008' });
  };
  wx.closeBLEConnection = o => {
    b._onConnState({ deviceId: o.deviceId, connected: false });
    o.success({});
  };
  // 只加速响应超时，保留真实的分发、请求 id、日志与 pending 结算流程。
  const later = global.setTimeout;
  t.mock.method(global, 'setTimeout', (fn, ms, ...args) =>
    later(fn, ms === 30000 || ms === 10000 ? 1 : ms, ...args));
  const r = await runCheck('scanRepeat', ctx);
  assert.deepEqual(sends, [['network.scan', '81'], ['device.info', '82']]);
  assert.equal(r.status, 'fail');
  assert.match(r.detail, /请求 id=81.*CMD \+0 片\/0B.*device.info 探测 timeout.*自动重连未恢复/);
  assert.equal(b.stats.manualDisconnects, 1);
  assert.equal(b.stats.disconnects, 0);
  assert.equal(p.snapshot().pending, 0);
  assert.deepEqual(p.logSummary(0).unpairedIds, ['81', '82']);
});
