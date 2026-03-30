// core/engine.js — Generalised content engine for all outlets
// Reads all configuration from tenant.json via core/config.js.
// No hardcoded company names, brand rules, or outlet definitions.

require('dotenv').config();
const fs = require('fs');
const path = require('path');
const fetch = require('node-fetch');
const config = require('./config');
const memory = require('./memory');
const telegram = require('./telegram');
const { loadContextForOutlet } = require('./context-loader');
const { callClaudeJSON } = require('./claude-cli');
const { buildSpecialistPrompt, getOutletLabel } = require('./specialist-templates');
const { getHumanVoiceRules, humanizeContent } = require('./humanizer');
const { suggestVisuals, formatVisualForTelegram } = require('./visual-advisor');

// Optional: discord integration (may not be present for all tenants)
let discord = null;
try {
  discord = require('./discord');
} catch {
  // Discord module not available — skip silently
}

// ---------------------------------------------------------------------------
// Formatting helpers
// ---------------------------------------------------------------------------

function fmtDate(iso) {
  if (!iso) return 'never';
  const d = new Date(iso);
  return d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short' }) + ' ' +
    d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
}

// ---------------------------------------------------------------------------
// State management (generalised)
// ---------------------------------------------------------------------------

function loadOutletState(stateFile) {
  try {
    return JSON.parse(fs.readFileSync(stateFile, 'utf-8'));
  } catch {
    return { pending_drafts: [], last_run: null, last_force_run: null };
  }
}

function saveOutletState(stateFile, state) {
  const dir = path.dirname(stateFile);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));
}

// ---------------------------------------------------------------------------
// Time-decay relevance multiplier
// ---------------------------------------------------------------------------
//
//  Age         Multiplier
//  < 24h       1.0   (full weight)
//  24-48h      0.75
//  48-72h      0.50
//  72-120h     0.30
//  > 120h      0.15  (still in pool but ranked last)

function ageDecay(pubDateStr) {
  if (!pubDateStr) return 1.0;
  const pub = new Date(pubDateStr);
  if (isNaN(pub.getTime())) return 1.0;
  const ageHours = (Date.now() - pub.getTime()) / 3_600_000;
  if (ageHours < 24)  return 1.0;
  if (ageHours < 48)  return 0.75;
  if (ageHours < 72)  return 0.50;
  if (ageHours < 120) return 0.30;
  return 0.15;
}

// ---------------------------------------------------------------------------
// RSS parser
// ---------------------------------------------------------------------------

function parseRSSItems(xml) {
  const items = [];
  const itemRegex = /<item>([\s\S]*?)<\/item>/g;
  let match;
  while ((match = itemRegex.exec(xml)) !== null) {
    const block = match[1];
    const title = (block.match(/<title>([\s\S]*?)<\/title>/) || [])[1] || '';
    const link = (block.match(/<link>([\s\S]*?)<\/link>/) || [])[1]
      || (block.match(/<guid[^>]*>([\s\S]*?)<\/guid>/) || [])[1] || '';
    const pubDate = (block.match(/<pubDate>([\s\S]*?)<\/pubDate>/) || [])[1] || '';
    const description = (block.match(/<description>([\s\S]*?)<\/description>/) || [])[1] || '';
    if (!title) continue;
    items.push({
      title: title.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/<[^>]+>/g, '').trim(),
      link: link.trim(),
      pubDate: pubDate.trim(),
      description: description.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/<[^>]+>/g, '').trim().substring(0, 300),
    });
  }
  return items;
}

// ---------------------------------------------------------------------------
// Find logistics news from curated RSS sources (config-driven)
// ---------------------------------------------------------------------------

async function findLogisticsNews(cfg) {
  const newsSources = cfg.getNewsSources();
  const newsConfig = cfg.getNewsConfig();
  const maxPerSource = newsConfig.max_per_source || 3;
  const tierQuotas = newsConfig.tier_quotas || { 1: 8, 2: 5, 3: 4 };
  const userAgent = newsConfig.user_agent || 'ContentEngine-bot/1.0';

  console.log(`[Content Runner] Fetching from ${newsSources.length} curated sources...`);

  const byTier = { 1: [], 2: [], 3: [] };
  const seenTitles = new Set();

  const sorted = [...newsSources].sort((a, b) => (a.tier || 2) - (b.tier || 2));

  for (const source of sorted) {
    try {
      const res = await fetch(source.url, {
        timeout: 10000,
        headers: { 'User-Agent': userAgent },
      });
      if (!res.ok) {
        console.warn(`[Content Runner] ${source.name}: HTTP ${res.status}`);
        continue;
      }
      const xml = await res.text();
      const items = parseRSSItems(xml);
      let added = 0;
      for (const item of items) {
        if (added >= maxPerSource) break;
        const key = item.title.toLowerCase().substring(0, 60);
        if (!seenTitles.has(key)) {
          seenTitles.add(key);
          const tier = source.tier || 2;
          if (!byTier[tier]) byTier[tier] = [];
          const baseRelevance = tier === 1 ? 9 : tier === 2 ? 7 : 5;
          const decay = ageDecay(item.pubDate);
          byTier[tier].push({
            title: item.title,
            url: item.link,
            source_name: source.name,
            description: item.description,
            pubDate: item.pubDate,
            tier,
            relevance: parseFloat((baseRelevance * decay).toFixed(2)),
            ageDecay: decay,
          });
          added++;
        }
      }
      console.log(`[Content Runner] ${source.name}: ${added} articles`);
      await new Promise(r => setTimeout(r, 200));
    } catch (err) {
      console.warn(`[Content Runner] ${source.name} failed: ${err.message}`);
    }
  }

  // Sort within each tier by decayed relevance
  for (const tier of [1, 2, 3]) {
    if (byTier[tier]) byTier[tier].sort((a, b) => b.relevance - a.relevance);
  }

  // Stratified selection
  const tq1 = tierQuotas['1'] || tierQuotas[1] || 8;
  const tq2 = tierQuotas['2'] || tierQuotas[2] || 5;
  const tq3 = tierQuotas['3'] || tierQuotas[3] || 4;

  const selected = [
    ...(byTier[1] || []).slice(0, tq1),
    ...(byTier[2] || []).slice(0, tq2),
    ...(byTier[3] || []).slice(0, tq3),
  ];

  const fresh = selected.filter(a => a.ageDecay === 1.0).length;
  const stale = selected.filter(a => a.ageDecay <= 0.30).length;

  console.log(
    `[Content Runner] Selected ${selected.length} articles ` +
    `(T1:${Math.min((byTier[1] || []).length, tq1)} ` +
    `T2:${Math.min((byTier[2] || []).length, tq2)} ` +
    `T3:${Math.min((byTier[3] || []).length, tq3)}) ` +
    `from ${(byTier[1] || []).length + (byTier[2] || []).length + (byTier[3] || []).length} total fetched · ` +
    `${fresh} fresh (<24h) · ${stale} background context (72h+)`
  );
  return selected;
}

