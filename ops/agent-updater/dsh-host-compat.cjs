'use strict';

const path = require('node:path');
const { pathToFileURL } = require('node:url');

// Load the actual active Desktop host's compatibility implementation. The
// injected importer exists solely for tests and never alters the host profile.
async function loadHostCompatibility({ layout, importModule = url => import(url) }) {
  if (!layout || typeof layout.bootEntry !== 'string' || !path.isAbsolute(layout.bootEntry) ||
      typeof layout.runtimeVersion !== 'string') throw new Error('DSH compatibility host is not verified');
  let api;
  try { api = await importModule(pathToFileURL(layout.bootEntry).href); }
  catch { throw new Error('DSH official compatibility API could not be loaded'); }
  if (typeof api?.getDshRuntimeVersion !== 'function' || typeof api?.evaluatePluginCompatibility !== 'function') {
    throw new Error('DSH official compatibility API is unavailable');
  }
  let runtime;
  try { runtime = api.getDshRuntimeVersion(); }
  catch { throw new Error('DSH official runtime version could not be read'); }
  if (runtime !== layout.runtimeVersion) throw new Error('DSH official runtime version does not match host metadata');
  return {
    runtimeVersion: runtime,
    evaluate(manifest) {
      // No implicit user exemptions: unmet official requirements stay blocked.
      const issue = api.evaluatePluginCompatibility(manifest, {}, runtime);
      if (issue === undefined) return [];
      if (!issue || typeof issue !== 'object' || issue.runtimeVersion !== runtime ||
          !issue.requirements || typeof issue.requirements !== 'object' || Array.isArray(issue.requirements)) {
        throw new Error('DSH official compatibility result is invalid');
      }
      const entries = Object.entries(issue.requirements);
      if (!entries.length || entries.some(([name, range]) => typeof name !== 'string' || typeof range !== 'string')) {
        throw new Error('DSH official compatibility requirements are invalid');
      }
      return entries.map(([name, range]) => `${name}: DSH ${runtime} requires ${range}`);
    }
  };
}

module.exports = { loadHostCompatibility };
