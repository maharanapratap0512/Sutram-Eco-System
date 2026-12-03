/**
 * server.js
 * ─────────────────────────────────────────────────────────────
 * Sutram Standalone Schema-Oriented Universal ERP Engine Server.
 * 
 * • Multi-Project / Multi-Tenant Database & Workspace Engine.
 * • Master System Registry: Projects, Master Users & Access Control.
 * • Pure Schema-Oriented: All tables, constraints, and UI schemas
 *   reside dynamically in isolated database system tables.
 * • Autonomous Table Creation & Live Introspection.
 * • Integrated Sutram Excel Studio UI & Ingestion Pipeline.
 * ─────────────────────────────────────────────────────────────
 */

'use strict';

const fs = require('fs');
const path = require('path');
const express = require('express');
const cors = require('cors');
const config = require('./config/server.config');
const ProjectManager = require('./src/ProjectManager');

// 1. Initialize Multi-Project Manager (External SutramData directory outside code folder)
console.log(`⚡ [sutramServer] Initializing Sutram Multi-Project Manager (Data Dir: ${config.dataDir})...`);
const projectManager = new ProjectManager({
  dataDir: config.dataDir,
  projectsDir: path.resolve(config.dataDir, 'projects'),
  masterDbPath: path.resolve(config.dataDir, 'sutram_master.db'),
  dbPath: config.dbPath
});

function extractBearerOrHeader(req, headerName) {
  const direct = req?.headers?.[headerName];
  if (direct) return String(direct).trim();
  const auth = req?.headers?.authorization;
  if (auth && /^Bearer\s+/i.test(auth)) {
    return auth.replace(/^Bearer\s+/i, '').trim();
  }
  return '';
}

function getRequestProjectSlug(req, activeProj = null) {
  return (
    activeProj?.project?.project_slug ||
    req?.query?.project ||
    req?.headers?.['x-project-slug'] ||
    req?.headers?.['x-project-id'] ||
    projectManager.activeProjectSlug ||
    projectManager.getDefaultProjectSlug() ||
    ''
  );
}

/**
 * Verifies signed Master Workspace token (or valid LAN share token when allowed).
 */
function requireMasterAuth({ allowLan = false } = {}) {
  return (req, res, next) => {
    const masterToken = extractBearerOrHeader(req, 'x-master-token');
    if (masterToken) {
      const claims = projectManager.sessionManager.verifyToken(masterToken, 'master');
      if (claims) {
        const masterUser = projectManager.getMasterUserById(claims.uid);
        if (masterUser) {
          req.masterUser = masterUser;
          return next();
        }
      }
    }

    if (allowLan) {
      const lanToken = extractBearerOrHeader(req, 'x-lan-token');
      if (lanToken) {
        const lanClaims = sutramLan.security.verifyToken(lanToken);
        if (lanClaims) {
          req.lanSession = lanClaims;
          return next();
        }
      }
      const targetSlug = req.params?.slug || req.headers['x-project-slug'] || req.query?.project;
      const beaconProj = targetSlug && sutramLan?.beacon?.projects?.get(String(targetSlug));
      if (beaconProj && beaconProj.authType === 'none') {
        req.lanSession = { projectId: String(targetSlug), role: 'guest', authType: 'none' };
        return next();
      }
    }

    return res.status(401).json({
      success: false,
      code: 'MASTER_AUTH_REQUIRED',
      error: 'Authentication required: please sign in to Sutram Workspace.'
    });
  };
}

/**
 * Verifies signed per-project session token (x-project-token) AND live sys_user record.
 * Never trusts spoofable username headers or UI-only guards.
 */