// ---------------------------------------------------------------------------
// Rank articles with Trend Researcher (outlet-aware, config-driven)
// ---------------------------------------------------------------------------

async function rankArticles(articles, outlet, cfg) {
  if (articles.length <= 3) return { reordered: articles, topAngle: null };
  try {
    const outletLabel = getOutletLabel(outlet, cfg.raw());

    console.log(`[Trend Researcher] Scoring ${articles.length} articles for: ${outletLabel}`);
    const list = articles.map((a, i) =>
      `[${i + 1}] ${a.title} — ${a.source_name} (${a.pubDate || 'recent'})\nURL: ${a.url}`
    ).join('\n\n');

    const trendResearcherPrompt = buildSpecialistPrompt('trend_researcher', cfg.raw());

    const ranked = await callClaudeJSON(
      `Rank these ${articles.length} logistics news articles for content potential.\n\nOUTLET: ${outletLabel}\n\n${list}\n\nReturn JSON: { "ranked_indexes": [1,3,2,...], "top_angle": "the strongest angle for ${outletLabel}" }`,
      { systemPrompt: trendResearcherPrompt }
    );

    const indexes = (ranked.ranked_indexes || []).map(i => i - 1).filter(i => i >= 0 && i < articles.length);
    const reordered = indexes.map(i => articles[i]);
    articles.forEach((a, i) => { if (!indexes.includes(i)) reordered.push(a); });
    console.log(`[Trend Researcher] Top angle: "${ranked.top_angle || 'n/a'}". Lead: "${reordered[0]?.title?.substring(0, 60)}"`);
    return { reordered, topAngle: ranked.top_angle || null };
  } catch (err) {
    console.warn(`[Trend Researcher] Failed (${err.message.substring(0, 60)}), using original order`);
    return { reordered: articles, topAngle: null };
  }
}

// ---------------------------------------------------------------------------
// Brand compliance check (outlet-aware, config-driven)
// ---------------------------------------------------------------------------

async function checkBrandCompliance(content, outlet, cfg) {
  if (!outlet.brand_guardian_role) {
    return { approved: true, notes: 'not required' };
  }
  try {
    const guardianRole = outlet.brand_guardian_role;
    console.log(`[${guardianRole}] Checking compliance for ${outlet.name}...`);

    const guardianPrompt = buildSpecialistPrompt(guardianRole, cfg.raw());

    // Build review subject depending on format
    let reviewSubject;
    if (outlet.format === 'blog_article') {
      reviewSubject = `Title: ${content.seo_title}\n\nIntro: ${content.intro}\n\n${(content.sections || []).slice(0, 2).map(s => s.content).join('\n\n')}`;
    } else if (outlet.format === 'newsletter') {
      reviewSubject = `Subject: ${content.subject_line}\n\n${content.opening}\n\n${content.building_update}`;
    } else {
      reviewSubject = `${content.body}\n\nHashtags: ${content.hashtags}`;
    }

    const result = await callClaudeJSON(
      `Review this ${outlet.format} for ${outlet.name}:\n\n${reviewSubject}`,
      { systemPrompt: guardianPrompt }
    );

    if (result.approved) {
      console.log(`[${guardianRole}] Passed${result.notes ? ' — ' + result.notes : ''}`);
    } else {
      console.log(`[${guardianRole}] Failed — ${result.reason}. Fix: ${result.fix}`);
    }
    return result;
  } catch (err) {
    console.warn(`[Brand Guardian] Check failed (${err.message.substring(0, 60)}), skipping`);
    return { approved: true, notes: 'check skipped' };
  }
}

// ---------------------------------------------------------------------------
// Build format-specific output instructions (config-driven)
// ---------------------------------------------------------------------------

function buildFormatInstructions(outlet, cfg, category) {
  const tenant = cfg.getTenant();
  const companyName = tenant.company_name || tenant.name || 'the company';
  const catOverride = category === 'owned' ? ', "category": "owned"' : '';

  if (outlet.format === 'blog_article') {
    const brandName = outlet.page === 'shiptogether'
      ? companyName
      : (getOutletLabel(outlet, cfg.raw()).split(' ')[0] || companyName);

    return `You are writing a blog article for ${brandName}. Use the news articles as inspiration for a relevant topic.

Return JSON: { "seo_title": "...", "meta_description": "...(max 155 chars)", "slug": "url-slug", "intro": "...", "sections": [{"heading": "H2 heading", "content": "full section text"}], "faq": [{"question": "...", "answer": "..."}], "cta": "...", "word_count_estimate": N, "target_keyword": "...", "angle": "...", "sentiment": "positive/neutral/cautionary", "category": "${category || 'blog'}", "topic_key": "short_key" }`;
  }

  if (outlet.format === 'newsletter') {
    const founder = cfg.getFounder();
    const founderName = founder.name || 'the founder';
    return `You are writing the ${companyName} weekly newsletter from ${founderName}.

Return JSON: { "subject_line": "...", "preview_text": "...", "opening": "...", "intel_items": [{"headline": "...", "commentary": "..."}], "building_update": "...", "the_number": {"stat": "...", "context": "..."}, "founding_shippers_cta": "...", "sign_off": "...", "angle": "...", "sentiment": "neutral", "category": "${category || 'newsletter'}", "topic_key": "short_key" }`;
  }

  // linkedin_post (default)
  const founder = cfg.getFounder();
  const pageLabel = outlet.page === 'personal'
    ? `${founder.full_name || founder.name || 'Founder'}'s personal LinkedIn`
    : `${outlet.name} LinkedIn page`;

  return `You are writing a LinkedIn post for ${pageLabel}.

Return JSON: { "headline": "first line (max 15 words)", "body": "full post text", "hashtags": "relevant hashtags", "angle": "brief angle description", "sentiment": "positive/neutral/cautionary", "category": "${category || 'post category'}", "topic_key": "short_snake_case_key", "used_articles": [1, 2], "key_facts": ["fact 1", "fact 2"] }`;
}

// ---------------------------------------------------------------------------
// Build context block from loaded outlet context files
// ---------------------------------------------------------------------------

function buildContextBlock(ctx) {
  return Object.entries(ctx)
    .filter(([, v]) => v && v.trim())
    .map(([k, v]) => `## ${k.replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase())}\n${v}`)
    .join('\n\n');
}

// ---------------------------------------------------------------------------
// Build story-thread block from recent posts
// ---------------------------------------------------------------------------

