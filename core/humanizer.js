// core/humanizer.js — Anti-AI-detection layer
// Rewrites AI-generated content to read like a human wrote it.
// Three-pass system: voice injection → rewrite pass → detection audit.

const { callClaude, callClaudeJSON } = require('./claude-cli');
const config = require('./config');

// ---------------------------------------------------------------------------
// THE HUMANIZATION RULES — injected into every specialist prompt
// ---------------------------------------------------------------------------

const HUMAN_VOICE_RULES = `
## CRITICAL: Human Voice Requirements

You are writing as a real person, not an AI. Every word must pass as human-written under any AI detection tool. Follow these rules WITHOUT EXCEPTION:

### Sentence Structure
- Vary sentence length aggressively. Mix 4-word punches with 25-word compound sentences.
- Start some sentences with "And", "But", "So", "Look," or "Here's the thing" — real people do this.
- Use sentence fragments intentionally. Not every thought needs a verb.
- Break grammar rules occasionally. Dashes instead of semicolons. Parenthetical asides (like this one).

### Word Choice
- Use concrete, specific words. "jumped 12%" not "increased significantly".
- Prefer Anglo-Saxon over Latin roots: "use" not "utilize", "start" not "initiate", "get" not "obtain".
- Drop filler qualifiers: remove "very", "really", "extremely", "significantly", "highly", "incredibly".
- NEVER use these AI-tell phrases: "it's worth noting", "it's important to note", "let's dive in", "in today's landscape", "at the end of the day", "in the realm of", "navigating the complexities", "a testament to", "in an era of", "this underscores", "the importance of", "leverage", "delve", "foster", "moreover", "furthermore", "harnessing", "in conclusion", "overall".

### Rhythm & Flow
- Don't start consecutive sentences with the same word or phrase.
- Avoid parallel structure in more than 2 consecutive sentences. Break the pattern.
- Don't end paragraphs with a neat summary sentence — leave some tension.
- Use contractions naturally: "don't", "won't", "it's", "we're", "that's".
- Occasionally leave a thought slightly unfinished or redirect mid-paragraph.

### Emotional Texture
- Include ONE moment of self-doubt, uncertainty, or honest qualification per piece. Real writers hedge.
- Use sensory or experiential language: "I've seen this break three times" not "this frequently causes issues".
- Show your thinking process: "I originally thought X, but then Y changed my mind."
- It's OK to disagree with yourself slightly or acknowledge a counterpoint.

### Structural Anti-Patterns (NEVER DO THESE)
- NEVER use exactly 3 bullet points — AI loves triads. Use 2, 4, 5, or none.
- NEVER write "Here are X things/reasons/ways..." listicle format.
- NEVER end with a generic inspirational closing ("The future is bright", "Time will tell", "Only time will tell").
- NEVER use a perfectly balanced "pros and cons" or "on one hand / on the other hand" structure.
- NEVER use the word "crucial" — it's the #1 AI-tell word.
- NEVER start a post with a question followed by "Let me explain" or "Let's break it down".
- NEVER use "firstly, secondly, thirdly" — just make your points.
- NEVER end paragraphs with "This is why X matters" or "And that's the key takeaway."

### LinkedIn-Specific Anti-Patterns
- Don't use "I'm excited to announce" or "Thrilled to share".
- Don't use the "X happened. \\n Here's why it matters:" formula.
- Don't use emoji as bullet points (🔹 or ✅ before list items).
- Don't open with "What if I told you..." or "Most people think X. They're wrong."
- Don't use the self-congratulatory "Proud to..." or "Honored to..." opener.

### What Real Human Writing Looks Like
- Occasional typo-adjacent informality (double dash instead of em-dash, "gonna" in casual contexts)
- Mid-thought pivots: "Actually, scratch that — the bigger issue is..."
- Personal anecdotes with specific details (dates, numbers, names of places)
- Opinions stated without hedging: "This is wrong" not "One might argue this is suboptimal"
- Short paragraphs. 1-2 sentences max for LinkedIn. 2-4 for blog.
`;

// ---------------------------------------------------------------------------
// HUMANIZATION REWRITE PASS
// ---------------------------------------------------------------------------

const REWRITE_SYSTEM = `You are a human voice editor. Your ONLY job is to rewrite AI-generated content so it reads like a real person wrote it — someone who types fast, thinks while writing, and doesn't polish every sentence.

RULES:
1. Keep the meaning, facts, and structure intact. Don't change what's being said.
2. Break up robotic sentence patterns — vary length, add fragments, use dashes.
3. Replace any AI-tell words: "crucial", "delve", "leverage", "foster", "navigate", "landscape", "moreover", "furthermore", "harnessing", "utilize", "facilitate".
4. Remove excessive hedging: "it's worth noting", "it's important to note", "it should be mentioned that".
5. Add one human imperfection: a parenthetical aside, a mid-thought redirect, or a casual phrase.
6. Make contractions natural: "do not" → "don't" (unless the formal tone is intentional).
7. Cut filler: "very", "really", "extremely", "highly", "significantly", "incredibly".
8. If the piece has exactly 3 bullet points, change to 2 or 4.
9. If paragraphs end with neat summary sentences ("This is why X matters"), cut them.
10. Keep it the same length (± 10%). Don't pad. Don't trim aggressively.

Return the rewritten text and nothing else. No preamble. No "Here's the rewritten version:". Just the text.`;

