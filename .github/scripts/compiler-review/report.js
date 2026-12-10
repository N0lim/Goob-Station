// SPDX-License-Identifier: AGPL-3.0-or-later

'use strict';

// Fingerprint used to find (and clean up) our own previous posts.
const MARKER = '<!-- compiler-review -->';

/**
 * @param {{errors: Array, warnings: Array, otherErrors: Array, inlineComments: Array,
 *          summaryErrors: string[], summaryWarnings: string[]}} parts
 * @returns {string} review body (markdown), truncated to GitHub's size limit
 */
function composeReport({ errors, warnings, otherErrors, inlineComments, summaryErrors, summaryWarnings }) {
  const hasFindings = errors.length > 0 || warnings.length > 0 || otherErrors.length > 0;

  let reviewBody = `${MARKER}\n## :wrench: Compiler Review\n\n`;

  if (!hasFindings) {
    reviewBody += ':white_check_mark: **No compiler errors or warnings found.**\n';
  } else {
    const counts = [];
    if (errors.length > 0) counts.push(`**${errors.length}** compiler error(s)`);
    if (warnings.length > 0) counts.push(`**${warnings.length}** warning(s)`);
    if (otherErrors.length > 0) counts.push(`**${otherErrors.length}** build error(s)`);
    reviewBody += `Found ${counts.join(', ').replace(/, ([^,]+)$/, ' and $1')}.\n\n`;

    if (inlineComments.length > 0) {
      reviewBody += `### Diagnostics on lines added by this PR (${inlineComments.length} location(s), see inline comments)\n`;
      for (const c of inlineComments) {
        reviewBody += `- \`${c.path}:${c.line}\` — ${c.codes.join(', ')}\n`;
      }
      reviewBody += '\n';
    }

    if (summaryErrors.length > 0) {
      reviewBody += '### Other errors (not on lines added by this PR)\n';
      reviewBody += summaryErrors.join('\n') + '\n\n';
    }

    if (summaryWarnings.length > 0) {
      reviewBody += '### Warnings (not on lines added by this PR)\n';
      reviewBody += summaryWarnings.join('\n') + '\n\n';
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