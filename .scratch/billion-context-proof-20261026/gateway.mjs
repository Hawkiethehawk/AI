import http from 'node:http';
import { readFileSync, mkdirSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';

// A transport adapter only. billion-context owns compression and persistence.
const configPath = process.env.ASTRBOT_CONTEXT_CONFIG || '/config/gateway.json';
const config = JSON.parse(readFileSync(configPath, 'utf8'));
const biliBase = `http://127.0.0.1:${config.biliPort || 8787}`;
const metrics = { managed: 0, auxiliary: 0, failed: 0 };
const hopHeaders = new Set(['host', 'connection', 'content-length', 'transfer-encoding', 'accept-encoding', 'keep-alive', 'proxy-authorization', 'proxy-connection', 'te', 'trailer', 'upgrade']);
let stopping = false;
let child;

function headersFor(input) {
  const result = {};
  for (const [key, value] of Object.entries(input)) {
    if (!hopHeaders.has(key.toLowerCase()) && value !== undefined) result[key] = Array.isArray(value) ? value.join(', ') : value;
  }
  return result;
}

function json(res, status, value) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(value));
}

async function readBody(req) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > (config.maxBodyBytes || 64 * 1024 * 1024)) throw new Error('request body exceeds configured limit');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function completionFromSse(response) {
  const decoder = new TextDecoder();
  let pending = '';
  let metadata = {};
  const choices = new Map();
  let usage;
  let sawDone = false;
  function event(block) {
    const data = block.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
    if (!data) return;
    if (data === '[DONE]') { sawDone = true; return; }
    const value = JSON.parse(data);
    if (value.error) throw new Error('upstream returned an SSE error');
    for (const key of ['id', 'created', 'model', 'system_fingerprint', 'service_tier']) {
      if (value[key] !== undefined) metadata[key] = value[key];
    }
    if (value.usage) usage = value.usage;
    for (const part of value.choices || []) {
      const index = part.index ?? 0;
      if (!choices.has(index)) choices.set(index, { index, message: { role: 'assistant', content: '' }, finish_reason: null, tools: new Map() });
      const choice = choices.get(index);
      const delta = part.delta || {};
      for (const field of ['content', 'reasoning_content', 'refusal']) {
        if (typeof delta[field] === 'string') choice.message[field] = (choice.message[field] || '') + delta[field];
      }
      for (const tc of delta.tool_calls || []) {
        const toolIndex = tc.index ?? 0;
        if (!choice.tools.has(toolIndex)) choice.tools.set(toolIndex, { id: '', type: 'function', function: { name: '', arguments: '' } });
        const tool = choice.tools.get(toolIndex);
        if (tc.id) tool.id = tc.id;
        if (tc.type) tool.type = tc.type;
        if (tc.function?.name) tool.function.name += tc.function.name;
        if (tc.function?.arguments) tool.function.arguments += tc.function.arguments;
      }
      if (part.finish_reason) choice.finish_reason = part.finish_reason;
    }
  }
  for await (const chunk of response.body) {
    pending += decoder.decode(chunk, { stream: true });
    pending = pending.replace(/\r\n/g, '\n');
    let end;
    while ((end = pending.indexOf('\n\n')) >= 0) {
      event(pending.slice(0, end));
      pending = pending.slice(end + 2);
    }
  }
  pending += decoder.decode();
  if (pending.trim()) event(pending);
  if (!sawDone || choices.size === 0 || [...choices.values()].some(choice => !choice.finish_reason)) throw new Error('incomplete upstream completion');
  const result = { ...metadata, object: 'chat.completion', choices: [...choices.values()].sort((a, b) => a.index - b.index).map(choice => {
    if (choice.tools.size) {
      choice.message.tool_calls = [...choice.tools.entries()].sort((a, b) => a[0] - b[0]).map(([, tool]) => tool);
      if (!choice.message.content) choice.message.content = null;
    }
    delete choice.tools;
    return choice;
  }) };
  if (usage) result.usage = usage;
  return result;
}

