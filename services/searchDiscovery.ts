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
  TrackSummary,
} from './api';
import {
  getAppSetting,
  HistoryTrackItem,
  isLocalDeviceTrackId,
  LocalDeviceTrack,
  PlaylistTrackItem,
  setAppSetting,
} from './database';

export const DISCOVERY_CACHE_KEY = 'search_discovery_cache_v1';
export const ARTIST_AVATARS_CACHE_KEY = 'search_artist_avatars_v1';

export const DISCOVERY_CACHE_TTL_MS = 12 * 60 * 60 * 1000; // 12 horas
export const ARTIST_AVATAR_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 dias

export const RECENT_TRACKS_LIMIT = 5;
export const TOP_ARTISTS_LIMIT = 8;
export const RECOMMENDATIONS_LIMIT = 10;

const FAVORITE_BONUS_SCORE = 1.5;
const RECENCY_WINDOW_MS = 14 * 24 * 60 * 60 * 1000; // 14 dias
const MAX_AVATAR_CACHE_ENTRIES = 60;

const GENERIC_ARTIST_REGEX =
  /^(?:artista(?:\s+desconhecido)?|various artists|v[aá]rios artistas|<unknown>|unknown(?:\s+artist)?|desconhecido|null|undefined|none|n\/a|\?+|-+)$/i;

const TRIBUTE_OR_COVER_REGEX = /\b(?:tribute|tributo|cover|karaoke|instrumental)\b/;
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
  isLocalDevice: boolean;
  score: number;
}

export interface CachedRecommendations {
  tracks: TrackSummary[];
  seedKeys: string[];
  updatedAt: number;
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
  localDeviceTracks?: LocalDeviceTrack[]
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
      fallbackArtwork: string;
      fallbackArtworkScore: number;
    }
  >();

  const addSignal = (params: {
    title?: string;
    artist?: string;
    thumbnailUrl?: string;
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
        channelId: hasValidCache ? cached.channelId : undefined,
        avatarUrl: hasValidCache ? cached.avatarUrl : bucket.fallbackArtwork,
        score: bucket.score,
      };
    });
}

/**
 * Seleciona até `maxSeeds` sementes diversas (artistas distintos) para gerar recomendações "Para você".
 * Faixas locais (`local_*`) são aceitas quando possuem nome de artista válido (e consultam rádio do artista).
 */
