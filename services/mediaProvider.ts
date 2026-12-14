/**
 * Contrato agnóstico de Provedor de Mídia (MediaProvider) e Registry do core Sonary.
 * Desacopla toda a lógica de busca, catálogo e extração de áudio de serviços externos.
 */

import { getAppSetting, setAppSetting } from './database';

export interface TrackArtistCredit {
  name: string;
  id?: string;
}

export interface TrackSummary {
  id: string;
  title: string;
  artist: string;
  artists?: TrackArtistCredit[];
  album?: string;
  duration: number; // em segundos
  formattedDuration: string; // "MM:SS" ou "HH:MM:SS"
  thumbnailUrl: string;
}

export interface ArtistSearchResult {
  id: string;
  name: string;
  subtitle?: string;
  thumbnailUrl: string;
}

export interface SearchPageResult {
  tracks: TrackSummary[];
  artists?: ArtistSearchResult[];
  continuationToken: string | null;
}

export interface SearchPageOptions {
  targetCount?: number;
  continuationToken?: string | null;
  excludeIds?: Iterable<string>;
}

export interface AudioStreamResult {
  videoId: string;
  title: string;
  artist: string;
  rawAuthor?: string;
  isOfficialArtTrack?: boolean;
  duration: number;
  thumbnailUrl: string;
  streamUrl: string;
  mimeType: string;
  format: string;
  bitrate: number;
  contentLength?: number;
  userAgent?: string;
  headers?: Record<string, string>;
}

export interface RadioResult {
  seedId: string;
  title: string;
  tracks: TrackSummary[];
  continuationToken?: string;
}

export interface RelatedContentPayload {
  videoId: string;
  relatedTracks: TrackSummary[];
  artistRadioPrompt?: {
    title: string;
    subtitle: string;
    thumbnailUrl: string;
  };
}

export interface ArtistAlbumSummary {
  browseId: string;
  title: string;
  year?: string;
  subtitle?: string;
  thumbnailUrl: string;
  type: 'album' | 'single' | 'ep';
}

export interface AlbumDetail {
  browseId: string;
  title: string;
  artist: string;
  year?: string;
  type: 'album' | 'single' | 'ep';
  thumbnailUrl: string;
  trackCount: number;
  totalDuration: number;
  tracks: TrackSummary[];
}

export interface ArtistProfile {
  name: string;
  channelId?: string;
  avatarUrl: string;
  bannerUrl?: string;
  subtitle?: string;
  bio?: string;
  subscriberCountText?: string;
  monthlyListenersText?: string;
  songsBrowseId?: string;
  songsBrowseParams?: string;
  topTracks: TrackSummary[];
  albums: ArtistAlbumSummary[];
  singles: ArtistAlbumSummary[];
  relatedArtists?: ArtistSearchResult[];
}

export class MediaProviderUnavailableError extends Error {
  public readonly instanceErrors: Record<string, string>;

  static [Symbol.hasInstance](instance: unknown): boolean {
    if (!instance || typeof instance !== 'object') return false;
    const candidate = instance as { name?: string };
    return (
      Object.prototype.isPrototypeOf.call(MediaProviderUnavailableError.prototype, instance) ||
      candidate.name === 'MediaProviderUnavailableError' ||
      candidate.name === 'AllInstancesFailedError'
    );
  }

  constructor(instanceErrors: Record<string, string>) {
    const errorDetails = Object.entries(instanceErrors)
      .map(([instance, err]) => `  • [${instance}]: ${err}`)
      .join('\n');

    super(
      `Todas as fontes configuradas falharam na requisição.\n` +
        `Falhas registradas por origem:\n${errorDetails}`
    );
    this.name = 'MediaProviderUnavailableError';
    this.instanceErrors = instanceErrors;
    Object.setPrototypeOf(this, MediaProviderUnavailableError.prototype);
  }
}

export class NoMediaProviderInstalledError extends Error {
  static [Symbol.hasInstance](instance: unknown): boolean {
    if (!instance || typeof instance !== 'object') return false;
    const candidate = instance as { name?: string };
    return (
      Object.prototype.isPrototypeOf.call(NoMediaProviderInstalledError.prototype, instance) ||
      candidate.name === 'NoMediaProviderInstalledError'
    );
  }

