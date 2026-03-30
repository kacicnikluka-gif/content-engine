// start.js — Unified entry point for the Config-Driven Content Engine
// Reads everything from tenant.json — no hardcoded business logic

require('dotenv').config();

// Prepend timestamps to all console output
(function patchConsole() {
  const ts = () => new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
  ['log', 'warn', 'error'].forEach(method => {
    const orig = console[method].bind(console);
    console[method] = (...args) => orig(`[${ts()}]`, ...args);
  });
})();

const fs = require('fs');
const path = require('path');
const config = require('./core/config');
const memory = require('./core/memory');
const telegram = require('./core/telegram');
const scheduler = require('./core/scheduler');
const engine = require('./core/engine');
const scanner = require('./core/scanner');
const community = require('./core/community');
const { callClaude, callClaudeJSON } = require('./core/claude-cli');
const { buildSpecialistPrompt } = require('./core/specialist-templates');

// --- Combined command handler ---
async function handleCommand(rawText) {
  const text = rawText.trim().replace(/^\//, '');

  // Content engine commands (outlets, approve, reject, etc.)
  if (await engine.handleCommand(text)) return true;

  // Scanner commands
  if (await scanner.handleCommand(text)) return true;

  // Community/Reddit commands
  if (await community.handleCommand(text)) return true;

  const parts = text.trim().split(/\s+/);
  const cmd = parts[0].toUpperCase();

  if (cmd === 'WEEKLY_REPORT') { await handleWeeklyReport(); return true; }
  if (cmd === 'DIAGNOSE') { await handleDiagnose(); return true; }
  if (cmd === 'CALENDAR_STATUS') { await handleCalendarStatus(); return true; }

  if (cmd === 'HELP') {
    const tenant = config.getTenant();
    const outlets = config.getActiveOutlets();
    const outletCmds = outlets.map(o => {
      const runCmd = o.id.replace(/_/g, '\\_') + '\\_RUN';
      return `${runCmd} — ${o.name} _(${o.cron_label || o.cron})_`;
    }).join('\n');

    await telegram.sendMessage(
      `*${tenant.name}*\n` +
      `_Config-driven content engine. Every draft lands here for approval._\n\n` +
      `*Generate a Draft:*\n${outletCmds}\n\n` +
      `*Review:*\nAPPROVE {id} · REJECT {id} reason · REGEN {id} · EDIT {id} notes\nPUBLISHED {id} · LEARN {id} text\n\n` +
      `*Scanner:*\nSCAN\\_NOW · SCANNER\\_STATUS · ENGAGE/REDRAFT/SKIP {id}\n\n` +
      `*Community:*\nSCAN\\_REDDIT · REDDIT\\_IDEAS · REDDIT\\_STATUS\nREDDIT\\_ENGAGE/REDRAFT/SKIP {id}\n\n` +
      `*System:*\nWEEKLY\\_REPORT · DIAGNOSE · CALENDAR\\_STATUS · HELP`
    );
    return true;
  }

  await telegram.sendMessage(`Unknown: \`${text.trim().split(/\s+/)[0]}\`\nSend \`HELP\` for all commands.`);
  return true;
}

// --- Weekly report ---
async function handleWeeklyReport() {
  await telegram.sendMessage('_Generating weekly report..._');
  try {
    const recentPosts = memory.getRecentPosts({ limit: 30, statuses: ['approved', 'rejected', 'published'] });
    const recentEngs = memory.getRecentEngagements({ limit: 20 });
    const approvedPosts = recentPosts.filter(p => p.status === 'approved' || p.status === 'published');
    const rejectedPosts = recentPosts.filter(p => p.status === 'rejected');

    const categoryBreakdown = approvedPosts.reduce((acc, p) => {
      const key = p.category || 'unknown';
      acc[key] = (acc[key] || 0) + 1;
      return acc;
    }, {});

    const dataBlock = `POSTS (last 30):\nTotal: ${recentPosts.length} | Approved: ${approvedPosts.length} | Rejected: ${rejectedPosts.length}\nApproval rate: ${recentPosts.length > 0 ? Math.round(approvedPosts.length / recentPosts.length * 100) : 0}%\nApproved by category: ${JSON.stringify(categoryBreakdown)}\nRejection notes: ${rejectedPosts.map(p => p.notes || '(no reason)').join(' | ')}\n\nENGAGEMENTS (last 20):\n${recentEngs.map(e => `${e.id} [${e.status}] ${e.engagement_type} → ${e.outcome_notes || ''}`).join('\n')}`;

    const report = await callClaudeJSON(
      `Generate a weekly content performance report:\n\n${dataBlock}`,
      { systemPrompt: buildSpecialistPrompt('analytics_reporter', config.raw()) }
    );

    await telegram.sendMessage(
      `*Weekly Report*\n\n` +
      `*Approval Rate:* ${report.approval_rate || Math.round(approvedPosts.length / Math.max(recentPosts.length, 1) * 100) + '%'}\n\n` +
      `*By Category:* ${JSON.stringify(categoryBreakdown)}\n\n` +
      `*Rejection Patterns:*\n${report.rejection_patterns || 'Not enough data yet'}\n\n` +
      `*Recommendations:*\n${report.recommendations || 'Keep going'}`
    );
  } catch (err) {
    await telegram.sendMessage(`*Report failed:* ${err.message}`);
  }
}

// --- Diagnose ---
async function handleDiagnose() {
  await telegram.sendMessage('_Running diagnostic..._');
  try {
    const rejectedPosts = memory.getRecentPosts({ limit: 20, statuses: ['rejected'] });
    const allLearnings = memory.getRecentLearnings({ limit: 30 });

    const dataBlock = `REJECTED POSTS (last 20):\n${rejectedPosts.map(p => `- [${p.category || 'n/a'}] "${p.notes || 'no reason'}"`).join('\n')}\n\nLEARNINGS:\n${allLearnings.map(l => `- ${l.learning_text}`).join('\n')}`;

    const diagnosis = await callClaudeJSON(
      `Diagnose this content pipeline:\n\n${dataBlock}`,
      { systemPrompt: buildSpecialistPrompt('workflow_optimizer', config.raw()) }
    );

    await telegram.sendMessage(
      `*Pipeline Diagnosis*\n\n` +
      `*Root Cause:* ${diagnosis.root_cause || 'n/a'}\n` +
      `*Bottleneck:* ${diagnosis.bottleneck || 'n/a'}\n` +
      `*Top Fix:* ${diagnosis.top_fix || 'n/a'}\n` +
      `*Threshold Changes:* ${diagnosis.threshold_changes || 'none needed'}`
    );
  } catch (err) {
    await telegram.sendMessage(`*Diagnose failed:* ${err.message}`);
  }
}

// --- Calendar status ---
async function handleCalendarStatus() {
  const outlets = config.getActiveOutlets();
  const jobs = scheduler.getJobs();
  const lines = ['*Content Calendar*\n'];

  for (const outlet of outlets) {
    lines.push(`*${outlet.name}* — ${outlet.cron_label || outlet.cron}`);
  }

  lines.push('');
  for (const job of jobs) {
    if (!job.id.startsWith('outlet:')) {
      lines.push(`*${job.label}* — ${job.cron}`);
    }
  }

  await telegram.sendMessage(lines.join('\n'));
}

// --- Main startup ---
async function main() {
  const cfg = config.load();
  const tenant = cfg.tenant;

  console.log(`[Start] ${tenant.name} (${tenant.id})`);
  console.log(`[Start] Timezone: ${tenant.timezone}`);

  // Initialize memory
  await memory.init();

  // Ensure directories exist
  for (const dir of ['state', 'memory', 'approved_posts', 'context']) {
    const fullPath = path.join(__dirname, dir);
    if (!fs.existsSync(fullPath)) fs.mkdirSync(fullPath, { recursive: true });
  }

  // Wire cron schedules
  scheduler.wireSchedules({
    runOutlet: (outletId) => engine.runOutlet(outletId),
    runScanner: () => scanner.runScanner(),
    scanSubreddits: (tier) => community.scanSubreddits(tier),
    generatePostIdeas: () => community.generatePostIdeas(),
  });

  // Start Telegram polling
  telegram.startPolling(handleCommand);

  // Start dashboard
  try {
    require('./dashboard/server');
  } catch (err) {
    console.warn('[Start] Dashboard failed to start:', err.message);
  }

  console.log(`[Start] ${tenant.name} is running. Send HELP in Telegram for commands.`);

  // Send startup notification
  const outlets = config.getActiveOutlets();
  await telegram.sendMessage(
    `*${tenant.name} started*\n` +
    `${outlets.length} outlets active · ${config.getNewsSources().length} news sources\n` +
    `Send \`HELP\` for commands.`
  ).catch(() => {});
}

main().catch(err => {
  console.error('[Start] Fatal error:', err);
  process.exit(1);
});
