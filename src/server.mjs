// 本地设备接入与交付签收 HTTP 服务（仅用 Node 内置模块）。
//
// 启动：node src/server.mjs [--port 8787] [--case inputs/case.json]
// 路由：
//   GET  /health                         健康检查
//   GET  /api/report                     当前完整核对报告
//   POST /api/case                       载入完整案例对象（替换当前状态）
//   POST /api/readings                   接入一批读数 {device, readings:[...]} 或单条读数
//   POST /api/events                     接入事件 {events:[...]} 或单个事件（数组/对象）
//   POST /api/orders/:id/sign            办理签收 {amount, ref}  -> 追加 receive 事件
//   POST /api/orders/:id/reclaim         办理清回 {amount}      -> 追加 reclaim 事件
//   POST /api/lines/:id/start-next      核对下一单 {order, need}
//   GET  /api/orders                     作业单列表
//   GET  /api/orders/:id                 作业单详情（含依据 basis）
//   GET  /api/lines/:id/occupancy        查询管线仍占用量
//   GET  /api/basis/:orderId             查询某作业的全部依据

import { createServer as createHttpServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DeliveryService } from './service.mjs';

const MAX_BODY = 2 * 1024 * 1024;

export function createApp(service = new DeliveryService()) {
  return async function handler(req, res) {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const pathname = url.pathname.replace(/\/+$/, '') || '/';
    try {
      if (req.method === 'GET' && pathname === '/health') {
        return sendJson(res, 200, { ok: true, service: 'twin-meter-delivery', time: new Date().toISOString() });
      }

      if (req.method === 'GET' && pathname === '/api/report') {
        return sendJson(res, 200, service.getReport());
      }

      if (req.method === 'POST' && pathname === '/api/case') {
        const body = await readJsonBody(req);
        const report = service.load(body);
        return sendJson(res, 200, { ok: true, summary: report.summary, controlVerification: report.controlVerification });
      }

      if (req.method === 'POST' && pathname === '/api/readings') {
        const body = await readJsonBody(req);
        const device = String(body.device ?? body.meter ?? 'out');
        const readings = Array.isArray(body.readings) ? body.readings : [body];
        let report;
        for (const reading of readings) report = service.appendReading(device, reading);
        return sendJson(res, 200, { ok: true, accepted: readings.length, summary: report.summary });
      }

      if (req.method === 'POST' && pathname === '/api/events') {
        const body = await readJsonBody(req);
        const events = Array.isArray(body.events) ? body.events : (Array.isArray(body) ? body : [body]);
        let report;
        for (const event of events) report = service.appendEvent(event);
        return sendJson(res, 200, { ok: true, accepted: events.length, ingestionLog: report.ingestionLog.slice(-events.length) });
      }

      const signMatch = pathname.match(/^\/api\/orders\/([^/]+)\/sign$/);
      if (req.method === 'POST' && signMatch) {
        const orderId = decodeURIComponent(signMatch[1]);
        const body = await readJsonBody(req);
        if (!Number.isFinite(Number(body.amount))) return sendError(res, 400, 'amount 必须是数值');
        const report = service.appendEvent({ type: 'receive', order: orderId, amount: Number(body.amount), ref: body.ref ?? body.receiptId ?? null });
        const order = report.orders.find((o) => o.id === orderId);
        return sendJson(res, 200, { ok: true, order: order ? { id: order.id, signOff: order.signOff, reconciliation: order.reconciliation } : null });
      }

      const reclaimMatch = pathname.match(/^\/api\/orders\/([^/]+)\/reclaim$/);
      if (req.method === 'POST' && reclaimMatch) {
        const orderId = decodeURIComponent(reclaimMatch[1]);
        const body = await readJsonBody(req);
        if (!Number.isFinite(Number(body.amount))) return sendError(res, 400, 'amount 必须是数值');
        const report = service.appendEvent({ type: 'reclaim', order: orderId, amount: Number(body.amount) });
        const line = report.lines.find((l) => l.id === 'main') ?? report.lines[0];
        return sendJson(res, 200, { ok: true, occupancy: line?.occupancy ?? null });
      }

      const startMatch = pathname.match(/^\/api\/lines\/([^/]+)\/start-next$/);
      if (req.method === 'POST' && startMatch) {
        const lineId = decodeURIComponent(startMatch[1]);
        const body = await readJsonBody(req);
        const orderId = String(body.order ?? body.orderId ?? `NEXT-${Date.now()}`);
        const event = { type: 'startNext', order: orderId, line: lineId };
        if (body.need !== undefined) event.need = Number(body.need);
        const report = service.appendEvent(event);
        const decision = report.startNextSequence.at(-1);
        return sendJson(res, 200, { ok: true, decision });
      }

      if (req.method === 'GET' && pathname === '/api/orders') {
        const report = service.getReport();
        return sendJson(res, 200, report.orders.map((o) => ({ id: o.id, kind: o.kind, lineId: o.lineId, signOff: o.signOff, reconciliation: o.reconciliation, buckets: o.buckets })));
      }

      const orderMatch = pathname.match(/^\/api\/orders\/([^/]+)$/);
      if (req.method === 'GET' && orderMatch) {
        const orderId = decodeURIComponent(orderMatch[1]);
        const report = service.getReport();
        const order = report.orders.find((o) => o.id === orderId);
        if (!order) return sendError(res, 404, `作业单 ${orderId} 不存在`);
        return sendJson(res, 200, order);
      }

      const occupancyMatch = pathname.match(/^\/api\/lines\/([^/]+)\/occupancy$/);
      if (req.method === 'GET' && occupancyMatch) {
        const lineId = decodeURIComponent(occupancyMatch[1]);
        try {
          return sendJson(res, 200, service.queryOccupancy(lineId));
        } catch (error) {
          return sendError(res, 404, error.message);
        }
      }

      const basisMatch = pathname.match(/^\/api\/basis\/([^/]+)$/);
      if (req.method === 'GET' && basisMatch) {
        const orderId = decodeURIComponent(basisMatch[1]);
        try {
          return sendJson(res, 200, service.queryBasis(orderId));
        } catch (error) {
          return sendError(res, 404, error.message);
        }
      }

      if (pathname === '/' ) {
        return sendJson(res, 200, {
          name: 'twin-meter-delivery',
          endpoints: ['GET /health', 'GET /api/report', 'POST /api/case', 'POST /api/readings', 'POST /api/events',
            'POST /api/orders/:id/sign', 'POST /api/orders/:id/reclaim', 'POST /api/lines/:id/start-next',
            'GET /api/orders', 'GET /api/orders/:id', 'GET /api/lines/:id/occupancy', 'GET /api/basis/:orderId'],
        });
      }

      return sendError(res, 404, `无此路由：${req.method} ${pathname}`);
    } catch (error) {
      return sendError(res, 400, error.message ?? String(error));
    }
  };
}

