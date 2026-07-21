import type { SummarizedItem } from '../types.js';

function relativeTime(publishedAt: number): string {
  const minutes = Math.max(1, Math.round((Date.now() - publishedAt) / 60_000));
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  return days === 1 ? 'yesterday' : `${days}d ago`;
}

function stripTrailingPunctuationSpace(text: string): string {
  return text.replace(/\s+$/g, '');
}

export function formatBriefing(item: SummarizedItem): string {
  const parts: string[] = [];

  parts.push(`*${stripTrailingPunctuationSpace(item.briefing.headline)}*`);
  parts.push('');
  parts.push(stripTrailingPunctuationSpace(item.briefing.body));

  if (item.briefing.whyItMatters) {
    parts.push('');
    parts.push(`_Why it matters:_ ${stripTrailingPunctuationSpace(item.briefing.whyItMatters)}`);
  }

  parts.push('');
  parts.push(`${item.sourceName} · ${relativeTime(item.publishedAt)}`);

  return parts.join('\n');
}

export function formatDigestHeader(count: number): string {
  return count === 1
    ? 'One thing worth knowing right now.'
    : `${count} things worth knowing right now.`;
}
