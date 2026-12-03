/**
 * FilterManager.js
 * ─────────────────────────────────────────────────────────────────────────────
 * SutramEngine — The Single Unified Search & Filter Brain.
 *
 * Architectural Contract (Rule 1, Rule 11, Rule 12):
 * 1. SINGLE BRAIN: All search, filtering, column distinct lookups, multi-table
 *    Omni-Search, and Superior Default Filter enforcement pass through this
 *    class inside sutramEngine.
 * 2. ZERO RAW SQL: Never prepares/executes raw SQL or inspects DB dialects.
 *    Delegates table persistence and query compilation strictly to sutramcore
 *    (BaseTable / MySQLBaseTable) via uniform polymorphic contracts.
 * 3. MANDATORY SECURITY PARTITIONING: Superior Default Filters (`sys_table_filters`)
 *    and ownership scope are automatically enforced on every search & read path.
 * ─────────────────────────────────────────────────────────────────────────────
 */

'use strict';

const OmniQueryParser = require('./OmniQueryParser');
const SuperiorFilterEnforcer = require('./SuperiorFilterEnforcer');
const AuthManager = require('../AuthManager');

class FilterManager {
  constructor(engine) {
    if (!engine) throw new Error('[FilterManager] requires Engine instance');
    this.engine = engine;
  }

  /**
   * Resolves the ORM table handle for `sys_table_filters` if registered in schema.
   * @private
   */
  _getFiltersTable() {
    if (!this.engine || !this.engine._schema || !this.engine._schema['sys_table_filters']) {
      return null;
    }
    try {
      return this.engine.table('sys_table_filters');
    } catch {
      return null;
    }
  }

  /**
   * Lists candidate user tables (excluding internal system/metadata tables).
   * @private
   */
  _getCandidateUserTables() {
    const schema = this.engine?._schema || {};
    return Object.keys(schema).filter(t => {
      const lower = String(t).toLowerCase();
      return !lower.startsWith('sys_') &&
             !lower.startsWith('xls_') &&
             !lower.startsWith('sqlite_') &&
             !lower.startsWith('information_schema');
    });
  }

  _formatDisplayName(name) {
    if (!name) return '';
    return String(name)
      .replace(/_/g, ' ')
      .replace(/\b\w/g, c => c.toUpperCase());
  }

  _normalizeFilterRow(r) {
    if (!r) return null;
    let parsedAst = [];
    if (r.filter_ast) {
      try {
        parsedAst = typeof r.filter_ast === 'string' ? JSON.parse(r.filter_ast || '[]') : r.filter_ast;
      } catch {
        parsedAst = [];
      }
    }

    const expr = r.filter_expr || (typeof parsedAst === 'object' && !Array.isArray(parsedAst) ? parsedAst.rawQuery : '') || '';
    const isActiveNum = (r.is_active === 0 || r.is_active === false) ? 0 : 1;
    const lockedNum = (r.locked_by_admin === 1 || r.locked_by_admin === true) ? 1 : 0;

    return {
      id: r.id ?? r._id,
      table_name: r.table_name,
      filter_name: r.filter_name,
      filter_expr: expr,
      is_default: isActiveNum,
      is_active: isActiveNum,
      locked_by_admin: lockedNum,
      created_by: r.created_by || 'admin',
      created_at: r.created_at,
      updated_at: r.updated_at,
      // CamelCase contract aliases
      tableName: r.table_name,
      filterName: r.filter_name,
      filterExpr: expr,
      filterAst: parsedAst,
      rules: Array.isArray(parsedAst) ? parsedAst : [],
      isActive: Boolean(isActiveNum),
      lockedByAdmin: Boolean(lockedNum),
      createdBy: r.created_by || 'admin',
      createdAt: r.created_at
    };
  }

  // ─────────────────────────────────────────────────────────────────────────
  // 1. SUPERIOR DEFAULT FILTERS (sys_table_filters) MANAGEMENT VIA CORE ORM
  // ─────────────────────────────────────────────────────────────────────────

