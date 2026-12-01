// HTTP 适配层：把柜台命令暴露为 JSON API，零依赖，基于 node:http。
import { createServer } from 'node:http';
import { AppError } from './domain.mjs';
import { createStore, loadSamples } from './store.mjs';
import { createApp } from './app.mjs';

// 路径 -> 应用方法名
const ROUTES = new Map([
  ['POST /commands/availability', 'availability'],
  ['POST /commands/lock-kit', 'lockKit'],
  ['POST /commands/change-prepared-kit', 'changePreparedKit'],
  ['POST /commands/pick-up', 'pickUp'],
  ['POST /commands/register-return', 'registerReturn'],
  ['POST /commands/confirm-exchange', 'confirmExchange'],
  ['POST /commands/close-inspection', 'closeInspection'],
  ['POST /commands/report-fault', 'reportFault'],
  ['POST /commands/clear-fault', 'clearFault'],
  ['POST /commands/maintenance-hold', 'addMaintenanceHold'],
  ['POST /commands/make-offer', 'makeOffer'],
  ['POST /commands/decide-offer', 'decideOffer'],
  ['POST /commands/closure-decision', 'closureDecision'],
  ['POST /commands/resolve-damage', 'resolveDamage'],
  ['POST /commands/release-deposit', 'releaseDeposit'],
  ['POST /queries/shop-view', 'shopView'],
  ['POST /queries/renter-view', 'renterView'],
  ['GET /health', 'health'],
]);

export async function createCounterServer(options = {}) {
  const sampleDir = options.sampleDir ?? new URL('../samples/', import.meta.url);
  const tables = options.tables ?? await loadSamples(sampleDir);
  const store = createStore(tables);
  const app = createApp(store);

  return createServer(async (request, response) => {
    response.setHeader('content-type', 'application/json; charset=utf-8');
    const pathname = new URL(request.url, 'http://localhost').pathname;
    const route = ROUTES.get(`${request.method} ${pathname}`);

    if (!route) {
      response.writeHead(404);
      response.end(JSON.stringify({ error: '未登记的接口', path: pathname }));
      return;
    }
    const methodName = route;
    if (methodName === 'health') {
      response.end(JSON.stringify({ status: 'ok' }));
      return;
    }

    let payload;
    try {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const raw = Buffer.concat(chunks).toString('utf8');
      payload = raw ? JSON.parse(raw) : {};
    } catch {
      response.writeHead(400);
      response.end(JSON.stringify({ error: '请求体不是合法 JSON' }));
      return;
    }

    try {
      const result = await app[methodName](payload);
      response.writeHead(200);
      response.end(JSON.stringify(result));
    } catch (error) {
      if (error instanceof AppError) {
        response.writeHead(422);
        response.end(JSON.stringify({ error: error.message, code: error.code, details: error.details ?? null }));
        return;
      }
      response.writeHead(500);
      response.end(JSON.stringify({ error: '服务内部错误', detail: String(error?.message ?? error) }));
    }
  });
}
