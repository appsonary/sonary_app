import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Animated,
  AppState,
  Easing,
  FlatList,
  Image,
  InteractionManager,
  Keyboard,
  Linking,
  PermissionsAndroid,
  Platform,
  SafeAreaView,
  ScrollView,
  StatusBar,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  unstable_batchedUpdates,
  useWindowDimensions,
  View,
} from 'react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';

interface SearchTrackRowProps {
  item: TrackSummary;
  index: number;
  isActive: boolean;
  isPlaying: boolean;
  isDownloaded: boolean;
  isDownloading: boolean;
  isQueued: boolean;
  downloadProgress: number;
  onSelect: (item: TrackSummary, index: number) => void;
  onAddToPlaylist: (item: TrackSummary) => void;
  onDownload: (item: TrackSummary) => void;
  onPlayNext: (item: TrackSummary) => void;
  onAddToQueue: (item: TrackSummary) => void;
}

const SearchTrackRow = memo<SearchTrackRowProps>(
  ({
    item,
    index,
    isActive,
    isPlaying,
    isDownloaded,
    isDownloading,
    isQueued,
    downloadProgress,
    onSelect,
    onAddToPlaylist,
    onDownload,
    onPlayNext,
    onAddToQueue,
  }) => {
    const handlePress = useCallback(() => onSelect(item, index), [onSelect, item, index]);
    const handleAdd = useCallback(() => onAddToPlaylist(item), [onAddToPlaylist, item]);
    const handleDl = useCallback(() => onDownload(item), [onDownload, item]);
    const handleNext = useCallback(() => onPlayNext(item), [onPlayNext, item]);
    const handleQueue = useCallback(() => onAddToQueue(item), [onAddToQueue, item]);

    return (
      <TrackCard
        id={item.id}
        title={item.title}
        artist={item.artist}
        durationText={item.formattedDuration}
        thumbnailUrl={item.thumbnailUrl}
        isActive={isActive}
        isPlaying={isPlaying}
        isDownloaded={isDownloaded}
        isDownloading={isDownloading}
        isQueued={isQueued}
        downloadProgress={isDownloading ? downloadProgress : 0}
        onPress={handlePress}
        onAddToPlaylist={handleAdd}
        onDownload={handleDl}
        onPlayNext={handleNext}
        onAddToQueue={handleQueue}
      />
    );
  }
);

/**
 * Agrupa vários setState em um único render. Necessário porque o app roda na arquitetura antiga
 * (legacy root, newArchEnabled=false): setState fora de handlers de toque renderiza de forma síncrona,
 * e cada render do App bloqueia a JS thread (atrasando eventos nativos e chamadas ao bridge).
 */
function batchUiUpdates(fn: () => void): void {
  if (typeof unstable_batchedUpdates === 'function') {
    unstable_batchedUpdates(fn);
  } else {
    fn();
  }
}

/**
 * Agenda trabalho de UI para depois que a JS thread devolver o controle ao nativo, garantindo que
 * chamadas já enfileiradas no bridge (ex.: TrackPlayer.add/skip/play) sejam despachadas antes do render.
 */
function scheduleAfterNativeDispatch(fn: () => void): void {
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(() => fn());
  } else {
    setTimeout(fn, 0);
  }
}
import {
  usePlaybackState,
  useActiveTrack,
  useTrackPlayerEvents,
  Event,
  State,
} from 'react-native-track-player';
import NowPlayingModal from './components/NowPlayingModal';
import { AddToPlaylistModal } from './components/AddToPlaylistModal';
import { PlaylistDetailModal } from './components/PlaylistDetailModal';
import { BrandHeader } from './components/BrandHeader';
import { DevMenuModal } from './components/DevMenuModal';
import { SettingsModal } from './components/SettingsModal';
import { LoginScreen } from './components/LoginScreen';
import { BackupModal } from './components/BackupModal';
import { MediaProviderExtensionModal } from './components/MediaProviderExtensionModal';
import { MediaProviderWebViewHost } from './components/MediaProviderWebViewHost';
import { PlaylistImportModal } from './components/PlaylistImportModal';
import { ExternalImportModal } from './components/ExternalImportModal';
import { DownloadQueueModal } from './components/DownloadQueueModal';
import {
  DownloadsSection,
  UnifiedOfflineTrackItem,
} from './components/DownloadsSection';
import {
  EditLocalTrackModal,
  EditLocalTrackSavePayload,
} from './components/EditLocalTrackModal';
import { MainTab, NavigationTabBar } from './components/NavigationTabBar';
import { SearchBarSection, SearchPillInput } from './components/SearchBarSection';
import { SearchDiscoveryHome } from './components/SearchDiscoveryHome';
import { SupportSection } from './components/SupportSection';
import { TrackCard } from './components/TrackCard';
import { LibrarySection } from './components/LibrarySection';
import { PersistentMiniPlayer } from './components/PersistentMiniPlayer';
import { DesktopSidebar } from './components/DesktopSidebar';
import { QuickPicksSection } from './components/QuickPicksSection';
import { DirectLinkResultCard } from './components/DirectLinkResultCard';
import { ArtistResultsSection } from './components/ArtistResultsSection';
import { ArtistProfileModal } from './components/ArtistProfileModal';
import { AtmosphericGradient } from './components/AtmosphericGradient';
import { TrackRowSkeleton } from './components/TrackRowSkeleton';
import {
  DEFAULT_TOAST_HEIGHT,
  TOAST_ANIMATION_MS,
  ToastBanner,
  ToastVariant,
} from './components/ToastBanner';
import {
  DRAWER_SHELL_TRANSLATE_RATIO,
  SideDrawerMenu,
} from './components/SideDrawerMenu';
import { getEaseOutCubic, theme } from './theme';
import {
  PLAYER_GESTURE_STIFFNESS,
  PLAYER_OPEN_STIFFNESS,
  settle,
} from './components/springMotion';
import {
  AlertCircle,
  Download,
  FolderDown,
  Globe,
  Heart,
  ListMusic,
  ListPlus,
  Music2,
  Pause,
  Play,
  Plus,
  Search,
  SkipBack,
  SkipForward,
  Trash2,
  X,
} from 'lucide-react-native';
import {
  ArtistProfile,
  ArtistSearchResult,
  ExternalImportSource,
  TrackArtistCredit,
  TrackSummary,
  extractDirectMediaId,
  formatDurationSeconds,
  getExternalImportSources,
  searchTracksPage,
  getAudioStream,
  invalidateStreamCache,
  warmUpMediaProvider,
  AllInstancesFailedError,
  NoMediaProviderInstalledError,
  hasRegisteredMediaProvider,
  isMediaProviderAvailable,
  isMediaProviderBooting,
  subscribeMediaProviderState,
  getRelatedTracks,
  getTrackRadio,
  getArtistRadio,
  ARTWORK_LETTERBOX_CACHE_KEY,
  hydrateArtworkLetterboxCache,
  reconcileStreamMetadata,
  reconcileStreamMetadataAsync,
} from './services/api';
import {
  DEFAULT_PROVIDER_SEEDED_KEY,
  ensureDefaultExtensionInstalledIfNeeded,
  EXTENSION_SETTINGS_KEY,
  ExtensionRuntimeStatus,
  getExtensionManagerSnapshot,
  hydrateExtensionBundleAndVerify,
  hydrateExtensionMetadataFast,
  isExtensionRateLimitedRecently,
  subscribeExtensionManager,
  syncExtensionAfterAppUpdate,
  validateExternalImportSource,
} from './services/mediaExtensionManager';
import {
  createLiveSearchCache,
  filterOfflineLibraryTracks,
  isDirectLinkLikeQuery,
  LIVE_SEARCH_DEBOUNCE_MS,
  LIVE_SEARCH_MIN_CHARS,
  LIVE_SEARCH_TARGET_COUNT,
  normalizeSearchCacheKey,
  OfflineSearchTrackItem,
} from './services/liveSearch';
import {
  setupPlayer,
  buildUnthrottledPlaybackUrl,
  playTrack,
  playTrackPreservingQueue,
  playTrackList,
  shuffleArray,
  addTracksToQueue,
  skipToNext,
  skipToPrevious,
  seekTo,
  seekRelative,
  togglePlayback,
  resetPlayer,
  RepeatMode,
  setRepeatMode,
  setVolume,
  shuffleUpcomingQueue,
  playNextTrack,
  addTrackToEndOfQueue,
  removeTrackFromQueue,
  moveTrackInQueue,
  getActiveTrackIndex,
  getQueue,
  enableShuffle,
  disableShuffle,
  skipToIndex,
  getActiveTrack,
  getPlaybackState,
  getPlayWhenReady,
  getProgress,
  replaceActiveTrackSource,
  replaceUpcomingTrackAtIndex,
  insertUpcomingTrackAtIndex,
  pausePlayer,
  resumePlayer,
  replaceUpcomingQueue,
  Track,
  getFreshQueueSnapshot,
  isQueueMirrorVersionCurrent,
  invalidateQueueMirror,
  refreshQueueSnapshot,
  subscribePlaybackStateEvents,
} from './services/player';
import {
  buildUpcomingEntries,
  createQueuePlan,
  findPlannedInsertIndex,
  getPlanPositions,
  reorderPlanUpcoming,
  type QueuePlan,
  type UpcomingEntry,
} from './services/queuePlan';
import {
  beginStartTimeline,
  markPlaybackStateForTimeline,
  markStartTimeline,
  setStartTimelineQueueSnapshotOrigin,
  setStartTimelineSource,
  startFirstAudioProbe,
} from './services/playbackTimeline';
import {
  downloadTrackToTempCache,
  DownloadCancelledError,
  isTrackDownloaded,
  getLocalTrackUri,
  deleteDownloadedTrack,
  syncAndCleanStorage,
  registerLocalTrackIfMissing,
  enqueueDownload,
  getDownloadQueue,
  subscribeDownloadQueue,
  cancelDownload,
  cancelAllDownloads,
  retryDownload,
  retryAllFailedDownloads,
  clearFinishedDownloads,
  hydrateDownloadQueue,
  DownloadQueueItem,
} from './services/storage';
import {
  DownloadedTrack,
  LocalDeviceTrack,
  OfflinePlaylistSummary,
  isLocalDeviceTrackId,
  getDownloadedTracks,
  getDownloadedTrackIds,
  getLocalDeviceTracks,
  getOfflinePlaylistsSummary,
  markLocalTrackCorrupted,
  getPlaylistById,
  getPlaylists,
  PlaylistSummary,
  PlaylistTrackItem,
  FAVORITES_PLAYLIST_ID,
  isDownloaded,
  isFavorite,
  toggleFavorite,
  getFavoriteTrackIds,
  TrackInput,
  createPlaylist,
  getDiscoveryLibrarySignals,
  getPlaybackHistory,
  incrementPlaybackHistoryPlayCount,
  markPlaylistPlayed,
  recordPlaybackHistory,
  savePlaybackSession,
  getPlaybackSession,
  PlaybackSessionState,
  getSearchHistory,
  getAppSettingsBatch,
  PLAYBACK_SESSION_KEY,
  SEARCH_HISTORY_KEY,
  primeSearchHistoryCache,
  recordSearchHistory,
  removeSearchHistoryItem,
  clearSearchHistory,
  incrementDailySupportPlayCount,
} from './services/database';
import {
  attachSupportNotificationListeners,
  RealPlaytimeTracker,
  triggerSupportNotificationIfEligible,
} from './services/supportNotifications';
import {
  ARTIST_AVATARS_CACHE_KEY,
  buildRecentTracks,
  computeFavoriteArtists,
  DEFAULT_RECOMMENDATION_SEEDS,
  DISCOVERY_CACHE_KEY,
  FavoriteArtistItem,
  fetchPersonalizedRecommendations,
  getAnchorRecommendationSeedKeys,
  getCachedArtistAvatars,
  getCachedRecommendations,
  RecentDiscoveryTrack,
  resolveFavoriteArtistAvatars,
  selectRecommendationSeeds,
  shouldRefreshRecommendations,
  userPrefersNoiseTracks,
} from './services/searchDiscovery';
import {
  checkLocalAudioPermission,
  deleteLocalTrackFromDevice,
  DownloadsSortMode,
  getDownloadsSortMode,
  getExcludedLocalFolders,
  hideLocalTrackFromLibrary,
  isLocalMediaEnabled,
  requestLocalAudioPermission,
  restoreHiddenLocalTracks,
  revalidateLocalTrack,
  saveLocalTrackMetadataEdit,
  scanAndSyncLocalDeviceAudio,
  setDownloadsSortMode,
  setExcludedLocalFolders,
  setLocalMediaEnabled,
} from './services/localMedia';
import { BACK_PRIORITY, useBackHandler } from './services/backNavigation';
import { useAndroidNavBarInset } from './services/systemInsets';
import {
  completeOnboarding,
  loadOnboardingTaste,
  ONBOARDING_STATE_KEY,
  ONBOARDING_TASTE_KEY,
  OnboardingMode,
  OnboardingTasteProfile,
  prepareOnboarding,
} from './services/onboarding';
import {
  DEV_MODE_SETTING_KEY,
  hydrateDevMode,
  isDevModeEnabled,
  useDevMode,
} from './services/devMode';
import {
  hydratePlayerButtonStyle,
  PLAYER_BUTTON_STYLE_SETTING_KEY,
} from './services/playerButtonStyle';
import {
  AUTH_CACHED_USER_KEY,
  AUTH_LAST_CHECKIN_DATE_KEY,
  hydrateAuthSession,
  syncSessionOnResume,
  useAuthState,
} from './services/auth';
import {
  getConnectionType,
  getNetworkSnapshot,
  isCurrentlyOffline,
  isWifiConnection,
  reportRemoteBuffering,
  subscribeConnectionType,
  subscribeNetworkStatus,
  subscribeSilentReconnect,
} from './services/networkStatus';
import {
  BackgroundTimerHandle,
  cancelBackgroundTimer,
  scheduleBackgroundTimer,
} from './services/backgroundTimer';
import {
  beginPlaybackStartWindow,
  cacheHeadFromStream,
  endPlaybackStartWindow,
  GenjutsuStartSource,
  getProxyRequestLog,
  setGenjutsuRequestLogEnabled,
  hasCachedHead,
  initGenjutsuProxy,
  invalidateCachedHead,
  notifyTrackDownloaded,
  recordStartMetric,
  setGenjutsuAppActive,
  setGenjutsuHasActiveDownloads,
  setGenjutsuPlaybackBuffering,
  setGenjutsuPlayerTransitionActive,
  tryBuildGenjutsuPlaybackUrl,
  updatePrewarmPriorityQueue,
} from './services/headCache';
import {
  ImportPlaylistResult,
  PickedPlaylistResult,
  pickPlaylistFile,
} from './services/backup';
import {
  dismissExternalImportJob,
  ExternalImportJobState,
  formatExternalImportPending,
  getExternalImportJobSnapshot,
  hydrateExternalImportJob,
  subscribeExternalImportJob,
} from './services/externalImportQueue';
import { clearStaleImportWebSessionOnBoot } from './services/importWebSession';
import { cleanupImportReadProgressOnBoot } from './services/importReadProgress';
import { UpdateModal } from './components/UpdateModal';
import { OnboardingFinishResult, OnboardingFlow } from './components/OnboardingFlow';
import type { OnboardingLocalScanResult } from './components/OnboardingLocalMediaStep';
import {
  canAutoDownloadOnCurrentNetwork,
  canRequestPackageInstalls,
  checkForAppUpdate,
  cleanupCachedUpdateApks,
  clearUpdateDownloadState,
  getCachedAvailableUpdate,
  getInstalledAppVersion,
  getUpdateDownloadState,
  IDLE_UPDATE_DOWNLOAD_STATE,
  InstalledAppVersion,
  isEligibleForSilentInstall,
  isNewerRelease,
  normalizeVersionName,
  notifyUpdaterPlaybackActive,
  releaseFromDownloadState,
  RemoteReleaseInfo,
  scheduleSilentUpdateInstall,
  SILENT_INSTALL_GRACE_MS,
  startBackgroundUpdateDownload,
  subscribeUpdateDownload,
  supportsBackgroundUpdateDownload,
  UpdateDownloadState,
} from './services/updater';

type PlayableTrack = TrackSummary | DownloadedTrack | PlaylistTrackItem;
const isNonHttpLocalUrl = (u?: unknown): boolean =>
  typeof u === 'string' && u.length > 0 && !/^https?:\/\//i.test(u);
const toQueueDisplayTrack = (t: PlayableTrack): Track => ({
  id: t.id,
  url: 'localUri' in t && typeof t.localUri === 'string' && t.localUri.length > 0 ? t.localUri : '',
  title: t.title,
  artist: t.artist,
  artwork: t.thumbnailUrl || undefined,
  duration: t.duration,
});
const isSameQueueTrack = (a: Track, b: Track): boolean =>
  a.id === b.id &&
  isNonHttpLocalUrl(a.url) === isNonHttpLocalUrl(b.url) &&
  a.title === b.title &&
  a.artist === b.artist &&
  a.artwork === b.artwork &&
  a.duration === b.duration;
type SelectedArtistTarget = {
  name: string;
  channelId?: string;
  avatarUrl?: string;
  subtitle?: string;
  initialProfile?: ArtistProfile | null;
};
type NavHistoryEntry = { tab: MainTab; playlistId: string | null; offlineOnly?: boolean };
const EXIT_PROMPT_MS = 2000;
const getUpdatePromptKey = (
  release: Pick<RemoteReleaseInfo, 'versionName'> | null | undefined,
  stage: 'available' | 'ready'
): string | null => {
  const clean = normalizeVersionName(release?.versionName || '');
  return clean ? `${clean}:${stage}` : null;
};
const EXIT_PROMPT_MESSAGE = 'Pressione voltar novamente para sair';
const OFFLINE_TOAST_MESSAGE = 'Você está offline';
const NO_PROVIDER_TOAST_MESSAGE = 'Sem fonte de músicas • Toque para conectar';
const PAUSED_PROVIDER_TOAST_MESSAGE = 'Fonte de músicas pausada • Toque para ativar';
const WEAK_CONNECTION_TOAST_MESSAGE = 'Conexão fraca — o áudio pode demorar para carregar';
const RECONNECTED_TOAST_MESSAGE = 'Conexão restabelecida';
const DEFAULT_POST_PLAY_QUEUE_DELAY_MS = 450;
const PLAYER_SPINNER_DELAY_MS = 250;
const DEFAULT_SEARCH_RETRY_BACKOFF_MS = 1500;
const SEARCH_RETRY_MAX_ELAPSED_MS = 20_000;
const SEARCH_RATE_LIMIT_ERROR_REGEX = /\b429\b|rate[\s_-]?limit|too many requests/i;
const SEARCH_TIMEOUT_ERROR_REGEX = /timeout|timed out/i;

/** Esperas entre tentativas de retomar um stream interrompido quando o aparelho se diz online. */
const INTERRUPTED_RETRY_DELAYS_MS = [2000, 5000, 10_000, 20_000];
/** Depois deste tempo parado, a música só volta com um Play do usuário. */
const INTERRUPTED_AUTO_RESUME_MAX_MS = 10 * 60 * 1000;
/** Avanço mínimo após uma recuperação para o próximo erro contar como uma nova queda. */
const RECOVERY_PROGRESS_SEC = 3;
const INTERRUPTED_RETRYING_MESSAGE = 'Conexão instável. Tentando retomar a música...';
const INTERRUPTED_GAVE_UP_MESSAGE =
  'Não foi possível retomar a música. Toque em Play para tentar de novo.';
const DEFAULT_BUFFERING_STALL_WATCHDOG_MS = 18_000;
const PLAYLIST_REMAINDER_RETRY_DELAYS_MS = [3000, 7000, 15_000];
const AWAITING_NEXT_TRACK_RETRY_DELAYS_MS = [2000, 5000, 10_000, 20_000, 30_000];
const PLAYLIST_INFLIGHT_WAIT_TIMEOUT_MS = 20_000;
// Cada sincronização re-renderiza o App; a fila exibida já vem do plano, então basta atualizar de vez em quando
const PLAYLIST_LOAD_SYNC_INTERVAL_MS = 2500;
const MAX_PLAYLIST_TRACK_RETRIES = 2;
const MAX_CONSECUTIVE_FAILED_BATCHES = 2;
const UPCOMING_URL_REFRESH_COUNT = 2;

const PERMANENT_TRACK_REASON_REGEX =
  /video unavailable|track unavailable|song unavailable|content unavailable|media unavailable|private video|vídeo privado|removed by|removido|deleted video|video deleted|copyright|direitos autorais|age[- ]?restrict|geo[- ]?restrict|\bunplayable\b|video not found|track not found|corrompido|no audio stream|no playable|\b410\b/;

const TEMPORARY_TRACK_REASON_REGEX =
  /service unavailable|temporar(?:y|ily)|login_required|sign in to confirm|bot\b|rate[- ]?limit|too many requests|try again|network|offline|timeout|timed out|abort|fetch|socket|econn|enotfound|dns|internet|connection|conexão|webview|provider|rpc|\b403\b|\b408\b|\b425\b|\b429\b|\b5\d{2}\b/;

function extractInstanceErrorReasons(err: unknown): string[] | null {
  if (!err || typeof err !== 'object') return null;
  const candidate = err as { instanceErrors?: unknown };
  if (
    candidate.instanceErrors &&
    typeof candidate.instanceErrors === 'object' &&
    !Array.isArray(candidate.instanceErrors)
  ) {
    const values = Object.values(candidate.instanceErrors as Record<string, unknown>)
      .map((v) => String(v ?? '').trim())
      .filter(Boolean);
    if (values.length > 0) return values;
  }
  return null;
}

function isReasonPermanentUnplayable(reason: string): boolean {
  const lower = reason.toLowerCase();
  // LOGIN_REQUIRED, 403 e 429 nunca indicam faixa permanentemente indisponível
  if (/login_required|\b403\b|\b429\b/.test(lower)) return false;
  return PERMANENT_TRACK_REASON_REGEX.test(lower);
}

function isTemporaryTrackError(err: unknown): boolean {
  if (isCurrentlyOffline() || err instanceof NoMediaProviderInstalledError) {
    return true;
  }
  const instanceReasons = extractInstanceErrorReasons(err);
  if (instanceReasons) {
    if (instanceReasons.some((reason) => isReasonPermanentUnplayable(reason))) {
      return false;
    }
    return true;
  }
  if (err instanceof AllInstancesFailedError) {
    return true;
  }
  const msg = (err instanceof Error ? err.message : String(err ?? '')).toLowerCase();
  return TEMPORARY_TRACK_REASON_REGEX.test(msg);
}

function isPermanentTrackError(err: unknown): boolean {
  if (isCurrentlyOffline() || err instanceof NoMediaProviderInstalledError) {
    return false;
  }
  // Inspeciona instanceErrors primeiro: um motivo claro de vídeo irreproduzível prevalece
  // mesmo quando instâncias de fallback retornaram 5xx ou timeout.
  const instanceReasons = extractInstanceErrorReasons(err);
  if (instanceReasons) {
    return instanceReasons.some((reason) => isReasonPermanentUnplayable(reason));
  }
  if (err instanceof AllInstancesFailedError || isTemporaryTrackError(err)) {
    return false;
  }
  const msg = (err instanceof Error ? err.message : String(err ?? '')).toLowerCase();
  return isReasonPermanentUnplayable(msg);
}

function isNetworkLikeError(err: unknown): boolean {
  return isTemporaryTrackError(err);
}

interface InterruptedPlayback {
  track: Track;
  epoch: number;
  interruptedAt: number;
  attempts: number;
  /** O servidor recusou também a URL renovada: baixa a faixa em vez de tocar o stream. */
  useDownload: boolean;
  inFlight: boolean;
  /** Intenção explícita de Play do usuário: ignora playWhenReady=false prévio, mas respeita pausa posterior. */
  manualPlayRequested?: boolean;
  cancelledByPause?: boolean;
}

let interruptedRetryDelayOverrideMs: number | null = null;
export function setInterruptedRetryDelayForTest(ms: number | null): void {
  interruptedRetryDelayOverrideMs = ms;
}

let bufferingStallWatchdogOverrideMs: number | null = null;
export function setBufferingStallWatchdogForTest(ms: number | null): void {
  bufferingStallWatchdogOverrideMs = ms;
}

let playlistRemainderRetryDelayOverrideMs: number | null = null;
export function setPlaylistRemainderRetryDelayForTest(ms: number | null): void {
  playlistRemainderRetryDelayOverrideMs = ms;
}

let awaitingNextTrackRetryDelayOverrideMs: number | null = null;
export function setAwaitingNextTrackRetryDelayForTest(ms: number | null): void {
  awaitingNextTrackRetryDelayOverrideMs = ms;
}

let postPlayQueueDelayOverrideMs: number | null = null;

export function setPostPlayQueueDelayForTest(ms: number | null): void {
  postPlayQueueDelayOverrideMs = ms;
}

let searchRetryDelayOverrideMs: number | null = null;

export function setSearchRetryDelayForTest(ms: number | null): void {
  searchRetryDelayOverrideMs = ms;
}

let liveSearchDebounceOverrideMs: number | null = null;

export function setLiveSearchDebounceForTest(ms: number | null): void {
  liveSearchDebounceOverrideMs = ms;
}

function isRetryableSearchTimeoutError(err: unknown): boolean {
  if (err instanceof AllInstancesFailedError || err instanceof NoMediaProviderInstalledError) {
    return false;
  }
  const msg = err instanceof Error ? err.message : String(err ?? '');
  if (SEARCH_RATE_LIMIT_ERROR_REGEX.test(msg)) return false;
  return SEARCH_TIMEOUT_ERROR_REGEX.test(msg);
}

function formatSearchErrorMessage(err: unknown, context: 'search' | 'load_more'): string {
  if (err instanceof NoMediaProviderInstalledError) {
    return 'Nenhuma fonte de músicas conectada. Abra o menu e toque em "Fonte de músicas" para ativar a busca online.';
  }
  if (err instanceof AllInstancesFailedError) {
    return context === 'load_more'
      ? 'Todas as instâncias da API falharam ao carregar mais músicas.'
      : 'Todas as instâncias da API falharam. Verifique sua conexão ou tente mais tarde.';
  }
  const msg = err instanceof Error ? err.message : '';
  if (SEARCH_RATE_LIMIT_ERROR_REGEX.test(msg)) {
    return 'Muitas buscas em sequência. Aguarde alguns instantes e tente novamente.';
  }
  if (SEARCH_TIMEOUT_ERROR_REGEX.test(msg)) {
    return context === 'load_more'
      ? 'Demorou mais que o esperado para carregar mais músicas. Tente novamente.'
      : 'A busca demorou mais que o esperado. Verifique sua conexão e tente novamente.';
  }
  return msg || (context === 'load_more'
    ? 'Não foi possível carregar mais músicas.'
    : 'Ocorreu um erro ao buscar músicas.');
}

function getEffectivePostPlayQueueDelayMs(): number {
  if (postPlayQueueDelayOverrideMs !== null) {
    return postPlayQueueDelayOverrideMs;
  }
  const globalDelay = (globalThis as { __SONARY_POST_PLAY_DELAY_MS__?: number })
    .__SONARY_POST_PLAY_DELAY_MS__;
  return typeof globalDelay === 'number' && Number.isFinite(globalDelay)
    ? globalDelay
    : DEFAULT_POST_PLAY_QUEUE_DELAY_MS;
}

export default function App() {
  const { width, height: windowHeight } = useWindowDimensions();
  const isDesktop = width >= 768;
  const searchSkeletonRows = Math.max(10, Math.ceil(Math.max(0, windowHeight - 210) / 68));
  const [isSidebarCollapsed, setIsSidebarCollapsed] = useState(false);
  const [activeTab, setActiveTab] = useState<MainTab>('search');
  const [pendingTab, setPendingTab] = useState<MainTab | null>(null);
  const tabContentOpacity = useRef(new Animated.Value(1)).current;
  const tabTransitionRef = useRef<Animated.CompositeAnimation | null>(null);
  const shellOpacity = useRef(new Animated.Value(1)).current;
  const shellTransitionRef = useRef<Animated.CompositeAnimation | null>(null);
  const activeGlowColor = '#6E000D';
  const [query, setQuery] = useState('');
  const [recentSearchQueries, setRecentSearchQueries] = useState<string[]>([]);
  const [isSearchFocused, setIsSearchFocused] = useState(false);
  const [searchResults, setSearchResults] = useState<TrackSummary[]>([]);
  const [searchPrewarmIds, setSearchPrewarmIds] = useState<string[]>([]);
  const [searchArtistsResults, setSearchArtistsResults] = useState<ArtistSearchResult[]>([]);
  const [recentHistoryTracks, setRecentHistoryTracks] = useState<RecentDiscoveryTrack[]>([]);
  const [favoriteArtists, setFavoriteArtists] = useState<FavoriteArtistItem[]>([]);
  const [recommendedTracks, setRecommendedTracks] = useState<TrackSummary[]>([]);
  const recommendedTracksRef = useRef<TrackSummary[]>([]);
  recommendedTracksRef.current = recommendedTracks;
  const [isLoadingRecommendations, setIsLoadingRecommendations] = useState(false);
  const [isRefreshingRecommendations, setIsRefreshingRecommendations] = useState(false);
  // Épocas separadas impedem que hidratações locais (`skipNetwork: true`) cancelem ou travem fetches de rede em andamento
  const discoveryLocalEpochRef = useRef(0);
  const discoveryNetworkEpochRef = useRef(0);

  const loadDiscoveryHome = useCallback(
    async (options?: { forceRefreshRecommendations?: boolean; skipNetwork?: boolean }) => {
      const localEpoch = ++discoveryLocalEpochRef.current;
      let netEpoch: number | null = null;
      try {
        const [history, favDetail, localTracks, avatarCache, cachedReco, librarySignals, tasteProfile] =
          await Promise.all([
            getPlaybackHistory(500).catch(() => []),
            getPlaylistById(FAVORITES_PLAYLIST_ID).catch(() => null),
            getLocalDeviceTracks({ includeHidden: true, includeCorrupted: true }).catch(() => []),
            getCachedArtistAvatars().catch(() => ({})),
            getCachedRecommendations().catch(() => null),
            getDiscoveryLibrarySignals().catch(() => ({
              playlistTracks: [],
              downloadedTrackIds: new Set<string>(),
            })),
            loadOnboardingTaste().catch(() => null),
            hydrateArtworkLetterboxCache().catch(() => {}),
          ]);
        if (localEpoch !== discoveryLocalEpochRef.current) return;

        const now = Date.now();
        const favTracks = favDetail?.tracks || [];
        const recent = buildRecentTracks(history, localTracks);
        const topArtists = computeFavoriteArtists(
          history,
          favTracks,
          avatarCache,
          now,
          undefined,
          localTracks,
          tasteProfile
        );

        batchUiUpdates(() => {
          setOnboardingTaste(tasteProfile);
          setRecentHistoryTracks(recent);
          setFavoriteArtists(topArtists);
          if (cachedReco && cachedReco.tracks.length > 0) {
            setRecommendedTracks(cachedReco.tracks);
          }
        });

        const seedOptions = {
          playlistTracks: librarySignals.playlistTracks,
          downloadedTrackIds: librarySignals.downloadedTrackIds,
          recentSeedKeys: cachedReco?.recentSeedKeys || [],
          avatarCache,
          onboardingTaste: tasteProfile,
        };
        const anchorSeedKeys = getAnchorRecommendationSeedKeys(
          history,
          favTracks,
          now,
          3,
          localTracks,
          seedOptions
        );
        const seeds = selectRecommendationSeeds(
          history,
          favTracks,
          now,
          DEFAULT_RECOMMENDATION_SEEDS,
          localTracks,
          seedOptions
        );
        if (seeds.length === 0) {
          discoveryNetworkEpochRef.current += 1;
          batchUiUpdates(() => {
            setRecommendedTracks([]);
            setIsLoadingRecommendations(false);
            setIsRefreshingRecommendations(false);
          });
          return;
        }

        if (options?.skipNetwork) {
          return;
        }

        netEpoch = ++discoveryNetworkEpochRef.current;
        const activeNetEpoch = netEpoch;

        if (topArtists.length > 0) {
          void resolveFavoriteArtistAvatars(topArtists)
            .then((enriched) => {
              if (activeNetEpoch !== discoveryNetworkEpochRef.current || enriched.length === 0) {
                return;
              }
              const byKey = new Map(enriched.map((a) => [a.key, a]));
              setFavoriteArtists((prev) =>
                prev.map((item) => {
                  const hit = byKey.get(item.key);
                  return hit
                    ? { ...item, avatarUrl: hit.avatarUrl || item.avatarUrl, channelId: hit.channelId ?? item.channelId }
                    : item;
                })
              );
            })
            .catch(() => {});
        }

        const force = Boolean(options?.forceRefreshRecommendations);
        const needsReco =
          force || shouldRefreshRecommendations(cachedReco, anchorSeedKeys, now);
        if (!needsReco) {
          setIsLoadingRecommendations(false);
          setIsRefreshingRecommendations(false);
          return;
        }

        if (force) {
          setIsRefreshingRecommendations(true);
        } else if (!cachedReco || cachedReco.tracks.length === 0) {
          setIsLoadingRecommendations(true);
        }

        try {
          const excludeIds = new Set<string>([
            ...recent.map((r) => r.id),
            ...history.slice(0, 15).map((h) => h.trackId),
          ]);
          const knownTrackIds = new Set<string>([
            ...history.slice(15).map((h) => h.trackId),
            ...favTracks.map((t) => t.trackId || t.id),
            ...librarySignals.playlistTracks.map((t) => t.trackId),
            ...librarySignals.downloadedTrackIds,
          ]);
          const knownArtistKeys = new Set<string>(topArtists.map((a) => a.key));
          const recentShownIds = force
            ? recommendedTracksRef.current.map((t) => t.id)
            : undefined;
          const allowNoiseTracks = userPrefersNoiseTracks(history, favTracks);

          const res = await fetchPersonalizedRecommendations(seeds, excludeIds, {
            force,
            nowMs: now,
            anchorSeedKeys,
            recentShownIds,
            knownTrackIds,
            knownArtistKeys,
            allowNoiseTracks,
          });
          if (activeNetEpoch !== discoveryNetworkEpochRef.current) return;
          setRecommendedTracks(res.tracks);
        } finally {
          if (activeNetEpoch === discoveryNetworkEpochRef.current) {
            setIsLoadingRecommendations(false);
            setIsRefreshingRecommendations(false);
          }
        }
      } catch {
        if (netEpoch !== null && netEpoch === discoveryNetworkEpochRef.current) {
          setIsLoadingRecommendations(false);
          setIsRefreshingRecommendations(false);
        }
      }
    },
    []
  );
  const [selectedArtist, setSelectedArtist] = useState<SelectedArtistTarget | null>(null);
  const selectedArtistRef = useRef<SelectedArtistTarget | null>(null);
  selectedArtistRef.current = selectedArtist;
  const artistHistoryRef = useRef<SelectedArtistTarget[]>([]);
  const [searchContinuationToken, setSearchContinuationToken] = useState<string | null>(null);
  const [lastSearchedQuery, setLastSearchedQuery] = useState<string>('');
  const [isLoadingMoreSearch, setIsLoadingMoreSearch] = useState(false);
  const [downloadsSearchQuery, setDownloadsSearchQuery] = useState('');
  const [downloadedTracks, setDownloadedTracks] = useState<DownloadedTrack[]>([]);
  const [localDeviceTracks, setLocalDeviceTracks] = useState<LocalDeviceTrack[]>([]);
  const [hiddenLocalCount, setHiddenLocalCount] = useState(0);
  const [offlinePlaylists, setOfflinePlaylists] = useState<OfflinePlaylistSummary[]>([]);
  const [localMediaEnabled, setLocalMediaEnabledState] = useState(false);
  const [isScanningLocalMedia, setIsScanningLocalMedia] = useState(false);
  const [excludedLocalFolders, setExcludedLocalFoldersState] = useState<string[]>([]);
  const [downloadsSortMode, setDownloadsSortModeState] = useState<DownloadsSortMode>('recent');
  const [editingLocalTrack, setEditingLocalTrack] = useState<LocalDeviceTrack | null>(null);
  const [isPlaylistDetailOfflineOnly, setIsPlaylistDetailOfflineOnly] = useState(false);
  const [playlists, setPlaylists] = useState<PlaylistSummary[]>([]);
  const [isBootHydrated, setIsBootHydrated] = useState(false);
  const [onboardingMode, setOnboardingMode] = useState<OnboardingMode | null>(null);
  const onboardingModeRef = useRef<OnboardingMode | null>(onboardingMode);
  onboardingModeRef.current = onboardingMode;
  const [onboardingTaste, setOnboardingTaste] = useState<OnboardingTasteProfile | null>(null);
  const [isExtensionHydrated, setIsExtensionHydrated] = useState<boolean>(
    () => getExtensionManagerSnapshot().hydrated || hasRegisteredMediaProvider()
  );
  const [isSearching, setIsSearching] = useState(false);
  const [isLiveSearchPending, setIsLiveSearchPending] = useState(false);
  const [isLiveSearchFetching, setIsLiveSearchFetching] = useState(false);
  const [searchDismissToken, setSearchDismissToken] = useState(0);
  const [, setLiveRateLimitTick] = useState(0);
  const searchSeqRef = useRef(0);
  const inFlightSearchQueryRef = useRef<string | null>(null);
  const inFlightManualConfirmedRef = useRef(false);
  const liveSearchDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const liveSearchCacheRef = useRef(createLiveSearchCache());
  const lastSearchedQueryRef = useRef('');
  lastSearchedQueryRef.current = lastSearchedQuery;
  const searchResultsRef = useRef<TrackSummary[]>([]);
  searchResultsRef.current = searchResults;
  const searchArtistsResultsRef = useRef<ArtistSearchResult[]>([]);
  searchArtistsResultsRef.current = searchArtistsResults;
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const errorMessageRef = useRef<string | null>(null);
  errorMessageRef.current = errorMessage;
  const [isLoadingAudio, setIsLoadingAudio] = useState(false);
  const [downloadingId, setDownloadingId] = useState<string | null>(null);
  const [downloadProgress, setDownloadProgress] = useState(0);
  const [downloadQueue, setDownloadQueue] = useState<DownloadQueueItem[]>([]);
  const [isDownloadQueueVisible, setIsDownloadQueueVisible] = useState(false);
  const [isBackupModalVisible, setIsBackupModalVisible] = useState(false);
  const [isExtensionModalVisible, setIsExtensionModalVisible] = useState(false);
  const [hasMediaProvider, setHasMediaProvider] = useState<boolean>(() =>
    isMediaProviderAvailable()
  );
  const [extensionRuntimeStatus, setExtensionRuntimeStatus] = useState<ExtensionRuntimeStatus>(
    () => {
      const snap = getExtensionManagerSnapshot();
      if (snap.status !== 'not_installed') return snap.status;
      return isMediaProviderAvailable() ? 'active' : 'not_installed';
    }
  );
  const [pickedPlaylistImport, setPickedPlaylistImport] =
    useState<PickedPlaylistResult | null>(null);
  const [isPickingPlaylistImport, setIsPickingPlaylistImport] = useState(false);
  const [isExternalImportVisible, setIsExternalImportVisible] = useState(false);
  const [externalImportSources, setExternalImportSources] = useState<ExternalImportSource[]>([]);
  const [externalImportJob, setExternalImportJob] = useState<ExternalImportJobState | null>(() =>
    getExternalImportJobSnapshot()
  );
  // Ao abrir o onboarding no meio de uma importação, parte do estado atual e não do último filtrado
  useEffect(() => {
    if (onboardingMode !== null) setExternalImportJob(getExternalImportJobSnapshot());
  }, [onboardingMode]);
  const refreshExternalImportPlaylistsRef = useRef<() => void>(() => {});
  const [extensionImportAuthHosts, setExtensionImportAuthHosts] = useState<string[]>(() => {
    const snap = getExtensionManagerSnapshot();
    return snap.installed?.enabled ? (snap.installed.manifest.importAuthHosts ?? []) : [];
  });
  const [activeProviderId, setActiveProviderId] = useState<string | null>(null);
  const [isDrawerVisible, setIsDrawerVisible] = useState(false);
  const drawerProgress = useRef(new Animated.Value(0)).current;
  const shellDrawerTranslateX = React.useMemo(
    () =>
      drawerProgress.interpolate({
        inputRange: [0, 1],
        outputRange: [0, -width * DRAWER_SHELL_TRANSLATE_RATIO],
        extrapolate: 'clamp',
      }),
    [drawerProgress, width]
  );
  const [availableUpdate, setAvailableUpdate] = useState<RemoteReleaseInfo | null>(null);
  const availableUpdateRef = useRef<RemoteReleaseInfo | null>(null);
  availableUpdateRef.current = availableUpdate;
  const [updateDownloadState, setUpdateDownloadState] = useState<UpdateDownloadState | null>(null);
  const [installedAppVersion, setInstalledAppVersion] = useState<InstalledAppVersion | null>(null);
  const [isUpdateModalVisible, setIsUpdateModalVisible] = useState(false);
  const isUpdateModalVisibleRef = useRef(false);
  isUpdateModalVisibleRef.current = isUpdateModalVisible;
  const [pendingAutoUpdatePrompt, setPendingAutoUpdatePrompt] = useState(false);
  const [autoInstallUpdateOnOpen, setAutoInstallUpdateOnOpen] = useState(false);
  const [isCheckingUpdates, setIsCheckingUpdates] = useState(false);
  const [updateCheckError, setUpdateCheckError] = useState<string | null>(null);
  const lastAutoPromptedKeyRef = useRef<string | null>(null);
  const pendingAutoUpdatePromptKeyRef = useRef<string | null>(null);
  const silentInstallGraceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const updateDownloadStatusRef = useRef<UpdateDownloadState['status']>('idle');
  const updateDownloadStateRef = useRef<UpdateDownloadState | null>(null);
  const isPlaybackActiveForUpdaterRef = useRef(false);
  const isAppMountedRef = useRef(true);
  const autoUpdateCheckInFlightRef = useRef(false);
  const needsUpdateCheckOnReconnectRef = useRef(false);
  const hasOtherModalOpenRef = useRef(false);
  const runAutoUpdateCheckRef = useRef<() => Promise<void>>(async () => {});
  const handleDetectedUpdateRef = useRef<
    (
      release: RemoteReleaseInfo,
      stateOverride?: UpdateDownloadState | null,
      options?: { silentOnly?: boolean }
    ) => Promise<void>
  >(async () => {});
  const [downloadedIds, setDownloadedIds] = useState<Set<string>>(new Set());
  const [favoriteTrackIds, setFavoriteTrackIds] = useState<Set<string>>(new Set());
  const [isCurrentFavorite, setIsCurrentFavorite] = useState(false);
  const [isNowPlayingVisible, setIsNowPlayingVisible] = useState(false);
  const [isMiniDragging, setIsMiniDragging] = useState(false);
  const [morphEpoch, setMorphEpoch] = useState(0);
  const [measuredNavHeight, setMeasuredNavHeight] = useState(66);
  const [safeAreaHeight, setSafeAreaHeight] = useState(windowHeight);
  const [measuredMiniPlayerY, setMeasuredMiniPlayerY] = useState<number | null>(null);
  const androidNavBarInset = useAndroidNavBarInset();
  const isPersistentPlayerEnv = typeof requestAnimationFrame === 'function';
  const navBarHeight = isDesktop ? 0 : measuredNavHeight;
  const effectiveBottomBarHeight = isDesktop ? androidNavBarInset : navBarHeight + androidNavBarInset;
  const defaultCollapseDistance = Math.max(
    200,
    safeAreaHeight - (62 + effectiveBottomBarHeight)
  );
  const collapseDistance =
    measuredMiniPlayerY !== null && measuredMiniPlayerY >= 200
      ? Math.max(defaultCollapseDistance, measuredMiniPlayerY)
      : defaultCollapseDistance;
  const modalTranslateY = useRef(new Animated.Value(defaultCollapseDistance)).current;
  const activeMorphAnimRef = useRef<Animated.CompositeAnimation | null>(null);
  const openMorphRafRef = useRef<number | null>(null);
  const isMiniDraggingRef = useRef(false);
  const isNowPlayingVisibleRef = useRef(isNowPlayingVisible);
  isNowPlayingVisibleRef.current = isNowPlayingVisible;

  useEffect(() => {
    if (
      !isNowPlayingVisible &&
      !isNowPlayingVisibleRef.current &&
      !isMiniDragging &&
      !isMiniDraggingRef.current
    ) {
      modalTranslateY.setValue(collapseDistance);
    }
  }, [collapseDistance, isMiniDragging, isNowPlayingVisible, modalTranslateY]);

  const miniPlayerOpacity = React.useMemo(
    () =>
      modalTranslateY.interpolate({
        inputRange: [collapseDistance - 1.5, collapseDistance],
        outputRange: [0, 1],
        extrapolate: 'clamp',
      }),
    [collapseDistance, modalTranslateY]
  );

  const navBarTranslateY = React.useMemo(
    () =>
      modalTranslateY.interpolate({
        inputRange: [0, collapseDistance],
        outputRange: [navBarHeight, 0],
        extrapolate: 'clamp',
      }),
    [collapseDistance, modalTranslateY, navBarHeight]
  );

  const navBarOpacity = React.useMemo(
    () =>
      modalTranslateY.interpolate({
        inputRange: [0, collapseDistance * 0.12],
        outputRange: [0, 1],
        extrapolate: 'clamp',
      }),
    [collapseDistance, modalTranslateY]
  );

  // Estados dos modais de playlist
  const [isAddToPlaylistVisible, setIsAddToPlaylistVisible] = useState(false);
  const [trackToAddToPlaylist, setTrackToAddToPlaylist] = useState<TrackInput | null>(null);
  const [selectedPlaylistId, setSelectedPlaylistId] = useState<string | null>(null);
  const [isPlaylistDetailVisible, setIsPlaylistDetailVisible] = useState(false);
  const [isQuickCreateVisible, setIsQuickCreateVisible] = useState(false);
  const [quickCreateName, setQuickCreateName] = useState('');
  const [isDevMenuVisible, setIsDevMenuVisible] = useState(false);
  const [isSettingsModalVisible, setIsSettingsModalVisible] = useState(false);
  const isDevMode = useDevMode();
  const authState = useAuthState();
  const prevAuthStatusRef = useRef(authState.status);

  useEffect(() => {
    const prev = prevAuthStatusRef.current;
    prevAuthStatusRef.current = authState.status;
    if (prev === 'authenticated' && authState.status === 'unauthenticated') {
      batchUiUpdates(() => {
        setIsSettingsModalVisible(false);
        setIsDrawerVisible(false);
        setIsNowPlayingVisible(false);
        setIsDevMenuVisible(false);
        // Na primeira execução continua pendente e reaparece após o próximo login
        setOnboardingMode((mode) => (mode === 'replay' ? null : mode));
        pendingAutoUpdatePromptKeyRef.current = null;
        setPendingAutoUpdatePrompt(false);
        setOptimisticTrack(null);
        setRestoredSession(null);
        setQueuePlan(null);
        setPlayerQueue([]);
        setActiveQueueIndex(0);
      });
      // Encerra reprodução e remove a notificação de mídia do Android preservando biblioteca local
      void resetPlayer().catch(() => {});
    }
  }, [authState.status]);

  useEffect(() => {
    if (!isDevMode && isDevMenuVisible) {
      setIsDevMenuVisible(false);
    }
  }, [isDevMode, isDevMenuVisible]);

  // Contexto da lista ativa para auto-advance contínuo e navegação na fila
  const activePlaylistRef = React.useRef<{
    type: 'search' | 'downloads' | 'playlist';
    tracks: PlayableTrack[];
  }>({ type: 'search', tracks: [] });

  // Rastreamento de IDs já enfileirados no player nativo e geração da fila
  const queuedTrackIdsRef = React.useRef<Set<string>>(new Set());
  const inFlightQueueIdsRef = React.useRef<Set<string>>(new Set());
  const permanentlyFailedPlaylistIdsRef = React.useRef<Set<string>>(new Set());
  const queueGenerationRef = React.useRef<number>(0);
  const selectionHandledRef = React.useRef<{ epoch: number; trackId: string } | null>(null);
  // Epoch da seleção cujo início (toque -> play nativo) ainda está em andamento
  const startInFlightEpochRef = React.useRef<number | null>(null);
  // Sincronização de fila adiada por PlaybackActiveTrackChanged durante o início
  const pendingQueueSyncRef = React.useRef(false);
  const postPlayQueueTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const repeatModeRef = React.useRef<RepeatMode>(RepeatMode.Off);

  const clearPostPlayQueueTimer = useCallback(() => {
    if (postPlayQueueTimerRef.current !== null) {
      clearTimeout(postPlayQueueTimerRef.current);
      postPlayQueueTimerRef.current = null;
    }
  }, []);

  const schedulePostPlayQueueWork = useCallback(
    (epoch: number, work: () => void) => {
      clearPostPlayQueueTimer();
      const delayMs = getEffectivePostPlayQueueDelayMs();
      if (delayMs <= 0) {
        if (queueGenerationRef.current === epoch) {
          work();
        }
        return;
      }
      const timer = setTimeout(() => {
        if (postPlayQueueTimerRef.current === timer) {
          postPlayQueueTimerRef.current = null;
        }
        if (queueGenerationRef.current !== epoch) return;
        work();
      }, delayMs);
      (timer as { unref?: () => void }).unref?.();
      postPlayQueueTimerRef.current = timer;
    },
    [clearPostPlayQueueTimer]
  );

  // Hooks oficiais da MediaSession / TrackPlayer nativo
  const playbackState = usePlaybackState();
  const nativeActiveTrack = useActiveTrack();
  const [optimisticTrack, setOptimisticTrack] = useState<Track | null>(null);
  const [restoredSession, setRestoredSession] = useState<PlaybackSessionState | null>(null);

  useEffect(() => {
    if (optimisticTrack && nativeActiveTrack?.id === optimisticTrack.id) {
      setOptimisticTrack(null);
    }
  }, [nativeActiveTrack?.id, optimisticTrack]);
  // Stream interrompido por erro, aguardando rede ou nova tentativa
  const interruptedPlaybackRef = React.useRef<InterruptedPlayback | null>(null);
  const interruptedRetryTimerRef = React.useRef<BackgroundTimerHandle | null>(null);
  const recoverInterruptedPlaybackRef = React.useRef<() => Promise<void>>(async () => {});
  const pendingPlaylistRemainderRef = React.useRef<{
    epoch: number;
    tracks: PlayableTrack[];
    reconnectOnlyTracks: PlayableTrack[];
    retries: number;
    trackRetryCounts: Map<string, number>;
  } | null>(null);
  const playlistRetryTimerRef = React.useRef<BackgroundTimerHandle | null>(null);
  const resumePendingPlaylistRef = React.useRef<
    (options?: { includeReconnectOnly?: boolean }) => Promise<void>
  >(async () => {});
  const playlistEnqueueInFlightRef = React.useRef<{
    epoch: number;
    promise: Promise<void>;
  } | null>(null);
  const resumeQueueAndFillRef = React.useRef<
    (
      epoch: number,
      seedTrack?: { id: string; title?: string; artist?: string },
      options?: { includeReconnectOnly?: boolean }
    ) => Promise<void>
  >(async () => {});
  const refreshUpcomingUrlsRef = React.useRef<() => Promise<void>>(async () => {});
  const fillUpcomingQueueRef = React.useRef<
    (epoch: number, seedTrack: { id: string; title?: string; artist?: string }) => Promise<number>
  >(async () => 0);
  const inFlightQueueFillRef = React.useRef<{
    key: string;
    promise: Promise<number>;
  } | null>(null);
  const awaitingNextTrackRef = React.useRef<{
    epoch: number;
    endedTrackId: string;
    endedAt: number;
    attempts: number;
  } | null>(null);
  const awaitingNextTrackRetryTimerRef = React.useRef<BackgroundTimerHandle | null>(null);
  const advancingEndedQueueRef = React.useRef<boolean>(false);
  const isShuffleActiveRef = React.useRef<boolean>(false);
  const refreshUpcomingUrlsInFlightRef = React.useRef<boolean>(false);
  const lastPlaybackRecoveryRef = React.useRef<{
    epoch: number;
    trackId: string;
    positionSec: number;
    attempts: number;
  } | null>(null);
  const pendingStartMetricRef = React.useRef<{
    trackId: string;
    trackTitle: string;
    source: GenjutsuStartSource;
    startedAt: number;
  } | null>(null);
  const trackArtistsMapRef = React.useRef<Map<string, TrackArtistCredit[]>>(new Map());
  const rememberTrackArtists = React.useCallback((track?: PlayableTrack | null) => {
    if (!track?.id || !('artists' in track) || !Array.isArray(track.artists) || track.artists.length === 0) {
      return;
    }
    const map = trackArtistsMapRef.current;
    if (map.size >= 300 && !map.has(track.id)) {
      const oldestKey = map.keys().next().value;
      if (oldestKey) map.delete(oldestKey);
    }
    map.set(track.id, track.artists);
  }, []);
  const activeTrack: Track | undefined = useMemo(
    () =>
      optimisticTrack ??
      nativeActiveTrack ??
      (restoredSession
        ? {
            id: restoredSession.track.id,
            url: '',
            title: restoredSession.track.title,
            artist: restoredSession.track.artist,
            artwork: restoredSession.track.thumbnailUrl,
            duration: restoredSession.track.duration,
          }
        : undefined),
    [optimisticTrack, nativeActiveTrack, restoredSession]
  );

  const handleBottomDockLayout = useCallback(
    (e: any) => {
      const { y, height: h } = e.nativeEvent.layout;
      if (activeTrack && h >= 100 && y >= 200) {
        setMeasuredMiniPlayerY((prev) =>
          prev === null || Math.abs(prev - y) > 1 ? y : prev
        );
      }
    },
    [activeTrack]
  );

  const [repeatMode, setRepeatModeState] = useState<RepeatMode>(RepeatMode.Off);
  const [isShuffleActive, setIsShuffleActive] = useState<boolean>(false);
  const [volume, setVolumeState] = useState<number>(1.0);

  // Estado reativo da fila do player nativo e un-shuffle imutável
  const [playerQueue, setPlayerQueue] = useState<Track[]>([]);
  const [activeQueueIndex, setActiveQueueIndex] = useState<number>(0);
  // Ordem completa da playlist em execução: a tela mostra a fila inteira enquanto as URLs ainda resolvem
  const queuePlanRef = React.useRef<QueuePlan<PlayableTrack> | null>(null);
  const [queuePlanVersion, refreshQueuePlan] = React.useReducer((v: number) => v + 1, 0);
  const setQueuePlan = (plan: QueuePlan<PlayableTrack> | null) => {
    if (queuePlanRef.current === plan) return;
    queuePlanRef.current = plan;
    originalPlanOrderRef.current = null;
    refreshQueuePlan();
  };
  const originalPlanOrderRef = React.useRef<string[] | null>(null);
  const prevUpcomingByIdRef = React.useRef<Map<string, Track>>(new Map());
  const upcomingEntries = React.useMemo<UpcomingEntry[]>(() => {
    // Cada sincronização traz objetos novos da ponte nativa: reaproveita os iguais para não re-renderizar as linhas
    const prevById = prevUpcomingByIdRef.current;
    const nextById = new Map<string, Track>();
    const entries = buildUpcomingEntries(playerQueue, activeQueueIndex, queuePlanRef.current).map(
      (entry) => {
        const prev = prevById.get(entry.track.id);
        const track = prev && isSameQueueTrack(prev, entry.track) ? prev : entry.track;
        nextById.set(track.id, track);
        return { track, nativeIndex: entry.nativeIndex };
      }
    );
    prevUpcomingByIdRef.current = nextById;
    return entries;
  }, [playerQueue, activeQueueIndex, queuePlanVersion]);
  const prevUpcomingQueueRef = React.useRef<Track[]>([]);
  const upcomingQueue = React.useMemo(() => {
    const next = upcomingEntries.map((e) => e.track);
    const prev = prevUpcomingQueueRef.current;
    if (prev.length === next.length && next.every((t, i) => t === prev[i])) {
      return prev;
    }
    prevUpcomingQueueRef.current = next;
    return next;
  }, [upcomingEntries]);
  // Serializa inserções da playlist com mover/remover/embaralhar do usuário (todas leem índices antes de mutar)
  const queueOpChainRef = React.useRef<Promise<unknown>>(Promise.resolve());
  const runQueueOp = <T,>(op: () => Promise<T>): Promise<T> => {
    const result = queueOpChainRef.current.then(op, op);
    queueOpChainRef.current = result.catch(() => {});
    return result;
  };
  const originalQueueRef = React.useRef<Track[]>([]);
  const [toastMessage, setToastMessage] = useState<string | null>(null);
  const [toastVariant, setToastVariant] = useState<ToastVariant>('success');
  const [isNetworkOffline, setIsNetworkOffline] = useState<boolean>(() => isCurrentlyOffline());
  const [isOfflineBannerDismissed, setIsOfflineBannerDismissed] = useState<boolean>(false);
  const lastOfflineCycleRef = useRef<number>(getNetworkSnapshot().offlineCycleId);
  const lastWeakAlertRef = useRef<number>(getNetworkSnapshot().weakAlertId);
  const [toastHeight, setToastHeight] = useState<number>(DEFAULT_TOAST_HEIGHT);
  const toastLiftY = useRef(new Animated.Value(0)).current;
  const toastLiftAnimRef = useRef<Animated.CompositeAnimation | null>(null);
  const isOfflineBannerVisible = isNetworkOffline && !isOfflineBannerDismissed;
  const isNoProviderBannerVisible =
    !isNetworkOffline &&
    !hasMediaProvider &&
    isExtensionHydrated &&
    extensionRuntimeStatus !== 'loading';
  const noProviderBannerMessage =
    extensionRuntimeStatus === 'disabled'
      ? PAUSED_PROVIDER_TOAST_MESSAGE
      : NO_PROVIDER_TOAST_MESSAGE;
  const effectiveToastMessage =
    toastMessage ??
    (isOfflineBannerVisible
      ? OFFLINE_TOAST_MESSAGE
      : isNoProviderBannerVisible
        ? noProviderBannerMessage
        : null);
  const effectiveToastVariant: ToastVariant = toastMessage
    ? toastVariant
    : isOfflineBannerVisible || isNoProviderBannerVisible
      ? 'offline'
      : 'success';
  // O onboarding mostra os próprios avisos; a faixa cobriria os botões dele
  const isMainToastVisible =
    !isNowPlayingVisible && !isMiniDragging && !onboardingMode && Boolean(effectiveToastMessage);

  const handleDismissToast = useCallback(() => {
    if (toastMessage) {
      setToastMessage(null);
      setToastVariant('success');
    } else if (isOfflineBannerVisible) {
      setIsOfflineBannerDismissed(true);
    } else if (isNoProviderBannerVisible) {
      setIsExtensionModalVisible(true);
    }
  }, [toastMessage, isOfflineBannerVisible, isNoProviderBannerVisible]);

  const revealOfflineBanner = useCallback(() => {
    setToastMessage(null);
    setToastVariant('success');
    setIsOfflineBannerDismissed(false);
  }, []);

  useEffect(() => {
    toastLiftAnimRef.current?.stop();
    const targetY = isMainToastVisible && !isDesktop ? -toastHeight : 0;
    const anim = Animated.timing(toastLiftY, {
      toValue: targetY,
      duration: TOAST_ANIMATION_MS,
      easing: getEaseOutCubic(Easing),
      useNativeDriver: true,
    });
    toastLiftAnimRef.current = anim;
    anim.start();
    return () => {
      toastLiftAnimRef.current?.stop();
    };
  }, [isMainToastVisible, isDesktop, toastHeight, toastLiftY]);
  const showToast = useCallback(
    (msg: string, variant: ToastVariant = 'success') => {
      batchUiUpdates(() => {
        setToastVariant(variant);
        setToastMessage(msg);
      });
    },
    []
  );
  const [isLoadingRadio, setIsLoadingRadio] = useState<boolean>(false);
  const radioContinuationRef = React.useRef<string | undefined>(undefined);

  const isPlaying = playbackState.state === State.Playing;
  const isBuffering =
    playbackState.state === State.Buffering ||
    playbackState.state === State.Loading;

  // Só exibe spinner se o player realmente ficar bloqueado >250 ms sem tocar (nunca sobrepõe State.Playing)
  const isPlayerBusy = !isPlaying && (isBuffering || isLoadingAudio);
  const [showPlayerSpinner, setShowPlayerSpinner] = useState(false);
  useEffect(() => {
    if (!isPlayerBusy) {
      setShowPlayerSpinner(false);
      return;
    }
    const timer = setTimeout(() => {
      setShowPlayerSpinner(true);
    }, PLAYER_SPINNER_DELAY_MS);
    if (timer && typeof (timer as { unref?: () => void }).unref === 'function') {
      (timer as { unref: () => void }).unref();
    }
    return () => clearTimeout(timer);
  }, [isPlayerBusy]);

  const effectiveIsPlaying =
    isPlaying || (Boolean(optimisticTrack) && !showPlayerSpinner);

  /**
   * Sincroniza a fila nativa e o índice ativo com o estado do React
   */
  const syncPlayerQueue = async (): Promise<Track[] | null> => {
    try {
      // Lê fila + índice em paralelo e revalida o espelho JS usado no caminho crítico do toque
      const { queue: q, activeIndex: idx } = await refreshQueueSnapshot();
      batchUiUpdates(() => {
        setPlayerQueue(q);
        setActiveQueueIndex(idx !== undefined && idx >= 0 ? idx : 0);
      });
      return q;
    } catch (err) {
      console.warn('[Queue] Erro ao sincronizar fila nativa:', err);
      return null;
    }
  };

  const clearAwaitingNextTrack = () => {
    awaitingNextTrackRef.current = null;
    if (awaitingNextTrackRetryTimerRef.current) {
      cancelBackgroundTimer(awaitingNextTrackRetryTimerRef.current);
      awaitingNextTrackRetryTimerRef.current = null;
    }
  };

  const resetAwaitingNextTrackBackoff = () => {
    if (awaitingNextTrackRef.current) {
      awaitingNextTrackRef.current.attempts = 0;
    }
    if (awaitingNextTrackRetryTimerRef.current) {
      cancelBackgroundTimer(awaitingNextTrackRetryTimerRef.current);
      awaitingNextTrackRetryTimerRef.current = null;
    }
  };

  const scheduleAwaitingNextTrackRetry = () => {
    const waiting = awaitingNextTrackRef.current;
    if (
      !waiting ||
      isCurrentlyOffline() ||
      !isMediaProviderAvailable() ||
      queueGenerationRef.current !== waiting.epoch ||
      repeatModeRef.current !== RepeatMode.Off ||
      waiting.attempts >= AWAITING_NEXT_TRACK_RETRY_DELAYS_MS.length
    ) {
      return;
    }
    if (awaitingNextTrackRetryTimerRef.current) {
      cancelBackgroundTimer(awaitingNextTrackRetryTimerRef.current);
      awaitingNextTrackRetryTimerRef.current = null;
    }
    const delayMs =
      awaitingNextTrackRetryDelayOverrideMs ??
      AWAITING_NEXT_TRACK_RETRY_DELAYS_MS[waiting.attempts];
    waiting.attempts += 1;
    const expectedEpoch = waiting.epoch;
    awaitingNextTrackRetryTimerRef.current = scheduleBackgroundTimer(() => {
      awaitingNextTrackRetryTimerRef.current = null;
      const current = awaitingNextTrackRef.current;
      if (
        !current ||
        current !== waiting ||
        queueGenerationRef.current !== expectedEpoch ||
        repeatModeRef.current !== RepeatMode.Off ||
        isCurrentlyOffline() ||
        !isMediaProviderAvailable()
      ) {
        return;
      }
      void resumeQueueAndFillRef.current(expectedEpoch);
    }, delayMs);
  };

  /**
   * Aguarda uma resolução de playlist em andamento na mesma época com teto de tempo,
   * evitando que uma playlist presa bloqueie a fila indefinidamente.
   */
  const awaitPlaylistEnqueueIfActive = async (epoch: number): Promise<boolean> => {
    const inFlight = playlistEnqueueInFlightRef.current;
    if (!inFlight || inFlight.epoch !== epoch) return true;
    let timedOut = false;
    let guardTimer: BackgroundTimerHandle | null = null;
    try {
      await Promise.race([
        inFlight.promise,
        new Promise<void>((resolve) => {
          guardTimer = scheduleBackgroundTimer(() => {
            timedOut = true;
            resolve();
          }, PLAYLIST_INFLIGHT_WAIT_TIMEOUT_MS);
        }),
      ]);
      return !timedOut;
    } finally {
      if (guardTimer) cancelBackgroundTimer(guardTimer);
    }
  };

  const hasPendingTimedPlaylistWork = (epoch: number): boolean => {
    if (playlistEnqueueInFlightRef.current?.epoch === epoch) return true;
    const pending = pendingPlaylistRemainderRef.current;
    return Boolean(pending && pending.epoch === epoch && pending.tracks.length > 0);
  };

  /**
   * Se a fila chegou ao fim (PlaybackQueueEnded) e uma próxima faixa acabou de entrar por qualquer
   * caminho, avança uma única vez sem esperar o lote inteiro terminar.
   * Confirma que o player continua em State.Ended para nunca interromper um replay do usuário.
   */
  const tryAdvanceAwaitingNextTrack = async (expectedEpoch?: number): Promise<boolean> => {
    const waiting = awaitingNextTrackRef.current;
    if (!waiting || advancingEndedQueueRef.current) return false;
    if (expectedEpoch !== undefined && waiting.epoch !== expectedEpoch) return false;
    if (queueGenerationRef.current !== waiting.epoch || repeatModeRef.current !== RepeatMode.Off) {
      clearAwaitingNextTrack();
      return false;
    }

    advancingEndedQueueRef.current = true;
    try {
      const [q, activeIdx, pbState] = await Promise.all([
        getQueue().catch(() => [] as Track[]),
        getActiveTrackIndex().catch(() => undefined),
        getPlaybackState().catch(() => null),
      ]);
      if (
        awaitingNextTrackRef.current !== waiting ||
        queueGenerationRef.current !== waiting.epoch ||
        repeatModeRef.current !== RepeatMode.Off
      ) {
        return false;
      }
      // Se o usuário retomou/reproduziu a mesma faixa (ou pausou/parou), nunca interrompe
      if (pbState && pbState.state !== State.Ended) {
        clearAwaitingNextTrack();
        return false;
      }
      if (activeIdx === undefined || activeIdx < 0 || activeIdx >= q.length - 1) {
        return false;
      }
      clearAwaitingNextTrack();
      const advanced = await skipToNext().catch(() => false);
      if (advanced && queueGenerationRef.current === waiting.epoch) {
        await resumePlayer().catch(() => {});
        return true;
      }
      return false;
    } finally {
      advancingEndedQueueRef.current = false;
    }
  };

  /**
   * Pré-carrega e adiciona a próxima faixa à fila nativa sem interromper o áudio ativo
   */
  const preloadAndQueueTrack = async (
    track: PlayableTrack,
    expectedEpoch?: number
  ): Promise<boolean> => {
    if (
      !track ||
      !track.id ||
      queuedTrackIdsRef.current.has(track.id) ||
      inFlightQueueIdsRef.current.has(track.id)
    ) {
      return false;
    }
    inFlightQueueIdsRef.current.add(track.id);
    try {
      const localUri = await getLocalTrackUri(track.id);
      if (
        (expectedEpoch !== undefined && queueGenerationRef.current !== expectedEpoch) ||
        queuedTrackIdsRef.current.has(track.id)
      ) {
        return false;
      }
      if (localUri) {
        queuedTrackIdsRef.current.add(track.id);
        await addTracksToQueue([
          {
            id: track.id,
            url: localUri,
            title: track.title,
            artist: track.artist,
            artwork: track.thumbnailUrl,
            duration: track.duration,
          },
        ]);
        await syncPlayerQueue();
        void tryAdvanceAwaitingNextTrack(expectedEpoch);
        return true;
      }
      if (isLocalDeviceTrackId(track.id)) {
        return false;
      }
      const streamInfo = await getAudioStream(track.id);
      if (
        (expectedEpoch !== undefined && queueGenerationRef.current !== expectedEpoch) ||
        queuedTrackIdsRef.current.has(track.id)
      ) {
        return false;
      }
      const reconciled = await reconcileStreamMetadataAsync(track, streamInfo);
      if (
        (expectedEpoch !== undefined && queueGenerationRef.current !== expectedEpoch) ||
        queuedTrackIdsRef.current.has(track.id)
      ) {
        return false;
      }
      if (reconciled.artist !== track.artist) {
        trackArtistsMapRef.current.delete(track.id);
      } else {
        rememberTrackArtists(track);
      }
      queuedTrackIdsRef.current.add(track.id);
      await addTracksToQueue([
        {
          id: track.id,
          url: buildUnthrottledPlaybackUrl(streamInfo.streamUrl, streamInfo.contentLength),
          title: reconciled.title,
          artist: reconciled.artist,
          artwork: track.thumbnailUrl || streamInfo.thumbnailUrl,
          duration: streamInfo.duration || track.duration,
          userAgent: streamInfo.userAgent,
          headers: streamInfo.headers,
          contentType: streamInfo.mimeType,
        },
      ]);
      await syncPlayerQueue();
      void tryAdvanceAwaitingNextTrack(expectedEpoch);
      return true;
    } catch (err) {
      console.warn('[Queue] Erro ao pré-enfileirar próxima faixa:', err);
      return false;
    } finally {
      inFlightQueueIdsRef.current.delete(track.id);
    }
  };

  const RECOMMENDED_UPCOMING_TARGET = 5;

  /**
   * Preenche as próximas faixas da fila SOMENTE quando não houver nenhuma música na sequência.
   * Fora de playlists ativas (ou ao chegar na última faixa), preenche com pelo menos 5
   * faixas aleatórias relacionadas à música atual, mesmo com o modo Repetir ativado.
   */
  const fillUpcomingQueueIfEmpty = (
    epoch: number,
    seedTrack: { id: string; title?: string; artist?: string }
  ): Promise<number> => {
    const fillKey = `${epoch}:${seedTrack.id}`;
    if (inFlightQueueFillRef.current?.key === fillKey) {
      return inFlightQueueFillRef.current.promise;
    }
    let fillPromise: Promise<number> | null = null;
    fillPromise = (async (): Promise<number> => {
      try {
        const q = await getQueue();
        const idx = await getActiveTrackIndex();
        if (queueGenerationRef.current !== epoch) return 0;

        const upcomingCount =
          idx !== undefined && idx >= 0 ? Math.max(0, q.length - 1 - idx) : 0;
        if (upcomingCount > 0) return 0;

        if (activePlaylistRef.current.type === 'playlist') {
          if (playlistEnqueueInFlightRef.current?.epoch === epoch) {
            const finishedInTime = await awaitPlaylistEnqueueIfActive(epoch);
            if (queueGenerationRef.current !== epoch) return 0;
            const afterQ = await getQueue().catch(() => [] as Track[]);
            const afterIdx = await getActiveTrackIndex().catch(() => undefined);
            const afterUpcoming =
              afterIdx !== undefined && afterIdx >= 0 ? Math.max(0, afterQ.length - 1 - afterIdx) : 0;
            if (afterUpcoming > 0) return 0;
            if (!finishedInTime && awaitingNextTrackRef.current?.epoch !== epoch) return 0;
          }
          // Não injeta rádio enquanto ainda houver faixas da playlist pendentes de resolução/retry
          if (hasPendingTimedPlaylistWork(epoch)) {
            return 0;
          }

          const list = activePlaylistRef.current.tracks;
          const activeIdx = list.findIndex((t) => t.id === seedTrack.id);
          if (activeIdx >= 0 && activeIdx < list.length - 1) {
            const skipIds = new Set<string>(permanentlyFailedPlaylistIdsRef.current);
            const pendingNow = pendingPlaylistRemainderRef.current;
            if (pendingNow?.epoch === epoch) {
              for (const t of pendingNow.reconnectOnlyTracks) {
                if (t?.id) skipIds.add(t.id);
              }
            }
            let addedPlaylist = 0;
            for (let k = activeIdx + 1; k < list.length && addedPlaylist < 2; k += 1) {
              const candidate = list[k];
              if (!candidate?.id || skipIds.has(candidate.id)) continue;
              const added = await preloadAndQueueTrack(candidate, epoch);
              if (added) addedPlaylist += 1;
              if (queueGenerationRef.current !== epoch) return addedPlaylist;
            }
            if (addedPlaylist > 0) return addedPlaylist;
          }
        }

        const seenIds = new Set<string>([
          seedTrack.id,
          ...Array.from(queuedTrackIdsRef.current),
          ...Array.from(inFlightQueueIdsRef.current),
        ]);
        const collectUnique = (items: TrackSummary[] | undefined) => {
          const fresh: TrackSummary[] = [];
          for (const item of items || []) {
            if (!item?.id || seenIds.has(item.id)) continue;
            seenIds.add(item.id);
            fresh.push(item);
          }
          return fresh;
        };

        const radioBatch = await getTrackRadio(
          seedTrack.id,
          radioContinuationRef.current,
          seedTrack.title,
          seedTrack.artist
        );
        if (queueGenerationRef.current !== epoch) return 0;

        // Re-checa se o usuário não inseriu músicas na fila enquanto a recomendação carregava
        const latestQ = await getQueue();
        const latestIdx = await getActiveTrackIndex();
        const latestUpcomingCount =
          latestIdx !== undefined && latestIdx >= 0
            ? Math.max(0, latestQ.length - 1 - latestIdx)
            : 0;
        if (latestUpcomingCount > 0) return 0;

        if (radioBatch.continuationToken) {
          radioContinuationRef.current = radioBatch.continuationToken;
        }

        let pool = collectUnique(radioBatch.tracks);
        let fetchedRelatedFallback = false;
        if (pool.length < RECOMMENDED_UPCOMING_TARGET) {
          fetchedRelatedFallback = true;
          const related = await getRelatedTracks(
            seedTrack.id,
            seedTrack.title,
            seedTrack.artist
          );
          if (queueGenerationRef.current !== epoch) return 0;
          pool = pool.concat(collectUnique(related));
        }

        let addedCount = 0;
        const tryQueueBatch = async (candidates: TrackSummary[]) => {
          const shuffled = shuffleArray(candidates);
          for (const rel of shuffled) {
            if (queueGenerationRef.current !== epoch) return false;
            if (addedCount >= RECOMMENDED_UPCOMING_TARGET) return true;
            const ok = await preloadAndQueueTrack(rel, epoch);
            if (ok) addedCount += 1;
          }
          return true;
        };

        if (!(await tryQueueBatch(pool))) return addedCount;

        if (addedCount < RECOMMENDED_UPCOMING_TARGET && !fetchedRelatedFallback) {
          const related = await getRelatedTracks(
            seedTrack.id,
            seedTrack.title,
            seedTrack.artist
          );
          if (queueGenerationRef.current !== epoch) return addedCount;
          const extra = collectUnique(related);
          if (extra.length > 0) {
            await tryQueueBatch(extra);
          }
        }
        return addedCount;
      } catch (radioErr) {
        console.warn('[Radio] Falha ao autogerar fila infinita:', radioErr);
        return 0;
      } finally {
        if (inFlightQueueFillRef.current?.promise === fillPromise) {
          inFlightQueueFillRef.current = null;
        }
      }
    })();
    inFlightQueueFillRef.current = { key: fillKey, promise: fillPromise };
    return fillPromise;
  };
  fillUpcomingQueueRef.current = fillUpcomingQueueIfEmpty;

  /**
   * Serializa a retomada da playlist pendente antes de acionar o preenchimento genérico de fila,
   * evitando duplicatas na reconexão, impedindo rádio no meio de playlists em resolução e
   * reagendando nova tentativa com backoff caso o fim da fila falhe temporariamente.
   */
  const resumeQueueAndFillIfNeeded = async (
    epoch: number,
    seedTrack?: { id: string; title?: string; artist?: string },
    options?: { includeReconnectOnly?: boolean }
  ): Promise<void> => {
    if (isCurrentlyOffline() || !isMediaProviderAvailable()) return;
    if (queueGenerationRef.current !== epoch) return;

    let playlistFinishedInTime = true;
    if (playlistEnqueueInFlightRef.current?.epoch === epoch) {
      playlistFinishedInTime = await awaitPlaylistEnqueueIfActive(epoch);
      if (queueGenerationRef.current !== epoch) return;
    }

    const pendingPl = pendingPlaylistRemainderRef.current;
    const hasPendingPlaylistToResume = Boolean(
      pendingPl &&
        pendingPl.epoch === epoch &&
        (pendingPl.tracks.length > 0 ||
          (options?.includeReconnectOnly && pendingPl.reconnectOnlyTracks.length > 0))
    );
    if (hasPendingPlaylistToResume) {
      await resumePendingPlaylistRef.current({
        includeReconnectOnly: Boolean(options?.includeReconnectOnly),
      });
      if (queueGenerationRef.current !== epoch) return;
    }

    if (await tryAdvanceAwaitingNextTrack(epoch)) {
      return;
    }

    const [q, idx] = await Promise.all([
      getQueue().catch(() => [] as Track[]),
      getActiveTrackIndex().catch(() => undefined),
    ]);
    if (queueGenerationRef.current !== epoch) return;
    const hasUpcoming = idx !== undefined && idx >= 0 && q.length - 1 - idx > 0;
    const playlistStillPending = hasPendingTimedPlaylistWork(epoch) && playlistFinishedInTime;
    if (!hasUpcoming && !playlistStillPending) {
      const active =
        seedTrack ??
        (await getActiveTrack().catch(() => undefined)) ??
        (idx !== undefined && idx >= 0 ? q[idx] : undefined);
      if (active?.id && queueGenerationRef.current === epoch) {
        await fillUpcomingQueueRef.current(epoch, {
          id: active.id,
          title: active.title,
          artist: active.artist,
        });
      }
    }

    if (queueGenerationRef.current === epoch) {
      const advanced = await tryAdvanceAwaitingNextTrack(epoch);
      if (
        !advanced &&
        awaitingNextTrackRef.current?.epoch === epoch &&
        !isCurrentlyOffline() &&
        isMediaProviderAvailable()
      ) {
        scheduleAwaitingNextTrackRetry();
      }
    }
  };
  resumeQueueAndFillRef.current = resumeQueueAndFillIfNeeded;

  /**
   * Inicia explicitamente a Rádio da Música atual: substitui a fila futura por 20+ faixas similares
   * sem interromper a reprodução da faixa atual.
   */
  const handleStartTrackRadio = async () => {
    if (!activeTrack || isLoadingRadio) return;
    if (!nativeActiveTrack && restoredSession) {
      const resumed = await resumeRestoredSession(restoredSession);
      if (!resumed) return;
    }
    const radioEpoch = ++queueGenerationRef.current;
    clearAwaitingNextTrack();
    permanentlyFailedPlaylistIdsRef.current.clear();
    inFlightQueueIdsRef.current.clear();
    setIsLoadingRadio(true);
    try {
      const radioRes = await getTrackRadio(
        activeTrack.id,
        undefined,
        activeTrack.title,
        activeTrack.artist
      );
      if (queueGenerationRef.current !== radioEpoch) return;
      radioContinuationRef.current = radioRes.continuationToken;
      if (radioRes.tracks.length > 0) {
        setQueuePlan(null);
        await replaceUpcomingQueue([]);
        queuedTrackIdsRef.current = new Set([activeTrack.id]);
        activePlaylistRef.current = {
          type: 'search',
          tracks: radioRes.tracks,
        };
        const initialBatch = radioRes.tracks.slice(0, 5);
        for (const t of initialBatch) {
          if (queueGenerationRef.current !== radioEpoch) return;
          await preloadAndQueueTrack(t, radioEpoch);
        }
        await syncPlayerQueue();
        setToastMessage(`Rádio iniciada • ${radioRes.tracks.length} faixas similares`);
      }
    } catch (err) {
      console.warn('[Radio] Erro ao iniciar Rádio da Música:', err);
    } finally {
      setIsLoadingRadio(false);
      void resumeQueuePlan(radioEpoch);
    }
  };

  /**
   * Inicia explicitamente a Rádio do Artista: substitui a fila futura pelo mix do artista
   * sem interromper a música atual.
   */
  const handleStartArtistRadio = async (
    artistName: string,
    channelId?: string,
    sourceTrackTitle?: string
  ) => {
    if (!artistName || isLoadingRadio) return;
    if (!nativeActiveTrack && restoredSession) {
      const resumed = await resumeRestoredSession(restoredSession);
      if (!resumed) return;
    }
    const radioEpoch = ++queueGenerationRef.current;
    clearAwaitingNextTrack();
    permanentlyFailedPlaylistIdsRef.current.clear();
    inFlightQueueIdsRef.current.clear();
    setIsLoadingRadio(true);
    try {
      const radioRes = await getArtistRadio(
        artistName,
        channelId,
        sourceTrackTitle
      );
      if (queueGenerationRef.current !== radioEpoch) return;
      radioContinuationRef.current = radioRes.continuationToken;
      if (radioRes.tracks.length > 0) {
        setQueuePlan(null);
        await replaceUpcomingQueue([]);
        queuedTrackIdsRef.current = new Set(activeTrack ? [activeTrack.id] : []);
        activePlaylistRef.current = {
          type: 'search',
          tracks: radioRes.tracks,
        };
        const initialBatch = radioRes.tracks.slice(0, 5);
        for (const t of initialBatch) {
          if (queueGenerationRef.current !== radioEpoch) return;
          await preloadAndQueueTrack(t, radioEpoch);
        }
        await syncPlayerQueue();
        setToastMessage(`${radioRes.title} iniciada`);
      }
    } catch (err) {
      console.warn('[Radio] Erro ao iniciar Rádio do Artista:', err);
    } finally {
      setIsLoadingRadio(false);
      void resumeQueuePlan(radioEpoch);
    }
  };

  // Monitora mudança de faixa ativa para registrar histórico (adiado para não disputar com o 1º frame) e manter fila
  useEffect(() => {
    if (!nativeActiveTrack) return;

    const historyTrack = {
      id: nativeActiveTrack.id,
      title: nativeActiveTrack.title || 'Música',
      artist: nativeActiveTrack.artist || 'Artista',
      duration: nativeActiveTrack.duration || 0,
      thumbnailUrl:
        typeof nativeActiveTrack.artwork === 'string' ? nativeActiveTrack.artwork : '',
    };
    const persistHistory = () => {
      recordPlaybackHistory(historyTrack)
        .then(() => loadDiscoveryHome({ skipNetwork: true }))
        .catch(() => { });
    };

    const historyDelayMs = getEffectivePostPlayQueueDelayMs();
    let historyTimer: ReturnType<typeof setTimeout> | null = null;
    if (historyDelayMs <= 0) {
      persistHistory();
    } else {
      historyTimer = setTimeout(persistHistory, historyDelayMs);
      if (historyTimer && typeof (historyTimer as { unref?: () => void }).unref === 'function') {
        (historyTimer as { unref: () => void }).unref();
      }
    }

    const currentEpoch = queueGenerationRef.current;
    const handled = selectionHandledRef.current;
    if (
      handled &&
      handled.epoch === currentEpoch &&
      handled.trackId === nativeActiveTrack.id
    ) {
      selectionHandledRef.current = null;
      return () => {
        if (historyTimer) clearTimeout(historyTimer);
      };
    }

    void fillUpcomingQueueIfEmpty(currentEpoch, {
      id: nativeActiveTrack.id,
      title: nativeActiveTrack.title,
      artist: nativeActiveTrack.artist,
    });

    return () => {
      if (historyTimer) clearTimeout(historyTimer);
    };
  }, [nativeActiveTrack?.id]);

  const lastSavedSessionRef = React.useRef<{ trackId: string; position: number } | null>(null);
  const hasHydratedQueueRef = React.useRef<boolean>(false);
  const syncedCompletedIdsRef = React.useRef<Set<string>>(new Set());
  const reportedDownloadErrorMapRef = React.useRef<Map<string, string>>(new Map());

  // Persistência periódica de sessão (TASK-006)
  useEffect(() => {
    if (!nativeActiveTrack) return;
    const sessionTimer = setInterval(async () => {
      try {
        const progress = await getProgress();
        const positionSec = progress.position || 0;
        const lastSaved = lastSavedSessionRef.current;
        if (
          lastSaved &&
          lastSaved.trackId === nativeActiveTrack.id &&
          Math.abs(positionSec - lastSaved.position) < 2
        ) {
          return;
        }
        await savePlaybackSession({
          track: {
            id: nativeActiveTrack.id,
            title: nativeActiveTrack.title || 'Música',
            artist: nativeActiveTrack.artist || 'Artista',
            duration: nativeActiveTrack.duration || 0,
            thumbnailUrl:
              typeof nativeActiveTrack.artwork === 'string' ? nativeActiveTrack.artwork : '',
          },
          positionSec,
          playlistContext: {
            type: activePlaylistRef.current.type,
          },
          savedAt: Date.now(),
        });
        lastSavedSessionRef.current = {
          trackId: nativeActiveTrack.id,
          position: positionSec,
        };
      } catch {
        // ignore
      }
    }, 5000);
    if (sessionTimer && typeof (sessionTimer as any).unref === 'function') {
      (sessionTimer as any).unref();
    }
    return () => clearInterval(sessionTimer);
  }, [nativeActiveTrack?.id]);

  // Auto-dismiss do toast transitório (o banner 'offline' permanece fixo até reconectar ou dispensar)
  useEffect(() => {
    if (!toastMessage) return;
    const timeoutMs =
      toastMessage === EXIT_PROMPT_MESSAGE
        ? EXIT_PROMPT_MS
        : toastVariant === 'error'
          ? 4500
          : toastVariant === 'warning'
            ? 4000
            : 3000;
    const timer = setTimeout(() => {
      setToastMessage(null);
      setToastVariant('success');
    }, timeoutMs);
    if (timer && typeof (timer as any).unref === 'function') {
      (timer as any).unref();
    }
    return () => clearTimeout(timer);
  }, [toastMessage, toastVariant]);

  const clearSilentGraceFallbackTimer = useCallback(() => {
    if (silentInstallGraceTimerRef.current !== null) {
      clearTimeout(silentInstallGraceTimerRef.current);
      silentInstallGraceTimerRef.current = null;
    }
  }, []);

  const scheduleSilentGraceFallbackTimer = useCallback(
    (release: RemoteReleaseInfo, state: UpdateDownloadState, delayMs: number) => {
      clearSilentGraceFallbackTimer();
      const timer = setTimeout(() => {
        silentInstallGraceTimerRef.current = null;
        if (!isAppMountedRef.current) return;
        const latestState = updateDownloadStateRef.current ?? state;
        if (latestState.status !== 'ready') return;
        const target =
          releaseFromDownloadState(latestState) ?? availableUpdateRef.current ?? release;
        void handleDetectedUpdateRef.current(target, latestState);
      }, delayMs);
      if (timer && typeof (timer as any).unref === 'function') {
        (timer as any).unref();
      }
      silentInstallGraceTimerRef.current = timer;
    },
    [clearSilentGraceFallbackTimer]
  );

  const markUpdatePrompted = useCallback(
    (release: RemoteReleaseInfo | null | undefined, state?: UpdateDownloadState | null) => {
      const effectiveState = state ?? updateDownloadStateRef.current;
      const stage =
        effectiveState?.status === 'ready' &&
        release &&
        effectiveState.versionName &&
        normalizeVersionName(effectiveState.versionName) ===
          normalizeVersionName(release.versionName)
          ? 'ready'
          : 'available';
      pendingAutoUpdatePromptKeyRef.current = null;
      setPendingAutoUpdatePrompt(false);
      const key = getUpdatePromptKey(release, stage);
      if (key) {
        lastAutoPromptedKeyRef.current = key;
      }
    },
    []
  );

  const queueAutoUpdatePrompt = useCallback(
    (release?: RemoteReleaseInfo | null, stage: 'available' | 'ready' = 'available') => {
      const target = release ?? availableUpdateRef.current;
      const key = getUpdatePromptKey(target, stage);
      if (!key) return;
      if (lastAutoPromptedKeyRef.current === key) return;
      if (isUpdateModalVisibleRef.current) {
        lastAutoPromptedKeyRef.current = key;
        return;
      }
      if (hasOtherModalOpenRef.current) {
        pendingAutoUpdatePromptKeyRef.current = key;
        setPendingAutoUpdatePrompt(true);
      } else {
        pendingAutoUpdatePromptKeyRef.current = null;
        lastAutoPromptedKeyRef.current = key;
        setIsUpdateModalVisible(true);
      }
    },
    []
  );

  const handleDetectedUpdate = useCallback(
    async (
      release: RemoteReleaseInfo,
      stateOverride?: UpdateDownloadState | null,
      options?: { silentOnly?: boolean }
    ) => {
      const currentState = stateOverride ?? updateDownloadStateRef.current;
      const targetVersion = normalizeVersionName(release.versionName);
      const stateVersion = currentState?.versionName
        ? normalizeVersionName(currentState.versionName)
        : '';
      const isSameVersion = Boolean(targetVersion && stateVersion && targetVersion === stateVersion);

      if (currentState?.status === 'downloading') {
        return;
      }

      if (isSameVersion && currentState?.status === 'ready') {
        const allowed = await canRequestPackageInstalls().catch(() => false);
        if (!isAppMountedRef.current) return;
        if (currentState.silentDownload && isEligibleForSilentInstall(release, currentState, allowed)) {
          if (AppState.currentState !== 'active' && !isPlaybackActiveForUpdaterRef.current) {
            void scheduleSilentUpdateInstall();
          } else if (AppState.currentState === 'active' && currentState.updatedAt > 0) {
            const remainingMs = Math.min(
              SILENT_INSTALL_GRACE_MS,
              Math.max(1, SILENT_INSTALL_GRACE_MS - (Date.now() - currentState.updatedAt))
            );
            scheduleSilentGraceFallbackTimer(release, currentState, remainingMs);
          }
          return;
        }
        clearSilentGraceFallbackTimer();
        if (!options?.silentOnly) {
          queueAutoUpdatePrompt(release, 'ready');
        }
        return;
      }

      if (
        supportsBackgroundUpdateDownload() &&
        (await canAutoDownloadOnCurrentNetwork(getConnectionType()))
      ) {
        if (!isAppMountedRef.current) return;
        const started = await startBackgroundUpdateDownload(release, { silent: true }).catch(
          () => false
        );
        if (started === true) {
          return;
        }
      }

      if (!options?.silentOnly) {
        queueAutoUpdatePrompt(release, 'available');
      }
    },
    [clearSilentGraceFallbackTimer, queueAutoUpdatePrompt, scheduleSilentGraceFallbackTimer]
  );
  handleDetectedUpdateRef.current = handleDetectedUpdate;

  const runAutoUpdateCheck = useCallback(async () => {
    if (autoUpdateCheckInFlightRef.current) return;
    if (isCurrentlyOffline()) {
      needsUpdateCheckOnReconnectRef.current = true;
      return;
    }
    autoUpdateCheckInFlightRef.current = true;
    try {
      const res = await checkForAppUpdate();
      if (!isAppMountedRef.current) return;
      setInstalledAppVersion(res.installed);
      if (res.status === 'update_available') {
        needsUpdateCheckOnReconnectRef.current = false;
        setAvailableUpdate(res.release);
        await handleDetectedUpdate(res.release);
      } else if (res.status === 'up_to_date') {
        needsUpdateCheckOnReconnectRef.current = false;
        if (res.release) {
          setAvailableUpdate(null);
        }
      } else if (res.status === 'error') {
        needsUpdateCheckOnReconnectRef.current = true;
      } else {
        needsUpdateCheckOnReconnectRef.current = false;
      }
    } catch {
      needsUpdateCheckOnReconnectRef.current = true;
    } finally {
      autoUpdateCheckInFlightRef.current = false;
    }
  }, [handleDetectedUpdate]);
  runAutoUpdateCheckRef.current = runAutoUpdateCheck;

  const isPlaybackActiveForUpdater = Boolean(effectiveIsPlaying || isBuffering);
  isPlaybackActiveForUpdaterRef.current = isPlaybackActiveForUpdater;
  useEffect(() => {
    notifyUpdaterPlaybackActive(isPlaybackActiveForUpdater);
  }, [isPlaybackActiveForUpdater]);

  // Monitoramento contínuo de conectividade (NetInfo + telemetria passiva HTTP/Player)
  useEffect(() => {
    const syncSnapshot = (snap: ReturnType<typeof getNetworkSnapshot>) => {
      const offlineNow = snap.status === 'offline';
      setIsNetworkOffline(offlineNow);

      if (offlineNow && snap.offlineCycleId !== lastOfflineCycleRef.current) {
        lastOfflineCycleRef.current = snap.offlineCycleId;
        setIsOfflineBannerDismissed(false);
      }

      if (!offlineNow && snap.reconnected) {
        setIsOfflineBannerDismissed(false);
        showToast(RECONNECTED_TOAST_MESSAGE, 'success');
        resetAwaitingNextTrackBackoff();
        const recoveryPromise = interruptedPlaybackRef.current
          ? ((interruptedPlaybackRef.current.attempts = 0),
            recoverInterruptedPlaybackRef.current())
          : Promise.resolve();
        void recoveryPromise
          .catch(() => {})
          .finally(() => {
            void refreshUpcomingUrlsRef.current();
          });
        // Serializa playlist pendente (incluindo erros desconhecidos) antes do preenchimento de fila
        void resumeQueueAndFillRef.current(queueGenerationRef.current, undefined, {
          includeReconnectOnly: true,
        });
        void syncSessionOnResume();
        void ensureDefaultExtensionInstalledIfNeeded();
        if (needsUpdateCheckOnReconnectRef.current) {
          void runAutoUpdateCheck();
        }
      }

      if (snap.status === 'weak' && snap.weakAlertId > lastWeakAlertRef.current) {
        lastWeakAlertRef.current = snap.weakAlertId;
        showToast(WEAK_CONNECTION_TOAST_MESSAGE, 'warning');
      }
    };

    const unsubscribe = subscribeNetworkStatus(syncSnapshot);
    syncSnapshot(getNetworkSnapshot());

    // Ao trocar de rede real (ex.: Wi-Fi <-> 5G), renova as próximas URLs assinadas na fila nativa
    let lastRealConnType = getConnectionType();
    const isRealConn = (t: string) => Boolean(t) && t !== 'unknown' && t !== 'none';
    const unsubscribeConn = subscribeConnectionType((nextType) => {
      if (isRealConn(nextType)) {
        if (isRealConn(lastRealConnType) && lastRealConnType !== nextType) {
          void refreshUpcomingUrlsRef.current();
        }
        lastRealConnType = nextType;
        if (availableUpdateRef.current && updateDownloadStatusRef.current === 'idle') {
          void handleDetectedUpdateRef.current(availableUpdateRef.current, undefined, {
            silentOnly: true,
          });
        }
      }
    });

    const unsubscribeSilentReconnect = subscribeSilentReconnect(() => {
      if (isCurrentlyOffline()) return;
      if (interruptedPlaybackRef.current && !interruptedPlaybackRef.current.inFlight) {
        interruptedPlaybackRef.current.attempts = 0;
        interruptedPlaybackRef.current.interruptedAt = Date.now();
        void recoverInterruptedPlaybackRef.current();
      }
      if (awaitingNextTrackRef.current) {
        resetAwaitingNextTrackBackoff();
        void resumeQueueAndFillRef.current(queueGenerationRef.current, undefined, {
          includeReconnectOnly: true,
        });
      }
    });

    return () => {
      unsubscribe();
      unsubscribeConn();
      unsubscribeSilentReconnect();
    };
  }, [showToast, runAutoUpdateCheck]);

  // Telemetria passiva de buffering contínuo em streams remotos, pausa do pre-warmer e watchdog de trava
  useEffect(() => {
    const isRemoteActive =
      typeof nativeActiveTrack?.url === 'string' &&
      /^https?:\/\//i.test(nativeActiveTrack.url);
    reportRemoteBuffering(Boolean(isBuffering && isRemoteActive));
    setGenjutsuPlaybackBuffering(isBuffering);

    let stallTimer: BackgroundTimerHandle | null = null;
    if (isBuffering && isRemoteActive && nativeActiveTrack?.id) {
      const watchedTrack = nativeActiveTrack;
      const watchedEpoch = queueGenerationRef.current;
      const watchdogMs =
        bufferingStallWatchdogOverrideMs ?? DEFAULT_BUFFERING_STALL_WATCHDOG_MS;
      let startPosition = -1;
      void getProgress()
        .then((p) => {
          startPosition = p?.position ?? 0;
        })
        .catch(() => {
          startPosition = 0;
        });

      stallTimer = scheduleBackgroundTimer(() => {
        stallTimer = null;
        if (
          queueGenerationRef.current !== watchedEpoch ||
          interruptedPlaybackRef.current?.inFlight ||
          isCurrentlyOffline()
        ) {
          return;
        }
        void Promise.all([
          getActiveTrack().catch(() => undefined),
          getPlayWhenReady().catch(() => false),
          getProgress().catch(() => null),
        ]).then(([currentTrack, playWhenReady, progress]) => {
          if (
            queueGenerationRef.current !== watchedEpoch ||
            !playWhenReady ||
            !currentTrack ||
            currentTrack.id !== watchedTrack.id ||
            interruptedPlaybackRef.current?.inFlight ||
            isCurrentlyOffline()
          ) {
            return;
          }
          const currentPos = progress?.position ?? 0;
          const baselinePos = startPosition >= 0 ? startPosition : currentPos;
          // Se a posição não avançou nada durante o watchdog inteiro, renova o stream sem perder a fila
          if (Math.abs(currentPos - baselinePos) < 0.5) {
            console.warn(
              `[App] Buffering travado há ${watchdogMs}ms em ${currentTrack.id} (${currentPos.toFixed(1)}s) — acionando recuperação.`
            );
            registerInterruptedPlayback(
              currentTrack,
              watchedEpoch,
              currentPos,
              'buffering-stall-timeout'
            );
          }
        });
      }, watchdogMs);
    }

    return () => {
      reportRemoteBuffering(false);
      if (stallTimer) cancelBackgroundTimer(stallTimer);
    };
  }, [isBuffering, nativeActiveTrack?.id, nativeActiveTrack?.url]);

  // Cronometragem TTFA (Tap -> 1º Som) para observabilidade do Genjutsu.
  // O timestamp é capturado direto no listener do evento nativo (fora do ciclo de render do React);
  // a validação da faixa ativa é assíncrona e não altera o instante medido.
  const showToastRef = React.useRef(showToast);
  showToastRef.current = showToast;

  /**
   * Registra o TTFA fora do Modo Dev usando a aceitação do play nativo.
   * Em Modo Dev, o toast e `lastStart` aguardam `startFirstAudioProbe` retrocalcular o 1º áudio real.
   */
  const reportNativeStartMetric = (trackId: string, resolvedAt: number) => {
    const pending = pendingStartMetricRef.current;
    if (!pending || pending.trackId !== trackId) return;
    if (isDevModeEnabled()) return;
    pendingStartMetricRef.current = null;
    const ttfaMs = Math.max(0, resolvedAt - pending.startedAt);
    recordStartMetric({
      source: pending.source,
      ttfaMs,
      trackId: pending.trackId,
      trackTitle: pending.trackTitle,
    });
  };

  useEffect(() => {
    invalidateQueueMirror();
    const unsubscribe = subscribePlaybackStateEvents((state, at) => {
      markPlaybackStateForTimeline(state, at);
      if (state === State.Paused) {
        clearAwaitingNextTrack();
        if (playlistRetryTimerRef.current) {
          cancelBackgroundTimer(playlistRetryTimerRef.current);
          playlistRetryTimerRef.current = null;
        }
        if (interruptedPlaybackRef.current?.manualPlayRequested) {
          interruptedPlaybackRef.current.cancelledByPause = true;
          clearInterruptedPlayback();
        } else if (interruptedRetryTimerRef.current) {
          cancelBackgroundTimer(interruptedRetryTimerRef.current);
          interruptedRetryTimerRef.current = null;
        }
        return;
      }
      if (state === State.Stopped || state === State.None) {
        clearAwaitingNextTrack();
        clearInterruptedPlayback();
        if (pendingPlaylistRemainderRef.current) setQueuePlan(null);
        clearPendingPlaylistRemainder();
        return;
      }
      if (state === State.Error) {
        endPlaybackStartWindow();
        return;
      }
      if (state !== State.Playing) return;
      // Voltou a tocar (recuperação ou Play do usuário): cancela tentativas e timers pendentes
      clearInterruptedPlayback();
      // Se a mesma faixa voltou a tocar após PlaybackQueueEnded (replay), cancela espera de avanço;
      // confirma com getPlaybackState() para ignorar evento Playing atrasado anterior ao fim da fila.
      const waitingAtPlay = awaitingNextTrackRef.current;
      if (waitingAtPlay && !advancingEndedQueueRef.current) {
        void getPlaybackState()
          .then((pbState) => {
            if (
              pbState?.state === State.Playing &&
              awaitingNextTrackRef.current === waitingAtPlay
            ) {
              clearAwaitingNextTrack();
            }
          })
          .catch(() => {});
      }
      // Libera head-chunks adiados e o pre-warmer assim que o áudio começa
      endPlaybackStartWindow();
      if (isDevModeEnabled()) {
        // Retrocalcula o 1º áudio real a partir de getProgress() e atualiza toast/métrica sem atraso de render
        startFirstAudioProbe({
          getProgress,
          fetchProxyLog: getProxyRequestLog,
          onComplete: (timeline) => {
            if (!isDevModeEnabled()) return;
            const pending = pendingStartMetricRef.current;
            if (pending && pending.trackId !== timeline.trackId) return;
            const targetAt =
              timeline.status === 'done'
                ? timeline.marks.first_audio
                : timeline.marks.native_resolved;
            if (targetAt === undefined) return;
            pendingStartMetricRef.current = null;
            const originAt = timeline.pressInAt ?? timeline.tapAt;
            const ttfaMs = Math.max(0, Math.round(targetAt - originAt));
            recordStartMetric({
              source: timeline.source ?? pending?.source ?? 'network_miss',
              ttfaMs,
              trackId: timeline.trackId,
              trackTitle: timeline.trackTitle,
            });
            showToastRef.current(`Início em ${ttfaMs} ms`, 'info');
          },
        });
      }
    });
    return () => {
      unsubscribe();
      invalidateQueueMirror();
    };
  }, []);

  // Log de requisições do micro-proxy nativo apenas com Modo Desenvolvedor ativo
  useEffect(() => {
    setGenjutsuRequestLogEnabled(isDevMode);
  }, [isDevMode]);

  const clearInterruptedPlayback = () => {
    interruptedPlaybackRef.current = null;
    if (interruptedRetryTimerRef.current) {
      cancelBackgroundTimer(interruptedRetryTimerRef.current);
      interruptedRetryTimerRef.current = null;
    }
  };

  const showInterruptedRetryMessage = (pending: InterruptedPlayback) => {
    if (pending.attempts <= INTERRUPTED_RETRY_DELAYS_MS.length) {
      setErrorMessage(INTERRUPTED_RETRYING_MESSAGE);
      return;
    }
    // O próximo Play do usuário começa um ciclo novo, renovando a URL
    lastPlaybackRecoveryRef.current = null;
    setErrorMessage(INTERRUPTED_GAVE_UP_MESSAGE);
  };

  const scheduleInterruptedRetry = (pending: InterruptedPlayback) => {
    // Sem rede quem retoma é o evento de reconexão; esgotadas as tentativas, reconexão ou Play
    if (isCurrentlyOffline() || pending.attempts > INTERRUPTED_RETRY_DELAYS_MS.length) return;
    if (interruptedRetryTimerRef.current) {
      cancelBackgroundTimer(interruptedRetryTimerRef.current);
    }
    const delayMs =
      interruptedRetryDelayOverrideMs ?? INTERRUPTED_RETRY_DELAYS_MS[pending.attempts - 1];
    interruptedRetryTimerRef.current = scheduleBackgroundTimer(() => {
      interruptedRetryTimerRef.current = null;
      void recoverInterruptedPlaybackRef.current();
    }, delayMs);
  };

  /**
   * Registra a interrupção de um stream e inicia a recuperação. Um novo erro sem avanço na mesma faixa
   * conta como falha da recuperação anterior: espera e tenta de novo se for rede, ou baixa a faixa se
   * o servidor estiver recusando o stream.
   */
  const registerInterruptedPlayback = (
    track: Track,
    epoch: number,
    positionSec: number,
    errorCode: string,
    options?: { manualPlay?: boolean; errorMessage?: string }
  ) => {
    const manualPlay = Boolean(options?.manualPlay);
    const errorMsg = options?.errorMessage ?? '';
    const last = lastPlaybackRecoveryRef.current;
    const failedWithoutProgress =
      !manualPlay &&
      last !== null &&
      last.epoch === epoch &&
      last.trackId === track.id &&
      Math.abs(positionSec - last.positionSec) <= RECOVERY_PROGRESS_SEC;
    const isLocalProxySource =
      typeof track.url === 'string' && track.url.startsWith('http://127.0.0.1:');
    const isTransientHttpStatus = /\b(?:408|429|500|502|503|504)\b/.test(errorMsg);
    const isTransientNetworkError =
      manualPlay ||
      isLocalProxySource ||
      isTransientHttpStatus ||
      isExtensionRateLimitedRecently() ||
      errorCode === 'manual-retry' ||
      errorCode === 'buffering-stall-timeout' ||
      errorCode.includes('network-connection') ||
      errorCode.includes('io-unspecified') ||
      errorCode.includes('timeout');

    clearInterruptedPlayback();
    const pending: InterruptedPlayback = {
      track,
      epoch,
      interruptedAt: Date.now(),
      attempts: failedWithoutProgress ? last.attempts + 1 : 0,
      useDownload: !manualPlay && failedWithoutProgress && !isTransientNetworkError,
      inFlight: false,
      manualPlayRequested: manualPlay,
      cancelledByPause: false,
    };
    interruptedPlaybackRef.current = pending;

    if (isCurrentlyOffline()) {
      revealOfflineBanner();
    }
    if (failedWithoutProgress && isTransientNetworkError) {
      if (!isCurrentlyOffline()) {
        showInterruptedRetryMessage(pending);
      }
      scheduleInterruptedRetry(pending);
      return;
    }
    void recoverInterruptedPlaybackRef.current();
  };

  /** Retoma a faixa interrompida na mesma posição, trocando só a fonte dela e mantendo a fila. */
  const recoverInterruptedPlayback = async () => {
    const pending = interruptedPlaybackRef.current;
    if (!pending || pending.inFlight) return;
    const { track, epoch } = pending;
    const isStale = () =>
      interruptedPlaybackRef.current !== pending || queueGenerationRef.current !== epoch;

    // Depois de muito tempo parado, a música não volta sozinha: fila e posição ficam prontas para o Play
    if (isStale() || Date.now() - pending.interruptedAt > INTERRUPTED_AUTO_RESUME_MAX_MS) {
      clearInterruptedPlayback();
      return;
    }

    pending.inFlight = true;
    try {
      const artwork = typeof track.artwork === 'string' ? track.artwork : '';
      let source: Parameters<typeof replaceActiveTrackSource>[0];
      const localUri = await getLocalTrackUri(track.id).catch(() => null);
      if (isStale()) return;

      if (localUri) {
        source = {
          id: track.id,
          url: localUri,
          title: track.title || 'Música',
          artist: track.artist || 'Artista',
          artwork,
          duration: track.duration,
        };
      } else {
        if (isCurrentlyOffline()) return;
        if (!isMediaProviderAvailable()) {
          clearInterruptedPlayback();
          showToast('Conecte uma fonte de músicas para reproduzir faixas online', 'warning');
          return;
        }

        if (typeof track.url === 'string' && track.url.startsWith('http://127.0.0.1:')) {
          invalidateCachedHead(track.id);
        }
        invalidateStreamCache(track.id);
        const streamInfo = await getAudioStream(track.id);
        if (isStale()) return;
        const reconciled = await reconcileStreamMetadataAsync(track, streamInfo);
        if (isStale()) return;

        if (pending.useDownload) {
          setErrorMessage(null);
          showToast('Ajustando o áudio para continuar tocando...', 'info');
          const cached = await downloadTrackToTempCache(
            {
              id: track.id,
              title: reconciled.title || track.title || 'Música',
            },
            streamInfo.streamUrl,
            streamInfo.headers ??
              (streamInfo.userAgent ? { 'User-Agent': streamInfo.userAgent } : undefined),
            { shouldAbort: isStale }
          );
          if (isStale()) return;
          source = {
            id: track.id,
            url: cached.localAudioUri,
            title: reconciled.title || track.title || 'Música',
            artist: reconciled.artist || track.artist || 'Artista',
            artwork: artwork || streamInfo.thumbnailUrl,
            duration: streamInfo.duration || track.duration,
          };
        } else {
          source = {
            id: track.id,
            url: buildUnthrottledPlaybackUrl(streamInfo.streamUrl, streamInfo.contentLength),
            title: reconciled.title,
            artist: reconciled.artist,
            artwork: artwork || streamInfo.thumbnailUrl,
            duration: streamInfo.duration || track.duration,
            userAgent: streamInfo.userAgent,
            headers: streamInfo.headers,
            contentType: streamInfo.mimeType,
          };
        }
      }

      // Estado lido só agora: o usuário pode ter pausado ou movido a barra durante a espera
      const [playWhenReady, progress] = await Promise.all([
        getPlayWhenReady().catch(() => true),
        getProgress().catch(() => null),
      ]);
      if (isStale()) return;
      if (pending.manualPlayRequested ? pending.cancelledByPause : !playWhenReady) {
        clearInterruptedPlayback();
        return;
      }

      lastPlaybackRecoveryRef.current = {
        epoch,
        trackId: track.id,
        positionSec: progress?.position || 0,
        attempts: pending.attempts,
      };
      const replaced = await replaceActiveTrackSource(source);
      // Se outro erro já chegou, a interrupção registrada é a dele
      if (interruptedPlaybackRef.current === pending) {
        clearInterruptedPlayback();
      }
      if (!replaced || queueGenerationRef.current !== epoch) return;
      setErrorMessage(null);
      await syncPlayerQueue();
      // A queda também pode ter impedido o preenchimento da fila; só age se não houver próximas
      void fillUpcomingQueueIfEmpty(epoch, {
        id: source.id,
        title: source.title,
        artist: source.artist,
      });
    } catch (recoveryErr) {
      if (recoveryErr instanceof DownloadCancelledError || isStale()) return;
      console.warn('[App] Falha na recuperação após PlaybackError:', recoveryErr);
      // Evita repetir download completo em loop caso o servidor também recuse a transferência direta
      pending.useDownload = false;
      pending.attempts += 1;
      if (!isCurrentlyOffline()) {
        showInterruptedRetryMessage(pending);
      }
      scheduleInterruptedRetry(pending);
    } finally {
      pending.inFlight = false;
    }
  };
  recoverInterruptedPlaybackRef.current = recoverInterruptedPlayback;

  useEffect(() => {
    return () => {
      clearInterruptedPlayback();
      clearPendingPlaylistRemainder();
      clearAwaitingNextTrack();
    };
  }, []);

  // Tratamento resiliente de erro de reprodução nativo (ExoPlayer 403 / IO), fim de fila e sincronização
  useTrackPlayerEvents(
    [
      Event.PlaybackError,
      Event.PlaybackActiveTrackChanged,
      Event.PlaybackQueueEnded,
      Event.RemoteSeek,
      Event.RemoteJumpForward,
      Event.RemoteJumpBackward,
    ],
    async (event) => {
      if (
        event.type === Event.RemoteSeek ||
        event.type === Event.RemoteJumpForward ||
        event.type === Event.RemoteJumpBackward
      ) {
        clearAwaitingNextTrack();
        return;
      }
      if (event.type === Event.PlaybackActiveTrackChanged) {
        invalidateQueueMirror();
        const interrupted = interruptedPlaybackRef.current;
        if (interrupted && event.track?.id !== interrupted.track.id) {
          clearInterruptedPlayback();
        }
        if (
          awaitingNextTrackRef.current &&
          event.track?.id &&
          event.track.id !== awaitingNextTrackRef.current.endedTrackId
        ) {
          clearAwaitingNextTrack();
        }
        // Durante o início de uma faixa, não disputa a main thread com add/skip/play:
        // a seleção sincroniza a fila logo após o play nativo resolver.
        if (startInFlightEpochRef.current !== null) {
          pendingQueueSyncRef.current = true;
          return;
        }
        await syncPlayerQueue();
        // Em segundo plano (tela bloqueada), garante preenchimento proativo sem depender do render React
        const changedTrack = event.track as Track | null | undefined;
        const currentEpoch = queueGenerationRef.current;
        const handled = selectionHandledRef.current;
        const isBackgroundNow = Boolean(
          AppState?.currentState && AppState.currentState !== 'active'
        );
        if (
          isBackgroundNow &&
          changedTrack?.id &&
          !(handled && handled.epoch === currentEpoch && handled.trackId === changedTrack.id)
        ) {
          void fillUpcomingQueueIfEmpty(currentEpoch, {
            id: changedTrack.id,
            title: changedTrack.title,
            artist: changedTrack.artist,
          });
        }
        return;
      }

      if (event.type === Event.PlaybackQueueEnded) {
        if (repeatModeRef.current !== RepeatMode.Off) {
          clearAwaitingNextTrack();
          return;
        }
        const endedEpoch = queueGenerationRef.current;
        const endedTrack =
          (await getActiveTrack().catch(() => undefined)) ?? nativeActiveTrack;
        if (!endedTrack?.id || queueGenerationRef.current !== endedEpoch) {
          return;
        }
        // Marca intenção de avançar mesmo offline/sem provider ou com preenchimento já em curso
        clearAwaitingNextTrack();
        awaitingNextTrackRef.current = {
          epoch: endedEpoch,
          endedTrackId: endedTrack.id,
          endedAt: Date.now(),
          attempts: 0,
        };
        if (isCurrentlyOffline() || !isMediaProviderAvailable()) {
          return;
        }
        await resumeQueueAndFillRef.current(endedEpoch, {
          id: endedTrack.id,
          title: endedTrack.title,
          artist: endedTrack.artist,
        });
        return;
      }

      console.warn('[App] PlaybackError capturado:', event);
      const errorEpoch = queueGenerationRef.current;
      setIsLoadingAudio(false);

      const failedTrack =
        (await getActiveTrack().catch(() => undefined)) ?? nativeActiveTrack;
      if (queueGenerationRef.current !== errorEpoch) {
        return;
      }

      // Arquivo local do dispositivo corrompido ou incompatível em tempo de execução:
      // marca no SQLite para destacar na tela e nunca tenta fallback HTTP/MediaProvider
      if (failedTrack && isLocalDeviceTrackId(failedTrack.id)) {
        const reason = 'Arquivo corrompido ou formato incompatível';
        await markLocalTrackCorrupted(failedTrack.id, true, reason).catch(() => {});
        await loadOfflineTracks().catch(() => {});
        if (queueGenerationRef.current !== errorEpoch) {
          return;
        }
        showToast(`Arquivo corrompido: "${failedTrack.title || 'Áudio local'}"`, 'error');
        setErrorMessage(
          `Arquivo local corrompido ou incompatível: "${failedTrack.title || 'Áudio local'}".`
        );
        const advanced = await skipToNext().catch(() => false);
        if (!advanced && queueGenerationRef.current === errorEpoch) {
          await resetPlayer().catch(() => {});
        }
        return;
      }

      // Stream remoto: preserva fila e posição, e retoma quando houver rede (ou arquivo já baixado)
      const isRemoteSource =
        typeof failedTrack?.url === 'string' && /^https?:\/\//i.test(failedTrack.url);
      if (failedTrack && (isRemoteSource || !downloadedIds.has(failedTrack.id))) {
        const [playWhenReady, progress] = await Promise.all([
          getPlayWhenReady().catch(() => true),
          getProgress().catch(() => null),
        ]);
        if (queueGenerationRef.current !== errorEpoch) {
          return;
        }
        // Pausado pelo usuário: não volta a tocar sozinho. O próximo Play prepara a faixa de novo.
        if (!playWhenReady) {
          clearInterruptedPlayback();
          return;
        }
        registerInterruptedPlayback(
          failedTrack,
          errorEpoch,
          progress?.position || 0,
          String((event as { code?: unknown }).code ?? ''),
          { errorMessage: String((event as { message?: unknown }).message ?? '') }
        );
      } else {
        setErrorMessage(
          'Erro na reprodução do áudio. Verifique sua conexão com a internet.'
        );
        await resetPlayer();
      }
    });

  /**
   * Solicita permissão de notificação em runtime para Android 13+ (API 33+)
   */
  const requestNotificationPermission = async () => {
    if (Platform.OS === 'android' && Platform.Version >= 33) {
      try {
        const granted = await PermissionsAndroid.check(
          PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS
        );
        if (!granted) {
          await PermissionsAndroid.request(
            PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS
          );
        }
      } catch (err) {
        console.warn('[Permissão] Erro ao solicitar POST_NOTIFICATIONS:', err);
      }
    }
  };

  /**
   * Sincroniza a lista de faixas offline persistidas no SQLite
   */
  /**
   * Sincroniza a lista de faixas offline persistidas no SQLite
   */
  const loadOfflineTracks = async (options?: { clean?: boolean }) => {
    try {
      if (options?.clean) {
        await syncAndCleanStorage();
      }
      const [offlineList, allLocalList, excludedFolders, enabled, sortPref] = await Promise.all([
        getDownloadedTracks(),
        getLocalDeviceTracks({ includeHidden: true, includeCorrupted: true }),
        getExcludedLocalFolders(),
        isLocalMediaEnabled(),
        getDownloadsSortMode(),
      ]);
      const visibleLocal = allLocalList.filter((t) => !t.isHidden);
      const hiddenCount = allLocalList.length - visibleLocal.length;
      const offlinePl = await getOfflinePlaylistsSummary(excludedFolders);

      const excludedSet = new Set(excludedFolders.map((f) => f.toLowerCase()));
      const allOfflineIds = new Set<string>(offlineList.map((t) => t.id));
      for (const lt of visibleLocal) {
        if (!lt.isCorrupted && !excludedSet.has((lt.folderName || 'Armazenamento').toLowerCase())) {
          allOfflineIds.add(lt.id);
        }
      }
      batchUiUpdates(() => {
        setDownloadedTracks(offlineList);
        setLocalDeviceTracks(visibleLocal);
        setHiddenLocalCount(hiddenCount);
        setExcludedLocalFoldersState(excludedFolders);
        setLocalMediaEnabledState(enabled);
        setDownloadsSortModeState(sortPref);
        setOfflinePlaylists(offlinePl);
        setDownloadedIds(allOfflineIds);
      });
    } catch (err) {
      console.error('Falha ao carregar faixas offline do SQLite:', err);
    }
  };

  /**
   * Sincroniza as playlists cadastradas no SQLite silenciosamente (sem skeleton flash)
   */
  const loadPlaylists = async (): Promise<PlaylistSummary[]> => {
    try {
      const list = await getPlaylists();
      const excludedFolders = await getExcludedLocalFolders().catch(() => [] as string[]);
      const offlinePl = await getOfflinePlaylistsSummary(excludedFolders).catch(() => []);
      batchUiUpdates(() => {
        setPlaylists(list);
        setOfflinePlaylists(offlinePl);
      });
      return list;
    } catch (err) {
      console.error('Falha ao carregar playlists do SQLite:', err);
      return [];
    }
  };

  useEffect(() => {
    let isMounted = true;
    isAppMountedRef.current = true;
    const isFastTestBoot = Boolean(
      (globalThis as { __SONARY_SKIP_BOOT_WARMUP__?: boolean }).__SONARY_SKIP_BOOT_WARMUP__
    );
    const bootTimers: Array<ReturnType<typeof setTimeout>> = [];
    let resolveOnboardingDecision: (willShow: boolean) => void = () => {};
    const onboardingDecision = new Promise<boolean>((resolve) => {
      resolveOnboardingDecision = resolve;
    });
    const scheduleBootTimer = (fn: () => void, delayMs: number) => {
      if (delayMs <= 0) {
        fn();
        return;
      }
      const t = setTimeout(() => {
        if (isMounted) fn();
      }, delayMs);
      if (typeof (t as { unref?: () => void }).unref === 'function') {
        (t as { unref: () => void }).unref();
      }
      bootTimers.push(t);
    };

    const unsubProviderState = subscribeMediaProviderState((hasProvider, providerId) => {
      batchUiUpdates(() => {
        setHasMediaProvider(hasProvider);
        setActiveProviderId(providerId);
        const snap = getExtensionManagerSnapshot();
        setExtensionImportAuthHosts(
          snap.installed?.enabled ? (snap.installed.manifest.importAuthHosts ?? []) : []
        );
        if (hasProvider) {
          setIsExtensionHydrated(true);
          setExtensionRuntimeStatus('active');
        } else {
          setExtensionRuntimeStatus(snap.status === 'active' ? 'not_installed' : snap.status);
        }
      });
      if (
        hasProvider &&
        !isCurrentlyOffline() &&
        (awaitingNextTrackRef.current || pendingPlaylistRemainderRef.current)
      ) {
        void resumeQueueAndFillRef.current(queueGenerationRef.current);
      }
      if (hasProvider && !isCurrentlyOffline()) {
        void loadDiscoveryHome();
      }
    });
    const unsubExtManager = subscribeExtensionManager((snap) => {
      batchUiUpdates(() => {
        if (snap.hydrated) {
          setIsExtensionHydrated(true);
        }
        setExtensionImportAuthHosts(
          snap.installed?.enabled ? (snap.installed.manifest.importAuthHosts ?? []) : []
        );
        if (snap.status === 'active' || hasRegisteredMediaProvider()) {
          setHasMediaProvider(true);
          setExtensionRuntimeStatus('active');
        } else {
          setHasMediaProvider(false);
          setExtensionRuntimeStatus(snap.status);
        }
      });
    });

    // =========================================================================
    // TIER 0 (t = 0ms): Caminho crítico da tela inicial em 1 único batch SQLite
    // + 1 único batchUiUpdates() — sem FileSystem, sem SHA-256, sem varredura de disco.
    // =========================================================================
    const bootSettingsKeys = [
      EXTENSION_SETTINGS_KEY,
      DEFAULT_PROVIDER_SEEDED_KEY,
      ARTWORK_LETTERBOX_CACHE_KEY,
      DISCOVERY_CACHE_KEY,
      ARTIST_AVATARS_CACHE_KEY,
      DEV_MODE_SETTING_KEY,
      PLAYER_BUTTON_STYLE_SETTING_KEY,
      SEARCH_HISTORY_KEY,
      PLAYBACK_SESSION_KEY,
      AUTH_CACHED_USER_KEY,
      AUTH_LAST_CHECKIN_DATE_KEY,
      ONBOARDING_STATE_KEY,
      ONBOARDING_TASTE_KEY,
    ];

    let installedSnapshot: InstalledAppVersion | null = null;
    const mergeAvailableUpdate = (candidate: RemoteReleaseInfo) => {
      setAvailableUpdate((prev) =>
        !prev ||
        isNewerRelease(
          { versionName: prev.versionName, versionCode: prev.versionCode ?? 0 },
          candidate
        )
          ? candidate
          : prev
      );
    };
    const applyUpdateDownloadState = (
      state: UpdateDownloadState,
      installedOverride?: InstalledAppVersion | null
    ) => {
      if (!isMounted) return;
      const installed = installedOverride ?? installedSnapshot;
      if (state.status === 'downloading' || state.status === 'ready') {
        const reconstructed = releaseFromDownloadState(state);
        if (reconstructed && installed && !isNewerRelease(installed, reconstructed)) {
          clearSilentGraceFallbackTimer();
          updateDownloadStatusRef.current = 'idle';
          updateDownloadStateRef.current = IDLE_UPDATE_DOWNLOAD_STATE;
          batchUiUpdates(() => {
            setUpdateDownloadState(IDLE_UPDATE_DOWNLOAD_STATE);
            setAvailableUpdate((prev) =>
              prev && isNewerRelease(installed, prev) ? prev : null
            );
          });
          void clearUpdateDownloadState().catch(() => {});
          return;
        }
        if (state.status !== 'ready') {
          clearSilentGraceFallbackTimer();
        }
        updateDownloadStatusRef.current = state.status;
        updateDownloadStateRef.current = state;
        batchUiUpdates(() => {
          setUpdateDownloadState(state);
          if (reconstructed) {
            mergeAvailableUpdate(reconstructed);
          }
        });
        return;
      }

      clearSilentGraceFallbackTimer();
      updateDownloadStatusRef.current = state.status;
      updateDownloadStateRef.current = state;
      batchUiUpdates(() => {
        setUpdateDownloadState(state);
        if (state.status === 'idle' && installed) {
          setAvailableUpdate((prev) =>
            prev && !isNewerRelease(installed, prev) ? null : prev
          );
        }
      });
    };

    const runUpdaterBootCheck = () => {
      void Promise.all([
        getInstalledAppVersion().catch(() => null),
        getUpdateDownloadState().catch(() => IDLE_UPDATE_DOWNLOAD_STATE),
      ])
        .then(async ([info, state]) => {
          if (!isMounted) return;
          if (info) {
            installedSnapshot = info;
            setInstalledAppVersion(info);
          }
          applyUpdateDownloadState(state, info);

          const cachedRelease = await getCachedAvailableUpdate(info).catch(() => null);
          if (!isMounted) return;

          const reconstructed =
            state.status === 'downloading' || state.status === 'ready'
              ? releaseFromDownloadState(state)
              : null;
          const validReconstructed =
            reconstructed && (!info || isNewerRelease(info, reconstructed))
              ? reconstructed
              : null;
          const startupRelease =
            cachedRelease && validReconstructed
              ? isNewerRelease(
                  {
                    versionName: cachedRelease.versionName,
                    versionCode: cachedRelease.versionCode ?? 0,
                  },
                  validReconstructed
                )
                ? validReconstructed
                : cachedRelease
              : cachedRelease ?? validReconstructed;

          if (startupRelease) {
            setAvailableUpdate(startupRelease);
            await handleDetectedUpdateRef.current(startupRelease, state);
          }
        })
        .catch(() => {});
    };

    const restoreSavedSession = async (rawSessionJson?: string | null) => {
      let session: PlaybackSessionState | null = null;
      if (rawSessionJson) {
        try {
          session = JSON.parse(rawSessionJson) as PlaybackSessionState;
        } catch {
          session = null;
        }
      } else if (rawSessionJson === undefined) {
        session = await getPlaybackSession().catch(() => null);
      }
      if (!isMounted || !session || !session.track) return;
      const active = await getActiveTrack();
      if (!active) {
        const localUri = await getLocalTrackUri(session.track.id);
        if (localUri) {
          if (await getActiveTrack()) return;
          await addTracksToQueue([
            {
              id: session.track.id,
              url: localUri,
              title: session.track.title,
              artist: session.track.artist,
              artwork: session.track.thumbnailUrl,
              duration: session.track.duration,
            },
          ]);
          if (session.positionSec > 0) {
            await seekTo(session.positionSec);
          }
          await pausePlayer();
          await syncPlayerQueue();
        } else if (!(await getActiveTrack())) {
          // Não envia URL fictícia ao ExoPlayer; mantém restaurado na UI e resolve o stream real ao dar Play
          setRestoredSession(session);
        }
      }
    };

    const runTier1AndTier2 = (
      bootPlaylists: PlaylistSummary[],
      rawSessionJson: string | null,
      hasDiscoverySeeds: boolean,
      rawDefaultProviderSeeded?: string | null
    ) => {
      if (!isMounted) return;

      // TIER 1: Player, sessão salva, verificação SHA-256 do bundle da extensão e fila offline
      setupPlayer().catch((err) => {
        console.error('Falha ao inicializar TrackPlayer nativo:', err);
      });
      void restoreSavedSession(rawSessionJson).catch(() => {});
      void hydrateExtensionBundleAndVerify()
        .then((snap) => {
          if (isMounted && snap.status === 'not_installed') {
            return ensureDefaultExtensionInstalledIfNeeded(rawDefaultProviderSeeded);
          }
          return false;
        })
        .then(async () => {
          // Após atualizar o app, a fonte instalada é atualizada junto, sem ação do usuário
          const { versionName, versionCode } = await getInstalledAppVersion();
          if (!isMounted) return;
          const result = await syncExtensionAfterAppUpdate(`${versionName}+${versionCode}`);
          if (isMounted && result === 'needs_review') {
            showToast(
              'Sua fonte tem uma atualização que precisa da sua revisão em Fonte de músicas',
              'info'
            );
          }
        })
        .catch(() => {});

      if (
        !isCurrentlyOffline() &&
        hasRegisteredMediaProvider() &&
        !isFastTestBoot
      ) {
        void warmUpMediaProvider();
      }

      if (!isFastTestBoot && !isCurrentlyOffline()) {
        void syncSessionOnResume();
      }

      void hydrateDownloadQueue()
        .then((initialQueue) => {
          for (const item of initialQueue) {
            if (item.status === 'completed') {
              syncedCompletedIdsRef.current.add(item.track.id);
            } else if (item.status === 'error') {
              reportedDownloadErrorMapRef.current.set(
                item.track.id,
                item.error || 'Erro desconhecido'
              );
            }
          }
          hasHydratedQueueRef.current = true;
          return loadOfflineTracks();
        })
        .catch(() => {
          hasHydratedQueueRef.current = true;
        });

      void hydrateExternalImportJob({
        isOffline: isCurrentlyOffline(),
        hasMediaProvider: isMediaProviderAvailable() || isMediaProviderBooting(),
        onPlaylistsUpdated: () => refreshExternalImportPlaylistsRef.current(),
      }).catch(() => {});

      if (hasDiscoverySeeds && !isCurrentlyOffline() && isMediaProviderAvailable()) {
        void loadDiscoveryHome();
      }

      // TIER 2: Serviços em segundo plano escalonados para manter 60fps no cold start
      scheduleBootTimer(() => {
        void initGenjutsuProxy();
      }, isFastTestBoot ? 0 : 300);

      scheduleBootTimer(() => {
        const topIds = bootPlaylists.slice(0, 5).map((p) => p.id);
        if (topIds.length > 0) {
          void Promise.allSettled(topIds.map((id) => getPlaylistById(id)));
        }
        runUpdaterBootCheck();
      }, isFastTestBoot ? 0 : 800);

      scheduleBootTimer(() => {
        // Login de importação externa que sobrou de um processo encerrado no meio da sessão
        void clearStaleImportWebSessionOnBoot();
        // Leitura de importação vencida, já virada job da Fase 2 ou órfã
        void cleanupImportReadProgressOnBoot();
        void syncAndCleanStorage()
          .then((changed) => {
            if (changed && isMounted) {
              return loadOfflineTracks();
            }
          })
          .catch(() => {});
      }, 2500);
    };

    void (async () => {
      const localEpoch = ++discoveryLocalEpochRef.current;
      try {
        const [savedSettings, initialPlaylists, history, favDetail, localTracks] =
          await Promise.all([
            getAppSettingsBatch(bootSettingsKeys).catch(() => null),
            getPlaylists().catch(() => [] as PlaylistSummary[]),
            getPlaybackHistory(500).catch(() => []),
            getPlaylistById(FAVORITES_PLAYLIST_ID).catch(() => null),
            getLocalDeviceTracks({ includeHidden: true, includeCorrupted: true }).catch(() => []),
          ]);
        if (!isMounted) return;
        const settingsBatch: Record<string, string | null> = savedSettings ?? {};

        // Decidido antes da sessão: assim o onboarding já está pronto quando a tela principal abrir
        const willShowOnboarding = await prepareOnboarding({
          settings: savedSettings,
          playlists: initialPlaylists,
          historyCount: history.length,
          localTrackCount: localTracks.length,
        });
        resolveOnboardingDecision(willShowOnboarding);
        if (!isMounted) return;
        if (willShowOnboarding) setOnboardingMode('first_run');

        // Hidratação rápida (0 ms I/O de disco, 0 ms SHA-256) a partir do batch único
        await Promise.all([
          hydrateAuthSession({
            rawCachedUser: settingsBatch[AUTH_CACHED_USER_KEY] ?? null,
            rawLastCheckinDate: settingsBatch[AUTH_LAST_CHECKIN_DATE_KEY] ?? null,
          }),
          hydrateArtworkLetterboxCache(settingsBatch[ARTWORK_LETTERBOX_CACHE_KEY] ?? null),
          hydrateExtensionMetadataFast(settingsBatch[EXTENSION_SETTINGS_KEY] ?? null),
          hydrateDevMode(settingsBatch[DEV_MODE_SETTING_KEY] ?? null),
          hydratePlayerButtonStyle(settingsBatch[PLAYER_BUTTON_STYLE_SETTING_KEY] ?? null),
        ]);
        if (!isMounted) return;

        const [avatarCache, cachedReco, bootTaste] = await Promise.all([
          getCachedArtistAvatars(settingsBatch[ARTIST_AVATARS_CACHE_KEY] ?? null),
          getCachedRecommendations(settingsBatch[DISCOVERY_CACHE_KEY] ?? null),
          loadOnboardingTaste(settingsBatch[ONBOARDING_TASTE_KEY] ?? null),
        ]);
        if (!isMounted) return;

        const recentSearches = primeSearchHistoryCache(settingsBatch[SEARCH_HISTORY_KEY] ?? null);
        const favTracks = favDetail?.tracks || [];
        const recent = buildRecentTracks(history, localTracks);
        const topArtists = computeFavoriteArtists(
          history,
          favTracks,
          avatarCache,
          Date.now(),
          undefined,
          localTracks,
          bootTaste
        );
        const seeds = selectRecommendationSeeds(history, favTracks, Date.now(), 3, localTracks, {
          onboardingTaste: bootTaste,
        });
        const extSnap = getExtensionManagerSnapshot();
        const providerActiveNow = isMediaProviderAvailable() || extSnap.status === 'active';

        // 1 ÚNICO render agrupado para toda a tela inicial (Home)
        batchUiUpdates(() => {
          setPlaylists(initialPlaylists);
          setRecentSearchQueries(recentSearches);
          setOnboardingTaste(bootTaste);
          setHasMediaProvider(providerActiveNow);
          setExtensionRuntimeStatus(providerActiveNow ? 'active' : extSnap.status);
          setExtensionImportAuthHosts(
            extSnap.installed?.enabled ? (extSnap.installed.manifest.importAuthHosts ?? []) : []
          );
          setIsExtensionHydrated(true);
          if (localEpoch === discoveryLocalEpochRef.current) {
            setRecentHistoryTracks(recent);
            setFavoriteArtists(topArtists);
            if (cachedReco && cachedReco.tracks.length > 0) {
              setRecommendedTracks(cachedReco.tracks);
            } else if (seeds.length === 0) {
              setRecommendedTracks([]);
            }
          }
          setIsBootHydrated(true);
        });

        const rawSession = settingsBatch[PLAYBACK_SESSION_KEY] ?? null;
        const rawDefaultProviderSeeded = settingsBatch[DEFAULT_PROVIDER_SEEDED_KEY] ?? null;
        if (isFastTestBoot) {
          runTier1AndTier2(initialPlaylists, rawSession, seeds.length > 0, rawDefaultProviderSeeded);
        } else {
          scheduleAfterNativeDispatch(() => {
            runTier1AndTier2(initialPlaylists, rawSession, seeds.length > 0, rawDefaultProviderSeeded);
          });
        }
      } catch {
        resolveOnboardingDecision(false);
        if (!isMounted) return;
        await hydrateAuthSession().catch(() => {});
        batchUiUpdates(() => {
          setIsExtensionHydrated(true);
          setIsBootHydrated(true);
        });
        runTier1AndTier2([], null, false);
      }
    })();

    let prevAppState = AppState.currentState || 'active';
    const appStateSub = AppState.addEventListener?.('change', (nextState) => {
      const cameFromBackground = prevAppState === 'background';
      prevAppState = nextState;
      setGenjutsuAppActive(nextState === 'active');
      if (nextState === 'background') {
        clearSilentGraceFallbackTimer();
        if (!isPlaybackActiveForUpdaterRef.current && updateDownloadStatusRef.current === 'ready') {
          void scheduleSilentUpdateInstall();
        }
        return;
      }
      if (nextState === 'active') {
        void hydrateDownloadQueue().then(() => loadOfflineTracks());
        void hydrateExternalImportJob({
          isOffline: isCurrentlyOffline(),
          hasMediaProvider: isMediaProviderAvailable() || isMediaProviderBooting(),
          onPlaylistsUpdated: () => refreshExternalImportPlaylistsRef.current(),
        }).catch(() => {});
        if (cameFromBackground) {
          void getUpdateDownloadState()
            .then((state) => {
              if (!isMounted) return;
              applyUpdateDownloadState(state);
              if (state.status === 'ready' || state.status === 'error') {
                const targetRelease =
                  releaseFromDownloadState(state) ?? availableUpdateRef.current;
                if (
                  targetRelease &&
                  (!installedSnapshot || isNewerRelease(installedSnapshot, targetRelease))
                ) {
                  mergeAvailableUpdate(targetRelease);
                  void handleDetectedUpdateRef.current(targetRelease, state);
                }
              }
            })
            .catch(() => {});
        }
        if (cameFromBackground && !isCurrentlyOffline()) {
          // Retoma recuperação de áudio ou preenchimento de fila que tenha esgotado/pausado em segundo plano
          if (interruptedPlaybackRef.current && !interruptedPlaybackRef.current.inFlight) {
            interruptedPlaybackRef.current.attempts = 0;
            void recoverInterruptedPlaybackRef.current();
          }
          resetAwaitingNextTrackBackoff();
          void resumeQueueAndFillRef.current(queueGenerationRef.current);
          void runAutoUpdateCheckRef.current();
          if (!isFastTestBoot) {
            void syncSessionOnResume();
          }
        }
      }
    });

    // Solicita permissão de notificação após o frame inicial estabilizar para evitar race condition na janela do Android 14+
    // (na primeira execução, o onboarding pede ao importar ou ao terminar)
    scheduleBootTimer(() => {
      void onboardingDecision.then((willShow) => {
        if (isMounted && !willShow) void requestNotificationPermission();
      });
    }, 1200);

    const unsubscribeExternalImport = subscribeExternalImportJob((snap) => {
      if (!isMounted) return;
      // O onboarding recebe o job por prop e mostra o progresso ao vivo; fora dele, a raiz não
      // re-renderiza a cada faixa importada
      setExternalImportJob((prev) => {
        if (prev === snap) return prev;
        if (!prev || !snap || onboardingModeRef.current !== null) return snap;
        const isRunning = prev.status === 'running' && snap.status === 'running';
        if (
          prev.jobId === snap.jobId &&
          prev.status === snap.status &&
          prev.pauseReason === snap.pauseReason &&
          prev.activePlaylistIndex === snap.activePlaylistIndex &&
          prev.playlistsImported === snap.playlistsImported &&
          (isRunning ||
            (prev.tracksImported === snap.tracksImported &&
              formatExternalImportPending(prev) === formatExternalImportPending(snap)))
        ) {
          return prev;
        }
        return snap;
      });
    });

    const unsubscribeUpdateDownload = subscribeUpdateDownload((state) => {
      applyUpdateDownloadState(state);
      if (state.status === 'ready') {
        const reconstructed = releaseFromDownloadState(state) ?? availableUpdateRef.current;
        if (
          reconstructed &&
          (!installedSnapshot || isNewerRelease(installedSnapshot, reconstructed))
        ) {
          const isBlockedForThisVersion = Boolean(
            state.silentInstallBlockedVersion &&
              normalizeVersionName(state.silentInstallBlockedVersion) ===
                normalizeVersionName(reconstructed.versionName)
          );
          if (state.silentDownload || isBlockedForThisVersion) {
            void handleDetectedUpdateRef.current(reconstructed, state);
          } else if (!isUpdateModalVisibleRef.current && AppState.currentState === 'active') {
            mergeAvailableUpdate(reconstructed);
            queueAutoUpdatePrompt(reconstructed, 'ready');
          }
        }
      } else if (state.status === 'error' && state.silentDownload) {
        const targetRelease = releaseFromDownloadState(state) ?? availableUpdateRef.current;
        if (
          targetRelease &&
          (!installedSnapshot || isNewerRelease(installedSnapshot, targetRelease))
        ) {
          mergeAvailableUpdate(targetRelease);
          queueAutoUpdatePrompt(targetRelease, 'available');
        }
      }
    });

    const handleImportStatusDeepLink = (url: string | null | undefined) => {
      if (!isMounted || !url || !url.startsWith('com.sonarypro.app://import-status')) return;
      setSelectedPlaylistId(null);
      setPendingTab(null);
      setActiveTab('playlists');
      setIsExternalImportVisible(true);
      void hydrateExternalImportJob({
        isOffline: isCurrentlyOffline(),
        hasMediaProvider: isMediaProviderAvailable() || isMediaProviderBooting(),
        onPlaylistsUpdated: () => refreshExternalImportPlaylistsRef.current(),
      }).catch(() => {});
    };

    const handleUpdateDeepLink = (url: string | null | undefined) => {
      if (!isMounted || !url || !url.startsWith('com.sonarypro.app://update')) return;
      pendingAutoUpdatePromptKeyRef.current = null;
      setPendingAutoUpdatePrompt(false);
      void Promise.all([
        installedSnapshot ? Promise.resolve(installedSnapshot) : getInstalledAppVersion().catch(() => null),
        getUpdateDownloadState().catch(() => IDLE_UPDATE_DOWNLOAD_STATE),
      ])
        .then(([info, state]) => {
          if (!isMounted) return;
          if (info) {
            installedSnapshot = info;
            setInstalledAppVersion(info);
          }
          applyUpdateDownloadState(state, info);
          const target = releaseFromDownloadState(state) ?? availableUpdateRef.current;
          markUpdatePrompted(target, state);
          setAutoInstallUpdateOnOpen(true);
          setIsUpdateModalVisible(true);
        })
        .catch(() => {
          if (isMounted) {
            setAutoInstallUpdateOnOpen(true);
            setIsUpdateModalVisible(true);
          }
        });
    };

    try {
      Linking.getInitialURL?.()
        .then((url) => {
          handleUpdateDeepLink(url);
          handleImportStatusDeepLink(url);
        })
        .catch(() => {});
    } catch {
      // ignore
    }

    let updateLinkSub: { remove?: () => void } | null = null;
    try {
      updateLinkSub =
        Linking.addEventListener?.('url', (event) => {
          handleUpdateDeepLink(event?.url);
          handleImportStatusDeepLink(event?.url);
        }) ?? null;
    } catch {
      updateLinkSub = null;
    }

    scheduleBootTimer(() => {
      void cleanupCachedUpdateApks();
      void runAutoUpdateCheckRef.current();
    }, 3500);

    return () => {
      isMounted = false;
      isAppMountedRef.current = false;
      for (const t of bootTimers) {
        clearTimeout(t);
      }
      clearPostPlayQueueTimer();
      clearSilentGraceFallbackTimer();
      unsubscribeExternalImport();
      unsubscribeUpdateDownload();
      unsubProviderState();
      unsubExtManager();
      updateLinkSub?.remove?.();
      appStateSub?.remove?.();
    };
  }, []);

  // Monitora se a faixa atualmente em reprodução está favoritada
  useEffect(() => {
    if (activeTrack?.id) {
      isFavorite(activeTrack.id)
        .then((fav) => setIsCurrentFavorite(fav))
        .catch(() => { });
    } else {
      setIsCurrentFavorite(false);
    }
  }, [activeTrack?.id]);

  // Carrega histórico recente e ouvintes de resposta à notificação de apoio
  const playtimeTrackerRef = React.useRef<RealPlaytimeTracker>(new RealPlaytimeTracker());
  const navHistoryRef = useRef<NavHistoryEntry[]>([]);
  const lastBackExitPressRef = useRef<number>(0);
  const isPlaylistDetailVisibleRef = useRef<boolean>(false);
  isPlaylistDetailVisibleRef.current = isPlaylistDetailVisible;
  const isOpeningPlaylistRef = useRef<boolean>(false);

  const cancelPendingOpenMorphRaf = useCallback(() => {
    if (openMorphRafRef.current !== null) {
      if (typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(openMorphRafRef.current);
      }
      openMorphRafRef.current = null;
    }
  }, []);

  const openNowPlayingPlayer = useCallback(
    (fromDrag = false) => {
      lastBackExitPressRef.current = 0;
      cancelPendingOpenMorphRaf();
      activeMorphAnimRef.current?.stop();
      activeMorphAnimRef.current = null;
      isMiniDraggingRef.current = false;
      if (fromDrag) {
        modalTranslateY.setValue(0);
      } else if (!isNowPlayingVisibleRef.current) {
        modalTranslateY.setValue(collapseDistance);
      }
      if (isPersistentPlayerEnv && !fromDrag && typeof requestAnimationFrame === 'function') {
        isNowPlayingVisibleRef.current = true;
        setGenjutsuPlayerTransitionActive(true);
        const anim = settle(modalTranslateY, {
          toValue: 0,
          from: collapseDistance,
          stiffness: PLAYER_OPEN_STIFFNESS,
        });
        activeMorphAnimRef.current = anim;
        anim.start(({ finished }) => {
          if (activeMorphAnimRef.current === anim) {
            activeMorphAnimRef.current = null;
            setGenjutsuPlayerTransitionActive(false);
          }
          if (finished !== false) {
            isMiniDraggingRef.current = false;
          }
        });
        openMorphRafRef.current = requestAnimationFrame(() => {
          openMorphRafRef.current = null;
          batchUiUpdates(() => {
            setMorphEpoch((e) => e + 1);
            setIsNowPlayingVisible(true);
            setIsMiniDragging(false);
          });
        });
        return;
      }
      // Order matters: called from an Animated callback (no batching on old arch), so
      // clearing isMiniDragging first would render visible=false and snap the player to collapsed.
      setGenjutsuPlayerTransitionActive(false);
      batchUiUpdates(() => {
        setMorphEpoch((e) => e + 1);
        setIsNowPlayingVisible(true);
        setIsMiniDragging(false);
      });
    },
    [cancelPendingOpenMorphRaf, collapseDistance, isPersistentPlayerEnv, modalTranslateY]
  );

  const closeNowPlayingImmediate = useCallback(() => {
    cancelPendingOpenMorphRaf();
    activeMorphAnimRef.current?.stop();
    activeMorphAnimRef.current = null;
    setGenjutsuPlayerTransitionActive(false);
    isMiniDraggingRef.current = false;
    isNowPlayingVisibleRef.current = false;
    modalTranslateY.setValue(collapseDistance);
    batchUiUpdates(() => {
      setIsMiniDragging(false);
      setIsNowPlayingVisible(false);
    });
  }, [cancelPendingOpenMorphRaf, collapseDistance, modalTranslateY]);

  const handleMiniDragMove = useCallback(
    (dy: number) => {
      if (!isMiniDraggingRef.current) {
        isMiniDraggingRef.current = true;
        setGenjutsuPlayerTransitionActive(true);
        if (!isPersistentPlayerEnv || Boolean(effectiveToastMessage)) {
          setIsMiniDragging(true);
        }
      }
      cancelPendingOpenMorphRaf();
      activeMorphAnimRef.current?.stop();
      activeMorphAnimRef.current = null;
      const nextY = Math.max(0, Math.min(collapseDistance, collapseDistance + dy));
      modalTranslateY.setValue(nextY);
    },
    [
      cancelPendingOpenMorphRaf,
      collapseDistance,
      effectiveToastMessage,
      isPersistentPlayerEnv,
      modalTranslateY,
    ]
  );

  const handleMiniDragCancel = useCallback((dy = 0, vy = 0) => {
    activeMorphAnimRef.current?.stop();
    setGenjutsuPlayerTransitionActive(true);
    const anim = settle(modalTranslateY, {
      toValue: collapseDistance,
      from: Math.max(0, Math.min(collapseDistance, collapseDistance + dy)),
      velocity: vy * 1000,
      stiffness: PLAYER_GESTURE_STIFFNESS,
    });
    activeMorphAnimRef.current = anim;
    anim.start(({ finished }) => {
      if (activeMorphAnimRef.current === anim) {
        activeMorphAnimRef.current = null;
        setGenjutsuPlayerTransitionActive(false);
      }
      if (finished !== false) {
        isMiniDraggingRef.current = false;
        setIsMiniDragging(false);
      }
    });
  }, [collapseDistance, modalTranslateY]);

  const handleMiniDragRelease = useCallback(
    (dy: number, vy: number) => {
      if (dy < -50 || vy < -0.35) {
        const currentY = Math.max(0, Math.min(collapseDistance, collapseDistance + dy));
        modalTranslateY.setValue(currentY);
        activeMorphAnimRef.current?.stop();
        setGenjutsuPlayerTransitionActive(true);
        const anim = settle(modalTranslateY, {
          toValue: 0,
          from: currentY,
          velocity: vy * 1000,
          stiffness: PLAYER_GESTURE_STIFFNESS,
          rest: 1,
        });
        activeMorphAnimRef.current = anim;
        anim.start(({ finished }) => {
          if (activeMorphAnimRef.current === anim) {
            activeMorphAnimRef.current = null;
            setGenjutsuPlayerTransitionActive(false);
          }
          if (finished !== false) {
            openNowPlayingPlayer(true);
          }
        });
      } else {
        handleMiniDragCancel(dy, vy);
      }
    },
    [collapseDistance, handleMiniDragCancel, modalTranslateY, openNowPlayingPlayer]
  );

  const pushNavHistory = useCallback((entry: NavHistoryEntry) => {
    lastBackExitPressRef.current = 0;
    const stack = navHistoryRef.current;
    const top = stack[stack.length - 1];
    if (top && top.tab === entry.tab && top.playlistId === entry.playlistId) {
      return;
    }
    stack.push(entry);
    if (stack.length > 20) {
      stack.shift();
    }
  }, []);

  const openSupportFromNotification = React.useCallback(() => {
    const visibleTab = pendingTab ?? activeTab;
    if (visibleTab !== 'support' || isPlaylistDetailVisible) {
      pushNavHistory({
        tab: visibleTab,
        playlistId: isPlaylistDetailVisible ? selectedPlaylistId : null,
        offlineOnly: isPlaylistDetailVisible ? isPlaylistDetailOfflineOnly : undefined,
      });
    }
    tabTransitionRef.current?.stop();
    tabTransitionRef.current = null;
    shellTransitionRef.current?.stop();
    shellTransitionRef.current = null;
    isOpeningPlaylistRef.current = false;
    setIsDevMenuVisible(false);
    setIsSettingsModalVisible(false);
    setIsDownloadQueueVisible(false);
    setIsDrawerVisible(false);
    closeNowPlayingImmediate();
    isPlaylistDetailVisibleRef.current = false;
    setIsPlaylistDetailVisible(false);
    artistHistoryRef.current = [];
    selectedArtistRef.current = null;
    setSelectedArtist(null);
    setIsAddToPlaylistVisible(false);
    setIsQuickCreateVisible(false);
    setPendingTab(null);
    setActiveTab('support');
    tabContentOpacity.setValue(1);
    shellOpacity.setValue(1);
  }, [
    pendingTab,
    activeTab,
    isPlaylistDetailVisible,
    isPlaylistDetailOfflineOnly,
    selectedPlaylistId,
    pushNavHistory,
    closeNowPlayingImmediate,
    tabContentOpacity,
    shellOpacity,
  ]);

  const fadeOpacity = useCallback(
    (
      animValue: Animated.Value,
      animRef: React.MutableRefObject<Animated.CompositeAnimation | null>,
      toValue: number,
      duration: number,
      onFinished?: () => void
    ) => {
      animRef.current?.stop();
      const easing = getEaseOutCubic(Easing);
      const anim = Animated.timing(animValue, {
        toValue,
        duration,
        easing,
        useNativeDriver: true,
      });
      animRef.current = anim;
      anim.start(({ finished }) => {
        if (finished) {
          onFinished?.();
        }
      });
    },
    []
  );

  const handleTabChange = useCallback(
    (nextTab: MainTab, options?: { skipHistory?: boolean }) => {
      const visibleTab = pendingTab ?? activeTab;
      const hadSubscreenOpen = isPlaylistDetailVisible || Boolean(selectedArtistRef.current);
      if (nextTab === visibleTab && !hadSubscreenOpen) {
        return;
      }

      const shouldPushHistory =
        !options?.skipHistory && (nextTab !== visibleTab || isPlaylistDetailVisible);
      if (shouldPushHistory) {
        pushNavHistory({
          tab: visibleTab,
          playlistId: isPlaylistDetailVisible ? selectedPlaylistId : null,
        });
      } else {
        lastBackExitPressRef.current = 0;
      }

      const wasInPlaylistDetail = hadSubscreenOpen;
      shellTransitionRef.current?.stop();
      isOpeningPlaylistRef.current = false;
      isPlaylistDetailVisibleRef.current = false;
      setIsPlaylistDetailVisible(false);
      artistHistoryRef.current = [];
      selectedArtistRef.current = null;
      setSelectedArtist(null);

      if (nextTab !== 'search') {
        setIsSearchFocused(false);
      }
      if (nextTab === 'playlists') {
        loadPlaylists();
      } else if (nextTab === 'downloads') {
        loadOfflineTracks();
      } else if (nextTab === 'search') {
        void loadDiscoveryHome({
          skipNetwork: isCurrentlyOffline() || !isMediaProviderAvailable(),
        });
      }

      if (wasInPlaylistDetail) {
        tabTransitionRef.current?.stop();
        tabContentOpacity.setValue(1);
        setActiveTab(nextTab);
        setPendingTab(null);
        shellOpacity.setValue(0);
        fadeOpacity(
          shellOpacity,
          shellTransitionRef,
          1,
          theme.transitions.screenInMs
        );
        return;
      }

      shellOpacity.setValue(1);

      if (nextTab === activeTab) {
        setPendingTab(null);
        tabContentOpacity.setValue(0);
        fadeOpacity(
          tabContentOpacity,
          tabTransitionRef,
          1,
          theme.transitions.screenInMs
        );
        return;
      }

      setPendingTab(nextTab);
      fadeOpacity(
        tabContentOpacity,
        tabTransitionRef,
        0,
        theme.transitions.screenOutMs,
        () => {
          setActiveTab(nextTab);
          setPendingTab(null);
          fadeOpacity(
            tabContentOpacity,
            tabTransitionRef,
            1,
            theme.transitions.screenInMs
          );
        }
      );
    },
    [
      pendingTab,
      activeTab,
      isPlaylistDetailVisible,
      selectedPlaylistId,
      pushNavHistory,
      tabContentOpacity,
      shellOpacity,
      fadeOpacity,
    ]
  );

  const handlePrefetchPlaylist = useCallback((playlistId: string) => {
    void getPlaylistById(playlistId).catch(() => { });
  }, []);

  const openPlaylistDetail = useCallback(
    (playlistId: string, options?: { offlineOnly?: boolean }) => {
      const nextOfflineOnly = Boolean(options?.offlineOnly);
      if (
        isPlaylistDetailVisible &&
        selectedPlaylistId === playlistId &&
        !selectedArtistRef.current
      ) {
        setIsPlaylistDetailOfflineOnly(nextOfflineOnly);
        return;
      }
      setIsPlaylistDetailOfflineOnly(nextOfflineOnly);
      artistHistoryRef.current = [];
      selectedArtistRef.current = null;
      setSelectedArtist(null);
      const visibleTab = pendingTab ?? activeTab;
      pushNavHistory({
        tab: visibleTab,
        playlistId: isPlaylistDetailVisible ? selectedPlaylistId : null,
        offlineOnly: isPlaylistDetailVisible ? isPlaylistDetailOfflineOnly : undefined,
      });
      tabTransitionRef.current?.stop();
      shellTransitionRef.current?.stop();
      isOpeningPlaylistRef.current = false;
      setPendingTab(null);
      void getPlaylistById(playlistId).catch(() => { });
      if (isPlaylistDetailVisible) {
        setSelectedPlaylistId(playlistId);
        return;
      }
      isOpeningPlaylistRef.current = true;
      fadeOpacity(
        shellOpacity,
        shellTransitionRef,
        0,
        theme.transitions.screenOutMs,
        () => {
          isOpeningPlaylistRef.current = false;
          setSelectedPlaylistId(playlistId);
          isPlaylistDetailVisibleRef.current = true;
          setIsPlaylistDetailVisible(true);
        }
      );
    },
    [
      isPlaylistDetailVisible,
      isPlaylistDetailOfflineOnly,
      selectedPlaylistId,
      pendingTab,
      activeTab,
      pushNavHistory,
      shellOpacity,
      fadeOpacity,
    ]
  );

  const closePlaylistDetail = useCallback(() => {
    isOpeningPlaylistRef.current = false;
    if (!isPlaylistDetailVisibleRef.current) {
      return;
    }
    lastBackExitPressRef.current = 0;

    const stack = navHistoryRef.current;
    const top = stack[stack.length - 1];
    if (top && top.playlistId) {
      stack.pop();
      setActiveTab(top.tab);
      setPendingTab(null);
      setSelectedPlaylistId(top.playlistId);
      setIsPlaylistDetailOfflineOnly(Boolean(top.offlineOnly));
      isPlaylistDetailVisibleRef.current = true;
      setIsPlaylistDetailVisible(true);
      return;
    }

    if (top && top.playlistId === null) {
      stack.pop();
      if (top.tab !== activeTab) {
        setActiveTab(top.tab);
        setPendingTab(null);
        if (top.tab === 'playlists') {
          loadPlaylists();
        } else if (top.tab === 'downloads') {
          loadOfflineTracks();
        }
      }
    }

    isPlaylistDetailVisibleRef.current = false;
    setIsPlaylistDetailVisible(false);
    setIsPlaylistDetailOfflineOnly(false);
    tabContentOpacity.setValue(1);
    shellOpacity.setValue(0);
    fadeOpacity(
      shellOpacity,
      shellTransitionRef,
      1,
      theme.transitions.screenInMs
    );
  }, [activeTab, tabContentOpacity, shellOpacity, fadeOpacity]);

  const openArtistProfile = useCallback(
    (
      target: SelectedArtistTarget,
      options?: { pushCurrentArtist?: boolean }
    ) => {
      if (!target?.name) return;
      lastBackExitPressRef.current = 0;
      tabTransitionRef.current?.stop();
      shellTransitionRef.current?.stop();
      setPendingTab(null);
      setIsSearchFocused(false);

      if (options?.pushCurrentArtist && selectedArtistRef.current) {
        artistHistoryRef.current.push(selectedArtistRef.current);
        if (artistHistoryRef.current.length > 12) {
          artistHistoryRef.current.shift();
        }
      } else {
        artistHistoryRef.current = [];
      }

      selectedArtistRef.current = target;
      setSelectedArtist(target);
    },
    []
  );

  const closeArtistProfile = useCallback(() => {
    lastBackExitPressRef.current = 0;
    if (artistHistoryRef.current.length > 0) {
      const prev = artistHistoryRef.current.pop()!;
      selectedArtistRef.current = prev;
      setSelectedArtist(prev);
      return;
    }

    selectedArtistRef.current = null;
    setSelectedArtist(null);
  }, []);

  useEffect(() => {
    if (isNowPlayingVisible && !activeTrack) {
      closeNowPlayingImmediate();
    }
  }, [isNowPlayingVisible, activeTrack, closeNowPlayingImmediate]);

  const handleCheckUpdates = useCallback(
    async (openModal: boolean = false) => {
      if (isCheckingUpdates) {
        if (openModal) setIsUpdateModalVisible(true);
        return;
      }
      if (availableUpdate && openModal) {
        markUpdatePrompted(availableUpdate);
        setUpdateCheckError(null);
        setIsUpdateModalVisible(true);
        return;
      }
      if (openModal) {
        setUpdateCheckError(null);
        setIsUpdateModalVisible(true);
      }
      setIsCheckingUpdates(true);
      try {
        const res = await checkForAppUpdate({ force: true });
        setInstalledAppVersion(res.installed);
        if (res.status === 'update_available') {
          needsUpdateCheckOnReconnectRef.current = false;
          markUpdatePrompted(res.release);
          setAvailableUpdate(res.release);
          setUpdateCheckError(null);
          setIsUpdateModalVisible(true);
        } else if (res.status === 'up_to_date') {
          needsUpdateCheckOnReconnectRef.current = false;
          if (res.release) {
            setAvailableUpdate(null);
          }
          setUpdateCheckError(null);
          if (!openModal) {
            showToast(`Você já está na versão mais recente (v${res.installed.versionName})`, 'success');
          }
        } else if (res.status === 'error') {
          setUpdateCheckError(res.error);
          if (!openModal) {
            showToast(res.error, 'error');
          }
        }
      } finally {
        setIsCheckingUpdates(false);
      }
    },
    [availableUpdate, isCheckingUpdates, markUpdatePrompted, showToast]
  );

  refreshExternalImportPlaylistsRef.current = () => {
    void (async () => {
      await loadPlaylists();
      const favDetail = await getPlaylistById(FAVORITES_PLAYLIST_ID).catch(() => null);
      const nextFavIds = new Set<string>(
        favDetail ? favDetail.tracks.map((t) => t.trackId) : []
      );
      setFavoriteTrackIds(nextFavIds);
      if (activeTrack?.id) {
        setIsCurrentFavorite(nextFavIds.has(activeTrack.id));
      }
    })();
  };

  useEffect(() => {
    void hydrateExternalImportJob({
      isOffline: isNetworkOffline,
      hasMediaProvider: hasMediaProvider || isMediaProviderBooting(),
      onPlaylistsUpdated: () => refreshExternalImportPlaylistsRef.current(),
    }).catch(() => {});
  }, [hasMediaProvider, isNetworkOffline]);

  const extensionImportAuthHostsKey = extensionImportAuthHosts.join(',');

  useEffect(() => {
    if (!hasMediaProvider || extensionImportAuthHosts.length === 0) {
      setExternalImportSources([]);
      return;
    }
    let cancelled = false;
    void getExternalImportSources()
      .then((rawSources) => {
        if (cancelled) return;
        const valid = (rawSources || [])
          .map((item) => validateExternalImportSource(item, extensionImportAuthHosts))
          .filter((item): item is ExternalImportSource => item !== null);
        setExternalImportSources(valid);
      })
      .catch(() => {
        if (!cancelled) setExternalImportSources([]);
      });
    return () => {
      cancelled = true;
    };
  }, [hasMediaProvider, activeProviderId, extensionImportAuthHostsKey]);

  const handleOpenExternalImport = () => {
    if (isNetworkOffline) {
      showToast(
        'Sem conexão com a internet. Conecte-se para importar de um serviço.',
        'warning'
      );
      return;
    }
    if (!hasMediaProvider) {
      showToast('Conecte uma fonte de músicas para importar playlists externas.', 'warning');
      return;
    }
    setIsExternalImportVisible(true);
  };

  const handleOnboardingOpenImport = async () => {
    // A importação mostra o andamento na notificação, então a permissão vem antes dela
    if (onboardingMode === 'first_run') await requestNotificationPermission();
    setIsExternalImportVisible(true);
  };

  const handleOnboardingEnableLocalMedia = async (): Promise<OnboardingLocalScanResult> => {
    const hasPerm = await checkLocalAudioPermission();
    const granted = hasPerm || (await requestLocalAudioPermission());
    if (!granted) {
      return {
        granted: false,
        validCount: 0,
        tracks: [],
        errorMessage: 'Permissão não concedida. Você pode ativar depois pela aba Baixadas.',
      };
    }
    await setLocalMediaEnabled(true);
    setLocalMediaEnabledState(true);
    const result = await scanAndSyncLocalDeviceAudio();
    await loadOfflineTracks();
    void loadDiscoveryHome({ skipNetwork: true });
    const playableTracks: TrackSummary[] = result.tracks
      .filter((item) => !item.isCorrupted && !item.isHidden)
      .slice(0, 5)
      .map((item) => ({
        id: item.id,
        title: item.title,
        artist: item.artist,
        duration: item.duration,
        formattedDuration: formatDurationSeconds(item.duration),
        thumbnailUrl: item.thumbnailUrl || '',
      }));
    return {
      granted: true,
      validCount: result.validCount,
      tracks: playableTracks,
    };
  };

  const handleOnboardingFinish = ({
    imported,
    localMediaActivated,
    tasteChanged,
    starterPlayback,
  }: OnboardingFinishResult) => {
    if (onboardingMode === 'first_run') {
      void completeOnboarding().catch(() => {});
      void requestNotificationPermission();
    }
    setOnboardingMode(null);

    if (starterPlayback) {
      const isLocalStarter = isLocalDeviceTrackId(starterPlayback.track.id);
      handleTabChange(isLocalStarter ? 'downloads' : 'search', { skipHistory: true });
      void loadDiscoveryHome({ skipNetwork: true });
      activePlaylistRef.current = {
        type: isLocalStarter ? 'downloads' : 'search',
        tracks: starterPlayback.list,
      };
      void handleSelectTrack(starterPlayback.track, starterPlayback.index, {
        preservePlaylistContext: true,
      });
      return;
    }

    handleTabChange(
      localMediaActivated ? 'downloads' : imported ? 'playlists' : 'search',
      { skipHistory: true }
    );
    if (tasteChanged || imported) {
      void loadDiscoveryHome();
    }
  };

  const handleOnboardingClose = (tasteChanged?: boolean) => {
    setOnboardingMode(null);
    if (tasteChanged) {
      void loadDiscoveryHome();
    }
  };

  const hasOtherModalOpen = Boolean(
    onboardingMode ||
    (isNowPlayingVisible && activeTrack) ||
    isAddToPlaylistVisible ||
    isDownloadQueueVisible ||
    isSettingsModalVisible ||
    isBackupModalVisible ||
    isExtensionModalVisible ||
    isExternalImportVisible ||
    editingLocalTrack ||
    pickedPlaylistImport ||
    (isDevMode && isDevMenuVisible) ||
    isDrawerVisible
  );
  hasOtherModalOpenRef.current = hasOtherModalOpen;

  useEffect(() => {
    if (!pendingAutoUpdatePrompt || hasOtherModalOpen) return;
    const pendingKey = pendingAutoUpdatePromptKeyRef.current;
    if (
      !availableUpdate ||
      updateDownloadStatusRef.current === 'downloading' ||
      isUpdateModalVisible
    ) {
      pendingAutoUpdatePromptKeyRef.current = null;
      setPendingAutoUpdatePrompt(false);
      return;
    }
    pendingAutoUpdatePromptKeyRef.current = null;
    setPendingAutoUpdatePrompt(false);
    if (pendingKey && lastAutoPromptedKeyRef.current === pendingKey) {
      return;
    }
    if (pendingKey) {
      lastAutoPromptedKeyRef.current = pendingKey;
    }
    setIsUpdateModalVisible(true);
  }, [pendingAutoUpdatePrompt, hasOtherModalOpen, availableUpdate, isUpdateModalVisible]);

  const hasBlockingModalOpen = Boolean(
    onboardingMode ||
    (isNowPlayingVisible && activeTrack) ||
    isAddToPlaylistVisible ||
    isDownloadQueueVisible ||
    isSettingsModalVisible ||
    isUpdateModalVisible ||
    isExternalImportVisible ||
    (isDevMode && isDevMenuVisible) ||
    isDrawerVisible
  );

  useBackHandler(
    !isPlaylistDetailVisible &&
    !selectedArtist &&
    !hasBlockingModalOpen &&
    activeTab === 'playlists' &&
    isQuickCreateVisible,
    () => {
      setIsQuickCreateVisible(false);
      setQuickCreateName('');
      return true;
    },
    BACK_PRIORITY.INLINE_OVERLAY
  );

  useBackHandler(
    !isPlaylistDetailVisible &&
    !selectedArtist &&
    !hasBlockingModalOpen &&
    activeTab === 'downloads' &&
    downloadsSearchQuery.trim().length > 0,
    () => {
      setDownloadsSearchQuery('');
      return true;
    },
    BACK_PRIORITY.SUBSCREEN_MODE
  );

  useBackHandler(
    !isPlaylistDetailVisible && !selectedArtist && !hasBlockingModalOpen,
    () => {
      if (isOpeningPlaylistRef.current) {
        isOpeningPlaylistRef.current = false;
        shellTransitionRef.current?.stop();
        shellTransitionRef.current = null;
        const stack = navHistoryRef.current;
        if (stack.length > 0 && stack[stack.length - 1].playlistId === null) {
          stack.pop();
        }
        lastBackExitPressRef.current = 0;
        fadeOpacity(
          shellOpacity,
          shellTransitionRef,
          1,
          theme.transitions.screenInMs
        );
        return true;
      }

      const stack = navHistoryRef.current;
      if (stack.length > 0) {
        const prev = stack.pop()!;
        lastBackExitPressRef.current = 0;
        if (prev.playlistId) {
          setActiveTab(prev.tab);
          setPendingTab(null);
          setSelectedPlaylistId(prev.playlistId);
          isPlaylistDetailVisibleRef.current = true;
          setIsPlaylistDetailVisible(true);
        } else {
          handleTabChange(prev.tab, { skipHistory: true });
        }
        return true;
      }

      const currentTab = pendingTab ?? activeTab;
      if (currentTab !== 'search') {
        lastBackExitPressRef.current = 0;
        handleTabChange('search', { skipHistory: true });
        return true;
      }

      const now = Date.now();
      if (now - lastBackExitPressRef.current < EXIT_PROMPT_MS) {
        lastBackExitPressRef.current = 0;
        setToastMessage(null);
        return false;
      }

      lastBackExitPressRef.current = now;
      setToastMessage(EXIT_PROMPT_MESSAGE);
      return true;
    },
    BACK_PRIORITY.TAB_HISTORY
  );

  useEffect(() => {
    return () => {
      tabTransitionRef.current?.stop();
      shellTransitionRef.current?.stop();
    };
  }, []);

  useEffect(() => {
    return attachSupportNotificationListeners(openSupportFromNotification);
  }, [openSupportFromNotification]);

  // Rastreamento de reprodução real (>= 30s) para disparo de notificação de apoio
  useEffect(() => {
    if (!nativeActiveTrack?.id) {
      playtimeTrackerRef.current.reset();
      return;
    }
    if (!isPlaying) return;

    let active = true;
    const trackId = nativeActiveTrack.id;

    const sampleProgress = async () => {
      try {
        const progress = await getProgress();
        if (!active) return;
        const counted = playtimeTrackerRef.current.recordProgressSample(
          trackId,
          progress.position
        );
        if (counted) {
          await incrementPlaybackHistoryPlayCount(trackId).catch(() => {});
          void loadDiscoveryHome({ skipNetwork: true });
          await incrementDailySupportPlayCount();
          await triggerSupportNotificationIfEligible();
        }
      } catch {
        // Ignora erro transitório de leitura de progresso
      }
    };

    sampleProgress();
    const interval = setInterval(sampleProgress, 1000);
    if (interval && typeof (interval as any).unref === 'function') {
      (interval as any).unref();
    }

    return () => {
      active = false;
      clearInterval(interval);
    };
  }, [isPlaying, nativeActiveTrack?.id]);

  // Limpeza automática do banner de erro quando a reprodução inicia com sucesso
  useEffect(() => {
    if (isPlaying) {
      setErrorMessage(null);
    }
  }, [isPlaying]);

  // Limpeza automática do banner de erro após 8 segundos
  useEffect(() => {
    if (errorMessage) {
      const timer = setTimeout(() => {
        setErrorMessage(null);
      }, 8000);
      return () => clearTimeout(timer);
    }
  }, [errorMessage]);

  const handleToggleFavorite = async () => {
    if (!activeTrack?.id) return;
    try {
      const input: TrackInput = {
        id: activeTrack.id,
        title: activeTrack.title || 'Música',
        artist: activeTrack.artist || 'Artista',
        duration: activeTrack.duration || 0,
        thumbnailUrl:
          typeof activeTrack.artwork === 'string' ? activeTrack.artwork : '',
      };
      const nowFav = await toggleFavorite(input);
      setIsCurrentFavorite(nowFav);
      setFavoriteTrackIds((prev) => {
        const next = new Set(prev);
        if (nowFav) next.add(activeTrack.id);
        else next.delete(activeTrack.id);
        return next;
      });
      await loadPlaylists();
      void loadDiscoveryHome({ skipNetwork: true });
    } catch (err) {
      console.error('Falha ao alternar favorito:', err);
    }
  };

  const handleOpenAddToPlaylist = (track: TrackInput | PlayableTrack) => {
    setTrackToAddToPlaylist({
      id: track.id,
      title: track.title,
      artist: track.artist,
      duration: track.duration,
      thumbnailUrl: track.thumbnailUrl,
    });
    setIsAddToPlaylistVisible(true);
  };

  /**
   * Converte uma faixa clicável para formato de faixa nativa do player
   */
  const resolvePlayableToTrack = async (
    track: PlayableTrack
  ): Promise<Track> => {
    const localUri = await getLocalTrackUri(track.id);
    if (localUri) {
      return {
        id: track.id,
        url: localUri,
        title: track.title,
        artist: track.artist,
        artwork: track.thumbnailUrl,
        duration: track.duration,
      };
    }
    if (isLocalDeviceTrackId(track.id)) {
      throw new Error(`Arquivo local corrompido ou indisponível: "${track.title}"`);
    }
    const streamInfo = await getAudioStream(track.id);
    const reconciledPlaylist = await reconcileStreamMetadataAsync(track, streamInfo);
    if (reconciledPlaylist.artist !== track.artist) {
      trackArtistsMapRef.current.delete(track.id);
    } else {
      rememberTrackArtists(track);
    }
    return {
      id: track.id,
      url: buildUnthrottledPlaybackUrl(streamInfo.streamUrl, streamInfo.contentLength),
      title: reconciledPlaylist.title,
      artist: reconciledPlaylist.artist,
      artwork: track.thumbnailUrl || streamInfo.thumbnailUrl,
      duration: streamInfo.duration || track.duration,
      userAgent: streamInfo.userAgent,
      headers: streamInfo.headers,
      contentType: streamInfo.mimeType,
    };
  };

  /**
   * Faixa que não vai entrar agora: sai da fila exibida. Falhas com nova tentativa agendada são
   * esperadas e não geram log.
   */
  const warnSkippedPlaylistTrack = (item: PlayableTrack, outcome: string, err: unknown) => {
    const reasons = extractInstanceErrorReasons(err) ?? [
      err instanceof Error ? err.message : String(err),
    ];
    console.warn(`[PlaylistQueue] "${item.title}" ${outcome}: ${reasons[0]}`);
    if (queuePlanRef.current?.tracks.delete(item.id)) refreshQueuePlan();
  };

  /**
   * Continua resolvendo o que falta do plano numa nova época (ex.: o usuário tocou outra música
   * sem sair da playlist), para a fila exibida nunca encolher sozinha.
   */
  const resumeQueuePlan = async (epoch: number): Promise<void> => {
    const plan = queuePlanRef.current;
    if (!plan || queueGenerationRef.current !== epoch) return;
    if (playlistEnqueueInFlightRef.current?.epoch === epoch) return;
    const nativeIds = await runQueueOp(async () => (await getQueue()).map((t) => t.id)).catch(
      () => null
    );
    if (!nativeIds || queueGenerationRef.current !== epoch || queuePlanRef.current !== plan) return;
    queuedTrackIdsRef.current = new Set([...nativeIds, ...plan.removed]);
    const remaining = plan.order.flatMap((id) => {
      const item = plan.tracks.get(id);
      return item && !queuedTrackIdsRef.current.has(id) ? [item.source] : [];
    });
    if (remaining.length === 0) return;
    // IDs presos por resoluções da época anterior seriam ignorados pelo novo lote
    inFlightQueueIdsRef.current.clear();
    await enqueuePlaylistRemainingTracks(epoch, remaining);
  };

  const clearPendingPlaylistRemainder = () => {
    pendingPlaylistRemainderRef.current = null;
    if (playlistRetryTimerRef.current) {
      cancelBackgroundTimer(playlistRetryTimerRef.current);
      playlistRetryTimerRef.current = null;
    }
  };

  /**
   * Resolve e adiciona em ordem todas as faixas restantes de uma playlist logo após a faixa escolhida.
   * Interrompe imediatamente se a geração da fila mudar. Registra TODA execução em
   * `playlistEnqueueInFlightRef` para impedir que a rádio entre no meio da playlist.
   * Em falhas temporárias/rede retém para retentativa; em erros desconhecidos não bloqueia as
   * seguintes e retenta na próxima reconexão; em falhas permanentes descarta sem bloquear.
   */
  const enqueuePlaylistRemainingTracks = (
    epoch: number,
    remainingTracks: PlayableTrack[],
    retryAttempt: number = 0,
    trackRetryCounts: Map<string, number> = new Map(),
    existingReconnectOnlyTracks: PlayableTrack[] = []
  ): Promise<void> => {
    if (!remainingTracks || remainingTracks.length === 0) return Promise.resolve();
    if (queueGenerationRef.current !== epoch) return Promise.resolve();
    if (playlistEnqueueInFlightRef.current?.epoch === epoch) {
      return playlistEnqueueInFlightRef.current.promise;
    }

    let runPromise: Promise<void> | null = null;
    runPromise = (async () => {
      let notifyAwaitingRadioFallback = false;
      try {
        const batchSize = isWifiConnection() ? 4 : 2;
        const failedTracks: PlayableTrack[] = [];
        const reconnectOnlyTracks: PlayableTrack[] = [...existingReconnectOnlyTracks];
        const reconnectOnlyIds = new Set(reconnectOnlyTracks.map((t) => t.id));
        let haltedIndex = remainingTracks.length;
        let consecutiveFailedBatches = 0;
        let lastQueueSyncAt = Date.now();
        let isQueueSyncPending = false;

        const insertResolvedBatch = async (validTracks: Track[]) => {
          if (validTracks.length === 0) return;
          await runQueueOp(async () => {
            const readQueue = () =>
              Promise.all([
                getQueue().catch(() => [] as Track[]),
                getActiveTrackIndex().catch(() => undefined),
              ]);
            // Removidas pelo usuário enquanto resolviam não entram mais
            const positions = getPlanPositions(queuePlanRef.current);
            const wanted = validTracks
              .filter((t) => !queuePlanRef.current?.removed.has(t.id))
              .sort((a, b) => (positions.get(a.id) ?? 0) - (positions.get(b.id) ?? 0));
            const [currentQ, currentActiveIdx] = await readQueue();
            if (queueGenerationRef.current !== epoch || wanted.length === 0) return;
            const needsInsert = wanted.some(
              (t) => findPlannedInsertIndex(currentQ, currentActiveIdx, queuePlanRef.current, t.id) >= 0
            );
            if (!needsInsert) {
              await addTracksToQueue(wanted);
              return;
            }
            for (const track of wanted) {
              const [qNow, activeNow] = await readQueue();
              if (queueGenerationRef.current !== epoch) return;
              const insertAt = findPlannedInsertIndex(qNow, activeNow, queuePlanRef.current, track.id);
              if (insertAt >= 0) {
                await insertUpcomingTrackAtIndex(track, insertAt);
              } else {
                await addTracksToQueue([track]);
              }
            }
          });
        };

        for (let i = 0; i < remainingTracks.length; i += batchSize) {
          if (queueGenerationRef.current !== epoch) return;
          if (isCurrentlyOffline()) {
            haltedIndex = i;
            break;
          }

          // O usuário pode ter reordenado a fila: resolve primeiro o que toca antes
          const planPositions = getPlanPositions(queuePlanRef.current);
          const byPlan = (t: PlayableTrack) => planPositions.get(t.id) ?? Number.MAX_SAFE_INTEGER;
          remainingTracks = [
            ...remainingTracks.slice(0, i),
            ...remainingTracks.slice(i).sort((a, b) => byPlan(a) - byPlan(b)),
          ];
          const chunk = remainingTracks.slice(i, i + batchSize);
          const batchOutcomes = await Promise.all(
            chunk.map(
              async (
                item
              ): Promise<{
                item: PlayableTrack;
                track: Track | null;
                retryable: boolean;
                networkError: boolean;
                deferUntilReconnect: boolean;
              }> => {
                if (
                  !item?.id ||
                  queuedTrackIdsRef.current.has(item.id) ||
                  inFlightQueueIdsRef.current.has(item.id)
                ) {
                  return {
                    item,
                    track: null,
                    retryable: false,
                    networkError: false,
                    deferUntilReconnect: false,
                  };
                }
                inFlightQueueIdsRef.current.add(item.id);
                try {
                  const resolved = await resolvePlayableToTrack(item);
                  return {
                    item,
                    track: resolved,
                    retryable: false,
                    networkError: false,
                    deferUntilReconnect: false,
                  };
                } catch (err) {
                  // Tentativas feitas offline não contam no limite individual nem descartam faixas
                  if (isCurrentlyOffline()) {
                    return {
                      item,
                      track: null,
                      retryable: true,
                      networkError: true,
                      deferUntilReconnect: false,
                    };
                  }
                  const isPermanent =
                    isLocalDeviceTrackId(item.id) || isPermanentTrackError(err);
                  if (isPermanent) {
                    permanentlyFailedPlaylistIdsRef.current.add(item.id);
                    warnSkippedPlaylistTrack(item, 'indisponível', err);
                    return {
                      item,
                      track: null,
                      retryable: false,
                      networkError: false,
                      deferUntilReconnect: false,
                    };
                  }
                  const networkError = isNetworkLikeError(err);
                  const prevRetries = trackRetryCounts.get(item.id) ?? 0;
                  if (prevRetries >= MAX_PLAYLIST_TRACK_RETRIES) {
                    // Limite atingido com a rede online (inclusive para erros temporários):
                    // move para reconnectOnlyTracks sem descartar, liberando o restante e a rádio
                    warnSkippedPlaylistTrack(item, 'adiada até reconectar', err);
                    return {
                      item,
                      track: null,
                      retryable: false,
                      networkError,
                      deferUntilReconnect: true,
                    };
                  }
                  trackRetryCounts.set(item.id, prevRetries + 1);
                  return {
                    item,
                    track: null,
                    retryable: true,
                    networkError,
                    deferUntilReconnect: false,
                  };
                } finally {
                  inFlightQueueIdsRef.current.delete(item.id);
                }
              }
            )
          );

          if (queueGenerationRef.current !== epoch) return;

          const validTracks: Track[] = [];
          let chunkRetryableFailures = 0;
          let chunkNetworkFailures = 0;
          for (const outcome of batchOutcomes) {
            if (outcome.track && !queuedTrackIdsRef.current.has(outcome.track.id)) {
              queuedTrackIdsRef.current.add(outcome.track.id);
              validTracks.push(outcome.track);
            } else if (outcome.retryable) {
              failedTracks.push(outcome.item);
              chunkRetryableFailures += 1;
              if (outcome.networkError) {
                chunkNetworkFailures += 1;
              }
            } else if (
              outcome.deferUntilReconnect &&
              outcome.item?.id &&
              !reconnectOnlyIds.has(outcome.item.id)
            ) {
              reconnectOnlyIds.add(outcome.item.id);
              reconnectOnlyTracks.push(outcome.item);
              if (outcome.networkError) {
                chunkNetworkFailures += 1;
              }
            }
          }

          if (validTracks.length > 0) {
            consecutiveFailedBatches = 0;
            await insertResolvedBatch(validTracks);
            if (queueGenerationRef.current !== epoch) return;
            isQueueSyncPending = true;
            if (Date.now() - lastQueueSyncAt >= PLAYLIST_LOAD_SYNC_INTERVAL_MS) {
              await syncPlayerQueue();
              lastQueueSyncAt = Date.now();
              isQueueSyncPending = false;
            }
            void tryAdvanceAwaitingNextTrack(epoch);
          } else if (isCurrentlyOffline()) {
            haltedIndex = i + batchSize;
            break;
          } else if (chunkNetworkFailures > 0) {
            consecutiveFailedBatches += 1;
            // Limita sondagem durante queda real sem travar eternamente nas primeiras faixas
            if (consecutiveFailedBatches >= MAX_CONSECUTIVE_FAILED_BATCHES) {
              haltedIndex = i + batchSize;
              break;
            }
          }
        }

        if (queueGenerationRef.current !== epoch) return;
        if (isQueueSyncPending) {
          await syncPlayerQueue();
          if (queueGenerationRef.current !== epoch) return;
        }

        // Começa pelas faixas ainda não tentadas no próximo ciclo, garantindo que toda faixa seja alcançada
        const unqueuedRemainder = [
          ...remainingTracks.slice(haltedIndex),
          ...failedTracks,
        ].filter((t) => Boolean(t?.id) && !queuedTrackIdsRef.current.has(t.id));

        const unqueuedReconnectOnly = reconnectOnlyTracks.filter(
          (t) => Boolean(t?.id) && !queuedTrackIdsRef.current.has(t.id)
        );

        if (unqueuedRemainder.length === 0 && unqueuedReconnectOnly.length === 0) {
          if (pendingPlaylistRemainderRef.current?.epoch === epoch) {
            clearPendingPlaylistRemainder();
          }
          if (awaitingNextTrackRef.current?.epoch === epoch) {
            notifyAwaitingRadioFallback = true;
          }
          return;
        }

        pendingPlaylistRemainderRef.current = {
          epoch,
          tracks: unqueuedRemainder,
          reconnectOnlyTracks: unqueuedReconnectOnly,
          retries: retryAttempt,
          trackRetryCounts,
        };

        if (unqueuedRemainder.length === 0) {
          if (awaitingNextTrackRef.current?.epoch === epoch) {
            notifyAwaitingRadioFallback = true;
          }
          return;
        }

        if (
          !isCurrentlyOffline() &&
          retryAttempt < PLAYLIST_REMAINDER_RETRY_DELAYS_MS.length
        ) {
          const delayMs =
            playlistRemainderRetryDelayOverrideMs ??
            PLAYLIST_REMAINDER_RETRY_DELAYS_MS[retryAttempt];
          if (playlistRetryTimerRef.current) {
            cancelBackgroundTimer(playlistRetryTimerRef.current);
          }
          playlistRetryTimerRef.current = scheduleBackgroundTimer(() => {
            playlistRetryTimerRef.current = null;
            const pending = pendingPlaylistRemainderRef.current;
            if (!pending || pending.epoch !== epoch || queueGenerationRef.current !== epoch) {
              return;
            }
            if (pending.tracks.length === 0) return;
            pendingPlaylistRemainderRef.current = null;
            void enqueuePlaylistRemainingTracks(
              epoch,
              pending.tracks,
              retryAttempt + 1,
              pending.trackRetryCounts,
              pending.reconnectOnlyTracks
            );
          }, delayMs);
        }
      } finally {
        if (playlistEnqueueInFlightRef.current?.promise === runPromise) {
          playlistEnqueueInFlightRef.current = null;
        }
        if (
          notifyAwaitingRadioFallback &&
          queueGenerationRef.current === epoch &&
          awaitingNextTrackRef.current?.epoch === epoch &&
          !isCurrentlyOffline() &&
          isMediaProviderAvailable()
        ) {
          void resumeQueueAndFillRef.current(epoch);
        }
      }
    })();

    playlistEnqueueInFlightRef.current = { epoch, promise: runPromise };
    return runPromise;
  };

  resumePendingPlaylistRef.current = async (options?: { includeReconnectOnly?: boolean }) => {
    const currentEpoch = queueGenerationRef.current;
    if (playlistEnqueueInFlightRef.current?.epoch === currentEpoch) {
      await playlistEnqueueInFlightRef.current.promise;
    }
    const pending = pendingPlaylistRemainderRef.current;
    if (!pending || isCurrentlyOffline() || !isMediaProviderAvailable()) return;
    if (pending.epoch !== queueGenerationRef.current) {
      clearPendingPlaylistRemainder();
      return;
    }
    const includeReconnectOnly = Boolean(options?.includeReconnectOnly);
    const tracksToRun: PlayableTrack[] = [...pending.tracks];
    const remainingReconnectOnly: PlayableTrack[] = [];
    if (includeReconnectOnly) {
      // Reconexão real: restaura também reconnectOnlyTracks, zera o limite individual e recompõe ordem original
      const seen = new Set(tracksToRun.map((t) => t.id));
      for (const t of pending.reconnectOnlyTracks) {
        if (t?.id && !seen.has(t.id)) {
          seen.add(t.id);
          tracksToRun.push(t);
        }
      }
      pending.trackRetryCounts.clear();
      const planPositions = getPlanPositions(queuePlanRef.current);
      const byPlan = (t: PlayableTrack) => planPositions.get(t.id) ?? Number.MAX_SAFE_INTEGER;
      tracksToRun.sort((a, b) => byPlan(a) - byPlan(b));
    } else {
      remainingReconnectOnly.push(...pending.reconnectOnlyTracks);
    }
    if (tracksToRun.length === 0) return;
    clearPendingPlaylistRemainder();
    await enqueuePlaylistRemainingTracks(
      pending.epoch,
      tracksToRun,
      includeReconnectOnly ? 0 : pending.retries,
      pending.trackRetryCounts,
      remainingReconnectOnly
    );
  };

  /**
   * Renova as URLs assinadas das próximas faixas remotas na fila nativa após reconexão ou
   * troca Wi-Fi <-> dados móveis, evitando erro 403/delay quando a música atual terminar.
   */
  refreshUpcomingUrlsRef.current = async () => {
    if (
      refreshUpcomingUrlsInFlightRef.current ||
      interruptedPlaybackRef.current?.inFlight ||
      isCurrentlyOffline() ||
      !isMediaProviderAvailable()
    ) {
      return;
    }
    const epoch = queueGenerationRef.current;
    refreshUpcomingUrlsInFlightRef.current = true;
    try {
      const [queue, activeIdx] = await Promise.all([
        getQueue().catch(() => [] as Track[]),
        getActiveTrackIndex().catch(() => undefined),
      ]);
      if (
        queueGenerationRef.current !== epoch ||
        activeIdx === undefined ||
        activeIdx < 0 ||
        activeIdx >= queue.length - 1
      ) {
        return;
      }

      const candidates = queue
        .slice(activeIdx + 1, activeIdx + 1 + UPCOMING_URL_REFRESH_COUNT)
        .map((track, offset) => ({ track, index: activeIdx + 1 + offset }))
        .filter(
          ({ track }) =>
            Boolean(track?.id) &&
            !isLocalDeviceTrackId(track.id) &&
            typeof track.url === 'string' &&
            /^https:\/\//i.test(track.url)
        );

      let updatedAny = false;
      for (const { track, index } of candidates) {
        if (queueGenerationRef.current !== epoch || isCurrentlyOffline()) break;
        try {
          const localUri = await getLocalTrackUri(track.id).catch(() => null);
          if (queueGenerationRef.current !== epoch) break;
          if (localUri) {
            const ok = await replaceUpcomingTrackAtIndex(index, track.id, {
              id: track.id,
              url: localUri,
              title: track.title || 'Música',
              artist: track.artist || 'Artista',
              artwork: typeof track.artwork === 'string' ? track.artwork : undefined,
              duration: track.duration,
            });
            if (ok) updatedAny = true;
            continue;
          }
          invalidateStreamCache(track.id);
          const streamInfo = await getAudioStream(track.id);
          if (queueGenerationRef.current !== epoch) break;
          const ok = await replaceUpcomingTrackAtIndex(index, track.id, {
            id: track.id,
            url: buildUnthrottledPlaybackUrl(streamInfo.streamUrl, streamInfo.contentLength),
            title: track.title || streamInfo.title || 'Música',
            artist: track.artist || streamInfo.artist || 'Artista',
            artwork:
              (typeof track.artwork === 'string' && track.artwork) ||
              streamInfo.thumbnailUrl,
            duration: streamInfo.duration || track.duration,
            userAgent: streamInfo.userAgent,
            headers: streamInfo.headers,
            contentType: streamInfo.mimeType,
          });
          if (ok) updatedAny = true;
        } catch {
          // Melhor esforço: se falhar agora, o PlaybackError da transição assume
        }
      }
      if (updatedAny && queueGenerationRef.current === epoch) {
        await syncPlayerQueue();
      }
    } finally {
      refreshUpcomingUrlsInFlightRef.current = false;
    }
  };

  const handlePlayPlaylist = async (
    tracks: PlayableTrack[],
    startIndex: number = 0,
    options?: { shuffle?: boolean; playlistId?: string | null }
  ) => {
    if (!tracks || tracks.length === 0) return;
    const requestedTrack =
      startIndex >= 0 && startIndex < tracks.length ? tracks[startIndex] : tracks[0];
    const playableTracks = tracks.filter(
      (t) => !(t as { isCorrupted?: boolean }).isCorrupted
    );
    if (playableTracks.length === 0) {
      showToast('Nenhuma faixa válida disponível para reprodução.', 'error');
      return;
    }
    const orderedTracks = options?.shuffle ? shuffleArray(playableTracks) : playableTracks;
    const matchedIdx =
      !options?.shuffle && requestedTrack
        ? orderedTracks.findIndex((t) => t.id === requestedTrack.id)
        : 0;
    const safeIndex =
      !options?.shuffle && matchedIdx >= 0 && matchedIdx < orderedTracks.length
        ? matchedIdx
        : 0;
    const targetTrack = orderedTracks[safeIndex];
    if (isCurrentlyOffline() && !isLocalDeviceTrackId(targetTrack.id)) {
      const targetLocalUri = await getLocalTrackUri(targetTrack.id);
      if (!targetLocalUri) {
        revealOfflineBanner();
        return;
      }
    }
    activePlaylistRef.current = {
      type: 'playlist',
      tracks: orderedTracks,
    };
    await handleSelectTrack(targetTrack, safeIndex, {
      resetQueueForPlaylist: true,
      initialShuffle: Boolean(options?.shuffle),
    });

    // Playlist ouvida sobe na lista, só depois de a música realmente começar
    if (options?.playlistId) {
      const active = await getActiveTrack().catch(() => undefined);
      if (active?.id !== targetTrack.id) return;
      try {
        await markPlaylistPlayed(options.playlistId);
        await loadPlaylists();
      } catch (err) {
        console.warn('[Playlists] Falha ao registrar playlist ouvida:', err);
      }
    }
  };

  const handleQuickCreatePlaylist = async () => {
    if (!quickCreateName.trim()) return;
    try {
      await createPlaylist(quickCreateName.trim());
      setQuickCreateName('');
      setIsQuickCreateVisible(false);
      await loadPlaylists();
    } catch (err) {
      console.error('Falha ao criar playlist rápida:', err);
    }
  };

  const clearLiveSearchDebounce = useCallback(() => {
    if (liveSearchDebounceRef.current !== null) {
      clearTimeout(liveSearchDebounceRef.current);
      liveSearchDebounceRef.current = null;
    }
  }, []);

  const dismissSearchKeyboard = useCallback(() => {
    setIsSearchFocused(false);
    setSearchDismissToken((prev) => prev + 1);
    Keyboard?.dismiss?.();
  }, []);

  const confirmCurrentSearchHistory = useCallback(() => {
    const term = (lastSearchedQueryRef.current || query).trim();
    if (!term || isDirectLinkLikeQuery(term)) return;
    recordSearchHistory(term)
      .then(setRecentSearchQueries)
      .catch(() => {});
  }, [query]);

  const hydrateSearchResultBadges = useCallback(async (tracks: TrackSummary[], seq: number) => {
    // Consulta em lote no SQLite sem descartar IDs já carregados de playlists/aba Baixadas
    const resultIds = tracks.map((t) => t.id);
    const downloadedSet = await getDownloadedTrackIds(resultIds);
    if (seq !== searchSeqRef.current) return;
    setDownloadedIds((prev) => new Set([...prev, ...downloadedSet]));

    const favoriteSet = await getFavoriteTrackIds(resultIds);
    if (seq !== searchSeqRef.current) return;
    setFavoriteTrackIds(favoriteSet);
  }, []);

  useEffect(() => {
    return () => {
      clearLiveSearchDebounce();
      searchSeqRef.current += 1;
      inFlightSearchQueryRef.current = null;
      inFlightManualConfirmedRef.current = false;
    };
  }, [clearLiveSearchDebounce]);

  useEffect(() => {
    if (activeTab !== 'search') {
      clearLiveSearchDebounce();
      setIsLiveSearchPending(false);
      return;
    }

    const trimmed = query.trim();
    if (!trimmed) {
      clearLiveSearchDebounce();
      searchSeqRef.current += 1;
      inFlightSearchQueryRef.current = null;
      inFlightManualConfirmedRef.current = false;
      setIsLiveSearchPending(false);
      setIsLiveSearchFetching(false);
      if (
        lastSearchedQueryRef.current ||
        searchResultsRef.current.length > 0 ||
        searchArtistsResultsRef.current.length > 0
      ) {
        setSearchResults([]);
        setSearchArtistsResults([]);
        setSearchContinuationToken(null);
        setLastSearchedQuery('');
        setSearchPrewarmIds([]);
      }
      return;
    }

    if (!isSearchFocused) {
      clearLiveSearchDebounce();
      setIsLiveSearchPending(false);
      if (!inFlightManualConfirmedRef.current) {
        searchSeqRef.current += 1;
        inFlightSearchQueryRef.current = null;
        setIsLiveSearchFetching(false);
      }
      return;
    }

    // Não dispara busca automática para < 3 caracteres ou links/URLs diretos
    if (trimmed.length < LIVE_SEARCH_MIN_CHARS || isDirectLinkLikeQuery(trimmed)) {
      clearLiveSearchDebounce();
      if (!inFlightManualConfirmedRef.current) {
        searchSeqRef.current += 1;
        inFlightSearchQueryRef.current = null;
        setIsLiveSearchFetching(false);
      }
      setIsLiveSearchPending(false);
      return;
    }

    // Offline, sem provedor ativo ou em cooldown de HTTP 429: 0 rede, sem skeleton e sem banner de erro
    if (
      isNetworkOffline ||
      isCurrentlyOffline() ||
      !hasMediaProvider ||
      !isMediaProviderAvailable() ||
      isExtensionRateLimitedRecently()
    ) {
      clearLiveSearchDebounce();
      if (!inFlightManualConfirmedRef.current) {
        searchSeqRef.current += 1;
        inFlightSearchQueryRef.current = null;
        setIsLiveSearchFetching(false);
      }
      setIsLiveSearchPending(false);
      return;
    }

    const normalizedKey = normalizeSearchCacheKey(trimmed);

    if (inFlightSearchQueryRef.current === normalizedKey) {
      clearLiveSearchDebounce();
      setIsLiveSearchPending(false);
      return;
    }

    if (normalizeSearchCacheKey(lastSearchedQueryRef.current) === normalizedKey) {
      clearLiveSearchDebounce();
      setIsLiveSearchPending(false);
      return;
    }

    const cached = liveSearchCacheRef.current.get(normalizedKey);
    if (cached) {
      clearLiveSearchDebounce();
      const seq = ++searchSeqRef.current;
      inFlightSearchQueryRef.current = null;
      inFlightManualConfirmedRef.current = false;
      setIsLiveSearchPending(false);
      setIsLiveSearchFetching(false);
      setSearchResults(cached.tracks);
      setSearchArtistsResults(cached.artists);
      setSearchContinuationToken(cached.continuationToken);
      setLastSearchedQuery(trimmed);
      setSearchPrewarmIds([]);
      setErrorMessage(null);
      void hydrateSearchResultBadges(cached.tracks, seq);
      return;
    }

    // Skeleton imediato enquanto segura a chamada real por 800ms sem digitar
    clearLiveSearchDebounce();
    searchSeqRef.current += 1;
    inFlightSearchQueryRef.current = null;
    inFlightManualConfirmedRef.current = false;
    setIsLiveSearchFetching(false);
    setIsLiveSearchPending(true);
    setErrorMessage(null);

    const debounceMs = liveSearchDebounceOverrideMs ?? LIVE_SEARCH_DEBOUNCE_MS;
    const scheduledSeq = searchSeqRef.current;
    const timer = setTimeout(() => {
      liveSearchDebounceRef.current = null;
      if (scheduledSeq !== searchSeqRef.current) return;

      if (
        isCurrentlyOffline() ||
        !isMediaProviderAvailable() ||
        isExtensionRateLimitedRecently()
      ) {
        setIsLiveSearchPending(false);
        setLiveRateLimitTick((t) => t + 1);
        return;
      }

      const seq = ++searchSeqRef.current;
      inFlightSearchQueryRef.current = normalizedKey;
      inFlightManualConfirmedRef.current = false;
      setIsLiveSearchPending(false);
      setIsLiveSearchFetching(true);

      void (async () => {
        try {
          const page = await searchTracksPage(trimmed, {
            targetCount: LIVE_SEARCH_TARGET_COUNT,
          });
          const artists = page.artists ?? [];
          liveSearchCacheRef.current.set(normalizedKey, {
            tracks: page.tracks,
            artists,
            continuationToken: page.continuationToken,
          });
          if (seq !== searchSeqRef.current) return;

          setSearchResults(page.tracks);
          // Só pré-aquece /player se o usuário confirmou com Enter durante o voo
          setSearchPrewarmIds(
            inFlightManualConfirmedRef.current
              ? page.tracks.slice(0, 3).map((t) => t.id)
              : []
          );
          setSearchArtistsResults(artists);
          setSearchContinuationToken(page.continuationToken);
          setLastSearchedQuery(trimmed);

          await hydrateSearchResultBadges(page.tracks, seq);
        } catch (err: unknown) {
          if (seq !== searchSeqRef.current) return;
          setSearchResults([]);
          setSearchArtistsResults([]);
          setSearchContinuationToken(null);
          setSearchPrewarmIds([]);
          if (inFlightManualConfirmedRef.current) {
            setLastSearchedQuery(trimmed);
            setErrorMessage(formatSearchErrorMessage(err, 'search'));
          } else {
            // Busca live não faz retry automático nem exibe banner vermelho de erro
            setLastSearchedQuery('');
          }
          setLiveRateLimitTick((t) => t + 1);
        } finally {
          if (seq === searchSeqRef.current) {
            inFlightSearchQueryRef.current = null;
            inFlightManualConfirmedRef.current = false;
            setIsLiveSearchFetching(false);
          }
        }
      })();
    }, debounceMs);
    (timer as { unref?: () => void }).unref?.();
    liveSearchDebounceRef.current = timer;

    return () => {
      clearLiveSearchDebounce();
    };
  }, [
    activeTab,
    clearLiveSearchDebounce,
    hasMediaProvider,
    hydrateSearchResultBadges,
    isNetworkOffline,
    isSearchFocused,
    query,
  ]);

  const handleSearch = async (overrideQuery?: string) => {
    const targetQuery = typeof overrideQuery === 'string' ? overrideQuery : query;
    const trimmed = targetQuery.trim();
    if (!trimmed) return;

    const normalizedKey = normalizeSearchCacheKey(trimmed);
    const isDirectLink = isDirectLinkLikeQuery(trimmed);

    // Cancela qualquer espera de debounce pendente para evitar duplicidade
    clearLiveSearchDebounce();
    setIsLiveSearchPending(false);
    lastBackExitPressRef.current = 0;

    if (typeof overrideQuery === 'string') {
      setQuery(overrideQuery);
    }

    if (!isDirectLink) {
      recordSearchHistory(trimmed)
        .then(setRecentSearchQueries)
        .catch(() => { });
    }

    // Reaproveita busca idêntica já em voo (live ou duplo Enter) sem disparar 2ª chamada
    if (inFlightSearchQueryRef.current === normalizedKey) {
      inFlightManualConfirmedRef.current = true;
      return;
    }

    // Mesma query já carregada e visível: 0 chamadas extras, apenas fecha teclado e habilita prewarm
    if (
      !isDirectLink &&
      normalizeSearchCacheKey(lastSearchedQueryRef.current) === normalizedKey &&
      !errorMessageRef.current &&
      (searchResultsRef.current.length > 0 || searchArtistsResultsRef.current.length > 0)
    ) {
      setSearchPrewarmIds(searchResultsRef.current.slice(0, 3).map((t) => t.id));
      return;
    }

    if (!isDirectLink) {
      const cached = liveSearchCacheRef.current.get(normalizedKey);
      if (cached) {
        const seq = ++searchSeqRef.current;
        inFlightSearchQueryRef.current = null;
        inFlightManualConfirmedRef.current = false;
        setIsSearching(false);
        setIsLiveSearchFetching(false);
        setIsLoadingMoreSearch(false);
        setSearchResults(cached.tracks);
        setSearchPrewarmIds(cached.tracks.slice(0, 3).map((t) => t.id));
        setSearchArtistsResults(cached.artists);
        setSearchContinuationToken(cached.continuationToken);
        setLastSearchedQuery(trimmed);
        setErrorMessage(null);
        await hydrateSearchResultBadges(cached.tracks, seq);
        return;
      }
    }

    const seq = ++searchSeqRef.current;
    inFlightSearchQueryRef.current = normalizedKey;
    inFlightManualConfirmedRef.current = true;
    setIsSearching(true);
    setIsLiveSearchFetching(false);
    setIsLoadingMoreSearch(false);
    setSearchArtistsResults([]);
    setSearchContinuationToken(null);
    setLastSearchedQuery(trimmed);
    setErrorMessage(null);

    try {
      let page;
      const attemptStartedAt = Date.now();
      try {
        page = await searchTracksPage(trimmed, { targetCount: 30 });
      } catch (firstErr: unknown) {
        const elapsedMs = Date.now() - attemptStartedAt;
        const canRetryOnce =
          seq === searchSeqRef.current &&
          !isCurrentlyOffline() &&
          !isExtensionRateLimitedRecently() &&
          elapsedMs < SEARCH_RETRY_MAX_ELAPSED_MS &&
          isRetryableSearchTimeoutError(firstErr);
        if (!canRetryOnce) {
          throw firstErr;
        }
        const retryDelayMs = searchRetryDelayOverrideMs ?? DEFAULT_SEARCH_RETRY_BACKOFF_MS;
        if (retryDelayMs > 0) {
          await new Promise<void>((resolve) => {
            scheduleBackgroundTimer(resolve, retryDelayMs);
          });
        }
        if (
          seq !== searchSeqRef.current ||
          isCurrentlyOffline() ||
          isExtensionRateLimitedRecently()
        ) {
          throw firstErr;
        }
        page = await searchTracksPage(trimmed, { targetCount: 30 });
      }
      if (seq !== searchSeqRef.current) return;

      const artists = page.artists ?? [];
      if (!isDirectLink) {
        liveSearchCacheRef.current.set(normalizedKey, {
          tracks: page.tracks,
          artists,
          continuationToken: page.continuationToken,
        });
      }

      setSearchResults(page.tracks);
      setSearchPrewarmIds(page.tracks.slice(0, 3).map((t) => t.id));
      setSearchArtistsResults(artists);
      setSearchContinuationToken(page.continuationToken);

      await hydrateSearchResultBadges(page.tracks, seq);
    } catch (err: unknown) {
      if (seq !== searchSeqRef.current) return;
      setErrorMessage(formatSearchErrorMessage(err, 'search'));
    } finally {
      if (seq === searchSeqRef.current) {
        inFlightSearchQueryRef.current = null;
        inFlightManualConfirmedRef.current = false;
        setIsSearching(false);
      }
    }
  };

  const handleLoadMoreSearch = async () => {
    if (
      isSearching ||
      isLiveSearchFetching ||
      isLoadingMoreSearch ||
      !searchContinuationToken ||
      !lastSearchedQuery
    ) {
      return;
    }

    const seq = searchSeqRef.current;
    const loadedQuery = lastSearchedQuery;
    setIsLoadingMoreSearch(true);
    setErrorMessage(null);

    try {
      const existingIds = new Set(searchResults.map((t) => t.id));
      const page = await searchTracksPage(loadedQuery, {
        targetCount: 30,
        continuationToken: searchContinuationToken,
        excludeIds: existingIds,
      });
      if (seq !== searchSeqRef.current) return;

      const uniqueNew = page.tracks.filter((t) => !existingIds.has(t.id));
      let mergedResults = searchResults;
      if (uniqueNew.length > 0) {
        const prevIds = new Set(searchResults.map((t) => t.id));
        mergedResults = [...searchResults];
        for (const t of uniqueNew) {
          if (!prevIds.has(t.id)) {
            prevIds.add(t.id);
            mergedResults.push(t);
          }
        }
        setSearchResults(mergedResults);
        setSearchPrewarmIds(uniqueNew.slice(0, 3).map((t) => t.id));

        const newIds = uniqueNew.map((t) => t.id);
        const [newDownloaded, newFavorites] = await Promise.all([
          getDownloadedTrackIds(newIds),
          getFavoriteTrackIds(newIds),
        ]);
        if (seq !== searchSeqRef.current) return;
        setDownloadedIds((prev) => new Set([...prev, ...newDownloaded]));
        setFavoriteTrackIds((prev) => new Set([...prev, ...newFavorites]));
      }

      setSearchContinuationToken(page.continuationToken);
      if (!isDirectLinkLikeQuery(loadedQuery)) {
        liveSearchCacheRef.current.set(loadedQuery, {
          tracks: mergedResults,
          artists: searchArtistsResultsRef.current,
          continuationToken: page.continuationToken,
        });
      }
    } catch (err: unknown) {
      if (seq !== searchSeqRef.current) return;
      setErrorMessage(formatSearchErrorMessage(err, 'load_more'));
    } finally {
      setIsLoadingMoreSearch(false);
    }
  };

  /**
   * Reproduz faixa selecionada.
   * Arquitetura Cache-First com Fila Contínua:
   * - Na biblioteca offline: carrega a lista baixada inteira na fila nativa para auto-advance e skip imediatos.
   * - Na busca online / playlists: toca a faixa instantaneamente via streaming progressivo e pré-enfileira as próximas faixas.
   */
  const handleSelectTrack = async (
    track: PlayableTrack,
    index?: number,
    options?: {
      resetQueueForPlaylist?: boolean;
      preservePlaylistContext?: boolean;
      initialShuffle?: boolean;
    }
  ) => {
    const tapStartedAt = Date.now();
    const selectionEpoch = ++queueGenerationRef.current;
    clearPostPlayQueueTimer();
    clearPendingPlaylistRemainder();
    clearAwaitingNextTrack();
    permanentlyFailedPlaylistIdsRef.current.clear();
    const isPlaylistReset = Boolean(options?.resetQueueForPlaylist);
    // Tocar uma música avulsa preserva a fila; o restante ainda em resolução continua valendo
    const carriedUpcoming = isPlaylistReset || !queuePlanRef.current ? [] : upcomingEntries;
    const hasCarriedPending = carriedUpcoming.some((e) => e.nativeIndex < 0 && e.track.id !== track.id);
    const keepPlaylistContext = Boolean(options?.preservePlaylistContext);
    const isLocalTrack = isLocalDeviceTrackId(track.id);
    const offlineNow = isCurrentlyOffline();
    const providerAvailableNow = isMediaProviderAvailable();
    const onlineUnavailableNow = offlineNow || !providerAvailableNow;
    // Só conta como "faixa com arquivo local" se a URI estiver preenchida: itens de playlist
    // sempre trazem a chave `localUri` (null quando não baixados) e não podem cair no ramo offline.
    const claimsLocalFile =
      'localUri' in track && typeof track.localUri === 'string' && track.localUri.length > 0;

    // Janela crítica de início: adia syncs de fila / head-chunks / pre-warmer até o áudio começar
    startInFlightEpochRef.current = selectionEpoch;
    beginStartTimeline({ trackId: track.id, trackTitle: track.title, tapAt: tapStartedAt });
    const isOnlineStreamCandidate =
      !isLocalTrack && !downloadedIds.has(track.id) && !claimsLocalFile && !onlineUnavailableNow;
    if (isOnlineStreamCandidate) {
      beginPlaybackStartWindow(track.id);
    }
    let nativePlayIssued = false;
    let selectionErrored = false;

    // Fast-path: faixa online com Genjutsu HIT conhecido pula SQLite + FileSystem antes do play
    const isKnownOnlineGenjutsuHit =
      !isLocalTrack &&
      !downloadedIds.has(track.id) &&
      !claimsLocalFile &&
      !onlineUnavailableNow &&
      hasCachedHead(track.id);

    // A fila vem do espelho JS quando consistente (0 round-trips no bridge/main thread)
    const mirrorSnapshot = isPlaylistReset ? null : getFreshQueueSnapshot();

    // Início nativo imediato: no HIT com fila conhecida, tudo que o play precisa é síncrono.
    // Nenhum setState acontece antes do play nativo: na arquitetura antiga cada render do App é
    // síncrono e bloquearia a JS thread por centenas de ms antes de o bridge despachar add/skip/play.
    // Vale para todo HIT conhecido, com ou sem espelho: sem espelho a fila é lida no bridge
    // (~120-150 ms), mas o render síncrono do App (~500-700 ms medidos) continua fora do caminho.
    const deferPrePlayUi = isKnownOnlineGenjutsuHit;

    // Atualiza o player visualmente sem quebrar o invariante offline/sem-fonte: no mesmo frame do toque,
    // ou (HIT) no frame seguinte, depois que o bridge já despachou o play.
    const canShowOptimisticNow =
      (!isLocalTrack && (!onlineUnavailableNow || downloadedIds.has(track.id))) ||
      (isLocalTrack && !(track as { isCorrupted?: boolean }).isCorrupted);
    const optimisticValue: Track | null = canShowOptimisticNow
      ? {
          id: track.id,
          url: '',
          title: track.title,
          artist: track.artist,
          artwork: track.thumbnailUrl || undefined,
          duration: track.duration,
        }
      : null;
    if (isPlaylistReset) {
      const list = activePlaylistRef.current.tracks;
      const startAt = index ?? list.findIndex((t) => t.id === track.id);
      const upcoming = startAt >= 0 ? list.slice(startAt + 1) : [];
      queuePlanRef.current = createQueuePlan([track, ...upcoming], toQueueDisplayTrack);
      originalPlanOrderRef.current = null;
      inFlightQueueIdsRef.current.clear();
    }
    if (optimisticValue) {
      const showOptimistic = () =>
        batchUiUpdates(() => {
          setOptimisticTrack(optimisticValue);
          if (isPlaylistReset) {
            // A fila completa já aparece (e pode ser reordenada) antes de o áudio começar
            setPlayerQueue([optimisticValue]);
            setActiveQueueIndex(0);
            refreshQueuePlan();
          }
        });
      if (deferPrePlayUi) {
        scheduleAfterNativeDispatch(() => {
          if (queueGenerationRef.current === selectionEpoch && !selectionErrored) {
            showOptimistic();
          }
        });
      } else {
        showOptimistic();
      }
    }

    // Paralelização no MISS: inicia getAudioStream em paralelo à checagem local/fila (sem risco de rejection solta)
    type EagerStreamOutcome =
      | { ok: true; value: Awaited<ReturnType<typeof getAudioStream>> }
      | { ok: false; error: unknown };
    const shouldEagerFetchStream =
      !isLocalTrack &&
      !downloadedIds.has(track.id) &&
      !claimsLocalFile &&
      !onlineUnavailableNow &&
      !isKnownOnlineGenjutsuHit;
    const eagerStreamPromise: Promise<EagerStreamOutcome> | null = shouldEagerFetchStream
      ? getAudioStream(track.id).then(
          (value) => ({ ok: true as const, value }),
          (error) => ({ ok: false as const, error })
        )
      : null;

    // 1. Checa se o arquivo local físico realmente existe em disco e se há sequência na fila.
    const [localUri, existingQueue, existingActiveIdx] = await Promise.all([
      isKnownOnlineGenjutsuHit ? Promise.resolve(null) : getLocalTrackUri(track.id),
      isPlaylistReset
        ? Promise.resolve([] as Track[])
        : mirrorSnapshot
          ? Promise.resolve(mirrorSnapshot.queue)
          : getQueue().catch(() => [] as Track[]),
      isPlaylistReset
        ? Promise.resolve(undefined)
        : mirrorSnapshot
          ? Promise.resolve(mirrorSnapshot.activeIndex)
          : getActiveTrackIndex().catch(() => undefined),
    ]);
    const snapshotCapturedAt = Date.now();
    markStartTimeline('queue_snapshot', track.id, snapshotCapturedAt);
    if (!isPlaylistReset) {
      setStartTimelineQueueSnapshotOrigin(Boolean(mirrorSnapshot), track.id);
    }
    if (queueGenerationRef.current !== selectionEpoch) {
      // Superado por outra seleção ou pelo rádio: libera a janela crítica sem esperar o timeout
      if (startInFlightEpochRef.current === selectionEpoch) {
        startInFlightEpochRef.current = null;
        endPlaybackStartWindow(track.id);
        if (pendingQueueSyncRef.current) {
          pendingQueueSyncRef.current = false;
          void syncPlayerQueue();
        }
      }
      return;
    }

    const hasPreservedUpcoming =
      !isPlaylistReset &&
      existingActiveIdx !== undefined &&
      existingActiveIdx >= 0 &&
      existingQueue
        .slice(existingActiveIdx + 1)
        .some((t) => t.id !== track.id);

    if (deferPrePlayUi) {
      // Sem spinner (head local inicia em ms) e sem render antes do bridge: só limpa erro depois
      scheduleAfterNativeDispatch(() => {
        if (queueGenerationRef.current === selectionEpoch && !selectionErrored) {
          setErrorMessage(null);
        }
      });
    } else {
      batchUiUpdates(() => {
        setIsLoadingAudio(true);
        setErrorMessage(null);
      });
    }

    try {
      // Se não há sequência futura e estamos na aba de downloads, carrega toda a coleção offline
      if (
        localUri &&
        !hasPreservedUpcoming &&
        !isPlaylistReset &&
        activePlaylistRef.current.type !== 'playlist' &&
        activeTab === 'downloads' &&
        downloadedTracks.length > 0
      ) {
        setQueuePlan(null);
        activePlaylistRef.current = {
          type: 'downloads',
          tracks: downloadedTracks,
        };

        const selectedIndex =
          index !== undefined
            ? index
            : downloadedTracks.findIndex((t) => t.id === track.id);

        const queueTracks = downloadedTracks.map((t) => ({
          id: t.id,
          url: t.localUri,
          title: t.title,
          artist: t.artist,
          artwork: t.thumbnailUrl,
          duration: t.duration,
        }));

        selectionHandledRef.current = { epoch: selectionEpoch, trackId: track.id };
        pendingStartMetricRef.current = {
          trackId: track.id,
          trackTitle: track.title,
          source: 'local',
          startedAt: tapStartedAt,
        };
        setStartTimelineSource('local', track.id);
        markStartTimeline('native_sent', track.id);
        nativePlayIssued = true;
        try {
          await playTrackList(queueTracks, Math.max(0, selectedIndex));
          reportNativeStartMetric(track.id, Date.now());
        } finally {
          markStartTimeline('native_resolved', track.id);
          if (startInFlightEpochRef.current === selectionEpoch) {
            startInFlightEpochRef.current = null;
          }
        }
        if (queueGenerationRef.current !== selectionEpoch) return;
        queuedTrackIdsRef.current = new Set(queueTracks.map((t) => t.id));
        radioContinuationRef.current = undefined;
        originalQueueRef.current = [];
        isShuffleActiveRef.current = false;
        batchUiUpdates(() => {
          setIsShuffleActive(false);
          setRestoredSession(null);
        });
        pendingQueueSyncRef.current = false;
        await syncPlayerQueue();
        return;
      }

      // Garante registro offline local quando o arquivo existe em disco; se foi apagado externamente, limpa SQLite
      let playbackParams: Parameters<typeof playTrackPreservingQueue>[0];
      let syncedSearchResults = searchResults;
      // Trabalho adiado para depois do play nativo (não disputa JS thread/bridge na janela crítica)
      const deferredWork: {
        tail: (() => void) | null;
        searchHeal: ((list: TrackSummary[]) => TrackSummary[]) | null;
      } = { tail: null, searchHeal: null };
      if (localUri) {
        if (!isLocalDeviceTrackId(track.id)) {
          const alreadyInDb = downloadedIds.has(track.id) || (await isDownloaded(track.id));
          if (queueGenerationRef.current !== selectionEpoch) return;
          if (!alreadyInDb) {
            const trackSummary: TrackSummary = {
              id: track.id,
              title: track.title,
              artist: track.artist,
              duration: track.duration,
              thumbnailUrl: track.thumbnailUrl,
              formattedDuration:
                'formattedDuration' in track && track.formattedDuration
                  ? track.formattedDuration
                  : formatSeconds(track.duration),
            };
            await registerLocalTrackIfMissing(trackSummary);
            await loadOfflineTracks();
            if (queueGenerationRef.current !== selectionEpoch) return;
          }
        }

        rememberTrackArtists(track);
        pendingStartMetricRef.current = {
          trackId: track.id,
          trackTitle: track.title,
          source: 'local',
          startedAt: tapStartedAt,
        };
        setStartTimelineSource('local', track.id);
        playbackParams = {
          id: track.id,
          url: localUri,
          title: track.title,
          artist: track.artist,
          artwork: track.thumbnailUrl,
          duration: track.duration,
        };
      } else {
        if (isLocalDeviceTrackId(track.id)) {
          if (queueGenerationRef.current === selectionEpoch) {
            setOptimisticTrack(null);
          }
          showToast(`Arquivo local corrompido ou indisponível: "${track.title}"`, 'error');
          setErrorMessage(
            `Não foi possível reproduzir "${track.title}": arquivo local corrompido ou removido.`
          );
          return;
        }
        if (claimsLocalFile) {
          // Arquivo baixado apagado por fora: limpa registro offline (nunca para faixas só de playlist)
          await deleteDownloadedTrack(track.id);
          await loadOfflineTracks();
          if (queueGenerationRef.current !== selectionEpoch) return;
        }

        if (isCurrentlyOffline()) {
          if (queueGenerationRef.current === selectionEpoch) {
            setOptimisticTrack(null);
          }
          revealOfflineBanner();
          return;
        }

        if (!isMediaProviderAvailable()) {
          if (queueGenerationRef.current === selectionEpoch) {
            setOptimisticTrack(null);
          }
          showToast('Conecte uma fonte de músicas para reproduzir faixas online', 'warning');
          return;
        }

        const reconcileAndHealTrack = (
          streamInfo: Awaited<ReturnType<typeof getAudioStream>>,
          healOptions?: { deferListUpdate?: boolean }
        ) => {
          const reconciled = reconcileStreamMetadata(track, streamInfo);
          if (reconciled.artistChanged) {
            // Invalida créditos pré-reconciliação quando o provedor corrige o artista da faixa
            trackArtistsMapRef.current.delete(track.id);
          } else {
            rememberTrackArtists(track);
          }
          let healedSearch = searchResults;
          if (reconciled.artistChanged || reconciled.titleChanged) {
            const healTrackInList = (list: TrackSummary[]): TrackSummary[] => {
              let changed = false;
              const next = list.map((item) => {
                if (item.id === track.id) {
                  const nextArtist = reconciled.artistChanged ? reconciled.artist : item.artist;
                  const nextTitle = reconciled.titleChanged ? reconciled.title : item.title;
                  if (item.artist !== nextArtist || item.title !== nextTitle) {
                    changed = true;
                    return {
                      ...item,
                      artist: nextArtist,
                      title: nextTitle,
                      ...(reconciled.artistChanged ? { artists: undefined } : {}),
                    };
                  }
                }
                return item;
              });
              return changed ? next : list;
            };
            healedSearch = healTrackInList(searchResults);
            if (healOptions?.deferListUpdate) {
              // Re-render da lista só depois do play nativo (fora da janela crítica)
              deferredWork.searchHeal = healTrackInList;
            } else {
              setSearchResults(healTrackInList);
            }
          }
          return { ...reconciled, healedSearch };
        };

        const genjutsuHit = tryBuildGenjutsuPlaybackUrl(track.id);
        if (genjutsuHit) {
          rememberTrackArtists(track);
          pendingStartMetricRef.current = {
            trackId: track.id,
            trackTitle: track.title,
            source: 'genjutsu_hit',
            startedAt: tapStartedAt,
          };
          playbackParams = {
            id: track.id,
            url: genjutsuHit.proxyUrl,
            title: track.title,
            artist: track.artist,
            artwork: track.thumbnailUrl,
            duration: track.duration,
            contentType: 'audio/mp4',
          };
          setStartTimelineSource('genjutsu_hit', track.id);
          // Resolve e envia a URL fresca da cauda só após o play nativo: o head cobre ~10 s de áudio,
          // então o fetch/JSON da cauda não precisa disputar a JS thread com add/skip/play.
          deferredWork.tail = () => {
            void genjutsuHit
              .resolveTailInBackground({
                isCancelled: () => queueGenerationRef.current !== selectionEpoch,
              })
              .then((streamInfo) => {
                if (streamInfo && queueGenerationRef.current === selectionEpoch) {
                  reconcileAndHealTrack(streamInfo);
                }
              });
          };
        } else {
          if (deferPrePlayUi) {
            // HIT esperado não se confirmou (head removido/proxy indisponível): vira MISS com rede,
            // então o feedback visual adiado volta a aparecer antes de aguardar a URL.
            batchUiUpdates(() => {
              if (optimisticValue) {
                setOptimisticTrack(optimisticValue);
              }
              setIsLoadingAudio(true);
              setErrorMessage(null);
            });
          }
          let streamInfo: Awaited<ReturnType<typeof getAudioStream>>;
          if (eagerStreamPromise) {
            const eagerOutcome = await eagerStreamPromise;
            if (!eagerOutcome.ok) {
              throw eagerOutcome.error;
            }
            streamInfo = eagerOutcome.value;
          } else {
            streamInfo = await getAudioStream(track.id);
          }
          markStartTimeline('url_ready', track.id);
          setStartTimelineSource('network_miss', track.id);
          if (queueGenerationRef.current !== selectionEpoch) return;

          const {
            artist: resolvedArtist,
            title: resolvedTitle,
            healedSearch,
          } = reconcileAndHealTrack(streamInfo, { deferListUpdate: true });
          syncedSearchResults = healedSearch;

          pendingStartMetricRef.current = {
            trackId: track.id,
            trackTitle: resolvedTitle || streamInfo.title,
            source: 'network_miss',
            startedAt: tapStartedAt,
          };
          cacheHeadFromStream({ ...streamInfo, videoId: track.id });

          playbackParams = {
            id: track.id,
            url: buildUnthrottledPlaybackUrl(streamInfo.streamUrl, streamInfo.contentLength),
            title: resolvedTitle || streamInfo.title,
            artist: resolvedArtist,
            artwork: track.thumbnailUrl || streamInfo.thumbnailUrl,
            duration: streamInfo.duration || track.duration,
            userAgent: streamInfo.userAgent,
            headers: streamInfo.headers,
            contentType: streamInfo.mimeType,
          };
        }
      }

      if (!isPlaylistReset && !keepPlaylistContext) {
        activePlaylistRef.current = {
          type: 'search',
          tracks: syncedSearchResults,
        };
      }

      selectionHandledRef.current = { epoch: selectionEpoch, trackId: track.id };
      // Snapshot do espelho só é reaproveitado se nenhuma mutação de fila ocorreu desde a leitura;
      // snapshot lido via bridge continua limitado a 150 ms de idade.
      const queueSnapshot = isPlaylistReset
        ? undefined
        : mirrorSnapshot
          ? isQueueMirrorVersionCurrent(mirrorSnapshot.version)
            ? { queue: existingQueue, activeIndex: existingActiveIdx }
            : undefined
          : Date.now() - snapshotCapturedAt < 150
            ? { queue: existingQueue, activeIndex: existingActiveIdx }
            : undefined;
      markStartTimeline('native_sent', track.id);
      nativePlayIssued = true;
      let preservedUpcomingCount = 0;
      let nativeResolvedOk = false;
      try {
        const playResult = isPlaylistReset
          ? (await playTrack(playbackParams), { preservedUpcomingCount: 0 })
          : await playTrackPreservingQueue(playbackParams, queueSnapshot);
        preservedUpcomingCount = playResult.preservedUpcomingCount;
        nativeResolvedOk = true;
      } finally {
        const nativeResolvedAt = Date.now();
        markStartTimeline('native_resolved', track.id, nativeResolvedAt);
        if (startInFlightEpochRef.current === selectionEpoch) {
          startInFlightEpochRef.current = null;
        }
        // HIT: só agora resolve/entrega a cauda ao proxy (head cobre ~10 s de áudio)
        deferredWork.tail?.();
        // Todo o feedback visual pós-play em um único render (legacy root renderiza cada setState)
        batchUiUpdates(() => {
          if (nativeResolvedOk) {
            reportNativeStartMetric(track.id, nativeResolvedAt);
          }
          // MISS: correção de título/artista na lista aplicada após o play
          if (deferredWork.searchHeal) {
            setSearchResults(deferredWork.searchHeal);
          }
          if (nativeResolvedOk && queueGenerationRef.current === selectionEpoch) {
            // Libera estado de loading assim que o play disparou, antes de sincronizar fila em background
            isShuffleActiveRef.current = Boolean(options?.initialShuffle);
            setIsLoadingAudio(false);
            setRestoredSession(null);
            setIsShuffleActive(Boolean(options?.initialShuffle));
          }
        });
      }
      if (queueGenerationRef.current !== selectionEpoch) return;

      originalQueueRef.current = [];
      pendingQueueSyncRef.current = false;

      const plan = queuePlanRef.current;
      if (!isPlaylistReset && plan) {
        if (preservedUpcomingCount > 0 || hasCarriedPending) {
          if (!plan.tracks.has(track.id)) {
            plan.tracks.set(track.id, { source: track, display: toQueueDisplayTrack(track) });
          }
          plan.removed.delete(track.id);
          reorderPlanUpcoming(plan, track.id, carriedUpcoming.map((e) => e.track.id));
        } else {
          setQueuePlan(null);
        }
      }

      if (preservedUpcomingCount > 0 || hasCarriedPending) {
        // Mantém exatamente a fila já inserida pelo usuário sem re-aleatorizar ou injetar novas faixas
        const updatedQueue = (await syncPlayerQueue()) ?? [];
        queuedTrackIdsRef.current = new Set([
          ...updatedQueue.map((t) => t.id),
          ...(plan?.removed ?? []),
        ]);
        schedulePostPlayQueueWork(selectionEpoch, () => void resumeQueuePlan(selectionEpoch));
        return;
      }

      // Exceção de playlist ou fila vazia: inicia fila limpa a partir da faixa escolhida
      queuedTrackIdsRef.current = new Set([track.id, ...(plan?.removed ?? [])]);
      radioContinuationRef.current = undefined;
      void syncPlayerQueue();

      if (isPlaylistReset) {
        // Parte do plano, e não da playlist: o usuário já pode ter reordenado ou removido faixas
        const remainingPlaylistTracks = (plan?.order ?? []).flatMap((id) => {
          const item = plan?.tracks.get(id);
          return item && id !== track.id ? [item.source] : [];
        });
        if (remainingPlaylistTracks.length > 0) {
          pendingPlaylistRemainderRef.current = {
            epoch: selectionEpoch,
            tracks: remainingPlaylistTracks,
            reconnectOnlyTracks: [],
            retries: 0,
            trackRetryCounts: new Map(),
          };
          schedulePostPlayQueueWork(selectionEpoch, () => {
            const pending = pendingPlaylistRemainderRef.current;
            if (!pending || pending.epoch !== selectionEpoch || queueGenerationRef.current !== selectionEpoch) {
              return;
            }
            clearPendingPlaylistRemainder();
            void enqueuePlaylistRemainingTracks(
              selectionEpoch,
              pending.tracks,
              0,
              pending.trackRetryCounts,
              pending.reconnectOnlyTracks
            );
          });
          return;
        }
      }

      const seedTitle = playbackParams.title;
      const seedArtist = playbackParams.artist;
      schedulePostPlayQueueWork(selectionEpoch, () => {
        void fillUpcomingQueueIfEmpty(selectionEpoch, {
          id: track.id,
          title: seedTitle,
          artist: seedArtist,
        });
      });
    } catch (err: unknown) {
      selectionErrored = true;
      if (queueGenerationRef.current === selectionEpoch) {
        selectionHandledRef.current = null;
        setOptimisticTrack(null);
      }
      endPlaybackStartWindow(track.id);
      if (err instanceof AllInstancesFailedError) {
        setErrorMessage('Falha ao obter áudio: instâncias da API indisponíveis.');
      } else {
        setErrorMessage(
          err instanceof Error ? err.message : 'Erro ao processar e reproduzir a faixa.'
        );
      }
    } finally {
      setIsLoadingAudio(false);
      if (!nativePlayIssued) {
        // Retornos antecipados (offline, arquivo corrompido, seleção superada) liberam a janela crítica
        endPlaybackStartWindow(track.id);
      }
      if (startInFlightEpochRef.current === selectionEpoch) {
        startInFlightEpochRef.current = null;
      }
      if (
        (selectionErrored || !nativePlayIssued) &&
        queueGenerationRef.current === selectionEpoch &&
        queuePlanRef.current
      ) {
        // Não tocou: a fila anterior segue no player, então volta a ser a exibida
        if (isPlaylistReset) {
          setQueuePlan(null);
          pendingQueueSyncRef.current = true;
        } else {
          void resumeQueuePlan(selectionEpoch);
        }
      }
      if (pendingQueueSyncRef.current && startInFlightEpochRef.current === null) {
        pendingQueueSyncRef.current = false;
        void syncPlayerQueue();
      }
    }
  };

  /**
   * Retoma uma sessão restaurada sob demanda ao pressionar Play,
   * resolvendo o stream real (ou arquivo local) e restaurando a posição salva.
   */
  const resumeRestoredSession = async (
    session: PlaybackSessionState
  ): Promise<boolean> => {
    if (isLoadingAudio) return false;
    setIsLoadingAudio(true);
    setErrorMessage(null);
    try {
      const localUri = await getLocalTrackUri(session.track.id);
      queuedTrackIdsRef.current.clear();
      queuedTrackIdsRef.current.add(session.track.id);

      if (localUri) {
        await playTrack({
          id: session.track.id,
          url: localUri,
          title: session.track.title,
          artist: session.track.artist,
          artwork: session.track.thumbnailUrl,
          duration: session.track.duration,
        });
      } else {
        if (isLocalDeviceTrackId(session.track.id)) {
          showToast(`Arquivo local corrompido ou indisponível: "${session.track.title}"`, 'error');
          setErrorMessage(
            `Não foi possível reproduzir "${session.track.title}": arquivo local corrompido ou removido.`
          );
          setRestoredSession(null);
          return false;
        }
        if (isCurrentlyOffline()) {
          revealOfflineBanner();
          return false;
        }
        if (!isMediaProviderAvailable()) {
          showToast('Conecte uma fonte de músicas para reproduzir faixas online', 'warning');
          return false;
        }
        const streamInfo = await getAudioStream(session.track.id);
        const reconciledSession = await reconcileStreamMetadataAsync(session.track, streamInfo);
        await playTrack({
          id: session.track.id,
          url: buildUnthrottledPlaybackUrl(streamInfo.streamUrl, streamInfo.contentLength),
          title: reconciledSession.title,
          artist: reconciledSession.artist,
          artwork: session.track.thumbnailUrl || streamInfo.thumbnailUrl,
          duration: streamInfo.duration || session.track.duration,
          userAgent: streamInfo.userAgent,
          headers: streamInfo.headers,
          contentType: streamInfo.mimeType,
        });
      }

      if (session.positionSec > 0) {
        await seekTo(session.positionSec);
      }
      setRestoredSession(null);
      return true;
    } catch (err: unknown) {
      if (err instanceof AllInstancesFailedError) {
        setErrorMessage('Falha ao obter áudio: instâncias da API indisponíveis.');
      } else {
        setErrorMessage(
          err instanceof Error
            ? err.message
            : 'Erro ao processar e reproduzir a faixa.'
        );
      }
      return false;
    } finally {
      setIsLoadingAudio(false);
    }
  };

  const handleTogglePlay = async () => {
    try {
      if (!nativeActiveTrack && restoredSession) {
        await resumeRestoredSession(restoredSession);
        return;
      }
      // Se o stream estava interrompido (ou em erro após esgotar tentativas), Play renova a fonte direto
      if (interruptedPlaybackRef.current && !interruptedPlaybackRef.current.inFlight) {
        if (!isCurrentlyOffline()) {
          interruptedPlaybackRef.current.attempts = 0;
          interruptedPlaybackRef.current.interruptedAt = Date.now();
          interruptedPlaybackRef.current.useDownload = false;
          interruptedPlaybackRef.current.manualPlayRequested = true;
          interruptedPlaybackRef.current.cancelledByPause = false;
          void recoverInterruptedPlaybackRef.current();
          return;
        }
      } else if (
        playbackState.state === State.Error &&
        nativeActiveTrack &&
        typeof nativeActiveTrack.url === 'string' &&
        /^https?:\/\//i.test(nativeActiveTrack.url) &&
        !isCurrentlyOffline()
      ) {
        const progress = await getProgress().catch(() => null);
        registerInterruptedPlayback(
          nativeActiveTrack,
          queueGenerationRef.current,
          progress?.position || 0,
          'manual-retry',
          { manualPlay: true }
        );
        return;
      }
      await togglePlayback();
    } catch (err) {
      console.error('Erro ao alternar reprodução:', err);
    }
  };

  const handleSeekTo = async (positionInSeconds: number) => {
    clearAwaitingNextTrack();
    if (!nativeActiveTrack && restoredSession) {
      const duration = restoredSession.track.duration || 0;
      const clamped =
        duration > 0
          ? Math.max(0, Math.min(duration, positionInSeconds))
          : Math.max(0, positionInSeconds);
      const updated = { ...restoredSession, positionSec: clamped };
      setRestoredSession(updated);
      savePlaybackSession(updated).catch(() => { });
      return;
    }
    await seekTo(positionInSeconds);
  };

  const handleSeekRelative = async (seconds: number) => {
    clearAwaitingNextTrack();
    if (!nativeActiveTrack && restoredSession) {
      await handleSeekTo(restoredSession.positionSec + seconds);
      return;
    }
    await seekRelative(seconds);
  };

  /** Toca uma faixa da fila que ainda não tem URL: ela vira o início e o resto segue na mesma ordem. */
  const playFromUpcoming = async (upcomingIdx: number) => {
    const toPlayable = (t: Track): PlayableTrack =>
      queuePlanRef.current?.tracks.get(t.id)?.source ?? {
        id: t.id,
        title: t.title || 'Música',
        artist: t.artist || 'Artista',
        duration: t.duration || 0,
        formattedDuration: formatSeconds(t.duration),
        thumbnailUrl: typeof t.artwork === 'string' ? t.artwork : '',
      };
    const played = playerQueue.slice(0, activeQueueIndex + 1);
    const tracks = [...played, ...upcomingQueue].map(toPlayable);
    const targetIdx = played.length + upcomingIdx;
    if (!tracks[targetIdx]) return;
    activePlaylistRef.current = { type: 'playlist', tracks };
    await handleSelectTrack(tracks[targetIdx], targetIdx, {
      resetQueueForPlaylist: true,
      initialShuffle: isShuffleActiveRef.current,
    });
  };

  const handleSelectUpcoming = async (upcomingIdx: number) => {
    const entry = upcomingEntries[upcomingIdx];
    if (!entry) return;
    const nativeIndex = await findReadyUpcomingIndex(entry);
    if (nativeIndex < 0) {
      await playFromUpcoming(upcomingIdx);
      return;
    }
    await skipToIndex(nativeIndex);
    await syncPlayerQueue();
  };

  /** Índice nativo da faixa se ela e todas as anteriores já estão no player (a tela pode estar atrasada); senão -1. */
  const findReadyUpcomingIndex = (entry: UpcomingEntry): Promise<number> =>
    runQueueOp(async () => {
      const [queue, activeIdx = -1] = await Promise.all([getQueue(), getActiveTrackIndex()]);
      const nativeIndex = findNativeUpcomingIndex(queue, activeIdx, entry);
      const entries = buildUpcomingEntries(queue, activeIdx, queuePlanRef.current);
      const at = entries.findIndex((e) => e.nativeIndex === nativeIndex);
      return at >= 0 && entries.slice(0, at + 1).every((e) => e.nativeIndex >= 0) ? nativeIndex : -1;
    });

  const findNativeUpcomingIndex = (queue: Track[], activeIdx: number, entry: UpcomingEntry) =>
    queue[entry.nativeIndex]?.id === entry.track.id && entry.nativeIndex > activeIdx
      ? entry.nativeIndex
      : queue.findIndex((t, i) => i > activeIdx && t.id === entry.track.id);

  const handleRemoveUpcoming = async (upcomingIdx: number) => {
    const entry = upcomingEntries[upcomingIdx];
    if (!entry) return;
    const id = entry.track.id;
    const plan = queuePlanRef.current;
    if (plan?.tracks.delete(id)) {
      plan.removed.add(id);
      queuedTrackIdsRef.current.add(id);
      refreshQueuePlan();
    }
    await runQueueOp(async () => {
      const [queue, activeIdx] = await Promise.all([getQueue(), getActiveTrackIndex()]);
      const nativeIdx = findNativeUpcomingIndex(queue, activeIdx ?? -1, entry);
      if (nativeIdx >= 0) await removeTrackFromQueue(nativeIdx);
    });
    await syncPlayerQueue();
  };

  const handleMoveUpcoming = async (fromIdx: number, toIdx: number) => {
    const entry = upcomingEntries[fromIdx];
    if (!entry || !upcomingEntries[toIdx] || fromIdx === toIdx) return;
    const plan = queuePlanRef.current;
    const hasPending = upcomingEntries.some((e) => e.nativeIndex < 0);
    if (plan) {
      const ids = upcomingEntries.map((e) => e.track.id);
      ids.splice(toIdx, 0, ...ids.splice(fromIdx, 1));
      reorderPlanUpcoming(plan, playerQueue[activeQueueIndex]?.id, ids);
      refreshQueuePlan();
    }
    await runQueueOp(async () => {
      if (!plan || !hasPending) {
        await moveTrackInQueue(entry.nativeIndex, upcomingEntries[toIdx].nativeIndex);
        return;
      }
      // Com pendentes no meio, o destino nativo é a posição entre as faixas que o player já tem
      const [queue, activeIdx = -1] = await Promise.all([getQueue(), getActiveTrackIndex()]);
      const nativeFrom = findNativeUpcomingIndex(queue, activeIdx, entry);
      if (nativeFrom < 0) return;
      const positions = getPlanPositions(plan);
      const pos = positions.get(entry.track.id) ?? 0;
      const before = queue.filter(
        (t, i) => i > activeIdx && i !== nativeFrom && (positions.get(t.id) ?? -1) < pos
      ).length;
      await moveTrackInQueue(nativeFrom, activeIdx + 1 + before);
    });
    await syncPlayerQueue();
  };

  const handleSkipNext = async () => {
    if (isLoadingAudio) return;
    if (!nativeActiveTrack && restoredSession) return;
    try {
      if (
        upcomingEntries[0]?.nativeIndex === -1 &&
        !isCurrentlyOffline() &&
        isMediaProviderAvailable() &&
        (await findReadyUpcomingIndex(upcomingEntries[0])) < 0
      ) {
        await playFromUpcoming(0);
        return;
      }
      const skipped = await skipToNext();
      if (!skipped) {
        // Se a fila nativa atingiu o fim ou a próxima ainda não foi pré-carregada no buffer nativo:
        const { type, tracks } = activePlaylistRef.current;
        if (activeTrack && tracks.length > 0) {
          const currentIdx = tracks.findIndex((t) => t.id === activeTrack.id);
          if (currentIdx >= 0 && currentIdx < tracks.length - 1) {
            await handleSelectTrack(tracks[currentIdx + 1], currentIdx + 1, {
              preservePlaylistContext: type === 'playlist',
            });
          }
        }
      }
    } catch (err) {
      console.warn('[Player] Erro ao avançar faixa:', err);
    }
  };

  const handleSkipPrevious = async (forcePreviousTrack: boolean = false) => {
    if (isLoadingAudio) return;
    const shouldForcePrevious = forcePreviousTrack === true;
    if (!nativeActiveTrack && restoredSession) {
      if (!shouldForcePrevious && restoredSession.positionSec > 3) {
        await handleSeekTo(0);
      }
      return;
    }
    try {
      const skipped = await skipToPrevious(shouldForcePrevious);
      if (!skipped) {
        // Se a fila nativa não tinha item anterior mas a lista ativa possui:
        const { type, tracks } = activePlaylistRef.current;
        if (activeTrack && tracks.length > 0) {
          const currentIdx = tracks.findIndex((t) => t.id === activeTrack.id);
          if (currentIdx > 0) {
            await handleSelectTrack(tracks[currentIdx - 1], currentIdx - 1, {
              preservePlaylistContext: type === 'playlist',
            });
            return;
          }
        }
        if (shouldForcePrevious) {
          await seekTo(0).catch(() => { });
        }
      }
    } catch (err) {
      console.warn('[Player] Erro ao retroceder faixa:', err);
    }
  };

  const handleToggleRepeat = async () => {
    try {
      const nextMode =
        repeatMode === RepeatMode.Off
          ? RepeatMode.Queue
          : repeatMode === RepeatMode.Queue
            ? RepeatMode.Track
            : RepeatMode.Off;
      repeatModeRef.current = nextMode;
      if (nextMode !== RepeatMode.Off) {
        clearAwaitingNextTrack();
      }
      setRepeatModeState(nextMode);
      await setRepeatMode(nextMode);
    } catch (err) {
      console.warn('Erro ao alternar repetição:', err);
    }
  };

  const handleToggleShuffle = async () => {
    try {
      const nextState = !isShuffleActive;
      isShuffleActiveRef.current = nextState;
      setIsShuffleActive(nextState);
      await runQueueOp(async () => {
        const [currentQueue, nativeIdx] = await Promise.all([getQueue(), getActiveTrackIndex()]);
        const plan = queuePlanRef.current;
        const activeIdx = nativeIdx ?? -1;
        if (nextState) {
          originalQueueRef.current = [...currentQueue];
          originalPlanOrderRef.current = plan ? [...plan.order] : null;
          if (!activeTrack?.id) return;
          const shuffled = await enableShuffle(currentQueue, activeTrack.id, nativeIdx);
          if (!plan) return;
          // Intercala as pendentes ao acaso entre as que o player acabou de embaralhar
          const native = shuffled.slice(activeIdx + 1).map((t) => t.id);
          const pending = shuffleArray(
            buildUpcomingEntries(currentQueue, activeIdx, plan).filter((e) => e.nativeIndex < 0)
          ).map((e) => e.track.id);
          const slots = shuffleArray([...native.map(() => true), ...pending.map(() => false)]);
          reorderPlanUpcoming(
            plan,
            activeTrack.id,
            slots.map((isNative) => (isNative ? native : pending).shift()!)
          );
        } else if (originalQueueRef.current.length > 0 && activeTrack?.id) {
          const originalOrder = originalPlanOrderRef.current;
          if (plan && originalOrder) {
            // Faixas resolvidas depois do embaralhamento não estão no snapshot: ordena o que existe agora
            const positions = new Map(originalOrder.map((id, i) => [id, i]));
            const rank = (id: string) => positions.get(id) ?? Number.MAX_SAFE_INTEGER;
            const upcoming = buildUpcomingEntries(currentQueue, activeIdx, plan).sort(
              (a, b) => rank(a.track.id) - rank(b.track.id)
            );
            reorderPlanUpcoming(plan, activeTrack.id, upcoming.map((e) => e.track.id));
            await disableShuffle(
              [
                ...currentQueue.slice(0, activeIdx + 1),
                ...upcoming.filter((e) => e.nativeIndex >= 0).map((e) => e.track),
              ],
              activeTrack.id
            );
          } else {
            await disableShuffle(originalQueueRef.current, activeTrack.id);
          }
        }
      });
      refreshQueuePlan();
      await syncPlayerQueue();
    } catch (err) {
      console.warn('Erro ao alternar ordem aleatória:', err);
    }
  };

  /** Mantém o plano coerente com faixas que o usuário insere no começo ou no fim da fila. */
  const placeInQueuePlan = (track: PlayableTrack, where: 'next' | 'end') => {
    const plan = queuePlanRef.current;
    if (!plan) return;
    const { upcomingEntries: entries, activeTrack: active } = latestUiRef.current;
    const others = entries.map((e) => e.track.id).filter((id) => id !== track.id);
    plan.removed.delete(track.id);
    plan.tracks.set(track.id, { source: track, display: toQueueDisplayTrack(track) });
    reorderPlanUpcoming(
      plan,
      active?.id,
      where === 'next' ? [track.id, ...others] : [...others, track.id]
    );
  };

  /**
   * Toca a faixa selecionada a seguir na fila nativa (TASK-004)
   */
  const handlePlayNext = async (track: PlayableTrack) => {
    try {
      const playerTrack = await resolvePlayableToTrack(track);
      queuedTrackIdsRef.current.add(track.id);
      await runQueueOp(async () => {
        placeInQueuePlan(track, 'next');
        await playNextTrack(playerTrack);
      });
      setToastMessage(`"${track.title}" será tocada a seguir`);
      await syncPlayerQueue();
    } catch (err) {
      console.warn('[Queue] Erro ao reproduzir a seguir:', err);
    }
  };

  /**
   * Adiciona a faixa selecionada ao fim absoluto da fila nativa (TASK-004)
   */
  const handleAddToQueue = async (track: PlayableTrack) => {
    try {
      const playerTrack = await resolvePlayableToTrack(track);
      queuedTrackIdsRef.current.add(track.id);
      await runQueueOp(async () => {
        placeInQueuePlan(track, 'end');
        await addTrackToEndOfQueue(playerTrack);
      });
      setToastMessage(`"${track.title}" adicionada ao fim da fila`);
      await syncPlayerQueue();
    } catch (err) {
      console.warn('[Queue] Erro ao adicionar ao fim da fila:', err);
    }
  };

  const handleToggleMute = async () => {
    try {
      const nextVol = volume === 0 ? 1.0 : 0.0;
      setVolumeState(nextVol);
      await setVolume(nextVol);
    } catch (err) {
      console.warn('Erro ao alternar mudo:', err);
    }
  };

  /**
   * Atalhos de Teclado e Controles de Mídia Globais
   * Suporta Espaço/K (Play/Pause), Setas/J/L (Seek +/-5s), M (Mudo), N/P (Próxima/Anterior), Esc (Fechar Modal)
   */
  useEffect(() => {
    if (typeof window === 'undefined' || !window.addEventListener) return;

    const handleKeyDown = (e: any) => {
      const activeTag = (document?.activeElement?.tagName || '').toLowerCase();
      if (
        activeTag === 'input' ||
        activeTag === 'textarea' ||
        (document?.activeElement as any)?.isContentEditable
      ) {
        return;
      }

      switch (e.key) {
        case ' ':
        case 'k':
        case 'K':
          e.preventDefault?.();
          handleTogglePlay();
          break;
        case 'ArrowRight':
        case 'l':
        case 'L':
          e.preventDefault?.();
          handleSeekRelative(5);
          break;
        case 'ArrowLeft':
        case 'j':
        case 'J':
          e.preventDefault?.();
          handleSeekRelative(-5);
          break;
        case 'm':
        case 'M':
          e.preventDefault?.();
          handleToggleMute();
          break;
        case 'n':
        case 'N':
          e.preventDefault?.();
          handleSkipNext();
          break;
        case 'p':
        case 'P':
          e.preventDefault?.();
          handleSkipPrevious();
          break;
        case 'Escape':
          if (isNowPlayingVisible) {
            e.preventDefault?.();
            closeNowPlayingImmediate();
          }
          break;
        default:
          break;
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [
    isNowPlayingVisible,
    volume,
    isLoadingAudio,
    nativeActiveTrack?.id,
    restoredSession,
    closeNowPlayingImmediate,
  ]);

  const queuedDownloadIds = React.useMemo(
    () =>
      new Set(
        downloadQueue
          .filter((i) => i.status === 'pending')
          .map((i) => i.track.id)
      ),
    [downloadQueue]
  );

  const downloadQueueBadgeCount = React.useMemo(
    () =>
      downloadQueue.filter(
        (i) => i.status === 'downloading' || i.status === 'pending'
      ).length,
    [downloadQueue]
  );

  const hasDownloadErrors = React.useMemo(
    () => downloadQueue.some((i) => i.status === 'error'),
    [downloadQueue]
  );

  // Sincroniza fila de downloads ativa e prioridades de pre-warmer do Genjutsu
  useEffect(() => {
    setGenjutsuHasActiveDownloads(downloadQueueBadgeCount > 0);
  }, [downloadQueueBadgeCount]);

  useEffect(() => {
    updatePrewarmPriorityQueue({
      recentIds: recentHistoryTracks.slice(0, 10).map((t) => t.id),
      recommendedIds: recommendedTracks.slice(0, 10).map((t) => t.id),
      topSearchIds: searchResults.length > 0 ? searchPrewarmIds : [],
      downloadedIds,
    });
  }, [recentHistoryTracks, recommendedTracks, searchResults, searchPrewarmIds, downloadedIds]);

  useEffect(() => {
    if (playlists.length === 0) {
      updatePrewarmPriorityQueue({ playlistTrackIds: [] });
      return;
    }
    let cancelled = false;
    const runBatch = () => {
      if (cancelled) return;
      const orderedPlaylists = [...playlists].sort((a, b) => {
        if (a.id === FAVORITES_PLAYLIST_ID) return -1;
        if (b.id === FAVORITES_PLAYLIST_ID) return 1;
        return 0;
      });
      void Promise.allSettled(
        orderedPlaylists.slice(0, 15).map((p) => getPlaylistById(p.id))
      ).then((results) => {
        if (cancelled) return;
        const trackIds: string[] = [];
        for (const res of results) {
          if (res.status === 'fulfilled' && res.value?.tracks) {
            for (const item of res.value.tracks) {
              const tid = item.trackId || item.id;
              if (tid) trackIds.push(tid);
            }
          }
        }
        updatePrewarmPriorityQueue({ playlistTrackIds: trackIds });
      });
    };
    const interactionTask =
      typeof InteractionManager?.runAfterInteractions === 'function'
        ? InteractionManager.runAfterInteractions(runBatch)
        : null;
    if (!interactionTask) {
      runBatch();
    }
    return () => {
      cancelled = true;
      interactionTask?.cancel?.();
    };
  }, [playlists]);

  // Sincroniza a fila de downloads com a UI, lista offline e erros
  useEffect(() => {
    let offlineRefreshTimer: ReturnType<typeof setTimeout> | null = null;
    let batchCompletedCount = 0;

    const scheduleOfflineRefresh = () => {
      if (offlineRefreshTimer) return;
      offlineRefreshTimer = setTimeout(() => {
        offlineRefreshTimer = null;
        void loadOfflineTracks();
      }, 400);
    };

    const unsubscribe = subscribeDownloadQueue((queue) => {
      setDownloadQueue(queue);
      const active = queue.find((i) => i.status === 'downloading');
      const activeOrPendingCount = queue.filter(
        (i) => i.status === 'downloading' || i.status === 'pending'
      ).length;
      if (active) {
        setDownloadingId(active.track.id);
        setDownloadProgress(Math.round(active.progress * 100));
      } else {
        setDownloadingId(null);
        setDownloadProgress(0);
      }

      // Limpa registro de erros para faixas re-enfileiradas ou concluídas
      for (const item of queue) {
        if (item.status !== 'error') {
          reportedDownloadErrorMapRef.current.delete(item.track.id);
        }
      }

      const completedItems = queue.filter((i) => i.status === 'completed');
      const completedIds = completedItems.map((i) => i.track.id);
      const newlyCompleted = completedItems.filter(
        (i) => !syncedCompletedIdsRef.current.has(i.track.id)
      );
      syncedCompletedIdsRef.current = new Set(completedIds);
      if (newlyCompleted.length > 0) {
        for (const item of newlyCompleted) {
          notifyTrackDownloaded(item.track.id);
        }
        if (activeOrPendingCount > 0) {
          scheduleOfflineRefresh();
          if (hasHydratedQueueRef.current) {
            batchCompletedCount += newlyCompleted.length;
          }
        } else {
          if (offlineRefreshTimer) {
            clearTimeout(offlineRefreshTimer);
            offlineRefreshTimer = null;
          }
          void loadOfflineTracks();
          if (hasHydratedQueueRef.current) {
            const totalBatchCompleted = batchCompletedCount + newlyCompleted.length;
            batchCompletedCount = 0;
            if (totalBatchCompleted > 1) {
              showToast(`${totalBatchCompleted} músicas salvas em Baixadas`, 'success');
            } else {
              const lastCompleted = newlyCompleted[newlyCompleted.length - 1];
              if (lastCompleted?.track?.title) {
                showToast(`"${lastCompleted.track.title}" salva em Baixadas`, 'success');
              }
            }
          }
        }
      } else if (activeOrPendingCount === 0 && batchCompletedCount > 0) {
        const totalBatchCompleted = batchCompletedCount;
        batchCompletedCount = 0;
        if (hasHydratedQueueRef.current) {
          showToast(
            totalBatchCompleted > 1
              ? `${totalBatchCompleted} músicas salvas em Baixadas`
              : '1 música salva em Baixadas',
            'success'
          );
        }
      }

      if (!hasHydratedQueueRef.current) {
        for (const item of queue) {
          if (item.status === 'error') {
            reportedDownloadErrorMapRef.current.set(
              item.track.id,
              item.error || 'Erro desconhecido'
            );
          }
        }
      } else {
        const failedItem = queue.find((i) => {
          if (i.status !== 'error') return false;
          const msg = i.error || 'Erro desconhecido';
          return reportedDownloadErrorMapRef.current.get(i.track.id) !== msg;
        });
        if (failedItem) {
          const reason = failedItem.error || 'Não foi possível concluir o download.';
          reportedDownloadErrorMapRef.current.set(failedItem.track.id, reason);
          const friendlyMsg = `Falha ao baixar "${failedItem.track.title}": ${reason}`;
          showToast(friendlyMsg, 'error');
        }
      }
    });
    return () => {
      if (offlineRefreshTimer) {
        clearTimeout(offlineRefreshTimer);
      }
      unsubscribe();
    };
  }, [showToast]);

  const handleDownload = (track: TrackSummary) => {
    if (!track || !track.id || isLocalDeviceTrackId(track.id)) return;
    if (downloadedIds.has(track.id)) {
      showToast(`"${track.title}" já está salva em Baixadas`, 'success');
      return;
    }
    setErrorMessage(null);
    reportedDownloadErrorMapRef.current.delete(track.id);
    const result = enqueueDownload(track);
    if (result === 'already_queued') {
      showToast(`"${track.title}" já está na fila de downloads`, 'success');
      return;
    }
    if (result === 'queued') {
      const activeOrPending = getDownloadQueue().filter(
        (i) => i.status === 'pending' || i.status === 'downloading'
      ).length;
      showToast(
        `"${track.title}" adicionada à fila (${activeOrPending} na fila)`,
        'success'
      );
      return;
    }
    showToast(`Baixando "${track.title}"...`, 'success');
  };

  const handleDeleteOfflineTrack = async (id: string) => {
    try {
      // Se a faixa excluída for a que está tocando, interrompe o player para evitar crash de I/O
      if (nativeActiveTrack?.id === id) {
        await resetPlayer();
      }
      if (restoredSession?.track.id === id) {
        setRestoredSession(null);
      }
      await deleteDownloadedTrack(id);
      await loadOfflineTracks();
    } catch (err) {
      console.error('Falha ao remover faixa offline:', err);
    }
  };

  const handleChangeDownloadsSortMode = async (mode: DownloadsSortMode) => {
    setDownloadsSortModeState(mode);
    await setDownloadsSortMode(mode).catch(() => {});
  };

  const handleRescanLocalMedia = async () => {
    if (isScanningLocalMedia) return;
    setIsScanningLocalMedia(true);
    try {
      const hasPerm = await checkLocalAudioPermission();
      if (!hasPerm) {
        const granted = await requestLocalAudioPermission();
        if (!granted) {
          showToast('Permissão de áudio necessária para escanear músicas do dispositivo.', 'error');
          return;
        }
      }
      const result = await scanAndSyncLocalDeviceAudio();
      await loadOfflineTracks();
      void loadDiscoveryHome({ skipNetwork: true });
      if (result.corruptedCount > 0) {
        showToast(
          `${result.validCount} música(s) local(is) e ${result.corruptedCount} arquivo(s) corrompido(s) detectado(s).`,
          'info'
        );
      } else {
        showToast(`${result.validCount} música(s) encontrada(s) no dispositivo.`, 'success');
      }
    } catch (err) {
      showToast(
        err instanceof Error ? err.message : 'Falha ao escanear músicas do dispositivo.',
        'error'
      );
    } finally {
      setIsScanningLocalMedia(false);
    }
  };

  const handleEnableAndScanLocalMedia = async () => {
    const granted = await requestLocalAudioPermission();
    if (!granted) {
      showToast('Permissão negada. Ative o acesso a áudio nas configurações para usar este recurso.', 'error');
      return;
    }
    await setLocalMediaEnabled(true);
    setLocalMediaEnabledState(true);
    await handleRescanLocalMedia();
  };

  const handleToggleExcludedFolder = async (folderName: string) => {
    const lower = folderName.toLowerCase();
    const exists = excludedLocalFolders.some((f) => f.toLowerCase() === lower);
    const next = exists
      ? excludedLocalFolders.filter((f) => f.toLowerCase() !== lower)
      : [...excludedLocalFolders, folderName];
    setExcludedLocalFoldersState(next);
    await setExcludedLocalFolders(next).catch(() => {});
    await loadOfflineTracks();
  };

  const handleRestoreHiddenLocalTracks = async () => {
    await restoreHiddenLocalTracks().catch(() => {});
    await loadOfflineTracks();
    void loadDiscoveryHome({ skipNetwork: true });
    showToast('Músicas locais ocultadas foram restauradas.', 'success');
  };

  const trimmedSearchQuery = query.trim();
  const isSearchRateLimited = isExtensionRateLimitedRecently();
  const isSearchOfflineFallback =
    isNetworkOffline ||
    isSearchRateLimited ||
    !hasMediaProvider ||
    !isMediaProviderAvailable();
  const isSearchDirectLink = isDirectLinkLikeQuery(trimmedSearchQuery);
  const shouldHideHistoryOverlay =
    trimmedSearchQuery.length >= LIVE_SEARCH_MIN_CHARS &&
    !isSearchDirectLink &&
    !isSearchOfflineFallback;
  const showSearchSkeleton =
    isSearching || isLiveSearchPending || isLiveSearchFetching;

  const offlineSearchSuggestions = React.useMemo(
    () =>
      isSearchFocused &&
      isSearchOfflineFallback &&
      trimmedSearchQuery.length > 0 &&
      !isSearchDirectLink
        ? filterOfflineLibraryTracks(
            trimmedSearchQuery,
            downloadedTracks,
            localDeviceTracks,
            excludedLocalFolders
          )
        : [],
    [
      isSearchFocused,
      isSearchOfflineFallback,
      trimmedSearchQuery,
      isSearchDirectLink,
      downloadedTracks,
      localDeviceTracks,
      excludedLocalFolders,
    ]
  );

  const handleSelectOfflineSearchTrack = async (item: OfflineSearchTrackItem) => {
    const playableQueue: PlayableTrack[] = offlineSearchSuggestions.map((t) => ({
      id: t.id,
      title: t.title,
      artist: t.artist,
      duration: t.duration,
      thumbnailUrl: t.thumbnailUrl,
      localUri: t.localUri,
      downloadedAt: t.timestamp,
    }));
    const startIdx = playableQueue.findIndex((t) => t.id === item.id);
    if (playableQueue.length > 0 && startIdx >= 0) {
      await handlePlayPlaylist(playableQueue, startIdx);
      return;
    }
    await handleSelectTrack(
      {
        id: item.id,
        title: item.title,
        artist: item.artist,
        duration: item.duration,
        thumbnailUrl: item.thumbnailUrl,
        localUri: item.localUri,
        downloadedAt: item.timestamp,
      },
      0
    );
  };

  const handlePlayOfflineTrack = async (
    item: UnifiedOfflineTrackItem,
    visibleQueue: UnifiedOfflineTrackItem[]
  ) => {
    if (item.isCorrupted) {
      showToast(`Arquivo corrompido: "${item.title}"`, 'error');
      return;
    }
    const playableQueue: PlayableTrack[] = visibleQueue
      .filter((t) => !t.isCorrupted && Boolean(t.localUri))
      .map((t) => ({
        id: t.id,
        title: t.title,
        artist: t.artist,
        duration: t.duration,
        thumbnailUrl: t.thumbnailUrl,
        localUri: t.localUri,
        downloadedAt: t.timestamp,
      }));
    const startIdx = playableQueue.findIndex((t) => t.id === item.id);
    if (playableQueue.length === 0 || startIdx < 0) {
      showToast('Nenhuma faixa válida disponível para reprodução.', 'error');
      return;
    }
    await handlePlayPlaylist(playableQueue, startIdx);
  };

  const handlePlayOfflinePlaylist = async (playlistId: string) => {
    try {
      const detail = await getPlaylistById(playlistId);
      if (!detail) return;
      const excludedSet = new Set(excludedLocalFolders.map((f) => f.toLowerCase()));
      const excludedLocalIds = new Set(
        localDeviceTracks
          .filter((lt) => excludedSet.has((lt.folderName || 'Armazenamento').toLowerCase()))
          .map((lt) => lt.id)
      );
      const offlineTracks = detail.tracks.filter(
        (t) =>
          !t.isCorrupted &&
          !excludedLocalIds.has(t.trackId) &&
          Boolean(t.isDownloaded || downloadedIds.has(t.trackId))
      );
      if (offlineTracks.length === 0) {
        showToast('Nenhuma faixa offline disponível nesta playlist.', 'error');
        return;
      }
      await handlePlayPlaylist(offlineTracks, 0, { playlistId });
    } catch (err) {
      console.error('[OfflinePlaylist] Falha ao tocar playlist offline:', err);
    }
  };

  const handleSaveLocalTrackEdit = async (payload: EditLocalTrackSavePayload) => {
    if (!editingLocalTrack) return;
    await saveLocalTrackMetadataEdit(editingLocalTrack, payload);
    await loadOfflineTracks();
    await loadPlaylists();
    void loadDiscoveryHome({ skipNetwork: true });
    showToast('Informações da música atualizadas.', 'success');
  };

  const handleRevalidateLocalTrack = async (track: LocalDeviceTrack) => {
    try {
      const res = await revalidateLocalTrack(track);
      await loadOfflineTracks();
      void loadDiscoveryHome({ skipNetwork: true });
      if (res.isCorrupted) {
        showToast(`Ainda corrompido: ${res.corruptionReason || track.fileName}`, 'error');
      } else {
        showToast(`"${track.title}" validada e pronta para tocar!`, 'success');
      }
    } catch (err) {
      showToast(
        err instanceof Error ? err.message : 'Falha ao revalidar arquivo local.',
        'error'
      );
    }
  };

  const handleHideLocalTrack = async (track: LocalDeviceTrack) => {
    if (nativeActiveTrack?.id === track.id) {
      await resetPlayer().catch(() => {});
    }
    if (restoredSession?.track.id === track.id) {
      setRestoredSession(null);
    }
    await hideLocalTrackFromLibrary(track.id);
    await loadOfflineTracks();
    void loadDiscoveryHome({ skipNetwork: true });
    showToast(`"${track.title}" ocultada do Sonary (arquivo mantido no celular).`, 'info');
  };

  const handleDeleteLocalTrackFromDevice = async (track: LocalDeviceTrack) => {
    try {
      if (nativeActiveTrack?.id === track.id) {
        await resetPlayer().catch(() => {});
      }
      const res = await deleteLocalTrackFromDevice(track);
      if (res.deleted) {
        if (restoredSession?.track.id === track.id) {
          setRestoredSession(null);
        }
        await loadOfflineTracks();
        await loadPlaylists();
        void loadDiscoveryHome({ skipNetwork: true });
        showToast(`"${track.fileName}" apagado do dispositivo.`, 'success');
      } else if (!res.cancelled) {
        showToast('Não foi possível apagar o arquivo no dispositivo.', 'error');
      }
    } catch (err) {
      showToast(
        err instanceof Error ? err.message : 'Falha ao apagar arquivo do dispositivo.',
        'error'
      );
    }
  };

  const visiblePlayableLocalCount = React.useMemo(() => {
    const excludedSet = new Set(excludedLocalFolders.map((f) => f.toLowerCase()));
    return localDeviceTracks.filter(
      (t) => !t.isCorrupted && !excludedSet.has((t.folderName || 'Armazenamento').toLowerCase())
    ).length;
  }, [localDeviceTracks, excludedLocalFolders]);

  const formatSeconds = (seconds?: number): string => {
    if (!seconds || seconds <= 0) return '0:00';
    const mins = Math.floor(seconds / 60);
    const secs = Math.floor(seconds % 60);
    return `${mins}:${secs < 10 ? '0' : ''}${secs}`;
  };

  const directLinkTrack = useMemo(() => {
    const directLinkVideoId = lastSearchedQuery
      ? extractDirectMediaId(lastSearchedQuery)
      : null;
    return directLinkVideoId && searchResults[0]?.id === directLinkVideoId
      ? searchResults[0]
      : null;
  }, [lastSearchedQuery, searchResults]);

  const displayedSearchTracks = useMemo(
    () => (directLinkTrack ? searchResults.slice(1) : searchResults),
    [directLinkTrack, searchResults]
  );

  const quickPicksTracks = useMemo(
    () =>
      displayedSearchTracks.slice(0, 8).map((t) => ({
        id: t.id,
        title: t.title,
        artist: t.artist,
        duration: t.duration,
        formattedDuration: t.formattedDuration,
        thumbnailUrl: t.thumbnailUrl,
      })),
    [displayedSearchTracks]
  );

  const quickPicksDownloadProgress = useMemo(() => {
    if (!downloadingId) return 0;
    return displayedSearchTracks.slice(0, 8).some((t) => t.id === downloadingId)
      ? downloadProgress
      : 0;
  }, [downloadingId, downloadProgress, displayedSearchTracks]);

  // Callbacks estáveis para preservar React.memo em SearchDiscoveryHome, LibrarySection, DownloadsSection, QuickPicksSection, PersistentMiniPlayer e NowPlayingModal
  const latestUiRef = useRef({
    activeTrack,
    upcomingEntries,
    handleSelectUpcoming,
    handleRemoveUpcoming,
    handleMoveUpcoming,
    recentHistoryTracks,
    recommendedTracks,
    displayedSearchTracks,
    isPickingPlaylistImport,
    dismissSearchKeyboard,
    confirmCurrentSearchHistory,
    handleSelectTrack,
    handleOpenAddToPlaylist,
    handleDownload,
    handlePlayNext,
    handleAddToQueue,
    openArtistProfile,
    loadDiscoveryHome,
    openPlaylistDetail,
    handlePrefetchPlaylist,
    handleQuickCreatePlaylist,
    handleOpenExternalImport,
    handleChangeDownloadsSortMode,
    handleEnableAndScanLocalMedia,
    handleRescanLocalMedia,
    handleToggleExcludedFolder,
    handleRestoreHiddenLocalTracks,
    handlePlayOfflineTrack,
    handlePlayOfflinePlaylist,
    handleDeleteOfflineTrack,
    handleRevalidateLocalTrack,
    handleHideLocalTrack,
    handleDeleteLocalTrackFromDevice,
    handleTogglePlay,
    handleSkipNext,
    handleSkipPrevious,
    handleSeekRelative,
    handleSeekTo,
    handleToggleFavorite,
    handleToggleRepeat,
    handleToggleShuffle,
    handleToggleMute,
    handleStartTrackRadio,
    handleStartArtistRadio,
    syncPlayerQueue,
    revealOfflineBanner,
    showToast,
    closeNowPlayingImmediate,
    openNowPlayingPlayer,
    cancelPendingOpenMorphRaf,
  });
  latestUiRef.current = {
    activeTrack,
    upcomingEntries,
    handleSelectUpcoming,
    handleRemoveUpcoming,
    handleMoveUpcoming,
    recentHistoryTracks,
    recommendedTracks,
    displayedSearchTracks,
    isPickingPlaylistImport,
    dismissSearchKeyboard,
    confirmCurrentSearchHistory,
    handleSelectTrack,
    handleOpenAddToPlaylist,
    handleDownload,
    handlePlayNext,
    handleAddToQueue,
    openArtistProfile,
    loadDiscoveryHome,
    openPlaylistDetail,
    handlePrefetchPlaylist,
    handleQuickCreatePlaylist,
    handleOpenExternalImport,
    handleChangeDownloadsSortMode,
    handleEnableAndScanLocalMedia,
    handleRescanLocalMedia,
    handleToggleExcludedFolder,
    handleRestoreHiddenLocalTracks,
    handlePlayOfflineTrack,
    handlePlayOfflinePlaylist,
    handleDeleteOfflineTrack,
    handleRevalidateLocalTrack,
    handleHideLocalTrack,
    handleDeleteLocalTrackFromDevice,
    handleTogglePlay,
    handleSkipNext,
    handleSkipPrevious,
    handleSeekRelative,
    handleSeekTo,
    handleToggleFavorite,
    handleToggleRepeat,
    handleToggleShuffle,
    handleToggleMute,
    handleStartTrackRadio,
    handleStartArtistRadio,
    syncPlayerQueue,
    revealOfflineBanner,
    showToast,
    closeNowPlayingImmediate,
    openNowPlayingPlayer,
    cancelPendingOpenMorphRaf,
  };

  const stableSelectSearchTrack = useCallback((item: TrackSummary, index: number) => {
    latestUiRef.current.dismissSearchKeyboard();
    latestUiRef.current.confirmCurrentSearchHistory();
    void latestUiRef.current.handleSelectTrack(item, index);
  }, []);
  const stableSelectQuickPickTrack = useCallback((track: { id: string }, index: number) => {
    const found = latestUiRef.current.displayedSearchTracks.find((r) => r.id === track.id);
    if (found) {
      latestUiRef.current.dismissSearchKeyboard();
      latestUiRef.current.confirmCurrentSearchHistory();
      void latestUiRef.current.handleSelectTrack(found, index);
    }
  }, []);
  const stableAddQuickPickToPlaylist = useCallback((track: { id: string }) => {
    const found = latestUiRef.current.displayedSearchTracks.find((r) => r.id === track.id);
    if (found) latestUiRef.current.handleOpenAddToPlaylist(found);
  }, []);
  const stableDownloadQuickPickTrack = useCallback((track: { id: string }) => {
    const found = latestUiRef.current.displayedSearchTracks.find((r) => r.id === track.id);
    if (found) void latestUiRef.current.handleDownload(found);
  }, []);
  const stablePlayNextQuickPickTrack = useCallback((track: { id: string }) => {
    const found = latestUiRef.current.displayedSearchTracks.find((r) => r.id === track.id);
    if (found) void latestUiRef.current.handlePlayNext(found);
  }, []);
  const stableAddQuickPickToQueue = useCallback((track: { id: string }) => {
    const found = latestUiRef.current.displayedSearchTracks.find((r) => r.id === track.id);
    if (found) void latestUiRef.current.handleAddToQueue(found);
  }, []);
  const stableAddTrackToPlaylist = useCallback((track: TrackSummary) => {
    latestUiRef.current.handleOpenAddToPlaylist(track);
  }, []);
  const stableDownloadTrack = useCallback((track: TrackSummary) => {
    void latestUiRef.current.handleDownload(track);
  }, []);
  const stablePlayNextTrack = useCallback((track: TrackSummary) => {
    void latestUiRef.current.handlePlayNext(track);
  }, []);
  const stableAddTrackToQueue = useCallback((track: TrackSummary) => {
    void latestUiRef.current.handleAddToQueue(track);
  }, []);
  const stableSelectPlaylist = useCallback((plId: string) => {
    void latestUiRef.current.openPlaylistDetail(plId);
  }, []);
  const stablePrefetchPlaylist = useCallback((plId: string) => {
    latestUiRef.current.handlePrefetchPlaylist(plId);
  }, []);
  const stablePlayRecentTrack = useCallback((track: RecentDiscoveryTrack, idx: number) => {
    activePlaylistRef.current = {
      type: 'search',
      tracks: latestUiRef.current.recentHistoryTracks,
    };
    void latestUiRef.current.handleSelectTrack(track, idx, {
      preservePlaylistContext: true,
    });
  }, []);
  const stableSelectFavoriteArtist = useCallback((artist: FavoriteArtistItem) => {
    latestUiRef.current.openArtistProfile({
      name: artist.name,
      channelId: artist.channelId,
      avatarUrl: artist.avatarUrl || undefined,
    });
  }, []);
  const stablePlayRecommendedTrack = useCallback((track: TrackSummary, idx: number) => {
    activePlaylistRef.current = {
      type: 'search',
      tracks: latestUiRef.current.recommendedTracks,
    };
    void latestUiRef.current.handleSelectTrack(track, idx, {
      preservePlaylistContext: true,
    });
  }, []);
  const stableRefreshRecommendations = useCallback(() => {
    void latestUiRef.current.loadDiscoveryHome({ forceRefreshRecommendations: true });
  }, []);
  const stableOpenMediaProvider = useCallback(() => {
    setIsExtensionModalVisible(true);
  }, []);

  const stableToggleQuickCreate = useCallback(() => {
    setIsQuickCreateVisible((prev) => !prev);
  }, []);
  const stableSubmitQuickCreate = useCallback(() => {
    void latestUiRef.current.handleQuickCreatePlaylist();
  }, []);
  const stableImportPlaylist = useCallback(async () => {
    if (latestUiRef.current.isPickingPlaylistImport) return;
    setIsPickingPlaylistImport(true);
    try {
      const picked = await pickPlaylistFile();
      if (!picked) return;
      setPickedPlaylistImport(picked);
    } catch (err) {
      latestUiRef.current.showToast(
        err instanceof Error ? err.message : 'Arquivo de playlist inválido ou corrompido.',
        'error'
      );
    } finally {
      setIsPickingPlaylistImport(false);
    }
  }, []);
  const stableOpenExternalImportStatus = useCallback(() => {
    setIsExternalImportVisible(true);
  }, []);
  const stableDismissExternalImportBanner = useCallback(() => {
    void dismissExternalImportJob();
  }, []);
  const stableOpenExternalImport = useCallback(() => {
    latestUiRef.current.handleOpenExternalImport();
  }, []);

  const stableChangeDownloadsSortMode = useCallback((mode: DownloadsSortMode) => {
    latestUiRef.current.handleChangeDownloadsSortMode(mode);
  }, []);
  const stableEnableAndScanLocalMedia = useCallback(() => {
    void latestUiRef.current.handleEnableAndScanLocalMedia();
  }, []);
  const stableRescanLocalMedia = useCallback(() => {
    void latestUiRef.current.handleRescanLocalMedia();
  }, []);
  const stableToggleExcludedFolder = useCallback((folderName: string) => {
    latestUiRef.current.handleToggleExcludedFolder(folderName);
  }, []);
  const stableRestoreHiddenLocalTracks = useCallback(() => {
    void latestUiRef.current.handleRestoreHiddenLocalTracks();
  }, []);
  const stablePlayOfflineTrack = useCallback(
    (item: UnifiedOfflineTrackItem, visibleQueue: UnifiedOfflineTrackItem[]) => {
      void latestUiRef.current.handlePlayOfflineTrack(item, visibleQueue);
    },
    []
  );
  const stableOpenOfflinePlaylist = useCallback((plId: string) => {
    void latestUiRef.current.openPlaylistDetail(plId, { offlineOnly: true });
  }, []);
  const stablePlayOfflinePlaylist = useCallback((plId: string) => {
    void latestUiRef.current.handlePlayOfflinePlaylist(plId);
  }, []);
  const stableAddOfflineToPlaylist = useCallback((item: UnifiedOfflineTrackItem) => {
    latestUiRef.current.handleOpenAddToPlaylist({
      id: item.id,
      title: item.title,
      artist: item.artist,
      duration: item.duration,
      thumbnailUrl: item.thumbnailUrl,
    });
  }, []);
  const stableDeleteOfflineTrack = useCallback((trackId: string) => {
    void latestUiRef.current.handleDeleteOfflineTrack(trackId);
  }, []);
  const stableEditLocalTrack = useCallback((track: LocalDeviceTrack) => {
    setEditingLocalTrack(track);
  }, []);
  const stableRevalidateLocalTrack = useCallback((track: LocalDeviceTrack) => {
    void latestUiRef.current.handleRevalidateLocalTrack(track);
  }, []);
  const stableHideLocalTrack = useCallback((track: LocalDeviceTrack) => {
    void latestUiRef.current.handleHideLocalTrack(track);
  }, []);
  const stableDeleteLocalTrackFromDevice = useCallback((track: LocalDeviceTrack) => {
    void latestUiRef.current.handleDeleteLocalTrackFromDevice(track);
  }, []);
  const stablePlayOfflineNext = useCallback((item: UnifiedOfflineTrackItem) => {
    void latestUiRef.current.handlePlayNext({
      id: item.id,
      title: item.title,
      artist: item.artist,
      duration: item.duration,
      thumbnailUrl: item.thumbnailUrl,
      localUri: item.localUri,
      downloadedAt: item.timestamp,
    });
  }, []);
  const stableAddOfflineToQueue = useCallback((item: UnifiedOfflineTrackItem) => {
    void latestUiRef.current.handleAddToQueue({
      id: item.id,
      title: item.title,
      artist: item.artist,
      duration: item.duration,
      thumbnailUrl: item.thumbnailUrl,
      localUri: item.localUri,
      downloadedAt: item.timestamp,
    });
  }, []);

  const stableExpandMiniPlayer = useCallback(() => {
    latestUiRef.current.openNowPlayingPlayer(false);
  }, []);
  const stableTogglePlay = useCallback(() => {
    void latestUiRef.current.handleTogglePlay();
  }, []);
  const stableSkipNext = useCallback(() => {
    void latestUiRef.current.handleSkipNext();
  }, []);
  const stableSkipPrevious = useCallback((forcePrevious?: boolean) => {
    void latestUiRef.current.handleSkipPrevious(forcePrevious);
  }, []);
  const stableSeekRelative = useCallback((delta: number) => {
    void latestUiRef.current.handleSeekRelative(delta);
  }, []);
  const stableSeekTo = useCallback((pos: number) => {
    void latestUiRef.current.handleSeekTo(pos);
  }, []);
  const stableToggleFavorite = useCallback(() => {
    void latestUiRef.current.handleToggleFavorite();
  }, []);
  const stableToggleRepeat = useCallback(() => {
    void latestUiRef.current.handleToggleRepeat();
  }, []);
  const stableToggleShuffle = useCallback(() => {
    void latestUiRef.current.handleToggleShuffle();
  }, []);
  const stableToggleMute = useCallback(() => {
    void latestUiRef.current.handleToggleMute();
  }, []);
  const stableCloseNowPlaying = useCallback(() => {
    latestUiRef.current.cancelPendingOpenMorphRaf();
    setGenjutsuPlayerTransitionActive(false);
    isMiniDraggingRef.current = false;
    isNowPlayingVisibleRef.current = false;
    batchUiUpdates(() => {
      setIsMiniDragging(false);
      setIsNowPlayingVisible(false);
    });
  }, []);
  const stableModalWindowShow = useCallback(() => {
    isMiniDraggingRef.current = false;
    setIsMiniDragging(false);
  }, []);
  const stableModalAddToPlaylist = useCallback(() => {
    const t = latestUiRef.current.activeTrack;
    if (!t) return;
    latestUiRef.current.handleOpenAddToPlaylist({
      id: t.id,
      title: t.title || 'Música',
      artist: t.artist || 'Artista',
      duration: t.duration || 0,
      thumbnailUrl: typeof t.artwork === 'string' ? t.artwork : '',
    });
  }, []);
  const stableModalPlayNext = useCallback(() => {
    const t = latestUiRef.current.activeTrack;
    if (!t) return;
    const secs = t.duration || 0;
    const mins = Math.floor(secs / 60);
    const rem = Math.floor(secs % 60);
    void latestUiRef.current.handlePlayNext({
      id: t.id,
      title: t.title || 'Música',
      artist: t.artist || 'Artista',
      duration: secs,
      formattedDuration: secs > 0 ? `${mins}:${rem < 10 ? '0' : ''}${rem}` : '0:00',
      thumbnailUrl: typeof t.artwork === 'string' ? t.artwork : '',
    });
  }, []);
  const stableModalAddToQueue = useCallback(() => {
    const t = latestUiRef.current.activeTrack;
    if (!t) return;
    const secs = t.duration || 0;
    const mins = Math.floor(secs / 60);
    const rem = Math.floor(secs % 60);
    void latestUiRef.current.handleAddToQueue({
      id: t.id,
      title: t.title || 'Música',
      artist: t.artist || 'Artista',
      duration: secs,
      formattedDuration: secs > 0 ? `${mins}:${rem < 10 ? '0' : ''}${rem}` : '0:00',
      thumbnailUrl: typeof t.artwork === 'string' ? t.artwork : '',
    });
  }, []);
  const stableModalSelectQueueTrack = useCallback(async (qTrack: Track, qIdx: number) => {
    const qId = String(qTrack.id || '');
    const isLocalUrl =
      typeof qTrack.url === 'string' &&
      qTrack.url.length > 0 &&
      !/^https?:\/\//i.test(qTrack.url);
    if (
      (isCurrentlyOffline() || !isMediaProviderAvailable()) &&
      !isLocalUrl &&
      !isLocalDeviceTrackId(qId)
    ) {
      const localUri = await getLocalTrackUri(qId);
      if (!localUri) {
        if (isCurrentlyOffline()) {
          latestUiRef.current.revealOfflineBanner();
        } else {
          latestUiRef.current.showToast(
            'Conecte uma fonte de músicas para reproduzir faixas online',
            'warning'
          );
        }
        return;
      }
      const secs = qTrack.duration || 0;
      const mins = Math.floor(secs / 60);
      const rem = Math.floor(secs % 60);
      await latestUiRef.current.handleSelectTrack({
        id: qId,
        title: qTrack.title || 'Música',
        artist: qTrack.artist || 'Artista',
        duration: secs,
        formattedDuration: secs > 0 ? `${mins}:${rem < 10 ? '0' : ''}${rem}` : '0:00',
        thumbnailUrl: typeof qTrack.artwork === 'string' ? qTrack.artwork : '',
      });
      return;
    }
    await latestUiRef.current.handleSelectUpcoming(qIdx);
  }, []);
  const stableModalRemoveQueueTrack = useCallback(async (qIdx: number) => {
    await latestUiRef.current.handleRemoveUpcoming(qIdx);
  }, []);
  const stableModalMoveQueueTrack = useCallback(async (fromIdx: number, toIdx: number) => {
    await latestUiRef.current.handleMoveUpcoming(fromIdx, toIdx);
  }, []);
  const stableModalDownload = useCallback(() => {
    const t = latestUiRef.current.activeTrack;
    if (!t) return;
    const secs = t.duration || 0;
    const mins = Math.floor(secs / 60);
    const rem = Math.floor(secs % 60);
    void latestUiRef.current.handleDownload({
      id: t.id,
      title: t.title || 'Música',
      artist: t.artist || 'Artista',
      duration: secs,
      formattedDuration: secs > 0 ? `${mins}:${rem < 10 ? '0' : ''}${rem}` : '0:00',
      thumbnailUrl: typeof t.artwork === 'string' ? t.artwork : '',
    });
  }, []);
  const stableModalStartTrackRadio = useCallback(() => {
    void latestUiRef.current.handleStartTrackRadio();
  }, []);
  const stableModalStartArtistRadio = useCallback((name: string, cid?: string) => {
    void latestUiRef.current.handleStartArtistRadio(name, cid, latestUiRef.current.activeTrack?.title);
  }, []);
  const stableModalOpenArtistProfile = useCallback(
    (params: { artistName: string; channelId?: string; initialProfile?: ArtistProfile | null }) => {
      latestUiRef.current.closeNowPlayingImmediate();
      latestUiRef.current.openArtistProfile({
        name: params.artistName,
        channelId: params.channelId,
        initialProfile: params.initialProfile,
      });
    },
    []
  );
  const stableModalPlayRelatedTrack = useCallback((relTrack: TrackSummary) => {
    void latestUiRef.current.handleSelectTrack(relTrack);
  }, []);
  const stableModalAddRelatedToQueue = useCallback((relTrack: TrackSummary) => {
    void latestUiRef.current.handleAddToQueue(relTrack);
  }, []);

  const discoveryDownloadProgress = useMemo(() => {
    if (!downloadingId) return 0;
    const inRecent = recentHistoryTracks
      .slice(0, 5)
      .some((t) => !t.isLocalDevice && t.id === downloadingId);
    if (inRecent) return downloadProgress;
    const inRecommended = recommendedTracks
      .slice(0, 10)
      .some((t) => t.id === downloadingId);
    return inRecommended ? downloadProgress : 0;
  }, [downloadingId, downloadProgress, recentHistoryTracks, recommendedTracks]);

  if (authState.status !== 'disabled') {
    if (!authState.hydrated) {
      return (
        <GestureHandlerRootView style={styles.root}>
          <SafeAreaView
            style={[
              styles.container,
              androidNavBarInset > 0 && { paddingBottom: androidNavBarInset, backgroundColor: '#000000' },
            ]}
            testID="auth-hydrating-screen"
          >
            <StatusBar
              barStyle="light-content"
              backgroundColor="transparent"
              translucent={true}
            />
          </SafeAreaView>
        </GestureHandlerRootView>
      );
    }

    if (authState.status !== 'authenticated') {
      return (
        <GestureHandlerRootView style={styles.root}>
          <View
            style={[
              styles.root,
              androidNavBarInset > 0 && { paddingBottom: androidNavBarInset, backgroundColor: '#000000' },
            ]}
          >
            <LoginScreen notice={authState.notice} />
          </View>
        </GestureHandlerRootView>
      );
    }
  }

  return (
    <GestureHandlerRootView style={styles.root}>
      <SafeAreaView
        style={styles.container}
        onLayout={(e) => {
          const h = Math.round(e.nativeEvent.layout.height);
          if (h >= 200) {
            setSafeAreaHeight((prev) => (Math.abs(prev - h) > 1 ? h : prev));
          }
        }}
      >
        <StatusBar
          barStyle="light-content"
          backgroundColor="transparent"
          translucent={true}
        />

        <Animated.View
          testID="app-shell-perspective-layer"
          pointerEvents={isDrawerVisible ? 'none' : 'auto'}
          importantForAccessibility={onboardingMode ? 'no-hide-descendants' : 'auto'}
          style={[
            styles.appShell,
            {
              overflow: 'hidden',
              transform: [{ translateX: shellDrawerTranslateX }],
            },
          ]}
        >
        <View
          style={[
            styles.shellContainer,
            androidNavBarInset > 0 && { paddingBottom: androidNavBarInset, backgroundColor: '#000000' },
          ]}
        >
          {/* Barra Lateral Expansível para Telas Grandes / Desktop */}
          {isDesktop && (
            <DesktopSidebar
              isCollapsed={isSidebarCollapsed}
              onToggleCollapse={() => setIsSidebarCollapsed((prev) => !prev)}
              activeTab={pendingTab ?? activeTab}
              onTabChange={handleTabChange}
              playlists={playlists}
              onSelectPlaylist={openPlaylistDetail}
              onPrefetchPlaylist={handlePrefetchPlaylist}
              onQuickCreatePlaylist={() => {
                setIsQuickCreateVisible(true);
                handleTabChange('playlists');
              }}
            />
          )}

          <View style={styles.mainContent}>
            {/* Gradiente Atmosférico de Topo Reativo (Deep Dark Glow) */}
            <AtmosphericGradient height={320} glowColor={activeGlowColor} />

            {isPlaylistDetailVisible ? (
              <PlaylistDetailModal
                visible={isPlaylistDetailVisible}
                playlistId={selectedPlaylistId}
                initialPlaylist={
                  playlists.find((p) => p.id === selectedPlaylistId) ?? null
                }
                offlineOnly={isPlaylistDetailOfflineOnly}
                currentActiveTrackId={activeTrack?.id}
                isPlaying={effectiveIsPlaying}
                downloadedTrackIds={downloadedIds}
                onClose={closePlaylistDetail}
                onPlayTrack={(track, index, allTracks) => {
                  const targetId = track.trackId || track.id;
                  const realIdx = allTracks.findIndex(
                    (t) => (t.trackId || t.id) === targetId
                  );
                  handlePlayPlaylist(allTracks, realIdx >= 0 ? realIdx : index, {
                    playlistId: selectedPlaylistId,
                  });
                }}
                onPlayAll={(allTracks) =>
                  handlePlayPlaylist(allTracks, 0, { playlistId: selectedPlaylistId })
                }
                onPlayNext={handlePlayNext}
                onAddToQueue={handleAddToQueue}
                onAddToPlaylist={handleOpenAddToPlaylist}
                onDownloadTrack={handleDownload}
                onShowToast={showToast}
                onPlaylistUpdated={() => loadPlaylists()}
                onPlaylistDeleted={(deletedId) => {
                  const filtered = navHistoryRef.current.filter(
                    (entry) => entry.playlistId !== deletedId
                  );
                  navHistoryRef.current = filtered.filter(
                    (entry, idx) =>
                      idx === 0 ||
                      entry.tab !== filtered[idx - 1].tab ||
                      entry.playlistId !== filtered[idx - 1].playlistId
                  );
                  loadPlaylists();
                }}
              />
            ) : (
              <Animated.View
                style={[styles.tabContent, { opacity: shellOpacity }]}
                testID="shell-transition-container"
              >
                {/* Header com Identidade Visual Sonary */}
                <BrandHeader
                  onOpenMenu={() => setIsDrawerVisible(true)}
                  downloadQueueCount={downloadQueueBadgeCount}
                  hasDownloadErrors={hasDownloadErrors}
                  hasAvailableUpdate={Boolean(availableUpdate)}
                />

                {/* Alerta de Erro */}
                {errorMessage && (
                  <View style={styles.errorBox}>
                    <AlertCircle color="#FF4E45" size={18} />
                    <Text style={styles.errorText}>{errorMessage}</Text>
                    <TouchableOpacity
                      onPress={() => setErrorMessage(null)}
                      hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                      accessibilityRole="button"
                      accessibilityLabel="Fechar alerta"
                    >
                      <X color="#FF8A80" size={16} />
                    </TouchableOpacity>
                  </View>
                )}

                <Animated.View
                  style={[styles.tabContent, { opacity: tabContentOpacity }]}
                  testID="tab-transition-container"
                >

                  {/* Conteúdo da Aba Ativa */}
                  {activeTab === 'search' && (
                    <View style={styles.tabContent}>
                      {/* Barra de Pesquisa */}
                      <SearchBarSection
                        query={query}
                        onChangeQuery={setQuery}
                        onSearch={handleSearch}
                        isSearching={isSearching}
                        recentQueries={recentSearchQueries}
                        hasResults={searchResults.length > 0 || searchArtistsResults.length > 0}
                        isActiveScreen={!selectedArtist && !isPlaylistDetailVisible}
                        hideHistoryOverlay={shouldHideHistoryOverlay}
                        dismissFocusToken={searchDismissToken}
                        offlineTracks={offlineSearchSuggestions}
                        onSelectOfflineTrack={handleSelectOfflineSearchTrack}
                        onFocusChange={setIsSearchFocused}
                        onRemoveRecentQuery={async (item) => {
                          try {
                            const next = await removeSearchHistoryItem(item);
                            setRecentSearchQueries(next);
                          } catch { }
                        }}
                        onClearHistory={async () => {
                          try {
                            await clearSearchHistory();
                            setRecentSearchQueries([]);
                          } catch { }
                        }}
                        onClearSearch={() => {
                          clearLiveSearchDebounce();
                          searchSeqRef.current += 1;
                          inFlightSearchQueryRef.current = null;
                          inFlightManualConfirmedRef.current = false;
                          lastBackExitPressRef.current = 0;
                          setQuery('');
                          setIsSearching(false);
                          setIsLiveSearchPending(false);
                          setIsLiveSearchFetching(false);
                          setSearchResults([]);
                          setSearchPrewarmIds([]);
                          setSearchArtistsResults([]);
                          setSearchContinuationToken(null);
                          setLastSearchedQuery('');
                          setErrorMessage(null);
                        }}
                      />

                      {/* Lista de Resultados Online / Descoberta (oculta apenas quando o overlay de histórico está aberto) */}
                      {!(isSearchFocused && !shouldHideHistoryOverlay) && (
                        <FlatList
                          data={showSearchSkeleton ? [] : displayedSearchTracks}
                          keyExtractor={(item) => item.id}
                          keyboardShouldPersistTaps="handled"
                          keyboardDismissMode="on-drag"
                          initialNumToRender={12}
                          maxToRenderPerBatch={10}
                          windowSize={7}
                          removeClippedSubviews={Platform.OS === 'android'}
                          onScrollBeginDrag={() => {
                            if (isSearchFocused) dismissSearchKeyboard();
                          }}
                          contentContainerStyle={styles.listContent}
                          ListHeaderComponent={
                            !showSearchSkeleton &&
                            (searchResults.length > 0 || searchArtistsResults.length > 0) ? (
                              <View style={styles.searchResultsHeaderContainer}>
                                {directLinkTrack ? (
                                  <>
                                    <DirectLinkResultCard
                                      track={directLinkTrack}
                                      isActive={activeTrack?.id === directLinkTrack.id}
                                      isPlaying={effectiveIsPlaying}
                                      isDownloaded={downloadedIds.has(directLinkTrack.id)}
                                      isDownloading={downloadingId === directLinkTrack.id}
                                      isQueued={queuedDownloadIds.has(directLinkTrack.id)}
                                      downloadProgress={
                                        downloadingId === directLinkTrack.id ? downloadProgress : 0
                                      }
                                      onPlay={() => {
                                        dismissSearchKeyboard();
                                        handleSelectTrack(directLinkTrack, 0);
                                      }}
                                      onTogglePlay={handleTogglePlay}
                                      onPlayNext={() => handlePlayNext(directLinkTrack)}
                                      onAddToPlaylist={() => handleOpenAddToPlaylist(directLinkTrack)}
                                      onDownload={() => handleDownload(directLinkTrack)}
                                    />
                                    {(searchArtistsResults.length > 0 || displayedSearchTracks.length > 0) ? (
                                      <View style={styles.resultsDivider} />
                                    ) : null}
                                  </>
                                ) : null}
                                <ArtistResultsSection
                                  artists={searchArtistsResults}
                                  onSelectArtist={(artist) => {
                                    dismissSearchKeyboard();
                                    confirmCurrentSearchHistory();
                                    openArtistProfile({
                                      name: artist.name,
                                      channelId: artist.id,
                                      avatarUrl: artist.thumbnailUrl,
                                      subtitle: artist.subtitle,
                                    });
                                  }}
                                />
                                {displayedSearchTracks.length > 0 && (
                                  <>
                                    <QuickPicksSection
                                      tracks={quickPicksTracks}
                                      activeTrackId={activeTrack?.id}
                                      isPlaying={effectiveIsPlaying}
                                      downloadedTrackIds={downloadedIds}
                                      downloadingTrackId={downloadingId}
                                      queuedDownloadIds={queuedDownloadIds}
                                      downloadProgress={quickPicksDownloadProgress}
                                      onSelectTrack={stableSelectQuickPickTrack}
                                      onAddToPlaylist={stableAddQuickPickToPlaylist}
                                      onDownloadTrack={stableDownloadQuickPickTrack}
                                      onPlayNext={stablePlayNextQuickPickTrack}
                                      onAddToQueue={stableAddQuickPickToQueue}
                                    />
                                    <View style={styles.resultsDivider} />
                                    <View style={styles.resultsHeaderRow}>
                                      <Text style={styles.resultsHeaderTitle}>
                                        {directLinkTrack ? 'Faixas Relacionadas' : 'Músicas e Resultados'}
                                      </Text>
                                      <View style={styles.resultsBadge}>
                                        <Text style={styles.resultsBadgeText}>
                                          {`${displayedSearchTracks.length} faixas`}
                                        </Text>
                                      </View>
                                    </View>
                                  </>
                                )}
                              </View>
                            ) : null
                          }
                          ListEmptyComponent={
                            showSearchSkeleton ? (
                              <TrackRowSkeleton count={searchSkeletonRows} fadeBottom />
                            ) : searchArtistsResults.length > 0 || directLinkTrack ? null : isSearchFocused && shouldHideHistoryOverlay ? (
                              <View style={styles.liveSearchEmptyBox} testID="search-live-empty">
                                <Text style={styles.liveSearchEmptyText}>
                                  Nenhum resultado encontrado
                                </Text>
                              </View>
                            ) : (
                              <SearchDiscoveryHome
                                playlists={playlists}
                                recentTracks={recentHistoryTracks}
                                favoriteArtists={favoriteArtists}
                                recommendedTracks={recommendedTracks}
                                isLoadingRecommendations={isLoadingRecommendations}
                                isRefreshingRecommendations={isRefreshingRecommendations}
                                activeTrackId={activeTrack?.id}
                                isPlaying={effectiveIsPlaying}
                                downloadedIds={downloadedIds}
                                downloadingId={downloadingId}
                                queuedDownloadIds={queuedDownloadIds}
                                downloadProgress={discoveryDownloadProgress}
                                onSelectPlaylist={stableSelectPlaylist}
                                onPrefetchPlaylist={stablePrefetchPlaylist}
                                onPlayRecentTrack={stablePlayRecentTrack}
                                onSelectFavoriteArtist={stableSelectFavoriteArtist}
                                onPlayRecommendedTrack={stablePlayRecommendedTrack}
                                onRefreshRecommendations={stableRefreshRecommendations}
                                onAddToPlaylist={stableAddTrackToPlaylist}
                                onDownloadTrack={stableDownloadTrack}
                                onPlayNext={stablePlayNextTrack}
                                onAddToQueue={stableAddTrackToQueue}
                                hasMediaProvider={hasMediaProvider}
                                isHydratingHome={!isBootHydrated}
                                showProviderMissingCard={
                                  !hasMediaProvider &&
                                  isExtensionHydrated &&
                                  extensionRuntimeStatus !== 'loading'
                                }
                                onOpenMediaProvider={stableOpenMediaProvider}
                              />
                            )
                          }
                          renderItem={({ item, index }) => {
                            const isRowDownloading = downloadingId === item.id;
                            return (
                              <SearchTrackRow
                                item={item}
                                index={index}
                                isActive={activeTrack?.id === item.id}
                                isPlaying={effectiveIsPlaying}
                                isDownloaded={downloadedIds.has(item.id)}
                                isDownloading={isRowDownloading}
                                isQueued={queuedDownloadIds.has(item.id)}
                                downloadProgress={isRowDownloading ? downloadProgress : 0}
                                onSelect={stableSelectSearchTrack}
                                onAddToPlaylist={stableAddTrackToPlaylist}
                                onDownload={stableDownloadTrack}
                                onPlayNext={stablePlayNextTrack}
                                onAddToQueue={stableAddTrackToQueue}
                              />
                            );
                          }}
                          ListFooterComponent={
                            !showSearchSkeleton && searchResults.length > 0 && searchContinuationToken ? (
                              <View style={styles.loadMoreContainer}>
                                <TouchableOpacity
                                  style={[
                                    styles.loadMoreButton,
                                    isLoadingMoreSearch && styles.loadMoreButtonDisabled,
                                  ]}
                                  onPress={handleLoadMoreSearch}
                                  disabled={isLoadingMoreSearch}
                                  activeOpacity={0.75}
                                  accessibilityRole="button"
                                  accessibilityLabel="Carregar mais músicas"
                                  testID="search-load-more-button"
                                >
                                  {isLoadingMoreSearch ? (
                                    <View style={styles.loadMoreInner}>
                                      <ActivityIndicator size="small" color="#FFFFFF" />
                                      <Text style={styles.loadMoreText}>Carregando mais...</Text>
                                    </View>
                                  ) : (
                                    <Text style={styles.loadMoreText}>Carregar mais</Text>
                                  )}
                                </TouchableOpacity>
                              </View>
                            ) : null
                          }
                        />
                      )}
                    </View>
                  )}

                  {/* Aba Playlists / Coleções da Biblioteca */}
                  {activeTab === 'playlists' && (
                    <View style={styles.tabContent}>
                      <LibrarySection
                        playlists={playlists}
                        isLoading={false}
                        isQuickCreateVisible={isQuickCreateVisible}
                        quickCreateName={quickCreateName}
                        onChangeQuickCreateName={setQuickCreateName}
                        onToggleQuickCreate={stableToggleQuickCreate}
                        onSubmitQuickCreate={stableSubmitQuickCreate}
                        onSelectPlaylist={stableSelectPlaylist}
                        onPrefetchPlaylist={stablePrefetchPlaylist}
                        onImportPlaylist={stableImportPlaylist}
                        isImportingPlaylist={isPickingPlaylistImport}
                        externalImportSources={externalImportSources}
                        onOpenExternalImportStatus={stableOpenExternalImportStatus}
                        onDismissExternalImportBanner={stableDismissExternalImportBanner}
                        onImportExternalService={stableOpenExternalImport}
                      />
                    </View>
                  )}

                  {/* Aba Músicas Baixadas (Biblioteca Offline + Dispositivo) */}
                  {activeTab === 'downloads' && (
                    <View style={styles.tabContent}>
                      <DownloadsSection
                        downloadedTracks={downloadedTracks}
                        localDeviceTracks={localDeviceTracks}
                        offlinePlaylists={offlinePlaylists}
                        excludedLocalFolders={excludedLocalFolders}
                        localMediaEnabled={localMediaEnabled}
                        isScanningLocalMedia={isScanningLocalMedia}
                        sortMode={downloadsSortMode}
                        searchQuery={downloadsSearchQuery}
                        activeTrackId={activeTrack?.id}
                        isPlaying={effectiveIsPlaying}
                        hiddenLocalCount={hiddenLocalCount}
                        onChangeSearchQuery={setDownloadsSearchQuery}
                        onChangeSortMode={stableChangeDownloadsSortMode}
                        onEnableAndScanLocalMedia={stableEnableAndScanLocalMedia}
                        onRescanLocalMedia={stableRescanLocalMedia}
                        onToggleExcludedFolder={stableToggleExcludedFolder}
                        onRestoreHiddenLocalTracks={stableRestoreHiddenLocalTracks}
                        onPlayOfflineTrack={stablePlayOfflineTrack}
                        onOpenOfflinePlaylist={stableOpenOfflinePlaylist}
                        onPlayOfflinePlaylist={stablePlayOfflinePlaylist}
                        onAddToPlaylist={stableAddOfflineToPlaylist}
                        onDeleteDownloadedTrack={stableDeleteOfflineTrack}
                        onEditLocalTrack={stableEditLocalTrack}
                        onRevalidateLocalTrack={stableRevalidateLocalTrack}
                        onHideLocalTrack={stableHideLocalTrack}
                        onDeleteLocalTrackFromDevice={stableDeleteLocalTrackFromDevice}
                        onPlayNext={stablePlayOfflineNext}
                        onAddToQueue={stableAddOfflineToQueue}
                      />
                    </View>
                  )}

                  {/* Aba Apoiar (apoio mensal pelo site) */}
                  {activeTab === 'support' && (
                    <View style={styles.tabContent}>
                      <SupportSection onShowToast={setToastMessage} />
                    </View>
                  )}
                </Animated.View>

              </Animated.View>
            )}

            {selectedArtist && (
              <View style={styles.artistProfileOverlay}>
                <ArtistProfileModal
                  visible={Boolean(selectedArtist)}
                  presentation="inline"
                  onClose={closeArtistProfile}
                  artistName={selectedArtist.name}
                  channelId={selectedArtist.channelId}
                  initialProfile={selectedArtist.initialProfile}
                  initialAvatarUrl={selectedArtist.avatarUrl}
                  initialSubtitle={selectedArtist.subtitle}
                  currentActiveTrackId={activeTrack?.id}
                  isPlaying={effectiveIsPlaying}
                  isLoadingRadio={isLoadingRadio}
                  downloadedTrackIds={downloadedIds}
                  onPlayTrack={(track, idx) => handleSelectTrack(track, idx ?? 0)}
                  onPlayAll={(tracks, startIdx = 0, opts) =>
                    handlePlayPlaylist(tracks, startIdx, opts)
                  }
                  onPlayNext={handlePlayNext}
                  onAddToQueue={handleAddToQueue}
                  onAddToPlaylist={handleOpenAddToPlaylist}
                  onDownloadTrack={handleDownload}
                  onStartArtistRadio={handleStartArtistRadio}
                  onSelectRelatedArtist={(related) =>
                    openArtistProfile(
                      {
                        name: related.name,
                        channelId: related.id,
                        avatarUrl: related.thumbnailUrl,
                        subtitle: related.subtitle,
                      },
                      { pushCurrentArtist: true }
                    )
                  }
                  onShowToast={showToast}
                />
              </View>
            )}
          </View>
        </View>

        {/* Dock inferior flutuante no mobile para o conteúdo passar atrás do menu */}
        <Animated.View
          style={[
            !isDesktop ? styles.bottomDock : undefined,
            !isDesktop && androidNavBarInset > 0 ? { bottom: androidNavBarInset } : undefined,
            !isDesktop ? { transform: [{ translateY: toastLiftY }] } : undefined,
          ]}
          pointerEvents="box-none"
          onLayout={handleBottomDockLayout}
          testID="app-bottom-dock"
        >
          {/* Mini Player Persistente (Sincronizado Nativo com MediaSession & Tocável para Expandir) */}
          {activeTrack && (
            <Animated.View
              pointerEvents={isNowPlayingVisible ? 'none' : 'auto'}
              style={{
                zIndex: 10,
                opacity: isPersistentPlayerEnv ? 0 : miniPlayerOpacity,
              }}
            >
              <PersistentMiniPlayer
                activeTrack={activeTrack}
                isPlaying={effectiveIsPlaying}
                isLoadingAudio={showPlayerSpinner}
                isBuffering={showPlayerSpinner}
                hiddenVisuals={isPersistentPlayerEnv}
                progressPct={
                  !nativeActiveTrack &&
                    restoredSession &&
                    restoredSession.track.duration > 0
                    ? (restoredSession.positionSec /
                      restoredSession.track.duration) *
                    100
                    : undefined
                }
                isFavorite={isCurrentFavorite}
                repeatMode={repeatMode}
                isShuffleActive={isShuffleActive}
                volume={volume}
                onExpand={stableExpandMiniPlayer}
                onDragMove={handleMiniDragMove}
                onDragRelease={handleMiniDragRelease}
                onDragCancel={handleMiniDragCancel}
                onTogglePlay={stableTogglePlay}
                onSkipNext={stableSkipNext}
                onSkipPrevious={stableSkipPrevious}
                onToggleFavorite={stableToggleFavorite}
                onToggleRepeat={stableToggleRepeat}
                onToggleShuffle={stableToggleShuffle}
                onToggleMute={stableToggleMute}
                onSeek={stableSeekTo}
              />
            </Animated.View>
          )}

          {/* Barra de Navegação Inferior Mobile (< 768px) */}
          {!isDesktop && (
            <Animated.View
              onLayout={(e) => {
                const h = Math.round(e.nativeEvent.layout.height);
                if (h > 20) {
                  setMeasuredNavHeight((prev) => (Math.abs(prev - h) > 1 ? h : prev));
                }
              }}
              style={{
                zIndex: 1,
                opacity: navBarOpacity,
                transform: [{ translateY: navBarTranslateY }],
              }}
            >
              <NavigationTabBar
                activeTab={pendingTab ?? activeTab}
                onTabChange={handleTabChange}
                playlistCount={playlists.length}
                downloadCount={downloadedTracks.length + visiblePlayableLocalCount}
              />
            </Animated.View>
          )}
        </Animated.View>

        {/* Modal de Now Playing (Tela Cheia Expandida / Mini Player Persistente dentro do shell para acompanhar o recuo 3D) */}
        {(isPersistentPlayerEnv || isNowPlayingVisible || isMiniDragging) && activeTrack && (
          <NowPlayingModal
            visible={isNowPlayingVisible || isMiniDragging}
            persistentMode={isPersistentPlayerEnv}
            isMiniDragging={isMiniDragging}
            isModalActive={isNowPlayingVisible}
            onClose={stableCloseNowPlaying}
            onModalWindowShow={stableModalWindowShow}
            morphTranslateY={modalTranslateY}
            collapseDistance={collapseDistance}
            navBarHeight={effectiveBottomBarHeight}
            bottomInset={androidNavBarInset}
            collapsedToastLiftY={!isDesktop ? toastLiftY : undefined}
            morphAnimRef={activeMorphAnimRef}
            morphEpoch={morphEpoch}
            track={activeTrack}
            trackArtists={activeTrack?.id ? trackArtistsMapRef.current.get(activeTrack.id) : undefined}
            isPlaying={effectiveIsPlaying}
            isBuffering={showPlayerSpinner}
            onTogglePlay={stableTogglePlay}
            onSkipNext={stableSkipNext}
            onSkipPrevious={stableSkipPrevious}
            onSeekRelative={stableSeekRelative}
            fallbackPosition={
              !nativeActiveTrack && restoredSession
                ? restoredSession.positionSec
                : undefined
            }
            onSeek={stableSeekTo}
            isFavorite={isCurrentFavorite}
            onToggleFavorite={stableToggleFavorite}
            onAddToPlaylist={stableModalAddToPlaylist}
            onPlayNext={stableModalPlayNext}
            onAddToQueue={stableModalAddToQueue}
            repeatMode={repeatMode}
            onToggleRepeat={stableToggleRepeat}
            isShuffleActive={isShuffleActive}
            onToggleShuffle={stableToggleShuffle}
            previousTrack={activeQueueIndex > 0 ? playerQueue[activeQueueIndex - 1] : null}
            queue={upcomingQueue}
            downloadedTrackIds={downloadedIds}
            onSelectQueueTrack={stableModalSelectQueueTrack}
            onRemoveQueueTrack={stableModalRemoveQueueTrack}
            onMoveQueueTrack={stableModalMoveQueueTrack}
            isDownloaded={activeTrack ? downloadedIds.has(activeTrack.id) : false}
            isDownloading={activeTrack ? downloadingId === activeTrack.id : false}
            isQueued={activeTrack ? queuedDownloadIds.has(activeTrack.id) : false}
            downloadProgress={
              activeTrack && downloadingId === activeTrack.id ? downloadProgress : 0
            }
            onDownload={stableModalDownload}
            onStartTrackRadio={stableModalStartTrackRadio}
            onStartArtistRadio={stableModalStartArtistRadio}
            onOpenArtistProfile={stableModalOpenArtistProfile}
            isLoadingRadio={isLoadingRadio}
            onPlayRelatedTrack={stableModalPlayRelatedTrack}
            onAddRelatedToQueue={stableModalAddRelatedToQueue}
            toastMessage={effectiveToastMessage}
            toastVariant={effectiveToastVariant}
            onDismissToast={handleDismissToast}
          />
        )}
        </Animated.View>

        {/* Menu Lateral pela Direita */}
        <SideDrawerMenu
          visible={isDrawerVisible}
          progress={drawerProgress}
          bottomInset={androidNavBarInset}
          onClose={() => setIsDrawerVisible(false)}
          installedVersion={installedAppVersion}
          availableUpdate={availableUpdate}
          updateDownloadState={updateDownloadState}
          downloadQueueCount={downloadQueueBadgeCount}
          isDevMode={isDevMode}
          onOpenDownloadQueue={() => setIsDownloadQueueVisible(true)}
          onOpenStats={() => showToast('Em breve no Sonary', 'info')}
          onOpenUpdates={() => void handleCheckUpdates(true)}
          onOpenBackup={() => setIsBackupModalVisible(true)}
          onOpenMediaProvider={() => setIsExtensionModalVisible(true)}
          mediaProviderStatus={extensionRuntimeStatus}
          onOpenSettings={() => setIsSettingsModalVisible(true)}
          onOpenOnboarding={() => setOnboardingMode('replay')}
          onOpenDevMenu={isDevMode ? () => setIsDevMenuVisible(true) : undefined}
          onOpenSupport={() => handleTabChange('support')}
          onShowToast={showToast}
        />

        {/* Modal de Edição de Música Local do Dispositivo */}
        <EditLocalTrackModal
          visible={Boolean(editingLocalTrack)}
          track={editingLocalTrack}
          onClose={() => setEditingLocalTrack(null)}
          onSave={handleSaveLocalTrackEdit}
        />

        {/* Host Invisível da Extensão de MediaProvider em WebView Isolada */}
        <MediaProviderWebViewHost />

        {/* Modal de Instalação e Gerenciamento do Provedor de Mídia */}
        <MediaProviderExtensionModal
          visible={isExtensionModalVisible}
          onClose={() => setIsExtensionModalVisible(false)}
          onInstalled={() => handleTabChange('search')}
          onShowToast={showToast}
        />

        {/* Modal de Backup e Restauração JSON */}
        <BackupModal
          visible={isBackupModalVisible}
          onClose={() => setIsBackupModalVisible(false)}
          onBackupExported={(fileName) => {
            showToast(`Backup ${fileName} salvo`, 'success');
          }}
          onBackupRestored={(result) => {
            void (async () => {
              await loadPlaylists();
              await loadOfflineTracks();
              const refreshedSearch = await getSearchHistory().catch(() => []);
              setRecentSearchQueries(refreshedSearch);
              const favDetail = await getPlaylistById(FAVORITES_PLAYLIST_ID).catch(() => null);
              const nextFavIds = new Set<string>(
                favDetail ? favDetail.tracks.map((t) => t.trackId) : []
              );
              setFavoriteTrackIds(nextFavIds);
              if (activeTrack?.id) {
                setIsCurrentFavorite(nextFavIds.has(activeTrack.id));
              }
              await loadDiscoveryHome();
            })();
            const extraParts: string[] = [];
            if (result.mediaProviderStatus === 'restored') {
              extraParts.push('fonte ativada');
            }
            if (result.enqueuedOfflineCount > 0) {
              extraParts.push(`${result.enqueuedOfflineCount} offline na fila`);
            }
            const extra = extraParts.length > 0 ? ` • ${extraParts.join(' • ')}` : '';
            if (result.mediaProviderStatus === 'failed') {
              showToast(
                'Backup restaurado, mas não foi possível ativar a fonte automaticamente',
                'warning'
              );
            } else {
              showToast(`Backup restaurado com sucesso${extra}`, 'success');
            }
          }}
        />

        {/* Modal de Importação de Playlist Individual JSON */}
        <PlaylistImportModal
          visible={Boolean(pickedPlaylistImport)}
          pickedPlaylist={pickedPlaylistImport}
          existingPlaylistNames={playlists.map((p) => p.name)}
          onClose={() => setPickedPlaylistImport(null)}
          onImported={(result: ImportPlaylistResult) => {
            setPickedPlaylistImport(null);
            void loadPlaylists();
            const count = result.playlist.trackCount;
            const trackSuffix = `${count} ${count === 1 ? 'música' : 'músicas'}`;
            const offlineSuffix =
              result.enqueuedOfflineCount > 0
                ? ` • ${result.enqueuedOfflineCount} na fila offline`
                : '';
            showToast(
              `Playlist "${result.playlist.name}" importada (${trackSuffix})${offlineSuffix}`,
              'success'
            );
          }}
        />

        {/* Modal de Importação Agnóstica de Playlists Externas */}
        <ExternalImportModal
          visible={isExternalImportVisible}
          sources={externalImportSources}
          importAuthHosts={extensionImportAuthHosts}
          hasMediaProvider={hasMediaProvider}
          isOffline={isNetworkOffline}
          onClose={() => setIsExternalImportVisible(false)}
          onPlaylistsUpdated={() => refreshExternalImportPlaylistsRef.current()}
          onShowToast={showToast}
        />

        {/* Modal de Fila de Downloads */}
        <DownloadQueueModal
          visible={isDownloadQueueVisible}
          queue={downloadQueue}
          onClose={() => setIsDownloadQueueVisible(false)}
          onCancelItem={(trackId) => {
            void cancelDownload(trackId);
          }}
          onRetryItem={(trackId) => {
            retryDownload(trackId);
          }}
          onRetryAllFailed={() => {
            retryAllFailedDownloads();
          }}
          onCancelAll={() => {
            void cancelAllDownloads();
          }}
          onClearFinished={() => {
            clearFinishedDownloads();
          }}
        />

        {/* Modal de Configurações (feature flag Modo Desenvolvedor) */}
        <SettingsModal
          visible={isSettingsModalVisible}
          onClose={() => setIsSettingsModalVisible(false)}
          onOpenDevMenu={() => setIsDevMenuVisible(true)}
          onShowToast={showToast}
        />

        {/* Modal de Atualização In-App via GitHub Releases */}
        <UpdateModal
          visible={isUpdateModalVisible}
          release={availableUpdate}
          installedVersion={installedAppVersion}
          isChecking={isCheckingUpdates}
          checkError={updateCheckError}
          autoInstallOnOpen={autoInstallUpdateOnOpen}
          onCheckNow={() => void handleCheckUpdates(true)}
          onClose={() => {
            setIsUpdateModalVisible(false);
            setAutoInstallUpdateOnOpen(false);
            setUpdateCheckError(null);
          }}
        />

        {/* Modal de Adicionar à Playlist */}
        {isAddToPlaylistVisible && (
          <AddToPlaylistModal
            visible={isAddToPlaylistVisible}
            track={trackToAddToPlaylist}
            onClose={() => setIsAddToPlaylistVisible(false)}
            onPlaylistCreated={() => loadPlaylists()}
            onTrackAdded={() => loadPlaylists()}
          />
        )}

        {/* Menu de Desenvolvimento (exibido quando Modo Desenvolvedor estiver ativo) */}
        {isDevMode && isDevMenuVisible && (
          <DevMenuModal
            visible={isDevMenuVisible}
            onClose={() => setIsDevMenuVisible(false)}
            onShowToast={showToast}
            onNavigateToSupport={openSupportFromNotification}
          />
        )}

        {/* Onboarding interativo (primeira instalação ou pelo menu "Personalizar experiência") */}
        {onboardingMode && (
          <OnboardingFlow
            mode={onboardingMode}
            bottomInset={androidNavBarInset}
            initialTaste={onboardingTaste}
            sourceStatus={extensionRuntimeStatus}
            isOffline={isNetworkOffline}
            importSources={externalImportSources}
            supportsImport={extensionImportAuthHosts.length > 0}
            importJob={externalImportJob}
            onOpenSource={() => setIsExtensionModalVisible(true)}
            onOpenImport={() => void handleOnboardingOpenImport()}
            onEnableLocalMedia={
              Platform.OS === 'android' ? handleOnboardingEnableLocalMedia : undefined
            }
            onFinish={handleOnboardingFinish}
            onClose={handleOnboardingClose}
          />
        )}

        {/* Faixa inferior de feedback (sobe empurrando menu inferior + mini player) */}
        <ToastBanner
          message={isMainToastVisible ? effectiveToastMessage : null}
          variant={effectiveToastVariant}
          onHeightChange={setToastHeight}
          onDismiss={handleDismissToast}
          bottomOffset={androidNavBarInset}
        />
      </SafeAreaView>
    </GestureHandlerRootView>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  container: {
    flex: 1,
    backgroundColor: '#030303',
  },
  appShell: {
    flex: 1,
    zIndex: 1,
    backgroundColor: '#030303',
  },
  shellContainer: {
    flex: 1,
    flexDirection: 'row',
  },
  mainContent: {
    flex: 1,
    position: 'relative',
  },
  artistProfileOverlay: {
    ...StyleSheet.absoluteFillObject,
    zIndex: 15,
    backgroundColor: '#030303',
  },
  bottomDock: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    zIndex: 100,
  },
  header: {
    paddingHorizontal: 16,
    paddingTop: 12,
    paddingBottom: 8,
    backgroundColor: '#030303',
  },
  brandRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  brandLogoBadge: {
    width: 28,
    height: 28,
    borderRadius: 14,
    backgroundColor: '#FF0000',
    alignItems: 'center',
    justifyContent: 'center',
  },
  brandTitle: {
    fontSize: 22,
    fontWeight: '800',
    color: '#FFFFFF',
    letterSpacing: -0.2,
  },
  brandTitleAccent: {
    color: '#FF0000',
  },
  brandSubtitle: {
    fontSize: 12,
    color: '#AAAAAA',
    marginTop: 2,
  },
  categoryChipsWrapper: {
    paddingVertical: 6,
    backgroundColor: '#030303',
  },
  categoryChipsContent: {
    paddingHorizontal: 16,
    gap: 8,
  },
  categoryChip: {
    backgroundColor: 'rgba(255, 255, 255, 0.1)',
    borderRadius: 8,
    paddingVertical: 6,
    paddingHorizontal: 14,
    borderWidth: 1,
    borderColor: 'transparent',
  },
  categoryChipActive: {
    backgroundColor: '#FFFFFF',
    borderColor: '#FFFFFF',
  },
  categoryChipText: {
    color: '#FFFFFF',
    fontSize: 13,
    fontWeight: '500',
  },
  categoryChipTextActive: {
    color: '#030303',
    fontWeight: '700',
  },
  tabBar: {
    flexDirection: 'row',
    paddingHorizontal: 16,
    marginVertical: 6,
    gap: 8,
  },
  tabButton: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    paddingVertical: 10,
    backgroundColor: '#141414',
    borderRadius: 8,
    borderWidth: 1,
    borderColor: 'transparent',
  },
  tabButtonActive: {
    backgroundColor: '#282828',
    borderColor: 'rgba(255, 255, 255, 0.15)',
  },
  tabButtonText: {
    color: '#AAAAAA',
    fontSize: 13,
    fontWeight: '600',
  },
  tabButtonTextActive: {
    color: '#FFFFFF',
    fontWeight: '700',
  },
  tabContent: {
    flex: 1,
    backgroundColor: 'transparent',
  },
  searchContainer: {
    flexDirection: 'row',
    paddingHorizontal: 16,
    marginBottom: 8,
    gap: 8,
  },
  searchBar: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#212121',
    borderRadius: 8,
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.1)',
    paddingHorizontal: 12,
    height: 46,
    gap: 8,
  },
  searchInput: {
    flex: 1,
    color: '#FFFFFF',
    fontSize: 14,
  },
  searchButton: {
    backgroundColor: '#FFFFFF',
    justifyContent: 'center',
    alignItems: 'center',
    borderRadius: 9999,
    paddingHorizontal: 18,
    height: 46,
  },
  searchButtonText: {
    color: '#000000',
    fontWeight: '700',
    fontSize: 14,
  },
  errorBox: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: 'rgba(255, 78, 69, 0.15)',
    borderWidth: 1,
    borderColor: 'rgba(255, 78, 69, 0.3)',
    marginHorizontal: 16,
    marginBottom: 8,
    padding: 10,
    borderRadius: 8,
    gap: 8,
  },
  errorText: {
    flex: 1,
    color: '#FF8A80',
    fontSize: 12,
  },
  listContent: {
    paddingBottom: 156,
  },
  emptyDownloadsContainer: {
    paddingTop: 48,
    paddingHorizontal: 24,
    alignItems: 'center',
  },
  downloadsSearchWrapper: {
    paddingHorizontal: 16,
    paddingVertical: 10,
  },
  emptyTitle: {
    color: '#E0E0E0',
    fontSize: 16,
    fontWeight: '600',
  },
  emptySubtitle: {
    color: '#AAAAAA',
    fontSize: 13,
    textAlign: 'center',
    paddingHorizontal: 32,
  },
  searchResultsHeaderContainer: {
    marginBottom: 4,
  },
  resultsDivider: {
    height: 1,
    backgroundColor: 'rgba(255, 255, 255, 0.08)',
    marginVertical: 12,
    marginHorizontal: 16,
  },
  resultsHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingVertical: 6,
    marginBottom: 4,
  },
  resultsHeaderTitle: {
    fontSize: 18,
    fontWeight: '700',
    color: '#FFFFFF',
    letterSpacing: -0.2,
  },
  resultsBadge: {
    backgroundColor: '#202024',
    paddingHorizontal: 10,
    paddingVertical: 3,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.08)',
  },
  resultsBadgeText: {
    fontSize: 11,
    fontWeight: '600',
    color: '#AAAAAA',
  },
  loadMoreContainer: {
    paddingVertical: 16,
    alignItems: 'center',
    justifyContent: 'center',
  },
  loadMoreButton: {
    backgroundColor: '#1C1C20',
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.14)',
    borderRadius: 22,
    paddingHorizontal: 24,
    paddingVertical: 11,
    minWidth: 170,
    alignItems: 'center',
    justifyContent: 'center',
  },
  loadMoreButtonDisabled: {
    opacity: 0.65,
  },
  loadMoreInner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  loadMoreText: {
    color: '#FFFFFF',
    fontSize: 14,
    fontWeight: '600',
  },
  trackCard: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#0f0f0f',
    borderRadius: 8,
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.04)',
    padding: 8,
    marginBottom: 8,
  },
  trackCardActive: {
    backgroundColor: '#212121',
    borderColor: 'rgba(255, 255, 255, 0.15)',
    borderWidth: 1,
  },
  trackThumbnail: {
    width: 48,
    height: 48,
    borderRadius: 4,
    backgroundColor: '#212121',
  },
  trackInfo: {
    flex: 1,
    marginLeft: 12,
    justifyContent: 'center',
  },
  trackTitle: {
    color: '#FFFFFF',
    fontSize: 14,
    fontWeight: '600',
    marginBottom: 2,
  },
  trackTitleActive: {
    color: '#FFFFFF',
  },
  trackArtist: {
    color: '#AAAAAA',
    fontSize: 12,
  },
  downloadButton: {
    padding: 8,
    marginLeft: 4,
  },
  downloadProgressText: {
    color: '#2BA640',
    fontSize: 11,
    fontWeight: 'bold',
  },
  deleteButton: {
    padding: 8,
    marginLeft: 4,
  },
  miniPlayer: {
    position: 'absolute',
    bottom: 0,
    left: 0,
    right: 0,
    height: 64,
    backgroundColor: '#212121',
    borderTopWidth: 1,
    borderTopColor: 'rgba(255, 255, 255, 0.1)',
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 16,
  },
  miniProgressBarTrack: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    height: 2,
    backgroundColor: '#333333',
  },
  miniProgressBarFill: {
    height: '100%',
    backgroundColor: '#FFFFFF',
  },
  miniThumbnail: {
    width: 44,
    height: 44,
    borderRadius: 4,
    backgroundColor: '#141414',
  },
  miniInfo: {
    flex: 1,
    marginLeft: 12,
    justifyContent: 'center',
  },
  miniTitle: {
    color: '#FFFFFF',
    fontSize: 13,
    fontWeight: '600',
  },
  miniArtist: {
    color: '#AAAAAA',
    fontSize: 11,
  },
  miniControls: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  miniControlButton: {
    padding: 6,
    justifyContent: 'center',
    alignItems: 'center',
  },
  playButton: {
    width: 38,
    height: 38,
    borderRadius: 19,
    backgroundColor: '#FFFFFF',
    alignItems: 'center',
    justifyContent: 'center',
  },
  cardActionGroup: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  cardActionButton: {
    padding: 8,
    marginRight: 2,
  },
  playlistTabHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingTop: 12,
    paddingBottom: 10,
  },
  sectionHeaderTitle: {
    color: '#FFFFFF',
    fontSize: 18,
    fontWeight: '700',
    letterSpacing: -0.3,
  },
  createPlaylistButton: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#FFFFFF',
    paddingVertical: 6,
    paddingHorizontal: 14,
    borderRadius: 9999,
    gap: 4,
  },
  createPlaylistButtonText: {
    color: '#000000',
    fontSize: 13,
    fontWeight: '700',
  },
  quickCreateBox: {
    backgroundColor: '#212121',
    marginHorizontal: 16,
    marginBottom: 12,
    padding: 12,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.1)',
  },
  quickCreateInput: {
    backgroundColor: '#141414',
    color: '#FFFFFF',
    borderRadius: 6,
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.1)',
    paddingHorizontal: 12,
    paddingVertical: 8,
    fontSize: 14,
  },
  quickCreateActions: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    gap: 10,
    marginTop: 8,
  },
  quickCreateCancelBtn: {
    paddingVertical: 6,
    paddingHorizontal: 10,
  },
  quickCreateCancelText: {
    color: '#AAAAAA',
    fontSize: 13,
  },
  quickCreateConfirmBtn: {
    backgroundColor: '#FFFFFF',
    paddingVertical: 6,
    paddingHorizontal: 16,
    borderRadius: 9999,
  },
  quickCreateConfirmBtnDisabled: {
    backgroundColor: '#FFFFFF',
    opacity: 0.4,
  },
  quickCreateConfirmText: {
    color: '#000000',
    fontSize: 13,
    fontWeight: '700',
  },
  favoritesHeroCard: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#FF0000',
    borderRadius: 8,
    padding: 14,
    marginBottom: 12,
  },
  favoritesHeroIconWrapper: {
    width: 52,
    height: 52,
    borderRadius: 8,
    backgroundColor: 'rgba(255,255,255,0.2)',
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: 14,
  },
  favoritesHeroInfo: {
    flex: 1,
  },
  favoritesHeroTitle: {
    color: '#FFFFFF',
    fontSize: 17,
    fontWeight: '800',
  },
  favoritesHeroMeta: {
    color: 'rgba(255,255,255,0.85)',
    fontSize: 13,
    marginTop: 2,
  },
  playlistRowCard: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#0f0f0f',
    borderRadius: 8,
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.04)',
    padding: 10,
    marginBottom: 8,
  },
  playlistRowThumbnail: {
    width: 52,
    height: 52,
    borderRadius: 8,
    overflow: 'hidden',
    marginRight: 12,
  },
  playlistRowImage: {
    width: '100%',
    height: '100%',
  },
  playlistRowPlaceholder: {
    width: '100%',
    height: '100%',
    backgroundColor: '#212121',
    alignItems: 'center',
    justifyContent: 'center',
  },
  playlistRowInfo: {
    flex: 1,
  },
  playlistRowName: {
    color: '#FFFFFF',
    fontSize: 15,
    fontWeight: '600',
  },
  playlistRowMeta: {
    color: '#AAAAAA',
    fontSize: 12,
    marginTop: 3,
  },
  liveSearchEmptyBox: {
    paddingHorizontal: 18,
    paddingVertical: 32,
    alignItems: 'center',
  },
  liveSearchEmptyText: {
    color: '#717171',
    fontSize: 14,
  },
});
