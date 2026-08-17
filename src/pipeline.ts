import type { ExtractedItem, JudgedItem, RunStats, SummarizedItem } from './types.js';
import { config } from './config.js';
import { log, describeError } from './logger.js';
import { Store, type PendingRecord } from './store.js';
import { FEEDS } from './ingest/feeds.js';
import { fetchAllFeeds } from './ingest/rss.js';
import { extractMany } from './ingest/extract.js';
import { scoreItem, diversify } from './filter/prefilter.js';
import { clusterItems } from './filter/cluster.js';
import { Ollama } from './llm/ollama.js';
import { judgeAll, passesGate } from './llm/judge.js';
import { summarizeAll } from './llm/summarize.js';
import { formatBriefing } from './deliver/format.js';
import { OpenWaClient } from './deliver/openwa.js';

export interface RunOptions {
  dryRun: boolean;
  seedOnly?: boolean;
  limit?: number;
}

const ROLLING_DAY_MS = 24 * 60 * 60 * 1000;

function dailyRemaining(sentToday: number): number {
  if (config.filter.maxMessagesPerDay === 0) return Number.MAX_SAFE_INTEGER;
  return Math.max(0, config.filter.maxMessagesPerDay - sentToday);
}

export function inQuietHours(date = new Date()): boolean {
  if (!config.schedule.quietHoursEnabled) return false;
  const hour = Number(
    new Intl.DateTimeFormat('en-GB', {
      hour: 'numeric',
      hour12: false,
      timeZone: config.timezone,
    }).format(date),
  );
  const { quietHoursStart: start, quietHoursEnd: end } = config.schedule;
  if (start === end) return false;
  if (start < end) return hour >= start && hour < end;
  return hour >= start || hour < end;
}

