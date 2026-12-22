// node --test _verify/ble-session-selftest.js
// 独立进程运行。只替换微信 API 和等待，不访问真实设备。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const util = require('../utils/util');
let onWait;
util.sleep = async (ms) => { if (onWait) await onWait(ms); };

const { ble, protocol } = require('../utils/session');
const BleManager = require('../utils/ble');
const Protocol = require('../utils/protocol');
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

test('离页前排队的重试及心跳失效，旧 RSSI 失败不关闭其他页面的新会话', async () => {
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

test('旧会话的 DATA 写入不向新连接补发剩余分片', async () => {
  const b = new BleManager();
  linked(b);
  b.resolved = { chars: { DATA_RX: { id: 'rx', properties: { write: true } } } };
  let count = 0;
  wx.writeBLECharacteristicValue = o => { count++; b.sessionId++; o.success({}); };
  await assert.rejects(b.write('DATA_RX', new Uint8Array(41)), { code: 'disconnected' });
  assert.equal(count, 1);
});

test('旧订阅回调不能令新会话进入已订阅状态，退订失败保留记录', async () => {
  const b = new BleManager();
  linked(b);
  b.resolved = { chars: { DATA_TX: { id: 'tx', properties: { notify: true } } } };
  wx.notifyBLECharacteristicValueChange = o => { b.sessionId++; o.success({}); };
  await assert.rejects(b.subscribe('DATA_TX'), { code: 'disconnected' });
  assert.equal(b.isSubscribed('DATA_TX'), false);
  b.subscribed.DATA_TX = true;
  wx.notifyBLECharacteristicValueChange = o => o.fail({ errCode: 10008 });
  assert.equal(await b.unsubscribe('DATA_TX'), false);
  assert.equal(b.isSubscribed('DATA_TX'), true);
});

test('节流期间更换会话，旧命令不再写入', async () => {
  const b = new BleManager();
  linked(b);
  const p = new Protocol(b);
  p.token = 'fixture';
  let writes = 0;
  b.write = async () => { writes++; throw new Error('unexpected write'); };
  p._throttle = async () => { b.sessionId++; };
  await assert.rejects(p.dataLoopback(false), { code: 'disconnected' });
  assert.equal(writes, 0);
});

const { withLoopback } = require('../utils/loopback');
function fixture(initial) {
  const state = { enabled: initial, writes: [], reads: 0 };
  const link = { connected: true, deviceId: 'A', sessionId: 1 };
  const commands = {
    async configGet(domains) {
      assert.deepEqual(domains, ['datapipe']);
      state.reads++;
      return { datapipe: { loopback: state.enabled } };
    },
    async dataLoopback(enabled) {
      state.writes.push(enabled);
      state.enabled = enabled;
      return { loopback: enabled };
    },
  };
  const run = fn => withLoopback(link, commands, fn, () => !!state.hidden);
  return { state, link, commands, run };
}

test('回环初始开启时不写开关，状态缺失时不发测试数据', async () => {
  const f = fixture(true);
  assert.deepEqual(await f.run(async () => 20), { original: true, result: 20 });
  assert.equal(f.state.reads, 2);
  f.state.enabled = undefined;
  await assert.rejects(f.run(() => assert.fail()), /未读到回环状态/);
  assert.deepEqual(f.state.writes, []);
});

test('回环测试失败、页面隐藏、开启超时均恢复并回读原值', async () => {
  for (const reason of ['write', 'hidden', 'timeout']) {
    const f = fixture(false);
    const set = f.commands.dataLoopback;
    f.commands.dataLoopback = async on => {
      const ack = await set(on);
      if (on && reason === 'timeout') throw new Error('timeout');
      return ack;
    };
    await assert.rejects(f.run(() => {
      if (reason === 'write') throw new Error('write');
      f.state.hidden = true;
    }), /write|离开|timeout/);
    assert.deepEqual(f.state.writes, [true, false]);
    assert.equal(f.state.reads, 2);
    assert.equal(f.state.enabled, false);
  }
});

test('断链后不向新会话恢复，回读异常不能给出通过', async () => {
  const f = fixture(false);
  await assert.rejects(f.run(() => f.link.sessionId++), /回环恢复未确认/);
  assert.deepEqual(f.state.writes, [true]);
  const g = fixture(false);
  g.commands.dataLoopback = async enabled => {
    g.state.enabled = true;
    return { loopback: enabled };
  };
  await assert.rejects(g.run(() => 20), /回读值与测试前不一致/);
});

test('调试页真实调用链仅在回环字节与状态都正确时通过', async t => {
  let panel;
  global.Page = config => { panel = Object.assign(config, { setData(v) { Object.assign(this.data, v); } }); };
  require('../pages/console/console');
  linked(ble);
  protocol.token = 'fixture';
  ble.subscribed.DATA_TX = true;
  const f = fixture(false);
  t.mock.method(protocol, 'configGet', f.commands.configGet);
  t.mock.method(protocol, 'dataLoopback', f.commands.dataLoopback);
  let extra = false;
  t.mock.method(ble, 'write', async (key, bytes) => {
    assert.equal(key, 'DATA_RX');
    panel.collectData(bytes);
    if (extra) panel.collectData(Uint8Array.of(0));
  });
  panel.onLoad();
  const event = { currentTarget: { dataset: { size: 20 } } };
  await panel.onDataTest(event);
  assert.equal(panel.data.dataResultKind, 'ok', panel.data.dataResult);
  extra = true;
  await panel.onDataTest(event);
  assert.equal(panel.data.dataResultKind, 'err');
  assert.deepEqual(f.state.writes, [true, false, true, false]);
  assert.equal(f.state.reads, 4);
});

test('离页后再返回，旧换设备弹窗不能发起连接或关闭新弹窗', async t => {
  page.onLoad();
  ble.connected = false;
  const prompts = [];
  wx.showModal = o => prompts.push(o);
  const connect = t.mock.method(page, '_link', async () => {});
  const candidate = { misses: 3, strongest: { deviceId: 'next', rssi: -50 } };
  page._promptFallbackDevice(candidate);
  page.onHide();
  page._pageVisible = true;
  page._promptFallbackDevice(candidate);
  assert.equal(prompts.length, 2);
  prompts[0].success({ confirm: true });
  assert.equal(connect.mock.callCount(), 0);
  assert.equal(page._acPromptOpen, true);
  prompts[1].success({ confirm: true });
  assert.equal(connect.mock.callCount(), 1);
  page.onUnload();
});

test('重新扫描后，旧 findDevice 不得采用新窗口的设备或停止新扫描', async () => {
  const b = new BleManager();
  wx.startBluetoothDevicesDiscovery = o => o.success({});
  onWait = async () => {
    onWait = null;
    await b.startScan();
    b.emit('devices', [{ deviceId: 'next', name: 'IotHubBLE-ABCD' }]);
  };
  try {
    await assert.rejects(b.findDevice({ timeout: 500 }), { code: 'scan_cancelled' });
    assert.equal(b.scanning, true);
  } finally {
    onWait = null;
    await b.stopScan();
  }
});

function devicePage(t) {
  linked(ble);
  ble.scanning = false;
  page.onLoad();
  page.setData({ connected: true, connectedId: ble.deviceId, connecting: '', reconnecting: false, discovering: false });
  wx.closeBLEConnection = o => {
    ble._onConnState({ deviceId: o.deviceId, connected: false });
    o.success({});
  };
  t.after(() => {
    onWait = null;
    page.onUnload();
    delete wx.closeBLEConnection;
  });
}

for (const failure of ['discover', 'CMD_TX']) {
  test('自动连接 ' + failure + ' 失败后清理原链路并恢复观察', async t => {
    devicePage(t);
    const fail = async () => { throw new Error('GATT unavailable'); };
    t.mock.method(ble, 'discover', failure === 'discover' ? fail : async () => ({ chars: {} }));
    t.mock.method(page, '_logResolved', () => {});
    const subscribe = t.mock.method(ble, 'subscribe', fail);
    const retry = t.mock.method(page, '_scheduleAcRetry');
    await page._link(ble.deviceId, ble.deviceName, true);
    assert.equal(subscribe.mock.callCount(), failure === 'discover' ? 0 : 1);
    if (failure === 'CMD_TX') assert.equal(subscribe.mock.calls[0].arguments[0], 'CMD_TX');
    assert.equal(ble.connected, false);
    assert.equal(retry.mock.callCount(), 1);
    assert.ok(page._acRetryTimer);
    page.onHide();
    assert.ok(!page._acRetryTimer);
  });
}

test('用户在发现期间主动断开，迟到的失败不得重复关闭或重试', async t => {
  devicePage(t);
  let fail;
  t.mock.method(ble, 'discover', () => new Promise((resolve, reject) => { fail = reject; }));
  const close = t.mock.method(ble, 'disconnect');
  const pending = page._link(ble.deviceId, ble.deviceName, true);
  await new Promise(resolve => setImmediate(resolve));
  await page.onDisconnect();
  fail(new Error('late discovery'));
  await pending;
  assert.equal(close.mock.callCount(), 1);
  assert.ok(!page._acRetryTimer);
});

test('离页再返回或换链后，旧确认弹窗不能断开当前设备', async t => {
  devicePage(t);
  let confirm;
  wx.showModal = o => { confirm = o.success; };
  const close = t.mock.method(ble, 'disconnect');
  await page.onToggleScan();
  page.onHide();
  page._pageVisible = true;
  await confirm({ confirm: true });
  await page.onToggleScan();
  ble.sessionId++;
  await confirm({ confirm: true });
  assert.equal(close.mock.callCount(), 0);
  assert.equal(ble.connected, true);
});

test('断开完成晚于换链，保留新页面状态且不发起扫描', async t => {
  devicePage(t);
  let finish;
  t.mock.method(ble, 'disconnect', () => new Promise(resolve => { finish = resolve; }));
  const scan = t.mock.method(page, '_startScan', async () => {});
  const pending = page._disconnectThenScan();
  ble.sessionId++;
  ble.deviceId = 'next';
  page.setData({ connectedId: 'next', connected: true, loggedIn: true });
  finish({ closed: true });
  await pending;
  assert.equal(page.data.connectedId, 'next');
  assert.ok(page.data.connected && page.data.loggedIn);
  assert.equal(scan.mock.callCount(), 0);
});

test('断开后等待广播期间离页、换链或已另行扫描时取消旧扫描', async t => {
  devicePage(t);
  const scan = t.mock.method(page, '_startScan', async () => {});
  for (const reason of ['hidden', 'session', 'scan']) {
    linked(ble);
    page._pageVisible = true;
    onWait = async ms => {
      assert.equal(ms, 600);
      if (reason === 'hidden') { page.onHide(); page._pageVisible = true; }
      if (reason === 'session') ble.sessionId++;
      if (reason === 'scan') ble.stats.scanStarts++;
    };
    await page._disconnectThenScan();
    assert.equal(scan.mock.callCount(), 0, reason);
  }
});

test('正常确认后只启动一次扫描，不额外自动重连', async t => {
  devicePage(t);
  let confirm;
  wx.showModal = o => { confirm = o.success; };
  const scan = t.mock.method(page, '_startScan', async () => {});
  await page.onToggleScan();
  await confirm({ confirm: true });
  assert.equal(ble.connected, false);
  assert.equal(scan.mock.callCount(), 1);
  assert.ok(!page._acRetryTimer);
});

test('未确认断开时不启动扫描', async t => {
  devicePage(t);
  const scan = t.mock.method(page, '_startScan', async () => {});
  t.mock.method(ble, 'disconnect', async () => { ble.connected = false; return { closed: false }; });
  await page._disconnectThenScan();
  assert.equal(scan.mock.callCount(), 0);
});

test('仅靠探测确认关闭时，释放连接按钮并允许重新扫描', async t => {
  devicePage(t);
  page.setData({ connecting: ble.deviceId, reconnecting: true });
  t.mock.method(ble, 'disconnect', async () => {
    ble.connected = false;
    return { closed: true, eventSeen: false, probeGone: true };
  });
  const scan = t.mock.method(page, '_startScan', async () => {});
  await page._disconnectThenScan();
  assert.equal(page.data.connecting, '');
  assert.equal(page.data.reconnecting, false);
  assert.equal(scan.mock.callCount(), 1);
});

test('自动连接失败且未确认清理完成时提示手动检查，不重启观察', async t => {
  devicePage(t);
  t.mock.method(ble, 'discover', async () => { throw new Error('discover'); });
  t.mock.method(ble, 'disconnect', async () => { ble.connected = false; return { closed: false }; });
  await page._link(ble.deviceId, ble.deviceName, true);
  assert.match(page.data.errHint, /未确认/);
  assert.ok(!page._acRetryTimer);
});

test('断链后点选原设备会尝试连接，不会再次执行断开', async t => {
  devicePage(t);
  const id = ble.deviceId;
  ble._onConnState({ deviceId: id, connected: false });
  const connect = t.mock.method(page, '_link', async () => {});
  const close = t.mock.method(ble, 'disconnect');
  await page.onConnect({ currentTarget: { dataset: { id, name: ble.deviceName } } });
  assert.equal(connect.mock.callCount(), 1);
  assert.equal(close.mock.callCount(), 0);
});