async function requireProjectAuth(req, res, next) {
  try {
    const projectToken = extractBearerOrHeader(req, 'x-project-token');
    const masterToken = extractBearerOrHeader(req, 'x-master-token');

    // 1. Authenticate via explicit Project Session Token
    if (projectToken) {
      const claims = projectManager.sessionManager.verifyToken(projectToken, 'project');
      if (claims) {
        const requestedSlug = req?.query?.project || req?.headers?.['x-project-slug'] || req?.headers?.['x-project-id'] || claims.slug;
        const activeProjectInfo = await projectManager.getProject(requestedSlug);
        if (activeProjectInfo && activeProjectInfo.project?.project_slug === claims.slug) {
          const { engine } = activeProjectInfo;
          const liveUser = engine.auth ? await engine.auth.getUserByIdOrUsername(claims.uid) : null;
          if (liveUser && liveUser.active !== 0) {
            const rights = engine.auth ? await engine.auth.getUserRights(liveUser._id) : [];
            req.activeProjectInfo = activeProjectInfo;
            req.projectUser = liveUser;
            req.projectRights = rights;
            req.unmaskedCols = new Set();

            const unmaskHeader = req.headers['x-unmask-tokens'] || req.headers['x-unmask-token'];
            if (unmaskHeader) {
              const tokenList = String(unmaskHeader).split(',').map(s => s.trim()).filter(Boolean);
              for (const tok of tokenList) {
                const uClaims = projectManager.sessionManager.verifyToken(tok, 'unmask');
                if (uClaims && uClaims.slug === claims.slug && Number(uClaims.uid) === Number(liveUser._id) && uClaims.column) {
                  req.unmaskedCols.add(uClaims.column);
                }
              }
            }

            if (projectManager.activeProjectSlug !== activeProjectInfo.project.project_slug) {
              projectManager.activeProjectSlug = activeProjectInfo.project.project_slug;
            }

            return next();
          }
        }
      }
    }

    // 2. Authenticate via Master Workspace Token (Superadmin / Admin accessing project)
    if (masterToken) {
      const masterClaims = projectManager.sessionManager.verifyToken(masterToken, 'master');
      if (masterClaims) {
        const masterUser = projectManager.getMasterUserById(masterClaims.uid);
        if (masterUser && masterUser.active !== 0) {
          const requestedSlug = req?.query?.project || req?.headers?.['x-project-slug'] || req?.headers?.['x-project-id'] || projectManager.activeProjectSlug || projectManager.getDefaultProjectSlug();
          const activeProjectInfo = await projectManager.getProject(requestedSlug);
          if (activeProjectInfo) {
            req.activeProjectInfo = activeProjectInfo;
            req.projectUser = {
              _id: masterUser._id,
              username: masterUser.username,
              display_name: masterUser.display_name,
              role: 'admin',
              active: 1
            };
            req.projectRights = [];
            req.unmaskedCols = new Set();

            if (projectManager.activeProjectSlug !== activeProjectInfo.project?.project_slug) {
              projectManager.activeProjectSlug = activeProjectInfo.project?.project_slug;
            }

            return next();
          }
        }
      }
    }

    // 3. Fallback: Authenticate via LAN share token
    const lanToken = extractBearerOrHeader(req, 'x-lan-token');
    if (lanToken) {
      const lanClaims = sutramLan.security.verifyToken(lanToken);
      if (lanClaims) {
        const requestedSlug = req?.query?.project || req?.headers?.['x-project-slug'] || req?.headers?.['x-project-id'] || projectManager.activeProjectSlug || projectManager.getDefaultProjectSlug();
        const activeProjectInfo = await projectManager.getProject(requestedSlug);
        if (activeProjectInfo) {
          req.activeProjectInfo = activeProjectInfo;
          req.projectUser = {
            _id: 9999,
            username: 'lan_user',
            display_name: 'LAN User',
            role: lanClaims.role || 'user',
            active: 1
          };
          req.projectRights = [];
          req.unmaskedCols = new Set();
          return next();
        }
      }
    }

    return res.status(401).json({
      success: false,
      code: 'PROJECT_AUTH_REQUIRED',
      error: 'Project login required. Please sign in to open this workspace.'
    });
  } catch (err) {
    return res.status(401).json({
      success: false,
      code: 'PROJECT_AUTH_ERROR',
      error: err.message
    });
  }
}

function requireProjectAdmin(req, res, next) {
  if (!req.projectUser || req.projectUser.role !== 'admin') {
    return res.status(403).json({
      success: false,
      error: 'Administrator privileges are required for this action.'
    });
  }
  return next();
}

// Helper to resolve active project instance from request (prefers authenticated context)
async function getActiveProject(req) {
  if (req?.activeProjectInfo) {
    return req.activeProjectInfo;
  }
  const slug = getRequestProjectSlug(req);
  const instance = await projectManager.getProject(slug);
  if (!instance) {
    throw new Error(`Project "${slug || 'default'}" not found`);
  }
  if (instance.project?.project_slug && projectManager.activeProjectSlug !== instance.project.project_slug) {
    projectManager.activeProjectSlug = instance.project.project_slug;
  }
  return instance;
}

function nowTimestampStr() {
  const d = new Date();
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

// 2. Create Express Application
const app = express();
app.use(cors(config.cors));
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));

// 2A. Serve Sutram UI Static Assets (Portable Single-Port & LAN Web Access)
const primaryDistPath = path.resolve(__dirname, '../dist');
const legacyDistPath = path.resolve(__dirname, '../sutramUI/dist');
const uiDistPath = fs.existsSync(primaryDistPath) ? primaryDistPath : legacyDistPath;
if (fs.existsSync(uiDistPath)) {
  app.use(express.static(uiDistPath));
}

// ─────────────────────────────────────────────────────────────
// 3. Master Workspace & Project Management REST APIs
// ─────────────────────────────────────────────────────────────
const masterRouter = express.Router();

const masterAuthStrict = requireMasterAuth({ allowLan: false });

/**
 * GET /api/_sutram/master/me
 * Verifies master token & returns fresh user profile
 */
masterRouter.get('/me', masterAuthStrict, (req, res) => {
  res.json({ success: true, result: req.masterUser });
});

/**
 * GET /api/_sutram/master/projects
 * List all projects accessible to the authenticated master user
 */
