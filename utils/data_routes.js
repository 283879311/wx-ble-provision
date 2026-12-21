/**
 * 三通道数据路由纯逻辑（仅 UI 位图换算，不发送命令）。
 *
 * 固件 config.get(['datapipe']) 返回 saved/effective：
 *   data_route_uart1 / data_route_ble / data_route_mqtt 为 3 位目的位图
 *   目的位：UART1=1、BLE=2、MQTT=4
 * 六方向开关只编辑每个来源的两个“非自身”目的位；其它位（含未展示位）
 * 在保存时按原 saved 位图保留，未编辑的来源字段不下发。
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
    const n = Number(raw);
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

/** 计算本次保存 patch：只包含发生变化的来源字段；变化字段中未被 UI 表达的位按原 saved 值保留。 */
function buildPatch(baselineMasks, rows) {
  const base = normalizeMasks(baselineMasks);
  const patch = {};
  const expected = {};
  SOURCES.forEach(function (s) {
    const row = rows.filter(function (r) { return r.key === s.key; })[0];
    if (!row) return;
    let mask = base[s.key];
    s.dests.forEach(function (dest) {
      const bit = PORTS[dest];
      if (getRowFlag(row, dest)) mask |= bit;
      else mask &= ~bit;
    });
    expected[s.key] = mask;
    if (mask !== base[s.key]) patch[s.field] = mask;
  });
  return { patch: patch, expected: expected, changedFields: Object.keys(patch) };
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
  formatMasks: formatMasks,
  summarizeLabel: summarizeLabel,
};
