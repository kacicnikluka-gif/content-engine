// core/discord.js — Generalized Discord integration for config-driven white-label engine
// Posts content drafts to a Discord channel and opens discussion threads.
//
// Required env vars:
//   DISCORD_WEBHOOK_URL   — webhook URL from Server Settings > Integrations > Webhooks
//   DISCORD_CHANNEL_ID    — channel ID (right-click channel > Copy Channel ID) for thread creation
//   DISCORD_BOT_TOKEN     — bot token (only needed for thread creation; webhook-only works without it)

const fetch = require('node-fetch');

const WEBHOOK_URL  = process.env.DISCORD_WEBHOOK_URL;
const CHANNEL_ID   = process.env.DISCORD_CHANNEL_ID;
const BOT_TOKEN    = process.env.DISCORD_BOT_TOKEN;

// Default color palette for outlets without explicit colors
const DEFAULT_PALETTE = [
  0x00D4AA, 0x3B82F6, 0xF0A030, 0x8B5CF6, 0xEF4444,
  0x22C55E, 0x06B6D4, 0xEC4899, 0xF59E0B, 0x6366F1,
];

// Platform -> emoji mapping
const PLATFORM_EMOJI = {
  linkedin:   '\uD83D\uDCBC',   // briefcase
  blog:       '\uD83D\uDCDD',   // memo
  newsletter: '\uD83D\uDCE7',   // email
  reddit:     '\uD83E\uDD16',   // robot
  twitter:    '\uD83D\uDC26',   // bird
  instagram:  '\uD83D\uDCF7',   // camera
  facebook:   '\uD83D\uDC4D',   // thumbs up
};

const DEFAULT_EMOJI = '\uD83D\uDCE2'; // loudspeaker

/**
 * Generate a deterministic color from an outlet ID string.
 * Uses a simple hash to pick from the default palette.
 */
function colorFromId(id) {
  let hash = 0;
  for (let i = 0; i < id.length; i++) {
    hash = ((hash << 5) - hash + id.charCodeAt(i)) | 0;
  }
  return DEFAULT_PALETTE[Math.abs(hash) % DEFAULT_PALETTE.length];
}

/**
 * Derive display metadata from an outlet config object.
 * Returns { color, emoji, label }.
 */
function getOutletMeta(outlet) {
  const color = outlet.color || colorFromId(outlet.id || outlet.name || 'default');
  const emoji = outlet.emoji || PLATFORM_EMOJI[outlet.platform] || DEFAULT_EMOJI;
  const label = outlet.name || outlet.id || 'Unknown Outlet';
  return { color, emoji, label };
}

function isEnabled() {
  return !!WEBHOOK_URL;
}

// POST to the webhook. Pass wait=true to get the message back (needed for thread creation).
async function postWebhook(payload, wait = false) {
  const url = WEBHOOK_URL + (wait ? '?wait=true' : '');
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Discord webhook error ${res.status}: ${text.substring(0, 200)}`);
  }
  return wait ? res.json() : null;
}

// Create a public thread on a message in a text channel (requires BOT_TOKEN + CHANNEL_ID).
async function createThread(messageId, name) {
  if (!BOT_TOKEN || !CHANNEL_ID) return null;
  const res = await fetch(`https://discord.com/api/v10/channels/${CHANNEL_ID}/messages/${messageId}/threads`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bot ${BOT_TOKEN}`,
    },
    body: JSON.stringify({ name: name.substring(0, 100) }),
  });
  if (!res.ok) {
    const text = await res.text();
    console.warn(`[Discord] Thread creation failed ${res.status}: ${text.substring(0, 200)}`);
    return null;
  }
  return res.json();
}

/**
 * Post a newly generated content draft to Discord and open a discussion thread.
 * Called right after the Telegram draft message is sent.
 *
 * @param {string}  postId    DB post ID (e.g. "ST-00021")
 * @param {object}  content   The raw content object returned by Claude
 * @param {object}  outlet    Outlet config object (must have .id, .name, .platform, .format)
 * @param {string}  topAngle  The Trend Researcher's top angle string
 */
