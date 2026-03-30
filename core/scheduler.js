// core/scheduler.js — Declarative schedule wiring from tenant.json
// Reads all cron expressions from config and wires them to agent functions

const cron = require('node-cron');
const config = require('./config');

let _jobs = [];

function clearAll() {
  _jobs.forEach(job => {
    try { job.task.stop(); } catch {}
  });
  _jobs = [];
}

function wireSchedules({ runOutlet, runScanner, scanSubreddits, generatePostIdeas }) {
  clearAll();
  const cfg = config.raw();
  const tz = cfg.tenant.timezone || 'UTC';

  console.log(`[Scheduler] Wiring schedules (timezone: ${tz})...`);

  // Wire content outlets
  const outlets = config.getActiveOutlets();
  for (const outlet of outlets) {
    if (!outlet.cron) continue;
    const task = cron.schedule(outlet.cron, () => {
      console.log(`[Scheduler] Triggering outlet: ${outlet.name}`);
      runOutlet(outlet.id).catch(err => console.error(`[Scheduler] ${outlet.name} error:`, err.message));
    }, { timezone: tz });
    _jobs.push({ id: `outlet:${outlet.id}`, label: outlet.name, cron: outlet.cron, task });
    console.log(`[Scheduler]   ${outlet.name}: ${outlet.cron} (${outlet.cron_label || ''})`);
  }

  // Wire scanner
  const scanner = config.getCommunity().scanner;
  if (scanner && scanner.enabled && scanner.schedule) {
    const task = cron.schedule(scanner.schedule, () => {
      console.log('[Scheduler] Triggering news scanner');
      runScanner().catch(err => console.error('[Scheduler] Scanner error:', err.message));
    }, { timezone: tz });
    _jobs.push({ id: 'scanner', label: 'News Scanner', cron: scanner.schedule, task });
    console.log(`[Scheduler]   Scanner: ${scanner.schedule} (${scanner.schedule_label || ''})`);
  }

  // Wire Reddit/community tiers
  const reddit = config.getCommunity().reddit;
  if (reddit && reddit.enabled) {
    const tiers = reddit.tiers || {};

    if (tiers.tier1 && tiers.tier1.schedule) {
      const task = cron.schedule(tiers.tier1.schedule, () => {
        console.log('[Scheduler] Triggering Reddit Tier 1');
        scanSubreddits(1).catch(err => console.error('[Scheduler] Reddit T1 error:', err.message));
      }, { timezone: tz });
      _jobs.push({ id: 'reddit:tier1', label: 'Reddit Tier 1', cron: tiers.tier1.schedule, task });
      console.log(`[Scheduler]   Reddit Tier 1: ${tiers.tier1.schedule}`);
    }

    if (tiers.tier2 && tiers.tier2.schedule) {
      const task = cron.schedule(tiers.tier2.schedule, () => {
        console.log('[Scheduler] Triggering Reddit Tier 2');
        scanSubreddits(2).catch(err => console.error('[Scheduler] Reddit T2 error:', err.message));
      }, { timezone: tz });
      _jobs.push({ id: 'reddit:tier2', label: 'Reddit Tier 2', cron: tiers.tier2.schedule, task });
      console.log(`[Scheduler]   Reddit Tier 2: ${tiers.tier2.schedule}`);
    }

    if (reddit.ideas_schedule) {
      const task = cron.schedule(reddit.ideas_schedule, () => {
        console.log('[Scheduler] Triggering Reddit post ideas');
        generatePostIdeas().catch(err => console.error('[Scheduler] Ideas error:', err.message));
      }, { timezone: tz });
      _jobs.push({ id: 'reddit:ideas', label: 'Reddit Post Ideas', cron: reddit.ideas_schedule, task });
      console.log(`[Scheduler]   Reddit Ideas: ${reddit.ideas_schedule}`);
    }
  }

  console.log(`[Scheduler] ${_jobs.length} jobs wired.`);
  return _jobs;
}

function rewire(agents) {
  console.log('[Scheduler] Rewiring all schedules...');
  config.reload();
  return wireSchedules(agents);
}

function getJobs() {
  return _jobs.map(j => ({ id: j.id, label: j.label, cron: j.cron }));
}

module.exports = { wireSchedules, rewire, clearAll, getJobs };
