// SPDX-License-Identifier: AGPL-3.0-or-later

'use strict';

// GitHub API interactions: cleaning up our own previous posts and posting the
// new review / summary comment.

/**
 * Clean up the bot's previous summary comments, if any.
 * Issue comments can be deleted (we are the author); submitted reviews CANNOT
 * (GitHub API restriction), so old reviews stay in the timeline — their inline
 * threads collapse as "Outdated" once the underlying lines change. A clean
 * build also removes a stale "errors found" comment automatically.
 */
async function cleanupPreviousComments(github, core, context, prNumber, marker) {
  try {
    const comments = await github.paginate(github.rest.issues.listComments, {
      owner: context.repo.owner,
      repo: context.repo.repo,
      issue_number: prNumber,
      per_page: 100,
    });
    for (const c of comments) {
      if (c.body && c.body.includes(marker)) {
        await github.rest.issues.deleteComment({
          owner: context.repo.owner,
          repo: context.repo.repo,
          comment_id: c.id,
        });
        core.info(`Deleted previous bot comment ${c.id}.`);
      }
    }
  } catch (e) {
    core.warning(`Could not clean up previous comments: ${e.message}`);
  }
}

/**
 * Post the result: an inline review when there are inline-able diagnostics,
 * otherwise a plain summary comment. Does nothing when there are no findings.
 */
async function postResult(github, core, context, prNumber, hasFindings, reviewBody, inlineComments) {
  if (!hasFindings) {
    core.info('No compiler errors or warnings — nothing to post.');
    return;
  }

  if (inlineComments.length > 0) {
    // Inline review comments
    await github.rest.pulls.createReview({
      owner: context.repo.owner,
      repo: context.repo.repo,
      pull_number: prNumber,
      event: 'COMMENT',
      body: reviewBody,
      comments: inlineComments.map(c => ({
        path: c.path,
        line: c.line,
        body: c.body,
      })),
    });
    core.info(`Posted review with ${inlineComments.length} inline comment(s).`);
  } else {
    // No inline-able diagnostics — just a summary comment
    await github.rest.issues.createComment({
      owner: context.repo.owner,
      repo: context.repo.repo,
      issue_number: prNumber,
      body: reviewBody,
    });
    core.info('Posted summary comment (no inline comments).');
  }
}

module.exports = { cleanupPreviousComments, postResult };