  constructor(
    message: string = 'Nenhum provedor de mídia instalado. Instale uma extensão no menu "Provedor de mídia" para buscar e reproduzir músicas online.'
  ) {
    super(message);
    this.name = 'NoMediaProviderInstalledError';
    Object.setPrototypeOf(this, NoMediaProviderInstalledError.prototype);
  }
}

export class InvalidMediaResponseError extends Error {
  static [Symbol.hasInstance](instance: unknown): boolean {
    if (!instance || typeof instance !== 'object') return false;
    const candidate = instance as { name?: string };
    return (
      Object.prototype.isPrototypeOf.call(InvalidMediaResponseError.prototype, instance) ||
      candidate.name === 'InvalidMediaResponseError' ||
      candidate.name === 'InvalidApiResponseError'
    );
  }

  constructor(message: string) {
    super(`Schema da resposta do provedor inválido: ${message}`);
    this.name = 'InvalidMediaResponseError';
    Object.setPrototypeOf(this, InvalidMediaResponseError.prototype);
  }
}

// Aliases semânticos de retrocompatibilidade para consumidores/testes existentes
export {
  MediaProviderUnavailableError as AllInstancesFailedError,
  InvalidMediaResponseError as InvalidApiResponseError,
};

export interface ReconciledStreamMetadata {
  title: string;
  artist: string;
  artistChanged: boolean;
  titleChanged: boolean;
}

export interface ExternalImportSource {
  id: string;
  name: string;
  description?: string;
  loginUrl: string;
  readyUrlPrefixes: string[];
  userAgent?: string;
  /** Ícone PNG quadrado em base64 puro (sem prefixo `data:`), exibido nos menus de importação. */
  iconBase64?: string;
}

export interface ExternalPlaylistSummary {
  id: string;
  name: string;
  description?: string | null;
  trackCount: number;
  coverUrl?: string | null;
  isLikedSongs?: boolean;
}

export interface ExternalTrackCandidate {
  title: string;
  artist: string;
  artists?: string[];
  album?: string;
  durationSec?: number;
  isrc?: string;
}

export interface ExternalImportScriptPayload {
  sourceId: string;
  scriptCode: string;
}

export interface MediaProvider {
  readonly id: string;
  extractDirectMediaId(input: string): string | null;
  hasLetterboxArtwork?(uri?: string | null): boolean;
  resolveFallbackArtworkUrl?(mediaId: string): string | null;
  normalizeArtistLabel?(rawArtist?: string | null): string;
  isProviderVersionSuffix?(suffix: string): boolean;
  reconcileStreamMetadata?(
    track: { title?: string | null; artist?: string | null },
    stream: Pick<AudioStreamResult, 'title' | 'artist' | 'rawAuthor' | 'isOfficialArtTrack'>
  ): ReconciledStreamMetadata;
  reconcileStreamMetadataAsync?(
    track: { title?: string | null; artist?: string | null },
    stream: Pick<AudioStreamResult, 'title' | 'artist' | 'rawAuthor' | 'isOfficialArtTrack'>
  ): Promise<ReconciledStreamMetadata>;
  searchTracksPage(query: string, options?: SearchPageOptions): Promise<SearchPageResult>;
  searchTracks(query: string): Promise<TrackSummary[]>;
  searchArtists(query: string, limit?: number): Promise<ArtistSearchResult[]>;
  getAudioStream(mediaId: string): Promise<AudioStreamResult>;
  invalidateStreamCache(mediaId?: string): void;
  warmUp?(): Promise<void>;
  getRelatedTracks(
    mediaId: string,
    trackTitle?: string,
    trackArtist?: string
  ): Promise<TrackSummary[]>;
  getRelatedContent(
    mediaId: string,
    trackTitle?: string,
    trackArtist?: string
  ): Promise<RelatedContentPayload>;
  getTrackRadio(
    mediaId: string,
    continuationToken?: string,
    trackTitle?: string,
    trackArtist?: string
  ): Promise<RadioResult>;
  getArtistRadio(
    artistName: string,
    channelId?: string,
    trackTitle?: string
  ): Promise<RadioResult>;
  getArtistTopTracks(
    browseId: string,
    params?: string,
    fallbackArtist?: string,
    timeoutMs?: number
  ): Promise<TrackSummary[]>;
  getArtistProfile(artistName: string, channelId?: string): Promise<ArtistProfile>;
  getAlbumDetail(
    browseId: string,
    fallbackMeta?: Partial<ArtistAlbumSummary> & { artist?: string }
  ): Promise<AlbumDetail>;
  clearArtistAndAlbumCaches(): void;
  getExternalImportSources?(): Promise<ExternalImportSource[]>;
  getExternalImportScript?(sourceId: string): Promise<ExternalImportScriptPayload | null>;
}

