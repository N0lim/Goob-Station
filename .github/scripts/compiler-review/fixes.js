// SPDX-License-Identifier: AGPL-3.0-or-later

'use strict';

// Code-agnostic fix derivation for compiler diagnostics.
// Instead of gating on hardcoded code sets, we derive fixes from the diagnostic
// message and source shape. Any diagnostic whose message matches a safe mechanical
// fix pattern AND whose source line passes shape checks gets a fix candidate.
//
// The 1-vs-N rule (from KANBAN.md):
//   - 0 fixes → prose hint (current behavior)
//   - 1 fix → ```suggestion``` block
//   - N>1 → numbered candidate list comment (human picks)
//
// Safety principle: a wrong one-click fix is worse than prose. We only emit fixes
// where the mechanical transformation is provably correct.

const { relativizePaths } = require('./parse');

const DELETE_LINE = ''; // an empty suggestion block == "delete this line"

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Diagnostic messages quote the symbol name: "The variable 'foo' is ...".
 *  Field warnings quote a qualified name ("The field 'Foo.bar' is ..."), so
 *  the last dotted segment is the identifier that appears on the source line.
 *  A mismatch simply fails the shape checks below — never a wrong fix. */
function extractName(message) {
  const m = String(message).match(/'([^']+)'/);
  return m ? m[1].split('.').pop() : null;
}

/** True when a comma sits outside (), [], <> — i.e. not inside generics/args. */
function hasTopLevelComma(text) {
  let depth = 0;
  let inString = false;
  let inChar = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (c === '\\') i++;
      else if (c === '"') inString = false;
      continue;
    }
    if (inChar) {
      if (c === '\\') i++;
      else if (c === "'") inChar = false;
      continue;
    }
    if (c === '"') inString = true;
    else if (c === "'") inChar = true;
    else if (c === '(' || c === '[' || c === '<') depth++;
    else if (c === ')' || c === ']') depth = Math.max(0, depth - 1);
    else if (c === '>' && depth > 0) depth--;
    else if (c === ',' && depth === 0) return true;
  }
  return false;
}

/** Index of a real assignment '=' (skips ==, !=, <=, >=, =>), or -1. */
function findAssignmentEq(s) {
  for (let i = 0; i < s.length; i++) {
    if (s[i] !== '=') continue;
    const prev = s[i - 1] || '';
    const next = s[i + 1] || '';
    if (prev === '=' || prev === '!' || prev === '<' || prev === '>' || next === '=') continue;
    return i;
  }
  return -1;
}

function countWordOccurrences(text, name) {
  const re = new RegExp(`\\b${escapeRe(name)}\\b`, 'g');
  return (text.match(re) || []).length;
}

const MODIFIERS = 'public|private|protected|internal|static|readonly|const|new|override|virtual|volatile|unsafe|extern|partial|sealed|async';

/** Single simple declaration: [modifiers] type name [= simple-init]; */
function isSimpleDeclaration(name, line) {
  let t = line.trim();
  // An attribute sharing the line ([Dependency] private readonly IFoo _foo;)
  // is deleted together with the field — strip it before the shape checks.
  t = t.replace(/^\[[^\]]*\]\s*/, '');
  if (!t.endsWith(';') || /[{}]/.test(t)) return false;
  if (countWordOccurrences(t, name) !== 1) return false;

  let head = t.slice(0, -1); // strip trailing ';'
  let init = '';
  const eq = findAssignmentEq(head);
  if (eq >= 0) {
    init = head.slice(eq + 1);
    head = head.slice(0, eq);
  }
  // Initializer must be side-effect free and single-valued: no calls/casts,
  // no top-level commas (would also cover `new Foo()` and friends).
  if (init.includes('(') || hasTopLevelComma(init)) return false;

  // head must be exactly "[modifiers] <type> <name>": the name is the last
  // token, everything before it is one type token. Generics may contain
  // spaces/commas inside <...> (one nesting level); anything else (method
  // declarations, tuples, multi-declarations) fails the type shape below.
  const parts = head.trim();
  if (!parts.endsWith(` ${name}`)) return false;
  const prefix = parts.slice(0, parts.length - name.length - 1);
  const stripped = prefix.replace(new RegExp(`^(?:(?:${MODIFIERS})\\s+)*`), '');
  return /^[A-Za-z_][\w.[\]?]*(?:\s*<[^<>]*(?:<[^<>]*>)?[^<>]*>)?$/.test(stripped);
}