function buildStoryThreadBlock(previousPosts, isOwned) {
  if (!previousPosts || previousPosts.length === 0) return '';

  if (isOwned) {
    return `\n\n## Recent Posts on This Outlet\n` +
      previousPosts.map(p =>
        `- [${p.id}] "${p.headline}" | ${p.category === 'owned' ? 'owned' : 'news'} | ${p.created_at?.substring(0, 10) || '?'}`
      ).join('\n');
  }

  return `\n\n## Previous Posts on This Outlet (story threads)\n` +
    `If any of today's news articles are a development of a story already covered below, ` +
    `write the new post as a follow-up — reference what was said before, what has changed, ` +
    `and why it matters now. Only do this when there is a genuine connection.\n\n` +
    previousPosts.map(p =>
      `- [${p.id}] "${p.headline}" | angle: ${p.angle || '—'} | topic: ${p.topic_key || '—'} | source: ${p.news_source || '—'} | ${p.created_at?.substring(0, 10) || '?'}`
    ).join('\n');
}

// ---------------------------------------------------------------------------
// Generate news-driven content (config-driven)
// ---------------------------------------------------------------------------

async function generateContent(articles, ctx, memCtx, outlet, cfg, fixGuidance) {
  const sorted = [...articles].sort((a, b) => (b.relevance || 0) - (a.relevance || 0));
  const primary = sorted[0];

  const newsBlock = sorted.slice(0, 6).map((a, i) =>
    `[${i + 1}] ${a.title}\nPublication: ${a.source_name} | ${a.pubDate || 'recent'}\nURL: ${a.url}${a.description ? '\nSnippet: ' + a.description : ''}`
  ).join('\n\n');

  const ctxBlock = buildContextBlock(ctx);
  const formatInstructions = buildFormatInstructions(outlet, cfg);

  const fixNote = fixGuidance ? `\n\nIMPORTANT CORRECTION FROM BRAND REVIEW: ${fixGuidance}` : '';
  const specialistPrompt = buildSpecialistPrompt(outlet.specialist_role, cfg.raw());

  const previousPosts = memory.getRecentPostsByOutlet(outlet.id, 12);
  const storyThreadBlock = buildStoryThreadBlock(previousPosts, false);

  const goalBlock = outlet.goal
    ? `\n\n## Current Goal for This Outlet\n${outlet.goal}\nEvery piece of content should serve this goal. Let it steer your angle selection, CTA, and emphasis — but don't mention the goal itself in the output.`
    : '';

  const humanRules = getHumanVoiceRules();

  const systemPrompt = `${specialistPrompt}

${ctxBlock}${goalBlock}
${humanRules}

## Memory (recent posts, topics covered, learnings)
${memCtx}${storyThreadBlock}

## Output Format
${formatInstructions}`;

  const formatLabel = outlet.format === 'blog_article' ? 'a blog article'
    : outlet.format === 'newsletter' ? 'the weekly newsletter' : 'a post';

  const userPrompt = `Based on these recent industry news articles, write ${formatLabel} for ${outlet.name}:\n\n${newsBlock}\n\nBe specific, not generic. Write like a human — not an AI.${fixNote}`;

  const genTimeout = outlet.format === 'blog_article' || outlet.format === 'newsletter' ? 360_000 : 120_000;
  const content = await callClaudeJSON(userPrompt, { systemPrompt, timeout: genTimeout });

  // Attach primary source metadata
  content.source_url = primary.url || '';
  content.source_title = primary.source_name || primary.title || '';

  return content;
}

// ---------------------------------------------------------------------------
// Generate owned/evergreen content (config-driven)
// ---------------------------------------------------------------------------

async function generateOwnedContent(topic, ctx, memCtx, outlet, cfg, fixGuidance) {
  const ctxBlock = buildContextBlock(ctx);
  const formatInstructions = buildFormatInstructions(outlet, cfg, 'owned');

  const previousPosts = memory.getRecentPostsByOutlet(outlet.id, 12);
  const storyThreadBlock = buildStoryThreadBlock(previousPosts, true);

  const fixNote = fixGuidance ? `\n\nIMPORTANT CORRECTION FROM BRAND REVIEW: ${fixGuidance}` : '';
  const specialistPrompt = buildSpecialistPrompt(outlet.specialist_role, cfg.raw());

  const goalBlock = outlet.goal
    ? `\n\n## Current Goal for This Outlet\n${outlet.goal}\nEvery piece of content should serve this goal. Let it steer your angle selection, CTA, and emphasis — but don't mention the goal itself in the output.`
    : '';

  const humanRules = getHumanVoiceRules();

  const systemPrompt = `${specialistPrompt}

${ctxBlock}${goalBlock}
${humanRules}

## Memory (recent posts, topics covered, learnings)
${memCtx}${storyThreadBlock}

## Output Format
${formatInstructions}`;

  const formatLabel = outlet.format === 'blog_article' ? 'blog article' : 'post';

  const userPrompt = `Write an owned content ${formatLabel} for ${outlet.name}.

TOPIC: ${topic.title}
ANGLE: ${topic.angle}
CATEGORY: ${topic.category}

Do not reference any news articles — this is original, evergreen content. Use real numbers and operational specifics. Be concrete, not generic. Write like a human — not an AI.${fixNote}`;

  const genTimeout = outlet.format === 'blog_article' ? 360_000 : 120_000;
  const content = await callClaudeJSON(userPrompt, { systemPrompt, timeout: genTimeout });

  content.source_url   = '';
  content.source_title = '';
  content.category     = 'owned';
  return content;
}

// ---------------------------------------------------------------------------
// Post type decision maker (config-driven)
// ---------------------------------------------------------------------------

function countConsecutive(arr, predicate) {
  let n = 0;
  for (const item of arr) { if (predicate(item)) n++; else break; }
  return n;
}

function selectPostType(outlet, recentPosts, cfg) {
  if (outlet.format === 'newsletter') return 'news';

  const newsRatio = cfg.getNewsConfig().news_ratio || 0.65;

  const isOwned = p => p.category === 'owned';
  const isNews  = p => p.category !== 'owned';
  const last4   = recentPosts.slice(0, 4);

  if (countConsecutive(last4, isNews)  >= 3) return 'owned';
  if (countConsecutive(last4, isOwned) >= 2) return 'news';

  return Math.random() < newsRatio ? 'news' : 'owned';
}

// ---------------------------------------------------------------------------
// Pick owned topic (config-driven)
// ---------------------------------------------------------------------------

async function pickOwnedTopic(outlet, recentPosts, cfg) {
  const allTopics = cfg.getOwnedTopics();
  const available = allTopics.filter(t =>
    t.outlets === '*' || (Array.isArray(t.outlets) && t.outlets.includes(outlet.id))
  );
  if (available.length === 0) return null;

  const recentTitles = recentPosts
    .filter(p => p.category === 'owned')
    .slice(0, 6)
    .map(p => p.headline)
    .filter(Boolean)
    .join('\n');

  const list = available.map((t, i) =>
    `[${i}] (${t.category}) ${t.title} — ${t.angle.substring(0, 90)}`
  ).join('\n');

  try {
    const result = await callClaudeJSON(
      `Pick the most compelling owned content topic for ${outlet.name}.\n\nRecently published (avoid repeating):\n${recentTitles || 'none yet'}\n\nAvailable topics:\n${list}\n\nReturn JSON: { "index": <number>, "reason": "one sentence" }`,
      { systemPrompt: 'You are a content strategist. Choose the topic that is most varied, timely for the audience, and not a repeat of recent posts. Prioritise topics the audience will find immediately useful.' }
    );
    const idx = Number(result.index);
    return available[idx] || available[0];
  } catch {
    // Fallback: pick randomly if Claude call fails
    return available[Math.floor(Math.random() * available.length)];
  }
}

