import { spawn, type ChildProcess } from 'node:child_process';
import { config } from '../config.js';
import { log, describeError } from '../logger.js';

export interface GenerateOptions {
  model: string;
  prompt: string;
  system?: string;
  schema?: Record<string, unknown>;
  temperature?: number;
  maxTokens?: number;
  keepAlive?: string | number;
}

interface OllamaResponse {
  response?: string;
  done?: boolean;
  error?: string;
}

export class OllamaError extends Error {}

export class Ollama {
  private startedByUs: ChildProcess | null = null;
  private readonly loadedModels = new Set<string>();
  private exitHookInstalled = false;

  async isUp(): Promise<boolean> {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 3_000);
      const response = await fetch(`${config.ollama.baseUrl}/api/version`, { signal: controller.signal });
      clearTimeout(timer);
      return response.ok;
    } catch {
      return false;
    }
  }

  async ensureUp(): Promise<void> {
    if (await this.isUp()) {
      log.debug('ollama already running');
      return;
    }

    if (!config.ollama.manageLifecycle) {
      throw new OllamaError(
        `Ollama is not reachable at ${config.ollama.baseUrl} and OLLAMA_MANAGE_LIFECYCLE is disabled`,
      );
    }

    log.info('starting ollama on demand', { binary: config.ollama.binary });
    const child = spawn(config.ollama.binary, ['serve'], {
      stdio: 'ignore',
      detached: false,
      env: process.env,
    });

    child.on('error', (error) => {
      log.error('failed to spawn ollama', { error: describeError(error) });
    });

    this.startedByUs = child;
    this.installExitHook();

    const deadline = Date.now() + config.ollama.startupTimeoutMs;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 700));
      if (child.exitCode !== null) {
        this.startedByUs = null;
        throw new OllamaError(`ollama serve exited immediately with code ${child.exitCode}`);
      }
      if (await this.isUp()) {
        log.info('ollama ready');
        return;
      }
    }

    this.stopServer();
    throw new OllamaError(`Ollama did not become ready within ${config.ollama.startupTimeoutMs}ms`);
  }

  private installExitHook(): void {
    if (this.exitHookInstalled) return;
    this.exitHookInstalled = true;
    const handler = () => this.stopServer();
    process.once('exit', handler);
    process.once('SIGINT', handler);
    process.once('SIGTERM', handler);
  }

  private async residentModels(): Promise<string[]> {
    try {
      const response = await fetch(`${config.ollama.baseUrl}/api/ps`);
      if (!response.ok) return [];
      const payload = (await response.json()) as { models?: Array<{ name?: string; model?: string }> };
      return (payload.models ?? []).map((entry) => entry.name ?? entry.model ?? '').filter(Boolean);
    } catch {
      return [];
    }
  }

  private async waitUntilEvicted(model: string, timeoutMs = 30_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const resident = await this.residentModels();
      if (!resident.includes(model)) return;
      await new Promise((resolve) => setTimeout(resolve, 400));
    }
    log.warn('model still resident after unload request', { model });
  }

  private async releaseOtherModels(keep: string): Promise<void> {
    const stale = new Set([...this.loadedModels].filter((model) => model && model !== keep));

    for (const model of stale) {
      try {
        await fetch(`${config.ollama.baseUrl}/api/generate`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ model, keep_alive: 0 }),
        });
        await this.waitUntilEvicted(model);
        log.debug('released model to free memory', { model, for: keep });
      } catch (error) {
        log.debug('model release failed', { model, error: describeError(error) });
      }
      this.loadedModels.delete(model);
    }
  }

  async generate(options: GenerateOptions): Promise<string> {
    const maxAttempts = 3;
    let lastError: unknown;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        return await this.generateOnce(options);
      } catch (error) {
        lastError = error;
        const message = describeError(error).toLowerCase();
        const transient =
          message.includes('cuda') ||
          message.includes('terminated') ||
          message.includes('out of memory') ||
          message.includes('http 500') ||
          message.includes('http 503');
        if (!transient || attempt === maxAttempts) break;
        log.debug('retrying generation after transient model error', { attempt, model: options.model });
        await this.forceEvictAll();
        await new Promise((resolve) => setTimeout(resolve, 2_000 * attempt));
      }
    }

    throw lastError instanceof OllamaError ? lastError : new OllamaError(describeError(lastError));
  }

  private async forceEvictAll(): Promise<void> {
    for (const model of [...this.loadedModels]) {
      try {
        await fetch(`${config.ollama.baseUrl}/api/generate`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ model, keep_alive: 0 }),
        });
        await this.waitUntilEvicted(model);
      } catch {
        /* best effort */
      }
      this.loadedModels.delete(model);
    }
  }

  private async generateOnce(options: GenerateOptions): Promise<string> {
    await this.ensureUp();
    await this.releaseOtherModels(options.model);

    const body: Record<string, unknown> = {
      model: options.model,
      prompt: options.prompt,
      stream: false,
      think: false,
      keep_alive: options.keepAlive ?? '5m',
      options: {
        temperature: options.temperature ?? 0,
        top_p: options.temperature === undefined || options.temperature === 0 ? 1 : 0.9,
        top_k: 40,
        seed: 42,
        num_ctx: config.ollama.numCtx,
        num_predict: options.maxTokens ?? 1_024,
        repeat_penalty: 1.05,
      },
    };
    if (options.system) body['system'] = options.system;
    if (options.schema) body['format'] = options.schema;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), config.ollama.requestTimeoutMs);

    try {
      const response = await fetch(`${config.ollama.baseUrl}/api/generate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      if (!response.ok) {
        const detail = await response.text().catch(() => '');
        throw new OllamaError(`Ollama HTTP ${response.status}: ${detail.slice(0, 300)}`);
      }

      const payload = (await response.json()) as OllamaResponse;
      if (payload.error) throw new OllamaError(payload.error);
      this.loadedModels.add(options.model);
      return (payload.response ?? '').trim();
    } catch (error) {
      if (error instanceof OllamaError) throw error;
      throw new OllamaError(describeError(error));
    } finally {
      clearTimeout(timer);
    }
  }

  async generateJson<T>(options: GenerateOptions & { schema: Record<string, unknown> }): Promise<T> {
    const raw = await this.generate(options);
    return parseJsonStrict<T>(raw);
  }

  async hasModel(model: string): Promise<boolean> {
    try {
      const response = await fetch(`${config.ollama.baseUrl}/api/tags`);
      if (!response.ok) return false;
      const payload = (await response.json()) as { models?: Array<{ name?: string }> };
      const names = (payload.models ?? []).map((entry) => entry.name ?? '');
      return names.some((name) => name === model || name.split(':')[0] === model.split(':')[0]);
    } catch {
      return false;
    }
  }

  async unloadModels(): Promise<void> {
    for (const model of this.loadedModels) {
      try {
        await fetch(`${config.ollama.baseUrl}/api/generate`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ model, keep_alive: 0 }),
        });
        log.debug('unloaded model', { model });
      } catch (error) {
        log.debug('model unload failed', { model, error: describeError(error) });
      }
    }
    this.loadedModels.clear();
  }

  private stopServer(): void {
    const child = this.startedByUs;
    if (!child || child.exitCode !== null) return;
    try {
      child.kill('SIGTERM');
      log.info('stopped ollama that we started');
    } catch (error) {
      log.debug('failed to stop ollama', { error: describeError(error) });
    }
    this.startedByUs = null;
  }

  async shutdown(): Promise<void> {
    await this.unloadModels();
    this.stopServer();
  }
}

export function parseJsonStrict<T>(raw: string): T {
  let text = raw.trim();

  text = text.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();

  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence && fence[1]) text = fence[1].trim();

  try {
    return JSON.parse(text) as T;
  } catch {
    /* fall through to bracket scan */
  }

  const start = text.search(/[[{]/);
  if (start === -1) throw new OllamaError(`Model returned no JSON: ${raw.slice(0, 200)}`);

  const opening = text[start];
  const closing = opening === '{' ? '}' : ']';
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let index = start; index < text.length; index += 1) {
    const char = text[index];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (char === '\\') {
      escaped = true;
      continue;
    }
    if (char === '"') {
      inString = !inString;
      continue;
    }
    if (inString) continue;
    if (char === opening) depth += 1;
    else if (char === closing) {
      depth -= 1;
      if (depth === 0) {
        const candidate = text.slice(start, index + 1);
        try {
          return JSON.parse(candidate) as T;
        } catch (error) {
          throw new OllamaError(`Malformed JSON from model: ${describeError(error)}`);
        }
      }
    }
  }

  const repaired = repairTruncatedJson(text.slice(start));
  if (repaired !== null) {
    try {
      return JSON.parse(repaired) as T;
    } catch {
      /* repair did not produce valid JSON */
    }
  }

  throw new OllamaError(`Unterminated JSON from model: ${raw.slice(0, 200)}`);
}

export function repairTruncatedJson(fragment: string): string | null {
  const stack: string[] = [];
  let inString = false;
  let escaped = false;
  let lastComplete = -1;

  for (let index = 0; index < fragment.length; index += 1) {
    const char = fragment[index];

    if (escaped) {
      escaped = false;
      continue;
    }
    if (char === '\\') {
      if (inString) escaped = true;
      continue;
    }
    if (char === '"') {
      inString = !inString;
      continue;
    }
    if (inString) continue;

    if (char === '{' || char === '[') stack.push(char);
    else if (char === '}' || char === ']') stack.pop();

    if (stack.length > 0 && (char === ',' || char === '}' || char === ']')) lastComplete = index;
  }

  if (stack.length === 0 && !inString) return null;

  let body = fragment;

  if (inString) {
    if (escaped) body = body.slice(0, -1);
    body += '"';
  } else if (lastComplete >= 0) {
    const tail = body.slice(lastComplete + 1).trim();
    if (tail.length > 0 && !/^[}\]]/.test(tail)) body = body.slice(0, lastComplete + 1);
  }

  body = body.replace(/,\s*$/, '');

  for (let index = stack.length - 1; index >= 0; index -= 1) {
    body += stack[index] === '{' ? '}' : ']';
  }

  return body;
}
