import type { RawItem, ScoredItem } from '../types.js';
import { canonicalUrl, dedupKey, titleTokens } from '../ingest/normalize.js';

interface Pattern {
  test: RegExp;
  weight: number;
  label: string;
}

const SIGNAL_PATTERNS: Pattern[] = [
  { test: /\b(launch(es|ed|ing)?|unveil(s|ed)?|announce(s|d)?|introduc(es|ing|ed)|debut(s|ed)?)\b/i, weight: 1.1, label: 'launch' },
  { test: /\b(release(s|d)?|ships?|shipping|general availability|now available|rolls? out)\b/i, weight: 0.9, label: 'release' },
  { test: /\b(open[- ]?sourc(e|es|ed|ing)|open[- ]?weights?|apache 2|mit licen[cs]e)\b/i, weight: 1.3, label: 'open-source' },
  { test: /\b(breakthrough|state[- ]of[- ]the[- ]art|sota|outperforms?|beats?|record|first[- ]ever|milestone)\b/i, weight: 1.1, label: 'breakthrough' },
  { test: /\b(acqui(re|res|red|sition)|merger|buys?|takeover)\b/i, weight: 1.0, label: 'mna' },
  { test: /\b(raises?|funding|series [a-f]\b|valuation|ipo|billion|bn\b)\b/i, weight: 0.7, label: 'funding' },
  { test: /\b(cve-\d{4}-\d+|zero[- ]day|0[- ]day|actively exploited|critical vulnerabilit|rce\b|supply[- ]chain attack)\b/i, weight: 1.4, label: 'critical-security' },
  { test: /\b(breach|ransomware|data leak|compromis(e|ed)|backdoor|malware campaign)\b/i, weight: 0.8, label: 'security' },
  { test: /\b(gpu|tpu|npu|accelerator|hbm\d?|nvlink|wafer|fab|foundry|nanometer|\d+\s?nm\b|tsmc|asml)\b/i, weight: 0.9, label: 'silicon' },
  { test: /\b(blackwell|rubin|hopper|grace|vera|instinct|mi\d{3}|xeon|epyc|snapdragon|m\d chip)\b/i, weight: 1.0, label: 'chip-family' },
  { test: /\b(benchmark|evaluation|ablation|dataset|reproduc(e|ible)|peer[- ]review(ed)?|published in (nature|science))\b/i, weight: 0.8, label: 'rigour' },
  { test: /\b(model|llm|transformer|diffusion|agent(ic)?|reasoning|inference|training run|fine[- ]tun(e|ing)|context window)\b/i, weight: 0.6, label: 'ai-core' },
  { test: /\b(regulat(e|ion|or|ory)|antitrust|lawsuit|court|ruling|ban(s|ned)?|export controls?|sanction)\b/i, weight: 0.7, label: 'policy' },
  { test: /\b(deprecat(e|ed|ion)|end[- ]of[- ]life|breaking change|major version|v?\d+\.0\b)\b/i, weight: 0.6, label: 'versioning' },
];

