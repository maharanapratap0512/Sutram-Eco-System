// src/BaseTable.js
// ─────────────────────────────────────────────────────────────
// Core ORM class — instance-based.
// db and schema always injected from Sutram instance.
// No global singleton fallback.
// ─────────────────────────────────────────────────────────────

'use strict';

class BaseTable {

    // ─────────────────────────────────────────────────────────
    // ── CONSTRUCTOR ───────────────────────────────────────────
    // ─────────────────────────────────────────────────────────
    // Always called via sewa.table('name') or new sewa.BaseTable('name').
    // db and schema come from the parent Sutram instance — never global.

    constructor(tableName, { db, schema } = {}) {
        if (!db) throw new Error('[sutramcore] BaseTable requires db — use sewa.table() or new sewa.BaseTable()');
        if (!schema) throw new Error('[sutramcore] BaseTable requires schema — use sewa.table() or new sewa.BaseTable()');

        this.tableName = tableName;
        this.db = db;      // resolved once at construction — never changes
        this.schema = schema;  // resolved once at construction — never changes

        const meta = schema[tableName];
        if (!meta) {
            throw new Error(
                `[sutramcore] Table "${tableName}" not found in schema.\n` +
                `Available tables: ${Object.keys(schema).join(', ') || '(none)'}`
            );
        }

        this.columns = meta.columns;
        this.joins = meta.joins ?? {};
        this._stmtCache = {};

        // Resolve primary key column dynamically (Rule 12: Zero Domain Hardcoding)
        this.pkName = Object.keys(this.columns).find(c => this.columns[c]?.pk)
            || ('_id' in this.columns ? '_id' : null)
            || ('id' in this.columns ? 'id' : null)
            || Object.keys(this.columns)[0]
            || '_id';
    }

    // ─────────────────────────────────────────────────────────
    // ── PUBLIC CRUD API ───────────────────────────────────────
    // ─────────────────────────────────────────────────────────

    // Insert a single row.
    // full: true  → returns full desanitized joined object  (default)
    // full: false → returns just the new _id / id          (bulk / transaction use)
    insert(data, full = true) {
        const [sql, params] = this._buildInsert(data);
        const id = this._stmt(sql).run(...params).lastInsertRowid;
        return full ? this.getById(id) : id;
    }

    // Update row(s) matching where.
    // where: { _id: 5 }  or  { id: 5 }  or  "date > '2024-01-01'"
    // full: true  → returns updated row (only when where has PK)
    // full: false → returns the id
    update(data, where, full = true) {
        const [sql, params] = this._buildUpdate(data, where);
        this._stmt(sql).run(...params);
        const id = typeof where === 'object' ? (where[this.pkName] ?? where._id ?? where.id ?? null) : null;
        return full && id ? this.getById(id) : id;
    }

    // Convenience: update by primary key
    updateById(data, id, full = true) {
        return this.update(data, { [this.pkName]: id }, full);
    }

    // Delete row(s) matching where.
    // where: { _id: 5 }  or  { id: 5 }  or  "active = 0"
    // Returns number of deleted rows.
    delete(where) {
        const { clause, params } = this._buildWhere(where);
        if (!clause) throw new Error(`[sutramcore] WHERE required for delete in "${this.tableName}"`);
        const sql = `DELETE FROM ${this.tableName} ${clause}`;
        return this._stmt(sql).run(...params).changes;
    }

    // Convenience: delete by primary key
    deleteById(id) {
        return this.delete({ [this.pkName]: id });
    }

    // Single row by primary key — always returns full joined object
    getById(id) {
        return this.getOne({ [this.pkName]: id });
    }

    // Single row matching where.
    // opts.full: true  → with joins, desanitized  (default)
    // opts.full: false → plain SELECT *, no joins  (faster for internal checks)
    getOne(where, { full = true } = {}) {
        const [sql, params] = full
            ? this._buildSelectFull(where)
            : this._buildSelectPlain(where);
        const row = this._stmt(sql).get(...params);
        return full ? this.desanitize(row) : row;
    }

    // Multiple rows matching where.
    // where: { active: 1 }  or  "date >= '2024-01-01'"  or  {} for all
    // opts.full:    true  → with joins, desanitized  (default)
    // opts.full:    false → plain SELECT *, no joins
    // opts.orderBy: "recipe_name ASC"
    // opts.limit:   100
    // opts.offset:  0
    getAll(where = {}, { full = true, orderBy = null, limit = null, offset = null } = {}) {
        const [sql, params] = full
            ? this._buildSelectFull(where, orderBy, limit, offset)
            : this._buildSelectPlain(where, orderBy, limit, offset);
        const rows = this._stmt(sql).all(...params);
        return full ? this.desanitizeAll(rows) : rows;
    }

