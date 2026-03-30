// core/memory.js — Config-driven shared SQLite memory layer for all agents
// Uses sql.js (pure JS SQLite) for cross-platform compatibility
// Generalized from a single-tenant version to support any tenant config

const initSqlJs = require('sql.js');
const fs = require('fs');
const path = require('path');

// Resolve DB path from config when available, with a safe fallback
function resolveDbPath() {
  try {
    const config = require('./config');
    const tenant = config.getTenant();
    if (tenant && tenant.id) {
      return path.join(__dirname, '..', 'memory', tenant.id + '.db');
    }
  } catch { /* config not loaded yet */ }
  return path.join(__dirname, '..', 'memory', 'default.db');
}

let db = null;
let dbPath = null;

// Initialize database — must be called before any other operations
async function init() {
  if (db) return db;
  dbPath = resolveDbPath();

  // Ensure memory directory exists
  const memDir = path.dirname(dbPath);
  if (!fs.existsSync(memDir)) {
    fs.mkdirSync(memDir, { recursive: true });
  }

  const SQL = await initSqlJs();
  if (fs.existsSync(dbPath)) {
    const buffer = fs.readFileSync(dbPath);
    db = new SQL.Database(buffer);
  } else {
    db = new SQL.Database();
  }
  initSchema();
  return db;
}

function save() {
  if (!db) return;
  const data = db.export();
  const buffer = Buffer.from(data);
  fs.writeFileSync(dbPath || resolveDbPath(), buffer);
}