  async getTableFilters(tableName) {
    if (!tableName) return [];
    const tbl = this._getFiltersTable();
    if (!tbl) return [];

    const rows = await Promise.resolve(
      tbl.getAll({ table_name: tableName }, { full: false, orderBy: 'id DESC' })
    );
    return (rows || []).map(r => this._normalizeFilterRow(r)).filter(Boolean);
  }

  async getActiveDefaultFiltersMap(tableNames = null) {
    const map = {};
    const tbl = this._getFiltersTable();
    if (!tbl) return map;

    try {
      const targetSet = Array.isArray(tableNames) && tableNames.length > 0 ? new Set(tableNames) : null;
      const where = (targetSet && targetSet.size === 1)
        ? { table_name: tableNames[0], is_active: 1 }
        : { is_active: 1 };

      const rows = await Promise.resolve(tbl.getAll(where, { full: false, orderBy: 'id ASC' }));
      for (const row of (rows || [])) {
        if (!row.table_name) continue;
        if (targetSet && !targetSet.has(row.table_name)) continue;

        const norm = this._normalizeFilterRow(row);
        if (!norm) continue;

        if (!map[row.table_name]) map[row.table_name] = [];
        map[row.table_name].push({
          id: norm.id,
          name: norm.filter_name,
          filter_name: norm.filter_name,
          filter_expr: norm.filter_expr,
          locked_by_admin: norm.locked_by_admin,
          is_active: norm.is_active,
          filterAst: (norm.filterAst && !Array.isArray(norm.filterAst)) ? norm.filterAst : null,
          rules: norm.rules || []
        });
      }
    } catch (err) {
      console.warn('[FilterManager] Could not load active default filters:', err.message);
    }
    return map;
  }

  async saveTableFilter(tableName, filterData = {}, user = null) {
    const tbl = this._getFiltersTable();
    if (!tbl) {
      throw new Error('[FilterManager] sys_table_filters is not registered in schema');
    }

    const isAdmin = user && (user.role === 'admin' || user.role === 'superadmin');
    const now = new Date().toISOString();

    const filterName = String(filterData.filter_name || filterData.filterName || '').trim();
    const filterExpr = String(filterData.filter_expr || filterData.filterExpr || '').trim();
    if (!filterName) throw new Error('Filter name is required');

    // Parse OmniQuery expression if provided alongside or instead of structured AST
    let rawAst = filterData.filterAst || filterData.filter_ast || filterData.rules || null;
    if (!rawAst && filterExpr) {
      rawAst = OmniQueryParser.parse(filterExpr);
    }
    const astStr = typeof rawAst === 'string' ? rawAst : JSON.stringify(rawAst || []);

    const activeFlag = (
      filterData.isActive === false ||
      filterData.is_active === 0 ||
      filterData.is_active === false ||
      filterData.is_default === 0 ||
      filterData.is_default === false
    ) ? 0 : 1;

    const requestedLock = Boolean(filterData.locked_by_admin ?? filterData.lockedByAdmin);
    const existingId = filterData.id ?? filterData._id;

    if (existingId) {
      const existing = await Promise.resolve(tbl.getOne({ id: existingId }, { full: false }));
      const check = SuperiorFilterEnforcer.validateModificationRights(existing, user);
      if (!check.allowed) throw new Error(check.reason);

      const lockedVal = isAdmin
        ? (requestedLock ? 1 : 0)
        : (existing?.locked_by_admin ? 1 : 0);

      await Promise.resolve(
        tbl.update(
          {
            filter_name: filterName,
            filter_ast: astStr,
            filter_expr: filterExpr,
            is_active: activeFlag,
            locked_by_admin: lockedVal,
            updated_at: now
          },
          { id: existingId },
          false
        )
      );
      return { id: existingId, success: true };
    } else {
      const lockedVal = (isAdmin && requestedLock) ? 1 : 0;
      const author = filterData.created_by || user?.username || 'admin';

      const newId = await Promise.resolve(
        tbl.insert(
          {
            table_name: tableName || filterData.table_name,
            filter_name: filterName,
            filter_ast: astStr,
            filter_expr: filterExpr,
            is_active: activeFlag,
            locked_by_admin: lockedVal,
            created_by: author,
            created_at: now,
            updated_at: now
          },
          false
        )
      );
      return { id: newId, success: true };
    }
  }

