# Config-Driven White-Label Content Engine

A multi-agent content and engagement system that any business can configure through a single JSON file and a web dashboard. Three AI agents (content engine, news scanner, community monitor) work together to generate content, draft comments, and manage engagement — all gated through Telegram approval before anything goes live.

---

## Quick Start

### 1. Prerequisites

- **Node.js 18+** installed
- **Claude CLI** installed globally (`npm install -g @anthropic-ai/claude-code`)
- **Telegram Bot** — create one via [@BotFather](https://t.me/BotFather) and get the token + your chat ID

### 2. Install

```bash
cd "Config-Driven White-Label Engine"
cp .env.example .env
# Edit .env with your Telegram bot token and chat ID
npm install
```

### 3. Configure for Your Business

Edit `tenant.json` — this is the only file you need to change:

```json
{
  "tenant": {
    "company_name": "Your Company",
    "website": "yourcompany.com",
    "industry": "your industry",
    "description": "What your company does in one sentence."
  }
}
```

Then edit the context files in `context/`:
- `platform.md` — what your product/service does
- `brand.md` — voice and tone guidelines
- `icp.md` — who your ideal customer is
- `founder_voice.md` — how the founder communicates
- `competitors.md` — competitive landscape
- `reddit_voice.md` — community engagement style

### 4. Run

```bash
# Direct
node start.js

# Or with Docker
docker compose up -d
```

### 5. Open Dashboard

Navigate to `http://localhost:3737` to manage everything visually.

---

## How It Works

### The Three Agents

| Agent | What it does | Schedule |
|---|---|---|
| **Content Engine** | Scans news RSS feeds, ranks articles by relevance, generates posts/articles/newsletters for each outlet, runs brand compliance check, sends draft to Telegram for approval | Per-outlet cron (configurable) |
| **News Scanner** | Fetches logistics news by keyword, scores articles for LinkedIn commentary potential, drafts short comments for the founder to post | Every 6h (configurable) |
| **Community Agent** | Monitors Reddit subreddits via Chrome CDP, scores posts for engagement potential, drafts helpful comments, generates original post ideas | Tier 1 every 8h, Tier 2 every 12h (configurable) |

### The Approval Flow

```
Agent generates draft
       ↓
Sends to Telegram with buttons
       ↓
You review: APPROVE / REJECT / REGEN / EDIT
       ↓
Approved → saved to approved_posts/ → ready to copy-paste
Rejected → reason stored as learning → improves future drafts
```

**Nothing is ever posted automatically.** Every piece of content requires your explicit approval in Telegram.

### The Memory System

All agents share a SQLite database that tracks:
- **Posts** — every draft generated (status, category, angle, source)
- **Engagements** — every comment drafted (platform, subreddit, type, outcome)
- **Learnings** — notes you attach to posts/comments that influence future output
- **Topics** — what has been covered and how often (prevents repetition)

Before every AI call, the relevant memory context is injected so the AI stays consistent and learns from your feedback over time.

---

## Configuration Reference

### tenant.json Structure

```
tenant.json
├── tenant          # Company basics (name, website, industry, timezone)
├── voice           # Tone, banned words, hashtags, post structure
├── founder         # Founder name, background, comment style
├── outlets[]       # Content channels (LinkedIn, blog, newsletter)
│   ├── id, name, platform, format
│   ├── cron, cron_label         # Schedule
│   ├── context_keys[]           # Which context/*.md files to load
│   ├── specialist_role          # AI persona to use
│   ├── brand_guardian_role      # Compliance checker (optional)
│   ├── goal                     # Short-term goal for this outlet
│   └── active                   # Enable/disable
├── news_sources[]  # RSS feeds by tier (1=priority, 2=broad, 3=macro)
├── news_config     # Tier quotas, max per source, news/owned ratio
├── community_channels
│   ├── reddit      # Subreddits by tier, schedules, pitch rules
│   └── scanner     # Keywords, schedule, max engagements
├── owned_topics[]  # Evergreen content pool
├── specialist_overrides  # Extra rules per AI persona
├── notifications   # Telegram and Discord config
└── dashboard       # Port and host
```

### Outlet Configuration

Each outlet represents a content channel. You can have as many as you want.

| Field | Required | Description |
|---|---|---|
| `id` | Yes | Unique identifier (e.g., `MY_LINKEDIN`) |
| `name` | Yes | Display name |
| `platform` | Yes | `linkedin`, `blog`, or `newsletter` |
| `page` | Yes | Page/brand identifier |
| `format` | Yes | `linkedin_post`, `blog_article`, or `newsletter` |
| `id_prefix` | Yes | 2-letter prefix for post IDs (e.g., `ML`) |
| `context_keys` | Yes | Array of context file keys to load |
| `specialist_role` | Yes | AI persona key (from specialist-templates.js) |
| `brand_guardian_role` | No | Brand compliance checker persona |
| `cron` | Yes | Cron expression for schedule |
| `cron_label` | No | Human-readable schedule label |
| `goal` | No | Short-term goal that steers content direction |
| `active` | Yes | `true` to enable, `false` to disable |

### Outlet Goals

Each outlet can have a **short-term goal** that fine-tunes content direction. Goals are injected into every AI call for that outlet, steering what the AI prioritizes without changing the underlying persona or brand voice.

**Examples:**

```json
{
  "id": "COMPANY_LINKEDIN",
  "goal": "Drive free trial signups. Every post should make our ICP curious about the product. Emphasize the core metric (e.g., '4.2 hours saved per week').",
  ...
}
```

```json
{
  "id": "FOUNDER_LINKEDIN",
  "goal": "Build personal credibility as a thought leader. Focus on building-in-public updates and contrarian industry takes. Target: 1,000 followers by end of Q2.",
  ...
}
```

```json
{
  "id": "COMPANY_BLOG",
  "goal": "SEO authority for 'your core keyword' and 'your product category'. Every article should target a long-tail keyword your ICP searches for.",
  ...
}
```

Goals can be changed at any time from the dashboard (Outlets tab) or by editing `tenant.json`. They take effect on the next content generation run — no restart needed.

**What makes a good goal:**
- Specific and measurable ("Drive signups" not "grow brand")
- Time-bounded when relevant ("by end of Q2")
- Includes concrete guidance ("emphasize X metric", "target Y keyword")
- Says what to prioritize, not how to write

### Context Files

Context files are markdown documents in `context/` that provide business knowledge to the AI. They are read fresh on every run — edit anytime, no restart needed.

| File | Purpose |
|---|---|
| `platform.md` | Product/service description, key metrics, how it works |
| `brand.md` | Voice and tone guidelines, what to say and avoid |
| `icp.md` | Ideal customer profile, pain points, decision criteria |
| `founder_voice.md` | Founder's personal communication style |
| `competitors.md` | Competitive landscape and differentiation |
| `reddit_voice.md` | Community engagement rules |

You can create any additional context files and reference them in outlet `context_keys`.

### News Sources

RSS feeds are organized in three tiers:

| Tier | Purpose | Default Quota |
|---|---|---|
| **Tier 1** | Core industry (highest priority) | 8 articles |
| **Tier 2** | Broader industry | 5 articles |
| **Tier 3** | Macro/general news | 4 articles (guaranteed) |

### Community Channels

**Reddit** uses Chrome CDP to scrape subreddits. Subreddits are organized in tiers:

| Tier | Purpose | Pitch Rule |
|---|---|---|
| **Tier 1** | Build credibility | Never mention your company |
| **Tier 2** | Acquisition | Helpful answer first, company mention only at the end |

**Scanner** monitors Google News RSS by keyword and drafts LinkedIn comments for the founder.

---

## Human Voice System (Anti-AI Detection)

Every piece of content goes through a 3-layer humanization pipeline that ensures posts, articles, and comments read like they were written by a real person — not an AI.

### Layer 1: Voice Rules (Prompt Injection)

A comprehensive set of anti-AI-pattern rules is injected into every specialist prompt. These rules cover:

- **Sentence structure** — Vary length aggressively, use fragments, break grammar rules occasionally
- **Word choice** — Anglo-Saxon over Latin ("use" not "utilize"), cut filler ("very", "really"), ban AI-tell words ("crucial", "delve", "leverage", "foster", "navigate")
- **Rhythm** — No same-word sentence starts, break parallel structure, don't end paragraphs with neat summaries
- **Emotional texture** — Include self-doubt, experiential language, show thinking process
- **Structural anti-patterns** — Never 3 bullet points, no listicle format, no inspirational closings
- **Platform-specific** — No "I'm excited to announce", no emoji bullet points, no "What if I told you"

### Layer 2: Post-Generation Rewrite Pass

After content is generated, a dedicated human voice editor rewrites it:
- Breaks up robotic patterns
- Replaces AI-tell words
- Adds human imperfections (parenthetical asides, mid-thought redirects)
- Makes contractions natural
- Format-aware (LinkedIn = punchy, blog = conversational, comment = casual)

### Layer 3: AI Detection Audit

Every piece of content is scored across 6 categories:
- Vocabulary, Structure, Rhythm, Personality, Openings/Closings, Hedging
- Score 1-10 per category, overall score must hit threshold (default: 7)
- If it fails, the rewrite pass runs again with specific fix suggestions
- Maximum 2 rewrite passes to prevent infinite loops

### Configuration

```json
{
  "humanizer": {
    "enabled": true,
    "pass_threshold": 7,
    "max_rewrites": 2,
    "custom_rules": "Additional rules specific to your voice",
    "writing_samples_context_key": "my_writing_samples"
  }
}
```

| Field | Default | Purpose |
|---|---|---|
| `enabled` | `true` | Turn humanization on/off globally |
| `pass_threshold` | `7` | Minimum AI detection score to pass (1-10) |
| `max_rewrites` | `2` | Maximum rewrite attempts if score is too low |
| `custom_rules` | `""` | Extra rules appended to the voice injection |
| `writing_samples_context_key` | `null` | Context file with real writing samples to match |

### Writing Samples (Advanced)

For best results, create a context file (e.g., `context/my_writing_samples.md`) with 5-10 real posts/articles you've written. Set `writing_samples_context_key` to the filename key. The AI will study your actual writing rhythm, word choice, and personality — then match it.

---

## Telegram Commands

| Command | What it does |
|---|---|
| `HELP` | Show all available commands |
| `{OUTLET}_RUN` | Manually trigger an outlet (e.g., `FORCE_RUN`, `BLOG_RUN`) |
| `APPROVE {id}` | Approve a draft — saves to file, ready to post |
| `REJECT {id} reason` | Reject with reason (stored as learning) |
| `REGEN {id}` | Keep topic, generate different angle |
| `EDIT {id} notes` | Rewrite with your specific guidance |
| `PUBLISHED {id}` | Mark as posted on the platform |
| `LEARN {id} text` | Attach a learning that influences future content |
| `SCAN_NOW` | Run the news scanner immediately |
| `SCANNER_STATUS` | Show scanner stats and pending drafts |
| `ENGAGE {id}` | Approve a scanner comment (copy-ready text) |
| `SCAN_REDDIT` | Run Reddit scan (all tiers) |
| `REDDIT_IDEAS` | Generate original post ideas |
| `REDDIT_STATUS` | Show Reddit agent stats |
| `WEEKLY_REPORT` | AI-generated performance summary |
| `DIAGNOSE` | Pipeline health check |
| `CALENDAR_STATUS` | All outlet schedules at a glance |

---

## Dashboard

The web dashboard at `http://localhost:3737` has 9 tabs:

| Tab | What you can do |
|---|---|
| **Overview** | See engine status, DB stats, recent posts |
| **Outlets** | Add/edit/remove content channels, set goals and schedules |
| **Context** | Edit markdown context files in-browser |
| **Voice & Brand** | Change tone, banned words, hashtags, founder info |
| **News Sources** | Manage RSS feeds by tier |
| **Community** | Configure subreddits, scanner keywords |
| **Topics** | Manage evergreen content topics |
| **Schedule** | Visual calendar of all cron jobs |
| **Logs & Feed** | Live PM2 logs and Telegram message feed |

---

## Deployment

### Docker (recommended)

```bash
cp .env.example .env
# Edit .env with your credentials
docker compose up -d

# Check logs
docker logs content_engine -f
```

The Docker setup mounts `tenant.json` and `context/` as volumes, so you can edit them on the host and changes take effect on the next agent run.

### PM2 (direct on VPS)

```bash
npm install
pm2 start start.js --name content-engine
pm2 save

# Dashboard
open http://localhost:3737
```

### Windows VPS with Chrome (for Reddit)

If you want the Reddit community agent, Chrome must be running with remote debugging:

```batch
"C:\Program Files\Google\Chrome\Application\chrome.exe" ^
  --remote-debugging-port=9222 ^
  --user-data-dir="C:\ChromeSession" ^
  --no-first-run --no-default-browser-check
```

Log into Reddit once in that Chrome window. The agent connects via CDP and reuses the session.

---

## Adapting for Your Business

### Step-by-step

1. **Fork/clone this repo**

2. **Edit `tenant.json`:**
   - Change `tenant.company_name`, `website`, `industry`, `description`
   - Set your `voice` tone, banned words, required hashtags
   - Set your `founder` info
   - Adjust `outlets` — keep what you need, remove what you don't
   - Set a `goal` for each outlet to steer content direction
   - Replace `news_sources` with RSS feeds relevant to your industry
   - Adjust `community_channels` subreddits for your market

3. **Edit context files:**
   - `context/platform.md` — describe your product
   - `context/brand.md` — define your voice
   - `context/icp.md` — describe your target customer
   - Fill in the remaining files

4. **Set up Telegram:**
   - Create a bot via @BotFather
   - Get your chat ID (send a message to @userinfobot)
   - Add to `.env`

5. **Run and iterate:**
   - Start with `node start.js`
   - Review the first few drafts in Telegram
   - Use `LEARN` and `REJECT` with reasons to train the system
   - Adjust goals as your strategy evolves

### Example: SaaS Startup

```json
{
  "tenant": {
    "company_name": "LaunchPad",
    "industry": "B2B SaaS for project management",
    "description": "AI-powered project management for remote teams."
  },
  "voice": {
    "tone": "Conversational, smart, slightly irreverent.",
    "banned_words": ["synergy", "leverage", "ecosystem", "paradigm"],
    "required_hashtags": ["#LaunchPad", "#RemoteWork"]
  },
  "outlets": [
    {
      "id": "LP_LINKEDIN",
      "name": "LaunchPad LinkedIn",
      "platform": "linkedin",
      "format": "linkedin_post",
      "goal": "Drive free trial signups. Highlight time savings (avg 4.2h/week) and the AI sprint planner feature.",
      "cron": "0 9 * * 1,3,5",
      ...
    }
  ],
  "news_sources": [
    { "name": "TechCrunch", "url": "https://techcrunch.com/feed/", "tier": 1, "topics": ["SaaS", "AI", "remote work"] }
  ]
}
```

### Example: E-commerce Brand

```json
{
  "tenant": {
    "company_name": "GreenThread",
    "industry": "Sustainable fashion e-commerce",
    "description": "Marketplace for verified sustainable fashion brands."
  },
  "outlets": [
    {
      "id": "GT_LINKEDIN",
      "goal": "Position as thought leader in sustainable supply chains. Target fashion buyers and sustainability officers.",
      ...
    },
    {
      "id": "GT_BLOG",
      "goal": "SEO authority for 'sustainable fashion wholesale' and 'ethical sourcing'. Target long-tail keywords.",
      ...
    }
  ]
}
```

---

## Specialized AI Agents

This project leverages specialized Claude subagents to produce higher-quality output. When you work on the codebase with Claude Code, the following agents are automatically routed based on context:

### Content & Marketing Agents
| Agent | When it helps |
|---|---|
| **Content Creator** | Writing blog posts, social copy, campaigns |
| **SEO Specialist** | Keyword strategy, search optimization |
| **Social Media Strategist** | Platform-specific content strategy |
| **LinkedIn Content Creator** | LinkedIn-specific post optimization |
| **Reddit Community Builder** | Authentic community engagement |
| **Growth Hacker** | Acquisition experiments, viral loops |

### Engineering Agents
| Agent | When it helps |
|---|---|
| **Backend Architect** | API design, database schema, system design |
| **Frontend Developer** | Dashboard UI, CSS, JavaScript |
| **Code Reviewer** | PR reviews, code quality, refactoring |
| **DevOps Automator** | Docker, CI/CD, deployment |
| **Database Optimizer** | Query performance, indexing, schema design |

### Product & Strategy Agents
| Agent | When it helps |
|---|---|
| **Product Manager** | Feature prioritization, roadmap |
| **UX Researcher** | User feedback analysis, usability |
| **Brand Guardian** | Brand consistency, voice guidelines |
| **Analytics Reporter** | Data analysis, KPIs, dashboards |

### How Agents Work in the Content Pipeline

The content engine uses **specialist templates** (`core/specialist-templates.js`) that define 14 AI personas:

| Specialist Role | Used By | Purpose |
|---|---|---|
| `content_creator` | Company LinkedIn | Write posts that stop scrolling |
| `founder_post_writer` | Founder LinkedIn | Personal voice, building in public |
| `blog_writer` | Blog outlets | Long-form SEO articles |
| `newsletter_writer` | Newsletter | Weekly industry intel |
| `brand_guardian` | All outlets | Compliance check before approval |
| `trend_researcher` | All outlets | Score/rank news articles |
| `community_builder` | Reddit | Helpful comments, no pitch (Tier 1) |
| `growth_hacker` | Reddit | Original post ideas for acquisition |
| `linkedin_comment_creator` | Scanner | Draft LinkedIn commentary |
| `analytics_reporter` | Weekly report | Performance summary |
| `feedback_synthesizer` | Memory layer | Compress learnings into rules |
| `workflow_optimizer` | Diagnose | Pipeline health analysis |
| `secondary_brand_creator` | Secondary brand | Posts for a second brand |
| `secondary_brand_guardian` | Secondary brand | Compliance for second brand |

Each specialist is a **parameterized template** — it uses `{{company_name}}`, `{{banned_words}}`, `{{voice_tone}}`, etc. from your `tenant.json`. No hardcoded business logic. You can also add `specialist_overrides` in config to append extra rules to any role.

---

## Architecture

```
┌─────────────────────────────────────────────────────┐
│                    tenant.json                       │
│  (company, voice, outlets, sources, goals, etc.)     │
└──────────────────────┬──────────────────────────────┘
                       │
        ┌──────────────┼──────────────┐
        ▼              ▼              ▼
   ┌─────────┐   ┌──────────┐   ┌───────────┐
   │ Content  │   │  News    │   │ Community │
   │ Engine   │   │ Scanner  │   │  Agent    │
   └────┬─────┘   └────┬─────┘   └────┬──────┘
        │              │              │
        ▼              ▼              ▼
   ┌──────────────────────────────────────┐
   │         SQLite Memory Layer          │
   │  (posts, engagements, learnings)     │
   └──────────────────┬───────────────────┘
                      │
                      ▼
              ┌───────────────┐
              │   Telegram    │
              │  (approval)   │
              └───────────────┘
                      │
                      ▼
              Human reviews
              APPROVE / REJECT
```

---

## License

MIT
