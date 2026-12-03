// src/RouterBuilder.js
// ─────────────────────────────────────────────────────────────
// Builds and returns the complete Express router for sutramEngine.
//
// Zero-config mount (standalone / embedded apps):
//   app.use('/api', engine.router());
//
// Optional host hooks (for multi-tenant platforms like sutramServer):
//   engine.router({
//     authMiddleware,
//     loginMiddleware,
//     adminMiddleware,
//     authorizeProjectAccess,
//     issueProjectToken,
//     issueUnmaskToken,
//     getProjectSlug,
//     onSchemaChange,
//     getExcelConfigs,
//   })
//
// Routes generated:
//   ── Engine config & reports ─────────────────────────────────
//   GET    /_sutram/menu
//   POST   /_sutram/reports/:name/run
//
//   ── Search & Omni-Search ────────────────────────────────────
//   POST   /_sutram/search/omni
//   GET    /_sutram/search/columns
//
//   ── Schema, UI Config, Triggers, Sutras, Filters, Users ─────
//   POST   /_sutram/schema/create-table
//   GET    /_sutram/schema/table-detail/:tableName
//   PUT    /_sutram/schema/tables/:tableName
//   DELETE /_sutram/schema/tables/:tableName
//   GET    /_sutram/schema/tables
//   GET    /_sutram/schema/catalog
//   GET    /_sutram/schema/reports
//   POST   /_sutram/schema/infer-column
//   POST   /_sutram/schema/preview-sql
//   GET    /_sutram/schema/table-config/:table
//   POST   /_sutram/schema/table-config/:table
//   GET    /_sutram/schema/triggers/:table
//   POST   /_sutram/schema/triggers
//   DELETE /_sutram/schema/triggers/:id
//   GET    /_sutram/schema/ui-sutras/:table
//   POST   /_sutram/schema/ui-sutras/:table
//   GET    /_sutram/schema/filters/:table
//   POST   /_sutram/schema/filters/:table
//   DELETE /_sutram/schema/filters/:table/:id
//   GET    /_sutram/schema/users
//   POST   /_sutram/schema/users
//   PUT    /_sutram/schema/users/:id
//   DELETE /_sutram/schema/users/:id
//   GET    /_sutram/schema/user-rights/:userId
//   POST   /_sutram/schema/user-rights/:userId
//   GET    /_sutram/schema/:table
//
//   ── Auth & Column Security (plus /_sutram/schema/auth/*) ───
//   POST   /_sutram/auth/login
//   POST   /_sutram/auth/auto-login
//   GET    /_sutram/auth/me
//   POST   /_sutram/auth/verify-unmask
//   POST   /_sutram/auth/set-column-security
//
//   ── Reminders & Smart Watchdog ──────────────────────────────
//   GET    /_sutram/reminders/rules
//   POST   /_sutram/reminders/rules
//   PUT    /_sutram/reminders/rules/:id
//   DELETE /_sutram/reminders/rules/:id
//   POST   /_sutram/reminders/test
//   GET    /_sutram/reminders/active
//   POST   /_sutram/reminders/evaluate
//   POST   /_sutram/reminders/snooze/:logId
//   POST   /_sutram/reminders/dismiss/:logId
//
//   ── Dynamic CRUD (one route set per table in schema) ────────
//   GET    /:table
//   GET    /:table/:id
//   POST   /:table
//   POST   /:table/query
//   PUT    /:table/:id
//   DELETE /:table/:id
// ─────────────────────────────────────────────────────────────

'use strict';

const crypto = require('crypto');
const AuthManager = require('./AuthManager');
const SchemaHeuristics = require('./SchemaHeuristics');

// Reserved _sutram prefix routes — must never fall into /:table CRUD
const RESERVED = ['_sutram'];

function isSystemTable(name) {
    return !name || name.startsWith('sys_') || name.startsWith('xls_') || name.startsWith('sqlite_');
}

function extractBearerOrHeader(req, headerName) {
    const direct = req?.headers?.[headerName];
    if (direct) return String(direct).trim();
    const auth = req?.headers?.authorization;
    if (auth && /^Bearer\s+/i.test(auth)) {
        return auth.replace(/^Bearer\s+/i, '').trim();
    }
    return '';
}

function createStandaloneTokenHelper(engine) {
    let cachedKey = null;

    async function getHmacKey() {
        if (cachedKey) return cachedKey;
        try {
            const existing = await engine.getMeta('sutram_router_hmac_secret');
            if (existing && /^[0-9a-f]{64}$/i.test(String(existing))) {
                cachedKey = Buffer.from(String(existing), 'hex');
                return cachedKey;
            }
            const generated = crypto.randomBytes(32);
            await engine.setMeta('sutram_router_hmac_secret', generated.toString('hex'));
            cachedKey = generated;
            return cachedKey;
        } catch {
            cachedKey = crypto.randomBytes(32);
            return cachedKey;
        }
    }

    async function sign(payload) {
        const key = await getHmacKey();
        const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
        const sig = crypto.createHmac('sha256', key).update(body).digest('base64url');
        return `${body}.${sig}`;
    }

    async function verify(token, expectedKind = null) {
        if (!token || typeof token !== 'string') return null;
        const dotIdx = token.indexOf('.');
        if (dotIdx <= 0) return null;
        const body = token.slice(0, dotIdx);
        const sig = token.slice(dotIdx + 1);
        if (!body || !sig) return null;
        try {
            const key = await getHmacKey();
            const expectedSig = crypto.createHmac('sha256', key).update(body).digest('base64url');
            const sigBuf = Buffer.from(sig, 'utf8');
            const expBuf = Buffer.from(expectedSig, 'utf8');
            if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) return null;
            const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
            if (!payload || typeof payload !== 'object') return null;
            if (payload.exp && Date.now() > Number(payload.exp)) return null;
            if (expectedKind && payload.kind !== expectedKind) return null;
            return payload;
        } catch {
            return null;
        }
    }

    return {
        async issueProjectToken(user) {
            const now = Date.now();
            return await sign({
                kind: 'project',
                uid: Number(user._id),
                username: user.username,
                role: user.role,
                iat: now,
                exp: now + 24 * 60 * 60 * 1000
            });
        },
        async issueUnmaskToken(user, table, column) {
            const now = Date.now();
            return await sign({
                kind: 'unmask',
                uid: Number(user?._id || 0),
                table: String(table || '*'),
                column: String(column || '*'),
                iat: now,
                exp: now + 30 * 60 * 1000
            });
        },
        async attachFromHeaders(req) {
            const projectToken = extractBearerOrHeader(req, 'x-project-token');
            if (!projectToken || !engine.auth) return;

            const claims = await verify(projectToken, 'project');
            if (!claims) return;

            const liveUser = await engine.auth.getUserByIdOrUsername(claims.uid);
            if (!liveUser || liveUser.active === 0) return;

            req.projectUser = liveUser;
            req.projectRights = await engine.auth.getUserRights(liveUser._id);
            req.unmaskedCols = new Set();

            const unmaskHeader = req.headers['x-unmask-tokens'] || req.headers['x-unmask-token'];
            if (unmaskHeader) {
                const tokens = String(unmaskHeader).split(',').map(s => s.trim()).filter(Boolean);
                for (const tok of tokens) {
                    const uClaims = await verify(tok, 'unmask');
                    if (uClaims && Number(uClaims.uid) === Number(liveUser._id) && uClaims.column) {
                        req.unmaskedCols.add(uClaims.column);
                    }
                }
            }
        }
    };
}

