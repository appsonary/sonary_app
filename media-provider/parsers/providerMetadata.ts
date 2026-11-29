/**
 * Regras de normalização e reconciliação de metadados específicas do provedor
 * (YouTube / YouTube Music / Piped / Invidious: Art Tracks, canais "- Topic", VEVO e Content ID).
 */

import { AudioStreamResult, ReconciledStreamMetadata } from '../../services/mediaProvider';
import {
  COLLAB_TAIL_REGEX,
  extractTrackMetadata,
  isGenericArtistName,
  OFFICIAL_TITLE_TAG_REGEX,
  TITLE_DASH_SEPARATOR_REGEX,
} from '../../services/trackMetadata';

const SYNTHETIC_TOPIC_CHANNEL_REGEX =
  /^(?:release|various artists|v[aá]rios artistas)\s*-\s*topic$/i;
const ART_TRACK_HEADER_REGEX = /^(?:provided to youtube by |fornecido ao youtube por )/i;
const ART_TRACK_DOT_SPLIT_REGEX = /\s+·\s+/;
const TOPIC_SUFFIX_REGEX = /\s*-\s*topic$/i;
const TOPIC_OR_VEVO_SUFFIX_REGEX =
  /\s*(?:[\(\[]\s*(?:vevo|topic)\s*[\)\]]|-\s*topic|vevo)$/i;
const PROVIDER_SESSION_VERSION_SUFFIX_REGEX =
  /^(?:a colors show|colors show|tiny desk(?:\s+concert)?|live lounge)$/i;
const PROVIDER_CHANNEL_DECORATION_REGEX =
  /\s*(?:-\s*topic|vevo|official(?:\s+(?:channel|music|artist|audio|video))?|oficial|music)$/i;

export const KARAOKE_OR_TRIBUTE_REGEX =
  /\b(?:karaoke|instrumental|tribute|tributo|piano\s+karaoke|sing\s+king|sing2piano)\b/i;

const NON_PERFORMER_LABEL_REGEX =
  /\b(?:bbc\s+radio|live\s+lounge|colors\s+show|tiny\s+desk|npr\s+music|vevo|official|lyrics?|lyric\s+video|music\s+video|visualizer|full\s+album|playlist|slowed|reverb|nightcore|sped\s*up|mashup|records?|entertainment|cover\s+music|channel|uploads?)\b/i;

const VIDEO_UPLOAD_OR_SESSION_TITLE_REGEX =
  /(?:\((?:[^)]*\b(?:visual(?:izer)?|lyrics?|lyric\s+video|audio|video|official|hd|4k|hq|slowed|reverb|sped\s*up|nightcore|8d|cover|live|ao\s*vivo|acoustic|ac[uú]stico|remix|mashup|edit|unreleased|legendado|tradu[cç][aã]o|clipe|session|unplugged)\b[^)]*)\)|\[(?:[^\]]*\b(?:visual(?:izer)?|lyrics?|lyric\s+video|audio|video|official|hd|4k|hq|slowed|reverb|sped\s*up|nightcore|8d|cover|live|ao\s*vivo|acoustic|ac[uú]stico|remix|mashup|edit|unreleased|legendado|tradu[cç][aã]o|clipe|session|unplugged)\b[^\]]*)\]|\|\s*[^|]+$|\b(?:live\s+lounge|colors\s+show|tiny\s+desk|npr\s+music|cover)\b)/i;

const PARENTHETICAL_COLLAB_REGEX =
  /(?:\((?:feat\.?|ft\.?|part\.?)\s+([^)]+)\)|\[(?:feat\.?|ft\.?|part\.?)\s+([^\]]+)\])/i;

const TITLE_QUERY_STOPWORDS = new Set([
  'de',
  'do',
  'da',
  'dos',
  'das',
  'the',
  'by',
  'ft',
  'feat',
  'part',
]);

export interface PreferredTrackArtistContext {
  trackTitle?: string | null;
  streamTitle?: string | null;
  streamAuthor?: string | null;
  isOfficialArtTrack?: boolean;
}

export interface PreferredTrackTitleContext {
  trackArtist?: string | null;
  streamAuthor?: string | null;
  isOfficialArtTrack?: boolean;
  query?: string | null;
}

