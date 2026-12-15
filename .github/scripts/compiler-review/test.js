// SPDX-License-Identifier: AGPL-3.0-or-later

'use strict';

// Tests for the compiler-review scripts. Run: node .github/scripts/compiler-review/test.js
// (node:test — no dependencies, works on any Node >= 18)

const { test } = require('node:test');
const assert = require('node:assert');

const { parseBuildLog, relativizePaths } = require('./parse');
const { getFixHint } = require('./hints');
const { getSuggestion } = require('./suggestions');
const { splitDiagnostics, addedLinesFromPatch, addedLinesFromUnifiedDiff } = require('./diff');
const { MARKER, composeReport } = require('./report');
const { parseSarif, sarifFixReplacement } = require('./fixes');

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

test('relativizePaths: strips the workspace root prefix, leaves foreign paths', () => {
  const diags = [
    { path: '/home/runner/work/repo/repo/Content.Shared/Foo.cs' },
    { path: 'Content.Shared/Bar.cs' },
    { path: '/elsewhere/Foo.cs' },
  ];
  relativizePaths(diags, '/home/runner/work/repo/repo');
  assert.equal(diags[0].path, 'Content.Shared/Foo.cs');
  assert.equal(diags[1].path, 'Content.Shared/Bar.cs');
  assert.equal(diags[2].path, '/elsewhere/Foo.cs');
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
  // CS0219 also fires for a declaration whose initializer is never read
  assert.equal(getSuggestion(decl('CS0219', 'isRemoved'), 'var isRemoved = false;', null), '');
  assert.equal(getSuggestion(decl('CS0219', 'x'), 'int x = Compute();', null), null);
});

test('suggestion: attribute above the line -> null (would be orphaned)', () => {
  assert.equal(
    getSuggestion(decl('CS0414', '_speed'), 'private float _speed = 1f;', '[DataField("speed")]'),
    null
  );
  // but without an attribute above, the same line is fixable
  assert.equal(getSuggestion(decl('CS0414', '_speed'), 'private float _speed = 1f;', 'private int _other;'), '');
});

test('suggestion: attribute on the SAME line ([Dependency] field) -> delete is safe', () => {
  // Deleting removes attribute and field together — nothing orphaned.
  assert.equal(
    getSuggestion(
      decl('CS0414', 'ItemCougherSystem._net'),
      '    [Dependency] private readonly INetManager _net = default!;',
      '    [Dependency] private readonly IGameTiming _timing = default!;'
    ),
    ''
  );
});

test('suggestion: unknown codes, missing name, unreadable line -> null', () => {
  assert.equal(getSuggestion({ code: 'CS0103', message: "The name 'x' does not exist" }, 'x = 5;', null), null);
  assert.equal(getSuggestion({ code: 'CS0168', message: 'no quoted name here' }, 'int unused = 5;', null), null);
  assert.equal(getSuggestion(decl('CS0168', 'unused'), null, null), null);
});

test('suggestion: qualified field name (Class.field) matches the simple identifier', () => {
  // Roslyn quotes fields qualified: "The field 'PlayerController.movement' ..."
  assert.equal(
    getSuggestion(decl('CS0414', 'PlayerController.movement'), 'private Vector2 movement;', null),
    ''
  );
  // a different identifier on the line must NOT match
  assert.equal(
    getSuggestion(decl('CS0414', 'PlayerController.movement'), 'private Vector2 velocity;', null),
    null
  );
});

test('suggestion: duplicate using (CS0105) -> delete line', () => {
  const dup = (ns) => ({
    code: 'CS0105',
    message: `The using directive for '${ns}' appeared previously in this namespace`,
  });
  // plain, static and alias usings are all safe to delete when duplicated
  assert.equal(getSuggestion(dup('System.Linq'), 'using System.Linq;', null), '');
  assert.equal(getSuggestion(dup('System.Math'), 'using static System.Math;', null), '');
  assert.equal(getSuggestion(dup('System.Int32'), 'using Int = System.Int32;', null), '');
  // indented using (inside a namespace block)
  assert.equal(getSuggestion(dup('System.Linq'), '    using System.Linq;', null), '');
  // non-using line, trailing comment, two statements -> null (prose fallback)
  assert.equal(getSuggestion(dup('System.Linq'), 'int x = 5;', null), null);
  assert.equal(getSuggestion(dup('System.Linq'), 'using System.Linq; // comment', null), null);
  assert.equal(getSuggestion(dup('System.Linq'), 'using System.Linq; using Foo;', null), null);
});

// ---------- diff.js: diff parsing ----------

