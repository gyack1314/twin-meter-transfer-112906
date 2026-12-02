// 双端流量计交付签收 —— 领域基础工具
// 只操作模拟水。所有体积单位在同一案例内一致（默认 m³ 当量）。

export const ROLE_OUT = 'out'; // 出端（下发侧，累计表）
export const ROLE_IN = 'in'; // 收端（实收侧，累计表）

export const LINE_DEFAULT = 'main';

// 事件类型 -> 中文语义（用于报告与依据）
export const EVENT_LABELS = {
  reset: '换表归零',
  open: '开始条件',
  start: '开始条件',
  closeIn: '收端关闭（止点条件）',
  closeOut: '出端关闭（止点条件）',
  close: '作业关闭（止点条件）',
  receive: '船端计数回传 / 签收',
  sign: '签收',
  confirm: '确认',
  reclaim: '清回实际回收',
  clear: '管线清空确认',
  clearBack: '清回完成确认',
  hold: '管内保留上下界观测',
  startNext: '下一单启动申请',
  reading: '表读数接入',
};

export function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

export function asNumber(value, field) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) {
    return Number(value);
  }
  throw new Error(`字段 ${field} 需要有限数值，收到：${JSON.stringify(value)}`);
}

/** 规范化保留区间 [lo, hi]，保证 0 <= lo <= hi。接受数组或 {lo,hi}。 */
export function normalizeHold(hold, field = 'hold') {
  if (hold == null) return null;
  let rawLo;
  let rawHi;
  if (Array.isArray(hold)) {
    if (hold.length < 2) {
      throw new Error(`${field} 必须是 [下界, 上界] 数组，收到：${JSON.stringify(hold)}`);
    }
    [rawLo, rawHi] = hold;
  } else if (typeof hold === 'object' && ('lo' in hold || 'hi' in hold)) {
    rawLo = hold.lo;
    rawHi = hold.hi;
  } else {
    throw new Error(`${field} 必须是 [下界, 上界] 数组或 {lo,hi} 对象，收到：${JSON.stringify(hold)}`);
  }
  let lo = asNumber(rawLo, `${field}.lo`);
  let hi = asNumber(rawHi, `${field}.hi`);
  if (lo < 0) lo = 0;
  if (hi < 0) hi = 0;
  if (lo > hi) [lo, hi] = [hi, lo];
  return { lo, hi };
}

/**
 * 已实际回收 amount 后重核保留区间。
 * h ∈ [lo,hi]，回收 q 为确定值 => 残余 h-q ∈ [lo-q, hi-q]，物理上截断到 >=0。
 * 这正是 case.control.confirmedAfterReclaim.remaining = [0,1] 的来源。
 */
export function subtractReclaim(hold, amount) {
  const h = normalizeHold(hold);
  const q = Math.max(0, asNumber(amount, 'reclaim'));
  if (!h) return null;
  return {
    lo: Math.max(0, h.lo - q),
    hi: Math.max(0, h.hi - q),
  };
}

export function intervalContains(point, interval) {
  return point >= interval.lo && point <= interval.hi;
}

export function intervalsEqual(a, b) {
  return !!a && !!b && a.lo === b.lo && a.hi === b.hi;
}

const ORDER_KEY_ALIASES = ['order', 'orderId', 'order_id', 'job', 'jobId', 'delivery'];
const DEVICE_KEY_ALIASES = ['device', 'meter', 'meterId', 'end', 'side'];
const AMOUNT_KEY_ALIASES = ['amount', 'volume', 'qty', 'quantity', 'count', 'value'];
const REF_KEY_ALIASES = ['ref', 'receiptId', 'receipt_id', 'confirmId', 'confirmationId', 'countId', 'id'];
const TIME_KEY_ALIASES = ['time', 'at', 't', 'timestamp', 'ts'];
const LINE_KEY_ALIASES = ['line', 'lineId', 'line_id', 'pipeline'];
const NEED_KEY_ALIASES = ['need', 'needs', 'nextNeeds', 'requested', 'demand', 'volume'];

function pick(obj, keys) {
  for (const key of keys) {
    if (obj[key] !== undefined && obj[key] !== null) return obj[key];
  }
  return undefined;
}

/**
 * 把数组元组或对象形式的事件归一化为统一结构。
 * 元组约定（与 inputs/case.json 一致）：
 *   ["reset", device, time, boot?]
 *   ["closeIn"|"closeOut"|"open"|"start", orderId, time?]
 *   ["receive"|"sign"|"confirm", orderId, amount, ref?, time?]
 *   ["reclaim", orderId, amount, time?]
 *   ["clear"|"clearBack", lineId?, amount?, time?]
 *   ["hold", lineId?, [lo,hi] | lo, hi?]
 *   ["startNext", orderId, needOrLine?, line?]
 *   ["reading", device, boot, time, total]
 */
