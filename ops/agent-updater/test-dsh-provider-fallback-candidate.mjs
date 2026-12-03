import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import path from 'node:path';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const { treeDigest, discoverWithProvider, PACKAGES } = require('./dsh-provider-fallback-candidate.cjs');

function fixture({ linked = false, changed = false } = {}) {
  const root = path.resolve('E:/fixture-provider');
  const data = new Map([[path.join(root, 'a.js'), Buffer.from(changed ? 'changed' : 'original')],
    [path.join(root, 'nested', 'b.js'), Buffer.from('other')]]);
  return { root, io: {
    readdirSync(dir) { return dir === root ? ['nested', 'a.js'] : ['b.js']; },
    lstatSync(file) { return { isSymbolicLink: () => linked && file.endsWith('a.js'),
      isDirectory: () => file === path.join(root, 'nested'), isFile: () => data.has(file),
      size: data.get(file)?.length || 0 }; },
    readFileSync: file => data.get(file)
  } };
}

test('provider tree hash is deterministic and detects a changed file', () => {
  const a = fixture(), b = fixture({ changed: true });
  const h1 = crypto.createHash('sha256').update('original').digest('hex');
  const h2 = crypto.createHash('sha256').update('other').digest('hex');
  const expected = crypto.createHash('sha256').update('a.js\0' + h1 + '\n' + 'nested/b.js\0' + h2 + '\n').digest('hex');
  assert.equal(treeDigest(a.root, a.io), expected);
  assert.notEqual(treeDigest(b.root, b.io), expected);
});

test('provider tree rejects symlinks before import', () => {
  const a = fixture({ linked: true }); assert.throws(() => treeDigest(a.root, a.io), /unsupported link/);
});

test('external provider cannot run without an explicit restricted Node permission policy', async () => {
  assert.equal(process.permission, undefined);
  await assert.rejects(() => discoverWithProvider({ providerRoot: 'E:/fixture-provider',
    profileDir: 'C:/Users/cy/.dsh/profiles/desktop' }), /permission policy is required/);
  assert.equal(PACKAGES['dsh-m'].version, '0.12.19');
});