export interface MediaProviderHooks {
  getSearchTracks?: () => ((query: string) => Promise<TrackSummary[]>) | undefined;
  getSearchArtists?: () => ((query: string, limit?: number) => Promise<ArtistSearchResult[]>) | undefined;
  getAudioStream?: () => ((mediaId: string) => Promise<AudioStreamResult>) | undefined;
  getRelatedTracks?: () => (
    (mediaId: string, trackTitle?: string, trackArtist?: string) => Promise<TrackSummary[]>
  ) | undefined;
}

let activeProvider: MediaProvider | null = null;
let lazyBootstrap: (() => void) | null = null;
let registeredHooks: MediaProviderHooks | null = null;
let mediaProviderBooting = false;
const providerStateListeners = new Set<(hasProvider: boolean, providerId: string | null) => void>();

function notifyProviderStateListeners(): void {
  const hasProvider = activeProvider !== null;
  const providerId = activeProvider?.id ?? null;
  for (const listener of Array.from(providerStateListeners)) {
    try {
      listener(hasProvider, providerId);
    } catch {
      // Isola falhas de assinantes individuais
    }
  }
}

export function subscribeMediaProviderState(
  listener: (hasProvider: boolean, providerId: string | null) => void
): () => void {
  providerStateListeners.add(listener);
  return () => {
    providerStateListeners.delete(listener);
  };
}

export function setMediaProviderHooks(hooks: MediaProviderHooks | null): void {
  registeredHooks = hooks;
}

export function getMediaProviderHooks(): MediaProviderHooks | undefined {
  return registeredHooks || undefined;
}

export function setMediaProviderBootstrap(bootstrap: (() => void) | null): void {
  lazyBootstrap = bootstrap;
}

export function registerMediaProvider(provider: MediaProvider): void {
  activeProvider = provider;
  mediaProviderBooting = false;
  notifyProviderStateListeners();
}

export function resetMediaProvider(): void {
  activeProvider = null;
  notifyProviderStateListeners();
}

export function setMediaProviderBooting(booting: boolean): void {
  const next = Boolean(booting);
  if (mediaProviderBooting === next) return;
  mediaProviderBooting = next;
  notifyProviderStateListeners();
}

export function isMediaProviderBooting(): boolean {
  return mediaProviderBooting;
}

export function hasRegisteredMediaProvider(): boolean {
  return activeProvider !== null;
}

/**
 * Retorna true se existe um MediaProvider pronto para uso (já registrado ou via bootstrap de testes).
 * No app real (`providerBootstrap.ts` define bootstrap=null), equivale exatamente a `activeProvider !== null`.
 */
export function isMediaProviderAvailable(): boolean {
  return ensureProviderBootstrapped() !== null;
}

export function getMediaProvider(): MediaProvider {
  if (!activeProvider && lazyBootstrap) {
    lazyBootstrap();
  }
  if (!activeProvider) {
    throw new NoMediaProviderInstalledError();
  }
  return activeProvider;
}

function ensureProviderBootstrapped(): MediaProvider | null {
  if (!activeProvider && lazyBootstrap) {
    try {
      lazyBootstrap();
    } catch {
      return null;
    }
  }
  return activeProvider;
}

export function extractDirectMediaIdSafe(input: string): string | null {
  if (!input) return null;
  return ensureProviderBootstrapped()?.extractDirectMediaId?.(input) ?? null;
}

export async function getExternalImportSources(): Promise<ExternalImportSource[]> {
  const provider = ensureProviderBootstrapped();
  if (!provider?.getExternalImportSources) {
    return [];
  }
  try {
    const sources = await provider.getExternalImportSources();
    return Array.isArray(sources) ? sources : [];
  } catch {
    return [];
  }
}

export async function getExternalImportScript(
  sourceId: string
): Promise<ExternalImportScriptPayload | null> {
  if (!sourceId) return null;
  const provider = ensureProviderBootstrapped();
  if (!provider?.getExternalImportScript) {
    return null;
  }
  try {
    const payload = await provider.getExternalImportScript(sourceId);
    if (!payload || typeof payload.scriptCode !== 'string' || !payload.scriptCode.trim()) {
      return null;
    }
    return payload;
  } catch {
    return null;
  }
}

