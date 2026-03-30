// core/context-loader.js — Reads context files fresh on every call (no caching)
const fs = require('fs');
const path = require('path');

const CONTEXT_DIR = path.join(__dirname, '..', 'context');

function loadContext(filename) {
  const filePath = path.join(CONTEXT_DIR, filename);
  try {
    return fs.readFileSync(filePath, 'utf-8');
  } catch (err) {
    console.warn(`Context file not found: ${filename}`);
    return '';
  }
}

// Load context for a specific outlet using its context_keys array
// Keys map to filenames: 'platform' → 'platform.md', 'trevia_group' → 'trevia_group.md'
function loadContextForOutlet(contextKeys) {
  if (!Array.isArray(contextKeys) || contextKeys.length === 0) return {};
  const ctx = {};
  for (const key of contextKeys) {
    ctx[key] = loadContext(`${key}.md`);
  }
  return ctx;
}

// List all context files available
function listContextFiles() {
  try {
    return fs.readdirSync(CONTEXT_DIR)
      .filter(f => f.endsWith('.md'))
      .map(f => ({
        key: f.replace('.md', ''),
        filename: f,
        size: fs.statSync(path.join(CONTEXT_DIR, f)).size,
      }));
  } catch {
    return [];
  }
}

// Write/update a context file
function writeContextFile(key, content) {
  const filename = key.endsWith('.md') ? key : `${key}.md`;
  const filePath = path.join(CONTEXT_DIR, filename);
  fs.writeFileSync(filePath, content, 'utf-8');
}

// Delete a context file
function deleteContextFile(key) {
  const filename = key.endsWith('.md') ? key : `${key}.md`;
  const filePath = path.join(CONTEXT_DIR, filename);
  if (fs.existsSync(filePath)) {
    fs.unlinkSync(filePath);
    return true;
  }
  return false;
}

module.exports = { loadContext, loadContextForOutlet, listContextFiles, writeContextFile, deleteContextFile };
