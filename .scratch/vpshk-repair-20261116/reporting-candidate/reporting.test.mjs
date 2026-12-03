import test from 'node:test';
import assert from 'node:assert/strict';
import { advance, summary, notificationPayload, roundTimeoutMs } from './notification-state.mjs';
import { inspectStatus } from './status.mjs';

// Pure report fixtures: no real notifications, services, UI, subprocesses, or state writes.
const now = Date.parse('2026-11-16T04:00:00Z');
const stamp = new Date(now).toISOString();
function report(host, extra = {}) {
  return { host, runId: `fixture-${host}`, date: '2026-11-16', mode: 'apply', startedAt: stamp,
    finishedAt: stamp, outcome: 'success', components: [{ id: 'fixture', status: 'unchanged' }], ...extra };
}
function finishAll(cloud = {}, local = {}, dsh = {}) {
  let state = null;
  for (const [host, extra] of [['local', local], ['local-dsh', dsh], ['vpshk', cloud]]) {
    state = advance(state, { phase: 'finish', report: report(host, extra) }, now);
  }
  return state;
}
const phases = state => state.notices.map(n => n.phase);

test('ordinary successes retain the success round', () => {
  const state = finishAll();
  assert.equal(summary(state).outcome, 'success');
  assert.deepEqual(phases(state), ['start', 'end']);
  assert.deepEqual(summary(state).warnings, []);
  assert.deepEqual(summary(state).held, []);
});

test('mixed hosts keep manual reminders and held candidates without an exception', () => {
  const warning = { name: 'dsh-web-plugin-health', status: 'manual-acceptance-pending', reason: '人工交互验收仍未完成' };
  const held = { name: 'plugin-a', status: 'kept-compatible', before: '1.0.0', candidate: '2.0.0', reason: '候选版本与当前宿主不兼容' };
  const state = finishAll({ outcome: 'success-with-warnings', components: [{ id: 'dsh', status: 'success-with-warnings', warnings: [warning], held: [held] }] });
  const result = summary(state), payload = notificationPayload(state, 'end');
  assert.equal(result.outcome, 'success-with-warnings');
  assert.deepEqual(result.issues, []);
  assert.deepEqual(phases(state), ['start', 'end']);
  assert.match(result.warnings.join('\n'), /人工交互验收仍未完成/);
  assert.match(result.held.join('\n'), /候选版本与当前宿主不兼容/);
  assert.deepEqual(state.groups.vpshk.report.components[0].held[0], held);
  assert.equal(state.groups.vpshk.report.components[0].warnings[0].status, 'manual-acceptance-pending');
  assert.match(payload.message, /完成（有提醒）/);
  assert.match(payload.message, /提醒事项仍待处理/);
  assert.doesNotMatch(payload.message, /异常：|全部完成/);
  assert.equal(payload.priority, 3);
});

test('warnings and held records survive even when the report says success', () => {
  const state = finishAll({ warnings: ['仍需人工验收'], held: [{ name: 'candidate', reason: '保留当前兼容版本' }] });
  const result = summary(state);
  assert.equal(result.outcome, 'success-with-warnings');
  assert.match(result.warnings[0], /仍需人工验收/);
  assert.match(result.held[0], /保留当前兼容版本/);
  assert.deepEqual(phases(state), ['start', 'end']);
});

test('warning outcome without details remains visible instead of claiming full completion', () => {
  const state = finishAll({ outcome: 'success-with-warnings' });
  assert.equal(summary(state).warnings.length, 1);
  assert.deepEqual(phases(state), ['start', 'end']);
  assert.doesNotMatch(notificationPayload(state, 'end').message, /全部完成/);
});

for (const status of ['failed', 'unverified', 'needs-attention', 'partial', 'deferred']) {
  test(`real ${status} component still produces an exception`, () => {
    const state = finishAll({ outcome: 'success-with-warnings', components: [{ id: 'dsh', status, reason: '真实问题', warnings: ['提醒'] }] });
    assert.equal(summary(state).outcome, 'needs-attention');
    assert.match(summary(state).issues.join('\n'), /真实问题/);
    assert.deepEqual(phases(state), ['start', 'exception', 'end']);
    assert.equal(notificationPayload(state, 'end').priority, 4);
  });
}

test('an unverified issue cannot be hidden inside warnings', () => {
  const state = finishAll({ warnings: [{ name: 'peer', status: 'unverified', severity: 'warning', reason: '未知peer证据' }] });
  assert.equal(summary(state).outcome, 'needs-attention');
  assert.match(summary(state).issues.join('\n'), /未知peer证据/);
});

test('unknown issues remain errors while explicit manual reminders stay separate', () => {
  const state = finishAll({ components: [{ id: 'dsh', status: 'success-with-warnings',
    issues: [{ name: 'unknown', status: 'new-unclassified-status', reason: '未知问题' }],
    warnings: [{ name: 'manual', status: 'manual-acceptance-pending', reason: '待人工交互验收' }] }] });
  assert.equal(summary(state).outcome, 'needs-attention');
  assert.match(summary(state).issues.join('\n'), /未知问题/);
  assert.match(summary(state).warnings.join('\n'), /待人工交互验收/);
});

