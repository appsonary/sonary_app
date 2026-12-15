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
  createPlaylist,
  FAVORITES_PLAYLIST_ID,
  getAppSetting,
  setAppSetting,
} from './database';
import { isCurrentlyOffline, subscribeNetworkStatus } from './networkStatus';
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
let pauseForOfflineRequested = false;
let isImportModalVisible = false;
let lastNotificationSentAt = 0;
let lastNotifiedPlaylistIdx = -1;
let persistChain: Promise<void> = Promise.resolve();
let activeHooks: ExternalImportJobHooks = {};
let attachedNativeModule: NativePlaylistImportServiceSpec | null = null;
let nativeEventSub: { remove?: () => void } | null = null;
let networkUnsub: (() => void) | null = null;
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
  if (activeHooks.hasMediaProvider === false) return false;
  if (activeHooks.hasMediaProvider === true) return true;
  return isMediaProviderAvailable();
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

function cloneReviewItem(item: ReviewTrackItem): ReviewTrackItem {
  return {
    key: item.key,
    ...(item.playlistExternalId ? { playlistExternalId: item.playlistExternalId } : {}),
    targetPlaylistId: item.targetPlaylistId ?? null,
    targetPlaylistName: item.targetPlaylistName,
    source: sanitizeCandidate(item.source),
    status: item.status,
    alternatives: Array.isArray(item.alternatives)
      ? item.alternatives.map(sanitizeTrackSummary)
      : [],
    ...(item.resolvedTrackId ? { resolvedTrackId: item.resolvedTrackId } : {}),
  };
}

function clonePlaylistJob(pl: PersistedImportPlaylistJob): PersistedImportPlaylistJob {
  return {
    externalId: pl.externalId,
    name: pl.name,
    description: pl.description ?? null,
    coverUrl: sanitizeSafeHttpsUrl(pl.coverUrl),
    isLikedSongs: Boolean(pl.isLikedSongs),
    likedSongsMode: pl.likedSongsMode === 'new_playlist' ? 'new_playlist' : 'favorites',
    targetPlaylistId: pl.targetPlaylistId ?? null,
    targetPlaylistName: pl.targetPlaylistName,
    tracks: Array.isArray(pl.tracks) ? pl.tracks.map(sanitizeCandidate) : [],
    resolvedIndices: Array.isArray(pl.resolvedIndices) ? [...pl.resolvedIndices] : [],
    matchedTrackIds: Array.isArray(pl.matchedTrackIds) ? [...pl.matchedTrackIds] : [],
    matchedCount: Math.max(0, Math.floor(Number(pl.matchedCount) || 0)),
    status: pl.status === 'matching' || pl.status === 'done' ? pl.status : 'pending',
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
  };
}

function emitSnapshot(): void {
  const snap = cloneJobState(currentJob);
  for (const listener of Array.from(listeners)) {
    try {
      listener(snap);
    } catch {
      // Isola falhas de assinantes individuais
    }
  }
}