    // Count rows matching where — for pagination
    count(where = {}) {
        let sql = `SELECT COUNT(*) AS total FROM ${this.tableName}`;
        const { clause, params } = this._buildWhere(where, false);
        if (clause) sql += ` ${clause}`;
        return this._stmt(sql).get(...params)?.total ?? 0;
    }

    // Return distinct values and frequency counts for a given column
    distinct(column, where = {}, { enforcedSpec = null, limit = null, orderBy = null } = {}) {
        const colName = String(column).replace(/[`"']/g, '');
        if (!this.columns[colName]) {
            throw new Error(`[sutramcore] Column "${colName}" not found in table "${this.tableName}"`);
        }

        const { clause, params: whereParams } = this._buildWhere(where, true);
        const condParts = [];
        const params = [];

        if (clause) {
            condParts.push(`(${clause.replace(/^WHERE\s+/i, '')})`);
            params.push(...whereParams);
        }
        if (enforcedSpec) {
            const specRes = this._compileSearchSpec(enforcedSpec);
            if (specRes.sqlCondition) {
                condParts.push(`(${specRes.sqlCondition})`);
                params.push(...specRes.params);
            }
        }

        const qualifiedCol = `"${this.tableName}"."${colName}"`;
        const baseWhere = condParts.length > 0 ? condParts.join(' AND ') : '';

        let sql = `SELECT ${qualifiedCol} AS val, COUNT(*) AS count FROM "${this.tableName}"`;
        const nonBlankCond = `${qualifiedCol} IS NOT NULL AND ${qualifiedCol} != ''`;
        sql += baseWhere ? ` WHERE ${baseWhere} AND ${nonBlankCond}` : ` WHERE ${nonBlankCond}`;
        sql += ` GROUP BY ${qualifiedCol}`;
        if (orderBy) {
            sql += ` ORDER BY ${orderBy}`;
        } else {
            sql += ` ORDER BY ${qualifiedCol} ASC`;
        }
        if (limit) sql += ` LIMIT ${parseInt(limit, 10)}`;
        const rows = this._stmt(sql).all(...params);

        const blankCond = `(${qualifiedCol} IS NULL OR ${qualifiedCol} = '')`;
        const blankSql = `SELECT COUNT(*) AS count FROM "${this.tableName}" ${baseWhere ? `WHERE ${baseWhere} AND ${blankCond}` : `WHERE ${blankCond}`}`;
        const blankRow = this._stmt(blankSql).get(...params);
        const blankCount = blankRow?.count || 0;

        return {
            values: rows.map(r => ({
                display: String(r.val),
                value: String(r.val),
                count: r.count
            })),
            blankCount
        };
    }

    /**
     * Unified polymorphic query & rich search compiler for this table.
     * Combines structured `where`, OmniQuery AST, and Superior/Ownership enforced clauses
     * in a single parameterized Core contract (supporting joins, sorting, and pagination).
     *
     * @param {Object} searchSpec - Enforced AST or OmniQueryParser AST (nullable)
     * @param {Object} [options]
     * @param {Object|string} [options.where=null] - Structured column filters / ownership object
     * @param {string|null} [options.orderBy=null]
     * @param {number|null} [options.limit=25] - Pass null for unbounded/export
     * @param {number|null} [options.offset=0]
     * @param {boolean} [options.full=false]
     * @param {boolean} [options.requireCriteria=false] - If true, empty criteria returns 0 matches (for Omni Spotlight)
     */
    async search(searchSpec, { where = null, orderBy = null, limit = 25, offset = 0, full = false, requireCriteria = false } = {}) {
        const usePrefix = Boolean(full);
        const { clause: whereClause, params: whereParams } = this._buildWhere(where, usePrefix);
        const whereBody = whereClause ? whereClause.replace(/^WHERE\s+/i, '').trim() : '';

        const { sqlCondition: specSql, params: specParams, matchedColumns } = this._compileSearchSpec(searchSpec);

        const parts = [];
        const combinedParams = [];
        if (whereBody) {
            parts.push(`(${whereBody})`);
            combinedParams.push(...whereParams);
        }
        if (specSql) {
            parts.push(`(${specSql})`);
            combinedParams.push(...specParams);
        }

        if (requireCriteria && parts.length === 0) {
            return {
                tableName: this.tableName,
                pkName: this.pkName,
                total: 0,
                totalMatches: 0,
                rows: [],
                matchedColumns: [],
                limit,
                offset
            };
        }

        const combinedWhere = parts.length > 0
            ? { __sql: parts.join(' AND '), __params: combinedParams }
            : {};

        const total = this.count(combinedWhere);

        if (total === 0) {
            return {
                tableName: this.tableName,
                pkName: this.pkName,
                total: 0,
                totalMatches: 0,
                rows: [],
                matchedColumns,
                limit,
                offset
            };
        }

        // Safely qualify bare single-column orderBy clauses when joins (full: true) are active
        let qualifiedOrderBy = orderBy;
        if (qualifiedOrderBy && usePrefix) {
            const m = String(qualifiedOrderBy).trim().match(/^[`"]?([a-zA-Z0-9_]+)[`"]?(?:\s+(ASC|DESC))?$/i);
            if (m && this.columns[m[1]]) {
                qualifiedOrderBy = `"${this.tableName}"."${m[1]}"${m[2] ? ' ' + m[2].toUpperCase() : ''}`;
            }
        }

