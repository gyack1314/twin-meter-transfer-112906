// 本地设备接入与交付签收服务（无外部依赖，纯 Node ESM）。
//
// 设计要点：
//  1. 真实流量只来自累计表区间台账（代次 + 左闭右开区间 + 时间窗 + 实际流过），
//     事件到达顺序永远不修正流量；
//  2. 签收/确认必须绑定原作业：重复 ref 幂等去重，晚到的旧确认只能减少原单争议，
//     不能为仅有 startNext 申请的新单凭空签收；
//  3. 管内保留是区间证据；清回为实际回收确认，回收后重核区间；
//     保留/回收不明时仍给出可证明收水量，差额保持待核，绝不直接计为遗失；
//  4. startNext 是申请，值班员按“当前保留上界 + 新单需求 <= limit”和清回状态放行/驳回。

import {
  LINE_DEFAULT,
  EVENT_LABELS,
  asNumber,
  normalizeHold,
  subtractReclaim,
  evaluateStartGate,
  normalizeEvent,
  basisId,
  resetBasisCounter,
  deepEqualArray,
} from './domain.mjs';
import { buildMeterLedger, attributeToWindow, matchDeliveryRecords } from './meters.mjs';

const DELIVERY_BOUNDARY_TYPES = new Set(['open', 'start', 'closeIn', 'closeOut', 'close', 'stop']);
const CONFIRM_TYPES = new Set(['receive', 'sign', 'confirm']);
const RECOVERY_TYPES = new Set(['reclaim']);
const CLEAR_TYPES = new Set(['clear', 'clearBack']);
const FLOW_EVENT_TYPES = new Set([...DELIVERY_BOUNDARY_TYPES, ...CONFIRM_TYPES, ...RECOVERY_TYPES, ...CLEAR_TYPES]);

export const REPORT_SCHEMA = 'twin-meter-delivery/report@1';

export function runCase(input, options = {}) {
  return new DeliveryService(options).load(input);
}

export class DeliveryService {
  constructor(options = {}) {
    this.options = options;
    this.reset();
  }

  reset() {
    this.input = null;
    this.resetDerived();
  }

  /** 清空全部派生状态（保留 this.input），保证事件追加后可确定性整体重算。 */
  resetDerived() {
    this.reportData = null;
    this.evidence = [];
    this.ingestionLog = [];
    this.warnings = [];
    this.errors = [];
    this.lines = new Map();
    this.orders = new Map();
    this.ledgers = new Map();
    this.deviceLines = new Map(); // deviceKey -> lineId
    this.deviceMeta = new Map(); // deviceKey -> {role, lineId}
    this.confirmationIndex = new Map(); // orderId\0ref -> {seq, amount}
    this.decisions = [];
    this.events = [];
    this.controlChecks = null;
    resetBasisCounter();
  }