async function postDraftForDiscussion(postId, content, outlet, topAngle) {
  if (!WEBHOOK_URL) return;

  const meta = getOutletMeta(outlet);

  // Derive headline + body preview based on format
  let headline, preview, formatLabel;
  if (outlet.format === 'blog_article') {
    headline    = content.seo_title || '(no title)';
    preview     = content.meta_description || content.intro?.substring(0, 300) || '';
    formatLabel = 'Blog Article';
  } else if (outlet.format === 'newsletter') {
    headline    = content.subject_line || '(no subject)';
    preview     = content.preview_text || content.opening?.substring(0, 300) || '';
    formatLabel = 'Newsletter';
  } else {
    headline    = content.headline || content.body?.split('\n')[0] || '(no headline)';
    preview     = (content.body || '').substring(0, 400);
    formatLabel = 'LinkedIn Post';
  }

  const angle = topAngle || content.angle || '\u2014';

  const embed = {
    color:       meta.color,
    title:       headline.substring(0, 256),
    description: preview.substring(0, 500) + (preview.length > 500 ? '\u2026' : ''),
    fields: [
      { name: '\uD83D\uDCE1 Outlet',       value: `${meta.emoji} ${meta.label} \u00B7 ${formatLabel}`, inline: false },
      { name: '\uD83C\uDFAF Angle',        value: angle.substring(0, 300),                             inline: false },
    ],
    footer: { text: `Draft ${postId} \u00B7 ${new Date().toLocaleDateString('en-GB', { day:'2-digit', month:'short', year:'numeric' })}` },
    timestamp: new Date().toISOString(),
  };

  if (content.news_source) {
    embed.fields.push({ name: '\uD83D\uDCF0 Source', value: content.news_source, inline: true });
  }
  if (content.hashtags) {
    embed.fields.push({ name: '#\uFE0F\u20E3 Hashtags', value: content.hashtags.substring(0, 100), inline: true });
  }

  const introLine = outlet.format === 'linkedin_post' || !outlet.format
    ? `${meta.emoji} **New post draft is ready.** What's your take on this angle?`
    : `${meta.emoji} **New ${formatLabel.toLowerCase()} draft is ready.** Thoughts on this topic?`;

  // Needs wait=true to get the message ID for thread creation
  const needThread = !!(BOT_TOKEN && CHANNEL_ID);

  let msg;
  try {
    msg = await postWebhook({ content: introLine, embeds: [embed] }, needThread);
  } catch (err) {
    console.warn(`[Discord] Failed to post draft: ${err.message}`);
    return;
  }

  // Open a discussion thread on the message
  if (msg && needThread) {
    const threadName = `Discuss: ${headline.substring(0, 88)}`;
    const thread = await createThread(msg.id, threadName);
    if (thread) {
      // Seed the thread with a discussion prompt
      const prompt = buildDiscussionPrompt(outlet.format, angle, content);
      await fetch(`https://discord.com/api/v10/channels/${thread.id}/messages`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bot ${BOT_TOKEN}`,
        },
        body: JSON.stringify({ content: prompt }),
      }).catch(() => {});
    }
  }

  console.log(`[Discord] Draft ${postId} posted${needThread ? ' with discussion thread' : ''}`);
}

// Build a discussion-starting message tailored to the content format
function buildDiscussionPrompt(format, angle, content) {
  const lines = [
    `**Let's discuss this before it goes live.**\n`,
    `**The angle:** ${angle.substring(0, 300)}\n`,
  ];

  if (format === 'blog_article') {
    lines.push(`Does this framing resonate with how you think about this topic?`);
    lines.push(`Any data points, case studies, or perspectives we're missing?`);
  } else if (format === 'newsletter') {
    lines.push(`Is this the right thing to be covering in the newsletter this week?`);
    lines.push(`What's happening in your business right now that connects to this?`);
  } else {
    // LinkedIn post
    lines.push(`Would you stop scrolling at this hook?`);
    lines.push(`Is there a stronger angle we should lead with instead?`);
    lines.push(`\n*React with \u2705 if you'd approve this, or drop your feedback below.*`);
  }

  return lines.join('\n');
}

/**
 * Post a plain text update to Discord (e.g. weekly report, scan summary).
 * @param {string} text
 */
async function postUpdate(text) {
  if (!WEBHOOK_URL) return;
  try {
    await postWebhook({ content: text.substring(0, 2000) });
  } catch (err) {
    console.warn(`[Discord] postUpdate failed: ${err.message}`);
  }
}

module.exports = { isEnabled, postDraftForDiscussion, postUpdate, buildDiscussionPrompt, getOutletMeta };