/**
 * Reconcilia metadados assincronamente (usando o provedor isolado em WebView quando disponível)
 * com fallback automático para a reconciliação síncrona.
 */
export async function reconcileStreamMetadataAsync(
  track: { title?: string | null; artist?: string | null },
  stream: Pick<AudioStreamResult, 'title' | 'artist' | 'rawAuthor' | 'isOfficialArtTrack'>
): Promise<ReconciledStreamMetadata> {
  const provider = ensureProviderBootstrapped();
  if (provider?.reconcileStreamMetadataAsync) {
    try {
      return await provider.reconcileStreamMetadataAsync(track, stream);
    } catch {
      // Fallback para reconciliação síncrona segura
    }
  }
  return reconcileStreamMetadata(track, stream);
}

export const ARTWORK_LETTERBOX_CACHE_KEY = 'artwork_letterbox_cache_v1';
const MAX_DETECTED_LETTERBOX_CACHE = 500;
const LETTERBOX_PERSIST_DEBOUNCE_MS = 300;
const detectedLetterboxCache = new Map<string, boolean>();
const LOCAL_DEVICE_ARTWORK_URI_REGEX = /(?:^|\/)(?:local_artwork|local_track_covers)\//i;
let installedExtensionLetterboxSubstrings: string[] = [];
let installedExtensionRangeParamHosts: string[] = [];
let letterboxCacheHydrated = false;
let letterboxCacheHydratePromise: Promise<void> | null = null;
let letterboxPersistTimer: ReturnType<typeof setTimeout> | null = null;
let letterboxCacheGeneration = 0;

/**
 * Registra substrings declaradas em `manifest.syncRules.letterboxThumbSubstrings` da extensão instalada,
 * mantendo detecção síncrona em cold start (antes do boot da WebView) e quando a extensão está pausada.
 */
export function setInstalledExtensionLetterboxSubstrings(
  substrings?: readonly string[] | null
): void {
  if (!Array.isArray(substrings) || substrings.length === 0) {
    installedExtensionLetterboxSubstrings = [];
    return;
  }
  installedExtensionLetterboxSubstrings = substrings
    .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
    .map((s) => s.trim().toLowerCase());
}

/**
 * Registra padrões de host declarados em `manifest.syncRules.rangeParamHosts` da extensão instalada
 * para otimização genérica de parâmetro `range=0-(len-1)` em streams HTTP compatíveis.
 */
export function setInstalledExtensionRangeParamHosts(
  hosts?: readonly string[] | null
): void {
  if (!Array.isArray(hosts) || hosts.length === 0) {
    installedExtensionRangeParamHosts = [];
    return;
  }
  installedExtensionRangeParamHosts = hosts
    .filter((h): h is string => typeof h === 'string' && h.trim().length > 0)
    .map((h) => h.trim().toLowerCase());
}

export function getInstalledExtensionRangeParamHosts(): readonly string[] {
  return installedExtensionRangeParamHosts;
}

function matchesInstalledExtensionLetterbox(uri: string): boolean {
  if (installedExtensionLetterboxSubstrings.length === 0) return false;
  const lower = uri.toLowerCase();
  return installedExtensionLetterboxSubstrings.some((sub) => lower.includes(sub));
}

function schedulePersistLetterboxCache(): void {
  if (letterboxPersistTimer) {
    clearTimeout(letterboxPersistTimer);
  }
  const gen = letterboxCacheGeneration;
  letterboxPersistTimer = setTimeout(() => {
    letterboxPersistTimer = null;
    if (gen !== letterboxCacheGeneration) return;
    void persistArtworkLetterboxCacheNow();
  }, LETTERBOX_PERSIST_DEBOUNCE_MS);
  (letterboxPersistTimer as { unref?: () => void }).unref?.();
}

export async function persistArtworkLetterboxCacheNow(): Promise<void> {
  if (letterboxPersistTimer) {
    clearTimeout(letterboxPersistTimer);
    letterboxPersistTimer = null;
  }
  const payload: Record<string, 1 | 0> = {};
  for (const [uri, isLb] of detectedLetterboxCache.entries()) {
    payload[uri] = isLb ? 1 : 0;
  }
  try {
    await setAppSetting(ARTWORK_LETTERBOX_CACHE_KEY, JSON.stringify(payload));
  } catch {
    // Falha de persistência não bloqueia a UI
  }
}