  /** 加载一个完整案例对象（或 JSON 文本）并返回报告。 */
  load(input) {
    if (typeof input === 'string') {
      try {
        input = JSON.parse(input);
      } catch (error) {
        throw new Error(`案例 JSON 文本解析失败：${error.message}`);
      }
    }
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new Error('案例资料必须是 JSON 对象');
    }
    this.reset();
    this.input = JSON.parse(JSON.stringify(input));
    this.runPipeline();
    this.reportData = this.buildReport();
    return this.reportData;
  }

  /** 增量追加一条原始事件（数组元组或对象）后整体重算（事件溯源、确定性）。 */
  appendEvent(rawEvent) {
    if (!this.input) throw new Error('尚未加载案例');
    if (!Array.isArray(this.input.events)) this.input.events = [];
    this.input.events.push(rawEvent);
    this.runPipeline();
    this.reportData = this.buildReport();
    return this.reportData;
  }

  /** 增量追加一块表的读数。 */
  appendReading(deviceKey, reading) {
    if (!this.input) throw new Error('尚未加载案例');
    if (!Array.isArray(this.input[deviceKey])) this.input[deviceKey] = [];
    this.input[deviceKey].push(reading);
    this.runPipeline();
    this.reportData = this.buildReport();
    return this.reportData;
  }

  getReport() {
    return this.reportData ?? this.load(this.input ?? {});
  }

  // ---------------------------------------------------------------- 管线装配

  runPipeline() {
    this.resetDerived();
    const input = this.input;
    this.globalLimit = input.limit === undefined ? null : asNumber(input.limit, 'limit');
    this.defaultNeed = input.nextNeeds === undefined ? null : asNumber(input.nextNeeds, 'nextNeeds');
    const defaultLineId = input.line ?? LINE_DEFAULT;
    this.defaultLineId = defaultLineId;

    // 1) 管线（同一管线容量约束；也支持多条独立管线）
    this.registerLine({
      id: defaultLineId,
      limit: this.globalLimit,
      hold: input.hold,
      source: 'case 顶层 limit/hold',
    });
    for (const descriptor of input.lines ?? []) {
      this.registerLine(descriptor);
    }

    // 2) 事件归一化（先于台账，以便 reading 事件并入读数）
    const rawEvents = Array.isArray(input.events) ? input.events : [];
    this.events = rawEvents.map((raw, seq) => normalizeEvent(raw, seq));

    // 3) 收集各端读数：顶层 out/in + meters 注册表 + reading 事件
    const deviceReadings = new Map(); // deviceKey -> readings[]
    const deviceMeta = new Map(); // deviceKey -> {role, lineId}
    const addReadings = (key, readings, meta = {}) => {
      if (!deviceReadings.has(key)) deviceReadings.set(key, []);
      deviceReadings.get(key).push(...(Array.isArray(readings) ? readings : []));
      deviceMeta.set(key, { role: meta.role ?? key, lineId: meta.lineId ?? defaultLineId });
      this.deviceLines.set(key, meta.lineId ?? defaultLineId);
    };
    if (Array.isArray(input.out)) addReadings('out', input.out, { role: 'out', lineId: input.outLine ?? defaultLineId });
    if (Array.isArray(input.in)) addReadings('in', input.in, { role: 'in', lineId: input.inLine ?? defaultLineId });

    if (input.meters && typeof input.meters === 'object') {
      if (Array.isArray(input.meters)) {
        for (const meter of input.meters) {
          const key = String(meter.id ?? meter.device ?? meter.role);
          addReadings(key, meter.readings ?? [], { role: meter.role ?? key, lineId: meter.line ?? defaultLineId });
        }
      } else {
        for (const [key, value] of Object.entries(input.meters)) {
          if (Array.isArray(value)) addReadings(key, value, { role: key });
          else if (value && typeof value === 'object') {
            addReadings(String(value.id ?? key), value.readings ?? [], {
              role: value.role ?? key,
              lineId: value.line ?? defaultLineId,
            });
          }
        }
      }
    }

    for (const ev of this.events) {
      if (ev.type === 'reading' && ev.device !== undefined) {
        const key = String(ev.device);
        addReadings(key, [{ time: ev.time, total: ev.total, boot: ev.boot, source: `event#${ev.seq + 1}` }], { role: key });
      }
    }

    // 4) 构建每块表的代次台账
    const resetEvents = this.events.filter((e) => e.type === 'reset');
    for (const [key, readings] of deviceReadings) {
      const ledger = buildMeterLedger(readings, { device: key, resetEvents });
      this.ledgers.set(key, ledger);
      for (const anomaly of ledger.anomalies) {
        this.warnings.push({ scope: 'meter', ...anomaly });
      }
      for (const bound of ledger.resetBounds) this.evidence.push(bound.evidence);
    }

    // 5) 注册作业单：显式 orders 优先，其余按事件引用归并
    for (const descriptor of input.orders ?? []) this.registerOrderDescriptor(descriptor);
    for (const ev of this.events) {
      const refId = ev.order !== undefined && ev.order !== null ? String(ev.order) : null;
      if (!refId) continue;
      if (!this.orders.has(refId)) {
        // 只有 startNext 引用 -> 下一单申请；被边界/签收/清回事件引用的未知单按原作业候选登记，
        // 但其签收仍须通过“交付依据”校验，事件自述不能自我证明。
        const kind = ev.type === 'startNext' ? 'nextApplication' : 'delivery';
        this.createOrder({ id: refId, kind, lineId: this.lineForEvent(ev), origin: `事件#${ev.seq + 1} ${EVENT_LABELS[ev.type] ?? ev.type}` });
      } else if (DELIVERY_BOUNDARY_TYPES.has(ev.type)) {
        // 只有开/止边界条件（open/closeIn 等）能把一个启动申请确立为真实交付作业；
        // 单纯的签收/清回事件不得把新单“升级”为可签收的原作业。
        const order = this.orders.get(refId);
        if (order.kind === 'nextApplication') {
          order.kind = 'delivery';
          order.upgradedByBoundaryEvent = ev.seq;
        }
      }
    }

    // 6) 推导窗口并做记录匹配（流量真相在此确定，与事件顺序无关）
    //    下一单申请没有自己的交付窗口与表计记录，绝不能借用上一单区间，
    //    否则会出现“凭空为新单签收”的依据。
    for (const order of this.orders.values()) {
      if (order.kind === 'nextApplication' && !order.windowDescriptor) {
        order.window = null;
        order.attribution = {};
        order.meterEvidence = false;
        continue;
      }
      this.deriveWindow(order);
      order.attribution = {};
      for (const [deviceKey, ledger] of this.ledgers) {
        if (this.deviceLines.get(deviceKey) !== order.lineId && order.lineId !== '*') continue;
        // 切分凭据按设备给出；未提供设备级凭据时退回窗口级通用 checkpoint
        const deviceCp = order.window.checkpoints?.[deviceKey] ?? null;
        const deviceWindow = {
          ...order.window,
          startCheckpoint: deviceCp?.start ?? order.window.startCheckpoint ?? null,
          endCheckpoint: deviceCp?.end ?? order.window.endCheckpoint ?? null,
        };
        const attribution = attributeToWindow(ledger, deviceWindow);
        const matching = matchDeliveryRecords(ledger, attribution, { orderId: order.id, deviceRole: deviceMeta.get(deviceKey)?.role });
        order.attribution[deviceKey] = { ...attribution, matching };
      }
      order.meterEvidence = Object.values(order.attribution).some((a) => a.matching.usable.length > 0);
      order.exactMeterVolumes = Object.values(order.attribution).length > 0 &&
        Object.values(order.attribution).every((a) => a.exact);
    }

    // 7) 按事件顺序办理（签收去重、清回、启动闸门）——顺序只影响“办理时点状态”
    for (const ev of this.events) {
      const entry = {
        seq: ev.seq, index: ev.seq, type: ev.type,
        label: EVENT_LABELS[ev.type] ?? ev.type,
        raw: ev.raw,
        orderId: ev.order !== undefined && ev.order !== null ? String(ev.order)
          : (ev.line !== undefined ? String(ev.line) : null),
      };
      try {
        this.processEvent(ev, entry);
      } catch (error) {
        entry.outcome = 'error';
        entry.message = error.message;
        this.errors.push({ seq: ev.seq, type: ev.type, message: error.message });
      }
      this.ingestionLog.push(entry);
    }

    // 8) 对账与分桶（仅交付单；下一单申请只保留闸门核对与依据）
    for (const order of this.orders.values()) {
      if (order.kind === 'delivery') {
        this.reconcileOrder(order);
      } else {
        order.basis = order.decisions.map((d) => ({
          id: basisId('SRC'),
          kind: 'start_decision',
          summary: `下一单 ${order.id} 占用管线 ${d.lineId} 的启动核对：${d.decision.toUpperCase()}（事件#${d.seq + 1}，需求 ${d.need}）`,
          detail: d,
        }));
        if (order.origin) {
          order.basis.unshift({ id: basisId('SRC'), kind: 'application_origin', summary: `下一单申请来源：${order.origin}`, detail: { origin: order.origin } });
        }
      }
    }

    // 9) 控制锚点核对（case.control 是资料自带的对照预期）
    this.controlChecks = this.buildControlChecks();
  }

  lineForEvent(ev) {
    if (ev.line) return String(ev.line);
    const order = ev.order ? this.orders?.get?.(String(ev.order)) : null;
    return order?.lineId ?? this.defaultLineId;
  }

  registerLine(descriptor) {
    const id = String(descriptor.id ?? descriptor.line ?? this.defaultLineId);
    if (this.lines.has(id)) {
      const line = this.lines.get(id);
      if (descriptor.limit !== undefined) line.limit = asNumber(descriptor.limit, `lines[${id}].limit`);
      if (descriptor.hold !== undefined) line.retention = normalizeHold(descriptor.hold, `lines[${id}].hold`);
      return line;
    }
    const line = {
      id,
      label: descriptor.label ?? id,
      limit: descriptor.limit === undefined || descriptor.limit === null ? null : asNumber(descriptor.limit, `line ${id}.limit`),
      retention: descriptor.hold === undefined || descriptor.hold === null ? null : normalizeHold(descriptor.hold, `line ${id}.hold`),
      holdSource: descriptor.source ?? (descriptor.hold !== undefined ? 'line.hold' : null),
      holdHistory: descriptor.hold !== undefined ? [{ seq: null, time: null, interval: normalizeHold(descriptor.hold), source: descriptor.source ?? 'case' }] : [],
      reclaimedTotal: 0,
      reclaimByOrder: new Map(),
      clearAsserted: false,
      clearEvents: [],
      decisions: [],
    };
    this.lines.set(id, line);
    return line;
  }

  getLine(id) {
    const key = String(id ?? this.defaultLineId);
    if (!this.lines.has(key)) this.registerLine({ id: key, limit: this.globalLimit });
    return this.lines.get(key);
  }

  registerOrderDescriptor(descriptor) {
    const id = String(descriptor.id ?? descriptor.order ?? descriptor.orderId);
    if (!id) throw new Error('orders[] 中存在缺少 id 的作业单');
    if (this.orders.has(id)) return this.orders.get(id);
    const order = this.createOrder({
      id,
      kind: descriptor.kind === 'next' || descriptor.kind === 'nextApplication' ? 'nextApplication' : 'delivery',
      lineId: String(descriptor.line ?? descriptor.lineId ?? this.defaultLineId),
      need: descriptor.need ?? descriptor.nextNeeds ?? null,
      origin: 'orders 声明',
      descriptor,
    });
    if (descriptor.window) {
      const w = descriptor.window;
      order.windowDescriptor = {
        start: asNumber(w.start ?? w[0], 'order.window.start'),
        end: asNumber(w.end ?? w[1], 'order.window.end'),
        evidenced: w.evidenced !== false,
        startEvidence: w.startEvidence ?? w.startCondition ?? 'orders.window',
        endEvidence: w.endEvidence ?? w.endCondition ?? 'orders.window',
        startCheckpoint: w.startCheckpoint ?? null,
        endCheckpoint: w.endCheckpoint ?? null,
        checkpoints: w.checkpoints ?? null,
      };
    }
    if (descriptor.label) order.label = descriptor.label;
    return order;
  }

  createOrder({ id, kind, lineId, origin, descriptor = null }) {
    const order = {
      id: String(id),
      kind, // delivery | nextApplication
      lineId: String(lineId ?? this.defaultLineId),
      label: descriptor?.label ?? String(id),
      need: descriptor?.need ?? null,
      origin,
      windowDescriptor: null,
      window: null,
      windowEvidence: { startSources: [], endSources: [] },
      boundarySeqs: [],
      timedBounds: { start: null, end: null },
      confirmations: [],
      duplicateConfirmations: [],
      rejectedConfirmations: [],
      reclaimed: 0,
      reclaimSeqs: [],
      holdAtClose: null,
      closeSeq: null,
      decisions: [],
      attribution: {},
      matching: { usable: [], excluded: [] },
      meterEvidence: false,
      exactMeterVolumes: false,
      reconciliation: null,
      signOff: null,
      buckets: null,
      basis: [],
    };
    this.orders.set(order.id, order);
    return order;
  }

  // ---------------------------------------------------------------- 窗口推导

  deriveWindow(order) {
    if (order.windowDescriptor) {
      const wd = order.windowDescriptor;
      order.window = {
        start: wd.start,
        end: wd.end,
        evidenced: wd.evidenced,
        source: 'explicit_order_window',
        startCheckpoint: wd.startCheckpoint ?? null,
        endCheckpoint: wd.endCheckpoint ?? null,
        checkpoints: wd.checkpoints ?? null,
      };
      order.windowEvidence.startSources.push(wd.startEvidence);
      order.windowEvidence.endSources.push(wd.endEvidence);
      return;
    }

    // 事件携带的起止时间
    const startTimes = [];
    const endTimes = [];
    for (const ev of this.events) {
      if (String(ev.order) !== order.id) continue;
      if ((ev.type === 'open' || ev.type === 'start') && Number.isFinite(ev.time)) startTimes.push({ t: ev.time, seq: ev.seq });
      if ((ev.type === 'closeIn' || ev.type === 'closeOut' || ev.type === 'close' || ev.type === 'stop') && Number.isFinite(ev.time)) {
        endTimes.push({ t: ev.time, seq: ev.seq });
      }
    }
    if (startTimes.length) order.timedBounds.start = startTimes[0];
    if (endTimes.length) order.timedBounds.end = endTimes.at(-1);

    // 该管线相关表计的观测跨度作为时段凭据（采样点本身是带累计值的边界凭据）
    const ranges = [];
    for (const [deviceKey, ledger] of this.ledgers) {
      if (this.deviceLines.get(deviceKey) !== order.lineId && order.lineId !== '*') continue;
      if (ledger.timeRange) ranges.push(ledger.timeRange);
    }
    const horizonStart = ranges.length ? Math.min(...ranges.map((r) => r.start)) : null;
    const horizonEnd = ranges.length ? Math.max(...ranges.map((r) => r.end)) : null;

    const start = order.timedBounds.start?.t ?? horizonStart;
    const end = order.timedBounds.end?.t ?? horizonEnd;

    const hasStartCondition = this.events.some((e) => String(e.order) === order.id && (e.type === 'open' || e.type === 'start'));
    const hasEndCondition = this.events.some((e) => String(e.order) === order.id &&
      ['closeIn', 'closeOut', 'close', 'stop'].includes(e.type));
    const startCredential = !!order.timedBounds.start || horizonStart !== null; // 首读数构成左闭边界
    const endCredential = !!order.timedBounds.end || horizonEnd !== null;

    order.window = {
      start,
      end,
      evidenced: Number.isFinite(start) && Number.isFinite(end) && start < end &&
        startCredential && endCredential && (hasStartCondition || hasEndCondition || !!order.windowDescriptor),
      source: order.timedBounds.start || order.timedBounds.end ? 'timed_events' : 'meter_horizon_and_boundary_conditions',
      hasStartCondition,
      hasEndCondition,
    };
    if (hasStartCondition) order.windowEvidence.startSources.push('open/start 条件事件');
    if (hasEndCondition) order.windowEvidence.endSources.push('closeIn/close 止点条件事件');
    if (horizonStart !== null) order.windowEvidence.startSources.push(`t=${horizonStart} 首条累计读数（左闭）`);
    if (horizonEnd !== null) order.windowEvidence.endSources.push(`t=${horizonEnd} 末条累计读数`);
  }

  // ---------------------------------------------------------------- 事件办理

  processEvent(ev, entry) {
    switch (ev.type) {
      case 'reset':
        entry.outcome = 'recorded';
        entry.detail = '换表归零已绑定计数代次边界';
        break;

      case 'reading':
        entry.outcome = 'recorded';
        break;

      case 'hold': {
        const line = this.getLine(ev.line ?? this.defaultLineId);
        if (ev.hold) {
          line.retention = ev.hold;
          line.holdHistory.push({ seq: ev.seq, time: ev.time ?? null, interval: { ...ev.hold }, source: `event#${ev.seq + 1}` });
          this.addEvidence('hold_observation', `管内保留观测（事件#${ev.seq + 1}）：[${ev.hold.lo}, ${ev.hold.hi}]`, { line: line.id, ...ev.hold, seq: ev.seq });
        }
        entry.outcome = 'recorded';
        break;
      }

      case 'open':
      case 'start':
      case 'closeIn':
      case 'closeOut':
      case 'close':
      case 'stop': {
        const order = this.orders.get(String(ev.order));
        if (!order) throw new Error(`边界事件引用了不存在的作业单 ${ev.order}`);
        order.boundarySeqs.push(ev.seq);
        if (['closeIn', 'closeOut', 'close', 'stop'].includes(ev.type)) {
          order.closeSeq = ev.seq;
          const line = this.getLine(order.lineId);
          if (line.retention) order.holdAtClose = { ...line.retention };
          this.addEvidence('boundary_condition', `${ev.label}绑定原作业 ${order.id}（事件#${ev.seq + 1}）`, {
            order: order.id, seq: ev.seq, type: ev.type, holdAtClose: order.holdAtClose,
          });
        } else {
          this.addEvidence('boundary_condition', `${ev.label}绑定原作业 ${order.id}（事件#${ev.seq + 1}）`, { order: order.id, seq: ev.seq, type: ev.type });
        }
        entry.outcome = 'boundary_recorded';
        break;
      }

      case 'receive':
      case 'sign':
      case 'confirm':
        this.handleConfirmation(ev, entry);
        break;

      case 'reclaim':
        this.handleReclaim(ev, entry);
        break;

      case 'clear':
      case 'clearBack':
        this.handleClear(ev, entry);
        break;

      case 'startNext':
        this.handleStartNext(ev, entry);
        break;

      default:
        entry.outcome = 'ignored';
        entry.message = `未识别事件类型 ${ev.type}，已保留原始记录`;
        this.warnings.push({ scope: 'event', seq: ev.seq, code: 'unknown_event_type', message: entry.message });
    }
  }

  addEvidence(kind, summary, detail) {
    const evidence = { id: basisId('EV'), kind, summary, detail };
    this.evidence.push(evidence);
    return evidence;
  }

  /**
   * 签收/确认办理。
   * 绑定纪律：
   *  - 必须存在原作业，且该作业已由显式 orders 声明或开/止边界条件确立为 delivery；
   *  - 必须有“带凭据窗口 + 表计记录”或显式窗口声明作为交付依据；
   *  - 同一 (order, ref) 的重复回传幂等去重（晚到的同一份计数不再签一次）；
   *  - 晚到的【新 ref 旧确认】可增加原单签收、减少原单争议，但永远不能为新单凭空签。
   */
  handleConfirmation(ev, entry) {
    const orderId = String(ev.order);
    const order = this.orders.get(orderId);
    if (!order) {
      entry.outcome = 'rejected';
      entry.message = `确认绑定的作业 ${orderId} 不存在；不能为未知作业签收`;
      this.warnings.push({ scope: 'confirmation', seq: ev.seq, code: 'unbound_confirmation', message: entry.message });
      this.addEvidence('rejected_confirmation', entry.message, { order: orderId, seq: ev.seq });
      return;
    }

    const amount = ev.amount;
    if (!Number.isFinite(amount) || amount < 0) {
      entry.outcome = 'rejected';
      entry.message = `签收数量无效：${ev.amount}`;
      order.rejectedConfirmations.push({ seq: ev.seq, reason: entry.message });
      return;
    }

    // 原作业交付依据校验（先于去重与入账）
    const hasDeliveryBasis = order.kind === 'delivery' &&
      (order.windowDescriptor != null || (order.window?.evidenced === true && order.meterEvidence === true));
    if (!hasDeliveryBasis) {
      entry.outcome = 'rejected';
      entry.message = `确认试图为作业 ${orderId} 签收 ${amount}，但该作业${order.kind === 'nextApplication' ? '只有下一单启动申请' : '缺少带起止凭据的窗口与两端表计记录'}；确认必须绑定已有原作业，不能凭空为新单签收`;
      order.rejectedConfirmations.push({ seq: ev.seq, amount, ref: ev.ref ?? null, reason: 'confirmation_without_original_operation' });
      this.warnings.push({ scope: 'confirmation', seq: ev.seq, code: 'confirmation_without_original_operation', message: entry.message });
      this.addEvidence('rejected_confirmation', entry.message, { order: orderId, seq: ev.seq, amount, ref: ev.ref ?? null });
      return;
    }

    // 重复计数身份：同一作业 + 同一确认 ref 视为同一份计数的晚到重发
    if (ev.ref !== undefined && ev.ref !== null && ev.ref !== '') {
      const key = `${orderId}\u0000${String(ev.ref)}`;
      const seen = this.confirmationIndex.get(key);
      if (seen) {
        const samePayload = seen.amount === amount;
        const dup = {
          seq: ev.seq, ref: String(ev.ref), amount,
          duplicateOfSeq: seen.seq,
          duplicateOf: seen.id,
          samePayload,
          arrivedLate: order.closeSeq !== null && ev.seq > order.closeSeq,
        };
        order.duplicateConfirmations.push(dup);
        entry.outcome = 'duplicate';
        entry.detail = samePayload
          ? `确认 ref=${ev.ref} 已在事件#${seen.seq + 1} 见到，本次为晚到重复计数，幂等忽略，不重复签收`
          : `同一 ref=${ev.ref} 携带不同数量（已见 ${seen.amount}，本次 ${amount}），拒绝冲突重报`;
        if (!samePayload) {
          order.rejectedConfirmations.push({ seq: ev.seq, ref: ev.ref, reason: 'confirmation_ref_conflict' });
          this.warnings.push({ scope: 'confirmation', seq: ev.seq, code: 'confirmation_ref_conflict', message: entry.detail });
        }
        this.addEvidence('duplicate_confirmation', `重复/冲突回传已识别：${orderId} ref=${ev.ref}（事件#${ev.seq + 1}）`, dup);
        return;
      }
      this.confirmationIndex.set(key, { seq: ev.seq, amount, id: `CFM-${orderId}-${ev.ref}` });
    }

    const late = order.closeSeq !== null && ev.seq > order.closeSeq;
    const confirmation = {
      id: ev.ref !== undefined && ev.ref !== null && ev.ref !== '' ? `CFM-${orderId}-${ev.ref}` : basisId('CFM'),
      seq: ev.seq,
      ref: ev.ref ?? null,
      amount,
      time: ev.time ?? null,
      late,
      accepted: true,
      corroboration: this.corroborate(ev, order),
    };
    order.confirmations.push(confirmation);
    entry.outcome = 'accepted';
    entry.detail = `${late ? '晚到' : ''}签收确认已绑定原作业 ${orderId}：${amount}${ev.ref ? `（ref=${ev.ref}）` : ''}`;
    this.addEvidence('confirmation_accepted', entry.detail, {
      order: orderId, seq: ev.seq, amount, ref: ev.ref ?? null, late, corroboration: confirmation.corroboration,
    });
  }

  /** 把签收数量与收端区间增量做印证（仅作依据，不用来改写流量）。 */
  corroborate(ev, order) {
    const inAttr = order.attribution.in;
    if (!inAttr) return [];
    const links = [];
    for (const iv of inAttr.matching.usable) {
      if (iv.delta === ev.amount) {
        links.push({ intervalId: iv.intervalId, generation: iv.generation, delta: iv.delta, relation: 'amount_matches_in_counter_interval' });
      }
    }
    return links;
  }

  handleReclaim(ev, entry) {
    const orderId = ev.order ? String(ev.order) : null;
    const amount = ev.amount;
    if (!Number.isFinite(amount) || amount < 0) throw new Error(`清回数量无效：${ev.amount}`);
    const order = orderId ? this.orders.get(orderId) : null;
    if (orderId && !order) throw new Error(`清回事件引用了不存在的作业单 ${orderId}`);
    if (order && order.kind === 'nextApplication' && !order.windowDescriptor) {
      entry.outcome = 'rejected';
      entry.message = `清回 ${amount} 指向的 ${orderId} 只有启动申请、没有原交付作业凭据；清回必须绑定原作业`;
      order.rejectedConfirmations.push({ seq: ev.seq, amount, reason: 'reclaim_without_original_operation' });
      this.warnings.push({ scope: 'reclaim', seq: ev.seq, code: 'reclaim_without_original_operation', message: entry.message });
      return;
    }
    const line = this.getLine(ev.line ?? order?.lineId ?? this.defaultLineId);
    if (order) {
      order.reclaimed += amount;
      order.reclaimSeqs.push(ev.seq);
      line.reclaimByOrder.set(order.id, (line.reclaimByOrder.get(order.id) ?? 0) + amount);
    }
    line.reclaimedTotal += amount;
    const before = line.retention ? { ...line.retention } : null;
    line.retention = subtractReclaim(line.retention, amount);
    line.holdHistory.push({ seq: ev.seq, time: ev.time ?? null, interval: line.retention ? { ...line.retention } : null, source: `reclaim#${ev.seq + 1} q=${amount}`, reclaimed: amount });

    entry.outcome = 'recorded';
    entry.detail = `清回实际回收 ${amount} 已绑定 ${orderId ?? line.id}；保留区间重核 ${before ? `[${before.lo},${before.hi}]` : '未知'} -> ${line.retention ? `[${line.retention.lo},${line.retention.hi}]` : '仍未知'}`;
    this.addEvidence('reclaim_confirmed', entry.detail, {
      order: orderId, line: line.id, seq: ev.seq, amount, before, after: line.retention,
    });
  }

  handleClear(ev, entry) {
    const line = this.getLine(ev.line ?? this.defaultLineId);
    if (Number.isFinite(ev.amount) && ev.amount > 0) {
      line.reclaimedTotal += ev.amount;
      line.retention = subtractReclaim(line.retention, ev.amount);
    }
    line.clearAsserted = true;
    line.clearEvents.push(ev.seq);
    if (ev.type === 'clear' || (ev.raw && !Array.isArray(ev.raw) && ev.raw.assertEmpty)) {
      line.retention = { lo: 0, hi: 0 };
    }
    entry.outcome = 'recorded';
    entry.detail = `管线 ${line.id} 收到清空/清回凭据（事件#${ev.seq + 1}），当前保留区间 ${line.retention ? `[${line.retention.lo},${line.retention.hi}]` : '未知'}`;
    this.addEvidence('clearance_evidence', entry.detail, { line: line.id, seq: ev.seq, amount: ev.amount ?? null });
  }

  handleStartNext(ev, entry) {
    const orderId = String(ev.order);
    let order = this.orders.get(orderId);
    if (!order) order = this.createOrder({ id: orderId, kind: 'nextApplication', lineId: ev.line ?? this.defaultLineId, origin: `startNext 事件#${ev.seq + 1}` });
    if (ev.line) order.lineId = String(ev.line);
    const line = this.getLine(order.lineId);
    const need = ev.need ?? order.need ?? this.defaultNeed;

    if (!Number.isFinite(need)) {
      const decision = {
        seq: ev.seq, orderId, lineId: line.id, need: null,
        decision: 'deferred', allowed: false,
        checks: [{ code: 'need_missing', passed: false, message: '未提供下一单需求体积，无法核对容量' }],
        warnings: [], reasons: ['need_missing'], snapshot: { limit: line.limit, retention: line.retention },
      };
      this.recordDecision(decision, line, order);
      entry.outcome = 'decision_deferred';
      entry.detail = '下一单申请因缺少需求体积被挂起';
      return;
    }
    if (line.limit === null) {
      const decision = {
        seq: ev.seq, orderId, lineId: line.id, need,
        decision: 'deferred', allowed: false,
        checks: [{ code: 'limit_missing', passed: false, message: `管线 ${line.id} 未配置共同容量 limit，无法核对` }],
        warnings: [], reasons: ['limit_missing'], snapshot: { limit: null, retention: line.retention },
      };
      this.recordDecision(decision, line, order);
      entry.outcome = 'decision_deferred';
      entry.detail = '下一单申请因管线容量未配置被挂起';
      return;
    }

    const gate = evaluateStartGate({
      limit: line.limit,
      hold: line.retention,
      need,
      reclaimedTotal: line.reclaimedTotal,
      clearAsserted: line.clearAsserted,
      hasClearEvent: line.clearEvents.length > 0,
    });
    const decision = {
      seq: ev.seq,
      orderId,
      lineId: line.id,
      need,
      decision: gate.decision,
      allowed: gate.allowed,
      clearanceState: gate.clearanceState ?? null,
      checks: gate.checks,
      warnings: gate.warnings,
      reasons: gate.reasons,
      snapshot: gate.snapshot,
      evaluatedAt: { eventSeq: ev.seq, eventLabel: EVENT_LABELS.startNext },
    };
    this.recordDecision(decision, line, order);
    entry.outcome = `decision_${gate.decision}`;
    entry.detail = `值班核对下一单 ${orderId} 占用管线 ${line.id}：${gate.decision.toUpperCase()}（${gate.checks.map((c) => c.message).join('；')}）`;
    this.addEvidence('start_next_decision', entry.detail, decision);
  }

  recordDecision(decision, line, order) {
    this.decisions.push(decision);
    line.decisions.push(decision);
    order.decisions.push(decision);
  }

  // ---------------------------------------------------------------- 对账

  reconcileOrder(order) {
    const outAttr = order.attribution.out;
    const inAttr = order.attribution.in;
    // 只有时段与起止条件都有凭据、且归属可精确到计数区间时，才把表计增量记为该单流量。
    const windowOk = order.window?.evidenced === true;
    const dispatched = windowOk && outAttr?.exact ? outAttr.volume : null;
    const receivedMeter = windowOk && inAttr?.exact ? inAttr.volume : null;
    // 签收确认金额是办理记录；晚到新 ref 确认可增加原单签收，但不回写表计流量。
    const signedAmount = order.confirmations.reduce((s, c) => s + c.amount, 0);
    const distinctConfirmations = order.confirmations.length;

    const provableReceived = receivedMeter ?? (signedAmount > 0 && order.windowDescriptor ? signedAmount : null);
    const receivedBasis = receivedMeter !== null
      ? '收端累计表区间增量（经窗口起止凭据归属）'
      : signedAmount > 0 && order.windowDescriptor
        ? '绑定原作业的签收确认（收端表计未能精确归属，待表计印证）'
        : null;

    const gap = dispatched !== null && receivedMeter !== null ? dispatched - receivedMeter : null;

    const holdAtClose = order.holdAtClose ?? null;
    const reassessed = subtractReclaim(holdAtClose, order.reclaimed);

    // 签收状态：部分签收是本项目的核心办理结果
    let signOffState = 'none';
    if (signedAmount > 0) {
      if (dispatched === null) signOffState = 'signed_unverified';
      else signOffState = signedAmount < dispatched ? 'partial' : 'complete';
    }
    const signOff = {
      state: signOffState,
      signedAmount,
      distinctConfirmations,
      duplicateCount: order.duplicateConfirmations.length,
      rejectedCount: order.rejectedConfirmations.length,
      targetDispatched: dispatched,
      uncovered: dispatched !== null ? Math.max(0, dispatched - signedAmount) : null,
      lateConfirmations: order.confirmations.filter((c) => c.late).map((c) => ({ seq: c.seq, ref: c.ref, amount: c.amount })),
    };

    // 差额争议状态（不把差额直接记为遗失）
    let disputeStatus = 'insufficient_evidence';
    const reasonCodes = [];
    if (gap !== null && gap > 0) {
      const holdExplains = holdAtClose && gap >= holdAtClose.lo && gap <= holdAtClose.hi;
      if (order.reclaimed > 0) reasonCodes.push('reclaim_confirmed');
      if (holdExplains) reasonCodes.push('gap_within_hold_bounds');
      if (reassessed && reassessed.hi === 0 && order.reclaimed >= gap) {
        disputeStatus = 'resolved_by_reclaim';
      } else if (order.reclaimed > 0) {
        disputeStatus = 'partially_reconciled_pending_residual';
      } else if (holdExplains) {
        disputeStatus = 'pending_hold_verification';
      } else {
        disputeStatus = 'pending_verification';
      }
      reasonCodes.push('not_declared_as_loss');
    } else if (gap === 0) {
      disputeStatus = 'balanced';
    }

    const buckets = {
      actuallyReceived: {
        volume: provableReceived,
        basis: receivedBasis,
        signedAmount,
        meterVolume: receivedMeter,
      },
      dispatchedOnly: {
        volume: gap !== null ? Math.max(0, gap) : (dispatched ?? null),
        basis: '出端可证明下发量减去收端可证明实收量；该部分在稳定前可能位于软管/管内',
        dispatched,
        receivedMeter,
      },
      differencePending: {
        amount: gap,
        status: disputeStatus,
        reasonCodes,
        holdAtClose,
        reclaimConfirmed: order.reclaimed,
        reassessedHold: reassessed,
        lossDeclared: false,
        note: '管内留量/回收量未完全核实时，只确认可证明收水量；差额保持待核，不得直接当作遗失',
      },
    };

    order.reconciliation = {
      dispatched,
      receivedMeter,
      provableReceived,
      receivedBasis,
      signedAmount,
      gap,
      holdAtClose,
      reclaimed: order.reclaimed,
      reassessedHold: reassessed,
      disputeStatus,
      reasonCodes,
      windowEvidenced: !!order.window?.evidenced,
      attributionExact: {
        out: outAttr?.exact ?? false,
        in: inAttr?.exact ?? false,
      },
    };
    order.signOff = signOff;
    order.buckets = buckets;
    order.matching = {
      usable: Object.values(order.attribution).flatMap((a) => a.matching.usable),
      excluded: Object.values(order.attribution).flatMap((a) => a.matching.excluded),
      blocked: Object.values(order.attribution).flatMap((a) => a.blocked),
    };
    order.basis = this.buildOrderBasis(order);
  }

  buildOrderBasis(order) {
    const basis = [];
    for (const rec of order.matching.usable) {
      basis.push({
        id: basisId('SRC'),
        kind: 'meter_interval',
        summary: `${rec.deviceRole ?? rec.device}端表计 ${rec.device} 代次 ${rec.generation}：区间 [${rec.timeRange[0]}, ${rec.timeRange[1]}) 累计 ${rec.counterRange[0]}→${rec.counterRange[1]}，实际流过 ${rec.delta}`,
        detail: { ...rec.matchKeys, intervalId: rec.intervalId, sources: rec.sources },
      });
    }
    for (const seq of order.boundarySeqs) {
      const ev = this.events[seq];
      basis.push({ id: basisId('SRC'), kind: 'boundary_event', summary: `事件#${seq + 1} ${EVENT_LABELS[ev.type] ?? ev.type}：${JSON.stringify(ev.raw)}`, detail: { seq, raw: ev.raw } });
    }
    for (const c of order.confirmations) {
      basis.push({
        id: basisId('SRC'),
        kind: 'confirmation',
        summary: `${c.late ? '晚到' : '及时'}签收确认 ${c.id}：数量 ${c.amount}（事件#${c.seq + 1}）${c.corroboration.length ? `，与收端区间 ${c.corroboration[0].intervalId} 数量印证` : ''}`,
        detail: c,
      });
    }
    for (const d of order.duplicateConfirmations) {
      basis.push({ id: basisId('SRC'), kind: 'duplicate_confirmation', summary: `重复计数 ref=${d.ref}（事件#${d.seq + 1}）已与事件#${d.duplicateOfSeq + 1} 去重`, detail: d });
    }
    if (order.reclaimed > 0) {
      basis.push({
        id: basisId('SRC'),
        kind: 'reclaim',
        summary: `清回实际回收合计 ${order.reclaimed}，已绑定原作业 ${order.id}`,
        detail: { seqs: order.reclaimSeqs, holdAtClose: order.holdAtClose, reassessed: order.reconciliation?.reassessedHold },
      });
    }
    if (order.holdAtClose) {
      basis.push({ id: basisId('SRC'), kind: 'hold_bounds', summary: `交付止点时管内保留上下界 [${order.holdAtClose.lo}, ${order.holdAtClose.hi}]`, detail: order.holdAtClose });
    }
    for (const b of order.matching.blocked) {
      basis.push({ id: basisId('SRC'), kind: 'segment_blocked', summary: b.message, detail: b });
    }
    return basis;
  }

  // ---------------------------------------------------------------- 控制锚点

  buildControlChecks() {
    const control = this.input.control;
    if (!control || typeof control !== 'object') return null;
    const checks = [];

    if (control.confirmedAfterReclaim?.remaining) {
      const expected = control.confirmedAfterReclaim.remaining.map(Number);
      // 锚点针对发生 reclaim 的原单所在管线的重核区间
      const reclaimOrder = [...this.orders.values()].find((o) => o.reclaimed > 0);
      const lineId = reclaimOrder?.lineId ?? this.defaultLineId;
      const line = this.lines.get(lineId);
      const actual = line?.retention ? [line.retention.lo, line.retention.hi] : null;
      checks.push({
        id: 'confirmedAfterReclaim.remaining',
        expected,
        actual,
        match: deepEqualArray(expected, actual),
        note: 'reclaim 为实际回收量，原保留区间按 [max(0,lo-q), max(0,hi-q)] 重核',
      });
    }

    if (control.independentLine) {
      const desc = control.independentLine;
      const hold = normalizeHold(desc.hold ?? [0, 0], 'control.independentLine.hold');
      const need = this.defaultNeed ?? desc.nextNeeds ?? 0;
      const gate = evaluateStartGate({ limit: desc.limit, hold, need, reclaimedTotal: 0 });
      checks.push({
        id: 'independentLine',
        expected: { limit: desc.limit, hold: desc.hold },
        actual: { limit: desc.limit, hold: [hold.lo, hold.hi], gateDecision: gate.decision },
        match: gate.decision === 'approved',
        gate,
        note: '独立管线不与主管线共用保留量；[0,0] + 需求 <= 独立 limit 时可启动',
      });
    }
    return { checks, allMatch: checks.every((c) => c.match) };
  }

  // ---------------------------------------------------------------- 报告

  buildReport() {
    const lines = [...this.lines.values()].map((line) => ({
      id: line.id,
      label: line.label,
      limit: line.limit,
      currentRetention: line.retention ? { ...line.retention } : null,
      holdHistory: line.holdHistory.map((h) => ({ ...h, interval: h.interval ? { ...h.interval } : null })),
      reclaimedTotal: line.reclaimedTotal,
      clearanceState: this.clearanceStateOf(line),
      clearEvents: line.clearEvents,
      occupancy: this.occupancyOf(line),
      startDecisions: line.decisions.map((d) => this.sanitizeDecision(d)),
    }));

    const meters = {};
    for (const [key, ledger] of this.ledgers) {
      meters[key] = {
        device: ledger.device,
        role: this.deviceMeta?.get?.(key)?.role ?? key,
        timeRange: ledger.timeRange,
        observedFlow: ledger.observedFlow,
        generations: ledger.generations.map((g) => ({
          id: g.id, generation: g.boot,
          firstTime: g.firstTime, lastTime: g.lastTime,
          lifetimeOpenTotal: g.lifetimeOpenTotal,
          lifetimeCloseTotal: g.lifetimeCloseTotal,
          readingCount: g.readingCount,
          observedFlow: g.observedFlow,
          intervals: g.intervals.map((iv) => ({
            id: iv.id, start: iv.start, end: iv.end,
            openTotal: iv.openTotal, closeTotal: iv.closeTotal,
            delta: iv.delta, flowed: iv.flowed, flowEvidence: iv.flowEvidence,
            usableForFlow: iv.usableForFlow,
          })),
        })),
        resetBounds: ledger.resetBounds.map((b) => ({
          device: b.device, time: b.time, seq: b.seq,
          fromGeneration: b.fromGeneration, toGeneration: b.toGeneration,
          oldCloseTotal: b.oldCloseTotal, newOpenTotal: b.newOpenTotal,
          evidenceId: b.evidence.id,
        })),
        anomalies: ledger.anomalies,
      };
    }

    const orders = [...this.orders.values()].map((o) => ({
      id: o.id,
      label: o.label,
      kind: o.kind,
      lineId: o.lineId,
      origin: o.origin,
      need: o.need,
      window: o.window,
      windowEvidence: o.windowEvidence,
      meterEvidence: o.meterEvidence,
      attribution: Object.fromEntries(Object.entries(o.attribution).map(([k, a]) => [k, {
        device: a.device, volume: a.volume, provablePartial: a.provablePartial, exact: a.exact,
        included: a.included, split: a.split, blocked: a.blocked,
      }])),
      recordMatching: {
        usable: o.matching.usable.map((r) => ({ ...r })),
        excluded: o.matching.excluded,
        blocked: o.matching.blocked,
      },
      confirmations: o.confirmations,
      duplicateConfirmations: o.duplicateConfirmations,
      rejectedConfirmations: o.rejectedConfirmations,
      reclaimed: o.reclaimed,
      holdAtClose: o.holdAtClose,
      signOff: o.signOff,
      reconciliation: o.reconciliation,
      buckets: o.buckets,
      decisions: o.decisions.map((d) => this.sanitizeDecision(d)),
      basis: o.basis,
    }));

    const startNextSequence = this.decisions.map((d) => this.sanitizeDecision(d));

    const summary = this.buildSummary(orders, lines);

    return {
      schema: REPORT_SCHEMA,
      generatedAt: this.options.now ? this.options.now.toISOString?.() ?? String(this.options.now) : new Date().toISOString(),
      case: {
        limit: this.globalLimit,
        nextNeeds: this.defaultNeed,
        defaultLine: this.defaultLineId,
        eventCount: this.events?.length ?? 0,
      },
      summary,
      meters,
      lines,
      orders,
      startNextSequence,
      ingestionLog: this.ingestionLog,
      evidence: this.evidence,
      controlVerification: this.controlChecks ?? null,
      warnings: this.warnings,
      errors: this.errors,
    };
  }

  sanitizeDecision(d) {
    return {
      seq: d.seq,
      orderId: d.orderId,
      lineId: d.lineId,
      need: d.need,
      decision: d.decision,
      allowed: d.allowed,
      clearanceState: d.clearanceState ?? null,
      reasons: d.reasons,
      checks: d.checks,
      warnings: d.warnings,
      snapshot: d.snapshot,
    };
  }

  clearanceStateOf(line) {
    if (line.clearAsserted || line.clearEvents.length > 0) return 'cleared';
    if (line.retention && line.retention.hi === 0) return 'empty_proven';
    if (line.reclaimedTotal > 0) return 'partially_cleared';
    if (line.retention && line.retention.hi > 0) return 'not_cleared';
    return 'unknown';
  }

  occupancyOf(line) {
    const r = line.retention;
    return {
      lineId: line.id,
      limit: line.limit,
      retainedInterval: r ? { lo: r.lo, hi: r.hi } : null,
      conservativeOccupied: r ? r.hi : null,
      reclaimedTotal: line.reclaimedTotal,
      clearanceState: this.clearanceStateOf(line),
      availableForNewOrderWorstCase: line.limit !== null && r ? line.limit - r.hi : null,
      note: r
        ? `仍占用管内水量的可证明区间为 [${r.lo}, ${r.hi}]；启动新单按上界 ${r.hi} 保守核对（新单需求需满足 ${r.hi}+need<=${line.limit}）`
        : '管内保留量无凭据，仍占用量未知',
    };
  }

  buildSummary(orders, lines) {
    const delivery = orders.filter((o) => o.kind === 'delivery');
    const primary = delivery[0] ?? orders[0] ?? null;
    const latestDecision = this.decisions.at(-1) ?? null;
    return {
      deliveryOrders: delivery.map((o) => o.id),
      nextApplications: orders.filter((o) => o.kind === 'nextApplication').map((o) => o.id),
      provableReceived: primary?.reconciliation?.provableReceived ?? null,
      dispatched: primary?.reconciliation?.dispatched ?? null,
      pendingDifference: primary?.reconciliation?.gap ?? null,
      disputeStatus: primary?.reconciliation?.disputeStatus ?? null,
      signOffState: primary?.signOff?.state ?? null,
      duplicateCount: orders.reduce((s, o) => s + o.duplicateConfirmations.length, 0),
      rejectedCount: orders.reduce((s, o) => s + o.rejectedConfirmations.length, 0),
      reclaimedTotal: lines.reduce((s, l) => s + l.reclaimedTotal, 0),
      occupancy: Object.fromEntries(lines.map((l) => [l.id, l.occupancy])),
      latestStartDecision: latestDecision ? {
        seq: latestDecision.seq, orderId: latestDecision.orderId, lineId: latestDecision.lineId,
        decision: latestDecision.decision, allowed: latestDecision.allowed,
      } : null,
      controlAnchorsMatch: this.controlChecks?.allMatch ?? null,
      warningCount: this.warnings.length,
      errorCount: this.errors.length,
    };
  }

  // ------------------------------------------------- 供查询接口使用

  queryBasis(orderId) {
    const report = this.getReport();
    const order = report.orders.find((o) => o.id === String(orderId));
    if (!order) {
      const err = new Error(`作业单 ${orderId} 不存在`);
      err.code = 'ORDER_NOT_FOUND';
      throw err;
    }
    const relatedIngestion = this.ingestionLog.filter((e) => e.orderId === String(orderId));
    return { orderId: order.id, kind: order.kind, basis: order.basis, ingestion: relatedIngestion };
  }

  queryOccupancy(lineId) {
    const report = this.getReport();
    const line = report.lines.find((l) => l.id === String(lineId ?? this.defaultLineId));
    if (!line) {
      const err = new Error(`管线 ${lineId} 不存在`);
      err.code = 'LINE_NOT_FOUND';
      throw err;
    }
    return line.occupancy;
  }
}
