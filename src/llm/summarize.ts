import type { Briefing, JudgedItem, SummarizedItem } from '../types.js';
import type { Ollama } from './ollama.js';
import { config } from '../config.js';
import { log, describeError } from '../logger.js';
import { checkGrounding, filterFalsePositiveClaims } from './grounding.js';

const BRIEFING_SCHEMA = {
  type: 'object',
  properties: {
    headline: { type: 'string' },
    body: { type: 'string' },
    whyItMatters: { type: 'string' },
  },
  required: ['headline', 'body', 'whyItMatters'],
} as const;

const VERIFY_SCHEMA = {
  type: 'object',
  properties: {
    unsupportedClaims: { type: 'array', items: { type: 'string' } },
    verdict: { type: 'string', enum: ['supported', 'partly-supported', 'unsupported'] },
  },
  required: ['unsupportedClaims', 'verdict'],
} as const;

const WRITER_SYSTEM = `You brief one busy engineer on tech news, the way a well-read friend would explain something over a coffee. You are precise and you never invent anything.

Absolute rules:
- Every fact, number, name, version and claim must come from the SOURCE TEXT you are given. Nothing else.
- If a detail is not in the source, leave it out. Never estimate, never infer, never fill gaps from memory.
- Never include URLs, links, citations or "read more" phrasing.
- Never mention the source text, the article, the author, or yourself.
- Write plain spoken English. No marketing language, no hype, no bullet points, no headings, no emoji.
- Punctuate normally. Use commas wherever a reader would naturally pause, especially around appositives and clauses.
- Do not use em dashes or en dashes. Use commas or full stops instead.`;

interface VerifyResult {
  unsupportedClaims: string[];
  verdict: 'supported' | 'partly-supported' | 'unsupported';
}

function buildPrompt(item: JudgedItem, corrections?: string[]): string {
  const corroboration =
    item.corroboration > 1
      ? `\nThis story was independently reported by ${item.corroboration} outlets including ${item.alsoReportedBy.slice(0, 3).join(', ')}.`
      : '';

  const retryNote = corrections?.length
    ? `\n\nYour previous attempt contained claims that are NOT in the source text:\n${corrections
        .map((claim) => `- ${claim}`)
        .join('\n')}\nRewrite it. Remove every one of those. Use only what the source text states.`
    : '';

  return `Write a short WhatsApp briefing about this story for the reader.

Produce three fields:
- headline: a plain factual sentence of at most 90 characters saying what happened. No clickbait.
- body: 3 to 5 sentences telling him what happened and the concrete specifics that matter, such as names, numbers, capabilities, versions and dates, but only those stated in the source. Write it as one flowing paragraph, as if you are telling him about it.
- whyItMatters: one sentence on the practical consequence, grounded in the source.

SOURCE: ${item.sourceName}
PUBLISHED: ${new Date(item.publishedAt).toDateString()}
HEADLINE: ${item.title}${corroboration}

SOURCE TEXT:
"""
${item.bodyText.slice(0, config.ingest.maxBodyChars)}
"""${retryNote}`;
}

async function verifyWithModel(
  ollama: Ollama,
  item: JudgedItem,
  briefing: Briefing,
): Promise<VerifyResult> {
  const prompt = `Check whether the BRIEFING is fully supported by the SOURCE TEXT.

List every specific claim in the briefing that is not stated or directly implied by the source text. Be literal and strict about numbers, names, versions and capabilities. Do not list stylistic issues. If everything is supported, return an empty list.

SOURCE TEXT:
"""
${item.bodyText.slice(0, config.ingest.maxBodyChars)}
"""

BRIEFING:
"""
${briefing.headline}
${briefing.body}
${briefing.whyItMatters}
"""`;

  return ollama.generateJson<VerifyResult>({
    model: config.ollama.writerModel,
    system:
      'You are a strict fact checker. You report only claims that are genuinely absent from the source. Paraphrasing, summarising and reordering are fine and must not be reported. Reporting a supported claim is an error.',
    prompt,
    schema: VERIFY_SCHEMA as unknown as Record<string, unknown>,
    temperature: 0,
    maxTokens: 600,
  });
}

