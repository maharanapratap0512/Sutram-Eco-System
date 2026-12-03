// src/Engine.js
// ─────────────────────────────────────────────────────────────
// SutramEngine — main class
//
// THREE INITIALIZATION PATTERNS:
//
//  Pattern 1 — pass existing sutramCore Sutram instance
//    new SutramEngine({ sutram: sewa, triggers, reports })
//    → reuses sewa.db + sewa's cache
//    → sewa.table() and engine.table() share same instances
//    → transactions across both are fully atomic
//    → mode: 'direct' (schema from sutram, sys_ skipped)
//
//  Pattern 2 — direct schema (no sys_ involvement)
//    new SutramEngine({ db | dbPath, schema, triggers, reports })
//    → engine creates its own Sutram instance
//    → sys_ tables not used for schema
//    → user manages SQLite tables + migrations
//    → mode: 'direct'
//
//  Pattern 3 — managed (schema lives in sys_ tables)
//    new SutramEngine({ db | dbPath })
//    → engine reads schema from sys_table, sys_column, sys_join
//    → use importAll() to populate sys_ from schema.js files
//    → sutramUI + sutramServer compatible
//    → mode: 'managed'
//
// db vs dbPath:
//   db     — caller passes ready better-sqlite3 instance
//            caller manages lifecycle (open/close)
//   dbPath — engine opens the file, sets WAL + pragmas
//            engine manages lifecycle
// ─────────────────────────────────────────────────────────────

'use strict';

const SysMigrator = require('./SysMigrator');
const BootstrapBuilder = require('./BootstrapBuilder');
const SchemaManager = require('./SchemaManager');
const TriggerManager = require('./TriggerManager');
const ReportManager = require('./ReportManager');
const UiManager = require('./UiManager');
const ReminderManager = require('./ReminderManager');
const AuthManager = require('./AuthManager');
const FilterManager = require('./search/FilterManager');
const buildRouter = require('./RouterBuilder');

class Engine {

    // ─────────────────────────────────────────────────────────
    // CONSTRUCTOR
    // ─────────────────────────────────────────────────────────

    constructor({
        // Pattern 1 / Managed Core — pass any Core instance (Sutram, MySQLSutram, or future DB Core)
        sutram = null,
        core = null,

        // Convenience SQLite options (Engine delegates opening to sutramcore)
        db = null,
        dbPath = null,

        // Direct mode options
        schema = null,
        triggers = null,
        reports = null,

        // Optional explicit mode override ('managed' | 'direct')
        mode = null,

        // Optional request-scoped partition resolver: (req, tableName, action) => whereObj | null
        partitionResolver = null,
    } = {}) {

        const givenCore = core || sutram;

        if (givenCore) {
            if (typeof givenCore.table !== 'function' || (typeof givenCore.query !== 'function' && typeof givenCore.db?.prepare !== 'function')) {
                throw new Error(
                    '[sutramEngine] core/sutram must be a valid sutramcore or sutramcore-mysql instance'
                );
            }
            this.core = givenCore;
            this._sutram = givenCore;
            this.db = givenCore.db ?? null;
            this._ownsSutram = false;
        } else if (db || dbPath) {
            const { Sutram } = require('sutramcore');
            this.core = new Sutram({ db, dbPath, schema: schema || {} });
            this._sutram = this.core;
            this.db = this.core.db;
            this._ownsSutram = true;
        } else {
            throw new Error(
                '[sutramEngine] One of these is required:\n' +
                '  core / sutram — sutramcore Sutram OR sutramcore-mysql MySQLSutram instance\n' +
                '  db            — better-sqlite3 Database instance\n' +
                '  dbPath        — path to SQLite file'
            );
        }

        // ── detect mode ───────────────────────────────────────
        // managed → schema lives in sys_ tables (default when schema is empty / omitted)
        // direct  → schema provided directly by caller
        if (mode === 'direct' || mode === 'managed') {
            this._mode = mode;
        } else if (schema || (givenCore && Object.keys(givenCore.schema || {}).length > 0)) {
            this._mode = 'direct';
        } else {
            this._mode = 'managed';
        }

        // ── store direct-mode config ──────────────────────────
        this._directSchema = schema;
        this._directTriggers = triggers ?? [];
        this._directReports = reports ?? [];

        // ── internal state ────────────────────────────────────
        this._schema = {};
        this._tableCache = {};
        this._schemaVersion = 0;
        this._defaultRouter = null;
        this._partitionResolver = typeof partitionResolver === 'function' ? partitionResolver : null;
        this._tableHandlers = {};

        // ── sub-managers (all operate uniformly through Engine / Core) ─
        this.trigger = new TriggerManager(this);
        this.triggers = this.trigger;
        this.report = new ReportManager(this);
        this.reports = this.report;
        this.schema = new SchemaManager(this.db, () => this.rebootstrap(), this);
        this.ui = new UiManager(this);
        this.reminder = new ReminderManager(this);
        this.reminders = this.reminder;
        this.auth = new AuthManager(this);
        this.filters = new FilterManager(this);
        this.filter = this.filters;
    }

