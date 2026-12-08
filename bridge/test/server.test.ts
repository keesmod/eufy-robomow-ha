import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { once } from 'node:events';
import { createPrivateServer } from '../src/server.ts';

test('malformed request URL returns 400 invalid_request without crashing the server', async (t) => {
  const token = 't'.repeat(32);
  const server = createPrivateServer(token, {
    state: () => ({ ok: true }),
    discover: async () => ({ mowers: [] }),
    mowerState: async () => ({}),
    command: async () => ({}),
    setting: async () => ({}),
    map: async () => {
      throw new Error('unused');
    },
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== 'string');

  const rawReply = await new Promise<string>((resolve, reject) => {
    const socket = net.connect(address.port, '127.0.0.1', () => {
      socket.write(`GET //[::1 HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${token}\r\nConnection: close\r\n\r\n`);
    });
    const chunks: Buffer[] = [];
    socket.on('data', (chunk) => chunks.push(chunk));
    socket.on('error', reject);
    socket.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
  assert.match(rawReply, /^HTTP\/1\.1 400 Bad Request/);
  assert.match(rawReply, /"error":"invalid_request"/);

  // Server remains healthy for subsequent requests.
  const followUp = await fetch(`http://127.0.0.1:${address.port}/v1/state`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(followUp.status, 200);
});
