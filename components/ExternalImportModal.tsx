/**
 * Modal agnóstico de importação de playlists externas via WebView interativa autenticada.
 * - Restringe navegação exclusivamente aos domínios HTTPS de `manifest.importAuthHosts`.
 * - Abre a primeira WebView em `incognito` e apaga os cookies do login ao sair da tela
 *   (`services/importWebSession.ts`); nunca persiste cookies, tokens ou credenciais.
 * - Se o renderer morrer (`onRenderProcessGone`), remonta a WebView sem `incognito` no Android, para não
 *   apagar o login que sobrevive no processo do app, espera `import_ready` e lê de novo a playlist
 *   interrompida. São no máximo 3 recargas a cada 5 minutos.
 * - Leitura com retomada: o progresso traz cada página lida (`services/importReadCheckpoint.ts`). Se a leitura
 *   cair (renderer, prazo esgotado ou rede), pede de novo a partir da última página recebida, sem reler o começo.
 * - Queda de rede ou recarga da extensão não desmontam a WebView: desmontar perderia o login.
 * - Mantém a WebView em dimensões reais (nunca 0x0) por trás da superfície opaca do Sonary
 *   durante `playlist_select`/`syncing`, permitindo navegação SPA silenciosa sem expor o web player.
 * - Fluxo em 5 estados: source_select -> login_webview -> playlist_select -> syncing -> summary_review.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Image,
  Keyboard,
  Modal,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { WebView, type WebViewMessageEvent } from 'react-native-webview';
import { LinearGradient } from 'expo-linear-gradient';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronRight,
  ListMusic,
  Lock,
  Music2,
  Plus,
  Search,
  ShieldCheck,
  WifiOff,
  X,
} from 'lucide-react-native';
import {
  ExternalImportSource,
  ExternalPlaylistSummary,
  ExternalTrackCandidate,
  formatDurationSeconds,
  getExternalImportScript,
  TrackSummary,
} from '../services/api';
import {
  cancelExternalImportJob,
  dismissExternalImportJob,
  getExternalImportPendingCounts,
  ExternalImportJobState,
  getExternalImportJobSnapshot,
  resolveExternalImportAlternative,
  ReviewTrackItem,
  setExternalImportModalVisible,
  startExternalImportJob,
  StartExternalImportPlaylistInput,
  subscribeExternalImportJob,
} from '../services/externalImportQueue';
import {
  isImportUrlAllowed,
  MAX_EXTERNAL_IMPORT_SCRIPT_BYTES,
  validateExternalImportSource,
} from '../services/mediaExtensionManager';
import { MatchExternalTracksOptions } from '../services/trackMatcher';
import { useBackModalLock } from '../services/backNavigation';
import { beginImportWebSession } from '../services/importWebSession';
import {
  applyReadCheckpointChunk,
  createReadCheckpoint,
  mergeResumedTracks,
  ReadCheckpoint,
  ReadCheckpointChunk,
} from '../services/importReadCheckpoint';
import {
  adoptImportReadProgress,
  beginImportReadProgress,
  clearImportReadProgress,
  flushImportReadProgress,
  ImportReadOutcome,
  loadImportReadProgress,
  markImportReadHandedOff,
  markImportReadPlaylistDone,
  markImportReadPlaylistSkipped,
  saveImportReadCheckpoint,
} from '../services/importReadProgress';
import {
  ImportDiagnosticPlaylist,
  MAX_IMPORT_DIAGNOSTIC_CHARS,
  serializeImportDiagnostic,
} from '../services/importDiagnostics';
import { copyTextToClipboard } from '../services/clipboard';
import { useDevMode } from '../services/devMode';
import { AtmosphericGradient } from './AtmosphericGradient';
import { ImportSourceIcon } from './ImportSourceIcon';
import { ManualTrackSearch } from './ManualTrackSearch';
import { FAVORITES_SURFACE_COLORS, FavoritesRubyBadge } from './LibrarySection';
import { theme } from '../theme';

export const MAX_EXTERNAL_PLAYLISTS = 500;
export const MAX_TRACKS_PER_IMPORT = 5000;
const WEBVIEW_REQUEST_TIMEOUT_MS = 60_000;
// Retomada da leitura de uma playlist (Fase 1): pedidos extras por playlist, e só um sem avanço
export const MAX_READ_RESUMES_PER_PLAYLIST = 5;
const MAX_STALLED_READ_RESUMES = 1;
// Pausa antes de retomar após prazo esgotado ou falha de rede (a queda do renderer já espera a página)
const READ_RESUME_DELAY_MS = 1_500;
const MAX_RESUME_OFFSET = 1_000_000;
const MAX_CHECKPOINT_CHUNK_TRACKS = 1_000;
const WEBVIEW_TIMEOUT_MESSAGE = 'Tempo esgotado aguardando resposta da página de importação.';
const READ_CONTINUES_LATER_MESSAGE =
  'As playlists que faltaram ficam salvas: a leitura continua de onde parou quando você voltar.';
// Recuperação da WebView quando o renderer morre: além disso, o aparelho não aguenta a página
export const MAX_WEBVIEW_RECOVERIES = 3;
const WEBVIEW_RECOVERY_WINDOW_MS = 5 * 60_000;
// Tempo para a página recarregada confirmar a sessão (import_ready)
export const WEBVIEW_RECOVERY_READY_TIMEOUT_MS = 45_000;
const WEBVIEW_CRASH_MESSAGE = 'A página do serviço parou de responder e foi recarregada.';
const WEBVIEW_RECOVERY_TIMEOUT_MESSAGE = 'A página do serviço não voltou a responder.';
const WEBVIEW_CRASH_LIMIT_MESSAGE =
  'A página do serviço parou de responder várias vezes. Feche a importação e tente de novo mais tarde.';
const MAX_RATE_LIMIT_COOLDOWN_SEC = 24 * 60 * 60;

export type ExternalImportStep =
  | 'source_select'
  | 'login_webview'
  | 'playlist_select'
  | 'syncing'
  | 'summary_review';

export type ExternalImportErrorCode = 'AUTH_EXPIRED' | 'RATE_LIMITED' | 'EXTRACTION_FAILED';

export type ExternalImportWebViewMessage =
  | { type: 'import_ready'; sourceId: string }
  | { type: 'import_auth_required'; sourceId: string }
  | { type: 'import_playlists_result'; requestId: string; playlists: ExternalPlaylistSummary[] }
  | {
      type: 'import_tracks_progress';
      requestId: string;
      loaded: number;
      total?: number;
      /** Página lida (offsets dos itens brutos + faixas novas): ponto de retomada da leitura. */
      checkpoint?: ReadCheckpointChunk;
    }
  | {
      type: 'import_tracks_result';
      requestId: string;
      playlistId: string;
      tracks: ExternalTrackCandidate[];
      /** As faixas continuam a partir deste offset; ausente quando a lista é completa. */
      resumedFrom?: number;
    }
  | {
      type: 'import_error';
      requestId?: string;
      code?: ExternalImportErrorCode;
      message: string;
      /** Espera mínima pedida pelo serviço; presente apenas em RATE_LIMITED. */
      retryAfterSec?: number;
    };

export type ExternalImportHostMessage =
  | { type: 'list_playlists'; requestId: string }
  | {
      type: 'fetch_playlist_tracks';
      requestId: string;
      playlistId: string;
      /** Retoma a leitura a partir deste offset dos itens brutos. */
      resumeOffset?: number;
      /** Faixas já lidas antes de `resumeOffset` (contagem do progresso e teto de faixas). */
      resumeLoaded?: number;
    }
  | { type: 'cancel_request'; requestId: string };

export type { ReviewTrackItem };

interface ImportSummaryState {
  playlistsImported: number;
  tracksImported: number;
  lowConfidenceItems: ReviewTrackItem[];
  notFoundItems: ReviewTrackItem[];
  wasCancelled: boolean;
  warnings: string[];
}

/**
 * O processo de renderização da WebView morreu (falta de memória no web player, sistema matou o
 * renderer). O pedido em andamento nunca terá resposta: falha na hora em vez de esperar 60s.
 */
class ExternalImportWebViewCrashError extends Error {
  constructor(message: string = WEBVIEW_CRASH_MESSAGE) {
    super(message);
    this.name = 'ExternalImportWebViewCrashError';
    Object.setPrototypeOf(this, ExternalImportWebViewCrashError.prototype);
  }
}

/** A página não respondeu nem deu sinal de progresso dentro do prazo. */
class ExternalImportTimeoutError extends Error {
  constructor() {
    super(WEBVIEW_TIMEOUT_MESSAGE);
    this.name = 'ExternalImportTimeoutError';
    Object.setPrototypeOf(this, ExternalImportTimeoutError.prototype);
  }
}

class ExternalImportRequestError extends Error {
  readonly code?: ExternalImportErrorCode;

  constructor(message: string, code?: ExternalImportErrorCode) {
    super(message);
    this.name = 'ExternalImportRequestError';
    this.code = code;
    Object.setPrototypeOf(this, ExternalImportRequestError.prototype);
  }
}

/** O que a Fase 1 vai ler: uma seleção nova ou a continuação de uma leitura salva. */
interface ReadPhasePlan {
  list: ExternalPlaylistSummary[];
  likedSongsMode: 'favorites' | 'new_playlist';
  /** Situação de cada playlist de `list`; o laço lê só as pendentes. */
  outcomes: ImportReadOutcome[];
  doneTracks: Map<number, ExternalTrackCandidate[]>;
  warnings: string[];
  resume: { index: number; checkpoint: ReadCheckpoint } | null;
  /** Fonte da leitura salva, quando importada sem sessão aberta. */
  sourceOverride?: { id: string; name: string };
}

/** Resumo da leitura salva mostrado na tela. */
interface SavedReadNotice {
  sourceId: string;
  sourceName: string;
  /** Lidas e ainda não entregues à Fase 2. */
  done: number;
  /** Ainda não lidas. */
  pending: number;
  /** Já entregues à Fase 2 (leitura interrompida pela página ou pelo limite do serviço). */
  imported: number;
  total: number;
}

interface WebViewTracksResult {
  tracks: ExternalTrackCandidate[];
  resumedFrom?: number;
}

interface PendingWebViewRequest {
  requestId: string;
  expectedType: 'import_playlists_result' | 'import_tracks_result';
  resolve: (payload: any) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface ExternalImportModalProps {
  visible: boolean;
  sources: ExternalImportSource[];
  importAuthHosts: string[];
  hasMediaProvider: boolean;
  isOffline?: boolean;
  jobState?: ExternalImportJobState | null;
  onClose: () => void;
  onPlaylistsUpdated: () => void;
  onShowToast?: (message: string, variant?: 'success' | 'info' | 'warning' | 'error') => void;
  matchOptionsOverride?: Partial<MatchExternalTracksOptions>;
  /** Só para testes: pausa antes de retomar a leitura após prazo esgotado ou falha de rede. */
  readResumeDelayMs?: number;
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

function sanitizePlaylistSummary(raw: unknown): ExternalPlaylistSummary | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === 'string' ? obj.id.trim().slice(0, 128) : '';
  const name = typeof obj.name === 'string' ? obj.name.trim().slice(0, 120) : '';
  if (!id || !name) return null;
  const rawTrackCount = obj.trackCount;
  let trackCount = -1;
  if (rawTrackCount !== null && rawTrackCount !== undefined) {
    const parsedCount = Number(rawTrackCount);
    if (Number.isFinite(parsedCount) && parsedCount >= 0) {
      trackCount = Math.floor(parsedCount);
    }
  }
  const description =
    typeof obj.description === 'string' && obj.description.trim()
      ? obj.description.trim().slice(0, 300)
      : null;
  return {
    id,
    name,
    description,
    trackCount,
    coverUrl: sanitizeSafeHttpsUrl(obj.coverUrl),
    isLikedSongs: Boolean(obj.isLikedSongs),
  };
}

function sanitizeTrackCandidate(raw: unknown): ExternalTrackCandidate | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const title = typeof obj.title === 'string' ? obj.title.trim().slice(0, 200) : '';
  const artist = typeof obj.artist === 'string' ? obj.artist.trim().slice(0, 200) : '';
  if (!title) return null;

  const artists = Array.isArray(obj.artists)
    ? obj.artists
        .filter((a): a is string => typeof a === 'string' && a.trim().length > 0)
        .map((a) => a.trim().slice(0, 120))
        .slice(0, 10)
    : undefined;
  const album =
    typeof obj.album === 'string' && obj.album.trim() ? obj.album.trim().slice(0, 200) : undefined;
  const durationRaw = Number(obj.durationSec);
  const durationSec =
    Number.isFinite(durationRaw) && durationRaw > 0 && durationRaw <= 86_400
      ? Math.floor(durationRaw)
      : undefined;
  const isrc =
    typeof obj.isrc === 'string' && /^[A-Za-z0-9-]{8,20}$/.test(obj.isrc.trim())
      ? obj.isrc.trim()
      : undefined;

  return {
    title,
    artist,
    ...(artists && artists.length > 0 ? { artists } : {}),
    ...(album ? { album } : {}),
    ...(durationSec !== undefined ? { durationSec } : {}),
    ...(isrc ? { isrc } : {}),
  };
}

/** Página lida avisada no progresso; descartada inteira se os offsets não forem válidos. */
function sanitizeCheckpointChunk(raw: unknown): ReadCheckpointChunk | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const offset = Number(obj.offset);
  const nextOffset = Number(obj.nextOffset);
  if (
    !Number.isInteger(offset) ||
    !Number.isInteger(nextOffset) ||
    offset < 0 ||
    nextOffset < offset ||
    nextOffset > MAX_RESUME_OFFSET ||
    !Array.isArray(obj.tracks) ||
    obj.tracks.length > MAX_CHECKPOINT_CHUNK_TRACKS
  ) {
    return null;
  }
  const tracks: ExternalTrackCandidate[] = [];
  for (const item of obj.tracks) {
    const clean = sanitizeTrackCandidate(item);
    if (clean) tracks.push(clean);
  }
  return { offset, nextOffset, tracks };
}

/**
 * Extrai a espera pedida pelo serviço: campo `retryAfterSec` ou, em extensões que só enviam
 * o diagnóstico textual, o trecho `retry-after=29s` da mensagem.
 */
function parseRetryAfterSec(rawField: unknown, rawMessage: unknown): number | undefined {
  let seconds = typeof rawField === 'number' ? rawField : NaN;
  if (!Number.isFinite(seconds) && typeof rawMessage === 'string') {
    const match = rawMessage.match(/retry-after=(\d+)s\b/i);
    seconds = match ? Number(match[1]) : NaN;
  }
  if (!Number.isFinite(seconds) || seconds <= 0) return undefined;
  return Math.min(MAX_RATE_LIMIT_COOLDOWN_SEC, Math.ceil(seconds));
}

function formatCooldown(totalSec: number): string {
  if (totalSec < 60) return `${totalSec}s`;
  if (totalSec < 3600) {
    return `${Math.floor(totalSec / 60)}min ${String(totalSec % 60).padStart(2, '0')}s`;
  }
  const totalMin = Math.ceil(totalSec / 60);
  return `${Math.floor(totalMin / 60)}h ${String(totalMin % 60).padStart(2, '0')}min`;
}

/**
 * Valida e sanitiza mensagens `postMessage` vindas da WebView interativa (fronteira de confiança).
 */
export function parseExternalImportWebViewMessage(
  rawData: string
): ExternalImportWebViewMessage | null {
  if (!rawData || typeof rawData !== 'string') return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawData);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const msg = parsed as Record<string, unknown>;
  const type = msg.type;

  if (type === 'import_ready' && typeof msg.sourceId === 'string' && msg.sourceId.trim()) {
    return { type: 'import_ready', sourceId: msg.sourceId.trim() };
  }

  if (type === 'import_auth_required' && typeof msg.sourceId === 'string' && msg.sourceId.trim()) {
    return { type: 'import_auth_required', sourceId: msg.sourceId.trim() };
  }

  if (
    type === 'import_playlists_result' &&
    typeof msg.requestId === 'string' &&
    msg.requestId.trim() &&
    Array.isArray(msg.playlists)
  ) {
    const playlists: ExternalPlaylistSummary[] = [];
    for (const item of msg.playlists) {
      if (playlists.length >= MAX_EXTERNAL_PLAYLISTS) break;
      const clean = sanitizePlaylistSummary(item);
      if (clean) playlists.push(clean);
    }
    return {
      type: 'import_playlists_result',
      requestId: msg.requestId.trim(),
      playlists,
    };
  }

  if (
    type === 'import_tracks_progress' &&
    typeof msg.requestId === 'string' &&
    msg.requestId.trim()
  ) {
    const loaded = Math.max(0, Math.floor(Number(msg.loaded) || 0));
    const totalRaw = msg.total !== undefined ? Number(msg.total) : undefined;
    const total =
      totalRaw !== undefined && Number.isFinite(totalRaw) && totalRaw >= 0
        ? Math.floor(totalRaw)
        : undefined;
    const checkpoint = sanitizeCheckpointChunk(msg.checkpoint);
    return {
      type: 'import_tracks_progress',
      requestId: msg.requestId.trim(),
      loaded,
      ...(total !== undefined ? { total } : {}),
      ...(checkpoint ? { checkpoint } : {}),
    };
  }

  if (
    type === 'import_tracks_result' &&
    typeof msg.requestId === 'string' &&
    msg.requestId.trim() &&
    typeof msg.playlistId === 'string' &&
    msg.playlistId.trim() &&
    Array.isArray(msg.tracks)
  ) {
    const tracks: ExternalTrackCandidate[] = [];
    for (const item of msg.tracks) {
      if (tracks.length >= MAX_TRACKS_PER_IMPORT) break;
      const clean = sanitizeTrackCandidate(item);
      if (clean) tracks.push(clean);
    }
    const resumedFrom = Number(msg.resumedFrom);
    return {
      type: 'import_tracks_result',
      requestId: msg.requestId.trim(),
      playlistId: msg.playlistId.trim(),
      tracks,
      ...(Number.isInteger(resumedFrom) && resumedFrom > 0 && resumedFrom <= MAX_RESUME_OFFSET
        ? { resumedFrom }
        : {}),
    };
  }

  if (type === 'import_error') {
    const validCodes: ExternalImportErrorCode[] = [
      'AUTH_EXPIRED',
      'RATE_LIMITED',
      'EXTRACTION_FAILED',
    ];
    const code =
      typeof msg.code === 'string' &&
      validCodes.includes(msg.code as ExternalImportErrorCode)
        ? (msg.code as ExternalImportErrorCode)
        : undefined;
    const message =
      typeof msg.message === 'string' && msg.message.trim()
        ? msg.message.trim().slice(0, 300)
        : 'Não foi possível concluir a comunicação com o serviço externo.';
    const requestId =
      typeof msg.requestId === 'string' && msg.requestId.trim()
        ? msg.requestId.trim()
        : undefined;
    const retryAfterSec =
      code === 'RATE_LIMITED' ? parseRetryAfterSec(msg.retryAfterSec, msg.message) : undefined;
    return {
      type: 'import_error',
      ...(requestId ? { requestId } : {}),
      ...(code ? { code } : {}),
      message,
      ...(retryAfterSec !== undefined ? { retryAfterSec } : {}),
    };
  }

  return null;
}

