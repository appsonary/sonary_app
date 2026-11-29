/**
 * Parsers puros para respostas de busca (InnerTube, YouTube Music, Piped, Invidious)
 * e utilitários de normalização/matching de IDs e nomes de artistas.
 */

import {
  ArtistSearchResult,
  SearchPageResult,
  TrackArtistCredit,
  TrackSummary,
} from '../../services/mediaProvider';
import {
  extractTrackMetadata,
  formatDurationSeconds,
  isValidMusicTrack,
  parseDurationToSeconds,
} from '../../services/trackMetadata';
import {
  extractPerformerFromVideoTitle,
  KARAOKE_OR_TRIBUTE_REGEX,
} from './providerMetadata';

export interface PipedSearchItem {
  url: string;
  type: string;
  title: string;
  thumbnail: string;
  uploaderName: string;
  uploaderUrl: string;
  uploaderAvatar?: string;
  duration?: number | string;
  uploadedDate?: string;
  views?: number;
}

export const DEFAULT_ARTIST_SEARCH_LIMIT = 12;

export const GENERIC_ARTIST_NAME_REGEX =
  /^(?:artista(?:\s+desconhecido)?|unknown(?:\s+artist)?|various artists|v[aá]rios artistas|(?:release|various artists|v[aá]rios artistas)\s*-\s*topic)$/i;
export const TITLE_DASH_SEPARATOR_REGEX = /\s+[-–—]\s+/;
export const TRIBUTE_OR_COVER_REGEX = /\b(?:tribute|tributo|cover|karaoke|instrumental)\b/;

export function extractVideoId(urlOrId: string): string {
  if (!urlOrId) return '';
  const match = urlOrId.match(/(?:v=|\/watch\?v=|\/embed\/|\/v\/|^)([a-zA-Z0-9_-]{11})/);
  if (match && match[1]) {
    return match[1];
  }
  return urlOrId.replace('/watch?v=', '').replace('/', '').trim();
}

export function normalizeArtistKey(name: string): string {
  return name.trim().replace(/\s+/g, ' ').toLowerCase();
}

