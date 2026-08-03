import { Cron } from 'croner';
import { config } from './config.js';
import { log, describeError } from './logger.js';
import { inQuietHours, runPipeline } from './pipeline.js';
import { Store } from './store.js';

let running = false;
let stopping = false;
let pending = false;

async function tick(reason: string): Promise<void> {
  if (stopping) return;

  if (running) {
    pending = true;
    log.warn('previous run still in progress, coalescing this trigger', { reason });
    return;
  }

  if (inQuietHours()) {
    log.info('inside quiet hours, skipping run', {
      window: `${config.schedule.quietHoursStart}:00-${config.schedule.quietHoursEnd}:00`,
      timezone: config.timezone,
    });
    return;
  }

  running = true;
  try {
    const store = new Store();
    const fresh = store.isEmpty();
    store.close();

    if (fresh) {
      log.info('empty database, seeding backlog without sending');
      await runPipeline({ dryRun: false, seedOnly: true });
      return;
    }

    const stats = await runPipeline({ dryRun: false });
    log.info('run finished', {
      reason,
      seen: stats.itemsSeen,
      new: stats.itemsNew,
      candidates: stats.itemsPrefiltered,
      passed: stats.itemsPassed,
      sent: stats.itemsSent,
      durationMs: stats.finishedAt - stats.startedAt,
    });
  } catch (error) {
    log.error('run failed', { reason, error: describeError(error) });
  } finally {
    running = false;
    if (pending && !stopping) {
      pending = false;
      log.info('running coalesced trigger');
      void tick('coalesced');
    }
  }
}

function main(): void {
  log.info('newsfeedeer starting', {
    cron: config.schedule.cron,
    timezone: config.timezone,
    recipient: config.whatsapp.recipientChatId,
    judgeModel: config.ollama.judgeModel,
    writerModel: config.ollama.writerModel,
    cap: `${config.filter.maxMessagesPerRun}/run ${config.filter.maxMessagesPerDay}/day`,
  });

  const job = new Cron(config.schedule.cron, { timezone: config.timezone, protect: true }, () => {
    void tick('schedule');
  });

  const next = job.nextRun();
  log.info('scheduler armed', { nextRun: next ? next.toISOString() : 'unknown' });

  if (config.schedule.runOnStart) {
    void tick('startup');
  }

  const shutdown = (signal: string): void => {
    if (stopping) return;
    stopping = true;
    log.info('shutting down', { signal });
    job.stop();
    const deadline = Date.now() + 30_000;
    const wait = setInterval(() => {
      if (!running || Date.now() > deadline) {
        clearInterval(wait);
        process.exit(0);
      }
    }, 500);
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('unhandledRejection', (reason) => {
    log.error('unhandled rejection', { error: describeError(reason) });
  });
  process.on('uncaughtException', (error) => {
    log.error('uncaught exception', { error: describeError(error) });
  });
}

main();
