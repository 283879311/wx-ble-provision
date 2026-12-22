// 仅供短时 DATA 自测。手动开关不经过这里，原状态只属于开始测试的连接。
async function withLoopback(ble, protocol, run, cancelled) {
  const device = ble.deviceId;
  const session = ble.sessionId;
  function sameLink() {
    if (!device || !ble.connected || device !== ble.deviceId || session !== ble.sessionId) {
      throw new Error('原 BLE 会话已结束，请重新核对回环状态');
    }
  }
  function check() {
    sameLink();
    if (cancelled()) throw new Error('已离开调试页，回环测试中止');
  }
  async function read() {
    sameLink();
    const cfg = await protocol.configGet(['datapipe']);
    sameLink();
    const dp = cfg && cfg.datapipe;
    if (!dp || typeof dp.loopback !== 'boolean') throw new Error('未读到回环状态');
    return dp.loopback;
  }

  check();
  const original = await read();
  check();
  let failure;
  let result;
  try {
    if (!original) {
      const ack = await protocol.dataLoopback(true);
      check();
      if (!ack || ack.loopback !== true) throw new Error('设备未确认开启回环');
    }
    result = await run(check);
    check();
  } catch (err) {
    failure = err;
  } finally {
    // 开启请求超时也可能已经生效。只还原本次可能改变的状态，不重发测试。
    try {
      sameLink();
      if (!original) await protocol.dataLoopback(false);
      if (await read() !== original) throw new Error('回读值与测试前不一致');
    } catch (err) {
      const prior = failure ? failure.message + '。' : '';
      throw new Error(prior + '回环恢复未确认：' + err.message);
    }
  }
  if (failure) throw failure;
  check();
  return { result, original };
}

module.exports = { withLoopback };
