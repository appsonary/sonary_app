import { AppState, NativeEventEmitter, NativeModules, Platform } from 'react-native';
import * as api from './api';
import { AudioStreamResult } from './api';
import { isLocalDeviceTrackId } from './database';
import { scheduleBackgroundTimer } from './backgroundTimer';
import {
  getConnectionType,
  getNetworkStatus,
  isCurrentlyOffline,
  isWifiConnection,
  subscribeConnectionType,
  subscribeNetworkStatus,
} from './networkStatus';
import { getDownloadQueue } from './storage';
import { markPressIn } from './playbackTimeline';

export const HEAD_CACHE_MAX_BYTES = 30 * 1024 * 1024; // 30 MB
export const STREAM_PROXY_NEED_TAIL_EVENT = 'SonaryStreamProxyNeedTail';
export const DEFAULT_PREWARM_INTERVAL_MS = 2000;
export const CELLULAR_PREWARM_INTERVAL_MS = 3500;
export const PREWARM_MAX_RECENT = 10;
export const PREWARM_MAX_RECOMMENDED = 10;
export const PREWARM_MAX_CONTEXT = 3;
export const PREWARM_MAX_SEARCH = 3;
export const PREWARM_WINDOW_MS = 10 * 60 * 1000; // 10 min
export const WIFI_PREWARM_WINDOW_BUDGET = 25;
export const CELLULAR_PREWARM_WINDOW_BUDGET = 12;

const TOUCH_PREFETCH_COOLDOWN_MS = 3000;
const FAILED_PREWARM_BACKOFF_MS = 10 * 60 * 1000; // 10 min
const RATE_LIMIT_COOLDOWN_MS = 15 * 60 * 1000; // 15 min após HTTP 429 / bloqueio
const FAILURE_BURST_COOLDOWN_MS = 5 * 60 * 1000; // 5 min após 3 falhas consecutivas
const CONSECUTIVE_FAILURE_LIMIT = 3;

export interface NativeStreamProxySpec {
  startServer: () => Promise<{
    port: number;
    token: string;
    cachedIds: string[];
  }>;
  prefetchHead: (
    videoId: string,
    streamUrl: string,
    headersJson: string | null,
    contentLength: number
  ) => Promise<{
    cached: boolean;
    sizeBytes: number;
    evictedIds?: string[];
  }>;
  prepareTailStream?: (videoId: string) => Promise<void>;
  provideTailStream: (
    videoId: string,
    streamUrl: string,
    headersJson: string | null,
    contentLength: number
  ) => Promise<{ headValid?: boolean } | void>;
  failTailStream: (videoId: string, reason: string | null) => Promise<void>;
  invalidateTailCache?: () => Promise<void>;
  removeCachedHead?: (videoId: string) => Promise<void>;
  getCacheStats: () => Promise<{
    count: number;
    totalBytes: number;
    maxBytes: number;
    port: number;
    isRunning: boolean;
  }>;
  clearCache: () => Promise<void>;
  setRequestLogEnabled?: (enabled: boolean) => Promise<void>;
  getRequestLog?: () => Promise<ProxyRequestLogEntry[]>;
  clearRequestLog?: () => Promise<void>;
}

/**
 * Entrada do log de requisições do micro-proxy (somente Modo Desenvolvedor).
 * Timestamps em epoch ms (System.currentTimeMillis), comparáveis com Date.now().
 * Campos de tempo valem 0 quando a etapa não ocorreu.
 */
export interface ProxyRequestLogEntry {
  videoId: string;
  method: string;
  rangeHeader: string | null;
  branch: 'head' | 'direct' | 'error' | 'pending' | string;
  status: number;
  acceptedAt: number;
  firstByteAt: number;
  headBytes: number;
  totalBytes: number;
  tailWaitStartAt: number;
  tailReadyAt: number;
  upstreamStartAt: number;
  upstreamResponseAt: number;
  upstreamStatus: number;
  endedAt: number;
  error: string | null;
}

/** Duração máxima da janela crítica de início caso State.Playing nunca chegue. */
export const PLAYBACK_START_WINDOW_MAX_MS = 6000;

export type GenjutsuStartSource = 'genjutsu_hit' | 'network_miss' | 'local';

export interface GenjutsuStartMetric {
  source: GenjutsuStartSource;
  ttfaMs: number;
  trackId?: string;
  trackTitle?: string;
  recordedAt: number;
}

export interface GenjutsuDiagnostics {
  isProxyReady: boolean;
  port: number;
  cachedCount: number;
  totalBytes: number;
  maxBytes: number;
  pendingQueueCount: number;
  prewarmerState: string;
  connectionType: string;
  lastStart: GenjutsuStartMetric | null;
}

export interface PrewarmCandidatesInput {
  recentIds?: string[];
  recommendedIds?: string[];
  contextTrackIds?: string[];
  playlistTrackIds?: string[];
  topSearchIds?: string[];
  downloadedIds?: Iterable<string>;
}

export interface GenjutsuPlaybackHandle {
  proxyUrl: string;
  resolveTailInBackground: (options?: {
    isCancelled?: () => boolean;
  }) => Promise<AudioStreamResult | null>;
}

let proxyPort = 0;
let proxyToken = '';
let isProxyReady = false;
let initPromise: Promise<{ ready: boolean; port: number; cachedCount: number }> | null = null;

