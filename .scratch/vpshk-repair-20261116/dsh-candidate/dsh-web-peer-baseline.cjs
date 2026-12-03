'use strict';

// Evidence for the Web shell already deployed on this host. A different asset
// requires a fresh inspection; never infer browser peers from Node packages.
const fs = require('node:fs');
const crypto = require('node:crypto');
const ASSET = '/home/ubuntu/.local/opt/deepseek-harness-clean/node_modules/@deepseek-ai/dsh-web-frontend/dist/assets/index-BgUyXZcc.js';
const SHA256 = 'c7e9821660f7e0f0524cc7cb1a375a5171eebbe68e167b80d290bd2ea391286d';
const VERSION = '18.3.1';
// These packages' Web factories and host-provided React imports were inspected.
// A Web declaration alone is not an exemption for arbitrary plugin peers.
const INSPECTED_PACKAGES = new Map([
  ['dsh-connect-workbuddy', new Set(['5.24.7', '5.24.8'])],
  ['dsh-better-sidebar', new Set(['0.31.1'])],
  ['dsh-m', new Set(['0.12.19', '0.12.20'])]
]);

function webPeerVersion(metadata, peer, { packageName, io = fs } = {}) {
  if (!['react', 'react-dom'].includes(peer) || !INSPECTED_PACKAGES.get(packageName)?.has(metadata?.version) ||
      metadata?.name !== packageName || metadata?.dsh?.client?.platform !== 'web') return null;
  const exported = metadata.exports?.['./client'];
  const entry = typeof exported === 'string' ? exported : exported?.default;
  if (entry !== './lib/client.js') return null;
  try {
    const stat = io.lstatSync(ASSET);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 2 * 1024 * 1024 ||
        io.realpathSync(ASSET) !== ASSET) return null;
    const bytes = io.readFileSync(ASSET);
    if (!Buffer.isBuffer(bytes) || bytes.length !== stat.size ||
        crypto.createHash('sha256').update(bytes).digest('hex') !== SHA256) return null;
    return { version: VERSION, provider: 'inspected-web-static-module', asset: ASSET, sha256: SHA256 };
  } catch { return null; }
}

module.exports = { webPeerVersion, ASSET, SHA256, VERSION };
