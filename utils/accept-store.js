/**
 * 验收结果摘要（跨页留存）。
 *
 * 只存计数与结论，**不存完整报告**：报告动辄几 KB，storage 单键 1MB /
 * 总量 10MB 看着够，但和配网历史、口令记忆共用，留底很快会顶到上限。
 * 完整报告仍然走「复制」到剪贴板。
 */

const KEY = 'accept_summary_v1';

function readAll() {
  try {
    const v = wx.getStorageSync(KEY);
    return v && typeof v === 'object' ? v : {};
  } catch (e) {
    return {};
  }
}

/**
 * @param {string} mod 't4' | 't5' | 'stress'
 * @param {Object} summary {pass, expected, fail, skip|other, verdict, verdictKind, ...}
 */
function save(mod, summary) {
  const all = readAll();
  all[mod] = Object.assign({}, summary, { at: Date.now() });
  try {
    wx.setStorageSync(KEY, all);
  } catch (e) {
    /* 存储满或序列化失败：摘要只是便利功能，不影响验收本身 */
  }
  return all[mod];
}

function get(mod) {
  const all = readAll();
  return all[mod] || null;
}

function readAllSafe() {
  return readAll();
}

function clear() {
  try {
    wx.removeStorageSync(KEY);
  } catch (e) {
    /* ignore */
  }
}

// 完整回归的绿色标记只表示自动项全部通过。签收结论独立显示。
function fullRegressionLine(s) {
  let { autoPassed, autoTotal, signoffKind } = s;
  let kind = s.verdictKind;
  if (autoTotal === undefined) {
    // 兼容旧摘要：当时 verdictKind 混入了人工待办，只有结论首句保存了自动项分母。
    const score = /^自动回归 (\d+)\/(\d+) 通过。/.exec(s.verdict || '');
    if (!score || Number(score[1]) !== s.pass) return null;
    autoPassed = Number(score[1]);
    autoTotal = Number(score[2]);
    signoffKind = s.verdictKind;
    kind = s.fail > 0 ? 'fail' : autoPassed === autoTotal && s.fail === 0 ? 'ok' : 'warn';
  }
  if (!Number.isInteger(autoTotal) || autoTotal <= 0 || !Number.isInteger(autoPassed) ||
      autoPassed < 0 || autoPassed > autoTotal) return null;
  const state = kind === 'ok' ? '通过' : kind === 'fail' ? '失败' : '未完成';
  return {
    text: '自动回归 ' + autoPassed + '/' + autoTotal + ' ' + state,
    kind, at: s.at || 0,
    signoff: signoffKind === 'ok' ? 'T4-A 可签收' : 'T4-A 签收条件未满足，详见本轮报告',
    signoffKind,
  };
}

/** 摘要一行文案，hub 用 */
function lineOf(mod) {
  const s = get(mod);
  if (!s) return { text: '尚未运行', kind: 'idle', at: 0 };
  if (mod === 't4' && s.mode === 'full' && !s.partial) {
    const line = fullRegressionLine(s);
    if (line) return line;
  }
  if (mod === 't4' || mod === 'gateway') {
    const kind = s.verdictKind || 'warn';
    const state = kind === 'fail' ? '失败' : kind === 'ok' ? '通过' : '待核验';
    return { text: (s.label || '上次测试') + ' · ' + state, kind, at: s.at || 0 };
  }
  if (mod === 'stress') {
    const parts = [];
    if (s.verdict) parts.push(s.verdict);
    if (s.sent !== undefined) parts.push('发 ' + s.sent + ' 帧');
    if (s.received !== undefined) parts.push('收 ' + s.received + ' 帧');
    return {
      text: parts.join(' · ') || '有记录',
      kind: s.verdict === 'PASS' ? 'ok' : s.verdict === 'FAIL' ? 'fail' : 'warn',
      at: s.at || 0,
    };
  }
  const fail = s.fail || 0;
  const pass = s.pass || 0;
  const exp = s.expected || 0;
  return {
    text: pass + 'P / ' + exp + 'E / ' + fail + 'F',
    kind: fail > 0 ? 'fail' : exp > 0 ? 'warn' : pass > 0 ? 'ok' : 'idle',
    at: s.at || 0,
  };
}

module.exports = { KEY, save, get, readAll: readAllSafe, clear, lineOf };
