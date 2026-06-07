import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { config } from './config.js';
import { log } from './logger.js';

export type ItemStatus = 'seen' | 'filtered' | 'judged_out' | 'ungrounded' | 'sent' | 'capped';

export interface FeedState {
  etag: string | null;
  lastModified: string | null;
  consecutiveFailures: number;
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
    `);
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

  recordRun(startedAt: number, finishedAt: number, stats: unknown): void {
    this.db
      .prepare('INSERT INTO runs (started_at, finished_at, stats) VALUES (?, ?, ?)')
      .run(startedAt, finishedAt, JSON.stringify(stats));
  }

  prune(olderThanDays = 90): number {
    const cutoff = Date.now() - olderThanDays * 86_400_000;
    const items = this.db.prepare('DELETE FROM items WHERE first_seen < ?').run(cutoff);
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