export function normalizeEvent(raw, seq) {
  if (raw == null) throw new Error(`事件 #${seq} 为空`);
  if (Array.isArray(raw)) {
    const [type, ...rest] = raw;
    if (typeof type !== 'string') throw new Error(`事件 #${seq} 缺少类型：${JSON.stringify(raw)}`);
    const e = { seq, raw, type, time: undefined };
    switch (type) {
      case 'reset':
        e.device = rest[0];
        e.time = rest[1] === undefined ? undefined : asNumber(rest[1], 'reset.time');
        e.boot = rest[2] ?? undefined;
        break;
      case 'closeIn':
      case 'closeOut':
      case 'close':
      case 'stop':
      case 'open':
      case 'start':
        e.order = rest[0];
        e.time = rest[1] === undefined ? undefined : asNumber(rest[1], `${type}.time`);
        break;
      case 'receive':
      case 'sign':
      case 'confirm':
        e.order = rest[0];
        e.amount = rest[1] === undefined ? undefined : asNumber(rest[1], `${type}.amount`);
        e.ref = rest[2] ?? undefined;
        // 第 4 位可能是时间（若 ref 不是时间）
        if (rest[3] !== undefined && typeof rest[3] === 'number') e.time = asNumber(rest[3], `${type}.time`);
        break;
      case 'reclaim':
        e.order = rest[0];
        e.amount = rest[1] === undefined ? undefined : asNumber(rest[1], 'reclaim.amount');
        e.time = rest[2] === undefined ? undefined : asNumber(rest[2], 'reclaim.time');
        break;
      case 'clear':
      case 'clearBack':
        // ["clearBack", lineId?, amount?]
        if (typeof rest[0] === 'string') e.line = rest[0];
        if (typeof rest[1] === 'number') e.amount = rest[1];
        else if (typeof rest[0] === 'number') e.amount = rest[0];
        break;
      case 'hold': {
        // 支持：["hold",[lo,hi],time?] / ["hold",lineId,[lo,hi],time?] / ["hold",lineId,lo,hi,time?]
        let idx = 0;
        if (typeof rest[0] === 'string') {
          e.line = rest[0];
          idx = 1;
        }
        if (Array.isArray(rest[idx])) {
          e.hold = normalizeHold(rest[idx], 'hold');
          idx += 1;
        } else if (rest[idx] !== undefined && rest[idx + 1] !== undefined) {
          e.hold = normalizeHold([rest[idx], rest[idx + 1]], 'hold');
          idx += 2;
        }
        const last = rest[rest.length - 1];
        if (typeof last === 'number' && !Array.isArray(last) && idx < rest.length) {
          e.time = asNumber(last, 'hold.time');
        }
        break;
      }
      case 'startNext': {
        e.order = rest[0];
        if (typeof rest[1] === 'number') e.need = asNumber(rest[1], 'startNext.need');
        else if (typeof rest[1] === 'string') e.line = rest[1];
        if (typeof rest[2] === 'string') e.line = rest[2];
        if (typeof rest[2] === 'number') e.need = asNumber(rest[2], 'startNext.need');
        break;
      }
      case 'reading':
        e.device = rest[0];
        e.boot = rest[1];
        e.time = asNumber(rest[2], 'reading.time');
        e.total = asNumber(rest[3], 'reading.total');
        break;
      default:
        // 未知元组类型：保留原始数据，由服务层决定是否告警
        e.unknown = true;
    }
    return e;
  }
  if (typeof raw === 'object') {
    const type = String(pick(raw, ['type', 'kind', 'event']) ?? 'unknown');
    const e = { seq, raw, type };
    e.order = pick(raw, ORDER_KEY_ALIASES);
    e.device = pick(raw, DEVICE_KEY_ALIASES);
    e.amount = raw.amount !== undefined ? asNumber(pick(raw, AMOUNT_KEY_ALIASES), `${type}.amount`) : undefined;
    e.ref = pick(raw, REF_KEY_ALIASES);
    e.time = raw.time !== undefined ? asNumber(pick(raw, TIME_KEY_ALIASES), `${type}.time`) : undefined;
    e.line = pick(raw, LINE_KEY_ALIASES);
    e.need = raw.need !== undefined || raw.needs !== undefined || raw.nextNeeds !== undefined
      ? asNumber(pick(raw, NEED_KEY_ALIASES), `${type}.need`)
      : undefined;
    e.boot = pick(raw, ['boot', 'generation', 'gen']);
    e.total = raw.total !== undefined ? asNumber(raw.total, `${type}.total`) : undefined;
    if (Array.isArray(raw.hold)) e.hold = normalizeHold(raw.hold, 'hold');
    if (Array.isArray(raw.window)) e.window = { start: asNumber(raw.window[0]), end: asNumber(raw.window[1]) };
    if (raw.window && typeof raw.window === 'object') e.window = raw.window;
    return e;
  }
  throw new Error(`事件 #${seq} 必须是数组或对象：${JSON.stringify(raw)}`);
}

