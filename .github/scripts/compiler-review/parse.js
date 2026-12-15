// SPDX-License-Identifier: AGPL-3.0-or-later

'use strict';

// Parse Roslyn compiler diagnostics from a `dotnet build` log.
// Format: path/to/File.cs(12,3): error CS0103: message [Project]
//         path/to/File.cs(12,3): warning CS0168: message [Project]

const FILE_DIAG_RE = /^(.+?)\((\d+)(?:,(\d+))?\):\s*(error|warning)\s+([A-Za-z]+\d+):\s*(.*?)(?:\s*\[[^\]]*\])?\s*$/;
const ANY_ERR_RE = /(?:^|[\s:])error\s+([A-Za-z]+\d+):\s*(.*)$/;

/**
 * @param {string} log full build log text
 * @returns {{ errors: Array<{path: string, line: number, col: number, code: string, message: string, severity: string}>,
 *             warnings: Array<{path: string, line: number, col: number, code: string, message: string, severity: string}>,
 *             otherErrors: Array<{code: string, message: string}> }}
 *   errors      - file-level errors of ANY code (not just CS/BC)
 *   warnings    - file-level compiler/analyzer warnings of any code
 *   otherErrors - build-level errors not tied to a file (MSB, NU, ...)
 */
function parseBuildLog(log) {
  const errors = [];
  const warnings = [];
  const otherErrors = [];
  const seen = new Set();
  const seenOther = new Set();

  for (const raw of log.split('\n')) {
    const line = raw.replace(/\s+$/, '');

    const m = line.match(FILE_DIAG_RE);
    if (m) {
      const [, path, lineStr, colStr, severity, code, message] = m;
      const key = `${severity}:${path}:${lineStr}:${colStr}:${code}:${message}`;
      if (seen.has(key)) continue;
      seen.add(key);

      const entry = {
        path: path.replace(/\\/g, '/').replace(/^\.\//, ''),
        line: parseInt(lineStr, 10),
        col: colStr ? parseInt(colStr, 10) : 1,
        code,
        message: message.trim(),
        severity,
      };

      if (severity === 'warning') {
        warnings.push(entry);
      } else {
        // Any file-level error counts — not just C# compiler codes (CS/BC).
        // A file-qualified diagnostic of ANY code is inline-eligible like the rest.
        errors.push(entry);
      }
      continue;
    }

    // Capture non-file errors (MSB, NU, etc.)
    const anyErr = line.match(ANY_ERR_RE);
    if (anyErr && !line.includes('warning')) {
      const msg = anyErr[2].trim();
      const key = `${anyErr[1]}:${msg}`;
      if (!seenOther.has(key)) {
        seenOther.add(key);
        otherErrors.push({ code: anyErr[1], message: msg });
      }
    }
  }

  return { errors, warnings, otherErrors };
}

/**
 * Make absolute diagnostic paths relative to the repository root, so they
 * match the repo-relative paths of the PR diff. Build logs carry absolute
 * paths (e.g. /home/runner/work/repo/repo/Content.Shared/Foo.cs on CI);
 * paths that do not start with rootPrefix are left untouched.
 *
 * @param {Array<{path: string}>} diagnostics mutated in place
 * @param {string} rootDir absolute repo/workspace root
 * @returns {Array<{path: string}>} the same array
 */
function relativizePaths(diagnostics, rootDir) {
  const prefix = rootDir.replace(/\\/g, '/').replace(/\/+$/, '') + '/';
  for (const d of diagnostics) {
    if (d.path.startsWith(prefix)) d.path = d.path.slice(prefix.length);
  }
  return diagnostics;
}

module.exports = { parseBuildLog, relativizePaths };