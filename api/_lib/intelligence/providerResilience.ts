/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * FatosBR V2.6.1.1 — Camada de Resiliência de Provedores Externos de Notícias
 *
 * Recursos:
 * - Detecção explícita de HTTP 429 (rate limit / quota) e erros transitórios 5xx/rede.
 * - Respeito estrito ao cabeçalho `Retry-After` (segundos ou data HTTP).
 * - Backoff exponencial com jitter limitado para caber no budget de Serverless Functions.
 * - Cooldown temporário por provedor após 429 (evita rajadas repetidas que desperdiçam cota).
 * - Deduplicação de requisições em cache em memória de curta duração (TTL configurável).
 * - Validação SSRF obrigatória via `isAllowedDomain` e sanitização de segredos em logs/erros.
 */

import { isAllowedDomain } from '../common.js';

export type NewsProviderId = 'gnews' | 'newsapi' | 'worldnews';
export type NewsProviderHealthState = 'HEALTHY' | 'COOLDOWN' | 'DEGRADED' | 'UNCONFIGURED';

export interface ProviderRunTelemetry {
  configured: boolean;
  count: number;
  requestsAttempted: number;
  requestsSucceeded: number;
  retriesExecuted: number;
  rateLimited429Count: number;
  cacheHits: number;
  failuresCount: number;
  lastHttpStatus: number | null;
  httpStatuses: number[];
  state: NewsProviderHealthState;
  cooldownUntil: string | null;
  nextAllowedAttemptAt: string | null;
  retryAfterSeconds: number | null;
  durationMs: number;
  error?: string;
}

export interface ProviderCooldownEntry {
  untilMs: number;
  reason: string;
  lastHttpStatus: number;
  retryAfterSeconds: number;
}

interface ProviderCacheEntry<T> {
  expiresAtMs: number;
  data: T;
}

const cooldownStore = new Map<NewsProviderId, ProviderCooldownEntry>();
const responseCacheStore = new Map<string, ProviderCacheEntry<any>>();

export function resetProviderResilienceState(): void {
  cooldownStore.clear();
  responseCacheStore.clear();
}

export function getProviderCooldownSnapshot(nowMs: number = Date.now()): Record<
  NewsProviderId,
  {
    inCooldown: boolean;
    cooldownUntil: string | null;
    remainingSeconds: number;
    lastHttpStatus: number | null;
    reason: string | null;
  }
> {
  const providers: NewsProviderId[] = ['gnews', 'newsapi', 'worldnews'];
  const out = {} as Record<
    NewsProviderId,
    {
      inCooldown: boolean;
      cooldownUntil: string | null;
      remainingSeconds: number;
      lastHttpStatus: number | null;
      reason: string | null;
    }
  >;

  for (const p of providers) {
    const entry = cooldownStore.get(p);
    if (entry && entry.untilMs > nowMs) {
      out[p] = {
        inCooldown: true,
        cooldownUntil: new Date(entry.untilMs).toISOString(),
        remainingSeconds: Math.max(1, Math.ceil((entry.untilMs - nowMs) / 1000)),
        lastHttpStatus: entry.lastHttpStatus,
        reason: entry.reason,
      };
    } else {
      if (entry && entry.untilMs <= nowMs) cooldownStore.delete(p);
      out[p] = {
        inCooldown: false,
        cooldownUntil: null,
        remainingSeconds: 0,
        lastHttpStatus: null,
        reason: null,
      };
    }
  }
  return out;
}

export function sanitizeProviderErrorMessage(raw: string): string {
  return String(raw || '')
    .replace(/([?&](?:apikey|apiKey|api-key|token|key)=)[^&\s]+/gi, '$1[REDACTED]')
    .slice(0, 240);
}

/**
 * Converte cabeçalho `Retry-After` (segundos inteiros ou data HTTP RFC 7231) em ms seguros [1000, 900000].
 */
export function parseRetryAfterMs(
  retryAfterHeader: string | null | undefined,
  nowMs: number = Date.now()
): number | null {
  const raw = String(retryAfterHeader || '').trim();
  if (!raw) return null;

  if (/^\d+$/.test(raw)) {
    const seconds = Number(raw);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.max(1000, Math.min(900_000, seconds * 1000));
    }
  }

  const parsedDate = Date.parse(raw);
  if (Number.isFinite(parsedDate)) {
    const diff = parsedDate - nowMs;
    if (diff > 0) {
      return Math.max(1000, Math.min(900_000, diff));
    }
    return 1000;
  }

  return null;
}

export function computeExponentialBackoffMs(
  attemptIndex: number,
  options?: {
    baseDelayMs?: number;
    maxDelayMs?: number;
    randomFn?: () => number;
  }
): number {
  const base = Math.max(50, options?.baseDelayMs ?? 300);
  const maxDelay = Math.max(base, options?.maxDelayMs ?? 3000);
  const exp = Math.min(maxDelay, base * Math.pow(2, Math.max(0, attemptIndex)));
  const rand = (options?.randomFn || Math.random)();
  const jitter = Math.round(exp * 0.25 * Math.max(0, Math.min(1, rand)));
  return Math.min(maxDelay, exp + jitter);
}