export async function runPipeline(options: RunOptions): Promise<RunStats> {
  const startedAt = Date.now();
  const stats: RunStats = {
    startedAt,
    finishedAt: 0,
    feedsPolled: 0,
    feedsFailed: 0,
    itemsSeen: 0,
    itemsNew: 0,
    itemsPrefiltered: 0,
    itemsExtracted: 0,
    itemsJudged: 0,
    itemsPassed: 0,
    itemsSummarized: 0,
    itemsRejectedUngrounded: 0,
    itemsQueued: 0,
    itemsSent: 0,
    errors: [],
  };

  const store = new Store();
  const ollama = new Ollama();
  const persist = (params: Parameters<Store['recordItem']>[0]): void => {
    if (options.dryRun) return;
    store.recordItem(params);
  };

  const quiet = inQuietHours();

  try {
    const feedResults = await fetchAllFeeds(FEEDS, store);
    stats.feedsPolled = feedResults.length;
    stats.feedsFailed = feedResults.filter((result) => result.error).length;
    for (const result of feedResults) {
      if (result.error) stats.errors.push(`${result.source.id}: ${result.error}`);
    }

    const rawItems = feedResults.flatMap((result) => result.items);
    stats.itemsSeen = rawItems.length;

    const scoredAll = rawItems.map(scoreItem);
    const withinRun = new Map<string, (typeof scoredAll)[number]>();
    for (const item of scoredAll) {
      const existing = withinRun.get(item.dedupKey);
      if (!existing || item.prefilterScore > existing.prefilterScore) withinRun.set(item.dedupKey, item);
    }

    const unseen = [...withinRun.values()].filter((item) => !store.hasSeen(item.dedupKey));
    stats.itemsNew = unseen.length;

    if (options.seedOnly) {
      for (const item of unseen) {
        store.recordItem({
          dedupKey: item.dedupKey,
          canonicalUrl: item.canonicalUrl,
          title: item.title,
          sourceId: item.sourceId,
          publishedAt: item.publishedAt,
          status: 'seen',
        });
      }
      log.info('seed run complete, backlog marked as seen without sending', { items: stats.itemsNew });
      stats.finishedAt = Date.now();
      if (!options.dryRun) store.recordRun(startedAt, stats.finishedAt, stats);
      return stats;
    }

    const ranked = unseen
      .filter((item) => item.prefilterScore >= config.filter.minPrefilterScore)
      .sort((a, b) => b.prefilterScore - a.prefilterScore);

    const clusters = clusterItems(ranked);
    const candidates = diversify(
      clusters.map((cluster) => cluster.lead),
      config.filter.maxPerSourcePerRun,
      config.filter.maxCandidatesPerRun,
    );
    stats.itemsPrefiltered = candidates.length;

    const sourceSpread = new Map<string, number>();
    for (const item of candidates) sourceSpread.set(item.sourceId, (sourceSpread.get(item.sourceId) ?? 0) + 1);
    log.info('candidate mix', {
      eligible: ranked.length,
      selected: candidates.length,
      sources: sourceSpread.size,
      top: [...sourceSpread.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([id, n]) => `${id}:${n}`).join(' '),
    });

    const dropped = unseen.filter((item) => item.prefilterScore < config.filter.minPrefilterScore);
    for (const item of dropped) {
      persist({
        dedupKey: item.dedupKey,
        canonicalUrl: item.canonicalUrl,
        title: item.title,
        sourceId: item.sourceId,
        publishedAt: item.publishedAt,
        status: 'filtered',
      });
    }

    if (candidates.length === 0) {
      log.info('nothing cleared the prefilter', { seen: stats.itemsSeen, new: stats.itemsNew });
      await deliver([], store, stats, options.dryRun, quiet);
      stats.finishedAt = Date.now();
      if (!options.dryRun) store.recordRun(startedAt, stats.finishedAt, stats);
      return stats;
    }

    log.info('clustered candidates', { eligible: ranked.length, clusters: clusters.length, selected: candidates.length });

    const extracted: ExtractedItem[] = [];

    await extractMany(
      candidates,
      (item, result) => {
        const cluster = clusters.find((entry) => entry.lead.dedupKey === item.dedupKey);
        extracted.push({
          ...item,
          bodyText: result.text,
          extractionSource: result.source,
          wordCount: result.wordCount,
          corroboration: cluster?.corroboration ?? 1,
          alsoReportedBy: cluster?.alsoReportedBy ?? [],
        });
      },
    );

    const substantive = extracted.filter((item) => item.wordCount >= 60);
    stats.itemsExtracted = substantive.length;
    log.info('extracted article text', {
      attempted: extracted.length,
      usable: substantive.length,
      fromArticle: substantive.filter((item) => item.extractionSource === 'article').length,
    });

    if (substantive.length === 0) {
      await ollama.shutdown();
      await deliver([], store, stats, options.dryRun, quiet);
      stats.finishedAt = Date.now();
      if (!options.dryRun) store.recordRun(startedAt, stats.finishedAt, stats);
      return stats;
    }

    const judged = await judgeAll(ollama, substantive);
    stats.itemsJudged = judged.length;

    const passed: JudgedItem[] = [];
    for (const item of judged) {
      if (passesGate(item)) {
        passed.push(item);
        continue;
      }
      persist({
        dedupKey: item.dedupKey,
        canonicalUrl: item.canonicalUrl,
        title: item.title,
        sourceId: item.sourceId,
        publishedAt: item.publishedAt,
        status: 'judged_out',
        significance: item.judgement.significance,
      });
    }

    passed.sort((a, b) => {
      if (b.judgement.significance !== a.judgement.significance) {
        return b.judgement.significance - a.judgement.significance;
      }
      if (b.corroboration !== a.corroboration) return b.corroboration - a.corroboration;
      return b.prefilterScore - a.prefilterScore;
    });
    stats.itemsPassed = passed.length;
    log.info('significance gate', { judged: judged.length, passed: passed.length });

    const sentToday = store.countSentSince(Date.now() - ROLLING_DAY_MS);
    const allowance = quiet
      ? config.filter.maxMessagesPerRun
      : Math.min(
          config.filter.maxMessagesPerRun,
          dailyRemaining(sentToday),
          options.limit ?? Number.MAX_SAFE_INTEGER,
        );

    if (allowance <= 0) {
      log.info('daily message cap reached, holding items for later', {
        sentToday,
        cap: config.filter.maxMessagesPerDay,
        queueDepth: store.pendingCount(),
      });
      stats.finishedAt = Date.now();
      if (!options.dryRun) store.recordRun(startedAt, stats.finishedAt, stats);
      return stats;
    }

    const selected = passed.slice(0, allowance);
    for (const item of passed.slice(allowance)) {
      log.debug('holding item beyond run allowance', { title: item.title.slice(0, 60) });
    }

    const summarized = await summarizeAll(ollama, selected);
    stats.itemsSummarized = summarized.length;
    stats.itemsRejectedUngrounded = selected.length - summarized.length;

    for (const item of selected) {
      if (summarized.some((entry) => entry.dedupKey === item.dedupKey)) continue;
      persist({
        dedupKey: item.dedupKey,
        canonicalUrl: item.canonicalUrl,
        title: item.title,
        sourceId: item.sourceId,
        publishedAt: item.publishedAt,
        status: 'ungrounded',
        significance: item.judgement.significance,
      });
    }

    await ollama.shutdown();

    await deliver(summarized, store, stats, options.dryRun, quiet);

    stats.finishedAt = Date.now();
    if (!options.dryRun) store.recordRun(startedAt, stats.finishedAt, stats);
    return stats;
  } catch (error) {
    const message = describeError(error);
    stats.errors.push(message);
    log.error('pipeline failed', { error: message });
    stats.finishedAt = Date.now();
    try {
      store.recordRun(startedAt, stats.finishedAt, stats);
    } catch {
      /* store may be unusable */
    }
    throw error;
  } finally {
    try {
      await ollama.shutdown();
    } catch {
      /* best effort */
    }
    store.prune();
    store.close();
  }
}

