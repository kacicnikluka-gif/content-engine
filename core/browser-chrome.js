// core/browser-chrome.js — Connect to a running Chrome instance via CDP
// Chrome must be running with --remote-debugging-port=9222

const { chromium } = require('playwright');

const CDP_URL = process.env.CHROME_CDP_URL || 'http://localhost:9222';

let _browser = null;

async function getBrowser() {
  if (_browser) {
    try {
      await _browser.contexts();
      return _browser;
    } catch {
      _browser = null;
    }
  }
  _browser = await chromium.connectOverCDP(CDP_URL, { timeout: 10000 });
  return _browser;
}

async function withPage(fn) {
  const browser = await getBrowser();
  const contexts = browser.contexts();
  const context = contexts.length > 0 ? contexts[0] : await browser.newContext();
  const page = await context.newPage();
  try {
    return await fn(page);
  } finally {
    await page.close().catch(() => {});
  }
}

async function isAvailable() {
  try {
    await getBrowser();
    return true;
  } catch {
    return false;
  }
}

module.exports = { withPage, isAvailable, CDP_URL };
