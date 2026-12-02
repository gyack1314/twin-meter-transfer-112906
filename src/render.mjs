// 报告的中文文本渲染（--format text / npm run demo 使用）。
const line = (s = '') => s;

function fmt(n) {
  if (n === null || n === undefined) return '无凭据';
  if (typeof n === 'number') return Number.isInteger(n) ? String(n) : n.toFixed(3).replace(/\.?0+$/, '');
  return String(n);
}

function intervalText(iv) {
  return iv ? `[${fmt(iv.lo)}, ${fmt(iv.hi)}]` : '未知';
}

export function renderTextReport(report) {
  const out = [];
  const push = (...xs) => out.push(...xs);
  const bar = '─'.repeat(72);

  push('双端流量计交付与签收核对报告（模拟水）');
  push(`报告契约：${report.schema}　生成时间：${report.generatedAt}`);
  push(bar);

  // 表计台账
  push('一、两端累计表与计数代次');
  for (const [key, meter] of Object.entries(report.meters)) {
    push(`【${key} 端】观测流量合计 ${fmt(meter.observedFlow)}，采样时段 ${meter.timeRange ? `[${fmt(meter.timeRange.start)}, ${fmt(meter.timeRange.end)}]` : '无'}`);
    for (const gen of meter.generations) {
      push(`  代次 boot=${gen.generation}：首读数 ${fmt(gen.lifetimeOpenTotal)} @t=${fmt(gen.firstTime)} → 末读数 ${fmt(gen.lifetimeCloseTotal)} @t=${fmt(gen.lastTime)}（历史累计值不计入本单）`);
      for (const iv of gen.intervals) {
        push(`    区间 [${fmt(iv.start)}, ${fmt(iv.end)})：${fmt(iv.openTotal)} → ${fmt(iv.closeTotal)}，增量 ${fmt(iv.delta)}${iv.flowed ? '' : '（未流动）'}${iv.usableForFlow ? '' : '（回退异常，不可用）'}`);
      }
    }
    for (const rb of meter.resetBounds) {
      push(`  ↳ 换表归零凭据 @t=${fmt(rb.time)}：代次 ${rb.fromGeneration ?? '?'}（末值 ${fmt(rb.oldCloseTotal)}）→ ${rb.toGeneration ?? '?'}（新表起值 ${fmt(rb.newOpenTotal)}）`);
    }
    for (const an of meter.anomalies) push(`  ⚠ ${an.code}: ${an.message}`);
  }
  push(bar);

  // 作业单
  push('二、交付作业、部分签收与差额分桶');
  for (const o of report.orders) {
    push(`作业 ${o.id}（${o.kind === 'delivery' ? '交付单' : '下一单申请'}，管线 ${o.lineId}）${o.label && o.label !== o.id ? `：${o.label}` : ''}`);
    if (o.window) {
      push(`  归属窗口 [${fmt(o.window.start)}, ${fmt(o.window.end)}]，凭据完整：${o.window.evidenced ? '是' : '否'}（${o.window.source}）`);
      push(`  起止依据：${[...o.windowEvidence.startSources, ...o.windowEvidence.endSources].join('；') || '无'}`);
    }
    for (const [dev, attr] of Object.entries(o.attribution)) {
      push(`  ${dev} 端归属流量：${attr.exact ? fmt(attr.volume) : '不能精确拆出'}（已确认段 ${fmt(attr.provablePartial)}；阻塞 ${attr.blocked.length} 段）`);
      for (const b of attr.blocked) push(`    ⚠ 无法拆段：${b.message}`);
    }
    if (o.kind === 'delivery' && o.reconciliation) {
      const r = o.reconciliation;
      push(`  可证明下发（出端）：${fmt(r.dispatched)}　可证明实收（收端）：${fmt(r.provableReceived)}（依据：${r.receivedBasis ?? '—'}）`);
      const signLabel = { partial: '部分签收', complete: '全部签收', signed_unverified: '已签收但下发总量缺少凭据', none: '未签收' }[o.signOff.state] ?? o.signOff.state;
      push(`  签收：${signLabel}；已签 ${fmt(o.signOff.signedAmount)}（${o.signOff.distinctConfirmations} 份确认），对下发未签 ${fmt(o.signOff.uncovered)}，重复 ${o.signOff.duplicateCount} 份，拒收 ${o.signOff.rejectedCount} 份`);
      const b = o.buckets;
      push(`  分桶①已经实收：${fmt(b.actuallyReceived.volume)}`);
      push(`  分桶②只有下发（出有收无）：${fmt(b.dispatchedOnly.volume)}`);
      push(`  分桶③差额仍待核：${fmt(b.differencePending.amount)}，状态 ${b.differencePending.status}；止点保留区间 ${intervalText(b.differencePending.holdAtClose)}，已确认清回 ${fmt(b.differencePending.reclaimConfirmed)}，重核残余 ${intervalText(b.differencePending.reassessedHold)}；未计遗失：${b.differencePending.lossDeclared === false ? '是' : '否'}`);
      if (o.duplicateConfirmations.length) {
        for (const d of o.duplicateConfirmations) push(`  ↳ 晚到重复计数 ref=${d.ref}（事件#${d.seq + 1}）与事件#${d.duplicateOfSeq + 1} 同一确认，已幂等忽略`);
      }
    }
    for (const rc of o.rejectedConfirmations ?? []) push(`  ✗ 拒收记录（事件#${rc.seq + 1}）：${rc.reason}${rc.amount != null ? `（数量 ${rc.amount}）` : ''}`);
    if (o.decisions.length) {
      for (const d of o.decisions) push(`  启动核对 #${d.seq + 1}：${d.decision.toUpperCase()}${d.allowed ? '（允许启动）' : '（不予启动/挂起）'} —— ${d.checks.map((c) => c.message).join('；')}`);
    }
    push(`  依据条目 ${o.basis.length} 条（可用记录 ${o.recordMatching.usable.length}，排除 ${o.recordMatching.excluded.length}）`);
  }
  push(bar);

  // 管线占用与下一单
  push('三、管线保留、清回与下一单核对');
  for (const l of report.lines) {
    push(`管线 ${l.id}（${l.label}）：limit=${fmt(l.limit)}，当前保留 ${intervalText(l.currentRetention)}，清回合计 ${fmt(l.reclaimedTotal)}，清回状态 ${l.clearanceState}`);
    push(`  仍占用量：${intervalText(l.occupancy.retainedInterval)}（保守上界 ${fmt(l.occupancy.conservativeOccupied)}，可容纳新单的保守余量 ${fmt(l.occupancy.availableForNewOrderWorstCase)}）`);
    for (const d of l.startDecisions) {
      push(`  startNext ${d.orderId} @事件#${d.seq + 1} need=${fmt(d.need)} → ${d.decision}`);
      for (const c of d.checks) push(`    · [${c.passed ? '通过' : '未过'}] ${c.message}`);
      for (const w of d.warnings) push(`    ! ${w}`);
    }
  }
  push(bar);

  // 控制锚点
  if (report.controlVerification) {
    push('四、资料 control 对照锚点');
    for (const c of report.controlVerification.checks) {
      push(`  ${c.match ? '✓' : '✗'} ${c.id}：expected=${JSON.stringify(c.expected)} actual=${JSON.stringify(c.actual)}`);
      if (c.note) push(`    ${c.note}`);
    }
    push(`  锚点全部匹配：${report.controlVerification.allMatch ? '是' : '否'}`);
    push(bar);
  }

  if (report.warnings.length) {
    push('告警：');
    for (const w of report.warnings) push(`  ⚠ [${w.code ?? w.scope}] ${w.message}`);
    push(bar);
  }
  push(`汇总：可证明实收 ${fmt(report.summary.provableReceived)}；可证明下发 ${fmt(report.summary.dispatched)}；待核差额 ${fmt(report.summary.pendingDifference)}；最新下一单决定 ${report.summary.latestStartDecision?.decision ?? '无'}；控制锚点匹配 ${report.summary.controlAnchorsMatch}`);
  return out.join('\n');
}