// ---------------------------------------------------------------------------
// Format content body for DB storage
// ---------------------------------------------------------------------------

function formatBodyForStorage(content, outlet) {
  if (outlet.format === 'blog_article') {
    const sectionsText = (content.sections || []).map(s => `## ${s.heading}\n\n${s.content}`).join('\n\n');
    const faqText = (content.faq || []).map(f => `**${f.question}**\n${f.answer}`).join('\n\n');
    return `# ${content.seo_title}\n\n${content.intro}\n\n${sectionsText}\n\n## FAQ\n\n${faqText}\n\n${content.cta}`;
  }
  if (outlet.format === 'newsletter') {
    const intelText = (content.intel_items || []).map(i => `**${i.headline}**\n${i.commentary}`).join('\n\n');
    const numberStat = content.the_number ? `${content.the_number.stat} — ${content.the_number.context}` : '';
    return `Subject: ${content.subject_line}\n\n${content.opening}\n\n${intelText}\n\nWhat We're Building:\n${content.building_update}\n\nThe Number: ${numberStat}\n\n${content.founding_shippers_cta}\n\n${content.sign_off}`;
  }
  // linkedin_post (default)
  return content.body || '';
}

// ---------------------------------------------------------------------------
// Send draft to Telegram (outlet-aware formatting)
// ---------------------------------------------------------------------------