interface InFlightTailEntry {
  promise: Promise<AudioStreamResult | null>;
  waiters: Set<() => boolean>;
}

const cachedHeadIds = new Set<string>();
const knownDownloadedIds = new Set<string>();
const inFlightHeadPrefetches = new Map<string, Promise<boolean>>();
const inFlightTailResolutions = new Map<string, InFlightTailEntry>();
const failedPrewarmAt = new Map<string, number>();
const lastTouchPrefetchAt = new Map<string, number>();

let recentBucket: string[] = [];
let recommendedBucket: string[] = [];
let contextBucket: string[] = [];
let playlistBucket: string[] = [];
let searchBucket: string[] = [];
let priorityQueue: string[] = [];

let isAppActive = true;
let isPlaybackBuffering = false;
let isPlayerTransitionActive = false;
let explicitActiveDownloads = false;

let prewarmIntervalOverrideMs: number | null = null;
let prewarmBudgetOverride: number | null = null;
let prewarmTimer: ReturnType<typeof setTimeout> | null = null;
let isPrewarmingNow = false;
let lastPrewarmCompletedAt = 0;
let prewarmWindowTimestamps: number[] = [];
let consecutivePrewarmFailures = 0;
let rateLimitPausedUntil = 0;
let generation = 0;

// Janela crítica de início de reprodução: adia downloads de head e pausa o pre-warmer
// para não disputar banda/TLS com o ExoPlayer entre o toque e o State.Playing.
let playbackStartWindow: { trackId: string; timer: ReturnType<typeof setTimeout> | null } | null =
  null;
const deferredHeadStreams = new Map<string, AudioStreamResult>();
let requestLogEnabled = false;

let unsubNetwork: (() => void) | null = null;
let unsubConnectionType: (() => void) | null = null;
let unsubMediaProvider: (() => void) | null = null;
let needTailSub: { remove?: () => void } | null = null;
let attachedProxyModuleForEvents: NativeStreamProxySpec | null = null;
let tailRetryDelayOverrideMs: number | null = null;
let lastActiveConnectionType: string = 'unknown';

const TAIL_RETRY_DELAY_MS = 600;

function isRealConnectionType(connType: string): boolean {
  return Boolean(connType) && connType !== 'unknown' && connType !== 'none';
}

function invalidateSignedStreamsOnNetworkChange(): void {
  try {
    api.invalidateStreamCache();
  } catch {
    // Provedor pode ainda não estar inicializado ou estar mockado parcialmente
  }
  const nativeMod = getNativeStreamProxy();
  if (nativeMod?.invalidateTailCache) {
    void nativeMod.invalidateTailCache().catch(() => {});
  }
}

let lastStartMetric: GenjutsuStartMetric | null = null;

function unrefTimer(timer: ReturnType<typeof setTimeout> | null): void {
  if (timer && typeof (timer as any).unref === 'function') {
    (timer as any).unref();
  }
}

function getNativeStreamProxy(): NativeStreamProxySpec | null {
  if (Platform.OS !== 'android') return null;
  const mod = (NativeModules as Record<string, unknown> | undefined)?.SonaryStreamProxy;
  if (
    mod &&
    typeof mod === 'object' &&
    typeof (mod as any).startServer === 'function' &&
    typeof (mod as any).prefetchHead === 'function' &&
    typeof (mod as any).provideTailStream === 'function'
  ) {
    return mod as NativeStreamProxySpec;
  }
  return null;
}

function serializeStreamHeaders(stream: Pick<AudioStreamResult, 'headers' | 'userAgent'>): string | null {
  const headers: Record<string, string> = {};
  if (stream.headers) {
    for (const [k, v] of Object.entries(stream.headers)) {
      if (k && typeof v === 'string' && v.trim()) {
        headers[k] = v;
      }
    }
  }
  if (!headers['User-Agent'] && !headers['user-agent'] && stream.userAgent) {
    headers['User-Agent'] = stream.userAgent;
  }
  return Object.keys(headers).length > 0 ? JSON.stringify(headers) : null;
}

function hasActiveDownloadsNow(): boolean {
  if (explicitActiveDownloads) return true;
  try {
    const queue = getDownloadQueue();
    return queue.some((item) => item.status === 'downloading' || item.status === 'pending');
  } catch {
    return false;
  }
}

function isPrewarmEligibleTrack(trackId: string, now: number): boolean {
  if (!trackId || typeof trackId !== 'string') return false;
  if (isLocalDeviceTrackId(trackId)) return false;
  if (knownDownloadedIds.has(trackId)) return false;
  if (cachedHeadIds.has(trackId)) return false;
  const failedAt = failedPrewarmAt.get(trackId);
  if (failedAt !== undefined && now - failedAt < FAILED_PREWARM_BACKOFF_MS) {
    return false;
  }
  return true;
}

function rebuildPriorityQueue(): void {
  const now = Date.now();
  const seen = new Set<string>();
  const ordered: string[] = [];

  const appendBucket = (bucket: string[]) => {
    for (const id of bucket) {
      if (!id || seen.has(id)) continue;
      seen.add(id);
      if (isPrewarmEligibleTrack(id, now)) {
        ordered.push(id);
      }
    }
  };

  appendBucket(recentBucket);
  appendBucket(recommendedBucket);
  appendBucket(contextBucket);
  appendBucket(playlistBucket);
  appendBucket(searchBucket);

  priorityQueue = ordered;
}

