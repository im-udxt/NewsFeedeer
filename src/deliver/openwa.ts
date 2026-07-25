import { config, toChatId } from '../config.js';
import { log, describeError } from '../logger.js';

export class OpenWaError extends Error {
  readonly status: number;
  constructor(message: string, status = 0) {
    super(message);
    this.status = status;
  }
}

export type SessionStatus =
  | 'CONNECTED'
  | 'DISCONNECTED'
  | 'STARTING'
  | 'SCAN_QR'
  | 'STOPPED'
  | 'FAILED'
  | string;

export interface SessionInfo {
  id: string;
  name: string;
  status: SessionStatus;
  phone: string | null;
  pushName: string | null;
}

export interface SendResult {
  messageId: string | null;
  timestamp: number | null;
}

const CONNECTED_STATES = new Set(['ready', 'connected', 'working', 'authenticated']);

export function isConnectedStatus(status: string | undefined | null): boolean {
  if (!status) return false;
  return CONNECTED_STATES.has(String(status).trim().toLowerCase());
}

export class OpenWaClient {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly sessionName: string;
  private sessionId: string | null = null;

  constructor() {
    this.baseUrl = config.openwa.baseUrl;
    this.apiKey = config.openwa.apiKey;
    this.sessionName = config.openwa.sessionName;
  }

  private async request<T>(
    method: string,
    path: string,
    body?: unknown,
    allowStatuses: number[] = [],
  ): Promise<{ status: number; data: T | null }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), config.openwa.requestTimeoutMs);

    try {
      const response = await fetch(`${this.baseUrl}${path}`, {
        method,
        headers: {
          'X-API-Key': this.apiKey,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      });

      const text = await response.text();
      let data: T | null = null;
      if (text) {
        try {
          data = JSON.parse(text) as T;
        } catch {
          data = null;
        }
      }

      if (!response.ok && !allowStatuses.includes(response.status)) {
        throw new OpenWaError(
          `${method} ${path} failed with HTTP ${response.status}: ${text.slice(0, 300)}`,
          response.status,
        );
      }

      return { status: response.status, data };
    } catch (error) {
      if (error instanceof OpenWaError) throw error;
      throw new OpenWaError(`${method} ${path} failed: ${describeError(error)}`);
    } finally {
      clearTimeout(timer);
    }
  }

  async health(): Promise<boolean> {
    try {
      const { status } = await this.request('GET', '/api/health', undefined, [200, 503]);
      return status === 200;
    } catch {
      return false;
    }
  }

  async listSessions(): Promise<SessionInfo[]> {
    const { data } = await this.request<SessionInfo[] | { data?: SessionInfo[]; items?: SessionInfo[] }>(
      'GET',
      '/api/sessions',
    );
    if (Array.isArray(data)) return data;
    if (data && Array.isArray(data.data)) return data.data;
    if (data && Array.isArray(data.items)) return data.items;
    return [];
  }

  async findSession(): Promise<SessionInfo | null> {
    const sessions = await this.listSessions();
    const match = sessions.find((session) => session.name === this.sessionName);
    if (match) this.sessionId = match.id;
    return match ?? null;
  }

  async ensureSession(): Promise<SessionInfo> {
    const existing = await this.findSession();
    if (existing) return existing;

    log.info('creating openwa session', { name: this.sessionName });
    const { data } = await this.request<SessionInfo>('POST', '/api/sessions', { name: this.sessionName });
    if (!data?.id) throw new OpenWaError('Session creation returned no id');
    this.sessionId = data.id;
    return data;
  }

  async startSession(): Promise<void> {
    const session = await this.ensureSession();
    if (isConnectedStatus(session.status)) return;
    await this.request('POST', `/api/sessions/${session.id}/start`, undefined, [200, 201, 409]);
  }

  async getQr(): Promise<string | null> {
    const session = await this.ensureSession();
    const { data } = await this.request<{ qrCode?: string; status?: string }>(
      'GET',
      `/api/sessions/${session.id}/qr`,
      undefined,
      [200, 404, 409],
    );
    return data?.qrCode ?? null;
  }

  async status(): Promise<SessionInfo | null> {
    const session = await this.findSession();
    if (!session) return null;
    const { data } = await this.request<SessionInfo>('GET', `/api/sessions/${session.id}`);
    return data ?? session;
  }

  async isConnected(): Promise<boolean> {
    const session = await this.status();
    return session !== null && isConnectedStatus(session.status);
  }

  async waitUntilConnected(timeoutMs: number, pollMs = 3_000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await this.isConnected()) return true;
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
    return false;
  }

  async sendText(text: string): Promise<SendResult> {
    const chatId = toChatId(config.whatsapp.recipientPhone);
    if (chatId !== config.whatsapp.recipientChatId) {
      throw new OpenWaError('Refusing to send: resolved chat id does not match the configured recipient');
    }

    const session = await this.ensureSession();
    const maxAttempts = 3;
    let lastError: unknown;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        const { data } = await this.request<{ messageId?: string; timestamp?: number }>(
          'POST',
          `/api/sessions/${session.id}/messages/send-text`,
          { chatId, text, linkPreview: false },
        );
        return { messageId: data?.messageId ?? null, timestamp: data?.timestamp ?? null };
      } catch (error) {
        lastError = error;
        const status = error instanceof OpenWaError ? error.status : 0;
        const retryable = status === 0 || status === 429 || status >= 500;
        if (!retryable || attempt === maxAttempts) break;
        const backoff = 2_000 * attempt;
        log.warn('send failed, retrying', { attempt, backoff, error: describeError(error) });
        await new Promise((resolve) => setTimeout(resolve, backoff));
      }
    }

    throw lastError instanceof OpenWaError ? lastError : new OpenWaError(describeError(lastError));
  }
}
