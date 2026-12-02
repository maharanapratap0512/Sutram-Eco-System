/**
 * SuperiorFilterEnforcer.js
 * ─────────────────────────────────────────────────────────────────────────────
 * Sutram Dynamic ERP — Superior Default Filter & Security Partitioning Engine.
 * 
 * ═════════════════════════════════════════════════════════════════════════════
 * DEVELOPER GUIDELINES & ARCHITECTURE CONTRACT:
 * ═════════════════════════════════════════════════════════════════════════════
 * 1. THE "SUPERIOR FILTER" RULE:
 *    - A Default Filter configured on a table serves as a permanent security
 *      and partitioning envelope (e.g., department separation, branch partition).
 *    - It is evaluated on the SERVER side in sutramEngine BEFORE every read,
 *      search, or query.
 *    - Client queries cannot bypass it: the final query is ALWAYS:
 *      `(SuperiorDefaultFilter) AND (UserDynamicQuery)`.
 * 
 * 2. ADMIN LOCK GOVERNANCE:
 *    - When `locked_by_admin === 1`, only Superadmin/Admin can modify or remove.
 *    - Standard Authors receive the filter as read-only partition context.
 * ─────────────────────────────────────────────────────────────────────────────
 */

'use strict';

const OmniQueryParser = require('./OmniQueryParser');

class SuperiorFilterEnforcer {
  /**
   * Merges Superior Default Filter(s) with user-supplied search AST / criteria.
   *
   * @param {Object} options
   * @param {string} options.tableName - Target table name.
   * @param {Object|Array} [options.defaultFilter] - Single or array of default filter specs.
   * @param {Array} [options.defaultFilters] - Array of active default filter specs.
   * @param {Object} [options.userCriteria] - User's dynamic criteria / search AST.
   * @param {Object} [options.userContext] - { user_id, role, data_scope }
   * @returns {Object} Enforced Criteria AST to be delegated to sutramcore.
   */
  static enforce({ tableName, defaultFilter = null, defaultFilters = null, userCriteria = null, userContext = null } = {}) {
    const clauses = [];

    // 1. Enforce Per-Table Row Ownership Scope if configured
    if (userContext && userContext.data_scope === 'own' && userContext.user_id && userContext.role !== 'admin' && userContext.role !== 'superadmin') {
      clauses.push({
        type: 'ownership_filter',
        column: 'user_id',
        operator: '=',
        value: userContext.user_id
      });
    }

    // 2. Enforce Admin-Configured Superior Default Filter(s)
    const activeDefaults = [];
    if (Array.isArray(defaultFilters)) {
      activeDefaults.push(...defaultFilters);
    } else if (Array.isArray(defaultFilter)) {
      activeDefaults.push(...defaultFilter);
    } else if (defaultFilter && typeof defaultFilter === 'object') {
      activeDefaults.push(defaultFilter);
    }

    for (const df of activeDefaults) {
      if (!df || df.enabled === false || df.isActive === false || df.is_active === 0 || df.is_default === 0) continue;

      let filterAst = df.filterAst && !Array.isArray(df.filterAst) ? df.filterAst : null;
      const expr = df.filter_expr || df.filterExpr || '';
      if (!filterAst && expr && typeof expr === 'string' && expr.trim()) {
        filterAst = OmniQueryParser.parse(expr.trim());
      }

      const rules = Array.isArray(df.rules)
        ? df.rules
        : (Array.isArray(df.filterAst) ? df.filterAst : []);

      if ((filterAst && !filterAst.isEmpty) || rules.length > 0) {
        clauses.push({
          type: 'superior_default_filter',
          name: df.name || df.filterName || df.filter_name || 'Default Partition',
          locked_by_admin: !!(df.locked_by_admin || df.lockedByAdmin),
          filterAst,
          rules
        });
      }
    }

    // 3. Attach User's Dynamic Query
    if (userCriteria && !userCriteria.isEmpty) {
      clauses.push({
        type: 'user_search_criteria',
        criteria: userCriteria
      });
    }

    return {
      tableName,
      enforced: clauses.length > 0,
      clauses,
      isEmpty: clauses.length === 0
    };
  }

  /**
   * Validates if a user has authority to alter or delete a table's default filter.
   * 
   * @param {Object} filter - The filter record from sys_table_filters
   * @param {Object} user - The active user requesting modification
   * @returns {{ allowed: boolean; reason?: string }}
   */
  static validateModificationRights(filter, user) {
    if (!filter) return { allowed: true };
    const isAdmin = user && (user.role === 'admin' || user.role === 'superadmin');

    if (filter.locked_by_admin && !isAdmin) {
      return {
        allowed: false,
        reason: 'यह फ़िल्टर एडमिन द्वारा लॉक है और केवल एडमिन द्वारा बदला जा सकता है (Locked by Admin).'
      };
    }

    return { allowed: true };
  }
}

module.exports = SuperiorFilterEnforcer;
