// SPDX-License-Identifier: AGPL-3.0-or-later

'use strict';

// `dotnet build` never prints Roslyn's "suggested fixes" (those are IDE-only),
// so we map the most common diagnostic codes to a short, generic fix hint.
// Codes without an entry simply get no hint — never guess at a fix.

const FIX_HINTS = {
  CS0168: 'The variable is declared but never used — remove it or use it.',
  CS0219: 'The variable is assigned but never used — remove the assignment or use the value.',
  CS0414: 'The field is assigned but never used — remove it or use it.',
  CS0169: 'The field is never used — remove it or use it.',
  CS0105: 'This using directive duplicates an earlier one — remove this line.',
  CS0649: 'The field is never assigned — initialize it in the constructor or at declaration.',
  CS0162: 'Unreachable code — remove the statements after the unconditional return/break/throw.',
  CS1998: 'This async method has no await — remove `async` or await something meaningful.',
  CS0618: 'The member is obsolete — switch to the replacement named in the message.',
  CS0108: 'This member hides an inherited one — add `new` or rename it.',
  CS0114: 'This member hides an inherited one — add `override` or implement the base member.',
  CS8618: 'Non-nullable member is uninitialized — initialize it or declare it nullable (`?`).',
  CS8600: 'Possible null converted to a non-nullable type — check for null first.',
  CS8602: 'Possible null dereference — add a null check or use `?.`.',
  CS8603: 'Possible null return from a non-nullable method — return a real value or make the return type nullable.',
  CS8604: 'Possible null argument — add a null check before the call.',
};

/**
 * @param {string} code diagnostic code, e.g. "CS0168"
 * @returns {string|null} short fix hint, or null when unknown
 */
function getFixHint(code) {
  return FIX_HINTS[code] || null;
}

module.exports = { FIX_HINTS, getFixHint };