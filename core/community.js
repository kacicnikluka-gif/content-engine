// core/community.js — Generalized Reddit/Community Agent
// All subreddits, schedules, and prompts come from tenant.json via config.js
// Job: Read Reddit via logged-in Chrome (CDP) -> score posts -> draft comments -> Telegram approval

const fs = require('fs');
const path = require('path');
const config = require('./config');
const memory = require('./memory');
const telegram = require('./telegram');
const chrome = require('./browser-chrome');
const { loadContextForOutlet } = require('./context-loader');
const { callClaudeJSON, callClaudeJSONArray } = require('./claude-cli');
const { buildSpecialistPrompt } = require('./specialist-templates');
const { getHumanVoiceRules, rewriteForHumanVoice } = require('./humanizer');

// --- State management ---
const STATE_FILE = path.join(__dirname, '..', 'state', 'reddit_state.json');

function loadState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf-8'));
  } catch {
    return { pending_comments: [], pending_posts: [], last_tier1_scan: null, last_tier2_scan: null, last_ideas_run: null };
  }
}

function saveState(state) {
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// --- Scrape one Reddit listing page (old.reddit.com = simpler DOM) ---
async function scrapeListingPage(page, url, limit) {
  await page.goto(url, { timeout: 30000, waitUntil: 'domcontentloaded' });
  await page.waitForSelector('div.thing.link', { timeout: 15000 }).catch(() => {});
  return page.evaluate((lim) => {
    return Array.from(document.querySelectorAll('div.thing.link'))
      .slice(0, lim)
      .map(el => ({
        id:           el.getAttribute('data-fullname') || '',
        title:        el.querySelector('a.title')?.textContent?.trim() || '',
        selftext:     el.querySelector('.usertext-body')?.innerText?.trim() || '',
        author:       el.getAttribute('data-author') || '',
        url:          'https://reddit.com' + (el.getAttribute('data-permalink') || ''),
        subreddit:    el.getAttribute('data-subreddit') || '',
        score:        parseInt(el.getAttribute('data-score') || '0', 10),
        num_comments: parseInt(el.getAttribute('data-comments-count') || '0', 10),
        created_utc:  parseInt(el.getAttribute('data-timestamp') || '0', 10) / 1000,
      }));
  }, limit);
}

// --- Fetch posts from both /hot/ and /new/, deduplicated ---
async function fetchSubredditPosts(subredditName, limit = 20) {
  return chrome.withPage(async (page) => {
    const base = `https://old.reddit.com/r/${subredditName}`;
    const hot  = await scrapeListingPage(page, `${base}/hot/`, limit).catch(() => []);
    await sleep(1000);
    const newP = await scrapeListingPage(page, `${base}/new/`, limit).catch(() => []);
    // Deduplicate by post id, hot first (better signals)
    const seen = new Set();
    return [...hot, ...newP].filter(p => {
      if (!p.id || seen.has(p.id)) return false;
      seen.add(p.id);
      return true;
    });
  });
}

// --- Score a post for engagement value ---
async function scoreRedditPost(post, sub, ctx, memCtx, cfg) {
  const tenant = cfg.getTenant();
  const founder = cfg.getFounder();

  return callClaudeJSON(
    `r/${post.subreddit} post by u/${post.author}:
Title: ${post.title}
Body: ${post.selftext.substring(0, 800)}
Score: ${post.score} | Comments: ${post.num_comments}

## Memory context
${memCtx}`,
    {
      systemPrompt: `You score Reddit posts for engagement potential. The commenter is a ${tenant.industry} professional (${founder.title} of ${tenant.company_name}, ${tenant.description}).

Score 1-10 based on:
- Relevance to ${tenant.industry} (especially ${tenant.description})
- Can the commenter add genuine value?
- Is the post asking a question or sharing a problem we can help with?
- Community visibility potential (score + comments)

Subreddit: r/${post.subreddit}
Pitch allowed: ${sub.pitch_allowed ? 'Yes, but only after full helpful answer' : 'No, never'}

Return JSON: { "score": N, "reason": "brief reason", "engagement_type": "helpful_answer|expert_add|pain_empathy|founder_peer|industry_take" }`,
    }
  );
}

// --- Draft a comment ---
async function draftRedditComment(post, sub, scoreData, ctx, memCtx, cfg) {
  const tenant = cfg.getTenant();
  const founder = cfg.getFounder();
  const community = cfg.getCommunity();
  const redditCfg = community.reddit || {};

  // Build specialist system prompt from template
  const specialistBase = buildSpecialistPrompt('community_builder', cfg.raw());

  // Gather voice context
  const voiceKey = redditCfg.voice_context_key || 'reddit_voice';
  const redditVoice = ctx[voiceKey] || '';
  const platformCtx = ctx.platform || '';

  const pitchDirective = sub.pitch_allowed
    ? `You may mention ${tenant.company_name} at the end if directly relevant.`
    : `Do NOT mention ${tenant.company_name}.`;

  const pitchRules = sub.pitch_allowed
    ? `Yes, ONLY at the very end after a complete helpful answer. Single sentence. Frame as 'this is why I'm building X'.`
    : 'Absolutely not.';

  const humanRules = getHumanVoiceRules();

  const systemPrompt = specialistBase +
    `\n\n## Reddit Voice\n${redditVoice}` +
    humanRules +
    `\n\n## Brand Context (for reference, NOT for pitching)\n${platformCtx}` +
    `\n\n## Memory\n${memCtx}` +
    `\n\n## Rules for r/${post.subreddit}` +
    `\n- Strategy: ${sub.strategy}` +
    `\n- Pitch allowed: ${pitchRules}` +
    `\n- Engagement type: ${scoreData.engagement_type}` +
    `\n- Answer the question FULLY before anything else` +
    `\n- Use specific numbers when possible` +
    `\n\nReturn JSON: { "comment_body": "the comment text", "mentions_st": true/false, "confidence": 0.0-1.0 }`;

  return callClaudeJSON(
    `r/${post.subreddit} post by u/${post.author}:
Title: ${post.title}
Body: ${post.selftext.substring(0, 2000)}

Write a helpful comment. ${pitchDirective}`,
    { systemPrompt }
  );
}

// --- Core: Scan subreddits ---
async function scanSubreddits(tier, cfg) {
  cfg = cfg || config;
  const community = cfg.getCommunity();
  const redditCfg = community.reddit || {};
  const tiers = redditCfg.tiers || {};
  const tierData = tiers[`tier${tier}`];
  const tenant = cfg.getTenant();
  const founder = cfg.getFounder();
  const maxComments = redditCfg.max_comments_per_scan || 5;

  if (!tierData || !tierData.subreddits || tierData.subreddits.length === 0) {
    console.log(`[Reddit] No subreddits configured for Tier ${tier}.`);
    return;
  }

  const subs = tierData.subreddits;

  // Check Chrome is available
  const browserOk = await chrome.isAvailable();
  if (!browserOk) {
    await telegram.sendMessage(
      `*Reddit Tier ${tier}:* Chrome not reachable (port 9222).\n` +
      `Start it: run the Chrome bot startup script on the VPS, then log into Reddit.`
    );
    return;
  }

  console.log(`[Reddit] Scanning Tier ${tier} subreddits via Chrome...`);
  const state = loadState();

  try {
    // Load context using reddit voice key from config
    const voiceKey = redditCfg.voice_context_key || 'reddit_voice';
    const ctx = loadContextForOutlet([voiceKey, 'platform']);
    const memCtx = await memory.buildMemoryContext({ forAgent: 'reddit' });
    const allScored = [];

    for (const sub of subs) {
      try {
        const posts = await fetchSubredditPosts(sub.name);
        console.log(`[Reddit] r/${sub.name}: ${posts.length} posts`);

        const cutoff = Date.now() / 1000 - (tier === 1 ? 86400 : 172800);
        const recent = posts.filter(p => p.created_utc > cutoff);

        for (const post of recent.slice(0, 10)) {
          try {
            const score = await scoreRedditPost(post, sub, ctx, memCtx, cfg);
            if (score.score >= 5) allScored.push({ post, sub, score });
          } catch (err) {
            console.warn(`[Reddit] Score error r/${sub.name}: ${err.message}`);
          }
        }
        await sleep(1500); // polite delay between subreddits
      } catch (err) {
        console.warn(`[Reddit] Error scanning r/${sub.name}: ${err.message}`);
      }
    }

    allScored.sort((a, b) => b.score.score - a.score.score);
    const topPosts = allScored.slice(0, maxComments);

    if (topPosts.length === 0) {
      await telegram.sendMessage(`*Reddit Tier ${tier}:* No high-value posts found this cycle.`);
      state[`last_tier${tier}_scan`] = new Date().toISOString();
      saveState(state);
      return;
    }

    const drafts = [];
    for (const { post, sub, score } of topPosts) {
      try {
        const draft = await draftRedditComment(post, sub, score, ctx, memCtx, cfg);
        const { id } = memory.insertEngagement({
          platform:        'reddit',
          persona:         `${founder.name.toLowerCase()}_reddit`,
          post_url:        post.url,
          post_summary:    `${post.title}\n${post.selftext.substring(0, 200)}`,
          author_name:     post.author,
          subreddit:       post.subreddit,
          engagement_type: score.engagement_type,
          comment_body:    draft.comment_body,
          mentions_st:     draft.mentions_st,
          relevance:       score.score,
          confidence:      draft.confidence,
        });
        drafts.push({ id, post, score, draft });
        state.pending_comments.push(id);
      } catch (err) {
        console.warn(`[Reddit] Draft error: ${err.message}`);
      }
    }

    if (drafts.length > 0) {
      await telegram.sendMessage(`*Reddit Tier ${tier}: ${drafts.length} comment draft${drafts.length !== 1 ? 's' : ''}*`);
      for (const { id, post, score, draft } of drafts) {
        const stFlag = draft.mentions_st ? ` | mentions ${tenant.company_name}` : '';
        const msg =
          `*${id}* | r/${post.subreddit} | Score: ${score.score}/10${stFlag}\n` +
          `[${post.title.substring(0, 80)}${post.title.length > 80 ? '...' : ''}](${post.url}) -- u/${post.author}\n\n` +
          `${draft.comment_body}`;
        await telegram.sendMessage(msg, {
          buttons: [[
            { text: 'Post it', data: `REDDIT_ENGAGE ${id}` },
            { text: 'Redraft', data: `REDDIT_REDRAFT ${id}` },
            { text: 'Skip',    data: `REDDIT_SKIP ${id}` },
          ]],
        });
      }
    }

    state[`last_tier${tier}_scan`] = new Date().toISOString();
    saveState(state);
    console.log(`[Reddit] Tier ${tier}: ${drafts.length} drafts sent.`);
  } catch (err) {
    console.error(`[Reddit] Tier ${tier} error:`, err.message);
    await telegram.sendMessage(`*Reddit Tier ${tier} Error:* ${err.message}`);
  }
}

// --- Generate original post ideas ---
async function generatePostIdeas(cfg) {
  cfg = cfg || config;
  console.log('[Reddit] Generating original post ideas...');
  const state = loadState();
  const community = cfg.getCommunity();
  const redditCfg = community.reddit || {};
  const tiers = redditCfg.tiers || {};
  const tier2Data = tiers.tier2 || {};
  const tier2Subs = (tier2Data.subreddits || []).map(s => s.name);
  const tenant = cfg.getTenant();
  const founder = cfg.getFounder();

  if (tier2Subs.length === 0) {
    await telegram.sendMessage('*Reddit:* No Tier 2 subreddits configured for post ideas.');
    return;
  }

  try {
    const voiceKey = redditCfg.voice_context_key || 'reddit_voice';
    const ctx = loadContextForOutlet([voiceKey, 'platform']);
    const memCtx = await memory.buildMemoryContext({ forAgent: 'reddit' });

    // Build specialist system prompt from template
    const specialistBase = buildSpecialistPrompt('growth_hacker', cfg.raw());
    const redditVoice = ctx[voiceKey] || '';
    const platformCtx = ctx.platform || '';
    const subList = tier2Subs.map(s => `r/${s}`).join(', ');

    const ideas = await callClaudeJSONArray(
      `Generate 3-5 original Reddit post ideas for Tier 2 subreddits (${subList}). Focus on genuine value. ${tenant.company_name} mention only if organic and at the end.`,
      {
        systemPrompt: specialistBase +
          `\n\n## Reddit Voice\n${redditVoice}` +
          `\n\n## Platform Context\n${platformCtx}` +
          `\n\n## Memory (avoid repeating recent topics)\n${memCtx}` +
          `\n\nReturn JSON array: [{ "title": "Post title", "body": "Full post body", "target_subreddit": "name", "angle": "brief", "mentions_st": true/false }]`,
      }
    );

    for (const idea of ideas) {
      const { id } = memory.insertPost({
        platform:    'reddit',
        page:        idea.target_subreddit,
        category:    'original_post',
        sentiment:   'helpful',
        angle:       idea.angle,
        headline:    idea.title,
        body:        idea.body,
        hashtags:    '',
        news_source: 'original',
        news_title:  '',
        relevance:   0,
      });
      state.pending_posts.push(id);
    }

    await telegram.sendMessage(`*Reddit: ${ideas.length} original post idea${ideas.length !== 1 ? 's' : ''}*`);
    for (let i = 0; i < ideas.length; i++) {
      const idea   = ideas[i];
      const postId = state.pending_posts[state.pending_posts.length - ideas.length + i];
      const msg =
        `*${postId}* | r/${idea.target_subreddit}\n` +
        `*Title:* ${idea.title}\n\n` +
        `${idea.body.substring(0, 500)}${idea.body.length > 500 ? '...' : ''}`;
      await telegram.sendMessage(msg, {
        buttons: [[
          { text: 'Approve', data: `REDDIT_POST_APPROVE ${postId}` },
          { text: 'Edit...', data: `REDDIT_POST_EDIT ${postId}` },
        ]],
      });
    }

    state.last_ideas_run = new Date().toISOString();
    saveState(state);
    console.log(`[Reddit] ${ideas.length} post ideas sent.`);
  } catch (err) {
    console.error('[Reddit] Ideas error:', err.message);
    await telegram.sendMessage(`*Reddit Ideas Error:* ${err.message}`);
  }
}

// --- Telegram command handlers ---
async function handleRedditEngage(engId) {
  const eng = memory.getEngagementById(engId);
  if (!eng) {
    await telegram.sendMessage(`Engagement ${engId} not found.`);
    return;
  }
  memory.updateEngagementStatus(engId, 'approved');
  const state = loadState();
  state.pending_comments = state.pending_comments.filter(id => id !== engId);
  saveState(state);
  await telegram.sendMessage(
    `*${engId} approved!* Copy this comment:\n\n${eng.comment_body}\n\nPost: ${eng.post_url}\n\nAfter posting: \`REDDIT_OUTCOME ${engId} notes\``
  );
}

async function handleRedditRedraft(engId, cfg) {
  cfg = cfg || config;
  const eng = memory.getEngagementById(engId);
  if (!eng) {
    await telegram.sendMessage(`Engagement ${engId} not found.`);
    return;
  }
  await telegram.sendMessage(`*Redrafting ${engId}...*`);

  try {
    const community = cfg.getCommunity();
    const redditCfg = community.reddit || {};
    const tiers = redditCfg.tiers || {};
    const founder = cfg.getFounder();
    const tenant = cfg.getTenant();

    // Find the subreddit config from all tiers
    const allSubs = [];
    for (const tierKey of Object.keys(tiers)) {
      const tierSubs = tiers[tierKey].subreddits || [];
      allSubs.push(...tierSubs);
    }
    const sub = allSubs.find(s => s.name === eng.subreddit) || { pitch_allowed: false, strategy: 'Be helpful' };

    const voiceKey = redditCfg.voice_context_key || 'reddit_voice';
    const ctx = loadContextForOutlet([voiceKey]);
    const memCtx = await memory.buildMemoryContext({ forAgent: 'reddit' });

    const pitchAllowed = sub.pitch_allowed;
    const newDraft = await callClaudeJSON(
      `Previous draft:\n${eng.comment_body}\n\nOriginal post: ${eng.post_summary}\n\nWrite a DIFFERENT comment.`,
      {
        systemPrompt: `Rewrite a Reddit comment with a different angle.\n\n## Reddit Voice\n${ctx[voiceKey] || ''}\n\nRules for r/${eng.subreddit}: ${sub.strategy}\nPitch allowed: ${pitchAllowed ? `Yes, at the end only. Mention ${tenant.company_name} naturally.` : 'No'}\n\nReturn JSON: { "comment_body": "text", "mentions_st": true/false, "confidence": 0.0-1.0 }`,
      }
    );

    const { id } = memory.insertEngagement({
      platform: 'reddit',
      persona: `${founder.name.toLowerCase()}_reddit`,
      post_url: eng.post_url,
      post_summary: eng.post_summary,
      author_name: eng.author_name,
      subreddit: eng.subreddit,
      engagement_type: eng.engagement_type,
      comment_body: newDraft.comment_body,
      mentions_st: newDraft.mentions_st,
      relevance: eng.relevance,
      confidence: newDraft.confidence,
    });
    memory.updateEngagementStatus(engId, 'skipped', 'Redrafted as ' + id);

    const state = loadState();
    state.pending_comments = state.pending_comments.filter(pid => pid !== engId);
    state.pending_comments.push(id);
    saveState(state);

    await telegram.sendMessage(
      `*Redrafted: ${id}* (replaces ${engId})\n\n${newDraft.comment_body}`,
      {
        buttons: [[
          { text: 'Post it', data: `REDDIT_ENGAGE ${id}` },
          { text: 'Redraft', data: `REDDIT_REDRAFT ${id}` },
          { text: 'Skip',    data: `REDDIT_SKIP ${id}` },
        ]],
      }
    );
  } catch (err) {
    await telegram.sendMessage(`*Redraft failed:* ${err.message}`);
  }
}

async function handleRedditSkip(engId) {
  memory.updateEngagementStatus(engId, 'skipped');
  const state = loadState();
  state.pending_comments = state.pending_comments.filter(id => id !== engId);
  saveState(state);
  await telegram.sendMessage(`*${engId} skipped.*`);
}

async function handleRedditOutcome(engId, notes) {
  memory.updateEngagementStatus(engId, 'posted', notes);
  await telegram.sendMessage(`*${engId} outcome recorded:* ${notes || '(no notes)'}`);
}

async function handleRedditLearn(engId, text) {
  memory.insertLearning({
    ref_id: engId,
    ref_type: 'engagement',
    platform: 'reddit',
    learning_text: text,
    tags: 'manual,reddit',
  });
  await telegram.sendMessage(`*Learning saved* for ${engId}: "${text}"`);
}

async function handleRedditPostApprove(postId) {
  const post = memory.getPostById(postId);
  if (!post) {
    await telegram.sendMessage(`Post ${postId} not found.`);
    return;
  }
  memory.updatePostStatus(postId, 'approved');
  const state = loadState();
  state.pending_posts = state.pending_posts.filter(id => id !== postId);
  saveState(state);

  await telegram.sendMessage(`*${postId} approved*\nr/${post.page} | ${post.headline}`);
  await telegram.sendMessage(`${post.headline}\n\n${post.body}`, { parse_mode: 'None' });
  await telegram.sendMessage(`After posting: \`REDDIT_PUBLISHED ${postId}\``);
}

async function handleRedditPostEdit(postId, notes, cfg) {
  cfg = cfg || config;
  const post = memory.getPostById(postId);
  if (!post) {
    await telegram.sendMessage(`Post ${postId} not found.`);
    return;
  }
  await telegram.sendMessage(`*Editing ${postId}...*`);

  try {
    const community = cfg.getCommunity();
    const redditCfg = community.reddit || {};
    const voiceKey = redditCfg.voice_context_key || 'reddit_voice';
    const founder = cfg.getFounder();
    const ctx = loadContextForOutlet([voiceKey]);

    const edited = await callClaudeJSON(
      `Original post for r/${post.page}:\nTitle: ${post.headline}\nBody: ${post.body}\n\n${founder.name}'s edit guidance: "${notes}"\n\nRewrite incorporating the feedback.`,
      {
        systemPrompt: `Rewrite a Reddit post based on founder guidance.\n\n## Reddit Voice\n${ctx[voiceKey] || ''}\n\nReturn JSON: { "title": "text", "body": "text", "angle": "brief", "mentions_st": true/false }`,
      }
    );

    const { id } = memory.insertPost({
      platform: 'reddit',
      page: post.page,
      category: 'original_post',
      sentiment: 'helpful',
      angle: edited.angle,
      headline: edited.title,
      body: edited.body,
      hashtags: '',
      news_source: 'original',
      news_title: '',
      relevance: 0,
    });
    memory.updatePostStatus(postId, 'rejected', 'Edited as ' + id);
    memory.insertLearning({
      ref_id: id,
      ref_type: 'post',
      platform: 'reddit',
      learning_text: `Founder edit on r/${post.page}: "${notes}"`,
      tags: 'edit,founder_guidance,reddit',
    });

    const state = loadState();
    state.pending_posts = state.pending_posts.filter(pid => pid !== postId);
    state.pending_posts.push(id);
    saveState(state);

    await telegram.sendMessage(
      `*Edited: ${id}* (replaces ${postId})\n\nr/${post.page}\nTitle: ${edited.title}\n\n${edited.body.substring(0, 500)}`,
      {
        buttons: [[
          { text: 'Approve', data: `REDDIT_POST_APPROVE ${id}` },
          { text: 'Edit...', data: `REDDIT_POST_EDIT ${id}` },
        ]],
      }
    );
  } catch (err) {
    await telegram.sendMessage(`*Edit failed:* ${err.message}`);
  }
}

async function handleRedditPublished(postId) {
  memory.updatePostStatus(postId, 'published');
  await telegram.sendMessage(`*${postId} marked as published.*`);
}

async function handleRedditStatus(cfg) {
  cfg = cfg || config;
  const state = loadState();
  const browserOk = await chrome.isAvailable();
  const tenant = cfg.getTenant();

  await telegram.sendMessage(
    `*Reddit Agent Status (${tenant.company_name})*\n` +
    `Chrome CDP: ${browserOk ? 'connected' : 'not connected'}\n` +
    `Tier 1 last scan: ${state.last_tier1_scan ? new Date(state.last_tier1_scan).toLocaleString('en-GB') : 'never'}\n` +
    `Tier 2 last scan: ${state.last_tier2_scan ? new Date(state.last_tier2_scan).toLocaleString('en-GB') : 'never'}\n` +
    `Pending comments: ${state.pending_comments?.length || 0}\n` +
    `Pending posts: ${state.pending_posts?.length || 0}`
  );
}

// --- Command dispatcher ---
async function handleCommand(text, cfg) {
  cfg = cfg || config;
  const parts = text.trim().split(/\s+/);
  const cmd = parts[0].toUpperCase();
  const id  = parts[1] || '';

  if (cmd === 'SCAN_REDDIT')       { await scanSubreddits(1, cfg); await scanSubreddits(2, cfg); return true; }
  if (cmd === 'SCAN_REDDIT_TIER1') { await scanSubreddits(1, cfg);  return true; }
  if (cmd === 'SCAN_REDDIT_TIER2') { await scanSubreddits(2, cfg);  return true; }
  if (cmd === 'REDDIT_IDEAS')      { await generatePostIdeas(cfg);  return true; }
  if (cmd === 'REDDIT_STATUS')     { await handleRedditStatus(cfg); return true; }

  if (cmd === 'REDDIT_ENGAGE' && id)    { await handleRedditEngage(id);                                return true; }
  if (cmd === 'REDDIT_REDRAFT' && id)   { await handleRedditRedraft(id, cfg);                          return true; }
  if (cmd === 'REDDIT_SKIP' && id)      { await handleRedditSkip(id);                                  return true; }
  if (cmd === 'REDDIT_OUTCOME' && id)   { await handleRedditOutcome(id, parts.slice(2).join(' '));      return true; }
  if (cmd === 'REDDIT_LEARN' && id)     { await handleRedditLearn(id, parts.slice(2).join(' '));        return true; }
  if (cmd === 'REDDIT_POST_APPROVE' && id) { await handleRedditPostApprove(id);                        return true; }
  if (cmd === 'REDDIT_POST_EDIT' && id)    { await handleRedditPostEdit(id, parts.slice(2).join(' '), cfg); return true; }
  if (cmd === 'REDDIT_PUBLISHED' && id)    { await handleRedditPublished(id);                          return true; }

  return false;
}

module.exports = {
  scanSubreddits,
  generatePostIdeas,
  handleCommand,
  handleRedditEngage,
  handleRedditRedraft,
  handleRedditSkip,
  handleRedditOutcome,
  handleRedditLearn,
  handleRedditPostApprove,
  handleRedditPostEdit,
  handleRedditPublished,
  handleRedditStatus,
};
