import { readFileSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
export const projectRoot = resolve(here, '..');

function loadDotEnv(): void {
  const path = resolve(projectRoot, '.env');
  if (!existsSync(path)) return;
  const text = readFileSync(path, 'utf8');
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (key in process.env) continue;
    let value = line.slice(eq + 1).trim();
    if (value.length >= 2) {
      const first = value[0];
      const last = value[value.length - 1];
      if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
        value = value.slice(1, -1);
      }
    }
    process.env[key] = value;
  }
}

loadDotEnv();

class ConfigError extends Error {}

function str(key: string, fallback?: string): string {
  const value = process.env[key];
  if (value === undefined || value === '') {
    if (fallback !== undefined) return fallback;
    throw new ConfigError(`Missing required environment variable ${key}`);
  }
  return value;
}

function int(key: string, fallback: number, min: number, max: number): number {
  const raw = process.env[key];
  if (raw === undefined || raw === '') return fallback;
  const value = Number.parseInt(raw, 10);
  if (!Number.isFinite(value)) {
    throw new ConfigError(`Environment variable ${key} must be an integer, got "${raw}"`);
  }
  if (value < min || value > max) {
    throw new ConfigError(`Environment variable ${key} must be between ${min} and ${max}, got ${value}`);
  }
  return value;
}

function num(key: string, fallback: number, min: number, max: number): number {
  const raw = process.env[key];
  if (raw === undefined || raw === '') return fallback;
  const value = Number.parseFloat(raw);
  if (!Number.isFinite(value)) {
    throw new ConfigError(`Environment variable ${key} must be a number, got "${raw}"`);
  }
  if (value < min || value > max) {
    throw new ConfigError(`Environment variable ${key} must be between ${min} and ${max}, got ${value}`);
  }
  return value;
}

function bool(key: string, fallback: boolean): boolean {
  const raw = process.env[key];
  if (raw === undefined || raw === '') return fallback;
  const lowered = raw.trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(lowered)) return true;
  if (['0', 'false', 'no', 'off'].includes(lowered)) return false;
  throw new ConfigError(`Environment variable ${key} must be a boolean, got "${raw}"`);
}

export function normalisePhone(input: string, label: string): string {
  const digits = input.replace(/[^0-9]/g, '');
  if (digits.length < 8 || digits.length > 15) {
    throw new ConfigError(
      `${label} must be a full international number with country code and no leading plus once normalised, got "${input}"`,
    );
  }
  return digits;
}

export function toChatId(phoneDigits: string): string {
  return `${phoneDigits}@c.us`;
}

const recipientPhone = normalisePhone(str('WHATSAPP_TO'), 'WHATSAPP_TO');
const senderPhone = normalisePhone(str('WHATSAPP_FROM'), 'WHATSAPP_FROM');

export const config = {
  timezone: str('TIMEZONE', 'Asia/Kolkata'),
  dataDir: resolve(projectRoot, str('DATA_DIR', 'data')),
  logLevel: str('LOG_LEVEL', 'info') as 'debug' | 'info' | 'warn' | 'error',

  openwa: {
    baseUrl: str('OPENWA_BASE_URL', 'http://127.0.0.1:2785').replace(/\/+$/, ''),
    apiKey: str('OPENWA_API_KEY'),
    sessionName: str('OPENWA_SESSION', 'newsfeedeer'),
    requestTimeoutMs: int('OPENWA_TIMEOUT_MS', 30_000, 1_000, 120_000),
  },

  whatsapp: {
    senderPhone,
    recipientPhone,
    recipientChatId: toChatId(recipientPhone),
    gapBetweenMessagesMs: int('WHATSAPP_GAP_MS', 4_000, 0, 120_000),
  },

  ollama: {
    baseUrl: str('OLLAMA_BASE_URL', 'http://127.0.0.1:11434').replace(/\/+$/, ''),
    judgeModel: str('OLLAMA_JUDGE_MODEL', 'qwen3:4b'),
    writerModel: str('OLLAMA_WRITER_MODEL', 'qwen3:8b'),
    requestTimeoutMs: int('OLLAMA_TIMEOUT_MS', 180_000, 10_000, 900_000),
    manageLifecycle: bool('OLLAMA_MANAGE_LIFECYCLE', true),
    startupTimeoutMs: int('OLLAMA_STARTUP_TIMEOUT_MS', 60_000, 5_000, 300_000),
    binary: str('OLLAMA_BINARY', 'ollama'),
    numCtx: int('OLLAMA_NUM_CTX', 8_192, 2_048, 131_072),
  },

  ingest: {
    feedTimeoutMs: int('FEED_TIMEOUT_MS', 20_000, 1_000, 120_000),
    feedConcurrency: int('FEED_CONCURRENCY', 8, 1, 32),
    articleTimeoutMs: int('ARTICLE_TIMEOUT_MS', 25_000, 1_000, 120_000),
    articleConcurrency: int('ARTICLE_CONCURRENCY', 4, 1, 16),
    maxItemAgeHours: int('MAX_ITEM_AGE_HOURS', 72, 1, 720),
    maxBodyChars: int('MAX_BODY_CHARS', 14_000, 1_000, 60_000),
    userAgent: str(
      'USER_AGENT',
      'NewsFeedeer/0.9 (+https://github.com/im-udittt/NewsFeedeer) personal-feed-reader',
    ),
  },

  filter: {
    maxCandidatesPerRun: int('MAX_CANDIDATES_PER_RUN', 20, 1, 200),
    maxPerSourcePerRun: int('MAX_PER_SOURCE_PER_RUN', 3, 1, 50),
    minPrefilterScore: num('MIN_PREFILTER_SCORE', 2.0, 0, 100),
    minSignificance: num('MIN_SIGNIFICANCE', 7.0, 0, 10),
    maxMessagesPerRun: int('MAX_MESSAGES_PER_RUN', 5, 1, 50),
    maxMessagesPerDay: int('MAX_MESSAGES_PER_DAY', 16, 1, 100),
    minGroundingScore: num('MIN_GROUNDING_SCORE', 0.8, 0, 1),
    queueMaxAgeHours: int('QUEUE_MAX_AGE_HOURS', 36, 1, 336),
    queueFlushPerRun: int('QUEUE_FLUSH_PER_RUN', 6, 1, 50),
  },

  schedule: {
    cron: str('SCHEDULE_CRON', '0 */2 * * *'),
    runOnStart: bool('RUN_ON_START', true),
    quietHoursStart: int('QUIET_HOURS_START', 19, 0, 23),
    quietHoursEnd: int('QUIET_HOURS_END', 6, 0, 23),
    quietHoursEnabled: bool('QUIET_HOURS_ENABLED', true),
  },
} as const;

export type Config = typeof config;
