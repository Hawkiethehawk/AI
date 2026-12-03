import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const { createFixture, simulateFixture } = require('./dsh-desktop-bootstrap-fixture.cjs');

test('only internal in-memory fixtures can be simulated', async () => {
  await assert.rejects(() => simulateFixture({ options: {}, trace: [] }), /in-memory test fixture/);
});

test('failed registration, watchdog handshake or Job assignment cannot stop Desktop', async () => {
  for (const failAt of ['register-watchdog', 'verify-watchdog', 'watchdog-ready',
    'create-isolated-job', 'assign-worker-to-job', 'verify-job-membership']) {
    const r = await simulateFixture(createFixture({ failAt }));
    assert.equal(r.outcome, 'blocked');
    assert.equal(r.pending, true);
    assert.equal(r.trace.includes('stop-desktop'), false);
    assert.equal(r.trace.includes('install-exact-package'), false);
    assert.equal(r.failureEvidenceRetained, true);
  }
});

test('new or unknown Desktop state before restart is not overwritten', async () => {
  for (const option of ['newDesktopSessionBeforeRestart', 'desktopStateUnknownBeforeRestart']) {
    const r = await simulateFixture(createFixture({ [option]: true }));
    assert.equal(r.outcome, 'manual'); assert.equal(r.pending, true);
    assert.equal(r.trace.includes('restore-original-desktop'), false);
    assert.equal(r.failureEvidenceRetained, true);
  }
});

test('new or unverified user session cannot be overwritten', async () => {
  for (const option of ['newDesktopSession', 'desktopStateUnknown']) {
    const r = await simulateFixture(createFixture({ [option]: true }));
    assert.equal(r.outcome, 'manual'); assert.equal(r.pending, true);
    assert.equal(r.snapshotRetained, true); assert.equal(r.failureEvidenceRetained, true);
    assert.equal(r.trace.includes('install-exact-package'), false);
    assert.equal(r.trace.includes('restore-snapshot'), false);
    assert.equal(r.trace.includes('restore-original-desktop'), false);
  }
});

test('failed install restores a verified snapshot and retains failure evidence', async () => {
  const r = await simulateFixture(createFixture({ failAt: 'install-exact-package' }));
  assert.equal(r.outcome, 'failed-restored'); assert.equal(r.pending, false);
  assert.equal(r.failureEvidenceRetained, true); assert.equal(r.snapshotRetained, true);
  assert.ok(r.trace.indexOf('verify-watchdog') < r.trace.indexOf('stop-desktop'));
  assert.ok(r.trace.indexOf('restore-snapshot') < r.trace.indexOf('verify-restored-baseline'));
  assert.ok(r.trace.indexOf('verify-restored-baseline') < r.trace.indexOf('restore-original-desktop'));
});

test('unverified recovery, active installer, or a new user session preserves pending evidence', async () => {
  for (const opts of [{ failAt: ['install-exact-package', 'restore-snapshot'] },
    { failAt: ['install-exact-package', 'verify-restored-baseline'] },
    { failAt: 'install-exact-package', installerStillActive: true },
    { failAt: 'install-exact-package', newDesktopSessionAfterFailure: true },
    { failAt: 'install-exact-package', desktopStateUnknownAfterFailure: true }]) {
    const r = await simulateFixture(createFixture(opts));
    assert.equal(r.outcome, 'manual'); assert.equal(r.pending, true);
    assert.equal(r.snapshotRetained, true); assert.equal(r.failureEvidenceRetained, true);
    if (!Array.isArray(opts.failAt)) assert.equal(r.trace.includes('restore-snapshot'), false);
    assert.equal(r.trace.includes('restore-original-desktop'), false);
  }
});

test('Desktop originally closed stays closed after a successful fixture operation', async () => {
  const r = await simulateFixture(createFixture({ wasRunning: false }));
  assert.equal(r.outcome, 'success');
  assert.equal(r.trace.includes('stop-desktop'), false);
  assert.equal(r.trace.includes('restore-original-desktop'), false);
  assert.equal(r.trace.includes('manual-record-finish'), true);
});