function clearPrewarmTimer(): void {
  if (prewarmTimer) {
    clearTimeout(prewarmTimer);
    prewarmTimer = null;
  }
}

function isAllowedPrewarmConnection(): boolean {
  if (getNetworkStatus() !== 'online') return false;
  const connType = getConnectionType();
  return connType === 'wifi' || connType === 'cellular' || connType === 'ethernet';
}

function getEffectivePrewarmIntervalMs(): number {
  if (prewarmIntervalOverrideMs !== null) return prewarmIntervalOverrideMs;
  return isWifiConnection() ? DEFAULT_PREWARM_INTERVAL_MS : CELLULAR_PREWARM_INTERVAL_MS;
}

function getEffectiveWindowBudget(): number {
  if (prewarmBudgetOverride !== null) return prewarmBudgetOverride;
  return isWifiConnection() ? WIFI_PREWARM_WINDOW_BUDGET : CELLULAR_PREWARM_WINDOW_BUDGET;
}

function prunePrewarmWindow(now: number): void {
  prewarmWindowTimestamps = prewarmWindowTimestamps.filter((ts) => now - ts < PREWARM_WINDOW_MS);
}

function isWithinPrewarmBudget(now: number = Date.now()): boolean {
  prunePrewarmWindow(now);
  return prewarmWindowTimestamps.length < getEffectiveWindowBudget();
}

function isRateLimitCooldownActive(now: number = Date.now()): boolean {
  return rateLimitPausedUntil > now;
}

function isRateLimitError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return /\b429\b|rate\s*limit|too\s+many\s+requests|login_required|bot\b|sign\s+in\s+to\s+confirm/i.test(
    msg
  );
}

let isRateLimitCooldownFrom429 = false;

async function resolveAndProvideTailStream(
  trackId: string,
  options?: {
    forceRefresh?: boolean;
    isCancelled?: () => boolean;
  }
): Promise<AudioStreamResult | null> {
  const nativeMod = getNativeStreamProxy();
  if (!nativeMod || !isProxyReady || !trackId || isLocalDeviceTrackId(trackId)) {
    return null;
  }
  const forceRefresh = Boolean(options?.forceRefresh);
  const callerIsCancelled = options?.isCancelled ?? (() => false);

  if (!forceRefresh) {
    const existing = inFlightTailResolutions.get(trackId);
    if (existing) {
      // Registra este chamador na promise compartilhada para que o cancelamento do 1º chamador não aborte o 2º
      existing.waiters.add(callerIsCancelled);
      try {
        const res = await existing.promise;
        return callerIsCancelled() ? null : res;
      } finally {
        existing.waiters.delete(callerIsCancelled);
      }
    }
  }

  const startedGen = generation;
  const waiters = new Set<() => boolean>([callerIsCancelled]);
  const hasActiveWaiter = (): boolean => {
    for (const checkCancelled of waiters) {
      if (!checkCancelled()) return true;
    }
    return false;
  };

  let entryRef: InFlightTailEntry | null = null;
  const run = (async (): Promise<AudioStreamResult | null> => {
    const attemptFetch = async (invalidateFirst: boolean): Promise<AudioStreamResult> => {
      if (invalidateFirst) {
        try {
          api.invalidateStreamCache(trackId);
        } catch {
          // ignore
        }
      }
      return api.getAudioStream(trackId);
    };

    try {
      let streamInfo: AudioStreamResult;
      try {
        streamInfo = await attemptFetch(forceRefresh);
      } catch (firstErr) {
        if (
          startedGen !== generation ||
          !hasActiveWaiter() ||
          isCurrentlyOffline() ||
          !api.isMediaProviderAvailable() ||
          isRateLimitError(firstErr)
        ) {
          throw firstErr;
        }
        // Uma retentativa rápida com URL fresca cobre quedas transitórias / troca de IP em dados móveis
        const delayMs = tailRetryDelayOverrideMs ?? TAIL_RETRY_DELAY_MS;
        if (delayMs > 0) {
          await new Promise<void>((resolve) => {
            scheduleBackgroundTimer(resolve, delayMs);
          });
        }
        if (startedGen !== generation || !hasActiveWaiter() || isCurrentlyOffline()) {
          throw firstErr;
        }
        streamInfo = await attemptFetch(true);
      }

      if (startedGen !== generation) return null;
      const headersJson = serializeStreamHeaders(streamInfo);
      const tailRes = await nativeMod.provideTailStream(
        trackId,
        streamInfo.streamUrl,
        headersJson,
        streamInfo.contentLength ?? 0
      );
      if (tailRes && typeof tailRes === 'object' && tailRes.headValid === false) {
        cachedHeadIds.delete(trackId);
      }
      return streamInfo;
    } catch (err: unknown) {
      if (startedGen === generation && hasActiveWaiter()) {
        const msg = err instanceof Error ? err.message : String(err);
        await nativeMod.failTailStream(trackId, msg).catch(() => {});
      }
      return null;
    }
  })();

  entryRef = { promise: run, waiters };
  inFlightTailResolutions.set(trackId, entryRef);
  void run.finally(() => {
    if (inFlightTailResolutions.get(trackId) === entryRef) {
      inFlightTailResolutions.delete(trackId);
    }
  });

  try {
    const res = await run;
    return callerIsCancelled() ? null : res;
  } finally {
    waiters.delete(callerIsCancelled);
  }
}

