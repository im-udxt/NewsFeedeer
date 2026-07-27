import type { SummarizedItem } from '../types.js';

const MAX_MESSAGE_CHARS = 3_800;

function relativeTime(publishedAt: number): string {
  const minutes = Math.max(1, Math.round((Date.now() - publishedAt) / 60_000));
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  return days === 1 ? 'yesterday' : `${days}d ago`;
}

function attribution(item: SummarizedItem): string {
  if (item.corroboration > 1) {
    const others = item.corroboration - 1;
    return `${item.sourceName} and ${others} other${others === 1 ? '' : 's'}`;
  }
  return item.sourceName;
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
  parts.push(`${attribution(item)} · ${relativeTime(item.publishedAt)}`);

  const message = parts.join('\n');
  if (message.length <= MAX_MESSAGE_CHARS) return message;

  const overflow = message.length - MAX_MESSAGE_CHARS;
  const trimmedBody = `${item.briefing.body.slice(0, Math.max(120, item.briefing.body.length - overflow - 3))}...`;
  return [
    `*${item.briefing.headline}*`,
    '',
    trimmedBody,
    '',
    `${attribution(item)} · ${relativeTime(item.publishedAt)}`,
  ].join('\n');
}

export function formatDigestHeader(count: number): string {
  return count === 1
    ? 'One thing worth knowing right now.'
    : `${count} things worth knowing right now.`;
}
