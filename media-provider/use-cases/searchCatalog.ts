/**
 * Casos de uso: Busca de artistas, busca paginada de faixas (InnerTube + fallback) e enriquecimento de artistas.
 */

import {
  ArtistSearchResult,
  MediaProviderHooks,
  SearchPageOptions,
  SearchPageResult,
  TrackSummary,
} from '../../services/mediaProvider';
import { inferDominantArtistFromTracks } from '../../services/trackMetadata';
import {
  pickPreferredTrackArtist,
  pickPreferredTrackTitle,
  resolveStreamArtist,
} from '../parsers/providerMetadata';
import {
  decodeFallbackCursor,
  FallbackInstancesClient,
} from '../infra/fallbackInstances';
import {
  InnerTubeClient,
  YTM_SONGS_SEARCH_PARAMS,
  YTM_VIDEOS_SEARCH_PARAMS,
} from '../infra/innerTubeClient';
import {
  artistMatchesInferred,
  computeTrackQueryCoverage,
  DEFAULT_ARTIST_SEARCH_LIMIT,
  extractQueryTokens,
  mergeSongFirstResults,
  normalizeArtistForMatch,
  normalizeArtistKey,
  parseInnerTubeSearchResponse,
  parseYouTubeMusicArtistsResponse,
  parseYtmSearchTracksResponse,
  TITLE_DASH_SEPARATOR_REGEX,
} from '../parsers/searchParsers';
import {
  expandSingleArtistWithSimilar,
  extractDirectMediaId,
} from './directLink';

const DEFAULT_SEARCH_TARGET_COUNT = 30;
const MAX_SEARCH_PAGES_PER_BATCH = 4;
const MAX_YTM_HOPS = 2;
const YTM_CURSOR_PREFIX = '__ytm__:';
const STRONG_DIVERGENCE_MIN_COUNT = 4;
const STRONG_DIVERGENCE_MIN_RATIO = 0.5;

interface YtmSearchCursor {
  songsToken: string | null;
  videosToken: string | null;
}

function encodeYtmCursor(cursor: YtmSearchCursor): string | null {
  if (!cursor.songsToken && !cursor.videosToken) return null;
  return `${YTM_CURSOR_PREFIX}${JSON.stringify({
    songsToken: cursor.songsToken || null,
    videosToken: cursor.videosToken || null,
  })}`;
}

function decodeYtmCursor(token?: string | null): YtmSearchCursor | null {
  if (!token || !token.startsWith(YTM_CURSOR_PREFIX)) return null;
  try {
    const parsed = JSON.parse(token.slice(YTM_CURSOR_PREFIX.length)) as Partial<YtmSearchCursor>;
    const songsToken = typeof parsed?.songsToken === 'string' && parsed.songsToken ? parsed.songsToken : null;
    const videosToken = typeof parsed?.videosToken === 'string' && parsed.videosToken ? parsed.videosToken : null;
    if (!songsToken && !videosToken) return null;
    return { songsToken, videosToken };
  } catch {
    return null;
  }
}

async function enrichArtistsFromTracks(
  query: string,
  tracks: TrackSummary[],
  primaryArtists: ArtistSearchResult[],
  fetchArtists: (query: string, limit?: number) => Promise<ArtistSearchResult[]>
): Promise<ArtistSearchResult[]> {
  if (tracks.length === 0) return primaryArtists;

  const inferred = inferDominantArtistFromTracks(tracks);
  if (!inferred) return primaryArtists;

  if (normalizeArtistKey(inferred.name) === normalizeArtistKey(query)) {
    return primaryArtists;
  }

  const safeFetchArtists = async (artistQuery: string): Promise<ArtistSearchResult[]> => {
    try {
      const res = await fetchArtists(artistQuery, DEFAULT_ARTIST_SEARCH_LIMIT);
      return Array.isArray(res) ? res : [];
    } catch {
      return [];
    }
  };

  if (primaryArtists.length === 0) {
    return safeFetchArtists(inferred.name);
  }

  if (
    inferred.count < STRONG_DIVERGENCE_MIN_COUNT ||
    inferred.ratio < STRONG_DIVERGENCE_MIN_RATIO
  ) {
    return primaryArtists;
  }

  if (primaryArtists.some((a) => artistMatchesInferred(a.name, inferred.name))) {
    return primaryArtists;
  }

  const fallbackArtists = await safeFetchArtists(inferred.name);
  if (fallbackArtists.length === 0) {
    return primaryArtists;
  }

  const merged: ArtistSearchResult[] = [];
  const seenIds = new Set<string>();
  const seenNames = new Set<string>();
  for (const artist of [...fallbackArtists, ...primaryArtists]) {
    if (merged.length >= DEFAULT_ARTIST_SEARCH_LIMIT) break;
    const normName = artist.name.trim().toLowerCase();
    if (!artist.id || !normName || seenIds.has(artist.id) || seenNames.has(normName)) {
      continue;
    }
    seenIds.add(artist.id);
    seenNames.add(normName);
    merged.push(artist);
  }
  return merged;
}

