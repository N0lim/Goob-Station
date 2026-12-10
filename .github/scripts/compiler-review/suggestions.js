// SPDX-License-Identifier: AGPL-3.0-or-later

'use strict';

// One-click GitHub "suggestion" blocks for the compiler diagnostics whose fix
// is unambiguous: the "declared/assigned but never used" family.
//
// GitHub renders a ```suggestion fence inside a PR review comment as a diff
// with an "Apply suggestion" button; an EMPTY block deletes the commented
// line. The compiler never ships fix text in its build output (Roslyn fixes
// are IDE-only), so the replacement is generated here — but only when the
// source line passes strict shape checks, because a wrong one-click fix is
// worse than prose:
//
//   * the code must be CS0168/CS0169/CS0414 (declaration unused), CS0219
//     (value assigned but never read — reassignment or declaration with an
//     unused initializer) or CS0105 (duplicate using directive) — removing
//     the line IS the fix in every case;
//   * the line must be a single simple declaration/assignment statement:
//     no braces, no calls/casts in the initializer or RHS (side effects),
//     no multi-declaration commas (`int x = 1, y = 2;`), the name occurs
//     exactly once, and no attribute directly above the line (deleting it
//     would orphan the attribute, e.g. [DataField] on a field). For CS0105
//     the line must be a single using directive (plain, static or alias);
//   * anything else falls back to the prose [!TIP] hint from hints.js.

const DELETE_LINE = ''; // an empty suggestion block == "delete this line"

const DECLARATION_CODES = new Set(['CS0168', 'CS0169', 'CS0414']);
const ASSIGNMENT_CODES = new Set(['CS0219']);

// Codes where deleting the flagged line is always the fix: the namespace stays
// imported by the earlier directive, so the duplicate is pure noise.
const USING_CODES = new Set(['CS0105']);

const MODIFIERS = 'public|private|protected|internal|static|readonly|const|new|override|virtual|volatile|unsafe|extern|partial|sealed|async';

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

/** A single using directive on one line: `using X.Y;`, `using static X.Y;`,
 *  or an alias `using A = X.Y;`. Trailing comments / extra text fail the shape. */
function isUsingDirective(line) {
  return /^\s*using\s+(?:static\s+)?[\w.]+(?:\s*=\s*[\w.]+)?;\s*$/.test(line);
}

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

/**
 * @param {{code: string, message: string}} diagnostic parsed compiler diagnostic
 * @param {string|null} sourceLine the file line the diagnostic points at
 * @param {string|null} prevSourceLine the line above it (attribute guard)
 * @returns {string|null} replacement text — empty string means "delete the
 *   line" — or null when no safe mechanical fix applies
 */
function getSuggestion(diagnostic, sourceLine, prevSourceLine) {
  if (typeof sourceLine !== 'string') return null;

  const { code, message } = diagnostic;

  // CS0105: duplicate using directive. The earlier directive still imports the
  // namespace, so deleting the flagged line is always safe. No name matching
  // needed — the diagnostic points at this exact line, and usings never carry
  // attributes, so the attribute guard below does not apply.
  if (USING_CODES.has(code)) {
    return isUsingDirective(sourceLine) ? DELETE_LINE : null;
  }

  const isDecl = DECLARATION_CODES.has(code);
  const isAssign = ASSIGNMENT_CODES.has(code);
  if (!isDecl && !isAssign) return null;

  const name = extractName(message);
  if (!name) return null;

  // An attribute on its OWN line directly above the declaration (e.g.
  // [DataField("speed")]) would be orphaned by deleting the line — prose
  // hint only. When the attribute shares the line (the common
  // `[Dependency] private readonly IFoo _foo = default!;` shape), deleting
  // removes attribute and field together — nothing is orphaned.
  if (prevSourceLine && /^\s*\[/.test(prevSourceLine) && !/^\s*\[/.test(sourceLine)) return null;

  let ok;
  if (isDecl) {
    ok = isSimpleDeclaration(name, sourceLine);
  } else {
    // CS0219 fires for both a reassignment (`x = 1;`) and a declaration
    // whose initializer is never read (`var x = 1;` / `int x = 1;`) — in
    // both cases deleting the line is the fix, so accept either shape.
    ok = isSimpleAssignment(name, sourceLine)
      || isSimpleDeclaration(name, sourceLine);
  }
  return ok ? DELETE_LINE : null;
}

module.exports = { getSuggestion, DELETE_LINE };