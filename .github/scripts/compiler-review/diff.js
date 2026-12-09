// SPDX-License-Identifier: AGPL-3.0-or-later

'use strict';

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

// Split errors into inline review comments (on lines added by the PR) and
// summary text (everywhere else). Multiple errors on the same file:line are
// merged into a single inline comment.
function splitErrors(errors, diffLines) {
  const inlineComments = [];
  const summaryErrors = [];

  for (const err of errors) {
    const key = `${err.path}:${err.line}`;
    if (diffLines.has(key)) {
      inlineComments.push({
        path: err.path,
        line: err.line,
        body: `**${err.code}**: ${err.message}`,
      });
    } else {
      summaryErrors.push(`- \`${err.path}:${err.line}\` **${err.code}**: ${err.message}`);
    }
  }

  const inlineMap = new Map();
  for (const c of inlineComments) {
    const k = `${c.path}:${c.line}`;
    if (inlineMap.has(k)) {
      inlineMap.get(k).body += `\n${c.body}`;
    } else {
      inlineMap.set(k, { ...c });
    }
  }

  return { inlineComments: [...inlineMap.values()], summaryErrors };
}

module.exports = { fetchAddedLines, splitErrors };