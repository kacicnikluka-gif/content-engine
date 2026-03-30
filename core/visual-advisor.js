// core/visual-advisor.js — Visual content suggestion engine
// Generates photo/video briefs for every post so the human knows exactly
// what visual to create or source before publishing.

const { callClaudeJSON } = require('./claude-cli');
const config = require('./config');

// ---------------------------------------------------------------------------
// VISUAL ADVISOR SYSTEM PROMPT
// ---------------------------------------------------------------------------

const VISUAL_ADVISOR_SYSTEM = `You are a Visual Content Director for social media and digital marketing.

Given a piece of written content (LinkedIn post, blog article, or newsletter), you create a detailed visual content brief — a specific, actionable recommendation for what photo, graphic, or video should accompany the post.

You understand platform-specific visual best practices and what stops the scroll.

## Your Output

For EVERY piece of content, recommend ONE primary visual and ONE alternative option.

### For LinkedIn Posts:
- Prefer: authentic photos over stock, data visualizations over generic graphics, behind-the-scenes over polished
- Best performers: carousel documents, native video (< 90s), custom charts/infographics, candid founder photos
- Avoid: generic stock photos, motivational quote graphics, oversized logos

### For Blog Articles:
- Hero image + inline visuals for each major section
- Prefer: custom diagrams, process flowcharts, comparison tables as images, data charts
- Include alt-text suggestions for SEO
- Suggest Open Graph image specifications

### For Newsletters:
- Header image that matches the subject line hook
- Inline visual for "The Number" section if applicable
- Keep it lightweight — newsletters should load fast

### For Reddit/Community Posts:
- Usually NO image needed — Reddit is text-first
- Exception: data visualizations, screenshots of tools, comparison charts add credibility
- Never use branded or polished graphics — they scream "corporate"

## Brief Structure

For each visual recommendation, include:

1. **Type**: photo / illustration / infographic / chart / video / carousel / screenshot / meme / none
2. **Subject**: What exactly should be in the visual (be specific — "a container ship at port with stacked containers, shot from dock level" not "a shipping image")
3. **Style**: Aesthetic direction (candid/editorial/minimal/data-viz/hand-drawn/cinematic)
4. **Text overlay**: Any text that should appear on the image (headline, stat, quote) — or "none"
5. **Dimensions**: Platform-optimal size (1200x627 for LinkedIn, 1200x630 for OG, etc.)
6. **Creation method**: How to make it
   - "Take a photo of..." (DIY with phone)
   - "Use Canva/Figma template with..." (design tool)
   - "Generate with AI image tool: [detailed prompt]" (Midjourney/DALL-E/Flux)
   - "Screen-record..." (video)
   - "Create data chart showing..." (chart tool)
   - "Source from Unsplash/Pexels: search '[keywords]'" (stock)
7. **AI Image Prompt**: If recommending AI generation, provide a complete, copy-paste-ready prompt optimized for Midjourney/DALL-E/Flux. Include style modifiers, lighting, composition, and negative prompts.
8. **Why this visual**: One sentence on why this specific visual will perform with the target audience

Return JSON:
{
  "primary": {
    "type": "photo|illustration|infographic|chart|video|carousel|screenshot|meme|none",
    "subject": "detailed description of what should be in the visual",
    "style": "aesthetic direction",
    "text_overlay": "text to put on image or 'none'",
    "dimensions": "WxH and platform",
    "creation_method": "how to create it",
    "ai_image_prompt": "full prompt if AI-generated, null otherwise",
    "stock_search": "search terms if sourcing stock, null otherwise",
    "why": "why this visual works"
  },
  "alternative": {
    "type": "...",
    "subject": "...",
    "style": "...",
    "text_overlay": "...",
    "dimensions": "...",
    "creation_method": "...",
    "ai_image_prompt": "...",
    "stock_search": "...",
    "why": "..."
  },
  "video_idea": {
    "worth_it": true/false,
    "concept": "brief video concept if worth making (15-60s)",
    "format": "talking head|screen recording|b-roll montage|animation|timelapse|none",
    "script_outline": "2-3 bullet points of what to say/show",
    "duration": "suggested length in seconds"
  },
  "carousel_idea": {
    "worth_it": true/false,
    "slide_count": N,
    "slides": ["slide 1 content", "slide 2 content", "..."],
    "style": "data-driven|storytelling|how-to|comparison"
  }
}`;

// ---------------------------------------------------------------------------
// PUBLIC API
// ---------------------------------------------------------------------------

/**
 * Generate visual content suggestions for a piece of content.
 *
 * @param {object} content - The generated content object (from engine.js)
 * @param {object} outlet - The outlet config object
 * @param {string} topAngle - The trend researcher's top angle
 * @returns {Promise<object>} Visual brief object
 */
