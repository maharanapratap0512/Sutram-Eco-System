// src/MySQLBaseTable.js
// ─────────────────────────────────────────────────────────────
// Async version of sutramCore BaseTable for MySQL.
// Same API — all methods return Promises.
// Use await on every call.
//
// Differences from sutramCore BaseTable:
//   - All CRUD methods are async
//   - Uses adapter.run/get/all instead of db.prepare()
//   - No _stmtCache (mysql2 handles prepared statements internally)
//   - lastInsertRowid → insertId from MySQL
//   - JSON columns handled same way
// ─────────────────────────────────────────────────────────────

'use strict';

class MySQLBaseTable {

    // ─────────────────────────────────────────────────────────
    // CONSTRUCTOR
    // adapter — MySQLAdapter or MySQLScopedAdapter instance
    // schema  — full tableMeta object
    // ─────────────────────────────────────────────────────────

    constructor(tableName, { adapter, schema } = {}) {
        if (!adapter) throw new Error('[sutramcore-mysql] MySQLBaseTable requires adapter');
        if (!schema)  throw new Error('[sutramcore-mysql] MySQLBaseTable requires schema');

        this.tableName = tableName;
        this.adapter   = adapter;
        this.schema    = schema;

        const meta = schema[tableName];
        if (!meta) {
            throw new Error(
                `[sutramcore-mysql] Table "${tableName}" not found in schema.\n` +
                `Available: ${Object.keys(schema).join(', ') || '(none)'}`
            );
        }

        this.columns = meta.columns;
        this.joins   = meta.joins ?? {};

        // Resolve primary key column dynamically (matching BaseTable parity)
        this.pkName = Object.keys(this.columns).find(c => this.columns[c]?.pk)
            || ('_id' in this.columns ? '_id' : null)
            || ('id' in this.columns ? 'id' : null)
            || Object.keys(this.columns)[0]
            || '_id';
    }

    // ─────────────────────────────────────────────────────────
    // PUBLIC CRUD — all async
    // ─────────────────────────────────────────────────────────

    async insert(data, full = true) {
        const [sql, params] = this._buildInsert(data);
        const result = await this.adapter.run(sql, params);
        const id     = result.insertId;
        return full ? this.getById(id) : id;
    }

    async update(data, where, full = true) {
        const [sql, params] = this._buildUpdate(data, where);
        await this.adapter.run(sql, params);
        const id = typeof where === 'object' ? (where[this.pkName] ?? where._id ?? where.id ?? null) : null;
        return full && id ? this.getById(id) : id;
    }

    async updateById(data, id, full = true) {
        return this.update(data, { [this.pkName]: id }, full);
    }

    async delete(where) {
        const { clause, params } = this._buildWhere(where);
        if (!clause) throw new Error(`[sutramcore-mysql] WHERE required for delete in "${this.tableName}"`);
        const sql    = `DELETE FROM \`${this.tableName}\` ${clause}`;
        const result = await this.adapter.run(sql, params);
        return result.affectedRows;
    }

    async deleteById(id) {
        return this.delete({ [this.pkName]: id });
    }

    async getById(id) {
        return this.getOne({ [this.pkName]: id });
    }

    async getOne(where, { full = true } = {}) {
        const [sql, params] = full
            ? this._buildSelectFull(where)
            : this._buildSelectPlain(where);
        const row = await this.adapter.get(sql, params);
        return full ? this.desanitize(row) : row;
    }

    async getAll(where = {}, { full = true, orderBy = null, limit = null, offset = null } = {}) {
        const [sql, params] = full
            ? this._buildSelectFull(where, orderBy, limit, offset)
            : this._buildSelectPlain(where, orderBy, limit, offset);
        const rows = await this.adapter.all(sql, params);
        return full ? this.desanitizeAll(rows) : rows;
    }