function ensureNeedTailListenerAttached(nativeMod: NativeStreamProxySpec): void {
  if (attachedProxyModuleForEvents === nativeMod && needTailSub) {
    return;
  }
  needTailSub?.remove?.();
  attachedProxyModuleForEvents = nativeMod;
  try {
    const emitter = new NativeEventEmitter(nativeMod as never);
    needTailSub = emitter.addListener(
      STREAM_PROXY_NEED_TAIL_EVENT,
      (payload: { videoId?: unknown; forceRefresh?: unknown } | null | undefined) => {
        const videoId = typeof payload?.videoId === 'string' ? payload.videoId.trim() : '';
        if (!videoId || !isProxyReady) return;
        const forceRefresh = Boolean(payload?.forceRefresh);
        if (isCurrentlyOffline() || !api.isMediaProviderAvailable()) {
          void nativeMod.failTailStream(videoId, 'Offline or media provider unavailable').catch(() => {});
          return;
        }
        void resolveAndProvideTailStream(videoId, { forceRefresh });
      }
    );
  } catch {
    needTailSub = null;
  }
}

function canRunPrewarmerNow(now: number = Date.now()): boolean {
  if (!isProxyReady || !getNativeStreamProxy()) return false;
  if (!api.isMediaProviderAvailable()) return false;
  if (!isAllowedPrewarmConnection()) return false;
  if (!isAppActive) return false;
  if (playbackStartWindow) return false;
  if (isPlayerTransitionActive) return false;
  if (isPlaybackBuffering) return false;
  if (hasActiveDownloadsNow()) return false;
  if (isRateLimitCooldownActive(now)) return false;
  if (!isWithinPrewarmBudget(now)) return false;
  return true;
}

/**
 * Abre a janela crítica de início para `trackId` (chamado no toque, antes do play).
 * Enquanto aberta: o pre-warmer pausa e `cacheHeadFromStream`/`prefetchOnTouch` apenas enfileiram
 * o head-chunk, que é baixado ao fechar a janela (State.Playing, erro ou timeout de segurança).
 */
export function beginPlaybackStartWindow(
  trackId: string,
  maxMs: number = PLAYBACK_START_WINDOW_MAX_MS
): void {
  if (!trackId) return;
  if (playbackStartWindow?.timer) {
    clearTimeout(playbackStartWindow.timer);
  }
  const timer = setTimeout(() => {
    if (playbackStartWindow?.trackId === trackId) {
      endPlaybackStartWindow();
    }
  }, Math.max(0, maxMs));
  unrefTimer(timer);
  playbackStartWindow = { trackId, timer };
  clearPrewarmTimer();
}

/**
 * Fecha a janela crítica (se `trackId` for informado, só fecha se for a mesma faixa)
 * e libera os head-chunks adiados + o pre-warmer.
 */
export function endPlaybackStartWindow(trackId?: string): void {
  if (!playbackStartWindow) return;
  if (trackId && playbackStartWindow.trackId !== trackId) return;
  if (playbackStartWindow.timer) {
    clearTimeout(playbackStartWindow.timer);
  }
  playbackStartWindow = null;

  const pending = Array.from(deferredHeadStreams.values());
  deferredHeadStreams.clear();
  for (const stream of pending) {
    if (
      isProxyReady &&
      isAllowedPrewarmConnection() &&
      !isRateLimitCooldownActive() &&
      !cachedHeadIds.has(stream.videoId) &&
      !knownDownloadedIds.has(stream.videoId)
    ) {
      void prefetchHeadForStream(stream);
    }
  }
  if (canRunPrewarmerNow()) {
    schedulePrewarmTick();
  }
}

export function isPlaybackStartWindowActive(): boolean {
  return playbackStartWindow !== null;
}

function deferHeadIfStartWindowActive(stream: AudioStreamResult): boolean {
  if (!playbackStartWindow) return false;
  deferredHeadStreams.set(stream.videoId, stream);
  return true;
}

export function getPrewarmerStateLabel(): string {
  if (!isProxyReady || !getNativeStreamProxy()) {
    return 'Inativo (Proxy indisponível)';
  }
  if (!api.isMediaProviderAvailable()) {
    return 'Pausado (Sem fonte de músicas)';
  }
  const netStatus = getNetworkStatus();
  if (netStatus === 'offline') return 'Pausado (Offline)';
  if (netStatus === 'weak') return 'Pausado (Conexão fraca)';
  if (!isAllowedPrewarmConnection()) {
    return 'Pausado (Sem rede)';
  }
  if (!isAppActive) return 'Pausado (Segundo plano)';
  if (playbackStartWindow) return 'Pausado (Início de faixa)';
  if (isPlayerTransitionActive) return 'Pausado (Transição UI)';
  if (isPlaybackBuffering) return 'Pausado (Playback)';
  if (hasActiveDownloadsNow()) return 'Pausado (Downloads)';
  const now = Date.now();
  if (isRateLimitCooldownActive(now)) return 'Pausado (Rate limit)';
  if (!isWithinPrewarmBudget(now)) return 'Pausado (Limite janela)';
  const netLabel = isWifiConnection() ? 'Wi-Fi' : 'Dados móveis';
  if (isPrewarmingNow || priorityQueue.length > 0) return `Ativo (${netLabel})`;
  return `Pronto (${netLabel})`;
}

