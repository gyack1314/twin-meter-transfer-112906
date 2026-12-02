import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildMeterLedger, attributeToWindow, matchDeliveryRecords } from '../src/meters.mjs';
import { normalizeEvent } from '../src/domain.mjs';

function resetEvents(tuples) {
  return tuples.map((raw, i) => normalizeEvent(raw, i));
}

test('同代次内做差；跨代次（换表归零）绝不相减', () => {
  const ledger = buildMeterLedger([
    { boot: 1, time: 0, total: 96 },
    { boot: 1, time: 4, total: 99 },
    { boot: 2, time: 4, total: 0 },
    { boot: 2, time: 8, total: 7 },
  ], { device: 'out', resetEvents: resetEvents([['reset', 'out', 4]]) });

  assert.equal(ledger.intervals.length, 2);
  assert.deepEqual(ledger.intervals.map((i) => i.delta), [3, 7]);
  assert.equal(ledger.observedFlow, 10);
  assert.equal(ledger.resetBounds[0].toGeneration, '2');
  // 不能出现 0 - 99 之类的跨代次差值
  assert.ok(!ledger.intervals.some((i) => i.delta === -99));
});

test('左闭右开：t=4 的旧表末值关闭 [0,4)，新表零值开启 [4,8)', () => {
  const ledger = buildMeterLedger([
    { boot: 1, time: 0, total: 10 },
    { boot: 1, time: 4, total: 13 },
    { boot: 2, time: 4, total: 0 },
    { boot: 2, time: 8, total: 5 },
  ], { device: 'out', resetEvents: resetEvents([['reset', 'out', 4]]) });
  const [a, b] = ledger.intervals;
  assert.equal(a.start, 0); assert.equal(a.end, 4); assert.equal(a.delta, 3);
  assert.equal(b.start, 4); assert.equal(b.end, 8); assert.equal(b.delta, 5);

  const attr = attributeToWindow(ledger, { start: 0, end: 8 });
  assert.equal(attr.exact, true);
  assert.equal(attr.volume, 8);
});

test('不同采样频率只改变区间粒度：稀疏收端两点仍给出整窗增量', () => {
  const dense = buildMeterLedger([
    { boot: 'a', time: 0, total: 0 }, { boot: 'a', time: 1, total: 1 },
    { boot: 'a', time: 2, total: 3 }, { boot: 'a', time: 3, total: 6 }, { boot: 'a', time: 4, total: 10 },
  ], { device: 'out' });
  const sparse = buildMeterLedger([
    { boot: 'b', time: 0, total: 100 }, { boot: 'b', time: 4, total: 110 },
  ], { device: 'in' });
  assert.equal(dense.observedFlow, 10);
  assert.equal(sparse.observedFlow, 10);
  const attr = attributeToWindow(sparse, { start: 0, end: 4 });
  assert.equal(attr.volume, 10);
});

test('零增量区间证明未实际流过，匹配时排除', () => {
  const ledger = buildMeterLedger([
    { boot: 1, time: 0, total: 5 },
    { boot: 1, time: 2, total: 5 },
    { boot: 1, time: 4, total: 9 },
  ], { device: 'in' });
  assert.equal(ledger.intervals[0].flowed, false);
  assert.equal(ledger.intervals[1].flowed, true);
  const attr = attributeToWindow(ledger, { start: 0, end: 4 });
  const matching = matchDeliveryRecords(ledger, attr, { orderId: 'O1' });
  assert.deepEqual(matching.usable.map((r) => r.delta), [4]);
  assert.ok(matching.excluded.some((e) => e.code === 'zero_flow'));
});

test('累计值回退被标记异常且不计流量', () => {
  const ledger = buildMeterLedger([
    { boot: 1, time: 0, total: 10 },
    { boot: 1, time: 2, total: 4 },
  ], { device: 'out' });
  assert.equal(ledger.anomalies[0].code, 'counter_regression');
  assert.equal(ledger.intervals[0].usableForFlow, false);
  assert.equal(ledger.observedFlow, 0);
});

test('同一时刻重复读数去重并告警', () => {
  const ledger = buildMeterLedger([
    { boot: 1, time: 0, total: 0 },
    { boot: 1, time: 2, total: 3 },
    { boot: 1, time: 2, total: 3 },
    { boot: 1, time: 4, total: 8 },
  ], { device: 'out' });
  assert.equal(ledger.intervals.length, 2);
  assert.ok(ledger.anomalies.some((a) => a.code === 'duplicate_reading'));
  assert.equal(ledger.observedFlow, 8);
});

test('读数乱序到达时台账按时间排序，流量结果与顺序无关（后到顺序不修正流量）', () => {
  const ordered = [
    { boot: 1, time: 0, total: 96 },
    { boot: 1, time: 4, total: 99 },
    { boot: 2, time: 4, total: 0 },
    { boot: 2, time: 8, total: 7 },
  ];
  const shuffled = [ordered[3], ordered[0], ordered[2], ordered[1]]; // 模拟采样/上报乱序
  const a = buildMeterLedger(ordered, { device: 'out', resetEvents: resetEvents([['reset', 'out', 4]]) });
  const b = buildMeterLedger(shuffled, { device: 'out', resetEvents: resetEvents([['reset', 'out', 4]]) });
  const key = (iv) => [iv.start, iv.end, iv.delta];
  assert.deepEqual(
    b.intervals.map(key).sort((x, y) => x[0] - y[0]),
    a.intervals.map(key).sort((x, y) => x[0] - y[0]),
  );
  assert.equal(b.observedFlow, 10);
  assert.equal(a.observedFlow, 10);
});

test('两个读数碰巧相同也不构成同一次作业：匹配只认代次/区间/窗口/流动', () => {
  // 作业 A 与作业 B 的表计绝对读数都出现 100，但时间窗与代次不同
  const ledgerA = buildMeterLedger([
    { boot: 'GA', time: 0, total: 90 }, { boot: 'GA', time: 10, total: 100 },
  ], { device: 'out' });
  const ledgerB = buildMeterLedger([
    { boot: 'GB', time: 20, total: 100 }, { boot: 'GB', time: 30, total: 112 },
  ], { device: 'out' });

  const attrA = attributeToWindow(ledgerA, { start: 0, end: 10 });
  const attrB = attributeToWindow(ledgerB, { start: 20, end: 30 });
  const matchA = matchDeliveryRecords(ledgerA, attrA, { orderId: 'A' });
  const matchB = matchDeliveryRecords(ledgerB, attrB, { orderId: 'B' });

  assert.equal(matchA.usable[0].counterRange[1], 100); // 末读数碰巧是 100
  assert.equal(matchB.usable[0].counterRange[0], 100); // 首读数碰巧是 100
  assert.notEqual(matchA.usable[0].intervalId, matchB.usable[0].intervalId);
  assert.equal(matchA.usable[0].orderId, 'A');
  assert.equal(matchB.usable[0].orderId, 'B');
  // 把 B 的窗口套到 A 的台账：没有任何可用记录（数值相同也不能跨窗匹配）
  const cross = attributeToWindow(ledgerA, { start: 20, end: 30 });
  assert.equal(cross.volume, null);
  assert.equal(matchDeliveryRecords(ledgerA, cross, { orderId: 'B' }).usable.length, 0);
});