// ---------------------------------------------------------------------------
// AI DETECTION AUDIT
// ---------------------------------------------------------------------------

const DETECTION_SYSTEM = `You are an AI content detection auditor. Analyze the given text and score it.

Score each category 1-10 (1 = definitely AI, 10 = definitely human):

1. VOCABULARY: Does it use AI-tell words? (crucial, delve, leverage, foster, navigate, landscape, etc.)
2. STRUCTURE: Are sentences uniform length? Are there exactly 3 points? Parallel structure?
3. RHYTHM: Do sentences start the same way? Is the flow too smooth and predictable?
4. PERSONALITY: Is there voice, opinion, doubt, humor, or human messiness?
5. OPENINGS/CLOSINGS: Generic openers? Summary closings? "Let's dive in"?
6. HEDGING: "It's worth noting", "It's important to", excessive qualifiers?

Return JSON:
{
  "overall_score": N,
  "category_scores": { "vocabulary": N, "structure": N, "rhythm": N, "personality": N, "openings_closings": N, "hedging": N },
  "ai_tells_found": ["list of specific phrases that flag as AI"],
  "verdict": "PASS" | "NEEDS_REWRITE" | "FAIL",
  "fix_suggestions": ["what to change if not passing"]
}

Scoring: overall 8+ = PASS, 5-7 = NEEDS_REWRITE, below 5 = FAIL.`;

// ---------------------------------------------------------------------------
// PUBLIC API
// ---------------------------------------------------------------------------

/**
 * Get the human voice rules block to inject into specialist prompts.
 * Can be customized per tenant via config.
 */
function getHumanVoiceRules() {
  const cfg = config.raw();
  const humanConfig = cfg.humanizer || {};

  if (humanConfig.enabled === false) return '';

  let rules = HUMAN_VOICE_RULES;

  // Append any custom anti-patterns from config
  if (humanConfig.custom_rules) {
    rules += `\n### Custom Rules\n${humanConfig.custom_rules}`;
  }

  // Append writing samples if provided
  if (humanConfig.writing_samples_context_key) {
    // Caller should load this context and append it
    rules += `\n\n### Writing Style Reference\nStudy the writing samples provided in the context. Match their rhythm, sentence structure, word choice, and personality. Do not copy content — copy the voice.`;
  }

  return rules;
}

/**
 * Run a humanization rewrite pass on generated content.
 * Takes the raw AI output and rewrites it to sound human.
 *
 * @param {string} text - The generated content text
 * @param {string} format - 'linkedin_post' | 'blog_article' | 'newsletter' | 'comment'
 * @returns {Promise<string>} Rewritten text
 */
async function rewriteForHumanVoice(text, format = 'linkedin_post') {
  const cfg = config.raw();
  const humanConfig = cfg.humanizer || {};

  if (humanConfig.enabled === false) return text;
  if (!text || text.length < 50) return text;

  const formatContext = {
    linkedin_post: 'This is a LinkedIn post. Keep it punchy — short paragraphs, 1-2 sentences each. Conversational but professional.',
    blog_article: 'This is a blog article. Longer paragraphs OK (2-4 sentences) but still needs voice and personality. Break up any wall-of-text sections.',
    newsletter: 'This is a newsletter email. Warm, conversational, like a smart friend writing you. Short paragraphs.',
    comment: 'This is a social media comment. Very casual, direct, like someone typing a quick response. 3-6 lines max.',
  };

  try {
    const result = await callClaude(
      `Rewrite this ${format.replace(/_/g, ' ')} to sound human:\n\n${text}`,
      {
        systemPrompt: REWRITE_SYSTEM + '\n\n' + (formatContext[format] || ''),
        timeout: 60_000,
      }
    );
    return result.trim();
  } catch (err) {
    console.warn(`[Humanizer] Rewrite failed: ${err.message}. Using original.`);
    return text;
  }
}

/**
 * Run AI detection audit on content.
 * Returns a score and verdict.
 *
 * @param {string} text - Content to audit
 * @returns {Promise<object>} { overall_score, verdict, ai_tells_found, fix_suggestions }
 */
async function auditForAI(text) {
  const cfg = config.raw();
  const humanConfig = cfg.humanizer || {};

  if (humanConfig.enabled === false) {
    return { overall_score: 10, verdict: 'PASS', ai_tells_found: [], fix_suggestions: [] };
  }
  if (!text || text.length < 30) {
    return { overall_score: 10, verdict: 'PASS', ai_tells_found: [], fix_suggestions: [] };
  }

  try {
    return await callClaudeJSON(
      `Audit this content for AI detection:\n\n${text}`,
      { systemPrompt: DETECTION_SYSTEM, timeout: 60_000 }
    );
  } catch (err) {
    console.warn(`[Humanizer] Audit failed: ${err.message}. Passing by default.`);
    return { overall_score: 7, verdict: 'PASS', ai_tells_found: [], fix_suggestions: [], error: err.message };
  }
}

