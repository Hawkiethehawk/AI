import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const { snapshotFixture, restoreFixture } = require('./dsh-desktop-snapshot-fixture.cjs');
const workspace = 'C:/Users/cy/Documents/Codex';

function fixture(run) {
  const root = fs.mkdtempSync(path.join(workspace, '.dsh-bootstrap-fixture-'));
  const profile = path.join(root, 'profile'), modules = path.join(profile, 'node_modules');
  const target = path.join(root, 'private-workspace');
  try {
    fs.mkdirSync(path.join(modules, 'dsh-m'), { recursive: true });
    fs.mkdirSync(target);
    fs.writeFileSync(path.join(target, 'sentinel.txt'), 'private-original');
    fs.symlinkSync(target, path.join(modules, 'private-plugin'), 'junction');
    fs.writeFileSync(path.join(modules, 'dsh-m', 'package.json'), 'old-version');
    fs.writeFileSync(path.join(profile, 'package.json'), 'old-manifest');
    fs.writeFileSync(path.join(profile, 'pnpm-lock.yaml'), 'old-lock');
    fs.writeFileSync(path.join(profile, 'pnpm-workspace.yaml'), 'old-workspace');
    return run({ root, profile, modules, target });
  } finally {
    // The exact root was created above; verify containment before fixture-only cleanup.
    const absolute = fs.realpathSync(root), relative = path.relative(path.resolve(workspace), absolute);
    if (relative.startsWith('..' + path.sep) || path.isAbsolute(relative) ||
        !path.basename(absolute).startsWith('.dsh-bootstrap-fixture-')) throw Error('Unsafe fixture cleanup');
    fs.rmSync(absolute, { recursive: true, force: true });
  }
}
function mutate({ profile, modules }) {
  fs.writeFileSync(path.join(modules, 'dsh-m', 'package.json'), 'new-version');
  fs.writeFileSync(path.join(profile, 'package.json'), 'new-manifest');
  fs.writeFileSync(path.join(profile, 'pnpm-lock.yaml'), 'new-lock');
  fs.writeFileSync(path.join(profile, 'pnpm-workspace.yaml'), 'new-workspace');
}
function verify({ root, profile, modules, target }) {
  assert.equal(fs.readFileSync(path.join(modules, 'dsh-m', 'package.json'), 'utf8'), 'old-version');
  assert.equal(fs.readFileSync(path.join(profile, 'package.json'), 'utf8'), 'old-manifest');
  assert.equal(fs.readFileSync(path.join(profile, 'pnpm-lock.yaml'), 'utf8'), 'old-lock');
  assert.equal(fs.readFileSync(path.join(profile, 'pnpm-workspace.yaml'), 'utf8'), 'old-workspace');
  assert.equal(fs.lstatSync(path.join(modules, 'private-plugin')).isSymbolicLink(), true);
  assert.equal(fs.readlinkSync(path.join(modules, 'private-plugin')).toLowerCase(), target.toLowerCase());
  assert.equal(fs.readFileSync(path.join(target, 'sentinel.txt'), 'utf8'), 'private-original');
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'journal.json'))).phase, 'restored');
  assert.equal(fs.readFileSync(path.join(root, 'failed-state', 'node_modules', 'dsh-m', 'package.json'), 'utf8'), 'new-version');
}

test('fixture snapshot preserves junctions without following them and restores full state', () => fixture(x => {
  snapshotFixture(x.root); mutate(x); restoreFixture(x.root); verify(x);
}));

test('fixture recovery resumes after each interrupted rename', () => {
  for (const phase of ['modules-isolated', 'modules-restored', 'metadata-isolated:package.json',
    'metadata-isolated:pnpm-lock.yaml', 'metadata-isolated:pnpm-workspace.yaml']) fixture(x => {
    snapshotFixture(x.root); mutate(x);
    assert.throws(() => restoreFixture(x.root, { interruptAfter: phase }), /Simulated interruption/);
    assert.equal(restoreFixture(x.root).restored, true); verify(x);
  });
});

test('fixture-only guard rejects the real profile and paths outside the workspace', () => {
  assert.throws(() => snapshotFixture('C:/Users/cy/.dsh/profiles/desktop'), /isolated bootstrap fixture/);
  assert.throws(() => restoreFixture('C:/Users/cy/.dsh/profiles/desktop'), /isolated bootstrap fixture/);
});

test('failed directory rename retains both copies for manual recovery', () => fixture(x => {
  snapshotFixture(x.root); mutate(x);
  const originalRename = fs.renameSync;
  try {
    fs.renameSync = (from, to) => {
      if (path.resolve(from) === path.resolve(x.modules)) { const e = Error('fixture EPERM'); e.code = 'EPERM'; throw e; }
      return originalRename(from, to);
    };
    assert.throws(() => restoreFixture(x.root), /fixture EPERM/);
  } finally { fs.renameSync = originalRename; }
  assert.equal(fs.readFileSync(path.join(x.modules, 'dsh-m', 'package.json'), 'utf8'), 'new-version');
  assert.equal(fs.readFileSync(path.join(x.root, 'snapshot', 'node_modules', 'dsh-m', 'package.json'), 'utf8'), 'old-version');
  assert.equal(restoreFixture(x.root).restored, true); verify(x);
}));
