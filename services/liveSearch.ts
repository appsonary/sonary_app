/**
 * Helpers puros para busca instantânea (live search) com blindagem anti-429:
 * - Detecção de URLs/links diretos (nunca disparam busca automática)
 * - Cache LRU em memória com TTL para 0 chamadas ao apagar/redigitar
 * - Filtro silencioso de faixas baixadas/locais para modo offline ou cooldown 429
 */

import {
  ArtistSearchResult,
  extractDirectMediaId,
  formatDurationSeconds,
  TrackSummary,
} from './api';
import type { DownloadedTrack, LocalDeviceTrack } from './database';

export const LIVE_SEARCH_MIN_CHARS = 3;
export const LIVE_SEARCH_DEBOUNCE_MS = 800;
export const LIVE_SEARCH_TARGET_COUNT = 15;
export const LIVE_SEARCH_CACHE_MAX_ENTRIES = 20;
export const LIVE_SEARCH_CACHE_TTL_MS = 5 * 60 * 1000;

const URL_SCHEME_REGEX = /^https?:\/\//i;
const DIRECT_VIDEO_HOST_REGEX = /(?:^|[\s/])(?:(?:www\.|m\.|music\.)?youtube\.com|youtu\.be)(?:\/|\?|$)/i;

export function normalizeSearchCacheKey(query: string): string {
  return (query || '').trim().toLowerCase();
}

/**
 * Identifica URLs, links de vídeo ou IDs diretos suportados pelo provedor.
 * Evita disparar busca automática enquanto o usuário cola/edita um link.
 */
export function isDirectLinkLikeQuery(raw: string): boolean {
  const trimmed = (raw || '').trim();
  if (!trimmed) return false;
  if (extractDirectMediaId(trimmed)) return true;
  if (URL_SCHEME_REGEX.test(trimmed)) return true;
  if (DIRECT_VIDEO_HOST_REGEX.test(trimmed)) return true;
  return false;
}

export interface LiveSearchCacheEntry {
  tracks: TrackSummary[];
  artists: ArtistSearchResult[];
  continuationToken: string | null;
  cachedAt: number;
}

export interface LiveSearchCache {
  get: (query: string, now?: number) => LiveSearchCacheEntry | null;
  set: (
    query: string,
    value: Omit<LiveSearchCacheEntry, 'cachedAt'>,
    now?: number
  ) => void;
  clear: () => void;
  size: () => number;
}

/**
 * Cache LRU simples em memória (Map preserva ordem de inserção; hit promove ao fim).
 */
export function createLiveSearchCache(
  maxEntries: number = LIVE_SEARCH_CACHE_MAX_ENTRIES,
  ttlMs: number = LIVE_SEARCH_CACHE_TTL_MS
): LiveSearchCache {
  const store = new Map<string, LiveSearchCacheEntry>();

  return {
    get(query: string, now: number = Date.now()): LiveSearchCacheEntry | null {
      const key = normalizeSearchCacheKey(query);
      if (!key) return null;
      const entry = store.get(key);
      if (!entry) return null;
      if (now - entry.cachedAt > ttlMs) {
        store.delete(key);
        return null;
      }
      // Promove para mais recente (LRU)
      store.delete(key);
      store.set(key, entry);
      return entry;
    },

    set(
      query: string,
      value: Omit<LiveSearchCacheEntry, 'cachedAt'>,
      now: number = Date.now()
    ): void {
      const key = normalizeSearchCacheKey(query);
      if (!key) return;
      if (store.has(key)) {
        store.delete(key);
      } else if (store.size >= maxEntries) {
        const oldestKey = store.keys().next().value;
        if (oldestKey !== undefined) {
          store.delete(oldestKey);
        }
      }
      store.set(key, {
        tracks: value.tracks,
        artists: value.artists,
        continuationToken: value.continuationToken,
        cachedAt: now,
      });
    },

    clear(): void {
      store.clear();
    },

    size(): number {
      return store.size;
    },
  };
}

export interface OfflineSearchTrackItem {
  id: string;
  title: string;
  artist: string;
  duration: number;
  formattedDuration: string;
  thumbnailUrl: string;
  localUri: string;
  timestamp: number;
  isLocalDevice: boolean;
}

function normalizeMatchText(value: string): string {
  return (value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

/**
 * Filtra faixas baixadas e locais do dispositivo (sem rede) que batem com título ou artista.
 */
export function filterOfflineLibraryTracks(
  query: string,
  downloadedTracks: ReadonlyArray<DownloadedTrack>,
  localDeviceTracks: ReadonlyArray<LocalDeviceTrack>,
  excludedLocalFolders: ReadonlyArray<string> = [],
  limit: number = 15
): OfflineSearchTrackItem[] {
  const needle = normalizeMatchText(query.trim());
  if (!needle) return [];

  const excludedSet = new Set(excludedLocalFolders.map((f) => f.toLowerCase()));
  const seen = new Set<string>();
  const matches: Array<{ item: OfflineSearchTrackItem; rank: number }> = [];

  const consider = (item: OfflineSearchTrackItem) => {
    if (!item.id || !item.localUri || seen.has(item.id)) return;
    const normTitle = normalizeMatchText(item.title);
    const normArtist = normalizeMatchText(item.artist);
    const titleMatch = normTitle.includes(needle);
    const artistMatch = normArtist.includes(needle);
    if (!titleMatch && !artistMatch) return;

    seen.add(item.id);
    const rank =
      normTitle.startsWith(needle) || normArtist.startsWith(needle) ? 0 : 1;
    matches.push({ item, rank });
  };

  for (const dl of downloadedTracks) {
    const duration = Math.max(0, Math.floor(Number(dl.duration || 0)));
    consider({
      id: dl.id,
      title: dl.title,
      artist: dl.artist,
      duration,
      formattedDuration: formatDurationSeconds(duration),
      thumbnailUrl: dl.thumbnailUrl || '',
      localUri: dl.localUri,
      timestamp: dl.downloadedAt || 0,
      isLocalDevice: false,
    });
  }

  for (const lt of localDeviceTracks) {
    if (lt.isHidden || lt.isCorrupted) continue;
    const folderKey = (lt.folderName || 'Armazenamento').toLowerCase();
    if (excludedSet.has(folderKey)) continue;
    const duration = Math.max(0, Math.floor(Number(lt.duration || 0)));
    consider({
      id: lt.id,
      title: lt.title,
      artist: lt.artist,
      duration,
      formattedDuration: formatDurationSeconds(duration),
      thumbnailUrl: lt.thumbnailUrl || lt.artworkUri || '',
      localUri: lt.localUri,
      timestamp: lt.scannedAt || 0,
      isLocalDevice: true,
    });
  }

  matches.sort((a, b) => a.rank - b.rank || b.item.timestamp - a.item.timestamp);
  return matches.slice(0, limit).map((entry) => entry.item);
}
