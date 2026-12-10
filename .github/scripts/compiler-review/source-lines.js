// SPDX-License-Identifier: AGPL-3.0-or-later

'use strict';

const fs = require('fs');

// Source-line reader for one-click suggestions. The workspace holds the
// checked-out PR, so files can be read straight from disk (the compiler
// reports absolute paths; repo-relative ones resolve against the workspace
// root). Anything unreadable degrades gracefully to a prose hint — never
// guess a line.
function makeSourceLineReader() {
  const cache = new Map();
  return function readSourceLine(path, lineNo) {
    if (!cache.has(path)) {
      try {
        cache.set(path, fs.readFileSync(path, 'utf8').split(/\r?\n/));
      } catch (e) {
        cache.set(path, null);
      }
    }
    const lines = cache.get(path);
    if (!lines) return null;
    const line = lines[lineNo - 1];
    return typeof line === 'string' ? line : null;
  };
}

module.exports = { makeSourceLineReader };