test('pending restart remains an exception even with a warning-only component', () => {
  const state = finishAll({ components: [{ id: 'dsh', status: 'success-with-warnings', pendingRestart: true, warnings: ['待验收'] }] });
  assert.equal(summary(state).outcome, 'needs-attention');
  assert.match(summary(state).issues.join('\n'), /待启动验收/);
});

test('kept-compatible component creates a held reminder with no false failure', () => {
  const state = finishAll({ components: [{ id: 'plugin-a', status: 'kept-compatible', reason: '当前兼容版本已重验，候选暂缓' }] });
  assert.equal(summary(state).outcome, 'success-with-warnings');
  assert.match(summary(state).held.join('\n'), /候选暂缓/);
  assert.deepEqual(summary(state).issues, []);
});

test('legacy warning issue is classified as a reminder, never swallowing unverified', () => {
  const state = finishAll({ components: [{ id: 'dsh', status: 'success', issues: [{ name: 'manual', status: 'warning', reason: '待人工验收' }] }] });
  assert.equal(summary(state).outcome, 'success-with-warnings');
  assert.deepEqual(summary(state).issues, []);
  const failed = finishAll({ components: [{ id: 'dsh', status: 'success', issues: [{ name: 'peer', status: 'unverified', reason: '缺少peer证据' }] }] });
  assert.equal(summary(failed).outcome, 'needs-attention');
});

test('duplicate finish and collector flush retain receipts without duplicate notices', () => {
  const state = finishAll({ warnings: ['人工验收待完成', '人工验收待完成'] });
  state.notices[0].receipt = { id: 'fixture-receipt', topic: 'agent-update', time: 1 };
  const duplicate = advance(state, { phase: 'finish', report: report('vpshk', { warnings: ['人工验收待完成'] }) }, now + 1000);
  const flushed = advance(duplicate, null, now + 2000);
  assert.equal(flushed.roundId, state.roundId);
  assert.deepEqual(phases(flushed), ['start', 'end']);
  assert.equal(flushed.notices[0].receipt.id, 'fixture-receipt');
  assert.equal(summary(flushed).warnings.length, 1);
  assert.equal(summary(flushed).outcome, 'success-with-warnings');
});

test('missing finish evidence times out as an exception and keeps existing reminders', () => {
  const state = advance(null, { phase: 'finish', report: report('vpshk', { warnings: ['待人工验收'] }) }, now);
  const timedOut = advance(state, null, now + roundTimeoutMs + 1);
  assert.equal(summary(timedOut).outcome, 'needs-attention');
  assert.match(summary(timedOut).issues.join('\n'), /30 分钟内未收到结束记录/);
  assert.match(summary(timedOut).warnings.join('\n'), /待人工验收/);
  assert.deepEqual(phases(timedOut), ['start', 'exception', 'end']);
});

test('late host completion starts a new generation and carries completed host reminders', () => {
  let state = advance(null, { phase: 'finish', report: report('local', { warnings: ['本机提醒'] }) }, now);
  state = advance(state, { phase: 'finish', report: report('local-dsh') }, now);
  state = advance(state, null, now + roundTimeoutMs + 1);
  const late = advance(state, { phase: 'finish', report: report('vpshk') }, now + roundTimeoutMs + 2);
  assert.equal(late.generation, 2);
  assert.equal(summary(late).outcome, 'success-with-warnings');
  assert.match(summary(late).warnings.join('\n'), /本机提醒/);
  assert.deepEqual(phases(late), ['start', 'end']);
});

test('finish event still requires a finishedAt field', () => {
  assert.throws(() => advance(null, { phase: 'finish', report: report('vpshk', { finishedAt: null }) }, now), /completion evidence/);
});

const normalize = value => String(value).replaceAll('\\', '/');
const config = { host: 'vpshk', stateDir: '/fixture-state', workDir: '/fixture-work', components: [{ id: 'dsh', kind: 'dsh' }] };
function statusFixture(applyExtra = {}, detailExtra = {}) {
  const warning = { name: 'dsh-web-plugin-health', status: 'manual-acceptance-pending', reason: '人工交互验收未完成' };
  const held = { name: 'plugin-a', status: 'kept-compatible', reason: '保留兼容版本' };
  const data = new Map([
    ['/fixture-state/latest-apply.json', report('vpshk', { outcome: 'success-with-warnings',
      components: [{ id: 'dsh', status: 'success-with-warnings', detailFile: '/fixture-detail.json', held: [held] }], ...applyExtra })],
    ['/fixture-detail.json', { pendingRestart: false, warnings: [warning], plugins: [{ name: 'plugin-a', status: 'kept-compatible',
      before: '1.0.0', after: '1.0.0', blockedCandidate: { version: '2.0.0', reason: 'official-runtime-incompatible' } }], ...detailExtra }],
    ['/home/ubuntu/.dsh/profiles/web/node_modules/plugin-a/package.json', { version: '1.0.0' }],
    ['C:/Users/cy/.dsh/profiles/desktop/node_modules/plugin-a/package.json', { version: '1.0.0' }]
  ]);
  const reads = [];
  return { data, reads, readJson(file) { const name = normalize(file); reads.push(name); return data.get(name) || null; } };
}

