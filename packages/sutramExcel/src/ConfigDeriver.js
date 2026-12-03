// src/ConfigDeriver.js
// ─────────────────────────────────────────────────────────────
// Derives Excel import config automatically from sutramCore
// BaseTable schema. Developer sirf extra config deta hai.
//
// Auto-derived from schema:
//   col.id()        → skip (auto)
//   col.string()    → { type: 'string' }
//   col.number()    → { type: 'number' }
//   col.boolean()   → { type: 'boolean' }
//   col.json()      → { type: 'json' }
//   col.required()  → not_null: true
//   col.ref()       → ref_table, ref_field, ref_data
//
// Developer extend config:
//   headers: {
//     purchase_date: { type: 'date', alt_names: ['date','तारीख'] },
//     item_id:       { type: 'mix' },
//   }
// ─────────────────────────────────────────────────────────────

'use strict';

class ConfigDeriver {

    constructor(engine = null) {
        this.engine = engine;
    }

    // ─────────────────────────────────────────────────────────
    // DERIVE — main entry point
    // tableInstance = sutramCore BaseTable or table name string
    // extend        = developer's extra config
    // ─────────────────────────────────────────────────────────

    derive(tableInstance, extend = {}) {
        let tbl = tableInstance;
        if (typeof tableInstance === 'string' && this.engine) {
            try { tbl = this.engine.table(tableInstance); } catch {}
        }
        const tableName = tbl?.tableName || (typeof tableInstance === 'string' ? tableInstance : '');
        const columns   = tbl?.columns ?? {};
        const headers   = [];

        for (const [colName, def] of Object.entries(columns)) {

            // skip primary key — auto set by DB
            if (def.pk || def.type === 'id') continue;

            // base from schema
            const base = this._fromColumn(colName, def);

            // merge with developer extend
            const ext = extend.headers?.[colName] ?? {};
            const merged = this._merge(base, ext);

            headers.push(merged);
        }

        const autoDateCols = headers
            .filter(h => h.type === 'date' || h.type === 'datetime')
            .map(h => h.col_name);
        const mergedDateCols = [...new Set([...(extend.dateColumns ?? []), ...autoDateCols])];

        const readOnly  = Boolean(extend.readOnly);
        const canEdit   = readOnly ? false : (extend.canEdit !== undefined ? Boolean(extend.canEdit) : true);
        const canImport = readOnly ? false : (extend.canImport !== undefined ? Boolean(extend.canImport) : canEdit);
        const canDelete = readOnly ? false : (extend.canDelete !== undefined ? Boolean(extend.canDelete) : canEdit);

        return {
            table:          tableName,
            display_name:   extend.display_name ?? tableName,
            headers,
            duplicateOn:    extend.duplicateOn    ?? [],
            fullDuplicateOn:extend.fullDuplicateOn ?? [],
            canUpdate:      extend.canUpdate       ?? false,
            readOnly,
            canEdit,
            canImport,
            canDelete,
            autoIncrement:  extend.autoIncrement   ?? [],
            jsonColumns:    extend.jsonColumns      ?? [],
            booleanColumns: extend.booleanColumns   ?? [],
            dateColumns:    mergedDateCols,
            autoSet:        extend.autoSet          ?? {},
        };
    }

    // ─────────────────────────────────────────────────────────
    // FROM COLUMN — schema col → base header config
    // ─────────────────────────────────────────────────────────

    _fromColumn(colName, def) {
        const isPk = colName === '_id' || def.is_pk === 1 || def.pk === true || def.primaryKey === true;
        const base = {
            col_name:  colName,
            name:      colName,
            alt_names: [colName],
            not_null:  !isPk && (def.required === true || def.notNull === true),
            is_pk:     isPk,
            type:      this._mapType(def),
        };

        // hasOne FK — col.ref()
        if (def.ref) {
            const [refTable, refCol] = def.ref.split('.');
            const refAs  = def.as ?? refTable;
            const select = def.select;
            const refData = Array.isArray(select) ? select[0]
                          : (select && select !== '*') ? select
                          : null;

            base.ref_table = refTable;
            base.ref_field = colName;          // category_id
            base.ref_as    = refAs;            // 'category'
            base.ref_data  = refData;          // 'name'
            base.ref_select = Array.isArray(select) ? select : (select && select !== '*' ? [select] : (refData ? [refData] : []));
            base.type      = 'ref';

            // col_name is category_id
            // name for Excel header → 'category' (without _id)
            base.name      = refAs;
            base.alt_names = [refAs, colName];
        }

        return base;
    }

    // ─────────────────────────────────────────────────────────
    // MAP TYPE — sutramCore type → excel type
    // ─────────────────────────────────────────────────────────

    _mapType(def) {
        const t = String(def.type ?? '').toLowerCase();
        if (t === 'boolean')  return 'boolean';
        if (t === 'json')     return 'json';
        if (t === 'number')   return 'number';
        if (t === 'date')     return 'date';
        if (t === 'datetime') return 'datetime';
        if (t === 'password') return 'password';
        return 'string';
    }

    // ─────────────────────────────────────────────────────────
    // MERGE — base + developer extend
    // Developer can add alt_names (append, not replace)
    // Developer can override type (e.g. 'date', 'mix', 'array')
    // Developer can override not_null
    // ─────────────────────────────────────────────────────────

    _merge(base, ext) {
        if (!ext || Object.keys(ext).length === 0) return base;

        const merged = { ...base };

        // alt_names — append, not replace
        if (ext.alt_names?.length) {
            merged.alt_names = [
                ...new Set([...base.alt_names, ...ext.alt_names])
            ];
        }

        // type override (date, mix, array, unix_date)
        if (ext.type) merged.type = ext.type;

        // not_null override
        if (ext.not_null !== undefined) merged.not_null = ext.not_null;

        // ref overrides (rarely needed — schema usually has it)
        if (ext.ref_table)  merged.ref_table  = ext.ref_table;
        if (ext.ref_field)  merged.ref_field  = ext.ref_field;
        if (ext.ref_data)   merged.ref_data   = ext.ref_data;
        if (ext.ref_select) merged.ref_select = ext.ref_select;

        // name override
        if (ext.name) merged.name = ext.name;

        return merged;
    }
}

module.exports = ConfigDeriver;
