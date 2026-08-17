import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { config } from './config.js';
import { log, describeError } from './logger.js';
import { runPipeline, inQuietHours } from './pipeline.js';
import { Store } from './store.js';
import { Ollama } from './llm/ollama.js';
import { OpenWaClient } from './deliver/openwa.js';
import { FEEDS } from './ingest/feeds.js';

function usage(): void {
  process.stdout.write(`NewsFeedeer

Usage: newsfeedeer <command> [options]

Commands:
  run [--dry-run] [--limit N]   Run the pipeline once
  seed                          Mark the current backlog as seen without sending anything
  doctor                        Check configuration, Ollama, models and the OpenWA gateway
  login                         Create the OpenWA session and print the QR code to scan
  status                        Show session state, the queue, totals and recent sends
  test-message [text]           Send one test message to the configured recipient
  help                          Show this message
`);
}

async function doctor(): Promise<number> {
  let failures = 0;
  const line = (ok: boolean, label: string, detail = ''): void => {
    if (!ok) failures += 1;
    process.stdout.write(`${ok ? 'ok  ' : 'FAIL'}  ${label}${detail ? `  ${detail}` : ''}\n`);
  };

  process.stdout.write('Configuration\n');
  line(true, 'recipient', config.whatsapp.recipientChatId);
  line(true, 'sender', config.whatsapp.senderPhone);
  line(true, 'timezone', config.timezone);
  line(true, 'feeds configured', String(FEEDS.length));
  line(
    config.filter.minSignificance >= 1 && config.filter.maxMessagesPerDay >= 1,
    'thresholds',
    `significance>=${config.filter.minSignificance} cap=${config.filter.maxMessagesPerDay}/day`,
  );

  process.stdout.write('\nOllama\n');
  const ollama = new Ollama();
  const up = await ollama.isUp();
  line(up || config.ollama.manageLifecycle, 'reachable or manageable', up ? 'running' : 'will start on demand');
  try {
    await ollama.ensureUp();
    line(true, 'startup', 'ready');
    line(await ollama.hasModel(config.ollama.judgeModel), 'judge model', config.ollama.judgeModel);
    line(await ollama.hasModel(config.ollama.writerModel), 'writer model', config.ollama.writerModel);
  } catch (error) {
    line(false, 'startup', describeError(error));
  }
  await ollama.shutdown();

  process.stdout.write('\nOpenWA\n');
  const client = new OpenWaClient();
  const healthy = await client.health();
  line(healthy, 'gateway reachable', config.openwa.baseUrl);
  if (healthy) {
    try {
      const session = await client.status();
      if (!session) {
        line(false, 'session', `"${config.openwa.sessionName}" does not exist yet, run: npm run login`);
      } else {
        const connected = await client.isConnected();
        line(connected, 'session', `${session.name} status=${session.status} phone=${session.phone ?? 'none'}`);
        if (connected && session.phone) {
          const digits = session.phone.replace(/[^0-9]/g, '');
          line(
            digits.endsWith(config.whatsapp.senderPhone) || config.whatsapp.senderPhone.endsWith(digits),
            'sender matches WHATSAPP_FROM',
            `${digits} vs ${config.whatsapp.senderPhone}`,
          );
        }
      }
    } catch (error) {
      line(false, 'session', describeError(error));
    }
  }

  process.stdout.write('\nDatabase\n');
  const store = new Store();
  const totals = store.totals();
  line(true, 'totals', `items=${totals.items} sent=${totals.sent} runs=${totals.runs}`);
  store.close();

  process.stdout.write(`\n${failures === 0 ? 'All checks passed.' : `${failures} check(s) failed.`}\n`);
  return failures === 0 ? 0 : 1;
}

async function login(): Promise<number> {
  const client = new OpenWaClient();
  if (!(await client.health())) {
    process.stderr.write(`OpenWA gateway is not reachable at ${config.openwa.baseUrl}\n`);
    return 1;
  }

  await client.ensureSession();
  if (await client.isConnected()) {
    process.stdout.write('Session is already connected. Nothing to do.\n');
    return 0;
  }

  await client.startSession();
  process.stdout.write('Waiting for QR code...\n');

  for (let attempt = 0; attempt < 20; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    if (await client.isConnected()) {
      process.stdout.write('Connected.\n');
      return 0;
    }
    const qr = await client.getQr();
    if (!qr) continue;

    process.stdout.write(`\nOpen WhatsApp on ${config.whatsapp.senderPhone}, go to Linked Devices, and scan the QR.\n`);

    const dataUrl = qr.match(/^data:image\/(png|jpeg);base64,(.+)$/);
    if (dataUrl?.[2]) {
      mkdirSync(config.dataDir, { recursive: true });
      const file = resolve(config.dataDir, `qr.${dataUrl[1] === 'jpeg' ? 'jpg' : 'png'}`);
      writeFileSync(file, Buffer.from(dataUrl[2], 'base64'));
      process.stdout.write(`\nQR image saved to:\n  ${file}\n\nOpen that file, or open ${config.openwa.baseUrl} in a browser.\n\n`);
    } else {
      process.stdout.write(`\n${qr}\n\n`);
    }
    break;
  }

  process.stdout.write('Waiting for you to scan (up to 3 minutes)...\n');
  const connected = await client.waitUntilConnected(180_000);
  process.stdout.write(connected ? 'Connected.\n' : 'Timed out waiting for the scan.\n');
  return connected ? 0 : 1;
}

