/**
 * Helpers puros de domínio para normalização de metadados, duração e filtragem de faixas musicais.
 * Sem dependências de rede, armazenamento ou provedores externos.
 */

export interface TrackLike {
  id: string;
  title: string;
  artist: string;
  duration: number;
}

export interface ExtractedTrackMetadata {
  primaryArtist: string;
  secondaryArtist?: string;
  cleanTitle: string;
}

export interface DominantArtistInference {
  name: string;
  count: number;
  total: number;
  ratio: number;
}

const DOMINANT_ARTIST_SAMPLE_SIZE = 12;
const DOMINANT_ARTIST_MIN_COUNT = 3;
const DOMINANT_ARTIST_MIN_RATIO = 0.35;
const GENERIC_ARTIST_NAME_REGEX =
  /^(?:artista(?:\s+desconhecido)?|unknown(?:\s+artist)?|various artists|v[aá]rios artistas)$/i;
const SYNTHETIC_TOPIC_CHANNEL_REGEX =
  /^(?:release|various artists|v[aá]rios artistas)\s*-\s*topic$/i;
const ART_TRACK_HEADER_REGEX = /^(?:provided to youtube by |fornecido ao youtube por )/i;
const ART_TRACK_DOT_SPLIT_REGEX = /\s+·\s+/;
const TOPIC_SUFFIX_REGEX = /\s*-\s*topic$/i;
const TITLE_DASH_SEPARATOR_REGEX = /\s+[-–—]\s+/;

/**
 * Identifica nomes genéricos de artista e canais sintéticos auto-gerados pelo YouTube
 * (como "Release - Topic" e "Various Artists - Topic") antes da remoção de "- Topic".
 */
export function isGenericArtistName(name?: string | null): boolean {
  if (!name || typeof name !== 'string') return true;
  const trimmed = name.trim();
  if (!trimmed) return true;
  return GENERIC_ARTIST_NAME_REGEX.test(trimmed) || SYNTHETIC_TOPIC_CHANNEL_REGEX.test(trimmed);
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
    if (!cleaned || isGenericArtistName(cleaned) || /^release$/i.test(cleaned)) {
      continue;
    }
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    artists.push(cleaned);
  }

  return artists.length > 0 ? artists.join(', ') : null;
}

export interface PreferredTrackArtistContext {
  trackTitle?: string | null;
  streamTitle?: string | null;
  streamAuthor?: string | null;
  isOfficialArtTrack?: boolean;
}

export const KARAOKE_OR_TRIBUTE_REGEX =
  /\b(?:karaoke|instrumental|tribute|tributo|piano\s+karaoke|sing\s+king|sing2piano)\b/i;

const NON_PERFORMER_LABEL_REGEX =
  /\b(?:bbc\s+radio|live\s+lounge|colors\s+show|tiny\s+desk|npr\s+music|vevo|official|lyrics?|lyric\s+video|music\s+video|visualizer|full\s+album|playlist|slowed|reverb|nightcore|sped\s*up|mashup|records?|entertainment|cover\s+music|channel|uploads?)\b/i;

const VIDEO_UPLOAD_OR_SESSION_TITLE_REGEX =
  /(?:\((?:[^)]*\b(?:visual(?:izer)?|lyrics?|lyric\s+video|audio|video|official|hd|4k|hq|slowed|reverb|sped\s*up|nightcore|8d|cover|live|ao\s*vivo|acoustic|ac[uú]stico|remix|mashup|edit|unreleased|legendado|tradu[cç][aã]o|clipe|session|unplugged)\b[^)]*)\)|\[(?:[^\]]*\b(?:visual(?:izer)?|lyrics?|lyric\s+video|audio|video|official|hd|4k|hq|slowed|reverb|sped\s*up|nightcore|8d|cover|live|ao\s*vivo|acoustic|ac[uú]stico|remix|mashup|edit|unreleased|legendado|tradu[cç][aã]o|clipe|session|unplugged)\b[^\]]*)\]|\|\s*[^|]+$|\b(?:live\s+lounge|colors\s+show|tiny\s+desk|npr\s+music|cover)\b)/i;

