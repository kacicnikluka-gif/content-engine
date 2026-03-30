# Config-Driven White-Label Content Engine
# CLAUDE.md — Read this first. Always.

---

## What This Project Is

A **white-label**, config-driven multi-agent content engine that any business can use by editing a single `tenant.json` file and markdown context files. Three agent modules (content engine, news scanner, community agent) share a SQLite memory layer and deliver everything via Telegram for human approval before anything goes live.

**No agent ever posts automatically. Everything goes through Telegram approval.**

The entire system is configurable from a web dashboard at `http://localhost:3737`.

---

## How to Set Up for a New Business

1. Edit `tenant.json` — company name, voice, outlets, schedules, news sources, subreddits
2. Edit `context/*.md` files — platform description, brand voice, ICP, founder voice
3. Set environment variables in `.env` — Telegram bot token, chat ID
4. Run `node start.js` or `docker compose up -d`
5. Open `http://localhost:3737` to manage everything from the dashboard

---

## Architecture

### Core Modules (in `core/`)

| Module | Purpose |
|---|---|
| `config.js` | Loads tenant.json, provides getters, supports hot-reload |
| `engine.js` | Content pipeline: news → rank → draft → brand check → Telegram |
| `scanner.js` | News scanner: RSS → score → draft LinkedIn comments |
| `community.js` | Reddit/community monitoring → draft comments → Telegram |
| `memory.js` | Shared SQLite layer (posts, engagements, learnings, topics) |
| `specialist-templates.js` | Parameterized AI prompts with {{placeholders}} |
| `context-loader.js` | Reads context/*.md files fresh on every run |
| `scheduler.js` | Declarative cron wiring from config |
| `telegram.js` | Telegram bot for approval flow |
| `discord.js` | Discord webhook integration |
| `claude-cli.js` | Claude CLI wrapper (no API key needed) |
| `browser-chrome.js` | Playwright CDP for Reddit scraping |

### Dashboard (in `dashboard/`)

| File | Purpose |
|---|---|
| `server.js` | HTTP server with full CRUD APIs |
| `public/index.html` | Dashboard UI (tabs: Overview, Outlets, Context, Voice, Sources, Community, Topics, Schedule, Logs) |

### Config Files

| File | Purpose |
|---|---|
| `tenant.json` | **Master config** — all business-specific settings |
| `context/*.md` | Brand/strategy context files (editable from dashboard) |
| `.env` | Secrets only (Telegram token, Discord token) |

---

## File Structure

```
/
├── tenant.json                  ← master config (edit this for any business)
├── start.js                     ← main entry point
├── core/
│   ├── config.js                ← loads/validates/writes tenant.json
│   ├── engine.js                ← content pipeline (6 outlet types)
│   ├── scanner.js               ← news scanner agent
│   ├── community.js             ← Reddit/community agent
│   ├── memory.js                ← shared SQLite layer
│   ├── specialist-templates.js  ← parameterized AI prompts
│   ├── context-loader.js        ← reads context/*.md files
│   ├── scheduler.js             ← cron schedule wiring
│   ├── telegram.js              ← Telegram bot
│   ├── discord.js               ← Discord integration
│   ├── claude-cli.js            ← Claude CLI wrapper
│   └── browser-chrome.js        ← Playwright CDP
├── dashboard/
│   ├── server.js                ← HTTP server + CRUD APIs
│   └── public/index.html        ← dashboard UI
├── context/                     ← markdown context files
├── state/                       ← per-agent state (JSON)
├── memory/                      ← SQLite database
├── approved_posts/              ← approved content files
├── package.json
├── Dockerfile
├── docker-compose.yml
└── .env                         ← secrets (never commit)
```

---

## Key Design Decisions

1. **Everything in tenant.json** — no hardcoded business values in code
2. **Context files on disk** — editable from dashboard, read fresh every run
3. **Specialist prompts are templates** — `{{company_name}}`, `{{banned_words}}` filled at runtime
4. **Telegram approval gate is mandatory** — no auto-posting ever
5. **Dashboard writes to tenant.json** — atomic write (temp + rename)
6. **node-fetch v2 (CommonJS)** — keep `require()` syntax throughout
7. **sql.js for SQLite** — pure JS, cross-platform
8. **One tenant per process** — multi-tenant via multiple deployments
9. **Schedules reload on config change** — `scheduler.rewire()` after dashboard saves

---

## Specialist Agent Routing

When working on this project, auto-route to these agents based on context:

| Task | Agents to use |
|---|---|
| Dashboard UI changes | `Frontend Developer` + `UI Designer` |
| API/backend changes | `Backend Architect` |
| Content quality issues | `Content Creator` + `Brand Guardian` |
| SEO strategy | `SEO Specialist` + `Content Creator` |
| Reddit engagement | `Reddit Community Builder` |
| Performance/scaling | `Database Optimizer` + `SRE` |
| Deployment/Docker | `DevOps Automator` |
| Code review | `Code Reviewer` |
| Growth strategy | `Growth Hacker` + `Social Media Strategist` |
| Analytics/reporting | `Analytics Reporter` |

### 14 Built-in Specialist Personas (in specialist-templates.js)

These are parameterized AI prompts injected into every content generation call. All use `{{placeholder}}` tokens filled from tenant.json at runtime:

`content_creator` · `founder_post_writer` · `blog_writer` · `newsletter_writer` · `brand_guardian` · `trend_researcher` · `community_builder` · `growth_hacker` · `linkedin_comment_creator` · `analytics_reporter` · `feedback_synthesizer` · `workflow_optimizer` · `secondary_brand_creator` · `secondary_brand_guardian`

Override any persona's behavior via `tenant.json > specialist_overrides` without touching code.

---

## Common Tasks

### Change company info
Edit `tenant.json > tenant` section or use Dashboard > Voice & Brand tab.

### Add a new outlet
Dashboard > Outlets > Add Outlet. Or add to `tenant.json > outlets` array.

### Change schedule
Edit the `cron` field in the outlet config. Takes effect on next process restart or scheduler rewire.

### Add a news source
Dashboard > News Sources > Add Source. Or add to `tenant.json > news_sources` array.

### Edit brand voice
Dashboard > Voice & Brand tab. Or edit `context/brand.md` directly.

### Add a subreddit
Dashboard > Community > Add Subreddit. Or add to the appropriate tier in `tenant.json > community_channels.reddit.tiers`.

### Debug a failed run
- Check logs: Dashboard > Logs tab
- Check state: `cat state/content_engine_state.json`
- Check DB: `npm run db:stats`

---

## Environment Variables

```env
# Required
TELEGRAM_BOT_TOKEN=...
TELEGRAM_CHAT_ID=...

# Optional
DISCORD_WEBHOOK_URL=...
DISCORD_CHANNEL_ID=...
DISCORD_BOT_TOKEN=...
CHROME_CDP_URL=http://localhost:9222
NEWS_KEYWORDS=custom,search,terms
```

---

## Telegram Commands

All outlets have a `{PREFIX}_RUN` command (e.g., `CL_RUN` for COMPANY_LINKEDIN, `FL_RUN` for FOUNDER_LINKEDIN). Commands are auto-generated from outlet id_prefix in tenant.json.

| Command | Effect |
|---|---|
| `HELP` | Show all commands |
| `{OUTLET}_RUN` | Trigger outlet manually |
| `APPROVE {id}` | Approve draft |
| `REJECT {id} reason` | Reject with reason |
| `REGEN {id}` | Regenerate different angle |
| `EDIT {id} notes` | Rewrite with guidance |
| `PUBLISHED {id}` | Mark as posted |
| `LEARN {id} text` | Attach a learning |
| `SCAN_NOW` | Run news scanner |
| `SCAN_REDDIT` | Run full Reddit scan |
| `REDDIT_IDEAS` | Generate original post ideas |
| `WEEKLY_REPORT` | Performance summary |
| `DIAGNOSE` | Pipeline health check |
| `CALENDAR_STATUS` | All schedules overview |