function toPending(item: SummarizedItem): PendingRecord {
  return {
    dedupKey: item.dedupKey,
    headline: item.briefing.headline,
    body: item.briefing.body,
    whyItMatters: item.briefing.whyItMatters,
    sourceName: item.sourceName,
    corroboration: item.corroboration,
    significance: item.judgement.significance,
    grounding: item.groundingScore,
    publishedAt: item.publishedAt,
  };
}

function renderPending(entry: PendingRecord): string {
  return formatBriefing({
    sourceName: entry.sourceName,
    publishedAt: entry.publishedAt,
    corroboration: entry.corroboration,
    briefing: {
      headline: entry.headline,
      body: entry.body,
      whyItMatters: entry.whyItMatters,
    },
  } as unknown as SummarizedItem);
}

async function deliver(
  items: SummarizedItem[],
  store: Store,
  stats: RunStats,
  dryRun: boolean,
  quiet: boolean,
): Promise<void> {
  if (dryRun) {
    for (const item of items) {
      process.stdout.write(`\n${'-'.repeat(60)}\n${formatBriefing(item)}\n`);
    }
    process.stdout.write(`\n${'-'.repeat(60)}\n`);
    log.info('dry run, nothing sent', { messages: items.length, alreadyQueued: store.pendingCount() });
    return;
  }

  for (const item of items) {
    store.enqueue(toPending(item));
    store.recordItem({
      dedupKey: item.dedupKey,
      canonicalUrl: item.canonicalUrl,
      title: item.title,
      sourceId: item.sourceId,
      publishedAt: item.publishedAt,
      status: 'queued',
      significance: item.judgement.significance,
    });
    stats.itemsQueued += 1;
  }

  if (quiet) {
    if (items.length > 0) {
      log.info('quiet hours, holding briefings until the window opens', {
        queuedNow: items.length,
        queueDepth: store.pendingCount(),
      });
    }
    return;
  }

  const expired = store.prunePending(config.filter.queueMaxAgeHours);
  if (expired > 0) {
    log.info('dropped stale queued briefings', { expired, maxAgeHours: config.filter.queueMaxAgeHours });
  }

  const sentToday = store.countSentSince(Date.now() - ROLLING_DAY_MS);
  const budget = Math.min(config.filter.queueFlushPerRun, dailyRemaining(sentToday));
  const queueDepth = store.pendingCount();

  if (budget <= 0) {
    log.info('daily cap reached, queue held for later', { queueDepth, sentToday });
    return;
  }

  const batch = store.takePending(budget);
  if (batch.length === 0) {
    log.info('nothing to send this run');
    return;
  }

  if (queueDepth > batch.length) {
    log.info('sending part of the queue, the rest follows next run', {
      sending: batch.length,
      queueDepth,
    });
  }

  const client = new OpenWaClient();
  const connected = await client.isConnected();
  if (!connected) {
    throw new Error(
      'OpenWA session is not connected. Run "npm run login" and scan the QR code with the sending WhatsApp account.',
    );
  }

  for (const [index, entry] of batch.entries()) {
    try {
      const result = await client.sendText(renderPending(entry));
      store.recordSent(entry.dedupKey, entry.headline, result.messageId);
      store.removePending(entry.dedupKey);
      stats.itemsSent += 1;
      log.info('sent briefing', {
        messageId: result.messageId,
        significance: entry.significance,
        grounding: entry.grounding,
        heldFor: entry.queuedAt ? `${Math.round((Date.now() - entry.queuedAt) / 60_000)}m` : 'new',
        headline: entry.headline.slice(0, 70),
      });
    } catch (error) {
      const message = describeError(error);
      stats.errors.push(`send failed: ${message}`);
      log.error('failed to send briefing, leaving it queued', {
        error: message,
        headline: entry.headline.slice(0, 60),
      });
    }

    if (index < batch.length - 1 && config.whatsapp.gapBetweenMessagesMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, config.whatsapp.gapBetweenMessagesMs));
    }
  }
}