/**
 * Envolve o script da extensão com guarda contra dupla injeção no mesmo `window`.
 */
export function buildGuardedInjectScript(sourceId: string, scriptCode: string): string {
  const guardKey = JSON.stringify(`sonary_import:${sourceId}`);
  return `(function(){if(window.__SONARY_IMPORT_INJECTED__===${guardKey}){return;}window.__SONARY_IMPORT_INJECTED__=${guardKey};${scriptCode}\n})();true;`;
}

function extractDisplayDomain(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

function formatPlaylistMeta(pl: ExternalPlaylistSummary): string {
  if (pl.isLikedSongs) {
    if (pl.trackCount > 0) {
      return `${pl.trackCount} ${pl.trackCount === 1 ? 'música curtida' : 'músicas curtidas'}`;
    }
    return 'Suas músicas curtidas';
  }
  if (pl.trackCount > 0) {
    return `Playlist • ${pl.trackCount} ${pl.trackCount === 1 ? 'música' : 'músicas'}`;
  }
  return 'Playlist';
}

export const ExternalImportModal: React.FC<ExternalImportModalProps> = ({
  visible,
  sources,
  importAuthHosts,
  hasMediaProvider,
  isOffline = false,
  jobState,
  onClose,
  onPlaylistsUpdated,
  onShowToast,
  matchOptionsOverride,
  readResumeDelayMs,
}) => {
  useBackModalLock(visible);

  const [internalJob, setInternalJob] = useState<ExternalImportJobState | null>(() =>
    getExternalImportJobSnapshot()
  );

  useEffect(() => {
    setInternalJob(getExternalImportJobSnapshot());
    return subscribeExternalImportJob(setInternalJob);
  }, []);

  useEffect(() => {
    setExternalImportModalVisible(visible);
    return () => {
      setExternalImportModalVisible(false);
    };
  }, [visible]);

  const activeJob = jobState !== undefined ? jobState : internalJob;
  const activeJobRef = useRef<ExternalImportJobState | null>(activeJob);
  activeJobRef.current = activeJob;

  const validSources = useMemo(
    () =>
      (sources || [])
        .map((src) => validateExternalImportSource(src, importAuthHosts))
        .filter((src): src is ExternalImportSource => src !== null),
    [sources, importAuthHosts]
  );
  const validSourcesRef = useRef(validSources);
  validSourcesRef.current = validSources;

  const [step, setStep] = useState<ExternalImportStep>('source_select');
  const [selectedSource, setSelectedSource] = useState<ExternalImportSource | null>(null);
  const [scriptCode, setScriptCode] = useState<string | null>(null);
  const [isLoadingScript, setIsLoadingScript] = useState(false);
  const [currentUrl, setCurrentUrl] = useState('');
  const [authNotice, setAuthNotice] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [isSessionReady, setIsSessionReady] = useState(false);
  const [needsManualAuth, setNeedsManualAuth] = useState(false);
  const [isFetchingPlaylists, setIsFetchingPlaylists] = useState(false);

  const [playlists, setPlaylists] = useState<ExternalPlaylistSummary[]>([]);
  const [selectedPlaylistIds, setSelectedPlaylistIds] = useState<Set<string>>(new Set());
  const [likedSongsMode, setLikedSongsMode] = useState<'favorites' | 'new_playlist'>('favorites');

  const [syncPhase, setSyncPhase] = useState<'reading' | 'matching'>('reading');
  const [syncPlaylistName, setSyncPlaylistName] = useState('');
  const [syncPlaylistCoverUrl, setSyncPlaylistCoverUrl] = useState<string | null>(null);
  const [syncPlaylistIsLiked, setSyncPlaylistIsLiked] = useState(false);
  const [syncPlaylistIndex, setSyncPlaylistIndex] = useState(0);
  const [syncPlaylistTotal, setSyncPlaylistTotal] = useState(0);
  const [readingLoaded, setReadingLoaded] = useState(0);
  // A leitura da playlist atual caiu e foi retomada do ponto onde parou
  const [readingResumed, setReadingResumed] = useState(false);
  const [readingTotal, setReadingTotal] = useState<number | undefined>(undefined);

  const [localSummary, setLocalSummary] = useState<ImportSummaryState | null>(null);
  // Diagnóstico (Modo Desenvolvedor): lê as playlists marcadas e copia o JSON, sem importar
  const isDevMode = useDevMode();
  const isCopyingDiagnosticRef = useRef(false);
  const [isCopyingDiagnostic, setIsCopyingDiagnostic] = useState(false);
  const [diagnosticStatus, setDiagnosticStatus] = useState<string | null>(null);
  const summaryScrollRef = useRef<ScrollView>(null);
  const notFoundOffsetRef = useRef(0);
  const [addingAltKey, setAddingAltKey] = useState<string | null>(null);
  // O toast do app fica atrás deste Modal; a falha precisa aparecer na própria linha
  const [isConfirmingCancel, setIsConfirmingCancel] = useState(false);
  const [failedAltKey, setFailedAltKey] = useState<string | null>(null);
  const [openSearchKey, setOpenSearchKey] = useState<string | null>(null);
  const [keyboardHeight, setKeyboardHeight] = useState(0);
  const [rateLimitedUntil, setRateLimitedUntil] = useState(0);
  const [cooldownSec, setCooldownSec] = useState(0);

  // Valores atuais para fluxos assíncronos longos (a Fase 1 pode durar minutos)
  const isOfflineRef = useRef(isOffline);
  isOfflineRef.current = isOffline;
  const hasMediaProviderRef = useRef(hasMediaProvider);
  hasMediaProviderRef.current = hasMediaProvider;
  // Script já carregado para a fonte: oscilação de rede não o recarrega (evita cobrir o login com o overlay)
  const loadedScriptRef = useRef<{ sourceId: string; code: string } | null>(null);

  // Cada recuperação remonta a WebView (nova `key`); só a 1ª montagem usa incognito (ver render)
  const [webViewGeneration, setWebViewGeneration] = useState(0);
  // Limite de recargas atingido: a página fica morta até a tela ser fechada ou o serviço trocado
  const [isWebViewDead, setIsWebViewDead] = useState(false);
  const isWebViewDeadRef = useRef(false);
  const recoveryTimestampsRef = useRef<number[]>([]);
  // Páginas já recebidas da playlist em leitura; null fora da Fase 1
  const readCheckpointRef = useRef<ReadCheckpoint | null>(null);
  // Índice (no plano) da playlist em leitura, para salvar o ponto de retomada
  const readingIndexRef = useRef(-1);
  // Cancelar descarta a leitura salva; fechar a tela só a interrompe
  const discardReadRef = useRef(false);
  const [savedRead, setSavedRead] = useState<SavedReadNotice | null>(null);
  const recoveryWaitRef = useRef<{
    promise: Promise<void>;
    resolve: () => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  } | null>(null);
  const stepRef = useRef<ExternalImportStep>(step);
  stepRef.current = step;

  const webViewRef = useRef<WebView | null>(null);
  const webViewLoadedRef = useRef(false);
  const currentUrlRef = useRef('');
  currentUrlRef.current = currentUrl;
  const requestSeqRef = useRef(1);
  const pendingRequestRef = useRef<PendingWebViewRequest | null>(null);
  const activeReadingRequestIdRef = useRef<string | null>(null);
  const hasRequestedPlaylistsRef = useRef(false);
  const cancelledRef = useRef(false);
  const readDelayWakeRef = useRef<(() => void) | null>(null);
  // Ref espelha `rateLimitedUntil` para os handlers bloquearem toques antes do próximo render
  const rateLimitedUntilRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Mantém a busca manual visível acima do teclado (o Modal não é redimensionado pelo sistema)
  useEffect(() => {
    if (!visible) return;
    const isIos = Platform.OS === 'ios';
    const showSub = Keyboard.addListener(isIos ? 'keyboardWillShow' : 'keyboardDidShow', (e) =>
      setKeyboardHeight(e.endCoordinates?.height ?? 0)
    );
    const hideSub = Keyboard.addListener(isIos ? 'keyboardWillHide' : 'keyboardDidHide', () =>
      setKeyboardHeight(0)
    );
    return () => {
      showSub.remove();
      hideSub.remove();
      setKeyboardHeight(0);
    };
  }, [visible]);

  const applyRateLimitCooldown = useCallback((retryAfterSec: number) => {
    const until = Math.max(rateLimitedUntilRef.current, Date.now() + retryAfterSec * 1000);
    rateLimitedUntilRef.current = until;
    setRateLimitedUntil(until);
    setCooldownSec(Math.ceil((until - Date.now()) / 1000));
  }, []);

  const clearRateLimitCooldown = useCallback(() => {
    rateLimitedUntilRef.current = 0;
    setRateLimitedUntil(0);
    setCooldownSec(0);
  }, []);

  useEffect(() => {
    if (rateLimitedUntil <= 0) return;
    const timer = setInterval(() => {
      const remaining = Math.max(0, Math.ceil((rateLimitedUntil - Date.now()) / 1000));
      setCooldownSec(remaining);
      if (remaining === 0) clearInterval(timer);
    }, 1000);
    (timer as { unref?: () => void }).unref?.();
    return () => clearInterval(timer);
  }, [rateLimitedUntil]);

  const clearPendingRequest = useCallback((rejectReason?: string | Error) => {
    const pending = pendingRequestRef.current;
    if (!pending) return;
    pendingRequestRef.current = null;
    clearTimeout(pending.timer);
    if (rejectReason) {
      pending.reject(rejectReason instanceof Error ? rejectReason : new Error(rejectReason));
    }
  }, []);

  /** Termina a espera pela página recarregada: sem erro quando a sessão voltou (import_ready). */
  const settleRecoveryWait = useCallback((error?: Error) => {
    const wait = recoveryWaitRef.current;
    if (!wait) return;
    recoveryWaitRef.current = null;
    clearTimeout(wait.timer);
    if (error) {
      wait.reject(error);
    } else {
      wait.resolve();
    }
  }, []);

  const ensureRecoveryWait = useCallback(() => {
    if (recoveryWaitRef.current) return;
    let resolve!: () => void;
    let reject!: (err: Error) => void;
    const promise = new Promise<void>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    // Ninguém aguardando não pode virar rejeição não tratada
    promise.catch(() => {});
    const timer = setTimeout(() => {
      settleRecoveryWait(new Error(WEBVIEW_RECOVERY_TIMEOUT_MESSAGE));
    }, WEBVIEW_RECOVERY_READY_TIMEOUT_MS);
    (timer as { unref?: () => void }).unref?.();
    recoveryWaitRef.current = { promise, resolve, reject, timer };
  }, [settleRecoveryWait]);

  /** Resolve na hora sem recuperação em andamento; senão, quando a página recarregada confirmar a sessão. */
  const waitForWebViewRecovery = useCallback(
    (): Promise<void> => recoveryWaitRef.current?.promise ?? Promise.resolve(),
    []
  );

  const sendHostMessage = useCallback((msg: ExternalImportHostMessage) => {
    const serialized = JSON.stringify(msg);
    webViewRef.current?.injectJavaScript(
      `window.__SONARY_IMPORT_ON_HOST_MESSAGE__ && window.__SONARY_IMPORT_ON_HOST_MESSAGE__(${serialized}); true;`
    );
  }, []);

  /**
   * O renderer da WebView morreu (comum no web player pesado com playlists enormes). A página está
   * morta e não responde mais: remonta a WebView e espera a sessão voltar, sem perder o login.
   * Os cookies ficam no processo do app (CookieManager), então sobrevivem à morte do renderer;
   * por isso a remontagem NÃO usa incognito, que os apagaria.
   */
  const handleWebViewProcessGone = useCallback(() => {
    if (!mountedRef.current) return;
    const now = Date.now();
    recoveryTimestampsRef.current = recoveryTimestampsRef.current.filter(
      (ts) => now - ts < WEBVIEW_RECOVERY_WINDOW_MS
    );
    webViewLoadedRef.current = false;
    activeReadingRequestIdRef.current = null;

    if (recoveryTimestampsRef.current.length >= MAX_WEBVIEW_RECOVERIES) {
      const limitError = new ExternalImportWebViewCrashError(WEBVIEW_CRASH_LIMIT_MESSAGE);
      clearPendingRequest(limitError);
      settleRecoveryWait(limitError);
      setErrorMessage(WEBVIEW_CRASH_LIMIT_MESSAGE);
      isWebViewDeadRef.current = true;
      setIsWebViewDead(true);
      return;
    }

    recoveryTimestampsRef.current.push(now);
    ensureRecoveryWait();
    clearPendingRequest(new ExternalImportWebViewCrashError());
    if (stepRef.current === 'login_webview') {
      // A lista de playlists é pedida de novo quando a página recarregada confirmar a sessão
      hasRequestedPlaylistsRef.current = false;
    }
    setWebViewGeneration((g) => g + 1);
  }, [clearPendingRequest, ensureRecoveryWait, settleRecoveryWait]);

  const wakeReadDelay = useCallback(() => {
    const wake = readDelayWakeRef.current;
    readDelayWakeRef.current = null;
    wake?.();
  }, []);

  const waitReadResumeDelay = useCallback(
    (ms: number): Promise<void> => {
      if (ms <= 0 || cancelledRef.current) return Promise.resolve();
      return new Promise<void>((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(t);
          if (readDelayWakeRef.current === finish) readDelayWakeRef.current = null;
          resolve();
        };
        const t = setTimeout(finish, ms);
        (t as { unref?: () => void }).unref?.();
        readDelayWakeRef.current = finish;
      });
    },
    []
  );

  // Limpa apenas o estado efêmero da WebView/Fase 1; NUNCA cancela o job global da Fase 2.
  const resetLocalWebViewState = useCallback(() => {
    cancelledRef.current = true;
    wakeReadDelay();
    const activeReqId = activeReadingRequestIdRef.current;
    if (activeReqId) {
      sendHostMessage({ type: 'cancel_request', requestId: activeReqId });
      activeReadingRequestIdRef.current = null;
    }
    clearPendingRequest('Importação encerrada.');
    settleRecoveryWait(new Error('Importação encerrada.'));
    readCheckpointRef.current = null;
    recoveryTimestampsRef.current = [];
    setWebViewGeneration(0);
    isWebViewDeadRef.current = false;
    setIsWebViewDead(false);
    hasRequestedPlaylistsRef.current = false;
    webViewLoadedRef.current = false;
    loadedScriptRef.current = null;
    setSelectedSource(null);
    setScriptCode(null);
    setIsLoadingScript(false);
    setCurrentUrl('');
    setAuthNotice(null);
    setErrorMessage(null);
    setIsSessionReady(false);
    setNeedsManualAuth(false);
    setIsFetchingPlaylists(false);
    setPlaylists([]);
    setSelectedPlaylistIds(new Set());
    setDiagnosticStatus(null);
    setLikedSongsMode('favorites');
    setSyncPhase('reading');
    setSyncPlaylistName('');
    setSyncPlaylistCoverUrl(null);
    setSyncPlaylistIsLiked(false);
    setSyncPlaylistIndex(0);
    setSyncPlaylistTotal(0);
    setReadingLoaded(0);
    setReadingTotal(undefined);
    setLocalSummary(null);
    setAddingAltKey(null);
    setFailedAltKey(null);
    setOpenSearchKey(null);
    clearRateLimitCooldown();
    setStep('source_select');
  }, [clearPendingRequest, clearRateLimitCooldown, sendHostMessage, settleRecoveryWait, wakeReadDelay]);

  const startSourceLogin = useCallback((source: ExternalImportSource) => {
    cancelledRef.current = false;
    hasRequestedPlaylistsRef.current = false;
    webViewLoadedRef.current = false;
    loadedScriptRef.current = null;
    // Novo login: volta à 1ª montagem (incognito), que começa de uma sessão limpa
    recoveryTimestampsRef.current = [];
    setWebViewGeneration(0);
    isWebViewDeadRef.current = false;
    setIsWebViewDead(false);
    setSelectedSource(source);
    setCurrentUrl(source.loginUrl);
    setScriptCode(null);
    setErrorMessage(null);
    setAuthNotice(null);
    setIsSessionReady(false);
    setNeedsManualAuth(false);
    setIsFetchingPlaylists(false);
    setStep('login_webview');
  }, []);

  useEffect(() => {
    if (!visible) {
      resetLocalWebViewState();
      return;
    }
    cancelledRef.current = false;
    setErrorMessage(null);
    setLocalSummary(null);

    const existingJob = activeJobRef.current ?? getExternalImportJobSnapshot();
    if (existingJob && (existingJob.status === 'running' || existingJob.status === 'paused_offline')) {
      setSyncPhase('matching');
      setStep('syncing');
      return;
    }
    if (existingJob && (existingJob.status === 'completed' || existingJob.status === 'cancelled')) {
      setStep('summary_review');
      return;
    }

    if (validSourcesRef.current.length === 1) {
      startSourceLogin(validSourcesRef.current[0]);
    } else {
      setSelectedSource(null);
      setStep('source_select');
    }
  }, [visible, resetLocalWebViewState, startSourceLogin]);

  // Promove o modal quando o job global hidrata após abertura (cold start via deep link) ou conclui/cancela
  useEffect(() => {
    if (!visible || !activeJob || activeJob.status === 'idle') return;
    if (
      step === 'syncing' &&
      syncPhase === 'matching' &&
      (activeJob.status === 'completed' || activeJob.status === 'cancelled')
    ) {
      setStep('summary_review');
      return;
    }
    const isInitialUnauthenticatedStep =
      step === 'source_select' || (step === 'login_webview' && !isSessionReady);
    if (isInitialUnauthenticatedStep) {
      if (activeJob.status === 'running' || activeJob.status === 'paused_offline') {
        setSyncPhase('matching');
        setStep('syncing');
      } else if (activeJob.status === 'completed' || activeJob.status === 'cancelled') {
        setStep('summary_review');
      }
    }
  }, [visible, step, syncPhase, isSessionReady, activeJob]);

  // Carrega o script da fonte selecionada com validação de tamanho (<= 512 KB)
  useEffect(() => {
    if (!visible || !selectedSource) return;
    if (loadedScriptRef.current?.sourceId === selectedSource.id) return;
    if (!hasMediaProvider || isOffline) return;
    let stale = false;
    setIsLoadingScript(true);
    setErrorMessage(null);

    void getExternalImportScript(selectedSource.id)
      .then((payload) => {
        if (stale || !mountedRef.current) return;
        if (!payload || !payload.scriptCode) {
          setErrorMessage('A fonte de músicas não forneceu o script de importação.');
          return;
        }
        if (payload.scriptCode.length > MAX_EXTERNAL_IMPORT_SCRIPT_BYTES) {
          setErrorMessage('Script de importação bloqueado por exceder o limite de 512 KB.');
          return;
        }
        loadedScriptRef.current = { sourceId: selectedSource.id, code: payload.scriptCode };
        setScriptCode(payload.scriptCode);
        if (
          webViewLoadedRef.current &&
          isImportUrlAllowed(currentUrlRef.current || selectedSource.loginUrl, importAuthHosts)
        ) {
          webViewRef.current?.injectJavaScript(
            buildGuardedInjectScript(selectedSource.id, payload.scriptCode)
          );
        }
      })
      .catch((err: unknown) => {
        if (stale || !mountedRef.current) return;
        setErrorMessage(
          err instanceof Error ? err.message : 'Falha ao carregar script de importação.'
        );
      })
      .finally(() => {
        if (!stale && mountedRef.current) {
          setIsLoadingScript(false);
        }
      });

    return () => {
      stale = true;
    };
  }, [visible, selectedSource, hasMediaProvider, isOffline, importAuthHosts]);

  const requestFromWebView = useCallback(
    <T,>(
      msgFactory: (requestId: string) => ExternalImportHostMessage,
      expectedType: 'import_playlists_result' | 'import_tracks_result'
    ): Promise<T> => {
      clearPendingRequest('Requisição substituída.');
      return new Promise<T>((resolve, reject) => {
        const requestId = `imp_${requestSeqRef.current++}`;
        const timer = setTimeout(() => {
          if (pendingRequestRef.current?.requestId === requestId) {
            pendingRequestRef.current = null;
          }
          reject(new ExternalImportTimeoutError());
        }, WEBVIEW_REQUEST_TIMEOUT_MS);
        (timer as { unref?: () => void }).unref?.();

        pendingRequestRef.current = {
          requestId,
          expectedType,
          resolve,
          reject,
          timer,
        };

        if (expectedType === 'import_tracks_result') {
          activeReadingRequestIdRef.current = requestId;
        }
        sendHostMessage(msgFactory(requestId));
      });
    },
    [clearPendingRequest, sendHostMessage]
  );

  const requestPlaylistsFromWebView = useCallback(async () => {
    if (hasRequestedPlaylistsRef.current || !mountedRef.current) return;
    hasRequestedPlaylistsRef.current = true;
    setIsFetchingPlaylists(true);
    setErrorMessage(null);
    setAuthNotice('Carregando suas playlists...');
    try {
      const list = await requestFromWebView<ExternalPlaylistSummary[]>(
        (requestId) => ({ type: 'list_playlists', requestId }),
        'import_playlists_result'
      );
      if (!mountedRef.current || cancelledRef.current) return;
      setPlaylists(list);
      setSelectedPlaylistIds(new Set());
      setIsFetchingPlaylists(false);
      setAuthNotice(null);
      setStep('playlist_select');
    } catch (err) {
      if (!mountedRef.current) return;
      hasRequestedPlaylistsRef.current = false;
      setIsFetchingPlaylists(false);
      setAuthNotice(null);
      setErrorMessage(
        err instanceof Error ? err.message : 'Não foi possível listar suas playlists.'
      );
    }
  }, [requestFromWebView]);

  const handleWebViewMessage = useCallback(
    (event: WebViewMessageEvent) => {
      const msg = parseExternalImportWebViewMessage(event?.nativeEvent?.data);
      if (!msg) return;

      if (msg.type === 'import_ready') {
        // Página recarregada após a morte do renderer confirmou a sessão: a leitura pode seguir
        if (selectedSource && msg.sourceId === selectedSource.id) {
          settleRecoveryWait();
        }
        if (selectedSource && msg.sourceId === selectedSource.id && step === 'login_webview') {
          setNeedsManualAuth(false);
          setIsSessionReady(true);
          void requestPlaylistsFromWebView();
        }
        return;
      }

      if (msg.type === 'import_auth_required') {
        if (selectedSource && msg.sourceId === selectedSource.id) {
          const authError = new ExternalImportRequestError(
            'Sua sessão expirou. Faça login novamente.',
            'AUTH_EXPIRED'
          );
          settleRecoveryWait(authError);
          // A leitura em andamento não terá resposta numa página sem sessão
          if (pendingRequestRef.current?.expectedType === 'import_tracks_result') {
            activeReadingRequestIdRef.current = null;
            clearPendingRequest(authError);
          }
          hasRequestedPlaylistsRef.current = false;
          setIsSessionReady(false);
          setNeedsManualAuth(true);
          setIsFetchingPlaylists(false);
          setAuthNotice(null);
          if (step !== 'login_webview') {
            setStep('login_webview');
          }
        }
        return;
      }

      if (msg.type === 'import_tracks_progress') {
        const pending = pendingRequestRef.current;
        if (pending && pending.requestId === msg.requestId) {
          clearTimeout(pending.timer);
          pending.timer = setTimeout(() => {
            if (pendingRequestRef.current?.requestId === pending.requestId) {
              pendingRequestRef.current = null;
            }
            pending.reject(new ExternalImportTimeoutError());
          }, WEBVIEW_REQUEST_TIMEOUT_MS);
          (pending.timer as { unref?: () => void }).unref?.();
          if (msg.checkpoint && readCheckpointRef.current) {
            const before = readCheckpointRef.current;
            readCheckpointRef.current = applyReadCheckpointChunk(
              before,
              msg.checkpoint,
              MAX_TRACKS_PER_IMPORT
            );
            if (readCheckpointRef.current !== before && readingIndexRef.current >= 0) {
              saveImportReadCheckpoint(readingIndexRef.current, readCheckpointRef.current);
            }
          }
          setReadingLoaded(msg.loaded);
          setReadingTotal(msg.total);
        }
        return;
      }

      if (msg.type === 'import_playlists_result') {
        const pending = pendingRequestRef.current;
        if (
          pending &&
          pending.requestId === msg.requestId &&
          pending.expectedType === 'import_playlists_result'
        ) {
          pendingRequestRef.current = null;
          clearTimeout(pending.timer);
          pending.resolve(msg.playlists);
        }
        return;
      }

      if (msg.type === 'import_tracks_result') {
        const pending = pendingRequestRef.current;
        if (
          pending &&
          pending.requestId === msg.requestId &&
          pending.expectedType === 'import_tracks_result'
        ) {
          pendingRequestRef.current = null;
          activeReadingRequestIdRef.current = null;
          clearTimeout(pending.timer);
          const result: WebViewTracksResult = { tracks: msg.tracks, resumedFrom: msg.resumedFrom };
          pending.resolve(result);
        }
        return;
      }

      if (msg.type === 'import_error') {
        if (msg.retryAfterSec !== undefined) {
          applyRateLimitCooldown(msg.retryAfterSec);
        }
        const pending = pendingRequestRef.current;
        if (pending && (!msg.requestId || pending.requestId === msg.requestId)) {
          pendingRequestRef.current = null;
          activeReadingRequestIdRef.current = null;
          clearTimeout(pending.timer);
          pending.reject(new ExternalImportRequestError(msg.message, msg.code));
        } else {
          setErrorMessage(msg.message);
        }
        if (msg.code === 'AUTH_EXPIRED') {
          hasRequestedPlaylistsRef.current = false;
          setIsSessionReady(false);
          setNeedsManualAuth(true);
          setIsFetchingPlaylists(false);
          setAuthNotice('Sua sessão expirou. Faça login novamente.');
          setStep('login_webview');
        }
      }
    },
    [applyRateLimitCooldown, requestPlaylistsFromWebView, selectedSource, settleRecoveryWait, step]
  );

  const handleTogglePlaylist = (playlistId: string) => {
    setSelectedPlaylistIds((prev) => {
      const next = new Set(prev);
      if (next.has(playlistId)) {
        next.delete(playlistId);
      } else {
        next.add(playlistId);
      }
      return next;
    });
  };

  const handleToggleAllPlaylists = () => {
    if (selectedPlaylistIds.size === playlists.length) {
      setSelectedPlaylistIds(new Set());
    } else {
      setSelectedPlaylistIds(new Set(playlists.map((p) => p.id)));
    }
  };

  const handleAskCancelSync = () => setIsConfirmingCancel(true);

  const handleCancelSync = () => {
    setIsConfirmingCancel(false);
    if (syncPhase === 'matching') {
      void cancelExternalImportJob();
      return;
    }
    cancelledRef.current = true;
    wakeReadDelay();
    const activeReqId = activeReadingRequestIdRef.current;
    if (activeReqId) {
      sendHostMessage({ type: 'cancel_request', requestId: activeReqId });
      activeReadingRequestIdRef.current = null;
    }
    discardReadRef.current = true;
    clearPendingRequest('Importação cancelada pelo usuário.');
    settleRecoveryWait(new Error('Importação cancelada pelo usuário.'));
  };

  const isConnectionUnavailableNow = () => isOfflineRef.current || !hasMediaProviderRef.current;

  const handleRetryPlaylists = () => {
    if (Date.now() < rateLimitedUntilRef.current) return;
    if (isConnectionUnavailableNow()) return;
    void requestPlaylistsFromWebView();
  };

  /**
   * Lê uma playlist para o diagnóstico, retomando da última página enquanto houver avanço.
   * Não grava nada: `readingIndexRef` fica em -1, então os pontos de retomada não vão para o SQLite.
   */
  const readPlaylistForDiagnostic = async (
    playlist: ExternalPlaylistSummary
  ): Promise<ImportDiagnosticPlaylist & { stopAll: boolean }> => {
    readCheckpointRef.current = createReadCheckpoint();
    for (;;) {
      const base: ReadCheckpoint = readCheckpointRef.current ?? createReadCheckpoint();
      const resumeOffset = base.nextOffset;
      try {
        await waitForWebViewRecovery();
        const result = await requestFromWebView<WebViewTracksResult>(
          (requestId) => ({
            type: 'fetch_playlist_tracks',
            requestId,
            playlistId: playlist.id,
            ...(resumeOffset > 0 ? { resumeOffset, resumeLoaded: base.tracks.length } : {}),
          }),
          'import_tracks_result'
        );
        const tracks = mergeResumedTracks(
          resumeOffset > 0 ? base : null,
          result.tracks,
          result.resumedFrom,
          MAX_TRACKS_PER_IMPORT
        );
        if (tracks) return { playlist, tracks, stopAll: false };
        throw new Error('A leitura retomada não continuou de onde parou.');
      } catch (err) {
        const staleReqId = activeReadingRequestIdRef.current;
        if (staleReqId) {
          sendHostMessage({ type: 'cancel_request', requestId: staleReqId });
          activeReadingRequestIdRef.current = null;
        }
        const code = err instanceof ExternalImportRequestError ? err.code : undefined;
        const stopAll =
          cancelledRef.current ||
          isWebViewDeadRef.current ||
          code === 'AUTH_EXPIRED' ||
          code === 'RATE_LIMITED';
        const latest: ReadCheckpoint = readCheckpointRef.current ?? base;
        if (!stopAll && latest.nextOffset > resumeOffset) {
          await waitReadResumeDelay(readResumeDelayMs ?? READ_RESUME_DELAY_MS);
          if (!cancelledRef.current) continue;
        }
        return {
          playlist,
          tracks: latest.tracks,
          error: err instanceof Error ? err.message : 'erro inesperado',
          stopAll,
        };
      }
    }
  };

  const handleCopyDiagnostic = async () => {
    if (isCopyingDiagnosticRef.current) return;
    if (Date.now() < rateLimitedUntilRef.current) return;
    if (isConnectionUnavailableNow() || isWebViewDeadRef.current) return;
    const selectedList = playlists.filter((p) => selectedPlaylistIds.has(p.id));
    if (selectedList.length === 0) return;

    isCopyingDiagnosticRef.current = true;
    cancelledRef.current = false;
    setIsCopyingDiagnostic(true);
    try {
      const items: ImportDiagnosticPlaylist[] = [];
      for (let i = 0; i < selectedList.length; i += 1) {
        setDiagnosticStatus(`Lendo ${i + 1} de ${selectedList.length}: ${selectedList[i].name}`);
        setReadingLoaded(0);
        const { stopAll, ...item } = await readPlaylistForDiagnostic(selectedList[i]);
        // Tela fechada no meio: não mexe na área de transferência
        if (cancelledRef.current || !mountedRef.current) return;
        items.push(item);
        if (stopAll) break;
      }

      const trackCount = items.reduce((sum, item) => sum + item.tracks.length, 0);
      const firstError = items.find((item) => item.error)?.error;
      if (trackCount === 0) {
        setDiagnosticStatus(`Nada copiado: ${firstError ?? 'nenhuma música foi lida.'}`);
        return;
      }
      const json = serializeImportDiagnostic(selectedSource?.id || 'external', items);
      if (json.length > MAX_IMPORT_DIAGNOSTIC_CHARS) {
        setDiagnosticStatus(
          `Nada copiado: ${trackCount} músicas não cabem na área de transferência. Marque menos playlists.`
        );
        return;
      }
      const copied = await copyTextToClipboard(json);
      if (!mountedRef.current || cancelledRef.current) return;
      const readFully = items.filter((item) => !item.error).length;
      setDiagnosticStatus(
        !copied
          ? 'Não foi possível copiar o JSON.'
          : readFully < selectedList.length
            ? `JSON copiado incompleto: ${trackCount} músicas, ${readFully} de ${selectedList.length} playlists lidas até o fim.${
                firstError ? ` ${firstError}` : ''
              }`
            : `JSON copiado: ${trackCount} músicas de ${items.length} ${
                items.length === 1 ? 'playlist' : 'playlists'
              }.`
      );
    } finally {
      readCheckpointRef.current = null;
      isCopyingDiagnosticRef.current = false;
      if (mountedRef.current) {
        setIsCopyingDiagnostic(false);
      }
    }
  };

  const handleStartImport = async () => {
    // A ponte com a página atende um pedido por vez
    if (isCopyingDiagnosticRef.current) return;
    if (Date.now() < rateLimitedUntilRef.current) return;
    if (isConnectionUnavailableNow()) return;
    // Página morta pedindo playlists esperaria o prazo de cada uma até falhar
    if (isWebViewDeadRef.current) return;
    const selectedList = playlists.filter((p) => selectedPlaylistIds.has(p.id));
    if (selectedList.length === 0) return;

    // Uma leitura nova substitui a que estava salva
    setSavedRead(null);
    await beginImportReadProgress({
      sourceId: selectedSource?.id || 'external',
      sourceName: selectedSource?.name || 'Serviço externo',
      likedSongsMode,
      playlists: selectedList,
    });
    await runReadPhase({
      list: selectedList,
      likedSongsMode,
      outcomes: selectedList.map(() => 'pending'),
      doneTracks: new Map(),
      warnings: [],
      resume: null,
    });
  };

  /** Continua a leitura salva no SQLite: playlists já lidas ficam como estão, a interrompida retoma da página. */
  // Um job novo da Fase 2 cancelaria o que ainda está sincronizando
  const isPhase2JobBusy = () => {
    const status = activeJobRef.current?.status;
    return status === 'running' || status === 'paused_offline';
  };

  const handleResumeSavedRead = async () => {
    if (Date.now() < rateLimitedUntilRef.current) return;
    if (isConnectionUnavailableNow()) return;
    if (isWebViewDeadRef.current) return;
    if (isPhase2JobBusy()) return;
    const saved = await loadImportReadProgress(selectedSource?.id);
    setSavedRead(null);
    if (!saved) return;
    adoptImportReadProgress(saved);
    let resume = saved.current;
    if (resume) {
      const before = saved.playlists[resume.index];
      const now = playlists.find((p) => p.id === before.id);
      // A playlist mudou desde a interrupção: as páginas guardadas não batem mais, lê do início
      if (now && now.trackCount !== before.trackCount) resume = null;
    }
    await runReadPhase({
      list: saved.playlists,
      likedSongsMode: saved.likedSongsMode,
      outcomes: [...saved.outcomes],
      doneTracks: saved.doneTracks,
      warnings: [...saved.warnings],
      resume,
    });
  };

  /** Importa só as playlists já lidas da leitura salva; as que faltavam viram aviso. Não precisa de sessão. */
  const handleImportSavedReadNow = async () => {
    if (isPhase2JobBusy()) return;
    const saved = await loadImportReadProgress();
    // Sem playlist lida para entregar, seguir apagaria o que ainda falta ler
    if (!saved || saved.doneTracks.size === 0) return;
    setSavedRead(null);
    adoptImportReadProgress(saved);
    const pending = saved.outcomes.filter((o) => o === 'pending').length;
    const warnings = [...saved.warnings];
    if (pending > 0) {
      warnings.push(
        pending === 1
          ? '1 playlist não foi lida porque a leitura foi interrompida.'
          : `${pending} playlists não foram lidas porque a leitura foi interrompida.`
      );
    }
    await runReadPhase({
      list: saved.playlists,
      likedSongsMode: saved.likedSongsMode,
      outcomes: saved.outcomes.map((o) => (o === 'pending' ? 'skipped' : o)),
      doneTracks: saved.doneTracks,
      warnings,
      resume: null,
      sourceOverride: { id: saved.sourceId, name: saved.sourceName },
    });
  };

  const handleDiscardSavedRead = async () => {
    setSavedRead(null);
    await clearImportReadProgress();
  };

  /**
   * FASE 1: lê na WebView autenticada as playlists pendentes do plano e entrega o lote à Fase 2.
   * O progresso vai para o SQLite (`services/importReadProgress.ts`). Se a sessão expirar ou o app
   * fechar, a leitura continua dali depois de entrar de novo.
   */
  const runReadPhase = async (plan: ReadPhasePlan) => {
    const { list, outcomes, doneTracks } = plan;
    const extractionWarnings = plan.warnings;
    const pendingFrom = (start: number) =>
      outcomes.slice(start).filter((o) => o === 'pending').length;

    cancelledRef.current = false;
    discardReadRef.current = false;
    setErrorMessage(null);
    setLocalSummary(null);
    setStep('syncing');
    setSyncPhase('reading');
    setSyncPlaylistTotal(list.length);

    let pausedForAuth = false;
    // Página do serviço morta ou limite do serviço: as lidas seguem para a Fase 2 e o resto fica salvo
    let interrupted = false;

    for (let i = 0; i < list.length; i += 1) {
      if (cancelledRef.current) break;
      if (outcomes[i] !== 'pending') continue;
      const pl = list[i];
      setSyncPlaylistIndex(i + 1);
      setSyncPlaylistName(pl.name);
      setSyncPlaylistCoverUrl(pl.coverUrl ?? null);
      setSyncPlaylistIsLiked(Boolean(pl.isLikedSongs));
      setSyncPhase('reading');
      setReadingTotal(pl.trackCount > 0 ? pl.trackCount : undefined);

      // Leitura com retomada: se cair no meio, pede de novo a partir da última página recebida
      const saved = plan.resume && plan.resume.index === i ? plan.resume.checkpoint : null;
      const checkpoint = saved ?? createReadCheckpoint();
      readCheckpointRef.current = checkpoint;
      readingIndexRef.current = i;
      setReadingLoaded(checkpoint.tracks.length);
      setReadingResumed(Boolean(saved));
      let extractedTracks: ExternalTrackCandidate[] | null = null;
      let stopAll = false;
      let resumes = 0;
      let stalledResumes = 0;
      // Uma única volta ao começo quando a fonte não consegue retomar do ponto salvo
      let restartedFromScratch = false;
      for (;;) {
        // Renderer recarregando: o pedido só vai para a página depois que ela confirmar a sessão
        try {
          await waitForWebViewRecovery();
        } catch (recoveryErr) {
          if (cancelledRef.current) break;
          if (recoveryErr instanceof ExternalImportRequestError && recoveryErr.code === 'AUTH_EXPIRED') {
            // Sessão expirada: pausa e guarda o progresso para continuar depois de entrar de novo
            pausedForAuth = true;
            stopAll = true;
            break;
          }
          // Página sem resposta ou limite de recargas: as próximas também falhariam
          const reason =
            recoveryErr instanceof Error ? recoveryErr.message : WEBVIEW_RECOVERY_TIMEOUT_MESSAGE;
          const skipped = pendingFrom(i);
          extractionWarnings.push(
            skipped === 1
              ? `1 playlist não foi lida: ${reason}`
              : `${skipped} playlists não foram lidas: ${reason}`
          );
          interrupted = true;
          stopAll = true;
          break;
        }
        if (cancelledRef.current) break;

        const base: ReadCheckpoint = readCheckpointRef.current ?? checkpoint;
        const resumeOffset = base.nextOffset;
        try {
          const result = await requestFromWebView<WebViewTracksResult>(
            (requestId) => ({
              type: 'fetch_playlist_tracks',
              requestId,
              playlistId: pl.id,
              ...(resumeOffset > 0
                ? { resumeOffset, resumeLoaded: base.tracks.length }
                : {}),
            }),
            'import_tracks_result'
          );
          extractedTracks = mergeResumedTracks(
            resumeOffset > 0 ? base : null,
            result.tracks,
            result.resumedFrom,
            MAX_TRACKS_PER_IMPORT
          );
          if (!extractedTracks) {
            // A fonte respondeu de um ponto que não é o pedido: não dá para juntar sem buracos
            throw new ExternalImportRequestError(
              'A leitura retomada não continuou de onde parou.',
              'EXTRACTION_FAILED'
            );
          }
          break;
        } catch (err) {
          if (cancelledRef.current) break;
          // O pedido antigo pode seguir vivo na página (prazo esgotado): para de consultar o serviço
          const staleReqId = activeReadingRequestIdRef.current;
          if (staleReqId) {
            sendHostMessage({ type: 'cancel_request', requestId: staleReqId });
            activeReadingRequestIdRef.current = null;
          }

          const isCrash = err instanceof ExternalImportWebViewCrashError;
          const isCrashLimit = isCrash && err.message === WEBVIEW_CRASH_LIMIT_MESSAGE;
          const code = err instanceof ExternalImportRequestError ? err.code : undefined;
          if (code === 'AUTH_EXPIRED') {
            pausedForAuth = true;
            stopAll = true;
            break;
          }
          const latest = readCheckpointRef.current ?? base;
          const advanced = latest.nextOffset > resumeOffset;
          if (
            code === 'EXTRACTION_FAILED' &&
            resumeOffset > 0 &&
            !advanced &&
            !restartedFromScratch
          ) {
            // A fonte recusou a retomada (ou respondeu de outro ponto): lê de novo do começo, uma vez,
            // em vez de perder o trecho já lido e pular a playlist
            restartedFromScratch = true;
            const fresh = createReadCheckpoint();
            readCheckpointRef.current = fresh;
            saveImportReadCheckpoint(i, fresh);
            setReadingLoaded(0);
            setReadingResumed(false);
            await waitReadResumeDelay(readResumeDelayMs ?? READ_RESUME_DELAY_MS);
            if (cancelledRef.current) break;
            continue;
          }
          const retryable =
            !isCrashLimit &&
            code !== 'RATE_LIMITED' &&
            // Erro da própria fonte sem nada lido não melhora repetindo
            (isCrash || err instanceof ExternalImportTimeoutError || advanced);
          if (
            retryable &&
            resumes < MAX_READ_RESUMES_PER_PLAYLIST &&
            (advanced || stalledResumes < MAX_STALLED_READ_RESUMES)
          ) {
            resumes += 1;
            if (advanced) {
              stalledResumes = 0;
            } else {
              stalledResumes += 1;
            }
            setReadingLoaded(latest.tracks.length);
            setReadingResumed(true);
            if (!isCrash) {
              await waitReadResumeDelay(readResumeDelayMs ?? READ_RESUME_DELAY_MS);
              if (cancelledRef.current) break;
            }
            continue;
          }

          if (isCrashLimit) {
            // Sem mais recargas: a página morta não responderia às próximas playlists
            const skipped = pendingFrom(i);
            extractionWarnings.push(
              skipped === 1
                ? `Não foi possível ler "${pl.name}": ${(err as Error).message}`
                : `"${pl.name}" e mais ${skipped - 1} playlists não foram lidas: ${
                    (err as Error).message
                  }`
            );
            interrupted = true;
            stopAll = true;
            break;
          }
          extractionWarnings.push(
            `Não foi possível ler "${pl.name}": ${
              err instanceof Error ? err.message : 'erro inesperado'
            }`
          );
          if (code === 'RATE_LIMITED') {
            // Insistir nas próximas playlists só prolongaria o bloqueio; importa o que já foi lido
            const skipped = pendingFrom(i + 1);
            if (skipped > 0) {
              extractionWarnings.push(
                skipped === 1
                  ? '1 playlist não foi lida por causa do limite do serviço.'
                  : `${skipped} playlists não foram lidas por causa do limite do serviço.`
              );
            }
            interrupted = true;
            stopAll = true;
          }
          break;
        }
      }
      readCheckpointRef.current = null;
      if (cancelledRef.current || pausedForAuth) break;
      // Página morta ou limite do serviço: a playlist atual continua pendente, com a página onde parou
      if (stopAll) break;
      if (!extractedTracks || extractedTracks.length === 0) {
        if (extractedTracks) {
          extractionWarnings.push(
            `Nenhuma faixa foi retornada para "${pl.name}". Verifique se a playlist possui músicas ou tente novamente.`
          );
        }
        outcomes[i] = 'skipped';
        void markImportReadPlaylistSkipped(i, extractionWarnings);
        continue;
      }

      outcomes[i] = 'done';
      doneTracks.set(i, extractedTracks);
      void markImportReadPlaylistDone(i, extractedTracks, extractionWarnings);
    }
    readCheckpointRef.current = null;
    readingIndexRef.current = -1;

    if (pausedForAuth && !cancelledRef.current) {
      // A leitura fica salva; depois do login, a lista de playlists oferece continuar de onde parou
      await flushImportReadProgress();
      if (!mountedRef.current) return;
      setAuthNotice('Sua sessão expirou. Entre de novo para continuar a leitura de onde parou.');
      setStep('login_webview');
      return;
    }

    if (interrupted && !cancelledRef.current) {
      await flushImportReadProgress();
      extractionWarnings.push(READ_CONTINUES_LATER_MESSAGE);
    }

    if (cancelledRef.current) {
      // Cancelar descarta a leitura; fechar a tela ou trocar de serviço só interrompe e a mantém salva
      if (discardReadRef.current) {
        await clearImportReadProgress();
      } else {
        await flushImportReadProgress();
      }
    }

    if (!mountedRef.current) return;

    // Cancelado ainda na Fase 1 (leitura na WebView)
    if (cancelledRef.current) {
      setLocalSummary({
        playlistsImported: 0,
        tracksImported: 0,
        lowConfidenceItems: [],
        notFoundItems: [],
        wasCancelled: true,
        warnings: extractionWarnings,
      });
      setStep('summary_review');
      return;
    }

    const extractedPlaylists: StartExternalImportPlaylistInput[] = [];
    list.forEach((pl, idx) => {
      const tracks = doneTracks.get(idx);
      if (outcomes[idx] !== 'done' || !tracks || tracks.length === 0) return;
      extractedPlaylists.push({
        externalId: pl.id,
        name: pl.name,
        description: pl.description ?? null,
        coverUrl: pl.coverUrl ?? null,
        isLikedSongs: Boolean(pl.isLikedSongs),
        likedSongsMode: plan.likedSongsMode,
        tracks,
      });
    });

    // Todas as playlists selecionadas falharam ou vieram vazias -> mantém WebView para retry
    if (extractedPlaylists.length === 0) {
      if (interrupted) {
        // Nada lido para entregar, mas o que faltava fica salvo; os avisos já aparecem neste resumo
        await markImportReadHandedOff([]);
      } else {
        await clearImportReadProgress();
      }
      if (!mountedRef.current) return;
      setLocalSummary({
        playlistsImported: 0,
        tracksImported: 0,
        lowConfidenceItems: [],
        notFoundItems: [],
        wasCancelled: false,
        warnings: extractionWarnings,
      });
      setStep('summary_review');
      return;
    }

    // FASE 2: Entrega o lote extraído ao serviço global (persiste no SQLite e desmonta WebView)
    setSyncPhase('matching');
    const { completion } = await startExternalImportJob(
      {
        sourceId: plan.sourceOverride?.id || selectedSource?.id || 'external',
        sourceName: plan.sourceOverride?.name || selectedSource?.name || 'Serviço externo',
        playlists: extractedPlaylists,
        warnings: extractionWarnings,
      },
      {
        isOffline: isOfflineRef.current,
        hasMediaProvider: hasMediaProviderRef.current,
        onPlaylistsUpdated,
        matchOptionsOverride,
      }
    );
    if (interrupted) {
      // O job da Fase 2 já tem as lidas: saem da leitura salva, que guarda só o que falta ler
      await markImportReadHandedOff(
        outcomes.flatMap((o, idx) => (o === 'done' ? [idx] : []))
      );
    } else {
      // O job da Fase 2 já está salvo com todas as faixas: a leitura salva virou resíduo
      await clearImportReadProgress();
    }

    await completion;
  };

  const handleSelectAlternative = async (reviewItem: ReviewTrackItem, alt: TrackSummary) => {
    const busyKey = `${reviewItem.key}:${alt.id}`;
    if (addingAltKey) return;
    setAddingAltKey(busyKey);
    setFailedAltKey(null);
    try {
      const outcome = await resolveExternalImportAlternative(reviewItem.key, alt);
      if (outcome.ok) {
        setOpenSearchKey((prev) => (prev === reviewItem.key ? null : prev));
        onShowToast?.(
          `"${alt.title}" adicionada em ${outcome.targetPlaylistName || reviewItem.targetPlaylistName}`,
          'success'
        );
      } else {
        setFailedAltKey(busyKey);
        onShowToast?.(
          outcome.error || 'Não foi possível adicionar a faixa selecionada.',
          'error'
        );
      }
    } catch {
      setFailedAltKey(busyKey);
      onShowToast?.('Não foi possível adicionar a faixa selecionada.', 'error');
    } finally {
      setAddingAltKey(null);
    }
  };

  const renderTrackOption = (item: ReviewTrackItem, alt: TrackSummary, testID: string) => {
    const isAdded = item.resolvedTrackId === alt.id;
    const isBusy = addingAltKey === `${item.key}:${alt.id}`;
    return (
      <TouchableOpacity
        key={alt.id}
        style={[
          styles.altRowBtn,
          isAdded && styles.altRowBtnAdded,
        ]}
        onPress={() => void handleSelectAlternative(item, alt)}
        disabled={Boolean(addingAltKey) || isAdded}
        activeOpacity={0.75}
        accessibilityRole="button"
        accessibilityLabel={`Adicionar sugestão ${alt.title}`}
        testID={testID}
      >
        {alt.thumbnailUrl ? (
          <Image
            source={{ uri: alt.thumbnailUrl }}
            style={styles.altThumb}
          />
        ) : (
          <View style={styles.altThumbFallback}>
            <Music2 color={theme.colors.textMuted} size={16} />
          </View>
        )}
        <View style={styles.altInfo}>
          <Text style={styles.altTitle} numberOfLines={1}>
            {alt.title}
          </Text>
          <Text style={styles.altMeta} numberOfLines={1}>
            {alt.artist}
            {alt.duration > 0
              ? ` • ${formatDurationSeconds(alt.duration)}`
              : ''}
          </Text>
          {failedAltKey === `${item.key}:${alt.id}` && (
            <Text style={styles.altErrorText} accessibilityLiveRegion="polite">
              Não foi possível adicionar. Toque para tentar de novo.
            </Text>
          )}
        </View>
        <View style={styles.altActionPill}>
          {isBusy ? (
            <ActivityIndicator size="small" color="#FFFFFF" />
          ) : isAdded ? (
            <>
              <Check color="#4ADE80" size={14} />
              <Text style={styles.altAddedText}>Adicionada</Text>
            </>
          ) : (
            <>
              <Plus color="#FFFFFF" size={14} />
              <Text style={styles.altAddText}>Adicionar</Text>
            </>
          )}
        </View>
      </TouchableOpacity>
    );
  };

  const handleBackToPlaylists = () => {
    setErrorMessage(null);
    setLocalSummary(null);
    setStep('playlist_select');
  };

  const handleShowNotFound = () => {
    summaryScrollRef.current?.scrollTo?.({ y: notFoundOffsetRef.current, animated: true });
  };

  const handleFinishSummary = () => {
    if (!localSummary && activeJob) {
      void dismissExternalImportJob();
    }
    onClose();
  };

  const handleRequestClose = () => {
    if (isConfirmingCancel) {
      setIsConfirmingCancel(false);
      return;
    }
    if (step === 'syncing' && syncPhase === 'reading') {
      handleAskCancelSync();
      return;
    }
    // Na Fase 2 (matching global), fechar/Voltar apenas minimiza mantendo a sincronização em segundo plano
    onClose();
  };

  const guardedInjectScript = useMemo(() => {
    if (!selectedSource || !scriptCode) return undefined;
    return buildGuardedInjectScript(selectedSource.id, scriptCode);
  }, [selectedSource, scriptCode]);

  const effectiveSummary: ImportSummaryState | null = useMemo(() => {
    if (localSummary) return localSummary;
    if (activeJob && (activeJob.status === 'completed' || activeJob.status === 'cancelled')) {
      return {
        playlistsImported: activeJob.playlistsImported,
        tracksImported: activeJob.tracksImported,
        lowConfidenceItems: activeJob.lowConfidenceItems,
        notFoundItems: activeJob.notFoundItems,
        wasCancelled: activeJob.status === 'cancelled',
        warnings: activeJob.warnings,
      };
    }
    return null;
  }, [localSummary, activeJob]);

  const { toConfirm: toConfirmCount, notFound: notFoundCount } = effectiveSummary
    ? getExternalImportPendingCounts(effectiveSummary)
    : { toConfirm: 0, notFound: 0 };

  const isPhase1Reading = step === 'syncing' && syncPhase === 'reading';
  const isPhase2Matching = step === 'syncing' && syncPhase === 'matching';
  const isGlobalPausedOffline = Boolean(isPhase2Matching && activeJob?.status === 'paused_offline');
  const activeRetryState =
    isPhase2Matching && activeJob?.status === 'running' ? activeJob.retryState ?? null : null;

  const activeJobPlaylist =
    isPhase2Matching && activeJob
      ? activeJob.playlists[activeJob.activePlaylistIndex] ?? activeJob.playlists[0] ?? null
      : null;

  const displayPlaylistName = isPhase2Matching
    ? activeJobPlaylist?.name || ''
    : syncPlaylistName;
  const displayPlaylistCoverUrl = isPhase2Matching
    ? activeJobPlaylist?.coverUrl ?? null
    : syncPlaylistCoverUrl;
  const displayPlaylistIsLiked = isPhase2Matching
    ? Boolean(activeJobPlaylist?.isLikedSongs)
    : syncPlaylistIsLiked;
  const displayPlaylistIndex = isPhase2Matching
    ? (activeJob?.activePlaylistIndex ?? 0) + 1
    : syncPlaylistIndex;
  const displayPlaylistTotal = isPhase2Matching
    ? activeJob?.playlists.length ?? 0
    : syncPlaylistTotal;
  const displayMatchingDone = activeJobPlaylist?.resolvedIndices.length ?? 0;
  const displayMatchingTotal = activeJobPlaylist?.tracks.length ?? 0;
  const displayCurrentTrackTitle = isPhase2Matching ? activeJob?.currentTrackTitle || '' : '';

  const isOnReadyUrl = Boolean(
    selectedSource &&
      currentUrl &&
      selectedSource.readyUrlPrefixes.some((prefix) => currentUrl.startsWith(prefix))
  );

  // Cobre a WebView com a superfície nativa do Sonary assim que entra na URL pós-login
  // para evitar exibir layout desktop/banner de cookies antes da lista de playlists
  const isPostLoginOverlay = Boolean(
    step === 'login_webview' &&
      !needsManualAuth &&
      (isLoadingScript || isOnReadyUrl || isSessionReady || isFetchingPlaylists)
  );

  const isWebViewInteractive = Boolean(step === 'login_webview' && !isPostLoginOverlay);

  const keepWebViewForRetry = Boolean(
    step === 'summary_review' &&
      localSummary &&
      localSummary.warnings.length > 0 &&
      playlists.length > 0
  );

  // Na Fase 2 (matching), a WebView anônima é imediatamente desmontada — login não é mais necessário.
  // Queda de rede ou recarga da extensão NÃO desmontam a WebView: desmontar perde o login do serviço
  // (a sessão só existe nesta WebView) e o usuário teria de entrar de novo no meio da importação.
  const shouldKeepWebViewMounted = Boolean(
    visible &&
      selectedSource &&
      guardedInjectScript &&
      isImportUrlAllowed(selectedSource.loginUrl, importAuthHosts) &&
      (step === 'login_webview' ||
        step === 'playlist_select' ||
        isPhase1Reading ||
        keepWebViewForRetry)
  );

  // Ao sair da tela (Fase 2, fechar o modal ou trocar de fonte), apaga os cookies do login.
  // Substitui a limpeza implícita do incognito da sandbox, que derrubava a sessão a cada recarga dela.
  useEffect(() => {
    if (!shouldKeepWebViewMounted) return;
    return beginImportWebSession();
  }, [shouldKeepWebViewMounted]);

  // A importação pode terminar com a confirmação aberta: ela não pode reaparecer na próxima
  useEffect(() => {
    if (!visible || step !== 'syncing') setIsConfirmingCancel(false);
  }, [visible, step]);

  // Leitura interrompida salva no SQLite: oferecida na escolha do serviço e, já logado, na lista de playlists
  const savedReadSourceId = step === 'playlist_select' ? selectedSource?.id : undefined;
  useEffect(() => {
    if (!visible || (step !== 'source_select' && step !== 'playlist_select')) return;
    let alive = true;
    loadImportReadProgress(savedReadSourceId)
      .then((saved) => {
        if (!alive || !mountedRef.current) return;
        setSavedRead(
          saved
            ? {
                sourceId: saved.sourceId,
                sourceName: saved.sourceName,
                done: saved.doneTracks.size,
                pending: saved.outcomes.filter((o) => o === 'pending').length,
                imported: saved.outcomes.filter((o) => o === 'imported').length,
                total: saved.playlists.length,
              }
            : null
        );
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [visible, step, savedReadSourceId]);

  const renderSavedReadNotice = (canContinue: boolean) => {
    if (!savedRead) return null;
    const { done, pending, imported, total, sourceName } = savedRead;
    const next = canContinue
      ? 'Continue de onde parou.'
      : 'Entre no serviço para continuar de onde parou.';
    return (
      <View style={styles.savedReadBox} testID="external-import-saved-read">
        <Text style={styles.savedReadTitle}>
          {`${imported > 0 ? 'Leitura incompleta' : 'Leitura interrompida'} · ${sourceName}`}
        </Text>
        <Text style={styles.savedReadText}>
          {imported > 0
            ? `${pending} de ${total} ${
                pending === 1 ? 'playlist ainda não foi lida' : 'playlists ainda não foram lidas'
              }. ${next}`
            : `${done} de ${total} ${total === 1 ? 'playlist lida' : 'playlists lidas'}. ${next}`}
        </Text>
        <View style={styles.savedReadActions}>
          {canContinue && (
            <TouchableOpacity
              style={[
                styles.savedReadPrimaryBtn,
                (cooldownSec > 0 || isConnectionUnavailable || isWebViewDead) && styles.btnDisabled,
              ]}
              onPress={() => void handleResumeSavedRead()}
              disabled={cooldownSec > 0 || isConnectionUnavailable || isWebViewDead}
              activeOpacity={0.8}
              accessibilityRole="button"
              accessibilityLabel="Continuar leitura"
              testID="external-import-resume-read-btn"
            >
              <Text style={styles.savedReadPrimaryText}>Continuar leitura</Text>
            </TouchableOpacity>
          )}
          {done > 0 && (
            <TouchableOpacity
              style={styles.selectAllPill}
              onPress={() => void handleImportSavedReadNow()}
              activeOpacity={0.75}
              accessibilityRole="button"
              accessibilityLabel="Importar as playlists já lidas"
              testID="external-import-import-read-btn"
            >
              <Text style={styles.selectAllText}>
                {done === 1 ? 'Importar a já lida' : `Importar as ${done} já lidas`}
              </Text>
            </TouchableOpacity>
          )}
          <TouchableOpacity
            style={styles.selectAllPill}
            onPress={() => void handleDiscardSavedRead()}
            activeOpacity={0.75}
            accessibilityRole="button"
            accessibilityLabel="Descartar leitura interrompida"
            testID="external-import-discard-read-btn"
          >
            <Text style={styles.selectAllText}>Descartar</Text>
          </TouchableOpacity>
        </View>
      </View>
    );
  };

  const currentDomain = extractDisplayDomain(currentUrl || selectedSource?.loginUrl || '');
  const progressRatio =
    isPhase2Matching && displayMatchingTotal > 0
      ? Math.min(1, displayMatchingDone / displayMatchingTotal)
      : isPhase1Reading && readingTotal && readingTotal > 0
        ? Math.min(1, readingLoaded / readingTotal)
        : 0;
  const readingVerb = readingResumed ? 'Retomando' : 'Lendo';

  const likedPlaylists = useMemo(
    () => playlists.filter((pl) => pl.isLikedSongs),
    [playlists]
  );
  const regularPlaylists = useMemo(
    () => playlists.filter((pl) => !pl.isLikedSongs),
    [playlists]
  );

  const isSummaryTotalFailure = Boolean(
    effectiveSummary &&
      effectiveSummary.playlistsImported === 0 &&
      effectiveSummary.warnings.length > 0 &&
      !effectiveSummary.wasCancelled
  );

  const displaySourceName = selectedSource?.name || activeJob?.sourceName || '';

  const headerTitle =
    step === 'login_webview'
      ? displaySourceName || 'Conectar serviço'
      : step === 'playlist_select'
        ? 'Suas playlists'
        : step === 'syncing'
          ? isGlobalPausedOffline
            ? 'Sincronização pausada'
            : 'Importando'
          : step === 'summary_review'
            ? isSummaryTotalFailure
              ? 'Falha na importação'
              : 'Resumo'
            : 'Importar de serviço';

  const headerSubtitle =
    step === 'playlist_select'
      ? `${playlists.length} ${playlists.length === 1 ? 'playlist encontrada' : 'playlists encontradas'}${
          displaySourceName ? ` • ${displaySourceName}` : ''
        }`
      : step === 'syncing' || step === 'summary_review'
        ? displaySourceName
        : step === 'source_select'
          ? 'Escolha o serviço para importar'
          : '';

  const hasActiveOrFinishedJob = Boolean(activeJob && activeJob.status !== 'idle');
  const isConnectionUnavailable = isOffline || !hasMediaProvider;
  // Com a sessão já aberta, a falta de conexão vira um aviso e não substitui a WebView
  const showUnavailableGuard =
    !hasActiveOrFinishedJob &&
    !shouldKeepWebViewMounted &&
    !(step === 'summary_review' && effectiveSummary) &&
    (isConnectionUnavailable || validSources.length === 0);
  const showSessionKeptOfflineBanner = Boolean(
    shouldKeepWebViewMounted && isConnectionUnavailable && step !== 'summary_review'
  );

  if (!visible) return null;

  return (
    <Modal
      visible={visible}
      animationType="slide"
      transparent={false}
      onRequestClose={handleRequestClose}
      statusBarTranslucent
    >
      <View style={styles.container} testID="external-import-modal">
        {/* Fundo sólido + gradiente atmosférico único e contínuo (sem emenda abaixo do header) */}
        {!isWebViewInteractive && (
          <View style={styles.opaqueSonaryBackdrop} pointerEvents="none">
            <AtmosphericGradient height={300} />
          </View>
        )}

        {/* Cabeçalho editorial Sonary */}
        <View
          style={[
            styles.header,
            isWebViewInteractive && styles.headerLoginBorder,
          ]}
        >
          <View style={styles.headerTitleArea}>
            <Text style={styles.headerTitle} numberOfLines={1}>
              {headerTitle}
            </Text>
            {step === 'login_webview' && currentDomain ? (
              <View style={styles.domainRow}>
                <Lock color="#4ADE80" size={12} />
                <Text style={styles.domainText} numberOfLines={1} testID="external-import-domain">
                  {currentDomain}
                </Text>
              </View>
            ) : headerSubtitle ? (
              <Text style={styles.headerSubtitle} numberOfLines={1}>
                {headerSubtitle}
              </Text>
            ) : null}
          </View>

          <TouchableOpacity
            style={styles.closeBtn}
            onPress={handleRequestClose}
            activeOpacity={0.7}
            accessibilityRole="button"
            accessibilityLabel="Fechar importação externa"
            testID="external-import-close-btn"
          >
            <X color="#AAAAAA" size={20} />
          </TouchableOpacity>
        </View>

        {/* Banner compacto de privacidade apenas na tela interativa de login */}
        {isWebViewInteractive && (
          <View style={styles.privacyBanner} testID="external-import-privacy-banner">
            <ShieldCheck color="#4ADE80" size={14} />
            <Text style={styles.privacyBannerText}>
              Sessão anônima isolada. Suas credenciais e cookies nunca são salvos pelo Sonary.
            </Text>
          </View>
        )}

        {showSessionKeptOfflineBanner && (
          <View style={styles.privacyBanner} testID="external-import-offline-banner">
            <WifiOff color="#AAAAAA" size={14} />
            <Text style={styles.privacyBannerText}>
              {isOffline
                ? 'Sem conexão. Sua sessão continua aberta; siga quando a internet voltar.'
                : 'Reconectando à fonte de músicas. Sua sessão continua aberta.'}
            </Text>
          </View>
        )}

        {/* Guarda de offline / sem provedor (não bloqueia visualização de job em andamento ou resumo) */}
        {showUnavailableGuard ? (
          <View style={styles.emptyStateBox} testID="external-import-unavailable">
            <WifiOff color="#AAAAAA" size={40} />
            <Text style={styles.emptyStateTitle}>
              {isOffline
                ? 'Sem conexão com a internet'
                : !hasMediaProvider
                  ? 'Nenhuma fonte de músicas ativa'
                  : 'Nenhum serviço de importação disponível'}
            </Text>
            <Text style={styles.emptyStateDesc}>
              {isOffline
                ? 'Conecte-se à internet para importar playlists de um serviço externo.'
                : !hasMediaProvider
                  ? 'Ative uma fonte de músicas antes de importar playlists externas.'
                  : 'A extensão instalada não declarou serviços de importação autorizados.'}
            </Text>
            <TouchableOpacity
              style={styles.primaryBtn}
              onPress={onClose}
              accessibilityRole="button"
              accessibilityLabel="Fechar"
            >
              <Text style={styles.primaryBtnText}>Entendi</Text>
            </TouchableOpacity>
          </View>
        ) : (
          <>
            {/* WebView mantida sempre em dimensões reais (nunca 0x0): visível no login, atrás do backdrop opaco nas demais etapas */}
            {shouldKeepWebViewMounted && selectedSource && (
              <View
                style={
                  isWebViewInteractive
                    ? styles.webViewInteractiveStage
                    : styles.webViewBackgroundStage
                }
                pointerEvents={isWebViewInteractive ? 'auto' : 'none'}
                testID="external-import-webview-wrap"
              >
                <WebView
                  // Nova geração = novo renderer depois de uma queda
                  key={`import-webview-${webViewGeneration}`}
                  ref={webViewRef}
                  source={{ uri: selectedSource.loginUrl }}
                  userAgent={selectedSource.userAgent}
                  // No Android, incognito apaga todos os cookies do processo: só a primeira montagem usa
                  incognito={Platform.OS !== 'android' || webViewGeneration === 0}
                  saveFormDataDisabled={true}
                  onRenderProcessGone={handleWebViewProcessGone}
                  onContentProcessDidTerminate={handleWebViewProcessGone}
                  javaScriptEnabled={true}
                  domStorageEnabled={true}
                  allowFileAccess={false}
                  allowFileAccessFromFileURLs={false}
                  allowUniversalAccessFromFileURLs={false}
                  setSupportMultipleWindows={false}
                  sharedCookiesEnabled={false}
                  cacheEnabled={false}
                  injectedJavaScriptBeforeContentLoaded={guardedInjectScript}
                  onShouldStartLoadWithRequest={(req) => {
                    const allowed = isImportUrlAllowed(req.url, importAuthHosts);
                    if (!allowed) {
                      setErrorMessage(
                        'Navegação bloqueada: endereço fora dos domínios autorizados pela fonte.'
                      );
                    }
                    return allowed;
                  }}
                  onNavigationStateChange={(navState) => {
                    if (navState?.url && isImportUrlAllowed(navState.url, importAuthHosts)) {
                      const prevUrl = currentUrlRef.current;
                      const wasReady = selectedSource.readyUrlPrefixes.some((p) =>
                        prevUrl.startsWith(p)
                      );
                      const nowReady = selectedSource.readyUrlPrefixes.some((p) =>
                        navState.url.startsWith(p)
                      );
                      if (!wasReady && nowReady) {
                        setNeedsManualAuth(false);
                      }
                      setCurrentUrl(navState.url);
                    }
                  }}
                  onLoadEnd={(syntheticEvent) => {
                    webViewLoadedRef.current = true;
                    const loadedUrl =
                      syntheticEvent?.nativeEvent?.url ||
                      currentUrlRef.current ||
                      selectedSource.loginUrl;
                    if (
                      scriptCode &&
                      isImportUrlAllowed(loadedUrl, importAuthHosts)
                    ) {
                      webViewRef.current?.injectJavaScript(
                        buildGuardedInjectScript(selectedSource.id, scriptCode)
                      );
                    }
                  }}
                  onMessage={handleWebViewMessage}
                  onError={() => {
                    if (step === 'login_webview') {
                      setErrorMessage('Falha ao carregar a página de autenticação.');
                    }
                  }}
                  style={styles.webView}
                  testID="external-import-webview"
                />
              </View>
            )}

            {/* Banner de erro flutuante sobre a tela interativa de login */}
            {isWebViewInteractive && errorMessage && (
              <View style={styles.loginFloatingErrorWrap}>
                <View style={styles.errorBanner} testID="external-import-error-banner">
                  <View style={styles.errorBannerTopRow}>
                    <AlertTriangle color={theme.colors.danger} size={16} />
                    <Text style={styles.errorBannerText}>{errorMessage}</Text>
                  </View>
                </View>
              </View>
            )}

            {/* Superfície nativa transparente sobre o backdrop + gradiente único */}
            {!isWebViewInteractive && (
              <View style={styles.foregroundSurface} testID="external-import-foreground-surface">

                {/* PASSO 1: Seleção de serviço */}
                {step === 'source_select' && (
                  <ScrollView
                    style={styles.scroll}
                    contentContainerStyle={styles.scrollContent}
                    testID="external-import-source-select"
                  >
                    {errorMessage && (
                      <View style={styles.errorBanner} testID="external-import-error-banner">
                        <View style={styles.errorBannerTopRow}>
                          <AlertTriangle color={theme.colors.danger} size={16} />
                          <Text style={styles.errorBannerText}>{errorMessage}</Text>
                        </View>
                      </View>
                    )}
                    {renderSavedReadNotice(false)}
                    {validSources.map((src) => (
                      <TouchableOpacity
                        key={src.id}
                        style={styles.sourceRow}
                        onPress={() => startSourceLogin(src)}
                        activeOpacity={0.7}
                        accessibilityRole="button"
                        accessibilityLabel={`Importar de ${src.name}`}
                        testID={`external-import-source-${src.id}`}
                      >
                        <View style={styles.sourceIconWrap}>
                          <ImportSourceIcon iconBase64={src.iconBase64} size={24} />
                        </View>
                        <View style={styles.sourceInfo}>
                          <Text style={styles.sourceName}>{src.name}</Text>
                          {src.description ? (
                            <Text style={styles.sourceDesc} numberOfLines={2}>
                              {src.description}
                            </Text>
                          ) : null}
                        </View>
                        <ChevronRight color="#717171" size={18} />
                      </TouchableOpacity>
                    ))}
                  </ScrollView>
                )}

                {/* PASSO 2b: Overlay de transição pós-login (evita expor Web Player desktop / cookies) */}
                {step === 'login_webview' && isPostLoginOverlay && (
                  <View
                    style={styles.connectingOverlay}
                    testID="external-import-connecting-overlay"
                  >
                    <View
                      style={[
                        styles.connectingEmblem,
                        errorMessage ? styles.connectingEmblemError : undefined,
                      ]}
                    >
                      {errorMessage ? (
                        <AlertTriangle color={theme.colors.danger} size={28} />
                      ) : (
                        <ActivityIndicator size="large" color={theme.colors.brandPrimary} />
                      )}
                    </View>

                    <Text style={styles.connectingTitle}>
                      {errorMessage
                        ? 'Não foi possível carregar'
                        : isLoadingScript
                          ? 'Preparando ambiente seguro...'
                          : `Conectado a ${selectedSource?.name || 'serviço'}`}
                    </Text>

                    {errorMessage ? (
                      <View
                        style={[styles.errorBanner, styles.connectingErrorBanner]}
                        testID="external-import-error-banner"
                      >
                        <View style={styles.errorBannerTopRow}>
                          <AlertTriangle color={theme.colors.danger} size={16} />
                          <Text style={styles.errorBannerText}>{errorMessage}</Text>
                        </View>
                        {isSessionReady && !isFetchingPlaylists && !isLoadingScript && (
                          <TouchableOpacity
                            style={[
                              styles.retryPlaylistsBtn,
                              (cooldownSec > 0 || isConnectionUnavailable) && styles.btnDisabled,
                            ]}
                            onPress={handleRetryPlaylists}
                            disabled={cooldownSec > 0 || isConnectionUnavailable}
                            accessibilityState={{ disabled: cooldownSec > 0 || isConnectionUnavailable }}
                            activeOpacity={0.75}
                            accessibilityRole="button"
                            accessibilityLabel="Tentar carregar playlists novamente"
                            testID="external-import-retry-playlists-btn"
                          >
                            <Text style={styles.retryPlaylistsBtnText}>
                              {cooldownSec > 0
                                ? `Tentar novamente em ${formatCooldown(cooldownSec)}`
                                : 'Tentar novamente'}
                            </Text>
                          </TouchableOpacity>
                        )}
                      </View>
                    ) : (
                      <View testID="external-import-login-status">
                        <Text style={styles.connectingSubtitle}>
                          {isLoadingScript
                            ? 'Verificando segurança da extensão...'
                            : authNotice || 'Carregando suas playlists...'}
                        </Text>
                      </View>
                    )}

                    <View style={styles.connectingPrivacyPill}>
                      <ShieldCheck color="#4ADE80" size={14} />
                      <Text style={styles.connectingPrivacyText}>
                        Sessão anônima • Credenciais nunca são salvas
                      </Text>
                    </View>
                  </View>
                )}

                {/* PASSO 3: Seleção de playlists (visual nativo Sonary / LibrarySection) */}
                {step === 'playlist_select' && (
                  <View style={styles.stepFill} testID="external-import-playlist-select">
                    {errorMessage && (
                      <View style={styles.errorBanner} testID="external-import-error-banner">
                        <View style={styles.errorBannerTopRow}>
                          <AlertTriangle color={theme.colors.danger} size={16} />
                          <Text style={styles.errorBannerText}>{errorMessage}</Text>
                        </View>
                      </View>
                    )}
                    {!isCopyingDiagnostic && renderSavedReadNotice(true)}

                    {playlists.length > 0 && (
                      <View style={styles.selectToolbar}>
                        <Text style={styles.selectCountText}>
                          {selectedPlaylistIds.size > 0
                            ? `${selectedPlaylistIds.size} ${
                                selectedPlaylistIds.size === 1 ? 'selecionada' : 'selecionadas'
                              }`
                            : 'Toque para selecionar'}
                        </Text>
                        <TouchableOpacity
                          style={styles.selectAllPill}
                          onPress={handleToggleAllPlaylists}
                          activeOpacity={0.75}
                          accessibilityRole="button"
                          accessibilityLabel={
                            selectedPlaylistIds.size === playlists.length
                              ? 'Limpar seleção'
                              : 'Selecionar todas'
                          }
                          testID="external-import-select-all-btn"
                        >
                          <Text style={styles.selectAllText}>
                            {selectedPlaylistIds.size === playlists.length
                              ? 'Limpar seleção'
                              : 'Selecionar todas'}
                          </Text>
                        </TouchableOpacity>
                      </View>
                    )}

                    <ScrollView
                      style={styles.scroll}
                      contentContainerStyle={styles.playlistScrollContent}
                      showsVerticalScrollIndicator={false}
                    >
                      {playlists.length === 0 ? (
                        <View style={styles.emptyListBox}>
                          <ListMusic color={theme.colors.textMuted} size={52} />
                          <Text style={styles.emptyStateTitle}>Nenhuma playlist encontrada</Text>
                          <Text style={styles.emptyStateDesc}>
                            Não encontramos playlists disponíveis nesta conta.
                          </Text>
                        </View>
                      ) : (
                        <>
                          {/* Hero Rubi para Músicas Curtidas (mesma identidade da LibrarySection) */}
                          {likedPlaylists.map((pl) => {
                            const isSelected = selectedPlaylistIds.has(pl.id);
                            return (
                              <View key={pl.id} style={styles.favoritesHeroWrapper}>
                                <LinearGradient
                                  colors={[...FAVORITES_SURFACE_COLORS]}
                                  start={{ x: 0, y: 0 }}
                                  end={{ x: 1, y: 1 }}
                                  style={[
                                    styles.favoritesHeroCard,
                                    isSelected && styles.favoritesHeroCardSelected,
                                  ]}
                                >
                                  <TouchableOpacity
                                    style={styles.favoritesHeroTouch}
                                    onPress={() => handleTogglePlaylist(pl.id)}
                                    activeOpacity={0.8}
                                    accessibilityRole="checkbox"
                                    accessibilityState={{ checked: isSelected }}
                                    accessibilityLabel={`Selecionar ${pl.name}`}
                                    testID={`external-import-playlist-${pl.id}`}
                                  >
                                    <FavoritesRubyBadge
                                      iconSize={24}
                                      style={styles.favoritesHeroBadge}
                                    />
                                    <View style={styles.playlistInfo}>
                                      <Text style={styles.favoritesHeroTitle} numberOfLines={1}>
                                        {pl.name}
                                      </Text>
                                      <Text style={styles.favoritesHeroMeta} numberOfLines={1}>
                                        {formatPlaylistMeta(pl)}
                                      </Text>
                                    </View>
                                    <View
                                      style={[
                                        styles.radioCircle,
                                        isSelected && styles.radioCircleSelected,
                                      ]}
                                    >
                                      {isSelected && (
                                        <Check color="#030303" size={14} strokeWidth={3} />
                                      )}
                                    </View>
                                  </TouchableOpacity>

                                  {isSelected && (
                                    <View
                                      style={styles.likedModeRow}
                                      testID="external-import-liked-mode"
                                    >
                                      <TouchableOpacity
                                        style={[
                                          styles.likedModePill,
                                          likedSongsMode === 'favorites' &&
                                            styles.likedModePillActive,
                                        ]}
                                        onPress={() => setLikedSongsMode('favorites')}
                                        accessibilityRole="button"
                                        accessibilityLabel="Adicionar às Músicas Curtidas"
                                        testID="external-import-liked-favorites-btn"
                                      >
                                        <Text
                                          style={[
                                            styles.likedModePillText,
                                            likedSongsMode === 'favorites' &&
                                              styles.likedModePillTextActive,
                                          ]}
                                        >
                                          Músicas Curtidas
                                        </Text>
                                      </TouchableOpacity>
                                      <TouchableOpacity
                                        style={[
                                          styles.likedModePill,
                                          likedSongsMode === 'new_playlist' &&
                                            styles.likedModePillActive,
                                        ]}
                                        onPress={() => setLikedSongsMode('new_playlist')}
                                        accessibilityRole="button"
                                        accessibilityLabel="Criar playlist separada"
                                        testID="external-import-liked-new-btn"
                                      >
                                        <Text
                                          style={[
                                            styles.likedModePillText,
                                            likedSongsMode === 'new_playlist' &&
                                              styles.likedModePillTextActive,
                                          ]}
                                        >
                                          Nova playlist
                                        </Text>
                                      </TouchableOpacity>
                                    </View>
                                  )}
                                </LinearGradient>
                              </View>
                            );
                          })}

                          {/* Cabeçalho de seção editorial + linhas abertas com capas reais */}
                          {regularPlaylists.length > 0 && (
                            <Text style={styles.userPlaylistsHeader}>SUAS PLAYLISTS</Text>
                          )}

                          {regularPlaylists.map((pl) => {
                            const isSelected = selectedPlaylistIds.has(pl.id);
                            return (
                              <TouchableOpacity
                                key={pl.id}
                                style={[
                                  styles.playlistRow,
                                  isSelected && styles.playlistRowSelected,
                                ]}
                                onPress={() => handleTogglePlaylist(pl.id)}
                                activeOpacity={0.7}
                                accessibilityRole="checkbox"
                                accessibilityState={{ checked: isSelected }}
                                accessibilityLabel={`Selecionar ${pl.name}`}
                                testID={`external-import-playlist-${pl.id}`}
                              >
                                {pl.coverUrl ? (
                                  <Image
                                    source={{ uri: pl.coverUrl }}
                                    style={styles.playlistCoverImg}
                                  />
                                ) : (
                                  <View style={styles.playlistCoverFallback}>
                                    <ListMusic color={theme.colors.textMuted} size={22} />
                                  </View>
                                )}

                                <View style={styles.playlistInfo}>
                                  <Text style={styles.playlistName} numberOfLines={1}>
                                    {pl.name}
                                  </Text>
                                  <Text style={styles.playlistMeta} numberOfLines={1}>
                                    {formatPlaylistMeta(pl)}
                                  </Text>
                                </View>

                                <View
                                  style={[
                                    styles.radioCircle,
                                    isSelected && styles.radioCircleSelected,
                                  ]}
                                >
                                  {isSelected && (
                                    <Check color="#030303" size={14} strokeWidth={3} />
                                  )}
                                </View>
                              </TouchableOpacity>
                            );
                          })}
                        </>
                      )}
                    </ScrollView>

                    <View style={styles.footerBar}>
                      {isDevMode && (
                        <View style={styles.diagnosticBox}>
                          <TouchableOpacity
                            style={[
                              styles.secondaryBtn,
                              (selectedPlaylistIds.size === 0 ||
                                cooldownSec > 0 ||
                                isConnectionUnavailable ||
                                isWebViewDead ||
                                isCopyingDiagnostic) &&
                                styles.btnDisabled,
                            ]}
                            onPress={() => void handleCopyDiagnostic()}
                            disabled={
                              selectedPlaylistIds.size === 0 ||
                              cooldownSec > 0 ||
                              isConnectionUnavailable ||
                              isWebViewDead ||
                              isCopyingDiagnostic
                            }
                            activeOpacity={0.8}
                            accessibilityRole="button"
                            accessibilityLabel="Copiar JSON das playlists selecionadas"
                            testID="external-import-copy-json-btn"
                          >
                            <Text style={styles.secondaryBtnText}>
                              {isCopyingDiagnostic
                                ? `Lendo músicas (${readingLoaded})`
                                : 'Copiar JSON (dev)'}
                            </Text>
                          </TouchableOpacity>
                          {diagnosticStatus && (
                            <Text
                              style={styles.diagnosticStatus}
                              accessibilityLiveRegion="polite"
                              testID="external-import-copy-json-status"
                            >
                              {diagnosticStatus}
                            </Text>
                          )}
                        </View>
                      )}
                      <TouchableOpacity
                        style={[
                          styles.primaryBtn,
                          (isCopyingDiagnostic ||
                            selectedPlaylistIds.size === 0 ||
                            cooldownSec > 0 ||
                            isConnectionUnavailable ||
                            isWebViewDead) &&
                            styles.btnDisabled,
                        ]}
                        onPress={() => void handleStartImport()}
                        disabled={
                          isCopyingDiagnostic ||
                          selectedPlaylistIds.size === 0 ||
                          cooldownSec > 0 ||
                          isConnectionUnavailable ||
                          isWebViewDead
                        }
                        activeOpacity={0.8}
                        accessibilityRole="button"
                        accessibilityLabel="Importar selecionadas"
                        testID="external-import-start-btn"
                      >
                        <Text style={styles.primaryBtnText}>
                          {cooldownSec > 0
                            ? `Aguarde ${formatCooldown(cooldownSec)} para importar`
                            : selectedPlaylistIds.size > 0
                              ? `Importar selecionadas (${selectedPlaylistIds.size})`
                              : 'Selecione ao menos uma playlist'}
                        </Text>
                      </TouchableOpacity>
                    </View>
                  </View>
                )}

                {/* PASSO 4: Progresso em 2 fases */}
                {step === 'syncing' && (
                  <View style={styles.syncingContainer} testID="external-import-syncing">
                    {displayPlaylistIsLiked ? (
                      <FavoritesRubyBadge iconSize={34} style={styles.syncArtworkBox} />
                    ) : displayPlaylistCoverUrl ? (
                      <Image
                        source={{ uri: displayPlaylistCoverUrl }}
                        style={styles.syncArtworkBox}
                      />
                    ) : (
                      <View style={styles.syncArtworkFallback}>
                        <ListMusic color={theme.colors.textMuted} size={34} />
                      </View>
                    )}

                    {displayPlaylistTotal > 1 && (
                      <Text style={styles.syncCounterEyebrow}>
                        {`PLAYLIST ${displayPlaylistIndex} DE ${displayPlaylistTotal}`}
                      </Text>
                    )}

                    <Text style={styles.syncPlaylistLabel} numberOfLines={1}>
                      {displayPlaylistName}
                    </Text>

                    <View style={styles.syncStatusRow}>
                      {isGlobalPausedOffline ? (
                        <WifiOff color={theme.colors.warning} size={16} />
                      ) : (
                        <ActivityIndicator size="small" color={theme.colors.brandPrimary} />
                      )}
                      <Text style={styles.syncPhaseTitle} testID="external-import-sync-phase">
                        {isPhase1Reading
                          ? readingTotal
                            ? `${readingVerb} playlist ${displayPlaylistIndex} de ${displayPlaylistTotal}... (${readingLoaded}/${readingTotal})`
                            : readingLoaded > 0
                              ? `${readingVerb} playlist ${displayPlaylistIndex} de ${displayPlaylistTotal}... (${readingLoaded})`
                              : displayPlaylistTotal > 1
                                ? `${readingVerb} playlist ${displayPlaylistIndex} de ${displayPlaylistTotal}...`
                                : readingResumed
                                  ? 'Retomando a leitura...'
                                  : 'Lendo faixas...'
                          : isGlobalPausedOffline
                            ? activeJob?.pauseReason === 'provider_unresponsive'
                              ? `Pausada (${displayMatchingDone} de ${displayMatchingTotal}) • A fonte de músicas não respondeu`
                              : `Pausada (${displayMatchingDone} de ${displayMatchingTotal}) • Retoma ao reconectar`
                            : activeRetryState?.kind === 'waiting_provider'
                              ? `Aguardando a fonte de músicas responder (${displayMatchingDone} de ${displayMatchingTotal})...`
                              : activeRetryState?.kind === 'retrying'
                                ? `Tentando de novo ${activeRetryState.pendingCount} ${
                                    activeRetryState.pendingCount === 1 ? 'música' : 'músicas'
                                  } (${displayMatchingDone} de ${displayMatchingTotal})...`
                                : `Sincronizando ${displayMatchingDone} de ${displayMatchingTotal}...`}
                      </Text>
                    </View>

                    <View style={styles.progressTrack}>
                      <View
                        style={[
                          styles.progressFill,
                          { width: `${Math.round(progressRatio * 100)}%` },
                        ]}
                      />
                    </View>

                    {isPhase2Matching && displayCurrentTrackTitle ? (
                      <Text style={styles.currentTrackText} numberOfLines={1}>
                        {displayCurrentTrackTitle}
                      </Text>
                    ) : null}

                    {isPhase2Matching ? (
                      <View style={styles.syncBackgroundActions}>
                        <Text style={styles.syncBackgroundHint} testID="external-import-bg-hint">
                          {activeRetryState?.kind === 'waiting_provider'
                            ? 'A fonte de músicas parou de responder por enquanto. Isso pode acontecer em playlists grandes. A importação continua sozinha em alguns instantes.'
                            : 'Playlists grandes podem levar alguns minutos. Você pode minimizar ou sair do app — a sincronização continua em segundo plano.'}
                        </Text>
                        <TouchableOpacity
                          style={styles.minimizeSyncBtn}
                          onPress={onClose}
                          activeOpacity={0.8}
                          accessibilityRole="button"
                          accessibilityLabel="Continuar em segundo plano"
                          testID="external-import-minimize-btn"
                        >
                          <Text style={styles.minimizeSyncBtnText}>
                            Continuar em segundo plano
                          </Text>
                        </TouchableOpacity>
                        <TouchableOpacity
                          style={styles.cancelSyncBtn}
                          onPress={handleAskCancelSync}
                          activeOpacity={0.75}
                          accessibilityRole="button"
                          accessibilityLabel="Cancelar importação"
                          testID="external-import-cancel-btn"
                        >
                          <Text style={styles.cancelSyncBtnText}>Cancelar importação</Text>
                        </TouchableOpacity>
                      </View>
                    ) : (
                      <TouchableOpacity
                        style={styles.cancelSyncBtn}
                        onPress={handleAskCancelSync}
                        activeOpacity={0.75}
                        accessibilityRole="button"
                        accessibilityLabel="Cancelar importação"
                        testID="external-import-cancel-btn"
                      >
                        <Text style={styles.cancelSyncBtnText}>Cancelar</Text>
                      </TouchableOpacity>
                    )}
                  </View>
                )}

                {/* PASSO 5: Resumo e Revisão Final */}
                {step === 'summary_review' && effectiveSummary && (
                  <View
                    style={[styles.stepFill, keyboardHeight > 0 && { paddingBottom: keyboardHeight }]}
                    testID="external-import-summary"
                  >
                    <ScrollView
                      keyboardShouldPersistTaps="handled"
                      ref={summaryScrollRef}
                      style={styles.scroll}
                      contentContainerStyle={styles.scrollContent}
                      showsVerticalScrollIndicator={false}
                    >
                      <View
                        style={[
                          styles.summaryCard,
                          isSummaryTotalFailure && styles.summaryCardError,
                        ]}
                      >
                        <View style={styles.summaryIconRow}>
                          {isSummaryTotalFailure ? (
                            <AlertTriangle color={theme.colors.danger} size={24} />
                          ) : effectiveSummary.wasCancelled || notFoundCount > 0 ? (
                            <AlertTriangle color={theme.colors.warning} size={24} />
                          ) : (
                            <CheckCircle2 color="#4ADE80" size={24} />
                          )}
                          <Text style={styles.summaryTitle}>
                            {isSummaryTotalFailure
                              ? 'Não foi possível importar'
                              : effectiveSummary.wasCancelled
                                ? 'Importação cancelada'
                                : notFoundCount > 0
                                  ? 'Concluída, mas faltaram músicas'
                                  : 'Importação concluída'}
                          </Text>
                        </View>
                        <Text style={styles.summaryStats}>
                          {`${effectiveSummary.playlistsImported} ${
                            effectiveSummary.playlistsImported === 1 ? 'playlist' : 'playlists'
                          } • ${effectiveSummary.tracksImported} ${
                            effectiveSummary.tracksImported === 1
                              ? 'música importada'
                              : 'músicas importadas'
                          }`}
                        </Text>
                        {notFoundCount > 0 && (
                          <View
                            style={styles.summaryMissingBox}
                            testID="external-import-missing-notice"
                          >
                            <Text style={styles.summaryMissingText}>
                              {notFoundCount === 1
                                ? '1 música não foi encontrada e ficou de fora.'
                                : `${notFoundCount} músicas não foram encontradas e ficaram de fora.`}
                            </Text>
                            <TouchableOpacity
                              style={styles.summaryMissingBtn}
                              onPress={handleShowNotFound}
                              activeOpacity={0.75}
                              accessibilityRole="button"
                              accessibilityLabel="Ver músicas não encontradas"
                              testID="external-import-show-not-found-btn"
                            >
                              <Text style={styles.summaryMissingBtnText}>
                                {notFoundCount === 1 ? 'Ver qual' : 'Ver quais'}
                              </Text>
                            </TouchableOpacity>
                          </View>
                        )}
                        {toConfirmCount > 0 && (
                          <Text style={styles.summaryStats}>
                            {toConfirmCount === 1
                              ? '1 música espera a sua confirmação.'
                              : `${toConfirmCount} músicas esperam a sua confirmação.`}
                          </Text>
                        )}
                        {effectiveSummary.wasCancelled && (
                          <Text style={styles.summaryCancelNote}>
                            {effectiveSummary.tracksImported > 0
                              ? 'As músicas já importadas antes do cancelamento foram salvas.'
                              : 'Nenhuma música chegou a ser importada antes do cancelamento.'}
                          </Text>
                        )}
                        {effectiveSummary.warnings.map((warn, idx) => (
                          <Text key={`w_${idx}`} style={styles.summaryWarnText}>
                            {warn}
                          </Text>
                        ))}
                      </View>

                      {effectiveSummary.lowConfidenceItems.length > 0 && (
                        <View style={styles.reviewSection} testID="external-import-low-confidence">
                          <Text style={styles.reviewSectionEyebrow}>
                            {`CONFIRMAR MÚSICAS (${effectiveSummary.lowConfidenceItems.length})`}
                          </Text>
                          <View style={styles.reviewHelpBox}>
                            <Text style={styles.reviewHelpText}>
                              Algumas músicas tinham versões ou nomes parecidos e não foram
                              adicionadas automaticamente para evitar erros na sua playlist.
                            </Text>
                            <Text style={styles.reviewHelpText}>
                              Confira a música original no topo de cada bloco e toque em{' '}
                              <Text style={styles.reviewHelpBold}>+ Adicionar</Text> na opção
                              certa. Se preferir pular, é só tocar em{' '}
                              <Text style={styles.reviewHelpBold}>Concluir</Text>.
                            </Text>
                          </View>
                          {effectiveSummary.lowConfidenceItems.map((item, idx) => (
                            <View key={item.key} style={styles.reviewItemCard}>
                              <Text style={styles.reviewOrigLabel} numberOfLines={1}>
                                {`MÚSICA ORIGINAL • ${item.targetPlaylistName}`}
                              </Text>
                              <Text style={styles.reviewOrigTitle} numberOfLines={1}>
                                {item.source.title}
                              </Text>
                              <Text style={styles.reviewOrigMeta} numberOfLines={1}>
                                {item.source.artist || 'Artista desconhecido'}
                                {item.source.durationSec
                                  ? ` • ${formatDurationSeconds(item.source.durationSec)}`
                                  : ''}
                              </Text>
                              <View style={styles.alternativesList}>
                                {item.alternatives.map((alt) =>
                                  renderTrackOption(
                                    item,
                                    alt,
                                    `external-import-alt-${idx}-${alt.id}`
                                  )
                                )}
                              </View>
                            </View>
                          ))}
                        </View>
                      )}

                      {effectiveSummary.notFoundItems.length > 0 && (
                        <View
                          style={styles.reviewSection}
                          testID="external-import-not-found"
                          onLayout={(event) => {
                            notFoundOffsetRef.current = event.nativeEvent.layout.y;
                          }}
                        >
                          <Text style={styles.reviewSectionEyebrow}>
                            {notFoundCount > 0
                              ? `NÃO ENCONTRADAS (${notFoundCount})`
                              : 'ADICIONADAS POR VOCÊ'}
                          </Text>
                          {notFoundCount > 0 && (
                            <Text style={styles.reviewSectionSubtitle}>
                              Não encontramos estas músicas nem versões parecidas, por isso elas
                              não entraram na playlist. Toque em Buscar para escolher cada uma. A
                              lista some ao tocar em Concluir; para continuar depois, feche no X e
                              reabra pela Biblioteca.
                            </Text>
                          )}
                          {effectiveSummary.notFoundItems.map((item, idx) => {
                            const isSearchOpen = openSearchKey === item.key;
                            return (
                              <View key={item.key} style={styles.notFoundRow}>
                                <View style={styles.notFoundHeader}>
                                  <View style={styles.altInfo}>
                                    <Text style={styles.notFoundTitle} numberOfLines={1}>
                                      {item.source.title}
                                    </Text>
                                    <Text style={styles.notFoundArtist} numberOfLines={1}>
                                      {[
                                        item.source.artist || 'Artista desconhecido',
                                        item.targetPlaylistName,
                                      ]
                                        .filter(Boolean)
                                        .join(' • ')}
                                    </Text>
                                    {item.searchFailed && !item.resolvedTrackId ? (
                                      <Text
                                        style={styles.searchFailedHint}
                                        numberOfLines={2}
                                        testID={`external-import-search-failed-${idx}`}
                                      >
                                        A busca falhou por instabilidade. Toque em Buscar para tentar de
                                        novo.
                                      </Text>
                                    ) : null}
                                  </View>
                                  {item.resolvedTrackId ? (
                                    <View style={styles.notFoundAdded}>
                                      <Check color="#4ADE80" size={14} />
                                      <Text style={styles.altAddedText}>Adicionada</Text>
                                    </View>
                                  ) : (
                                    <TouchableOpacity
                                      style={styles.notFoundSearchBtn}
                                      onPress={() => setOpenSearchKey(isSearchOpen ? null : item.key)}
                                      disabled={Boolean(addingAltKey)}
                                      activeOpacity={0.75}
                                      accessibilityRole="button"
                                      accessibilityLabel={
                                        isSearchOpen
                                          ? `Fechar busca de ${item.source.title}`
                                          : `Buscar ${item.source.title}`
                                      }
                                      accessibilityState={{ expanded: isSearchOpen }}
                                      testID={`external-import-search-${idx}`}
                                    >
                                      {isSearchOpen ? (
                                        <X color="#FFFFFF" size={14} />
                                      ) : (
                                        <Search color="#FFFFFF" size={14} />
                                      )}
                                      <Text style={styles.altAddText}>
                                        {isSearchOpen ? 'Fechar' : 'Buscar'}
                                      </Text>
                                    </TouchableOpacity>
                                  )}
                                </View>
                                {isSearchOpen && !item.resolvedTrackId && (
                                  <ManualTrackSearch
                                    initialQuery={`${item.source.title} ${item.source.artist}`.trim()}
                                    canSearch={hasMediaProvider && !isOffline}
                                    renderResult={(track) =>
                                      renderTrackOption(
                                        item,
                                        track,
                                        `external-import-found-${idx}-${track.id}`
                                      )
                                    }
                                  />
                                )}
                              </View>
                            );
                          })}
                        </View>
                      )}
                    </ScrollView>

                    <View style={styles.footerBar}>
                      {keepWebViewForRetry ? (
                        <View style={styles.footerActionsRow}>
                          <TouchableOpacity
                            style={styles.secondaryBtn}
                            onPress={handleFinishSummary}
                            activeOpacity={0.75}
                            accessibilityRole="button"
                            accessibilityLabel="Fechar importação"
                            testID="external-import-finish-btn"
                          >
                            <Text style={styles.secondaryBtnText}>Fechar</Text>
                          </TouchableOpacity>
                          <TouchableOpacity
                            style={styles.primaryBtnFlex}
                            onPress={handleBackToPlaylists}
                            activeOpacity={0.8}
                            accessibilityRole="button"
                            accessibilityLabel="Voltar às playlists"
                            testID="external-import-back-to-playlists-btn"
                          >
                            <Text style={styles.primaryBtnText}>Voltar às playlists</Text>
                          </TouchableOpacity>
                        </View>
                      ) : (
                        <TouchableOpacity
                          style={styles.primaryBtn}
                          onPress={handleFinishSummary}
                          activeOpacity={0.8}
                          accessibilityRole="button"
                          accessibilityLabel="Concluir importação"
                          testID="external-import-finish-btn"
                        >
                          <Text style={styles.primaryBtnText}>Concluir</Text>
                        </TouchableOpacity>
                      )}
                    </View>
                  </View>
                )}
              </View>
            )}
          </>
        )}

        {isConfirmingCancel && step === 'syncing' && (
          <View
            style={styles.cancelConfirmOverlay}
            accessibilityViewIsModal
            testID="external-import-cancel-confirm"
          >
            <View style={styles.cancelConfirmCard}>
              <Text style={styles.cancelConfirmTitle}>Cancelar a importação?</Text>
              <Text style={styles.cancelConfirmText}>
                A sincronização pode demorar alguns minutos, principalmente em playlists grandes, e
                isso é normal.
              </Text>
              <Text style={styles.cancelConfirmText}>
                {isPhase2Matching
                  ? 'Se cancelar, as músicas que faltam não serão importadas. As que já entraram continuam na sua playlist.'
                  : 'Se cancelar agora, o que falta ler das playlists não será importado.'}
              </Text>
              <TouchableOpacity
                style={styles.primaryBtn}
                onPress={() => setIsConfirmingCancel(false)}
                activeOpacity={0.8}
                accessibilityRole="button"
                accessibilityLabel="Continuar importando"
                testID="external-import-cancel-dismiss-btn"
              >
                <Text style={styles.primaryBtnText}>Continuar importando</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={styles.secondaryBtn}
                onPress={handleCancelSync}
                activeOpacity={0.75}
                accessibilityRole="button"
                accessibilityLabel="Confirmar cancelamento da importação"
                testID="external-import-cancel-confirm-btn"
              >
                <Text style={styles.secondaryBtnText}>Cancelar importação</Text>
              </TouchableOpacity>
            </View>
          </View>
        )}
      </View>
    </Modal>
  );
};

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: theme.colors.background,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 18,
    paddingTop: 48,
    paddingBottom: 12,
    backgroundColor: 'transparent',
    zIndex: 20,
  },
  headerLoginBorder: {
    backgroundColor: '#0A0A0C',
    borderBottomWidth: 1,
    borderBottomColor: 'rgba(255, 255, 255, 0.06)',
  },
  headerTitleArea: {
    flex: 1,
    marginRight: 12,
  },
  headerTitle: {
    color: theme.colors.textPrimary,
    fontSize: 22,
    fontWeight: '700',
    letterSpacing: -0.3,
  },
  headerSubtitle: {
    color: theme.colors.textSecondary,
    fontSize: 13,
    marginTop: 2,
  },
  domainRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    marginTop: 3,
  },
  domainText: {
    color: theme.colors.textSecondary,
    fontSize: 12.5,
  },
  closeBtn: {
    minWidth: 44,
    minHeight: 44,
    borderRadius: 22,
    backgroundColor: 'rgba(255, 255, 255, 0.06)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  privacyBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 18,
    paddingVertical: 8,
    backgroundColor: '#0F0F12',
    borderBottomWidth: 1,
    borderBottomColor: 'rgba(255, 255, 255, 0.06)',
    zIndex: 20,
  },
  privacyBannerText: {
    flex: 1,
    color: theme.colors.textSecondary,
    fontSize: 11.5,
    lineHeight: 15,
  },
  opaqueSonaryBackdrop: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: theme.colors.background,
    zIndex: 5,
    elevation: 5,
  },
  webView: {
    flex: 1,
    backgroundColor: theme.colors.background,
  },
  webViewInteractiveStage: {
    flex: 1,
    zIndex: 10,
  },
  webViewBackgroundStage: {
    ...StyleSheet.absoluteFillObject,
    // Mantém opacidade mínima > 0 atrás do backdrop sólido para o Chromium Android não pausar IntersectionObserver/rAF da SPA
    opacity: 0.01,
    zIndex: 0,
    elevation: 0,
  },
  foregroundSurface: {
    flex: 1,
    backgroundColor: 'transparent',
    zIndex: 15,
    elevation: 15,
  },
  loginFloatingErrorWrap: {
    position: 'absolute',
    top: 136,
    left: 0,
    right: 0,
    zIndex: 25,
  },
  stepFill: {
    flex: 1,
  },
  scroll: {
    flex: 1,
  },
  scrollContent: {
    paddingHorizontal: 18,
    paddingTop: 10,
    paddingBottom: 28,
    gap: 14,
  },
  playlistScrollContent: {
    paddingHorizontal: 16,
    paddingTop: 4,
    paddingBottom: 28,
    gap: 4,
  },
  errorBanner: {
    marginHorizontal: 18,
    marginTop: 10,
    marginBottom: 8,
    padding: 13,
    borderRadius: 12,
    backgroundColor: 'rgba(255, 78, 69, 0.14)',
    borderWidth: 1,
    borderColor: 'rgba(255, 78, 69, 0.35)',
    gap: 10,
  },
  connectingErrorBanner: {
    alignSelf: 'stretch',
    marginHorizontal: 0,
  },
  savedReadBox: {
    marginHorizontal: 18,
    marginTop: 10,
    marginBottom: 8,
    padding: 13,
    borderRadius: 12,
    backgroundColor: 'rgba(255, 255, 255, 0.05)',
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.12)',
    gap: 8,
  },
  savedReadTitle: {
    color: '#FFFFFF',
    fontSize: 14,
    fontWeight: '700',
  },
  savedReadText: {
    color: theme.colors.textSecondary,
    fontSize: 13,
    lineHeight: 18,
  },
  savedReadActions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    marginTop: 2,
  },
  savedReadPrimaryBtn: {
    minHeight: 36,
    paddingHorizontal: 14,
    paddingVertical: 6,
    borderRadius: 9999,
    backgroundColor: theme.colors.brandPrimary,
    justifyContent: 'center',
    alignItems: 'center',
  },
  savedReadPrimaryText: {
    color: '#FFFFFF',
    fontSize: 12.5,
    fontWeight: '700',
  },
  errorBannerTopRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  errorBannerText: {
    flex: 1,
    color: '#FF9E99',
    fontSize: 13,
    lineHeight: 18,
  },
  retryPlaylistsBtn: {
    alignSelf: 'flex-start',
    minHeight: 44,
    paddingHorizontal: 18,
    borderRadius: 9999,
    backgroundColor: '#FFFFFF',
    alignItems: 'center',
    justifyContent: 'center',
  },
  retryPlaylistsBtnText: {
    color: '#030303',
    fontSize: 13.5,
    fontWeight: '700',
  },
  connectingOverlay: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 28,
    gap: 14,
  },
  connectingEmblem: {
    width: 72,
    height: 72,
    borderRadius: 36,
    backgroundColor: 'rgba(255, 0, 0, 0.1)',
    borderWidth: 1,
    borderColor: 'rgba(255, 0, 0, 0.22)',
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 4,
  },
  connectingEmblemError: {
    backgroundColor: 'rgba(255, 78, 69, 0.14)',
    borderColor: 'rgba(255, 78, 69, 0.32)',
  },
  connectingTitle: {
    color: '#FFFFFF',
    fontSize: 19,
    fontWeight: '700',
    textAlign: 'center',
  },
  connectingSubtitle: {
    color: theme.colors.textSecondary,
    fontSize: 14,
    textAlign: 'center',
  },
  connectingPrivacyPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    marginTop: 16,
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 9999,
    backgroundColor: 'rgba(255, 255, 255, 0.04)',
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.08)',
  },
  connectingPrivacyText: {
    color: theme.colors.textSecondary,
    fontSize: 11.5,
  },
  sourceRow: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: 60,
    paddingVertical: 10,
    gap: 14,
  },
  sourceIconWrap: {
    width: 44,
    height: 44,
    borderRadius: 12,
    backgroundColor: 'rgba(255, 255, 255, 0.07)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  sourceInfo: {
    flex: 1,
  },
  sourceName: {
    color: '#FFFFFF',
    fontSize: 16,
    fontWeight: '600',
  },
  sourceDesc: {
    color: theme.colors.textSecondary,
    fontSize: 13,
    marginTop: 2,
  },
  selectToolbar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingTop: 4,
    paddingBottom: 10,
  },
  selectCountText: {
    color: theme.colors.textSecondary,
    fontSize: 13,
  },
  selectAllPill: {
    minHeight: 36,
    paddingHorizontal: 14,
    paddingVertical: 6,
    borderRadius: 9999,
    backgroundColor: 'rgba(255, 255, 255, 0.06)',
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.14)',
    justifyContent: 'center',
    alignItems: 'center',
  },
  selectAllText: {
    color: '#FFFFFF',
    fontSize: 12.5,
    fontWeight: '600',
  },
  favoritesHeroWrapper: {
    borderRadius: 14,
    marginBottom: 6,
  },
  favoritesHeroCard: {
    borderRadius: 14,
    borderWidth: 1,
    borderColor: 'rgba(255, 78, 69, 0.28)',
    overflow: 'hidden',
  },
  favoritesHeroCardSelected: {
    borderColor: 'rgba(255, 78, 69, 0.65)',
  },
  favoritesHeroTouch: {
    flexDirection: 'row',
    alignItems: 'center',
    padding: 13,
    gap: 14,
    minHeight: 74,
  },
  favoritesHeroBadge: {
    width: 54,
    height: 54,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
  },
  favoritesHeroTitle: {
    color: '#FFFFFF',
    fontSize: 16.5,
    fontWeight: '700',
  },
  favoritesHeroMeta: {
    color: '#B3B3B3',
    fontSize: 13,
    marginTop: 2,
  },
  userPlaylistsHeader: {
    fontSize: 11,
    fontWeight: '700',
    letterSpacing: 0.9,
    color: '#717171',
    marginTop: 10,
    marginBottom: 4,
    paddingHorizontal: 4,
  },
  playlistRow: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: 68,
    paddingVertical: 8,
    paddingHorizontal: 6,
    borderRadius: 12,
    backgroundColor: 'transparent',
    gap: 14,
  },
  playlistRowSelected: {
    backgroundColor: 'rgba(255, 255, 255, 0.06)',
  },
  playlistCoverImg: {
    width: 54,
    height: 54,
    borderRadius: 10,
    backgroundColor: theme.colors.elevated,
  },
  playlistCoverFallback: {
    width: 54,
    height: 54,
    borderRadius: 10,
    backgroundColor: theme.colors.elevated,
    alignItems: 'center',
    justifyContent: 'center',
  },
  playlistInfo: {
    flex: 1,
  },
  playlistName: {
    color: theme.colors.textPrimary,
    fontSize: 15.5,
    fontWeight: '600',
  },
  playlistMeta: {
    color: theme.colors.textSecondary,
    fontSize: 13,
    marginTop: 2,
  },
  radioCircle: {
    width: 24,
    height: 24,
    borderRadius: 12,
    borderWidth: 1.5,
    borderColor: 'rgba(255, 255, 255, 0.3)',
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: 2,
  },
  radioCircleSelected: {
    backgroundColor: '#FFFFFF',
    borderColor: '#FFFFFF',
  },
  likedModeRow: {
    flexDirection: 'row',
    gap: 8,
    paddingHorizontal: 13,
    paddingBottom: 13,
  },
  likedModePill: {
    flex: 1,
    minHeight: 40,
    borderRadius: 9999,
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.16)',
    backgroundColor: 'rgba(255, 255, 255, 0.06)',
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 12,
  },
  likedModePillActive: {
    backgroundColor: '#FFFFFF',
    borderColor: '#FFFFFF',
  },
  likedModePillText: {
    color: '#D4D4D8',
    fontSize: 12.5,
    fontWeight: '600',
  },
  likedModePillTextActive: {
    color: '#030303',
  },
  footerBar: {
    paddingHorizontal: 18,
    paddingTop: 12,
    paddingBottom: 30,
    backgroundColor: 'rgba(10, 10, 12, 0.96)',
    borderTopWidth: 1,
    borderTopColor: 'rgba(255, 255, 255, 0.07)',
  },
  diagnosticBox: {
    gap: 8,
    marginBottom: 10,
  },
  diagnosticStatus: {
    color: theme.colors.textSecondary,
    fontSize: 12.5,
    lineHeight: 18,
    textAlign: 'center',
  },
  footerActionsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  primaryBtn: {
    minHeight: 48,
    borderRadius: 9999,
    backgroundColor: '#FFFFFF',
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 22,
  },
  primaryBtnFlex: {
    flex: 1,
    minHeight: 48,
    borderRadius: 9999,
    backgroundColor: '#FFFFFF',
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 18,
  },
  primaryBtnText: {
    color: '#030303',
    fontSize: 14.5,
    fontWeight: '700',
  },
  secondaryBtn: {
    minHeight: 48,
    paddingHorizontal: 20,
    borderRadius: 9999,
    backgroundColor: 'rgba(255, 255, 255, 0.08)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  secondaryBtnText: {
    color: '#FFFFFF',
    fontSize: 14,
    fontWeight: '600',
  },
  btnDisabled: {
    opacity: 0.35,
  },
  syncingContainer: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 28,
    gap: 12,
  },
  syncArtworkBox: {
    width: 88,
    height: 88,
    borderRadius: 16,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 6,
    backgroundColor: theme.colors.elevated,
  },
  syncArtworkFallback: {
    width: 88,
    height: 88,
    borderRadius: 16,
    backgroundColor: theme.colors.elevated,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 6,
  },
  syncCounterEyebrow: {
    color: '#717171',
    fontSize: 11,
    fontWeight: '700',
    letterSpacing: 1,
  },
  syncPlaylistLabel: {
    color: '#FFFFFF',
    fontSize: 20,
    fontWeight: '700',
    textAlign: 'center',
  },
  syncStatusRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  syncPhaseTitle: {
    color: theme.colors.textSecondary,
    fontSize: 14,
    textAlign: 'center',
  },
  progressTrack: {
    width: '100%',
    height: 5,
    borderRadius: 3,
    backgroundColor: 'rgba(255, 255, 255, 0.12)',
    overflow: 'hidden',
    marginTop: 4,
  },
  progressFill: {
    height: '100%',
    backgroundColor: theme.colors.brandPrimary,
    borderRadius: 3,
  },
  currentTrackText: {
    color: theme.colors.textSecondary,
    fontSize: 12.5,
    textAlign: 'center',
  },
  syncBackgroundActions: {
    width: '100%',
    alignItems: 'center',
    gap: 10,
    marginTop: 8,
  },
  syncBackgroundHint: {
    color: theme.colors.textMuted,
    fontSize: 12,
    lineHeight: 17,
    textAlign: 'center',
    paddingHorizontal: 8,
  },
  minimizeSyncBtn: {
    marginTop: 4,
    width: '100%',
    minHeight: 46,
    borderRadius: 9999,
    backgroundColor: '#FFFFFF',
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 22,
  },
  minimizeSyncBtnText: {
    color: '#030303',
    fontSize: 14,
    fontWeight: '700',
  },
  cancelSyncBtn: {
    marginTop: 4,
    minHeight: 44,
    minWidth: 160,
    paddingHorizontal: 24,
    borderRadius: 9999,
    backgroundColor: 'rgba(255, 255, 255, 0.06)',
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.14)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  cancelConfirmOverlay: {
    ...StyleSheet.absoluteFillObject,
    zIndex: 20,
    elevation: 20,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 24,
    backgroundColor: 'rgba(0, 0, 0, 0.75)',
  },
  cancelConfirmCard: {
    width: '100%',
    maxWidth: 420,
    padding: 20,
    gap: 12,
    borderRadius: 16,
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.15)',
    backgroundColor: '#1E1E1E',
  },
  cancelConfirmTitle: {
    color: '#FFFFFF',
    fontSize: 17,
    fontWeight: '700',
  },
  cancelConfirmText: {
    color: '#CCCCCC',
    fontSize: 14,
    lineHeight: 20,
  },
  cancelSyncBtnText: {
    color: '#FFFFFF',
    fontSize: 14,
    fontWeight: '600',
  },
  summaryCard: {
    padding: 16,
    borderRadius: 14,
    backgroundColor: 'rgba(255, 255, 255, 0.04)',
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.08)',
    gap: 8,
  },
  summaryCardError: {
    backgroundColor: 'rgba(255, 78, 69, 0.1)',
    borderColor: 'rgba(255, 78, 69, 0.3)',
  },
  summaryIconRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  summaryTitle: {
    color: '#FFFFFF',
    fontSize: 17.5,
    fontWeight: '700',
  },
  summaryStats: {
    color: theme.colors.textSecondary,
    fontSize: 14,
  },
  summaryMissingBox: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  summaryMissingText: {
    flex: 1,
    color: theme.colors.warning,
    fontSize: 14,
    lineHeight: 20,
    fontWeight: '600',
  },
  summaryMissingBtn: {
    minHeight: 44,
    paddingHorizontal: 14,
    borderRadius: 22,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'rgba(255, 255, 255, 0.09)',
  },
  summaryMissingBtnText: {
    color: '#FFFFFF',
    fontSize: 13,
    fontWeight: '600',
  },
  summaryCancelNote: {
    color: '#FFC107',
    fontSize: 12.5,
    lineHeight: 18,
  },
  summaryWarnText: {
    color: '#FF9E99',
    fontSize: 13,
    lineHeight: 19,
  },
  reviewSection: {
    gap: 10,
  },
  reviewSectionEyebrow: {
    fontSize: 11,
    fontWeight: '700',
    letterSpacing: 0.9,
    color: '#717171',
  },
  reviewSectionSubtitle: {
    color: theme.colors.textSecondary,
    fontSize: 12.5,
    lineHeight: 18,
    marginTop: -4,
  },
  reviewHelpBox: {
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 12,
    backgroundColor: 'rgba(255, 255, 255, 0.04)',
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.07)',
    gap: 6,
  },
  reviewHelpText: {
    color: theme.colors.textSecondary,
    fontSize: 12.5,
    lineHeight: 18,
  },
  reviewHelpBold: {
    color: '#FFFFFF',
    fontWeight: '600',
  },
  reviewItemCard: {
    padding: 13,
    borderRadius: 14,
    backgroundColor: 'rgba(255, 255, 255, 0.04)',
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.07)',
    gap: 8,
  },
  reviewOrigLabel: {
    color: '#8E8E93',
    fontSize: 10,
    fontWeight: '700',
    letterSpacing: 0.7,
    textTransform: 'uppercase',
  },
  reviewOrigTitle: {
    color: '#FFFFFF',
    fontSize: 14.5,
    fontWeight: '700',
    marginTop: -4,
  },
  reviewOrigMeta: {
    color: theme.colors.textSecondary,
    fontSize: 12,
    marginTop: -4,
  },
  alternativesList: {
    gap: 6,
  },
  altRowBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: 52,
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderRadius: 10,
    backgroundColor: 'rgba(255, 255, 255, 0.05)',
    gap: 10,
  },
  altRowBtnAdded: {
    backgroundColor: 'rgba(43, 166, 64, 0.16)',
  },
  altThumb: {
    width: 40,
    height: 40,
    borderRadius: 6,
    backgroundColor: theme.colors.elevated,
  },
  altThumbFallback: {
    width: 40,
    height: 40,
    borderRadius: 6,
    backgroundColor: theme.colors.elevated,
    alignItems: 'center',
    justifyContent: 'center',
  },
  altInfo: {
    flex: 1,
  },
  altTitle: {
    color: '#FFFFFF',
    fontSize: 13.5,
    fontWeight: '600',
  },
  altMeta: {
    color: theme.colors.textSecondary,
    fontSize: 11.5,
    marginTop: 2,
  },
  altErrorText: {
    color: '#FF9E99',
    fontSize: 11.5,
    marginTop: 2,
  },
  altActionPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 9999,
    backgroundColor: 'rgba(255, 255, 255, 0.09)',
  },
  altAddText: {
    color: '#FFFFFF',
    fontSize: 12,
    fontWeight: '600',
  },
  altAddedText: {
    color: '#4ADE80',
    fontSize: 12,
    fontWeight: '600',
  },
  notFoundRow: {
    paddingVertical: 8,
    borderBottomWidth: 1,
    borderBottomColor: 'rgba(255, 255, 255, 0.05)',
  },
  notFoundHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  notFoundSearchBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    minHeight: 44,
    paddingHorizontal: 14,
    borderRadius: 22,
    backgroundColor: 'rgba(255, 255, 255, 0.09)',
  },
  notFoundAdded: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    minHeight: 44,
  },
  notFoundTitle: {
    color: '#FFFFFF',
    fontSize: 14,
    fontWeight: '500',
  },
  notFoundArtist: {
    color: theme.colors.textSecondary,
    fontSize: 12,
    marginTop: 2,
  },
  searchFailedHint: {
    color: theme.colors.warning,
    fontSize: 12,
    lineHeight: 16,
    marginTop: 4,
  },
  emptyStateBox: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 28,
    gap: 12,
  },
  emptyListBox: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 48,
    gap: 10,
  },
  emptyStateTitle: {
    color: '#FFFFFF',
    fontSize: 17,
    fontWeight: '700',
    textAlign: 'center',
  },
  emptyStateDesc: {
    color: theme.colors.textSecondary,
    fontSize: 13.5,
    textAlign: 'center',
    lineHeight: 19,
  },
});

export default ExternalImportModal;
