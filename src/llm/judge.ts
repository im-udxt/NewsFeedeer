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
    reason: { type: 'string', maxLength: 240 },
    isNoise: { type: 'boolean' },
  },
  required: ['significance', 'category', 'reason', 'isNoise'],
} as const;

const SYSTEM = `You are a ruthless editorial filter for a single reader: a working software engineer who follows AI, chips, systems and security closely. He is drowning in tech news and wants to be interrupted only when something genuinely matters. Being too permissive is worse than being too strict. You never invent facts. You judge only what the text in front of you actually says.`;

function rubric(): string {
  return `Score significance 0-10 using this rubric:

10  Field-shifting. A frontier model release, a fundamental architecture breakthrough, or a vulnerability under mass active exploitation.
8-9 Major. A significant model or chip launch with concrete capability numbers, an important research result with measured outcomes, a major open-source release, a landmark regulatory ruling, or one notable technology company acquiring another.
7   Notable. A real, substantive development a well-informed engineer would want to know about this week. A new tool, model, protocol, dataset or product with something concrete behind it. A serious vulnerability. A meaningful platform or licensing change.
4-6 Routine. Incremental version bumps, small feature additions, ordinary funding rounds, company chatter, benchmarks of things that already existed.
0-3 Noise. Marketing, listicles, deals, engagement bait, celebrity or entertainment coverage, recycled explainers, pure opinion with no new facts.

Judging reported news:
A story attributed to a named publication with concrete specifics, such as who, what and how much, is REPORTING, not rumour. Score it on the substance of what is reported. Words like "reportedly" or "according to sources" do not by themselves make something noise, and a confirmed or credibly reported acquisition between two known technology companies belongs at 7 or above.
Treat as speculation only what has no named source and no specifics, such as "what we expect to see next year" or an unsourced claim about a future product.

Judging academic papers and preprints:
Most preprints are narrow contributions to a subfield and belong at 5 or 6, however competent they are. Score a paper 7 or above only if a working engineer outside that subfield would act on it, for example a released model or dataset people can use, a result that overturns common practice, a security finding with real deployed impact, or a large measured gain on a benchmark that people actually care about. A new evaluation of a narrow capability, an incremental method with a small improvement, or a study of one language or one niche setting is a 5.

Use the whole scale. Do not default to 4, and do not default to 7 either. Most items land between 4 and 6, and 7 or above should mean you would genuinely interrupt someone's morning with it.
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

Judge this item. Give the reason as one short sentence of at most 200 characters, grounded strictly in the text above.`;

  const result = await ollama.generateJson<Judgement>({
    model: config.ollama.judgeModel,
    system: SYSTEM,
    prompt,
    schema: JUDGE_SCHEMA as unknown as Record<string, unknown>,
    temperature: 0,
    maxTokens: 900,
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