function enqueuePersistJob(job: ExternalImportJobState | null): Promise<void> {
  const payload = job ? JSON.stringify(cloneJobState(job)) : '';
  const next = persistChain
    .then(
      async () => {
        await setAppSetting(EXTERNAL_IMPORT_JOB_KEY, payload);
      },
      async () => {
        await setAppSetting(EXTERNAL_IMPORT_JOB_KEY, payload);
      }
    )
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
      .map(clonePlaylistJob);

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
        ? parsed.lowConfidenceItems.map(cloneReviewItem)
        : [],
      notFoundItems: Array.isArray(parsed.notFoundItems)
        ? parsed.notFoundItems.map(cloneReviewItem)
        : [],
      warnings: Array.isArray(parsed.warnings)
        ? parsed.warnings.filter((w): w is string => typeof w === 'string' && w.trim().length > 0)
        : [],
      createdAt: Number(parsed.createdAt) || Date.now(),
      updatedAt: Number(parsed.updatedAt) || Date.now(),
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

function pauseActiveRunForOffline(): void {
  if (!currentJob || currentJob.status !== 'running') return;
  pauseForOfflineRequested = true;
  activeAbortController?.abort();
  currentJob.status = 'paused_offline';
  currentJob.updatedAt = Date.now();
  emitSnapshot();
  void enqueuePersistJob(currentJob);
  void notifyNativeStop();
}

async function runJobLoop(startedEpoch: number): Promise<ExternalImportJobState> {
  ensureNativeEventListenerAttached();
  ensureNetworkListenerAttached();

  const job = currentJob;
  if (!job) {
    return createIdlePlaceholder();
  }
  const isStaleEpoch = () => !currentJob || currentJob !== job || startedEpoch !== jobEpoch;

  let tracksSinceCheckpoint = 0;
  let lastCheckpointAt = Date.now();

  try {
    while (!isStaleEpoch()) {
      if (cancelRequested) {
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
      job.activePlaylistIndex = nextIdx;
      pl.status = 'matching';
      job.updatedAt = Date.now();
      emitSnapshot();
      notifyNativeProgress(job, true);

      const resolvedSet = new Set<number>(pl.resolvedIndices);
      const pendingOriginalIndices: number[] = [];
      const pendingTracks: ExternalTrackCandidate[] = [];
      for (let idx = 0; idx < pl.tracks.length; idx += 1) {
        if (!resolvedSet.has(idx)) {
          pendingOriginalIndices.push(idx);
          pendingTracks.push(pl.tracks[idx]);
        }
      }

      if (pendingTracks.length === 0) {
        pl.status = 'done';
        job.updatedAt = Date.now();
        await enqueuePersistJob(job);
        emitSnapshot();
        continue;
      }

      const matchedIdSet = new Set<string>(pl.matchedTrackIds || []);
      let playlistCreateLock: Promise<string> | null = null;
      let playlistNotifiedFirstSave = pl.matchedCount > 0;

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
              return created.id;
            } catch (err) {
              playlistCreateLock = null;
              throw err;
            }
          })();
        }
        return playlistCreateLock;
      };

      const controller = new AbortController();
      activeAbortController = controller;

      const batch = await matchExternalTracks(pendingTracks, {
        ...activeHooks.matchOptionsOverride,
        signal: controller.signal,
        shouldCancel: () => isStaleEpoch() || cancelRequested || pauseForOfflineRequested,
        onTrackResolved: async (localIdx: number, result: TrackMatchResult) => {
          if (isStaleEpoch() || cancelRequested || pauseForOfflineRequested) {
            return;
          }

          // Se falhou por queda de rede/ausência de provedor, pausa sem descartar a faixa
          if (
            result.status === 'not_found' &&
            result.error &&
            (isOfflineNow() || !isProviderReady())
          ) {
            pauseForOfflineRequested = true;
            controller.abort();
            return;
          }

          const originalIdx = pendingOriginalIndices[localIdx];
          if (originalIdx === undefined || resolvedSet.has(originalIdx)) {
            return;
          }

          if (result.status === 'matched' && result.bestMatch?.id) {
            const track = result.bestMatch;
            if (!matchedIdSet.has(track.id)) {
              // Reserva síncrona antes de qualquer await para impedir duplicação sob concorrência
              matchedIdSet.add(track.id);
              try {
                const targetId = await ensureTargetPlaylistId();
                if (isStaleEpoch()) {
                  matchedIdSet.delete(track.id);
                  return;
                }
                await addTrackToPlaylist(targetId, {
                  id: track.id,
                  title: track.title,
                  artist: track.artist,
                  duration: track.duration,
                  thumbnailUrl: track.thumbnailUrl,
                });
                if (isStaleEpoch()) {
                  return;
                }
                pl.matchedTrackIds = Array.from(matchedIdSet);
                pl.matchedCount += 1;
                job.tracksImported += 1;
                if (!playlistNotifiedFirstSave) {
                  playlistNotifiedFirstSave = true;
                  job.playlistsImported += 1;
                  activeHooks.onPlaylistsUpdated?.();
                }
              } catch (saveErr) {
                matchedIdSet.delete(track.id);
                throw saveErr;
              }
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
                alternatives: result.alternatives.map(sanitizeTrackSummary),
              });
            }
          } else {
            const reviewKey = `${pl.externalId}:nf:${nextIdx}:${originalIdx}:${result.source.title}`;
            if (!job.notFoundItems.some((i) => i.key === reviewKey)) {
              job.notFoundItems.push({
                key: reviewKey,
                playlistExternalId: pl.externalId,
                targetPlaylistId: pl.targetPlaylistId,
                targetPlaylistName: pl.targetPlaylistName,
                source: sanitizeCandidate(result.source),
                status: 'not_found',
                alternatives: [],
              });
            }
          }

          if (isStaleEpoch()) {
            return;
          }

          // Atualiza referências de review caso targetPlaylistId tenha sido criado depois de itens anteriores
          if (pl.targetPlaylistId) {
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
          }

          resolvedSet.add(originalIdx);
          pl.resolvedIndices = Array.from(resolvedSet).sort((a, b) => a - b);
          job.currentTrackTitle = result.source.title || '';
          job.updatedAt = Date.now();
          tracksSinceCheckpoint += 1;

          emitSnapshot();
          notifyNativeProgress(job, false);

          const now = Date.now();
          if (
            tracksSinceCheckpoint >= CHECKPOINT_EVERY_N_TRACKS ||
            now - lastCheckpointAt >= CHECKPOINT_MAX_INTERVAL_MS
          ) {
            tracksSinceCheckpoint = 0;
            lastCheckpointAt = now;
            await enqueuePersistJob(job);
          }
        },
      });

      if (activeAbortController === controller) {
        activeAbortController = null;
      }

      if (isStaleEpoch()) {
        break;
      }

      if (cancelRequested || pauseForOfflineRequested || batch.cancelled) {
        break;
      }

      if (pl.resolvedIndices.length >= pl.tracks.length) {
        pl.status = 'done';
        job.updatedAt = Date.now();
        tracksSinceCheckpoint = 0;
        lastCheckpointAt = Date.now();
        await enqueuePersistJob(job);
        if (pl.matchedCount > 0) {
          activeHooks.onPlaylistsUpdated?.();
        }
        emitSnapshot();
      }
    }

    if (isStaleEpoch()) {
      return cloneJobState(currentJob) || createIdlePlaceholder();
    }

    if (cancelRequested) {
      job.status = 'cancelled';
      job.updatedAt = Date.now();
      await enqueuePersistJob(job);
      await notifyNativeStop();
      if (job.tracksImported > 0) {
        activeHooks.onPlaylistsUpdated?.();
      }
      emitSnapshot();
      return cloneJobState(job)!;
    }

    if (pauseForOfflineRequested || isOfflineNow() || !isProviderReady()) {
      job.status = 'paused_offline';
      job.updatedAt = Date.now();
      await enqueuePersistJob(job);
      await notifyNativeStop();
      emitSnapshot();
      return cloneJobState(job)!;
    }

    job.status = 'completed';
    job.updatedAt = Date.now();
    await enqueuePersistJob(job);
    if (job.tracksImported > 0) {
      activeHooks.onPlaylistsUpdated?.();
    }
    emitSnapshot();
    await notifyNativeFinish(job);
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
  if (activeRunPromise) return activeRunPromise;
  if (currentJob.status !== 'running' && currentJob.status !== 'paused_offline') {
    return null;
  }
  if (isOfflineNow() || !isProviderReady()) {
    if (currentJob.status !== 'paused_offline') {
      currentJob.status = 'paused_offline';
      currentJob.updatedAt = Date.now();
      void enqueuePersistJob(currentJob);
      void notifyNativeStop();
      emitSnapshot();
    }
    return null;
  }

  cancelRequested = false;
  pauseForOfflineRequested = false;
  currentJob.status = 'running';
  currentJob.updatedAt = Date.now();
  lastNotificationSentAt = 0;
  lastNotifiedPlaylistIdx = -1;
  emitSnapshot();

  const startedEpoch = jobEpoch;
  const run = runJobLoop(startedEpoch).finally(() => {
    if (activeRunPromise === run) {
      activeRunPromise = null;
    }
  });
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
  if (activeAbortController) {
    cancelRequested = true;
    activeAbortController.abort();
    activeAbortController = null;
  }
  if (prevRun) {
    await prevRun.catch(() => {});
  }

  cancelRequested = false;
  pauseForOfflineRequested = false;
  activeRunPromise = null;
  lastNotificationSentAt = 0;
  lastNotifiedPlaylistIdx = -1;
  activeHooks = { ...activeHooks, ...hooks };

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
        tracks: pl.tracks.map(sanitizeCandidate),
        resolvedIndices: [],
        matchedTrackIds: [],
        matchedCount: 0,
        status: 'pending',
      };
    });

  const job: ExternalImportJobState = {
    jobId,
    sourceId: String(input.sourceId || '').trim(),
    sourceName: String(input.sourceName || 'Serviço externo').trim(),
    status: isOfflineNow() || !isProviderReady() ? 'paused_offline' : 'running',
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
  activeHooks = {
    ...activeHooks,
    ...hooks,
  };
  ensureNativeEventListenerAttached();
  ensureNetworkListenerAttached();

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
  if (activeRunPromise) {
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

  if (currentJob.status === 'running') {
    cancelRequested = true;
    activeAbortController?.abort();
    if (activeRunPromise) {
      await activeRunPromise;
      return;
    }
  }

  if (currentJob.status === 'running' || currentJob.status === 'paused_offline') {
    currentJob.status = 'cancelled';
    currentJob.updatedAt = Date.now();
    await enqueuePersistJob(currentJob);
    await notifyNativeStop();
    if (currentJob.tracksImported > 0) {
      activeHooks.onPlaylistsUpdated?.();
    }
    emitSnapshot();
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
    activeHooks.onPlaylistsUpdated?.();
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
  currentJob = null;
  cancelRequested = false;
  pauseForOfflineRequested = false;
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
  pauseForOfflineRequested = false;
  activeAbortController?.abort();
  activeAbortController = null;
  activeRunPromise = null;
  currentJob = null;
  activeHooks = {};
  lastNotificationSentAt = 0;
  lastNotifiedPlaylistIdx = -1;
  isImportModalVisible = false;
  nativeEventSub?.remove?.();
  nativeEventSub = null;
  attachedNativeModule = null;
  networkUnsub?.();
  networkUnsub = null;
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
