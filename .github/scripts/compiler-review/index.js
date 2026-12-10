// SPDX-License-Identifier: AGPL-3.0-or-later

'use strict';

// Entry point for the "PR: Compiler Review" workflow
// (.github/workflows/compiler-review.yml).
//
// The workflow calls it from a tiny actions/github-script step:
//
//   const review = require('./.github/scripts/compiler-review');
//   await review.run({ github, context, core });
//
// actions/github-script resolves './...' relative to the workspace root
// (process.cwd()), so the module is loaded from the checked-out repo.

const fs = require('fs');

const { parseBuildLog } = require('./parse');
const { postForkAnnotations } = require('./annotations');
const { fetchAddedLines, splitDiagnostics } = require('./diff');
const { MARKER, composeReport } = require('./report');
const { cleanupPreviousComments, postResult } = require('./github');

// Source lines for one-click suggestions: the workspace holds the checked-out
// PR, so files can be read straight from disk (the compiler reports absolute
// paths; repo-relative ones resolve against the workspace root). Anything
// unreadable degrades gracefully to a prose hint — never guess a line.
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

async function run({ github, context, core }) {
  // 1. Read the build log produced by the "Build (capture errors and warnings)" step.
  let log = '';
  try {
    log = fs.readFileSync('build-output.log', 'utf8');
  } catch (e) {
    core.warning('Could not read build-output.log');
    return;
  }

  // 2. Parse compiler diagnostics (errors and warnings).
  const { errors, warnings, otherErrors } = parseBuildLog(log);

  // 3. Fork PRs: GITHUB_TOKEN is read-only, fall back to annotations.
  const headRepo = context.payload.pull_request.head.repo;
  const isFork = !headRepo || headRepo.full_name !== `${context.repo.owner}/${context.repo.repo}`;
  if (isFork) {
    postForkAnnotations(core, errors, warnings, otherErrors);
    return;
  }

  const prNumber = context.issue.number;

  // 4. Which file:line pairs were added in this PR?
  const diffLines = await fetchAddedLines(github, core, context, prNumber);

  // 5. Split diagnostics: inline (on added lines) vs summary (everywhere else).
  //    Errors go first so they survive the inline cap when a build is noisy.
  //    The source-line reader enables one-click suggestion blocks for the
  //    "unused" diagnostics whose fix is a safe line deletion.
  const { inlineComments, summaryErrors, summaryWarnings, truncatedInline } =
    splitDiagnostics([...errors, ...warnings], diffLines, makeSourceLineReader());
  if (truncatedInline > 0) {
    core.warning(`${truncatedInline} diagnostic(s) on added lines were not posted inline (inline comment cap reached).`);
  }

  // 6. Compose the report body.
  const hasFindings = errors.length > 0 || warnings.length > 0 || otherErrors.length > 0;
  const reviewBody = composeReport({
    errors, warnings, otherErrors, inlineComments, summaryErrors, summaryWarnings,
  });

  // 7. Clean up the bot's previous summary comment(s), if any.
  await cleanupPreviousComments(github, core, context, prNumber, MARKER);

  // 8. Post the review or summary comment.
  await postResult(github, core, context, prNumber, hasFindings, reviewBody, inlineComments);
}

module.exports = { run };