import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DeliveryService, runCase } from '../src/index.mjs';

function baseCase(overrides = {}) {
  return {
    limit: 10,
    hold: [0, 0],
    nextNeeds: 3,
    out: [{ boot: 1, time: 0, total: 0 }, { boot: 1, time: 10, total: 10 }],
    in: [{ boot: 4, time: 0, total: 0 }, { boot: 4, time: 10, total: 8 }],
    orders: [{ id: 'O1', line: 'main', window: { start: 0, end: 10 } }],
    events: [
      ['closeIn', 'O1', 10],
      ['receive', 'O1', 8, 'ref-1'],
    ],
    ...overrides,
  };
}

test('同一 ref 的晚到重复计数幂等：签收金额不翻倍', () => {
  const report = runCase(baseCase({
    events: [
      ['closeIn', 'O1', 10],
      ['receive', 'O1', 8, 'ref-1'],
      ['receive', 'O1', 8, 'ref-1'],
      ['receive', 'O1', 8, 'ref-1'],
    ],
  }));
  const o1 = report.orders.find((o) => o.id === 'O1');
  assert.equal(o1.signOff.signedAmount, 8);
  assert.equal(o1.signOff.distinctConfirmations, 1);
  assert.equal(o1.signOff.duplicateCount, 2);
  assert.equal(o1.signOff.state, 'partial'); // 下发 10，签收 8
  assert.equal(o1.buckets.differencePending.amount, 2);
});

test('晚到的新 ref 旧确认绑定原作业，可补齐签收并减少争议', () => {
  const report = runCase(baseCase({
    events: [
      ['closeIn', 'O1', 10],
      ['receive', 'O1', 8, 'ref-1'],
      ['reclaim', 'O1', 2],
      ['receive', 'O1', 2, 'ref-late'], // 晚到的另一份计数
    ],
  }));
  const o1 = report.orders.find((o) => o.id === 'O1');
  assert.equal(o1.signOff.signedAmount, 10);
  assert.equal(o1.signOff.state, 'complete');
  // 新 ref 的晚到旧确认确实被入账并标记为晚到，作用于原作业 O1
  const lateNew = o1.signOff.lateConfirmations.find((c) => c.ref === 'ref-late');
  assert.ok(lateNew, '应包含晚到的新 ref 确认');
  assert.equal(lateNew.amount, 2);
  // 表计实收仍为 8（确认不回写流量），但签收覆盖了全部下发
  assert.equal(o1.reconciliation.receivedMeter, 8);
  assert.equal(o1.reconciliation.gap, 2);
  assert.equal(o1.reconciliation.reclaimed, 2);
  assert.deepEqual(o1.reconciliation.reassessedHold, { lo: 0, hi: 0 }); // [0,0]-2 截断
});

test('只有 startNext 申请的新单收到签收必须被拒收，不产生新单签收', () => {
  const report = runCase({
    limit: 10,
    hold: [0, 0],
    nextNeeds: 3,
    out: [{ boot: 1, time: 0, total: 0 }, { boot: 1, time: 10, total: 10 }],
    in: [{ boot: 1, time: 0, total: 0 }, { boot: 1, time: 10, total: 10 }],
    events: [
      ['startNext', 'N1'],
      ['receive', 'N1', 3, 'ghost-ref'],
    ],
  });
  const n1 = report.orders.find((o) => o.id === 'N1');
  assert.equal(n1.kind, 'nextApplication');
  assert.equal(n1.confirmations.length, 0);
  assert.equal(n1.rejectedConfirmations.length, 1);
  assert.equal(n1.rejectedConfirmations[0].reason, 'confirmation_without_original_operation');
  const log = report.ingestionLog.find((e) => e.type === 'receive');
  assert.equal(log.outcome, 'rejected');
  assert.ok(report.warnings.some((w) => w.code === 'confirmation_without_original_operation'));
});

test('同一 ref 携带不同数量视为冲突重报，拒绝入账', () => {
  const report = runCase(baseCase({
    events: [
      ['closeIn', 'O1', 10],
      ['receive', 'O1', 8, 'same-ref'],
      ['receive', 'O1', 9, 'same-ref'],
    ],
  }));
  const o1 = report.orders.find((o) => o.id === 'O1');
  assert.equal(o1.signOff.signedAmount, 8); // 冲突的 9 不入账
  assert.equal(o1.duplicateConfirmations[0].samePayload, false);
  assert.ok(o1.rejectedConfirmations.some((r) => r.reason === 'confirmation_ref_conflict'));
});

test('金额相同的两份确认属于不同作业时互不串单', () => {
  const report = runCase({
    limit: 20,
    hold: [0, 0],
    out: [
      { boot: 1, time: 0, total: 0 }, { boot: 1, time: 5, total: 8 },
      { boot: 2, time: 6, total: 0 }, { boot: 2, time: 10, total: 8 },
    ],
    in: [
      { boot: 9, time: 0, total: 0 }, { boot: 9, time: 5, total: 8 },
      { boot: 10, time: 6, total: 0 }, { boot: 10, time: 10, total: 8 },
    ],
    orders: [
      { id: 'A', line: 'main', window: { start: 0, end: 5 } },
      { id: 'B', line: 'main', window: { start: 6, end: 10 } },
    ],
    events: [
      ['reset', 'out', 6],
      ['reset', 'in', 6],
      ['closeIn', 'A', 5],
      ['closeIn', 'B', 10],
      ['receive', 'A', 8, 'eq'],
      ['receive', 'B', 8, 'eq'], // 同 ref 字符串但不同作业 -> 各自独立
    ],
  });
  const a = report.orders.find((o) => o.id === 'A');
  const b = report.orders.find((o) => o.id === 'B');
  assert.equal(a.signOff.signedAmount, 8);
  assert.equal(b.signOff.signedAmount, 8);
  assert.equal(a.signOff.distinctConfirmations, 1);
  assert.equal(b.signOff.distinctConfirmations, 1);
  assert.equal(a.signOff.duplicateCount, 0);
  assert.equal(b.signOff.duplicateCount, 0);
});

test('服务增量追加事件后整体重算，结果与一次性加载一致（事件溯源）', () => {
  const svc = new DeliveryService();
  const first = svc.load(baseCase({ events: [['closeIn', 'O1', 10], ['receive', 'O1', 8, 'ref-1']] }));
  assert.equal(first.summary.provableReceived, 8);
  const after = svc.appendEvent(['receive', 'O1', 2, 'ref-late']);
  const o1 = after.orders.find((o) => o.id === 'O1');
  assert.equal(o1.signOff.signedAmount, 10);
  assert.equal(after.ingestionLog.length, 3); // 重算后日志来自完整事件序列
  // 再追加重复事件保持幂等
  const again = svc.appendEvent(['receive', 'O1', 2, 'ref-late']);
  const o1b = again.orders.find((o) => o.id === 'O1');
  assert.equal(o1b.signOff.signedAmount, 10);
  assert.equal(o1b.signOff.duplicateCount, 1);
});

test('未知作业的确认被拒收且不抛断服务', () => {
  const report = runCase({ events: [['receive', 'GHOST', 1, 'x']] });
  assert.ok(report.errors.length === 0 || report.warnings.some((w) => w.code === 'unbound_confirmation' || w.code === 'confirmation_without_original_operation'));
  const ghostLog = report.ingestionLog[0];
  assert.equal(ghostLog.outcome, 'rejected');
});
