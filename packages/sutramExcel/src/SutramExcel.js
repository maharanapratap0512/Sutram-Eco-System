// src/SutramExcel.js
// ─────────────────────────────────────────────────────────────
// Main class — entry point for sutramexcel.
//
// Usage:
//   const { SutramExcel } = require('sutramexcel');
//   const excel = new SutramExcel(engine);
//
//   excel.register(engine.table('product'), {
//     headers: {
//       purchase_date: { type: 'date', alt_names: ['date', 'तारीख'] },
//       item_id:       { type: 'mix' },
//     },
//     autoSet: {
//       is_xl:   1,
//       dept_id: (req) => req.deptId,
//     },
//     duplicateOn:   ['mm_id', 'item_id', 'purchase_date'],
//     autoIncrement: ['voucher_no', 'bunch_no'],
//   });
//
//   app.use('/excel', excel.router());
// ─────────────────────────────────────────────────────────────

'use strict';

const ExcelMigrator = require('./ExcelMigrator');
const DictionaryManager = require('./DictionaryManager');
const ConfigDeriver = require('./ConfigDeriver');
const ExcelImporter = require('./ExcelImporter');
const buildExcelRouter = require('./ExcelRouter');

class SutramExcel {

    constructor(engine, options = {}) {
        if (!engine) throw new Error('[sutramexcel] SutramExcel requires engine instance');

        const opts = (options && typeof options === 'object') ? options : {};
        const isStrict = opts.strictWhitelist === true || opts.autoRegister === false;

        this.engine = engine;
        this.options = opts;
        this.strictWhitelist = isStrict;
        this.autoRegister = !isStrict;
        this.allowUnregisteredRefTables = opts.allowUnregisteredRefTables !== false;
        this._configs = {};   // { tableName: derivedConfig }
        this._customConfigs = {};
        this._syncedSchemaVersion = -1;
        this._deriver = new ConfigDeriver(engine);
        this._migrator = new ExcelMigrator(engine);

        // init managers — strictly via sutramEngine (zero direct DB access)
        this._dictionary = new DictionaryManager(engine);
        this._importer = new ExcelImporter(engine, this._dictionary, this.options);
        this._initPromise = null;

        console.log(`[sutramexcel] Ready (mode: ${this.strictWhitelist ? 'strict-whitelist' : 'auto-register'})`);
    }

    async init() {
        if (!this._initPromise) {
            this._initPromise = this._migrator.run().catch(err => {
                this._initPromise = null;
                console.warn('[sutramexcel] Migration warning:', err.message);
            });
        }
        await this._initPromise;
        return this;
    }

    async ensureReady() {
        if (this._initPromise) {
            await this._initPromise;
        } else {
            await this.init();
        }
    }

    // ─────────────────────────────────────────────────────────
    // REGISTER — whitelist a table for Excel import
    //
    // tableInstance — sutramCore BaseTable (engine.table('product'))
    // config        — optional extra config (all optional)
    //
    // config.headers         — per-column extensions
    // config.autoSet         — auto-set values on import
    //   literals:  { is_xl: 1, active: 1 }
    //   from req:  { dept_id: (req) => req.deptId }
    // config.duplicateOn     — columns to check for duplicates
    // config.fullDuplicateOn — columns for exact duplicate check
    // config.canUpdate       — allow update on duplicate
    // config.autoIncrement   — columns to auto-increment
    // config.jsonColumns     — JSON stringify before insert
    // config.booleanColumns  — boolean → 0/1 before insert
    // config.dateColumns     — date columns (explicit override)
    // config.display_name    — display name in table list
    // config.readOnly        — disable edit/import/delete in UI & router
    // config.canEdit/canImport/canDelete — fine-grained table policy flags
    // config.handlers        — forwarded to engine.setTableHandlers(table, handlers)
    //                          { select, insert, update, delete }
    // ─────────────────────────────────────────────────────────

    register(tableInstance, config = {}) {
        if (!tableInstance?.tableName) {
            throw new Error(
                '[sutramexcel] register() requires a BaseTable instance.\n' +
                'Use: excel.register(engine.table("product"), config)'
            );
        }

        this._customConfigs[tableInstance.tableName] = config;
        if (config?.handlers && typeof config.handlers === 'object' && typeof this.engine.setTableHandlers === 'function') {
            this.engine.setTableHandlers(tableInstance.tableName, config.handlers);
        }
        const derived = this._deriver.derive(tableInstance, config);
        this._configs[tableInstance.tableName] = derived;

        console.log(`[sutramexcel] ✓ Registered: ${tableInstance.tableName}`);
        return this; // chainable
    }

    unregister(tableName) {
        if (tableName && this._configs[tableName]) {
            delete this._configs[tableName];
            delete this._customConfigs[tableName];
            if (typeof this.engine?.setTableHandlers === 'function') {
                this.engine.setTableHandlers(tableName, null);
            }
            console.log(`[sutramexcel] ✓ Unregistered: ${tableName}`);
        }
        return this;
    }

    getHandlers(tableName) {
        return typeof this.engine?.getTableHandlers === 'function'
            ? this.engine.getTableHandlers(tableName)
            : null;
    }

    isRegistered(tableName) {
        return Boolean(tableName && this._configs[tableName]);
    }

    isReferenceTableAllowed(tableName) {
        if (!tableName) return false;
        if (this.autoRegister || this._configs[tableName]) return true;
        if (!this.allowUnregisteredRefTables) return false;
        return Object.values(this._configs).some(cfg =>
            (cfg?.headers || []).some(h => h.ref_table === tableName)
        );
    }

    async _refreshRegisteredConfig(tableName) {
        const tbl = this.engine.table(tableName);
        if (!tbl) return;
        const custom = { ...(this._customConfigs[tableName] || {}) };
        if (!custom.display_name && this.engine.ui?.getTableSchema) {
            try {
                const ui = await this.engine.ui.getTableSchema(tableName);
                if (ui?.display_name) custom.display_name = ui.display_name;
            } catch {}
        }
        this._configs[tableName] = this._deriver.derive(tbl, custom);
    }

    async syncWithEngine(force = false) {
        const schema = this.engine?._schema;
        if (!schema) return;
        const currentVersion = this.engine._schemaVersion ?? 0;
        if (!force && this._syncedSchemaVersion === currentVersion) return;

        const activeNames = new Set(
            Object.keys(schema).filter(t => !t.startsWith('sys_') && !t.startsWith('xls_') && !t.startsWith('sqlite_'))
        );

        for (const existing of Object.keys(this._configs)) {
            if (!activeNames.has(existing)) {
                this.unregister(existing);
            }
        }

        const targets = this.strictWhitelist
            ? Object.keys(this._configs).filter(t => activeNames.has(t))
            : Array.from(activeNames);

        for (const tableName of targets) {
            try {
                await this._refreshRegisteredConfig(tableName);
            } catch {}
        }

        this._syncedSchemaVersion = currentVersion;
    }

    // ─────────────────────────────────────────────────────────
    // ROUTER — returns Express router
    // Mount: app.use('/_sutram/excel', excel.router())
    //    or: app.use('/api', engine.router()) — excel routes at /_sutram/excel
    // ─────────────────────────────────────────────────────────

    router() {
        return buildExcelRouter(this);
    }

    // ─────────────────────────────────────────────────────────
    // DIRECT ACCESS — for custom logic
    // ─────────────────────────────────────────────────────────

    get dictionary() { return this._dictionary; }

    getConfig(tableName) {
        return this._configs[tableName] ?? null;
    }

    getRegisteredTables() {
        return Object.keys(this._configs);
    }
}

module.exports = SutramExcel;