const server = http.createServer(async (req, res) => {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), config.requestTimeoutMs || 240000);
  res.on('close', () => { if (!res.writableEnded) controller.abort(); });
  try {
    const url = new URL(req.url, 'http://localhost');
    if (req.method === 'GET' && url.pathname === '/health') {
      const health = await fetch(`${biliBase}/__bili/health`, { signal: AbortSignal.timeout(3000) });
      json(res, health.ok ? 200 : 503, { ok: health.ok, version: config.version, upstreams: Object.keys(config.upstreams), metrics });
      return;
    }
    const match = /^\/provider\/([^/]+)(\/.*)$/.exec(url.pathname);
    if (!match || url.search) { json(res, 404, { error: { message: 'unknown context route' } }); return; }
    const source = config.upstreams[decodeURIComponent(match[1])];
    const suffix = match[2];
    if (!source || !['/chat/completions', '/models', '/embeddings'].includes(suffix)) { json(res, 404, { error: { message: 'unknown provider endpoint' } }); return; }
    if ((suffix === '/models' && req.method !== 'GET') || (suffix !== '/models' && req.method !== 'POST')) { json(res, 405, { error: { message: 'method not allowed' } }); return; }
    let body = req.method === 'POST' ? await readBody(req) : undefined;
    const headers = headersFor(req.headers);
    const conversationId = req.headers['x-astrbot-conversation-id'];
    const managed = suffix === '/chat/completions' && typeof conversationId === 'string' && conversationId.trim() !== '';
    const upstream = `${source.baseUrl.replace(/\/$/, '')}${suffix}`;
    let wantsStream = false;
    if (managed) {
      const payload = JSON.parse(body.toString('utf8'));
      wantsStream = payload.stream === true;
      payload.stream = true;
      payload.stream_options = { ...(payload.stream_options || {}), include_usage: true };
      body = Buffer.from(JSON.stringify(payload));
      headers['x-astrbot-conversation-id'] = `${config.namespace || 'astrbot'}:${conversationId.trim()}`;
      metrics.managed++;
    } else metrics.auxiliary++;
    const target = managed ? `${biliBase}/bili/${upstream}` : upstream;
    const response = await fetch(target, { method: req.method, headers, body, signal: controller.signal, redirect: 'error' });
    const contentType = response.headers.get('content-type') || '';
    if (managed && !wantsStream && response.ok && contentType.includes('text/event-stream')) {
      json(res, 200, await completionFromSse(response));
    } else {
      res.writeHead(response.status, { 'content-type': contentType || 'application/json', 'cache-control': 'no-store' });
      if (response.body) {
        for await (const chunk of response.body) {
          if (!res.write(chunk)) await once(res, 'drain', { signal: controller.signal });
        }
      }
      res.end();
    }
  } catch (error) {
    metrics.failed++;
    // No request headers, message text, credentials, or upstream error bodies.
    console.error(`[astrbot-context] request failed: ${error?.name || 'Error'}`);
    if (!res.headersSent && !res.destroyed) json(res, 502, { error: { message: 'context service request failed', type: 'context_gateway_error' } });
    else res.destroy();
  } finally { clearTimeout(timeout); }
});

if (!config.biliExternal) {
  const stateRoot = process.env.ASTRBOT_CONTEXT_STATE || '/state';
  for (const dir of ['config', 'data', 'cache', 'state']) mkdirSync(`${stateRoot}/${dir}`, { recursive: true });
  const entry = fileURLToPath(new URL('./dist/index.js', import.meta.resolve('billion-context/package.json')));
  child = spawn(process.execPath, [entry, '--config', config.biliConfig || '/config/billion-context.json', '--no-auto-update'], {
    stdio: ['ignore', 'inherit', 'inherit'],
    env: { ...process.env, XDG_CONFIG_HOME: `${stateRoot}/config`, XDG_DATA_HOME: `${stateRoot}/data`, XDG_CACHE_HOME: `${stateRoot}/cache`, XDG_STATE_HOME: `${stateRoot}/state`, ACP_AUTO_UPDATE: '0', NODE_OPTIONS: '--max-old-space-size=448' },
  });
  child.on('exit', code => { if (!stopping) { console.error(`[astrbot-context] bili exited (${code})`); process.exit(1); } });
}

for (let attempt = 0; attempt < 150; attempt++) {
  try {
    const response = await fetch(`${biliBase}/__bili/health`, { signal: AbortSignal.timeout(500) });
    if (response.ok) break;
  } catch {}
  if (attempt === 149) { child?.kill(); throw new Error('billion-context did not become ready'); }
  await new Promise(resolve => setTimeout(resolve, 200));
}
server.listen(config.port || 8790, config.host || '0.0.0.0', () => console.log(`[astrbot-context] ready; sources=${Object.keys(config.upstreams).length}`));
let healthFailures = 0;
let healthChecking = false;
const healthWatch = setInterval(async () => {
  if (stopping || healthChecking) return;
  healthChecking = true;
  try {
    const health = await fetch(`${biliBase}/__bili/health`, { signal: AbortSignal.timeout(5000) });
    healthFailures = health.ok ? 0 : healthFailures + 1;
  } catch { healthFailures++; }
  finally { healthChecking = false; }
  if (healthFailures >= 3) {
    console.error('[astrbot-context] repeated bili health failures; exiting for container recovery');
    child?.kill('SIGTERM');
    process.exit(1);
  }
}, 30000);
healthWatch.unref();
function stop() {
  if (stopping) return;
  stopping = true;
  clearInterval(healthWatch);
  server.close();
  child?.kill('SIGTERM');
  setTimeout(() => process.exit(0), 2000).unref();
}
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
