'use strict';

const path = require('node:path');

// Electron loads resources/app.asar first when it exists, otherwise resources/app.
// Keep runtime metadata and the CLI in the same active application tree.
function resolveHostLayout({ fileSystem, execPath, semver }) {
  if (!fileSystem || !semver || typeof execPath !== 'string' || !path.isAbsolute(execPath)) {
    throw new Error('DSH executable location is not verified');
  }
  const resources = path.join(path.dirname(execPath), 'resources');
  const archive = path.join(resources, 'app.asar');
  const expanded = path.join(resources, 'app');
  const root = fileSystem.existsSync(archive) ? archive : expanded;
  if (!fileSystem.existsSync(root)) throw new Error('DSH application resources are missing');
  const modules = path.join(root, 'dsh', 'node_modules');
  const boot = path.join(modules, '@deepseek-ai', 'dsh-app-boot', 'package.json');
  const bootEntry = path.join(modules, '@deepseek-ai', 'dsh-app-boot', 'lib', 'index.js');
  const host = path.join(modules, '@deepseek-ai', 'dsh-desktop-host', 'package.json');
  const cli = path.join(modules, '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js');
  let bootPackage, hostPackage;
  try {
    bootPackage = JSON.parse(fileSystem.readFileSync(boot, 'utf8'));
    hostPackage = JSON.parse(fileSystem.readFileSync(host, 'utf8'));
  } catch {
    throw new Error('DSH host package metadata is unavailable');
  }
  if (bootPackage.name !== '@deepseek-ai/dsh-app-boot' ||
      semver.valid(bootPackage.version) !== bootPackage.version ||
      hostPackage.name !== '@deepseek-ai/dsh-desktop-host' ||
      semver.valid(hostPackage.version) !== hostPackage.version ||
      !fileSystem.existsSync(cli) || !fileSystem.existsSync(bootEntry)) {
    throw new Error('DSH host metadata or Desktop CLI is invalid');
  }
  return { layout: root === archive ? 'app.asar' : 'app', modules, cli, bootEntry,
    runtimeVersion: bootPackage.version };
}

module.exports = { resolveHostLayout };
