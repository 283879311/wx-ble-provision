// node tools/t4-pipeline-selftest.js
// 用真实协议层和 CMD 重组器，只模拟蓝牙收发。无需设备。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const BleManager = require('../utils/ble');
const Protocol = require('../utils/protocol');
const { utf8Encode, utf8Decode } = require('../utils/bytes');
const { sleep } = require('../utils/util');
const { CHECKS, runCheck, buildReport, skipRest, pass } = require('../utils/acceptance');

function fixture(modes) {
  const ble = new BleManager();
  ble.deviceId = 'test';
  ble.sessionId = 1;
  ble.connected = true;
  ble._channelOf.cmd = 'CMD_TX';
  const protocol = new Protocol(ble);
  const requests = [];
  const gaps = [];
  let round = -1;
  let finish;
  const notify = bytes => {
    for (let i = 0; i < bytes.length; i += 20) {
      ble._onValue({ characteristicId: 'cmd', value: bytes.slice(i, i + 20).buffer });
    }
  };
  ble.write = async (key, bytes) => {
    const req = JSON.parse(utf8Decode(bytes));
    requests.push(req);
    if (req.cmd === 'config.get') {
      round++;
      const data = { network: { sta_ssid: 'test' }, pad: 'x'.repeat(1024) };
      const response = utf8Encode(JSON.stringify({ id: req.id, ok: true, data }) + '\n');
      if (modes[round] === 'instant') {
        notify(response);
        return;
      }
      // 第一片甚至能先于微信写完成回调到达。仅等固定的 60ms 会绕开节流。
      notify(response.slice(0, 20));
      finish = () => notify(response.slice(20));
      await sleep(80);
      return;
    }
    gaps.push(Date.now() - protocol.lastDispatchAt);
    const mode = modes[round];
    const code = mode === 'limit' ? 'rate_limited' : 'not_found';
    const error = { id: req.id, ok: false, error: { code } };
    if (mode === 'late-write') finish();
    setImmediate(() => {
      // 直接投递已解析的第二条响应，以模拟错误的回包顺序。
      if (mode === 'reversed') ble.emit('message', error);
      if (mode !== 'late-write') finish();
      if (mode !== 'reversed') notify(utf8Encode(JSON.stringify(error) + '\n'));
      if (mode === 'stray') ble.emit('message', { id: 'other', ok: true });
      if (mode === 'partial') notify(utf8Encode('{"unfinished":'));
    });
  };
  return { ble, protocol, requests, gaps };
}

test('写完并出现分片才插入命令，真实协议层执行节流', async () => {
  const ctx = fixture(['normal']);
  const r = await runCheck('pipeline', ctx);
  assert.equal(r.status, 'pass', r.detail);
  assert.deepEqual(ctx.requests.map(r => r.cmd), ['config.get', 'operation.get']);
  assert.ok(ctx.gaps[0] >= 200 && ctx.gaps[0] < 1000);
  assert.match(r.detail, /config.get id=1.*operation.get id=2.*FIFO/);
});

test('首次限流重新发起整组，保留两轮顺序和请求 id', async () => {
  const ctx = fixture(['limit', 'normal']);
  const r = await runCheck('pipeline', ctx);
  assert.equal(r.status, 'pass', r.detail);
  assert.deepEqual(ctx.requests.map(r => r.cmd), ['config.get', 'operation.get', 'config.get', 'operation.get']);
  assert.match(r.detail, /id=1.*id=2.*rate_limited.*id=3.*id=4.*not_found/);
  assert.equal(ctx.protocol.snapshot().pending, 0);
});

for (const mode of ['limit', 'instant', 'late-write']) {
  test('连续两轮无窗口只记 EXPECTED，停止补测 ' + mode, async () => {
    const ctx = fixture([mode, mode]);
    const r = await runCheck('pipeline', ctx);
    assert.equal(r.status, 'expected', r.detail);
    assert.match(r.detail, /FIFO 未覆盖/);
    assert.equal(ctx.requests.filter(r => r.cmd === 'config.get').length, 2);
    if (mode === 'instant') assert.equal(ctx.requests.length, 2);
  });
}

for (const [mode, reason] of [['reversed', /违反 FIFO/], ['stray', /未匹配/], ['partial', /残留/]]) {
  test('真实异常直接失败，不补跑掩盖 ' + mode, async () => {
    const ctx = fixture([mode]);
    const r = await runCheck('pipeline', ctx);
    assert.equal(r.status, 'fail', r.detail);
    assert.match(r.detail, reason);
    assert.equal(ctx.requests.length, 2);
  });
}

test('20:30 报告回放，19 项 P0 计数闭合，结论提示未覆盖项', () => {
  const rows = skipRest('前置未满足').map((r, i) => Object.assign(r, { no: i + 1 },
    r.manual ? {} : r.id === 'pipeline' ? {status: 'expected', detail: 'FIFO 未覆盖'} : pass('完整')));
  assert.equal(rows.length, CHECKS.length);
  const report = buildReport(rows, { mode: 'full' });
  assert.match(report, /P0（T4-A 功能项 19 项）：PASS 14 \/ EXPECTED 1 \/ FAIL 0 \/ NOT_RUN 3 \/ INCOMPLETE 0 \/ BLOCKED 1/);
  assert.match(report, /T4 结论：自动回归 16\/17 通过。不可签收.*EXPECTED.*8\.长响应期间发命令/);
});
