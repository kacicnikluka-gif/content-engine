// core/telegram.js — Shared Telegram bot helper (white-label engine)
const fetch = require('node-fetch');
const fs = require('fs');
const path = require('path');

const OFFSET_FILE = path.join(__dirname, '..', 'state', 'telegram_offset.json');
const FEED_FILE   = path.join(__dirname, '..', 'state', 'bot_feed.json');

function appendFeed(text) {
  try {
    let feed = [];
    try { feed = JSON.parse(fs.readFileSync(FEED_FILE, 'utf-8')); } catch {}
    feed.push({ ts: new Date().toISOString(), text });
    if (feed.length > 200) feed = feed.slice(-200);
    fs.writeFileSync(FEED_FILE, JSON.stringify(feed));
  } catch { /* ignore */ }
}

function loadOffset() {
  try { return JSON.parse(fs.readFileSync(OFFSET_FILE, 'utf-8')).offset || 0; } catch { return 0; }
}

function saveOffset(n) {
  try {
    const dir = path.dirname(OFFSET_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(OFFSET_FILE, JSON.stringify({ offset: n }));
  } catch { /* ignore */ }
}

const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const CHAT_ID = process.env.TELEGRAM_CHAT_ID;
const BASE_URL = `https://api.telegram.org/bot${BOT_TOKEN}`;

// Send a message to the configured chat, splitting if > 4096 chars
// opts.buttons = array of button rows, each row = array of { text, data } for inline keyboard
async function sendMessage(text, opts = {}) {
  const maxLen = 4096;
  const chunks = [];
  let remaining = text;
  while (remaining.length > 0) {
    if (remaining.length <= maxLen) {
      chunks.push(remaining);
      break;
    }
    let splitIdx = remaining.lastIndexOf('\n', maxLen);
    if (splitIdx < maxLen * 0.5) splitIdx = maxLen;
    chunks.push(remaining.substring(0, splitIdx));
    remaining = remaining.substring(splitIdx);
  }

  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i];
    // Only attach buttons to the last chunk
    const isLast = i === chunks.length - 1;
    const body = {
      chat_id: CHAT_ID,
      text: chunk,
      parse_mode: opts.parse_mode || 'Markdown',
      disable_web_page_preview: true,
    };
    if (isLast && opts.buttons) {
      body.reply_markup = {
        inline_keyboard: opts.buttons.map(row =>
          row.map(btn => ({ text: btn.text, callback_data: btn.data }))
        ),
      };
    }
    try {
      const res = await fetch(`${BASE_URL}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await res.json();
      if (!data.ok) {
        if (opts.parse_mode !== 'None') {
          await sendMessage(chunk, { ...opts, parse_mode: 'None' });
        } else {
          console.error('Telegram sendMessage error:', data.description);
        }
      } else {
        appendFeed(chunk);
      }
    } catch (err) {
      console.error('Telegram sendMessage failed:', err.message);
    }
  }
}

// Answer a callback query (required to dismiss the loading spinner on buttons)
async function answerCallback(callbackQueryId) {
  try {
    await fetch(`${BASE_URL}/answerCallbackQuery`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ callback_query_id: callbackQueryId }),
    });
  } catch { /* ignore */ }
}

// Poll for updates from Telegram (long polling)
// Handles both regular messages and inline button callbacks
async function pollUpdates(offset) {
  try {
    const res = await fetch(`${BASE_URL}/getUpdates?offset=${offset}&timeout=30`);
    const data = await res.json();
    if (!data.ok) {
      console.error('Telegram getUpdates error:', data.description);
      return { updates: [], newOffset: offset };
    }
    const updates = (data.result || []).map(u => {
      if (u.message && u.message.chat && String(u.message.chat.id) === String(CHAT_ID)) {
        return { update_id: u.update_id, text: (u.message.text || '').trim() };
      }
      if (u.callback_query && String(u.callback_query.message?.chat?.id) === String(CHAT_ID)) {
        // Acknowledge the button tap immediately
        answerCallback(u.callback_query.id);
        return { update_id: u.update_id, text: (u.callback_query.data || '').trim() };
      }
      return null;
    }).filter(Boolean);
    const newOffset = data.result.length > 0
      ? data.result[data.result.length - 1].update_id + 1
      : offset;
    return { updates, newOffset };
  } catch (err) {
    console.error('Telegram poll error:', err.message);
    return { updates: [], newOffset: offset };
  }
}

// Start a long-polling loop that dispatches commands to the handler
// commandHandler(text) should return true if the command was handled
function startPolling(commandHandler) {
  if (!BOT_TOKEN || !CHAT_ID) {
    console.warn('Telegram not configured (missing BOT_TOKEN or CHAT_ID). Polling disabled.');
    return;
  }

  let offset = loadOffset();

  async function loop() {
    while (true) {
      try {
        const { updates, newOffset } = await pollUpdates(offset);
        for (const update of updates) {
          if (update.text) {
            const handled = await commandHandler(update.text);
            if (!handled) {
              console.log(`[Telegram] Unrecognized command: "${update.text}"`);
            }
          }
          // Advance and persist offset immediately after each update
          offset = update.update_id + 1;
          saveOffset(offset);
        }
        if (updates.length === 0 && newOffset > offset) {
          offset = newOffset;
          saveOffset(offset);
        }
      } catch (err) {
        const msg = (err && err.message) || String(err) || 'unknown error';
        console.error('Polling loop error:', msg);
        await sleep(5000);
      }
    }
  }

  loop().catch(err => console.error('Fatal polling error:', err));
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// Register bot commands with Telegram (shows as autocomplete suggestions in chat)
async function setCommands(commands) {
  const res = await fetch(`${BASE_URL}/setMyCommands`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ commands }),
  });
  const data = await res.json();
  if (!data.ok) throw new Error(data.description);
  console.log(`[Telegram] Registered ${commands.length} slash commands`);
}

module.exports = { sendMessage, pollUpdates, startPolling, setCommands, answerCallback };
