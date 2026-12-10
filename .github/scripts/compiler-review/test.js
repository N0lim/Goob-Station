// SPDX-License-Identifier: AGPL-3.0-or-later

'use strict';

// Tests for the compiler-review scripts. Run: node .github/scripts/compiler-review/test.js
// (node:test — no dependencies, works on any Node >= 18)

const { test } = require('node:test');
const assert = require('node:assert');

const { parseBuildLog } = require('./parse');
const { getFixHint } = require('./hints');
const { getSuggestion } = require('./suggestions');
const { splitDiagnostics } = require('./diff');
const { MARKER, composeReport } = require('./report');

// ---------- parse.js ----------

test('parseBuildLog buckets errors, warnings and build-level errors', () => {
  const log = [
    '/repo/Content.Client/Foo.cs(12,3): error CS0103: The name does not exist [Content.Client]',
    '/repo/Content.Client/Foo.cs(20,9): warning CS0168: The variable \'x\' is declared but never used [Content.Client]',
    'error MSB3073: The command exited with code 1.',
    'Build FAILED.',
  ].join('\n');

  const { errors, warnings, otherErrors } = parseBuildLog(log);

  assert.equal(errors.length, 1);
  assert.deepStrictEqual(
    { path: errors[0].path, line: errors[0].line, col: errors[0].col, code: errors[0].code },
    { path: '/repo/Content.Client/Foo.cs', line: 12, col: 3, code: 'CS0103' }
  );
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].code, 'CS0168');
  assert.equal(warnings[0].message, "The variable 'x' is declared but never used");
  assert.ok(otherErrors.some(e => e.code === 'MSB3073'));
});

test('parseBuildLog deduplicates identical diagnostics', () => {
  const line = '/repo/A.cs(1,1): warning CS0168: The variable \'x\' is declared but never used [P]';
  const { warnings } = parseBuildLog(`${line}\n${line}\n`);
  assert.equal(warnings.length, 1);
});

test('parseBuildLog normalizes paths', () => {
  const { warnings } = parseBuildLog('.\\Content.Client\\A.cs(3,5): warning CS0169: The field \'f\' is never used [P]');
  assert.equal(warnings[0].path, 'Content.Client/A.cs');
});

// ---------- hints.js ----------

test('getFixHint knows common codes and never guesses', () => {
  assert.match(getFixHint('CS8602'), /null/);
  assert.equal(getFixHint('CS9999'), null);
});

// ---------- suggestions.js ----------

const decl = (code, name) => ({
  code,
  message: {
    CS0168: `The variable '${name}' is declared but never used`,
    CS0169: `The field '${name}' is never used`,
    CS0219: `The variable '${name}' is assigned but never used`,
    CS0414: `The field '${name}' is assigned but its value is never used`,
  }[code],
});

test('suggestion: simple declaration -> delete line', () => {
  assert.equal(getSuggestion(decl('CS0168', 'unused'), 'int unused = 5;', null), '');
  assert.equal(getSuggestion(decl('CS0169', '_counter'), 'private int _counter;', null), '');
  assert.equal(getSuggestion(decl('CS0414', '_count'), 'private int _count = 0;', null), '');
  assert.equal(getSuggestion(decl('CS0168', 'd'), 'private Dictionary<string,int> d;', null), '');
  assert.equal(getSuggestion(decl('CS0414', 'm'), 'private Dictionary<string, int> m;', null), '');
});

test('suggestion: calls / multi-declaration / weird shapes -> null', () => {
  // initializer with a call — deleting it would drop side effects
  assert.equal(getSuggestion(decl('CS0168', 'x'), 'var x = GetThing();', null), null);
  // multi-declaration: deleting the line would also kill `y`
  assert.equal(getSuggestion(decl('CS0168', 'x'), 'int x = 1, y = 2;', null), null);
  // not a standalone statement
  assert.equal(getSuggestion(decl('CS0168', 'x'), 'int x = 5; // trailing comment', null), null);
  assert.equal(getSuggestion(decl('CS0169', 'f'), 'private void M() { int f = 1; }', null), null);
  // name occurs more than once
  assert.equal(getSuggestion(decl('CS0168', 'x'), 'int x = x;', null), null);
  // generic with a call initializer — the shape is fine, the init is not
  assert.equal(getSuggestion(decl('CS0414', 'm'), 'private Dictionary<string, int> m = new();', null), null);
});

test('suggestion: simple assignment -> delete line; calls -> null', () => {
  assert.equal(getSuggestion(decl('CS0219', 'x'), 'x = 5;', null), '');
  assert.equal(getSuggestion(decl('CS0219', 'x'), 'x = Compute();', null), null);
  assert.equal(getSuggestion(decl('CS0219', 'x'), 'x = 5; y = 6;', null), null);
});

test('suggestion: attribute above the line -> null (would be orphaned)', () => {
  assert.equal(
    getSuggestion(decl('CS0414', '_speed'), 'private float _speed = 1f;', '[DataField("speed")]'),
    null
  );
  // but without an attribute above, the same line is fixable
  assert.equal(getSuggestion(decl('CS0414', '_speed'), 'private float _speed = 1f;', 'private int _other;'), '');
});