const NOISE_PATTERNS: Pattern[] = [
  { test: /\b(deal|deals|discount|coupon|sale|save \$?\d+|% off|price drop|cheapest|bargain)\b/i, weight: -4.0, label: 'deals' },
  { test: /\b(best \d+|top \d+|\d+ best|\d+ things|\d+ tips|\d+ ways|listicle|roundup|round[- ]up)\b/i, weight: -3.0, label: 'listicle' },
  { test: /\b(prime day|black friday|cyber monday|gift guide|holiday guide)\b/i, weight: -5.0, label: 'shopping' },
  { test: /\b(sponsored|advertorial|partner content|promoted|giveaway|sweepstakes)\b/i, weight: -5.0, label: 'sponsored' },
  { test: /\b(how to watch|live ?blog|live updates|what to expect|everything we know|rumou?r|leak(s|ed)?|allegedly)\b/i, weight: -2.0, label: 'speculation' },
  { test: /\b(opinion|editorial|column|i tried|i spent|my experience|why i|hands[- ]on impressions)\b/i, weight: -1.8, label: 'opinion' },
  { test: /\b(horoscope|celebrity|dating|weight loss|recipe|streaming guide|what to stream|tv show|netflix)\b/i, weight: -4.0, label: 'offtopic' },
  { test: /\b(wordle|crossword|puzzle answers|quiz)\b/i, weight: -6.0, label: 'games' },
  { test: /\b(job|hiring|we're hiring|career|internship)\b/i, weight: -3.0, label: 'jobs' },
  { test: /\b(podcast episode|newsletter signup|subscribe now|webinar)\b/i, weight: -2.5, label: 'promo' },
  { test: /\b(stock|shares?|nasdaq|nyse|ticker|market cap|earnings call|q[1-4] results)\b/i, weight: -1.2, label: 'markets' },
  { test: /\b(review:|reviewed:|first look|unboxing)\b/i, weight: -1.5, label: 'review' },
];

const MAJOR_ENTITIES =
  /\b(nvidia|openai|anthropic|google|deepmind|meta|microsoft|apple|amazon|aws|tesla|spacex|intel|amd|arm|qualcomm|tsmc|samsung|mistral|cohere|hugging ?face|xai|ibm|oracle|cloudflare|github|linux|kernel|rust|python|kubernetes|docker)\b/i;

function recencyBonus(publishedAt: number): number {
  const ageHours = (Date.now() - publishedAt) / 3_600_000;
  if (ageHours <= 6) return 1.0;
  if (ageHours <= 12) return 0.7;
  if (ageHours <= 24) return 0.4;
  if (ageHours <= 48) return 0.1;
  return 0;
}

export function scoreItem(item: RawItem): ScoredItem {
  const haystack = `${item.title}\n${item.summary.slice(0, 600)}`;
  const reasons: string[] = [];

  let score = item.sourceWeight;
  reasons.push(`source:${item.sourceWeight.toFixed(2)}`);

  const seenSignals = new Set<string>();
  for (const pattern of SIGNAL_PATTERNS) {
    if (seenSignals.has(pattern.label)) continue;
    if (pattern.test.test(haystack)) {
      score += pattern.weight;
      seenSignals.add(pattern.label);
      reasons.push(`+${pattern.label}`);
    }
  }

  for (const pattern of NOISE_PATTERNS) {
    if (pattern.test.test(haystack)) {
      score += pattern.weight;
      reasons.push(`${pattern.label}`);
    }
  }

  if (MAJOR_ENTITIES.test(haystack)) {
    score += 0.6;
    reasons.push('+major-entity');
  }

  const bonus = recencyBonus(item.publishedAt);
  if (bonus > 0) {
    score += bonus;
    reasons.push(`+recency:${bonus.toFixed(1)}`);
  }

  if (item.title.length < 25) {
    score -= 0.8;
    reasons.push('short-title');
  }

  if (item.sourceKind === 'research') {
    score += 0.3;
    reasons.push('+research');
  }

  const canonical = canonicalUrl(item.link);

  return {
    ...item,
    canonicalUrl: canonical,
    dedupKey: dedupKey(canonical, item.title),
    titleTokens: titleTokens(item.title),
    prefilterScore: Number(score.toFixed(3)),
    prefilterReasons: reasons,
  };
}

export function prefilter(items: RawItem[], minScore: number, limit: number): ScoredItem[] {
  return items
    .map(scoreItem)
    .filter((item) => item.prefilterScore >= minScore)
    .sort((a, b) => b.prefilterScore - a.prefilterScore)
    .slice(0, limit);
}

export function diversify<T extends { sourceId: string; sourceGroup?: string }>(
  ranked: T[],
  maxPerSource: number,
  limit: number,
): T[] {
  const taken = new Map<string, number>();
  const picked: T[] = [];

  for (const item of ranked) {
    if (picked.length >= limit) break;
    const key = item.sourceGroup ?? item.sourceId;
    const used = taken.get(key) ?? 0;
    if (used >= maxPerSource) continue;
    taken.set(key, used + 1);
    picked.push(item);
  }

  if (picked.length < limit) {
    for (const item of ranked) {
      if (picked.length >= limit) break;
      if (picked.includes(item)) continue;
      picked.push(item);
    }
  }

  return picked;
}
