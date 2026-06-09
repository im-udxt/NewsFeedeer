import { Readability } from '@mozilla/readability';
import { parseHTML } from 'linkedom';
import { config } from '../config.js';
import { log, describeError } from '../logger.js';
import { stripHtml } from './normalize.js';

const BLOCKED_EXTENSIONS = /\.(pdf|zip|tar|gz|mp3|mp4|mov|avi|png|jpe?g|gif|svg|webp|exe|dmg)(\?|$)/i;
const MAX_DOWNLOAD_BYTES = 3_000_000;

export interface ExtractionResult {
  text: string;
  source: 'article' | 'feed';
  wordCount: number;
}

function countWords(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return trimmed.split(/\s+/).length;
}

function tidy(text: string): string {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line, index, all) => line.length > 0 || (index > 0 && all[index - 1] !== ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

async function downloadHtml(url: string): Promise<string | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.ingest.articleTimeoutMs);

  try {
    const response = await fetch(url, {
      headers: {
        'user-agent': config.ingest.userAgent,
        accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'accept-language': 'en-US,en;q=0.9',
      },
      signal: controller.signal,
      redirect: 'follow',
    });

    if (!response.ok) return null;

    const contentType = response.headers.get('content-type') ?? '';
    if (contentType && !/text\/html|application\/xhtml/i.test(contentType)) return null;

    const declaredLength = Number(response.headers.get('content-length') ?? '0');
    if (declaredLength > MAX_DOWNLOAD_BYTES) return null;

    const body = await response.text();
    if (body.length > MAX_DOWNLOAD_BYTES) return body.slice(0, MAX_DOWNLOAD_BYTES);
    return body;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export function readableTextFromHtml(html: string, url: string): string {
  try {
    const { document } = parseHTML(html);
    const reader = new Readability(document as unknown as ConstructorParameters<typeof Readability>[0], {
      charThreshold: 200,
      nbTopCandidates: 5,
    });
    const article = reader.parse();
    if (article?.textContent) {
      const text = tidy(article.textContent);
      if (countWords(text) >= 80) return text;
    }
  } catch (error) {
    log.debug('readability failed', { url, error: describeError(error) });
  }

  const fallback = tidy(stripHtml(html));
  return countWords(fallback) >= 120 ? fallback : '';
}

export async function extractArticle(url: string, feedSummary: string): Promise<ExtractionResult> {
  const feedText = tidy(feedSummary);
  const feedWords = countWords(feedText);

  if (BLOCKED_EXTENSIONS.test(url)) {
    return { text: feedText.slice(0, config.ingest.maxBodyChars), source: 'feed', wordCount: feedWords };
  }

  const html = await downloadHtml(url);
  if (html) {
    const text = readableTextFromHtml(html, url);
    const words = countWords(text);
    if (words >= 80 && words >= feedWords) {
      return { text: text.slice(0, config.ingest.maxBodyChars), source: 'article', wordCount: words };
    }
  }

  return { text: feedText.slice(0, config.ingest.maxBodyChars), source: 'feed', wordCount: feedWords };
}

export async function extractMany<T extends { canonicalUrl: string; summary: string }>(
  items: T[],
  onResult: (item: T, result: ExtractionResult) => void,
): Promise<void> {
  const queue = [...items];

  async function worker(): Promise<void> {
    for (;;) {
      const item = queue.shift();
      if (!item) return;
      const result = await extractArticle(item.canonicalUrl, item.summary);
      onResult(item, result);
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(config.ingest.articleConcurrency, Math.max(items.length, 1)) }, worker),
  );
}
