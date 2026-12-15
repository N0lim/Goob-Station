#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later

'use strict';

// Local dry-run of the compiler-review pipeline — no GitHub, no PR needed.
//
// Runs the exact same code path as the workflow
// (parseBuildLog → added lines → splitDiagnostics → composeReport); only the
// GitHub API calls (diff fetch, comment posting) are replaced by local output.
//
// Usage:
//   node .github/scripts/compiler-review/local-run.js [options]
//
// Options:
//   --log <file>    build log to parse                (default: build-output.log, optional when --sarif is given)
//   --sarif <file>  SARIF file to merge in (analyzer-proposed fixes, any ruleId)
//   --diff <file>   unified diff of the change        (e.g. git diff origin/main...HEAD > pr.diff)
//                   only diagnostics on added lines become inline comments
//   --all-added     treat every diagnostic line as added (force inline mode without a diff)
//   --out <dir>     write report.md and inline-NNN.md files instead of stdout
//
// Notes:
//   * Source lines for one-click suggestions are read from disk at the paths
//     the log reports. If the log came from CI (absolute runner paths), files
//     won't resolve locally and suggestions degrade to prose hints — that's
//     expected; build locally (or rewrite paths) to exercise suggestions.
//   * Exit code: 0 on success (findings or not), 1 on bad input.

const fs = require('fs');
const path = require('path');

const { parseBuildLog, relativizePaths } = require('./parse');
const { parseSarif } = require('./fixes');
const { addedLinesFromUnifiedDiff, splitDiagnostics } = require('./diff');
const { makeSourceLineReader } = require('./source-lines');
const { composeReport } = require('./report');

function usage() {
  console.log(`Usage: node local-run.js [--log <file>] [--sarif <file>] [--diff <file>] [--all-added] [--out <dir>]

  --log <file>    build log to parse                (default: build-output.log, optional when --sarif is given)
  --sarif <file>  SARIF file to merge in (analyzer-proposed fixes, any ruleId)
  --diff <file>   unified diff (git diff output); only added lines get inline comments
  --all-added     treat every diagnostic line as added (inline mode without a diff)
  --out <dir>     write report.md + inline-NNN.md to a directory instead of stdout`);
}

function parseArgs(argv) {
  const opts = { log: 'build-output.log', sarif: null, diff: null, allAdded: false, out: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--log' || a === '--sarif' || a === '--diff' || a === '--out') {
      const val = argv[++i];
      if (val === undefined) {
        console.error(`${a} requires a value`);
        process.exit(1);
      }
      opts[a.slice(2)] = val;
    } else if (a === '--all-added') {
      opts.allAdded = true;
    } else if (a === '--help' || a === '-h') {
      usage();
      process.exit(0);
    } else {
      console.error(`Unknown argument: ${a}`);
      usage();
      process.exit(2);
    }
  }
  return opts;
}

function readFileOrExit(file, what) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (e) {
    console.error(`Cannot read ${what} '${file}': ${e.message}`);
    process.exit(1);
  }
}

function main() {
  const opts = parseArgs(process.argv.slice(2));

  // The log is optional when a SARIF file is provided (SARIF carries its own
  // diagnostics). Without either, there is nothing to parse.
  let errors = [];
  let warnings = [];
  let otherErrors = [];
  let logSource = opts.log;

  if (fs.existsSync(opts.log)) {
    const log = readFileOrExit(opts.log, 'build log');
    const parsed = parseBuildLog(log);
    errors = parsed.errors;
    warnings = parsed.warnings;
    otherErrors = parsed.otherErrors;
    // The log carries absolute paths (e.g. /workspace/...); the diff is
    // repo-relative. Relativize so added-line matching works.
    relativizePaths([...errors, ...warnings], process.cwd());
  } else if (!opts.sarif) {
    console.error(`Cannot read build log '${opts.log}' — provide --log or --sarif`);
    process.exit(1);
  } else {
    logSource = '(no build log — SARIF only)';
  }

  // Merge SARIF if provided (analyzer-proposed fixes, any ruleId).
  if (opts.sarif) {
    const sarifText = readFileOrExit(opts.sarif, 'SARIF file');
    const { errors: sErrors, warnings: sWarnings, otherErrors: sOther, sarifError } = parseSarif(sarifText, process.cwd());
    if (sarifError) {
      console.error(`Failed to parse SARIF '${opts.sarif}': ${sarifError}`);
      process.exit(1);
    }
    errors.push(...sErrors);
    warnings.push(...sWarnings);
    otherErrors.push(...sOther);
  }

  // Which file:line pairs count as "added"? Locally there is no PR, so the
  // caller supplies a diff (git diff output) or forces all-added mode.
  let diffLines = new Set();
  let diffSource = 'none — all diagnostics go to the summary';
  if (opts.allAdded) {
    for (const d of [...errors, ...warnings]) diffLines.add(`${d.path}:${d.line}`);
    diffSource = '--all-added (every diagnostic line treated as added)';
  } else if (opts.diff) {
    diffLines = addedLinesFromUnifiedDiff(readFileOrExit(opts.diff, 'diff'));
    diffSource = `diff '${opts.diff}'`;
  }

  const { inlineComments, summaryErrors, summaryWarnings, truncatedInline } =
    splitDiagnostics([...errors, ...warnings], diffLines, makeSourceLineReader());

  const hasFindings = errors.length > 0 || warnings.length > 0 || otherErrors.length > 0;
  const report = composeReport({
    errors, warnings, otherErrors,
    inlineComments, summaryErrors, summaryWarnings,
  });

  // ---- Output ----
  const lines = [];
  lines.push(`Parsed from ${logSource}: ${errors.length} error(s), ${warnings.length} warning(s), ${otherErrors.length} build-level error(s).`);
  lines.push(`Added lines: ${diffLines.size} file:line pair(s) from ${diffSource}.`);
  if (truncatedInline > 0) lines.push(`NOTE: ${truncatedInline} inline comment(s) dropped by the safety cap.`);
  lines.push('');

  if (!hasFindings) {
    lines.push('No errors or warnings found — the workflow would post the "clean build" message.');
  } else {
    lines.push('=== REPORT (workflow would post this as the PR review body) ===');
    lines.push('');
    lines.push(report);
    lines.push('');
    lines.push(`=== INLINE COMMENTS (${inlineComments.length}) — workflow would post these as a PR review ===`);
    for (let i = 0; i < inlineComments.length; i++) {
      const c = inlineComments[i];
      lines.push('');
      lines.push(`--- [${i + 1}/${inlineComments.length}] ${c.path}:${c.line} (${c.codes.join(', ')}) ---`);
      lines.push(c.body);
    }
  }

  const output = lines.join('\n');

  if (opts.out) {
    fs.mkdirSync(opts.out, { recursive: true });
    fs.writeFileSync(path.join(opts.out, 'report.md'), report);
    inlineComments.forEach((c, i) => {
      const name = `inline-${String(i + 1).padStart(3, '0')}-${c.path.replace(/[^\w.-]+/g, '_')}:${c.line}.md`;
      fs.writeFileSync(path.join(opts.out, name), c.body + '\n');
    });
    console.log(output.split('=== REPORT')[0].trimEnd());
    console.log(`\nWrote report.md + ${inlineComments.length} inline file(s) to '${opts.out}'.`);
  } else {
    console.log(output);
  }
}

main();