    // Polymorphic Core metadata getters (zero dialect branching)
    get dialect() { return this.core?.dialect || 'sqlite'; }
    get _dialect() { return this.dialect; }
    get _adapter() { return this.core?.adapter || null; }
    get dbName() { return this.core?.dbName || 'active'; }
    get inTransaction() { return Boolean(this.core?.inTransaction); }

    // ─────────────────────────────────────────────────────────
    // INIT — Uniform Async Lifecycle (SQLite, MySQL, or any DB)
    // Always call: await new SutramEngine(...).init()
    // ─────────────────────────────────────────────────────────

    async init() {
        if (typeof this.core.connect === 'function' && !this._ownsSutram) {
            if (this.core.dialect === 'mysql' && !this.core.adapter?.pool) {
                await this.core.connect();
            }
        }

        const migrator = new SysMigrator(this.core);
        await migrator.run();

        await this.rebootstrap();
        console.log(`[sutramEngine] Ready — dialect: ${this.dialect}, mode: ${this._mode}`);
        return this;
    }

    // ─────────────────────────────────────────────────────────
    // REBOOTSTRAP — Uniform Async Schema & Manager Sync
    // ─────────────────────────────────────────────────────────

    async rebootstrap() {
        if (this._mode === 'direct') {
            await this._rebootstrapDirect();
        } else {
            await this._rebootstrapManaged();
        }

        this._schemaVersion += 1;
        const count = Object.keys(this._schema || {}).length;
        console.log(`[sutramEngine] Bootstrapped — ${count} table(s), dialect: ${this.dialect}, mode: ${this._mode}`);
    }

    async _rebootstrapDirect() {
        if (this._ownsSutram) {
            if (!this._directSchema) {
                throw new Error(
                    '[sutramEngine] Direct mode requires schema.\n' +
                    'Pass schema to constructor or use managed mode.'
                );
            }
            this._schema = this._directSchema;
            this.core.setSchema(this._schema);

            await this.trigger.loadFromArray(this._directTriggers);
            await this.report.loadFromArray(this._directReports);
        } else {
            this._schema = this.core.schema;
            this.trigger.loadFromArray(this._directTriggers);
            if (this.core.report && typeof this.core.report.loadFromArray === 'function') {
                if (this._directReports?.length) this.core.report.loadFromArray(this._directReports);
            } else {
                this.report.loadFromArray(this._directReports);
            }
        }

        this._tableCache = {};
    }

    async _rebootstrapManaged() {
        const builder = new BootstrapBuilder(this.core);
        this._schema = await builder.build();
        this.core.setSchema(this._schema);
        this._sutram = this.core;
        this._tableCache = {};

        await this.trigger.load();
        await this.report.load();
        await this.reminder.load();
        if (this.core.report && typeof this.core.report.load === 'function') {
            try { await this.core.report.load(); } catch {}
        }
    }

    // Backward-compatible alias
    async _rebootstrapManagedAsync() {
        return await this._rebootstrapManaged();
    }

    // ─────────────────────────────────────────────────────────
    // TABLE — get a cached BaseTable instance
    //
    // Pattern 1: returns same instance as sewa.table(name)
    //            because this._sutram === sewa
    // Pattern 2/3: returns engine's own cached instance
    // ─────────────────────────────────────────────────────────

    table(tableName) {
        if (!this._sutram) {
            throw new Error('[sutramEngine] Call engine.init() before engine.table()');
        }
        // delegate to sutram instance — it handles its own cache
        return this._sutram.table(tableName);
    }

    // ─────────────────────────────────────────────────────────
    // TRIGGER-AWARE CRUD (Uniform Async Footprint + Rule 13 Tx)
    // ─────────────────────────────────────────────────────────