/**
 * Hidrata do SQLite o mapa de proporções 4:3 já detectadas em sessões anteriores,
 * garantindo frame 0 já recortado em cold start mesmo sem provedor conectado.
 * Aceita `rawValueOverride` vindo do batch inicial de `app_settings` para evitar query duplicada.
 */
export async function hydrateArtworkLetterboxCache(
  rawValueOverride?: string | null
): Promise<void> {
  if (letterboxCacheHydrated) return;
  if (rawValueOverride === undefined && letterboxCacheHydratePromise) {
    return letterboxCacheHydratePromise;
  }
  const gen = letterboxCacheGeneration;
  let pending: Promise<void> | null = null;
  pending = (async () => {
    try {
      const raw =
        rawValueOverride !== undefined
          ? rawValueOverride
          : await getAppSetting(ARTWORK_LETTERBOX_CACHE_KEY);
      if (gen !== letterboxCacheGeneration) return;
      if (raw) {
        const parsed = JSON.parse(raw) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const entries = Object.entries(parsed as Record<string, unknown>);
          for (const [uri, flag] of entries) {
            if (!uri || isLocalDeviceArtworkUri(uri)) continue;
            if (detectedLetterboxCache.has(uri)) continue;
            if (flag === 1 || flag === true) {
              detectedLetterboxCache.set(uri, true);
            } else if (flag === 0 || flag === false) {
              detectedLetterboxCache.set(uri, false);
            }
            if (detectedLetterboxCache.size >= MAX_DETECTED_LETTERBOX_CACHE) break;
          }
        }
      }
      letterboxCacheHydrated = true;
    } catch {
      if (gen === letterboxCacheGeneration) {
        letterboxCacheHydrated = true;
      }
    } finally {
      if (letterboxCacheHydratePromise === pending) {
        letterboxCacheHydratePromise = null;
      }
    }
  })();
  letterboxCacheHydratePromise = pending;
  return pending;
}

/**
 * Detecta proporção 4:3 típica de thumbnails com tarjas horizontais embutidas (letterbox).
 * Agnóstico de provedor: distingue 4:3 (~1.33) de capas 1:1 (1.0) e 16:9 (~1.78).
 */
export function isLetterboxAspectRatio(width?: number, height?: number): boolean {
  if (
    typeof width !== 'number' ||
    typeof height !== 'number' ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0
  ) {
    return false;
  }
  const ratio = width / height;
  return ratio >= 1.2 && ratio <= 1.5;
}

export function isLocalDeviceArtworkUri(uri?: string | null): boolean {
  return Boolean(uri && LOCAL_DEVICE_ARTWORK_URI_REGEX.test(uri));
}

/**
 * Registra em cache LRU (+ persistência SQLite debounced) se a imagem carregada possui
 * proporção 4:3 (letterbox), permitindo crop consistente no frame 0 em cold starts futuros.
 */
export function recordArtworkDimensions(
  uri?: string | null,
  width?: number,
  height?: number
): boolean {
  if (!uri || isLocalDeviceArtworkUri(uri)) return false;
  const detected = isLetterboxAspectRatio(width, height);
  const hadPrevious = detectedLetterboxCache.has(uri);
  const prevValue = detectedLetterboxCache.get(uri);
  detectedLetterboxCache.delete(uri);
  detectedLetterboxCache.set(uri, detected);
  if (detectedLetterboxCache.size > MAX_DETECTED_LETTERBOX_CACHE) {
    const oldestKey = detectedLetterboxCache.keys().next().value;
    if (oldestKey !== undefined) {
      detectedLetterboxCache.delete(oldestKey);
    }
  }
  if (!hadPrevious || prevValue !== detected) {
    schedulePersistLetterboxCache();
  }
  return detected;
}

export function resetDetectedLetterboxCacheForTest(): void {
  letterboxCacheGeneration += 1;
  if (letterboxPersistTimer) {
    clearTimeout(letterboxPersistTimer);
    letterboxPersistTimer = null;
  }
  detectedLetterboxCache.clear();
  installedExtensionLetterboxSubstrings = [];
  installedExtensionRangeParamHosts = [];
  letterboxCacheHydrated = false;
  letterboxCacheHydratePromise = null;
}

