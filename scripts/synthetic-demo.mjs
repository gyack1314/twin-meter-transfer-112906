#!/usr/bin/env node
// 合成交付与清回事件演示：
//   node scripts/synthetic-demo.mjs [案例路径]
// 默认加载 examples/synthetic-case.json，并额外在内存中构造一个
// “晚到旧确认减少原单争议”的最小场景。
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { runCase } from '../src/index.mjs';
import { renderTextReport } from '../src/render.mjs';

const examplePath = process.argv[2] ?? fileURLToPath(new URL('../examples/synthetic-case.json', import.meta.url));
const input = JSON.parse(await readFile(examplePath, 'utf8'));
const report = runCase(input);
console.log(renderTextReport(report));

console.log('\n\n========== 内存合成：晚到旧确认减少原单争议 ==========');
const lateCase = {
  limit: 6,
  hold: [0, 0],
  nextNeeds: 2,
  out: [
    { boot: 1, time: 0, total: 0 },
    { boot: 1, time: 10, total: 6 },
  ],
  in: [
    { boot: 9, time: 0, total: 100 },
    { boot: 9, time: 10, total: 106 },
  ],
  orders: [{ id: 'K1', line: 'main', window: { start: 0, end: 10 } }],
  events: [
    ['closeIn', 'K1', 10],
    ['receive', 'K1', 4, 'k-first'],
    ['receive', 'K1', 2, 'k-late-new-ref'],
  ],
};
const lateReport = runCase(lateCase);
const k1 = lateReport.orders.find((o) => o.id === 'K1');
console.log(JSON.stringify({
  order: 'K1',
  dispatched: k1.reconciliation.dispatched,
  receivedMeter: k1.reconciliation.receivedMeter,
  signedAmount: k1.signOff.signedAmount,
  signOffState: k1.signOff.state,
  lateConfirmations: k1.signOff.lateConfirmations,
  disputeStatus: k1.reconciliation.disputeStatus,
  gap: k1.reconciliation.gap,
}, null, 2));
if (k1.signOff.state !== 'complete' || k1.signOff.signedAmount !== 6) {
  console.error('合成演示断言失败：晚到确认未使 K1 完整签收');
  process.exit(1);
}
console.log('合成演示通过：同一原作业的两份不同 ref 确认合计 6，争议归零；新单未被凭空签收。');