export function createSearchArtistsUseCase(
  innerTube: Pick<InnerTubeClient, 'postYtmSearch'>
) {
  return async function searchArtists(
    query: string,
    limit: number = DEFAULT_ARTIST_SEARCH_LIMIT
  ): Promise<ArtistSearchResult[]> {
    const trimmed = query.trim();
    const safeLimit = Math.max(1, limit);
    if (!trimmed) return [];

    try {
      const data = await innerTube.postYtmSearch(trimmed);
      if (!data) return [];
      return parseYouTubeMusicArtistsResponse(data, safeLimit);
    } catch {
      return [];
    }
  };
}

export interface SearchTracksPageDeps {
  innerTube: Pick<
    InnerTubeClient,
    'postSearch' | 'postYtmSearch' | 'postYtmBrowse' | 'fetchOEmbed'
  >;
  fallback: Pick<FallbackInstancesClient, 'fetchSearchBatch'>;
  searchArtists: (query: string, limit?: number) => Promise<ArtistSearchResult[]>;
  resolveDirectLink: (mediaId: string) => Promise<SearchPageResult>;
  hooks?: MediaProviderHooks;
}

export function createSearchCatalogUseCases({
  innerTube,
  fallback,
  searchArtists,
  resolveDirectLink,
  hooks,
}: SearchTracksPageDeps) {
  async function searchYtmSongFirstBatch(
    query: string,
    targetCount: number,
    startCursor: YtmSearchCursor | null,
    seenIds: Set<string>
  ): Promise<SearchPageResult> {
    const collected: TrackSummary[] = [];
    let songsToken: string | null = startCursor?.songsToken ?? null;
    let videosToken: string | null = startCursor?.videosToken ?? null;
    let hops = 0;

    if (!startCursor) {
      const [songsRaw, videosRaw] = await Promise.all([
        innerTube.postYtmSearch(query, YTM_SONGS_SEARCH_PARAMS, 6000).catch(() => null),
        innerTube.postYtmSearch(query, YTM_VIDEOS_SEARCH_PARAMS, 6000).catch(() => null),
      ]);

      const songsPage = songsRaw
        ? parseYtmSearchTracksResponse(songsRaw, new Set(seenIds), { kind: 'song' })
        : { tracks: [], continuationToken: null };
      const videosPage = videosRaw
        ? parseYtmSearchTracksResponse(videosRaw, new Set(seenIds), { kind: 'video' })
        : { tracks: [], continuationToken: null };

      const merged = mergeSongFirstResults(query, songsPage.tracks, videosPage.tracks);

      // Cura imediata via oEmbed apenas quando um vídeo foi promovido ao topo (#1) e artista ou cobertura divergem da busca
      const fetchOEmbed = innerTube.fetchOEmbed;
      if (fetchOEmbed && videosPage.tracks.length > 0 && merged.length > 0) {
        const videoIdSet = new Set(videosPage.tracks.map((v) => v.id));
        const queryTokens = extractQueryTokens(query);
        if (videoIdSet.has(merged[0].id) && queryTokens.length >= 2) {
          const candidatesToCure = merged
            .slice(0, 3)
            .filter((track) => {
              if (!videoIdSet.has(track.id)) return false;
              if (TITLE_DASH_SEPARATOR_REGEX.test(track.title)) return false;
              const artistNorm = ` ${normalizeArtistForMatch(track.artist || '')} `;
              const artistMatchesQuery = queryTokens.some((tok) => artistNorm.includes(` ${tok}`));
              const hasLowQueryCoverage = computeTrackQueryCoverage(queryTokens, track) < 0.85;
              return !artistMatchesQuery || hasLowQueryCoverage;
            })
            .slice(0, 2);

          if (candidatesToCure.length > 0) {
            await Promise.all(
              candidatesToCure.map(async (track) => {
                const oembed = await fetchOEmbed(track.id, 2500).catch(() => null);
                if (!oembed?.title || !oembed?.author_name) return;
                const streamArtist = resolveStreamArtist(oembed.author_name, oembed.title, null);
                const curedArtist = pickPreferredTrackArtist(track.artist, streamArtist, {
                  trackTitle: track.title,
                  streamTitle: oembed.title,
                  streamAuthor: oembed.author_name,
                  isOfficialArtTrack: false,
                });
                if (curedArtist && curedArtist !== track.artist) {
                  track.artist = curedArtist;
                  delete track.artists;
                }
                const curedTitle = pickPreferredTrackTitle(track.title, oembed.title, {
                  trackArtist: track.artist,
                  streamAuthor: oembed.author_name,
                  isOfficialArtTrack: false,
                  query,
                });
                if (curedTitle && curedTitle !== track.title) {
                  track.title = curedTitle;
                }
              })
            );
          }
        }
      }

      for (const track of merged) {
        if (!seenIds.has(track.id)) {
          seenIds.add(track.id);
          collected.push(track);
        }
      }

      songsToken = songsPage.continuationToken;
      videosToken = videosPage.continuationToken;
      hops = 1;

      if (collected.length === 0) {
        return { tracks: [], continuationToken: null };
      }
    }

    while (collected.length < targetCount && hops < MAX_YTM_HOPS) {
      if (songsToken) {
        const nextRaw = await innerTube
          .postYtmSearch('', undefined, 6000, songsToken)
          .catch(() => null);
        if (!nextRaw) {
          songsToken = null;
          hops += 1;
          continue;
        }
        const nextPage = parseYtmSearchTracksResponse(nextRaw, seenIds, { kind: 'song' });
        collected.push(...nextPage.tracks);
        songsToken = nextPage.continuationToken;
        hops += 1;
      } else if (videosToken) {
        const nextRaw = await innerTube
          .postYtmSearch('', undefined, 6000, videosToken)
          .catch(() => null);
        if (!nextRaw) {
          videosToken = null;
          hops += 1;
          continue;
        }
        const nextPage = parseYtmSearchTracksResponse(nextRaw, seenIds, { kind: 'video' });
        collected.push(...nextPage.tracks);
        videosToken = nextPage.continuationToken;
        hops += 1;
      } else {
        break;
      }
    }

    return {
      tracks: collected,
      continuationToken: encodeYtmCursor({ songsToken, videosToken }),
    };
  }

  async function searchInnerTubeBatch(
    query: string,
    targetCount: number,
    startToken: string | null,
    seenIds: Set<string>
  ): Promise<SearchPageResult> {
    const collected: TrackSummary[] = [];
    let token: string | null = startToken;
    let hops = 0;

    while (collected.length < targetCount && hops < MAX_SEARCH_PAGES_PER_BATCH) {
      const data = await innerTube.postSearch(query, token);
      const page = parseInnerTubeSearchResponse(data, seenIds);
      collected.push(...page.tracks);
      token = page.continuationToken;
      hops += 1;

      if (!token || (page.tracks.length === 0 && hops > 1)) {
        break;
      }
    }

    return { tracks: collected, continuationToken: token };
  }

  async function searchTracksPage(
    query: string,
    options: SearchPageOptions = {}
  ): Promise<SearchPageResult> {
    const trimmed = query.trim();
    if (!trimmed) {
      return { tracks: [], artists: [], continuationToken: null };
    }

    const mockedSearch = hooks?.getSearchTracks?.();
    const mockedArtists = hooks?.getSearchArtists?.();
    const hasMockedSearch = Boolean(mockedSearch);
    const resolveArtists = mockedArtists || searchArtists;

    if (!options.continuationToken && !hasMockedSearch) {
      const directVideoId = extractDirectMediaId(trimmed);
      if (directVideoId) {
        return resolveDirectLink(directVideoId);
      }
    }

    if (!options.continuationToken && mockedSearch) {
      const [mocked, primaryArtists] = await Promise.all([
        mockedSearch(trimmed),
        mockedArtists
          ? Promise.resolve()
              .then(() => mockedArtists(trimmed, DEFAULT_ARTIST_SEARCH_LIMIT))
              .catch(() => [])
          : Promise.resolve([]),
      ]);
      const artists =
        mockedArtists && mocked.length > 0
          ? await enrichArtistsFromTracks(trimmed, mocked, primaryArtists, mockedArtists)
          : primaryArtists;
      return { tracks: mocked, artists, continuationToken: null };
    }

    const targetCount = Math.max(1, options.targetCount ?? DEFAULT_SEARCH_TARGET_COUNT);
    const seenIds = new Set<string>(options.excludeIds ?? []);
    const ytmCursor = decodeYtmCursor(options.continuationToken);
    const fallbackCursor = decodeFallbackCursor(options.continuationToken);

    if (ytmCursor) {
      return searchYtmSongFirstBatch(trimmed, targetCount, ytmCursor, seenIds);
    }

    const artistsPromise: Promise<ArtistSearchResult[]> | null = !options.continuationToken
      ? Promise.resolve()
          .then(() => resolveArtists(trimmed, DEFAULT_ARTIST_SEARCH_LIMIT))
          .catch(() => [])
      : null;

    if (!options.continuationToken) {
      try {
        const ytmRes = await searchYtmSongFirstBatch(trimmed, targetCount, null, seenIds);
        if (ytmRes.tracks.length > 0) {
          const primaryArtists = artistsPromise ? await artistsPromise : [];
          const enrichedArtists = await enrichArtistsFromTracks(
            trimmed,
            ytmRes.tracks,
            primaryArtists,
            resolveArtists
          );
          const artists = await expandSingleArtistWithSimilar(
            enrichedArtists,
            innerTube.postYtmBrowse
          );
          return { ...ytmRes, artists };
        }
      } catch (err) {
        console.warn(
          '[Search] Falha no motor YTM Song-First, acionando fallback InnerTube:',
          err instanceof Error ? err.message : err
        );
      }
    }

    if (!fallbackCursor) {
      try {
        const innerTubeRes = await searchInnerTubeBatch(
          trimmed,
          targetCount,
          options.continuationToken ?? null,
          seenIds
        );
        if (innerTubeRes.tracks.length > 0 || options.continuationToken) {
          if (!artistsPromise) {
            return innerTubeRes;
          }
          const primaryArtists = await artistsPromise;
          const enrichedArtists =
            innerTubeRes.tracks.length > 0
              ? await enrichArtistsFromTracks(
                  trimmed,
                  innerTubeRes.tracks,
                  primaryArtists,
                  resolveArtists
                )
              : primaryArtists;
          const artists = await expandSingleArtistWithSimilar(
            enrichedArtists,
            innerTube.postYtmBrowse
          );
          return { ...innerTubeRes, artists };
        }
      } catch (err) {
        console.warn(
          '[Search] Falha no motor primário InnerTube, acionando fallback de instâncias:',
          err instanceof Error ? err.message : err
        );
        if (options.continuationToken) {
          throw err;
        }
      }
    }

    const fallbackRes = await fallback.fetchSearchBatch(
      trimmed,
      targetCount,
      seenIds,
      fallbackCursor
    );
    if (!artistsPromise) {
      return fallbackRes;
    }
    const primaryArtists = await artistsPromise;
    const enrichedArtists =
      fallbackRes.tracks.length > 0
        ? await enrichArtistsFromTracks(
            trimmed,
            fallbackRes.tracks,
            primaryArtists,
            resolveArtists
          )
        : primaryArtists;
    const artists = await expandSingleArtistWithSimilar(
      enrichedArtists,
      innerTube.postYtmBrowse
    );
    return { ...fallbackRes, artists };
  }

  async function searchTracks(query: string): Promise<TrackSummary[]> {
    const page = await searchTracksPage(query, {
      targetCount: DEFAULT_SEARCH_TARGET_COUNT,
    });
    return page.tracks;
  }

  return {
    searchTracksPage,
    searchTracks,
  };
}