    /**
     * Registers custom business-logic handlers for a table across ALL Sutram entry points:
     * programmatic `engine.*()` calls, `/api/:table` CRUD endpoints, and `/_sutram/excel/*`.
     *
     * Supported handlers:
     *
     * 1. `select({ tableName, req, engine, action, query, column, where, tableConfig })`
     *    SQL Pushdown restriction hook applied BEFORE reads (`search`, `distinct`, `searchOmni`,
     *    `/api/:table`, `/api/:table/:id`, `/_sutram/excel/data/:table`, `/_sutram/excel/filter-values`,
     *    and `/_sutram/excel/ref-data`).
     *    Sutram automatically enforces partition, ownership, Superior Default Filters, Excel column
     *    filters (`_filters`), Omni/search queries (`_search`), sorting, pagination, distinct counts,
     *    FK joins, and column password masking ON TOP OF your restriction.
     *
     *    Return any combination of (combined via logical `AND`), or `null` for no restriction:
     *    - `{ where: { active: 1 } }`                  — structured column filters / operators
     *    - `{ sql: 't.id IN (...)', params: [1] }`     — parameterized SQL predicate (prefer unquoted `table.col` for SQLite+MySQL portability)
     *    - `{ clauses: [{ sql, params }] }`            — multiple parameterized SQL predicates
     *    - `{ defaultFilters: [{ filter_expr: ... }] }` — extra SuperiorFilterEnforcer rules/expressions
     *    - `{ deny: true, error, statusCode: 403 }`    — reject read access cleanly
     *    - Shorthand: returning `{ col: val }` directly is treated as `{ where: { col: val } }`.
     *
     * 2. `insert({ row, tableName, req, engine, tableConfig, defaultInsert })`
     *    Runs instead of standard DB insert. Call `defaultInsert(nextRow?)` to execute Engine's
     *    standard transaction + SQL triggers + core insert cleanly without re-triggering handlers.
     *
     * 3. `update({ id, where, row, existingRow, tableName, req, engine, tableConfig, defaultUpdate })`
     *    Runs instead of standard DB update. Call `defaultUpdate(nextRow?, nextWhere?)` for standard write.
     *
     * 4. `delete({ id, where, existingRow, existingRows, tableName, req, engine, tableConfig, defaultDelete })`
     *    Runs instead of standard FK check + delete. Call `defaultDelete(nextWhere?)` for standard delete.
     *
     * Any write handler may reject softly by returning `{ status: 'rejected', statusCode?: number, error: string }`.
     *
     * @param {string} tableName
     * @param {Object|null} handlers - Pass `null` to clear handlers for the table.
     * @returns {Engine}
     */
    setTableHandlers(tableName, handlers = null) {
        if (!tableName) return this;
        if (handlers && typeof handlers === 'object') {
            this._tableHandlers[tableName] = { ...(this._tableHandlers[tableName] || {}), ...handlers };
        } else {
            delete this._tableHandlers[tableName];
        }
        return this;
    }

    getTableHandlers(tableName) {
        return (tableName && this._tableHandlers[tableName]) ? this._tableHandlers[tableName] : null;
    }

    /**
     * Resolves and normalizes SQL pushdown restrictions from `handlers.select`.
     * Throws 403 Error if the handler explicitly returns `{ deny: true }`.
     *
     * @param {string} tableName
     * @param {Object} [ctx]
     * @returns {Promise<{ where: Object|null, clauses: Array<{sql: string, params: Array}>, defaultFilters: Array }|null>}
     */
    async resolveTableSelectScope(tableName, ctx = {}) {
        if (!tableName || ctx.skipHandlers) return null;
        const selectFn = this._tableHandlers[tableName]?.select;
        if (typeof selectFn !== 'function') return null;

        const raw = await selectFn({
            tableName,
            req: ctx.req || null,
            engine: this,
            action: ctx.action || 'view',
            query: ctx.query || '',
            column: ctx.column || null,
            where: ctx.where || null,
            tableConfig: ctx.tableConfig || null
        });

        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;

        if (raw.deny === true) {
            const err = new Error(raw.error || `Access Denied to "${tableName}"`);
            err.statusCode = raw.statusCode || 403;
            throw err;
        }

        const envelopeKeys = new Set(['where', 'sql', 'params', 'clauses', 'defaultFilters', 'deny', 'error', 'statusCode']);
        const hasEnvelopeKey = Object.keys(raw).some(k => envelopeKeys.has(k));

        const where = hasEnvelopeKey
            ? (raw.where && typeof raw.where === 'object' ? raw.where : null)
            : raw;

        const clauses = [];
        if (typeof raw.sql === 'string' && raw.sql.trim()) {
            clauses.push({
                sql: raw.sql.trim(),
                params: Array.isArray(raw.params) ? raw.params : []
            });
        }
        if (Array.isArray(raw.clauses)) {
            for (const c of raw.clauses) {
                if (c && typeof c.sql === 'string' && c.sql.trim()) {
                    clauses.push({
                        sql: c.sql.trim(),
                        params: Array.isArray(c.params) ? c.params : []
                    });
                }
            }
        }

        const defaultFilters = Array.isArray(raw.defaultFilters) ? raw.defaultFilters : [];

        if (!where && clauses.length === 0 && defaultFilters.length === 0) {
            return null;
        }

        return { where, clauses, defaultFilters };
    }

