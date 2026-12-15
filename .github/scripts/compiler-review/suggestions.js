// SPDX-License-Identifier: AGPL-3.0-or-later

'use strict';

// Compat wrapper: getSuggestion for tests and local-run.js.
// The actual engine is in fixes.js (getCompilerFixes).
const { getSuggestion, DELETE_LINE } = require('./fixes');

module.exports = { getSuggestion, DELETE_LINE };