// SPDX-License-Identifier: AGPL-3.0-or-later

'use strict';

// Parse Roslyn compiler diagnostics from a `dotnet build` log.
// Format: path/to/File.cs(12,3): error CS0103: message [Project]

const FILE_ERR_RE = /^(.+?)\((\d+)(?:,(\d+))?\):\s*error\s+([A-Za-z]+\d+):\s*(.*?)(?:\s*\[[^\]]*\])?\s*$/;
const ANY_ERR_RE = /(?:^|[\s:])error\s+([A-Za-z]+\d+):\s*(.*)$/;

/**
 * @param {string} log full build log text
 * @returns {{ errors: Array<{path: string, line: number, col: number, code: string, message: string}>,
 *             otherErrors: Array<{code: string, message: string}> }}
 *   errors      - file-level CS/BC errors
 *   otherErrors - build-level errors not tied to a file (MSB, NU, ...)
 */
function parseBuildLog(log) {
  const errors = [];
  const otherErrors = [];
  const seen = new Set();
  const seenOther = new Set();

  for (const raw of log.split('\n')) {
    const line = raw.replace(/\s+$/, '');

    const m = line.match(FILE_ERR_RE);
    if (m) {
      const [, path, lineStr, colStr, code, message] = m;
      const key = `${path}:${lineStr}:${colStr}:${code}:${message}`;
      if (seen.has(key)) continue;
      seen.add(key);

      const entry = {
        path: path.replace(/^\.\//, '').replace(/\\/g, '/'),
        line: parseInt(lineStr, 10),
        col: colStr ? parseInt(colStr, 10) : 1,
        code,
        message: message.trim(),
      };

      if (code.startsWith('CS') || code.startsWith('BC')) {
        errors.push(entry);
      } else {
        otherErrors.push(entry);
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

  return { errors, otherErrors };
}

module.exports = { parseBuildLog };