    async insert(tableName, data, fullOrOpts = true) {
        const opts = (fullOrOpts && typeof fullOrOpts === 'object')
            ? fullOrOpts
            : { full: fullOrOpts !== false };
        const full = opts.full !== false;

        const customInsert = !opts.skipHandlers ? this._tableHandlers[tableName]?.insert : null;
        if (typeof customInsert === 'function') {
            return await customInsert({
                row: data,
                tableName,
                req: opts.req || null,
                engine: this,
                tableConfig: opts.tableConfig || null,
                defaultInsert: (nextData = data, nextOpts = {}) =>
                    this.insert(tableName, nextData, { ...opts, ...nextOpts, skipHandlers: true })
            });
        }

        const tbl = this.table(tableName);
        const pk = tbl.pkName || '_id';
        const needTx = !this.core.inTransaction;
        let id;
        try {
            if (needTx) await this.core.begin();
            id = await tbl.insert(data, false);
            const newRow = await tbl.getOne({ [pk]: id }, { full: false });
            await this.trigger.execute(tableName, 'INSERT', newRow, null);
            if (needTx) await this.core.commit();
        } catch (err) {
            if (needTx && this.core.inTransaction) await this.core.rollback();
            throw err;
        }
        return full ? await tbl.getById(id) : id;
    }

    async update(tableName, data, where, fullOrOpts = true) {
        const opts = (fullOrOpts && typeof fullOrOpts === 'object')
            ? fullOrOpts
            : { full: fullOrOpts !== false };
        const full = opts.full !== false;

        const tbl = this.table(tableName);
        const pk = tbl.pkName || '_id';
        const id = (typeof where === 'object' && where !== null) ? (where[pk] ?? where._id ?? where.id ?? null) : null;
        const oldRow = id ? await tbl.getOne({ [pk]: id }, { full: false }) : null;

        const customUpdate = !opts.skipHandlers ? this._tableHandlers[tableName]?.update : null;
        if (typeof customUpdate === 'function') {
            return await customUpdate({
                id,
                where,
                row: data,
                existingRow: oldRow,
                tableName,
                req: opts.req || null,
                engine: this,
                tableConfig: opts.tableConfig || null,
                defaultUpdate: (nextData = data, nextWhere = where, nextOpts = {}) =>
                    this.update(tableName, nextData, nextWhere, { ...opts, ...nextOpts, skipHandlers: true })
            });
        }

        const needTx = !this.core.inTransaction;
        let result;
        try {
            if (needTx) await this.core.begin();
            result = await tbl.update(data, where, false);
            const resolvedId = id ?? result;
            const newRow = resolvedId ? await tbl.getOne({ [pk]: resolvedId }, { full: false }) : null;
            await this.trigger.execute(tableName, 'UPDATE', newRow, oldRow);
            if (needTx) await this.core.commit();
        } catch (err) {
            if (needTx && this.core.inTransaction) await this.core.rollback();
            throw err;
        }

        return full && (result ?? id) ? await tbl.getById(result ?? id) : (result ?? id);
    }

    async updateById(tableName, data, id, fullOrOpts = true) {
        const tbl = this.table(tableName);
        const pk = tbl.pkName || '_id';
        return await this.update(tableName, data, { [pk]: id }, fullOrOpts);
    }

