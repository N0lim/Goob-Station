// SPDX-License-Identifier: AGPL-3.0-or-later

'use strict';

// Fingerprint used to find (and clean up) our own previous posts.
const MARKER = '<!-- compiler-review -->';

/**
 * @param {{errors: Array, otherErrors: Array, inlineComments: Array, summaryErrors: string[]}} parts
 * @returns {string} review body (markdown), truncated to GitHub's size limit
 */
function composeReport({ errors, otherErrors, inlineComments, summaryErrors }) {
  const hasErrors = errors.length > 0 || otherErrors.length > 0;

  let reviewBody = `${MARKER}\n## :wrench: Compiler Review\n\n`;

  if (!hasErrors) {
    reviewBody += ':white_check_mark: **No compiler errors found.**\n';
  } else {
    reviewBody += `Found **${errors.length}** compiler error(s)`;
    if (otherErrors.length > 0) reviewBody += ` and **${otherErrors.length}** build error(s)`;
    reviewBody += '.\n\n';

    if (inlineComments.length > 0) {
      reviewBody += `### Errors on lines added by this PR (${inlineComments.length} location(s), see inline comments)\n`;
      for (const c of inlineComments) {
        reviewBody += `- \`${c.path}:${c.line}\`\n`;
      }
      reviewBody += '\n';
    }

    if (summaryErrors.length > 0) {
      reviewBody += '### Other errors (not on lines added by this PR)\n';
      reviewBody += summaryErrors.join('\n') + '\n\n';
    }

    if (otherErrors.length > 0) {
      reviewBody += '### Build-level errors\n';
      for (const e of otherErrors) {
        reviewBody += `- **${e.code}**: ${e.message}\n`;
      }
      reviewBody += '\n';
    }

    reviewBody += '> To reproduce locally: `dotnet build Content.IntegrationTests/Content.IntegrationTests.csproj --configuration DebugOpt`\n';
  }

  // GitHub body limit is 65536 chars
  if (reviewBody.length > 60000) {
    reviewBody = reviewBody.slice(0, 59000) + '\n\n... (truncated)\n';
  }

  return reviewBody;
}

module.exports = { MARKER, composeReport };