test('Linux status uses only read-only Web evidence and the Web plugin profile', async () => {
  const fixture = statusFixture();
  const evidence = { ready: true, pluginHealth: 'unverified', listeners: { gateway: true, dsh: true } };
  let called = 0;
  const result = await inspectStatus(config, { readJson: fixture.readJson, platform: 'linux', homeDir: '/home/ubuntu', now: () => now,
    spawn() { throw Error('No Windows or other process may be spawned by this fixture'); },
    async checkWebHealth(actual, deadline) { assert.equal(actual, config); assert.equal(deadline, now + 25000); called++; return evidence; } });
  assert.equal(called, 1);
  assert.deepEqual(result.components[0].currentWeb, evidence);
  assert.equal(result.components[0].currentWeb.pluginHealth, 'unverified');
  assert.equal(result.components[0].currentDesktop, undefined);
  assert.equal(result.components[0].warnings[0].status, 'manual-acceptance-pending');
  assert.equal(result.components[0].held[0].status, 'kept-compatible');
  assert.equal(result.components[0].plugins[0].current, '1.0.0');
  assert.equal(result.components[0].plugins[0].blockedCandidate.version, '2.0.0');
  assert(fixture.reads.some(file => file.includes('/profiles/web/node_modules/')));
  assert(!fixture.reads.some(file => file.includes('/profiles/desktop/')));
});

test('Windows status retains its existing lifecycle invocation and desktop profile through a stub', async () => {
  const fixture = statusFixture();
  let invoked = 0;
  const result = await inspectStatus(config, { readJson: fixture.readJson, platform: 'win32', now: () => now,
    spawn(file, args) { assert.equal(file, 'C:/Users/cy/AppData/Local/Microsoft/WindowsApps/pwsh.exe');
      assert.equal(args.at(-1), 'Status'); invoked++; return { status: 0, stdout: '{"verified":true,"state":"fixture"}' }; },
    checkWebHealth() { throw Error('Web helper must not run on Windows'); } });
  assert.equal(invoked, 1);
  assert.equal(result.components[0].currentDesktop.verified, true);
  assert.equal(result.components[0].currentWeb, undefined);
  assert(fixture.reads.some(file => file.includes('/profiles/desktop/node_modules/')));
  assert(!fixture.reads.some(file => file.includes('/profiles/web/')));
});

test('failed Web status evidence stays unverified without a fabricated pass', async () => {
  const fixture = statusFixture();
  const result = await inspectStatus(config, { readJson: fixture.readJson, platform: 'linux', now: () => now,
    spawn() { throw Error('Unexpected process'); }, checkWebHealth() { throw Error('fixture failure'); } });
  assert.deepEqual(result.components[0].currentWeb, { ready: false, pluginHealth: 'unverified' });
});

test('unfinished apply with no active lock is interrupted and cannot borrow check success', async () => {
  const fixture = statusFixture({ outcome: 'running', finishedAt: null, components: [] });
  fixture.data.set('/fixture-state/latest-check.json', { runId: 'check', date: '2026-11-16', mode: 'check-only', outcome: 'success' });
  const result = await inspectStatus({ ...config, components: [] }, { readJson: fixture.readJson, now: () => now });
  assert.equal(result.updaterRunning, false);
  assert.equal(result.interrupted, true);
  assert.equal(result.apply.interrupted, true);
  assert.equal(result.apply.outcome, 'running');
  assert.equal(result.apply.effectiveOutcome, 'interrupted');
  assert.match(result.apply.reason, /检查结果不代表实际升级成功/);
  assert.equal(result.validation.outcome, 'success');
  assert.equal(result.apply.finishedAt, null);
});

test('top-level reminders and timer status are returned without invoking update or notification', async () => {
  const fixture = statusFixture({ warnings: ['全局人工提醒'], held: ['全局暂缓记录'], components: [] });
  const calls = [];
  const result = await inspectStatus({ ...config, components: [] }, { readJson: fixture.readJson, timer: true, now: () => now,
    spawn(file, args) { calls.push([file, args]); assert.equal(file, '/usr/bin/systemctl'); assert.equal(args[0], 'show');
      return { status: 0, stdout: 'ActiveState=active\nUnitFileState=enabled\n' }; } });
  assert.deepEqual(result.apply.warnings, ['全局人工提醒']);
  assert.deepEqual(result.apply.held, ['全局暂缓记录']);
  assert.equal(result.scheduler.ActiveState, 'active');
  assert.equal(result.notificationScheduler.UnitFileState, 'enabled');
  assert.equal(calls.length, 2);
});