    async delete(tableName, where, opts = {}) {
        const tbl = this.table(tableName);
        const pk = tbl.pkName || '_id';
        const oldRows = await tbl.getAll(where, { full: false });

        const customDelete = !opts?.skipHandlers ? this._tableHandlers[tableName]?.delete : null;
        if (typeof customDelete === 'function') {
            const firstId = (typeof where === 'object' && where !== null)
                ? (where[pk] ?? where._id ?? where.id ?? oldRows[0]?.[pk] ?? null)
                : null;
            return await customDelete({
                id: firstId,
                where,
                existingRows: oldRows,
                existingRow: oldRows[0] || null,
                tableName,
                req: opts?.req || null,
                engine: this,
                tableConfig: opts?.tableConfig || null,
                defaultDelete: (nextWhere = where, nextOpts = {}) =>
                    this.delete(tableName, nextWhere, { ...(opts || {}), ...nextOpts, skipHandlers: true })
            });
        }

        // STRICT DML FOREIGN KEY INTEGRITY CHECK
        if (oldRows.length > 0 && this.schema && typeof this.schema.getReferencingConstraints === 'function') {
            const refs = await this.schema.getReferencingConstraints(tableName);
            for (const ref of refs) {
                const targetCol = ref.ref_col || tbl.pkName || '_id';
                const targetVals = [...new Set(
                    oldRows.map(r => r[targetCol]).filter(v => v !== null && v !== undefined)
                )];
                if (targetVals.length === 0) continue;

                const placeholders = targetVals.map(() => '?').join(', ');
                try {
                    const hit = await this.core.queryOne(
                        `SELECT COUNT(*) as c FROM ${this.core.quoteId(ref.table_name)} WHERE ${this.core.quoteId(ref.column_name)} IN (${placeholders})`,
                        targetVals
                    );
                    if (hit && hit.c > 0) {
                        const err = new Error(
                            `Cannot delete record from "${tableName}": ${hit.c} linked record(s) exist in "${ref.table_name}" (column: ${ref.column_name}). Delete or update those record(s) in "${ref.table_name}" first.`
                        );
                        err.statusCode = 409;
                        throw err;
                    }
                } catch (checkErr) {
                    if (checkErr.statusCode === 409) throw checkErr;
                }
            }
        }

        const needTx = !this.core.inTransaction;
        try {
            if (needTx) await this.core.begin();
            const count = await tbl.delete(where);
            for (const oldRow of oldRows) {
                await this.trigger.execute(tableName, 'DELETE', null, oldRow);
            }
            if (needTx) await this.core.commit();
            return count;
        } catch (err) {
            if (needTx && this.core.inTransaction) await this.core.rollback();
            if (err && /FOREIGN KEY constraint failed|a foreign key constraint fails/i.test(err.message || '')) {
                const fkErr = new Error(
                    `Cannot delete record from "${tableName}": it is still referenced by another table. Delete the referencing record(s) first.`
                );
                fkErr.statusCode = 409;
                throw fkErr;
            }
            throw err;
        }
    }

    async deleteById(tableName, id, opts = {}) {
        const tbl = this.table(tableName);
        const pk = tbl.pkName || '_id';
        return await this.delete(tableName, { [pk]: id }, opts);
    }

    // ─────────────────────────────────────────────────────────
    // PROCEDURE — public API
    // ─────────────────────────────────────────────────────────

    procedure(name) {
        return this.report.procedure(name);
    }

    // ─────────────────────────────────────────────────────────
    // PASS-THROUGH QUERIES — Uniform Async Footprint
    // ─────────────────────────────────────────────────────────

    async getById(tableName, id) { return await this.table(tableName).getById(id); }
    async getOne(tableName, where, opts) { return await this.table(tableName).getOne(where, opts); }
    async getAll(tableName, where, opts) { return await this.table(tableName).getAll(where, opts); }
    async count(tableName, where) { return await this.table(tableName).count(where); }

    async max(tableName, column) {
        const qTbl = this.core.quoteId(tableName);
        const qCol = this.core.quoteId(column);
        const row = await this.core.queryOne(`SELECT MAX(${qCol}) as last FROM ${qTbl}`);
        return row?.last ?? 0;
    }

    /**
     * Unified single-table search, filtering, sorting, and pagination.
     * Enforces Select Pushdown handlers + Partition + Superior Default Filters + Ownership
     * via FilterManager, and delegates all SQL compilation strictly to sutramcore.
     */
    async search(tableName, query = '', { where = {}, limit = 100, offset = 0, full = true, orderBy = null, userContext = null, requireCriteria = false, req = null, skipHandlers = false } = {}) {
        return await this.filters.searchTable(tableName, query, {
            where,
            limit,
            offset,
            full,
            orderBy,
            userContext,
            requireCriteria,
            req,
            skipHandlers
        });
    }

