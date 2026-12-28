import { once } from 'node:events';
import { createConnection } from 'node:net';
import { it } from 'vitest';
import { startDesktop } from './desktop.ts';
import { until } from './helpers.ts';

it('关闭后台不会被未完成的 HTTP 请求阻塞', async () => {
  const rig = await startDesktop(null);
  const socket = createConnection(rig.port, '127.0.0.1');
  socket.on('error', () => {});
  try {
    await once(socket, 'connect');
    socket.write('GET /api/health HTTP/1.1\r\nHost: localhost\r\n');
    await new Promise<void>((resolve) => setImmediate(resolve));
    let closed = false;
    void rig.close().then(() => { closed = true; });
    await until(() => closed, 1000, 'HTTP shutdown');
  } finally {
    socket.destroy();
    await rig.close();
  }
});
