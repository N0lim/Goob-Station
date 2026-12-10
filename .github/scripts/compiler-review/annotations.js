// SPDX-License-Identifier: AGPL-3.0-or-later

'use strict';

// Fork PRs: GITHUB_TOKEN is read-only and no secrets are passed, so we cannot
// post reviews/comments. Fall back to workflow annotations, which are visible
// on the run's Checks page.

const { getFixHint } = require('./hints');

const MAX_ANNOTATIONS = 50;

function postForkAnnotations(core, errors, warnings, otherErrors) {
  let count = 0;
  for (const err of errors) {
    if (count++ >= MAX_ANNOTATIONS) {
      core.warning('Too many errors to annotate — truncated.');
      break;
    }
    const hint = getFixHint(err.code);
    core.error(`${err.code}: ${err.message}${hint ? ` — ${hint}` : ''}`, {
      title: `Compiler error (${err.code})`,
      file: err.path,
      startLine: err.line,
      endLine: err.line,
    });
  }
  for (const e of otherErrors) {
    core.error(`${e.code}: ${e.message}`, { title: `Build error (${e.code})` });
  }
  let wCount = 0;
  for (const w of warnings) {
    if (wCount++ >= MAX_ANNOTATIONS) {
      core.warning('Too many warnings to annotate — truncated.');
      break;
    }
    const hint = getFixHint(w.code);
    core.warning(`${w.code}: ${w.message}${hint ? ` — ${hint}` : ''}`, {
      title: `Compiler warning (${w.code})`,
      file: w.path,
      startLine: w.line,
      endLine: w.line,
    });
  }
  if (errors.length === 0 && warnings.length === 0 && otherErrors.length === 0) {
    core.info('No compiler errors or warnings found.');
  } else {
    core.notice(
      `${errors.length} compiler error(s), ${warnings.length} warning(s), ` +
      `${otherErrors.length} build error(s) — see annotations on this run ` +
      '(reviews cannot be posted on fork PRs).');
  }
}

module.exports = { postForkAnnotations };