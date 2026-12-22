// 回环属于 BLE 会话，断连后由固件退出。旧任务不能写入新会话。
async function read(protocol) {
  const cfg = await protocol.configGet(['datapipe']);
  const dp = cfg && (cfg.datapipe || cfg.data);
  const value = dp && dp.loopback;
  if (typeof value === 'boolean') return value;
  if (value && typeof value.enabled === 'boolean') return value.enabled;
  throw new Error('未取得 datapipe.loopback，未确认设备回环状态');
}

async function begin(ctx, enabled) {
  const { ble, protocol } = ctx;
  const session = ble.sessionId;
  const device = ble.deviceId;
  function checkSession() {
    if (!ble.connected || session !== ble.sessionId || device !== ble.deviceId) {
      throw new Error('原 BLE 会话已结束，无法核验回环状态');
    }
  }
  const original = await read(protocol);
  checkSession();
  async function restore() {
    checkSession();
    await protocol.dataLoopback(original);
    checkSession();
    const actual = await read(protocol);
    checkSession();
    if (actual !== original) throw new Error('回环回读不符，期望 ' + original + '，实际 ' + actual);
    return '回环已还原并核验为 ' + (original ? '开' : '关');
  }
  try {
    const result = await protocol.dataLoopback(enabled);
    checkSession();
    if (result && typeof result.loopback === 'boolean' && result.loopback !== enabled) {
      throw new Error('设备未切换回环状态');
    }
    return restore;
  } catch (error) {
    // 设置超时也可能已经生效。
    try { await restore(); } catch (e) { throw new Error(error.message + '，还原失败 ' + e.message); }
    throw error;
  }
}

module.exports = { read, begin };