async function status(): Promise<number> {
  const client = new OpenWaClient();
  const healthy = await client.health();
  process.stdout.write(`gateway: ${healthy ? 'up' : 'down'} (${config.openwa.baseUrl})\n`);
  if (healthy) {
    const session = await client.status();
    process.stdout.write(
      session
        ? `session: ${session.name} status=${session.status} phone=${session.phone ?? 'none'}\n`
        : `session: "${config.openwa.sessionName}" not created yet\n`,
    );
  }

  const store = new Store();
  const totals = store.totals();
  process.stdout.write(`database: items=${totals.items} sent=${totals.sent} runs=${totals.runs}\n`);
  process.stdout.write(
    `quiet hours: ${config.schedule.quietHoursStart}:00-${config.schedule.quietHoursEnd}:00 ${config.timezone}` +
      ` (${inQuietHours() ? 'holding now' : 'delivering now'})\n`,
  );

  const queued = store.takePending(20);
  process.stdout.write(`queued: ${queued.length}\n`);
  for (const entry of queued) {
    const heldMinutes = entry.queuedAt ? Math.round((Date.now() - entry.queuedAt) / 60_000) : 0;
    process.stdout.write(`  [sig ${entry.significance}] held ${heldMinutes}m  ${entry.headline.slice(0, 68)}\n`);
  }

  const recent = store.recentSent(10);
  if (recent.length > 0) {
    process.stdout.write('\nrecent sends:\n');
    for (const entry of recent) {
      process.stdout.write(`  ${new Date(entry.sentAt).toISOString()}  ${entry.headline.slice(0, 80)}\n`);
    }
  }
  store.close();
  return 0;
}

async function testMessage(text: string): Promise<number> {
  const client = new OpenWaClient();
  if (!(await client.isConnected())) {
    process.stderr.write('Session is not connected. Run: npm run login\n');
    return 1;
  }
  const result = await client.sendText(text);
  process.stdout.write(`sent to ${config.whatsapp.recipientChatId} messageId=${result.messageId ?? 'unknown'}\n`);
  return 0;
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  const command = argv[0] ?? 'help';
  const flags = new Set(argv.filter((arg) => arg.startsWith('--')));
  const limitFlag = argv.find((arg) => arg.startsWith('--limit'));
  const limit = limitFlag ? Number.parseInt(limitFlag.split('=')[1] ?? argv[argv.indexOf(limitFlag) + 1] ?? '', 10) : undefined;

  switch (command) {
    case 'run': {
      const store = new Store();
      const fresh = store.isEmpty();
      store.close();

      if (fresh && !flags.has('--dry-run')) {
        log.info('first run detected, seeding backlog instead of sending 72 hours of history');
        await runPipeline({ dryRun: false, seedOnly: true });
        log.info('seed complete, the next run will send only genuinely new items');
        return 0;
      }

      const stats = await runPipeline({
        dryRun: flags.has('--dry-run'),
        limit: Number.isFinite(limit) ? limit : undefined,
      });
      log.info('run finished', {
        seen: stats.itemsSeen,
        new: stats.itemsNew,
        candidates: stats.itemsPrefiltered,
        judged: stats.itemsJudged,
        passed: stats.itemsPassed,
        summarized: stats.itemsSummarized,
        sent: stats.itemsSent,
        durationMs: stats.finishedAt - stats.startedAt,
      });
      return 0;
    }
    case 'seed': {
      const stats = await runPipeline({ dryRun: false, seedOnly: true });
      log.info('seeded', { items: stats.itemsNew });
      return 0;
    }
    case 'doctor':
      return doctor();
    case 'login':
      return login();
    case 'status':
      return status();
    case 'test-message':
      return testMessage(argv.slice(1).join(' ') || 'NewsFeedeer test message. If you can read this, delivery works.');
    case 'help':
    case '--help':
    case '-h':
      usage();
      return 0;
    default:
      process.stderr.write(`Unknown command: ${command}\n\n`);
      usage();
      return 1;
  }
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error: unknown) => {
    log.error('fatal', { error: describeError(error) });
    process.exitCode = 1;
  });
