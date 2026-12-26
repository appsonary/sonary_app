/**
 * Serviço singleton global de importação de playlists externas com checkpoint em SQLite,
 * retomada automática após queda de rede/processo e ponte opcional com Foreground Service Android.
 *
 * Invariantes:
 * - Zero credenciais/tokens/cookies persistidos em disco (apenas metadados públicos de faixas).
 * - Zero criação de playlists vazias (0 músicas): playlist só é criada no SQLite na 1ª faixa
 *   matched ou quando o usuário confirma uma sugestão na revisão final.
 * - 100% agnóstico de serviço externo (usa `sourceName` dinamicamente).
 */

import { AppState, NativeEventEmitter, NativeModules, Platform } from 'react-native';
import {
  ExternalTrackCandidate,
  isMediaProviderAvailable,
  TrackSummary,
} from './api';
import {
  addTrackToPlaylist,
  addTracksToPlaylistBatch,
  createPlaylist,
  deleteAppSetting,
  FAVORITES_PLAYLIST_ID,
  getAppSetting,
  setAppSetting,
  TrackInput,
} from './database';
import { isCurrentlyOffline, subscribeNetworkStatus } from './networkStatus';
import { isMediaProviderBooting, subscribeMediaProviderState } from './mediaProvider';
import { cancelBackgroundTimer, scheduleBackgroundTimer } from './backgroundTimer';
import {
  matchExternalTracks,
  MatchExternalTracksOptions,
  TrackMatchResult,
} from './trackMatcher';

export const EXTERNAL_IMPORT_JOB_KEY = 'external_import_job_v1';
export const PLAYLIST_IMPORT_EVENT_NAME = 'SonaryPlaylistImportEvent';

const CHECKPOINT_EVERY_N_TRACKS = 3;
const CHECKPOINT_MAX_INTERVAL_MS = 1500;
const NOTIFICATION_THROTTLE_MS = 400;
const SNAPSHOT_THROTTLE_MS = 180;

export type ExternalImportJobStatus =
  | 'idle'
  | 'running'
  | 'paused_offline'
  | 'completed'
  | 'cancelled';

export interface ReviewTrackItem {
  key: string;
  /** ID da playlist externa de origem (permite criar playlist no SQLite sob demanda) */
  playlistExternalId?: string;
  targetPlaylistId: string | null;
  targetPlaylistName: string;
  source: ExternalTrackCandidate;
  status: 'low_confidence' | 'not_found';
  alternatives: TrackSummary[];
  resolvedTrackId?: string;
  /** A busca falhou em todas as tentativas (rede/fonte): a faixa pode existir, só não foi possível buscar */
  searchFailed?: boolean;
}

/**
 * Política de novas tentativas da Fase 2. Falha de busca (timeout, rede, fonte recarregando) não é
 * "música não encontrada": a faixa volta para a fila e só vai para a revisão após esgotar as tentativas.
 */
export interface ExternalImportRetryPolicy {
  /** Tentativas por faixa contando a primeira; ao esgotar vai para a revisão com `searchFailed`. */
  maxSearchAttempts: number;
  /** Espera antes de cada nova rodada das faixas que falharam (índice = rodada - 1; repete o último). */
  retryRoundDelaysMs: number[];
  /** Erros seguidos que indicam a fonte fora do ar: interrompe a rodada sem gastar tentativas. */
  outageErrorThreshold: number;
  /** Espera após cada queda seguida da fonte (repete o último); acorda antes se a fonte voltar. */
  outageBackoffMs: number[];
  /** Quedas seguidas sem nenhum sucesso até pausar o job (retoma quando a fonte volta ou no app). */
  maxOutageStreak: number;
}

export const DEFAULT_EXTERNAL_IMPORT_RETRY_POLICY: ExternalImportRetryPolicy = {
  maxSearchAttempts: 4,
  retryRoundDelaysMs: [3000, 20_000, 60_000],
  outageErrorThreshold: 2,
  // O bloqueio por excesso de buscas pode durar cerca de 15 minutos: espera mais e insiste menos
  outageBackoffMs: [10_000, 30_000, 60_000, 60_000, 120_000],
  maxOutageStreak: 12,
};

export type ExternalImportPauseReason = 'offline' | 'provider_unresponsive';

export interface ExternalImportRetryState {
  /** `retrying`: nova rodada das faixas que falharam; `waiting_provider`: fonte fora do ar. */
  kind: 'retrying' | 'waiting_provider';
  pendingCount: number;
  until: number;
}

export interface PersistedImportPlaylistJob {
  externalId: string;
  name: string;
  description: string | null;
  coverUrl: string | null;
  isLikedSongs: boolean;
  likedSongsMode: 'favorites' | 'new_playlist';
  /** ID real da playlist no SQLite (criada de forma lazy na 1ª faixa matched ou confirmada) */
  targetPlaylistId: string | null;
  targetPlaylistName: string;
  /** Lista completa de faixas extraídas na Fase 1 */
  tracks: ExternalTrackCandidate[];
  /** Índices de `tracks` já processados (matching concluído) */
  resolvedIndices: number[];
  /** IDs públicos já gravados nesta playlist (evita duplicatas inclusive após restart) */
  matchedTrackIds?: string[];
  matchedCount: number;
  status: 'pending' | 'matching' | 'done';
  /** Tentativas de busca que falharam por índice de `tracks` (só faixas ainda pendentes) */
  retryAttempts?: Record<string, number>;
}

export interface ExternalImportJobState {
  jobId: string;
  sourceId: string;
  sourceName: string;
  status: ExternalImportJobStatus;
  playlists: PersistedImportPlaylistJob[];
  activePlaylistIndex: number;
  currentTrackTitle: string;
  playlistsImported: number;
  tracksImported: number;
  lowConfidenceItems: ReviewTrackItem[];
  notFoundItems: ReviewTrackItem[];
  warnings: string[];
  createdAt: number;
  updatedAt: number;
  /** Motivo da pausa atual (`paused_offline`); ausente quando rodando */
  pauseReason?: ExternalImportPauseReason;
  /** Espera em andamento antes de nova tentativa (somente em memória) */
  retryState?: ExternalImportRetryState | null;
}

export interface StartExternalImportPlaylistInput {
  externalId: string;
  name: string;
  description?: string | null;
  coverUrl?: string | null;
  isLikedSongs?: boolean;
  likedSongsMode: 'favorites' | 'new_playlist';
  tracks: ExternalTrackCandidate[];
}

export interface StartExternalImportJobInput {
  sourceId: string;
  sourceName: string;
  playlists: StartExternalImportPlaylistInput[];
  warnings?: string[];
}

export interface ExternalImportJobHooks {
  isOffline?: boolean;
  hasMediaProvider?: boolean;
  onPlaylistsUpdated?: () => void;
  matchOptionsOverride?: Partial<MatchExternalTracksOptions>;
  retryPolicyOverride?: Partial<ExternalImportRetryPolicy>;
}

interface NativePlaylistImportServiceSpec {
  startOrUpdate: (
    title: string,
    subtitle: string,
    current: number,
    total: number,
    indeterminate: boolean
  ) => Promise<void>;
  finish: (title: string, subtitle: string, showDoneNotification: boolean) => Promise<void>;
  stop: () => Promise<void>;
}

type ExternalImportJobListener = (snapshot: ExternalImportJobState | null) => void;

let currentJob: ExternalImportJobState | null = null;
let jobEpoch = 0;
let activeRunPromise: Promise<ExternalImportJobState> | null = null;
let activeAbortController: AbortController | null = null;
let cancelRequested = false;
let taskRemovedRequested = false;
let pauseForOfflineRequested = false;
/** A rede voltou enquanto o loop ainda encerrava a pausa: retoma uma vez assim que ele terminar. */
let resumeAfterRunRequested = false;
let isImportModalVisible = false;
let lastNotificationSentAt = 0;
let lastNotifiedPlaylistIdx = -1;
let lastSnapshotEmittedAt = 0;
let pendingSnapshotTimer: ReturnType<typeof setTimeout> | null = null;
let persistChain: Promise<void> = Promise.resolve();
let activeHooks: ExternalImportJobHooks = {};
let attachedNativeModule: NativePlaylistImportServiceSpec | null = null;
let nativeEventSub: { remove?: () => void } | null = null;
let networkUnsub: (() => void) | null = null;
let providerUnsub: (() => void) | null = null;
let retryWaitWake: (() => void) | null = null;
let providerReadyEpoch = 0;
let activeOutageStreak = 0;
const resolvePlaylistLocks = new Map<string, Promise<{ id: string; name: string }>>();

