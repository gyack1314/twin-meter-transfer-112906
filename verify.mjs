#!/usr/bin/env node
// 内置案例的确定性核对脚本：node verify.mjs [案例.json]
// 不依赖测试框架；任何一条关键规则不符即退出码 1。
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { runCase } from './src/index.mjs';

const defaultCase = fileURLToPath(new URL('./inputs/case.json', import.meta.url));
const path = process.argv[2] ?? defaultCase;

const input = JSON.parse(await readFile(path, 'utf8'));
const report = runCase(input);
const failures = [];
const check = (name, actual, expected) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `  actual=${JSON.stringify(actual)} expected=${JSON.stringify(expected)}`}`);
  if (!ok) failures.push(name);
};

const j1 = report.orders.find((o) => o.id === 'J1');
const j2Decisions = report.startNextSequence.filter((d) => d.orderId === 'J2');
const mainLine = report.lines.find((l) => l.id === report.case.defaultLine);
const outMeter = report.meters.out;
const inMeter = report.meters.in;

check('出端跨换表代次合计下发 = 3 + 7 = 10', j1.reconciliation.dispatched, 10);
check('收端代次区间实收 = 8', j1.reconciliation.receivedMeter, 8);
check('可证明收水量 = 8（差额不直接计遗失）', j1.reconciliation.provableReceived, 8);
check('出端台账观测流量', outMeter.observedFlow, 10);
check('收端台账观测流量', inMeter.observedFlow, 8);
check('出端代次数（boot 1 / boot 2）', outMeter.generations.map((g) => g.generation), ['1', '2']);
check('reset 绑定代次 1 -> 2 @t=4', [outMeter.resetBounds[0]?.time, outMeter.resetBounds[0]?.fromGeneration, outMeter.resetBounds[0]?.toGeneration], [4, '1', '2']);
check('J1 有效签收数量（重复 ref=x 只算一次）', j1.signOff.signedAmount, 8);
check('J1 重复计数识别份数', j1.signOff.duplicateCount, 1);
check('J1 签收状态为部分签收', j1.signOff.state, 'partial');
check('J1 待核差额 = 2', j1.buckets.differencePending.amount, 2);
check('清回后原保留区间重核 = [0,1]（control 锚点）', mainLine.currentRetention ? [mainLine.currentRetention.lo, mainLine.currentRetention.hi] : null, [0, 1]);
check('第一次 startNext（清回前）被驳回', j2Decisions[0]?.decision, 'denied');
check('第一次驳回原因含容量不足', j2Decisions[0]?.reasons.includes('capacity_worst_case'), true);
check('第二次 startNext（清回后）放行', j2Decisions[1]?.decision, 'approved');
check('control 锚点全部匹配', report.controlVerification?.allMatch, true);
const independent = report.controlVerification.checks.find((c) => c.id === 'independentLine');
check('独立管线 [0,0]+3<=limit3 可启动', independent?.match, true);
check('主管线仍占用区间', mainLine.occupancy.retainedInterval, { lo: 0, hi: 1 });
check('J1 依据条目非空（可查询依据）', j1.basis.length > 5, true);

console.log('\n关键数字：', JSON.stringify({
  dispatched: j1.reconciliation.dispatched,
  received: j1.reconciliation.provableReceived,
  gap: j1.reconciliation.gap,
  holdAfterReclaim: mainLine.currentRetention,
  j2: j2Decisions.map((d) => ({ seq: d.seq + 1, decision: d.decision })),
  occupied: mainLine.occupancy.retainedInterval,
}, null, 2));

if (failures.length) {
  console.error(`\nverify 失败：${failures.length} 项 -> ${failures.join(', ')}`);
  process.exit(1);
}
console.log('\nVERIFY OK：内置案例全部关键规则核对通过。');
