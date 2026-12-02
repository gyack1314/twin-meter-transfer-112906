// 累计表接入与计数区间台账。
// 核心纪律：
//  - 累计表只在同一“计数代次”（boot）内做差；换表归零由 reset 事件绑定新代次；
//  - interval 左闭右开 [start,end)；
//  - 不同采样频率只影响区间粒度，不影响真实流量；
//  - 窗口边缘落在两个采样点之间时，没有起止条件凭据就不得拆段。

import { asNumber, basisId } from './domain.mjs';

/**
 * 由一批原始读数构建某一端（或某块表）的代次台账。
 *
 * @param {Array<object>} readings 读数 {time,total,boot,flowed?,source?}
 * @param {object} opts { device, resetEvents: 归一化后的 reset 事件 }
 */
export function buildMeterLedger(readings = [], { device = 'meter', resetEvents = [] } = {}) {
  const anomalies = [];
  const points = [];
  readings.forEach((r, i) => {
    try {
      points.push({
        device: r.device ?? device,
        boot: r.boot ?? r.generation ?? 'gen-0',
        time: asNumber(r.time, `readings[${i}].time`),
        total: asNumber(r.total, `readings[${i}].total`),
        flowed: r.flowed,
        source: r.source ?? `reading:${device}:${i}`,
        raw: r,
      });
    } catch (error) {
      anomalies.push({ code: 'invalid_reading', index: i, message: error.message });
    }
  });

  // 按计数代次分组（reset 绑定代次；跨代次绝不相减）
  const byGeneration = new Map();
  for (const p of points) {
    const key = String(p.boot);
    if (!byGeneration.has(key)) byGeneration.set(key, []);
    byGeneration.get(key).push(p);
  }

  const generations = [];
  const intervals = [];

  for (const [boot, genPoints] of byGeneration) {
    genPoints.sort((a, b) => (a.time - b.time) || (a.total - b.total));
    // 去掉同一时刻同一累计值的重复上报（设备重发）
    const deduped = [];
    for (const p of genPoints) {
      const last = deduped[deduped.length - 1];
      if (last && last.time === p.time && last.total === p.total) {
        anomalies.push({
          code: 'duplicate_reading',
          device,
          generation: boot,
          time: p.time,
          message: `代次 ${boot} 在 t=${p.time} 的读数 ${p.total} 重复上报，已去重`,
        });
        continue;
      }
      deduped.push(p);
    }

    const genIntervals = [];
    for (let i = 0; i + 1 < deduped.length; i += 1) {
      const a = deduped[i];
      const b = deduped[i + 1];
      if (a.time === b.time) {
        anomalies.push({
          code: 'same_time_conflict',
          device,
          generation: boot,
          time: a.time,
          message: `代次 ${boot} 在同一时刻 t=${a.time} 有两个不同累计值 ${a.total} / ${b.total}`,
        });
        continue;
      }
      const delta = b.total - a.total;
      const explicitFlow = typeof a.flowed === 'boolean' ? a.flowed
        : typeof b.flowed === 'boolean' ? b.flowed : undefined;
      const interval = {
        id: `${device}#${boot}#[${a.time},${b.time})`,
        device,
        generation: boot,
        start: a.time,
        end: b.time,
        openTotal: a.total,
        closeTotal: b.total,
        delta,
        flowed: explicitFlow === undefined ? delta > 0 : explicitFlow && delta >= 0,
        flowEvidence: explicitFlow !== undefined ? 'explicit_flag' : delta > 0 ? 'counter_delta_positive' : 'zero_delta',
        sources: [a.source, b.source],
        startReading: { time: a.time, total: a.total },
        endReading: { time: b.time, total: b.total },
      };
      if (delta < 0) {
        anomalies.push({
          code: 'counter_regression',
          device,
          generation: boot,
          intervalId: interval.id,
          message: `代次 ${boot} 累计值在 [${a.time},${b.time}) 回退：${a.total} -> ${b.total}（${delta}）；该区间不得用于流量合计`,
        });
        interval.usableForFlow = false;
      } else {
        interval.usableForFlow = true;
      }
      genIntervals.push(interval);
      intervals.push(interval);
    }

    generations.push({
      id: `${device}:${boot}`,
      device,
      boot,
      firstTime: deduped[0]?.time ?? null,
      lastTime: deduped.at(-1)?.time ?? null,
      lifetimeOpenTotal: deduped[0]?.total ?? null,
      lifetimeCloseTotal: deduped.at(-1)?.total ?? null,
      readingCount: deduped.length,
      intervals: genIntervals,
      observedFlow: genIntervals.reduce((sum, iv) => sum + (iv.usableForFlow ? iv.delta : 0), 0),
    });
  }

  // reset 事件 -> 代次边界凭据，并与读数中的代次切换互相印证
  const deviceResets = resetEvents
    .filter((e) => e.type === 'reset' && (e.device === undefined || e.device === device || String(e.device) === String(device)))
    .sort((a, b) => (a.time ?? 0) - (b.time ?? 0) || a.seq - b.seq);

  const resetBounds = deviceResets.map((ev) => {
    const at = ev.time;
    const ending = intervals.filter((iv) => iv.end === at);
    const starting = intervals.filter((iv) => iv.start === at);
    const fromGeneration = ending.length ? ending[0].generation : undefined;
    const toGeneration = ev.boot !== undefined ? String(ev.boot)
      : starting.length ? starting[0].generation : undefined;
    const evidence = {
      id: basisId('RST'),
      kind: 'reset_bound',
      summary: `换表归零凭据：${device} 在 t=${at} reset（事件#${ev.seq + 1}），计数代次 ${fromGeneration ?? '?'} -> ${toGeneration ?? '?'}`,
      detail: {
        device, time: at, seq: ev.seq,
        fromGeneration, toGeneration,
        oldCloseTotal: ending[0]?.closeTotal ?? null,
        newOpenTotal: starting[0]?.openTotal ?? null,
      },
    };
    return {
      device,
      time: at,
      seq: ev.seq,
      fromGeneration,
      toGeneration,
      oldCloseTotal: ending[0]?.closeTotal ?? null,
      newOpenTotal: starting[0]?.openTotal ?? null,
      evidence,
    };
  });

  const observedFlow = intervals.reduce((sum, iv) => sum + (iv.usableForFlow && iv.flowed ? iv.delta : 0), 0);

  return {
    device,
    generations,
    intervals,
    resetBounds,
    anomalies,
    observedFlow,
    timeRange: points.length
      ? { start: Math.min(...points.map((p) => p.time)), end: Math.max(...points.map((p) => p.time)) }
      : null,
  };
}