function hasExternalUploadOrSessionSignal(
  rawTitle?: string | null,
  rawAuthor?: string | null
): boolean {
  return (
    VIDEO_UPLOAD_OR_SESSION_TITLE_REGEX.test(rawTitle || '') ||
    NON_PERFORMER_LABEL_REGEX.test(rawAuthor || '')
  );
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
  if (!candidate || /^artista$/i.test(candidate) || isGenericArtistName(candidate)) {
    return null;
  }
  if (candidate.length < 2 || candidate.length > 50 || candidate.split(/\s+/).length > 6) {
    return null;
  }
  if (NON_PERFORMER_LABEL_REGEX.test(candidate) || KARAOKE_OR_TRIBUTE_REGEX.test(candidate)) {
    return null;
  }

  const cleanedAuthor = rawAuthor ? stripChannelDecorators(rawAuthor) : '';
  if (candidate.length < 3 && (!cleanedAuthor || !matchesChannelArtist(candidate, cleanedAuthor))) {
    return null;
  }

  return candidate;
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
    const authorIsGeneric = !cleanedAuthor || isGenericArtistName(trimmedAuthor);
    if (
      fromTitle &&
      (authorIsGeneric ||
        (!matchesChannelArtist(fromTitle, cleanedAuthor) &&
          hasExternalUploadOrSessionSignal(rawTitle, rawAuthor)))
    ) {
      return fromTitle;
    }
  }

  if (!trimmedAuthor || isGenericArtistName(trimmedAuthor)) {
    return 'Artista Desconhecido';
  }

  if (!cleanedAuthor || isGenericArtistName(cleanedAuthor)) {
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
  const hasValidTrack = Boolean(trimmedTrack) && !isGenericArtistName(trimmedTrack);
  const hasValidStream = Boolean(trimmedStream) && !isGenericArtistName(trimmedStream);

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

export interface PreferredTrackTitleContext {
  trackArtist?: string | null;
  streamAuthor?: string | null;
  isOfficialArtTrack?: boolean;
  query?: string | null;
}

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

const NON_MUSIC_HASHTAG_REGEX =
  /(?:^|\s)#(?:shorts?|fy|fyp|viral|preppy|nflop\w*|vertiy|edit|tiktok|roblox|meme|status|trend|humor|gameplay|freefire|clips?)\b/i;

const NON_MUSIC_TITLE_PHRASE_REGEX =
  /^(?:coloque nos coment[aá]rios|duvido todos comentarem|vou ficar off|pov\s*:|quando voc[eê]\s)/i;

const VERSION_SUFFIX_ONLY_REGEX =
  /^(?:original mix|radio edit|extended mix|club mix|remix|ao vivo|live(?:\s+.*)?|acoustic|ac[uú]stico|instrumental|remaster(?:ed)?(?:\s+.*)?|version|demo|bonus track|a colors show|colors show|tiny desk(?:\s+concert)?|live lounge|(?:parts?|pts?\.?)\s+[ivxlcdm\d]+(?:\s*[-–—]\s*[ivxlcdm\d]+)?|intro|outro|interlude|reprise|prelude|epilogue|skit)$/i;

const ARTIST_COLLAB_SPLIT_REGEX =
  /(?:\s*,\s*|\s*&\s*|\s+(?:e|and|feat\.?|ft\.?|part\.?|with)\s+)/i;

/**
 * Separa nomes individuais de uma string de colaboração ("Kehlani e COLORS", "Kanye West, Ye e Don Toliver").
 * Deve ser usado apenas quando há múltiplos créditos confirmados ou após a busca pelo nome inteiro falhar,
 * preservando duplas/bandas reais como "Henrique e Juliano" ou "Tyler, The Creator".
 */
export function splitArtistCollaborators(artistName?: string | null): string[] {
  const trimmed = (artistName || '').trim();
  if (!trimmed) return [];
  const rawParts = trimmed.split(ARTIST_COLLAB_SPLIT_REGEX);
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of rawParts) {
    const cleaned = stripChannelDecorators(raw).trim();
    if (!cleaned || isGenericArtistName(cleaned)) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(cleaned);
  }
  return result;
}

