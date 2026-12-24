/**
 * Motor de descoberta personalizada para a tela inicial da aba "Buscar".
 *
 * Responsabilidades:
 * - Filtrar e montar "Ouvidas recentemente" (5 faixas, incluindo faixas locais válidas).
 * - Calcular ranking de "Artistas favoritos" (até 8) combinando `playCount`, recência e Músicas Curtidas.
 * - Selecionar sementes diversas e buscar "Para você" (10 faixas) com cache persistente em SQLite (TTL 12h),
 *   degradação silenciosa offline e suporte seguro a faixas locais (`local_*`).
 */

import {
  extractTrackMetadata,
  formatDurationSeconds,
  getArtistRadio,
  getRelatedTracks,
  getTrackRadio,
  isValidMusicTrack,
  normalizeArtistLabel,
  searchArtists,
  searchTracks,
  TrackSummary,
} from './api';
import { isExtensionRateLimitedRecently } from './mediaExtensionManager';
import type { OnboardingTasteProfile } from './onboarding';
import {
  DiscoveryPlaylistTrackSignal,
  getAppSetting,
  HistoryTrackItem,
  isLocalDeviceTrackId,
  LocalDeviceTrack,
  PlaylistTrackItem,
  setAppSetting,
} from './database';

export const DISCOVERY_CACHE_KEY = 'search_discovery_cache_v1';
export const ARTIST_AVATARS_CACHE_KEY = 'search_artist_avatars_v1';

export const DISCOVERY_CACHE_TTL_MS = 4 * 60 * 60 * 1000; // 4 horas
export const ARTIST_AVATAR_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 dias

export const RECENT_TRACKS_LIMIT = 5;
export const TOP_ARTISTS_LIMIT = 8;
export const RECOMMENDATIONS_LIMIT = 10;
export const DEFAULT_RECOMMENDATION_SEEDS = 4;

const FAVORITE_BONUS_SCORE = 1.5;
const ONBOARDING_ARTIST_BASE_SCORE = 1.2;
const ONBOARDING_GENRE_BASE_SCORE = 0.9;
const ONBOARDING_HALF_LIFE_DAYS = 7;
const MAX_ONBOARDING_SEEDS = 3;
const RECENCY_WINDOW_MS = 14 * 24 * 60 * 60 * 1000; // 14 dias
const DAY_MS = 24 * 60 * 60 * 1000;
const SEED_HALF_LIFE_DAYS = 14;
const LIBRARY_HALF_LIFE_DAYS = 30;
const SEED_POOL_LIMIT = 24;
const SEED_MAX_DURATION_SEC = 600;
const RECENT_SHOWN_IDS_LIMIT = 40;
const RECENT_SEED_KEYS_LIMIT = 8;
const MAX_AVATAR_CACHE_ENTRIES = 60;

const GENERIC_ARTIST_REGEX =
  /^(?:artista(?:\s+desconhecido)?|various artists|v[aá]rios artistas|<unknown>|unknown(?:\s+artist)?|desconhecido|null|undefined|none|n\/a|\?+|-+)$/i;

const TRIBUTE_OR_COVER_REGEX = /\b(?:tribute|tributo|cover|karaoke|instrumental)\b/;
const NOISE_TRACK_REGEX =
  /\b(?:tribute|tributo|cover|karaoke|sped\s*up|slowed(?:\s*(?:\+|&|and)\s*reverb)?|nightcore|8d\s*audio|reaction|react|1\s*hour|full\s*album|megamix|nonstop\s*mix)\b/i;
const OFFICIAL_VIDEO_TITLE_REGEX =
  /(?:\(|\[)\s*(?:official\s*(?:music\s*)?video|clipe\s*oficial|v[ií]deo\s*oficial|lyric\s*video)\s*(?:\)|\])/i;
const VERSION_DECORATION_REGEX =
  /\s*[\(\[]\s*(?:radio\s*edit|remaster(?:ed)?(?:\s*\d{4})?|explicit|clean|album\s*version|single\s*version)\s*[\)\]]/gi;
const ARTIST_HANDLE_SUFFIX_REGEX =
  /\s*(?:[\(\[]\s*(?:official(?:\s+(?:channel|music|artist|audio|video))?|oficial|music)\s*[\)\]]|official(?:\s+(?:channel|music|artist|audio|video))?|oficial|music)$/i;

