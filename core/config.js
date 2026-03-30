// core/config.js — Single source of truth for all configuration
// Loads tenant.json, provides getters, supports hot-reload from dashboard

const fs = require('fs');
const path = require('path');

const CONFIG_PATH = path.join(__dirname, '..', 'tenant.json');

let _config = null;
let _lastLoaded = 0;

function load() {
  const raw = fs.readFileSync(CONFIG_PATH, 'utf-8');
  _config = JSON.parse(raw);
  _lastLoaded = Date.now();
  return _config;
}

function reload() {
  return load();
}

function get(dotPath) {
  if (!_config) load();
  return dotPath.split('.').reduce((obj, key) => obj?.[key], _config);
}

function raw() {
  if (!_config) load();
  return _config;
}

// --- Outlet helpers ---
function getOutlets() {
  if (!_config) load();
  return _config.outlets || [];
}

function getActiveOutlets() {
  return getOutlets().filter(o => o.active !== false);
}

function getOutlet(id) {
  return getOutlets().find(o => o.id === id) || null;
}

function getOutletByPrefix(prefix) {
  return getOutlets().find(o => o.id_prefix === prefix) || null;
}

function getOutletByPostId(postId) {
  const prefix = (postId || '').split('-')[0].toUpperCase();
  return getOutletByPrefix(prefix);
}

// --- News sources ---
function getNewsSources() {
  if (!_config) load();
  return _config.news_sources || [];
}

function getNewsConfig() {
  if (!_config) load();
  return _config.news_config || { max_per_source: 3, tier_quotas: { 1: 8, 2: 5, 3: 4 }, news_ratio: 0.65, user_agent: 'ContentEngine-bot/1.0' };
}

// --- Community ---
function getCommunity() {
  if (!_config) load();
  return _config.community_channels || {};
}

// --- Owned topics ---
function getOwnedTopics() {
  if (!_config) load();
  return _config.owned_topics || [];
}

// --- Voice & brand ---
function getVoice() {
  if (!_config) load();
  return _config.voice || {};
}

function getFounder() {
  if (!_config) load();
  return _config.founder || {};
}

function getTenant() {
  if (!_config) load();
  return _config.tenant || {};
}

// --- Specialist overrides ---
function getSpecialistOverrides() {
  if (!_config) load();
  return _config.specialist_overrides || {};
}

// --- Notifications ---
function getNotifications() {
  if (!_config) load();
  return _config.notifications || {};
}

// --- Dashboard ---
function getDashboard() {
  if (!_config) load();
  return _config.dashboard || { port: 3737, host: '127.0.0.1' };
}

// --- Atomic write (temp + rename for safety) ---
function saveConfig(newConfig) {
  const tmpPath = CONFIG_PATH + '.tmp';
  fs.writeFileSync(tmpPath, JSON.stringify(newConfig, null, 2));
  fs.renameSync(tmpPath, CONFIG_PATH);
  _config = newConfig;
  _lastLoaded = Date.now();
}

// --- Partial update: merge a section ---
function updateSection(sectionKey, data) {
  if (!_config) load();
  const updated = { ..._config };
  if (typeof data === 'object' && !Array.isArray(data) && typeof updated[sectionKey] === 'object' && !Array.isArray(updated[sectionKey])) {
    updated[sectionKey] = { ...updated[sectionKey], ...data };
  } else {
    updated[sectionKey] = data;
  }
  saveConfig(updated);
  return updated;
}

module.exports = {
  load, reload, get, raw, saveConfig, updateSection,
  getOutlets, getActiveOutlets, getOutlet, getOutletByPrefix, getOutletByPostId,
  getNewsSources, getNewsConfig,
  getCommunity, getOwnedTopics,
  getVoice, getFounder, getTenant,
  getSpecialistOverrides, getNotifications, getDashboard,
};