function schedulePrewarmTick(delayOverrideMs?: number): void {
  if (prewarmTimer || isPrewarmingNow) return;
  if (!canRunPrewarmerNow()) return;
  if (priorityQueue.length === 0) return;

  const intervalMs = getEffectivePrewarmIntervalMs();
  const elapsed = lastPrewarmCompletedAt > 0 ? Date.now() - lastPrewarmCompletedAt : intervalMs;
  const delay =
    delayOverrideMs !== undefined
      ? Math.max(0, delayOverrideMs)
      : Math.max(0, intervalMs - elapsed);

  const scheduledGen = generation;
  prewarmTimer = setTimeout(() => {
    prewarmTimer = null;
    if (scheduledGen !== generation) return;
    void runNextPrewarmStep(scheduledGen);
  }, delay);
  unrefTimer(prewarmTimer);
}

async function prefetchHeadForStream(stream: AudioStreamResult): Promise<boolean> {
  const nativeMod = getNativeStreamProxy();
  if (!nativeMod || !isProxyReady) return false;
  const videoId = stream.videoId;
  if (!videoId || isLocalDeviceTrackId(videoId)) return false;
  if (cachedHeadIds.has(videoId)) return true;

  const existing = inFlightHeadPrefetches.get(videoId);
  if (existing) return existing;

  const currentGen = generation;
  const task = (async (): Promise<boolean> => {
    try {
      const headersJson = serializeStreamHeaders(stream);
      const res = await nativeMod.prefetchHead(
        videoId,
        stream.streamUrl,
        headersJson,
        stream.contentLength ?? 0
      );
      if (currentGen !== generation) return false;
      if (Array.isArray(res?.evictedIds)) {
        for (const evictedId of res.evictedIds) {
          if (typeof evictedId === 'string' && evictedId) {
            cachedHeadIds.delete(evictedId);
          }
        }
      }
      if (res?.cached) {
        cachedHeadIds.add(videoId);
        failedPrewarmAt.delete(videoId);
        return true;
      }
      return false;
    } catch {
      return false;
    }
  })();

  inFlightHeadPrefetches.set(videoId, task);
  void task.finally(() => {
    if (inFlightHeadPrefetches.get(videoId) === task) {
      inFlightHeadPrefetches.delete(videoId);
    }
  });
  return task;
}

async function runNextPrewarmStep(runGen: number): Promise<void> {
  if (isPrewarmingNow || runGen !== generation) return;
  if (!canRunPrewarmerNow()) return;

  const now = Date.now();
  let nextTrackId: string | undefined;
  while (priorityQueue.length > 0) {
    const candidate = priorityQueue.shift()!;
    if (isPrewarmEligibleTrack(candidate, now)) {
      nextTrackId = candidate;
      break;
    }
  }
  if (!nextTrackId) return;

  isPrewarmingNow = true;
  try {
    const stream = await api.getAudioStream(nextTrackId);
    if (runGen !== generation || !canRunPrewarmerNow()) {
      // Re-insere no topo se pausou no meio antes de gravar
      if (runGen === generation && !cachedHeadIds.has(nextTrackId) && !knownDownloadedIds.has(nextTrackId)) {
        priorityQueue.unshift(nextTrackId);
      }
      return;
    }
    const ok = await prefetchHeadForStream({ ...stream, videoId: nextTrackId });
    if (runGen === generation) {
      prewarmWindowTimestamps.push(Date.now());
      if (ok) {
        consecutivePrewarmFailures = 0;
        isRateLimitCooldownFrom429 = false;
      } else {
        failedPrewarmAt.set(nextTrackId, Date.now());
        consecutivePrewarmFailures += 1;
        if (consecutivePrewarmFailures >= CONSECUTIVE_FAILURE_LIMIT) {
          rateLimitPausedUntil = Date.now() + FAILURE_BURST_COOLDOWN_MS;
          isRateLimitCooldownFrom429 = false;
        }
      }
    }
  } catch (err: unknown) {
    if (runGen === generation) {
      const failNow = Date.now();
      failedPrewarmAt.set(nextTrackId, failNow);
      consecutivePrewarmFailures += 1;
      if (isRateLimitError(err)) {
        rateLimitPausedUntil = failNow + RATE_LIMIT_COOLDOWN_MS;
        isRateLimitCooldownFrom429 = true;
      } else if (consecutivePrewarmFailures >= CONSECUTIVE_FAILURE_LIMIT) {
        rateLimitPausedUntil = failNow + FAILURE_BURST_COOLDOWN_MS;
        isRateLimitCooldownFrom429 = false;
      }
    }
  } finally {
    if (runGen === generation) {
      isPrewarmingNow = false;
      lastPrewarmCompletedAt = Date.now();
      if (priorityQueue.length > 0 && canRunPrewarmerNow()) {
        schedulePrewarmTick(getEffectivePrewarmIntervalMs());
      }
    }
  }
}

/**
 * Inicializa o micro-proxy local Kotlin (idempotente) e sincroniza o Set em memória
 * de IDs presentes em `cacheDir/head_cache/` para lookup síncrono (0 ms) no play.
 */