test('suggestion: unknown codes, missing name, unreadable line -> null', () => {
  assert.equal(getSuggestion({ code: 'CS0103', message: "The name 'x' does not exist" }, 'x = 5;', null), null);
  assert.equal(getSuggestion({ code: 'CS0168', message: 'no quoted name here' }, 'int unused = 5;', null), null);
  assert.equal(getSuggestion(decl('CS0168', 'unused'), null, null), null);
});

// ---------- diff.js: splitDiagnostics ----------

test('splitDiagnostics: added lines inline, everything else summarized', () => {
  const diags = [
    { path: 'A.cs', line: 1, col: 1, code: 'CS0103', message: 'boom', severity: 'error' },
    { path: 'B.cs', line: 9, col: 1, code: 'CS0168', message: "The variable 'x' is declared but never used", severity: 'warning' },
  ];
  const diffLines = new Set(['A.cs:1']);
  const { inlineComments, summaryWarnings } = splitDiagnostics(diags, diffLines);

  assert.equal(inlineComments.length, 1);
  assert.match(inlineComments[0].body, /\*\*CS0103\*\*/);
  assert.equal(summaryWarnings.length, 1);
  assert.match(summaryWarnings[0], /B\.cs:9/);
});

test('splitDiagnostics: diagnostics on the same line merge into one comment', () => {
  const diags = [
    { path: 'A.cs', line: 1, col: 1, code: 'CS0168', message: "The variable 'x' is declared but never used", severity: 'warning' },
    { path: 'A.cs', line: 1, col: 5, code: 'CS0219', message: "The variable 'x' is assigned but never used", severity: 'warning' },
  ];
  const { inlineComments } = splitDiagnostics(diags, new Set(['A.cs:1']));

  assert.equal(inlineComments.length, 1);
  assert.deepStrictEqual(inlineComments[0].codes, ['CS0168', 'CS0219']);
  assert.match(inlineComments[0].body, /CS0168[\s\S]*CS0219/);
});

test('splitDiagnostics: at most one suggestion block per merged comment', () => {
  // Two fixable diagnostics on the same line — GitHub renders only ONE
  // suggestion block per comment, so the second must be dropped.
  const diags = [
    { path: 'A.cs', line: 1, col: 1, code: 'CS0168', message: "The variable 'x' is declared but never used", severity: 'warning' },
    { path: 'A.cs', line: 1, col: 5, code: 'CS0219', message: "The variable 'x' is assigned but never used", severity: 'warning' },
  ];
  const read = (path, n) => (path === 'A.cs' && n === 1 ? 'int x = 5;' : null);
  const { inlineComments } = splitDiagnostics(diags, new Set(['A.cs:1']), read);

  assert.equal(inlineComments.length, 1);
  const fences = inlineComments[0].body.match(/```suggestion/g) || [];
  assert.equal(fences.length, 1);
});

test('splitDiagnostics: empty suggestion renders as bare adjacent fences', () => {
  const diags = [
    { path: 'A.cs', line: 1, col: 1, code: 'CS0168', message: "The variable 'x' is declared but never used", severity: 'warning' },
  ];
  const read = (path, n) => (n === 1 ? 'int x = 5;' : null);
  const { inlineComments } = splitDiagnostics(diags, new Set(['A.cs:1']), read);

  // "```suggestion\n```" — a blank line inside would be applied as a newline
  // instead of a line deletion.
  assert.ok(inlineComments[0].body.endsWith('```suggestion\n```'));
});

test('splitDiagnostics: works without a source-line reader (prose only)', () => {
  const diags = [
    { path: 'A.cs', line: 1, col: 1, code: 'CS0168', message: "The variable 'x' is declared but never used", severity: 'warning' },
  ];
  const { inlineComments } = splitDiagnostics(diags, new Set(['A.cs:1']));
  assert.doesNotMatch(inlineComments[0].body, /```suggestion/);
});

test('splitDiagnostics: summary items never carry suggestion blocks', () => {
  const diags = [
    { path: 'A.cs', line: 7, col: 1, code: 'CS0168', message: "The variable 'x' is declared but never used", severity: 'warning' },
  ];
  const read = (path, n) => (n === 7 ? 'int x = 5;' : null);
  const { inlineComments, summaryWarnings } = splitDiagnostics(diags, new Set(), read);
  assert.equal(inlineComments.length, 0);
  assert.doesNotMatch(summaryWarnings.join('\n'), /```suggestion/);
});

// ---------- report.js ----------

test('composeReport smoke: marker, counts, sections', () => {
  const body = composeReport({
    errors: [{ path: 'A.cs', line: 1, col: 1, code: 'CS0103', message: 'boom', severity: 'error' }],
    warnings: [],
    otherErrors: [],
    inlineComments: [{ path: 'A.cs', line: 1, codes: ['CS0103'], body: 'x' }],
    summaryErrors: [],
    summaryWarnings: [],
  });
  assert.ok(body.startsWith(MARKER));
  assert.match(body, /\*\*1\*\* compiler error/);
  assert.match(body, /`A\.cs:1` — CS0103/);
});