export function normalizeArtistForMatch(name: string): string {
  return name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[.,'"`’\-–—_/\\()[\]&+!?|:]/g, ' ')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

export function artistMatchesInferred(artistName: string, inferredName: string): boolean {
  const a = normalizeArtistForMatch(artistName);
  const b = normalizeArtistForMatch(inferredName);
  if (!a || !b) return false;
  if (a === b) return true;
  if (TRIBUTE_OR_COVER_REGEX.test(a) && !TRIBUTE_OR_COVER_REGEX.test(b)) return false;
  const hasWholePhrase = (haystack: string, needle: string) =>
    needle.length >= 4 && ` ${haystack} `.includes(` ${needle} `);
  return (
    hasWholePhrase(a, b) ||
    (a.length >= b.length * 0.6 && hasWholePhrase(b, a))
  );
}

const ARTIST_HANDLE_SUFFIX_REGEX =
  /\s*(?:[\(\[]\s*(?:official(?:\s+(?:channel|music|artist|audio|video))?|oficial|vevo|topic|music)\s*[\)\]]|-\s*topic|vevo|official(?:\s+(?:channel|music|artist|audio|video))?|oficial|music)$/i;

function stripArtistHandleSuffix(value: string): string {
  return (value || '').replace(ARTIST_HANDLE_SUFFIX_REGEX, '').trim();
}

export function artistCandidateMatchesQuery(
  candidateName: string,
  queryName: string
): boolean {
  const candNorm = normalizeArtistForMatch(candidateName);
  const rawQueryNorm = normalizeArtistForMatch(queryName);
  if (!candNorm || !rawQueryNorm) return false;
  if (
    TRIBUTE_OR_COVER_REGEX.test(candNorm) &&
    !TRIBUTE_OR_COVER_REGEX.test(rawQueryNorm)
  ) {
    return false;
  }
  if (candNorm === rawQueryNorm) return true;

  const strippedCandNorm =
    normalizeArtistForMatch(stripArtistHandleSuffix(candidateName)) || candNorm;
  const strippedQueryNorm =
    normalizeArtistForMatch(stripArtistHandleSuffix(queryName)) || rawQueryNorm;
  if (strippedCandNorm === strippedQueryNorm) return true;

  const candNoArticle = strippedCandNorm.replace(/^the\s+/, '');
  const queryNoArticle = strippedQueryNorm.replace(/^the\s+/, '');
  if (candNoArticle.length >= 3 && candNoArticle === queryNoArticle) {
    return true;
  }

  const candCompact = strippedCandNorm.replace(/\s+/g, '');
  const queryCompact = strippedQueryNorm.replace(/\s+/g, '');
  if (candCompact.length >= 3 && candCompact === queryCompact) {
    return true;
  }

  // Equivalência de conectores em duplas/bandas ("Henrique & Juliano" === "Henrique e Juliano", "Simon & Garfunkel" === "Simon and Garfunkel")
  const candNoJoiner = strippedCandNorm.replace(/\s+(?:e|and)\s+/g, ' ').trim();
  const queryNoJoiner = strippedQueryNorm.replace(/\s+(?:e|and)\s+/g, ' ').trim();
  if (candNoJoiner.includes(' ') && candNoJoiner === queryNoJoiner) {
    return true;
  }

  // Contenção parcial exige >= 2 palavras cobrindo >= 65% do nome maior para evitar sequestro por palavra única (ex: "Bruno" -> "Bruno Mars").
  const [shorter, longer] =
    strippedCandNorm.length <= strippedQueryNorm.length
      ? [strippedCandNorm, strippedQueryNorm]
      : [strippedQueryNorm, strippedCandNorm];
  return (
    shorter.includes(' ') &&
    shorter.length >= longer.length * 0.65 &&
    ` ${longer} `.includes(` ${shorter} `)
  );
}

export function upgradeArtistThumbUrl(rawUrl: string): string {
  if (!rawUrl) return '';
  return rawUrl.replace(/=w\d+-h\d+/i, '=w240-h240');
}

export function upgradeYtmTrackThumbUrl(rawUrl: string): string {
  if (!rawUrl) return '';
  if (!/(?:yt3|lh\d+)\.googleusercontent\.com/i.test(rawUrl)) {
    return rawUrl;
  }
  return rawUrl.replace(/=w\d+-h\d+/i, '=w544-h544');
}

const YTM_DURATION_REGEX = /^\d+:\d{2}(?::\d{2})?$/;
const YTM_TYPE_LABEL_REGEX = /^(?:m[úu]sica|song|v[íi]deo|video|ep|single|[áa]lbum|album)$/i;
const YTM_STATS_LABEL_REGEX =
  /^(?:tocou\s|\d[\d.,\s]*(?:mil|mi|bi|k|m|b)?\s*(?:de\s+)?(?:plays?|visualizaç(?:ões|ão)|reproduç(?:ões|ão)|views?|ouvintes|listeners?))/i;

const VIDEO_VARIANT_QUERY_REGEX =
  /\b(?:slowed|reverb|sped\s*up|nightcore|8d|remix|cover|karaoke|instrumental|live|ao\s*vivo|acoustic|ac[uú]stico|unreleased|mashup|edit|lyric\s*video|official\s*video|clipe)\b/i;

const VIDEO_VARIANT_TOKEN_REGEX =
  /\b(?:slowed|reverb|sped\s*up|nightcore|8d|remix|cover|karaoke|instrumental|live|ao\s*vivo|acoustic|ac[uú]stico|unreleased|mashup|edit|lyric\s*video|official\s*video|clipe)\b/gi;

export function queryRequestsVideoVariant(query: string): boolean {
  return VIDEO_VARIANT_QUERY_REGEX.test(query || '');
}

function normalizeVariantText(value: string): string {
  return (value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function extractRequestedVariantTokens(query: string): string[] {
  const matches = (query || '').match(VIDEO_VARIANT_TOKEN_REGEX);
  if (!matches) return [];
  const seen = new Set<string>();
  const tokens: string[] = [];
  for (const raw of matches) {
    const norm = normalizeVariantText(raw);
    if (norm && !seen.has(norm)) {
      seen.add(norm);
      tokens.push(norm);
    }
  }
  return tokens;
}

function titleMatchesRequestedVariants(title: string, tokens: string[]): boolean {
  if (tokens.length === 0) return false;
  const normTitle = normalizeVariantText(title);
  if (!normTitle) return false;
  return tokens.some((token) => {
    const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
    return new RegExp(`\\b${escaped}\\b`, 'i').test(normTitle);
  });
}

function buildSongSignature(track: TrackSummary): string {
  const meta = extractTrackMetadata(track.title, track.artist);
  const titleNorm = normalizeArtistForMatch(meta.cleanTitle || track.title);
  const artistNorm = normalizeArtistForMatch(meta.primaryArtist || track.artist);
  return titleNorm && artistNorm ? `${titleNorm}::${artistNorm}` : '';
}

function getYtmRunPageType(run: any): string | undefined {
  return run?.navigationEndpoint?.browseEndpoint?.browseEndpointContextSupportedConfigs
    ?.browseEndpointContextMusicConfig?.pageType;
}

function parseYtmSearchTrackItem(
  renderer: any,
  options?: { kind?: 'song' | 'video' }
): TrackSummary | null {
  if (!renderer) return null;

  const videoId =
    renderer?.overlay?.musicItemThumbnailOverlayRenderer?.content?.musicPlayButtonRenderer
      ?.playNavigationEndpoint?.watchEndpoint?.videoId ||
    renderer?.flexColumns?.[0]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs?.[0]
      ?.navigationEndpoint?.watchEndpoint?.videoId ||
    renderer?.playlistItemData?.videoId;
  if (!videoId || typeof videoId !== 'string') return null;

  const flexCols = Array.isArray(renderer?.flexColumns) ? renderer.flexColumns : [];
  const titleRuns = flexCols[0]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs;
  const title = Array.isArray(titleRuns)
    ? titleRuns.map((r: any) => (typeof r?.text === 'string' ? r.text : '')).join('').trim()
    : '';
  if (!title) return null;

  let artistText: string | undefined;
  let artistCredits: TrackArtistCredit[] = [];
  let isUserChannelUploader = false;
  let albumText: string | undefined;
  let durationText =
    renderer?.fixedColumns?.[0]?.musicResponsiveListItemFixedColumnRenderer?.text?.runs?.[0]?.text?.trim() ||
    '';

  const secondRuns = flexCols[1]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs;
  if (Array.isArray(secondRuns)) {
    const segments: Array<{ runs: any[]; text: string }> = [];
    let currentRuns: any[] = [];
    const flushSegment = () => {
      const text = currentRuns
        .map((r: any) => (typeof r?.text === 'string' ? r.text : ''))
        .join('')
        .trim();
      if (text) {
        segments.push({ runs: currentRuns, text });
      }
      currentRuns = [];
    };

    for (const run of secondRuns) {
      const rawText = typeof run?.text === 'string' ? run.text : '';
      const trimmed = rawText.trim();
      if (trimmed === '•' || trimmed === '·') {
        flushSegment();
        continue;
      }
      currentRuns.push(run);
    }
    flushSegment();

    const unclassified: string[] = [];
    for (const seg of segments) {
      if (YTM_DURATION_REGEX.test(seg.text)) {
        durationText = seg.text;
        continue;
      }
      if (YTM_TYPE_LABEL_REGEX.test(seg.text) || YTM_STATS_LABEL_REGEX.test(seg.text)) {
        continue;
      }

      const hasAlbumLink = seg.runs.some((r) => {
        const browseId = r?.navigationEndpoint?.browseEndpoint?.browseId;
        const pageType = getYtmRunPageType(r);
        return (
          pageType === 'MUSIC_PAGE_TYPE_ALBUM' ||
          (typeof browseId === 'string' && browseId.startsWith('MPREb_'))
        );
      });
      if (!albumText && hasAlbumLink) {
        albumText = seg.text;
        continue;
      }

      const hasVerifiedArtistLink = seg.runs.some(
        (r) => getYtmRunPageType(r) === 'MUSIC_PAGE_TYPE_ARTIST'
      );
      const hasUserChannelLink = seg.runs.some(
        (r) => getYtmRunPageType(r) === 'MUSIC_PAGE_TYPE_USER_CHANNEL'
      );
      const hasArtistLink =
        hasVerifiedArtistLink ||
        hasUserChannelLink ||
        seg.runs.some((r) => {
          const browseId = r?.navigationEndpoint?.browseEndpoint?.browseId;
          return typeof browseId === 'string' && browseId.startsWith('UC');
        });
      if (!artistText && hasArtistLink) {
        artistText = seg.text;
        isUserChannelUploader = hasUserChannelLink && !hasVerifiedArtistLink;
        if (!isUserChannelUploader) {
          const seenCredits = new Set<string>();
          for (const r of seg.runs) {
            const runText = typeof r?.text === 'string' ? r.text.trim() : '';
            const browseId = r?.navigationEndpoint?.browseEndpoint?.browseId;
            const pageType = getYtmRunPageType(r);
            const isArtistRun =
              pageType === 'MUSIC_PAGE_TYPE_ARTIST' ||
              (typeof browseId === 'string' &&
                browseId.startsWith('UC') &&
                pageType !== 'MUSIC_PAGE_TYPE_USER_CHANNEL');
            if (!runText || !isArtistRun) continue;
            const key = `${runText.toLowerCase()}::${typeof browseId === 'string' ? browseId : ''}`;
            if (seenCredits.has(key)) continue;
            seenCredits.add(key);
            artistCredits.push({
              name: runText,
              ...(typeof browseId === 'string' && browseId.startsWith('UC')
                ? { id: browseId }
                : {}),
            });
          }
        }
        continue;
      }

      unclassified.push(seg.text);
    }

    if (!artistText && unclassified.length > 0) {
      artistText = unclassified.shift();
    }
    if (!albumText && options?.kind === 'song' && unclassified.length > 0) {
      albumText = unclassified.shift();
    }
  }

  if (options?.kind === 'video' && isUserChannelUploader && artistText) {
    const extractedPerformer = extractPerformerFromVideoTitle(title, artistText);
    if (extractedPerformer) {
      artistText = extractedPerformer;
    }
  }

  const duration = durationText ? parseDurationToSeconds(durationText) : 0;
  const formattedDuration = durationText || formatDurationSeconds(duration);
  const thumbs = renderer?.thumbnail?.musicThumbnailRenderer?.thumbnail?.thumbnails;
  const rawThumb =
    Array.isArray(thumbs) && thumbs.length > 0 ? thumbs[thumbs.length - 1]?.url || '' : '';
  const thumbnailUrl =
    upgradeYtmTrackThumbUrl(rawThumb) || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;

  const candidate: TrackSummary = {
    id: videoId,
    title,
    artist: artistText || 'Artista Desconhecido',
    ...(artistCredits.length > 0 ? { artists: artistCredits } : {}),
    ...(albumText ? { album: albumText } : {}),
    duration,
    formattedDuration,
    thumbnailUrl,
  };

  return isValidMusicTrack(candidate) ? candidate : null;
}

export function parseYtmSearchTracksResponse(
  data: any,
  seenIds: Set<string>,
  options?: { kind?: 'song' | 'video' }
): SearchPageResult {
  const shelves: any[] = [];

  const tabs = data?.contents?.tabbedSearchResultsRenderer?.tabs;
  const firstTab = Array.isArray(tabs) ? tabs[0]?.tabRenderer?.content : undefined;
  const sections = firstTab?.sectionListRenderer?.contents;
  if (Array.isArray(sections)) {
    for (const section of sections) {
      if (section?.musicShelfRenderer) {
        shelves.push(section.musicShelfRenderer);
      }
    }
  }

  if (data?.continuationContents?.musicShelfContinuation) {
    shelves.push(data.continuationContents.musicShelfContinuation);
  }

  const tracks: TrackSummary[] = [];
  let continuationToken: string | null = null;

  for (const shelf of shelves) {
    const nextCont = extractNextContinuation(shelf?.continuations);
    if (nextCont) {
      continuationToken = nextCont;
    }

    const items = Array.isArray(shelf?.contents) ? shelf.contents : [];
    for (const entry of items) {
      const track = parseYtmSearchTrackItem(entry?.musicResponsiveListItemRenderer, options);
      if (track && !seenIds.has(track.id)) {
        seenIds.add(track.id);
        tracks.push(track);
      }
    }
  }

  return { tracks, continuationToken };
}

const QUERY_STOPWORDS = new Set(['de', 'do', 'da', 'dos', 'das', 'the', 'by', 'ft', 'feat', 'part']);

export function extractQueryTokens(query: string): string[] {
  const normalized = normalizeArtistForMatch(query || '');
  if (!normalized) return [];
  const seen = new Set<string>();
  const tokens: string[] = [];
  for (const tok of normalized.split(/\s+/)) {
    if (tok.length < 2 || QUERY_STOPWORDS.has(tok) || seen.has(tok)) continue;
    seen.add(tok);
    tokens.push(tok);
  }
  return tokens;
}

export function computeTrackQueryCoverage(queryTokens: string[], track: TrackSummary): number {
  if (queryTokens.length === 0) return 0;
  const haystack = ` ${normalizeArtistForMatch(`${track.title || ''} ${track.artist || ''}`)} `;
  let matched = 0;
  for (const tok of queryTokens) {
    // Tokens curtos (< 4 chars, ex: "me", "no") exigem palavra inteira para evitar falso positivo por prefixo ("memories", "not")
    const hits =
      tok.length < 4 ? haystack.includes(` ${tok} `) : haystack.includes(` ${tok}`);
    if (hits) {
      matched += 1;
    }
  }
  return matched / queryTokens.length;
}

function isKaraokeOrTributeTrack(track: TrackSummary): boolean {
  return (
    KARAOKE_OR_TRIBUTE_REGEX.test(track.title || '') ||
    KARAOKE_OR_TRIBUTE_REGEX.test(track.artist || '')
  );
}

export function mergeSongFirstResults(
  query: string,
  songs: TrackSummary[],
  videos: TrackSummary[]
): TrackSummary[] {
  const requestedVariants = extractRequestedVariantTokens(query);
  const anySongMatchesVariant =
    requestedVariants.length > 0 &&
    songs.slice(0, 5).some((song) => titleMatchesRequestedVariants(song.title, requestedVariants));
  const promoteByVariant = requestedVariants.length > 0 && !anySongMatchesVariant;

  const queryTokens = extractQueryTokens(query);
  const queryAllowsKaraoke = KARAOKE_OR_TRIBUTE_REGEX.test(query || '');
  const bestTopSongCoverage =
    !promoteByVariant && queryTokens.length >= 3 && songs.length > 0
      ? Math.max(...songs.slice(0, 5).map((s) => computeTrackQueryCoverage(queryTokens, s)))
      : 1;
  const topSongCoverage =
    !promoteByVariant && queryTokens.length >= 3 && songs.length > 0
      ? computeTrackQueryCoverage(queryTokens, songs[0])
      : 1;
  const bestTopVideoCoverage =
    !promoteByVariant && queryTokens.length >= 3 && videos.length > 0
      ? Math.max(
          0,
          ...videos
            .slice(0, 5)
            .filter((v) => queryAllowsKaraoke || !isKaraokeOrTributeTrack(v))
            .map((v) => computeTrackQueryCoverage(queryTokens, v))
        )
      : 0;
  const topVideoCoverage =
    !promoteByVariant &&
    queryTokens.length >= 3 &&
    videos.length > 0 &&
    (queryAllowsKaraoke || !isKaraokeOrTributeTrack(videos[0]))
      ? computeTrackQueryCoverage(queryTokens, videos[0])
      : 0;
  const hasStrongAbsoluteVideoRelevance =
    bestTopSongCoverage < 0.75 && bestTopVideoCoverage >= 0.75;
  const hasClearRelativeVideoLead =
    bestTopSongCoverage < 0.75 &&
    topSongCoverage < 0.5 &&
    topVideoCoverage >= 0.6 &&
    topVideoCoverage - topSongCoverage >= 0.25;
  const promoteByRelevance =
    !promoteByVariant &&
    queryTokens.length >= 3 &&
    songs.length > 0 &&
    videos.length > 0 &&
    (hasStrongAbsoluteVideoRelevance || hasClearRelativeVideoLead);

  const merged: TrackSummary[] = [];
  const seenIds = new Set<string>();
  const songSignatures = new Set<string>();

  const pushUnique = (track: TrackSummary, recordSignature: boolean) => {
    if (!track?.id || seenIds.has(track.id)) return;
    seenIds.add(track.id);
    if (recordSignature) {
      const sig = buildSongSignature(track);
      if (sig) songSignatures.add(sig);
    }
    merged.push(track);
  };

  if (promoteByVariant) {
    const matchingVideos: TrackSummary[] = [];
    const otherVideos: TrackSummary[] = [];
    for (const video of videos) {
      if (titleMatchesRequestedVariants(video.title, requestedVariants)) {
        matchingVideos.push(video);
      } else {
        otherVideos.push(video);
      }
    }

    for (const video of matchingVideos) {
      pushUnique(video, false);
    }
    for (const song of songs) {
      pushUnique(song, true);
    }
    for (const video of otherVideos) {
      if (!video?.id || seenIds.has(video.id)) continue;
      const sig = buildSongSignature(video);
      if (sig && songSignatures.has(sig)) continue;
      pushUnique(video, false);
    }
    return merged;
  }

  if (promoteByRelevance) {
    const promotedVideos: TrackSummary[] = [];
    const otherVideos: TrackSummary[] = [];
    const minVideoCov = hasStrongAbsoluteVideoRelevance ? 0.75 : 0.6;
    videos.forEach((video, idx) => {
      const cov = computeTrackQueryCoverage(queryTokens, video);
      const blockedKaraoke = !queryAllowsKaraoke && isKaraokeOrTributeTrack(video);
      if (!blockedKaraoke && (cov >= minVideoCov || (idx === 0 && cov >= 0.5))) {
        promotedVideos.push(video);
      } else {
        otherVideos.push(video);
      }
    });

    for (const video of promotedVideos) {
      pushUnique(video, false);
    }
    for (const song of songs) {
      pushUnique(song, true);
    }
    for (const video of otherVideos) {
      if (!video?.id || seenIds.has(video.id)) continue;
      const sig = buildSongSignature(video);
      if (sig && songSignatures.has(sig)) continue;
      pushUnique(video, false);
    }
    return merged;
  }

  for (const song of songs) {
    pushUnique(song, true);
  }
  for (const video of videos) {
    if (!video?.id || seenIds.has(video.id)) continue;
    const sig = buildSongSignature(video);
    if (sig && songSignatures.has(sig)) continue;
    pushUnique(video, false);
  }

  return merged;
}

export function parseYouTubeMusicArtistsResponse(
  data: any,
  limit: number = DEFAULT_ARTIST_SEARCH_LIMIT
): ArtistSearchResult[] {
  const tabs = data?.contents?.tabbedSearchResultsRenderer?.tabs;
  const firstTab = Array.isArray(tabs) ? tabs[0]?.tabRenderer?.content : undefined;
  const sections = firstTab?.sectionListRenderer?.contents;
  if (!Array.isArray(sections)) return [];

  const artists: ArtistSearchResult[] = [];
  const seenIds = new Set<string>();
  const seenNames = new Set<string>();

  for (const section of sections) {
    const items = section?.musicShelfRenderer?.contents;
    if (!Array.isArray(items)) continue;

    for (const entry of items) {
      if (artists.length >= limit) return artists;
      const renderer = entry?.musicResponsiveListItemRenderer;
      if (!renderer) continue;

      const browseId = renderer?.navigationEndpoint?.browseEndpoint?.browseId;
      const name =
        renderer?.flexColumns?.[0]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs?.[0]?.text?.trim();
      if (!browseId || typeof browseId !== 'string' || !browseId.startsWith('UC') || !name) {
        continue;
      }

      const normName = name.toLowerCase();
      if (seenIds.has(browseId) || seenNames.has(normName)) continue;

      const subRuns =
        renderer?.flexColumns?.[1]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs;
      const subtitle = Array.isArray(subRuns)
        ? subRuns.map((r: any) => r?.text || '').join('').trim()
        : undefined;

      const thumbs = renderer?.thumbnail?.musicThumbnailRenderer?.thumbnail?.thumbnails;
      const rawThumb =
        Array.isArray(thumbs) && thumbs.length > 0 ? thumbs[thumbs.length - 1]?.url || '' : '';

      seenIds.add(browseId);
      seenNames.add(normName);
      artists.push({
        id: browseId,
        name,
        subtitle: subtitle || undefined,
        thumbnailUrl: upgradeArtistThumbUrl(rawThumb),
      });
    }
  }

  return artists;
}

export function extractVideoRendererTrack(v: any): TrackSummary | null {
  if (!v || !v.videoId) return null;
  const title = v.title?.runs?.[0]?.text || v.title?.simpleText || 'Faixa Desconhecida';
  const artist =
    v.longBylineText?.runs?.[0]?.text ||
    v.shortBylineText?.runs?.[0]?.text ||
    v.ownerText?.runs?.[0]?.text ||
    'Artista Desconhecido';
  const durationText =
    v.lengthText?.runs?.[0]?.text || v.lengthText?.simpleText || '0:00';
  const durationSec = parseDurationToSeconds(durationText);
  const thumb =
    v.thumbnail?.thumbnails?.[0]?.url ||
    `https://i.ytimg.com/vi/${v.videoId}/hqdefault.jpg`;

  return {
    id: v.videoId,
    title,
    artist,
    duration: durationSec,
    formattedDuration: durationText,
    thumbnailUrl: thumb,
  };
}

export function extractNextContinuation(continuations: unknown): string | null {
  if (!Array.isArray(continuations)) return null;
  for (const entry of continuations) {
    const token = (entry as any)?.nextContinuationData?.continuation;
    if (typeof token === 'string' && token) return token;
  }
  return null;
}

export function parseInnerTubeSearchResponse(
  data: any,
  seenIds: Set<string>
): SearchPageResult {
  const itemSectionCont = data?.continuationContents?.itemSectionContinuation;
  const containerSections: any[] = [
    ...(data?.contents?.sectionListRenderer?.contents || []),
    ...(data?.continuationContents?.sectionListContinuation?.contents || []),
    ...(itemSectionCont ? [{ itemSectionRenderer: itemSectionCont }] : []),
  ];

  const commands = Array.isArray(data?.onResponseReceivedCommands)
    ? data.onResponseReceivedCommands
    : [];
  for (const cmd of commands) {
    const appendItems = cmd?.appendContinuationItemsAction?.continuationItems;
    const reloadItems = cmd?.reloadContinuationItemsCommand?.continuationItems;
    if (Array.isArray(appendItems)) containerSections.push(...appendItems);
    if (Array.isArray(reloadItems)) containerSections.push(...reloadItems);
  }

  const tracks: TrackSummary[] = [];
  let continuationToken: string | null =
    extractNextContinuation(data?.contents?.sectionListRenderer?.continuations) ||
    extractNextContinuation(data?.continuationContents?.sectionListContinuation?.continuations);

  for (const section of containerSections) {
    const directCont =
      section?.continuationItemRenderer?.continuationEndpoint?.continuationCommand?.token ||
      extractNextContinuation(section?.itemSectionRenderer?.continuations);
    if (typeof directCont === 'string' && directCont) {
      continuationToken = directCont;
    }

    const directTrack = extractVideoRendererTrack(
      section?.compactVideoRenderer || section?.videoRenderer
    );
    if (directTrack && !seenIds.has(directTrack.id)) {
      seenIds.add(directTrack.id);
      tracks.push(directTrack);
    }

    const items = section?.itemSectionRenderer?.contents || [];
    for (const item of items) {
      const cont =
        item?.continuationItemRenderer?.continuationEndpoint?.continuationCommand?.token;
      if (typeof cont === 'string' && cont) {
        continuationToken = cont;
      }

      const track = extractVideoRendererTrack(
        item?.compactVideoRenderer || item?.videoRenderer
      );
      if (track && !seenIds.has(track.id)) {
        seenIds.add(track.id);
        tracks.push(track);
      }
    }
  }

  return { tracks, continuationToken };
}

export function parsePipedItems(rawItems: unknown[], seenIds: Set<string>): TrackSummary[] {
  const tracks: TrackSummary[] = [];
  for (const item of rawItems) {
    if (!item || typeof item !== 'object') continue;
    const typedItem = item as PipedSearchItem;
    if (typedItem.type && typedItem.type !== 'stream') continue;

    const videoId = extractVideoId(typedItem.url);
    if (!videoId || videoId.length < 5 || seenIds.has(videoId)) continue;

    seenIds.add(videoId);
    const durationSec = parseDurationToSeconds(typedItem.duration);
    tracks.push({
      id: videoId,
      title: typedItem.title || 'Faixa Desconhecida',
      artist: typedItem.uploaderName || 'Artista Desconhecido',
      duration: durationSec,
      formattedDuration: formatDurationSeconds(durationSec),
      thumbnailUrl: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
    });
  }
  return tracks;
}

export function parseInvidiousItems(rawData: unknown[], seenIds: Set<string>): TrackSummary[] {
  const tracks: TrackSummary[] = [];
  for (const item of rawData) {
    if (!item || typeof item !== 'object') continue;
    const invItem = item as {
      videoId?: string;
      title?: string;
      author?: string;
      lengthSeconds?: number;
    };

    if (!invItem.videoId || seenIds.has(invItem.videoId)) continue;
    seenIds.add(invItem.videoId);
    const durationSec = invItem.lengthSeconds || 0;
    tracks.push({
      id: invItem.videoId,
      title: invItem.title || 'Faixa Desconhecida',
      artist: invItem.author || 'Artista Desconhecido',
      duration: durationSec,
      formattedDuration: formatDurationSeconds(durationSec),
      thumbnailUrl: `https://i.ytimg.com/vi/${invItem.videoId}/hqdefault.jpg`,
    });
  }
  return tracks;
}