function initSchema() {
  db.run(`
    CREATE TABLE IF NOT EXISTS posts (
      rowid INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT UNIQUE,
      platform TEXT NOT NULL,
      page TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'draft',
      category TEXT,
      sentiment TEXT,
      angle TEXT,
      headline TEXT,
      body TEXT,
      hashtags TEXT,
      news_source TEXT,
      news_title TEXT,
      relevance REAL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      actioned_at TEXT,
      notes TEXT,
      related_ids TEXT,
      outlet_id TEXT DEFAULT NULL
    )
  `);

  db.run(`
    CREATE TABLE IF NOT EXISTS engagements (
      rowid INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT UNIQUE,
      platform TEXT NOT NULL,
      persona TEXT,
      status TEXT NOT NULL DEFAULT 'draft',
      post_url TEXT,
      post_summary TEXT,
      author_name TEXT,
      author_title TEXT,
      subreddit TEXT,
      engagement_type TEXT,
      comment_body TEXT,
      mentions_st INTEGER DEFAULT 0,
      relevance REAL,
      confidence REAL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      actioned_at TEXT,
      outcome_notes TEXT
    )
  `);

  db.run(`
    CREATE TABLE IF NOT EXISTS learnings (
      rowid INTEGER PRIMARY KEY AUTOINCREMENT,
      ref_id TEXT,
      ref_type TEXT,
      platform TEXT,
      learning_text TEXT NOT NULL,
      tags TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);

  db.run(`
    CREATE TABLE IF NOT EXISTS topics (
      rowid INTEGER PRIMARY KEY AUTOINCREMENT,
      topic_key TEXT UNIQUE NOT NULL,
      last_covered TEXT,
      cover_count INTEGER DEFAULT 1,
      post_ids TEXT
    )
  `);

  // Safe migration: add outlet_id column if it doesn't already exist (for existing DBs)
  try {
    db.run(`ALTER TABLE posts ADD COLUMN outlet_id TEXT DEFAULT NULL`);
  } catch (e) {
    // Column already exists — ignore
  }

  save();
}

// --- ID generation ---
function generateId(prefix) {
  const tables = { 'ST': 'posts', 'RO': 'posts', 'LI': 'engagements', 'RD': 'engagements' };
  // If the prefix is in the known map, use that table. Otherwise, infer from prefix length/pattern.
  let table = tables[prefix];
  if (!table) {
    // For config-driven prefixes, try to determine table from outlet config
    try {
      const config = require('./config');
      const outlet = config.getOutletByPrefix(prefix);
      if (outlet) {
        // Content outlets write to posts, engagement prefixes write to engagements
        table = 'posts';
      }
    } catch { /* fallback */ }
    if (!table) table = 'posts'; // default to posts for unknown prefixes
  }
  const result = db.exec(`SELECT COUNT(*) as count FROM ${table} WHERE id LIKE '${prefix}-%'`);
  const count = result.length > 0 ? result[0].values[0][0] : 0;
  return `${prefix}-${String(count + 1).padStart(5, '0')}`;
}

// --- Posts ---
function insertPost({ platform, page, category, sentiment, angle, headline, body, hashtags, news_source, news_title, relevance, outlet_id, id_prefix }) {
  // Determine prefix: explicit id_prefix > outlet config > platform-based fallback
  let prefix = id_prefix;
  if (!prefix && outlet_id) {
    try {
      const config = require('./config');
      const outlet = config.getOutlet(outlet_id);
      if (outlet) prefix = outlet.id_prefix;
    } catch { /* fallback */ }
  }
  if (!prefix) {
    prefix = platform === 'reddit' ? 'RO' : 'ST';
  }

  const id = generateId(prefix);
  db.run(
    `INSERT INTO posts (id, platform, page, category, sentiment, angle, headline, body, hashtags, news_source, news_title, relevance, outlet_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [id, platform, page, category, sentiment, angle, headline, body, hashtags, news_source, news_title, relevance, outlet_id || null]
  );
  save();
  return { id };
}

function updatePostStatus(id, status, notes) {
  const actioned = (status === 'approved' || status === 'published' || status === 'rejected')
    ? new Date().toISOString() : null;
  db.run(
    `UPDATE posts SET status = ?, notes = COALESCE(?, notes), actioned_at = COALESCE(?, actioned_at) WHERE id = ?`,
    [status, notes ?? null, actioned, id]
  );
  save();
}

function getRecentPosts({ platform, page, limit = 10, statuses, outletId } = {}) {
  let sql = 'SELECT * FROM posts WHERE 1=1';
  const params = [];
  if (platform) { sql += ' AND platform = ?'; params.push(platform); }
  if (page) { sql += ' AND page = ?'; params.push(page); }
  if (outletId) { sql += ' AND outlet_id = ?'; params.push(outletId); }
  if (statuses && statuses.length) {
    sql += ` AND status IN (${statuses.map(() => '?').join(',')})`;
    params.push(...statuses);
  }
  sql += ' ORDER BY created_at DESC LIMIT ?';
  params.push(limit);
  return queryAll(sql, params);
}

function getPostById(id) {
  return queryOne('SELECT * FROM posts WHERE id = ?', [id]);
}

// Returns recent approved/published posts for a specific outlet, ordered newest first.
// Used for story-thread detection so new posts can follow up on developing stories.
function getRecentPostsByOutlet(outletId, limit = 12) {
  return queryAll(
    `SELECT id, headline, angle, category, news_title, news_source, created_at
     FROM posts
     WHERE outlet_id = ? AND status IN ('approved','published')
     ORDER BY created_at DESC LIMIT ?`,
    [outletId, limit]
  );
}

// --- Engagements ---
function insertEngagement({ platform, persona, post_url, post_summary, author_name, author_title, subreddit, engagement_type, comment_body, mentions_st, relevance, confidence, id_prefix }) {
  // Determine prefix: explicit > platform-based fallback
  let prefix = id_prefix;
  if (!prefix) {
    prefix = platform === 'reddit' ? 'RD' : 'LI';
  }

  const id = generateId(prefix);
  db.run(
    `INSERT INTO engagements (id, platform, persona, post_url, post_summary, author_name, author_title, subreddit, engagement_type, comment_body, mentions_st, relevance, confidence)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [id, platform, persona, post_url, post_summary, author_name, author_title, subreddit, engagement_type, comment_body, mentions_st ? 1 : 0, relevance, confidence]
  );
  save();
  return { id };
}

function updateEngagementStatus(id, status, outcome_notes) {
  const actioned = (status === 'approved' || status === 'posted' || status === 'skipped')
    ? new Date().toISOString() : null;
  db.run(
    `UPDATE engagements SET status = ?, outcome_notes = COALESCE(?, outcome_notes), actioned_at = COALESCE(?, actioned_at) WHERE id = ?`,
    [status, outcome_notes ?? null, actioned, id]
  );
  save();
}

function getRecentEngagements({ platform, limit = 15, statuses } = {}) {
  let sql = 'SELECT * FROM engagements WHERE 1=1';
  const params = [];
  if (platform) { sql += ' AND platform = ?'; params.push(platform); }
  if (statuses && statuses.length) {
    sql += ` AND status IN (${statuses.map(() => '?').join(',')})`;
    params.push(...statuses);
  }
  sql += ' ORDER BY created_at DESC LIMIT ?';
  params.push(limit);
  return queryAll(sql, params);
}

function getEngagementById(id) {
  return queryOne('SELECT * FROM engagements WHERE id = ?', [id]);
}

// --- Learnings ---
function insertLearning({ ref_id, ref_type, platform, learning_text, tags }) {
  db.run(
    `INSERT INTO learnings (ref_id, ref_type, platform, learning_text, tags) VALUES (?, ?, ?, ?, ?)`,
    [ref_id ?? null, ref_type ?? null, platform ?? null, learning_text, tags ?? null]
  );
  save();
}

function getLearningsFor(ref_id) {
  return queryAll('SELECT * FROM learnings WHERE ref_id = ? ORDER BY created_at DESC', [ref_id]);
}

function getRecentLearnings({ platform, limit = 10 } = {}) {
  let sql = 'SELECT * FROM learnings WHERE 1=1';
  const params = [];
  if (platform) { sql += ' AND platform = ?'; params.push(platform); }
  sql += ' ORDER BY created_at DESC LIMIT ?';
  params.push(limit);
  return queryAll(sql, params);
}

// --- Topics ---
function recordTopic(topic_key, post_id) {
  const existing = queryOne('SELECT * FROM topics WHERE topic_key = ?', [topic_key]);
  if (existing) {
    const postIds = existing.post_ids ? existing.post_ids + ',' + post_id : post_id;
    db.run(
      `UPDATE topics SET last_covered = datetime('now'), cover_count = cover_count + 1, post_ids = ? WHERE topic_key = ?`,
      [postIds, topic_key]
    );
  } else {
    db.run(
      `INSERT INTO topics (topic_key, last_covered, cover_count, post_ids) VALUES (?, datetime('now'), 1, ?)`,
      [topic_key, post_id]
    );
  }
  save();
}

function getTopicCoverage({ limit = 20 } = {}) {
  return queryAll('SELECT * FROM topics ORDER BY last_covered DESC LIMIT ?', [limit]);
}

// --- Synthesized learnings cache ---
// FEEDBACK_SYNTHESIZER prompt embedded here to avoid external dependency
const FEEDBACK_SYNTHESIZER_PROMPT = `You are a Feedback Synthesizer for a B2B content system.

Given a list of raw learning notes (things the founder has flagged as working or not working), compress them into a clean, deduplicated instruction block.

Rules:
- Remove duplicates and near-duplicates
- Convert vague notes into specific rules
- Group by theme (voice, structure, topics, strategy)
- Output max 10 bullet points
- Each bullet: one clear, actionable rule
- If a note contradicts another, keep the more recent one

The output will be injected into Claude's system prompt before every content generation call.`;

async function synthesizeLearnings(platform) {
  const cacheKey = platform || 'all';
  const cacheFile = path.join(__dirname, '..', 'memory', `synthesized_learnings_${cacheKey}.json`);

  // Return cached version if fresh (< 6 hours old)
  try {
    const cached = JSON.parse(fs.readFileSync(cacheFile, 'utf-8'));
    const ageHours = (Date.now() - new Date(cached.timestamp).getTime()) / 3600000;
    if (ageHours < 6 && cached.content) {
      return cached.content;
    }
  } catch { /* no cache */ }

  // Get raw learnings via the shared queryAll helper
  let sql = 'SELECT learning_text, tags, created_at FROM learnings';
  const params = [];
  if (platform) {
    sql += ' WHERE platform = ?';
    params.push(platform);
  }
  sql += ' ORDER BY created_at DESC LIMIT 50';
  const learnings = queryAll(sql, params);

  if (learnings.length < 5) {
    return learnings.map(l => `- ${l.learning_text}`).join('\n') || '(none yet)';
  }

  // Synthesize with Claude
  try {
    const { callClaude } = require('./claude-cli');

    const rawText = learnings.map(l => `[${l.created_at}] ${l.learning_text}`).join('\n');
    const synthesized = await callClaude(
      `Here are the raw learning notes from a content system:\n\n${rawText}\n\nSynthesize these into a clean, deduplicated rule set.`,
      { systemPrompt: FEEDBACK_SYNTHESIZER_PROMPT, timeout: 60000 }
    );

    // Cache it
    try {
      fs.writeFileSync(cacheFile, JSON.stringify({ timestamp: new Date().toISOString(), content: synthesized }));
    } catch { /* ignore cache write errors */ }

    return synthesized;
  } catch (err) {
    // Fallback to raw learnings if synthesis fails
    console.warn('[memory] synthesizeLearnings failed, using raw fallback:', err.message);
    return learnings.slice(0, 10).map(l => `- ${l.learning_text}`).join('\n');
  }
}

// --- Agent type resolver ---
// Maps a forAgent value to a generalized type: 'content', 'scanner', or 'community'
// Accepts both string names (backward compat) and structured objects
function resolveAgentContext(forAgent) {
  // Structured form: { type, platform, page, outletId }
  if (forAgent && typeof forAgent === 'object') {
    return {
      type: forAgent.type || 'content',
      platform: forAgent.platform || null,
      page: forAgent.page || null,
      outletId: forAgent.outletId || null,
    };
  }

  // String form — backward compatibility + config-driven matching
  if (typeof forAgent === 'string') {
    // Direct legacy mappings
    const legacyMap = {
      'content_engine': { type: 'content', platform: 'linkedin', page: 'shiptogether' },
      'scanner': { type: 'scanner', platform: 'linkedin', page: null },
      'reddit': { type: 'community', platform: 'reddit', page: null },
    };
    if (legacyMap[forAgent]) {
      return { ...legacyMap[forAgent], outletId: null };
    }

    // Try to match against outlet config memory_agent values
    try {
      const config = require('./config');
      const outlets = config.getOutlets();
      const outlet = outlets.find(o => o.memory_agent === forAgent);
      if (outlet) {
        // Determine type from outlet properties
        let type = 'content'; // default
        if (outlet.platform === 'reddit' || forAgent.includes('reddit') || forAgent.includes('community')) {
          type = 'community';
        } else if (forAgent.includes('scanner') || forAgent.includes('engage')) {
          type = 'scanner';
        }
        return {
          type,
          platform: outlet.platform,
          page: outlet.page,
          outletId: outlet.id,
        };
      }
    } catch { /* config not available */ }

    // Pattern-based fallback for unknown agent strings
    if (forAgent.includes('scan') || forAgent.includes('engage')) {
      return { type: 'scanner', platform: null, page: null, outletId: null };
    }
    if (forAgent.includes('reddit') || forAgent.includes('community') || forAgent.includes('discord')) {
      return { type: 'community', platform: 'reddit', page: null, outletId: null };
    }

    // Default to content
    return { type: 'content', platform: null, page: null, outletId: null };
  }

  // Fallback
  return { type: 'content', platform: null, page: null, outletId: null };
}

// --- The critical function: buildMemoryContext ---
async function buildMemoryContext({ forAgent, keywords } = {}) {
  const sections = [];
  const ctx = resolveAgentContext(forAgent);

  if (ctx.type === 'content') {
    // Recent posts for consistency
    const postFilter = {};
    if (ctx.platform) postFilter.platform = ctx.platform;
    if (ctx.page) postFilter.page = ctx.page;
    if (ctx.outletId) postFilter.outletId = ctx.outletId;
    postFilter.limit = 10;
    postFilter.statuses = ['approved', 'published'];

    const recentPosts = getRecentPosts(postFilter);
    if (recentPosts.length) {
      const label = ctx.outletId || ctx.page || ctx.platform || 'All';
      sections.push(`## Recent ${label} Posts`);
      recentPosts.forEach(p => {
        sections.push(`- [${p.id}] ${p.headline || '(no headline)'} | angle: ${p.angle || 'n/a'} | ${p.created_at}`);
      });
    }

    // Recent rejections for learning
    const rejFilter = {};
    if (ctx.platform) rejFilter.platform = ctx.platform;
    rejFilter.limit = 5;
    rejFilter.statuses = ['rejected'];

    const rejections = getRecentPosts(rejFilter);
    if (rejections.length) {
      sections.push('\n## Recent Rejections (avoid these patterns)');
      rejections.forEach(p => {
        sections.push(`- [${p.id}] ${p.headline || '(no headline)'} -- reason: ${p.notes || 'none given'}`);
      });
    }

    // Topic coverage
    const topics = getTopicCoverage({ limit: 15 });
    if (topics.length) {
      sections.push('\n## Topic Coverage (avoid repetition)');
      topics.forEach(t => {
        sections.push(`- "${t.topic_key}" covered ${t.cover_count}x, last: ${t.last_covered}`);
      });
    }

    // Learnings (synthesized)
    const learningPlatform = ctx.platform || null;
    sections.push('\n## Learnings & Rules (synthesized)');
    sections.push(await synthesizeLearnings(learningPlatform));
  }

  if (ctx.type === 'scanner') {
    // Recent engagements with outcomes
    const engFilter = { limit: 15, statuses: ['approved', 'posted'] };
    if (ctx.platform) engFilter.platform = ctx.platform;

    const engagements = getRecentEngagements(engFilter);
    if (engagements.length) {
      const label = ctx.platform || 'All';
      sections.push(`## Recent ${label} Comments`);
      engagements.forEach(e => {
        sections.push(`- [${e.id}] type: ${e.engagement_type} | author: ${e.author_name} | outcome: ${e.outcome_notes || 'pending'}`);
      });
    }

    // Engagement type distribution
    let distSql = `SELECT engagement_type, COUNT(*) as count FROM engagements`;
    const distParams = [];
    if (ctx.platform) {
      distSql += ` WHERE platform = ?`;
      distParams.push(ctx.platform);
    }
    distSql += ` GROUP BY engagement_type`;
    const types = queryAll(distSql, distParams);
    if (types.length) {
      sections.push('\n## Comment Type Distribution');
      types.forEach(t => {
        sections.push(`- ${t.engagement_type}: ${t.count}`);
      });
    }

    // Learnings (synthesized)
    const learningPlatform = ctx.platform || null;
    sections.push('\n## Learnings & Rules (synthesized)');
    sections.push(await synthesizeLearnings(learningPlatform));
  }

  if (ctx.type === 'community') {
    // Recent community engagements
    const engFilter = { limit: 15 };
    if (ctx.platform) engFilter.platform = ctx.platform;

    const engagements = getRecentEngagements(engFilter);
    if (engagements.length) {
      const label = ctx.platform || 'Community';
      sections.push(`## Recent ${label} Comments`);
      engagements.forEach(e => {
        const location = e.subreddit ? `r/${e.subreddit}` : (e.platform || 'unknown');
        sections.push(`- [${e.id}] ${location} | type: ${e.engagement_type} | mentions brand: ${e.mentions_st ? 'yes' : 'no'} | status: ${e.status}`);
      });
    }

    // Subreddit / channel distribution
    let distSql, distLabel;
    if (ctx.platform === 'reddit') {
      distSql = `SELECT subreddit, COUNT(*) as count FROM engagements WHERE platform = 'reddit' GROUP BY subreddit ORDER BY count DESC`;
      distLabel = 'Subreddit Activity';
    } else {
      distSql = `SELECT platform, COUNT(*) as count FROM engagements GROUP BY platform ORDER BY count DESC`;
      distLabel = 'Channel Activity';
    }
    const subs = queryAll(distSql, []);
    if (subs.length) {
      sections.push(`\n## ${distLabel}`);
      subs.forEach(s => {
        const channelName = s.subreddit ? `r/${s.subreddit}` : s.platform;
        sections.push(`- ${channelName}: ${s.count} comments`);
      });
    }

    // Recent original post ideas
    const postFilter = { limit: 3 };
    if (ctx.platform) postFilter.platform = ctx.platform;
    const posts = getRecentPosts(postFilter);
    if (posts.length) {
      sections.push('\n## Recent Original Post Ideas');
      posts.forEach(p => {
        sections.push(`- [${p.id}] ${p.headline || '(no title)'} | status: ${p.status}`);
      });
    }

    // Learnings (synthesized)
    const learningPlatform = ctx.platform || null;
    sections.push('\n## Learnings & Rules (synthesized)');
    sections.push(await synthesizeLearnings(learningPlatform));
  }

  // Keyword search across all content if specified
  if (keywords && keywords.length) {
    const keywordResults = [];
    keywords.forEach(kw => {
      const posts = queryAll(`SELECT id, headline, angle FROM posts WHERE body LIKE ? OR headline LIKE ? LIMIT 3`, [`%${kw}%`, `%${kw}%`]);
      const engs = queryAll(`SELECT id, comment_body FROM engagements WHERE comment_body LIKE ? LIMIT 3`, [`%${kw}%`]);
      posts.forEach(p => keywordResults.push(`- Post [${p.id}] "${p.headline}" (keyword: ${kw})`));
      engs.forEach(e => keywordResults.push(`- Comment [${e.id}] (keyword: ${kw})`));
    });
    if (keywordResults.length) {
      sections.push('\n## Related Content (keyword matches)');
      sections.push(...keywordResults);
    }
  }

  if (sections.length === 0) {
    return '## Memory\nNo prior content yet. This is the first run.';
  }

  return sections.join('\n');
}

// --- Query helpers (sql.js returns different format than better-sqlite3) ---
function queryAll(sql, params = []) {
  try {
    const stmt = db.prepare(sql);
    stmt.bind(params);
    const results = [];
    while (stmt.step()) {
      results.push(stmt.getAsObject());
    }
    stmt.free();
    return results;
  } catch (e) {
    console.error('Query error:', e.message, sql);
    return [];
  }
}

function queryOne(sql, params = []) {
  const results = queryAll(sql, params);
  return results.length > 0 ? results[0] : null;
}

// --- Utility functions ---
function printStats() {
  const postCount = queryOne('SELECT COUNT(*) as c FROM posts');
  const engCount = queryOne('SELECT COUNT(*) as c FROM engagements');
  const learnCount = queryOne('SELECT COUNT(*) as c FROM learnings');
  const topicCount = queryOne('SELECT COUNT(*) as c FROM topics');

  const postsByStatus = queryAll('SELECT status, COUNT(*) as c FROM posts GROUP BY status');
  const engsByStatus = queryAll('SELECT status, COUNT(*) as c FROM engagements GROUP BY status');
  const postsByPlatform = queryAll('SELECT platform, COUNT(*) as c FROM posts GROUP BY platform');
  const postsByOutlet = queryAll('SELECT outlet_id, COUNT(*) as c FROM posts WHERE outlet_id IS NOT NULL GROUP BY outlet_id');

  let tenantLabel = 'Memory';
  try {
    const config = require('./config');
    tenantLabel = config.getTenant().name || tenantLabel;
  } catch { /* fallback */ }

  console.log(`=== ${tenantLabel} Stats ===`);
  console.log(`Posts: ${postCount ? postCount.c : 0}`);
  postsByStatus.forEach(r => console.log(`  ${r.status}: ${r.c}`));
  postsByPlatform.forEach(r => console.log(`  ${r.platform}: ${r.c}`));
  if (postsByOutlet.length) {
    console.log('  By outlet:');
    postsByOutlet.forEach(r => console.log(`    ${r.outlet_id}: ${r.c}`));
  }
  console.log(`Engagements: ${engCount ? engCount.c : 0}`);
  engsByStatus.forEach(r => console.log(`  ${r.status}: ${r.c}`));
  console.log(`Learnings: ${learnCount ? learnCount.c : 0}`);
  console.log(`Topics tracked: ${topicCount ? topicCount.c : 0}`);
}

function printHistory() {
  const posts = getRecentPosts({ limit: 20 });
  console.log('=== Recent Posts ===');
  posts.forEach(p => {
    console.log(`[${p.id}] ${p.status} | ${p.platform}/${p.page} | ${p.headline || '(no headline)'} | outlet: ${p.outlet_id || '-'} | ${p.created_at}`);
  });

  const engs = getRecentEngagements({ limit: 20 });
  console.log('\n=== Recent Engagements ===');
  engs.forEach(e => {
    console.log(`[${e.id}] ${e.status} | ${e.platform} | ${e.engagement_type} | ${e.author_name || e.subreddit || ''} | ${e.created_at}`);
  });
}

module.exports = {
  init,
  save,
  db: () => db,
  generateId,
  insertPost,
  updatePostStatus,
  getRecentPosts,
  getPostById,
  getRecentPostsByOutlet,
  insertEngagement,
  updateEngagementStatus,
  getRecentEngagements,
  getEngagementById,
  insertLearning,
  getLearningsFor,
  getRecentLearnings,
  recordTopic,
  getTopicCoverage,
  synthesizeLearnings,
  buildMemoryContext,
  printStats,
  printHistory,
  queryAll,
  queryOne,
};