export interface ResilientFetchOptions {
  provider: NewsProviderId;
  url: string;
  cacheKey?: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
  maxRetries?: number;
  maxInlineRetryWaitMs?: number;
  defaultCooldownMsOn429?: number;
  cacheTtlMs?: number;
  fetchFn?: typeof fetch;
  sleepFn?: (ms: number) => Promise<void>;
  nowFn?: () => number;
  randomFn?: () => number;
}

export interface ResilientFetchOutcome<T = any> {
  ok: boolean;
  fromCache: boolean;
  skippedByCooldown: boolean;
  httpStatus: number | null;
  httpStatuses: number[];
  attempts: number;
  retriesExecuted: number;
  rateLimited429Count: number;
  retryAfterSeconds: number | null;
  cooldownUntil: string | null;
  data: T | null;
  error?: string;
  durationMs: number;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function executeResilientProviderJsonFetch<T = any>(
  opts: ResilientFetchOptions
): Promise<ResilientFetchOutcome<T>> {
  const nowFn = opts.nowFn || (() => Date.now());
  const sleepFn = opts.sleepFn || defaultSleep;
  const fetchFn = opts.fetchFn || fetch;
  const tStart = nowFn();

  const maxRetries = Math.max(0, Math.min(3, opts.maxRetries ?? 2));
  const maxInlineRetryWaitMs = opts.maxInlineRetryWaitMs ?? 2500;
  const defaultCooldownMsOn429 = opts.defaultCooldownMsOn429 ?? 120_000;
  const cacheTtlMs = opts.cacheTtlMs ?? 120_000;

  if (!isAllowedDomain(opts.url)) {
    return {
      ok: false,
      fromCache: false,
      skippedByCooldown: false,
      httpStatus: null,
      httpStatuses: [],
      attempts: 0,
      retriesExecuted: 0,
      rateLimited429Count: 0,
      retryAfterSeconds: null,
      cooldownUntil: null,
      data: null,
      error: `SSRF_BLOCKED_DOMAIN (${opts.provider})`,
      durationMs: Math.max(0, nowFn() - tStart),
    };
  }

  // 1. Cache de deduplicação de curto prazo (evita queimar cota em rajadas repetidas)
  if (opts.cacheKey && cacheTtlMs > 0) {
    const cached = responseCacheStore.get(opts.cacheKey);
    if (cached && cached.expiresAtMs > nowFn()) {
      return {
        ok: true,
        fromCache: true,
        skippedByCooldown: false,
        httpStatus: 200,
        httpStatuses: [],
        attempts: 0,
        retriesExecuted: 0,
        rateLimited429Count: 0,
        retryAfterSeconds: null,
        cooldownUntil: null,
        data: cached.data as T,
        durationMs: Math.max(0, nowFn() - tStart),
      };
    }
    if (cached) responseCacheStore.delete(opts.cacheKey);
  }

  // 2. Cooldown ativo (respeita 429 recente sem desperdiçar cota)
  const existingCooldown = cooldownStore.get(opts.provider);
  if (existingCooldown && existingCooldown.untilMs > nowFn()) {
    return {
      ok: false,
      fromCache: false,
      skippedByCooldown: true,
      httpStatus: existingCooldown.lastHttpStatus,
      httpStatuses: [],
      attempts: 0,
      retriesExecuted: 0,
      rateLimited429Count: 0,
      retryAfterSeconds: existingCooldown.retryAfterSeconds,
      cooldownUntil: new Date(existingCooldown.untilMs).toISOString(),
      data: null,
      error: `COOLDOWN_ACTIVE: Provedor ${opts.provider} temporariamente limitado até ${new Date(existingCooldown.untilMs).toISOString()}`,
      durationMs: Math.max(0, nowFn() - tStart),
    };
  }
  if (existingCooldown && existingCooldown.untilMs <= nowFn()) {
    cooldownStore.delete(opts.provider);
  }

  const httpStatuses: number[] = [];
  let attempts = 0;
  let retriesExecuted = 0;
  let rateLimited429Count = 0;
  let lastHttpStatus: number | null = null;
  let lastRetryAfterSec: number | null = null;
  let lastError: string | undefined;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    attempts++;
    try {
      const ctrl = new AbortController();
      const to = setTimeout(() => ctrl.abort(), opts.timeoutMs ?? 6000);
      let res: Response;
      try {
        res = await fetchFn(opts.url, {
          signal: ctrl.signal,
          headers: opts.headers,
        });
      } finally {
        clearTimeout(to);
      }

      lastHttpStatus = res.status;
      httpStatuses.push(res.status);

      if (res.ok) {
        const json = (await res.json()) as T;
        if (opts.cacheKey && cacheTtlMs > 0) {
          responseCacheStore.set(opts.cacheKey, {
            expiresAtMs: nowFn() + cacheTtlMs,
            data: json,
          });
        }
        return {
          ok: true,
          fromCache: false,
          skippedByCooldown: false,
          httpStatus: res.status,
          httpStatuses,
          attempts,
          retriesExecuted,
          rateLimited429Count,
          retryAfterSeconds: null,
          cooldownUntil: null,
          data: json,
          durationMs: Math.max(0, nowFn() - tStart),
        };
      }

      if (res.status === 429) {
        rateLimited429Count++;
        const headerRetryMs = parseRetryAfterMs(res.headers?.get?.('retry-after'), nowFn());
        const cooldownMs = headerRetryMs ?? defaultCooldownMsOn429;
        lastRetryAfterSec = Math.ceil(cooldownMs / 1000);

        // Se Retry-After for maior que o limite seguro inline (ou esgotou tentativas), entra em cooldown imediato
        if (headerRetryMs !== null && headerRetryMs > maxInlineRetryWaitMs) {
          const untilMs = nowFn() + cooldownMs;
          cooldownStore.set(opts.provider, {
            untilMs,
            reason: `HTTP 429 (Retry-After ${lastRetryAfterSec}s)`,
            lastHttpStatus: 429,
            retryAfterSeconds: lastRetryAfterSec,
          });
          return {
            ok: false,
            fromCache: false,
            skippedByCooldown: false,
            httpStatus: 429,
            httpStatuses,
            attempts,
            retriesExecuted,
            rateLimited429Count,
            retryAfterSeconds: lastRetryAfterSec,
            cooldownUntil: new Date(untilMs).toISOString(),
            data: null,
            error: `HTTP 429 (rate limit, cooldown até ${new Date(untilMs).toISOString()})`,
            durationMs: Math.max(0, nowFn() - tStart),
          };
        }

        lastError = `HTTP 429 (rate limit)`;
        if (attempt < maxRetries) {
          const delayMs =
            headerRetryMs !== null
              ? Math.min(maxInlineRetryWaitMs, headerRetryMs)
              : computeExponentialBackoffMs(attempt, {
                  baseDelayMs: 350,
                  maxDelayMs: maxInlineRetryWaitMs,
                  randomFn: opts.randomFn,
                });
          retriesExecuted++;
          await sleepFn(delayMs);
          continue;
        }

        const untilMs = nowFn() + cooldownMs;
        cooldownStore.set(opts.provider, {
          untilMs,
          reason: `HTTP 429 após ${attempts} tentativa(s)`,
          lastHttpStatus: 429,
          retryAfterSeconds: lastRetryAfterSec,
        });
        return {
          ok: false,
          fromCache: false,
          skippedByCooldown: false,
          httpStatus: 429,
          httpStatuses,
          attempts,
          retriesExecuted,
          rateLimited429Count,
          retryAfterSeconds: lastRetryAfterSec,
          cooldownUntil: new Date(untilMs).toISOString(),
          data: null,
          error: `HTTP 429 após ${attempts} tentativa(s) (cooldown ${lastRetryAfterSec}s)`,
          durationMs: Math.max(0, nowFn() - tStart),
        };
      }

      // Erros transitórios 5xx (500, 502, 503, 504) podem usar retry limitado; 4xx não-429 não repetem
      lastError = `HTTP ${res.status}`;
      const isRetryable5xx = res.status >= 500 && res.status <= 599;
      if (isRetryable5xx && attempt < maxRetries) {
        const delayMs = computeExponentialBackoffMs(attempt, {
          baseDelayMs: 250,
          maxDelayMs: maxInlineRetryWaitMs,
          randomFn: opts.randomFn,
        });
        retriesExecuted++;
        await sleepFn(delayMs);
        continue;
      }

      return {
        ok: false,
        fromCache: false,
        skippedByCooldown: false,
        httpStatus: res.status,
        httpStatuses,
        attempts,
        retriesExecuted,
        rateLimited429Count,
        retryAfterSeconds: null,
        cooldownUntil: null,
        data: null,
        error: lastError,
        durationMs: Math.max(0, nowFn() - tStart),
      };
    } catch (err: any) {
      lastError = sanitizeProviderErrorMessage(err?.message || 'Timeout/Erro de rede');
      if (attempt < maxRetries) {
        const delayMs = computeExponentialBackoffMs(attempt, {
          baseDelayMs: 250,
          maxDelayMs: maxInlineRetryWaitMs,
          randomFn: opts.randomFn,
        });
        retriesExecuted++;
        await sleepFn(delayMs);
        continue;
      }
    }
  }

  return {
    ok: false,
    fromCache: false,
    skippedByCooldown: false,
    httpStatus: lastHttpStatus,
    httpStatuses,
    attempts,
    retriesExecuted,
    rateLimited429Count,
    retryAfterSeconds: lastRetryAfterSec,
    cooldownUntil: null,
    data: null,
    error: lastError || 'PROVIDER_REQUEST_FAILED',
    durationMs: Math.max(0, nowFn() - tStart),
  };
}
