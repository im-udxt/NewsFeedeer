import { XMLParser } from 'fast-xml-parser';
import type { FeedSource, RawItem } from '../types.js';
import { config } from '../config.js';
import { log, describeError } from '../logger.js';

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  trimValues: true,
  parseTagValue: false,
  processEntities: true,
  ignoreDeclaration: true,
  ignorePiTags: true,
});

export interface FeedResult {
  source: FeedSource;
  items: RawItem[];
  error?: string;
}

function asArray<T>(value: T | T[] | undefined | null): T[] {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}

function textOf(node: unknown): string {
  if (node === undefined || node === null) return '';
  if (typeof node === 'string') return node;
  if (typeof node === 'number' || typeof node === 'boolean') return String(node);
  if (typeof node === 'object') {
    const record = node as Record<string, unknown>;
    if (typeof record['#text'] === 'string') return record['#text'];
  }
  return '';
}

function parseDate(entry: Record<string, unknown>): number {
  const text = textOf(entry['pubDate']);
  if (text) {
    const parsed = Date.parse(text);
    if (Number.isFinite(parsed)) return parsed;
  }
  return Date.now();
}

export function parseFeed(xml: string, source: FeedSource): RawItem[] {
  const document = parser.parse(xml) as Record<string, unknown>;
  const rss = document['rss'] as Record<string, unknown> | undefined;
  const channel = rss?.['channel'] as Record<string, unknown> | undefined;
  const entries = asArray(channel?.['item']) as Record<string, unknown>[];

  const cutoff = Date.now() - config.ingest.maxItemAgeHours * 3_600_000;
  const items: RawItem[] = [];

  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    const title = textOf(entry['title']).trim();
    const link = textOf(entry['link']).trim();
    if (!title || !link) continue;

    const publishedAt = parseDate(entry);
    if (publishedAt < cutoff) continue;

    items.push({
      sourceId: source.id,
      sourceName: source.name,
      sourceWeight: source.weight,
      sourceKind: source.kind,
      topics: source.topics,
      title,
      link,
      summary: textOf(entry['description']).slice(0, 4_000),
      publishedAt,
      guid: textOf(entry['guid']) || link,
    });
  }

  return items;
}

export async function fetchFeed(source: FeedSource): Promise<FeedResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.ingest.feedTimeoutMs);

  try {
    const response = await fetch(source.url, {
      headers: {
        'user-agent': config.ingest.userAgent,
        accept: 'application/rss+xml, application/xml;q=0.9, text/xml;q=0.9, */*;q=0.5',
      },
      signal: controller.signal,
      redirect: 'follow',
    });

    if (!response.ok) throw new Error(`HTTP ${response.status}`);

    const body = await response.text();
    return { source, items: parseFeed(body, source) };
  } catch (error) {
    const message = describeError(error);
    log.warn('feed fetch failed', { source: source.id, error: message });
    return { source, items: [], error: message };
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchAllFeeds(sources: FeedSource[]): Promise<FeedResult[]> {
  const results: FeedResult[] = [];
  for (const source of sources) {
    results.push(await fetchFeed(source));
  }
  return results;
}