  async deleteTableFilter(filterId, user = null) {
    const tbl = this._getFiltersTable();
    if (!tbl) return { success: true };

    const existing = await Promise.resolve(tbl.getOne({ id: filterId }, { full: false }));
    if (!existing) return { success: true };

    const check = SuperiorFilterEnforcer.validateModificationRights(existing, user);
    if (!check.allowed) throw new Error(check.reason);

    await Promise.resolve(tbl.delete({ id: filterId }));
    return { success: true };
  }

  // ─────────────────────────────────────────────────────────────────────────
  // 2. SANITIZATION & NORMALIZATION HELPERS (Zero SQL)
  // ─────────────────────────────────────────────────────────────────────────

  _sanitizeWhere(where, tbl) {
    if (!where) return {};
    if (typeof where === 'string') return where;
    if (typeof where !== 'object') return {};

    const clean = {};
    for (const [col, val] of Object.entries(where)) {
      if (col === '__sql' && typeof val === 'string') {
        clean.__sql = val;
        continue;
      }
      if (col === '__params' && Array.isArray(val)) {
        clean.__params = val;
        continue;
      }
      if (col === '__clauses' && Array.isArray(val)) {
        clean.__clauses = val;
        continue;
      }
      if (col === '__and' && Array.isArray(val)) {
        clean.__and = val.map(child => this._sanitizeWhere(child, tbl));
        continue;
      }
      if (val === undefined || val === '') continue;
      if (tbl?.columns?.[col]) {
        clean[col] = val;
      } else if ((col === '_id' || col === 'id') && tbl?.pkName) {
        clean[tbl.pkName] = val;
      }
    }
    return clean;
  }

  /**
   * Composes caller/client `where` + table-level `handlers.select` SQL pushdown
   * (`where`, parameterized `sql`/`clauses`, and `defaultFilters`) via logical `AND`
   * so user filters narrow results further without overriding security scope.
   * @private
   */
  async _applySelectPushdown(tableName, tbl, cleanWhere, defaultFilters = [], { req = null, action = 'view', query = '', column = null, skipHandlers = false } = {}) {
    if (skipHandlers || typeof this.engine?.resolveTableSelectScope !== 'function') {
      return { mergedWhere: cleanWhere, defaultFilters };
    }

    const scope = await this.engine.resolveTableSelectScope(tableName, {
      req,
      action,
      query,
      column,
      where: cleanWhere
    });
    if (!scope) {
      return { mergedWhere: cleanWhere, defaultFilters };
    }

    const layers = [];
    const hasCleanKeys = typeof cleanWhere === 'string'
      ? Boolean(cleanWhere.trim())
      : (cleanWhere && typeof cleanWhere === 'object' && Object.keys(cleanWhere).length > 0);
    if (hasCleanKeys) layers.push(cleanWhere);

    if (scope.where) {
      const sanitizedScopeWhere = this._sanitizeWhere(scope.where, tbl);
      if (sanitizedScopeWhere && Object.keys(sanitizedScopeWhere).length > 0) {
        layers.push(sanitizedScopeWhere);
      }
    }

    if (Array.isArray(scope.clauses) && scope.clauses.length > 0) {
      layers.push({ __clauses: scope.clauses });
    }

    let mergedWhere = cleanWhere;
    if (layers.length === 1) {
      mergedWhere = layers[0];
    } else if (layers.length > 1) {
      mergedWhere = { __and: layers };
    }

    const mergedDefaults = (Array.isArray(scope.defaultFilters) && scope.defaultFilters.length > 0)
      ? [...defaultFilters, ...scope.defaultFilters]
      : defaultFilters;

    return { mergedWhere, defaultFilters: mergedDefaults };
  }

