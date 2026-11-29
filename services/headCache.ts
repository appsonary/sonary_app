import { AppState, NativeModules, Platform } from 'react-native';
import * as api from './api';
import { AudioStreamResult } from './api';
import { isLocalDeviceTrackId } from './database';
import {
  getConnectionType,
  getNetworkStatus,
  isCurrentlyOffline,
  isWifiConnection,
  subscribeConnectionType,
  subscribeNetworkStatus,
} from './networkStatus';
import { getDownloadQueue } from './storage';

export const HEAD_CACHE_MAX_BYTES = 30 * 1024 * 1024; // 30 MB
export const DEFAULT_PREWARM_INTERVAL_MS = 1500;
export const PREWARM_MAX_RECENT = 10;
export const PREWARM_MAX_RECOMMENDED = 10;
export const PREWARM_MAX_SEARCH = 3;

const TOUCH_PREFETCH_COOLDOWN_MS = 3000;
const FAILED_PREWARM_BACKOFF_MS = 10 * 60 * 1000; // 10 min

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
}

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

const cachedHeadIds = new Set<string>();
const knownDownloadedIds = new Set<string>();
const inFlightHeadPrefetches = new Map<string, Promise<boolean>>();
const failedPrewarmAt = new Map<string, number>();
const lastTouchPrefetchAt = new Map<string, number>();

let recentBucket: string[] = [];
let recommendedBucket: string[] = [];
let playlistBucket: string[] = [];
let searchBucket: string[] = [];
let priorityQueue: string[] = [];

let isAppActive = true;
let isPlaybackBuffering = false;
let explicitActiveDownloads = false;

let prewarmIntervalMs = DEFAULT_PREWARM_INTERVAL_MS;
let prewarmTimer: ReturnType<typeof setTimeout> | null = null;
let isPrewarmingNow = false;
let lastPrewarmCompletedAt = 0;
let generation = 0;

let unsubNetwork: (() => void) | null = null;
let unsubConnectionType: (() => void) | null = null;
let lastActiveConnectionType: string = 'unknown';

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

function canRunPrewarmerNow(): boolean {
  if (!isProxyReady || !getNativeStreamProxy()) return false;
  if (getNetworkStatus() !== 'online') return false;
  if (!isWifiConnection()) return false;
  if (!isAppActive) return false;
  if (isPlaybackBuffering) return false;
  if (hasActiveDownloadsNow()) return false;
  return true;
}

export function getPrewarmerStateLabel(): string {
  if (!isProxyReady || !getNativeStreamProxy()) {
    return 'Inativo (Proxy indisponível)';
  }
  const netStatus = getNetworkStatus();
  if (netStatus === 'offline') return 'Pausado (Offline)';
  if (netStatus === 'weak') return 'Pausado (Conexão fraca)';
  if (!isWifiConnection()) {
    const connType = getConnectionType();
    return connType === 'cellular' ? 'Pausado (4G)' : 'Pausado (Sem Wi-Fi)';
  }
  if (!isAppActive) return 'Pausado (Segundo plano)';
  if (isPlaybackBuffering) return 'Pausado (Playback)';
  if (hasActiveDownloadsNow()) return 'Pausado (Downloads)';
  if (isPrewarmingNow || priorityQueue.length > 0) return 'Ativo (Wi-Fi)';
  return 'Pronto (Wi-Fi)';
}