/** Single simple assignment: name[.member|[index]]* = <simple rhs>; */
function isSimpleAssignment(name, line) {
  const t = line.trim();
  if (!t.endsWith(';') || /[{}]/.test(t)) return false;
  const m = t.match(new RegExp(
    `^${escapeRe(name)}(?:\\s*\\.\\s*[A-Za-z_]\\w*|\\s*\\[[^\\]]*\\])*\\s*=\\s*([^;]*);$`
  ));
  if (!m) return false;
  const rhs = m[1];
  if (rhs.includes('(')) return false; // calls, casts, lambdas — side effects
  if (hasTopLevelComma(rhs)) return false;
  return true;
}

/** A single using directive on one line: `using X.Y;`, `using static X.Y;`,
 *  or an alias `using A = X.Y;`. Trailing comments / extra text fail the shape. */
function isUsingDirective(line) {
  return /^\s*using\s+(?:static\s+)?[\w.]+(?:\s*=\s*[\w.]+)?;\s*$/.test(line);
}

/**
 * Derive fix candidates from a diagnostic message and source line.
 * Code-agnostic: we match message patterns, not hardcoded code sets.
 *
 * @param {{code: string, message: string}} diagnostic parsed compiler diagnostic
 * @param {string|null} sourceLine the file line the diagnostic points at
 * @param {string|null} prevSourceLine the line above it (attribute guard)
 * @returns {Array<{replacement: string, description: string}>} fix candidates
 *   (0, 1, or N). Empty array = no safe fix (prose hint only).
 */