/**
 * Identifica nomes genéricos de artista incluindo canais sintéticos auto-gerados pelo YouTube
 * (como "Release - Topic" e "Various Artists - Topic").
 */
export function isProviderGenericArtistName(name?: string | null): boolean {
  if (isGenericArtistName(name)) return true;
  const trimmed = (name || '').trim();
  return SYNTHETIC_TOPIC_CHANNEL_REGEX.test(trimmed);
}

/**
 * Normaliza rótulos de artista removendo decoradores específicos do YouTube ("- Topic", "VEVO", "(VEVO)", "[Topic]")
 * e descartando canais sintéticos ("Release - Topic").
 */
export function normalizeProviderArtistLabel(raw?: string | null): string {
  const trimmed = (raw || '').trim();
  if (!trimmed || SYNTHETIC_TOPIC_CHANNEL_REGEX.test(trimmed)) return '';
  return trimmed.replace(TOPIC_OR_VEVO_SUFFIX_REGEX, '').trim();
}

/**
 * Identifica sufixos de sessão/programa específicos do ecossistema YouTube que não devem virar nome de artista.
 */
export function isProviderVersionSuffix(suffix?: string | null): boolean {
  const trimmed = (suffix || '').trim();
  return Boolean(trimmed && PROVIDER_SESSION_VERSION_SUFFIX_REGEX.test(trimmed));
}