  _sanitizeOrderBy(orderBy, tbl) {
    if (!orderBy || !tbl?.columns) return null;
    const match = String(orderBy).trim().match(/^[`"']?([a-zA-Z0-9_]+)[`"']?(?:\s+(ASC|DESC))?$/i);
    if (!match) return null;

    const colName = match[1];
    const dir = (match[2] || 'ASC').toUpperCase() === 'DESC' ? 'DESC' : 'ASC';

    if (tbl.columns[colName]) {
      return `${this.engine.core.quoteId(colName)} ${dir}`;
    }
    if (tbl.columns[`${colName}_id`]) {
      return `${this.engine.core.quoteId(`${colName}_id`)} ${dir}`;
    }
    return null;
  }

  _tableHasColOrFk(table, colName) {
    const cols = table?.columns || {};
    const lower = String(colName || '').toLowerCase();
    const keys = Object.keys(cols).map(c => c.toLowerCase());
    if (keys.includes(lower) || keys.includes(`${lower}_id`)) return true;

    for (const c of Object.keys(cols)) {
      const def = cols[c];
      if (def?.as && def.as.toLowerCase() === lower) return true;
      if (def?.ref) {
        const [refTbl] = def.ref.split('.');
        if (refTbl.toLowerCase() === lower) return true;
      }
    }
    return false;
  }

  // ─────────────────────────────────────────────────────────────────────────
  // 3. UNIFIED SINGLE-TABLE SEARCH & FILTER EXECUTION
  // ─────────────────────────────────────────────────────────────────────────

  async searchTable(
    tableName,
    query = '',
    {
      where = {},
      limit = 100,
      offset = 0,
      full = true,
      orderBy = null,
      userContext = null,
      requireCriteria = false,
      defaultFiltersOverride = null,
      req = null,
      skipHandlers = false
    } = {}
  ) {
    const tbl = this.engine.table(tableName);
    const parsedAST = OmniQueryParser.parse(String(query || '').trim());

    const baseDefaultFilters = Array.isArray(defaultFiltersOverride)
      ? defaultFiltersOverride
      : ((await this.getActiveDefaultFiltersMap([tableName]))[tableName] || []);

    const cleanWhere = this._sanitizeWhere(where, tbl);
    const { mergedWhere, defaultFilters } = await this._applySelectPushdown(
      tableName,
      tbl,
      cleanWhere,
      baseDefaultFilters,
      { req, action: 'view', query, skipHandlers }
    );

    const enforcedSpec = SuperiorFilterEnforcer.enforce({
      tableName,
      defaultFilters,
      userCriteria: parsedAST,
      userContext
    });

    const safeOrderBy = this._sanitizeOrderBy(orderBy, tbl);

    return await tbl.search(enforcedSpec, {
      where: mergedWhere,
      orderBy: safeOrderBy,
      limit,
      offset,
      full,
      requireCriteria
    });
  }

  // ─────────────────────────────────────────────────────────────────────────
  // 4. UNIFIED MULTI-TABLE OMNI-SEARCH (Spotlight Ctrl+K)
  // ─────────────────────────────────────────────────────────────────────────

  async searchOmni({ query = '', userContext = null, partitionResolver = null, req = null, skipHandlers = false, limitPerTable = 15, offsetPerTable = 0, full = false } = {}) {
    const parsedAST = OmniQueryParser.parse(String(query || '').trim());

    if (parsedAST.isEmpty) {
      return {
        success: true,
        query: '',
        totalTablesMatched: 0,
        totalRecordsMatched: 0,
        results: []
      };
    }

    const candidateTableNames = this._getCandidateUserTables();
    const tableFiltersMap = await this.getActiveDefaultFiltersMap(candidateTableNames);

    const searchPromises = candidateTableNames.map(async (tableName) => {
      try {
        const table = this.engine.table(tableName);
        if (!table || typeof table.search !== 'function') return null;

        // Skip tables with zero matching directive columns when there are no global terms
        if (parsedAST.columnFilters && parsedAST.columnFilters.length > 0) {
          const hasAnyDirectiveCol = parsedAST.columnFilters.some(directive =>
            (directive.columns || []).some(c => this._tableHasColOrFk(table, c))
          );
          if (!hasAnyDirectiveCol && (!parsedAST.globalTerms || parsedAST.globalTerms.length === 0)) {
            return null;
          }
        }

        const baseDefaultFilters = tableFiltersMap[tableName] || [];
        const rawPartWhere = typeof partitionResolver === 'function' ? await partitionResolver(tableName) : null;
        const cleanPartWhere = rawPartWhere ? this._sanitizeWhere(rawPartWhere, table) : {};

        const { mergedWhere, defaultFilters } = await this._applySelectPushdown(
          tableName,
          table,
          cleanPartWhere,
          baseDefaultFilters,
          { req, action: 'omni', query, skipHandlers }
        );

        const enforcedSpec = SuperiorFilterEnforcer.enforce({
          tableName,
          defaultFilters,
          userCriteria: parsedAST,
          userContext
        });

        const result = await table.search(enforcedSpec, {
          where: mergedWhere,
          limit: limitPerTable,
          offset: offsetPerTable,
          full,
          requireCriteria: true
        });

        const maskRows = (rows) => (
          this.engine.auth
            ? this.engine.auth.maskRows(tableName, rows || [], new Set())
            : (rows || [])
        );

        if (result && result.totalMatches > 0) {
          return {
            tableName,
            displayName: this._formatDisplayName(tableName),
            pkName: result.pkName || table.pkName || '_id',
            totalMatches: result.totalMatches,
            matchedColumns: result.matchedColumns || [],
            rows: maskRows(result.rows)
          };
        }

        // Table-name match fallback (still enforcing Superior Default Filters + Ownership!)
        const tableNameLower = tableName.toLowerCase();
        const dispNameLower = this._formatDisplayName(tableName).toLowerCase();
        const matchesTableName = (parsedAST.globalTerms || []).some(gt => {
          const v = String(gt.value || '').toLowerCase().trim();
          return v.length >= 2 && (tableNameLower.includes(v) || dispNameLower.includes(v));
        });

        if (matchesTableName) {
          const baseEnforced = SuperiorFilterEnforcer.enforce({
            tableName,
            defaultFilters,
            userCriteria: null,
            userContext
          });
          const fallbackRes = await table.search(baseEnforced, {
            where: mergedWhere,
            limit: limitPerTable,
            offset: offsetPerTable,
            full,
            requireCriteria: false
          });
          if (fallbackRes && fallbackRes.rows && fallbackRes.rows.length > 0) {
            return {
              tableName,
              displayName: this._formatDisplayName(tableName),
              pkName: table.pkName || '_id',
              totalMatches: fallbackRes.totalMatches || fallbackRes.rows.length,
              matchedColumns: ['[Table Match]'],
              rows: maskRows(fallbackRes.rows)
            };
          }
        }

        return null;
      } catch (tableErr) {
        console.warn(`[FilterManager] Error searching table "${tableName}":`, tableErr.message);
        return null;
      }
    });

    const settled = await Promise.all(searchPromises);
    const activeResults = settled.filter(Boolean);
    activeResults.sort((a, b) => b.totalMatches - a.totalMatches);

    const totalRecords = activeResults.reduce((acc, r) => acc + (r.totalMatches || 0), 0);

    return {
      success: true,
      query: parsedAST.rawQuery,
      ast: parsedAST,
      totalTablesMatched: activeResults.length,
      totalRecordsMatched: totalRecords,
      results: activeResults
    };
  }

  // ─────────────────────────────────────────────────────────────────────────
  // 5. UNIFIED DISTINCT VALUES & SEARCHABLE COLUMNS DISCOVERY
  // ─────────────────────────────────────────────────────────────────────────

  async getDistinctValues(tableName, column, { where = {}, userContext = null, limit = null, orderBy = null, req = null, skipHandlers = false } = {}) {
    const tbl = this.engine.table(tableName);
    const baseDefaultFilters = (await this.getActiveDefaultFiltersMap([tableName]))[tableName] || [];
    const cleanWhere = this._sanitizeWhere(where, tbl);
    const { mergedWhere, defaultFilters } = await this._applySelectPushdown(
      tableName,
      tbl,
      cleanWhere,
      baseDefaultFilters,
      { req, action: 'distinct', column, skipHandlers }
    );
    const enforcedSpec = SuperiorFilterEnforcer.enforce({
      tableName,
      defaultFilters,
      userCriteria: null,
      userContext
    });
    return await tbl.distinct(column, mergedWhere, { enforcedSpec, limit, orderBy });
  }

  async getSearchableColumns(excelConfigs = null) {
    const candidateTableNames = this._getCandidateUserTables();
    const columnsList = [];
    const seen = new Set();

    for (const tableName of candidateTableNames) {
      try {
        const table = this.engine.table(tableName);
        if (!table || !table.columns) continue;

        const tableConfig = excelConfigs?.[tableName] || null;
        const headers = tableConfig?.headers || [];

        for (const [colName, colDef] of Object.entries(table.columns)) {
          if (colName.startsWith('_') || colDef?.hidden) continue;
          if (AuthManager.isSensitiveColumn(colName, colDef)) continue;

          const key = `${tableName}.${colName}`.toLowerCase();
          if (seen.has(key)) continue;
          seen.add(key);

          const foundHeader = headers.find(h => h.name === colName || h.col_name === colName);
          const label = foundHeader?.header || foundHeader?.display_name || colDef?.label || this._formatDisplayName(colName);

          columnsList.push({
            column: colName,
            label,
            table: tableName,
            table_label: this._formatDisplayName(tableName),
            type: (colDef?.type || 'string').toLowerCase()
          });
        }
      } catch {
        // skip invalid table
      }
    }

    return columnsList;
  }

  /**
   * Dynamically introspects active schema to discover every table & FK column
   * referencing `targetTableName` (100% database-agnostic, zero hardcoding).
   */
  getReferencingTables(targetTableName, excelConfigs = null) {
    if (!targetTableName) return [];
    const targetLower = String(targetTableName).toLowerCase().trim();
    const candidateTableNames = this._getCandidateUserTables();
    const rawRefs = [];

    for (const tblName of candidateTableNames) {
      const tblMeta = this.engine?._schema?.[tblName];
      const cols = tblMeta?.columns || {};
      const tableConfig = excelConfigs?.[tblName] || null;
      const headers = tableConfig?.headers || [];
      const displayName = tableConfig?.display_name || this._formatDisplayName(tblName);

      for (const [colName, colDef] of Object.entries(cols)) {
        if (!colDef?.ref || typeof colDef.ref !== 'string') continue;
        const [refTbl, refCol] = colDef.ref.split('.');
        if (!refTbl || refTbl.toLowerCase().trim() !== targetLower) continue;

        const hdr = headers.find(h => h.col_name === colName || h.name === colName);
        const fkName = hdr?.name || colDef.as || colName;
        const fkLabel = hdr?.label || colDef.label || fkName;

        rawRefs.push({
          table: tblName,
          display_name: displayName,
          fkCol: colName,
          fkName,
          fkLabel: String(fkLabel),
          refCol: refCol || '_id'
        });
      }
    }

    // Track if a table has multiple FKs pointing to the same target table
    const tableCounts = new Map();
    for (const r of rawRefs) {
      tableCounts.set(r.table, (tableCounts.get(r.table) || 0) + 1);
    }

    const enriched = rawRefs.map(r => ({
      ...r,
      hasMultipleFks: (tableCounts.get(r.table) || 0) > 1
    }));

    enriched.sort((a, b) => {
      const cmp = a.display_name.localeCompare(b.display_name);
      return cmp !== 0 ? cmp : a.fkName.localeCompare(b.fkName);
    });

    return enriched;
  }
}

module.exports = FilterManager;