export async function initGenjutsuProxy(): Promise<{
  ready: boolean;
  port: number;
  cachedCount: number;
}> {
  if (isProxyReady && proxyPort > 0 && proxyToken) {
    return { ready: true, port: proxyPort, cachedCount: cachedHeadIds.size };
  }
  if (initPromise) {
    return initPromise;
  }

  const nativeMod = getNativeStreamProxy();
  if (!nativeMod) {
    return { ready: false, port: 0, cachedCount: 0 };
  }

  const currentGen = generation;
  initPromise = (async () => {
    try {
      const info = await nativeMod.startServer();
      if (currentGen !== generation) {
        return { ready: false, port: 0, cachedCount: 0 };
      }
      if (!info || typeof info.port !== 'number' || info.port <= 0 || !info.token) {
        return { ready: false, port: 0, cachedCount: 0 };
      }
      proxyPort = info.port;
      proxyToken = info.token;
      cachedHeadIds.clear();
      if (Array.isArray(info.cachedIds)) {
        for (const id of info.cachedIds) {
          if (typeof id === 'string' && id) {
            cachedHeadIds.add(id);
          }
        }
      }
      isProxyReady = true;
      ensureNeedTailListenerAttached(nativeMod);
      isAppActive = (AppState?.currentState || 'active') === 'active';
      const bootConnType = getConnectionType();
      if (isRealConnectionType(bootConnType)) {
        lastActiveConnectionType = bootConnType;
      }

      if (!unsubNetwork) {
        unsubNetwork = subscribeNetworkStatus((snap) => {
          if (snap.reconnected) {
            invalidateSignedStreamsOnNetworkChange();
            consecutivePrewarmFailures = 0;
            failedPrewarmAt.clear();
            if (!isRateLimitCooldownFrom429) {
              rateLimitPausedUntil = 0;
            }
          }
          if (canRunPrewarmerNow()) {
            schedulePrewarmTick();
          } else {
            clearPrewarmTimer();
          }
        });
      }
      if (!unsubConnectionType) {
        unsubConnectionType = subscribeConnectionType((nextType) => {
          if (isRealConnectionType(nextType)) {
            if (
              isRealConnectionType(lastActiveConnectionType) &&
              lastActiveConnectionType !== nextType
            ) {
              // Troca Wi-Fi <-> 4G muda o IP público e invalida URLs assinadas por IP do servidor de mídia
              invalidateSignedStreamsOnNetworkChange();
            }
            lastActiveConnectionType = nextType;
          }
          if (canRunPrewarmerNow()) {
            schedulePrewarmTick();
          } else {
            clearPrewarmTimer();
          }
        });
      }

      if (!unsubMediaProvider) {
        unsubMediaProvider = api.subscribeMediaProviderState(() => {
          if (canRunPrewarmerNow()) {
            schedulePrewarmTick();
          } else {
            clearPrewarmTimer();
          }
        });
      }

      if (requestLogEnabled && nativeMod.setRequestLogEnabled) {
        void nativeMod.setRequestLogEnabled(true).catch(() => {});
      }
      rebuildPriorityQueue();
      schedulePrewarmTick(0);
      return { ready: true, port: proxyPort, cachedCount: cachedHeadIds.size };
    } catch {
      return { ready: false, port: 0, cachedCount: 0 };
    } finally {
      if (currentGen === generation) {
        initPromise = null;
      }
    }
  })();

  return initPromise;
}

/**
 * Checagem síncrona (0 ms) de HIT no head_cache.
 * Em caso de HIT, retorna a URL local `127.0.0.1` e a rotina que resolve e envia a cauda em paralelo.
 */
export function tryBuildGenjutsuPlaybackUrl(trackId: string): GenjutsuPlaybackHandle | null {
  if (!trackId || isLocalDeviceTrackId(trackId)) return null;
  if (!api.isMediaProviderAvailable()) return null;
  if (!isProxyReady || proxyPort <= 0 || !proxyToken) return null;
  const nativeMod = getNativeStreamProxy();
  if (!nativeMod) return null;
  if (!cachedHeadIds.has(trackId)) return null;

  // Prepara um TailSlot limpo antes de TrackPlayer.add/play cruzar a bridge RN (evita reusar tailCache antigo)
  if (nativeMod.prepareTailStream) {
    void nativeMod.prepareTailStream(trackId).catch(() => {});
  }

  const proxyUrl = `http://127.0.0.1:${proxyPort}/stream/${encodeURIComponent(trackId)}?token=${encodeURIComponent(proxyToken)}`;

  const resolveTailInBackground = (options?: {
    isCancelled?: () => boolean;
  }): Promise<AudioStreamResult | null> =>
    resolveAndProvideTailStream(trackId, {
      forceRefresh: false,
      isCancelled: options?.isCancelled,
    });

  return {
    proxyUrl,
    resolveTailInBackground,
  };
}

/**
 * Alimenta o cache de cabeça após um MISS (Wi-Fi ou dados móveis saudáveis), acelerando os próximos plays.
 */
export function cacheHeadFromStream(stream: AudioStreamResult): void {
  if (!stream?.videoId || !stream.streamUrl) return;
  if (!api.isMediaProviderAvailable()) return;
  if (!isProxyReady || !isAllowedPrewarmConnection() || isRateLimitCooldownActive()) return;
  if (knownDownloadedIds.has(stream.videoId) || isLocalDeviceTrackId(stream.videoId)) return;
  if (cachedHeadIds.has(stream.videoId)) return;
  if (deferHeadIfStartWindowActive(stream)) return;
  void prefetchHeadForStream(stream);
}

/**
 * Atualiza a fila de prioridades do pre-warmer em background:
 * 1) 10 últimas ouvidas -> 2) 10 recomendadas -> 3) contexto aberto (Top 3 artista/álbum) -> 4) playlists -> 5) Top 3 busca.
 */