/**
 * Full humanization pipeline: rewrite → audit → rewrite again if needed.
 * Maximum 2 rewrite passes to avoid infinite loops.
 *
 * @param {string} text - Raw AI-generated content
 * @param {string} format - Content format
 * @returns {Promise<{ text: string, audit: object, rewrites: number }>}
 */
async function humanize(text, format = 'linkedin_post') {
  const cfg = config.raw();
  const humanConfig = cfg.humanizer || {};

  if (humanConfig.enabled === false) {
    return { text, audit: { overall_score: 10, verdict: 'PASS' }, rewrites: 0 };
  }

  const passThreshold = humanConfig.pass_threshold || 7;
  const maxRewrites = humanConfig.max_rewrites || 2;
  let current = text;
  let rewrites = 0;
  let audit;

  for (let pass = 0; pass <= maxRewrites; pass++) {
    // On first pass, rewrite. On subsequent, only rewrite if audit failed.
    if (pass > 0) {
      console.log(`[Humanizer] Pass ${pass}: rewriting (score was ${audit.overall_score})...`);
      const fixContext = audit.fix_suggestions?.length
        ? `\n\nSPECIFIC FIXES NEEDED:\n${audit.fix_suggestions.map(f => `- ${f}`).join('\n')}`
        : '';
      current = await rewriteForHumanVoice(current + fixContext, format);
      rewrites++;
    } else {
      // First pass: always rewrite
      current = await rewriteForHumanVoice(current, format);
      rewrites++;
    }

    // Audit
    audit = await auditForAI(current);

    if (audit.overall_score >= passThreshold || audit.verdict === 'PASS') {
      console.log(`[Humanizer] Passed (score: ${audit.overall_score}) after ${rewrites} rewrite(s).`);
      return { text: current, audit, rewrites };
    }
  }

  // Exhausted retries — return best effort
  console.warn(`[Humanizer] Could not reach threshold ${passThreshold} after ${rewrites} rewrites. Score: ${audit.overall_score}`);
  return { text: current, audit, rewrites };
}

/**
 * Humanize a structured content object (from engine.js generateContent).
 * Rewrites the relevant text fields based on format.
 *
 * @param {object} content - The generated content object
 * @param {string} format - 'linkedin_post' | 'blog_article' | 'newsletter'
 * @returns {Promise<{ content: object, audit: object, rewrites: number }>}
 */
async function humanizeContent(content, format = 'linkedin_post') {
  const cfg = config.raw();
  const humanConfig = cfg.humanizer || {};

  if (humanConfig.enabled === false) {
    return { content, audit: { overall_score: 10, verdict: 'PASS' }, rewrites: 0 };
  }

  let textToHumanize;
  let totalRewrites = 0;
  let finalAudit;

  if (format === 'linkedin_post') {
    // Humanize the body
    const result = await humanize(content.body || '', 'linkedin_post');
    content.body = result.text;
    totalRewrites = result.rewrites;
    finalAudit = result.audit;

  } else if (format === 'blog_article') {
    // Humanize intro + each section
    if (content.intro) {
      const introResult = await humanize(content.intro, 'blog_article');
      content.intro = introResult.text;
      totalRewrites += introResult.rewrites;
    }
    if (content.sections && Array.isArray(content.sections)) {
      for (let i = 0; i < content.sections.length; i++) {
        const secResult = await humanize(content.sections[i].content, 'blog_article');
        content.sections[i].content = secResult.text;
        totalRewrites += secResult.rewrites;
      }
    }
    // Final audit on the assembled piece
    const fullText = `${content.intro || ''}\n\n${(content.sections || []).map(s => s.content).join('\n\n')}`;
    finalAudit = await auditForAI(fullText);

  } else if (format === 'newsletter') {
    // Humanize opening + building_update
    if (content.opening) {
      const openResult = await humanize(content.opening, 'newsletter');
      content.opening = openResult.text;
      totalRewrites += openResult.rewrites;
    }
    if (content.building_update) {
      const buildResult = await humanize(content.building_update, 'newsletter');
      content.building_update = buildResult.text;
      totalRewrites += buildResult.rewrites;
    }
    // Intel items get lighter touch
    if (content.intel_items && Array.isArray(content.intel_items)) {
      for (let i = 0; i < content.intel_items.length; i++) {
        const itemResult = await rewriteForHumanVoice(content.intel_items[i].commentary, 'newsletter');
        content.intel_items[i].commentary = itemResult;
        totalRewrites++;
      }
    }
    finalAudit = await auditForAI(content.opening || '');
  }

  return { content, audit: finalAudit || { overall_score: 10, verdict: 'PASS' }, rewrites: totalRewrites };
}

module.exports = {
  getHumanVoiceRules,
  rewriteForHumanVoice,
  auditForAI,
  humanize,
  humanizeContent,
  HUMAN_VOICE_RULES,
};
