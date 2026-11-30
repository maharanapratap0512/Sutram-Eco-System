/**
 * SearchManager.js
 * ─────────────────────────────────────────────────────────────────────────────
 * Sutram Dynamic ERP — Universal Multi-Table Search & Security Filter Manager.
 * 
 * ═════════════════════════════════════════════════════════════════════════════
 * DEVELOPER GUIDELINES & ARCHITECTURE CONTRACT:
 * ═════════════════════════════════════════════════════════════════════════════
 * 1. ZERO DOMAIN HARDCODING (Rule 12):
 *    - Operates purely on live introspected database schemas (sys_column).
 *    - Candidate tables and columns are evaluated dynamically.
 * 
 * 2. POLYMORPHIC PARITY (Rule 1):
 *    - Delegates all table searches via `table.search(enforcedAST, opts)`.
 *    - Identical behavior across SQLite and MySQL projects.
 * 
 * 3. SUPERIOR DEFAULT FILTERS (Security Partitioning):
 *    - Automatically fetches and enforces active table filters and row ownership
 *      scope (`data_scope: 'all' | 'own'`) before executing any query.
 * ─────────────────────────────────────────────────────────────────────────────
 */

'use strict';

const { OmniQueryParser, SuperiorFilterEnforcer } = require('../../packages/sutramEngine');

class SearchManager {
  constructor(projectManager) {
    if (!projectManager) throw new Error('[SearchManager] requires ProjectManager instance');
    this.projectManager = projectManager;
  }

