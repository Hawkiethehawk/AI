import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { workspaceChange } = require('./dsh-web-updater.cjs');
const dep = createRequire(process.platform === 'win32'
  ? 'C:/Users/cy/.dsh/profiles/desktop/node_modules/dsh-m/package.json'
  : '/home/ubuntu/.dsh/profiles/web/node_modules/dsh-m/package.json');
const yaml = dep('yaml'), semver = dep('semver');
const name = '@michengai/dsh-skills-manager', version = '1.4.2';
const old = "minimumReleaseAgeExclude:\n  - '@michengai/dsh-skills-manager@1.3.1'\n  - 'other@2.0.0'\nonlyBuiltDependencies:\n  - esbuild\n";
const good = old.replace('1.3.1\'', '1.3.1 || 1.4.2\'');
const check = (a, b, pkg = name, v = version) => workspaceChange(Buffer.from(a), Buffer.from(b), pkg, v, yaml, semver);
test('permits only the verified exact target version appended to the existing target scalar', () => {
  assert.deepEqual(check(old, good), { ok: true, code: 'workspace_target_exclusion_added' });
  assert.deepEqual(check(old, old), { ok: true });
});
test('retains exact previously allowed versions and rejects ranges, duplicates and other target versions', () => {
  for (const after of [old.replace('1.3.1', '1.4.2'), old.replace('1.3.1', '1.3.1 || ^1.4.2'),
    old.replace('1.3.1', '1.3.1 || 1.4.3'), old.replace('1.3.1', '1.3.1 || 1.4.2 || 1.4.2')]) {
    assert.equal(check(old, after).ok, false);
  }
});
test('rejects changes to any other bytes, package, comment or build approval', () => {
  for (const after of [good.replace('other@2.0.0', 'other@2.0.1'), good.replace('esbuild', 'esbuild\n  - malware'),
    good + '# changed comment\n', good.replace('minimumReleaseAgeExclude:', 'minimumReleaseAgeExclude: # changed')]) {
    assert.equal(check(old, after).code, 'workspace_other_change');
  }
});
test('rejects malformed or ambiguous target structures and unverified targets', () => {
  const duplicate = old.replace("  - 'other@2.0.0'", "  - '@michengai/dsh-skills-manager@1.2.0'");
  assert.equal(check(duplicate, duplicate.replace('1.3.1', '1.3.1 || 1.4.2')).ok, false);
  assert.equal(check(old, good, name, '^1.4.2').code, 'workspace_target_unverified');
  assert.equal(check('minimumReleaseAgeExclude: []\n', good).ok, false);
});
test('permits one separate exact target line while preserving every previous byte', () => {
  const before = "minimumReleaseAgeExclude:\n  - '@michengai/dsh-im-connect@1.0.30'\n  - 'dsh-m@0.12.10'\nonlyBuiltDependencies:\n  - esbuild\n";
  const after = before.replace('onlyBuiltDependencies:', "  - '@michengai/dsh-automation@1.0.23'\nonlyBuiltDependencies:");
  assert.deepEqual(check(before, after, '@michengai/dsh-automation', '1.0.23'), { ok: true, code: 'workspace_target_entry_added' });
  const separate = old.replace('onlyBuiltDependencies:', "  - '@michengai/dsh-skills-manager@1.4.2'\nonlyBuiltDependencies:");
  assert.deepEqual(check(old, separate), { ok: true, code: 'workspace_target_entry_added' });
});
test('rejects unrelated, ambiguous or modified sequence-line additions', () => {
  const before = "minimumReleaseAgeExclude:\n  - '@michengai/dsh-im-connect@1.0.30'\nonlyBuiltDependencies:\n  - esbuild\n";
  const line = "  - '@michengai/dsh-automation@1.0.23'\n";
  const add = lineText => before.replace('onlyBuiltDependencies:', lineText + 'onlyBuiltDependencies:');
  for (const after of [add(line.replace('1.0.23', '1.0.24')), add(line.replace('dsh-automation', 'dsh-other')),
    add(line + "  - 'other@2.0.0'\n"), add(line).replace('esbuild', 'malware'),
    add(line.replace("'\n", "' # altered\n")), add(line).replace('1.0.30', '1.0.31')]) {
    assert.equal(check(before, after, '@michengai/dsh-automation', '1.0.23').ok, false);
  }
});