export function selectRecommendationSeeds(
  history: HistoryTrackItem[],
  favoriteTracks: PlaylistTrackItem[] = [],
  nowMs: number = Date.now(),
  maxSeeds: number = 3,
  localDeviceTracks?: LocalDeviceTrack[]
): RecommendationSeed[] {
  const localById = buildLocalTrackIndex(localDeviceTracks);
  const favoriteIdSet = new Set<string>(
    (favoriteTracks || []).map((t) => t.trackId || t.id).filter(Boolean)
  );
  const seenIds = new Set<string>();
  const candidates: RecommendationSeed[] = [];

  for (const h of history || []) {
    if (!h?.trackId || seenIds.has(h.trackId)) continue;
    const resolved = resolveAvailableTrackMeta(h.trackId, h, localById);
    if (!resolved) continue;
    const artistName = extractCleanArtistName(resolved.title, resolved.artist);
    if (resolved.isLocal && !artistName) {
      continue;
    }
    seenIds.add(h.trackId);
    const playCount = Math.max(1, Number(h.playCount || 1));
    const recency = computeRecencyBoost(h.playedAt, nowMs);
    const favBonus = favoriteIdSet.has(h.trackId) ? FAVORITE_BONUS_SCORE : 0;
    const score = playCount * recency + favBonus;
    candidates.push({
      key: resolved.isLocal ? `local_artist:${normalizeArtistKey(artistName!)}` : h.trackId,
      trackId: h.trackId,
      title: resolved.title,
      artistName: artistName || resolved.artist || '',
      isLocalDevice: resolved.isLocal,
      score,
    });
  }

  for (const fav of favoriteTracks || []) {
    const id = fav.trackId || fav.id;
    if (!id || seenIds.has(id)) continue;
    const resolved = resolveAvailableTrackMeta(id, fav, localById);
    if (!resolved) continue;
    const artistName = extractCleanArtistName(resolved.title, resolved.artist);
    if (resolved.isLocal && !artistName) continue;
    seenIds.add(id);
    candidates.push({
      key: resolved.isLocal ? `local_artist:${normalizeArtistKey(artistName!)}` : id,
      trackId: id,
      title: resolved.title,
      artistName: artistName || resolved.artist || '',
      isLocalDevice: resolved.isLocal,
      score: FAVORITE_BONUS_SCORE + computeRecencyBoost(fav.addedAt || 0, nowMs) * 0.25,
    });
  }

  candidates.sort((a, b) => b.score - a.score);

  const selected: RecommendationSeed[] = [];
  const usedArtistKeys = new Set<string>();

  // 1ª passada: prioriza artistas distintos para diversificar o feed
  for (const cand of candidates) {
    if (selected.length >= maxSeeds) break;
    const artistKey = cand.artistName ? normalizeArtistKey(cand.artistName) : '';
    if (artistKey && usedArtistKeys.has(artistKey)) continue;
    if (artistKey) usedArtistKeys.add(artistKey);
    selected.push(cand);
  }

  // 2ª passada: completa se o usuário tiver menos de `maxSeeds` artistas distintos
  if (selected.length < maxSeeds) {
    const selectedKeys = new Set(selected.map((s) => s.key));
    for (const cand of candidates) {
      if (selected.length >= maxSeeds) break;
      if (selectedKeys.has(cand.key)) continue;
      selectedKeys.add(cand.key);
      selected.push(cand);
    }
  }

  return selected;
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

  // Atualiza silenciosamente quando a maior parte das sementes mudou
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

async function fetchBatchForSeed(seed: RecommendationSeed): Promise<TrackSummary[]> {
  try {
    if (seed.isLocalDevice) {
      if (!seed.artistName) return [];
      const radio = await getArtistRadio(seed.artistName, undefined, seed.title);
      return radio?.tracks || [];
    }

    const related = await getRelatedTracks(seed.trackId, seed.title, seed.artistName);
    if (Array.isArray(related) && related.length > 0) {
      return related;
    }

    const radio = await getTrackRadio(seed.trackId, undefined, seed.title, seed.artistName);
    return radio?.tracks || [];
  } catch {
    return [];
  }
}

/**
 * Busca e curadoria de até 10 faixas recomendadas ("Para você") a partir das sementes mais ouvidas,
 * respeitando o cache SQLite (TTL 12h) e degradando silenciosamente no modo offline.
 */
export async function fetchPersonalizedRecommendations(
  seeds: RecommendationSeed[],
  excludeTrackIds: Set<string>,
  options: { force?: boolean; nowMs?: number; limit?: number } = {}
): Promise<{ tracks: TrackSummary[]; fromCache: boolean }> {
  const nowMs = options.nowMs ?? Date.now();
  const limit = options.limit ?? RECOMMENDATIONS_LIMIT;
  const cached = await getCachedRecommendations();

  if (!seeds || seeds.length === 0) {
    return { tracks: [], fromCache: true };
  }

  const seedKeys = seeds.map((s) => s.key);
  if (!options.force && !shouldRefreshRecommendations(cached, seedKeys, nowMs)) {
    return { tracks: cached ? cached.tracks.slice(0, limit) : [], fromCache: true };
  }

  const batches = await Promise.all(seeds.map((seed) => fetchBatchForSeed(seed)));

  const blocked = new Set<string>(excludeTrackIds);
  for (const seed of seeds) {
    blocked.add(seed.trackId);
  }

  // Intercala resultados entre sementes (round-robin) para variedade
  const curated: TrackSummary[] = [];
  const seenIds = new Set<string>(blocked);
  const maxLen = batches.reduce((acc, b) => Math.max(acc, b.length), 0);

  for (let i = 0; i < maxLen && curated.length < limit; i += 1) {
    for (const batch of batches) {
      if (curated.length >= limit) break;
      const track = batch[i];
      if (!track || !track.id || seenIds.has(track.id)) continue;
      if (!isValidMusicTrack(track)) continue;
      seenIds.add(track.id);
      curated.push({
        ...track,
        formattedDuration: track.formattedDuration || formatDurationSeconds(track.duration),
      });
    }
  }

  if (curated.length > 0) {
    await saveCachedRecommendations({
      tracks: curated,
      seedKeys,
      updatedAt: nowMs,
    });
    return { tracks: curated, fromCache: false };
  }

  // Offline ou falha de rede: preserva cache anterior sem erro
  return { tracks: cached ? cached.tracks.slice(0, limit) : [], fromCache: true };
}
