import assert from 'node:assert/strict';
import { readFile, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { runCase } from '../src/index.mjs';

const caseUrl = new URL('../inputs/case.json', import.meta.url);
const casePath = fileURLToPath(caseUrl);
const input = JSON.parse(await readFile(casePath, 'utf8'));
const report = runCase(input);
const j1 = report.orders.find((o) => o.id === 'J1');
const mainLine = report.lines.find((l) => l.id === report.case.defaultLine);
const j2Decisions = report.startNextSequence.filter((d) => d.orderId === 'J2');

test('canonical：出端跨换表代次按区间合计 3+7=10，不跨代次相减', () => {
  assert.equal(report.meters.out.observedFlow, 10);
  assert.deepEqual(report.meters.out.generations.map((g) => g.generation), ['1', '2']);
  assert.deepEqual(report.meters.out.generations.map((g) => g.observedFlow), [3, 7]);
  const reset = report.meters.out.resetBounds[0];
  assert.deepEqual([reset.time, reset.fromGeneration, reset.toGeneration, reset.oldCloseTotal, reset.newOpenTotal],
    [4, '1', '2', 99, 0]);
  assert.equal(j1.reconciliation.dispatched, 10);
});

test('canonical：收端不同采样频率（t=0 与 t=8 两点）区间增量 8', () => {
  assert.equal(report.meters.in.generations.length, 1);
  assert.equal(report.meters.in.generations[0].intervals[0].delta, 8);
  assert.equal(j1.reconciliation.receivedMeter, 8);
  assert.equal(j1.reconciliation.provableReceived, 8);
});

test('canonical：历史累计基数 96/5 等不被计入本单流量', () => {
  const outIntervals = report.meters.out.generations.flatMap((g) => g.intervals);
  for (const iv of outIntervals) assert.ok(iv.delta <= 7);
  assert.equal(outIntervals.every((iv) => iv.openTotal !== 96 || iv.delta === 3), true);
});

test('canonical：同一 ref=x 的晚到重复计数幂等去重，只签收 8', () => {
  assert.equal(j1.signOff.signedAmount, 8);
  assert.equal(j1.signOff.distinctConfirmations, 1);
  assert.equal(j1.signOff.duplicateCount, 1);
  assert.equal(j1.duplicateConfirmations[0].ref, 'x');
  assert.equal(j1.duplicateConfirmations[0].duplicateOfSeq, 2); // 首份在事件下标 2（第 3 条）
  assert.equal(j1.signOff.state, 'partial');
  assert.equal(j1.signOff.uncovered, 2);
});

test('canonical：差额 2 保持待核且不被计为遗失，hold [1,3] 与差额相容', () => {
  const d = j1.buckets.differencePending;
  assert.equal(d.amount, 2);
  assert.equal(d.lossDeclared, false);
  assert.deepEqual(d.holdAtClose, { lo: 1, hi: 3 });
  assert.equal(d.reclaimConfirmed, 2);
  assert.deepEqual(d.reassessedHold, { lo: 0, hi: 1 });
  assert.ok(j1.reconciliation.reasonCodes.includes('gap_within_hold_bounds'));
});

test('canonical：清回后主管线仍占用区间 [0,1]（control 锚点）', () => {
  assert.deepEqual(mainLine.currentRetention, { lo: 0, hi: 1 });
  assert.deepEqual(mainLine.occupancy.retainedInterval, { lo: 0, hi: 1 });
  assert.equal(mainLine.occupancy.conservativeOccupied, 1);
  assert.equal(mainLine.reclaimedTotal, 2);
  const anchor = report.controlVerification.checks.find((c) => c.id === 'confirmedAfterReclaim.remaining');
  assert.deepEqual(anchor.expected, [0, 1]);
  assert.deepEqual(anchor.actual, [0, 1]);
  assert.equal(anchor.match, true);
  assert.equal(report.controlVerification.allMatch, true);
});

test('canonical：两次 startNext 按清回时点分别驳回与放行', () => {
  assert.equal(j2Decisions.length, 2);
  assert.equal(j2Decisions[0].seq, 3); // 事件下标 3
  assert.equal(j2Decisions[0].decision, 'denied');
  assert.ok(j2Decisions[0].reasons.includes('capacity_worst_case'));
  assert.ok(j2Decisions[0].reasons.includes('clearance_status'));
  assert.deepEqual(j2Decisions[0].snapshot.retention, { lo: 1, hi: 3 });
  assert.equal(j2Decisions[0].snapshot.worstTotal, 6); // 3 + 3 > limit 4

  assert.equal(j2Decisions[1].seq, 6);
  assert.equal(j2Decisions[1].decision, 'approved');
  assert.equal(j2Decisions[1].snapshot.worstTotal, 4); // (3-2) + 3 = 4 = limit
  assert.equal(j2Decisions[1].clearanceState, 'partially_cleared');
});

test('canonical：独立管线 control.independentLine 闸门 [0,0]+3<=3 放行', () => {
  const c = report.controlVerification.checks.find((x) => x.id === 'independentLine');
  assert.equal(c.match, true);
  assert.equal(c.actual.gateDecision, 'approved');
});

test('canonical：J2 始终只是申请，没有任何表计记录与签收', () => {
  const j2 = report.orders.find((o) => o.id === 'J2');
  assert.equal(j2.kind, 'nextApplication');
  assert.equal(j2.recordMatching.usable.length, 0);
  assert.equal(j2.confirmations.length, 0);
  assert.equal(j2.signOff, null);
});

test('canonical：每条关键数字都能查到依据', () => {
  assert.ok(j1.basis.length >= 8);
  const kinds = new Set(j1.basis.map((b) => b.kind));
  for (const k of ['meter_interval', 'boundary_event', 'confirmation', 'duplicate_confirmation', 'reclaim', 'hold_bounds']) {
    assert.ok(kinds.has(k), `缺少依据类型 ${k}`);
  }
  const meterBasis = j1.basis.filter((b) => b.kind === 'meter_interval');
  assert.equal(meterBasis.length, 3); // out 两段 + in 一段
});

test('canonical：摄入日志如实记录重复与办理结果', () => {
  const outcomes = report.ingestionLog.map((e) => `${e.type}:${e.outcome}`);
  assert.ok(outcomes.includes('receive:accepted'));
  assert.ok(outcomes.filter((x) => x === 'receive:duplicate').length === 1);
  assert.ok(outcomes.includes('reclaim:recorded'));
  assert.ok(outcomes.includes('startNext:decision_denied'));
  assert.ok(outcomes.includes('startNext:decision_approved'));
});

test('CLI：node delivery.mjs <case> 输出可解析 JSON 且包含锚点', () => {
  const entry = fileURLToPath(new URL('../delivery.mjs', import.meta.url));
  const got = spawnSync(process.execPath, [entry, casePath], { encoding: 'utf8' });
  assert.equal(got.status, 0, got.stderr);
  const parsed = JSON.parse(got.stdout);
  assert.equal(parsed.schema, 'twin-meter-delivery/report@1');
  assert.equal(parsed.summary.provableReceived, 8);
  assert.equal(parsed.controlVerification.allMatch, true);
});

test('CLI：不传案例时从任意工作目录使用内置 inputs/case.json', () => {
  const entry = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
  const got = spawnSync(process.execPath, [entry], { cwd: '/tmp', encoding: 'utf8' });
  assert.equal(got.status, 0, got.stderr);
  const parsed = JSON.parse(got.stdout);
  assert.equal(parsed.summary.dispatched, 10);
});

test('CLI：文本格式包含中文分桶与锚点结论', () => {
  const entry = fileURLToPath(new URL('../delivery.mjs', import.meta.url));
  const got = spawnSync(process.execPath, [entry, casePath, '--format', 'text'], { encoding: 'utf8' });
  assert.equal(got.status, 0, got.stderr);
  assert.match(got.stdout, /部分签收/);
  assert.match(got.stdout, /\[0, 1\]/);
  assert.match(got.stdout, /VERIFY|锚点全部匹配：是/);
});

test('CLI：损坏 JSON 以非零退出并指出文件', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'delivery-cli-'));
  try {
    const bad = join(dir, 'bad.json');
    await writeFile(bad, '{not json');
    const entry = fileURLToPath(new URL('../delivery.mjs', import.meta.url));
    const got = spawnSync(process.execPath, [entry, bad], { encoding: 'utf8' });
    assert.notEqual(got.status, 0);
    assert.match(got.stderr, /bad\.json/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