function cleanText(text: string): string {
  return text
    .replace(/\s*[—–]\s*/g, ', ')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/\[(\d+)\]/g, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/\s+([.,;:!?])/g, '$1')
    .trim();
}

function tidyBriefing(raw: Briefing): Briefing {
  return {
    headline: cleanText(String(raw.headline ?? '')).slice(0, 140),
    body: cleanText(String(raw.body ?? '')),
    whyItMatters: cleanText(String(raw.whyItMatters ?? '')),
  };
}

function isUsable(briefing: Briefing): boolean {
  if (briefing.headline.length < 15) return false;
  if (briefing.body.length < 80) return false;
  if (!/[.!?]["')\]]?$/.test(briefing.body.trim())) return false;
  const words = briefing.body.split(/\s+/).length;
  return words >= 20;
}

export async function summarizeItem(ollama: Ollama, item: JudgedItem): Promise<SummarizedItem | null> {
  const context = `${item.title}\n${item.summary}`;
  let corrections: string[] | undefined;

  for (let attempt = 1; attempt <= 2; attempt += 1) {
    let briefing: Briefing;
    try {
      const raw = await ollama.generateJson<Briefing>({
        model: config.ollama.writerModel,
        system: WRITER_SYSTEM,
        prompt: buildPrompt(item, corrections),
        schema: BRIEFING_SCHEMA as unknown as Record<string, unknown>,
        temperature: 0,
        maxTokens: 1400,
      });
      briefing = tidyBriefing(raw);
    } catch (error) {
      log.warn('summarize call failed', { attempt, title: item.title.slice(0, 60), error: describeError(error) });
      continue;
    }

    if (!isUsable(briefing)) {
      log.debug('briefing too thin, retrying', { attempt, title: item.title.slice(0, 60) });
      corrections = ['The previous output was too short or empty. Write a complete briefing.'];
      continue;
    }

    const combined = `${briefing.headline} ${briefing.body} ${briefing.whyItMatters}`;
    const programmatic = checkGrounding(combined, item.bodyText, context);

    let semantic: VerifyResult = { unsupportedClaims: [], verdict: 'supported' };
    try {
      semantic = await verifyWithModel(ollama, item, briefing);
    } catch (error) {
      log.debug('semantic verification failed, relying on programmatic check', {
        error: describeError(error),
      });
    }

    const flagged = filterFalsePositiveClaims(
      Array.isArray(semantic.unsupportedClaims) ? semantic.unsupportedClaims : [],
      `${item.bodyText}\n${context}`,
      combined,
    );

    const semanticPenalty = Math.min(flagged.length, 4) * 0.1;
    const groundingScore = Number(Math.max(0, programmatic.score - semanticPenalty).toFixed(3));

    log.debug('grounding', {
      attempt,
      programmatic: programmatic.score,
      checked: programmatic.checked,
      unsupported: programmatic.unsupported.slice(0, 4),
      semanticRaw: semantic.unsupportedClaims.length,
      semanticGenuine: flagged.length,
      final: groundingScore,
      title: item.title.slice(0, 55),
    });

    if (groundingScore >= config.filter.minGroundingScore) {
      return { ...item, briefing, groundingScore };
    }

    corrections = [...programmatic.unsupported.slice(0, 6), ...flagged.slice(0, 6)];
    if (corrections.length === 0) {
      corrections = ['Stay strictly within the source text.'];
    }
  }

  log.warn('dropping item, could not produce a grounded briefing', { title: item.title.slice(0, 70) });
  return null;
}

export async function summarizeAll(ollama: Ollama, items: JudgedItem[]): Promise<SummarizedItem[]> {
  const summarized: SummarizedItem[] = [];
  for (const item of items) {
    const result = await summarizeItem(ollama, item);
    if (result) summarized.push(result);
  }
  return summarized;
}
