// core/claude-cli.js — Shared Claude CLI wrapper
// Uses the locally installed `claude` CLI so no API key is needed.

const { exec } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');

const DEFAULT_TIMEOUT = 120_000;
const MAX_RETRIES = 2;
const RETRY_DELAY = 3000;

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function execAsync(cmd, opts) {
  return new Promise((resolve, reject) => {
    const child = exec(cmd, opts, (err, stdout, stderr) => {
      if (err) { err.stderr = stderr; reject(err); }
      else resolve(stdout);
    });
    if (opts.timeout) {
      setTimeout(() => { try { child.kill(); } catch {} }, opts.timeout);
    }
  });
}

async function callClaude(prompt, opts = {}) {
  const timeout = opts.timeout || DEFAULT_TIMEOUT;

  let fullPrompt = '';
  if (opts.systemPrompt) {
    fullPrompt += `<system>\n${opts.systemPrompt}\n</system>\n\n`;
  }
  fullPrompt += prompt;

  const tmpFile = path.join(os.tmpdir(), `claude-prompt-${Date.now()}-${Math.random().toString(36).slice(2)}.txt`);

  let lastError;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      fs.writeFileSync(tmpFile, fullPrompt, 'utf-8');
      const cmd = `claude -p --output-format text < "${tmpFile.replace(/\\/g, '/')}"`;
      const result = await execAsync(cmd, {
        encoding: 'utf-8',
        timeout,
        maxBuffer: 1024 * 1024 * 10,
        shell: true,
        windowsHide: true,
      });
      return result.trim();
    } catch (err) {
      lastError = err;
      console.warn(`[claude-cli] Attempt ${attempt + 1} failed: ${err.message.split('\n')[0]}`);
      if (attempt < MAX_RETRIES) await sleep(RETRY_DELAY);
    } finally {
      try { fs.unlinkSync(tmpFile); } catch {}
    }
  }
  throw new Error(`Claude CLI failed after ${MAX_RETRIES + 1} attempts: ${lastError.message.split('\n')[0]}`);
}

async function callClaudeJSON(prompt, opts = {}) {
  const text = await callClaude(prompt, opts);
  const jsonMatch = text.match(/\{[\s\S]*\}/);
  if (!jsonMatch) {
    throw new Error('No JSON object found in Claude response: ' + text.substring(0, 200));
  }
  return JSON.parse(jsonMatch[0]);
}

async function callClaudeJSONArray(prompt, opts = {}) {
  const text = await callClaude(prompt, opts);
  const jsonMatch = text.match(/\[[\s\S]*\]/);
  if (!jsonMatch) {
    throw new Error('No JSON array found in Claude response: ' + text.substring(0, 200));
  }
  return JSON.parse(jsonMatch[0]);
}

module.exports = { callClaude, callClaudeJSON, callClaudeJSONArray };
