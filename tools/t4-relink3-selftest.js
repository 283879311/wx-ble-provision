// node tools/t4-relink3-selftest.js
// 沿用真实 ensureLink，模拟扫描结果与耗时。无需设备或适配器。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { runCheck, buildReport, skipRest, pass, verdictOf } = require('../utils/acceptance');

function fixture(t, windows, options = {}) {
  let now = 10000;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(global, 'setTimeout', (fn, ms) => {
    now += ms;
    return setImmediate(fn);
  });
  const target = { deviceId: 'A', name: 'IotHubBLE-C8E4', exact: true };
  const counters = { sessionId: 3, scanStarts: 4, scanFailures: 2 };
  const protocol = {
    loggedIn: true,
    stats: { authLogins: 4, authRetries: 0 },
    async deviceInfo() { return { device_id: 'IotHub-C8E4' }; },
    async deviceStatus() {
      now += 100;
      return { ble: { connected: true, adv_retry_count: 0 } };
    },
    async login() {
      if (!options.noLogin) this.stats.authLogins++;
      this.loggedIn = true;
      return { expires_in: 600 };
    },
    async networkStatus() {
      now += 150;
      if (options.authRetry) this.stats.authRetries++;
      if (options.bizFail) throw Object.assign(new Error('timeout'), {code: 'timeout'});
    },
    tokenRemaining: () => 600,
  };
  const ble = {
    ...target, connected: true, available: true,
    lastTarget: () => target,
    snapshot: () => ({ ...counters }),
    async disconnect() {
      now += 50;
      if (options.reuse) return;
      this.connected = false;
      protocol.loggedIn = false;
    },
    async findDevice(o) {
      counters.scanStarts++;
      const result = windows.shift();
      if (result === 'miss') {
        now += o.timeout;
        return null;
      }
      if (result === 'error') {
        counters.scanFailures++;
        counters.lastScanError = 'ble_10008';
        throw Object.assign(new Error('启动失败'), { code: 'ble_10008' });
      }
      now += 1000;
      return target;
    },
    async connect() {
      now += 1332;
      counters.sessionId++;
      this.connected = true;
    },
    async discover() { return { total: 4, chars: { DATA_TX: {} } }; },
    async subscribe() {},
    async resetAdapter() {
      now += 1000;
      if (options.resetThrows) throw Object.assign(new Error('failed'), { code: 'ble_10001' });
      return options.resetFailed ? { ok: false, code: 'ble_10001' } : { ok: true };
    },
  };
  return { ble, protocol, target, roundGapMs: 6000 };
}

test('21:07 场景：原两窗超时，重置后第二窗命中，保留所有阶段', async t => {
  const ctx = fixture(t, ['miss','miss','miss','hit','hit','hit']);
  const result = await runCheck('relink3', ctx);
  assert.equal(result.state, 'pass', result.detail);
  assert.deepEqual(result.extra, { scans: 6, missedWindows: 3, apiErrors: 0, adapterResets: 1 });
  assert.match(result.detail, /#1 全轮 43632ms.*首次建链 26000ms.*resetAdapter 1000ms.*再次建链 16332ms.*扫描 4 次/);
  assert.match(result.detail, /#2 全轮 2632ms.*扫描 1 次.*#3 全轮 2632ms/);
  assert.equal(result.ms, 43632 + 2632 * 2 + 12000);
  const rows = skipRest('人工待办').map(r => r.manual ? r : r.id === result.id ? result : Object.assign(r, pass('ok')));
  const v = verdictOf(rows, {mode:'full'});
  assert.match(v.text, /17\/17 通过。#21 调用 resetAdapter 1 次。不可签收/);
  assert.ok(buildReport(rows, {mode:'full'}).includes(v.text));
  assert.match(verdictOf([result], {mode:'full', partial:true}).text, /#21 调用 resetAdapter 1 次/);
});

test('普通复扫不触发重置，不计为接口报错，忽略此前累计错误', async t => {
  const result = await runCheck('relink3', fixture(t, ['miss','hit','hit','hit']));
  assert.equal(result.state,'pass');
  assert.deepEqual(result.extra, { scans: 4, missedWindows: 1, apiErrors: 0, adapterResets: 0 });
  assert.doesNotMatch(verdictOf([result], {mode:'full', partial:true}).text,/resetAdapter/);
});

test('重置前后均超时，仍为 INCOMPLETE，完整计入四个窗口', async t => {
  const r = await runCheck('relink3', fixture(t, Array(4).fill('miss')));
  assert.equal(r.state,'incomplete');
  assert.deepEqual(r.extra,{ scans: 4, missedWindows: 4, apiErrors: 0, adapterResets: 1 });
  assert.match(r.detail,/重启后扫描仍超时/);
});

test('启动接口报错不算完整扫描窗口', async t => {
  const r = await runCheck('relink3', fixture(t, ['hit','miss','error']));
  assert.equal(r.state,'fail');
  assert.deepEqual(r.extra,{ scans: 3, missedWindows: 1, apiErrors: 1, adapterResets: 0 });
  assert.match(r.detail,/#1 全轮.*#2 全轮.*ble_10008/);
});

test('重置接口返回失败后再次建链成功，不声称重启已成功', async t => {
  const r = await runCheck('relink3', fixture(t, ['miss','miss','hit'], {resetFailed:true}));
  assert.equal(r.state,'pass');
  assert.match(r.detail,/未确认成功 ble_10001.*后续重连成功/);
  assert.doesNotMatch(r.detail,/经 resetAdapter 恢复/);
});

test('重置抛错保留错误码，不虚构第二次建链', async t => {
  const r = await runCheck('relink3', fixture(t, ['miss','miss'], {resetThrows:true}));
  assert.equal(r.state,'incomplete');
  assert.match(r.detail,/ble_10001/);
  assert.doesNotMatch(r.detail,/再次建链/);
});

for (const opt of ['reuse','noLogin','bizFail','authRetry']) {
  test('缺少会话证据或业务异常不能记为通过 ' + opt, async t => {
    const r = await runCheck('relink3', fixture(t, ['hit'], {[opt]:true}));
    assert.equal(r.state, ['reuse','noLogin'].includes(opt) ? 'incomplete' : 'fail',r.detail);
    assert.match(r.detail,/#1 全轮/);
  });
}
