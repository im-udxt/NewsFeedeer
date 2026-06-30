import type { ExtractedItem, JudgedItem, Judgement } from '../types.js';
import type { Ollama } from './ollama.js';
import { config } from '../config.js';
import { log, describeError } from '../logger.js';

const JUDGE_SCHEMA = {
  type: 'object',
  properties: {
    significance: { type: 'integer', minimum: 0, maximum: 10 },
    category: {
      type: 'string',
      enum: [
        'model-release',
        'hardware-silicon',
        'research-result',
        'open-source',
        'security',
        'infrastructure',
        'business-move',
        'policy-legal',
        'product-update',
        'noise',
      ],
    },
    reason: { type: 'string' },
    isNoise: { type: 'boolean' },
  },
  required: ['significance', 'category', 'reason', 'isNoise'],
} as const;

const SYSTEM = `You are a ruthless editorial filter for a single reader: a working software engineer who follows AI, chips, systems and security closely. He is drowning in tech news and wants to be interrupted only when something genuinely matters. Being too permissive is worse than being too strict. You never invent facts. You judge only what the text in front of you actually says.`;

function rubric(): string {
  return `Score significance 0-10 using this rubric:

10  Field-shifting. A frontier model release, a fundamental architecture breakthrough, a platform-defining acquisition, or a vulnerability under mass active exploitation.
8-9 Major. A significant model or chip launch with concrete capability numbers, an important research result with measured outcomes, a major open-source release, a landmark regulatory ruling.
7   Notable. A real, substantive development a well-informed engineer would want to know this week.
4-6 Routine industry news. Incremental updates, minor versions, ordinary funding rounds, company chatter.
0-3 Noise. Marketing, listicles, deals, opinion, rumours, speculation, recycled coverage, engagement bait.

Set isNoise true for anything that is promotional, speculative, a listicle, a deal, a rumour, an opinion piece, or has no verifiable substance.

Be strict. Most items are 4-6. Reserve 7+ for things that genuinely earn an interruption.
A headline that merely mentions a big company is not automatically significant.
If the text is too thin to judge, score it low.`;
}

export async function judgeItem(ollama: Ollama, item: ExtractedItem): Promise<Judgement> {
  const excerpt = item.bodyText.slice(0, 3_500);
  const corroborationNote =
    item.corroboration > 1 ? `\nIndependently reported by ${item.corroboration} outlets.` : '';

  const prompt = `${rubric()}

SOURCE: ${item.sourceName}
PUBLISHED: ${new Date(item.publishedAt).toISOString()}
HEADLINE: ${item.title}${corroborationNote}

ARTICLE TEXT:
"""
${excerpt}
"""

Judge this item. Give a one-sentence reason grounded strictly in the text above.`;

  const result = await ollama.generateJson<Judgement>({
    model: config.ollama.judgeModel,
    system: SYSTEM,
    prompt,
    schema: JUDGE_SCHEMA as unknown as Record<string, unknown>,
    temperature: 0,
    maxTokens: 400,
  });

  const significance = Number(result.significance);
  return {
    significance: Number.isFinite(significance) ? Math.max(0, Math.min(10, significance)) : 0,
    category: typeof result.category === 'string' ? result.category : 'noise',
    reason: typeof result.reason === 'string' ? result.reason.trim() : '',
    isNoise: result.isNoise === true,
  };
}

export async function judgeAll(ollama: Ollama, items: ExtractedItem[]): Promise<JudgedItem[]> {
  const judged: JudgedItem[] = [];

  for (const item of items) {
    try {
      const judgement = await judgeItem(ollama, item);
      log.debug('judged', {
        significance: judgement.significance,
        noise: judgement.isNoise,
        category: judgement.category,
        title: item.title.slice(0, 70),
      });
      judged.push({ ...item, judgement });
    } catch (error) {
      log.warn('judge failed, skipping item', { title: item.title.slice(0, 60), error: describeError(error) });
    }
  }

  return judged;
}

export function passesGate(item: JudgedItem): boolean {
  if (item.judgement.isNoise) return false;
  if (item.judgement.significance < config.filter.minSignificance) return false;
  if (item.wordCount < 60) return false;
  return true;
}