const listeners = new Set<ExternalImportJobListener>();

function getNativeImportService(): NativePlaylistImportServiceSpec | null {
  if (Platform.OS !== 'android') return null;
  const mod = (NativeModules as Record<string, unknown> | undefined)?.SonaryPlaylistImportService;
  if (
    mod &&
    typeof mod === 'object' &&
    typeof (mod as NativePlaylistImportServiceSpec).startOrUpdate === 'function' &&
    typeof (mod as NativePlaylistImportServiceSpec).finish === 'function' &&
    typeof (mod as NativePlaylistImportServiceSpec).stop === 'function'
  ) {
    return mod as NativePlaylistImportServiceSpec;
  }
  return null;
}

function ensureNativeEventListenerAttached(): void {
  const nativeMod = getNativeImportService();
  if (!nativeMod) {
    if (nativeEventSub) {
      nativeEventSub.remove?.();
      nativeEventSub = null;
      attachedNativeModule = null;
    }
    return;
  }
  if (attachedNativeModule === nativeMod && nativeEventSub) {
    return;
  }
  nativeEventSub?.remove?.();
  attachedNativeModule = nativeMod;
  try {
    const emitter = new NativeEventEmitter(nativeMod as never);
    nativeEventSub = emitter.addListener(
      PLAYLIST_IMPORT_EVENT_NAME,
      (payload: { type?: string } | null | undefined) => {
        if (payload?.type === 'cancel') {
          void cancelExternalImportJob();
        } else if (payload?.type === 'task_removed') {
          void handleNativeTaskRemoved();
        }
      }
    );
  } catch {
    nativeEventSub = null;
  }
}

function ensureNetworkListenerAttached(): void {
  if (networkUnsub) return;
  try {
    networkUnsub = subscribeNetworkStatus((snap) => {
      activeHooks.isOffline = snap.status === 'offline';
      if (!currentJob) return;
      if (snap.status === 'offline' && currentJob.status === 'running') {
        pauseActiveRunForOffline();
      } else if (
        snap.status !== 'offline' &&
        currentJob.status === 'paused_offline' &&
        isProviderReady()
      ) {
        void resumeCurrentJobIfEligible();
      }
    });
  } catch {
    networkUnsub = null;
  }
}

function isOfflineNow(): boolean {
  if (activeHooks.isOffline === true) return true;
  return isCurrentlyOffline();
}

function isProviderReady(): boolean {
  // Durante recarga transitória da sandbox WebView, o provedor continua instalado e volta em seguida
  if (isMediaProviderBooting()) return true;
  if (activeHooks.hasMediaProvider === false) return false;
  if (activeHooks.hasMediaProvider === true) return true;
  return isMediaProviderAvailable();
}

function getRetryPolicy(): ExternalImportRetryPolicy {
  return { ...DEFAULT_EXTERNAL_IMPORT_RETRY_POLICY, ...activeHooks.retryPolicyOverride };
}

function pickDelay(delays: readonly number[], round: number): number {
  if (delays.length === 0) return 0;
  return Math.max(0, delays[Math.min(Math.max(0, round), delays.length - 1)] || 0);
}

/** Acorda a espera de nova tentativa em andamento (cancelar, pausar ou novo job). */
function wakeRetryWait(): void {
  const wake = retryWaitWake;
  retryWaitWake = null;
  wake?.();
}

/**
 * Espera antes de nova tentativa sem segurar a fila: termina antes ao cancelar/pausar e,
 * com `wakeOnProviderReady`, assim que a fonte termina de recarregar (inclusive se `onReady`
 * aconteceu durante a persistência antes de iniciar a espera).
 */
function waitBeforeRetry(
  ms: number,
  wakeOnProviderReady: boolean,
  sinceProviderEpoch?: number
): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  if (
    wakeOnProviderReady &&
    typeof sinceProviderEpoch === 'number' &&
    providerReadyEpoch > sinceProviderEpoch &&
    !isMediaProviderBooting() &&
    isProviderReady()
  ) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let settled = false;
    let unsubscribe: (() => void) | null = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      cancelBackgroundTimer(handle);
      unsubscribe?.();
      if (retryWaitWake === finish) retryWaitWake = null;
      resolve();
    };
    const handle = scheduleBackgroundTimer(finish, ms);
    retryWaitWake = finish;
    if (wakeOnProviderReady) {
      unsubscribe = subscribeMediaProviderState((hasProvider) => {
        if (hasProvider && !isMediaProviderBooting()) finish();
      });
    }
  });
}

/**
 * A fonte que não respondia continua registrada (só recarrega a sandbox): a rede e o app não
 * mudam de estado, então a retomada vem do novo registro do provedor.
 */
function ensureProviderListenerAttached(): void {
  if (providerUnsub) return;
  providerUnsub = subscribeMediaProviderState((hasProvider) => {
    if (hasProvider && !isMediaProviderBooting()) {
      if (activeHooks.hasMediaProvider === false) {
        activeHooks.hasMediaProvider = true;
      }
      providerReadyEpoch += 1;
      activeOutageStreak = 0;
      if (
        currentJob?.status === 'paused_offline' &&
        currentJob.pauseReason === 'provider_unresponsive' &&
        !isOfflineNow() &&
        isProviderReady()
      ) {
        void resumeCurrentJobIfEligible();
      }
    }
  });
}

function sanitizeSafeHttpsUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' ? parsed.toString() : null;
  } catch {
    return null;
  }
}

function sanitizeCandidate(raw: ExternalTrackCandidate): ExternalTrackCandidate {
  return {
    title: String(raw.title || '').trim().slice(0, 200),
    artist: String(raw.artist || '').trim().slice(0, 200),
    ...(Array.isArray(raw.artists) && raw.artists.length > 0
      ? {
          artists: raw.artists
            .filter((a): a is string => typeof a === 'string' && a.trim().length > 0)
            .map((a) => a.trim().slice(0, 120))
            .slice(0, 10),
        }
      : {}),
    ...(typeof raw.album === 'string' && raw.album.trim()
      ? { album: raw.album.trim().slice(0, 200) }
      : {}),
    ...(typeof raw.durationSec === 'number' &&
    Number.isFinite(raw.durationSec) &&
    raw.durationSec > 0
      ? { durationSec: Math.floor(raw.durationSec) }
      : {}),
    ...(typeof raw.isrc === 'string' && raw.isrc.trim()
      ? { isrc: raw.isrc.trim().slice(0, 24) }
      : {}),
  };
}

function sanitizeTrackSummary(raw: TrackSummary): TrackSummary {
  return {
    id: String(raw.id || ''),
    title: String(raw.title || ''),
    artist: String(raw.artist || ''),
    ...(raw.album ? { album: String(raw.album) } : {}),
    duration: Number.isFinite(raw.duration) ? Math.max(0, Math.floor(raw.duration)) : 0,
    formattedDuration: String(raw.formattedDuration || '0:00'),
    thumbnailUrl: sanitizeSafeHttpsUrl(raw.thumbnailUrl) || '',
  };
}

function sanitizeReviewItem(item: ReviewTrackItem): ReviewTrackItem {
  return {
    key: item.key,
    ...(item.playlistExternalId ? { playlistExternalId: item.playlistExternalId } : {}),
    targetPlaylistId: item.targetPlaylistId ?? null,
    targetPlaylistName: item.targetPlaylistName,
    source: sanitizeCandidate(item.source),
    status: item.status,
    alternatives: Object.freeze(
      Array.isArray(item.alternatives) ? item.alternatives.map(sanitizeTrackSummary) : []
    ) as TrackSummary[],
    ...(item.resolvedTrackId ? { resolvedTrackId: item.resolvedTrackId } : {}),
    ...(item.searchFailed ? { searchFailed: true } : {}),
  };
}

function cloneReviewItem(item: ReviewTrackItem): ReviewTrackItem {
  // `source` e `alternatives` já são sanitizados e congelados na criação/hidratação
  return { ...item };
}