/**
 * 把台账区间归属到一个有凭据的作业窗口。
 *
 * window: {
 *   start, end,
 *   startCheckpoint?: { time, total }  // 起点条件附带的表计读数（可在采样区间内切分）
 *   endCheckpoint?:   { time, total }
 * }
 *
 * 规则：
 *  - 完全落在窗口内的区间直接计入；
 *  - 窗口边缘与区间端点重合（采样点本身）等价于有起止读数；
 *  - 窗口边缘穿入区间内部时，必须有该时刻的起止条件读数（checkpoint）才能拆出该段；
 *    否则返回 blocked，volume=null（不得用比例或后到顺序臆造流量）。
 */
export function attributeToWindow(ledger, window) {
  const result = {
    device: ledger.device,
    window: window ? { start: window.start, end: window.end } : null,
    volume: null,
    exact: false,
    included: [],
    split: [],
    blocked: [],
    evidence: [],
  };
  if (!window || !Number.isFinite(window.start) || !Number.isFinite(window.end)) {
    result.blocked.push({ code: 'window_without_time', message: '作业窗口缺少可核对的起止时间' });
    return result;
  }
  if (window.start >= window.end) {
    result.blocked.push({ code: 'window_reversed', message: `窗口起点 ${window.start} 不小于终点 ${window.end}` });
    return result;
  }

  let provable = 0;
  let allResolved = true;
  let overlapCount = 0;

  for (const iv of ledger.intervals) {
    // 左闭右开：仅端点相接不算重叠
    if (iv.end <= window.start || iv.start >= window.end) continue;
    overlapCount += 1;

    const fullyInside = window.start <= iv.start && iv.end <= window.end;
    if (fullyInside) {
      result.included.push({ intervalId: iv.id, delta: iv.delta, generation: iv.generation });
      if (iv.usableForFlow && iv.flowed) provable += iv.delta;
      else allResolved = false;
      continue;
    }

    // 边缘穿越：尝试用起止条件凭据拆段
    const cuts = [];
    if (iv.start < window.start && window.start < iv.end) {
      const cp = findCheckpoint(window, 'start', iv);
      if (cp) cuts.push({ edge: 'start', cutTime: window.start, checkpoint: cp });
      else cuts.push({ edge: 'start', cutTime: window.start, missing: '起点条件读数' });
    }
    if (iv.start < window.end && window.end < iv.end) {
      const cp = findCheckpoint(window, 'end', iv);
      if (cp) cuts.push({ edge: 'end', cutTime: window.end, checkpoint: cp });
      else cuts.push({ edge: 'end', cutTime: window.end, missing: '止点条件读数' });
    }

    const supported = cuts.every((c) => c.checkpoint);
    if (!supported) {
      allResolved = false;
      result.blocked.push({
        intervalId: iv.id,
        generation: iv.generation,
        interval: { start: iv.start, end: iv.end, openTotal: iv.openTotal, closeTotal: iv.closeTotal, delta: iv.delta },
        cuts,
        code: 'segment_split_without_boundary_evidence',
        message: `区间 ${iv.id} 与窗口边缘相交但缺少起止条件凭据，不能从总量拆出该段`,
      });
      continue;
    }

    // 用 checkpoint 累计值精确拆出窗口内那段（同一代次内做差）
    let pieceStartTotal = iv.openTotal;
    let pieceEndTotal = iv.closeTotal;
    const startCut = cuts.find((c) => c.edge === 'start');
    const endCut = cuts.find((c) => c.edge === 'end');
    if (startCut) pieceStartTotal = startCut.checkpoint.total;
    if (endCut) pieceEndTotal = endCut.checkpoint.total;
    const pieceDelta = pieceEndTotal - pieceStartTotal;
    result.split.push({
      intervalId: iv.id,
      generation: iv.generation,
      windowPiece: { start: window.start > iv.start ? window.start : iv.start, end: window.end < iv.end ? window.end : iv.end },
      openTotal: pieceStartTotal,
      closeTotal: pieceEndTotal,
      delta: pieceDelta,
      cuts,
    });
    if (pieceDelta < 0) {
      allResolved = false;
      result.blocked.push({
        intervalId: iv.id,
        code: 'split_negative',
        message: `拆段结果为负（${pieceStartTotal} -> ${pieceEndTotal}），起止凭据与代次不一致`,
      });
    } else {
      provable += pieceDelta;
    }
  }

  if (overlapCount === 0) {
    // 窗口完全落在该表观测覆盖之外：没有任何计数区间可依据，不能报 0（那会臆造“未流动”）
    result.exact = false;
    result.volume = null;
    result.blocked.push({
      code: 'no_meter_coverage',
      message: `窗口 [${window.start},${window.end}) 与表计 ${ledger.device} 的任何计数区间都不相交，该时段无表计覆盖`,
    });
    return result;
  }

  result.volume = allResolved ? provable : null;
  result.provablePartial = provable;
  result.exact = allResolved;
  return result;
}

