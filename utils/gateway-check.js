// AT-04 配置验收。位图只证明配置，六个方向的实际收发另由对端取证。
const PORTS = ['UART1', 'BLE', 'MQTT'];
const ROUTES = ['data_route_uart1', 'data_route_ble', 'data_route_mqtt'];
const SERIAL = ['uart_baudrate', 'uart_data_bits', 'uart_parity_mode', 'uart_stop_bits'];
const PARITY = { none: 0, even: 2, odd: 3 };

function masks(obj) {
  const values = ROUTES.map(k => obj && obj[k]);
  if (!values.every(n => Number.isInteger(n) && n >= 0 && n <= 7)) throw new Error('路由字段缺失或位图超出 0–7');
  return values;
}

function serial(u) {
  if (!u || !Number.isInteger(u.uart_baudrate) || u.uart_baudrate < 1 || u.uart_baudrate > 4000000 ||
      ![5, 6, 7, 8].includes(u.uart_data_bits) || ![1, 2].includes(u.uart_stop_bits) ||
      !Object.keys(PARITY).includes(u.uart_parity_mode)) throw new Error('UART 参数缺失或取值无效');
  return SERIAL.map(k => u[k]);
}

function frame(v) {
  return v[0] + ' ' + v[1] + ({ none: 'N', even: 'E', odd: 'O' }[v[2]] || '?') + v[3];
}

function directions(saved, effective) {
  const rows = [];
  PORTS.forEach((from, i) => PORTS.forEach((to, j) => {
    if (i !== j) rows.push({
      label: from + ' → ' + to, src: i, bit: 1 << j,
      saved: !!(saved[i] & (1 << j)), active: !!(effective[i] & (1 << j)),
    });
  }));
  return rows;
}

function diff(kind, from, to) {
  const fields = kind === 'route' ? ROUTES : SERIAL;
  const patch = {};
  fields.forEach((key, i) => {
    if (from[i] !== to[i]) patch[key] = to[i];
  });
  const candidate = {};
  fields.forEach((key, i) => { candidate[key] = to[i]; });
  if (kind === 'route') masks(candidate);
  else serial(candidate);
  return patch;
}

function inspect(cfg, rt) {
  const dp = cfg && cfg.datapipe;
  if (!dp || typeof dp.loopback !== 'boolean' || typeof dp.mqtt_exclusive !== 'boolean') {
    throw new Error('缺少 datapipe 回环或独占状态，请确认固件支持网关配置');
  }
  const route = masks(dp.saved);
  const active = masks(dp.effective);
  const uart = serial(cfg.uart);
  const routeErrors = [];
  const uartErrors = [];
  const target = dp.loopback ? [1, 2, 4] : route;
  if (target.some((v, i) => v !== active[i])) routeErrors.push('生效位图应为 ' + target.join('/'));
  const exclusive = !!(route[2] & 1) && !(route[1] & 1);
  if (dp.mqtt_exclusive !== exclusive) routeErrors.push('MQTT 独占标志与保存位图不符');
  const matchFrame = p => p && p.data_bits === uart[1] && p.parity === PARITY[uart[2]] && p.stop_bits === uart[3];
  if (!matchFrame(rt) || rt.baudrate !== uart[0]) uartErrors.push('uart.runtime 顶层与配置不一致');
  const a = rt && rt.active;
  if (!rt || rt.runtime_available !== true || rt.driver_installed !== true || !a) {
    uartErrors.push('未取得已安装驱动的实际参数');
  } else {
    if (!matchFrame(a)) uartErrors.push('驱动帧格式不一致');
    // 与 PC03 串口页一致，时钟分频允许 ±2%，最低容差 2 baud。
    if (!Number.isInteger(a.baudrate) || a.baudrate < 1 ||
        Math.abs(a.baudrate - uart[0]) > Math.max(2, Math.floor(uart[0] * 0.02))) uartErrors.push('驱动波特率超出容差');
    if (rt.last_apply_error) uartErrors.push('UART 应用失败 ' + rt.last_apply_error);
  }
  const driver = a ? frame([a.baudrate, a.data_bits, {0:'none', 2:'even', 3:'odd'}[a.parity], a.stop_bits]) : '不可用';
  return {
    route, active, uart, driver, loopback: dp.loopback, exclusive: dp.mqtt_exclusive,
    routeErrors, uartErrors, errors: routeErrors.concat(uartErrors),
    rows: directions(route, active), savedFrame: frame(uart),
  };
}

function same(a, b) {
  return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => v === b[i]);
}

async function read(ctx) {
  const { ble, protocol } = ctx;
  const session = ble.sessionId;
  const id = ble.deviceId;
  function assertSession() {
    if (!ble.connected || !id || ble.deviceId !== id || ble.sessionId !== session) throw new Error('设备或会话已变更，请重新核验');
  }
  assertSession();
  const info = await protocol.deviceInfo();
  assertSession();
  if (!info || !info.device_id) throw new Error('未取得 device_id，无法关联验收记录');
  const cfg = await protocol.configGet(['datapipe', 'uart']);
  assertSession();
  const rt = await protocol.uartRuntime();
  assertSession();
  return Object.assign(inspect(cfg, rt), {
    device: info.device_id, id, session, build: info.build_sha || info.firmware || '未知版本',
  });
}

module.exports = { inspect, read, diff, frame, directions, same };