function normalizeArtistForMatch(name: string): string {
  const trimmed = (name || '').trim();
  if (!trimmed) return '';
  const providerCleaned = normalizeArtistLabel(trimmed);
  if (!providerCleaned) return '';
  return providerCleaned
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[.,'"`’\-–—_/\\()[\]&+!?]/g, ' ')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

export function artistCandidateMatchesTarget(
  candidateName: string,
  targetName: string
): boolean {
  const candNorm = normalizeArtistForMatch(candidateName);
  const targetNorm = normalizeArtistForMatch(targetName);
  if (!candNorm || !targetNorm) return false;
  if (TRIBUTE_OR_COVER_REGEX.test(candNorm) && !TRIBUTE_OR_COVER_REGEX.test(targetNorm)) {
    return false;
  }
  if (candNorm === targetNorm) return true;

  const strippedCand =
    normalizeArtistForMatch(candidateName.replace(ARTIST_HANDLE_SUFFIX_REGEX, '').trim()) ||
    candNorm;
  const strippedTarget =
    normalizeArtistForMatch(targetName.replace(ARTIST_HANDLE_SUFFIX_REGEX, '').trim()) ||
    targetNorm;
  if (strippedCand === strippedTarget) return true;

  const candNoArticle = strippedCand.replace(/^the\s+/, '');
  const targetNoArticle = strippedTarget.replace(/^the\s+/, '');
  if (candNoArticle.length >= 3 && candNoArticle === targetNoArticle) return true;

  const candCompact = strippedCand.replace(/\s+/g, '');
  const targetCompact = strippedTarget.replace(/\s+/g, '');
  if (candCompact.length >= 3 && candCompact === targetCompact) return true;

  const [shorter, longer] =
    strippedCand.length <= strippedTarget.length
      ? [strippedCand, strippedTarget]
      : [strippedTarget, strippedCand];
  return (
    shorter.includes(' ') &&
    shorter.length >= longer.length * 0.65 &&
    ` ${longer} `.includes(` ${shorter} `)
  );
}

function buildLocalTrackIndex(
  localDeviceTracks?: LocalDeviceTrack[]
): Map<string, LocalDeviceTrack> | null {
  if (!Array.isArray(localDeviceTracks)) return null;
  const map = new Map<string, LocalDeviceTrack>();
  for (const local of localDeviceTracks) {
    if (local?.id) {
      map.set(local.id, local);
    }
  }
  return map;
}

function resolveAvailableTrackMeta(
  trackId: string,
  fallback: { title?: string; artist?: string; thumbnailUrl?: string; duration?: number },
  localById: Map<string, LocalDeviceTrack> | null
): {
  isLocal: boolean;
  title: string;
  artist: string;
  thumbnailUrl: string;
  duration: number;
} | null {
  const isLocal = isLocalDeviceTrackId(trackId);
  let title = fallback.title || 'Música';
  let artist = fallback.artist || 'Artista';
  let thumbnailUrl = fallback.thumbnailUrl || '';
  let duration = Math.max(0, Math.floor(Number(fallback.duration || 0)));

  if (isLocal && localById !== null) {
    const localRecord = localById.get(trackId);
    // Quando o índice local foi fornecido, locais ocultas, corrompidas ou removidas ficam fora
    if (!localRecord || localRecord.isCorrupted || localRecord.isHidden) {
      return null;
    }
    title = localRecord.title || title;
    artist = localRecord.artist || artist;
    thumbnailUrl = localRecord.thumbnailUrl || '';
    duration = localRecord.duration || duration;
  }

  return { isLocal, title, artist, thumbnailUrl, duration };
}

export interface RecentDiscoveryTrack extends TrackSummary {
  isLocalDevice: boolean;
  playedAt: number;
  playCount: number;
}

export interface FavoriteArtistItem {
  key: string;
  name: string;
  channelId?: string;
  avatarUrl: string;
  score: number;
}

export interface RecommendationSeed {
  key: string;
  trackId: string;
  title: string;
  artistName: string;
  channelId?: string;
  isLocalDevice: boolean;
  score: number;
  isRecent?: boolean;
  isLibrary?: boolean;
  seedSource?: 'history' | 'onboarding_artist' | 'onboarding_genre';
  genreQuery?: string;
}

export interface SelectRecommendationSeedsOptions {
  playlistTracks?: DiscoveryPlaylistTrackSignal[];
  downloadedTrackIds?: Set<string>;
  recentSeedKeys?: string[];
  avatarCache?: Record<string, ArtistAvatarCacheEntry>;
  onboardingTaste?: OnboardingTasteProfile | null;
  random?: () => number;
}

export interface CachedRecommendations {
  tracks: TrackSummary[];
  seedKeys: string[];
  updatedAt: number;
  recentShownIds?: string[];
  recentSeedKeys?: string[];
}

export interface ArtistAvatarCacheEntry {
  avatarUrl: string;
  channelId?: string;
  updatedAt: number;
}

export function isGenericArtistName(raw?: string | null): boolean {
  if (!raw || typeof raw !== 'string') return true;
  const trimmed = raw.trim();
  if (!trimmed) return true;
  return GENERIC_ARTIST_REGEX.test(trimmed);
}

export function normalizeArtistKey(name: string): string {
  return name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

function computeRecencyBoost(timestampMs: number, nowMs: number): number {
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) return 1;
  const ageMs = Math.max(0, nowMs - timestampMs);
  if (ageMs >= RECENCY_WINDOW_MS) return 1;
  return 1 + 0.35 * (1 - ageMs / RECENCY_WINDOW_MS);
}

function computeHalfLifeDecay(
  timestampMs: number,
  nowMs: number,
  halfLifeDays: number = SEED_HALF_LIFE_DAYS
): number {
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) return 0.2;
  const ageDays = Math.max(0, (nowMs - timestampMs) / DAY_MS);
  return 0.15 + 0.85 * Math.pow(0.5, ageDays / halfLifeDays);
}

function isNoiseTrackLabel(title?: string, artist?: string): boolean {
  return NOISE_TRACK_REGEX.test(title || '') || NOISE_TRACK_REGEX.test(artist || '');
}

function buildCanonicalTrackKey(title?: string, artist?: string): string {
  const meta = extractTrackMetadata(title, artist);
  const cleanTitle = (meta.cleanTitle || title || '')
    .replace(VERSION_DECORATION_REGEX, '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/gi, ' ')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
  const cleanArtist = normalizeArtistKey(meta.primaryArtist || artist || '');
  if (!cleanTitle || !cleanArtist) return '';
  return `${cleanTitle}|${cleanArtist}`;
}

function pickWeightedRandom<T>(
  pool: T[],
  getWeight: (item: T) => number,
  rand: () => number
): T | null {
  if (pool.length === 0) return null;
  let total = 0;
  const weights = pool.map((item) => {
    const w = Math.max(0.01, getWeight(item));
    total += w;
    return w;
  });
  let target = Math.min(0.999999, Math.max(0, rand())) * total;
  for (let i = 0; i < pool.length; i += 1) {
    target -= weights[i];
    if (target <= 0) return pool[i];
  }
  return pool[pool.length - 1];
}

function dedupeCappedStrings(
  primary: Iterable<string>,
  secondary: Iterable<string> = [],
  cap: number = RECENT_SHOWN_IDS_LIMIT
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const source of [primary, secondary]) {
    for (const val of source) {
      if (typeof val !== 'string' || !val || seen.has(val)) continue;
      seen.add(val);
      out.push(val);
      if (out.length >= cap) return out;
    }
  }
  return out;
}

function extractCleanArtistName(rawTitle?: string, rawArtist?: string): string | null {
  const meta = extractTrackMetadata(rawTitle, rawArtist);
  const candidate = (meta.primaryArtist || '').trim();
  if (!isGenericArtistName(candidate)) {
    return candidate;
  }
  const fallback = (rawArtist || '').trim();
  if (!isGenericArtistName(fallback)) {
    return fallback;
  }
  return null;
}

/**
 * Monta a lista curta de "Ouvidas recentemente" (até 5 faixas),
 * sincronizando metadados editados de faixas locais e filtrando locais corrompidas/ocultas.
 */
export function buildRecentTracks(
  history: HistoryTrackItem[],
  localDeviceTracks?: LocalDeviceTrack[],
  limit: number = RECENT_TRACKS_LIMIT
): RecentDiscoveryTrack[] {
  if (!Array.isArray(history) || history.length === 0) return [];

  const localById = buildLocalTrackIndex(localDeviceTracks);
  const seen = new Set<string>();
  const result: RecentDiscoveryTrack[] = [];

  for (const item of history) {
    if (!item?.trackId || seen.has(item.trackId)) continue;
    const resolved = resolveAvailableTrackMeta(item.trackId, item, localById);
    if (!resolved) continue;

    seen.add(item.trackId);
    result.push({
      id: item.trackId,
      title: resolved.title,
      artist: resolved.artist,
      duration: resolved.duration,
      formattedDuration: formatDurationSeconds(resolved.duration),
      thumbnailUrl: resolved.thumbnailUrl,
      isLocalDevice: resolved.isLocal,
      playedAt: item.playedAt,
      playCount: Math.max(1, Number(item.playCount || 1)),
    });

    if (result.length >= limit) break;
  }

  return result;
}

/**
 * Calcula o ranking de "Artistas favoritos" combinando histórico de reprodução (`playCount` + recência)
 * e Músicas Curtidas como desempate natural desde o Dia 1.
 * Inclui faixas locais com nome de artista real e ignora placeholders como "Artista desconhecido".
 */
export function computeFavoriteArtists(
  history: HistoryTrackItem[],
  favoriteTracks: PlaylistTrackItem[] = [],
  avatarCache: Record<string, ArtistAvatarCacheEntry> = {},
  nowMs: number = Date.now(),
  limit: number = TOP_ARTISTS_LIMIT,
  localDeviceTracks?: LocalDeviceTrack[],
  onboardingTaste?: OnboardingTasteProfile | null
): FavoriteArtistItem[] {
  const localById = buildLocalTrackIndex(localDeviceTracks);
  const favoriteIdSet = new Set<string>(
    (favoriteTracks || []).map((t) => t.trackId || t.id).filter(Boolean)
  );
  const seenHistoryIds = new Set<string>();

  const buckets = new Map<
    string,
    {
      key: string;
      name: string;
      nameBestScore: number;
      score: number;
      lastPlayedAt: number;
      channelId?: string;
      fallbackArtwork: string;
      fallbackArtworkScore: number;
    }
  >();

  const addSignal = (params: {
    title?: string;
    artist?: string;
    thumbnailUrl?: string;
    channelId?: string;
    scoreDelta: number;
    playedAt: number;
  }) => {
    const cleanArtist = extractCleanArtistName(params.title, params.artist);
    if (!cleanArtist) return;

    const key = normalizeArtistKey(cleanArtist);
    if (!key) return;

    const existing = buckets.get(key);
    const thumb = (params.thumbnailUrl || '').trim();
    if (!existing) {
      buckets.set(key, {
        key,
        name: cleanArtist,
        nameBestScore: params.scoreDelta,
        score: params.scoreDelta,
        lastPlayedAt: params.playedAt,
        channelId: params.channelId,
        fallbackArtwork: thumb,
        fallbackArtworkScore: thumb ? params.scoreDelta : -1,
      });
      return;
    }

    existing.score += params.scoreDelta;
    if (params.playedAt > existing.lastPlayedAt) {
      existing.lastPlayedAt = params.playedAt;
    }
    if (params.scoreDelta > existing.nameBestScore) {
      existing.name = cleanArtist;
      existing.nameBestScore = params.scoreDelta;
    }
    if (params.channelId && !existing.channelId) {
      existing.channelId = params.channelId;
    }
    if (thumb && params.scoreDelta > existing.fallbackArtworkScore) {
      existing.fallbackArtwork = thumb;
      existing.fallbackArtworkScore = params.scoreDelta;
    }
  };

  for (const h of history || []) {
    if (!h?.trackId) continue;
    const resolved = resolveAvailableTrackMeta(h.trackId, h, localById);
    if (!resolved) continue;
    seenHistoryIds.add(h.trackId);
    const playCount = Math.max(1, Number(h.playCount || 1));
    const recency = computeRecencyBoost(h.playedAt, nowMs);
    const favBonus = favoriteIdSet.has(h.trackId) ? FAVORITE_BONUS_SCORE : 0;
    addSignal({
      title: resolved.title,
      artist: resolved.artist,
      thumbnailUrl: resolved.thumbnailUrl,
      scoreDelta: playCount * recency + favBonus,
      playedAt: h.playedAt,
    });
  }

  // Curtidas que ainda não entraram no histórico também ajudam no ranking inicial
  for (const fav of favoriteTracks || []) {
    const id = fav.trackId || fav.id;
    if (!id || seenHistoryIds.has(id)) continue;
    const resolved = resolveAvailableTrackMeta(id, fav, localById);
    if (!resolved) continue;
    addSignal({
      title: resolved.title,
      artist: resolved.artist,
      thumbnailUrl: resolved.thumbnailUrl,
      scoreDelta: FAVORITE_BONUS_SCORE,
      playedAt: fav.addedAt || 0,
    });
  }

  // Artistas escolhidos no onboarding preenchem o Dia 1 e cedem espaço naturalmente ao histórico real
  if (onboardingTaste?.artists?.length) {
    const onboardingWeight =
      ONBOARDING_ARTIST_BASE_SCORE *
      computeHalfLifeDecay(onboardingTaste.updatedAt, nowMs, ONBOARDING_HALF_LIFE_DAYS);
    for (const pick of onboardingTaste.artists) {
      if (!pick?.name || isGenericArtistName(pick.name)) continue;
      const key = normalizeArtistKey(pick.key || pick.name);
      if (!key) continue;
      if (buckets.has(key)) {
        const existing = buckets.get(key)!;
        if (pick.channelId && !existing.channelId) existing.channelId = pick.channelId;
        if (pick.avatarUrl && !existing.fallbackArtwork) existing.fallbackArtwork = pick.avatarUrl;
        continue;
      }
      buckets.set(key, {
        key,
        name: pick.name.trim(),
        nameBestScore: onboardingWeight,
        score: onboardingWeight,
        lastPlayedAt: onboardingTaste.updatedAt || 0,
        channelId: pick.channelId,
        fallbackArtwork: pick.avatarUrl || '',
        fallbackArtworkScore: pick.avatarUrl ? onboardingWeight : -1,
      });
    }
  }

  return Array.from(buckets.values())
    .sort((a, b) => {
      if (Math.abs(b.score - a.score) > 0.001) return b.score - a.score;
      return b.lastPlayedAt - a.lastPlayedAt;
    })
    .slice(0, limit)
    .map((bucket) => {
      const cached = avatarCache[bucket.key];
      const hasValidCache =
        cached &&
        cached.avatarUrl &&
        nowMs - cached.updatedAt < ARTIST_AVATAR_TTL_MS;
      return {
        key: bucket.key,
        name: bucket.name,
        channelId: (hasValidCache ? cached.channelId : undefined) ?? bucket.channelId,
        avatarUrl: hasValidCache ? cached.avatarUrl : bucket.fallbackArtwork,
        score: bucket.score,
      };
    });
}

/**
 * Converte escolhas de gosto do onboarding em sementes frias (artistas primeiro, depois gêneros),
 * limitadas para proteger contra excesso de requisições / 429.
 */
export function buildOnboardingRecommendationSeeds(
  onboardingTaste: OnboardingTasteProfile | null | undefined,
  nowMs: number = Date.now(),
  maxSeeds: number = MAX_ONBOARDING_SEEDS
): RecommendationSeed[] {
  if (!onboardingTaste || maxSeeds <= 0) return [];
  const cap = Math.min(MAX_ONBOARDING_SEEDS, maxSeeds);
  const decay = computeHalfLifeDecay(onboardingTaste.updatedAt, nowMs, ONBOARDING_HALF_LIFE_DAYS);
  const seeds: RecommendationSeed[] = [];
  const seenKeys = new Set<string>();

  for (const artist of onboardingTaste.artists || []) {
    if (seeds.length >= cap) break;
    const name = (artist?.name || '').trim();
    const artistKey = normalizeArtistKey(artist?.key || name);
    if (!name || !artistKey || isGenericArtistName(name)) continue;
    const key = `onboarding_artist:${artistKey}`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    seeds.push({
      key,
      trackId: key,
      title: name,
      artistName: name,
      channelId: artist.channelId,
      isLocalDevice: false,
      score: ONBOARDING_ARTIST_BASE_SCORE * decay,
      seedSource: 'onboarding_artist',
    });
  }

  for (const rawGenre of onboardingTaste.genres || []) {
    if (seeds.length >= cap) break;
    const genre = (rawGenre || '').trim();
    const slug = normalizeArtistKey(genre);
    if (!genre || !slug) continue;
    const key = `onboarding_genre:${slug}`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    seeds.push({
      key,
      trackId: key,
      title: genre,
      artistName: '',
      isLocalDevice: false,
      score: ONBOARDING_GENRE_BASE_SCORE * decay,
      seedSource: 'onboarding_genre',
      genreQuery: genre,
    });
  }

  return seeds;
}

interface ScoredSeedCandidate extends RecommendationSeed {
  artistKey: string;
  isCleanSeed: boolean;
}

function buildScoredSeedCandidates(
  history: HistoryTrackItem[],
  favoriteTracks: PlaylistTrackItem[] = [],
  nowMs: number = Date.now(),
  localDeviceTracks?: LocalDeviceTrack[],
  options?: SelectRecommendationSeedsOptions
): ScoredSeedCandidate[] {
  const localById = buildLocalTrackIndex(localDeviceTracks);
  const avatarCache = options?.avatarCache || {};
  const downloadedIds = options?.downloadedTrackIds;

  const favoriteById = new Map<string, PlaylistTrackItem>();
  for (const fav of favoriteTracks || []) {
    const id = fav.trackId || fav.id;
    if (id) favoriteById.set(id, fav);
  }

  const playlistById = new Map<string, DiscoveryPlaylistTrackSignal>();
  for (const pl of options?.playlistTracks || []) {
    if (pl?.trackId) playlistById.set(pl.trackId, pl);
  }

  const seenIds = new Set<string>();
  const candidates: ScoredSeedCandidate[] = [];

  const pushCandidate = (params: {
    trackId: string;
    fallback: { title?: string; artist?: string; thumbnailUrl?: string; duration?: number };
    historyItem?: HistoryTrackItem;
    favItem?: PlaylistTrackItem;
    plItem?: DiscoveryPlaylistTrackSignal;
  }) => {
    const { trackId, fallback, historyItem, favItem, plItem } = params;
    if (!trackId || seenIds.has(trackId)) return;
    const resolved = resolveAvailableTrackMeta(trackId, fallback, localById);
    if (!resolved) return;

    const cleanArtist = extractCleanArtistName(resolved.title, resolved.artist);
    if (resolved.isLocal && !cleanArtist) return;

    seenIds.add(trackId);
    const artistName = cleanArtist || resolved.artist || '';
    const artistKey = artistName ? normalizeArtistKey(artistName) : '';
    const isFav = Boolean(favItem);
    const playlistCount = plItem ? Math.max(1, plItem.playlistCount) : 0;
    const isDownloaded = Boolean(downloadedIds?.has(trackId));

    let score = 0;
    if (historyItem) {
      const playCount = Math.max(1, Number(historyItem.playCount || 1));
      // playCount === 1 sem sinal explícito costuma ser pulo rápido ou 1ª audição rasa
      const effectivePlayWeight =
        playCount <= 1 && !isFav && playlistCount === 0 && !isDownloaded
          ? 0.35
          : Math.log2(1 + playCount);
      score += effectivePlayWeight * computeHalfLifeDecay(historyItem.playedAt, nowMs, SEED_HALF_LIFE_DAYS);
    }

    if (favItem) {
      const favDecay = computeHalfLifeDecay(favItem.addedAt || 0, nowMs, LIBRARY_HALF_LIFE_DAYS);
      score += 3.0 * (0.55 + 0.45 * favDecay);
    }

    if (plItem) {
      const plDecay = computeHalfLifeDecay(plItem.latestAddedAt || 0, nowMs, LIBRARY_HALF_LIFE_DAYS);
      const multiPlBonus = Math.min(2, playlistCount - 1) * 0.4;
      score += (1.6 + multiPlBonus) * (0.65 + 0.35 * plDecay);
    }

    if (isDownloaded) {
      score += 1.0;
    }

    const latestInteractionAt = Math.max(
      historyItem?.playedAt || 0,
      favItem?.addedAt || 0,
      plItem?.latestAddedAt || 0
    );
    const isRecent =
      latestInteractionAt > 0 && nowMs - latestInteractionAt <= RECENCY_WINDOW_MS;
    const isLibrary = isFav || playlistCount > 0 || isDownloaded;
    const isCleanSeed =
      Boolean(cleanArtist) &&
      (resolved.duration === 0 || resolved.duration <= SEED_MAX_DURATION_SEC) &&
      !isNoiseTrackLabel(resolved.title, resolved.artist);

    const cachedAvatar = artistKey ? avatarCache[artistKey] : undefined;
    const channelId =
      cachedAvatar && nowMs - cachedAvatar.updatedAt < ARTIST_AVATAR_TTL_MS
        ? cachedAvatar.channelId
        : undefined;

    candidates.push({
      key: resolved.isLocal ? `local_artist:${normalizeArtistKey(cleanArtist!)}` : trackId,
      trackId,
      title: resolved.title,
      artistName,
      channelId,
      isLocalDevice: resolved.isLocal,
      score,
      isRecent,
      isLibrary,
      artistKey,
      isCleanSeed,
    });
  };

  for (const h of history || []) {
    if (!h?.trackId) continue;
    pushCandidate({
      trackId: h.trackId,
      fallback: h,
      historyItem: h,
      favItem: favoriteById.get(h.trackId),
      plItem: playlistById.get(h.trackId),
    });
  }

  for (const fav of favoriteTracks || []) {
    const id = fav.trackId || fav.id;
    if (!id || seenIds.has(id)) continue;
    pushCandidate({
      trackId: id,
      fallback: fav,
      favItem: fav,
      plItem: playlistById.get(id),
    });
  }

  for (const pl of options?.playlistTracks || []) {
    if (!pl?.trackId || seenIds.has(pl.trackId)) continue;
    pushCandidate({
      trackId: pl.trackId,
      fallback: pl,
      plItem: pl,
    });
  }

  candidates.sort((a, b) => b.score - a.score);
  return candidates;
}

/**
 * Retorna as chaves determinísticas das principais âncoras de gosto (para validar cache TTL
 * sem causar invalidação espúria pelo sorteio ponderado de sementes).
 */
export function getAnchorRecommendationSeedKeys(
  history: HistoryTrackItem[],
  favoriteTracks: PlaylistTrackItem[] = [],
  nowMs: number = Date.now(),
  maxAnchors: number = 3,
  localDeviceTracks?: LocalDeviceTrack[],
  options?: SelectRecommendationSeedsOptions
): string[] {
  const candidates = buildScoredSeedCandidates(
    history,
    favoriteTracks,
    nowMs,
    localDeviceTracks,
    options
  );
  const clean = candidates.filter((c) => c.isCleanSeed);
  const source = clean.length > 0 ? clean : candidates;
  const keys: string[] = [];
  const usedArtists = new Set<string>();
  for (const cand of source) {
    if (keys.length >= maxAnchors) break;
    if (cand.artistKey && usedArtists.has(cand.artistKey)) continue;
    if (cand.artistKey) usedArtists.add(cand.artistKey);
    keys.push(cand.key);
  }
  if (keys.length < maxAnchors && options?.onboardingTaste) {
    const onboardingSeeds = buildOnboardingRecommendationSeeds(
      options.onboardingTaste,
      nowMs,
      maxAnchors - keys.length
    );
    for (const seed of onboardingSeeds) {
      if (keys.length >= maxAnchors) break;
      const artistKey = seed.artistName ? normalizeArtistKey(seed.artistName) : '';
      if (artistKey && usedArtists.has(artistKey)) continue;
      if (artistKey) usedArtists.add(artistKey);
      keys.push(seed.key);
    }
  }
  return keys;
}

/**
 * Seleciona até `maxSeeds` sementes diversas (artistas distintos) usando decaimento temporal,
 * sinais da biblioteca (curtidas, playlists, downloads) e amostragem ponderada com cooldown
 * para garantir relevância real + variedade entre atualizações.
 */
export function selectRecommendationSeeds(
  history: HistoryTrackItem[],
  favoriteTracks: PlaylistTrackItem[] = [],
  nowMs: number = Date.now(),
  maxSeeds: number = DEFAULT_RECOMMENDATION_SEEDS,
  localDeviceTracks?: LocalDeviceTrack[],
  options?: SelectRecommendationSeedsOptions
): RecommendationSeed[] {
  if (maxSeeds <= 0) return [];
  const candidates = buildScoredSeedCandidates(
    history,
    favoriteTracks,
    nowMs,
    localDeviceTracks,
    options
  );
  if (candidates.length === 0) {
    return buildOnboardingRecommendationSeeds(options?.onboardingTaste, nowMs, maxSeeds);
  }

  const cleanCandidates = candidates.filter((c) => c.isCleanSeed);
  const primaryPoolSource = cleanCandidates.length >= maxSeeds ? cleanCandidates : candidates;

  // Monta pool top-N com 1 faixa representante por artista distinto
  const distinctArtistPool: ScoredSeedCandidate[] = [];
  const seenArtists = new Set<string>();
  for (const cand of primaryPoolSource) {
    if (distinctArtistPool.length >= SEED_POOL_LIMIT) break;
    if (cand.artistKey && seenArtists.has(cand.artistKey)) continue;
    if (cand.artistKey) seenArtists.add(cand.artistKey);
    distinctArtistPool.push(cand);
  }

  const rand = options?.random ?? Math.random;
  const recentSeedSet = new Set<string>(options?.recentSeedKeys || []);
  const getSamplingWeight = (cand: ScoredSeedCandidate): number =>
    Math.max(0.05, cand.score) * (recentSeedSet.has(cand.key) ? 0.15 : 1);

  const selected: ScoredSeedCandidate[] = [];
  const selectedKeys = new Set<string>();

  const pickFrom = (predicate: (cand: ScoredSeedCandidate) => boolean, count: number) => {
    for (let i = 0; i < count && selected.length < maxSeeds; i += 1) {
      const eligible = distinctArtistPool.filter(
        (c) => !selectedKeys.has(c.key) && predicate(c)
      );
      const chosen = pickWeightedRandom(eligible, getSamplingWeight, rand);
      if (!chosen) break;
      selectedKeys.add(chosen.key);
      selected.push(chosen);
    }
  };

  // Faixa 1: Momento atual (até 2 sementes recentes dos últimos 14 dias)
  pickFrom((c) => Boolean(c.isRecent), Math.min(2, maxSeeds));
  // Faixa 2: Perfil / Biblioteca (1 semente de curtidas, playlists ou downloads)
  pickFrom((c) => Boolean(c.isLibrary), 1);
  // Faixa 3: Redescoberta / Variedade (completa a partir do restante do pool)
  pickFrom(() => true, maxSeeds - selected.length);

  // Fallback se o usuário tiver menos de `maxSeeds` artistas distintos
  if (selected.length < maxSeeds) {
    for (const cand of primaryPoolSource) {
      if (selected.length >= maxSeeds) break;
      if (selectedKeys.has(cand.key)) continue;
      selectedKeys.add(cand.key);
      selected.push(cand);
    }
  }

  const resultSeeds: RecommendationSeed[] = selected.map(
    ({ artistKey: _ak, isCleanSeed: _cs, ...seed }) => seed
  );

  // Completa slots faltantes apenas enquanto o usuário ainda tem poucas sementes reais
  if (resultSeeds.length < maxSeeds && options?.onboardingTaste) {
    const usedArtists = new Set(
      resultSeeds
        .map((s) => (s.artistName ? normalizeArtistKey(s.artistName) : ''))
        .filter(Boolean)
    );
    const onboardingSeeds = buildOnboardingRecommendationSeeds(
      options.onboardingTaste,
      nowMs,
      maxSeeds - resultSeeds.length
    );
    for (const seed of onboardingSeeds) {
      if (resultSeeds.length >= maxSeeds) break;
      const artistKey = seed.artistName ? normalizeArtistKey(seed.artistName) : '';
      if (artistKey && usedArtists.has(artistKey)) continue;
      if (artistKey) usedArtists.add(artistKey);
      resultSeeds.push(seed);
    }
  }

  return resultSeeds;
}

/**
 * Infere se o próprio usuário consome majoritariamente faixas estilo cover/slowed/karaoke
 * para não filtrar esse conteúdo caso seja preferência explícita dele.
 */
export function userPrefersNoiseTracks(
  history: HistoryTrackItem[],
  favoriteTracks: PlaylistTrackItem[] = []
): boolean {
  const seen = new Set<string>();
  let noiseCount = 0;
  const scan = (items: Array<{ trackId?: string; id?: string; title?: string; artist?: string }>) => {
    for (const item of items) {
      const id = item.trackId || item.id;
      if (!id || seen.has(id)) continue;
      seen.add(id);
      if (isNoiseTrackLabel(item.title, item.artist)) {
        noiseCount += 1;
      }
    }
  };
  scan((history || []).slice(0, 30));
  scan((favoriteTracks || []).slice(0, 30));
  if (seen.size < 5 || noiseCount < 3) return false;
  return noiseCount / seen.size >= 0.25;
}

export function shouldRefreshRecommendations(
  cached: CachedRecommendations | null,
  currentSeedKeys: string[],
  nowMs: number = Date.now()
): boolean {
  if (!currentSeedKeys || currentSeedKeys.length === 0) return false;
  if (!cached || !Array.isArray(cached.tracks) || cached.tracks.length === 0) {
    return true;
  }
  if (!Number.isFinite(cached.updatedAt) || nowMs - cached.updatedAt >= DISCOVERY_CACHE_TTL_MS) {
    return true;
  }

  const cachedSet = new Set(cached.seedKeys || []);
  let changedSeeds = 0;
  for (const key of currentSeedKeys) {
    if (!cachedSet.has(key)) changedSeeds += 1;
  }

  // Atualiza silenciosamente quando a maior parte das âncoras mudou
  const threshold = currentSeedKeys.length >= 2 ? 2 : 1;
  return changedSeeds >= threshold;
}

export async function getCachedRecommendations(
  rawValueOverride?: string | null
): Promise<CachedRecommendations | null> {
  try {
    const raw =
      rawValueOverride !== undefined ? rawValueOverride : await getAppSetting(DISCOVERY_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<CachedRecommendations>;
    if (!parsed || !Array.isArray(parsed.tracks)) return null;
    const validTracks = parsed.tracks.filter(
      (t): t is TrackSummary =>
        Boolean(t && typeof t.id === 'string' && typeof t.title === 'string')
    );
    return {
      tracks: validTracks.slice(0, RECOMMENDATIONS_LIMIT),
      seedKeys: Array.isArray(parsed.seedKeys)
        ? parsed.seedKeys.filter((k): k is string => typeof k === 'string')
        : [],
      updatedAt: Number(parsed.updatedAt || 0),
      recentShownIds: Array.isArray(parsed.recentShownIds)
        ? parsed.recentShownIds
            .filter((k): k is string => typeof k === 'string')
            .slice(0, RECENT_SHOWN_IDS_LIMIT)
        : [],
      recentSeedKeys: Array.isArray(parsed.recentSeedKeys)
        ? parsed.recentSeedKeys
            .filter((k): k is string => typeof k === 'string')
            .slice(0, RECENT_SEED_KEYS_LIMIT)
        : [],
    };
  } catch {
    return null;
  }
}

export async function saveCachedRecommendations(
  payload: CachedRecommendations
): Promise<void> {
  try {
    await setAppSetting(DISCOVERY_CACHE_KEY, JSON.stringify(payload));
  } catch {
    // Cache persistente é best-effort
  }
}

export async function getCachedArtistAvatars(
  rawValueOverride?: string | null
): Promise<Record<string, ArtistAvatarCacheEntry>> {
  try {
    const raw =
      rawValueOverride !== undefined
        ? rawValueOverride
        : await getAppSetting(ARTIST_AVATARS_CACHE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, ArtistAvatarCacheEntry>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return parsed;
  } catch {
    return {};
  }
}

async function saveCachedArtistAvatars(
  cache: Record<string, ArtistAvatarCacheEntry>
): Promise<void> {
  try {
    const entries = Object.entries(cache)
      .sort((a, b) => (b[1]?.updatedAt || 0) - (a[1]?.updatedAt || 0))
      .slice(0, MAX_AVATAR_CACHE_ENTRIES);
    await setAppSetting(ARTIST_AVATARS_CACHE_KEY, JSON.stringify(Object.fromEntries(entries)));
  } catch {
    // best-effort
  }
}

/**
 * Resolve e cacheia avatares reais de artistas favoritos via `searchArtists` com concorrência limitada.
 * Nunca lança erro em modo offline; preserva o fallback imediato caso falhe.
 */
export async function resolveFavoriteArtistAvatars(
  artists: FavoriteArtistItem[],
  options: { nowMs?: number } = {}
): Promise<FavoriteArtistItem[]> {
  if (!artists || artists.length === 0) return [];
  const nowMs = options.nowMs ?? Date.now();
  const cache = await getCachedArtistAvatars();

  const missing = artists.filter((artist) => {
    const cached = cache[artist.key];
    return !(cached && cached.avatarUrl && nowMs - cached.updatedAt < ARTIST_AVATAR_TTL_MS);
  });

  if (missing.length === 0) {
    return artists.map((artist) => {
      const cached = cache[artist.key];
      return cached?.avatarUrl
        ? { ...artist, avatarUrl: cached.avatarUrl, channelId: cached.channelId ?? artist.channelId }
        : artist;
    });
  }

  let cacheChanged = false;
  let cursor = 0;

  const runWorker = async () => {
    while (cursor < missing.length) {
      const target = missing[cursor++];
      if (!target) continue;
      try {
        const results = await searchArtists(target.name, 3);
        if (!Array.isArray(results) || results.length === 0) continue;
        const targetKey = target.key;
        const exact =
          (target.channelId && results.find((r) => r.id === target.channelId)) ||
          results.find((r) => normalizeArtistKey(r.name) === targetKey) ||
          results.find((r) => artistCandidateMatchesTarget(r.name, target.name));
        if (exact?.thumbnailUrl) {
          cache[target.key] = {
            avatarUrl: exact.thumbnailUrl,
            channelId: exact.id || undefined,
            updatedAt: nowMs,
          };
          cacheChanged = true;
        }
      } catch {
        // Offline ou erro transitório: mantém fallback da capa da faixa
      }
    }
  };

  const workerCount = Math.min(2, missing.length);
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));

  if (cacheChanged) {
    await saveCachedArtistAvatars(cache);
  }

  return artists.map((artist) => {
    const cached = cache[artist.key];
    if (cached && cached.avatarUrl && nowMs - cached.updatedAt < ARTIST_AVATAR_TTL_MS) {
      return {
        ...artist,
        avatarUrl: cached.avatarUrl,
        channelId: cached.channelId ?? artist.channelId,
      };
    }
    return artist;
  });
}

export interface FetchRecommendationsOptions {
  force?: boolean;
  nowMs?: number;
  limit?: number;
  /** Limite opcional (ms) por semente para evitar que 1 semente lenta trave toda a tela. */
  seedTimeoutMs?: number;
  anchorSeedKeys?: string[];
  recentShownIds?: Iterable<string>;
  knownTrackIds?: Iterable<string>;
  knownArtistKeys?: Set<string>;
  allowNoiseTracks?: boolean;
  random?: () => number;
}

async function fetchBatchForSeed(seed: RecommendationSeed): Promise<TrackSummary[]> {
  try {
    if (seed.seedSource === 'onboarding_artist') {
      if (!seed.artistName || isExtensionRateLimitedRecently()) return [];
      const radio = await getArtistRadio(seed.artistName, seed.channelId);
      return radio?.tracks || [];
    }

    if (seed.seedSource === 'onboarding_genre') {
      if (!seed.genreQuery || isExtensionRateLimitedRecently()) return [];
      const results = await searchTracks(seed.genreQuery);
      return Array.isArray(results) ? results : [];
    }

    if (seed.isLocalDevice) {
      if (!seed.artistName) return [];
      const radio = await getArtistRadio(seed.artistName, seed.channelId, seed.title);
      return radio?.tracks || [];
    }

    const collected: TrackSummary[] = [];
    const seen = new Set<string>();
    const appendTracks = (list?: TrackSummary[] | null) => {
      for (const item of list || []) {
        if (!item?.id || seen.has(item.id)) continue;
        seen.add(item.id);
        collected.push(item);
      }
    };

    try {
      const radio = await getTrackRadio(seed.trackId, undefined, seed.title, seed.artistName);
      appendTracks(radio?.tracks);
    } catch {
      // Segue para fallback getRelatedTracks
    }

    if (collected.length < 6) {
      try {
        const related = await getRelatedTracks(seed.trackId, seed.title, seed.artistName);
        appendTracks(related);
      } catch {
        // Preserva o que já veio do getTrackRadio
      }
    }

    return collected;
  } catch {
    return [];
  }
}

interface AggregatedCandidate {
  track: TrackSummary;
  canonicalKey: string;
  artistKey: string;
  seedIndices: Set<number>;
  primarySeedIndex: number;
  bestRank: number;
  isKnownArtist: boolean;
  score: number;
}

/**
 * Busca e curadoria de até 10 faixas recomendadas ("Para você") com re-ranking por co-ocorrência,
 * filtro de covers/ruído, deduplicação por faixa canônica, teto por artista e memória anti-repetição.
 */
export async function fetchPersonalizedRecommendations(
  seeds: RecommendationSeed[],
  excludeTrackIds: Set<string>,
  options: FetchRecommendationsOptions = {}
): Promise<{ tracks: TrackSummary[]; fromCache: boolean }> {
  const nowMs = options.nowMs ?? Date.now();
  const limit = options.limit ?? RECOMMENDATIONS_LIMIT;
  const cached = await getCachedRecommendations();

  if (!seeds || seeds.length === 0) {
    return { tracks: [], fromCache: true };
  }

  const sampledSeedKeys = seeds.map((s) => s.key);
  const anchorKeys =
    options.anchorSeedKeys && options.anchorSeedKeys.length > 0
      ? options.anchorSeedKeys
      : sampledSeedKeys;

  if (!options.force && !shouldRefreshRecommendations(cached, anchorKeys, nowMs)) {
    return { tracks: cached ? cached.tracks.slice(0, limit) : [], fromCache: true };
  }

  const fetchSeed = (seed: RecommendationSeed): Promise<TrackSummary[]> => {
    const req = fetchBatchForSeed(seed);
    const timeoutMs = options.seedTimeoutMs;
    if (!timeoutMs || timeoutMs <= 0) return req;
    return new Promise<TrackSummary[]>((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        resolve([]);
      }, timeoutMs);
      (timer as { unref?: () => void }).unref?.();
      req
        .then((list) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(list);
        })
        .catch(() => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve([]);
        });
    });
  };

  const batches = await Promise.all(seeds.map((seed) => fetchSeed(seed)));
  const rand = options.random ?? Math.random;
  const allowNoise = Boolean(options.allowNoiseTracks);

  const hardBlockedIds = new Set<string>(excludeTrackIds);
  const hardBlockedCanonical = new Set<string>();
  for (const seed of seeds) {
    hardBlockedIds.add(seed.trackId);
    const seedCanon = buildCanonicalTrackKey(seed.title, seed.artistName);
    if (seedCanon) hardBlockedCanonical.add(seedCanon);
  }

  const softRecentShown = new Set<string>([
    ...(cached?.recentShownIds || []),
    ...(options.recentShownIds || []),
  ]);
  const softKnownLibrary = new Set<string>(options.knownTrackIds || []);
  const knownArtistKeys = options.knownArtistKeys;

  const aggregated = new Map<string, AggregatedCandidate>();

  batches.forEach((batch, seedIdx) => {
    for (let pos = 0; pos < batch.length; pos += 1) {
      const track = batch[pos];
      if (!track || !track.id) continue;
      if (!isValidMusicTrack(track)) continue;
      if (!allowNoise && isNoiseTrackLabel(track.title, track.artist)) continue;

      const canonicalKey = buildCanonicalTrackKey(track.title, track.artist) || track.id;
      if (hardBlockedIds.has(track.id) || hardBlockedCanonical.has(canonicalKey)) continue;

      const cleanArtist = extractCleanArtistName(track.title, track.artist) || track.artist || '';
      const artistKey = cleanArtist ? normalizeArtistKey(cleanArtist) : '';
      const existing = aggregated.get(canonicalKey);

      const normalizeDisplayDuration = (
        target: TrackSummary,
        fallbackDuration = 0,
        fallbackFormatted = ''
      ): TrackSummary => {
        const duration = target.duration > 0 ? target.duration : fallbackDuration;
        const formattedDuration =
          target.formattedDuration ||
          fallbackFormatted ||
          (duration > 0 ? formatDurationSeconds(duration) : '');
        return { ...target, duration, formattedDuration };
      };

      if (!existing) {
        aggregated.set(canonicalKey, {
          track: normalizeDisplayDuration(track),
          canonicalKey,
          artistKey,
          seedIndices: new Set<number>([seedIdx]),
          primarySeedIndex: seedIdx,
          bestRank: pos,
          isKnownArtist: Boolean(artistKey && knownArtistKeys?.has(artistKey)),
          score: 0,
        });
      } else {
        existing.seedIndices.add(seedIdx);
        if (pos < existing.bestRank) {
          existing.bestRank = pos;
          existing.primarySeedIndex = seedIdx;
        }
        // Prefere versão limpa de catálogo quando a duplicata atual era (Official Video)
        if (
          OFFICIAL_VIDEO_TITLE_REGEX.test(existing.track.title) &&
          !OFFICIAL_VIDEO_TITLE_REGEX.test(track.title)
        ) {
          existing.track = normalizeDisplayDuration(
            track,
            existing.track.duration,
            existing.track.formattedDuration
          );
        } else if (existing.track.duration === 0 && track.duration > 0) {
          existing.track = normalizeDisplayDuration(
            existing.track,
            track.duration,
            track.formattedDuration
          );
        }
      }
    }
  });

  const ranked = Array.from(aggregated.values());
  for (const cand of ranked) {
    const coOccurrenceBonus = (cand.seedIndices.size - 1) * 3.5;
    const rankScore = 2.5 / (1 + cand.bestRank * 0.15);
    const knownArtistBonus = cand.isKnownArtist ? 0.9 : 0;
    const videoPenalty = OFFICIAL_VIDEO_TITLE_REGEX.test(cand.track.title) ? -1.2 : 0;
    const jitter = rand() * 0.85;
    cand.score = coOccurrenceBonus + rankScore + knownArtistBonus + videoPenalty + jitter;
  }
  ranked.sort((a, b) => b.score - a.score);

  const curated: TrackSummary[] = [];
  const chosenIds = new Set<string>();
  const artistCounts = new Map<string, number>();
  const seedCounts = new Map<number, number>();
  let knownArtistSelectedCount = 0;

  const maxKnownArtistTracks = Math.max(1, Math.floor(limit * 0.3));
  const maxPerSeed = Math.max(3, Math.ceil(limit / Math.max(2, Math.min(seeds.length, 3))));

  const runSelectionPass = (rules: {
    skipRecentShown: boolean;
    skipKnownLibrary: boolean;
    maxPerArtist: number;
    enforceKnownArtistCap: boolean;
    enforceSeedCap: boolean;
  }) => {
    for (const cand of ranked) {
      if (curated.length >= limit) break;
      const id = cand.track.id;
      if (chosenIds.has(id)) continue;
      if (rules.skipRecentShown && softRecentShown.has(id)) continue;
      if (rules.skipKnownLibrary && softKnownLibrary.has(id)) continue;

      if (cand.artistKey) {
        const count = artistCounts.get(cand.artistKey) || 0;
        if (count >= rules.maxPerArtist) continue;
      }
      if (rules.enforceKnownArtistCap && cand.isKnownArtist && knownArtistSelectedCount >= maxKnownArtistTracks) {
        continue;
      }
      if (rules.enforceSeedCap) {
        const sCount = seedCounts.get(cand.primarySeedIndex) || 0;
        if (sCount >= maxPerSeed) continue;
      }

      chosenIds.add(id);
      curated.push(cand.track);
      if (cand.artistKey) {
        artistCounts.set(cand.artistKey, (artistCounts.get(cand.artistKey) || 0) + 1);
      }
      if (cand.isKnownArtist) {
        knownArtistSelectedCount += 1;
      }
      seedCounts.set(cand.primarySeedIndex, (seedCounts.get(cand.primarySeedIndex) || 0) + 1);
    }
  };

  // Passada 1: descoberta estrita (1/artista, sem recentes exibidas, sem biblioteca, >=70% artistas novos)
  runSelectionPass({
    skipRecentShown: true,
    skipKnownLibrary: true,
    maxPerArtist: 1,
    enforceKnownArtistCap: true,
    enforceSeedCap: true,
  });
  // Passada 2: relaxa teto de artista conhecido e semente (até 2/artista)
  if (curated.length < limit) {
    runSelectionPass({
      skipRecentShown: true,
      skipKnownLibrary: true,
      maxPerArtist: 2,
      enforceKnownArtistCap: false,
      enforceSeedCap: false,
    });
  }
  // Passada 3: permite faixas da biblioteca antiga se o pool ainda estiver curto
  if (curated.length < limit) {
    runSelectionPass({
      skipRecentShown: true,
      skipKnownLibrary: false,
      maxPerArtist: 2,
      enforceKnownArtistCap: false,
      enforceSeedCap: false,
    });
  }
  // Passada 4: relaxa histórico de exibidas recentes para nunca devolver lista vazia
  if (curated.length < limit) {
    runSelectionPass({
      skipRecentShown: false,
      skipKnownLibrary: false,
      maxPerArtist: limit,
      enforceKnownArtistCap: false,
      enforceSeedCap: false,
    });
  }

  if (curated.length > 0) {
    const nextRecentShownIds = dedupeCappedStrings(
      curated.map((t) => t.id),
      [...(options.recentShownIds || []), ...(cached?.recentShownIds || [])],
      RECENT_SHOWN_IDS_LIMIT
    );
    const nextRecentSeedKeys = dedupeCappedStrings(
      sampledSeedKeys,
      cached?.recentSeedKeys || [],
      RECENT_SEED_KEYS_LIMIT
    );
    await saveCachedRecommendations({
      tracks: curated,
      seedKeys: anchorKeys,
      updatedAt: nowMs,
      recentShownIds: nextRecentShownIds,
      recentSeedKeys: nextRecentSeedKeys,
    });
    return { tracks: curated, fromCache: false };
  }

  // Offline ou falha de rede: preserva cache anterior sem erro
  return { tracks: cached ? cached.tracks.slice(0, limit) : [], fromCache: true };
}
