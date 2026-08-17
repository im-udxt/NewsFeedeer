import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { config } from './config.js';
import { log } from './logger.js';

export type ItemStatus = 'seen' | 'filtered' | 'judged_out' | 'ungrounded' | 'queued' | 'sent' | 'capped';

export interface FeedState {
  etag: string | null;
  lastModified: string | null;
  consecutiveFailures: number;
}

export interface SentRecord {
  dedupKey: string;
  headline: string;
  sentAt: number;
}

export interface PendingRecord {
  dedupKey: string;
  headline: string;
  body: string;
  whyItMatters: string;
  sourceName: string;
  corroboration: number;
  significance: number;
  grounding: number;
  publishedAt: number;
  queuedAt?: number;
}

export class Store {
  private readonly db: DatabaseSync;

  constructor(fileName = 'newsfeedeer.db') {
    mkdirSync(config.dataDir, { recursive: true });
    const path = fileName === ':memory:' ? ':memory:' : resolve(config.dataDir, fileName);
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA journal_mode = WAL');
    this.db.exec('PRAGMA synchronous = NORMAL');
    this.db.exec('PRAGMA busy_timeout = 5000');
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS items (
        dedup_key    TEXT PRIMARY KEY,
        canonical_url TEXT NOT NULL,
        title        TEXT NOT NULL,
        source_id    TEXT NOT NULL,
        published_at INTEGER NOT NULL,
        first_seen   INTEGER NOT NULL,
        status       TEXT NOT NULL,
        significance REAL
      );
      CREATE INDEX IF NOT EXISTS idx_items_first_seen ON items(first_seen);
      CREATE INDEX IF NOT EXISTS idx_items_status ON items(status);

      CREATE TABLE IF NOT EXISTS sent (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        dedup_key  TEXT NOT NULL,
        headline   TEXT NOT NULL,
        message_id TEXT,
        sent_at    INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_sent_at ON sent(sent_at);

      CREATE TABLE IF NOT EXISTS feed_state (
        source_id            TEXT PRIMARY KEY,
        etag                 TEXT,
        last_modified        TEXT,
        last_polled          INTEGER,
        consecutive_failures INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS runs (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        started_at  INTEGER NOT NULL,
        finished_at INTEGER NOT NULL,
        stats       TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS pending (
        dedup_key      TEXT PRIMARY KEY,
        headline       TEXT NOT NULL,
        body           TEXT NOT NULL,
        why_it_matters TEXT NOT NULL,
        source_name    TEXT NOT NULL,
        corroboration  INTEGER NOT NULL DEFAULT 1,
        significance   REAL NOT NULL,
        grounding      REAL NOT NULL,
        published_at   INTEGER NOT NULL,
        queued_at      INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_pending_order ON pending(significance DESC, published_at DESC);
    `);
  }

  isEmpty(): boolean {
    const row = this.db.prepare('SELECT COUNT(*) AS n FROM items').get() as { n: number } | undefined;
    return (row?.n ?? 0) === 0;
  }

  totals(): { items: number; sent: number; runs: number } {
    const one = (sql: string): number => {
      const row = this.db.prepare(sql).get() as { n: number } | undefined;
      return row?.n ?? 0;
    };
    return {
      items: one('SELECT COUNT(*) AS n FROM items'),
      sent: one('SELECT COUNT(*) AS n FROM sent'),
      runs: one('SELECT COUNT(*) AS n FROM runs'),
    };
  }

  hasSeen(dedupKey: string): boolean {
    const row = this.db.prepare('SELECT 1 FROM items WHERE dedup_key = ?').get(dedupKey);
    return row !== undefined;
  }

  filterUnseen(dedupKeys: string[]): Set<string> {
    const unseen = new Set<string>();
    for (const key of dedupKeys) {
      if (!this.hasSeen(key)) unseen.add(key);
    }
    return unseen;
  }

  recordItem(params: {
    dedupKey: string;
    canonicalUrl: string;
    title: string;
    sourceId: string;
    publishedAt: number;
    status: ItemStatus;
    significance?: number | null;
  }): void {
    this.db
      .prepare(
        `INSERT INTO items (dedup_key, canonical_url, title, source_id, published_at, first_seen, status, significance)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(dedup_key) DO UPDATE SET
           status = excluded.status,
           significance = COALESCE(excluded.significance, items.significance)`,
      )
      .run(
        params.dedupKey,
        params.canonicalUrl,
        params.title,
        params.sourceId,
        params.publishedAt,
        Date.now(),
        params.status,
        params.significance ?? null,
      );
  }

  recordSent(dedupKey: string, headline: string, messageId: string | null): void {
    this.db
      .prepare('INSERT INTO sent (dedup_key, headline, message_id, sent_at) VALUES (?, ?, ?, ?)')
      .run(dedupKey, headline, messageId, Date.now());
  }

  countSentSince(sinceEpochMs: number): number {
    const row = this.db.prepare('SELECT COUNT(*) AS n FROM sent WHERE sent_at >= ?').get(sinceEpochMs) as
      | { n: number }
      | undefined;
    return row?.n ?? 0;
  }

  recentSent(limit: number): SentRecord[] {
    const rows = this.db
      .prepare('SELECT dedup_key, headline, sent_at FROM sent ORDER BY sent_at DESC LIMIT ?')
      .all(limit) as Array<{ dedup_key: string; headline: string; sent_at: number }>;
    return rows.map((r) => ({ dedupKey: r.dedup_key, headline: r.headline, sentAt: r.sent_at }));
  }

  getFeedState(sourceId: string): FeedState {
    const row = this.db
      .prepare('SELECT etag, last_modified, consecutive_failures FROM feed_state WHERE source_id = ?')
      .get(sourceId) as { etag: string | null; last_modified: string | null; consecutive_failures: number } | undefined;
    if (!row) return { etag: null, lastModified: null, consecutiveFailures: 0 };
    return {
      etag: row.etag,
      lastModified: row.last_modified,
      consecutiveFailures: row.consecutive_failures,
    };
  }

  saveFeedState(sourceId: string, state: FeedState): void {
    this.db
      .prepare(
        `INSERT INTO feed_state (source_id, etag, last_modified, last_polled, consecutive_failures)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(source_id) DO UPDATE SET
           etag = excluded.etag,
           last_modified = excluded.last_modified,
           last_polled = excluded.last_polled,
           consecutive_failures = excluded.consecutive_failures`,
      )
      .run(sourceId, state.etag, state.lastModified, Date.now(), state.consecutiveFailures);
  }

  enqueue(entry: PendingRecord): void {
    this.db
      .prepare(
        `INSERT INTO pending (dedup_key, headline, body, why_it_matters, source_name, corroboration,
                              significance, grounding, published_at, queued_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(dedup_key) DO NOTHING`,
      )
      .run(
        entry.dedupKey,
        entry.headline,
        entry.body,
        entry.whyItMatters,
        entry.sourceName,
        entry.corroboration,
        entry.significance,
        entry.grounding,
        entry.publishedAt,
        Date.now(),
      );
  }

  pendingCount(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS n FROM pending').get() as { n: number } | undefined;
    return row?.n ?? 0;
  }

  takePending(limit: number): PendingRecord[] {
    if (limit <= 0) return [];
    const rows = this.db
      .prepare(
        `SELECT dedup_key, headline, body, why_it_matters, source_name, corroboration,
                significance, grounding, published_at, queued_at
         FROM pending
         ORDER BY significance DESC, published_at DESC
         LIMIT ?`,
      )
      .all(limit) as Array<Record<string, string | number>>;

    return rows.map((row) => ({
      dedupKey: String(row['dedup_key']),
      headline: String(row['headline']),
      body: String(row['body']),
      whyItMatters: String(row['why_it_matters']),
      sourceName: String(row['source_name']),
      corroboration: Number(row['corroboration']),
      significance: Number(row['significance']),
      grounding: Number(row['grounding']),
      publishedAt: Number(row['published_at']),
      queuedAt: Number(row['queued_at']),
    }));
  }

  removePending(dedupKey: string): void {
    this.db.prepare('DELETE FROM pending WHERE dedup_key = ?').run(dedupKey);
  }

  prunePending(maxAgeHours: number): number {
    const cutoff = Date.now() - maxAgeHours * 3_600_000;
    const result = this.db.prepare('DELETE FROM pending WHERE published_at < ?').run(cutoff);
    return Number(result.changes ?? 0);
  }

  recordRun(startedAt: number, finishedAt: number, stats: unknown): void {
    this.db
      .prepare('INSERT INTO runs (started_at, finished_at, stats) VALUES (?, ?, ?)')
      .run(startedAt, finishedAt, JSON.stringify(stats));
  }

  prune(olderThanDays = 90): number {
    const cutoff = Date.now() - olderThanDays * 86_400_000;
    const items = this.db.prepare('DELETE FROM items WHERE first_seen < ?').run(cutoff);
    this.db.prepare('DELETE FROM sent WHERE sent_at < ?').run(cutoff);
    this.db.prepare('DELETE FROM runs WHERE finished_at < ?').run(cutoff);
    const removed = Number(items.changes ?? 0);
    if (removed > 0) log.debug('pruned old rows', { removed, olderThanDays });
    return removed;
  }

  close(): void {
    try {
      this.db.close();
    } catch {
      /* already closed */
    }
  }
}
