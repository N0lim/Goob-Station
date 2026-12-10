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

const { parseBuildLog, relativizePaths } = require('./parse');
const { postForkAnnotations } = require('./annotations');
const { fetchAddedLines, splitDiagnostics } = require('./diff');
const { makeSourceLineReader } = require('./source-lines');
const { MARKER, composeReport } = require('./report');
const { cleanupPreviousComments, postResult } = require('./github');

async function run({ github, context, core }) {
  // 1. Read the build log produced by the "Build (capture errors and warnings)" step.
  let log = '';
  try {
    log = fs.readFileSync('build-output.log', 'utf8');
  } catch (e) {
    core.warning('Could not read build-output.log');
    return;
  }

  // 2. Parse compiler diagnostics (errors and warnings). The log carries
  //    absolute runner paths; the PR diff is repo-relative, so relativize
  //    before matching added lines.
  const { errors, warnings, otherErrors } = parseBuildLog(log);
  relativizePaths([...errors, ...warnings], process.cwd());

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