export function updatePrewarmPriorityQueue(candidates: PrewarmCandidatesInput): void {
  if (candidates.downloadedIds !== undefined) {
    knownDownloadedIds.clear();
    for (const id of candidates.downloadedIds) {
      if (id) knownDownloadedIds.add(id);
    }
  }
  if (candidates.recentIds !== undefined) {
    recentBucket = candidates.recentIds.filter(Boolean).slice(0, PREWARM_MAX_RECENT);
  }
  if (candidates.recommendedIds !== undefined) {
    recommendedBucket = candidates.recommendedIds
      .filter(Boolean)
      .slice(0, PREWARM_MAX_RECOMMENDED);
  }
  if (candidates.contextTrackIds !== undefined) {
    contextBucket = candidates.contextTrackIds.filter(Boolean).slice(0, PREWARM_MAX_CONTEXT);
  }
  if (candidates.playlistTrackIds !== undefined) {
    playlistBucket = candidates.playlistTrackIds.filter(Boolean);
  }
  if (candidates.topSearchIds !== undefined) {
    searchBucket = candidates.topSearchIds.filter(Boolean).slice(0, PREWARM_MAX_SEARCH);
  }

  rebuildPriorityQueue();
  if (canRunPrewarmerNow() && priorityQueue.length > 0) {
    schedulePrewarmTick();
  }
}

export function setGenjutsuAppActive(active: boolean): void {
  if (isAppActive === active) return;
  isAppActive = active;
  if (active && canRunPrewarmerNow()) {
    schedulePrewarmTick();
  } else if (!active) {
    clearPrewarmTimer();
  }
}

export function setGenjutsuPlaybackBuffering(buffering: boolean): void {
  if (isPlaybackBuffering === buffering) return;
  isPlaybackBuffering = buffering;
  if (!buffering && canRunPrewarmerNow()) {
    schedulePrewarmTick();
  } else if (buffering) {
    clearPrewarmTimer();
  }
}

export function setGenjutsuPlayerTransitionActive(active: boolean): void {
  if (isPlayerTransitionActive === active) return;
  isPlayerTransitionActive = active;
  if (!active && canRunPrewarmerNow()) {
    schedulePrewarmTick();
  } else if (active) {
    clearPrewarmTimer();
  }
}

export function setGenjutsuHasActiveDownloads(active: boolean): void {
  if (explicitActiveDownloads === active) return;
  explicitActiveDownloads = active;
  if (!active && canRunPrewarmerNow()) {
    schedulePrewarmTick();
  } else if (active) {
    clearPrewarmTimer();
  }
}

export function invalidateCachedHead(trackId: string): void {
  if (!trackId) return;
  if (cachedHeadIds.delete(trackId)) {
    const nativeMod = getNativeStreamProxy();
    if (nativeMod?.removeCachedHead) {
      void nativeMod.removeCachedHead(trackId).catch(() => {});
    }
  }
}

export function notifyTrackDownloaded(trackId: string): void {
  if (!trackId) return;
  knownDownloadedIds.add(trackId);
  priorityQueue = priorityQueue.filter((id) => id !== trackId);
  invalidateCachedHead(trackId);
}

/**
 * Prefetch sob demanda no toque inicial do dedo (`onPressIn`).
 * - Wi-Fi e Dados Móveis (4G/5G): dispara `getAudioStream(trackId)` silenciosamente e grava head-chunk de 160 KB
 *   se a rede estiver saudável (online, fora de rate-limit cooldown).
 */
export function prefetchOnTouch(trackId: string): void {
  if (trackId) markPressIn(trackId);
  if (!trackId || isLocalDeviceTrackId(trackId)) return;
  if (!api.isMediaProviderAvailable()) return;
  if (isCurrentlyOffline()) return;
  if (knownDownloadedIds.has(trackId)) return;
  if (isRateLimitCooldownActive()) return;

  const now = Date.now();
  const lastAt = lastTouchPrefetchAt.get(trackId) ?? 0;
  if (now - lastAt < TOUCH_PREFETCH_COOLDOWN_MS) return;
  lastTouchPrefetchAt.set(trackId, now);

  void api
    .getAudioStream(trackId)
    .then((stream) => {
      if (isAllowedPrewarmConnection() && isProxyReady && !cachedHeadIds.has(trackId)) {
        const touched = { ...stream, videoId: trackId };
        // Se o toque virou play, não disputa banda com o ExoPlayer: baixa o head após State.Playing
        if (deferHeadIfStartWindowActive(touched)) return false;
        return prefetchHeadForStream(touched);
      }
      return false;
    })
    .catch(() => {});
}

export function hasCachedHead(trackId: string): boolean {
  return isProxyReady && api.isMediaProviderAvailable() && cachedHeadIds.has(trackId);
}

export function recordStartMetric(metric: {
  source: GenjutsuStartSource;
  ttfaMs: number;
  trackId?: string;
  trackTitle?: string;
}): void {
  const safeMs = Math.max(0, Math.round(metric.ttfaMs));
  lastStartMetric = {
    source: metric.source,
    ttfaMs: safeMs,
    trackId: metric.trackId,
    trackTitle: metric.trackTitle,
    recordedAt: Date.now(),
  };
}