export function createServer(service) {
  return createHttpServer(createApp(service));
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload, null, 2);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(body);
}

function sendError(res, status, message) {
  sendJson(res, status, { ok: false, error: message });
}

async function readJsonBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw new Error('请求体超过 2MB 限制');
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text.trim()) return {};
  return JSON.parse(text);
}

function parseArgs(argv) {
  const opts = { port: Number(process.env.PORT ?? 8787), casePath: fileURLToPath(new URL('../inputs/case.json', import.meta.url)) };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--port' || argv[i] === '-p') opts.port = Number(argv[i + 1]);
    else if (argv[i].startsWith('--port=')) opts.port = Number(argv[i].slice(7));
    else if (argv[i] === '--case' || argv[i] === '-c') opts.casePath = resolve(argv[i + 1]);
  }
  return opts;
}

const invokedDirectly = process.argv[1] &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (invokedDirectly) {
  const opts = parseArgs(process.argv.slice(2));
  const service = new DeliveryService();
  try {
    const text = await readFile(opts.casePath, 'utf8');
    service.load(JSON.parse(text));
    console.log(`已载入案例 ${opts.casePath}`);
  } catch (error) {
    console.warn(`未载入初始案例（${error.message}）；服务仍可通过 POST /api/case 接入`);
  }
  const server = createServer(service);
  server.listen(opts.port, '127.0.0.1', () => {
    console.log(`本地设备接入服务已启动：http://127.0.0.1:${opts.port}（Ctrl+C 停止）`);
  });
  const shutdown = () => server.close(() => process.exit(0));
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