    /**
     * Unified multi-table Omni-Search (Ctrl+K Spotlight).
     */
    async searchOmni(opts = {}) {
        return await this.filters.searchOmni(opts);
    }

    /**
     * Registers a request-scoped partition resolver:
     * `(req, tableName, action) => { column: value, ... } | null`
     * Automatically filters columns against the active table schema so tables
     * without the partition column (e.g. shared master tables) remain unaffected.
     */
    setPartitionResolver(fn) {
        this._partitionResolver = typeof fn === 'function' ? fn : null;
        return this;
    }

    async resolvePartitionWhere(req, tableName, action = 'view', localResolver = null) {
        let raw = null;
        if (typeof localResolver === 'function') {
            raw = await localResolver(req, tableName, action);
        } else if (req?.sutramPartitionWhere !== undefined) {
            raw = typeof req.sutramPartitionWhere === 'function'
                ? await req.sutramPartitionWhere(tableName, req, action)
                : req.sutramPartitionWhere;
        } else if (typeof this._partitionResolver === 'function') {
            raw = await this._partitionResolver(req, tableName, action);
        }
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
        const tblCols = this._schema?.[tableName]?.columns || null;
        const clean = {};
        for (const [k, v] of Object.entries(raw)) {
            if (v === undefined) continue;
            if (tblCols && !tblCols[k]) continue;
            clean[k] = v;
        }
        return Object.keys(clean).length > 0 ? clean : null;
    }

    mergeScopedWhere(baseWhere = {}, ownFilter = null, partitionWhere = null) {
        const merged = (baseWhere && typeof baseWhere === 'object' && !Array.isArray(baseWhere))
            ? { ...baseWhere }
            : {};
        if (partitionWhere && typeof partitionWhere === 'object') {
            for (const [k, v] of Object.entries(partitionWhere)) {
                if (v !== undefined) merged[k] = v;
            }
        }
        return (ownFilter && this.auth)
            ? this.auth.applyOwnershipWhere(merged, ownFilter)
            : merged;
    }

    matchesPartition(row, partitionWhere) {
        if (!partitionWhere || typeof partitionWhere !== 'object') return true;
        if (!row || typeof row !== 'object') return false;
        for (const [k, expected] of Object.entries(partitionWhere)) {
            if (expected === undefined) continue;
            const actual = row[k];
            if (Array.isArray(expected)) {
                if (!expected.some(v => String(v) === String(actual))) return false;
            } else if (expected === null) {
                if (actual !== null && actual !== undefined) return false;
            } else if (String(actual) !== String(expected)) {
                return false;
            }
        }
        return true;
    }

    async distinct(tableName, column, { where = {}, userContext = null, limit = null, orderBy = null, req = null, skipHandlers = false } = {}) {
        return await this.filters.getDistinctValues(tableName, column, { where, userContext, limit, orderBy, req, skipHandlers });
    }

    // ─────────────────────────────────────────────────────────
    // IMPORT / EXPORT
    // ─────────────────────────────────────────────────────────

    async importAll(opts = {}) {
        const { ui, ...rest } = opts;
        this._assertManagedForImport('importAll');
        await this.schema.importAll(rest);
        if (ui) await this.ui.importUi(ui);
    }

    async importSchema(meta) {
        this._assertManagedForImport('importSchema');
        return await this.schema.importSchema(meta);
    }

    async importTriggers(list) {
        this._assertManagedForImport('importTriggers');
        return await this.schema.importTriggers(list);
    }

    async importReports(list) {
        this._assertManagedForImport('importReports');
        return await this.schema.importReports(list);
    }

    async exportAll() { return await this.schema.exportAll(); }
    async exportSchema() { return await this.schema.exportSchema(); }
    async exportTriggers() { return await this.schema.exportTriggers(); }
    async exportReports() { return await this.schema.exportReports(); }

    // ─────────────────────────────────────────────────────────
    // TRANSACTIONS — delegated purely to Core
    // ─────────────────────────────────────────────────────────

    async transaction(fn) {
        return await this.core.transaction(fn);
    }
    async begin() {
        return await this.core.begin();
    }
    async commit() {
        return await this.core.commit();
    }
    async rollback() {
        return await this.core.rollback();
    }

