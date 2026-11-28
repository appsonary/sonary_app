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
  if (!trimmedAuthor || isGenericArtistName(trimmedAuthor)) {
    return 'Artista Desconhecido';
  }

  const cleanedAuthor = trimmedAuthor.replace(TOPIC_SUFFIX_REGEX, '').trim();
  if (!cleanedAuthor || isGenericArtistName(cleanedAuthor)) {
    return 'Artista Desconhecido';
  }

  return cleanedAuthor;
}

/**
 * Preserva o artista válido da faixa de origem (busca/YTM/playlist) contra regressões do /player,
 * mas auto-cura artistas genéricos ("Release - Topic", "Artista Desconhecido") e limpa "- Topic".
 */
export function pickPreferredTrackArtist(
  trackArtist?: string | null,
  streamArtist?: string | null
): string {
  const trimmedTrack = (trackArtist || '').trim();
  const trimmedStream = (streamArtist || '').trim();
  const hasValidTrack = Boolean(trimmedTrack) && !isGenericArtistName(trimmedTrack);
  const hasValidStream = Boolean(trimmedStream) && !isGenericArtistName(trimmedStream);

  if (hasValidTrack) {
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

const NON_MUSIC_HASHTAG_REGEX =
  /(?:^|\s)#(?:shorts?|fy|fyp|viral|preppy|nflop\w*|vertiy|edit|tiktok|roblox|meme|status|trend|humor|gameplay|freefire|clips?)\b/i;

const NON_MUSIC_TITLE_PHRASE_REGEX =
  /^(?:coloque nos coment[aá]rios|duvido todos comentarem|vou ficar off|pov\s*:|quando voc[eê]\s)/i;

const VERSION_SUFFIX_ONLY_REGEX =
  /^(?:original mix|radio edit|extended mix|club mix|remix|ao vivo|live(?:\s+.*)?|acoustic|ac[uú]stico|instrumental|remaster(?:ed)?(?:\s+.*)?|version|demo|bonus track)$/i;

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
      if (VERSION_SUFFIX_ONLY_REGEX.test(rightSide)) {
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