masterRouter.get('/projects', masterAuthStrict, (req, res) => {
  try {
    const projects = projectManager.listProjects(req.masterUser.username);
    res.json({ success: true, count: projects.length, result: projects });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

const multer = require('multer');

const tempUpload = multer({
  dest: projectManager.tempDir,
  limits: { fileSize: 500 * 1024 * 1024 } // 500 MB limit
});

/**
 * POST /api/_sutram/master/projects/upload-db-temp
 * Uploads a temporary SQLite file and runs instant pre-flight inspection
 */
masterRouter.post('/projects/upload-db-temp', masterAuthStrict, tempUpload.single('dbFile'), (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ success: false, error: 'No database file provided.' });
    }

    const tempFilePath = req.file.path;
    const originalName = req.file.originalname || 'database.db';
    const inspection = projectManager.inspectCandidateDatabase(tempFilePath);

    res.json({
      success: true,
      tempFileKey: req.file.filename,
      originalName,
      inspection
    });
  } catch (err) {
    if (req.file?.path && fs.existsSync(req.file.path)) {
      try { fs.unlinkSync(req.file.path); } catch (e) {}
    }
    res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/_sutram/master/projects/inspect-db
 * Runs pre-flight inspection on a given path or temp file
 */
masterRouter.post('/projects/inspect-db', masterAuthStrict, (req, res) => {
  try {
    const { tempFileKey, filePath } = req.body;
    const targetPath = tempFileKey
      ? path.resolve(projectManager.tempDir, tempFileKey)
      : filePath;

    const report = projectManager.inspectCandidateDatabase(targetPath);
    res.json({ success: true, inspection: report });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/_sutram/master/projects
 * Creates a brand new isolated project database or adopts an uploaded SQLite database
 */
masterRouter.post('/projects', masterAuthStrict, async (req, res) => {
  try {
    const requestingUser = req.masterUser.username;
    if (!projectManager.canUserCreateProject(requestingUser)) {
      return res.status(403).json({
        success: false,
        error: `यूज़र "${requestingUser}" को नया प्रोजेक्ट बनाने की अनुमति नहीं है (Permission Denied: User cannot create projects)`
      });
    }

    const { name, description, password, username, color, icon, dbSource, tempFileKey, db_type, mysql_config } = req.body;
    let tempDbFile = null;
    if (tempFileKey) {
      tempDbFile = path.resolve(projectManager.tempDir, tempFileKey);
    }

    const result = await projectManager.createProject({
      name,
      description,
      password: password !== undefined && password !== null ? String(password) : '',
      username: username || 'admin',
      color: color || '#10b981',
      icon: icon || 'pi pi-folder',
      createdBy: requestingUser,
      dbSource: dbSource || 'blank',
      tempDbFile,
      db_type: db_type || (dbSource === 'mysql' ? 'mysql' : 'sqlite'),
      mysql_config
    });

    res.json({
      success: true,
      message: result.message,
      result: result.project,
      logs: result.logs || []
    });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/_sutram/master/projects/mysql/databases
 * Auto-discovers available user databases on MySQL server
 */
masterRouter.post('/projects/mysql/databases', masterAuthStrict, async (req, res) => {
  try {
    const { MySQLIntrospector } = require('../packages/sutramcore-mysql');
    const { host, port, user, password } = req.body;
    const databases = await MySQLIntrospector.listDatabases({ host, port, user, password });
    res.json({ success: true, count: databases.length, result: databases });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/_sutram/master/projects/mysql/inspect
 * Pre-flight schema inspection for a candidate MySQL database
 */
masterRouter.post('/projects/mysql/inspect', masterAuthStrict, async (req, res) => {
  try {
    const { MySQLAdapter, MySQLIntrospector } = require('../packages/sutramcore-mysql');
    const { host, port, user, password, database } = req.body;
    const adapter = new MySQLAdapter({ host, port, user, password, database });
    await adapter.connect();
    try {
      const report = await MySQLIntrospector.introspect(adapter, database);
      res.json({ success: true, result: report });
    } finally {
      await adapter.close();
    }
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/_sutram/master/projects/:slug
 * Retrieves project details
 */
masterRouter.get('/projects/:slug', masterAuthStrict, async (req, res) => {
  try {
    if (!projectManager.userHasProjectAccess(req.masterUser._id, req.params.slug)) {
      return res.status(403).json({ success: false, error: 'Access denied to this project' });
    }
    const instance = await projectManager.getProject(req.params.slug);
    if (!instance) {
      return res.status(404).json({ success: false, error: `Project "${req.params.slug}" not found` });
    }
    res.json({ success: true, result: instance.project });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * PUT /api/_sutram/master/projects/:slug
 * Updates project metadata (name, description, color, icon)
 */
masterRouter.put('/projects/:slug', masterAuthStrict, (req, res) => {
  try {
    if (!projectManager.userHasProjectAccess(req.masterUser._id, req.params.slug)) {
      return res.status(403).json({ success: false, error: 'Access denied to this project' });
    }
    const updated = projectManager.updateProject(req.params.slug, req.body);
    res.json({ success: true, message: 'Project updated successfully', result: updated });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * DELETE /api/_sutram/master/projects/:slug
 * Archives / soft-deletes a project with optional zero-trace database purge
 */
masterRouter.delete('/projects/:slug', masterAuthStrict, async (req, res) => {
  try {
    if (req.masterUser.role !== 'superadmin' && req.masterUser.role !== 'admin') {
      return res.status(403).json({ success: false, error: 'Only administrators can delete projects' });
    }
    const purge = req.query.purge === 'true' || req.body?.purge === true;
    const result = await projectManager.deleteProject(req.params.slug, purge);
    res.json(result);
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/_sutram/master/projects/switch/:slug
 * Instantly switches server active database connection to this project
 */
masterRouter.post('/projects/switch/:slug', requireMasterAuth({ allowLan: true }), async (req, res) => {
  try {
    if (req.masterUser && !projectManager.userHasProjectAccess(req.masterUser._id, req.params.slug)) {
      return res.status(403).json({ success: false, error: 'Access denied to this project' });
    }
    const instance = await projectManager.setActiveProject(req.params.slug);
    res.json({
      success: true,
      message: `Active project connection switched to "${instance.project.project_name}" (${instance.project.project_slug})`,
      activeProject: instance.project
    });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/_sutram/master/projects/active
 * Returns current active project info
 */
masterRouter.get('/projects/active', masterAuthStrict, async (req, res) => {
  try {
    const instance = await projectManager.getActiveProject();
    res.json({
      success: true,
      activeProject: instance.project
    });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/_sutram/master/users
 * Returns list of master workspace users
 */
masterRouter.get('/users', masterAuthStrict, (req, res) => {
  try {
    if (req.masterUser.role !== 'superadmin' && req.masterUser.role !== 'admin') {
      return res.status(403).json({ success: false, error: 'Admin access required' });
    }
    const users = projectManager.getMasterUsers();
    res.json({ success: true, count: users.length, result: users });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/_sutram/master/users/:userId/projects
 * Returns list of projects accessible to a specific master user
 */
masterRouter.get('/users/:userId/projects', masterAuthStrict, (req, res) => {
  try {
    if (req.masterUser.role !== 'superadmin' && req.masterUser.role !== 'admin' && Number(req.masterUser._id) !== Number(req.params.userId)) {
      return res.status(403).json({ success: false, error: 'Forbidden' });
    }
    const access = projectManager.getUserProjects(req.params.userId);
    res.json({ success: true, count: access.length, result: access });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/_sutram/master/users
 * Creates a new master workspace user (supports blank password)
 */
masterRouter.post('/users', masterAuthStrict, (req, res) => {
  try {
    if (req.masterUser.role !== 'superadmin' && req.masterUser.role !== 'admin') {
      return res.status(403).json({ success: false, error: 'Admin access required' });
    }
    const user = projectManager.createMasterUser(req.body);
    res.json({ success: true, message: `Master user "${user.username}" created`, result: user });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * PUT /api/_sutram/master/users/:userId
 * Updates master user profile, role, or permissions
 */
masterRouter.put('/users/:userId', masterAuthStrict, (req, res) => {
  try {
    if (req.masterUser.role !== 'superadmin' && req.masterUser.role !== 'admin') {
      return res.status(403).json({ success: false, error: 'Admin access required' });
    }
    const updated = projectManager.updateMasterUser(req.params.userId, req.body);
    res.json({ success: true, message: 'User updated successfully', result: updated });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/_sutram/master/login
 * Validates master user credentials for Workspace Hub (blank password supported)
 */
masterRouter.post('/login', (req, res) => {
  try {
    const { username, password = '' } = req.body || {};
    if (!username || !String(username).trim()) {
      return res.status(400).json({ success: false, error: 'यूज़रनेम आवश्यक है (Username is required)' });
    }
    const user = projectManager.verifyMasterUser(username, password);
    if (!user) {
      return res.status(401).json({ success: false, error: 'अमान्य यूज़रनेम या पासवर्ड (Invalid username or password)' });
    }
    res.json({ success: true, message: 'लॉगिन सफल (Login successful)', result: user });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/_sutram/master/projects/:slug/access
 */
masterRouter.get('/projects/:slug/access', masterAuthStrict, async (req, res) => {
  try {
    if (req.masterUser.role !== 'superadmin' && req.masterUser.role !== 'admin') {
      return res.status(403).json({ success: false, error: 'Admin access required' });
    }
    const instance = await projectManager.getProject(req.params.slug);
    if (!instance) return res.status(404).json({ success: false, error: 'Project not found' });
    const members = projectManager.getProjectAccess(instance.project._id);
    res.json({ success: true, count: members.length, result: members });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/_sutram/master/projects/:slug/access
 */
masterRouter.post('/projects/:slug/access', masterAuthStrict, async (req, res) => {
  try {
    if (req.masterUser.role !== 'superadmin' && req.masterUser.role !== 'admin') {
      return res.status(403).json({ success: false, error: 'Admin access required' });
    }
    const instance = await projectManager.getProject(req.params.slug);
    if (!instance) return res.status(404).json({ success: false, error: 'Project not found' });
    const { userId, accessRole } = req.body;
    projectManager.grantProjectAccess(userId, instance.project._id, accessRole || 'member');
    res.json({ success: true, message: 'Access granted successfully' });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * DELETE /api/_sutram/master/projects/:slug/access/:userId
 */
masterRouter.delete('/projects/:slug/access/:userId', masterAuthStrict, async (req, res) => {
  try {
    if (req.masterUser.role !== 'superadmin' && req.masterUser.role !== 'admin') {
      return res.status(403).json({ success: false, error: 'Admin access required' });
    }
    const instance = await projectManager.getProject(req.params.slug);
    if (!instance) return res.status(404).json({ success: false, error: 'Project not found' });
    projectManager.revokeProjectAccess(req.params.userId, instance.project._id);
    res.json({ success: true, message: 'Access revoked successfully' });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// Mount masterRouter
app.use('/api/_sutram/master', masterRouter);
app.use('/_sutram/master', masterRouter);

// ─────────────────────────────────────────────────────────────
// 4. Project-Scoped Demo Seed & SutramEngine Unified Platform Router
// ─────────────────────────────────────────────────────────────

/**
 * POST /api/_sutram/seed-demo
 * Seeds starter tables in the active project database
 */
app.post(['/api/_sutram/seed-demo', '/_sutram/seed-demo'], requireProjectAuth, requireProjectAdmin, async (req, res) => {
  try {
    const { engine, excel } = await getActiveProject(req);
    const existing = Object.keys(engine._schema || {}).filter(t => !t.startsWith('sys_') && !t.startsWith('xls_'));
    if (existing.length > 0) {
      return res.json({ success: true, message: 'Database already has tables', tables: existing });
    }

    await engine.schema.createTable({
      table_name: 'item',
      label: 'Item Master (सामग्री सूची)',
      description: 'Products and items inventory master',
      columns: [
        { column_name: 'item_name', col_type: 'string', label: 'Item Name', is_required: 1 },
        { column_name: 'item_code', col_type: 'string', label: 'Item Code', is_required: 0 },
        { column_name: 'category', col_type: 'string', label: 'Category', is_required: 0 },
        { column_name: 'unit', col_type: 'string', label: 'Unit', is_required: 0 },
        { column_name: 'rate', col_type: 'number', label: 'Standard Rate', is_required: 0 },
        { column_name: 'active', col_type: 'boolean', label: 'Active', default_value: '1' }
      ]
    });

    await engine.schema.createTable({
      table_name: 'contact',
      label: 'Contacts & Parties (पार्टी विवरण)',
      description: 'Vendors, customers, and counterparties',
      columns: [
        { column_name: 'party_name', col_type: 'string', label: 'Party Name', is_required: 1 },
        { column_name: 'phone', col_type: 'string', label: 'Phone Number', is_required: 0 },
        { column_name: 'city', col_type: 'string', label: 'City', is_required: 0 },
        { column_name: 'gst_num', col_type: 'string', label: 'GST Number', is_required: 0 },
        { column_name: 'balance', col_type: 'number', label: 'Current Balance', default_value: '0' }
      ]
    });

    await engine.schema.createTable({
      table_name: 'stock_ledger',
      label: 'Stock Ledger (स्टॉक रजिस्टर)',
      description: 'Inventory transactions ledger',
      columns: [
        { column_name: 'entry_date', col_type: 'string', label: 'Date', is_required: 1 },
        { column_name: 'item_name', col_type: 'string', label: 'Item Name', is_required: 1 },
        { column_name: 'voucher_type', col_type: 'string', label: 'Inward / Outward', is_required: 1 },
        { column_name: 'quantity', col_type: 'number', label: 'Quantity', is_required: 1 },
        { column_name: 'remarks', col_type: 'string', label: 'Remarks', is_required: 0 }
      ]
    });

    await projectManager._syncExcelRegistrations(engine, excel, true);

    await engine.insert('item', { item_name: 'Basmati Rice (बासमती चावल)', item_code: 'RICE-01', category: 'Grains', unit: 'KG', rate: 85, active: 1 }, false);
    await engine.insert('item', { item_name: 'Mustard Oil (सरसों का तेल)', item_code: 'OIL-02', category: 'Oils', unit: 'Litre', rate: 140, active: 1 }, false);
    await engine.insert('item', { item_name: 'Pure Desi Ghee (शुद्ध घी)', item_code: 'GHEE-01', category: 'Dairy', unit: 'KG', rate: 550, active: 1 }, false);

    await engine.insert('contact', { party_name: 'Shree Krishna Traders', phone: '9876543210', city: 'Jaipur', gst_num: '08AAAAA0000A1Z5', balance: 12500 }, false);
    await engine.insert('contact', { party_name: 'Radhe Shyam & Sons', phone: '9829012345', city: 'Delhi', gst_num: '07BBBBB1111B1Z2', balance: -4500 }, false);

    res.json({
      success: true,
      message: 'Demo ERP tables seeded successfully in project!',
      tables: ['item', 'contact', 'stock_ledger']
    });
  } catch (err) {
    console.error('[sutramServer] seed-demo error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ─────────────────────────────────────────────────────────────
// 5. Dynamic Project SutramExcel Routing
// ─────────────────────────────────────────────────────────────
app.use(['/_sutram/excel', '/api/_sutram/excel', '/api/sutram/excel'], requireProjectAuth, async (req, res, next) => {
  try {
    const { excel } = await getActiveProject(req);
    return excel.router()(req, res, next);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ─────────────────────────────────────────────────────────────
// 6. Dynamic SutramVision (Visual Document & Handwriting OCR AI)
// ─────────────────────────────────────────────────────────────
const { SutramVision } = require('../packages/sutramVision');
const sutramVision = new SutramVision();
app.use(['/_sutram/vision', '/api/_sutram/vision', '/api/sutram/vision'], requireProjectAuth, async (req, res, next) => {
  try {
    const { engine } = await getActiveProject(req);
    if (req.projectUser && req.projectUser.role !== 'admin' && req.projectUser.can_ocr !== 1) {
      return res.status(403).json({ success: false, error: 'AI Vision OCR permission is disabled for your user account.' });
    }
    req.sutramEngine = engine;
    req.projectDb = engine.db || null;
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
  return sutramVision.router()(req, res, next);
});

// ─────────────────────────────────────────────────────────────
// 7. Dynamic Project SutramEngine REST APIs
//    (All /_sutram/schema/*, /_sutram/auth/*, /_sutram/reminders/*,
//     /_sutram/search/*, /_sutram/menu, /_sutram/reports/* & CRUD)
// ─────────────────────────────────────────────────────────────
const passThroughMiddleware = (req, res, next) => next();

function getProjectEngineRouter(projectInfo) {
  if (projectInfo._engineRouter) return projectInfo._engineRouter;
  const { engine, excel } = projectInfo;
  projectInfo._engineRouter = engine.router({
    authMiddleware: passThroughMiddleware,
    loginMiddleware: passThroughMiddleware,
    adminMiddleware: requireProjectAdmin,
    getProjectSlug: (req) => projectInfo.project?.project_slug || getRequestProjectSlug(req, projectInfo),
    authorizeProjectAccess: async (req, res) => {
      const slug = projectInfo.project?.project_slug || getRequestProjectSlug(req, projectInfo);
      if (req.masterUser && !projectManager.userHasProjectAccess(req.masterUser._id, slug)) {
        res.status(403).json({ success: false, error: 'You do not have access to this project.' });
        return true;
      }
      if (req.lanSession && req.lanSession.projectId && req.lanSession.projectId !== slug) {
        res.status(403).json({ success: false, error: 'LAN token does not grant access to this project.' });
        return true;
      }
      return false;
    },
    issueProjectToken: (user, req) => {
      const slug = projectInfo.project?.project_slug || getRequestProjectSlug(req, projectInfo);
      return projectManager.sessionManager.issueProjectToken(slug, user);
    },
    issueUnmaskToken: (user, table, column, req) => {
      const slug = projectInfo.project?.project_slug || getRequestProjectSlug(req, projectInfo);
      return projectManager.sessionManager.issueUnmaskToken(slug, user._id, table, column);
    },
    onSchemaChange: async () => {
      await projectManager._syncExcelRegistrations(engine, excel, true);
    },
    getExcelConfigs: () => excel?._configs || null
  });
  return projectInfo._engineRouter;
}

const masterLoginGuard = requireMasterAuth({ allowLan: true });

function dispatchProjectEngine(req, res, next) {
  const isLoginCall = /^\/_sutram\/(auth|schema\/auth)\/(login|auto-login)$/.test(req.path);
  const authGuard = isLoginCall ? masterLoginGuard : requireProjectAuth;
  return authGuard(req, res, async () => {
    try {
      const activeProjectInfo = await getActiveProject(req);
      return getProjectEngineRouter(activeProjectInfo)(req, res, next);
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  });
}

// Mount non-/api _sutram aliases for legacy clients (keeping req.url intact)
app.use((req, res, next) => {
  if (/^\/_sutram\/(schema|auth|reminders|search|menu|reports)(\/|$)/.test(req.path)) {
    return dispatchProjectEngine(req, res, next);
  }
  return next();
});

app.use('/api', (req, res, next) => {
  // Let system diagnostics and server-level _sutram namespaces pass through cleanly;
  // all engine-owned /_sutram/* and CRUD routes are handled by engine.router().
  if (
    req.path === '/' ||
    req.path === '/status' ||
    req.path === '/health' ||
    /^\/_sutram\/(master|excel|vision|lan|update)(\/|$)/.test(req.path)
  ) {
    return next();
  }
  return dispatchProjectEngine(req, res, next);
});

// ─────────────────────────────────────────────────────────────
// 9. Root & Healthcheck (Serve Angular Single Page App on `/`)
// ─────────────────────────────────────────────────────────────
async function sendApiStatus(req, res) {
  const masterToken = extractBearerOrHeader(req, 'x-master-token');
  const validMaster = masterToken ? projectManager.sessionManager.verifyToken(masterToken, 'master') : null;
  const payload = {
    app: 'Sutram Multi-Project Universal ERP Engine Platform',
    status: 'online',
    frontend: fs.existsSync(path.join(uiDistPath, 'index.html')) ? 'Integrated SutramUI Production Bundle' : 'SutramUI Dev Server (port 4300)'
  };
  if (validMaster) {
    payload.projectsCount = projectManager.listProjects(validMaster.username).length;
  }
  res.json(payload);
}

app.get(['/api', '/api/status'], sendApiStatus);

app.get('/', async (req, res, next) => {
  const indexHtml = path.join(uiDistPath, 'index.html');
  if (fs.existsSync(indexHtml) && req.accepts('html')) {
    return res.sendFile(indexHtml);
  }
  await sendApiStatus(req, res);
});

app.get('/api/health', (req, res) => {
  const activePort = server?.address?.()?.port || config.port;
  res.json({
    status: 'online',
    app: 'Sutram Multi-Project ERP Server',
    port: activePort,
    timestamp: new Date().toISOString()
  });
});

// ─────────────────────────────────────────────────────────────
// 9. LAN Network Discovery & Sharing REST APIs (sutramLan)
// ─────────────────────────────────────────────────────────────
const SutramLan = require('../packages/sutramLan');
const UpdateManager = require('./src/UpdateManager');

const sutramLan = new SutramLan({
  nodeName: config.nodeName || require('os').hostname() || 'Sutram Workstation',
  httpPort: config.port || 3300,
  broadcastPort: 43210
});

const updateManager = new UpdateManager({
  sutramRoot: path.resolve(__dirname, '../'),
  sutramServerDir: __dirname,
  sutramPackagesDir: path.resolve(__dirname, '../packages'),
  sutramUiDistDir: path.resolve(__dirname, '../dist'),
  backupsDir: path.resolve(config.dataDir, 'backups'),
  tempDir: path.resolve(config.dataDir, 'temp_updates')
});

const lanRouter = express.Router();

// GET /api/_sutram/lan/status - Local node identity & active peers count
lanRouter.get('/status', masterAuthStrict, (req, res) => {
  try {
    const nodeInfo = sutramLan.getNodeInfo();
    const peers = sutramLan.getPeers();
    res.json({ success: true, node: nodeInfo, peersCount: peers.length, peers });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// GET /api/_sutram/lan/peers - Discovered peers on local Wi-Fi / LAN
lanRouter.get('/peers', masterAuthStrict, (req, res) => {
  try {
    const peers = sutramLan.getPeers();
    res.json({ success: true, count: peers.length, result: peers });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/_sutram/lan/share - Toggle project sharing on LAN
lanRouter.post('/share', masterAuthStrict, async (req, res) => {
  try {
    const { projectId, name, authType, pin, password, description } = req.body;
    if (!projectId) return res.status(400).json({ success: false, error: 'projectId is required' });

    let tablesCount = 0;
    try {
      const proj = await projectManager.getProject(projectId);
      if (proj && proj.engine && typeof proj.engine.listPhysicalTables === 'function') {
        const phys = await proj.engine.listPhysicalTables();
        tablesCount = phys.filter(t => !t.startsWith('sys_') && !t.startsWith('xls_') && !t.startsWith('sqlite_')).length;
      }
    } catch {}

    sutramLan.shareProject({
      id: projectId,
      name: name || projectId,
      authType: authType || (pin ? 'pin' : (password ? 'password' : 'none')),
      pin,
      password,
      tablesCount,
      description
    });

    res.json({ success: true, message: `Project "${projectId}" is now live on LAN`, isLive: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/_sutram/lan/unshare - Stop sharing project on LAN
lanRouter.post('/unshare', masterAuthStrict, (req, res) => {
  try {
    const { projectId } = req.body;
    if (!projectId) return res.status(400).json({ success: false, error: 'projectId is required' });
    sutramLan.unshareProject(projectId);
    res.json({ success: true, message: `Project "${projectId}" is now private (local only)`, isLive: false });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/_sutram/lan/challenge - Request auth challenge for remote access
lanRouter.post('/challenge', (req, res) => {
  try {
    const { projectId } = req.body;
    if (!projectId) return res.status(400).json({ success: false, error: 'projectId is required' });
    const result = sutramLan.createAuthChallenge(projectId);
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/_sutram/lan/auth - Verify PIN/Password challenge solution
lanRouter.post('/auth', (req, res) => {
  try {
    const { challenge, response, secret } = req.body;
    if (!challenge) return res.status(400).json({ success: false, error: 'challenge is required' });
    const result = sutramLan.verifyAuthResponse(challenge, response, secret);
    if (!result.success) {
      return res.status(401).json({ success: false, error: result.error || 'Authentication failed' });
    }
    res.json({ success: true, token: result.token });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.use('/api/_sutram/lan', lanRouter);

// ─────────────────────────────────────────────────────────────
// 9B. Application Zip Update APIs (Safe Replacement Engine)
// ─────────────────────────────────────────────────────────────
const updateRouter = express.Router();
updateRouter.use(masterAuthStrict, (req, res, next) => {
  if (req.masterUser.role !== 'superadmin' && req.masterUser.role !== 'admin') {
    return res.status(403).json({ success: false, error: 'Superadmin/Admin privileges required for system updates.' });
  }
  return next();
});

// POST /api/_sutram/update/upload - Upload and apply update.zip
updateRouter.post('/upload', tempUpload.single('updateZip'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ success: false, error: 'No update ZIP file provided' });
    }
    const result = await updateManager.applyUpdate(req.file.path);
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// GET /api/_sutram/update/backups - List previous restore points
updateRouter.get('/backups', (req, res) => {
  try {
    const backups = updateManager.listBackups();
    res.json({ success: true, count: backups.length, result: backups });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/_sutram/update/rollback - Restore from a previous backup
updateRouter.post('/rollback', (req, res) => {
  try {
    const { backupId } = req.body;
    if (!backupId) return res.status(400).json({ success: false, error: 'backupId is required' });
    const result = updateManager.rollbackBackup(backupId);
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.use('/api/_sutram/update', updateRouter);

// ─────────────────────────────────────────────────────────────
// 9C. HTML5 Client-Side Routing Fallback (Angular Single Page App)
// ─────────────────────────────────────────────────────────────
if (fs.existsSync(uiDistPath)) {
  app.get('*', (req, res, next) => {
    // Let API routes fall through
    if (req.path.startsWith('/api') || req.path.startsWith('/_sutram')) {
      return next();
    }
    const indexHtml = path.join(uiDistPath, 'index.html');
    if (fs.existsSync(indexHtml)) {
      return res.sendFile(indexHtml);
    }
    next();
  });
}

// ─────────────────────────────────────────────────────────────
// 10. Start Server (Automatic Port Hunting if Port is in Use)
// ─────────────────────────────────────────────────────────────
let server = null;

function listenWithPortHunting(startPort, maxTries = 20) {
  return new Promise((resolve, reject) => {
    let currentPort = startPort;
    let attempts = 0;

    function tryBind() {
      const srv = app.listen(currentPort);

      srv.on('listening', async () => {
        config.port = currentPort;
        server = srv;
        try {
          sutramLan.httpPort = currentPort;
          await sutramLan.start();
          console.log(`📡 [sutramLan] Active on UDP Port ${sutramLan.broadcastPort} (Node: "${sutramLan.nodeName}", HTTP: ${currentPort})`);
        } catch (lanErr) {
          console.warn(`⚠️ [sutramLan] Warning: Could not bind UDP port: ${lanErr.message}`);
        }

        // Write runtime file so desktop launchers & local scripts know the active port
        try {
          fs.writeFileSync(path.resolve(config.dataDir, '.sutram_runtime.json'), JSON.stringify({
            port: currentPort,
            pid: process.pid,
            timestamp: new Date().toISOString()
          }, null, 2));
        } catch {}

        resolve(srv);
      });

      srv.on('error', (err) => {
        if (err.code === 'EADDRINUSE' && attempts < maxTries) {
          console.warn(`⚠️ [sutramServer] Port ${currentPort} is already in use. Hunting next available port...`);
          currentPort++;
          attempts++;
          setTimeout(tryBind, 50);
        } else {
          reject(err);
        }
      });
    }

    tryBind();
  });
}

if (require.main === module) {
  listenWithPortHunting(config.port).then((activeServer) => {
    const projects = projectManager.listProjects();
    const boundPort = activeServer.address().port;
    console.log(`
╔═══════════════════════════════════════════════════════════════════╗
║             SUTRAM MULTI-PROJECT ERP ENGINE SERVER                ║
║           Universal Multi-Database Workspace Platform             ║
╠═══════════════════════════════════════════════════════════════════╣
║  🌐 Backend API:        http://localhost:${boundPort}                     ║
║  📡 LAN Mesh Status:    http://localhost:${boundPort}/api/_sutram/lan/status      ║
║  🚀 Master Projects:    http://localhost:${boundPort}/api/_sutram/master/projects ║
║  📊 Active Projects:    ${projects.length} workspace database(s) loaded       ║
║  💾 Master Registry:    sutram_master.db (Managed Mode)           ║
║  💻 Web & Browser:      http://localhost:${boundPort} (Universal Access)  ║
╚═══════════════════════════════════════════════════════════════════╝
    `);
  }).catch((err) => {
    console.error('❌ [sutramServer] Failed to bind to any available port:', err);
    process.exit(1);
  });
}

module.exports = { app, server, projectManager, getActiveProject, sutramLan };