export async function getGenjutsuDiagnostics(): Promise<GenjutsuDiagnostics> {
  const nativeMod = getNativeStreamProxy();
  let count = cachedHeadIds.size;
  let totalBytes = 0;
  let maxBytes = HEAD_CACHE_MAX_BYTES;
  let port = proxyPort;
  let running = isProxyReady;

  if (nativeMod) {
    try {
      const stats = await nativeMod.getCacheStats();
      if (stats) {
        count = typeof stats.count === 'number' ? stats.count : count;
        totalBytes = typeof stats.totalBytes === 'number' ? stats.totalBytes : 0;
        maxBytes =
          typeof stats.maxBytes === 'number' && stats.maxBytes > 0
            ? stats.maxBytes
            : HEAD_CACHE_MAX_BYTES;
        port = typeof stats.port === 'number' ? stats.port : port;
        running = Boolean(stats.isRunning);
      }
    } catch {
      // Fallback para contadores em memória
    }
  }

  return {
    isProxyReady: running,
    port,
    cachedCount: count,
    totalBytes,
    maxBytes,
    pendingQueueCount: priorityQueue.length,
    prewarmerState: getPrewarmerStateLabel(),
    connectionType: getConnectionType(),
    lastStart: lastStartMetric ? { ...lastStartMetric } : null,
  };
}

/**
 * Liga/desliga o log de requisições do micro-proxy nativo (somente Modo Desenvolvedor).
 * A flag é reaplicada automaticamente quando o proxy termina de iniciar.
 */
export function setGenjutsuRequestLogEnabled(enabled: boolean): void {
  requestLogEnabled = Boolean(enabled);
  const nativeMod = getNativeStreamProxy();
  if (isProxyReady && nativeMod?.setRequestLogEnabled) {
    void nativeMod.setRequestLogEnabled(requestLogEnabled).catch(() => {});
  }
}

/**
 * Lê o ring buffer de requisições do proxy (vazio se o build nativo ainda não expõe o log).
 */
export async function getProxyRequestLog(): Promise<ProxyRequestLogEntry[]> {
  const nativeMod = getNativeStreamProxy();
  if (!nativeMod?.getRequestLog) return [];
  try {
    const entries = await nativeMod.getRequestLog();
    return Array.isArray(entries) ? entries : [];
  } catch {
    return [];
  }
}

export async function clearProxyRequestLog(): Promise<void> {
  const nativeMod = getNativeStreamProxy();
  if (!nativeMod?.clearRequestLog) return;
  await nativeMod.clearRequestLog().catch(() => {});
}

export async function clearGenjutsuCache(): Promise<void> {
  clearPrewarmTimer();
  cachedHeadIds.clear();
  failedPrewarmAt.clear();
  lastTouchPrefetchAt.clear();
  inFlightHeadPrefetches.clear();
  const nativeMod = getNativeStreamProxy();
  if (nativeMod) {
    try {
      await nativeMod.clearCache();
    } catch {
      // ignore
    }
  }
  rebuildPriorityQueue();
}

/**
 * Helpers exclusivos para testes automatizados.
 */
export function setPrewarmIntervalForTest(ms: number): void {
  prewarmIntervalOverrideMs = Math.max(0, ms);
}

export function setPrewarmBudgetForTest(maxPerWindow: number | null): void {
  prewarmBudgetOverride = maxPerWindow;
}

export function setTailRetryDelayForTest(ms: number | null): void {
  tailRetryDelayOverrideMs = ms;
}

export function getPrewarmQueueForTest(): string[] {
  return [...priorityQueue];
}

export function resetHeadCacheForTest(): void {
  generation += 1;
  clearPrewarmTimer();
  if (unsubNetwork) {
    try {
      unsubNetwork();
    } catch {}
    unsubNetwork = null;
  }
  if (unsubConnectionType) {
    try {
      unsubConnectionType();
    } catch {}
    unsubConnectionType = null;
  }
  if (unsubMediaProvider) {
    try {
      unsubMediaProvider();
    } catch {}
    unsubMediaProvider = null;
  }
  if (needTailSub) {
    try {
      needTailSub.remove?.();
    } catch {}
    needTailSub = null;
  }
  attachedProxyModuleForEvents = null;
  tailRetryDelayOverrideMs = null;
  proxyPort = 0;
  proxyToken = '';
  isProxyReady = false;
  initPromise = null;
  cachedHeadIds.clear();
  knownDownloadedIds.clear();
  inFlightHeadPrefetches.clear();
  inFlightTailResolutions.clear();
  failedPrewarmAt.clear();
  lastTouchPrefetchAt.clear();
  recentBucket = [];
  recommendedBucket = [];
  contextBucket = [];
  playlistBucket = [];
  searchBucket = [];
  priorityQueue = [];
  isAppActive = true;
  isPlaybackBuffering = false;
  isPlayerTransitionActive = false;
  explicitActiveDownloads = false;
  prewarmIntervalOverrideMs = null;
  prewarmBudgetOverride = null;
  isPrewarmingNow = false;
  lastPrewarmCompletedAt = 0;
  prewarmWindowTimestamps = [];
  consecutivePrewarmFailures = 0;
  rateLimitPausedUntil = 0;
  isRateLimitCooldownFrom429 = false;
  lastActiveConnectionType = 'unknown';
  if (playbackStartWindow?.timer) {
    clearTimeout(playbackStartWindow.timer);
  }
  playbackStartWindow = null;
  deferredHeadStreams.clear();
  requestLogEnabled = false;
  lastStartMetric = null;
}