test('addedLinesFromPatch: new-side numbering across hunks', () => {
  const patch = [
    '@@ -1,3 +1,4 @@',
    ' context line',
    '-old line',
    '+added one',
    '+added two',
    ' another context',
    '@@ -10,2 +11,2 @@',
    '+second hunk add',
    ' tail context',
  ].join('\n');
  const lines = addedLinesFromPatch('A.cs', patch);
  assert.deepStrictEqual([...lines].sort(), ['A.cs:11', 'A.cs:2', 'A.cs:3']);
});

test('addedLinesFromUnifiedDiff: multi-file git diff, deletions and new files', () => {
  const diff = [
    'diff --git a/Foo.cs b/Foo.cs',
    'index 1234567..89abcde 100644',
    '--- a/Foo.cs',
    '+++ b/Foo.cs',
    '@@ -1,2 +1,3 @@',
    ' unchanged',
    '+new line one',
    '+new line two',
    'diff --git a/Gone.cs b/Gone.cs',
    'deleted file mode 100644',
    '--- a/Gone.cs',
    '+++ /dev/null',
    '@@ -1,2 +0,0 @@',
    '-line a',
    '-line b',
    'diff --git a/New.cs b/New.cs',
    'new file mode 100644',
    '--- /dev/null',
    '+++ b/New.cs',
    '@@ -0,0 +1,2 @@',
    '+fresh one',
    '+fresh two',
  ].join('\n');

  const lines = addedLinesFromUnifiedDiff(diff);
  assert.ok(lines.has('Foo.cs:2'));
  assert.ok(lines.has('Foo.cs:3'));
  assert.ok(lines.has('New.cs:1'));
  assert.ok(lines.has('New.cs:2'));
  // deleted files contribute nothing; metadata lines are never counted
  assert.ok(![...lines].some(l => l.startsWith('Gone.cs')));
  assert.equal(lines.size, 4);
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

// ---------- local-run.js: end-to-end ----------

test('local-run.js: log + diff -> report with inline suggestion on stdout', () => {
  const os = require('node:os');
  const fs = require('node:fs');
  const path = require('node:path');
  const { execFileSync } = require('node:child_process');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-local-'));
  try {
    // A real source file so the suggestion machinery can read line 4.
    fs.writeFileSync(
      path.join(dir, 'Foo.cs'),
      'using System;\nclass Foo {\n    void M() {\n        int unused = 5;\n    }\n}\n'
    );
    fs.writeFileSync(
      path.join(dir, 'build.log'),
      [
        'Foo.cs(4,13): warning CS0168: The variable \'unused\' is declared but never used [P]',
        'Build FAILED.',
      ].join('\n')
    );
    fs.writeFileSync(
      path.join(dir, 'pr.diff'),
      [
        'diff --git a/Foo.cs b/Foo.cs',
        '--- a/Foo.cs',
        '+++ b/Foo.cs',
        '@@ -1,4 +1,5 @@',
        ' using System;',
        ' class Foo {',
        '     void M() {',
        '+        int unused = 5;',
        '     }',
      ].join('\n')
    );

    const script = path.join(__dirname, 'local-run.js');
    const out = execFileSync(process.execPath, [script, '--log', 'build.log', '--diff', 'pr.diff'], {
      cwd: dir,
      encoding: 'utf8',
    });

    // The diagnostic sits on an added line -> inline comment with a suggestion.
    assert.match(out, /INLINE COMMENTS \(1\)/);
    assert.match(out, /Foo\.cs:4/);
    assert.match(out, /```suggestion\n```/); // empty block = delete the line
    assert.match(out, /CS0168/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('local-run.js: --out writes report.md and inline files', () => {
  const os = require('node:os');
  const fs = require('node:fs');
  const path = require('node:path');
  const { execFileSync } = require('node:child_process');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-local-'));
  try {
    fs.writeFileSync(path.join(dir, 'A.cs'), 'class A {\n    int unused = 5;\n}\n');
    fs.writeFileSync(
      path.join(dir, 'build.log'),
      'A.cs(2,9): warning CS0414: The field \'A.unused\' is assigned but its value is never used [P]\n'
    );

    const script = path.join(__dirname, 'local-run.js');
    execFileSync(process.execPath, [script, '--log', 'build.log', '--all-added', '--out', 'out'], {
      cwd: dir,
      encoding: 'utf8',
    });

    const report = fs.readFileSync(path.join(dir, 'out', 'report.md'), 'utf8');
    assert.match(report, /CS0414/);
    const inlineFiles = fs.readdirSync(path.join(dir, 'out')).filter(f => f.startsWith('inline-'));
    assert.equal(inlineFiles.length, 1);
    assert.match(fs.readFileSync(path.join(dir, 'out', inlineFiles[0]), 'utf8'), /```suggestion/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- goal: suggestions are not limited to C# compiler codes ----------
// Any proposed change counts, like the VSCodium lightbulb: a fix of ANY ruleId
// (not just CS/BC) is inline-eligible, and deletion-only fixes count too.

test('parseBuildLog: a file-level error of ANY code counts (not just CS/BC)', () => {
  const log = [
    'Program.cs(3,5): error CA1001: Type owns disposable fields but does not dispose [P]',
    'Build FAILED.',
  ].join('\n');
  const { errors, warnings, otherErrors } = parseBuildLog(log);
  // A file-qualified analyzer error is inline-eligible like a compiler error.
  assert.equal(errors.length, 1);
  assert.equal(errors[0].code, 'CA1001');
  assert.equal(errors[0].severity, 'error');
  assert.equal(otherErrors.length, 0); // not shunted to the build-level bucket
  assert.equal(warnings.length, 0);
});

test('parseSarif: an analyzer error of ANY code counts in errors and keeps its fix', () => {
  const sarif = JSON.stringify({
    runs: [{
      tool: { driver: { rules: [] } },
      results: [{
        ruleId: 'CA1001',
        level: 'error',
        message: { text: 'Type owns disposable fields but does not dispose' },
        locations: [{
          physicalLocation: {
            artifactLocation: { uri: 'file:///repo/Program.cs' },
            region: { startLine: 3, startColumn: 5 },
          },
        }],
        fixes: [{
          description: 'Dispose the field',
          artifactChanges: [{
            artifactLocation: { uri: 'file:///repo/Program.cs' },
            replacements: [{
              deletedRegion: { startLine: 3, startColumn: 5, endLine: 3, endColumn: 20 },
              insertedContent: { text: 'Dispose()' },
            }],
          }],
        }],
      }],
    }],
  });
  const { errors, warnings, otherErrors } = parseSarif(sarif);
  assert.equal(errors.length, 1);
  assert.equal(warnings.length, 0);
  assert.equal(otherErrors.length, 0);
  assert.equal(errors[0].code, 'CA1001');
  assert.ok(Array.isArray(errors[0].fixes) && errors[0].fixes.length === 1);
  assert.equal(errors[0].fixes[0].insertedString, 'Dispose()');
});

test('parseSarif + sarifFixReplacement: a deletion-only fix counts as a line deletion', () => {
  // A lightbulb "remove" fix carries a deletedRegion but no insertedContent.
  const sarif = JSON.stringify({
    runs: [{
      tool: { driver: { rules: [] } },
      results: [{
        ruleId: 'IDE0051',
        level: 'warning',
        message: { text: 'Remove unused method' },
        locations: [{
          physicalLocation: {
            artifactLocation: { uri: 'file:///repo/A.cs' },
            region: { startLine: 2, startColumn: 1 },
          },
        }],
        fixes: [{
          description: 'Remove unused method',
          artifactChanges: [{
            artifactLocation: { uri: 'file:///repo/A.cs' },
            replacements: [{
              deletedRegion: { startLine: 2, startColumn: 1, endLine: 2, endColumn: null },
            }],
          }],
        }],
      }],
    }],
  });
  const { warnings } = parseSarif(sarif);
  assert.equal(warnings.length, 1);
  const entry = warnings[0];
  assert.ok(Array.isArray(entry.fixes) && entry.fixes.length === 1);
  assert.equal(entry.fixes[0].insertedString, null); // deletion-only is kept, not skipped
  // Whole-line deletion-only fix maps to an empty replacement (line removed).
  const replacement = sarifFixReplacement(entry.fixes[0], entry, 'void Unused() { }');
  assert.equal(replacement, '');
});

test('splitDiagnostics: a SARIF fix on a non-compiler code renders a suggestion block', () => {
  // End-to-end: a proposed change of ANY ruleId renders like the IDE lightbulb.
  const diags = [{
    path: 'A.cs', line: 1, col: 1, code: 'CA1001', message: 'Dispose the field', severity: 'error',
    fixes: [{
      file: 'A.cs',
      region: { startLine: 1, startColumn: 1, endLine: 1, endColumn: null },
      insertedString: 'Disposed();',
      description: 'Dispose the field',
    }],
  }];
  const read = (path, n) => (path === 'A.cs' && n === 1 ? 'Old line' : null);
  const { inlineComments } = splitDiagnostics(diags, new Set(['A.cs:1']), read);
  assert.equal(inlineComments.length, 1);
  assert.match(inlineComments[0].body, /```suggestion/);
  assert.match(inlineComments[0].body, /Disposed\(\);/);
});