        const safeLimit = limit === null || limit === undefined ? null : (parseInt(limit, 10) || 25);
        const safeOffset = offset === null || offset === undefined ? null : (parseInt(offset, 10) || 0);

        const rows = this.getAll(combinedWhere, {
            full,
            orderBy: qualifiedOrderBy,
            limit: safeLimit,
            offset: safeOffset
        });

        return {
            tableName: this.tableName,
            pkName: this.pkName,
            total,
            totalMatches: total,
            rows,
            matchedColumns,
            limit: safeLimit,
            offset: safeOffset
        };
    }

    /**
     * Compiles Search AST into safe parameterized SQLite condition and bindings.
     * @private
     */
    _compileSearchSpec(searchSpec) {
        if (!searchSpec || typeof searchSpec !== 'object') {
            return { sqlCondition: '', params: [], matchedColumns: [] };
        }

        const andClauses = [];
        const params = [];
        const matchedColsSet = new Set();
        const availableCols = this.columns || {};
        const colNames = Object.keys(availableCols);

        // Helper to find real column by case-insensitive name or FK alias/table
        const resolveCol = (name) => {
            const lower = name.toLowerCase();
            const direct = colNames.find(c => c.toLowerCase() === lower);
            if (direct) return direct;
            const withId = colNames.find(c => c.toLowerCase() === `${lower}_id`);
            if (withId) return withId;
            for (const c of colNames) {
                const def = availableCols[c];
                if (def?.as && def.as.toLowerCase() === lower) return c;
                if (def?.ref) {
                    const [refTbl] = def.ref.split('.');
                    if (refTbl.toLowerCase() === lower) return c;
                }
            }
            return null;
        };

        // 0. Process Enforced Spec from SuperiorFilterEnforcer
        if (searchSpec.enforced && Array.isArray(searchSpec.clauses)) {
            for (const clause of searchSpec.clauses) {
                if (clause.type === 'ownership_filter') {
                    const col = resolveCol(clause.column);
                    if (col) {
                        andClauses.push(`"${this.tableName}"."${col}" ${clause.operator || '='} ?`);
                        params.push(clause.value);
                    }
                } else if (clause.type === 'superior_default_filter') {
                    if (clause.filterAst && !clause.filterAst.isEmpty) {
                        const subRes = this._compileSearchSpec(clause.filterAst);
                        if (subRes.sqlCondition) {
                            andClauses.push(`(${subRes.sqlCondition})`);
                            params.push(...subRes.params);
                            subRes.matchedColumns.forEach(c => matchedColsSet.add(c));
                        }
                    }
                    if (Array.isArray(clause.rules)) {
                        for (const r of clause.rules) {
                            const col = resolveCol(r.field || r.column);
                            if (col && r.value !== undefined) {
                                const qCol = `"${this.tableName}"."${col}"`;
                                if (r.operator === 'eq' || r.operator === '=') {
                                    andClauses.push(`${qCol} = ?`);
                                    params.push(r.value);
                                } else if (r.operator === 'neq' || r.operator === '!=' || r.operator === '<>') {
                                    andClauses.push(`${qCol} != ?`);
                                    params.push(r.value);
                                } else if (['>', '>=', '<', '<='].includes(r.operator)) {
                                    andClauses.push(`${qCol} ${r.operator} ?`);
                                    params.push(r.value);
                                } else if (r.operator === 'like') {
                                    andClauses.push(`LOWER(CAST(${qCol} AS TEXT)) LIKE ? ESCAPE '\\'`);
                                    params.push(`%${String(r.value).toLowerCase()}%`);
                                }
                            }
                        }
                    }
                } else if (clause.type === 'user_search_criteria' && clause.criteria) {
                    const subRes = this._compileSearchSpec(clause.criteria);
                    if (subRes.sqlCondition) {
                        andClauses.push(subRes.sqlCondition);
                        params.push(...subRes.params);
                        subRes.matchedColumns.forEach(c => matchedColsSet.add(c));
                    }
                }
            }
            return {
                sqlCondition: andClauses.length > 0 ? andClauses.join(' AND ') : '',
                params,
                matchedColumns: Array.from(matchedColsSet)
            };
        }

        // 1. Process columnFilters (Directives: @col1,col2 val1, val2, "exact")
        if (Array.isArray(searchSpec.columnFilters)) {
            for (const directive of searchSpec.columnFilters) {
                const targetCols = (directive.columns || [])
                    .map(c => resolveCol(c))
                    .filter(Boolean);

                if (targetCols.length === 0) {
                    return { sqlCondition: '1=0', params: [], matchedColumns: [] };
                }

                targetCols.forEach(c => matchedColsSet.add(c));

                const directiveOrClauses = [];
                for (const col of targetCols) {
                    for (const v of (directive.values || [])) {
                        // A. Check FK descriptor condition if col is foreign key
                        const fkRes = this._compileFkDescriptorCondition(col, v);
                        if (fkRes) {
                            directiveOrClauses.push(fkRes.clause);
                            params.push(...fkRes.clauseParams);
                        }

                        // B. Check direct column value condition
                        const { clause, clauseParams } = this._compileValueCondition(`"${this.tableName}"."${col}"`, v);
                        if (clause) {
                            directiveOrClauses.push(clause);
                            params.push(...clauseParams);
                        }
                    }
                }

                if (directiveOrClauses.length > 0) {
                    andClauses.push(`(${directiveOrClauses.join(' OR ')})`);
                }
            }
        }

        // 2. Process globalTerms (Unbound search terms across candidate columns and FK descriptors)
        if (Array.isArray(searchSpec.globalTerms) && searchSpec.globalTerms.length > 0) {
            const searchableCols = colNames.filter(c => {
                const def = availableCols[c];
                const t = (def?.type || '').toLowerCase();
                return t !== 'json' && !def?.hidden;
            });
            const fkCols = colNames.filter(c => availableCols[c]?.ref);

            for (const gTerm of searchSpec.globalTerms) {
                const gOrClauses = [];

                // 2a. Direct column text match
                for (const col of searchableCols) {
                    const { clause, clauseParams } = this._compileValueCondition(`"${this.tableName}"."${col}"`, gTerm);
                    if (clause) {
                        gOrClauses.push(clause);
                        params.push(...clauseParams);
                        matchedColsSet.add(col);
                    }
                }

                // 2b. Foreign key descriptor match (e.g. searching "fenugreek" matches aawak.item_id -> item)
                for (const fkCol of fkCols) {
                    const fkRes = this._compileFkDescriptorCondition(fkCol, gTerm);
                    if (fkRes) {
                        gOrClauses.push(fkRes.clause);
                        params.push(...fkRes.clauseParams);
                        matchedColsSet.add(fkCol);
                    }
                }

                if (gOrClauses.length > 0) {
                    andClauses.push(`(${gOrClauses.join(' OR ')})`);
                }
            }
        }

        // 3. Process Superior Clauses / Default Partition Filters
        if (Array.isArray(searchSpec.superiorClauses)) {
            for (const sClause of searchSpec.superiorClauses) {
                if (sClause.column && resolveCol(sClause.column)) {
                    const realCol = resolveCol(sClause.column);
                    andClauses.push(`"${this.tableName}"."${realCol}" ${sClause.operator || '='} ?`);
                    params.push(sClause.value);
                }
            }
        }

        return {
            sqlCondition: andClauses.join(' AND '),
            params,
            matchedColumns: Array.from(matchedColsSet)
        };
    }

    /**
     * Compiles an individual value token into parameterized SQL snippet.
     * @private
     */
    _compileValueCondition(escapedCol, valSpec) {
        if (!valSpec || typeof valSpec !== 'object') return { clause: '', clauseParams: [] };

        let clause = '';
        const clauseParams = [];

        switch (valSpec.type) {
            case 'exact_phrase':
            case 'token': {
                const termStr = String(valSpec.value ?? '').trim();
                if (!termStr) break;
                const safeTerm = termStr.replace(/[%_\\]/g, '\\$&');
                clause = `LOWER(CAST(${escapedCol} AS TEXT)) LIKE ? ESCAPE '\\'`;
                clauseParams.push(`%${safeTerm.toLowerCase()}%`);
                break;
            }
            case 'numeric_range': {
                if (valSpec.min !== undefined && valSpec.max !== undefined) {
                    clause = `CAST(${escapedCol} AS REAL) BETWEEN ? AND ?`;
                    clauseParams.push(valSpec.min, valSpec.max);
                }
                break;
            }
            case 'numeric_comparison': {
                const validOps = ['>', '<', '>=', '<=', '='];
                const op = validOps.includes(valSpec.operator) ? valSpec.operator : '=';
                clause = `CAST(${escapedCol} AS REAL) ${op} ?`;
                clauseParams.push(valSpec.value);
                break;
            }
        }

        if (clause && valSpec.negated) {
            clause = `NOT (${clause})`;
        }

        return { clause, clauseParams };
    }

    /**
     * Compiles Foreign Key descriptor search condition.
     * Searches referenced entity's descriptive columns (names, codes, titles) via indexed subquery.
     * 100% dynamic, universal schema introspection (Rule 12).
     * @private
     */
    _compileFkDescriptorCondition(colName, valSpec) {
        if (!colName || !this.columns || !this.columns[colName]) return null;
        const colDef = this.columns[colName];
        if (!colDef.ref || typeof colDef.ref !== 'string') return null;

        const [refTable, refPk] = colDef.ref.split('.');
        if (!refTable || !refPk || !this.schema || !this.schema[refTable]) return null;

        const refMeta = this.schema[refTable];
        const refCols = refMeta.columns || {};
        const candidateCols = [];

        // Dynamic candidate descriptor discovery:
        // Priority 1: Any column explicitly in colDef.select
        if (Array.isArray(colDef.select)) {
            for (const c of colDef.select) {
                if (c !== '*' && refCols[c] && !candidateCols.includes(c)) {
                    candidateCols.push(c);
                }
            }
        }

        // Priority 2: Text/String/Name/Title/Code/Desc columns in referenced table
        for (const [cName, cDef] of Object.entries(refCols)) {
            if (cName === refPk || candidateCols.includes(cName)) continue;
            if (cDef?.hidden || cDef?.type === 'password' || cDef?.type === 'json') continue;

            const lower = cName.toLowerCase();
            const type = (cDef?.type || '').toLowerCase();
            const isTextType = type === 'string' || type === 'text' || type === 'varchar' || type === 'char';
            const isNamePattern = lower.includes('name') || lower.includes('title') || lower.includes('desc') ||
                                  lower.includes('code') || lower.includes('eng') || lower.includes('hin') ||
                                  lower.includes('roman') || lower.endsWith('_no') || lower.endsWith('_num');

            if (isTextType || isNamePattern) {
                candidateCols.push(cName);
            }
        }

        if (candidateCols.length === 0) return null;

        const orSubClauses = [];
        const clauseParams = [];

        for (const c of candidateCols) {
            const { clause, clauseParams: subParams } = this._compileValueCondition(`"${c}"`, valSpec);
            if (clause) {
                orSubClauses.push(clause);
                clauseParams.push(...subParams);
            }
        }

        if (orSubClauses.length === 0) return null;

        return {
            clause: `"${this.tableName}"."${colName}" IN (SELECT "${refPk}" FROM "${refTable}" WHERE (${orSubClauses.join(' OR ')}))`,
            clauseParams
        };
    }

    // ─────────────────────────────────────────────────────────
    // ── SANITIZE / DESANITIZE ─────────────────────────────────
    // ─────────────────────────────────────────────────────────

    // Prepare data FOR the database.
    // Coerces types, applies defaults, strips unknown columns.
    // mode 'insert' → skips PK, applies defaults for missing fields
    // mode 'update' → only processes fields present in data
    sanitize(data, mode = 'insert') {
        const result = {};

        for (const colName in this.columns) {
            const def = this.columns[colName];

            if (mode === 'insert' && (colName === this.pkName || colName === '_id' || colName === 'id' || def.pk)) continue;
            if (mode === 'update' && !(colName in data)) continue;

            let val = colName in data ? data[colName] : def.default;
            if (val === undefined) continue;

            if (def.required && mode === 'insert' && (val === null || val === undefined || val === '')) {
                throw new Error(`[sutramcore] "${this.tableName}.${colName}" is required`);
            }

            switch (def.type) {
                case 'boolean':
                    val = (val === true || val === 1 || val === '1' || val === 'true') ? 1 : 0;
                    break;
                case 'json':
                    if (val === null || val === undefined) {
                        val = JSON.stringify(def.default ?? null);
                    } else if (typeof val === 'object') {
                        val = JSON.stringify(val);
                    }
                    break;
                case 'number':
                    val = (val !== null && val !== undefined && val !== '') ? Number(val) : null;
                    break;
                case 'string':
                case 'date':
                case 'datetime':
                    val = (val !== null && val !== undefined && val !== '') ? String(val).trim() : null;
                    break;
                case 'password':
                    val = (val !== null && val !== undefined) ? String(val) : null;
                    break;
            }

            result[colName] = val;
        }

        return result;
    }

    // Parse data FROM the database back to JS types.
    desanitize(row) {
        if (!row) return null;
        const result = { ...row };

        // ── scalar columns ────────────────────────────────────
        for (const colName in this.columns) {
            if (!(colName in result)) continue;
            const def = this.columns[colName];
            let val = result[colName];

            switch (def.type) {
                case 'boolean':
                    val = val === 1 || val === '1' || val === true;
                    break;
                case 'json':
                    if (typeof val === 'string') {
                        try { val = JSON.parse(val); } catch { val = def.default ?? null; }
                    }
                    break;
                case 'number':
                    val = (val !== null && val !== undefined) ? Number(val) : null;
                    break;
            }

            result[colName] = val;
        }

        // ── hasOne join outputs (json_object strings) ──────────
        // Collapse to null when LEFT JOIN missed (all fields null)
        for (const def of Object.values(this.columns)) {
            if (!def.ref) continue;
            const outKey = def.as ?? def.ref.split('.')[0];
            if (!(outKey in result)) continue;
            let val = result[outKey];

            if (typeof val === 'string') {
                try { val = JSON.parse(val); } catch { val = null; }
            }
            if (val && typeof val === 'object' && !Array.isArray(val)) {
                if (Object.values(val).every(v => v === null)) val = null;
            }
            result[outKey] = val;
        }

        // ── hasMany / manyToMany outputs (json_group_array strings) ──
        for (const [joinKey, def] of Object.entries(this.joins)) {
            const outKey = def.as ?? joinKey;
            if (!(outKey in result)) continue;
            let val = result[outKey];

            if (typeof val === 'string') {
                try { val = JSON.parse(val); } catch { val = []; }
            }
            if (!Array.isArray(val)) val = [];
            result[outKey] = val;
        }

        return result;
    }

    desanitizeAll(rows) {
        return rows.map(row => this.desanitize(row));
    }

    // ─────────────────────────────────────────────────────────
    // ── PRIVATE QUERY BUILDERS ────────────────────────────────
    // ─────────────────────────────────────────────────────────

    _buildInsert(data) {
        const clean = this.sanitize(data, 'insert');
        const keys = Object.keys(clean);
        if (keys.length === 0) throw new Error(`[sutramcore] No valid fields to insert into "${this.tableName}"`);
        const sql = `INSERT INTO ${this.tableName} (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`;
        return [sql, Object.values(clean)];
    }

    _buildUpdate(data, where) {
        const clean = this.sanitize(data, 'update');
        // Primary key must never be included in the SET clause of UPDATE
        if (this.pkName) delete clean[this.pkName];
        delete clean._id;
        delete clean.id;
        if (Object.keys(clean).length === 0) throw new Error(`[sutramcore] No valid fields to update in "${this.tableName}"`);

        const { clause, params: whereParams } = this._buildWhere(where);
        if (!clause) throw new Error(`[sutramcore] WHERE required for update in "${this.tableName}"`);

        const setClauses = Object.keys(clean).map(k => `${k} = ?`).join(', ');
        const sql = `UPDATE ${this.tableName} SET ${setClauses} ${clause}`;
        return [sql, [...Object.values(clean), ...whereParams]];
    }

    // Plain SELECT * — no joins, minimal overhead
    _buildSelectPlain(where, orderBy = null, limit = null, offset = null) {
        let sql = `SELECT * FROM ${this.tableName}`;
        const { clause, params } = this._buildWhere(where, false);
        if (clause) sql += ` ${clause}`;
        if (orderBy) sql += ` ORDER BY ${orderBy}`;
        if (limit !== null) sql += ` LIMIT ${limit}`;
        if (offset !== null) sql += ` OFFSET ${offset}`;
        return [sql, params];
    }

    // Full SELECT with all joins — subqueries for hasMany/manyToMany
    // No GROUP BY needed — subqueries handle aggregation independently
    _buildSelectFull(where, orderBy = null, limit = null, offset = null) {
        const { selectCols, joinClauses } = this._buildJoins();

        let sql = `SELECT ${selectCols} FROM ${this.tableName}`;
        if (joinClauses) sql += ` ${joinClauses}`;

        const { clause, params } = this._buildWhere(where, true);
        if (clause) sql += ` ${clause}`;

        if (orderBy) sql += ` ORDER BY ${orderBy}`;
        if (limit !== null) sql += ` LIMIT ${limit}`;
        if (offset !== null) sql += ` OFFSET ${offset}`;

        return [sql, params];
    }

    // ─────────────────────────────────────────────────────────
    // ── WHERE BUILDER ─────────────────────────────────────────
    // ─────────────────────────────────────────────────────────
    //
    // Usage Examples:
    //   Equality:            { active: 1, dept_id: 3 }                 → WHERE active = ? AND dept_id = ?
    //   Operators:           { qty: { '>': 0 }, price: { '<=': 100 } }  → WHERE qty > ? AND price <= ?
    //   Not Equals:          { status: { '!=': 'closed' } }            → WHERE status != ?
    //   Arrays (IN clause):  { item_id: [10, 20, 30] }                 → WHERE item_id IN (?, ?, ?)
    //   Null Checks:         { subitem_id: null }                      → WHERE subitem_id IS NULL
    //   Raw SQL String:      "date >= '2026-01-01'"                    → WHERE date >= '2026-01-01'
    //
    // prefixTable: true  → tableName.col = ?  (avoids ambiguity in JOINs)
    // prefixTable: false → col = ?            (UPDATE / DELETE / plain SELECT)

    _buildWhere(where, prefixTable = false) {
        if (!where) return { clause: '', params: [] };

        if (typeof where === 'string') {
            const trimmed = where.trim();
            return { clause: trimmed ? `WHERE ${trimmed}` : '', params: [] };
        }

        if (typeof where === 'object') {
            const subAnd = Array.isArray(where.__and) ? where.__and : null;
            const extraClauses = Array.isArray(where.__clauses) ? where.__clauses : null;
            const rawSql = typeof where.__sql === 'string' ? where.__sql.trim() : '';
            const rawParams = Array.isArray(where.__params) ? where.__params : [];

            const keys = Object.keys(where).filter(
                k => k !== '__sql' && k !== '__params' && k !== '__clauses' && k !== '__and'
            );
            const params = [];
            const parts = [];

            for (const k of keys) {
                let colKey = k;
                // Transparently map _id or id if the exact column does not exist on this table
                if (this.columns && !this.columns[colKey]) {
                    if ((colKey === '_id' || colKey === 'id') && this.pkName) {
                        colKey = this.pkName;
                    }
                }
                const col = colKey.includes('.')
                    ? colKey
                    : (prefixTable ? `"${this.tableName}"."${colKey}"` : `"${colKey}"`);
                const val = where[k];
                if (Array.isArray(val)) {
                    if (val.length === 0) { parts.push('1=0'); continue; }
                    const hasBlank = val.includes('__BLANK__') || val.includes('');
                    const nonBlanks = val.filter(v => v !== '__BLANK__' && v !== '');
                    const conds = [];
                    if (nonBlanks.length > 0) {
                        params.push(...nonBlanks);
                        conds.push(`${col} IN (${nonBlanks.map(() => '?').join(', ')})`);
                    }
                    if (hasBlank) {
                        conds.push(`(${col} IS NULL OR ${col} = '')`);
                    }
                    parts.push(conds.length > 0 ? `(${conds.join(' OR ')})` : '1=0');
                } else if (val === '__BLANK__') {
                    parts.push(`(${col} IS NULL OR ${col} = '')`);
                } else if (val !== null && typeof val === 'object' && val.constructor === Object) {
                    const opKeys = Object.keys(val);
                    if (opKeys.length > 0) {
                        const subClauses = opKeys.map(op => {
                            const subVal = val[op];
                            const upperOp = op.trim().toUpperCase();
                            if (subVal === null) {
                                if (upperOp === '!=' || upperOp === '<>' || upperOp === 'IS NOT') return `${col} IS NOT NULL`;
                                if (upperOp === '=' || upperOp === 'IS') return `${col} IS NULL`;
                            }
                            params.push(subVal);
                            return `${col} ${op} ?`;
                        });
                        parts.push(subClauses.join(' AND '));
                    }
                } else if (val === null) {
                    parts.push(`${col} IS NULL`);
                } else {
                    params.push(val);
                    parts.push(`${col} = ?`);
                }
            }

            if (rawSql) {
                parts.push(`(${rawSql})`);
                params.push(...rawParams);
            }
            if (extraClauses) {
                for (const c of extraClauses) {
                    const sql = typeof c?.sql === 'string' ? c.sql.trim() : '';
                    if (sql) {
                        parts.push(`(${sql})`);
                        if (Array.isArray(c.params)) params.push(...c.params);
                    }
                }
            }
            if (subAnd) {
                for (const child of subAnd) {
                    const sub = this._buildWhere(child, prefixTable);
                    if (sub.clause) {
                        parts.push(`(${sub.clause.replace(/^WHERE\s+/i, '')})`);
                        params.push(...sub.params);
                    }
                }
            }

            return parts.length > 0
                ? { clause: `WHERE ${parts.join(' AND ')}`, params }
                : { clause: '', params: [] };
        }

        return { clause: '', params: [] };
    }

    // ─────────────────────────────────────────────────────────
    // ── JOIN BUILDER ──────────────────────────────────────────
    // ─────────────────────────────────────────────────────────
    //
    // hasOne     → FK on this table via col ref
    //              → LEFT JOIN + json_object() AS alias
    //
    // hasMany    → FK on other table, declared in joins{}
    //              → correlated subquery with nested hasOne support
    //              → COALESCE((...), json('[]')) AS alias
    //
    // manyToMany → through junction table, declared in joins{}
    //              → correlated subquery through junction
    //              → COALESCE((...), json('[]')) AS alias

    _buildJoins() {
        const selectParts = [`${this.tableName}.*`];
        const joinParts = [];

        // ── 1. hasOne ──────────────────────────────────────────
        for (const [colName, def] of Object.entries(this.columns)) {
            if (!def.ref) continue;

            const [refTable, refCol] = def.ref.split('.');
            if (!refTable || !this.schema[refTable]) continue;
            const alias = def.as ?? refTable;

            joinParts.push(
                `LEFT JOIN ${refTable} AS ${alias} ON ${this.tableName}.${colName} = ${alias}.${refCol}`
            );

            if (def.select) {
                const cols    = this._resolveSelect(def.select, refTable);
                const refMeta = this.schema[refTable];
                const jsonArgs = cols.map(c => {
                    const colDef = refMeta?.columns[c];
                    // json() wrapper: if the refTable column is type:'json', it means
                    // the column holds a JSON string (e.g. a view baking a hasOne join).
                    // Wrapping with json() embeds it as proper nested JSON instead of
                    // double-stringifying it inside the outer json_object().
                    const expr = (colDef?.type === 'json')
                        ? `json(${alias}.${c})`
                        : `${alias}.${c}`;
                    return `'${c}', ${expr}`;
                }).join(', ');
                selectParts.push(`json_object(${jsonArgs}) AS ${alias}`);
            }
        }

        // ── 2. hasMany — correlated subquery ───────────────────
        for (const [joinKey, def] of Object.entries(this.joins)) {
            if (!def.hasMany) continue;

            const childTable = def.table;
            if (!childTable || !this.schema[childTable]) continue;

            const childAlias = `_sub_${joinKey}`;
            const outKey = def.as ?? joinKey;
            const childMeta = this.schema[childTable];

            // base columns of child
            const baseCols = this._resolveSelect(def.select ?? '*', childTable);
            if (baseCols.length === 0) continue;
            let jsonArgParts = baseCols.map(c => `'${c}', ${childAlias}.${c}`);

            // nested hasOne inside child — one level deep
            const childJoinParts = [];
            if (childMeta) {
                for (const [cCol, cDef] of Object.entries(childMeta.columns)) {
                    if (!cDef.ref) continue;
                    const [gRefTable, gRefCol] = cDef.ref.split('.');
                    if (!gRefTable || !this.schema[gRefTable]) continue;
                    const gAlias = `${childAlias}_${cDef.as ?? gRefTable}`;
                    const gCols = this._resolveSelect(cDef.select ?? '*', gRefTable);
                    if (gCols.length === 0) continue;
                    const gJson = gCols.map(gc => `'${gc}', ${gAlias}.${gc}`).join(', ');

                    childJoinParts.push(
                        `LEFT JOIN ${gRefTable} AS ${gAlias} ON ${gAlias}.${gRefCol} = ${childAlias}.${cCol}`
                    );
                    jsonArgParts.push(`'${cDef.as ?? gRefTable}', json_object(${gJson})`);
                }
            }

            const subQuery = `(
                SELECT json_group_array(json_object(${jsonArgParts.join(', ')}))
                FROM ${childTable} AS ${childAlias}
                ${childJoinParts.join(' ')}
                WHERE ${childAlias}.${def.on} = ${this.tableName}.${def.target}
            )`;

            selectParts.push(`COALESCE(${subQuery}, json('[]')) AS ${outKey}`);
        }

        // ── 3. manyToMany — correlated subquery through junction ──
        for (const [joinKey, def] of Object.entries(this.joins)) {
            if (!def.manyToMany) continue;

            const targetTable = def.table;
            const juncTable = def.junction;
            const targetAlias = `_sub_${joinKey}`;
            const juncAlias = `_junc_${joinKey}`;
            const outKey = def.as ?? joinKey;

            const cols = this._resolveSelect(def.select ?? '*', targetTable);
            const jsonArgs = cols.map(c => `'${c}', ${targetAlias}.${c}`).join(', ');

            const subQuery = `(
                SELECT json_group_array(json_object(${jsonArgs}))
                FROM ${juncTable} AS ${juncAlias}
                INNER JOIN ${targetTable} AS ${targetAlias}
                    ON ${targetAlias}._id = ${juncAlias}.${def.target}
                WHERE ${juncAlias}.${def.on} = ${this.tableName}._id
            )`;

            selectParts.push(`COALESCE(${subQuery}, json('[]')) AS ${outKey}`);
        }

        return {
            selectCols: selectParts.join(', '),
            joinClauses: joinParts.join(' '),
        };
    }

    // Resolve select: '*' or ['*'] → all column keys from schema for that table
    // Explicit array → pass through unchanged
    _resolveSelect(select, refTable) {
        const meta = this.schema[refTable];
        const allCols = meta ? Object.keys(meta.columns) : [];
        if (!meta) {
            return (typeof select === 'string' && select !== '*')
                ? [select]
                : (Array.isArray(select) ? select.filter(x => x !== '*') : []);
        }
        if (!select || select === '*') {
            return allCols;
        }
        if (Array.isArray(select)) {
            if (select.length === 0 || select.includes('*')) {
                return allCols;
            }
            return select;
        }
        if (typeof select === 'string') {
            return [select];
        }
        return allCols;
    }

    // ─────────────────────────────────────────────────────────
    // ── STATEMENT CACHE ───────────────────────────────────────
    // ─────────────────────────────────────────────────────────
    // db.prepare() is expensive — cache by SQL string.
    // Same SQL → reuse prepared statement.
    // Critical for bulk inserts — prepare once, run N times.
    // Cache lives on the instance — isolated per Sutram connection.

    _stmt(sql) {
        if (!this._stmtCache[sql]) {
            this._stmtCache[sql] = this.db.prepare(sql);
        }
        return this._stmtCache[sql];
    }

}

module.exports = BaseTable;
