// SPDX-License-Identifier: AGPL-3.0-or-later

'use strict';

const { getFixHint } = require('./hints');
const { getSuggestion } = require('./suggestions');

// Which file:line pairs were added in this PR? Only lines on the "new" side
// of the diff can receive inline review comments via the API.

/**
 * @returns {Promise<Set<string>>} "path:line" for lines added in this PR
 */
async function fetchAddedLines(github, core, context, prNumber) {
  const diffLines = new Set();

  try {
    // github.paginate fetches every page automatically (PRs can touch >100 files)
    const files = await github.paginate(github.rest.pulls.listFiles, {
      owner: context.repo.owner,
      repo: context.repo.repo,
      pull_number: prNumber,
      per_page: 100,
    });

    for (const f of files) {
      if (!f.patch) continue; // binary or too-large files have no patch
      let newLineNo = 0;
      let inHunk = false;
      for (const pl of f.patch.split('\n')) {
        if (pl.startsWith('@@')) {
          // hunk header: @@ -oldStart,oldLen +newStart,newLen @@
          const match = pl.match(/\+(\d+)/);
          if (match) newLineNo = parseInt(match[1], 10);
          inHunk = true;
        } else if (!inHunk) {
          continue; // skip diff/file metadata before the first hunk
        } else if (pl.startsWith('+')) {
          diffLines.add(`${f.filename}:${newLineNo}`);
          newLineNo++;
        } else if (pl.startsWith('-')) {
          // deleted line — does not consume a new-file line number
        } else {
          newLineNo++; // context line
        }
      }
    }
  } catch (e) {
    core.warning(`Could not fetch PR diff: ${e.message}`);
  }

  return diffLines;
}

// Split diagnostics into inline review comments (on lines added by the PR) and
// summary text (everywhere else). Multiple diagnostics on the same file:line
// are merged into a single inline comment.
//
// Safety caps: a broken build can produce hundreds of diagnostics, and posting
// every one as an inline comment is noisy and slow. The caller passes errors
// before warnings, so the inline cap drops warnings first.

const MAX_INLINE_COMMENTS = 100;
const MAX_SUMMARY_WARNINGS = 40;

// A GitHub suggestion block replaces the commented line with its contents;
// an empty block deletes the line. Empty text must produce bare adjacent
// fences — a blank line inside the block would be applied as a newline, not
// a deletion.
function suggestionBlock(text) {
  return '```suggestion\n' + (text === '' ? '' : `${text}\n`) + '```';
}

/**
 * @param {Array} diagnostics error and warning entries from parseBuildLog (errors first)
 * @param {Set<string>} diffLines "path:line" pairs added by the PR
 * @param {(path: string, lineNo: number) => (string|null)} [readSourceLine]
 *   reads the checked-out source line; when given, diagnostics on lines with
 *   a safe mechanical fix (the "unused" family) get a one-click suggestion
 * @returns {{inlineComments: Array, summaryErrors: string[], summaryWarnings: string[],
 *            truncatedInline: number}} truncatedInline - inline comments dropped by the cap
 */
function splitDiagnostics(diagnostics, diffLines, readSourceLine) {
  const inlineComments = [];
  const summaryErrors = [];
  const summaryWarnings = [];

  for (const d of diagnostics) {
    const isWarning = d.severity === 'warning';
    const label = isWarning ? `**${d.code} (warning)**` : `**${d.code}**`;
    const hint = getFixHint(d.code);
    const prose = `${label}: ${d.message}` + (hint ? `\n\n> [!TIP]\n> ${hint}` : '');

    if (diffLines.has(`${d.path}:${d.line}`)) {
      // Suggestions only render inside review comments on diff lines, so
      // summary items never carry them. null = prose hint only.
      const suggestion = readSourceLine
        ? getSuggestion(d, readSourceLine(d.path, d.line), readSourceLine(d.path, d.line - 1))
        : null;
      inlineComments.push({ path: d.path, line: d.line, code: d.code, prose, suggestion });
    } else {
      const text = `- \`${d.path}:${d.line}\` ${label}: ${d.message}` + (hint ? ` — 💡 ${hint}` : '');
      (isWarning ? summaryWarnings : summaryErrors).push(text);
    }
  }

  const inlineMap = new Map();
  for (const c of inlineComments) {
    const k = `${c.path}:${c.line}`;
    if (inlineMap.has(k)) {
      const merged = inlineMap.get(k);
      merged.codes.push(c.code);
      // Blank line between bodies: a TIP blockquote would otherwise swallow
      // the next comment via CommonMark lazy continuation.
      merged.prose += `\n\n${c.prose}`;
      // GitHub renders at most ONE suggestion block per comment — keep the
      // first, drop later ones (their prose hint still shows).
      if (merged.suggestion === null && c.suggestion !== null) {
        merged.suggestion = c.suggestion;
      }
    } else {
      inlineMap.set(k, {
        path: c.path,
        line: c.line,
        codes: [c.code],
        prose: c.prose,
        suggestion: c.suggestion,
      });
    }
  }

  let merged = [...inlineMap.values()].map(c => ({
    path: c.path,
    line: c.line,
    codes: c.codes,
    body: c.suggestion === null ? c.prose : `${c.prose}\n\n${suggestionBlock(c.suggestion)}`,
  }));
  let truncatedInline = 0;
  if (merged.length > MAX_INLINE_COMMENTS) {
    truncatedInline = merged.length - MAX_INLINE_COMMENTS;
    merged = merged.slice(0, MAX_INLINE_COMMENTS);
  }

  let warningsOut = summaryWarnings;
  if (warningsOut.length > MAX_SUMMARY_WARNINGS) {
    const extra = warningsOut.length - MAX_SUMMARY_WARNINGS;
    warningsOut = warningsOut.slice(0, MAX_SUMMARY_WARNINGS);
    warningsOut.push(`- ... and **${extra}** more warning(s) — see the build log of this run.`);
  }

  return { inlineComments: merged, summaryErrors, summaryWarnings: warningsOut, truncatedInline };
}

module.exports = { fetchAddedLines, splitDiagnostics };