function getCompilerFixes(diagnostic, sourceLine, prevSourceLine) {
  if (typeof sourceLine !== 'string') return [];

  const { message } = diagnostic;
  const fixes = [];

  // Pattern 1: "The using directive for 'X' appeared previously" (CS0105).
  // The earlier directive still imports the namespace, so deleting the flagged
  // line is always safe. No name matching needed — the diagnostic points at this
  // exact line, and usings never carry attributes, so the attribute guard below
  // does not apply.
  if (/The using directive for '[^']+' appeared previously/i.test(message)) {
    if (isUsingDirective(sourceLine)) {
      fixes.push({
        replacement: DELETE_LINE,
        description: 'Delete the duplicate using directive',
      });
    }
    return fixes; // using is the only fix for this pattern
  }

  // Pattern 2: "declared but never used" / "assigned but never used" / "never used".
  // The compiler proved nothing reads the symbol, so deleting the line is safe.
  // Shapes: simple declaration, simple assignment, or both (CS0219 fires for both).
  const isUnusedDecl = /is declared but never used/i.test(message) || /is never used/i.test(message);
  const isUnusedAssign = /is assigned but (?:its value )?never used/i.test(message) || /is assigned but never used/i.test(message);

  if (isUnusedDecl || isUnusedAssign) {
    const name = extractName(message);
    if (!name) return fixes;

    // An attribute on its OWN line directly above the declaration (e.g.
    // [DataField("speed")]) would be orphaned by deleting the line — prose
    // hint only. When the attribute shares the line (the common
    // `[Dependency] private readonly IFoo _foo = default!;` shape), deleting
    // removes attribute and field together — nothing is orphaned.
    if (prevSourceLine && /^\s*\[/.test(prevSourceLine) && !/^\s*\[/.test(sourceLine)) {
      return fixes;
    }

    // CS0219 fires for both a reassignment (`x = 1;`) and a declaration
    // whose initializer is never read (`var x = 1;` / `int x = 1;`) — in
    // both cases deleting the line is the fix, so accept either shape.
    const declOk = isSimpleDeclaration(name, sourceLine);
    const assignOk = isSimpleAssignment(name, sourceLine);

    if (declOk || assignOk) {
      fixes.push({
        replacement: DELETE_LINE,
        description: 'Delete the unused declaration/assignment',
      });
    }
  }

  return fixes;
}

/**
 * @param {{code: string, message: string}} diagnostic parsed compiler diagnostic
 * @param {string|null} sourceLine the file line the diagnostic points at
 * @param {string|null} prevSourceLine the line above it (attribute guard)
 * @returns {string|null} replacement text — empty string means "delete the
 *   line" — or null when no safe mechanical fix applies
 */
function getSuggestion(diagnostic, sourceLine, prevSourceLine) {
  const fixes = getCompilerFixes(diagnostic, sourceLine, prevSourceLine);
  return fixes.length > 0 ? fixes[0].replacement : null;
}

// SARIF ingestion — the exact "proposed fixes" channel VSCodium/Roslyn lightbulb
// consumes (result.fixes[]). Any diagnostic with a fix candidate counts, for
// ANY ruleId — no code whitelist. GitHub suggestion blocks replace whole lines,
// so partial-range fixes are expanded to whole-line replacements.

/** SARIF uri -> repo-relative path, repo-root-relative. */
function sarifUriToPath(uri) {
  if (typeof uri !== 'string' || uri === '') return null;
  let p = uri;
  if (p.startsWith('file://')) p = p.slice('file://'.length);
  p = p.replace(/\\/g, '/');
  p = p.replace(/^\/([A-Za-z]:)\//, '$1/'); // Windows drive: /C:/... -> C:/...
  p = p.replace(/^\.\//, '');
  return p === '' ? null : p;
}

function regionOf(artifactChanges) {
  if (!Array.isArray(artifactChanges)) return null;
  for (const ac of artifactChanges) {
    if (ac && ac.enclosedRegion && typeof ac.enclosedRegion === 'object') return ac.enclosedRegion;
    const reps = ac && Array.isArray(ac.replacements) ? ac.replacements : [];
    for (const r of reps) {
      if (r && r.deletedRegion && typeof r.deletedRegion === 'object') return r.deletedRegion;
    }
  }
  return null;
}

function insertedTextOf(artifactChanges) {
  if (!Array.isArray(artifactChanges)) return null;
  for (const ac of artifactChanges) {
    const reps = ac && Array.isArray(ac.replacements) ? ac.replacements : [];
    for (const r of reps) {
      const ic = r && r.insertedContent;
      if (ic && typeof ic.text === 'string') return ic.text;
    }
  }
  return null;
}

/**
 * Parse a SARIF 2.1.0 document into diagnostics carrying `fixes[]`.
 *
 * A result becomes a diagnostic when its region points at a real file.
 * `result.fixes[]` (artifactChanges[].replacements[]: deletedRegion +
 * insertedContent) becomes the candidate list — this is the same candidate set
 * the IDE lightbulb offers, so ANY ruleId counts, not just compiler codes.
 * Deletion-only fixes (a deletedRegion with no insertedContent) count too —
 * they become line-deletion suggestions. Results without fixes still count
 * (0 candidates -> prose hint).
 *
 * @param {string} text SARIF JSON
 * @param {string} [rootDir] workspace root for relativizing paths
 * @returns {{errors: Array, warnings: Array, otherErrors: Array}}
 *   diagnostics shaped like parseBuildLog entries, with optional `fixes` array:
 *   {replacement: string, description: string} per candidate
 */
function parseSarif(text, rootDir) {
  let doc;
  try {
    doc = JSON.parse(text);
  } catch (e) {
    return { errors: [], warnings: [], otherErrors: [], sarifError: e.message };
  }

  const errors = [];
  const warnings = [];
  const otherErrors = [];
  const seen = new Set();

  for (const run of Array.isArray(doc.runs) ? doc.runs : []) {
    const baseUris = {};
    for (const bu of Array.isArray(run.baseUri) ? run.baseUri : []) {
      if (bu && typeof bu === 'object' && typeof bu.uri === 'string') baseUris[bu.id || ''] = bu;
    }
    const artifacts = Array.isArray(run.artifacts) ? run.artifacts : [];
    const rules = Array.isArray(run.tool && run.tool.driver && run.tool.driver.rules) ? run.tool.driver.rules : [];

    for (const result of Array.isArray(run.results) ? run.results : []) {
      if (!result || typeof result !== 'object') continue;
      if (result.kind && result.kind !== 'fail') continue; // pass / notApplicable / intention

      const code = typeof result.ruleId === 'string' ? result.ruleId : 'SARIF';
      const message =
        (result.message && typeof result.message.text === 'string' && result.message.text) ||
        'SARIF diagnostic';
      const level =
        typeof result.level === 'string' ? result.level :
        (() => {
          for (const r of rules) {
            if (r && r.id === code) return (r.defaultConfiguration && r.defaultConfiguration.level) || 'warning';
          }
          return 'warning';
        })();
      if (level === 'none') continue; // informational

      const locs = Array.isArray(result.locations) ? result.locations : [];
      let path = null;
      let line = null;
      for (const loc of locs) {
        const al = loc && loc.physicalLocation && loc.physicalLocation.artifactLocation;
        if (!al) continue;
        let uri = typeof al.uri === 'string' ? al.uri : null;
        if (!uri && typeof al.index === 'number' && al.index >= 0 && al.index < artifacts.length) {
          const aLoc = artifacts[al.index] && artifacts[al.index].location;
          uri = aLoc && typeof aLoc.uri === 'string' ? aLoc.uri : null;
        }
        if (!uri) continue;
        for (let i = 0; i <= baseUris.length; i++) {
          const base = baseUris[al.uriBaseId || ''];
          if (base && typeof base.uri === 'string' && !uri.includes('://')) {
            uri = base.uri.replace(/\/$/, '') + '/' + uri;
          } else break;
        }
        path = sarifUriToPath(uri);
        const region = loc.physicalLocation.region;
        line = region && typeof region.startLine === 'number' ? region.startLine : null;
        if (path) break;
      }

      if (!path || !line) {
        // Build-level result (no file location) — summary bucket.
        if (level === 'error') otherErrors.push({ code, message });
        continue;
      }

      const key = `${level}:${path}:${line}:${code}:${message}`;
      if (seen.has(key)) continue;
      seen.add(key);

      const severity = level === 'error' ? 'error' : 'warning';
      const fixes = [];
      for (const fix of Array.isArray(result.fixes) ? result.fixes : []) {
        if (!fix || typeof fix !== 'object') continue;
        const region = regionOf(fix.artifactChanges);
        const inserted = insertedTextOf(fix.artifactChanges);
        if (!region || typeof region.startLine !== 'number') continue; // no line info
        // `inserted` may be null — a deletion-only fix (a deletedRegion with no
        // insertedContent). That is still a valid proposal: the IDE lightbulb
        // offers "remove this line" too. sarifFixReplacement maps a null
        // insertion to an empty whole-line replacement (a line deletion).
        fixes.push({
          file: sarifUriToPath(fix.artifactChanges && fix.artifactChanges[0] && fix.artifactChanges[0].artifactLocation && fix.artifactChanges[0].artifactLocation.uri),
          region: {
            startLine: region.startLine,
            startColumn: typeof region.startColumn === 'number' ? region.startColumn : 1,
            endLine: typeof region.endLine === 'number' ? region.endLine : region.startLine,
            endColumn: typeof region.endColumn === 'number' ? region.endColumn : null,
          },
          insertedString: inserted,
          description: typeof fix.description === 'string' && fix.description !== '' ? fix.description : `Apply ${code} fix`,
        });
      }

      const entry = { path, line, col: 1, code, message, severity };
      if (fixes.length > 0) entry.fixes = fixes;
      if (severity === 'warning') {
        warnings.push(entry);
      } else {
        // Any file-located error counts — not just C# compiler codes (CS/BC).
        // Analyzer errors (CA####, IDE####, ...) are inline-eligible too.
        errors.push(entry);
      }
    }
  }

  if (rootDir) relativizePaths([...errors, ...warnings], rootDir);
  return { errors, warnings, otherErrors };
}

/**
 * SARIF fix candidate -> whole-line replacement string (or null when the
 * region is not representable as a GitHub whole-line suggestion).
 *
 * SARIF columns are 1-based; endColumn is EXCLUSIVE (the character following
 * the region; null = end of line). GitHub suggestion blocks replace the whole
 * commented line, so partial ranges splice the inserted text into the original
 * line: prefix + inserted + suffix.
 *
 * @returns {string|null} replacement text, or null when not computable
 */
function sarifFixReplacement(fix, diagnostic, sourceLine) {
  if (!fix || !fix.region || typeof sourceLine !== 'string') return null;
  if (fix.file && diagnostic && fix.file !== diagnostic.path) return null; // fix targets another file
  const r = fix.region;
  if (r.startLine !== (diagnostic ? diagnostic.line : r.startLine)) return null;
  if (r.endLine !== r.startLine) return null; // multi-line region — whole-line replace would over-delete

  const len = sourceLine.length;
  const startCol = Math.min(Math.max(r.startColumn ?? 1, 1), len + 1);
  // Whole-line region (default start, end = EOL or beyond the line) -> replace the line.
  if (startCol === 1 && (r.endColumn == null || r.endColumn > len + 1)) {
    return fix.insertedString ?? '';
  }
  // Partial region: keep everything outside the deleted range, splice the insertion in.
  const prefix = sourceLine.slice(0, startCol - 1);
  const suffixStart = r.endColumn == null ? len : Math.min(Math.max(r.endColumn - 1, startCol - 1), len);
  return prefix + (fix.insertedString ?? '') + sourceLine.slice(suffixStart);
}

module.exports = { getCompilerFixes, getSuggestion, parseSarif, sarifFixReplacement, sarifUriToPath, DELETE_LINE };