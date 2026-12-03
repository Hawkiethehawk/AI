'use strict';

// Isolated tests only: no systemd, SSH, real DSH service or real port is used.
const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const { checkWebHealth, tcpReachable } = require('./dsh-web-health.cjs');

const state = { LoadState: 'loaded', ActiveState: 'active', SubState: 'running', MainPID: '42', Job: '0' };
const deadline = () => Date.now() + 5000;
const good = () => ({ systemdState: async () => ({ ...state }), processState: async () => ({ gateway: true, dsh: true }), tcpReachable: async () => true });

test('transport readiness is separate from unverified plugin health', async () => {
  const result = await checkWebHealth({ deadline: deadline(), io: good() });
  assert.equal(result.ready, true); assert.equal(result.pluginHealth, 'unverified');
  assert.deepEqual(result.listeners, { gateway: true, dsh: true });
});
test('fails closed for inactive unit, missing DSH child, closed port, and changing main pid', async () => {
  for (const amend of [
    io => { io.systemdState = async () => ({ ...state, ActiveState: 'inactive' }); },
    io => { io.processState = async () => ({ gateway: true, dsh: false }); },
    io => { io.tcpReachable = async port => port === 3081; },
    io => { let count = 0; io.systemdState = async () => ({ ...state, MainPID: ++count === 1 ? '42' : '43' }); },
    io => { io.systemdState = async () => { throw Error('secret must not leak'); }; },
  ]) {
    const io = good(); amend(io); const value = await checkWebHealth({ deadline: deadline(), io });
    assert.equal(value.ready, false); assert.equal(value.pluginHealth, 'unverified');
    assert.equal(JSON.stringify(value).includes('secret'), false);
  }
});
test('expired deadline performs no operations', async () => {
  const value = await checkWebHealth({ deadline: 1, io: { systemdState: () => { throw Error('called'); } } });
  assert.equal(value.ready, false); assert.equal(value.systemd.verified, false);
});
test('TCP probe uses only an isolated ephemeral loopback server', async () => {
  const server = net.createServer(socket => socket.destroy());
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  try { assert.equal(await tcpReachable(port, deadline()), true); }
  finally { await new Promise(resolve => server.close(resolve)); }
  assert.equal(await tcpReachable(port, deadline()), false);
});
