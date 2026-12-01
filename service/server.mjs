import { once } from 'node:events';
import { pathToFileURL } from 'node:url';
import { createCounterServer } from './http.mjs';

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT ?? 8050);
  const server = await createCounterServer();
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  console.log(`柜台协同服务已启动 http://127.0.0.1:${server.address().port}/health`);
}