const CHANNEL_DECORATION_SUFFIX_REGEX =
  /\s*(?:-\s*topic|vevo|official(?:\s+(?:channel|music|artist|audio|video))?|oficial|music)$/i;

const COLLAB_TAIL_REGEX =
  /\s*(?:\((?:feat\.?|ft\.?|part\.?|with)\s+.*?\)|\[(?:feat\.?|ft\.?|part\.?|with)\s+.*?\]|\s+(?:feat\.?|ft\.?|part\.?|with)\s+.*)$/i;

function normalizeArtistIdentity(value: string): { spaced: string; compact: string } {
  const stripped = (value || '')
    .replace(COLLAB_TAIL_REGEX, '')
    .replace(CHANNEL_DECORATION_SUFFIX_REGEX, '')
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
  if (!candidate || !channelArtist || GENERIC_ARTIST_NAME_REGEX.test(channelArtist)) {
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

export function parseDurationToSeconds(duration: number | string | undefined | null): number {
  if (typeof duration === 'number') {
    return Math.max(0, Math.floor(duration));
  }
  if (typeof duration === 'string') {
    const parts = duration.split(':').map((p) => parseInt(p, 10));
    if (parts.some((n) => isNaN(n))) {
      return 0;
    }
    if (parts.length === 3) {
      return parts[0] * 3600 + parts[1] * 60 + parts[2];
    }
    if (parts.length === 2) {
      return parts[0] * 60 + parts[1];
    }
    if (parts.length === 1) {
      return parts[0];
    }
  }
  return 0;
}

export function formatDurationSeconds(totalSeconds: number): string {
  const safe = Math.max(0, Math.floor(totalSeconds || 0));
  const hours = Math.floor(safe / 3600);
  const minutes = Math.floor((safe % 3600) / 60);
  const seconds = safe % 60;

  const pad = (val: number) => (val < 10 ? `0${val}` : `${val}`);

  if (hours > 0) {
    return `${hours}:${pad(minutes)}:${pad(seconds)}`;
  }
  return `${minutes}:${pad(seconds)}`;
}

function normalizeArtistKey(name: string): string {
  return name.trim().replace(/\s+/g, ' ').toLowerCase();
}

const OFFICIAL_TITLE_TAG_REGEX =
  /\s*(?:\((?:official\s*(?:music\s*)?(?:video|audio|lyric\s*video|visualizer)|lyric\s*video|visualizer|audio|hd|4k|hq|clipe\s*oficial|vídeo\s*oficial|áudio\s*oficial)\)|\[(?:official\s*(?:music\s*)?(?:video|audio|lyric\s*video|visualizer)|lyric\s*video|visualizer|audio|hd|4k|hq|clipe\s*oficial|vídeo\s*oficial|áudio\s*oficial)\])/gi;

function stripChannelDecorators(raw?: string): string {
  return (raw || '')
    .replace(/\s*-\s*Topic$/i, '')
    .replace(/VEVO$/i, '')
    .trim();
}

function cleanWorkingTitle(rawTitle?: string): string {
  return (rawTitle || '')
    .replace(/\s*\|\s*.*$/, '')
    .replace(OFFICIAL_TITLE_TAG_REGEX, '')
    .trim();
}

/**
 * Extrai o artista musical principal e o título limpo a partir de títulos compostos
 * (ex: "Artista - Música (Official Video) | Programa" -> primaryArtist: "Artista", cleanTitle: "Música").
 */
export function extractTrackMetadata(
  rawTitle?: string,
  rawArtist?: string
): ExtractedTrackMetadata {
  const cleanedArtist = isGenericArtistName(rawArtist)
    ? ''
    : stripChannelDecorators(rawArtist);
  const workingTitle = cleanWorkingTitle(rawTitle);

  const dashParts = workingTitle.split(TITLE_DASH_SEPARATOR_REGEX);
  if (dashParts.length >= 2) {
    const leftSide = dashParts[0].trim();
    const rightSide = dashParts.slice(1).join(' - ').trim();

    if (leftSide && rightSide) {
      const rightSideNoCollab = rightSide.replace(COLLAB_TAIL_REGEX, '').trim();
      if (
        VERSION_SUFFIX_ONLY_REGEX.test(rightSide) ||
        (rightSideNoCollab && VERSION_SUFFIX_ONLY_REGEX.test(rightSideNoCollab))
      ) {
        return {
          primaryArtist: cleanedArtist || 'Artista',
          cleanTitle: leftSide,
        };
      }

      if (cleanedArtist && !matchesChannelArtist(leftSide, cleanedArtist)) {
        const lastPart = dashParts[dashParts.length - 1].trim();
        const inverted = matchesChannelArtist(rightSide, cleanedArtist)
          ? { artistSide: rightSide, titleSide: leftSide }
          : dashParts.length > 2 && lastPart && matchesChannelArtist(lastPart, cleanedArtist)
            ? { artistSide: lastPart, titleSide: dashParts.slice(0, -1).join(' - ').trim() }
            : null;

        if (inverted) {
          const invertedArtist =
            inverted.artistSide.replace(COLLAB_TAIL_REGEX, '').trim() || cleanedArtist;
          const invertedCleanTitle =
            inverted.titleSide
              .replace(/\s*\((?:feat\.?|ft\.?|part\.?)\s+.*?\)/gi, '')
              .trim() || inverted.titleSide;

          return {
            primaryArtist: invertedArtist,
            cleanTitle: invertedCleanTitle,
          };
        }
      }

      const primaryArtist = leftSide
        .replace(/\s+(?:feat\.?|ft\.?|part\.?)\s+.*$/i, '')
        .trim();
      const cleanSongTitle = rightSide
        .replace(/\s*\((?:feat\.?|ft\.?|part\.?)\s+.*?\)/gi, '')
        .trim();

      const isDifferentChannel =
        cleanedArtist &&
        cleanedArtist.toLowerCase() !== primaryArtist.toLowerCase() &&
        !/^artista(?:\s+desconhecido)?$/i.test(cleanedArtist);

      return {
        primaryArtist: primaryArtist || cleanedArtist || 'Artista',
        secondaryArtist: isDifferentChannel ? cleanedArtist : undefined,
        cleanTitle: cleanSongTitle || rightSide,
      };
    }
  }

  const fallbackArtist =
    cleanedArtist.split(/,|feat\.|ft\.|&/i)[0].trim() || 'Artista';

  return {
    primaryArtist: fallbackArtist,
    cleanTitle: workingTitle || rawTitle || 'Música',
  };
}

/**
 * Retorna candidatos ordenados de artista para resolução de perfil.
 * Só inclui o lado direito de " - " quando o lado esquerdo não corresponde ao canal
 * e o trecho não é um sufixo de versão (ex: Live, Remix, Acoustic).
 */
export function getTrackArtistCandidates(
  rawTitle?: string,
  rawArtist?: string
): string[] {
  const seen = new Set<string>();
  const list: string[] = [];
  const pushCandidate = (raw?: string) => {
    if (!raw || isGenericArtistName(raw)) return;
    const cleaned = stripChannelDecorators(raw);
    if (!cleaned || isGenericArtistName(cleaned)) return;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    list.push(cleaned);
  };

  const meta = extractTrackMetadata(rawTitle, rawArtist);
  const cleanedArtist = isGenericArtistName(rawArtist)
    ? ''
    : stripChannelDecorators(rawArtist);
  pushCandidate(meta.primaryArtist);

  const workingTitle = cleanWorkingTitle(rawTitle);
  const dashParts = workingTitle.split(TITLE_DASH_SEPARATOR_REGEX);
  if (dashParts.length >= 2) {
    const leftSide = dashParts[0].trim();
    const rightRaw =
      dashParts.length > 2
        ? dashParts[dashParts.length - 1].trim()
        : dashParts.slice(1).join(' - ').trim();
    const rightClean = rightRaw.replace(COLLAB_TAIL_REGEX, '').trim();
    const leftMatchesChannel = Boolean(
      cleanedArtist && matchesChannelArtist(leftSide, cleanedArtist)
    );
    if (
      !leftMatchesChannel &&
      rightClean &&
      !VERSION_SUFFIX_ONLY_REGEX.test(rightRaw) &&
      !VERSION_SUFFIX_ONLY_REGEX.test(rightClean)
    ) {
      pushCandidate(rightClean);
    }
  }

  pushCandidate(cleanedArtist);
  return list;
}

/**
 * Filtra clipes muito curtos (< 45s), gravações excessivamente longas (> 2h) e conteúdos não-musicais.
 */
export function isValidMusicTrack(
  track: TrackLike,
  options?: { allowShort?: boolean }
): boolean {
  if (!track || !track.id) return false;
  if (!options?.allowShort && track.duration > 0 && track.duration < 45) return false;
  if (track.duration > 7200) return false;

  const title = (track.title || '').trim();
  const artist = (track.artist || '').trim();
  if (!title) return false;

  if (NON_MUSIC_HASHTAG_REGEX.test(title) || NON_MUSIC_HASHTAG_REGEX.test(artist)) {
    return false;
  }
  if (NON_MUSIC_TITLE_PHRASE_REGEX.test(title)) {
    return false;
  }

  return true;
}

/**
 * Infere um artista dominante a partir das primeiras 12 faixas retornadas na busca,
 * aplicando limiar mínimo anti-alucinação (count >= 3 e ratio >= 0.35).
 */
export function inferDominantArtistFromTracks(
  tracks: TrackLike[]
): DominantArtistInference | null {
  if (!Array.isArray(tracks) || tracks.length === 0) return null;

  const sample = tracks.slice(0, DOMINANT_ARTIST_SAMPLE_SIZE);
  const extracted = sample.map((track) => {
    const meta = extractTrackMetadata(track.title, track.artist);
    const dashParts = (track.title || '').split(TITLE_DASH_SEPARATOR_REGEX);
    const isLeftSideCleanTitle =
      dashParts.length >= 2 &&
      normalizeArtistKey(dashParts[0]) === normalizeArtistKey(meta.cleanTitle || '');
    return { isLeftSideCleanTitle, meta };
  });

  const counts = new Map<string, { name: string; count: number }>();

  for (const { meta } of extracted) {
    const rawName = (meta.primaryArtist || '').trim().replace(/\s+/g, ' ');
    const key = normalizeArtistKey(rawName);
    if (!key || GENERIC_ARTIST_NAME_REGEX.test(rawName)) continue;

    const entry = counts.get(key);
    if (entry) {
      entry.count += 1;
    } else {
      counts.set(key, { name: rawName, count: 1 });
    }
  }

  for (const { isLeftSideCleanTitle, meta } of extracted) {
    if (!isLeftSideCleanTitle) continue;
    const primaryKey = normalizeArtistKey(meta.primaryArtist || '');
    const titleName = (meta.cleanTitle || '').trim().replace(/\s+/g, ' ');
    const titleKey = normalizeArtistKey(titleName);
    if (!titleKey || titleKey === primaryKey || GENERIC_ARTIST_NAME_REGEX.test(titleName)) {
      continue;
    }

    const primaryEntry = primaryKey ? counts.get(primaryKey) : undefined;
    const titleEntry = counts.get(titleKey);
    if (
      titleEntry &&
      (!primaryEntry || primaryEntry.count <= 1 || primaryEntry.count < titleEntry.count)
    ) {
      titleEntry.count += 1;
      if (primaryEntry) {
        primaryEntry.count -= 1;
      }
    }
  }

  let best: { name: string; count: number } | null = null;
  for (const entry of counts.values()) {
    if (!best || entry.count > best.count) {
      best = entry;
    }
  }

  if (!best) return null;
  const total = sample.length;
  const ratio = best.count / total;
  if (best.count < DOMINANT_ARTIST_MIN_COUNT || ratio < DOMINANT_ARTIST_MIN_RATIO) {
    return null;
  }

  return { name: best.name, count: best.count, total, ratio };
}
