/**
 * OmniQueryParser.js
 * ─────────────────────────────────────────────────────────────────────────────
 * Sutram Dynamic ERP — Universal Rich Search Query Grammar & AST Parser.
 * 
 * ═════════════════════════════════════════════════════════════════════════════
 * DEVELOPER GUIDELINES & ARCHITECTURE CONTRACT:
 * ═════════════════════════════════════════════════════════════════════════════
 * 1. PURE ENGINE LAYER (Rule 11):
 *    - This class has ZERO database driver dependencies (no SQLite/MySQL code).
 *    - It operates strictly on text strings and outputs a normalized AST.
 * 
 * 2. RICH GRAMMAR SPECIFICATION:
 *    - Directive Prefix '@':
 *      Targets one or more candidate columns: e.g. `@city,state` or `@phone`.
 *    - Multiple Values:
 *      Comma-separated values after '@col': e.g. `@city Mumbai, Delhi, "New York"`.
 *    - Exact Phrase Matching:
 *      Double-quoted strings: `"New Delhi"`, `"Cash on Delivery"`.
 *    - Negation:
 *      Exclamation mark prefix: `!cancelled`, `!"out of stock"`.
 *    - Numeric Comparison & Ranges:
 *      `>1000`, `<50`, `>=100`, `<=500`, `1000..5000`.
 *    - Compound Directives:
 *      Multiple '@' clauses in single query:
 *      `@city,state Mumbai, Delhi @status active, pending "urgent invoice"`
 *    - Global Search Terms:
 *      Any tokens or quoted phrases not bound to an '@' directive search across
 *      all candidate columns in all tables.
 * ─────────────────────────────────────────────────────────────────────────────
 */

'use strict';

class OmniQueryParser {
  /**
   * Parses raw user search string into a normalized Search AST (Abstract Syntax Tree).
   * 
   * @param {string} rawQuery - The raw input query entered by user.
   * @returns {Object} Normalized AST
   */
  static parse(rawQuery) {
    if (!rawQuery || typeof rawQuery !== 'string' || !rawQuery.trim()) {
      return {
        rawQuery: '',
        columnFilters: [],
        globalTerms: [],
        isEmpty: true
      };
    }

    const trimmed = rawQuery.trim();
    const tokens = this._tokenize(trimmed);

    const columnFilters = [];
    const globalTerms = [];

    let currentDirective = null;

    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];

      if (token.type === 'DIRECTIVE') {
        if (currentDirective && currentDirective.values.length > 0) {
          columnFilters.push(currentDirective);
        }
        currentDirective = {
          columns: token.columns,
          values: []
        };
      } else {
        const parsedVal = this._parseValueToken(token.value);
        if (currentDirective) {
          currentDirective.values.push(parsedVal);
        } else {
          globalTerms.push(parsedVal);
        }
      }
    }

    if (currentDirective && currentDirective.values.length > 0) {
      columnFilters.push(currentDirective);
    }

    return {
      rawQuery: trimmed,
      columnFilters,
      globalTerms,
      isEmpty: columnFilters.length === 0 && globalTerms.length === 0
    };
  }

  /**
   * Tokenizes query stream while respecting quoted exact phrases and commas.
   * @private
   */
  static _tokenize(query) {
    const tokens = [];
    const len = query.length;
    let i = 0;

    while (i < len) {
      // Skip whitespace
      while (i < len && /\s/.test(query[i])) i++;
      if (i >= len) break;

      // Case 1: Column Directive starting with '@'
      if (query[i] === '@') {
        i++; // skip '@'
        let colStr = '';
        while (i < len && !/\s/.test(query[i])) {
          colStr += query[i];
          i++;
        }
        const cols = colStr.split(',')
          .map(c => c.trim().toLowerCase())
          .filter(Boolean);

        if (cols.length > 0) {
          tokens.push({ type: 'DIRECTIVE', columns: cols });
        }
        continue;
      }

      // Case 2: Quoted exact phrase (e.g. "New Delhi" or !"Out of Stock")
      let isNegated = false;
      if (query[i] === '!' && query[i + 1] === '"') {
        isNegated = true;
        i++; // skip '!'
      }

      if (query[i] === '"') {
        i++; // skip opening quote
        let phrase = '';
        while (i < len && query[i] !== '"') {
          if (query[i] === '\\' && i + 1 < len) {
            i++;
            phrase += query[i];
          } else {
            phrase += query[i];
          }
          i++;
        }
        if (i < len && query[i] === '"') i++; // skip closing quote

        // Check for trailing comma separator
        while (i < len && /\s/.test(query[i])) i++;
        if (i < len && query[i] === ',') i++;

        tokens.push({
          type: 'VALUE',
          value: (isNegated ? '!' : '') + `"${phrase}"`
        });
        continue;
      }

      // Case 3: Comma-separated or whitespace-separated standard token
      let rawVal = '';
      while (i < len && !/\s/.test(query[i]) && query[i] !== '@') {
        if (query[i] === ',') {
          // Token boundary with comma
          i++;
          break;
        }
        rawVal += query[i];
        i++;
      }

      rawVal = rawVal.trim();
      if (rawVal) {
        tokens.push({
          type: 'VALUE',
          value: rawVal
        });
      }
    }

    return tokens;
  }

  /**
   * Categorizes a single value token into exact_phrase, numeric_range, comparison, or standard token.
   * @private
   */
  static _parseValueToken(val) {
    let negated = false;
    let clean = val.trim();

    if (clean.startsWith('!')) {
      negated = true;
      clean = clean.slice(1).trim();
    }

    // Exact phrase in quotes: "Mumbai Central"
    if (clean.startsWith('"') && clean.endsWith('"') && clean.length >= 2) {
      return {
        type: 'exact_phrase',
        value: clean.slice(1, -1),
        negated
      };
    }

    // Numeric Range: 100..500
    const rangeMatch = clean.match(/^(-?\d+(?:\.\d+)?)\.\.(-?\d+(?:\.\d+)?)$/);
    if (rangeMatch) {
      return {
        type: 'numeric_range',
        min: parseFloat(rangeMatch[1]),
        max: parseFloat(rangeMatch[2]),
        negated
      };
    }

    // Comparison Operators: >=100, <=50, >10, <5, =20
    const opMatch = clean.match(/^([><]=?|=)(-?\d+(?:\.\d+)?)$/);
    if (opMatch) {
      return {
        type: 'numeric_comparison',
        operator: opMatch[1],
        value: parseFloat(opMatch[2]),
        negated
      };
    }

    // Standard text / fuzzy match token
    return {
      type: 'token',
      value: clean,
      negated
    };
  }
}

module.exports = OmniQueryParser;
