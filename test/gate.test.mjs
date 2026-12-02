import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluateStartGate, subtractReclaim, normalizeHold } from '../src/domain.mjs';
import { runCase } from '../src/index.mjs';

test('回收区间重核：[1,3] 回收 2 => [0,1]，且不出现负下界', () => {
  assert.deepEqual(subtractReclaim([1, 3], 2), { lo: 0, hi: 1 });
  assert.deepEqual(subtractReclaim([0, 0], 2), { lo: 0, hi: 0 });
  assert.deepEqual(subtractReclaim([2, 5], 1), { lo: 1, hi: 4 });
  assert.equal(subtractReclaim(null, 2), null);
  assert.deepEqual(normalizeHold([3, 1]), { lo: 1, hi: 3 });
});

test('闸门：保留量未知 => deferred，不得假设为空', () => {
  const g = evaluateStartGate({ limit: 4, hold: null, need: 3 });
  assert.equal(g.decision, 'deferred');
  assert.equal(g.allowed, false);
  assert.ok(g.reasons.includes('retention_unknown'));
});

test('闸门：保守上界 + 需求 > limit => denied（即使乐观下界够）', () => {
  const g = evaluateStartGate({ limit: 4, hold: { lo: 1, hi: 3 }, need: 3 });
  assert.equal(g.decision, 'denied');
  assert.deepEqual(g.reasons.sort(), ['capacity_worst_case', 'clearance_status']);
  assert.equal(g.snapshot.worstTotal, 6);
  assert.equal(g.snapshot.bestTotal, 4);
});

test('闸门：容量恰好占满且已清回 => approved 并附余量警告', () => {
  const g = evaluateStartGate({ limit: 4, hold: { lo: 0, hi: 1 }, need: 3, reclaimedTotal: 2 });
  assert.equal(g.decision, 'approved');
  assert.equal(g.clearanceState, 'partially_cleared');
  assert.ok(g.warnings.some((w) => /恰好占满/.test(w)));
});

test('闸门：[0,0] 已证明为空 => approved（独立管线对照）', () => {
  const g = evaluateStartGate({ limit: 3, hold: [0, 0], need: 3 });
  assert.equal(g.decision, 'approved');
  assert.equal(g.clearanceState, 'empty_proven');
});

test('闸门：容量够但未清回且有保留 => denied（清回维度独立生效）', () => {
  const g = evaluateStartGate({ limit: 10, hold: { lo: 1, hi: 2 }, need: 4 });
  assert.equal(g.snapshot.worstTotal, 6); // 容量通过
  assert.equal(g.checks[0].passed, true);
  assert.equal(g.decision, 'denied');
  assert.ok(g.reasons.includes('clearance_status'));
});

test('闸门：显式清空凭据后 [0,0] 放行', () => {
  const g = evaluateStartGate({ limit: 5, hold: { lo: 0, hi: 0 }, need: 5, clearAsserted: true });
  assert.equal(g.decision, 'approved');
  assert.equal(g.clearanceState, 'cleared');
});

test('服务层：管线无 hold 凭据时 startNext 挂起为 deferred 并给出原因', () => {
  const report = runCase({
    limit: 8,
    out: [{ boot: 1, time: 0, total: 0 }, { boot: 1, time: 1, total: 1 }],
    in: [{ boot: 1, time: 0, total: 0 }, { boot: 1, time: 1, total: 1 }],
    events: [['startNext', 'N1', 'L9', 3]],
  });
  const d = report.startNextSequence[0];
  assert.equal(d.lineId, 'L9');
  assert.equal(d.decision, 'deferred');
  assert.ok(d.reasons.includes('retention_unknown'));
  const line = report.lines.find((l) => l.id === 'L9');
  assert.equal(line.occupancy.retainedInterval, null);
  assert.match(line.occupancy.note, /未知/);
});

test('服务层：多条管线各自核对，互不共用保留量', () => {
  const report = runCase({
    limit: 10,
    hold: [0, 0],
    lines: [
      { id: 'A', limit: 10, hold: [0, 0] },
      { id: 'B', limit: 5, hold: [2, 4] },
    ],
    events: [
      ['startNext', 'NA', 'A', 6], // 0+6<=10 空线 -> approved
      ['startNext', 'NB', 'B', 4], // 4+4=8>5 -> denied
    ],
  });
  const byOrder = Object.fromEntries(report.startNextSequence.map((d) => [d.orderId, d]));
  assert.equal(byOrder.NA.decision, 'approved');
  assert.equal(byOrder.NB.decision, 'denied');
  assert.ok(byOrder.NB.reasons.includes('capacity_worst_case'));
  const occB = report.lines.find((l) => l.id === 'B').occupancy;
  assert.deepEqual(occB.retainedInterval, { lo: 2, hi: 4 });
  assert.equal(occB.conservativeOccupied, 4);
});

test('服务层：清回事件驱动同一管线两次申请的决定翻转', () => {
  const report = runCase({
    limit: 4,
    hold: [1, 3],
    nextNeeds: 3,
    out: [{ boot: 1, time: 0, total: 0 }, { boot: 1, time: 8, total: 10 }],
    in: [{ boot: 1, time: 0, total: 0 }, { boot: 1, time: 8, total: 8 }],
    events: [
      ['startNext', 'J2'],
      ['reclaim', 'J1', 2],
      ['startNext', 'J2'],
    ],
  });
  const [d1, d2] = report.startNextSequence;
  assert.equal(d1.decision, 'denied');
  assert.equal(d2.decision, 'approved');
  const line = report.lines[0];
  assert.deepEqual(line.currentRetention, { lo: 0, hi: 1 });
});
