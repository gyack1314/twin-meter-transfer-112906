import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildMeterLedger, attributeToWindow } from '../src/meters.mjs';
import { runCase } from '../src/index.mjs';

test('窗口边界与采样区间端点重合时可精确归属（无需拆段凭据）', () => {
  const ledger = buildMeterLedger([
    { boot: 1, time: 0, total: 0 },
    { boot: 1, time: 5, total: 5 },
    { boot: 1, time: 10, total: 12 },
  ], { device: 'out' });
  const attr = attributeToWindow(ledger, { start: 0, end: 5 });
  assert.equal(attr.exact, true);
  assert.equal(attr.volume, 5);
});

test('窗口边缘穿入采样区间且无起止条件读数：不得拆段，volume=null 并给出阻塞依据', () => {
  const ledger = buildMeterLedger([
    { boot: 1, time: 0, total: 0 },
    { boot: 1, time: 10, total: 10 }, // [0,10) 总量 10
  ], { device: 'out' });
  const attr = attributeToWindow(ledger, { start: 3, end: 7 });
  assert.equal(attr.exact, false);
  assert.equal(attr.volume, null);
  assert.equal(attr.provablePartial, 0);
  assert.equal(attr.blocked.length, 1);
  assert.equal(attr.blocked[0].code, 'segment_split_without_boundary_evidence');
  assert.match(attr.blocked[0].message, /缺少起止条件凭据/);
});

test('有起止条件读数（checkpoint 累计值）时可从总量精确拆出某段', () => {
  const ledger = buildMeterLedger([
    { boot: 1, time: 0, total: 0 },
    { boot: 1, time: 10, total: 10 },
  ], { device: 'out' });
  const attr = attributeToWindow(ledger, {
    start: 3, end: 7,
    startCheckpoint: { time: 3, total: 3 },
    endCheckpoint: { time: 7, total: 7 },
  });
  assert.equal(attr.exact, true);
  assert.equal(attr.volume, 4); // 7 - 3
  assert.equal(attr.split[0].delta, 4);
});

test('只有时段没有起止条件事件的作业，服务层不把区间总量记为该单流量', () => {
  const report = runCase({
    limit: 10,
    out: [{ boot: 1, time: 0, total: 0 }, { boot: 1, time: 10, total: 10 }],
    in: [{ boot: 1, time: 0, total: 0 }, { boot: 1, time: 10, total: 10 }],
    events: [
      // 只有一个 receive 自称签收，没有 open/close 边界条件，也没有 orders 窗口声明
      ['receive', 'M1', 10, 'only-claim'],
    ],
  });
  const m1 = report.orders.find((o) => o.id === 'M1');
  // 事件引用使 M1 登记为 delivery 候选，但窗口凭据不完整
  assert.equal(m1.window.evidenced, false);
  assert.equal(m1.reconciliation.dispatched, null);
  assert.equal(m1.reconciliation.receivedMeter, null);
  // 签收因缺少原作业交付依据被拒收，未形成任何签收记录
  assert.equal(m1.signOff.state, 'none');
  assert.equal(m1.signOff.signedAmount, 0);
  const rejected = m1.rejectedConfirmations;
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].reason, 'confirmation_without_original_operation');
});

test('显式 orders 窗口 + closeIn 条件：跨采样边缘的拆段阻塞会进入作业依据', () => {
  const report = runCase({
    limit: 20,
    out: [{ boot: 1, time: 0, total: 0 }, { boot: 1, time: 10, total: 10 }],
    in: [{ boot: 1, time: 0, total: 0 }, { boot: 1, time: 10, total: 8 }],
    orders: [{ id: 'S1', line: 'main', window: { start: 2, end: 8 } }],
    events: [['closeIn', 'S1', 8]],
  });
  const s1 = report.orders.find((o) => o.id === 'S1');
  assert.equal(s1.window.evidenced, true);
  assert.equal(s1.attribution.out.exact, false);
  assert.equal(s1.reconciliation.dispatched, null);
  const blockedBasis = s1.basis.find((b) => b.kind === 'segment_blocked');
  assert.ok(blockedBasis);
});

test('显式窗口附带按设备的 checkpoint 时服务层给出精确下发/实收与差额', () => {
  const report = runCase({
    limit: 20,
    out: [{ boot: 1, time: 0, total: 0 }, { boot: 1, time: 10, total: 10 }],
    in: [{ boot: 1, time: 0, total: 0 }, { boot: 1, time: 10, total: 8 }],
    orders: [{
      id: 'S2', line: 'main',
      window: {
        start: 2, end: 8,
        checkpoints: {
          out: { start: { time: 2, total: 2 }, end: { time: 8, total: 8 } },
          in: { start: { time: 2, total: 1 }, end: { time: 8, total: 7 } },
        },
      },
    }],
    events: [['closeIn', 'S2', 8], ['receive', 'S2', 6, 's2-x']],
  });
  const s2 = report.orders.find((o) => o.id === 'S2');
  assert.equal(s2.attribution.out.exact, true);
  assert.equal(s2.attribution.in.exact, true);
  assert.equal(s2.reconciliation.dispatched, 6); // out: 8-2
  assert.equal(s2.reconciliation.receivedMeter, 6); // in: 7-1
  assert.equal(s2.reconciliation.gap, 0);
  assert.equal(s2.signOff.state, 'complete');
});