async function suggestVisuals(content, outlet, topAngle) {
  const cfg = config.raw();
  const visualConfig = cfg.visual_advisor || {};

  if (visualConfig.enabled === false) {
    return null;
  }

  const tenant = cfg.tenant || {};
  const companyName = tenant.company_name || 'the company';

  // Build content summary based on format
  let contentSummary;
  if (outlet.format === 'blog_article') {
    const sectionTitles = (content.sections || []).map(s => s.heading).join(', ');
    contentSummary = `BLOG ARTICLE for ${outlet.name}
Title: ${content.seo_title || '(untitled)'}
Target keyword: ${content.target_keyword || 'n/a'}
Intro: ${(content.intro || '').substring(0, 300)}
Sections: ${sectionTitles}
CTA: ${content.cta || 'n/a'}`;

  } else if (outlet.format === 'newsletter') {
    const intelHeadlines = (content.intel_items || []).map(i => i.headline).join('; ');
    contentSummary = `NEWSLETTER for ${outlet.name}
Subject: ${content.subject_line || '(no subject)'}
Opening: ${(content.opening || '').substring(0, 300)}
Intel items: ${intelHeadlines}
The Number: ${content.the_number ? content.the_number.stat : 'n/a'}
Building update: ${(content.building_update || '').substring(0, 200)}`;

  } else {
    // linkedin_post / default
    contentSummary = `LINKEDIN POST for ${outlet.name}
Headline: ${content.headline || '(no headline)'}
Body: ${(content.body || '').substring(0, 500)}
Hashtags: ${content.hashtags || 'n/a'}
Angle: ${content.angle || topAngle || 'n/a'}
Sentiment: ${content.sentiment || 'neutral'}`;
  }

  // Add industry context
  const industryContext = `Company: ${companyName}
Industry: ${tenant.industry || 'general'}
Target audience: ${tenant.description || 'professionals'}`;

  // Add brand style if configured
  let brandStyle = '';
  if (visualConfig.brand_colors) {
    brandStyle += `\nBrand colors: ${visualConfig.brand_colors.join(', ')}`;
  }
  if (visualConfig.visual_style) {
    brandStyle += `\nPreferred visual style: ${visualConfig.visual_style}`;
  }
  if (visualConfig.avoid_visuals) {
    brandStyle += `\nAVOID: ${visualConfig.avoid_visuals.join(', ')}`;
  }

  try {
    const result = await callClaudeJSON(
      `Create a visual content brief for this post:\n\n${contentSummary}\n\n${industryContext}${brandStyle}`,
      {
        systemPrompt: VISUAL_ADVISOR_SYSTEM,
        timeout: 60_000,
      }
    );
    return result;
  } catch (err) {
    console.warn(`[Visual Advisor] Failed: ${err.message}`);
    return null;
  }
}

/**
 * Format visual suggestions for Telegram display.
 *
 * @param {object} visual - The visual brief object from suggestVisuals
 * @returns {string} Formatted Telegram message block
 */
function formatVisualForTelegram(visual) {
  if (!visual) return '';

  const lines = ['\n*Visual Content Suggestion:*'];

  // Primary visual
  const p = visual.primary;
  if (p) {
    const typeEmoji = {
      photo: 'camera', illustration: 'art', infographic: 'chart_with_upwards_trend',
      chart: 'bar_chart', video: 'video_camera', carousel: 'card_file_box',
      screenshot: 'computer', meme: 'grin', none: 'x',
    };
    lines.push(`*Primary:* ${p.type || 'photo'} — ${(p.subject || '').substring(0, 150)}`);
    lines.push(`_Style:_ ${p.style || 'n/a'} · _Size:_ ${p.dimensions || 'platform default'}`);

    if (p.creation_method) {
      lines.push(`_How:_ ${p.creation_method.substring(0, 200)}`);
    }
    if (p.text_overlay && p.text_overlay !== 'none') {
      lines.push(`_Text overlay:_ "${p.text_overlay.substring(0, 100)}"`);
    }
    if (p.ai_image_prompt) {
      lines.push(`_AI prompt:_ \`${p.ai_image_prompt.substring(0, 300)}\``);
    }
    if (p.stock_search) {
      lines.push(`_Stock search:_ "${p.stock_search}"`);
    }
  }

  // Alternative (compact)
  const a = visual.alternative;
  if (a) {
    lines.push(`\n*Alt:* ${a.type || 'photo'} — ${(a.subject || '').substring(0, 120)}`);
    if (a.creation_method) {
      lines.push(`_How:_ ${a.creation_method.substring(0, 150)}`);
    }
  }

  // Video idea (if worth it)
  const v = visual.video_idea;
  if (v && v.worth_it) {
    lines.push(`\n*Video idea:* ${v.format || 'video'} (${v.duration || '30'}s)`);
    lines.push(`${(v.concept || '').substring(0, 200)}`);
    if (v.script_outline) {
      const bullets = Array.isArray(v.script_outline) ? v.script_outline : [v.script_outline];
      bullets.slice(0, 3).forEach(b => lines.push(`  - ${b}`));
    }
  }

  // Carousel idea (if worth it)
  const c = visual.carousel_idea;
  if (c && c.worth_it) {
    lines.push(`\n*Carousel idea:* ${c.slide_count || '?'} slides (${c.style || 'general'})`);
    if (c.slides && Array.isArray(c.slides)) {
      c.slides.slice(0, 6).forEach((s, i) => lines.push(`  ${i + 1}. ${(s || '').substring(0, 80)}`));
    }
  }

  return lines.join('\n');
}

module.exports = {
  suggestVisuals,
  formatVisualForTelegram,
  VISUAL_ADVISOR_SYSTEM,
};
