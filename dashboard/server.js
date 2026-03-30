// dashboard/server.js — Full CRUD dashboard server for config-driven white-label engine
// Built-in Node http module + sql.js. No Express. CommonJS.

const http = require('http');
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const config = require('../core/config');
const contextLoader = require('../core/context-loader');
const memory = require('../core/memory');

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const MIME_TYPES = {
  '.html': 'text/html',
  '.css': 'text/css',
  '.js': 'application/javascript',
  '.json': 'application/json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

function corsHeaders() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  };
}

function jsonResponse(res, statusCode, data) {
  const body = JSON.stringify(data);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json',
    ...corsHeaders(),
  });
  res.end(body);
}

function errorResponse(res, statusCode, message) {
  jsonResponse(res, statusCode, { error: message });
}

function parseBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    const MAX_BODY = 2 * 1024 * 1024; // 2 MB limit

    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf-8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch (err) {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

// Parse URL into { pathname, query } without external modules
function parseUrl(rawUrl) {
  const qIdx = rawUrl.indexOf('?');
  const pathname = qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx);
  const query = {};
  if (qIdx !== -1) {
    const qs = rawUrl.slice(qIdx + 1);
    for (const pair of qs.split('&')) {
      const [k, v] = pair.split('=');
      if (k) query[decodeURIComponent(k)] = v ? decodeURIComponent(v) : '';
    }
  }
  return { pathname, query };
}

// Sanitize a context file key to prevent path traversal
function sanitizeKey(key) {
  return key.replace(/[^a-zA-Z0-9_-]/g, '');
}

// ---------------------------------------------------------------------------
// PM2 helpers
// ---------------------------------------------------------------------------

function pm2Status() {
  try {
    const raw = execSync('pm2 jlist', { encoding: 'utf-8', timeout: 5000 });
    return JSON.parse(raw).map((p) => ({
      name: p.name,
      status: p.pm2_env?.status || 'unknown',
      cpu: p.monit?.cpu || 0,
      memory: p.monit?.memory || 0,
      uptime: p.pm2_env?.pm_uptime || null,
      restarts: p.pm2_env?.restart_time || 0,
    }));
  } catch {
    return [];
  }
}

function pm2Logs(lines = 60) {
  try {
    const stdout = execSync(`pm2 logs --nostream --lines ${lines} 2>&1`, {
      encoding: 'utf-8',
      timeout: 8000,
    });
    return stdout;
  } catch {
    return '(pm2 logs unavailable)';
  }
}

// ---------------------------------------------------------------------------
// DB helpers — memory module must be initialized before use
// ---------------------------------------------------------------------------

let dbReady = false;

async function ensureDb() {
  if (!dbReady) {
    await memory.init();
    dbReady = true;
  }
}

function dbStats() {
  const db = memory.db();
  if (!db) return {};

  const count = (table) => {
    const r = memory.queryOne(`SELECT COUNT(*) as c FROM ${table}`);
    return r ? r.c : 0;
  };

  const byStatus = (table) => {
    return memory.queryAll(`SELECT status, COUNT(*) as c FROM ${table} GROUP BY status`);
  };

  return {
    posts: {
      total: count('posts'),
      byStatus: byStatus('posts'),
    },
    engagements: {
      total: count('engagements'),
      byStatus: byStatus('engagements'),
    },
    learnings: { total: count('learnings') },
    topics: { total: count('topics') },
  };
}

// ---------------------------------------------------------------------------
// Sanitize config — strip env var values from serialized output
// ---------------------------------------------------------------------------

function sanitizedConfig() {
  const cfg = JSON.parse(JSON.stringify(config.raw()));

  // Redact notifications env references — show key names but not resolved values
  if (cfg.notifications) {
    for (const channel of Object.values(cfg.notifications)) {
      if (typeof channel === 'object') {
        for (const [k, v] of Object.entries(channel)) {
          if (k.endsWith('_env') && typeof v === 'string') {
            channel[k] = v; // keep env var name, just don't resolve it
          }
        }
      }
    }
  }

  return cfg;
}

// ---------------------------------------------------------------------------
// Bot feed reader
// ---------------------------------------------------------------------------

