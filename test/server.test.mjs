import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { createServer } from '../src/server.mjs';
import { DeliveryService } from '../src/service.mjs';

const casePath = fileURLToPath(new URL('../inputs/case.json', import.meta.url));
const canonical = JSON.parse(await readFile(casePath, 'utf8'));

async function withServer(service, fn) {
  const server = createServer(service);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  try {
    await fn(base);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('HTTP：健康检查与完整报告查询', async () => {
  const service = new DeliveryService();
  service.load(canonical);
  await withServer(service, async (base) => {
    const health = await fetch(`${base}/health`).then((r) => r.json());
    assert.equal(health.ok, true);

    const report = await fetch(`${base}/api/report`).then((r) => r.json());
    assert.equal(report.schema, 'twin-meter-delivery/report@1');
    assert.equal(report.summary.provableReceived, 8);

    const j1 = await fetch(`${base}/api/orders/J1`).then((r) => r.json());
    assert.equal(j1.id, 'J1');
    assert.equal(j1.signOff.state, 'partial');
    assert.ok(j1.basis.length >= 8);

    const occ = await fetch(`${base}/api/lines/main/occupancy`).then((r) => r.json());
    assert.deepEqual(occ.retainedInterval, { lo: 0, hi: 1 });

    const basis = await fetch(`${base}/api/basis/J1`).then((r) => r.json());
    assert.equal(basis.orderId, 'J1');
    assert.ok(basis.basis.length > 0);

    const list = await fetch(`${base}/api/orders`).then((r) => r.json());
    assert.ok(list.some((o) => o.id === 'J2' && o.kind === 'nextApplication'));
  });
});

test('HTTP：通过接口办理新签收与清回，状态随事件重算', async () => {
  const service = new DeliveryService();
  service.load({
    limit: 6,
    hold: [1, 2],
    nextNeeds: 2,
    out: [{ boot: 1, time: 0, total: 0 }, { boot: 1, time: 10, total: 6 }],
    in: [{ boot: 1, time: 0, total: 0 }, { boot: 1, time: 10, total: 5 }],
    orders: [{ id: 'A', line: 'main', window: { start: 0, end: 10 } }],
    events: [['closeIn', 'A', 10]],
  });
  await withServer(service, async (base) => {
    // 部分签收 5
    let res = await fetch(`${base}/api/orders/A/sign`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ amount: 5, ref: 'http-1' }),
    });
    let body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.order.signOff.state, 'partial');
    assert.equal(body.order.signOff.signedAmount, 5);

    // 重复 ref 幂等
    res = await fetch(`${base}/api/events`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ events: [['receive', 'A', 5, 'http-1']] }),
    });
    body = await res.json();
    assert.equal(body.ok, true);
    const report = await fetch(`${base}/api/orders/A`).then((r) => r.json());
    assert.equal(report.signOff.signedAmount, 5);
    assert.equal(report.signOff.duplicateCount, 1);

    // 清回 1：保留区间 [1,2] -> [0,1]
    res = await fetch(`${base}/api/orders/A/reclaim`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ amount: 1 }),
    });
    body = await res.json();
    assert.deepEqual(body.occupancy.retainedInterval, { lo: 0, hi: 1 });

    // 先为新单 N1 提交启动申请（此时管线状态已含清回后 [0,1]）
    res = await fetch(`${base}/api/lines/main/start-next`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ order: 'N1', need: 2 }),
    });
    body = await res.json();
    assert.equal(body.decision.decision, 'approved');

    // 再试图为只有申请的 N1 办理签收：必须被业务拒绝
    res = await fetch(`${base}/api/orders/N1/sign`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ amount: 2, ref: 'ghost' }),
    });
    body = await res.json();
    assert.equal(body.ok, true);
    const n1 = await fetch(`${base}/api/orders/N1`).then((r) => r.json());
    assert.equal(n1.kind, 'nextApplication');
    assert.equal(n1.confirmations.length, 0);
    assert.equal(n1.rejectedConfirmations[0].reason, 'confirmation_without_original_operation');
  });
});

test('HTTP：POST /api/case 可载入全新案例；坏 JSON 与未知路由返回 4xx', async () => {
  const service = new DeliveryService();
  await withServer(service, async (base) => {
    let res = await fetch(`${base}/api/case`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(canonical),
    });
    let body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.summary.provableReceived, 8);

    res = await fetch(`${base}/api/case`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: '{broken',
    });
    assert.equal(res.status, 400);
    body = await res.json();
    assert.equal(body.ok, false);

    res = await fetch(`${base}/api/nope`);
    assert.equal(res.status, 404);

    res = await fetch(`${base}/api/orders/missing`);
    assert.equal(res.status, 404);
  });
});

test('HTTP：读数接入端点把新表读数并入台账', async () => {
  const service = new DeliveryService();
  service.load({ limit: 5, events: [] });
  await withServer(service, async (base) => {
    const res = await fetch(`${base}/api/readings`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ device: 'out', readings: [{ boot: 1, time: 0, total: 0 }, { boot: 1, time: 4, total: 4 }] }),
    });
    const body = await res.json();
    assert.equal(body.ok, true);
    const report = await fetch(`${base}/api/report`).then((r) => r.json());
    assert.equal(report.meters.out.observedFlow, 4);
  });
});