    async count(where = {}) {
        let sql = `SELECT COUNT(*) AS total FROM \`${this.tableName}\``;
        const { clause, params } = this._buildWhere(where, false);
        if (clause) sql += ` ${clause}`;
        const row = await this.adapter.get(sql, params);
        return row?.total ?? 0;
    }

    // Return distinct values and frequency counts for a given column
    async distinct(column, where = {}, { enforcedSpec = null, limit = null, orderBy = null } = {}) {
        const colName = String(column).replace(/[`"']/g, '');
        if (!this.columns[colName]) {
            throw new Error(`[sutramcore-mysql] Column "${colName}" not found in table "${this.tableName}"`);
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

        const qualifiedCol = `\`${this.tableName}\`.\`${colName}\``;
        const baseWhere = condParts.length > 0 ? condParts.join(' AND ') : '';

        let sql = `SELECT ${qualifiedCol} AS val, COUNT(*) AS count FROM \`${this.tableName}\``;
        const nonBlankCond = `${qualifiedCol} IS NOT NULL AND ${qualifiedCol} != ''`;
        sql += baseWhere ? ` WHERE ${baseWhere} AND ${nonBlankCond}` : ` WHERE ${nonBlankCond}`;
        sql += ` GROUP BY ${qualifiedCol}`;
        if (orderBy) {
            sql += ` ORDER BY ${orderBy}`;
        } else {
            sql += ` ORDER BY ${qualifiedCol} ASC`;
        }
        if (limit) sql += ` LIMIT ${parseInt(limit, 10)}`;
        const rows = await this.adapter.all(sql, params);

        const blankCond = `(${qualifiedCol} IS NULL OR ${qualifiedCol} = '')`;
        const blankSql = `SELECT COUNT(*) AS count FROM \`${this.tableName}\` ${baseWhere ? `WHERE ${baseWhere} AND ${blankCond}` : `WHERE ${blankCond}`}`;
        const blankRow = await this.adapter.get(blankSql, params);
        const blankCount = blankRow?.count || 0;

        return {
            values: (rows || []).map(r => ({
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

        const total = await this.count(combinedWhere);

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

        let qualifiedOrderBy = orderBy;
        if (qualifiedOrderBy && usePrefix) {
            const m = String(qualifiedOrderBy).trim().match(/^[`"]?([a-zA-Z0-9_]+)[`"]?(?:\s+(ASC|DESC))?$/i);
            if (m && this.columns[m[1]]) {
                qualifiedOrderBy = `\`${this.tableName}\`.\`${m[1]}\`${m[2] ? ' ' + m[2].toUpperCase() : ''}`;
            }
        }

        const safeLimit = limit === null || limit === undefined ? null : (parseInt(limit, 10) || 25);
        const safeOffset = offset === null || offset === undefined ? null : (parseInt(offset, 10) || 0);

        const rows = await this.getAll(combinedWhere, {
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
     * Compiles Search AST into safe parameterized MySQL condition and bindings.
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
                        andClauses.push(`\`${this.tableName}\`.\`${col}\` ${clause.operator || '='} ?`);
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
                                const qCol = `\`${this.tableName}\`.\`${col}\``;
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
                                    andClauses.push(`LOWER(CAST(${qCol} AS CHAR)) LIKE ?`);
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
                        const { clause, clauseParams } = this._compileValueCondition(`\`${this.tableName}\`.\`${col}\``, v);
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

        // 2. Process globalTerms (Unbound search terms across candidate columns)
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
                    const { clause, clauseParams } = this._compileValueCondition(`\`${this.tableName}\`.\`${col}\``, gTerm);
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
                    andClauses.push(`\`${this.tableName}\`.\`${realCol}\` ${sClause.operator || '='} ?`);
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
     * Compiles an individual value token into parameterized MySQL snippet.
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
                clause = `LOWER(CAST(${escapedCol} AS CHAR)) LIKE ?`;
                clauseParams.push(`%${safeTerm.toLowerCase()}%`);
                break;
            }
            case 'numeric_range': {
                if (valSpec.min !== undefined && valSpec.max !== undefined) {
                    clause = `CAST(${escapedCol} AS DECIMAL(15,4)) BETWEEN ? AND ?`;
                    clauseParams.push(valSpec.min, valSpec.max);
                }
                break;
            }
            case 'numeric_comparison': {
                const validOps = ['>', '<', '>=', '<=', '='];
                const op = validOps.includes(valSpec.operator) ? valSpec.operator : '=';
                clause = `CAST(${escapedCol} AS DECIMAL(15,4)) ${op} ?`;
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
     * Compiles Foreign Key descriptor search condition for MySQL.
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
            const { clause, clauseParams: subParams } = this._compileValueCondition(`\`${c}\``, valSpec);
            if (clause) {
                orSubClauses.push(clause);
                clauseParams.push(...subParams);
            }
        }

        if (orSubClauses.length === 0) return null;

        return {
            clause: `\`${this.tableName}\`.\`${colName}\` IN (SELECT \`${refPk}\` FROM \`${refTable}\` WHERE (${orSubClauses.join(' OR ')}))`,
            clauseParams
        };
    }

    // ─────────────────────────────────────────────────────────
    // SANITIZE / DESANITIZE — same as sutramCore
    // ─────────────────────────────────────────────────────────

    sanitize(data, mode = 'insert') {
        const result = {};

        for (const colName in this.columns) {
            const def = this.columns[colName];

            if (mode === 'insert' && (colName === this.pkName || colName === '_id' || colName === 'id' || def.pk)) continue;
            if (mode === 'update' && !(colName in data)) continue;

            let val = colName in data ? data[colName] : def.default;
            if (val === undefined) continue;

            if (def.required && mode === 'insert' && (val === null || val === undefined || val === '')) {
                throw new Error(`[sutramcore-mysql] "${this.tableName}.${colName}" is required`);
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

    desanitize(row) {
        if (!row) return null;
        const result = { ...row };

        for (const colName in this.columns) {
            if (!(colName in result)) continue;
            const def = this.columns[colName];
            let val   = result[colName];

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

        // hasOne joins — mysql2 returns flat row, JSON columns as strings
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

        // hasMany / manyToMany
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
    // QUERY BUILDERS — same logic as sutramCore
    // MySQL differences: backtick quoting, JSON_ARRAYAGG
    // ─────────────────────────────────────────────────────────

    _buildInsert(data) {
        const clean = this.sanitize(data, 'insert');
        const keys  = Object.keys(clean);
        if (keys.length === 0) throw new Error(`[sutramcore-mysql] No valid fields to insert into "${this.tableName}"`);
        const cols  = keys.map(k => `\`${k}\``).join(', ');
        const vals  = keys.map(() => '?').join(', ');
        return [`INSERT INTO \`${this.tableName}\` (${cols}) VALUES (${vals})`, Object.values(clean)];
    }

    _buildUpdate(data, where) {
        const clean = this.sanitize(data, 'update');
        if (this.pkName) delete clean[this.pkName];
        delete clean._id;
        delete clean.id;
        if (Object.keys(clean).length === 0) throw new Error(`[sutramcore-mysql] No valid fields to update in "${this.tableName}"`);

        const { clause, params: whereParams } = this._buildWhere(where);
        if (!clause) throw new Error(`[sutramcore-mysql] WHERE required for update in "${this.tableName}"`);

        const setClauses = Object.keys(clean).map(k => `\`${k}\` = ?`).join(', ');
        return [`UPDATE \`${this.tableName}\` SET ${setClauses} ${clause}`, [...Object.values(clean), ...whereParams]];
    }

    _buildSelectPlain(where, orderBy = null, limit = null, offset = null) {
        let sql = `SELECT * FROM \`${this.tableName}\``;
        const { clause, params } = this._buildWhere(where, false);
        if (clause)      sql += ` ${clause}`;
        if (orderBy)     sql += ` ORDER BY ${orderBy}`;
        if (limit !== null)  sql += ` LIMIT ${limit}`;
        if (offset !== null) sql += ` OFFSET ${offset}`;
        return [sql, params];
    }

    _buildSelectFull(where, orderBy = null, limit = null, offset = null) {
        const { selectCols, joinClauses } = this._buildJoins();

        let sql = `SELECT ${selectCols} FROM \`${this.tableName}\``;
        if (joinClauses) sql += ` ${joinClauses}`;

        const { clause, params } = this._buildWhere(where, true);
        if (clause)      sql += ` ${clause}`;
        if (orderBy)     sql += ` ORDER BY ${orderBy}`;
        if (limit !== null)  sql += ` LIMIT ${limit}`;
        if (offset !== null) sql += ` OFFSET ${offset}`;

        return [sql, params];
    }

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
                if (this.columns && !this.columns[colKey]) {
                    if ((colKey === '_id' || colKey === 'id') && this.pkName) {
                        colKey = this.pkName;
                    }
                }
                const colExpr = colKey.includes('.')
                    ? colKey
                    : (prefixTable ? `\`${this.tableName}\`.\`${colKey}\`` : `\`${colKey}\``);
                const val = where[k];

                if (Array.isArray(val)) {
                    if (val.length === 0) { parts.push('1=0'); continue; }
                    const hasBlank = val.includes('__BLANK__') || val.includes('');
                    const nonBlanks = val.filter(v => v !== '__BLANK__' && v !== '');
                    const conds = [];
                    if (nonBlanks.length > 0) {
                        params.push(...nonBlanks);
                        conds.push(`${colExpr} IN (${nonBlanks.map(() => '?').join(', ')})`);
                    }
                    if (hasBlank) {
                        conds.push(`(${colExpr} IS NULL OR ${colExpr} = '')`);
                    }
                    parts.push(conds.length > 0 ? `(${conds.join(' OR ')})` : '1=0');
                } else if (val === '__BLANK__') {
                    parts.push(`(${colExpr} IS NULL OR ${colExpr} = '')`);
                } else if (val !== null && typeof val === 'object' && val.constructor === Object) {
                    const opKeys = Object.keys(val);
                    if (opKeys.length > 0) {
                        const subClauses = opKeys.map(op => {
                            const subVal = val[op];
                            const upperOp = op.trim().toUpperCase();
                            if (subVal === null) {
                                if (upperOp === '!=' || upperOp === '<>' || upperOp === 'IS NOT') return `${colExpr} IS NOT NULL`;
                                if (upperOp === '=' || upperOp === 'IS') return `${colExpr} IS NULL`;
                            }
                            params.push(subVal);
                            return `${colExpr} ${op} ?`;
                        });
                        parts.push(subClauses.join(' AND '));
                    }
                } else if (val === null) {
                    parts.push(`${colExpr} IS NULL`);
                } else {
                    params.push(val);
                    parts.push(`${colExpr} = ?`);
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

    _buildJoins() {
        const selectParts = [`\`${this.tableName}\`.*`];
        const joinParts   = [];

        // ── hasOne ──────────────────────────────────────────
        for (const [colName, def] of Object.entries(this.columns)) {
            if (!def.ref) continue;

            const [refTable, refCol] = def.ref.split('.');
            if (!refTable || !this.schema[refTable]) continue;
            const alias = def.as ?? refTable;

            joinParts.push(
                `LEFT JOIN \`${refTable}\` AS \`${alias}\` ON \`${this.tableName}\`.\`${colName}\` = \`${alias}\`.\`${refCol}\``
            );

            if (def.select) {
                const cols     = this._resolveSelect(def.select, refTable);
                if (cols.length > 0) {
                    const jsonArgs = cols.map(c => `'${c}', \`${alias}\`.\`${c}\``).join(', ');
                    selectParts.push(`JSON_OBJECT(${jsonArgs}) AS \`${alias}\``);
                }
            }
        }

        // ── hasMany ─────────────────────────────────────────
        for (const [joinKey, def] of Object.entries(this.joins)) {
            if (!def.hasMany) continue;

            const childTable = def.table;
            if (!childTable || !this.schema[childTable]) continue;
            const childAlias = `_sub_${joinKey}`;
            const outKey     = def.as ?? joinKey;
            const childMeta  = this.schema[childTable];

            const baseCols   = this._resolveSelect(def.select ?? '*', childTable);
            if (baseCols.length === 0) continue;
            let jsonArgParts = baseCols.map(c => `'${c}', \`${childAlias}\`.\`${c}\``);

            const childJoinParts = [];
            if (childMeta) {
                for (const [cCol, cDef] of Object.entries(childMeta.columns)) {
                    if (!cDef.ref) continue;
                    const [gRefTable, gRefCol] = cDef.ref.split('.');
                    if (!gRefTable || !this.schema[gRefTable]) continue;
                    const gAlias  = `${childAlias}_${cDef.as ?? gRefTable}`;
                    const gCols   = this._resolveSelect(cDef.select ?? '*', gRefTable);
                    if (gCols.length === 0) continue;
                    const gJson   = gCols.map(gc => `'${gc}', \`${gAlias}\`.\`${gc}\``).join(', ');
                    childJoinParts.push(
                        `LEFT JOIN \`${gRefTable}\` AS \`${gAlias}\` ON \`${gAlias}\`.\`${gRefCol}\` = \`${childAlias}\`.\`${cCol}\``
                    );
                    jsonArgParts.push(`'${cDef.as ?? gRefTable}', JSON_OBJECT(${gJson})`);
                }
            }

            // MySQL: JSON_ARRAYAGG + JSON_OBJECT + COALESCE
            const subQuery = `(
                SELECT COALESCE(JSON_ARRAYAGG(JSON_OBJECT(${jsonArgParts.join(', ')})), JSON_ARRAY())
                FROM \`${childTable}\` AS \`${childAlias}\`
                ${childJoinParts.join(' ')}
                WHERE \`${childAlias}\`.\`${def.on}\` = \`${this.tableName}\`.\`${def.target}\`
            )`;

            selectParts.push(`${subQuery} AS \`${outKey}\``);
        }

        // ── manyToMany ──────────────────────────────────────
        for (const [joinKey, def] of Object.entries(this.joins)) {
            if (!def.manyToMany) continue;

            const targetTable = def.table;
            const juncTable   = def.junction;
            if (!targetTable || !juncTable || !this.schema[targetTable]) continue;
            const targetAlias = `_sub_${joinKey}`;
            const juncAlias   = `_junc_${joinKey}`;
            const outKey      = def.as ?? joinKey;

            const cols     = this._resolveSelect(def.select ?? '*', targetTable);
            if (cols.length === 0) continue;
            const jsonArgs = cols.map(c => `'${c}', \`${targetAlias}\`.\`${c}\``).join(', ');

            const subQuery = `(
                SELECT COALESCE(JSON_ARRAYAGG(JSON_OBJECT(${jsonArgs})), JSON_ARRAY())
                FROM \`${juncTable}\` AS \`${juncAlias}\`
                INNER JOIN \`${targetTable}\` AS \`${targetAlias}\`
                    ON \`${targetAlias}\`.\`_id\` = \`${juncAlias}\`.\`${def.target}\`
                WHERE \`${juncAlias}\`.\`${def.on}\` = \`${this.tableName}\`.\`_id\`
            )`;

            selectParts.push(`${subQuery} AS \`${outKey}\``);
        }

        return {
            selectCols:  selectParts.join(', '),
            joinClauses: joinParts.join(' '),
        };
    }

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
}

module.exports = MySQLBaseTable;
