/**
 * 三通道数据路由纯逻辑（仅 UI 位图换算，不发送命令）。
 *
 * 固件 config.get(['datapipe']) 返回 saved/effective：
 *   data_route_uart1 / data_route_ble / data_route_mqtt 为 3 位目的位图
 *   目的位：UART1=1、BLE=2、MQTT=4
 * 六方向开关只编辑每个来源的两个“非自身”目的位；其它位（含未展示位）
 * 在保存前重新读取 saved 并保留未编辑的位，未编辑的来源字段不下发。
 */
const SOURCES = [
  { key: 'uart1', label: 'UART1', field: 'data_route_uart1', dests: ['ble', 'mqtt'] },
  { key: 'ble', label: 'BLE', field: 'data_route_ble', dests: ['uart1', 'mqtt'] },
  { key: 'mqtt', label: 'MQTT', field: 'data_route_mqtt', dests: ['uart1', 'ble'] },
];
const PORTS = { uart1: 1, ble: 2, mqtt: 4 };
const DEST_LABELS = { uart1: 'UART1', ble: 'BLE', mqtt: 'MQTT' };

function emptyRows() {
  return SOURCES.map(function (s) {
    return { key: s.key, label: s.label, toUart1: false, toBle: false, toMqtt: false };
  });
}

function normalizeMasks(src) {
  const out = {};
  SOURCES.forEach(function (s) {
    const raw = src && src[s.key] !== undefined ? src[s.key] : (src && src[s.field]);
    const n = raw;
    if (!Number.isInteger(n) || n < 0 || n > 7) {
      throw new Error('invalid route mask for ' + s.field + ': ' + raw);
    }
    out[s.key] = n;
  });
  return out;
}

function maskHas(mask, dest) {
  return (Number(mask) & PORTS[dest]) !== 0;
}

function rowsFromMasks(masks) {
  const norm = normalizeMasks(masks);
  return SOURCES.map(function (s) {
    return {
      key: s.key,
      label: s.label,
      toUart1: maskHas(norm[s.key], 'uart1'),
      toBle: maskHas(norm[s.key], 'ble'),
      toMqtt: maskHas(norm[s.key], 'mqtt'),
    };
  });
}

function getRowFlag(row, dest) {
  if (dest === 'uart1') return !!row.toUart1;
  if (dest === 'ble') return !!row.toBle;
  if (dest === 'mqtt') return !!row.toMqtt;
  return false;
}

function setRowFlag(row, dest, on) {
  if (dest === 'uart1') row.toUart1 = !!on;
  else if (dest === 'ble') row.toBle = !!on;
  else if (dest === 'mqtt') row.toMqtt = !!on;
  return row;
}

function toggle(rows, sourceKey, destKey, on) {
  const src = SOURCES.filter(function (s) { return s.key === sourceKey; })[0];
  if (!src || src.dests.indexOf(destKey) < 0) return rows;
  const out = rows.map(function (r) {
    return Object.assign({}, r);
  });
  const row = out.filter(function (r) { return r.key === sourceKey; })[0];
  if (row) setRowFlag(row, destKey, on);
  return out;
}

/** 只把与页面初值不同的目的位合并到最新 saved，避免回写其他客户端的旧值。 */
function buildPatch(baselineMasks, rows, latestMasks = baselineMasks) {
  const base = normalizeMasks(baselineMasks);
  const latest = normalizeMasks(latestMasks);
  const patch = {};
  const expected = {};
  const edits = {};
  SOURCES.forEach(function (s) {
    const row = rows.find(function (r) { return r.key === s.key; });
    let mask = latest[s.key];
    let changed = 0;
    s.dests.forEach(function (dest) {
      const on = getRowFlag(row, dest);
      if (on === maskHas(base[s.key], dest)) return;
      const bit = PORTS[dest];
      changed |= bit;
      mask = on ? mask | bit : mask & ~bit;
    });
    edits[s.key] = changed;
    expected[s.key] = mask;
    if (mask !== latest[s.key]) patch[s.field] = mask;
  });
  return { patch, edits, expected, changedFields: Object.keys(patch) };
}

function readDatapipe(cfg) {
  const dp = cfg && cfg.datapipe;
  if (!dp || !dp.saved || !dp.effective || typeof dp.loopback !== 'boolean' ||
      typeof dp.mqtt_exclusive !== 'boolean') throw new Error('设备未返回完整的路由状态');
  const saved = normalizeMasks(dp.saved);
  const effective = normalizeMasks(dp.effective);
  // 回环重写的是生效路由，UART 独占仍按保存路由判定。
  const expected = dp.loopback ? PORTS : saved;
  const issues = [];
  if (SOURCES.some(s => effective[s.key] !== expected[s.key])) {
    issues.push(dp.loopback ? '回环生效位图应为 1/2/4' : '保存值与生效值不一致');
  }
  const exclusive = maskHas(saved.mqtt, 'uart1') && !maskHas(saved.ble, 'uart1');
  if (exclusive !== dp.mqtt_exclusive) issues.push('MQTT 独占标志与保存位图不一致');
  return { saved, effective, issues, loopback: dp.loopback, exclusive: dp.mqtt_exclusive,
    mismatch: SOURCES.some(s => saved[s.key] !== effective[s.key]) };
}

function formatMasks(masks) {
  const m = normalizeMasks(masks);
  return 'UART1=' + m.uart1 + ' / BLE=' + m.ble + ' / MQTT=' + m.mqtt;
}

function summarizeLabel(sourceKey, destKey) {
  const src = SOURCES.filter(function (s) { return s.key === sourceKey; })[0];
  return (src ? src.label : sourceKey) + '→' + (DEST_LABELS[destKey] || destKey);
}

module.exports = {
  SOURCES: SOURCES,
  PORTS: PORTS,
  DEST_LABELS: DEST_LABELS,
  emptyRows: emptyRows,
  normalizeMasks: normalizeMasks,
  maskHas: maskHas,
  rowsFromMasks: rowsFromMasks,
  toggle: toggle,
  buildPatch: buildPatch,
  readDatapipe: readDatapipe,
  formatMasks: formatMasks,
  summarizeLabel: summarizeLabel,
};