  /**
   * Executes a universal omni-search across all tables of a project database.
   * 
   * @param {Object} options
   * @param {string} options.projectSlug - Project database identifier
   * @param {string} options.query - Raw search query string with optional rich syntax (@col, quotes)
   * @param {Object} [options.userContext] - { user_id, role, data_scope }
   * @param {number} [options.limitPerTable=10] - Maximum matching rows per table
   * @param {number} [options.offsetPerTable=0]
   * @returns {Promise<Object>} Formatted grouped search results
   */
  async searchOmni({ projectSlug, query, userContext = null, limitPerTable = 10, offsetPerTable = 0 } = {}) {
    if (!projectSlug) throw new Error('[SearchManager] projectSlug is required');

    const projectEntry = await this.projectManager.getProject(projectSlug);
    if (!projectEntry || !projectEntry.engine) {
      throw new Error(`[SearchManager] Project "${projectSlug}" not loaded or does not exist`);
    }

    const { engine } = projectEntry;
    const parsedAST = OmniQueryParser.parse(query);

    if (parsedAST.isEmpty) {
      return {
        success: true,
        query: '',
        totalTablesMatched: 0,
        totalRecordsMatched: 0,
        results: []
      };
    }

    // 1. Discover all accessible user tables (excluding internal system/meta tables)
    const schema = engine._schema || {};
    const candidateTableNames = Object.keys(schema).filter(t => {
      const lower = t.toLowerCase();
      return !lower.startsWith('sys_') &&
             !lower.startsWith('xls_') &&
             !lower.startsWith('sqlite_') &&
             !lower.startsWith('information_schema');
    });

    // 2. Fetch configured default filters for all candidate tables
    const tableFiltersMap = await this._getActiveDefaultFilters(engine, candidateTableNames);

    // 3. Evaluate and search candidate tables in parallel
    const searchPromises = candidateTableNames.map(async (tableName) => {
      try {
        const table = engine.table(tableName);
        if (!table || typeof table.search !== 'function') return null;

        const tableCols = Object.keys(table.columns || {}).map(c => c.toLowerCase());
        const hasColOrFk = (colName) => {
          const lower = colName.toLowerCase();
          if (tableCols.includes(lower)) return true;
          if (tableCols.includes(`${lower}_id`)) return true;
          for (const c of Object.keys(table.columns || {})) {
            const def = table.columns[c];
            if (def?.as && def.as.toLowerCase() === lower) return true;
            if (def?.ref) {
              const [refTbl] = def.ref.split('.');
              if (refTbl.toLowerCase() === lower) return true;
            }
          }
          return false;
        };

        // Fast-path index optimization: If query has column directives (@col1,col2),
        // check if this table has AT LEAST ONE of those columns or FK relationships.
        if (parsedAST.columnFilters && parsedAST.columnFilters.length > 0) {
          const hasAnyDirectiveCol = parsedAST.columnFilters.some(directive => {
            return (directive.columns || []).some(c => hasColOrFk(c));
          });

          // If table does not contain any of the targeted directive columns/FKs,
          // and there are no global search terms, skip querying this table entirely!
          if (!hasAnyDirectiveCol && (!parsedAST.globalTerms || parsedAST.globalTerms.length === 0)) {
            return null;
          }
        }

        // Apply Superior Default Filter & Row Ownership Scope
        const defaultFilter = tableFiltersMap[tableName] || null;
        const enforcedSpec = SuperiorFilterEnforcer.enforce({
          tableName,
          defaultFilter,
          userCriteria: parsedAST,
          userContext
        });

        // Delegate to Core ORM polymorphic search
        const result = await table.search(enforcedSpec, {
          limit: limitPerTable,
          offset: offsetPerTable,
          full: false
        });

        if (result && result.totalMatches > 0) {
          return {
            tableName,
            displayName: this._formatDisplayName(tableName),
            pkName: result.pkName || table.pkName || '_id',
            totalMatches: result.totalMatches,
            matchedColumns: result.matchedColumns || [],
            rows: result.rows || []
          };
        }

        // Table-level match: If user searched a table name (e.g. "item", "contact", "batch")
        if (!result || result.totalMatches === 0) {
          const tableNameLower = tableName.toLowerCase();
          const dispNameLower = this._formatDisplayName(tableName).toLowerCase();
          const matchesTableName = (parsedAST.globalTerms || []).some(gt => {
            const v = String(gt.value || '').toLowerCase().trim();
            return v.length >= 2 && (tableNameLower.includes(v) || dispNameLower.includes(v));
          });

          if (matchesTableName) {
            const allRows = await table.getAll({}, { limit: limitPerTable, full: false });
            if (allRows && allRows.length > 0) {
              return {
                tableName,
                displayName: this._formatDisplayName(tableName),
                pkName: table.pkName || '_id',
                totalMatches: allRows.length,
                matchedColumns: ['[Table Match]'],
                rows: allRows
              };
            }
          }
        }

        return null;
      } catch (tableErr) {
        console.warn(`[SearchManager] Error searching table "${tableName}":`, tableErr.message);
        return null;
      }
    });

    const settledResults = await Promise.all(searchPromises);
    const activeResults = settledResults.filter(Boolean);

    // Sort tables by highest match count first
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

  /**
   * Discovers and retrieves all searchable columns across active user tables in the project.
   * Used for real-time `@column` autocomplete suggestions in the UI.
   * 
   * @param {string} projectSlug - Project database identifier
   * @returns {Promise<Array<Object>>} List of column suggestion descriptors
   */
  async getSearchableColumns(projectSlug) {
    if (!projectSlug) return [];
    try {
      const projectEntry = await this.projectManager.getProject(projectSlug);
      if (!projectEntry || !projectEntry.engine) return [];

      const { engine, excel } = projectEntry;
      const schema = engine._schema || {};
      const candidateTableNames = Object.keys(schema).filter(t => {
        const lower = t.toLowerCase();
        return !lower.startsWith('sys_') &&
               !lower.startsWith('xls_') &&
               !lower.startsWith('sqlite_') &&
               !lower.startsWith('information_schema');
      });

      const columnsList = [];
      const seen = new Set();

      for (const tableName of candidateTableNames) {
        try {
          const table = engine.table(tableName);
          if (!table || !table.columns) continue;

          const tableConfig = excel?._configs?.[tableName] || null;
          const headers = tableConfig?.headers || [];

          for (const [colName, colDef] of Object.entries(table.columns)) {
            if (colName.startsWith('_') || colDef?.hidden) continue;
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
        } catch (tableErr) {
          // skip single table error
        }
      }

      return columnsList;
    } catch (err) {
      console.warn(`[SearchManager] getSearchableColumns error for "${projectSlug}":`, err.message);
      return [];
    }
  }

  /**
   * Retrieves active default filters for the specified tables.
   * @private
   */
  async _getActiveDefaultFilters(engine, tableNames) {
    const filtersMap = {};
    try {
      await this._ensureFiltersTable(engine);
      const rows = await this._queryFilters(engine, `SELECT * FROM sys_table_filters WHERE is_active = 1`);
      if (Array.isArray(rows)) {
        for (const row of rows) {
          if (row.table_name && tableNames.includes(row.table_name)) {
            let ast = null;
            try {
              ast = typeof row.filter_ast === 'string' ? JSON.parse(row.filter_ast) : row.filter_ast;
            } catch {}
            filtersMap[row.table_name] = {
              id: row.id,
              name: row.filter_name,
              locked_by_admin: !!row.locked_by_admin,
              rules: ast || []
            };
          }
        }
      }
    } catch (e) {
      // Table doesn't exist yet or query failed; fallback safely
    }
    return filtersMap;
  }

  /**
   * Ensures sys_table_filters table exists in project database.
   * Polymorphic across SQLite and MySQL.
   * @private
   */
  async _ensureFiltersTable(engine) {
    const isMysql = engine?.core?.dialect === 'mysql' || engine?.sutram?.dialect === 'mysql' || engine?.dialect === 'mysql';
    const sql = isMysql
      ? `CREATE TABLE IF NOT EXISTS sys_table_filters (
           id INT AUTO_INCREMENT PRIMARY KEY,
           table_name VARCHAR(128) NOT NULL,
           filter_name VARCHAR(255) NOT NULL,
           filter_ast TEXT,
           is_active TINYINT DEFAULT 1,
           locked_by_admin TINYINT DEFAULT 0,
           created_by VARCHAR(128),
           created_at VARCHAR(64),
           updated_at VARCHAR(64)
         )`
      : `CREATE TABLE IF NOT EXISTS sys_table_filters (
           id INTEGER PRIMARY KEY AUTOINCREMENT,
           table_name TEXT NOT NULL,
           filter_name TEXT NOT NULL,
           filter_ast TEXT,
           is_active INTEGER DEFAULT 1,
           locked_by_admin INTEGER DEFAULT 0,
           created_by TEXT,
           created_at TEXT,
           updated_at TEXT
         )`;

    if (engine.core && typeof engine.core.exec === 'function') {
      await engine.core.exec(sql);
    } else if (engine.db && typeof engine.db.exec === 'function') {
      engine.db.exec(sql);
    } else if (engine.prepare) {
      await engine.prepare(sql).run();
    }
  }

  /**
   * Helper to query filters uniformly across SQLite and MySQL.
   * @private
   */
  async _queryFilters(engine, sql, params = []) {
    if (engine.core && typeof engine.core.prepare === 'function') {
      const stmt = engine.core.prepare(sql);
      return stmt.all ? await stmt.all(...params) : [];
    }
    if (engine.prepare) {
      const stmt = engine.prepare(sql);
      return stmt.all ? await stmt.all(...params) : [];
    }
    if (engine.db && typeof engine.db.prepare === 'function') {
      return engine.db.prepare(sql).all(...params);
    }
    return [];
  }

  /**
   * Formats database table name to human-readable display name.
   * e.g. "sales_invoices" -> "Sales Invoices"
   * @private
   */
  _formatDisplayName(tableName) {
    if (!tableName) return '';
    return tableName
      .replace(/_/g, ' ')
      .replace(/\b\w/g, c => c.toUpperCase());
  }

  /**
   * Get all filters for a table.
   */
  async getTableFilters(projectSlug, tableName) {
    const projectEntry = await this.projectManager.getProject(projectSlug);
    if (!projectEntry || !projectEntry.engine) return [];
    await this._ensureFiltersTable(projectEntry.engine);
    const rows = await this._queryFilters(
      projectEntry.engine,
      `SELECT * FROM sys_table_filters WHERE table_name = ? ORDER BY id DESC`,
      [tableName]
    );
    return (rows || []).map(r => ({
      id: r.id,
      tableName: r.table_name,
      filterName: r.filter_name,
      filterAst: typeof r.filter_ast === 'string' ? JSON.parse(r.filter_ast || '[]') : r.filter_ast,
      isActive: !!r.is_active,
      lockedByAdmin: !!r.locked_by_admin,
      createdBy: r.created_by,
      createdAt: r.created_at
    }));
  }

  /**
   * Saves or updates a table filter with admin authorization check.
   */
  async saveTableFilter(projectSlug, tableName, filterData, user) {
    const projectEntry = await this.projectManager.getProject(projectSlug);
    if (!projectEntry || !projectEntry.engine) throw new Error('Project not found');
    const { engine } = projectEntry;
    await this._ensureFiltersTable(engine);

    const isAdmin = user && (user.role === 'admin' || user.role === 'superadmin');
    const now = new Date().toISOString();

    if (filterData.id) {
      // Check existing lock
      const existing = (await this._queryFilters(engine, `SELECT * FROM sys_table_filters WHERE id = ?`, [filterData.id]))[0];
      const check = SuperiorFilterEnforcer.validateModificationRights(existing, user);
      if (!check.allowed) throw new Error(check.reason);

      const sql = `UPDATE sys_table_filters SET 
                     filter_name = ?, filter_ast = ?, is_active = ?, locked_by_admin = ?, updated_at = ?
                   WHERE id = ?`;
      const astStr = JSON.stringify(filterData.filterAst || filterData.rules || []);
      const lockedVal = isAdmin ? (filterData.lockedByAdmin ? 1 : 0) : (existing?.locked_by_admin ? 1 : 0);
      const activeVal = filterData.isActive !== false ? 1 : 0;

      if (engine.core && typeof engine.core.run === 'function') {
        await engine.core.run(sql, [filterData.filterName, astStr, activeVal, lockedVal, now, filterData.id]);
      } else if (engine.db) {
        engine.db.prepare(sql).run(filterData.filterName, astStr, activeVal, lockedVal, now, filterData.id);
      } else {
        await engine.prepare(sql).run(filterData.filterName, astStr, activeVal, lockedVal, now, filterData.id);
      }
      return { id: filterData.id, success: true };
    } else {
      const sql = `INSERT INTO sys_table_filters 
                     (table_name, filter_name, filter_ast, is_active, locked_by_admin, created_by, created_at, updated_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?)`;
      const astStr = JSON.stringify(filterData.filterAst || filterData.rules || []);
      const lockedVal = isAdmin && filterData.lockedByAdmin ? 1 : 0;
      const activeVal = filterData.isActive !== false ? 1 : 0;
      const author = user?.username || 'admin';

      let newId;
      if (engine.core && typeof engine.core.run === 'function') {
        const info = await engine.core.run(sql, [tableName, filterData.filterName, astStr, activeVal, lockedVal, author, now, now]);
        newId = info.lastInsertRowid || info.insertId;
      } else if (engine.db) {
        const info = engine.db.prepare(sql).run(tableName, filterData.filterName, astStr, activeVal, lockedVal, author, now, now);
        newId = info.lastInsertRowid || info.insertId;
      } else {
        const info = await engine.prepare(sql).run(tableName, filterData.filterName, astStr, activeVal, lockedVal, author, now, now);
        newId = info.lastInsertRowid || info.insertId;
      }
      return { id: newId, success: true };
    }
  }

  /**
   * Deletes a table filter with admin authorization check.
   */
  async deleteTableFilter(projectSlug, filterId, user) {
    const projectEntry = await this.projectManager.getProject(projectSlug);
    if (!projectEntry || !projectEntry.engine) throw new Error('Project not found');
    const { engine } = projectEntry;

    const existing = (await this._queryFilters(engine, `SELECT * FROM sys_table_filters WHERE id = ?`, [filterId]))[0];
    if (!existing) return { success: true };

    const check = SuperiorFilterEnforcer.validateModificationRights(existing, user);
    if (!check.allowed) throw new Error(check.reason);

    const sql = `DELETE FROM sys_table_filters WHERE id = ?`;
    if (engine.core && typeof engine.core.run === 'function') {
      await engine.core.run(sql, [filterId]);
    } else if (engine.db) {
      engine.db.prepare(sql).run(filterId);
    } else {
      await engine.prepare(sql).run(filterId);
    }
    return { success: true };
  }
}

module.exports = SearchManager;
