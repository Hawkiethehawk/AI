import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(process.env.TEST_STATE || `./fixture-state-${Date.now()}`);
mkdirSync(root, { recursive: true });
const checks = [];
const requests = [];
const logs = [];
const children = new Set();
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const listen = async server => { server.listen(0, '127.0.0.1'); await once(server, 'listening'); return server.address().port; };
async function freePort() { const server = http.createServer(); const port = await listen(server); await new Promise(resolve => server.close(resolve)); return port; }
const upstream = http.createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  const value = body ? JSON.parse(body) : {};
  requests.push({ path: req.url, headers: req.headers, body: value });
  if (req.method === 'GET') { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ object: 'list', data: [{ id: 'test-chat', object: 'model' }] })); return; }
  const text = JSON.stringify(value.messages?.at(-1)?.content || '');
  const tool = text.includes('tool-test');
  const content = text.includes('image-test') ? '图片与用户甲。' : '你好，用户甲。';
  const finish = tool ? 'tool_calls' : 'stop';
  const usage = { prompt_tokens: 2000, completion_tokens: 20, total_tokens: 2020 };
  if (!value.stream) {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ id: 'mock-json', object: 'chat.completion', created: 1, model: 'test-chat', choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: finish }], usage }));
    return;
  }
  const deltas = tool ? [
    { role: 'assistant', tool_calls: [{ index: 0, id: 'call-weather', type: 'function', function: { name: 'get_weather', arguments: '{"city":' } }] },
    { tool_calls: [{ index: 0, function: { arguments: '"上海"}' } }] },
  ] : [{ role: 'assistant', reasoning_content: '按当前身份判断。' }, { content: content.slice(0, 3) }, { content: content.slice(3) }];
  const events = deltas.map(delta => ({ id: 'mock-stream', object: 'chat.completion.chunk', created: 1, model: 'test-chat', choices: [{ index: 0, delta, finish_reason: null }] }));
  events.push({ id: 'mock-stream', object: 'chat.completion.chunk', created: 1, model: 'test-chat', choices: [{ index: 0, delta: {}, finish_reason: finish }] });
  events.push({ id: 'mock-stream', object: 'chat.completion.chunk', created: 1, model: 'test-chat', choices: [], usage });
  const wire = Buffer.from(events.map(value => 'data: ' + JSON.stringify(value) + '\n\n').join('') + 'data: [DONE]\n\n');
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (let index = 0; index < wire.length; index += 29) res.write(wire.subarray(index, index + 29));
  res.end();
});
const upPort = await listen(upstream);
const biliPort = await freePort();
const gatewayPort = await freePort();
const gatewayPath = `${root}/gateway.json`;
const biliPath = `${root}/bili.json`;
const source = `http://127.0.0.1:${upPort}/v1`;
writeFileSync(biliPath, JSON.stringify({ port: biliPort, host: '127.0.0.1', sessionHeader: 'x-astrbot-conversation-id', autoUpdate: false, advisoryCheck: false, releaseNotesCheck: false, logFile: 'off', modelContextLimit: 131072, providers: { [source]: { models: { 'test-chat': { context: 131072, output: 8192 } } } }, compress: { injectTool: true, injectNudge: true, visibilityMarkers: false } }));
writeFileSync(gatewayPath, JSON.stringify({ port: gatewayPort, host: '127.0.0.1', biliPort, biliExternal: true, biliConfig: biliPath, namespace: 'test-astrbot', version: 'test', upstreams: { model: { baseUrl: source } } }));
function start(script, args = []) {
  const child = spawn(process.execPath, [script, ...args], { env: { ...process.env, ASTRBOT_CONTEXT_CONFIG: gatewayPath, XDG_CONFIG_HOME: `${root}/config`, XDG_DATA_HOME: `${root}/data`, XDG_STATE_HOME: `${root}/state`, XDG_CACHE_HOME: `${root}/cache`, ACP_AUTO_UPDATE: '0' }, stdio: ['ignore', 'pipe', 'pipe'] });
  children.add(child);
  for (const stream of [child.stdout, child.stderr]) stream.on('data', buffer => logs.push(buffer.toString()));
  child.on('exit', () => children.delete(child));
  return child;
}
async function ready(url) {
  for (let i = 0; i < 150; i++) {
    try { const res = await fetch(url, { signal: AbortSignal.timeout(300) }); if (res.ok) return; } catch {}
    await wait(200);
  }
  throw new Error('service did not become ready: ' + url);
}
async function stop(child) { if (!child || child.exitCode !== null) return; child.kill(); await Promise.race([once(child, 'exit'), wait(4000)]); }
const post = (cid, messages, extra = {}) => fetch(`http://127.0.0.1:${gatewayPort}/provider/model/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', ...(cid ? { 'x-astrbot-conversation-id': cid } : {}) }, body: JSON.stringify({ model: 'test-chat', messages, stream: false, ...extra }), signal: AbortSignal.timeout(30000) });
const mark = name => { checks.push({ name, passed: true }); console.log('PASS ' + name); };
let bili;
let gateway;
try {
  bili = start('./node_modules/billion-context/dist/index.js', ['--config', biliPath, '--no-auto-update']);
  await ready(`http://127.0.0.1:${biliPort}/__bili/health`);
  gateway = start('./gateway.mjs');
  await ready(`http://127.0.0.1:${gatewayPort}/health`);
  const initial = [{ role: 'system', content: '当前发言人ID=111，昵称=小明。' }, { role: 'user', content: '你好' }];
  let response = await post('group-A-member-111-session-1', initial);
  assert.equal(response.status, 200);
  let result = await response.json();
  assert.equal(result.choices[0].message.content, '你好，用户甲。');
  assert.equal(result.choices[0].message.reasoning_content, '按当前身份判断。');
  assert.equal(result.usage.prompt_tokens, 2000);
  mark('nonstream aggregation preserves Unicode, reasoning and usage');
  const ids = ['group-A-member-222-session-1', 'group-B-member-111-session-1', 'private-111-session-1', 'group-A-member-111-session-2'];
  await Promise.all(ids.map(async cid => assert.equal((await post(cid, initial)).status, 200)));
  let sessions = (await (await fetch(`http://127.0.0.1:${biliPort}/__bili/sessions`)).json()).sessions;
  assert.ok(sessions.some(item => item.id === 'test-astrbot:group-A-member-111-session-1'));
  for (const cid of ids) assert.ok(sessions.some(item => item.id === `test-astrbot:${cid}`), cid);
  assert.equal(new Set(sessions.map(item => item.id)).size, 5);
  mark('different members, groups, private chats and new sessions remain isolated');
  response = await post(null, [{ role: 'user', content: '只输出JSON判断' }]);
  assert.equal(response.status, 200);
  assert.equal(requests.at(-1).body.stream, false);
  assert.equal(requests.at(-1).body.tools, undefined);
  assert.equal(requests.at(-1).body.messages.length, 1);
  mark('auxiliary requests bypass compression and tool injection');
  const tools = [{ type: 'function', function: { name: 'get_weather', description: 'weather', parameters: { type: 'object', properties: { city: { type: 'string' } } } } }];
  result = await (await post('tool-session', [{ role: 'user', content: 'tool-test' }], { tools })).json();
  assert.equal(result.choices[0].finish_reason, 'tool_calls');
  assert.deepEqual(result.choices[0].message.tool_calls, [{ id: 'call-weather', type: 'function', function: { name: 'get_weather', arguments: '{"city":"上海"}' } }]);
  mark('real tool calls retain IDs and fragmented JSON arguments');
  response = await post('stream-session', initial, { stream: true });
  assert.match(response.headers.get('content-type'), /text\/event-stream/);
  assert.match(await response.text(), /\[DONE\]/);
  mark('streaming clients receive a complete SSE stream');
  const image = [{ role: 'user', content: [{ type: 'text', text: 'image-test' }, { type: 'image_url', image_url: { url: 'https://example.com/fixture.png' } }] }];
  assert.equal((await post('image-session', image)).status, 200);
  assert.ok(requests.at(-1).body.messages.some(m => Array.isArray(m.content) && m.content.some(p => p.type === 'image_url' && p.image_url.url === 'https://example.com/fixture.png')));
  mark('image content survives the proxy request');
  response = await fetch(`http://127.0.0.1:${gatewayPort}/provider/model/models`);
  assert.equal((await response.json()).data[0].id, 'test-chat');
  assert.equal((await fetch(`http://127.0.0.1:${gatewayPort}/provider/missing/models`)).status, 404);
  mark('model listing works and unknown routes are rejected');
  await wait(1200);
  await stop(gateway); await stop(bili);
  bili = start('./node_modules/billion-context/dist/index.js', ['--config', biliPath, '--no-auto-update']);
  await ready(`http://127.0.0.1:${biliPort}/__bili/health`);
  sessions = (await (await fetch(`http://127.0.0.1:${biliPort}/__bili/sessions`)).json()).sessions;
  assert.ok(sessions.some(item => item.id === 'test-astrbot:group-A-member-111-session-1'));
  assert.ok(sessions.some(item => item.id === 'test-astrbot:private-111-session-1'));
  mark('conversation identity persists across proxy restart');
  writeFileSync(`${root}/result.json`, JSON.stringify({ checks, sessionCount: sessions.length, version: JSON.parse(readFileSync('./node_modules/billion-context/package.json')).version }, null, 2));
  writeFileSync('./latest-test-result.json', readFileSync(`${root}/result.json`));
} catch (error) {
  writeFileSync(`${root}/failure.log`, logs.join(''));
  throw error;
} finally {
  for (const child of [...children]) await stop(child);
  upstream.closeAllConnections();
  await new Promise(resolve => upstream.close(resolve));
}
