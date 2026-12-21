/**
 * UART 运行态显示辅助：纯函数，供 uartcfg 页面与 Node 基础自测复用。
 * 固件 uart.runtime 顶层保留保存值，active 为驱动实际快照（波特率允许时钟分频近似）。
 */
const PARITY = [
  { label: 'None', text: 'none', value: 0 },
  { label: 'Even', text: 'even', value: 2 },
  { label: 'Odd', text: 'odd', value: 3 },
];

function parityIndex(text) {
  for (let i = 0; i < PARITY.length; i++) {
    if (PARITY[i].text === text) return i;
  }
  return 0;
}

function parityValue(text) {
  for (let i = 0; i < PARITY.length; i++) {
    if (PARITY[i].text === text) return PARITY[i].value;
  }
  const n = Number(text);
  return [0, 2, 3].indexOf(n) >= 0 ? n : null;
}

function frameText(v) {
  return (v.baudrate !== undefined ? v.baudrate : '-') + ' ' +
    (v.frame || ((v.data_bits !== undefined ? v.data_bits : '-') + 'N' + (v.stop_bits !== undefined ? v.stop_bits : '-')));
}

/** 时钟分频允许的波特率近似差（例如 115200 实读 115201） */
function baudNear(active, saved) {
  if (!(saved > 0) || !(active > 0)) return false;
  return Math.abs(active - saved) <= Math.max(2, Math.floor(saved * 0.02));
}

function buildRuntimeRows(u, rt, rtErr) {
  const rows = [];
  const saved = u || {};
  const parityChar = saved.uart_parity_mode === 'none' ? 'N' : saved.uart_parity_mode === 'even' ? 'E' : saved.uart_parity_mode === 'odd' ? 'O' : '-';
  const savedFrame = saved.uart_baudrate !== undefined
    ? saved.uart_baudrate + ' ' + (saved.uart_data_bits !== undefined ? saved.uart_data_bits : '-') +
      parityChar + (saved.uart_stop_bits !== undefined ? saved.uart_stop_bits : '-')
    : '-';
  rows.push({ k: '保存参数', v: savedFrame + '（GPIO' + (saved.uart_rx_gpio !== undefined ? saved.uart_rx_gpio : '-') + '/' + (saved.uart_tx_gpio !== undefined ? saved.uart_tx_gpio : '-') + '）' });
  if (rtErr) {
    rows.push({ k: '运行态', v: '读取失败：' + (rtErr.text || rtErr.code || rtErr), tone: 'err' });
    return rows;
  }
  if (!rt) {
    rows.push({ k: '运行态', v: '尚未读取' });
    return rows;
  }
  rows.push({ k: '运行态可用', v: rt.runtime_available ? '是' : '否' });
  rows.push({ k: '驱动安装', v: rt.runtime_available ? (rt.driver_installed ? '已安装' : '未安装') : '-' });
  if (rt.active && typeof rt.active === 'object') {
    const a = rt.active;
    const parityOk = parityValue(saved.uart_parity_mode) === Number(a.parity);
    const frameOk = Number(saved.uart_data_bits) === Number(a.data_bits) &&
      Number(saved.uart_stop_bits) === Number(a.stop_bits) && parityOk;
    const baudOk = baudNear(Number(a.baudrate), Number(saved.uart_baudrate));
    rows.push({
      k: '驱动实际参数',
      v: a.baudrate + ' ' + (a.frame || ((a.data_bits || '-') + 'N' + (a.stop_bits || '-'))) +
        (frameOk && baudOk ? '（与保存一致）' : (frameOk ? '（波特率有分频差）' : '（与保存不一致）')),
      tone: frameOk ? (baudOk ? '' : 'warn') : 'err',
    });
  } else {
    rows.push({ k: '驱动实际参数', v: 'active=null', tone: rt.runtime_available && rt.driver_installed ? 'warn' : '' });
  }
  if (rt.last_apply_error) rows.push({ k: '最近应用错误', v: String(rt.last_apply_error), tone: 'err' });
  rows.push({ k: 'RX 序号', v: rt.rx_sequence !== undefined ? String(rt.rx_sequence) : '-' });
  rows.push({ k: 'TX 序号', v: rt.tx_sequence !== undefined ? String(rt.tx_sequence) : '-' });
  const parts = [];
  if (rt.last_bytes_sent !== undefined) parts.push(String(rt.last_bytes_sent) + ' B');
  if (rt.last_tx_encoding) parts.push(String(rt.last_tx_encoding));
  if (rt.last_tx_preview) parts.push('「' + String(rt.last_tx_preview) + '」');
  if (rt.last_send_at_ms) parts.push('@' + String(rt.last_send_at_ms) + 'ms');
  const hasLast = (rt.last_send_at_ms && Number(rt.last_send_at_ms) > 0) ||
    (rt.last_bytes_sent && Number(rt.last_bytes_sent) > 0) || !!rt.last_tx_preview;
  rows.push({ k: '最近发送', v: hasLast && parts.length ? parts.join(' · ') : '尚无发送记录' });
  return rows;
}

module.exports = { PARITY, parityIndex, parityValue, frameText, baudNear, buildRuntimeRows };