function normalizeArtistIdentity(value: string): { spaced: string; compact: string } {
  const stripped = (value || '')
    .replace(COLLAB_TAIL_REGEX, '')
    .replace(PROVIDER_CHANNEL_DECORATION_REGEX, '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[.,'"`’\-–—_/\\()[\]&+!?]/g, ' ')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
  return {
    spaced: stripped,
    compact: stripped.replace(/\s+/g, ''),
  };
}

function matchesChannelArtist(candidate: string, channelArtist: string): boolean {
  if (!candidate || !channelArtist || isProviderGenericArtistName(channelArtist)) {
    return false;
  }
  const candLead = candidate.split(/,|&/)[0].trim();
  const c = normalizeArtistIdentity(candLead);
  const ch = normalizeArtistIdentity(channelArtist);
  if (!c.spaced || !ch.spaced) return false;
  if (c.spaced === ch.spaced) return true;
  if (c.compact.length >= 5 && c.compact === ch.compact) return true;
  return false;
}

function hasExternalUploadOrSessionSignal(
  rawTitle?: string | null,
  rawAuthor?: string | null
): boolean {
  return (
    VIDEO_UPLOAD_OR_SESSION_TITLE_REGEX.test(rawTitle || '') ||
    NON_PERFORMER_LABEL_REGEX.test(rawAuthor || '')
  );
}

function normalizeTitleForOverlap(value: string): string {
  return (value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[.,'"`’\-–—_/\\()[\]&+!?|:]/g, ' ')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

function titlesReferToSameSong(
  trackTitle?: string | null,
  streamTitle?: string | null,
  streamAuthor?: string | null
): boolean {
  const trackClean = normalizeTitleForOverlap(
    extractTrackMetadata(trackTitle || '', '').cleanTitle || trackTitle || ''
  );
  const streamClean = normalizeTitleForOverlap(
    extractTrackMetadata(streamTitle || '', streamAuthor || undefined).cleanTitle ||
      streamTitle ||
      ''
  );
  if (!trackClean || !streamClean) return false;
  if (trackClean === streamClean) return true;
  return (
    (trackClean.length >= 4 && streamClean.includes(trackClean)) ||
    (streamClean.length >= 4 && trackClean.includes(streamClean))
  );
}

function extractTitleQueryTokens(query?: string | null): string[] {
  const normalized = normalizeTitleForOverlap(query || '');
  if (!normalized) return [];
  const seen = new Set<string>();
  const tokens: string[] = [];
  for (const tok of normalized.split(/\s+/)) {
    if (tok.length < 2 || TITLE_QUERY_STOPWORDS.has(tok) || seen.has(tok)) continue;
    seen.add(tok);
    tokens.push(tok);
  }
  return tokens;
}

function countQueryTokenMatches(queryTokens: string[], text: string): number {
  const haystack = ` ${normalizeTitleForOverlap(text)} `;
  let matched = 0;
  for (const tok of queryTokens) {
    const hits = tok.length < 4 ? haystack.includes(` ${tok} `) : haystack.includes(` ${tok}`);
    if (hits) matched += 1;
  }
  return matched;
}

/**
 * Extrai o(s) artista(s) reais a partir da shortDescription padrão de Art Tracks do YouTube:
 *   Provided to YouTube by <Distribuidora>
 *   <Título> · <Artista 1> [· <Artista 2> ...]
 */
export function extractArtTrackArtistFromDescription(
  description?: string | null,
  trackTitle?: string | null
): string | null {
  if (!description || typeof description !== 'string') return null;

  const lines = description
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  if (lines.length < 2 || !ART_TRACK_HEADER_REGEX.test(lines[0])) {
    return null;
  }

  const creditsLine = lines[1];
  if (!ART_TRACK_DOT_SPLIT_REGEX.test(creditsLine)) {
    return null;
  }

  let rawArtists: string[];
  const trimmedTitle = (trackTitle || '').trim();
  let matchedTitlePrefix = false;

  if (trimmedTitle) {
    const escapedTitle = trimmedTitle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const prefixRegex = new RegExp(`^${escapedTitle}\\s+·\\s+`, 'i');
    const match = creditsLine.match(prefixRegex);
    if (match) {
      matchedTitlePrefix = true;
      rawArtists = creditsLine.slice(match[0].length).split(ART_TRACK_DOT_SPLIT_REGEX);
    } else {
      rawArtists = creditsLine.split(ART_TRACK_DOT_SPLIT_REGEX).slice(1);
    }
  } else {
    rawArtists = creditsLine.split(ART_TRACK_DOT_SPLIT_REGEX).slice(1);
  }

  if (!matchedTitlePrefix && rawArtists.length === 0) {
    return null;
  }

  const seen = new Set<string>();
  const artists: string[] = [];
  for (const part of rawArtists) {
    const cleaned = part.trim();
    if (!cleaned || isProviderGenericArtistName(cleaned) || /^release$/i.test(cleaned)) {
      continue;
    }
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    artists.push(cleaned);
  }

  return artists.length > 0 ? artists.join(', ') : null;
}

/**
 * Identifica se a descrição pertence a um Art Track oficial auto-gerado do YouTube Music
 * ("Provided to YouTube by ..." / "Fornecido ao YouTube por ...").
 */
export function isOfficialArtTrackDescription(description?: string | null): boolean {
  if (!description || typeof description !== 'string') return false;
  const firstLine = description
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  return Boolean(firstLine && ART_TRACK_HEADER_REGEX.test(firstLine));
}

/**
 * Extrai o intérprete real a partir de títulos estruturados ("Intérprete - Música")
 * de vídeos/covers/sessões/fan-uploads, rejeitando karaokês, canais curadores e siglas ambíguas.
 */
export function extractPerformerFromVideoTitle(
  rawTitle?: string | null,
  rawAuthor?: string | null
): string | null {
  const title = (rawTitle || '').trim();
  if (!title || !TITLE_DASH_SEPARATOR_REGEX.test(title)) return null;
  if (KARAOKE_OR_TRIBUTE_REGEX.test(title) || KARAOKE_OR_TRIBUTE_REGEX.test(rawAuthor || '')) {
    return null;
  }

  const meta = extractTrackMetadata(title, rawAuthor || undefined);
  const candidate = (meta.primaryArtist || '').trim();
  if (!candidate || /^artista$/i.test(candidate) || isProviderGenericArtistName(candidate)) {
    return null;
  }
  if (candidate.length < 2 || candidate.length > 50 || candidate.split(/\s+/).length > 6) {
    return null;
  }
  if (NON_PERFORMER_LABEL_REGEX.test(candidate) || KARAOKE_OR_TRIBUTE_REGEX.test(candidate)) {
    return null;
  }

  const cleanedAuthor = normalizeProviderArtistLabel(rawAuthor);
  if (candidate.length < 3 && (!cleanedAuthor || !matchesChannelArtist(candidate, cleanedAuthor))) {
    return null;
  }

  return candidate;
}

/**
 * Resolve o melhor nome de artista a partir do payload de stream (/player, Piped ou Invidious).
 */
export function resolveStreamArtist(
  rawAuthor?: string | null,
  rawTitle?: string | null,
  rawDescription?: string | null
): string {
  const fromDescription = extractArtTrackArtistFromDescription(rawDescription, rawTitle);
  if (fromDescription) {
    return fromDescription;
  }

  const trimmedAuthor = (rawAuthor || '').trim();
  const cleanedAuthor = trimmedAuthor.replace(TOPIC_SUFFIX_REGEX, '').trim();

  if (!isOfficialArtTrackDescription(rawDescription)) {
    const fromTitle = extractPerformerFromVideoTitle(rawTitle, rawAuthor);
    const authorIsGeneric = !cleanedAuthor || isProviderGenericArtistName(trimmedAuthor);
    if (
      fromTitle &&
      (authorIsGeneric ||
        (!matchesChannelArtist(fromTitle, cleanedAuthor) &&
          hasExternalUploadOrSessionSignal(rawTitle, rawAuthor)))
    ) {
      return fromTitle;
    }
  }

  if (!trimmedAuthor || isProviderGenericArtistName(trimmedAuthor)) {
    return 'Artista Desconhecido';
  }

  if (!cleanedAuthor || isProviderGenericArtistName(cleanedAuthor)) {
    return 'Artista Desconhecido';
  }

  return cleanedAuthor;
}

/**
 * Preserva o artista válido da faixa de origem (busca/YTM/playlist) contra regressões do /player,
 * mas auto-cura artistas genéricos ("Release - Topic", "Artista Desconhecido"), limpa "- Topic"
 * e reconcilia covers/sessões em que o Content ID do YTM substituiu o intérprete real.
 */
export function pickPreferredTrackArtist(
  trackArtist?: string | null,
  streamArtist?: string | null,
  context?: PreferredTrackArtistContext
): string {
  const trimmedTrack = (trackArtist || '').trim();
  const trimmedStream = (streamArtist || '').trim();
  const hasValidTrack = Boolean(trimmedTrack) && !isProviderGenericArtistName(trimmedTrack);
  const hasValidStream = Boolean(trimmedStream) && !isProviderGenericArtistName(trimmedStream);

  if (hasValidTrack) {
    if (context && !context.isOfficialArtTrack && context.streamTitle) {
      const titlePerformer = extractPerformerFromVideoTitle(
        context.streamTitle,
        context.streamAuthor
      );
      const cleanedStreamAuthor = (context.streamAuthor || '').trim();
      const uploaderDiffersFromTrack = Boolean(
        cleanedStreamAuthor && !matchesChannelArtist(trimmedTrack, cleanedStreamAuthor)
      );
      const fanUploadMatchesChannel = Boolean(
        cleanedStreamAuthor &&
          matchesChannelArtist(trimmedTrack, cleanedStreamAuthor) &&
          hasExternalUploadOrSessionSignal(context.streamTitle, context.streamAuthor)
      );
      if (
        titlePerformer &&
        (uploaderDiffersFromTrack || fanUploadMatchesChannel) &&
        !matchesChannelArtist(titlePerformer, trimmedTrack) &&
        (!context.trackTitle ||
          titlesReferToSameSong(context.trackTitle, context.streamTitle, context.streamAuthor))
      ) {
        return titlePerformer;
      }
    }

    if (
      TOPIC_SUFFIX_REGEX.test(trimmedTrack) &&
      hasValidStream &&
      !TOPIC_SUFFIX_REGEX.test(trimmedStream)
    ) {
      return trimmedStream;
    }
    return trimmedTrack;
  }

  if (hasValidStream) {
    return trimmedStream;
  }

  if (trimmedTrack && !SYNTHETIC_TOPIC_CHANNEL_REGEX.test(trimmedTrack)) {
    return trimmedTrack;
  }
  if (trimmedStream && !SYNTHETIC_TOPIC_CHANNEL_REGEX.test(trimmedStream)) {
    return trimmedStream;
  }
  return 'Artista Desconhecido';
}

/**
 * Restaura o título real publicado de vídeos musicais quando o Content ID do YTM
 * sobrescreveu o título (ex.: injetou "(part. Dosseh)" ou apagou "| A COLORS SHOW"),
 * preservando Art Tracks oficiais, canais do próprio artista e títulos já limpos.
 */
export function pickPreferredTrackTitle(
  trackTitle?: string | null,
  streamTitle?: string | null,
  context?: PreferredTrackTitleContext
): string {
  const trimmedTrack = (trackTitle || '').trim();
  const trimmedStream = (streamTitle || '').trim();

  if (!trimmedTrack) {
    return trimmedStream || 'Faixa Desconhecida';
  }
  if (!trimmedStream || context?.isOfficialArtTrack === true) {
    return trimmedTrack;
  }
  if (trimmedTrack.toLowerCase() === trimmedStream.toLowerCase()) {
    return trimmedTrack;
  }

  const cleanedStreamAuthor = (context?.streamAuthor || '').trim();
  if (!cleanedStreamAuthor || matchesChannelArtist(context?.trackArtist || '', cleanedStreamAuthor)) {
    return trimmedTrack;
  }

  const streamNormPadded = ` ${normalizeTitleForOverlap(trimmedStream)} `;
  const collabMatch = trimmedTrack.match(PARENTHETICAL_COLLAB_REGEX);
  const collabGuestNorm = collabMatch
    ? normalizeTitleForOverlap(collabMatch[1] || collabMatch[2] || '')
    : '';
  const hasSpuriousCollab = Boolean(
    collabGuestNorm.length >= 2 && !streamNormPadded.includes(` ${collabGuestNorm} `)
  );

  let hasSuperiorQueryCoverage = false;
  const queryTokens = extractTitleQueryTokens(context?.query);
  if (queryTokens.length >= 3) {
    const trackMatches = countQueryTokenMatches(
      queryTokens,
      `${trimmedTrack} ${context?.trackArtist || ''}`
    );
    const streamMatches = countQueryTokenMatches(
      queryTokens,
      `${trimmedStream} ${context?.trackArtist || ''}`
    );
    const extraMatches = streamMatches - trackMatches;
    hasSuperiorQueryCoverage =
      extraMatches >= 2 || extraMatches / queryTokens.length >= 0.25;
  }

  if (!hasSpuriousCollab && !hasSuperiorQueryCoverage) {
    return trimmedTrack;
  }

  const trackWithoutCollab = trimmedTrack.replace(COLLAB_TAIL_REGEX, '').trim();
  const sameSong =
    titlesReferToSameSong(trimmedTrack, trimmedStream, cleanedStreamAuthor) ||
    (hasSpuriousCollab &&
      Boolean(trackWithoutCollab) &&
      titlesReferToSameSong(trackWithoutCollab, trimmedStream, cleanedStreamAuthor));
  if (!sameSong) {
    return trimmedTrack;
  }

  const cleanedStream = trimmedStream.replace(OFFICIAL_TITLE_TAG_REGEX, '').trim() || trimmedStream;
  const dashParts = cleanedStream.split(TITLE_DASH_SEPARATOR_REGEX);
  if (dashParts.length >= 2) {
    const leftSide = dashParts[0].trim();
    const rightSide = dashParts.slice(1).join(' - ').trim();
    if (
      leftSide &&
      rightSide &&
      context?.trackArtist &&
      matchesChannelArtist(leftSide, context.trackArtist)
    ) {
      return rightSide;
    }
  }

  return cleanedStream;
}

/**
 * Reconcilia artista e título da faixa com o payload de stream do provedor.
 */
export function reconcileProviderStreamMetadata(
  track: { title?: string | null; artist?: string | null },
  stream: Pick<AudioStreamResult, 'title' | 'artist' | 'rawAuthor' | 'isOfficialArtTrack'>
): ReconciledStreamMetadata {
  const resolvedArtist = pickPreferredTrackArtist(track.artist, stream.artist, {
    trackTitle: track.title,
    streamTitle: stream.title,
    streamAuthor: stream.rawAuthor,
    isOfficialArtTrack: stream.isOfficialArtTrack,
  });
  const resolvedTitle = pickPreferredTrackTitle(track.title, stream.title, {
    trackArtist: resolvedArtist,
    streamAuthor: stream.rawAuthor,
    isOfficialArtTrack: stream.isOfficialArtTrack,
  });
  const artistChanged =
    Boolean(resolvedArtist) &&
    resolvedArtist !== track.artist &&
    !isProviderGenericArtistName(resolvedArtist);
  const titleChanged = Boolean(resolvedTitle && resolvedTitle !== track.title);

  return {
    title: resolvedTitle || stream.title || 'Faixa Desconhecida',
    artist: resolvedArtist,
    artistChanged,
    titleChanged,
  };
}