function readBotFeed(limit = 100) {
  const feedPath = path.join(__dirname, '..', 'bot_feed.json');
  try {
    const raw = fs.readFileSync(feedPath, 'utf-8');
    const messages = JSON.parse(raw);
    return Array.isArray(messages) ? messages.slice(-limit) : [];
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Route handlers
// ---------------------------------------------------------------------------

async function handleApi(req, res, pathname, query) {
  const method = req.method;

  // -----------------------------------------------------------------------
  // READ APIs
  // -----------------------------------------------------------------------

  // GET /api/overview
  if (method === 'GET' && pathname === '/api/overview') {
    await ensureDb();
    const stats = dbStats();
    const recentPosts = memory.getRecentPosts({ limit: 8 });
    const topTopics = memory.getTopicCoverage({ limit: 10 });
    const processes = pm2Status();

    return jsonResponse(res, 200, {
      processes,
      stats,
      recentPosts,
      topTopics,
    });
  }

  // GET /api/posts
  if (method === 'GET' && pathname === '/api/posts') {
    await ensureDb();
    const opts = {};
    if (query.status) opts.statuses = [query.status];
    if (query.outlet) opts.outletId = query.outlet;
    if (query.platform) opts.platform = query.platform;
    opts.limit = parseInt(query.limit, 10) || 50;
    const posts = memory.getRecentPosts(opts);
    return jsonResponse(res, 200, { posts });
  }

  // GET /api/post/:id
  if (method === 'GET' && pathname.startsWith('/api/post/')) {
    await ensureDb();
    const id = pathname.slice('/api/post/'.length);
    const post = memory.getPostById(id);
    if (!post) return errorResponse(res, 404, 'Post not found');
    const learnings = memory.getLearningsFor(id);
    return jsonResponse(res, 200, { post, learnings });
  }

  // GET /api/calendar
  if (method === 'GET' && pathname === '/api/calendar') {
    const outlets = config.getOutlets();
    const calendar = outlets.map((o) => ({
      id: o.id,
      name: o.name,
      platform: o.platform,
      cron: o.cron,
      cron_label: o.cron_label,
      active: o.active !== false,
    }));
    return jsonResponse(res, 200, { calendar });
  }

  // GET /api/sources
  if (method === 'GET' && pathname === '/api/sources') {
    return jsonResponse(res, 200, {
      sources: config.getNewsSources(),
      config: config.getNewsConfig(),
    });
  }

  // GET /api/logs
  if (method === 'GET' && pathname === '/api/logs') {
    const lines = parseInt(query.lines, 10) || 60;
    return jsonResponse(res, 200, { logs: pm2Logs(lines) });
  }

  // GET /api/approved
  if (method === 'GET' && pathname === '/api/approved') {
    await ensureDb();
    const posts = memory.getRecentPosts({
      limit: 30,
      statuses: ['approved', 'published'],
    });
    return jsonResponse(res, 200, { posts });
  }

  // GET /api/feed
  if (method === 'GET' && pathname === '/api/feed') {
    const limit = parseInt(query.limit, 10) || 100;
    return jsonResponse(res, 200, { messages: readBotFeed(limit) });
  }

  // GET /api/schedules
  if (method === 'GET' && pathname === '/api/schedules') {
    let jobs = [];
    try {
      const scheduler = require('../core/scheduler');
      jobs = scheduler.getJobs();
    } catch {
      // scheduler not wired yet — return config-based schedules
      const outlets = config.getActiveOutlets();
      jobs = outlets
        .filter((o) => o.cron)
        .map((o) => ({ id: `outlet:${o.id}`, label: o.name, cron: o.cron }));

      const community = config.getCommunity();
      if (community.scanner?.schedule) {
        jobs.push({
          id: 'scanner',
          label: 'News Scanner',
          cron: community.scanner.schedule,
        });
      }
      if (community.reddit?.tiers?.tier1?.schedule) {
        jobs.push({
          id: 'reddit:tier1',
          label: 'Reddit Tier 1',
          cron: community.reddit.tiers.tier1.schedule,
        });
      }
      if (community.reddit?.tiers?.tier2?.schedule) {
        jobs.push({
          id: 'reddit:tier2',
          label: 'Reddit Tier 2',
          cron: community.reddit.tiers.tier2.schedule,
        });
      }
      if (community.reddit?.ideas_schedule) {
        jobs.push({
          id: 'reddit:ideas',
          label: 'Reddit Post Ideas',
          cron: community.reddit.ideas_schedule,
        });
      }
    }
    return jsonResponse(res, 200, { jobs });
  }

  // -----------------------------------------------------------------------
  // CONFIG — Read / Write
  // -----------------------------------------------------------------------

  // GET /api/config
  if (method === 'GET' && pathname === '/api/config') {
    return jsonResponse(res, 200, sanitizedConfig());
  }

  // PUT /api/config/tenant
  if (method === 'PUT' && pathname === '/api/config/tenant') {
    const body = await parseBody(req);
    if (!body || typeof body !== 'object') {
      return errorResponse(res, 400, 'Body must be a JSON object');
    }
    config.updateSection('tenant', body);
    return jsonResponse(res, 200, { ok: true, tenant: config.getTenant() });
  }

  // PUT /api/config/voice
  if (method === 'PUT' && pathname === '/api/config/voice') {
    const body = await parseBody(req);
    if (!body || typeof body !== 'object') {
      return errorResponse(res, 400, 'Body must be a JSON object');
    }
    config.updateSection('voice', body);
    return jsonResponse(res, 200, { ok: true, voice: config.getVoice() });
  }

  // PUT /api/config/founder
  if (method === 'PUT' && pathname === '/api/config/founder') {
    const body = await parseBody(req);
    if (!body || typeof body !== 'object') {
      return errorResponse(res, 400, 'Body must be a JSON object');
    }
    config.updateSection('founder', body);
    return jsonResponse(res, 200, { ok: true, founder: config.getFounder() });
  }

  // PUT /api/config/dashboard
  if (method === 'PUT' && pathname === '/api/config/dashboard') {
    const body = await parseBody(req);
    if (!body || typeof body !== 'object') {
      return errorResponse(res, 400, 'Body must be a JSON object');
    }
    config.updateSection('dashboard', body);
    return jsonResponse(res, 200, {
      ok: true,
      dashboard: config.getDashboard(),
    });
  }

  // -----------------------------------------------------------------------
  // OUTLETS CRUD
  // -----------------------------------------------------------------------

  // GET /api/outlets
  if (method === 'GET' && pathname === '/api/outlets') {
    return jsonResponse(res, 200, { outlets: config.getOutlets() });
  }

  // POST /api/outlets
  if (method === 'POST' && pathname === '/api/outlets') {
    const body = await parseBody(req);
    if (!body || !body.id || !body.name || !body.platform) {
      return errorResponse(
        res,
        400,
        'Required fields: id, name, platform'
      );
    }

    const outlets = config.getOutlets();
    if (outlets.find((o) => o.id === body.id)) {
      return errorResponse(res, 409, `Outlet id "${body.id}" already exists`);
    }

    // Defaults
    const outlet = {
      id: body.id,
      name: body.name,
      platform: body.platform,
      page: body.page || body.platform,
      format: body.format || 'linkedin_post',
      id_prefix: body.id_prefix || body.id.slice(0, 2).toUpperCase(),
      state_file: body.state_file || `state/${body.id.toLowerCase()}_state.json`,
      approved_dir: body.approved_dir || 'approved_posts',
      context_keys: body.context_keys || [],
      memory_agent: body.memory_agent || body.id.toLowerCase(),
      specialist_role: body.specialist_role || 'content_creator',
      brand_guardian_role: body.brand_guardian_role || null,
      cron: body.cron || null,
      cron_label: body.cron_label || '',
      active: body.active !== false,
    };

    outlets.push(outlet);
    config.updateSection('outlets', outlets);
    return jsonResponse(res, 201, { ok: true, outlet });
  }

  // PUT /api/outlets/:id
  if (method === 'PUT' && pathname.startsWith('/api/outlets/')) {
    const outletId = decodeURIComponent(pathname.slice('/api/outlets/'.length));
    const body = await parseBody(req);
    if (!body || typeof body !== 'object') {
      return errorResponse(res, 400, 'Body must be a JSON object');
    }

    const outlets = config.getOutlets();
    const idx = outlets.findIndex((o) => o.id === outletId);
    if (idx === -1) return errorResponse(res, 404, 'Outlet not found');

    // Merge — do not allow changing the id
    const updated = { ...outlets[idx], ...body, id: outletId };
    outlets[idx] = updated;
    config.updateSection('outlets', outlets);
    return jsonResponse(res, 200, { ok: true, outlet: updated });
  }

  // DELETE /api/outlets/:id
  if (method === 'DELETE' && pathname.startsWith('/api/outlets/')) {
    const outletId = decodeURIComponent(pathname.slice('/api/outlets/'.length));
    const outlets = config.getOutlets();
    const idx = outlets.findIndex((o) => o.id === outletId);
    if (idx === -1) return errorResponse(res, 404, 'Outlet not found');

    outlets.splice(idx, 1);
    config.updateSection('outlets', outlets);
    return jsonResponse(res, 200, { ok: true, deleted: outletId });
  }

  // -----------------------------------------------------------------------
  // CONTEXT FILES CRUD
  // -----------------------------------------------------------------------

  // GET /api/context
  if (method === 'GET' && pathname === '/api/context') {
    return jsonResponse(res, 200, { files: contextLoader.listContextFiles() });
  }

  // GET /api/context/:key
  if (method === 'GET' && pathname.startsWith('/api/context/')) {
    const key = sanitizeKey(pathname.slice('/api/context/'.length));
    if (!key) return errorResponse(res, 400, 'Invalid context key');
    const content = contextLoader.loadContext(`${key}.md`);
    if (!content) return errorResponse(res, 404, 'Context file not found or empty');
    return jsonResponse(res, 200, { key, content });
  }

  // PUT /api/context/:key
  if (method === 'PUT' && pathname.startsWith('/api/context/')) {
    const key = sanitizeKey(pathname.slice('/api/context/'.length));
    if (!key) return errorResponse(res, 400, 'Invalid context key');
    const body = await parseBody(req);
    if (!body || typeof body.content !== 'string') {
      return errorResponse(res, 400, 'Body must include { content: string }');
    }
    contextLoader.writeContextFile(key, body.content);
    return jsonResponse(res, 200, { ok: true, key });
  }

  // POST /api/context
  if (method === 'POST' && pathname === '/api/context') {
    const body = await parseBody(req);
    if (!body || !body.key || typeof body.content !== 'string') {
      return errorResponse(res, 400, 'Required: { key, content }');
    }
    const key = sanitizeKey(body.key);
    if (!key) return errorResponse(res, 400, 'Invalid key');

    // Check if file already exists
    const existing = contextLoader.listContextFiles().find((f) => f.key === key);
    if (existing) {
      return errorResponse(res, 409, `Context file "${key}" already exists. Use PUT to update.`);
    }
    contextLoader.writeContextFile(key, body.content);
    return jsonResponse(res, 201, { ok: true, key });
  }

  // DELETE /api/context/:key
  if (method === 'DELETE' && pathname.startsWith('/api/context/')) {
    const key = sanitizeKey(pathname.slice('/api/context/'.length));
    if (!key) return errorResponse(res, 400, 'Invalid context key');
    const deleted = contextLoader.deleteContextFile(key);
    if (!deleted) return errorResponse(res, 404, 'Context file not found');
    return jsonResponse(res, 200, { ok: true, deleted: key });
  }

  // -----------------------------------------------------------------------
  // NEWS SOURCES CRUD
  // -----------------------------------------------------------------------

  // GET /api/news-sources
  if (method === 'GET' && pathname === '/api/news-sources') {
    return jsonResponse(res, 200, {
      sources: config.getNewsSources(),
      config: config.getNewsConfig(),
    });
  }

  // POST /api/news-sources
  if (method === 'POST' && pathname === '/api/news-sources') {
    const body = await parseBody(req);
    if (!body || !body.name || !body.url) {
      return errorResponse(res, 400, 'Required: { name, url }');
    }
    const sources = config.getNewsSources();
    const source = {
      name: body.name,
      url: body.url,
      tier: body.tier || 2,
      topics: body.topics || [],
    };
    sources.push(source);
    config.updateSection('news_sources', sources);
    return jsonResponse(res, 201, { ok: true, source, index: sources.length - 1 });
  }

  // PUT /api/news-sources/:idx
  if (method === 'PUT' && pathname.startsWith('/api/news-sources/')) {
    const idx = parseInt(pathname.slice('/api/news-sources/'.length), 10);
    const sources = config.getNewsSources();
    if (isNaN(idx) || idx < 0 || idx >= sources.length) {
      return errorResponse(res, 404, 'Source index out of range');
    }
    const body = await parseBody(req);
    if (!body || typeof body !== 'object') {
      return errorResponse(res, 400, 'Body must be a JSON object');
    }
    sources[idx] = { ...sources[idx], ...body };
    config.updateSection('news_sources', sources);
    return jsonResponse(res, 200, { ok: true, source: sources[idx] });
  }

  // DELETE /api/news-sources/:idx
  if (method === 'DELETE' && pathname.startsWith('/api/news-sources/')) {
    const idx = parseInt(pathname.slice('/api/news-sources/'.length), 10);
    const sources = config.getNewsSources();
    if (isNaN(idx) || idx < 0 || idx >= sources.length) {
      return errorResponse(res, 404, 'Source index out of range');
    }
    const removed = sources.splice(idx, 1)[0];
    config.updateSection('news_sources', sources);
    return jsonResponse(res, 200, { ok: true, deleted: removed });
  }

  // PUT /api/news-config
  if (method === 'PUT' && pathname === '/api/news-config') {
    const body = await parseBody(req);
    if (!body || typeof body !== 'object') {
      return errorResponse(res, 400, 'Body must be a JSON object');
    }
    config.updateSection('news_config', body);
    return jsonResponse(res, 200, { ok: true, config: config.getNewsConfig() });
  }

  // -----------------------------------------------------------------------
  // COMMUNITY CHANNELS
  // -----------------------------------------------------------------------

  // GET /api/community
  if (method === 'GET' && pathname === '/api/community') {
    return jsonResponse(res, 200, config.getCommunity());
  }

  // PUT /api/community/reddit
  if (method === 'PUT' && pathname === '/api/community/reddit') {
    const body = await parseBody(req);
    if (!body || typeof body !== 'object') {
      return errorResponse(res, 400, 'Body must be a JSON object');
    }
    const community = config.getCommunity();
    community.reddit = { ...(community.reddit || {}), ...body };
    config.updateSection('community_channels', community);
    return jsonResponse(res, 200, { ok: true, reddit: community.reddit });
  }

  // PUT /api/community/scanner
  if (method === 'PUT' && pathname === '/api/community/scanner') {
    const body = await parseBody(req);
    if (!body || typeof body !== 'object') {
      return errorResponse(res, 400, 'Body must be a JSON object');
    }
    const community = config.getCommunity();
    community.scanner = { ...(community.scanner || {}), ...body };
    config.updateSection('community_channels', community);
    return jsonResponse(res, 200, { ok: true, scanner: community.scanner });
  }

  // -----------------------------------------------------------------------
  // OWNED TOPICS CRUD
  // -----------------------------------------------------------------------

  // GET /api/topics
  if (method === 'GET' && pathname === '/api/topics') {
    return jsonResponse(res, 200, { topics: config.getOwnedTopics() });
  }

  // POST /api/topics
  if (method === 'POST' && pathname === '/api/topics') {
    const body = await parseBody(req);
    if (!body || !body.id || !body.title) {
      return errorResponse(res, 400, 'Required: { id, title }');
    }
    const topics = config.getOwnedTopics();
    if (topics.find((t) => t.id === body.id)) {
      return errorResponse(res, 409, `Topic id "${body.id}" already exists`);
    }
    const topic = {
      id: body.id,
      category: body.category || 'general',
      title: body.title,
      angle: body.angle || '',
      outlets: body.outlets || '*',
    };
    topics.push(topic);
    config.updateSection('owned_topics', topics);
    return jsonResponse(res, 201, { ok: true, topic });
  }

  // PUT /api/topics/:id
  if (method === 'PUT' && pathname.startsWith('/api/topics/')) {
    const topicId = decodeURIComponent(pathname.slice('/api/topics/'.length));
    const body = await parseBody(req);
    if (!body || typeof body !== 'object') {
      return errorResponse(res, 400, 'Body must be a JSON object');
    }
    const topics = config.getOwnedTopics();
    const idx = topics.findIndex((t) => t.id === topicId);
    if (idx === -1) return errorResponse(res, 404, 'Topic not found');

    topics[idx] = { ...topics[idx], ...body, id: topicId };
    config.updateSection('owned_topics', topics);
    return jsonResponse(res, 200, { ok: true, topic: topics[idx] });
  }

  // DELETE /api/topics/:id
  if (method === 'DELETE' && pathname.startsWith('/api/topics/')) {
    const topicId = decodeURIComponent(pathname.slice('/api/topics/'.length));
    const topics = config.getOwnedTopics();
    const idx = topics.findIndex((t) => t.id === topicId);
    if (idx === -1) return errorResponse(res, 404, 'Topic not found');

    topics.splice(idx, 1);
    config.updateSection('owned_topics', topics);
    return jsonResponse(res, 200, { ok: true, deleted: topicId });
  }

  // -----------------------------------------------------------------------
  // SPECIALIST OVERRIDES
  // -----------------------------------------------------------------------

  // GET /api/specialists
  if (method === 'GET' && pathname === '/api/specialists') {
    return jsonResponse(res, 200, {
      overrides: config.getSpecialistOverrides(),
    });
  }

  // PUT /api/specialists/:role
  if (method === 'PUT' && pathname.startsWith('/api/specialists/')) {
    const role = decodeURIComponent(pathname.slice('/api/specialists/'.length));
    if (!role) return errorResponse(res, 400, 'Role is required');
    const body = await parseBody(req);
    if (!body || typeof body !== 'object') {
      return errorResponse(res, 400, 'Body must be a JSON object');
    }
    const overrides = config.getSpecialistOverrides();
    overrides[role] = { ...(overrides[role] || {}), ...body };
    config.updateSection('specialist_overrides', overrides);
    return jsonResponse(res, 200, { ok: true, role, override: overrides[role] });
  }

  // -----------------------------------------------------------------------
  // Fallthrough — unknown API route
  // -----------------------------------------------------------------------
  return errorResponse(res, 404, `Unknown API route: ${method} ${pathname}`);
}

// ---------------------------------------------------------------------------
// Static file server for dashboard/public
// ---------------------------------------------------------------------------

function serveStatic(req, res, pathname) {
  const publicDir = path.join(__dirname, 'public');

  // Default to index.html
  let filePath = path.join(publicDir, pathname === '/' ? 'index.html' : pathname);

  // Prevent directory traversal
  const resolved = path.resolve(filePath);
  if (!resolved.startsWith(path.resolve(publicDir))) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  // Check if file exists, fall back to index.html for SPA routing
  if (!fs.existsSync(resolved) || fs.statSync(resolved).isDirectory()) {
    filePath = path.join(publicDir, 'index.html');
  }

  try {
    const ext = path.extname(filePath).toLowerCase();
    const mime = MIME_TYPES[ext] || 'application/octet-stream';
    const content = fs.readFileSync(filePath);
    res.writeHead(200, {
      'Content-Type': mime,
      'Content-Length': content.length,
      ...corsHeaders(),
    });
    res.end(content);
  } catch {
    res.writeHead(404, corsHeaders());
    res.end('Not found');
  }
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

async function start() {
  // Load config before anything else
  config.load();

  const { port, host } = config.getDashboard();

  const server = http.createServer(async (req, res) => {
    const { pathname, query } = parseUrl(req.url);

    // Handle CORS preflight
    if (req.method === 'OPTIONS') {
      res.writeHead(204, corsHeaders());
      res.end();
      return;
    }

    // API routes
    if (pathname.startsWith('/api/')) {
      try {
        await handleApi(req, res, pathname, query);
      } catch (err) {
        console.error(`[Dashboard] API error: ${req.method} ${pathname}`, err);
        if (!res.headersSent) {
          errorResponse(res, 500, err.message || 'Internal server error');
        }
      }
      return;
    }

    // Static files
    serveStatic(req, res, pathname);
  });

  server.listen(port, host, () => {
    console.log(`[Dashboard] Running at http://${host}:${port}`);
  });

  return server;
}

// Allow running directly: node dashboard/server.js
if (require.main === module) {
  start().catch((err) => {
    console.error('[Dashboard] Failed to start:', err);
    process.exit(1);
  });
}

module.exports = { start };