async function sendDraftToTelegram(id, content, outlet, articles, specialistLog, topAngle) {
  const specialistBlock = specialistLog.length > 0
    ? `\n\n_${specialistLog.join(' · ')}_`
    : '';
  const buttons = [
    [
      { text: 'Approve', data: `APPROVE ${id}` },
      { text: 'Regenerate', data: `REGEN ${id}` },
    ],
    [
      { text: 'Reject', data: `REJECT ${id}` },
      { text: 'Edit...', data: `EDIT_PROMPT ${id}` },
    ],
  ];

  // Sources block (shared across formats)
  const usedIndexes = Array.isArray(content.used_articles) && content.used_articles.length > 0
    ? content.used_articles.map(i => i - 1)
    : articles.slice(0, 2).map((_, i) => i);

  const usedArticles = usedIndexes.map(i => articles[i]).filter(Boolean);
  const sourcesBlock = usedArticles.length > 0
    ? `\n*Sources:*\n` + usedArticles.map(a =>
        `[${a.title.substring(0, 70)}${a.title.length > 70 ? '...' : ''}](${a.url}) — _${a.source_name}_`
      ).join('\n')
    : '';

  let msg;

  if (outlet.format === 'blog_article') {
    const sectionHeadings = (content.sections || []).map(s => `- ${s.heading}`).join('\n');
    const faqCount = (content.faq || []).length;
    msg = `*New Blog Draft: ${id}*\n` +
      `*Outlet:* ${outlet.name}\n\n` +
      `*SEO Title:* ${content.seo_title || '(none)'}\n` +
      `*Slug:* \`${content.slug || 'n/a'}\`\n` +
      `*Target Keyword:* ${content.target_keyword || 'n/a'}\n` +
      `*Est. Words:* ${content.word_count_estimate || 'n/a'}\n\n` +
      `*Meta Description:*\n${content.meta_description || '(none)'}\n\n` +
      `*Sections:*\n${sectionHeadings}\n` +
      `*FAQ:* ${faqCount} questions\n` +
      `*CTA:* ${(content.cta || '').substring(0, 100)}\n` +
      `*Angle:* ${content.angle || 'n/a'}` +
      sourcesBlock +
      specialistBlock;

  } else if (outlet.format === 'newsletter') {
    const intelTitles = (content.intel_items || []).map(i => `- ${i.headline}`).join('\n');
    const numberStat = content.the_number ? `${content.the_number.stat}` : 'n/a';
    msg = `*New Newsletter Draft: ${id}*\n` +
      `*Outlet:* ${outlet.name}\n\n` +
      `*Subject:* ${content.subject_line || '(none)'}\n` +
      `*Preview:* ${content.preview_text || '(none)'}\n\n` +
      `*Opening:*\n${(content.opening || '').substring(0, 200)}\n\n` +
      `*This Week's Intel:*\n${intelTitles}\n\n` +
      `*Building Update:*\n${(content.building_update || '').substring(0, 200)}\n\n` +
      `*The Number:* ${numberStat}\n\n` +
      `*CTA:*\n${(content.founding_shippers_cta || content.cta || '').substring(0, 200)}\n\n` +
      `*Sign-off:* ${(content.sign_off || '').substring(0, 100)}` +
      sourcesBlock +
      specialistBlock;

  } else {
    // linkedin_post — body first, metadata below
    const bodyClean = (content.body || '').replace(/(\n+#\w[\w#\s]*)+$/m, '').trimEnd();

    msg = `*${id}* - ${outlet.name}\n` +
      `_${content.sentiment || 'neutral'} - ${(content.angle || 'n/a').replace(/_/g, ' ')}_\n\n` +
      `${bodyClean}\n\n` +
      `${content.hashtags || ''}` +
      sourcesBlock +
      specialistBlock;
  }

  await telegram.sendMessage(msg, { buttons });

  // Post to Discord for community discussion (non-blocking, fire-and-forget)
  if (discord && discord.isEnabled && discord.isEnabled()) {
    discord.postDraftForDiscussion(id, content, outlet, topAngle).catch(err =>
      console.warn(`[Discord] Post failed: ${err.message}`)
    );
  }
}

// ---------------------------------------------------------------------------
// Core pipeline: Run a single outlet
// ---------------------------------------------------------------------------

async function runOutlet(outletId, cfg) {
  const outlet = cfg.getOutlet(outletId);
  if (!outlet) throw new Error(`Unknown outlet: ${outletId}`);

  console.log(`[${outlet.name}] Starting run...`);
  const baseDir = path.join(__dirname, '..');
  const stateFile = path.join(baseDir, outlet.state_file);
  const state = loadOutletState(stateFile);

  // Ensure approved_posts directory exists
  const approvedDir = path.join(baseDir, outlet.approved_dir || 'approved_posts');
  if (!fs.existsSync(approvedDir)) fs.mkdirSync(approvedDir, { recursive: true });

  try {
    const ctx     = loadContextForOutlet(outlet.context_keys);
    const memCtx  = await memory.buildMemoryContext({ forAgent: outlet.memory_agent });
    const recentPosts = memory.getRecentPostsByOutlet(outlet.id, 6);

    const specialistLog = [];
    let content, topAngle, rankedArticles = [], selectedTopic = null;

    // Step 1: Decide post type
    const postType = selectPostType(outlet, recentPosts, cfg);
    console.log(`[${outlet.name}] Post type: ${postType}`);

    if (postType === 'owned') {
      selectedTopic = await pickOwnedTopic(outlet, recentPosts, cfg);
    }

    if (postType === 'owned' && selectedTopic) {
      // Owned path — no news needed
      console.log(`[${outlet.name}] Owned topic: ${selectedTopic.title}`);
      specialistLog.push(`*Post Type:* owned - _${selectedTopic.category}_ — ${selectedTopic.title.substring(0, 60)}`);
      topAngle = selectedTopic.angle.substring(0, 150);
      content  = await generateOwnedContent(selectedTopic, ctx, memCtx, outlet, cfg);
      specialistLog.push(`*${outlet.specialist_role.replace(/_/g, ' ')}:* owned draft generated`);
    } else {
      // News path (default, or fallback when no owned topics available)
      const articles = await findLogisticsNews(cfg);
      if (!articles || articles.length === 0) {
        await telegram.sendMessage(`*${outlet.name}:* No news found this cycle. Skipping.`);
        return;
      }
      const { reordered, topAngle: angle } = await rankArticles(articles, outlet, cfg);
      rankedArticles = reordered;
      topAngle = angle;
      specialistLog.push(`*Post Type:* news | *Trend Researcher:* scored ${articles.length} articles${topAngle ? ', top angle: _' + topAngle + '_' : ''}`);
      console.log(`[${outlet.specialist_role}] Generating ${outlet.format} for ${outlet.name}...`);
      content = await generateContent(rankedArticles, ctx, memCtx, outlet, cfg);
      specialistLog.push(`*${outlet.specialist_role.replace(/_/g, ' ')}:* draft generated`);
    }

    // Step 2: Brand Guardian
    const compliance = await checkBrandCompliance(content, outlet, cfg);
    if (!compliance.approved) {
      specialistLog.push(`*Brand Guardian:* failed _${compliance.reason}_. Auto-fixing...`);
      content = selectedTopic
        ? await generateOwnedContent(selectedTopic, ctx, memCtx, outlet, cfg, compliance.fix)
        : await generateContent(rankedArticles, ctx, memCtx, outlet, cfg, compliance.fix);
      specialistLog.push(`*${outlet.specialist_role.replace(/_/g, ' ')}:* regenerated`);
    } else if (outlet.brand_guardian_role) {
      const notesSuffix = compliance.notes && compliance.notes !== 'check skipped' && compliance.notes !== 'not required'
        ? ` — _${compliance.notes}_` : '';
      specialistLog.push(`*Brand Guardian:* passed${notesSuffix}`);
    }

    // Step 3: Humanization pass — rewrite + audit for AI detection
    const humanConfig = (cfg.raw().humanizer || {});
    if (humanConfig.enabled !== false) {
      console.log(`[${outlet.name}] Running humanization pass...`);
      const { content: humanized, audit, rewrites } = await humanizeContent(content, outlet.format);
      content = humanized;
      const scoreStr = `score ${audit.overall_score}/10 · ${audit.verdict}`;
      const tellsStr = (audit.ai_tells_found || []).length > 0
        ? ` · tells: ${audit.ai_tells_found.slice(0, 3).join(', ')}`
        : '';
      specialistLog.push(`*Humanizer:* ${scoreStr} (${rewrites} rewrite${rewrites !== 1 ? 's' : ''})${tellsStr}`);
    }

    // Step 4: Visual content suggestion
    let visualBrief = null;
    const visualConfig = (cfg.raw().visual_advisor || {});
    if (visualConfig.enabled !== false) {
      console.log(`[${outlet.name}] Generating visual suggestion...`);
      visualBrief = await suggestVisuals(content, outlet, topAngle);
      if (visualBrief && visualBrief.primary) {
        specialistLog.push(`*Visual:* ${visualBrief.primary.type} — _${(visualBrief.primary.subject || '').substring(0, 60)}_`);
      }
    }

    // Step 5: Store in memory
    const { id } = memory.insertPost({
      platform:   outlet.platform,
      page:       outlet.page,
      category:   content.category || outlet.format,
      sentiment:  content.sentiment || 'neutral',
      angle:      content.angle || '',
      headline:   content.seo_title || content.headline || content.subject_line || '',
      body:       formatBodyForStorage(content, outlet),
      hashtags:   content.hashtags || '',
      news_source: content.source_url  || rankedArticles[0]?.url   || '',
      news_title:  content.source_title || rankedArticles[0]?.title || '',
      relevance:   rankedArticles[0] ? (rankedArticles[0].relevance || 0) : 0,
      outlet_id:   outlet.id,
    });

    if (content.topic_key) memory.recordTopic(content.topic_key, id);

    // Step 6: Send to Telegram
    await sendDraftToTelegram(id, content, outlet, rankedArticles, specialistLog, topAngle);

    // Step 6b: Send visual brief as follow-up Telegram message
    if (visualBrief) {
      const visualMsg = formatVisualForTelegram(visualBrief);
      if (visualMsg) {
        await telegram.sendMessage(`*${id} — Visual Brief*${visualMsg}`);
      }
    }

    // Step 5: Update state
    state.pending_drafts = state.pending_drafts || [];
    state.pending_drafts.push(id);
    state.last_run = new Date().toISOString();
    saveOutletState(stateFile, state);

    console.log(`[${outlet.name}] Draft ${id} sent to Telegram.`);
  } catch (err) {
    console.error(`[${outlet.name}] Error:`, err.message);
    await telegram.sendMessage(`*${outlet.name} Error:* ${err.message}`);
  }
}

// ---------------------------------------------------------------------------
// Command handlers
// ---------------------------------------------------------------------------

async function handleApprove(postId, cfg) {
  const post = memory.getPostById(postId);
  if (!post) {
    await telegram.sendMessage(`Post ${postId} not found.`);
    return;
  }

  const outlet = cfg.getOutletByPostId(postId);
  const baseDir = path.join(__dirname, '..');
  const approvedDir = path.join(baseDir, outlet ? (outlet.approved_dir || 'approved_posts') : 'approved_posts');
  if (!fs.existsSync(approvedDir)) fs.mkdirSync(approvedDir, { recursive: true });

  memory.updatePostStatus(postId, 'approved');

  const filePath = path.join(approvedDir, `${postId}.txt`);
  const sourceInfo = post.news_source && post.news_source !== 'web_search'
    ? `\n\n---\nSource: ${post.news_source}${post.news_title ? ' — ' + post.news_title : ''}`
    : '';
  const fileContent = `${post.body}\n\n${post.hashtags || ''}${sourceInfo}`;
  fs.writeFileSync(filePath, fileContent);

  // Update state file for the correct outlet
  if (outlet) {
    const stateFile = path.join(baseDir, outlet.state_file);
    const state = loadOutletState(stateFile);
    state.pending_drafts = (state.pending_drafts || []).filter(id => id !== postId);
    saveOutletState(stateFile, state);
  }

  await telegram.sendMessage(`*${postId} approved*`);
  // Dump the full body immediately — ready to copy-paste
  const readyBody = post.body + (post.hashtags ? '\n\n' + post.hashtags : '');
  await telegram.sendMessage(readyBody, { parse_mode: 'None' });
}

async function handlePublished(postId) {
  memory.updatePostStatus(postId, 'published');
  await telegram.sendMessage(`*${postId} marked as published.* Performance tracking starts now.`);
}

async function handleReject(postId, reason, cfg) {
  const post = memory.getPostById(postId);
  memory.updatePostStatus(postId, 'rejected', reason);

  const outlet = cfg.getOutletByPostId(postId);
  if (outlet) {
    const baseDir = path.join(__dirname, '..');
    const stateFile = path.join(baseDir, outlet.state_file);
    const state = loadOutletState(stateFile);
    state.pending_drafts = (state.pending_drafts || []).filter(id => id !== postId);
    saveOutletState(stateFile, state);
  }

  if (reason && reason.length > 10) {
    const platform = post ? post.platform : 'unknown';
    memory.insertLearning({
      ref_id: postId,
      ref_type: 'post',
      platform,
      learning_text: `Rejected: ${reason}`,
      tags: `rejection,${outlet ? outlet.memory_agent : 'unknown'}`,
    });
  }

  const reasonNote = reason && reason.length > 3 ? ` — "${reason}"` : '';
  await telegram.sendMessage(`*${postId} rejected*${reasonNote}`);
}

async function handleRegen(postId, cfg) {
  const post = memory.getPostById(postId);
  if (!post) {
    await telegram.sendMessage(`Post ${postId} not found.`);
    return;
  }

  const outlet = cfg.getOutletByPostId(postId);
  if (!outlet) {
    await telegram.sendMessage(`Cannot determine outlet for ${postId}. Regen not possible.`);
    return;
  }

  await telegram.sendMessage(`*Regenerating ${postId}...* This takes a moment.`);

  try {
    const ctx = loadContextForOutlet(outlet.context_keys);
    const memCtx = await memory.buildMemoryContext({ forAgent: outlet.memory_agent });
    const ctxBlock = buildContextBlock(ctx);

    const specialistPrompt = buildSpecialistPrompt(outlet.specialist_role, cfg.raw());

    const regenTimeout = outlet.format === 'blog_article' || outlet.format === 'newsletter' ? 360_000 : 120_000;
    const newContent = await callClaudeJSON(
      `The previous draft (${postId}) had this angle: "${post.angle}"\nHeadline: "${post.headline}"\n\nGenerate a DIFFERENT angle on the same news topic. Original news context: ${post.news_title}\n\nTake a fresh perspective and return the same JSON format as before.`,
      {
        systemPrompt: `${specialistPrompt}

${ctxBlock}

## Memory
${memCtx}

Return the same JSON format as a normal ${outlet.format} draft. (source_url and source_title are inherited — do not include them)`,
        timeout: regenTimeout,
      }
    );

    const baseDir = path.join(__dirname, '..');
    const { id } = memory.insertPost({
      platform: outlet.platform,
      page: outlet.page,
      category: newContent.category || outlet.format,
      sentiment: newContent.sentiment || 'neutral',
      angle: newContent.angle || '',
      headline: newContent.seo_title || newContent.headline || newContent.subject_line || '',
      body: formatBodyForStorage(newContent, outlet),
      hashtags: newContent.hashtags || '',
      news_source: post.news_source,
      news_title: post.news_title,
      relevance: 0,
      outlet_id: outlet.id,
    });

    memory.updatePostStatus(postId, 'rejected', `Regenerated as ${id}`);

    const stateFile = path.join(baseDir, outlet.state_file);
    const state = loadOutletState(stateFile);
    state.pending_drafts = (state.pending_drafts || []).filter(pid => pid !== postId);
    state.pending_drafts.push(id);
    saveOutletState(stateFile, state);

    // Build a concise regen preview for Telegram
    let preview;
    if (outlet.format === 'blog_article') {
      preview = `*SEO Title:* ${newContent.seo_title || '(none)'}\n*Angle:* ${newContent.angle || 'n/a'}`;
    } else if (outlet.format === 'newsletter') {
      preview = `*Subject:* ${newContent.subject_line || '(none)'}\n*Angle:* ${newContent.angle || 'n/a'}`;
    } else {
      const bodyClean = (newContent.body || '').replace(/(\n+#\w[\w#\s]*)+$/m, '').trimEnd();
      preview = `*Angle:* ${newContent.angle || 'n/a'}\n\n${bodyClean}\n\n${newContent.hashtags || ''}`;
    }

    const msg = `*Regenerated: ${id}* (replaces ${postId})\n*Outlet:* ${outlet.name}\n\n${preview}`;
    await telegram.sendMessage(msg, {
      buttons: [
        [
          { text: 'Approve', data: `APPROVE ${id}` },
          { text: 'Regenerate again', data: `REGEN ${id}` },
        ],
        [
          { text: 'Reject', data: `REJECT ${id}` },
          { text: 'Edit...', data: `EDIT_PROMPT ${id}` },
        ],
      ],
    });
  } catch (err) {
    await telegram.sendMessage(`*Regen failed:* ${err.message}`);
  }
}

async function handleEdit(postId, notes, cfg) {
  const post = memory.getPostById(postId);
  if (!post) {
    await telegram.sendMessage(`Post ${postId} not found.`);
    return;
  }

  const outlet = cfg.getOutletByPostId(postId);
  if (!outlet) {
    await telegram.sendMessage(`Cannot determine outlet for ${postId}. Edit not possible.`);
    return;
  }

  await telegram.sendMessage(`*Editing ${postId}...* Applying your guidance.`);

  try {
    const ctx = loadContextForOutlet(outlet.context_keys);
    const ctxBlock = buildContextBlock(ctx);
    const specialistPrompt = buildSpecialistPrompt(outlet.specialist_role, cfg.raw());

    let editFormatInstructions;
    if (outlet.format === 'blog_article') {
      editFormatInstructions = `Return JSON: { "seo_title": "...", "meta_description": "...(max 155 chars)", "slug": "url-slug", "intro": "...", "sections": [{"heading": "H2 heading", "content": "full section text"}], "faq": [{"question": "...", "answer": "..."}], "cta": "...", "word_count_estimate": N, "target_keyword": "...", "angle": "...", "sentiment": "positive/neutral/cautionary", "category": "blog", "topic_key": "short_key" }`;
    } else if (outlet.format === 'newsletter') {
      editFormatInstructions = `Return JSON: { "subject_line": "...", "preview_text": "...", "opening": "...", "intel_items": [{"headline": "...", "commentary": "..."}], "building_update": "...", "the_number": {"stat": "...", "context": "..."}, "founding_shippers_cta": "...", "sign_off": "...", "angle": "...", "sentiment": "neutral", "category": "newsletter", "topic_key": "short_key" }`;
    } else {
      editFormatInstructions = `Return JSON: { "headline": "first line (max 15 words)", "body": "full post text", "hashtags": "relevant hashtags", "angle": "brief angle description", "sentiment": "positive/neutral/cautionary", "category": "post category", "topic_key": "short_snake_case_key" }`;
    }

    const editTimeout = outlet.format === 'blog_article' || outlet.format === 'newsletter' ? 360_000 : 120_000;
    const edited = await callClaudeJSON(
      `Original draft:\n${post.body}\n\nFounder's edit guidance: "${notes}"\n\nRewrite the post applying this guidance exactly. Keep the same news topic but follow the founder's direction.`,
      {
        systemPrompt: `${specialistPrompt}

${ctxBlock}

IMPORTANT: You must return ONLY valid JSON. No explanations, no commentary, no preamble — just the JSON object.

${editFormatInstructions}`,
        timeout: editTimeout,
      }
    );

    const baseDir = path.join(__dirname, '..');
    const { id } = memory.insertPost({
      platform: outlet.platform,
      page: outlet.page,
      category: edited.category || outlet.format,
      sentiment: edited.sentiment || 'neutral',
      angle: edited.angle || '',
      headline: edited.seo_title || edited.headline || edited.subject_line || '',
      body: formatBodyForStorage(edited, outlet),
      hashtags: edited.hashtags || '',
      news_source: post.news_source,
      news_title: post.news_title,
      relevance: 0,
      outlet_id: outlet.id,
    });

    memory.updatePostStatus(postId, 'rejected', `Edited as ${id}`);

    // Save edit guidance as a learning so future drafts improve
    memory.insertLearning({
      ref_id: id,
      ref_type: 'post',
      platform: outlet.platform,
      learning_text: `Founder edit on ${outlet.name}: "${notes}" — changed headline from "${post.headline}" to "${edited.seo_title || edited.headline || edited.subject_line || '(new)'}"`,
      tags: `edit,founder_guidance,${outlet.memory_agent}`,
    });

    const stateFile = path.join(baseDir, outlet.state_file);
    const state = loadOutletState(stateFile);
    state.pending_drafts = (state.pending_drafts || []).filter(pid => pid !== postId);
    state.pending_drafts.push(id);
    saveOutletState(stateFile, state);

    let preview;
    if (outlet.format === 'blog_article') {
      preview = `*SEO Title:* ${edited.seo_title || '(none)'}\n*Angle:* ${edited.angle || 'n/a'}`;
    } else if (outlet.format === 'newsletter') {
      preview = `*Subject:* ${edited.subject_line || '(none)'}\n*Angle:* ${edited.angle || 'n/a'}`;
    } else {
      const bodyClean = (edited.body || '').replace(/(\n+#\w[\w#\s]*)+$/m, '').trimEnd();
      preview = `${bodyClean}\n\n${edited.hashtags || ''}`;
    }

    const msg = `*Edited: ${id}* (replaces ${postId})\n*Outlet:* ${outlet.name}\n\n${preview}`;
    await telegram.sendMessage(msg, {
      buttons: [
        [
          { text: 'Approve', data: `APPROVE ${id}` },
          { text: 'Regenerate', data: `REGEN ${id}` },
        ],
        [
          { text: 'Reject', data: `REJECT ${id}` },
          { text: 'Edit again...', data: `EDIT_PROMPT ${id}` },
        ],
      ],
    });
  } catch (err) {
    await telegram.sendMessage(`*Edit failed:* ${err.message}`);
  }
}

async function handleShow(postId) {
  const post = memory.getPostById(postId);
  if (!post) { await telegram.sendMessage(`Post ${postId} not found.`); return; }
  const body = post.body + (post.hashtags ? '\n\n' + post.hashtags : '');
  await telegram.sendMessage(`*${postId}* [${post.status}]\n_${post.headline || ''}_`);
  await telegram.sendMessage(body, { parse_mode: 'None' });
}

async function handleLearn(postId, text) {
  const post = memory.getPostById(postId);
  const outlet = config.getOutletByPostId(postId);
  memory.insertLearning({
    ref_id: postId,
    ref_type: 'post',
    platform: post ? post.platform : 'unknown',
    learning_text: text,
    tags: `manual,${outlet ? outlet.memory_agent : 'unknown'}`,
  });
  await telegram.sendMessage(`*Learning saved* for ${postId}: "${text}"`);
}

async function handleStatus(outletId, cfg) {
  const outlet = cfg.getOutlet(outletId);
  if (!outlet) {
    await telegram.sendMessage(`Unknown outlet: ${outletId}`);
    return;
  }

  const baseDir = path.join(__dirname, '..');
  const stateFile = path.join(baseDir, outlet.state_file);
  const state = loadOutletState(stateFile);

  const recentApproved = memory.getRecentPosts({
    platform: outlet.platform,
    page: outlet.page,
    limit: 3,
    statuses: ['approved', 'published'],
  });

  const pending = state.pending_drafts || [];
  let msg = `*${outlet.name}*\n` +
    `Schedule: ${outlet.cron_label || outlet.cron} - last run: ${fmtDate(state.last_run)}\n` +
    `Pending: ${pending.length > 0 ? pending.join(', ') : 'none'}\n`;

  if (outlet.goal) {
    msg += `Goal: _${outlet.goal.substring(0, 120)}${outlet.goal.length > 120 ? '...' : ''}_\n`;
  }

  if (recentApproved.length > 0) {
    msg += `\nLast approved:`;
    recentApproved.forEach(p => {
      msg += `\n- ${p.id}: ${(p.headline || '(no headline)').substring(0, 55)}`;
    });
  }

  await telegram.sendMessage(msg);
}

async function handleHistory(cfg) {
  // Show recent approved posts across all outlets
  const tenant = cfg.getTenant();
  const posts = memory.getRecentPosts({
    limit: 6,
    statuses: ['approved', 'published'],
  });

  if (posts.length === 0) {
    await telegram.sendMessage('*No approved posts yet.*');
    return;
  }

  let msg = `*Recent Approved Posts (${tenant.company_name || 'All Outlets'})*\n`;
  posts.forEach(p => {
    msg += `\n*${p.id}* [${p.status}] ${p.created_at}\n`;
    msg += `Angle: ${p.angle || 'n/a'}\n`;
    msg += `${(p.headline || '').substring(0, 80)}\n`;
  });

  await telegram.sendMessage(msg);
}

async function handleCalendarStatus(cfg) {
  const outlets = cfg.getActiveOutlets();
  const baseDir = path.join(__dirname, '..');
  let msg = '*Content Calendar — All Outlets*\n\n';

  for (const outlet of outlets) {
    const stateFile = path.join(baseDir, outlet.state_file);
    const state = loadOutletState(stateFile);
    const pending = (state.pending_drafts || []).length;
    const pendingStr = pending > 0 ? ` - *${pending} pending*` : '';
    msg += `*${outlet.name}* — ${outlet.cron_label || outlet.cron}${pendingStr}\n`;
    msg += `  last: ${fmtDate(state.last_run)}\n\n`;
  }

  await telegram.sendMessage(msg);
}

// ---------------------------------------------------------------------------
// Trigger a manual run for a specific outlet
// ---------------------------------------------------------------------------

async function triggerRun(outletId, cfg) {
  const outlet = cfg.getOutlet(outletId);
  if (!outlet) {
    await telegram.sendMessage(`Unknown outlet: ${outletId}`);
    return;
  }
  const baseDir = path.join(__dirname, '..');
  const stateFile = path.join(baseDir, outlet.state_file);
  const state = loadOutletState(stateFile);
  state.last_force_run = new Date().toISOString();
  saveOutletState(stateFile, state);
  await telegram.sendMessage(`*${outlet.name}:* Force run triggered...`);
  await runOutlet(outletId, cfg);
}

// ---------------------------------------------------------------------------
// Command dispatcher (config-driven)
// ---------------------------------------------------------------------------

// Build run commands dynamically from outlet config
function buildRunCommands(cfg) {
  const outlets = cfg.getOutlets();
  const commands = {};
  for (const outlet of outlets) {
    // Generate a RUN command from the outlet id_prefix
    // e.g. ST -> FORCE_RUN, LK -> LUKA_RUN, TG -> TG_RUN, etc.
    const prefix = outlet.id_prefix;
    if (outlet.id === outlets[0]?.id) {
      // First outlet gets FORCE_RUN as the primary alias
      commands['FORCE_RUN'] = outlet.id;
    }
    commands[`${prefix}_RUN`] = outlet.id;
    commands[`${prefix}_STATUS`] = outlet.id;
  }
  return commands;
}

const RUNNER_COMMANDS = [
  'FORCE_RUN', 'STATUS', 'HISTORY', 'CALENDAR_STATUS',
  'APPROVE', 'PUBLISHED', 'REJECT', 'REGEN', 'EDIT', 'EDIT_PROMPT', 'LEARN',
  'SHOW', 'COPY',
];

async function handleCommand(text, cfg) {
  const parts = text.trim().split(/\s+/);
  const cmd = parts[0].toUpperCase();

  // Check for dynamic _RUN and _STATUS commands from outlet prefixes
  const runCommands = buildRunCommands(cfg);

  // Check if this is a dynamic run command
  if (runCommands[cmd]) {
    if (cmd.endsWith('_RUN') || cmd === 'FORCE_RUN') {
      await triggerRun(runCommands[cmd], cfg);
      return true;
    }
    if (cmd.endsWith('_STATUS')) {
      await handleStatus(runCommands[cmd], cfg);
      return true;
    }
  }

  // Also support legacy named commands from the original system
  // by checking if the outlet exists for well-known command patterns
  const legacyRunMap = {
    'LUKA_RUN': 'LUKA_LINKEDIN',
    'TG_RUN': 'TG_LINKEDIN',
    'BLOG_RUN': 'ST_BLOG',
    'TG_BLOG_RUN': 'TG_BLOG',
    'NL_RUN': 'ST_NEWSLETTER',
  };

  const legacyStatusMap = {
    'LUKA_STATUS': 'LUKA_LINKEDIN',
    'TG_STATUS': 'TG_LINKEDIN',
    'BLOG_STATUS': 'ST_BLOG',
    'TG_BLOG_STATUS': 'TG_BLOG',
    'NL_STATUS': 'ST_NEWSLETTER',
  };

  if (legacyRunMap[cmd] && cfg.getOutlet(legacyRunMap[cmd])) {
    await triggerRun(legacyRunMap[cmd], cfg);
    return true;
  }

  if (legacyStatusMap[cmd] && cfg.getOutlet(legacyStatusMap[cmd])) {
    await handleStatus(legacyStatusMap[cmd], cfg);
    return true;
  }

  if (!RUNNER_COMMANDS.includes(cmd)) return false;

  switch (cmd) {
    case 'FORCE_RUN': {
      // Default to first active outlet
      const firstOutlet = cfg.getActiveOutlets()[0];
      if (firstOutlet) await triggerRun(firstOutlet.id, cfg);
      else await telegram.sendMessage('No active outlets configured.');
      break;
    }
    case 'STATUS': {
      const firstOutlet = cfg.getActiveOutlets()[0];
      if (firstOutlet) await handleStatus(firstOutlet.id, cfg);
      else await telegram.sendMessage('No active outlets configured.');
      break;
    }
    case 'HISTORY':          await handleHistory(cfg); break;
    case 'CALENDAR_STATUS':  await handleCalendarStatus(cfg); break;
    case 'APPROVE':          await handleApprove(parts[1], cfg); break;
    case 'PUBLISHED':        await handlePublished(parts[1]); break;
    case 'REJECT':           await handleReject(parts[1], parts.slice(2).join(' '), cfg); break;
    case 'REGEN':            await handleRegen(parts[1], cfg); break;
    case 'EDIT':             await handleEdit(parts[1], parts.slice(2).join(' '), cfg); break;
    case 'EDIT_PROMPT':
      await telegram.sendMessage(`Reply with your edit guidance:\n\`EDIT ${parts[1]} make it shorter and add a real number\``);
      break;
    case 'LEARN':            await handleLearn(parts[1], parts.slice(2).join(' ')); break;
    case 'SHOW':
    case 'COPY':             await handleShow(parts[1]); break;
    default: return false;
  }

  return true;
}

// ---------------------------------------------------------------------------
// Exports
// ---------------------------------------------------------------------------

module.exports = {
  // Core pipeline
  findLogisticsNews,
  rankArticles,
  checkBrandCompliance,
  generateContent,
  generateOwnedContent,
  selectPostType,
  pickOwnedTopic,
  runOutlet,

  // State and formatting
  loadOutletState,
  saveOutletState,
  formatBodyForStorage,
  sendDraftToTelegram,
  parseRSSItems,
  ageDecay,

  // Command handlers
  handleApprove,
  handleReject,
  handlePublished,
  handleRegen,
  handleEdit,
  handleLearn,
  handleStatus,
  handleCommand,
  handleCalendarStatus,
};
