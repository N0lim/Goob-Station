// SPDX-License-Identifier: AGPL-3.0-or-later

'use strict';

const { getFixHint } = require('./hints');
const { getCompilerFixes, sarifFixReplacement } = require('./fixes');

// Which file:line pairs were added in this PR? Only lines on the "new" side
// of the diff can receive inline review comments via the API.

/**
 * Parse one file's unified-diff patch (the `patch` field of a GitHub PR file,
 * or the per-file part of `git diff` output) into "path:line" pairs for lines
 * added on the new side.
 * @param {string} filename repo-relative path of the file
 * @param {string} patch unified diff text for that file
 * @returns {Set<string>}
 */
function addedLinesFromPatch(filename, patch) {
  const lines = new Set();
  let newLineNo = 0;
  let inHunk = false;
  for (const pl of patch.split('\n')) {
    if (pl.startsWith('@@')) {
      // hunk header: @@ -oldStart,oldLen +newStart,newLen @@
      const match = pl.match(/\+(\d+)/);
      if (match) newLineNo = parseInt(match[1], 10);
      inHunk = true;
    } else if (!inHunk) {
      continue; // skip diff/file metadata before the first hunk
    } else if (pl.startsWith('+')) {
      lines.add(`${filename}:${newLineNo}`);
      newLineNo++;
    } else if (pl.startsWith('-')) {
      // deleted line — does not consume a new-file line number
    } else {
      newLineNo++; // context line
    }
  }
  return lines;
}

/**
 * Parse a full unified diff (e.g. `git diff origin/main...HEAD > pr.diff`,
 * multiple files) into "path:line" pairs for added lines.
 * @param {string} text full diff text
 * @returns {Set<string>}
 */
function addedLinesFromUnifiedDiff(text) {
  const all = new Set();
  let currentFile = null;
  let patchLines = [];

  const flush = () => {
    if (currentFile && patchLines.length > 0) {
      for (const k of addedLinesFromPatch(currentFile, patchLines.join('\n'))) all.add(k);
    }
    patchLines = [];
  };

  for (const pl of text.split('\n')) {
    if (pl.startsWith('diff --git ')) {
      flush();
      currentFile = null;
    } else if (pl.startsWith('+++ ')) {
      flush(); // new file metadata starts here
      const f = pl.slice(4).trim();
      // "/dev/null" = file deletion; git prefixes new-side paths with "b/"
      currentFile = f === '/dev/null' ? null : f.replace(/^b\//, '');
    } else if (currentFile) {
      patchLines.push(pl);
    }
  }
  flush();
  return all;
}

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
      for (const k of addedLinesFromPatch(f.filename, f.patch)) diffLines.add(k);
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
 * @param {Array} diagnostics error and warning entries (parseBuildLog or parseSarif output)
 * @param {Set<string>} diffLines "path:line" pairs added by the PR
 * @param {(path: string, lineNo: number) => (string|null)} [readSourceLine]
 *   reads the checked-out source line; when given, diagnostics with a proposed
 *   fix get a suggestion block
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
      // Any proposed change counts — the same candidate set the IDE lightbulb
      // (VSCodium) offers, for ANY ruleId:
      //   - SARIF diagnostics carry `fixes[]` (analyzer-proposed, exact regions);
      //   - compiler messages fall back to code-agnostic message-derived candidates.
      // GitHub renders only ONE suggestion block per comment, so the whole
      // candidate set is collected and rendered below:
      //   1 candidate  -> suggestion block (one-click fix, GitHub apply)
      //   N>1          -> numbered list of candidates (human picks)
      let candidates = [];
      if (Array.isArray(d.fixes) && d.fixes.length > 0) {
        const sourceLine = readSourceLine ? readSourceLine(d.path, d.line) : undefined;
        candidates = d.fixes.map((f) => {
          const replacement = sarifFixReplacement(f, d, sourceLine);
          return replacement !== null ? { replacement, description: f.description } : { replacement: null, description: f.description };
        });
      } else {
        const sourceLine = readSourceLine ? readSourceLine(d.path, d.line) : undefined;
        const prevLine = readSourceLine ? readSourceLine(d.path, d.line - 1) : undefined;
        candidates = getCompilerFixes(d, sourceLine, prevLine);
      }
      inlineComments.push({ path: d.path, line: d.line, code: d.code, prose, candidates });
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
      for (const cand of c.candidates) addCandidateUnique(merged.candidates, cand);
    } else {
      inlineMap.set(k, {
        path: c.path,
        line: c.line,
        codes: [c.code],
        prose: c.prose,
        candidates: c.candidates.slice(),
      });
    }
  }

  let merged = [...inlineMap.values()].map(c => ({
    path: c.path,
    line: c.line,
    codes: c.codes,
    body: renderProseWithCandidates(c.prose, c.candidates),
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

/** Collect candidates, dropping exact duplicates (same replacement / same description). */
function addCandidateUnique(list, cand) {
  if (cand.replacement !== null && cand.replacement !== undefined) {
    if (!list.some((x) => x.replacement === cand.replacement)) list.push(cand);
  } else if (!list.some((x) => x.replacement === null && x.description === cand.description)) {
    list.push(cand);
  }
}

/**
 * Render prose + candidates per the kanban rule:
 *   exactly 1 candidate (computable)  -> suggestion block (GitHub one-click apply)
 *   exactly 1 candidate (not computable) -> prose line "Proposed fix: <desc>"
 *   N>1 candidates -> numbered list (human picks; GitHub renders one block only)
 */
function renderProseWithCandidates(prose, candidates) {
  const list = candidates || [];
  if (list.length === 1) {
    const c = list[0];
    if (c.replacement !== null && c.replacement !== undefined) {
      return `${prose}\n\n${suggestionBlock(c.replacement)}`;
    }
    return `${prose}\n\n**Proposed fix:** ${c.description}`;
  }
  if (list.length > 1) {
    const items = list.map((c, i) => `${i + 1}. ${c.description}`).join('\n');
    return `${prose}\n\n**Proposed fixes:**\n${items}`;
  }
  return prose;
}

module.exports = { fetchAddedLines, addedLinesFromPatch, addedLinesFromUnifiedDiff, splitDiagnostics, suggestionBlock, renderProseWithCandidates };