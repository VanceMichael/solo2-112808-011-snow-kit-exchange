import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';

import { createCounterServer } from '../service/http.mjs';

async function withServer(run) {
  const server = await createCounterServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    await run(`http://127.0.0.1:${server.address().port}`);
  } finally {
    server.close();
    server.closeAllConnections();
    await once(server, 'close');
  }
}

test('HTTP 层：健康检查、查询与领域错误都返回结构化 JSON', async () => {
  await withServer(async (base) => {
    const health = await fetch(`${base}/health`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { status: 'ok' });

    const reply = await fetch(`${base}/commands/availability`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ booking: 'R1', at: '2026-12-18T10:00:00+08:00' }),
    });
    assert.equal(reply.status, 200);
    const data = await reply.json();
    assert.equal(data.booking, 'R1');
    assert.ok(Array.isArray(data.kits) && data.kits.length > 0);

    const bad = await fetch(`${base}/commands/pick-up`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        booking: 'R1',
        at: '2026-12-18T10:00:00+08:00',
        shop: 'hill',
        assets: ['S02'],
      }),
    });
    assert.equal(bad.status, 422);
    const error = await bad.json();
    assert.equal(error.code, 'shop_closed');
    assert.ok(error.details === null);

    const notFound = await fetch(`${base}/nope`);
    assert.equal(notFound.status, 404);

    const malformed = await fetch(`${base}/commands/lock-kit`, {
      method: 'POST',
      body: '{not-json',
    });
    assert.equal(malformed.status, 400);
  });
});

test('HTTP 层：成功写命令返回新建事实编号', async () => {
  await withServer(async (base) => {
    // R2 在资料中的 O2 已物化为 prepared，这里改在维护通知前为 R1 锁一组未占用套不可行，
    // 因此用 R2 的同等级换套（维护通知 09:08 之前）验证写命令链路。
    const reply = await fetch(`${base}/commands/change-prepared-kit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        booking: 'R2',
        at: '2026-12-18T09:05:00+08:00',
        return_assets: ['S07'],
        take_assets: ['S04'],
      }),
    });
    assert.equal(reply.status, 200);
    const data = await reply.json();
    assert.equal(data.superseded_handoffs.length, 1);
    assert.equal(data.prepared[0].asset, 'S04');
    assert.ok(data.prepared[0].id.startsWith('H'));
  });
});