function sanitizeRetryAttempts(
  raw: unknown,
  trackCount: number
): Record<string, number> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, number> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const idx = Number(key);
    const attempts = Math.floor(Number(value));
    if (Number.isInteger(idx) && idx >= 0 && idx < trackCount && attempts > 0) {
      out[String(idx)] = attempts;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function sanitizePlaylistJob(pl: PersistedImportPlaylistJob): PersistedImportPlaylistJob {
  const tracks = Object.freeze(
    (Array.isArray(pl.tracks) ? pl.tracks : []).map(sanitizeCandidate)
  ) as ExternalTrackCandidate[];
  const retryAttempts = sanitizeRetryAttempts(pl.retryAttempts, tracks.length);
  return {
    ...(retryAttempts ? { retryAttempts } : {}),
    externalId: pl.externalId,
    name: pl.name,
    description: pl.description ?? null,
    coverUrl: sanitizeSafeHttpsUrl(pl.coverUrl),
    isLikedSongs: Boolean(pl.isLikedSongs),
    likedSongsMode: pl.likedSongsMode === 'new_playlist' ? 'new_playlist' : 'favorites',
    targetPlaylistId: pl.targetPlaylistId ?? null,
    targetPlaylistName: pl.targetPlaylistName,
    tracks,
    resolvedIndices: Array.isArray(pl.resolvedIndices) ? [...pl.resolvedIndices] : [],
    matchedTrackIds: Array.isArray(pl.matchedTrackIds) ? [...pl.matchedTrackIds] : [],
    matchedCount: Math.max(0, Math.floor(Number(pl.matchedCount) || 0)),
    status: pl.status === 'matching' || pl.status === 'done' ? pl.status : 'pending',
  };
}

function clonePlaylistJob(pl: PersistedImportPlaylistJob): PersistedImportPlaylistJob {
  // `tracks` e `coverUrl` são sanitizados e congelados na criação/hidratação -> O(1) por snapshot
  return {
    ...(pl.retryAttempts ? { retryAttempts: { ...pl.retryAttempts } } : {}),
    externalId: pl.externalId,
    name: pl.name,
    description: pl.description ?? null,
    coverUrl: pl.coverUrl,
    isLikedSongs: pl.isLikedSongs,
    likedSongsMode: pl.likedSongsMode,
    targetPlaylistId: pl.targetPlaylistId,
    targetPlaylistName: pl.targetPlaylistName,
    tracks: pl.tracks,
    resolvedIndices: [...pl.resolvedIndices],
    matchedTrackIds: pl.matchedTrackIds ? [...pl.matchedTrackIds] : [],
    matchedCount: pl.matchedCount,
    status: pl.status,
  };
}

function cloneJobState(job: ExternalImportJobState | null): ExternalImportJobState | null {
  if (!job) return null;
  return {
    jobId: job.jobId,
    sourceId: job.sourceId,
    sourceName: job.sourceName,
    status: job.status,
    playlists: job.playlists.map(clonePlaylistJob),
    activePlaylistIndex: job.activePlaylistIndex,
    currentTrackTitle: job.currentTrackTitle,
    playlistsImported: job.playlistsImported,
    tracksImported: job.tracksImported,
    lowConfidenceItems: job.lowConfidenceItems.map(cloneReviewItem),
    notFoundItems: job.notFoundItems.map(cloneReviewItem),
    warnings: [...job.warnings],
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    ...(job.pauseReason ? { pauseReason: job.pauseReason } : {}),
    ...(job.retryState ? { retryState: { ...job.retryState } } : {}),
  };
}

/**
 * Faixas já resolvidas em memória cuja gravação em `playlist_tracks` ainda não foi confirmada
 * (índice em `tracks` -> ID da faixa), por playlist do job.
 */
const uncommittedTracks = new WeakMap<PersistedImportPlaylistJob, Map<number, string>>();

/**
 * Grava o job sem o estado de espera (só faz sentido no processo atual) e sem as faixas ainda não
 * confirmadas em `playlist_tracks`: se o processo morrer, elas continuam pendentes e são refeitas.
 */
function serializeJobForPersistence(job: ExternalImportJobState): string {
  const { retryState: _retryState, ...persistable } = job;
  let uncommittedTotal = 0;
  const playlists = job.playlists.map((pl) => {
    const uncommitted = uncommittedTracks.get(pl);
    if (!uncommitted || uncommitted.size === 0) return pl;
    uncommittedTotal += uncommitted.size;
    const uncommittedIds = new Set(uncommitted.values());
    return {
      ...pl,
      resolvedIndices: pl.resolvedIndices.filter((idx) => !uncommitted.has(idx)),
      matchedTrackIds: (pl.matchedTrackIds || []).filter((id) => !uncommittedIds.has(id)),
      matchedCount: Math.max(0, pl.matchedCount - uncommitted.size),
    };
  });
  return JSON.stringify({
    ...persistable,
    playlists,
    tracksImported: Math.max(0, job.tracksImported - uncommittedTotal),
  });
}

function cancelPendingSnapshotTimer(): void {
  if (pendingSnapshotTimer !== null) {
    clearTimeout(pendingSnapshotTimer);
    pendingSnapshotTimer = null;
  }
}

function emitSnapshot(): void {
  cancelPendingSnapshotTimer();
  lastSnapshotEmittedAt = Date.now();
  const snap = cloneJobState(currentJob);
  for (const listener of Array.from(listeners)) {
    try {
      listener(snap);
    } catch {
      // Isola falhas de assinantes individuais
    }
  }
}

/** Agrupa emissões intermediárias por faixa para evitar rajadas na JS thread durante lotes grandes. */
function scheduleThrottledSnapshot(): void {
  if (listeners.size === 0) return;
  const elapsed = Date.now() - lastSnapshotEmittedAt;
  if (elapsed >= SNAPSHOT_THROTTLE_MS) {
    emitSnapshot();
    return;
  }
  if (pendingSnapshotTimer !== null) return;
  pendingSnapshotTimer = setTimeout(() => {
    pendingSnapshotTimer = null;
    emitSnapshot();
  }, Math.max(1, SNAPSHOT_THROTTLE_MS - elapsed));
  (pendingSnapshotTimer as { unref?: () => void }).unref?.();
}

function enqueuePersistJob(job: ExternalImportJobState | null): Promise<void> {
  // JSON.stringify captura o estado de forma síncrona sem precisar clonar todas as listas antes
  const payload = job ? serializeJobForPersistence(job) : null;
  // Sem job, apaga a linha em vez de deixar um valor vazio para trás
  const write = () =>
    payload === null
      ? deleteAppSetting(EXTERNAL_IMPORT_JOB_KEY)
      : setAppSetting(EXTERNAL_IMPORT_JOB_KEY, payload);
  const next = persistChain
    .then(write, write)
    .catch(() => {
      // Falha transitória de escrita não trava a fila
    });
  persistChain = next;
  return next;
}

function parsePersistedJob(raw: string | null): ExternalImportJobState | null {
  if (!raw || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<ExternalImportJobState> | null;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    if (typeof parsed.jobId !== 'string' || !parsed.jobId.trim()) return null;
    if (typeof parsed.sourceId !== 'string' || !parsed.sourceId.trim()) return null;
    if (!Array.isArray(parsed.playlists)) return null;

    const validStatuses: ExternalImportJobStatus[] = [
      'idle',
      'running',
      'paused_offline',
      'completed',
      'cancelled',
    ];
    const status: ExternalImportJobStatus = validStatuses.includes(
      parsed.status as ExternalImportJobStatus
    )
      ? (parsed.status as ExternalImportJobStatus)
      : 'idle';
    if (status === 'idle') return null;

    const playlists = parsed.playlists
      .filter((p): p is PersistedImportPlaylistJob => Boolean(p && typeof p === 'object' && p.externalId))
      .map(sanitizePlaylistJob);

    return {
      jobId: parsed.jobId.trim(),
      sourceId: parsed.sourceId.trim(),
      sourceName:
        typeof parsed.sourceName === 'string' && parsed.sourceName.trim()
          ? parsed.sourceName.trim()
          : 'Serviço externo',
      status,
      playlists,
      activePlaylistIndex: Math.max(
        0,
        Math.min(
          Math.max(0, playlists.length - 1),
          Math.floor(Number(parsed.activePlaylistIndex) || 0)
        )
      ),
      currentTrackTitle: typeof parsed.currentTrackTitle === 'string' ? parsed.currentTrackTitle : '',
      playlistsImported: Math.max(0, Math.floor(Number(parsed.playlistsImported) || 0)),
      tracksImported: Math.max(0, Math.floor(Number(parsed.tracksImported) || 0)),
      lowConfidenceItems: Array.isArray(parsed.lowConfidenceItems)
        ? parsed.lowConfidenceItems.map(sanitizeReviewItem)
        : [],
      notFoundItems: Array.isArray(parsed.notFoundItems)
        ? parsed.notFoundItems.map(sanitizeReviewItem)
        : [],
      warnings: Array.isArray(parsed.warnings)
        ? parsed.warnings.filter((w): w is string => typeof w === 'string' && w.trim().length > 0)
        : [],
      createdAt: Number(parsed.createdAt) || Date.now(),
      updatedAt: Number(parsed.updatedAt) || Date.now(),
      ...(status === 'paused_offline' &&
      (parsed.pauseReason === 'offline' || parsed.pauseReason === 'provider_unresponsive')
        ? { pauseReason: parsed.pauseReason }
        : {}),
    };
  } catch {
    return null;
  }
}

function buildProgressNotificationParams(job: ExternalImportJobState): {
  title: string;
  subtitle: string;
  current: number;
  total: number;
  indeterminate: boolean;
} {
  const totalPlaylists = job.playlists.length;
  const activeIdx = Math.max(0, Math.min(totalPlaylists - 1, job.activePlaylistIndex));
  const pl = job.playlists[activeIdx];
  const title =
    totalPlaylists > 1
      ? `Importando • ${activeIdx + 1}/${totalPlaylists}`
      : 'Sincronizando playlists';

  if (!pl) {
    return {
      title,
      subtitle: 'Sincronizando em segundo plano...',
      current: 0,
      total: 0,
      indeterminate: true,
    };
  }

  const done = pl.resolvedIndices.length;
  const total = pl.tracks.length;
  return {
    title,
    subtitle: `${pl.name} • ${done} de ${total}`,
    current: done,
    total,
    indeterminate: total <= 0,
  };
}

/** Contagens do que NÃO entrou na playlist, usadas no resumo, no banner e na notificação. */
export function getExternalImportPendingCounts(
  job: Pick<ExternalImportJobState, 'lowConfidenceItems' | 'notFoundItems'>
): { toConfirm: number; notFound: number } {
  return {
    toConfirm: job.lowConfidenceItems.filter((item) => !item.resolvedTrackId).length,
    notFound: job.notFoundItems.filter((item) => !item.resolvedTrackId).length,
  };
}

/** Ex.: "2 não encontradas • 1 para confirmar". Vazio quando tudo foi importado. */
export function formatExternalImportPending(
  job: Pick<ExternalImportJobState, 'lowConfidenceItems' | 'notFoundItems'>
): string {
  const { toConfirm, notFound } = getExternalImportPendingCounts(job);
  const parts: string[] = [];
  if (notFound > 0) {
    parts.push(`${notFound} ${notFound === 1 ? 'não encontrada' : 'não encontradas'}`);
  }
  if (toConfirm > 0) parts.push(`${toConfirm} para confirmar`);
  return parts.join(' • ');
}

function buildCompletionNotificationSubtitle(job: ExternalImportJobState): string {
  const plLabel = `${job.playlistsImported} ${job.playlistsImported === 1 ? 'playlist' : 'playlists'}`;
  const trkLabel = `${job.tracksImported} ${job.tracksImported === 1 ? 'música' : 'músicas'}`;
  const pending = formatExternalImportPending(job);
  return pending ? `${plLabel} • ${trkLabel} • ${pending}` : `${plLabel} • ${trkLabel}`;
}

function notifyNativeProgress(job: ExternalImportJobState, force: boolean = false): void {
  const nativeMod = getNativeImportService();
  if (!nativeMod) return;
  const now = Date.now();
  const playlistChanged = job.activePlaylistIndex !== lastNotifiedPlaylistIdx;
  if (!force && !playlistChanged && now - lastNotificationSentAt < NOTIFICATION_THROTTLE_MS) {
    return;
  }
  lastNotificationSentAt = now;
  lastNotifiedPlaylistIdx = job.activePlaylistIndex;
  const params = buildProgressNotificationParams(job);
  void nativeMod
    .startOrUpdate(
      params.title,
      params.subtitle,
      params.current,
      params.total,
      params.indeterminate
    )
    .catch(() => {});
}

async function notifyNativeFinish(job: ExternalImportJobState): Promise<void> {
  const nativeMod = getNativeImportService();
  if (!nativeMod) return;
  const showDoneNotification = AppState?.currentState !== 'active' || !isImportModalVisible;
  const title = 'Importação concluída';
  const subtitle = buildCompletionNotificationSubtitle(job);
  try {
    await nativeMod.finish(title, subtitle, showDoneNotification);
  } catch {
    // Falha nativa não deve quebrar conclusão
  }
}

async function notifyNativeStop(): Promise<void> {
  const nativeMod = getNativeImportService();
  if (!nativeMod) return;
  try {
    await nativeMod.stop();
  } catch {
    // ignore
  }
}

function getCurrentPauseReason(): ExternalImportPauseReason {
  return isOfflineNow() ? 'offline' : 'provider_unresponsive';
}

function pauseActiveRunForOffline(): void {
  if (!currentJob || currentJob.status !== 'running') return;
  pauseForOfflineRequested = true;
  activeAbortController?.abort();
  wakeRetryWait();
  currentJob.status = 'paused_offline';
  currentJob.pauseReason = getCurrentPauseReason();
  currentJob.retryState = null;
  currentJob.updatedAt = Date.now();
  emitSnapshot();
  // Quando o loop ativo está rodando, ele faz flush das faixas pendentes antes de persistir o checkpoint
  if (!activeRunPromise) {
    void enqueuePersistJob(currentJob);
  }
  void notifyNativeStop();
}

async function handleNativeTaskRemoved(): Promise<void> {
  if (!currentJob || currentJob.status !== 'running') {
    await notifyNativeStop();
    return;
  }
  taskRemovedRequested = true;
  activeAbortController?.abort();
  wakeRetryWait();
  if (activeRunPromise) {
    await activeRunPromise.catch(() => {});
  }
  await persistChain;
  await notifyNativeStop();
}

interface PendingDbTrack {
  originalIdx: number;
  /** Tentativas já gastas antes de resolver, restauradas se a gravação falhar */
  previousAttempts: number;
  track: TrackInput;
}

/** Falha de um assinante da UI não pode interromper a importação. */
function notifyPlaylistsUpdated(): void {
  try {
    activeHooks.onPlaylistsUpdated?.();
  } catch {
    // ignore
  }
}

async function runJobLoop(startedEpoch: number): Promise<ExternalImportJobState> {
  ensureNativeEventListenerAttached();
  ensureNetworkListenerAttached();
  ensureProviderListenerAttached();

  const job = currentJob;
  if (!job) {
    return createIdlePlaceholder();
  }
  const isStaleEpoch = () => !currentJob || currentJob !== job || startedEpoch !== jobEpoch;
  const policy = getRetryPolicy();

  let tracksSinceCheckpoint = 0;
  let lastCheckpointAt = Date.now();
  // Quedas seguidas da fonte sem nenhuma busca bem-sucedida entre elas
  activeOutageStreak = 0;
  let pauseForProviderUnresponsive = false;
  // Reaproveita resultados sem erro entre playlists do mesmo job (ex.: Curtidas + playlists)
  const jobMatchCache = new Map<string, Omit<TrackMatchResult, 'source'>>();

  const setRetryState = (state: ExternalImportRetryState | null) => {
    if (isStaleEpoch()) return;
    job.retryState = state;
    job.updatedAt = Date.now();
    emitSnapshot();
  };

  /** Espera a fonte voltar sem gastar tentativas das faixas; `false` quando deve pausar o job. */
  const waitForProviderOutage = async (
    pendingCount: number,
    sinceProviderEpoch?: number
  ): Promise<boolean> => {
    if (
      typeof sinceProviderEpoch === 'number' &&
      providerReadyEpoch > sinceProviderEpoch &&
      !isMediaProviderBooting() &&
      isProviderReady()
    ) {
      return true;
    }
    activeOutageStreak += 1;
    if (activeOutageStreak > policy.maxOutageStreak) {
      pauseForProviderUnresponsive = true;
      return false;
    }
    const delay = pickDelay(policy.outageBackoffMs, activeOutageStreak - 1);
    setRetryState({ kind: 'waiting_provider', pendingCount, until: Date.now() + delay });
    await waitBeforeRetry(delay, true, sinceProviderEpoch);
    setRetryState(null);
    return true;
  };

  const markPlaylistDone = async (pl: PersistedImportPlaylistJob) => {
    pl.status = 'done';
    delete pl.retryAttempts;
    job.updatedAt = Date.now();
    tracksSinceCheckpoint = 0;
    lastCheckpointAt = Date.now();
    await enqueuePersistJob(job);
    if (pl.matchedCount > 0) {
      notifyPlaylistsUpdated();
    }
    emitSnapshot();
  };

  try {
    while (!isStaleEpoch()) {
      if (cancelRequested || taskRemovedRequested) {
        break;
      }
      if (isOfflineNow() || !isProviderReady()) {
        pauseForOfflineRequested = true;
        break;
      }

      const nextIdx = job.playlists.findIndex((p) => p.status !== 'done');
      if (nextIdx === -1) {
        break;
      }

      const pl = job.playlists[nextIdx];
      const resolvedSet = new Set<number>(pl.resolvedIndices);
      const pendingOriginalIndices: number[] = [];
      const pendingTracks: ExternalTrackCandidate[] = [];
      for (let idx = 0; idx < pl.tracks.length; idx += 1) {
        if (!resolvedSet.has(idx)) {
          pendingOriginalIndices.push(idx);
          pendingTracks.push(pl.tracks[idx]);
        }
      }

      // Depois de uma queda, testa com uma única música antes de voltar ao ritmo normal. Alterna a
      // música a cada teste para que uma faixa problemática não segure a playlist inteira.
      const isProbe = activeOutageStreak > 0 && pendingTracks.length > 1;
      const totalPending = pendingTracks.length;
      if (isProbe) {
        const probeAt = (activeOutageStreak - 1) % pendingTracks.length;
        pendingOriginalIndices.splice(0, totalPending, pendingOriginalIndices[probeAt]);
        pendingTracks.splice(0, totalPending, pendingTracks[probeAt]);
      }

      if (pendingTracks.length === 0) {
        pl.status = 'done';
        delete pl.retryAttempts;
        job.updatedAt = Date.now();
        await enqueuePersistJob(job);
        emitSnapshot();
        continue;
      }

      job.activePlaylistIndex = nextIdx;
      pl.status = 'matching';
      job.currentTrackTitle = pendingTracks[0]?.title || '';
      job.updatedAt = Date.now();
      emitSnapshot();
      notifyNativeProgress(job, true);

      // Fonte recarregando a sandbox: as buscas falhariam na hora; espera o novo registro
      if (isMediaProviderBooting()) {
        if (!(await waitForProviderOutage(totalPending, providerReadyEpoch))) break;
        continue;
      }

      const matchedIdSet = new Set<string>(pl.matchedTrackIds || []);
      let playlistCreateLock: Promise<string> | null = null;
      let playlistNotifiedFirstSave = pl.matchedCount > 0;
      const pendingDbTracks: PendingDbTrack[] = [];
      const uncommitted = new Map<number, string>();
      uncommittedTracks.set(pl, uncommitted);
      let dbFlushChain: Promise<void> = Promise.resolve();

      const ensureTargetPlaylistId = async (): Promise<string> => {
        if (pl.targetPlaylistId) return pl.targetPlaylistId;
        if (pl.isLikedSongs && pl.likedSongsMode === 'favorites') {
          pl.targetPlaylistId = FAVORITES_PLAYLIST_ID;
          pl.targetPlaylistName = 'Músicas Curtidas';
          return FAVORITES_PLAYLIST_ID;
        }
        if (!playlistCreateLock) {
          playlistCreateLock = (async () => {
            try {
              const created = await createPlaylist(pl.name, pl.description || undefined);
              pl.targetPlaylistId = created.id;
              pl.targetPlaylistName = created.name;
              // Salva o vínculo antes da 1ª faixa: se o processo morrer aqui, a retomada reusa a playlist
              if (!isStaleEpoch()) await enqueuePersistJob(job);
              return created.id;
            } catch (err) {
              playlistCreateLock = null;
              throw err;
            }
          })();
        }
        return playlistCreateLock;
      };

      const syncReviewTargets = () => {
        // Atualiza referências de review caso targetPlaylistId tenha sido criado depois de itens anteriores
        if (!pl.targetPlaylistId) return;
        for (const item of job.lowConfidenceItems) {
          if (item.playlistExternalId === pl.externalId && !item.targetPlaylistId) {
            item.targetPlaylistId = pl.targetPlaylistId;
            item.targetPlaylistName = pl.targetPlaylistName;
          }
        }
        for (const item of job.notFoundItems) {
          if (item.playlistExternalId === pl.externalId && !item.targetPlaylistId) {
            item.targetPlaylistId = pl.targetPlaylistId;
            item.targetPlaylistName = pl.targetPlaylistName;
          }
        }
      };

      /** Devolve à fila uma faixa que não pôde ser gravada: volta a ficar pendente na próxima rodada. */
      const revertUnsavedTrack = (entry: PendingDbTrack) => {
        uncommitted.delete(entry.originalIdx);
        matchedIdSet.delete(entry.track.id);
        resolvedSet.delete(entry.originalIdx);
        pl.matchedTrackIds = Array.from(matchedIdSet);
        pl.resolvedIndices = Array.from(resolvedSet).sort((a, b) => a - b);
        pl.matchedCount = Math.max(0, pl.matchedCount - 1);
        job.tracksImported = Math.max(0, job.tracksImported - 1);
        if (entry.previousAttempts > 0) {
          pl.retryAttempts = {
            ...pl.retryAttempts,
            [String(entry.originalIdx)]: entry.previousAttempts,
          };
        }
      };

      const writeDbBatch = async (entries: PendingDbTrack[]): Promise<void> => {
        const targetId = await ensureTargetPlaylistId();
        if (isStaleEpoch()) return;
        await addTracksToPlaylistBatch(
          targetId,
          entries.map((entry) => entry.track)
        );
        for (const entry of entries) uncommitted.delete(entry.originalIdx);
      };

      /** Grava as faixas acumuladas. Nunca rejeita: o que não for gravado volta a ficar pendente. */
      const flushPendingDbTracks = (): Promise<void> => {
        const doFlush = async () => {
          if (pendingDbTracks.length === 0 || isStaleEpoch()) return;
          const batchToWrite = pendingDbTracks.splice(0, pendingDbTracks.length);
          let savedAny = false;
          try {
            await writeDbBatch(batchToWrite);
            savedAny = true;
          } catch {
            // Regrava uma a uma para que uma faixa inválida não descarte o lote inteiro
            for (const entry of batchToWrite) {
              if (isStaleEpoch()) return;
              try {
                if (batchToWrite.length === 1) throw new Error('Lote de uma faixa já falhou.');
                await writeDbBatch([entry]);
                savedAny = true;
              } catch {
                revertUnsavedTrack(entry);
              }
            }
          }
          if (isStaleEpoch() || !savedAny) return;
          syncReviewTargets();
          if (!playlistNotifiedFirstSave) {
            playlistNotifiedFirstSave = true;
            job.playlistsImported += 1;
            notifyPlaylistsUpdated();
          }
        };
        dbFlushChain = dbFlushChain.then(doFlush);
        return dbFlushChain;
      };

      /** Espera toda faixa resolvida estar gravada, inclusive as que chegam durante a espera. */
      const drainPendingDbTracks = async (): Promise<void> => {
        while (uncommitted.size > 0 && !isStaleEpoch()) {
          await flushPendingDbTracks();
        }
      };

      const pushNotFound = (originalIdx: number, source: ExternalTrackCandidate, searchFailed: boolean) => {
        const reviewKey = `${pl.externalId}:nf:${nextIdx}:${originalIdx}:${source.title}`;
        if (job.notFoundItems.some((i) => i.key === reviewKey)) return;
        job.notFoundItems.push({
          key: reviewKey,
          playlistExternalId: pl.externalId,
          targetPlaylistId: pl.targetPlaylistId,
          targetPlaylistName: pl.targetPlaylistName,
          source: sanitizeCandidate(source),
          status: 'not_found',
          alternatives: Object.freeze([] as TrackSummary[]) as TrackSummary[],
          ...(searchFailed ? { searchFailed: true } : {}),
        });
      };

      const controller = new AbortController();
      activeAbortController = controller;

      let consecutiveErrors = 0;
      let outageDetected = false;
      let outageStartProviderEpoch = providerReadyEpoch;
      let passHadSuccess = false;

      const batch = await matchExternalTracks(pendingTracks, {
        retryStalledSearch: false,
        ...activeHooks.matchOptionsOverride,
        sharedCache: jobMatchCache,
        signal: controller.signal,
        shouldCancel: () =>
          isStaleEpoch() ||
          cancelRequested ||
          taskRemovedRequested ||
          pauseForOfflineRequested ||
          outageDetected,
        onTrackStarted: (_localIdx: number, source: ExternalTrackCandidate) => {
          if (isStaleEpoch() || cancelRequested || taskRemovedRequested || pauseForOfflineRequested) {
            return;
          }
          const nextTitle = source.title || '';
          if (nextTitle && job.currentTrackTitle !== nextTitle) {
            job.currentTrackTitle = nextTitle;
            job.updatedAt = Date.now();
            scheduleThrottledSnapshot();
          }
        },
        onTrackResolved: async (localIdx: number, result: TrackMatchResult) => {
          if (isStaleEpoch() || cancelRequested || taskRemovedRequested || pauseForOfflineRequested) {
            return;
          }

          // Falha de busca (timeout, rede, fonte recarregando) não é "não encontrada":
          // a faixa continua pendente e volta na próxima rodada.
          if (result.error) {
            if (isOfflineNow() || !isProviderReady()) {
              pauseForOfflineRequested = true;
              controller.abort();
              return;
            }
            if (isMediaProviderBooting()) {
              if (consecutiveErrors === 0) {
                outageStartProviderEpoch = providerReadyEpoch;
              }
              outageDetected = true;
              controller.abort();
              return;
            }
            if (consecutiveErrors === 0) {
              outageStartProviderEpoch = providerReadyEpoch;
            }
            consecutiveErrors += 1;
            if (!outageDetected && consecutiveErrors >= (isProbe ? 1 : policy.outageErrorThreshold)) {
              outageDetected = true;
              controller.abort();
            }
            return;
          }
          consecutiveErrors = 0;
          passHadSuccess = true;

          const originalIdx = pendingOriginalIndices[localIdx];
          if (originalIdx === undefined || resolvedSet.has(originalIdx)) {
            return;
          }

          let needsFirstSave = false;
          if (result.status === 'matched' && result.bestMatch?.id) {
            const track = result.bestMatch;
            if (!matchedIdSet.has(track.id)) {
              // Reserva síncrona antes de qualquer await para impedir duplicação sob concorrência
              matchedIdSet.add(track.id);
              uncommitted.set(originalIdx, track.id);
              pendingDbTracks.push({
                originalIdx,
                previousAttempts: pl.retryAttempts?.[String(originalIdx)] || 0,
                track: {
                  id: track.id,
                  title: track.title,
                  artist: track.artist,
                  duration: track.duration,
                  thumbnailUrl: track.thumbnailUrl,
                },
              });
              pl.matchedTrackIds = Array.from(matchedIdSet);
              pl.matchedCount += 1;
              job.tracksImported += 1;
              needsFirstSave = !playlistNotifiedFirstSave;
            }
          } else if (result.status === 'low_confidence') {
            const reviewKey = `${pl.externalId}:low:${nextIdx}:${originalIdx}:${result.source.title}`;
            if (!job.lowConfidenceItems.some((i) => i.key === reviewKey)) {
              job.lowConfidenceItems.push({
                key: reviewKey,
                playlistExternalId: pl.externalId,
                targetPlaylistId: pl.targetPlaylistId,
                targetPlaylistName: pl.targetPlaylistName,
                source: sanitizeCandidate(result.source),
                status: 'low_confidence',
                alternatives: Object.freeze(result.alternatives.map(sanitizeTrackSummary)) as TrackSummary[],
              });
            }
          } else {
            pushNotFound(originalIdx, result.source, false);
          }

          // Marcada antes de qualquer await: se a gravação falhar, `revertUnsavedTrack` desfaz
          resolvedSet.add(originalIdx);
          if (pl.retryAttempts) {
            delete pl.retryAttempts[String(originalIdx)];
          }
          pl.resolvedIndices = Array.from(resolvedSet).sort((a, b) => a - b);

          if (needsFirstSave) {
            await flushPendingDbTracks();
            if (isStaleEpoch()) {
              return;
            }
          }

          syncReviewTargets();

          if (!job.currentTrackTitle && result.source.title) {
            job.currentTrackTitle = result.source.title;
          }
          job.updatedAt = Date.now();
          tracksSinceCheckpoint += 1;

          scheduleThrottledSnapshot();
          notifyNativeProgress(job, false);

          const now = Date.now();
          if (
            tracksSinceCheckpoint >= CHECKPOINT_EVERY_N_TRACKS ||
            now - lastCheckpointAt >= CHECKPOINT_MAX_INTERVAL_MS
          ) {
            tracksSinceCheckpoint = 0;
            lastCheckpointAt = now;
            await drainPendingDbTracks();
            if (isStaleEpoch()) {
              return;
            }
            await enqueuePersistJob(job);
          }
        },
      });

      if (activeAbortController === controller) {
        activeAbortController = null;
      }

      await drainPendingDbTracks();

      if (isStaleEpoch()) {
        break;
      }

      if (cancelRequested || taskRemovedRequested || pauseForOfflineRequested) {
        break;
      }

      if (passHadSuccess) {
        activeOutageStreak = 0;
      }

      if (pl.resolvedIndices.length >= pl.tracks.length) {
        await markPlaylistDone(pl);
        continue;
      }

      if (outageDetected) {
        // Fonte fora do ar: nenhuma tentativa é gasta; espera e repete as faixas pendentes
        await enqueuePersistJob(job);
        if (
          !(await waitForProviderOutage(
            pl.tracks.length - pl.resolvedIndices.length,
            outageStartProviderEpoch
          ))
        ) {
          break;
        }
        continue;
      }

      if (batch.cancelled) {
        break;
      }

      // Teste bem-sucedido: segue com as demais sem contar tentativa nem esperar
      if (isProbe && passHadSuccess) {
        continue;
      }

      // Rodada completa com falhas isoladas: conta a tentativa de cada faixa ainda pendente.
      // Ao esgotar, vai para a revisão marcada como "busca falhou" (a pessoa ainda pode buscar à mão).
      const attempts: Record<string, number> = { ...(pl.retryAttempts || {}) };
      let highestAttempt = 0;
      for (const originalIdx of pendingOriginalIndices) {
        if (resolvedSet.has(originalIdx)) continue;
        const key = String(originalIdx);
        const nextAttempt = (attempts[key] || 0) + 1;
        if (nextAttempt >= policy.maxSearchAttempts) {
          delete attempts[key];
          pushNotFound(originalIdx, pl.tracks[originalIdx], true);
          resolvedSet.add(originalIdx);
        } else {
          attempts[key] = nextAttempt;
          highestAttempt = Math.max(highestAttempt, nextAttempt);
        }
      }
      if (Object.keys(attempts).length > 0) {
        pl.retryAttempts = attempts;
      } else {
        delete pl.retryAttempts;
      }
      syncReviewTargets();
      pl.resolvedIndices = Array.from(resolvedSet).sort((a, b) => a - b);
      job.updatedAt = Date.now();
      await enqueuePersistJob(job);
      emitSnapshot();
      notifyNativeProgress(job, false);

      if (pl.resolvedIndices.length >= pl.tracks.length) {
        await markPlaylistDone(pl);
        continue;
      }

      const delay = pickDelay(policy.retryRoundDelaysMs, highestAttempt - 1);
      setRetryState({
        kind: 'retrying',
        pendingCount: pl.tracks.length - pl.resolvedIndices.length,
        until: Date.now() + delay,
      });
      await waitBeforeRetry(delay, false);
      setRetryState(null);
    }

    if (isStaleEpoch()) {
      return cloneJobState(currentJob) || createIdlePlaceholder();
    }

    job.retryState = null;

    if (taskRemovedRequested) {
      // Interrompe execução em memória mantendo status 'running' e último checkpoint intacto no SQLite
      if (tracksSinceCheckpoint > 0) {
        await enqueuePersistJob(job);
      } else {
        await persistChain;
      }
      await notifyNativeStop();
      emitSnapshot();
      return cloneJobState(job)!;
    }

    if (cancelRequested) {
      job.status = 'cancelled';
      delete job.pauseReason;
      job.updatedAt = Date.now();
      emitSnapshot();
      await enqueuePersistJob(job);
      await notifyNativeStop();
      if (job.tracksImported > 0) {
        notifyPlaylistsUpdated();
      }
      return cloneJobState(job)!;
    }

    if (pauseForProviderUnresponsive && !pauseForOfflineRequested) {
      job.status = 'paused_offline';
      job.pauseReason = 'provider_unresponsive';
      job.updatedAt = Date.now();
      await enqueuePersistJob(job);
      await notifyNativeStop();
      emitSnapshot();
      return cloneJobState(job)!;
    }

    if (pauseForOfflineRequested || isOfflineNow() || !isProviderReady()) {
      job.status = 'paused_offline';
      job.pauseReason = getCurrentPauseReason();
      job.updatedAt = Date.now();
      await enqueuePersistJob(job);
      await notifyNativeStop();
      emitSnapshot();
      return cloneJobState(job)!;
    }

    job.status = 'completed';
    delete job.pauseReason;
    job.updatedAt = Date.now();
    await enqueuePersistJob(job);
    if (job.tracksImported > 0) {
      notifyPlaylistsUpdated();
    }
    emitSnapshot();
    await notifyNativeFinish(job);
    return cloneJobState(job)!;
  } catch {
    if (isStaleEpoch()) {
      return cloneJobState(currentJob) || createIdlePlaceholder();
    }
    // Erro inesperado: nunca deixa o job 'running' sem um loop ativo. Fica pausado e retomável
    // (ou cancelado, se a pessoa já tinha pedido), sem perder o que foi gravado.
    if (job.status === 'running' || job.status === 'paused_offline') {
      if (cancelRequested) {
        job.status = 'cancelled';
        delete job.pauseReason;
      } else {
        job.status = 'paused_offline';
        job.pauseReason = getCurrentPauseReason();
      }
    }
    job.retryState = null;
    job.updatedAt = Date.now();
    await enqueuePersistJob(job);
    await notifyNativeStop();
    emitSnapshot();
    return cloneJobState(job)!;
  } finally {
    if (startedEpoch === jobEpoch) {
      activeAbortController = null;
    }
  }
}

function createIdlePlaceholder(): ExternalImportJobState {
  const now = Date.now();
  return {
    jobId: '',
    sourceId: '',
    sourceName: '',
    status: 'idle',
    playlists: [],
    activePlaylistIndex: 0,
    currentTrackTitle: '',
    playlistsImported: 0,
    tracksImported: 0,
    lowConfidenceItems: [],
    notFoundItems: [],
    warnings: [],
    createdAt: now,
    updatedAt: now,
  };
}

function resumeCurrentJobIfEligible(): Promise<ExternalImportJobState> | null {
  if (!currentJob) return null;
  if (activeRunPromise) {
    if (
      pauseForOfflineRequested &&
      !cancelRequested &&
      !taskRemovedRequested &&
      !isOfflineNow() &&
      isProviderReady()
    ) {
      resumeAfterRunRequested = true;
    }
    return activeRunPromise;
  }
  if (currentJob.status !== 'running' && currentJob.status !== 'paused_offline') {
    return null;
  }
  if (isOfflineNow() || !isProviderReady()) {
    const reason = getCurrentPauseReason();
    if (currentJob.status !== 'paused_offline' || currentJob.pauseReason !== reason) {
      currentJob.status = 'paused_offline';
      currentJob.pauseReason = reason;
      currentJob.updatedAt = Date.now();
      void enqueuePersistJob(currentJob);
      void notifyNativeStop();
      emitSnapshot();
    }
    return null;
  }

  cancelRequested = false;
  taskRemovedRequested = false;
  pauseForOfflineRequested = false;
  resumeAfterRunRequested = false;
  currentJob.status = 'running';
  delete currentJob.pauseReason;
  currentJob.retryState = null;
  currentJob.updatedAt = Date.now();
  lastNotificationSentAt = 0;
  lastNotifiedPlaylistIdx = -1;
  emitSnapshot();

  const startedEpoch = jobEpoch;
  const runAndMaybeResume = async (): Promise<ExternalImportJobState> => {
    let finalState: ExternalImportJobState;
    try {
      finalState = await runJobLoop(startedEpoch);
    } finally {
      if (activeRunPromise === run) {
        activeRunPromise = null;
      }
    }
    if (startedEpoch !== jobEpoch || !resumeAfterRunRequested) return finalState;
    resumeAfterRunRequested = false;
    if (cancelRequested || taskRemovedRequested || currentJob?.status !== 'paused_offline') {
      return finalState;
    }
    return resumeCurrentJobIfEligible() ?? finalState;
  };
  const run: Promise<ExternalImportJobState> = runAndMaybeResume();
  activeRunPromise = run;
  return run;
}

export function subscribeExternalImportJob(listener: ExternalImportJobListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getExternalImportJobSnapshot(): ExternalImportJobState | null {
  return cloneJobState(currentJob);
}

export function setExternalImportModalVisible(visible: boolean): void {
  isImportModalVisible = Boolean(visible);
}

/**
 * Inicia um novo job global de sincronização (Fase 2) após a extração rápida das faixas na WebView.
 * Persiste imediatamente os metadados públicos no SQLite e inicia o matching em segundo plano.
 */
export async function startExternalImportJob(
  input: StartExternalImportJobInput,
  hooks: ExternalImportJobHooks = {}
): Promise<{ jobId: string; completion: Promise<ExternalImportJobState> }> {
  // Cancela e aguarda execução anterior caso exista (evita mutação cross-job em workers pendentes)
  const prevRun = activeRunPromise;
  jobEpoch += 1;
  wakeRetryWait();
  if (activeAbortController) {
    cancelRequested = true;
    activeAbortController.abort();
    activeAbortController = null;
  }
  if (prevRun) {
    await prevRun.catch(() => {});
  }

  cancelRequested = false;
  taskRemovedRequested = false;
  pauseForOfflineRequested = false;
  resumeAfterRunRequested = false;
  activeRunPromise = null;
  lastNotificationSentAt = 0;
  lastNotifiedPlaylistIdx = -1;
  activeHooks = { ...activeHooks, ...hooks };
  ensureNativeEventListenerAttached();
  ensureNetworkListenerAttached();
  ensureProviderListenerAttached();

  const now = Date.now();
  const jobId = `impjob_${now}_${Math.random().toString(36).slice(2, 8)}`;

  const playlists: PersistedImportPlaylistJob[] = (input.playlists || [])
    .filter((pl) => Array.isArray(pl.tracks) && pl.tracks.length > 0)
    .map((pl) => {
      const isFavTarget = Boolean(pl.isLikedSongs && pl.likedSongsMode === 'favorites');
      return {
        externalId: String(pl.externalId || '').trim(),
        name: String(pl.name || 'Playlist').trim().slice(0, 120),
        description: pl.description ? String(pl.description).trim().slice(0, 300) : null,
        coverUrl: sanitizeSafeHttpsUrl(pl.coverUrl),
        isLikedSongs: Boolean(pl.isLikedSongs),
        likedSongsMode: pl.likedSongsMode === 'new_playlist' ? 'new_playlist' : 'favorites',
        targetPlaylistId: null,
        targetPlaylistName: isFavTarget ? 'Músicas Curtidas' : String(pl.name || 'Playlist').trim().slice(0, 120),
        tracks: Object.freeze(pl.tracks.map(sanitizeCandidate)) as ExternalTrackCandidate[],
        resolvedIndices: [],
        matchedTrackIds: [],
        matchedCount: 0,
        status: 'pending',
      };
    });

  const shouldStartPaused = isOfflineNow() || !isProviderReady();
  const job: ExternalImportJobState = {
    jobId,
    sourceId: String(input.sourceId || '').trim(),
    sourceName: String(input.sourceName || 'Serviço externo').trim(),
    status: shouldStartPaused ? 'paused_offline' : 'running',
    ...(shouldStartPaused ? { pauseReason: getCurrentPauseReason() } : {}),
    playlists,
    activePlaylistIndex: 0,
    currentTrackTitle: '',
    playlistsImported: 0,
    tracksImported: 0,
    lowConfidenceItems: [],
    notFoundItems: [],
    warnings: Array.isArray(input.warnings) ? [...input.warnings] : [],
    createdAt: now,
    updatedAt: now,
  };

  currentJob = job;
  await enqueuePersistJob(currentJob);
  emitSnapshot();

  const run = resumeCurrentJobIfEligible();
  return {
    jobId,
    completion: run ?? Promise.resolve(cloneJobState(currentJob)!),
  };
}

/**
 * Hidrata um job salvo no SQLite após reinício do app ou retorno de rede/foreground.
 * Retoma automaticamente da próxima faixa pendente sem exigir novo login na WebView.
 */
export async function hydrateExternalImportJob(
  hooks: ExternalImportJobHooks = {}
): Promise<ExternalImportJobState | null> {
  const nextHooks = { ...hooks };
  if (isMediaProviderBooting() && nextHooks.hasMediaProvider === false) {
    delete nextHooks.hasMediaProvider;
  }
  activeHooks = {
    ...activeHooks,
    ...nextHooks,
  };
  ensureNativeEventListenerAttached();
  ensureNetworkListenerAttached();
  ensureProviderListenerAttached();

  if (!currentJob) {
    const raw = await getAppSetting(EXTERNAL_IMPORT_JOB_KEY).catch(() => null);
    const parsed = parsePersistedJob(raw);
    if (!parsed) {
      return null;
    }
    currentJob = parsed;
    emitSnapshot();
  }

  if (currentJob.status === 'running' || currentJob.status === 'paused_offline') {
    if (isOfflineNow() || !isProviderReady()) {
      if (currentJob.status === 'running') {
        pauseActiveRunForOffline();
      }
      return cloneJobState(currentJob);
    }

    // Ao voltar para o app com rede/provedor prontos, acorda imediatamente qualquer backoff acumulado
    if (
      currentJob.status === 'running' &&
      currentJob.retryState &&
      !isMediaProviderBooting()
    ) {
      activeOutageStreak = 0;
      wakeRetryWait();
      return cloneJobState(currentJob);
    }

    const run = resumeCurrentJobIfEligible();
    if (run) {
      return cloneJobState(currentJob);
    }
  }

  return cloneJobState(currentJob);
}

/**
 * Aguarda o término do ciclo de processamento ativo (útil em testes e verificações determinísticas).
 */
export async function waitForExternalImportJobIdle(): Promise<ExternalImportJobState | null> {
  // Uma retomada pendente pode iniciar outro ciclo assim que o atual termina
  while (activeRunPromise) {
    await activeRunPromise;
  }
  await persistChain;
  return cloneJobState(currentJob);
}

/**
 * Cancela a importação em andamento, encerra o Foreground Service e preserva faixas já salvas.
 */
export async function cancelExternalImportJob(): Promise<void> {
  if (!currentJob) {
    await notifyNativeStop();
    return;
  }

  resumeAfterRunRequested = false;
  // Em 'paused_offline' o loop ainda pode estar encerrando: sem o pedido, ele sobrescreveria 'cancelled'
  if (currentJob.status === 'running' || currentJob.status === 'paused_offline') {
    const job = currentJob;
    cancelRequested = true;
    activeAbortController?.abort();
    wakeRetryWait();
    if (activeRunPromise) {
      await activeRunPromise;
      if (currentJob !== job) return;
    }
  }

  // Sem loop ativo, ou quando ele já tinha passado da checagem de cancelamento
  if (currentJob.status === 'running' || currentJob.status === 'paused_offline') {
    currentJob.status = 'cancelled';
    delete currentJob.pauseReason;
    currentJob.retryState = null;
    currentJob.updatedAt = Date.now();
    emitSnapshot();
    await enqueuePersistJob(currentJob);
    await notifyNativeStop();
    if (currentJob.tracksImported > 0) {
      notifyPlaylistsUpdated();
    }
  }
}

/**
 * Confirma e adiciona uma alternativa de baixa confiança no SQLite, criando a playlist sob demanda
 * caso todas as faixas originais daquela playlist tenham ficado em revisão.
 */
export async function resolveExternalImportAlternative(
  itemKey: string,
  altTrack: TrackSummary
): Promise<{ ok: boolean; targetPlaylistName?: string; error?: string }> {
  if (!currentJob) {
    return { ok: false, error: 'Nenhuma importação ativa para atualizar.' };
  }
  // Vale para sugestões de baixa confiança e para faixas não encontradas buscadas manualmente
  const item =
    currentJob.lowConfidenceItems.find((i) => i.key === itemKey) ??
    currentJob.notFoundItems.find((i) => i.key === itemKey);
  if (!item) {
    return { ok: false, error: 'Item de revisão não encontrado.' };
  }

  try {
    let targetPlaylistId = item.targetPlaylistId;
    let targetPlaylistName = item.targetPlaylistName;
    const plJob = item.playlistExternalId
      ? currentJob.playlists.find((p) => p.externalId === item.playlistExternalId)
      : undefined;

    if (!targetPlaylistId) {
      if (plJob && plJob.isLikedSongs && plJob.likedSongsMode === 'favorites') {
        targetPlaylistId = FAVORITES_PLAYLIST_ID;
        targetPlaylistName = 'Músicas Curtidas';
      } else {
        const lockKey = plJob?.externalId || item.key;
        let lock = resolvePlaylistLocks.get(lockKey);
        if (!lock) {
          lock = createPlaylist(
            plJob?.name || item.targetPlaylistName || 'Playlist Importada',
            plJob?.description || undefined
          ).finally(() => {
            resolvePlaylistLocks.delete(lockKey);
          });
          resolvePlaylistLocks.set(lockKey, lock);
        }
        const created = await lock;
        targetPlaylistId = created.id;
        targetPlaylistName = created.name;
      }

      if (plJob) {
        const hadNoPlaylistBefore = !plJob.targetPlaylistId && plJob.matchedCount === 0;
        plJob.targetPlaylistId = targetPlaylistId;
        plJob.targetPlaylistName = targetPlaylistName;
        if (hadNoPlaylistBefore) {
          currentJob.playlistsImported += 1;
        }
        for (const rev of currentJob.lowConfidenceItems) {
          if (rev.playlistExternalId === plJob.externalId && !rev.targetPlaylistId) {
            rev.targetPlaylistId = targetPlaylistId;
            rev.targetPlaylistName = targetPlaylistName;
          }
        }
        for (const rev of currentJob.notFoundItems) {
          if (rev.playlistExternalId === plJob.externalId && !rev.targetPlaylistId) {
            rev.targetPlaylistId = targetPlaylistId;
            rev.targetPlaylistName = targetPlaylistName;
          }
        }
      }
    }

    await addTrackToPlaylist(targetPlaylistId, {
      id: altTrack.id,
      title: altTrack.title,
      artist: altTrack.artist,
      duration: altTrack.duration,
      thumbnailUrl: altTrack.thumbnailUrl,
    });

    const alreadyResolved = Boolean(item.resolvedTrackId);
    item.targetPlaylistId = targetPlaylistId;
    item.targetPlaylistName = targetPlaylistName;
    item.resolvedTrackId = altTrack.id;

    if (!alreadyResolved) {
      const set = new Set<string>(plJob?.matchedTrackIds || []);
      const isNewTrackInPlaylist = !set.has(altTrack.id);
      if (isNewTrackInPlaylist) {
        currentJob.tracksImported += 1;
        if (plJob) {
          set.add(altTrack.id);
          plJob.matchedTrackIds = Array.from(set);
          plJob.matchedCount += 1;
        }
      }
    }

    currentJob.updatedAt = Date.now();
    await enqueuePersistJob(currentJob);
    notifyPlaylistsUpdated();
    emitSnapshot();
    return { ok: true, targetPlaylistName };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Não foi possível adicionar a faixa selecionada.',
    };
  }
}

/**
 * Dispensa o resumo/banner e limpa a persistência do job no SQLite.
 */
export async function dismissExternalImportJob(): Promise<void> {
  if (currentJob && (currentJob.status === 'running' || currentJob.status === 'paused_offline')) {
    await cancelExternalImportJob();
  }
  jobEpoch += 1;
  wakeRetryWait();
  currentJob = null;
  cancelRequested = false;
  taskRemovedRequested = false;
  pauseForOfflineRequested = false;
  resumeAfterRunRequested = false;
  await enqueuePersistJob(null);
  await notifyNativeStop();
  emitSnapshot();
}

/**
 * Simula queda de processo em testes: limpa somente o estado em memória mantendo o SQLite intacto.
 */
export function resetExternalImportMemoryOnlyForTests(): void {
  jobEpoch += 1;
  cancelRequested = false;
  taskRemovedRequested = false;
  pauseForOfflineRequested = false;
  resumeAfterRunRequested = false;
  activeAbortController?.abort();
  activeAbortController = null;
  activeRunPromise = null;
  currentJob = null;
  activeHooks = {};
  lastNotificationSentAt = 0;
  lastNotifiedPlaylistIdx = -1;
  cancelPendingSnapshotTimer();
  lastSnapshotEmittedAt = 0;
  isImportModalVisible = false;
  nativeEventSub?.remove?.();
  nativeEventSub = null;
  attachedNativeModule = null;
  networkUnsub?.();
  networkUnsub = null;
  providerUnsub?.();
  providerUnsub = null;
  providerReadyEpoch = 0;
  activeOutageStreak = 0;
  wakeRetryWait();
  resolvePlaylistLocks.clear();
  emitSnapshot();
}

/**
 * Reset determinístico completo exclusivo para testes automatizados.
 */
export function resetExternalImportQueueForTests(): void {
  resetExternalImportMemoryOnlyForTests();
  listeners.clear();
  persistChain = Promise.resolve();
}
