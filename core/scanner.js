// core/scanner.js — Generalized News Scanner
// Schedule, keywords, and limits come from tenant.json via config.js
// Job: Fetch logistics news via Google News RSS -> score articles -> draft LinkedIn commentary -> Telegram approval

const fs = require('fs');
const path = require('path');
const fetch = require('node-fetch');
const config = require('./config');
const memory = require('./memory');
const telegram = require('./telegram');
const { loadContextForOutlet } = require('./context-loader');
const { callClaudeJSON, callClaudeJSONArray } = require('./claude-cli');
const { buildSpecialistPrompt } = require('./specialist-templates');
const { getHumanVoiceRules, rewriteForHumanVoice } = require('./humanizer');

// --- State management ---
const STATE_FILE = path.join(__dirname, '..', 'state', 'scanner_state.json');

function loadState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf-8'));
  } catch {
    return { pending_engagements: [], last_scan: null };
  }
}

function saveState(state) {
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// --- Google News RSS fetching ---
function parseRSSItems(xml) {
  const items = [];
  const itemRegex = /<item>([\s\S]*?)<\/item>/g;
  let match;
  while ((match = itemRegex.exec(xml)) !== null) {
    const block = match[1];
    const title = (block.match(/<title>([\s\S]*?)<\/title>/) || [])[1] || '';
    const link = (block.match(/<link>([\s\S]*?)<\/link>/) || [])[1] || '';
    const pubDate = (block.match(/<pubDate>([\s\S]*?)<\/pubDate>/) || [])[1] || '';
    const source = (block.match(/<source[^>]*>([\s\S]*?)<\/source>/) || [])[1] || '';
    items.push({
      title: title.replace(/<!\[CDATA\[(.*?)\]\]>/g, '$1').trim(),
      link: link.trim(),
      pubDate: pubDate.trim(),
      source: source.replace(/<!\[CDATA\[(.*?)\]\]>/g, '$1').trim(),
    });
  }
  return items;
}

async function fetchNewsRSS(cfg) {
  const scannerCfg = cfg.getCommunity().scanner || {};
  const searchTerms = scannerCfg.keywords || [];

  if (searchTerms.length === 0) {
    console.warn('[Scanner] No keywords configured in tenant.json community_channels.scanner.keywords');
    return [];
  }

  console.log(`[Scanner] Fetching news for ${searchTerms.length} keywords...`);

  const allArticles = [];
  const seenTitles = new Set();

  for (const term of searchTerms) {
    try {
      const encoded = encodeURIComponent(term);
      const url = `https://news.google.com/rss/search?q=${encoded}&hl=en&gl=US&ceid=US:en`;
      const res = await fetch(url, { timeout: 15000 });
      const xml = await res.text();
      const items = parseRSSItems(xml);

      for (const item of items.slice(0, 5)) {
        const key = item.title.toLowerCase().substring(0, 60);
        if (!seenTitles.has(key)) {
          seenTitles.add(key);
          allArticles.push({ ...item, keyword: term });
        }
      }

      await sleep(500);
    } catch (err) {
      console.warn(`[Scanner] RSS fetch error for "${term}": ${err.message}`);
    }
  }

  console.log(`[Scanner] Got ${allArticles.length} unique articles from RSS.`);
  return allArticles;
}

// --- Batch score all articles in a single Claude call ---
async function batchScoreArticles(articles, ctx, memCtx, cfg) {
  const tenant = cfg.getTenant();
  const founder = cfg.getFounder();
  const icpContext = ctx.icp || ctx.platform || '';

  const list = articles.map((a, i) =>
    `[${i}] "${a.title}" -- ${a.source || 'unknown'} (keyword: ${a.keyword})`
  ).join('\n');

  return await callClaudeJSONArray(
    `Score these ${articles.length} news articles for LinkedIn commentary potential. Return a JSON array with one object per article in the same order.

## Articles
${list}

## ICP Context
${icpContext}

## Recent engagement history
${memCtx}`,
    {
      systemPrompt: `You score news articles for LinkedIn commentary potential from ${founder.name}'s perspective (${founder.title} of ${tenant.company_name}, ${tenant.description}).

Score 1-10 based on:
- Relevance to ${tenant.company_name}'s ICP and industry (${tenant.industry})
- Can ${founder.name} add unique commentary as a ${tenant.industry} founder?
- Will this topic resonate with professionals on LinkedIn?
- Timeliness and newsworthiness

Return a JSON array (one entry per article, same order as input):
[{ "index": 0, "score": N, "reason": "brief reason", "engagement_type": "expert_add|pain_empathy|founder_peer|industry_take" }, ...]`,
    }
  );
}

// --- Draft LinkedIn commentary on a news article ---
async function draftNewsResponse(article, scoreData, ctx, memCtx, cfg) {
  const tenant = cfg.getTenant();
  const founder = cfg.getFounder();
  const voice = cfg.getVoice();

  // Build specialist system prompt from template
  const specialistBase = buildSpecialistPrompt('linkedin_comment_creator', cfg.raw());

  // Gather voice context
  const founderVoiceKey = founder.voice_context_key || 'founder_voice';
  const founderVoice = ctx[founderVoiceKey] || '';
  const brandCtx = ctx.brand || ctx.platform || '';

  const humanRules = getHumanVoiceRules();

  const systemPrompt = specialistBase +
    `\n\n## ${founder.name}'s Voice\n${founderVoice}` +
    `\n\n## Brand Guidelines\n${brandCtx}` +
    humanRules +
    `\n\n## Memory (past comments and learnings)\n${memCtx}` +
    `\n\n## Rules` +
    `\n- ${founder.comment_rules || 'Max 5-6 lines. No bullets. Start with substance. End with question.'}` +
    `\n- NEVER start with "Great article!" or generic reactions` +
    `\n- Reference something specific from the article` +
    `\n- ${tenant.company_name} mentioned at most ONCE, only if directly relevant` +
    `\n- Engagement type for this comment: ${scoreData.engagement_type}` +
    `\n\nReturn JSON: { "comment_body": "the comment text", "mentions_st": true/false, "confidence": 0.0-1.0 }`;

  return await callClaudeJSON(
    `Write a LinkedIn comment/take on this news article:

Article title: ${article.title}
Source: ${article.source}
URL: ${article.link}

Your engagement type: ${scoreData.engagement_type}
Why this article: ${scoreData.reason}`,
    { systemPrompt }
  );
}

// --- Core: Run the scanner ---
async function runScanner(cfg) {
  cfg = cfg || config;
  console.log('[Scanner] Starting scan...');
  const state = loadState();
  const scannerCfg = cfg.getCommunity().scanner || {};
  const maxEngagements = scannerCfg.max_engagements_per_scan || 5;
  const tenant = cfg.getTenant();
  const founder = cfg.getFounder();

  try {
    // Load context using keys from the first linkedin outlet, or fall back to common keys
    const linkedinOutlets = cfg.getActiveOutlets().filter(o => o.platform === 'linkedin');
    const contextKeys = linkedinOutlets.length > 0
      ? [...new Set(linkedinOutlets.flatMap(o => o.context_keys || []))]
      : ['platform', 'brand', 'icp'];
    // Also include founder voice context key
    const founderVoiceKey = founder.voice_context_key || 'founder_voice';
    if (!contextKeys.includes(founderVoiceKey)) contextKeys.push(founderVoiceKey);

    const ctx = loadContextForOutlet(contextKeys);
    const memCtx = await memory.buildMemoryContext({ forAgent: 'scanner' });

    // Step 1: Fetch news articles
    const articles = await fetchNewsRSS(cfg);
    if (!articles || articles.length === 0) {
      await telegram.sendMessage('*Scanner:* No news articles found. Skipping.');
      return;
    }

    // Step 2: Batch score all articles in ONE Claude call
    await telegram.sendMessage(`*Scanner:* Scoring ${articles.length} articles...`);
    let scores = [];
    try {
      scores = await batchScoreArticles(articles, ctx, memCtx, cfg);
    } catch (err) {
      console.warn(`[Scanner] Batch score error: ${err.message}`);
      await telegram.sendMessage(`*Scanner Error (scoring):* ${err.message.substring(0, 200)}`);
      return;
    }

    // Step 3: Merge scores back to articles and filter to top N
    const scored = scores
      .filter(s => s && typeof s.score === 'number' && s.index != null && articles[s.index])
      .map(s => ({ article: articles[s.index], score: s }));
    scored.sort((a, b) => b.score.score - a.score.score);
    const topArticles = scored.slice(0, maxEngagements).filter(s => s.score.score >= 6);

    if (topArticles.length === 0) {
      await telegram.sendMessage('*Scanner:* No high-value articles found this cycle (all scored below 6/10).');
      state.last_scan = new Date().toISOString();
      saveState(state);
      return;
    }

    // Step 4: Draft commentary for top articles
    const drafts = [];
    for (const { article, score } of topArticles) {
      try {
        const draft = await draftNewsResponse(article, score, ctx, memCtx, cfg);
        const { id } = memory.insertEngagement({
          platform: 'linkedin',
          persona: `${founder.name.toLowerCase()}_personal`,
          post_url: article.link || '',
          post_summary: article.title,
          author_name: article.source || 'News',
          author_title: '',
          engagement_type: score.engagement_type,
          comment_body: draft.comment_body,
          mentions_st: draft.mentions_st,
          relevance: score.score,
          confidence: draft.confidence,
        });
        drafts.push({ id, article, score, draft });
        state.pending_engagements.push(id);
      } catch (err) {
        console.warn(`[Scanner] Draft error: ${err.message}`);
      }
    }

    // Step 5: Send each draft as a separate Telegram message with inline buttons
    if (drafts.length > 0) {
      await telegram.sendMessage(`*Scanner: ${drafts.length} news commentary draft${drafts.length !== 1 ? 's' : ''} ready*`);
      for (const { id, article, score, draft } of drafts) {
        const titleTrunc = article.title.length > 70 ? article.title.substring(0, 70) + '...' : article.title;
        const msg =
          `*${id}* | _${score.engagement_type}_ | ${score.score}/10\n\n` +
          `${draft.comment_body}\n\n` +
          `-> [${titleTrunc}](${article.link}) -- _${article.source}_`;
        await telegram.sendMessage(msg, {
          buttons: [[
            { text: 'Engage', data: `ENGAGE ${id}` },
            { text: 'Redraft', data: `REDRAFT ${id}` },
            { text: 'Skip', data: `SKIP ${id}` },
          ]],
        });
      }
    }

    // Step 6: Save state
    state.last_scan = new Date().toISOString();
    saveState(state);

    console.log(`[Scanner] Sent ${drafts.length} drafts to Telegram.`);
  } catch (err) {
    console.error('[Scanner] Error:', err.message);
    await telegram.sendMessage(`*Scanner Error:* ${err.message}`);
  }
}

// --- Telegram command handlers ---
async function handleEngage(engId) {
  const eng = memory.getEngagementById(engId);
  if (!eng) {
    await telegram.sendMessage(`Engagement ${engId} not found.`);
    return;
  }
  memory.updateEngagementStatus(engId, 'approved');

  const state = loadState();
  state.pending_engagements = state.pending_engagements.filter(id => id !== engId);
  saveState(state);

  await telegram.sendMessage(
    `*${engId} approved!* Copy this commentary:\n\n${eng.comment_body}\n\nArticle: ${eng.post_url}\n\nAfter posting, send: \`OUTCOME ${engId} notes\``
  );
}

async function handleRedraft(engId, cfg) {
  cfg = cfg || config;
  const eng = memory.getEngagementById(engId);
  if (!eng) {
    await telegram.sendMessage(`Engagement ${engId} not found.`);
    return;
  }

  await telegram.sendMessage(`*Redrafting ${engId}...*`);

  try {
    const founder = cfg.getFounder();
    const founderVoiceKey = founder.voice_context_key || 'founder_voice';
    const ctx = loadContextForOutlet([founderVoiceKey]);
    const memCtx = await memory.buildMemoryContext({ forAgent: 'scanner' });

    const newDraft = await callClaudeJSON(
      `Previous draft that needs improvement:\n${eng.comment_body}\n\nOriginal article: ${eng.post_summary}\nSource: ${eng.author_name}\n\nWrite a DIFFERENT comment. Change the angle.`,
      {
        systemPrompt: `You are rewriting a LinkedIn comment as ${founder.name}. The previous draft needs improvement.

## ${founder.name}'s Voice
${ctx[founderVoiceKey] || ''}

## Rules
- ${founder.comment_rules || 'Max 5-6 lines, no bullets. Start with substance, end with question.'}
- Different approach than the previous draft

Return JSON: { "comment_body": "text", "mentions_st": true/false, "confidence": 0.0-1.0 }`,
      }
    );

    const { id } = memory.insertEngagement({
      platform: 'linkedin',
      persona: `${founder.name.toLowerCase()}_personal`,
      post_url: eng.post_url,
      post_summary: eng.post_summary,
      author_name: eng.author_name,
      author_title: eng.author_title,
      engagement_type: eng.engagement_type,
      comment_body: newDraft.comment_body,
      mentions_st: newDraft.mentions_st,
      relevance: eng.relevance,
      confidence: newDraft.confidence,
    });

    memory.updateEngagementStatus(engId, 'skipped', 'Redrafted as ' + id);

    const state = loadState();
    state.pending_engagements = state.pending_engagements.filter(pid => pid !== engId);
    state.pending_engagements.push(id);
    saveState(state);

    await telegram.sendMessage(
      `*Redrafted: ${id}* (replaces ${engId})\n\n${newDraft.comment_body}`,
      {
        buttons: [[
          { text: 'Engage', data: `ENGAGE ${id}` },
          { text: 'Redraft', data: `REDRAFT ${id}` },
          { text: 'Skip', data: `SKIP ${id}` },
        ]],
      }
    );
  } catch (err) {
    await telegram.sendMessage(`*Redraft failed:* ${err.message}`);
  }
}

async function handleSkip(engId) {
  memory.updateEngagementStatus(engId, 'skipped');
  const state = loadState();
  state.pending_engagements = state.pending_engagements.filter(id => id !== engId);
  saveState(state);
  await telegram.sendMessage(`*${engId} skipped.*`);
}

async function handleOutcome(engId, notes) {
  memory.updateEngagementStatus(engId, 'posted', notes);
  await telegram.sendMessage(`*${engId} outcome recorded:* ${notes || '(no notes)'}`);
}

async function handleLearn(engId, text) {
  memory.insertLearning({
    ref_id: engId,
    ref_type: 'engagement',
    platform: 'linkedin',
    learning_text: text,
    tags: 'manual,scanner',
  });
  await telegram.sendMessage(`*Learning saved* for ${engId}: "${text}"`);
}

async function handleScannerStatus() {
  const state = loadState();
  const recentEngs = memory.getRecentEngagements({ platform: 'linkedin', limit: 5 });

  function fmtDate(iso) {
    if (!iso) return 'never';
    const d = new Date(iso);
    return d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short' }) + ' ' +
      d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  }

  const pending = state.pending_engagements;
  let msg = `*News Scanner*\n` +
    `Last scan: ${fmtDate(state.last_scan)} | Pending: ${pending.length > 0 ? pending.join(', ') : 'none'}\n`;

  if (recentEngs.length > 0) {
    msg += `\nRecent:`;
    recentEngs.forEach(e => {
      msg += `\n- ${e.id} [${e.status}] ${e.engagement_type} -- ${e.author_name}`;
    });
  }

  await telegram.sendMessage(msg);
}

// --- Command dispatcher ---
const SCANNER_COMMANDS = ['SCAN_NOW', 'SCANNER_STATUS', 'ENGAGE', 'REDRAFT', 'SKIP', 'OUTCOME', 'LEARN'];

async function handleCommand(text, cfg) {
  cfg = cfg || config;
  const parts = text.trim().split(/\s+/);
  const cmd = parts[0].toUpperCase();

  // Only handle LEARN/OUTCOME for LI- prefixed IDs (scanner engagements)
  if (cmd === 'LEARN' && parts[1] && !parts[1].startsWith('LI-')) return false;
  if (cmd === 'OUTCOME' && parts[1] && !parts[1].startsWith('LI-')) return false;

  if (!SCANNER_COMMANDS.includes(cmd)) return false;

  switch (cmd) {
    case 'SCAN_NOW':
      await telegram.sendMessage('*Scanner:* Running scan now...');
      await runScanner(cfg);
      break;
    case 'SCANNER_STATUS':
      await handleScannerStatus();
      break;
    case 'ENGAGE':
      await handleEngage(parts[1]);
      break;
    case 'REDRAFT':
      await handleRedraft(parts[1], cfg);
      break;
    case 'SKIP':
      await handleSkip(parts[1]);
      break;
    case 'OUTCOME':
      await handleOutcome(parts[1], parts.slice(2).join(' '));
      break;
    case 'LEARN':
      await handleLearn(parts[1], parts.slice(2).join(' '));
      break;
    default:
      return false;
  }

  return true;
}

module.exports = {
  handleCommand,
  runScanner,
  handleEngage,
  handleRedraft,
  handleSkip,
  handleOutcome,
  handleLearn,
  handleScannerStatus,
};