/**
 * 下一单启动闸门（值班员核对规则）。
 *
 * 依据：
 *  - limit 是“本轮新单体积 + 管内遗留量”的共同模拟容量上限；
 *  - 管内保留是区间 [lo,hi]，未知时不得假装为 0；
 *  - 是否已经清回决定放行状态；
 *  - 保守核对使用上界 hi：hi + need <= limit 才证明容量够。
 *
 * 返回 decision: approved | denied | deferred，以及逐条 checks（依据）。
 */
export function evaluateStartGate({ limit, hold, need, reclaimedTotal = 0, clearAsserted = false, hasClearEvent = false }) {
  const checks = [];
  const warnings = [];
  const limitNum = asNumber(limit, 'limit');
  const needNum = asNumber(need, 'nextNeeds');
  const h = normalizeHold(hold, 'hold');

  // 1) 容量核对（保守上界）
  if (!h) {
    checks.push({
      code: 'retention_unknown',
      severity: 'block',
      passed: false,
      message: '管内保留量没有上下界凭据，无法证明新单与遗留量之和不超过共同容量',
    });
    return {
      decision: 'deferred',
      allowed: false,
      checks,
      warnings,
      snapshot: { limit: limitNum, need: needNum, retention: null },
      reasons: ['retention_unknown'],
    };
  }

  const worstTotal = h.hi + needNum;
  const bestTotal = h.lo + needNum;
  const capacityPass = worstTotal <= limitNum;
  checks.push({
    code: 'capacity_worst_case',
    severity: 'error',
    passed: capacityPass,
    message: capacityPass
      ? `保守容量核对通过：管内上界 ${h.hi} + 新单需求 ${needNum} = ${worstTotal} <= limit ${limitNum}`
      : `容量不足：管内上界 ${h.hi} + 新单需求 ${needNum} = ${worstTotal} > limit ${limitNum}（乐观下界合计 ${bestTotal}）`,
    detail: { hold: h, need: needNum, limit: limitNum, worstTotal, bestTotal },
  });

  // 2) 清回状态
  let clearanceState;
  if (clearAsserted || hasClearEvent || h.hi === 0) {
    clearanceState = h.hi === 0 && !clearAsserted ? 'empty_proven' : 'cleared';
  } else if (reclaimedTotal > 0) {
    clearanceState = 'partially_cleared';
  } else if (h.hi > 0) {
    clearanceState = 'not_cleared';
  } else {
    clearanceState = 'empty_proven';
  }
  const clearancePass = clearanceState !== 'not_cleared';
  checks.push({
    code: 'clearance_status',
    severity: 'error',
    passed: clearancePass,
    message: {
      empty_proven: '管内保留区间为 [0,0]，已证明无遗留',
      cleared: '已有清空/清回完成凭据，管线可复用',
      partially_cleared: `已办理清回回收 ${reclaimedTotal}，重核残余区间 [${h.lo},${h.hi}]，未证明完全清空`,
      not_cleared: `管内仍有保留 [${h.lo},${h.hi}] 且没有清回/清空凭据，不能占用同一管线`,
    }[clearanceState],
    detail: { clearanceState, reclaimedTotal },
  });

  if (clearanceState === 'partially_cleared' && h.hi > 0) {
    warnings.push(`残余保留上界 ${h.hi} 仍占用容量；本次按保守上界核对，启动后需继续核销`);
  }
  if (capacityPass && worstTotal === limitNum) {
    warnings.push(`容量恰好占满（${worstTotal}=limit ${limitNum}），没有余量`);
  }

  let decision;
  if (!capacityPass || !clearancePass) {
    decision = 'denied';
  } else {
    decision = 'approved';
  }
  return {
    decision,
    allowed: decision === 'approved',
    checks,
    warnings,
    clearanceState,
    snapshot: { limit: limitNum, need: needNum, retention: { ...h }, worstTotal, bestTotal },
    reasons: checks.filter((c) => !c.passed).map((c) => c.code),
  };
}

/** 生成稳定的依据 id。 */
let basisCounter = 0;
export function basisId(prefix = 'B') {
  basisCounter += 1;
  return `${prefix}-${String(basisCounter).padStart(4, '0')}`;
}

export function resetBasisCounter() {
  basisCounter = 0;
}

export function deepEqualArray(a, b) {
  return Array.isArray(a) && Array.isArray(b) && a.length === b.length &&
    a.every((v, i) => v === b[i]);
}