function findCheckpoint(window, edge, interval) {
  const cp = edge === 'start' ? window.startCheckpoint : window.endCheckpoint;
  if (!cp) return undefined;
  const t = Number(cp.time);
  const total = Number(cp.total);
  if (!Number.isFinite(t) || !Number.isFinite(total)) return undefined;
  // checkpoint 必须落在该区间内，且与代次累计方向一致
  if (t < interval.start || t > interval.end) return undefined;
  return { time: t, total, source: cp.source ?? 'boundary_condition' };
}

/**
 * 按“设备代次 / 计数区间 / 窗口 / 是否实际流过”四个辨据，
 * 从台账中挑出可用于同一次交付的记录。数值相等从不作为匹配键。
 */
export function matchDeliveryRecords(ledger, attribution, { orderId, deviceRole } = {}) {
  const usable = [];
  const excluded = [];
  for (const iv of ledger.intervals) {
    const inAttribution = attribution.included.some((x) => x.intervalId === iv.id)
      || attribution.split.some((x) => x.intervalId === iv.id);
    const reasons = [];
    if (!iv.usableForFlow) {
      excluded.push({ intervalId: iv.id, code: 'counter_anomaly', message: '计数回退等异常区间不可用' });
      continue;
    }
    if (!iv.flowed) {
      excluded.push({ intervalId: iv.id, code: 'zero_flow', message: '区间内累计表未走动，不能证明实际流过' });
      continue;
    }
    if (!inAttribution) {
      excluded.push({ intervalId: iv.id, code: 'outside_evidenced_window', message: '区间不在该作业有凭据的窗口归属内' });
      continue;
    }
    reasons.push('device_generation_bound');
    reasons.push(`counter_interval ${iv.id}`);
    reasons.push(`window [${iv.start},${iv.end})`);
    reasons.push('actual_flow_delta_positive');
    usable.push({
      kind: 'meter_interval',
      orderId,
      device: ledger.device,
      deviceRole,
      generation: iv.generation,
      intervalId: iv.id,
      timeRange: [iv.start, iv.end],
      counterRange: [iv.openTotal, iv.closeTotal],
      delta: iv.delta,
      matchKeys: {
        deviceGeneration: `${ledger.device}:${iv.generation}`,
        counterInterval: iv.id,
        window: [iv.start, iv.end],
        flowed: true,
      },
      matchReasons: reasons,
      sources: iv.sources,
    });
  }
  return { usable, excluded };
}
