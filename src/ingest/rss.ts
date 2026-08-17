import { XMLParser } from 'fast-xml-parser';
import type { FeedSource, RawItem } from '../types.js';
import type { Store, FeedState } from '../store.js';
import { config } from '../config.js';
import { log, describeError } from '../logger.js';
import { stripHtml, normaliseTitle } from './normalize.js';

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  trimValues: true,
  parseTagValue: false,
  parseAttributeValue: false,
  processEntities: true,
  htmlEntities: true,
  ignoreDeclaration: true,
  ignorePiTags: true,
});

export interface FeedResult {
  source: FeedSource;
  items: RawItem[];
  notModified: boolean;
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
    if (typeof record['@_href'] === 'string') return record['@_href'];
  }
  return '';
}

function pickLink(entry: Record<string, unknown>): string {
  const links = asArray(entry['link'] as unknown);
  let fallback = '';
  for (const raw of links) {
    if (typeof raw === 'string') {
      if (raw.trim()) return raw.trim();
      continue;
    }
    if (raw && typeof raw === 'object') {
      const record = raw as Record<string, unknown>;
      const href = typeof record['@_href'] === 'string' ? record['@_href'] : textOf(record);
      if (!href) continue;
      const rel = typeof record['@_rel'] === 'string' ? record['@_rel'] : 'alternate';
      if (rel === 'alternate') return href.trim();
      if (!fallback) fallback = href.trim();
    }
  }
  if (fallback) return fallback;
  const guid = entry['guid'];
  const guidText = textOf(guid);
  if (/^https?:\/\//i.test(guidText)) return guidText;
  const id = textOf(entry['id']);
  if (/^https?:\/\//i.test(id)) return id;
  return '';
}

function parseDate(entry: Record<string, unknown>): number {
  const candidates = [
    entry['pubDate'],
    entry['published'],
    entry['updated'],
    entry['dc:date'],
    entry['date'],
    entry['lastBuildDate'],
  ];
  for (const candidate of candidates) {
    const text = textOf(candidate);
    if (!text) continue;
    const parsed = Date.parse(text);
    if (Number.isFinite(parsed)) return parsed;
  }
  return Date.now();
}

function pickSummary(entry: Record<string, unknown>): string {
  const candidates = [
    entry['content:encoded'],
    entry['content'],
    entry['description'],
    entry['summary'],
    entry['subtitle'],
  ];
  let best = '';
  for (const candidate of candidates) {
    const text = stripHtml(textOf(candidate));
    if (text.length > best.length) best = text;
  }
  return best;
}

function extractEntries(document: Record<string, unknown>): Record<string, unknown>[] {
  const rss = document['rss'] as Record<string, unknown> | undefined;
  if (rss) {
    const channel = rss['channel'] as Record<string, unknown> | undefined;
    if (channel) return asArray(channel['item']) as Record<string, unknown>[];
  }

  const feed = document['feed'] as Record<string, unknown> | undefined;
  if (feed) return asArray(feed['entry']) as Record<string, unknown>[];

  const rdf = (document['rdf:RDF'] ?? document['RDF']) as Record<string, unknown> | undefined;
  if (rdf) return asArray(rdf['item']) as Record<string, unknown>[];

  const channel = document['channel'] as Record<string, unknown> | undefined;
  if (channel) return asArray(channel['item']) as Record<string, unknown>[];

  return [];
}

export function parseFeed(xml: string, source: FeedSource): RawItem[] {
  const document = parser.parse(xml) as Record<string, unknown>;
  const entries = extractEntries(document);
  const cutoff = Date.now() - config.ingest.maxItemAgeHours * 3_600_000;
  const items: RawItem[] = [];

  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    const title = normaliseTitle(stripHtml(textOf(entry['title'])));
    const link = pickLink(entry);
    if (!title || !link) continue;
    if (!/^https?:\/\//i.test(link)) continue;

    const publishedAt = parseDate(entry);
    if (publishedAt < cutoff) continue;
    if (publishedAt > Date.now() + 86_400_000) continue;

    const guidText = textOf(entry['guid']) || textOf(entry['id']) || link;

    items.push({
      sourceId: source.id,
      sourceGroup: source.group ?? source.id,
      sourceName: source.name,
      sourceWeight: source.weight,
      sourceKind: source.kind,
      topics: source.topics,
      title,
      link,
      summary: pickSummary(entry).slice(0, 4_000),
      publishedAt,
      guid: guidText,
    });
  }

  return items;
}

function isRetryable(error: unknown, status?: number): boolean {
  if (status !== undefined) return status === 429 || status >= 500;
  const message = describeError(error).toLowerCase();
  return (
    message.includes('timeout') ||
    message.includes('aborted') ||
    message.includes('fetch failed') ||
    message.includes('socket') ||
    message.includes('econnreset') ||
    message.includes('enotfound') ||
    message.includes('eai_again')
  );
}

async function attemptFetch(
  source: FeedSource,
  state: FeedState,
): Promise<{ items: RawItem[]; notModified: boolean; etag: string | null; lastModified: string | null }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.ingest.feedTimeoutMs);

  const headers: Record<string, string> = {
    'user-agent': config.ingest.userAgent,
    accept: 'application/rss+xml, application/atom+xml, application/xml;q=0.9, text/xml;q=0.9, */*;q=0.5',
    'accept-encoding': 'gzip, deflate, br',
  };
  if (state.etag) headers['if-none-match'] = state.etag;
  if (state.lastModified) headers['if-modified-since'] = state.lastModified;

  try {
    const response = await fetch(source.url, { headers, signal: controller.signal, redirect: 'follow' });

    if (response.status === 304) {
      return { items: [], notModified: true, etag: state.etag, lastModified: state.lastModified };
    }

    if (!response.ok) {
      const error = new Error(`HTTP ${response.status}`);
      if (isRetryable(error, response.status)) throw error;
      throw Object.assign(error, { permanent: true });
    }

    const body = await response.text();
    return {
      items: parseFeed(body, source),
      notModified: false,
      etag: response.headers.get('etag'),
      lastModified: response.headers.get('last-modified'),
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchFeed(source: FeedSource, store: Store): Promise<FeedResult> {
  const state = store.getFeedState(source.id);
  const maxAttempts = 2;
  let lastError: unknown;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const outcome = await attemptFetch(source, state);
      store.saveFeedState(source.id, {
        etag: outcome.etag,
        lastModified: outcome.lastModified,
        consecutiveFailures: 0,
      });
      return { source, items: outcome.items, notModified: outcome.notModified };
    } catch (error) {
      lastError = error;
      const permanent = (error as { permanent?: boolean }).permanent === true;
      if (permanent || attempt === maxAttempts || !isRetryable(error)) break;
      log.debug('retrying feed', { source: source.id, attempt });
      await new Promise((resolve) => setTimeout(resolve, 1_500 * attempt));
    }
  }

  const message = describeError(lastError);
  store.saveFeedState(source.id, { ...state, consecutiveFailures: state.consecutiveFailures + 1 });
  log.warn('feed fetch failed', { source: source.id, error: message, failures: state.consecutiveFailures + 1 });
  return { source, items: [], notModified: false, error: message };
}

export async function fetchAllFeeds(sources: FeedSource[], store: Store): Promise<FeedResult[]> {
  const queue = [...sources];
  const results: FeedResult[] = [];

  async function worker(): Promise<void> {
    for (;;) {
      const source = queue.shift();
      if (!source) return;
      results.push(await fetchFeed(source, store));
    }
  }

  const workers = Array.from({ length: Math.min(config.ingest.feedConcurrency, sources.length) }, worker);
  await Promise.all(workers);
  return results;
}