function buildRouter(engine, options = {}) {
    let express;
    let router;
    try {
        express = require('express');
        router = express.Router();
    } catch {
        throw new Error(
            '[sutramEngine] engine.router() requires express to be installed.\n' +
            'Run: npm install express'
        );
    }

    const standaloneTokens = createStandaloneTokenHelper(engine);

    const authMiddleware = options.authMiddleware || (async (req, res, next) => {
        try {
            if (!req.projectUser) {
                await standaloneTokens.attachFromHeaders(req);
            }
            next();
        } catch (err) {
            next(err);
        }
    });

    const loginMiddleware = options.loginMiddleware || ((req, res, next) => next());

    const adminMiddleware = options.adminMiddleware || ((req, res, next) => {
        if (req.projectUser && req.projectUser.role !== 'admin') {
            return res.status(403).json({
                success: false,
                error: 'Administrator privileges are required for this action.'
            });
        }
        return next();
    });

    const onSchemaChange = typeof options.onSchemaChange === 'function' ? options.onSchemaChange : null;
    const getExcelConfigs = typeof options.getExcelConfigs === 'function' ? options.getExcelConfigs : (() => null);
    const getProjectSlug = typeof options.getProjectSlug === 'function' ? options.getProjectSlug : (() => null);
    const localPartitionResolver = typeof options.getPartitionWhere === 'function' ? options.getPartitionWhere : null;
    const authorizeProjectAccess = typeof options.authorizeProjectAccess === 'function' ? options.authorizeProjectAccess : null;
    const issueProjectToken = typeof options.issueProjectToken === 'function'
        ? options.issueProjectToken
        : ((user) => standaloneTokens.issueProjectToken(user));
    const issueUnmaskToken = typeof options.issueUnmaskToken === 'function'
        ? options.issueUnmaskToken
        : ((user, table, column) => standaloneTokens.issueUnmaskToken(user, table, column));

    // ─────────────────────────────────────────────────────────
    // SHARED HELPERS
    // ─────────────────────────────────────────────────────────

    function ok(res, data, meta = {}) {
        res.json({ success: true, ...meta, result: data });
    }

    function fail(res, err, status = 400, extra = {}) {
        const message = err?.message ?? String(err);
        console.error('[sutramEngine:router]', message);
        res.status(status).json({ success: false, error: message, ...extra });
    }

    function parseQuery(query, tbl = null) {
        const where = {};
        let limit = null;
        let offset = null;
        let orderBy = null;
        let full = true;
        let search = '';

        const PAGE_DEFAULT = 50;

        for (const [key, val] of Object.entries(query)) {
            if (key === '_limit') { limit = parseInt(val) || PAGE_DEFAULT; continue; }
            if (key === '_page') {
                const page = parseInt(val) || 1;
                limit = limit ?? PAGE_DEFAULT;
                offset = (page - 1) * limit;
                continue;
            }
            if (key === '_order') { orderBy = val; continue; }
            if (key === '_full') { full = val !== 'false' && val !== '0'; continue; }
            if (key === '_search') { search = String(val || '').trim(); continue; }
            if (key === 'project' && !tbl?.columns?.project) continue;
            if (key.startsWith('_') && !tbl?.columns?.[key]) continue;
            where[key] = isNaN(val) || val === '' ? val : Number(val);
        }

        if (offset !== null && limit !== null) {
            const page = Math.floor(offset / PAGE_DEFAULT) + 1;
            offset = (page - 1) * limit;
        }

        return { where, limit, offset, orderBy, full, search };
    }

    function getTable(tableName, res, next) {
        try {
            return engine.table(tableName);
        } catch {
            next();
            return null;
        }
    }

    function checkAccess(req, tableName, action = 'view') {
        const user = req.projectUser;
        if (!user || !engine.auth) return { allowed: true, ownFilter: null };
        const rights = req.projectRights || [];
        const eff = engine.auth.getEffectiveRights(user, tableName, rights);
        const permMap = { view: eff.can_view, edit: eff.can_edit, delete: eff.can_delete };
        if (!permMap[action]) {
            return { allowed: false, eff };
        }
        const ownFilter = engine.auth.getOwnershipFilter(user, tableName, rights);
        return { allowed: true, eff, ownFilter };
    }

    function stripProtectedPlaceholders(tableName, body = {}, user = null) {
        if (!body || typeof body !== 'object') return body;
        const copy = { ...body };
        const cols = engine?._schema?.[tableName]?.columns || {};
        for (const [colName, colDef] of Object.entries(cols)) {
            if (AuthManager.isSensitiveColumn(colName, colDef) && copy[colName] === '••••••••') {
                delete copy[colName];
            }
        }
        if (user && user.role !== 'admin') {
            delete copy.user_id;
        }
        return copy;
    }

    async function resolvePartition(req, tableName, action = 'view') {
        if (typeof engine.resolvePartitionWhere === 'function') {
            return await engine.resolvePartitionWhere(req, tableName, action, localPartitionResolver);
        }
        return null;
    }

    function applyPartitionToPayload(payload, partitionWhere) {
        if (!payload || typeof payload !== 'object' || !partitionWhere) return payload;
        for (const [k, v] of Object.entries(partitionWhere)) {
            if (v !== undefined && !Array.isArray(v)) {
                payload[k] = v;
            }
        }
        return payload;
    }

    async function notifySchemaChange(req) {
        if (onSchemaChange) {
            try { await onSchemaChange(engine, req); } catch {}
        }
    }

    async function buildAuthPayload(authRes, req) {
        const slug = getProjectSlug(req);
        const token = await Promise.resolve(issueProjectToken(authRes.user, req));
        return {
            user: {
                ...authRes.user,
                can_ocr: authRes.user.can_ocr === 1
            },
            rights: authRes.rights,
            ...(token ? { token } : {}),
            ...(slug ? { projectSlug: slug } : {})
        };
    }

    // Enforce authMiddleware across all _sutram routes except pre-login endpoints
    router.use('/_sutram', (req, res, next) => {
        if (
            req.path === '/auth/login' ||
            req.path === '/auth/auto-login' ||
            req.path === '/schema/auth/login' ||
            req.path === '/schema/auth/auto-login'
        ) {
            return loginMiddleware(req, res, next);
        }
        return authMiddleware(req, res, next);
    });

    // ═════════════════════════════════════════════════════════
    // ── _SUTRAM MENU & REPORTS ────────────────────────────────
    // ═════════════════════════════════════════════════════════

    router.get('/_sutram/menu', async (req, res) => {
        try {
            const menu = await engine.ui.getMenu();
            if (req.projectUser && engine.auth && Array.isArray(menu?.tables)) {
                menu.tables = menu.tables.filter(t =>
                    engine.auth.getEffectiveRights(req.projectUser, t.table_name, req.projectRights || []).can_view
                );
            }
            ok(res, menu);
        } catch (e) {
            fail(res, e, 500);
        }
    });

    router.post('/_sutram/reports/:name/run', async (req, res) => {
        try {
            const rows = await engine.report.run(req.params.name, req.body ?? {});
            ok(res, rows, { report: req.params.name, count: rows.length });
        } catch (e) {
            fail(res, e, 400);
        }
    });

    // ═════════════════════════════════════════════════════════
    // ── _SUTRAM SEARCH & OMNI-SEARCH ──────────────────────────
    // ═════════════════════════════════════════════════════════

    router.post('/_sutram/search/omni', async (req, res) => {
        try {
            const { query, limitPerTable, offsetPerTable, limit, full = false } = req.body || {};
            const result = await engine.searchOmni({
                query: String(query || '').trim(),
                userContext: req.projectUser || null,
                partitionResolver: (tblName) => resolvePartition(req, tblName, 'view'),
                req,
                limitPerTable: parseInt(limitPerTable || limit, 10) || 15,
                offsetPerTable: parseInt(offsetPerTable, 10) || 0,
                full: Boolean(full)
            });
            ok(res, result);
        } catch (e) {
            fail(res, e, 500);
        }
    });

    router.get('/_sutram/search/columns', async (req, res) => {
        try {
            const excelConfigs = getExcelConfigs(req);
            const columns = await engine.filters.getSearchableColumns(excelConfigs);
            ok(res, columns);
        } catch (e) {
            fail(res, e, 500);
        }
    });

    // ═════════════════════════════════════════════════════════
    // ── _SUTRAM SCHEMA, UI CONFIG, TRIGGERS, SUTRAS & USERS ───
    // (All specific /_sutram/schema/* routes MUST precede /_sutram/schema/:table)
    // ═════════════════════════════════════════════════════════

    const schemaRouter = express.Router();

    schemaRouter.post('/create-table', adminMiddleware, async (req, res) => {
        try {
            const { table_name, label, description, columns, joins } = req.body || {};
            if (!table_name) return fail(res, 'table_name is required', 400);
            if (!Array.isArray(columns) || columns.length === 0) {
                return fail(res, 'At least one column is required', 400);
            }

            await engine.schema.createTable({ table_name, label, description, columns, joins });
            if (label && engine.ui?.setTableUi) {
                try { await engine.ui.setTableUi(table_name, { display_name: label, icon: 'pi pi-table' }); } catch {}
            }
            await notifySchemaChange(req);

            res.json({
                success: true,
                message: `Table "${table_name}" created and registered successfully.`,
                result: {
                    table_name,
                    label: label || table_name,
                    columnsCount: columns.length
                }
            });
        } catch (e) {
            fail(res, e, e.statusCode || 500);
        }
    });

    schemaRouter.get('/table-detail/:tableName', async (req, res) => {
        try {
            const tableName = req.params.tableName;
            const acc = checkAccess(req, tableName, 'view');
            if (!acc.allowed) return fail(res, `Access Denied to "${tableName}"`, 403);

            const detail = await engine.schema.getTableDetail(tableName);
            const impact = await engine.schema.getTableImpact(tableName);
            const ui = engine.ui?.getTableSchema ? await engine.ui.getTableSchema(tableName) : null;

            const inspected = await engine.inspectTable(tableName);
            const physMap = new Map((inspected.columns || []).map(p => [p.name, p]));
            const uniqueCols = new Set();
            const indexedCols = new Set();
            for (const idx of (inspected.indexes || [])) {
                for (const colName of (idx.columns || [])) {
                    indexedCols.add(colName);
                    if (idx.unique) uniqueCols.add(colName);
                }
            }

            const enrichedColumns = (detail.columns || []).map(c => {
                const pInfo = physMap.get(c.column_name);
                let refSelect = [];
                if (c.ref_select) {
                    try {
                        const parsed = JSON.parse(c.ref_select);
                        refSelect = Array.isArray(parsed) ? parsed : [String(parsed)];
                    } catch {
                        refSelect = String(c.ref_select).split(',').map(s => s.trim()).filter(Boolean);
                    }
                }
                return {
                    ...c,
                    sql_type: pInfo?.type || '',
                    is_unique: uniqueCols.has(c.column_name) ? 1 : 0,
                    has_index: indexedCols.has(c.column_name) ? 1 : 0,
                    ref_select: refSelect
                };
            });

            ok(res, {
                ...detail,
                display_name: ui?.display_name || detail.label || tableName,
                columns: enrichedColumns,
                rowCount: impact.rowCount,
                referencingTables: impact.referencingTables
            });
        } catch (e) {
            fail(res, e, 500);
        }
    });

    schemaRouter.put('/tables/:tableName', adminMiddleware, async (req, res) => {
        try {
            const tableName = req.params.tableName;
            const { label, description, columns } = req.body || {};
            const result = await engine.schema.updateTable(tableName, { label, description, columns });

            if (label && engine.ui?.setTableUi) {
                try { await engine.ui.setTableUi(tableName, { display_name: label, icon: 'pi pi-table' }); } catch {}
            }
            await notifySchemaChange(req);

            res.json({
                success: true,
                message: `Table "${tableName}" updated successfully (${result.strategy}).`,
                result
            });
        } catch (e) {
            fail(res, e, e.statusCode || 500);
        }
    });

    schemaRouter.delete('/tables/:tableName', adminMiddleware, async (req, res) => {
        try {
            const tableName = req.params.tableName;
            await engine.schema.dropTable(tableName);
            await notifySchemaChange(req);
            res.json({
                success: true,
                message: `Table "${tableName}" deleted successfully.`
            });
        } catch (e) {
            fail(res, e, e.statusCode || 500);
        }
    });

    schemaRouter.get('/tables', async (req, res) => {
        try {
            const tableNames = Object.keys(engine._schema || {})
                .filter(t => !isSystemTable(t))
                .filter(t => {
                    if (!req.projectUser || !engine.auth) return true;
                    return engine.auth.getEffectiveRights(req.projectUser, t, req.projectRights || []).can_view;
                });
            const tables = [];
            for (const t of tableNames) {
                const schema = engine._schema[t];
                const ui = engine.ui?.getTableSchema ? await engine.ui.getTableSchema(t) : null;
                tables.push({
                    table_name: t,
                    display_name: ui?.display_name || t,
                    columns: schema?.columns || {},
                    joins: schema?.joins || {}
                });
            }
            ok(res, tables, { count: tables.length });
        } catch (e) {
            fail(res, e, 500);
        }
    });

    schemaRouter.get('/catalog', async (req, res) => {
        try {
            const tableNames = Object.keys(engine._schema || {}).filter(t => !isSystemTable(t));
            const tables = [];
            for (const t of tableNames) {
                const schema = engine._schema[t];
                const ui = engine.ui?.getTableSchema ? await engine.ui.getTableSchema(t) : null;
                const cols = Object.keys(schema?.columns || {}).map(cName => {
                    const colDef = schema.columns[cName];
                    return {
                        column_name: cName,
                        label: colDef?.label || cName,
                        type: colDef?.type || 'string',
                        is_pk: cName === '_id' || colDef?.is_pk === 1,
                        ref: colDef?.ref || null
                    };
                });
                tables.push({
                    table_name: t,
                    display_name: ui?.display_name || t,
                    columns: cols,
                    candidate_display_columns: SchemaHeuristics.inferCandidateDisplayColumns(cols)
                });
            }
            ok(res, tables, { count: tables.length });
        } catch (e) {
            fail(res, e, 500);
        }
    });

    schemaRouter.get('/reports', async (req, res) => {
        try {
            const reports = [];
            try {
                if (engine.report && typeof engine.report.getReports === 'function') {
                    const sysReps = await engine.report.getReports();
                    for (const r of sysReps) {
                        if (r.active !== 0) {
                            reports.push({
                                id: r.report_name,
                                table: r.report_name,
                                display_name: r.label || r.report_name,
                                title: r.label || r.report_name,
                                desc: r.description || 'Dynamic CTE Report',
                                icon: 'pi-chart-line',
                                category: 'Engine Reports',
                                params: r.params || [],
                                type: 'report'
                            });
                        }
                    }
                }
            } catch {}

            try {
                if (typeof engine.getViews === 'function') {
                    const views = await engine.getViews();
                    for (const vName of views) {
                        if (!reports.some(r => r.id === vName)) {
                            reports.push({
                                id: vName,
                                table: vName,
                                display_name: vName,
                                title: vName,
                                desc: 'Live Database SQL View',
                                icon: 'pi-chart-bar',
                                category: 'Database Views',
                                type: 'view'
                            });
                        }
                    }
                }
            } catch {}

            ok(res, reports, { count: reports.length });
        } catch (e) {
            fail(res, e, 500);
        }
    });

    schemaRouter.post('/infer-column', (req, res) => {
        try {
            const { column_name } = req.body || {};
            if (!column_name) return fail(res, 'column_name required', 400);
            ok(res, SchemaHeuristics.inferTypeFromName(column_name));
        } catch (e) {
            fail(res, e, 500);
        }
    });

    schemaRouter.post('/preview-sql', async (req, res) => {
        try {
            const { table_name, columns } = req.body || {};
            if (!table_name) return fail(res, 'table_name required', 400);
            const sql = engine.schema._buildCreateSQL(table_name, columns || []);
            res.json({ success: true, sql });
        } catch (e) {
            fail(res, e, 500);
        }
    });

    schemaRouter.get('/table-config/:table', async (req, res) => {
        try {
            const raw = await engine.getMeta(`table_ui_config:${req.params.table}`);
            if (raw) {
                try {
                    const savedConfig = typeof raw === 'string' ? JSON.parse(raw) : raw;
                    return ok(res, savedConfig);
                } catch {}
            }
            return ok(res, null);
        } catch (e) {
            fail(res, e, 500);
        }
    });

    schemaRouter.post('/table-config/:table', adminMiddleware, async (req, res) => {
        try {
            const tbl = req.params.table;
            const { display_name, columns = [], selected_keys = [] } = req.body || {};
            const payload = {
                table_name: tbl,
                display_name,
                columns,
                selected_keys,
                updated_at: new Date().toISOString()
            };

            await engine.setMeta(`table_ui_config:${tbl}`, payload);

            if (display_name && engine.ui?.setTableUi) {
                try { await engine.ui.setTableUi(tbl, { display_name }); } catch {}
            }
            if (Array.isArray(columns) && engine.ui?.setColumnUi) {
                for (let i = 0; i < columns.length; i++) {
                    const col = columns[i];
                    const colName = col.col_name || col.column_name || col.name || col.key;
                    if (!colName) continue;
                    try {
                        await engine.ui.setColumnUi(tbl, colName, {
                            label: col.label,
                            field_type: col.field_type || col.type || 'text',
                            display_format: col.display_format || col.format || null,
                            visible_list: col.visible_list !== false && col.visible !== false,
                            sort_order: col.sort_order !== undefined ? col.sort_order : i
                        });
                    } catch {}
                }
            }
            res.json({ success: true, message: `Configuration saved for table "${tbl}"`, result: payload });
        } catch (e) {
            fail(res, e, 500);
        }
    });

    schemaRouter.get('/triggers/:table', async (req, res) => {
        try {
            const tbl = req.params.table;
            let triggers = [];
            const triggerMgr = engine.trigger || engine.triggers;
            if (triggerMgr && typeof triggerMgr.getTriggers === 'function') {
                const allTriggers = await triggerMgr.getTriggers();
                triggers = (allTriggers || []).filter(t => t.source_table === tbl);
                for (const t of triggers) {
                    try {
                        t.actions = await triggerMgr.getActions(t._id);
                    } catch {}
                }
            }
            ok(res, triggers);
        } catch (e) {
            fail(res, e, 500);
        }
    });

    schemaRouter.post('/triggers', adminMiddleware, async (req, res) => {
        try {
            const def = { ...(req.body || {}) };
            const triggerMgr = engine.trigger || engine.triggers;
            if (!triggerMgr || typeof triggerMgr.create !== 'function') {
                return fail(res, 'TriggerManager not available', 400);
            }
            if (!Array.isArray(def.actions) || def.actions.length === 0) {
                def.actions = [{
                    action_type: def.action_type || 'raw_sql',
                    target_table: def.target_table || null,
                    condition: def.condition || null,
                    raw_sql: def.raw_sql || null,
                    field_map: def.field_map || {}
                }];
            }
            const id = await triggerMgr.create(def);
            res.json({ success: true, message: `Trigger "${def.trigger_name}" created`, triggerId: id, result: id });
        } catch (e) {
            fail(res, e, 500);
        }
    });

    schemaRouter.delete('/triggers/:id', adminMiddleware, async (req, res) => {
        try {
            const triggerMgr = engine.trigger || engine.triggers;
            if (triggerMgr && typeof triggerMgr.delete === 'function') {
                await triggerMgr.delete(req.params.id);
            }
            res.json({ success: true, message: `Trigger ${req.params.id} deleted`, result: { deleted: true } });
        } catch (e) {
            fail(res, e, 500);
        }
    });

    schemaRouter.get('/ui-sutras/:table', async (req, res) => {
        try {
            const raw = await engine.getMeta(`ui_sutras:${req.params.table}`);
            let formulas = [];
            if (raw) {
                try {
                    formulas = typeof raw === 'string' ? JSON.parse(raw) : raw;
                } catch {}
            }
            ok(res, Array.isArray(formulas) ? formulas : []);
        } catch (e) {
            fail(res, e, 500);
        }
    });

    schemaRouter.post('/ui-sutras/:table', adminMiddleware, async (req, res) => {
        try {
            const tbl = req.params.table;
            const { formulas = [] } = req.body || {};
            await engine.setMeta(`ui_sutras:${tbl}`, formulas);
            res.json({ success: true, message: `UI Sutras saved for "${tbl}"`, result: formulas });
        } catch (e) {
            fail(res, e, 500);
        }
    });

    schemaRouter.get('/filters/:table', async (req, res) => {
        try {
            const filters = await engine.filters.getTableFilters(req.params.table);
            ok(res, filters);
        } catch (e) {
            fail(res, e, 500);
        }
    });

    schemaRouter.post('/filters/:table', async (req, res) => {
        try {
            const result = await engine.filters.saveTableFilter(req.params.table, req.body || {}, req.projectUser || null);
            ok(res, result);
        } catch (e) {
            fail(res, e, 500);
        }
    });

    schemaRouter.delete('/filters/:table/:id', async (req, res) => {
        try {
            const result = await engine.filters.deleteTableFilter(req.params.id, req.projectUser || null);
            ok(res, result);
        } catch (e) {
            fail(res, e, 500);
        }
    });

    schemaRouter.get('/users', adminMiddleware, async (req, res) => {
        try {
            ok(res, await engine.auth.listUsers());
        } catch (e) {
            fail(res, e, 500);
        }
    });

    schemaRouter.post('/users', adminMiddleware, async (req, res) => {
        try {
            const { username, password = '', display_name, role = 'author', active = 1, can_ocr = 1, misc_settings } = req.body || {};
            if (!username || !String(username).trim()) {
                return fail(res, 'Username is required', 400);
            }
            const newUser = await engine.auth.createUser({
                username,
                password,
                display_name,
                role,
                active,
                can_ocr,
                misc_settings
            });
            res.json({ success: true, message: `User "${newUser.username}" created successfully in project`, result: newUser });
        } catch (e) {
            fail(res, e, 400);
        }
    });

    schemaRouter.put('/users/:id', adminMiddleware, async (req, res) => {
        try {
            const updated = await engine.auth.updateUser(req.params.id, req.body || {});
            res.json({ success: true, message: 'Project user updated successfully', result: updated });
        } catch (e) {
            fail(res, e, e.statusCode || 400);
        }
    });

    schemaRouter.delete('/users/:id', adminMiddleware, async (req, res) => {
        try {
            const deleted = await engine.auth.deleteUser(req.params.id);
            res.json({ success: true, message: `Project user "${deleted.username}" deleted successfully`, result: deleted });
        } catch (e) {
            fail(res, e, e.statusCode || 400);
        }
    });

    schemaRouter.get('/user-rights/:userId', adminMiddleware, async (req, res) => {
        try {
            ok(res, await engine.auth.getUserRights(req.params.userId));
        } catch (e) {
            fail(res, e, 500);
        }
    });

    schemaRouter.post('/user-rights/:userId', adminMiddleware, async (req, res) => {
        try {
            const rights = Array.isArray(req.body?.rights) ? req.body.rights : [];
            const saved = await engine.auth.setUserRights(req.params.userId, rights);
            await notifySchemaChange(req);
            res.json({ success: true, message: 'User rights updated successfully in project', result: saved });
        } catch (e) {
            fail(res, e, 500);
        }
    });

    // ═════════════════════════════════════════════════════════
    // ── _SUTRAM AUTH & COLUMN SECURITY ────────────────────────
    // ═════════════════════════════════════════════════════════

    async function handleLogin(req, res) {
        try {
            if (authorizeProjectAccess) {
                const denied = await authorizeProjectAccess(req, res);
                if (denied) return;
            }
            const { username, password = '' } = req.body || {};
            if (!username || !String(username).trim()) {
                return fail(res, 'यूज़रनेम आवश्यक है (Username is required)', 400);
            }
            const authRes = await engine.auth.verifyLogin(username, password);
            if (!authRes) {
                return fail(res, 'अमान्य यूज़रनेम या पासवर्ड (Invalid username or password)', 401);
            }
            ok(res, await buildAuthPayload(authRes, req));
        } catch (e) {
            fail(res, e, 500);
        }
    }

    async function handleAutoLogin(req, res) {
        try {
            if (authorizeProjectAccess) {
                const denied = await authorizeProjectAccess(req, res);
                if (denied) return;
            }
            const preferredUser = req.masterUser?.username || 'admin';
            const authRes = engine.auth ? await engine.auth.verifyBlankPasswordAutoLogin(preferredUser) : null;
            if (!authRes) {
                return res.json({ success: true, autoLogin: false, requiresPassword: true });
            }
            return res.json({
                success: true,
                autoLogin: true,
                result: await buildAuthPayload(authRes, req)
            });
        } catch (e) {
            fail(res, e, 500);
        }
    }

    async function handleMe(req, res) {
        try {
            const slug = getProjectSlug(req);
            if (req.projectUser) {
                return ok(res, {
                    user: {
                        ...req.projectUser,
                        can_ocr: req.projectUser.can_ocr === 1
                    },
                    rights: req.projectRights || [],
                    ...(slug ? { projectSlug: slug } : {})
                });
            }

            await engine.auth.ensureDefaultAdmin();
            const requested = req.query?.username ? String(req.query.username).trim() : null;
            let user = requested ? await engine.auth.getUserByIdOrUsername(requested) : null;
            if (!user) {
                const users = await engine.auth.listUsers();
                user = users.find(u => u.role === 'admin' && u.active !== 0) || users[0] || {
                    _id: 1,
                    username: 'admin',
                    display_name: 'Administrator',
                    role: 'admin',
                    active: 1,
                    can_ocr: 1
                };
            }
            const rights = user?._id ? await engine.auth.getUserRights(user._id) : [];
            ok(res, {
                user: { ...user, can_ocr: user.can_ocr === 1 },
                rights,
                ...(slug ? { projectSlug: slug } : {})
            });
        } catch (e) {
            fail(res, e, 500);
        }
    }

    async function handleVerifyUnmask(req, res) {
        try {
            const { table, column, secret = '', userId } = req.body || {};

            if (table && req.projectUser && engine.auth) {
                const eff = engine.auth.getEffectiveRights(req.projectUser, table, req.projectRights || []);
                if (req.projectUser.role !== 'admin' && !eff.can_unmask) {
                    return res.status(403).json({
                        success: false,
                        authorized: false,
                        error: 'You do not have can_unmask permission for this table.'
                    });
                }
            }

            const result = await engine.auth.verifyUnmask({
                userId: req.projectUser?._id ?? userId,
                table,
                column,
                secret
            });

            if (!result.authorized) {
                return res.status(401).json({ success: false, authorized: false, error: result.error });
            }

            const unmaskToken = await Promise.resolve(
                issueUnmaskToken(req.projectUser || { _id: userId || 1 }, table, column, req)
            );

            return res.json({
                success: true,
                authorized: true,
                method: result.method,
                ...(unmaskToken ? { unmaskToken } : {}),
                result: {
                    authorized: true,
                    method: result.method,
                    ...(unmaskToken ? { unmaskToken } : {})
                }
            });
        } catch (e) {
            fail(res, e, 500);
        }
    }

    async function handleSetColumnSecurity(req, res) {
        try {
            const { table, column, secret } = req.body || {};
            const result = await engine.auth.setColumnSecurity({ table, column, secret });
            res.json({ success: true, message: result.message, result });
        } catch (e) {
            fail(res, e, 400);
        }
    }

    const authRouter = express.Router();
    authRouter.post('/login', handleLogin);
    authRouter.post('/auto-login', handleAutoLogin);
    authRouter.get('/me', handleMe);
    authRouter.post('/verify-unmask', handleVerifyUnmask);
    authRouter.post('/set-column-security', adminMiddleware, handleSetColumnSecurity);

    router.use('/_sutram/auth', authRouter);
    schemaRouter.use('/auth', authRouter);

    // Wildcard schema config for a table — registered AFTER all specific schema routes
    schemaRouter.get('/:table', async (req, res) => {
        try {
            const acc = checkAccess(req, req.params.table, 'view');
            if (!acc.allowed) return fail(res, `Access Denied to "${req.params.table}"`, 403);
            const schema = await engine.ui.getTableSchema(req.params.table);
            ok(res, schema);
        } catch (e) {
            fail(res, e, 404);
        }
    });

    router.use('/_sutram/schema', schemaRouter);

    // ═════════════════════════════════════════════════════════
    // ── _SUTRAM REMINDERS & SMART WATCHDOG ───────────────────
    // ═════════════════════════════════════════════════════════

    const reminderRouter = express.Router();

    reminderRouter.get('/rules', async (req, res) => {
        try {
            const rules = await engine.reminder.getRules(req.query || {});
            ok(res, rules, { count: rules.length });
        } catch (e) {
            fail(res, e, 500);
        }
    });

    reminderRouter.post('/rules', adminMiddleware, async (req, res) => {
        try {
            const ruleId = await engine.reminder.createRule(req.body || {});
            const newRule = await engine.reminder.getRuleById(ruleId);
            res.json({ success: true, message: 'Reminder rule created', ruleId, result: newRule });
        } catch (e) {
            fail(res, e, 400);
        }
    });

    reminderRouter.put('/rules/:id', adminMiddleware, async (req, res) => {
        try {
            await engine.reminder.updateRule(req.params.id, req.body || {});
            const updated = await engine.reminder.getRuleById(req.params.id);
            res.json({ success: true, message: 'Reminder rule updated', result: updated });
        } catch (e) {
            fail(res, e, 400);
        }
    });

    reminderRouter.delete('/rules/:id', adminMiddleware, async (req, res) => {
        try {
            const deleted = await engine.reminder.deleteRule(req.params.id);
            res.json({ success: true, message: `Rule ${req.params.id} deleted`, deleted, result: { deleted } });
        } catch (e) {
            fail(res, e, 500);
        }
    });

    reminderRouter.post('/test', adminMiddleware, async (req, res) => {
        try {
            ok(res, await engine.reminder.testRule(req.body || {}));
        } catch (e) {
            fail(res, e, 400);
        }
    });

    reminderRouter.get('/active', async (req, res) => {
        try {
            const evalResult = await engine.reminder.evaluateAll({ force: false });
            const active = evalResult.activeAlerts || [];
            const permanent = evalResult.permanentAlerts || [];
            const combined = [...active];
            for (const p of permanent) {
                if (!combined.some(c => (c.log_id && c.log_id === p.log_id) || c.rule_id === p.rule_id)) {
                    combined.push(p);
                }
            }
            res.json({ success: true, count: combined.length, result: combined, details: evalResult });
        } catch (e) {
            fail(res, e, 500);
        }
    });

    reminderRouter.post('/evaluate', async (req, res) => {
        try {
            const force = req.body?.force !== undefined ? Boolean(req.body.force) : true;
            ok(res, await engine.reminder.evaluateAll({ force }));
        } catch (e) {
            fail(res, e, 500);
        }
    });

    reminderRouter.post('/snooze/:logId', async (req, res) => {
        try {
            const minutes = req.body?.minutes || 15;
            await engine.reminder.snooze(req.params.logId, minutes);
            res.json({ success: true, message: `Alert snoozed for ${minutes} minutes`, result: { snoozed: true, minutes } });
        } catch (e) {
            fail(res, e, 400);
        }
    });

    reminderRouter.post('/dismiss/:logId', async (req, res) => {
        try {
            const user = req.projectUser?.username || req.body?.user || 'admin';
            const reason = req.body?.reason || '';
            await engine.reminder.dismiss(req.params.logId, user, reason);
            res.json({ success: true, message: 'Alert dismissed successfully', result: { dismissed: true } });
        } catch (e) {
            fail(res, e, 400);
        }
    });

    router.use('/_sutram/reminders', reminderRouter);

    // ═════════════════════════════════════════════════════════
    // ── CRUD ROUTES (Dynamic per-table REST endpoints) ────────
    // ═════════════════════════════════════════════════════════

    router.use('/:table', (req, res, next) => {
        if (RESERVED.includes(req.params.table)) return next();
        return authMiddleware(req, res, next);
    });

    router.get('/:table', async (req, res, next) => {
        if (RESERVED.includes(req.params.table)) return next();
        const tbl = getTable(req.params.table, res, next);
        if (!tbl) return;

        try {
            const acc = checkAccess(req, req.params.table, 'view');
            if (!acc.allowed) return fail(res, `Access Denied: cannot view "${req.params.table}"`, 403);

            const { where, limit, offset, orderBy, full, search } = parseQuery(req.query, tbl);
            const partWhere = await resolvePartition(req, req.params.table, 'view');
            const scopedWhere = engine.mergeScopedWhere(where, acc.ownFilter, partWhere);

            const searchRes = await engine.search(req.params.table, search, {
                where: scopedWhere,
                limit,
                offset,
                orderBy,
                full,
                userContext: req.projectUser || null,
                req
            });

            const result = engine.auth
                ? engine.auth.maskRows(req.params.table, searchRes.rows, req.unmaskedCols || new Set())
                : searchRes.rows;

            ok(res, result, { total: searchRes.total, count: result.length });
        } catch (e) {
            fail(res, e, e?.statusCode || 400);
        }
    });

    router.get('/:table/:id', async (req, res, next) => {
        if (RESERVED.includes(req.params.table)) return next();
        const tbl = getTable(req.params.table, res, next);
        if (!tbl) return;

        try {
            const acc = checkAccess(req, req.params.table, 'view');
            if (!acc.allowed) return fail(res, `Access Denied: cannot view "${req.params.table}"`, 403);

            const targetId = Number(req.params.id);
            const pk = tbl.pkName || '_id';
            const partWhere = await resolvePartition(req, req.params.table, 'view');
            const hasSelectHandler = typeof engine.getTableHandlers?.(req.params.table)?.select === 'function';

            let row;
            if (hasSelectHandler) {
                const scopedWhere = engine.mergeScopedWhere({ [pk]: targetId }, acc.ownFilter, partWhere);
                const found = await engine.search(req.params.table, '', {
                    where: scopedWhere,
                    limit: 1,
                    offset: 0,
                    full: true,
                    userContext: req.projectUser || null,
                    req
                });
                row = found?.rows?.[0] || null;
            } else {
                row = await tbl.getById(targetId);
            }

            if (!row) return fail(res, `Record ${req.params.id} not found`, 404);
            if (partWhere && !engine.matchesPartition(row, partWhere)) {
                return fail(res, `Access Denied: record belongs to a different partition`, 403);
            }
            if (acc.ownFilter && Number(row[acc.ownFilter.column]) !== acc.ownFilter.value) {
                return fail(res, `Access Denied: you can only access your own records`, 403);
            }
            const safeRow = engine.auth
                ? engine.auth.maskRow(req.params.table, row, req.unmaskedCols || new Set())
                : row;
            ok(res, safeRow);
        } catch (e) {
            fail(res, e, e?.statusCode || 400);
        }
    });

    router.post('/:table', async (req, res, next) => {
        if (RESERVED.includes(req.params.table)) return next();
        const tbl = getTable(req.params.table, res, next);
        if (!tbl) return;

        try {
            const acc = checkAccess(req, req.params.table, 'edit');
            if (!acc.allowed) return fail(res, `Access Denied: cannot insert into "${req.params.table}"`, 403);

            let payload = stripProtectedPlaceholders(req.params.table, req.body, req.projectUser);
            if (req.projectUser && engine.auth) {
                payload = engine.auth.injectOwnerForWrite(req.params.table, payload, req.projectUser);
            }
            const partWhere = await resolvePartition(req, req.params.table, 'edit');
            payload = applyPartitionToPayload(payload, partWhere);
            const row = await engine.insert(req.params.table, payload, { req });
            if (row && typeof row === 'object' && row.status === 'rejected') {
                return fail(res, row.error || 'Insert rejected', row.statusCode || 400, { result: row });
            }
            const inserted = (row && typeof row === 'object' && row.newData !== undefined) ? row.newData : row;
            const safeRow = engine.auth ? engine.auth.maskRow(req.params.table, inserted, req.unmaskedCols || new Set()) : inserted;
            ok(res, safeRow);
        } catch (e) {
            fail(res, e);
        }
    });

    router.post('/:table/query', async (req, res, next) => {
        if (RESERVED.includes(req.params.table)) return next();
        const tbl = getTable(req.params.table, res, next);
        if (!tbl) return;

        try {
            const acc = checkAccess(req, req.params.table, 'view');
            if (!acc.allowed) return fail(res, `Access Denied: cannot query "${req.params.table}"`, 403);

            const { where = {}, search = '', limit = null, page = 1, orderBy = null, full = true } = req.body ?? {};
            const cleanClientWhere = (where && typeof where === 'object' && !Array.isArray(where))
                ? Object.fromEntries(Object.entries(where).filter(([k]) => !k.startsWith('__')))
                : {};
            const partWhere = await resolvePartition(req, req.params.table, 'view');
            const scopedWhere = engine.mergeScopedWhere(cleanClientWhere, acc.ownFilter, partWhere);
            const offset = limit ? (page - 1) * limit : null;

            const searchRes = await engine.search(req.params.table, search, {
                where: scopedWhere,
                limit,
                offset,
                orderBy,
                full,
                userContext: req.projectUser || null,
                req
            });

            const result = engine.auth
                ? engine.auth.maskRows(req.params.table, searchRes.rows, req.unmaskedCols || new Set())
                : searchRes.rows;

            ok(res, result, { total: searchRes.total, count: result.length });
        } catch (e) {
            fail(res, e, e?.statusCode || 400);
        }
    });

    router.put('/:table/:id', async (req, res, next) => {
        if (RESERVED.includes(req.params.table)) return next();
        const tbl = getTable(req.params.table, res, next);
        if (!tbl) return;

        try {
            const acc = checkAccess(req, req.params.table, 'edit');
            if (!acc.allowed) return fail(res, `Access Denied: cannot edit "${req.params.table}"`, 403);

            const targetId = Number(req.params.id);
            const partWhere = await resolvePartition(req, req.params.table, 'edit');
            if (acc.ownFilter || partWhere) {
                const existing = await engine.getById(req.params.table, targetId);
                if (!existing) return fail(res, `Record ${targetId} not found`, 404);
                if (partWhere && !engine.matchesPartition(existing, partWhere)) {
                    return fail(res, `Access Denied: record belongs to a different partition`, 403);
                }
                if (acc.ownFilter && Number(existing[acc.ownFilter.column]) !== acc.ownFilter.value) {
                    return fail(res, `Access Denied: you can only modify your own records`, 403);
                }
            }

            let payload = stripProtectedPlaceholders(req.params.table, req.body, req.projectUser);
            payload = applyPartitionToPayload(payload, partWhere);
            const row = await engine.updateById(req.params.table, payload, targetId, { req });
            if (row && typeof row === 'object' && row.status === 'rejected') {
                return fail(res, row.error || 'Update rejected', row.statusCode || 400, { result: row });
            }
            const updated = (row && typeof row === 'object' && row.newData !== undefined) ? row.newData : row;
            const safeRow = engine.auth ? engine.auth.maskRow(req.params.table, updated, req.unmaskedCols || new Set()) : updated;
            ok(res, safeRow);
        } catch (e) {
            fail(res, e);
        }
    });

    router.delete('/:table/:id', async (req, res, next) => {
        if (RESERVED.includes(req.params.table)) return next();
        const tbl = getTable(req.params.table, res, next);
        if (!tbl) return;

        try {
            const acc = checkAccess(req, req.params.table, 'delete');
            if (!acc.allowed) return fail(res, `Access Denied: cannot delete from "${req.params.table}"`, 403);

            const targetId = Number(req.params.id);
            const partWhere = await resolvePartition(req, req.params.table, 'delete');
            if (acc.ownFilter || partWhere) {
                const existing = await engine.getById(req.params.table, targetId);
                if (!existing) return fail(res, `Record ${targetId} not found`, 404);
                if (partWhere && !engine.matchesPartition(existing, partWhere)) {
                    return fail(res, `Access Denied: record belongs to a different partition`, 403);
                }
                if (acc.ownFilter && Number(existing[acc.ownFilter.column]) !== acc.ownFilter.value) {
                    return fail(res, `Access Denied: you can only delete your own records`, 403);
                }
            }

            const delRes = await engine.deleteById(req.params.table, targetId, { req });
            if (delRes && typeof delRes === 'object' && delRes.status === 'rejected') {
                return fail(res, delRes.error || 'Delete rejected', delRes.statusCode || 400, { result: delRes });
            }
            const changes = (typeof delRes === 'number') ? delRes : (delRes?.deleted ?? 1);
            ok(res, { deleted: changes });
        } catch (e) {
            fail(res, e);
        }
    });

    return router;
}

module.exports = buildRouter;