    // ─────────────────────────────────────────────────────────
    // MODULE MIGRATIONS, META STORAGE & INTROSPECTION VIA ENGINE
    // (Allows modules like sutramExcel to migrate & store metadata
    //  with zero direct SQLite / MySQL / sutramcore access)
    // ─────────────────────────────────────────────────────────

    async getMeta(key, defaultValue = null) {
        try {
            const row = await this.core.queryOne(
                `SELECT ${this.core.quoteId('value')} as val FROM sys_meta WHERE ${this.core.quoteId('key')} = ?`,
                [key]
            );
            return row ? row.val : defaultValue;
        } catch {
            return defaultValue;
        }
    }

    async setMeta(key, value) {
        await this.core.upsert('sys_meta', ['key'], {
            key: String(key),
            value: typeof value === 'string' ? value : JSON.stringify(value)
        });
        return true;
    }

    /**
     * Declarative migration runner for ecosystem modules (e.g. sutramExcel).
     * Modules declare versioned schema steps; Engine handles version tracking & Core DDL.
     */
    async migrateSystemModule(metaKey, versions = []) {
        if (!metaKey || !Array.isArray(versions) || versions.length === 0) return;

        const currentVersion = parseInt(String(await this.getMeta(metaKey, '0')), 10) || 0;
        const targetVersion = versions.length;
        if (currentVersion >= targetVersion) return;

        for (let v = currentVersion; v < targetVersion; v++) {
            const steps = Array.isArray(versions[v]) ? versions[v] : [versions[v]];
            for (const step of steps) {
                if (step.action === 'ensureTable' && step.table) {
                    await this.schema.ensureSystemTable(step.table);
                } else if (step.action === 'upsert' && step.table_name && step.data) {
                    await this.core.upsert(step.table_name, step.conflictCols || [], step.data);
                } else if (step.action === 'addColumn' && step.table_name && step.column) {
                    try { await this.core.addColumn(step.table_name, step.column); } catch {}
                } else if (typeof step === 'string') {
                    await this.core.run(step);
                }
            }
            await this.setMeta(metaKey, String(v + 1));
            console.log(`[sutramEngine] ✓ Module "${metaKey}" migration v${v + 1} applied`);
        }

        await this.rebootstrap();
    }

    async purgeSutram() {
        return await this.core.purgeSutram();
    }

    async introspect() {
        return await this.core.introspect();
    }

    async getViews() {
        return await this.core.listViews();
    }

    async inspectTable(tableName) {
        return await this.core.inspectTable(tableName);
    }

    async listPhysicalTables() {
        return await this.core.listPhysicalTables();
    }

    async importUi(uiConfig) {
        return await this.ui.importUi(uiConfig);
    }

    router(options = null) {
        if (!options) {
            if (!this._defaultRouter) {
                this._defaultRouter = buildRouter(this);
            }
            return this._defaultRouter;
        }
        return buildRouter(this, options);
    }

    // ─────────────────────────────────────────────────────────
    // RAW QUERY COMPATIBILITY — Always routed through Engine → Core
    // ─────────────────────────────────────────────────────────

    async query(sql, params = []) {
        return await this.core.query(sql, params);
    }

    async queryOne(sql, params = []) {
        return await this.core.queryOne(sql, params);
    }

    async run(sql, params = []) {
        return await this.core.run(sql, params);
    }

    async upsert(tableName, conflictCols = [], data = {}) {
        return await this.core.upsert(tableName, conflictCols, data);
    }

    prepare(sql) {
        if (typeof this.core.prepare === 'function') {
            return this.core.prepare(sql);
        }
        const core = this.core;
        return {
            all: (...params) => core.query(sql, params.flat()),
            get: (...params) => core.queryOne(sql, params.flat()),
            run: (...params) => core.run(sql, params.flat()),
        };
    }

    // ─────────────────────────────────────────────────────────
    // PRIVATE
    // ─────────────────────────────────────────────────────────

    _assertManagedForImport(method) {
        if (this._mode !== 'managed') {
            throw new Error(
                `[sutramEngine] ${method}() is only available in managed mode.\n` +
                `Current mode: "${this._mode}"\n` +
                `Managed mode: new SutramEngine({ db | dbPath }) — no schema in constructor.`
            );
        }
    }
}

module.exports = Engine;