/**
 * Indica se já sabemos (sem precisar esperar `onLoad`) se a URI precisa ou não de crop 4:3.
 * Usado para evitar flash de barras pretas em cold start antes do primeiro `onLoad`.
 */
export function isArtworkAspectRatioKnown(uri?: string | null): boolean {
  if (!uri || isLocalDeviceArtworkUri(uri)) return true;
  if (detectedLetterboxCache.has(uri)) return true;
  const isRemote = /^https?:\/\//i.test(uri);
  const provider = ensureProviderBootstrapped();
  if (provider?.hasLetterboxArtwork) {
    if (provider.hasLetterboxArtwork(uri)) return true;
    if (isRemote) return true;
  }
  if (installedExtensionLetterboxSubstrings.length > 0 && isRemote) {
    return true;
  }
  return false;
}

/**
 * Consulta o provedor ativo, as regras declarativas da extensão instalada ou o cache persistido
 * de proporção 4:3 detectada para saber se uma URI de capa precisa de crop anti-tarjas (letterbox).
 */
export function hasLetterboxArtwork(uri?: string | null): boolean {
  if (!uri) return false;
  if (ensureProviderBootstrapped()?.hasLetterboxArtwork?.(uri)) {
    return true;
  }
  if (matchesInstalledExtensionLetterbox(uri)) {
    return true;
  }
  return detectedLetterboxCache.get(uri) === true;
}

/**
 * Resolve uma URL HTTP de capa de fallback a partir do identificador de mídia junto ao provedor ativo.
 */
export function resolveFallbackArtworkUrl(mediaId?: string | null): string {
  if (!mediaId) return '';
  return ensureProviderBootstrapped()?.resolveFallbackArtworkUrl?.(mediaId) || '';
}

/**
 * Normaliza um rótulo de artista removendo sufixos específicos do provedor ativo.
 */
export function normalizeArtistLabel(rawArtist?: string | null): string {
  const trimmed = (rawArtist || '').trim();
  if (!trimmed) return '';
  const provider = ensureProviderBootstrapped();
  if (provider?.normalizeArtistLabel) {
    return provider.normalizeArtistLabel(trimmed);
  }
  return trimmed;
}

const FALLBACK_GENERIC_ARTIST_REGEX =
  /^(?:artista(?:\s+desconhecido)?|unknown(?:\s+artist)?|various artists|v[aá]rios artistas)$/i;

/**
 * Consulta o provedor ativo para identificar sufixos de sessão/versão específicos do provedor.
 */
export function isProviderVersionSuffix(suffix?: string | null): boolean {
  const trimmed = (suffix || '').trim();
  if (!trimmed) return false;
  return Boolean(ensureProviderBootstrapped()?.isProviderVersionSuffix?.(trimmed));
}

/**
 * Reconcilia título e artista da faixa com os metadados retornados pelo stream do provedor ativo.
 */
export function reconcileStreamMetadata(
  track: { title?: string | null; artist?: string | null },
  stream: Pick<AudioStreamResult, 'title' | 'artist' | 'rawAuthor' | 'isOfficialArtTrack'>
): ReconciledStreamMetadata {
  const provider = ensureProviderBootstrapped();
  if (provider?.reconcileStreamMetadata) {
    return provider.reconcileStreamMetadata(track, stream);
  }
  const trackArtist = (track.artist || '').trim();
  const streamArtist = (stream.artist || '').trim();
  const hasValidTrackArtist =
    Boolean(trackArtist) && !FALLBACK_GENERIC_ARTIST_REGEX.test(trackArtist);
  const hasValidStreamArtist =
    Boolean(streamArtist) && !FALLBACK_GENERIC_ARTIST_REGEX.test(streamArtist);
  const artist = hasValidTrackArtist
    ? trackArtist
    : hasValidStreamArtist
      ? streamArtist
      : trackArtist || streamArtist || 'Artista Desconhecido';
  const trackTitle = (track.title || '').trim();
  const streamTitle = (stream.title || '').trim();
  const title = trackTitle || streamTitle || 'Faixa Desconhecida';
  return {
    title,
    artist,
    artistChanged:
      Boolean(artist) &&
      artist !== track.artist &&
      !FALLBACK_GENERIC_ARTIST_REGEX.test(artist),
    titleChanged: Boolean(title && title !== track.title),
  };
}