function schedulePrewarmTick(delayOverrideMs?: number): void {
  if (prewarmTimer || isPrewarmingNow) return;
  if (!canRunPrewarmerNow()) return;
  if (priorityQueue.length === 0) return;

  const elapsed = lastPrewarmCompletedAt > 0 ? Date.now() - lastPrewarmCompletedAt : prewarmIntervalMs;
  const delay =
    delayOverrideMs !== undefined
      ? Math.max(0, delayOverrideMs)
      : Math.max(0, prewarmIntervalMs - elapsed);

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
    if (!ok && runGen === generation) {
      failedPrewarmAt.set(nextTrackId, Date.now());
    }
  } catch {
    if (runGen === generation) {
      failedPrewarmAt.set(nextTrackId, Date.now());
    }
  } finally {
    if (runGen === generation) {
      isPrewarmingNow = false;
      lastPrewarmCompletedAt = Date.now();
      if (priorityQueue.length > 0 && canRunPrewarmerNow()) {
        schedulePrewarmTick(prewarmIntervalMs);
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
      isAppActive = (AppState?.currentState || 'active') === 'active';
      const bootConnType = getConnectionType();
      if (isRealConnectionType(bootConnType)) {
        lastActiveConnectionType = bootConnType;
      }

      if (!unsubNetwork) {
        unsubNetwork = subscribeNetworkStatus((snap) => {
          if (snap.reconnected) {
            invalidateSignedStreamsOnNetworkChange();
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
              // Troca Wi-Fi <-> 4G muda o IP público e invalida assinaturas ip= do googlevideo.com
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
  if (!isProxyReady || proxyPort <= 0 || !proxyToken) return null;
  const nativeMod = getNativeStreamProxy();
  if (!nativeMod) return null;
  if (!cachedHeadIds.has(trackId)) return null;

  // Prepara um TailSlot limpo antes de TrackPlayer.add/play cruzar a bridge RN (evita reusar tailCache antigo)
  if (nativeMod.prepareTailStream) {
    void nativeMod.prepareTailStream(trackId).catch(() => {});
  }

  const proxyUrl = `http://127.0.0.1:${proxyPort}/stream/${encodeURIComponent(trackId)}?token=${encodeURIComponent(proxyToken)}`;

  const resolveTailInBackground = async (options?: {
    isCancelled?: () => boolean;
  }): Promise<AudioStreamResult | null> => {
    try {
      const streamInfo = await api.getAudioStream(trackId);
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
      return options?.isCancelled?.() ? null : streamInfo;
    } catch (err: unknown) {
      if (!options?.isCancelled?.()) {
        const msg = err instanceof Error ? err.message : String(err);
        await nativeMod.failTailStream(trackId, msg).catch(() => {});
      }
      return null;
    }
  };

  return {
    proxyUrl,
    resolveTailInBackground,
  };
}

/**
 * Alimenta o cache de cabeça após um MISS quando estamos no Wi-Fi, acelerando os próximos plays.
 */
export function cacheHeadFromStream(stream: AudioStreamResult): void {
  if (!stream?.videoId || !stream.streamUrl) return;
  if (!isProxyReady || !isWifiConnection() || isCurrentlyOffline()) return;
  if (knownDownloadedIds.has(stream.videoId) || isLocalDeviceTrackId(stream.videoId)) return;
  if (cachedHeadIds.has(stream.videoId)) return;
  void prefetchHeadForStream(stream);
}

/**
 * Atualiza a fila de prioridades do pre-warmer em background:
 * 1) 10 últimas ouvidas -> 2) 10 recomendadas "Para você" -> 3) playlists (Favoritos primeiro) -> 4) Top 3 busca.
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
 * - Wi-Fi e 4G/5G: dispara `getAudioStream(trackId)` silenciosamente (alimentando cache + inFlightPromises).
 * - Wi-Fi: se ainda não estiver em `head_cache`, também grava o head-chunk de 160 KB.
 */
export function prefetchOnTouch(trackId: string): void {
  if (!trackId || isLocalDeviceTrackId(trackId)) return;
  if (isCurrentlyOffline()) return;
  if (knownDownloadedIds.has(trackId)) return;

  const now = Date.now();
  const lastAt = lastTouchPrefetchAt.get(trackId) ?? 0;
  if (now - lastAt < TOUCH_PREFETCH_COOLDOWN_MS) return;
  lastTouchPrefetchAt.set(trackId, now);

  void api
    .getAudioStream(trackId)
    .then((stream) => {
      if (isWifiConnection() && isProxyReady && !cachedHeadIds.has(trackId)) {
        return prefetchHeadForStream({ ...stream, videoId: trackId });
      }
      return false;
    })
    .catch(() => {});
}

export function hasCachedHead(trackId: string): boolean {
  return isProxyReady && cachedHeadIds.has(trackId);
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
  prewarmIntervalMs = Math.max(0, ms);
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
  proxyPort = 0;
  proxyToken = '';
  isProxyReady = false;
  initPromise = null;
  cachedHeadIds.clear();
  knownDownloadedIds.clear();
  inFlightHeadPrefetches.clear();
  failedPrewarmAt.clear();
  lastTouchPrefetchAt.clear();
  recentBucket = [];
  recommendedBucket = [];
  playlistBucket = [];
  searchBucket = [];
  priorityQueue = [];
  isAppActive = true;
  isPlaybackBuffering = false;
  explicitActiveDownloads = false;
  prewarmIntervalMs = DEFAULT_PREWARM_INTERVAL_MS;
  isPrewarmingNow = false;
  lastPrewarmCompletedAt = 0;
  lastActiveConnectionType = 'unknown';
  lastStartMetric = null;
}
