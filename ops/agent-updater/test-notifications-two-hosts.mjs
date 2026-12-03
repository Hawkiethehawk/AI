// Exercise the real state machine and collector with an isolated directory and
// an injected fake sender. This test never calls the ntfy publishing function.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const moduleRoot = path.resolve(process.argv[2] || path.dirname(fileURLToPath(import.meta.url)));
const state = await import(pathToFileURL(path.join(moduleRoot, 'notification-state.mjs')));
const { collect } = await import(pathToFileURL(path.join(moduleRoot, 'notify.mjs')));
assert.deepEqual(state.hosts, ['local', 'vpshk']);
const tempParent = fs.realpathSync(os.tmpdir());
const scratch = fs.mkdtempSync(path.join(tempParent, 'codex-two-host-notify-test-'));
const t0 = Date.parse('2026-11-23T00:30:00Z');
const date = '2026-11-23';
const report = (host, done, bad = false) => ({ host, runId: host + '-fixture', date, mode: 'apply',
  startedAt: new Date(t0).toISOString(), finishedAt: done ? new Date(t0 + 60000).toISOString() : null,
  outcome: done ? (bad ? 'needs-attention' : 'success') : 'running',
  components: [{ id: 'codex', status: bad ? 'failed' : done ? 'unchanged' : 'running' }] });

try {
  const root = path.join(scratch, 'current'), sent = [];
  const sender = async payload => { sent.push(payload); return { id: 'fixture-' + sent.length, topic: 'agent-update', time: 1 }; };
  const send = (phase, r, now = t0) => collect({ phase, report: r }, { root, sender, now });
  await send('start', report('local', false));
  await send('start', report('vpshk', false));
  await send('finish', report('local', true));
  assert.equal(sent.length, 1);
  const finished = await send('finish', report('vpshk', true), t0 + 60000);
  assert.equal(finished.unified.closed, true);
  assert.equal(finished.unified.outcome, 'success');
  assert.equal(sent.length, 2);
  assert.ok(sent.every(x => !/dsh/i.test(x.message)));
  assert.match(sent[1].message, /\u672c\u673a\uff1a/);
  assert.match(sent[1].message, /\u4e91\u670d\u52a1\u5668\uff1a/);
  assert.deepEqual(Object.keys(finished.unified.groups), ['local', 'vpshk']);

  const legacyRoot = path.join(scratch, 'legacy'); fs.mkdirSync(legacyRoot);
  const legacy = { schema: 2, roundId: date + '-1', date, generation: 1,
    startedAt: new Date(t0).toISOString(), deadline: new Date(t0 + state.roundTimeoutMs).toISOString(),
    closed: false, outcome: 'running', groups: {
      local: { status: 'completed', report: report('local', true) },
      'local-dsh': { status: 'waiting' },
      vpshk: { status: 'completed', report: report('vpshk', true) }
    }, notices: [{ phase: 'start', receipt: { id: 'previous', topic: 'agent-update', time: 1 } }] };
  fs.writeFileSync(path.join(legacyRoot, 'latest.json'), JSON.stringify(legacy));
  fs.writeFileSync(path.join(legacyRoot, 'round-' + legacy.roundId + '.json'), JSON.stringify(legacy));
  const replay = [], fakeSender = async payload => { replay.push(payload); return { id: 'legacy-fixture', topic: 'agent-update', time: 1 }; };
  const result = await collect(null, { root: legacyRoot, sender: fakeSender, now: t0 + 120000 });
  assert.equal(result.unified.closed, true); assert.equal(result.unified.outcome, 'success');
  assert.equal(replay.length, 1); assert.ok(!/dsh/i.test(replay[0].message));
  const saved = JSON.parse(fs.readFileSync(path.join(legacyRoot, 'latest.json'), 'utf8'));
  assert.equal(saved.groups['local-dsh'].status, 'waiting'); // preserve legacy evidence
  assert.deepEqual(Object.keys(result.unified.groups), ['local', 'vpshk']);
  if (Object.hasOwn(finished.unified, 'warnings')) {
    let s = state.advance(null, { phase: 'start', report: report('local', false) }, t0);
    s = state.advance(s, { phase: 'finish', report: report('local', true) }, t0 + 1000);
    const cloud = report('vpshk', true); cloud.outcome = 'success-with-warnings';
    cloud.warnings = [{ reason: 'fixture-reminder' }];
    s = state.advance(s, { phase: 'finish', report: cloud }, t0 + 2000);
    assert.equal(s.outcome, 'success-with-warnings');
    assert.match(state.notificationPayload(s, 'end').message, /fixture-reminder/);
  }
  console.log('PASS current two-host round and legacy three-host closure with fake sender');
} finally {
  const actual = fs.realpathSync(scratch), relative = path.relative(tempParent, actual);
  if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative) ||
      !path.basename(actual).startsWith('codex-two-host-notify-test-') || path.resolve(actual) !== path.resolve(scratch)) {
    throw Error('Refusing unsafe fixture cleanup');
  }
  fs.rmSync(actual, { recursive: true, force: true });
}
