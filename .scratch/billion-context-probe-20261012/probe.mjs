import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { spawn, spawnSync } from 'node:child_process';

const root = path.dirname(new URL(import.meta.url).pathname.replace(/^\/(\w:)/, '$1'));
const runtime = path.join(root, 'runtime');
const env = { ...process.env, XDG_CONFIG_HOME: path.join(runtime, 'config'), XDG_DATA_HOME: path.join(runtime, 'data'), XDG_STATE_HOME: path.join(runtime, 'state'), XDG_CACHE_HOME: path.join(runtime, 'cache'), ACP_AUTO_UPDATE: '0', BILI_ADVISORY_CHECK: '0', BILI_RELEASE_NOTES_CHECK: '0', BILI_MITM: '0' };
const entry = path.join(root, 'node_modules', 'billion-context', 'dist', 'index.js');
const version = spawnSync(process.execPath, [entry, '--version'], { env, encoding: 'utf8' });
const help = spawnSync(process.execPath, [entry, '--help'], { env, encoding: 'utf8' });
console.log(JSON.stringify({ check: 'cli', node: process.version, versionExit: version.status, version: version.stdout.trim(), helpExit: help.status, helpHasDoctor: help.stdout.includes('bili doctor'), helpHasCodex: help.stdout.includes('bili codex') }));

let witness;
const upstream = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = JSON.parse(Buffer.concat(chunks).toString());
  witness = { url: req.url, model: body.model, messageCount: body.messages?.length, tools: body.tools?.map(t => t.function?.name ?? t.name), stream: body.stream };
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ id: 'chatcmpl-local-probe', object: 'chat.completion', created: 1, model: 'local-probe', choices: [{ index: 0, message: { role: 'assistant', content: 'local probe ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 4, total_tokens: 104 } }));
});
await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
const upstreamPort = upstream.address().port;
const portPicker = net.createServer();
await new Promise(resolve => portPicker.listen(0, '127.0.0.1', resolve));
const biliPort = portPicker.address().port;
await new Promise(resolve => portPicker.close(resolve));
fs.mkdirSync(runtime, { recursive: true });
const configPath = path.join(runtime, 'probe-config.json');
fs.writeFileSync(configPath, JSON.stringify({ host: '127.0.0.1', port: biliPort, autoUpdate: false, advisoryCheck: false, releaseNotesCheck: false, mitm: { enabled: false }, providers: { [`http://127.0.0.1:${upstreamPort}`]: { models: { 'local-probe': { context: 32768, output: 2048 } } } } }));
let logs = '';
const bili = spawn(process.execPath, [entry, '--config', configPath, 'start'], { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
bili.stdout.on('data', d => { logs += d; });
bili.stderr.on('data', d => { logs += d; });
try {
  let health;
  for (let i = 0; i < 70; i++) {
    if (bili.exitCode !== null) throw new Error(`proxy exited ${bili.exitCode}: ${logs.slice(-2000)}`);
    try { const r = await fetch(`http://127.0.0.1:${biliPort}/__bili/health`); if (r.ok) { health = await r.json(); break; } } catch {}
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  if (!health) throw new Error(`health timeout: ${logs.slice(-2000)}`);
  const response = await fetch(`http://127.0.0.1:${biliPort}/bili/http://127.0.0.1:${upstreamPort}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-acp-session': 'local-probe-session' }, body: JSON.stringify({ model: 'local-probe', messages: [{ role: 'user', content: 'Reply with local probe ok.' }], stream: false, max_tokens: 2048 }) });
  const payload = await response.json();
  const statsResponse = await fetch(`http://127.0.0.1:${biliPort}/__bili/stats`);
  const statusResponse = await fetch(`http://127.0.0.1:${biliPort}/__bili/status`);
  console.log(JSON.stringify({ check: 'local-http-proxy', healthOk: Boolean(health), healthVersion: health.version, requestStatus: response.status, responseText: payload.choices?.[0]?.message?.content, upstreamWitness: witness, statsStatus: statsResponse.status, statusStatus: statusResponse.status }));
} finally {
  bili.kill();
  await new Promise(resolve => bili.exitCode !== null ? resolve() : bili.once('exit', resolve));
  await new Promise(resolve => upstream.close(resolve));
  fs.writeFileSync(path.join(root, 'probe-log.txt'), logs);
}
