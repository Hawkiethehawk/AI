'use strict';

// Never unlink the destination as a fallback. If the filesystem cannot
// replace it, preserve both the previous evidence and the candidate temp file.
const fs = require('node:fs');
const path = require('node:path');
const RETRYABLE = new Set(['EPERM', 'EACCES', 'EBUSY']);

function defaultWait(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function replaceFile(temp, target, options = {}) {
  const { fileSystem = fs, wait = defaultWait, attempts = 6, retryMs = 100 } = options;
  if (typeof temp !== 'string' || !temp || typeof target !== 'string' || !target ||
      typeof fileSystem?.renameSync !== 'function' || typeof wait !== 'function' ||
      !Number.isInteger(attempts) || attempts < 1 || attempts > 6 ||
      !Number.isInteger(retryMs) || retryMs < 0 || retryMs > 1000) {
    throw new TypeError('Invalid atomic replacement arguments');
  }
  const source = path.resolve(temp), dest = path.resolve(target);
  if (source === dest || (process.platform === 'win32' && source.toLowerCase() === dest.toLowerCase())) {
    throw new Error('Replacement source and destination must differ');
  }
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      fileSystem.renameSync(temp, target);
      return;
    } catch (error) {
      if (!RETRYABLE.has(error?.code) || attempt === attempts - 1) throw error;
      // An interrupted wait is allowed to propagate. No cleanup runs here.
      wait(retryMs);
    }
  }
}

module.exports = { replaceFile };
