/**
 * Motor de Matching Agnóstico de Faixas.
 * Converte metadados importados (`title`, `artist`, `album`, `durationSec`) nas faixas
 * correspondentes do `MediaProvider` ativo usando pontuação determinística (0..100).
 */

import {
  ExternalTrackCandidate,
  searchTracks as defaultSearchTracks,
  searchTracksPage,
  TrackSummary,
} from './api';
import { cancelBackgroundTimer, scheduleBackgroundTimer } from './backgroundTimer';
import { artistCandidateMatchesTarget, normalizeArtistKey } from './searchDiscovery';
import {
  COLLAB_TAIL_REGEX,
  EDITION_DECORATOR_REGEX,
  extractTrackMetadata,
  isGenericArtistName,
  isValidMusicTrack,
  isVersionSuffixOnly,
  OFFICIAL_TITLE_TAG_REGEX,
  splitArtistCollaborators,
} from './trackMetadata';

export const DEFAULT_HIGH_CONFIDENCE_SCORE = 65;
export const DEFAULT_LOW_CONFIDENCE_SCORE = 40;
export const DEFAULT_MATCH_CONCURRENCY = 3;
/** Ritmo medido com 267 músicas sem bloqueio da fonte; mais rápido que isso ela para de responder. */
export const DEFAULT_REQUEST_DELAY_MS = 1000;
/** A busca completa consulta músicas, vídeos e artistas: ocupa o espaço de três buscas rápidas. */
const FULL_SEARCH_COST = 3;
/** A partir daqui alguma consulta da busca esgotou o tempo, mesmo que ela tenha devolvido algo. */
export const STALLED_SEARCH_MS = 6000;
export const DEFAULT_RETRY_BACKOFF_MS = 350;
export const MAX_MATCH_ALTERNATIVES = 3;

const RATE_LIMIT_ERROR_REGEX = /\b429\b|rate[\s_-]?limit|too many requests/i;
const TIMEOUT_ERROR_REGEX = /timeout|timed out|abort/i;

export type TrackMatchStatus = 'matched' | 'low_confidence' | 'not_found';

export interface TrackMatchResult {
  source: ExternalTrackCandidate;
  status: TrackMatchStatus;
  bestMatch: TrackSummary | null;
  score: number;
  alternatives: TrackSummary[];
  error?: string;
}

export interface MatchExternalTracksOptions {
  searchTracks?: (query: string) => Promise<TrackSummary[]>;
  /**
   * Busca completa (mais lenta), usada só quando a rápida não traz a faixa. Com `searchTracks`
   * customizado e sem esta opção, a recuperação fica desligada.
   */
  searchTracksFull?: (query: string) => Promise<TrackSummary[]>;
  concurrency?: number;
  /** Intervalo mínimo entre inícios de busca, somando todas as buscas simultâneas (0 desliga). */
  requestDelayMs?: number;
  /** `false`: busca travada (tempo esgotado ou limite da fonte) falha na hora, sem repetir. */
  retryStalledSearch?: boolean;
  retryBackoffMs?: number;
  highConfidenceThreshold?: number;
  lowConfidenceThreshold?: number;
  signal?: AbortSignal;
  shouldCancel?: () => boolean;
  /** Cache compartilhado entre playlists do mesmo job para evitar buscas repetidas. */
  sharedCache?: Map<string, Omit<TrackMatchResult, 'source'>>;
  onTrackStarted?: (index: number, source: ExternalTrackCandidate) => void;
  onTrackResolved?: (index: number, result: TrackMatchResult) => void | Promise<void>;
  onProgress?: (done: number, total: number, currentTrackTitle: string) => void;
}

export interface BatchMatchResult {
  results: TrackMatchResult[];
  matched: TrackMatchResult[];
  lowConfidence: TrackMatchResult[];
  notFound: TrackMatchResult[];
  cancelled: boolean;
}

const VERSION_MODIFIER_PATTERNS: ReadonlyArray<{ key: string; regex: RegExp }> = [
  { key: 'live', regex: /\b(?:live|ao vivo|en vivo|unplugged)\b/i },
  { key: 'acoustic', regex: /\b(?:acoustic|acustico|acustica)\b/i },
  { key: 'remix', regex: /\b(?:remix|rmx|club mix|extended mix|dub mix|bootleg|mashup)\b/i },
  { key: 'instrumental', regex: /\b(?:instrumental)\b/i },
  { key: 'karaoke', regex: /\b(?:karaoke)\b/i },
  { key: 'cover', regex: /\b(?:cover|tribute|tributo)\b/i },
  { key: 'slowed', regex: /\b(?:slowed|slow down|chopped|screwed)\b/i },
  { key: 'sped_up', regex: /\b(?:sped up|speed up|fast version)\b/i },
  { key: 'reverb', regex: /\b(?:reverb)\b/i },
  { key: '8d', regex: /\b(?:8d|16d)\b/i },
  { key: 'nightcore', regex: /\b(?:nightcore)\b/i },
];

/** Versões que são outra gravação: pedir uma delas e receber o estúdio não é a mesma faixa. */
const DISTINCT_RECORDING_MODIFIERS: ReadonlyArray<string> = ['live', 'acoustic', 'remix'];

const INLINE_FEAT_REGEX =
  /\s*(?:\((?:feat\.?|ft\.?|part\.?|with)\s+[^)]*\)|\[(?:feat\.?|ft\.?|part\.?|with)\s+[^\]]*\])/gi;
const BRACKET_SEGMENT_REGEX = /\s*(?:\(([^)]*)\)|\[([^\]]*)\])/g;
// Só traço cercado de espaços separa segmentos; hífens internos ("Jay-Z", "Lo-Fi") são preservados
const TRAILING_DASH_SEGMENT_REGEX = /\s+[-–—]\s+((?:(?!\s[-–—]\s).)+)$/;
const DANGLING_DASH_REGEX = /\s+[-–—]+\s*$/;
const YEAR_SEGMENT_REGEX = /^(?:19|20)\d{2}$/;
const REMASTER_SEGMENT_REGEX = /\bremaster(?:ed)?\b/i;
const COLLAB_SEGMENT_START_REGEX = /^(?:feat\.?|ft\.?|part\.?|with)\s+/i;
// Sem delimitador, só expressões inequívocas: "We Live" e "Under Cover" são nomes de música
const TRAILING_VERSION_EXPRESSION_REGEX =
  /\s+(?:ao vivo|en vivo|sped up|fast version|club mix|extended mix|dub mix|(?:live|acoustic|remix|instrumental|karaoke|cover) version)$/i;
const TRAILING_AMBIGUOUS_WORD_PATTERNS: ReadonlyArray<{ key: string; regex: RegExp }> = [
  { key: 'live', regex: /\S\s+live$/i },
  { key: 'cover', regex: /\S\s+(?:cover|tribute|tributo)$/i },
];

function stripDiacritics(value: string): string {
  return (value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

function normalizeText(value: string): string {
  return stripDiacritics(value)
    .replace(/[.,'"`’\-–—_/\\()[\]&+!?:;|~*]/g, ' ')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

function hasAnyVersionModifier(value: string): boolean {
  const normalized = stripDiacritics(value || '').toLowerCase();
  if (!normalized) return false;
  return VERSION_MODIFIER_PATTERNS.some(({ regex }) => regex.test(normalized));
}

function isEditionOrCollabSegment(segment: string): boolean {
  const trimmed = segment.trim();
  if (!trimmed) return false;
  return EDITION_DECORATOR_REGEX.test(trimmed) || COLLAB_SEGMENT_START_REGEX.test(trimmed);
}

/**
 * Remove, da direita para a esquerda, os segmentos após " - " aceitos por `shouldStrip`.
 * Um ano isolado só sai quando faz par com remaster (" - 2011 - Remaster" / " - Remastered - 2011").
 */
function stripTrailingDashSegments(
  title: string,
  shouldStrip: (segment: string) => boolean
): string {
  let current = title;
  let removedRemaster = false;
  while (true) {
    const match = current.match(TRAILING_DASH_SEGMENT_REGEX);
    if (!match) return current;
    const segment = match[1].trim();
    const prefix = current.slice(0, match.index).trim();
    if (!prefix) return current;
    if (YEAR_SEGMENT_REGEX.test(segment)) {
      const previousSegment = prefix.match(TRAILING_DASH_SEGMENT_REGEX)?.[1].trim() ?? '';
      const pairsWithPrevious =
        REMASTER_SEGMENT_REGEX.test(previousSegment) &&
        EDITION_DECORATOR_REGEX.test(previousSegment);
      if (!removedRemaster && !pairsWithPrevious) return current;
      removedRemaster = false;
    } else {
      if (!shouldStrip(segment)) return current;
      removedRemaster = REMASTER_SEGMENT_REGEX.test(segment);
    }
    current = prefix;
  }
}

/**
 * Remove decoradores de edição/remasterização/collab em parênteses/colchetes ou após hífen,
 * preservando modificadores reais de versão musical (Live/Ao Vivo, Acoustic, Remix, etc.).
 */
function stripEditionDecorators(rawTitle: string): string {
  let cleaned = (rawTitle || '').replace(OFFICIAL_TITLE_TAG_REGEX, '').trim();
  if (!cleaned) return '';

  // Remove segmentos entre () ou [] que sejam puramente decoradores de edição/remasterização
  const withoutEditionBrackets = cleaned
    .replace(BRACKET_SEGMENT_REGEX, (full, parenInner?: string, squareInner?: string) => {
      const inner = (parenInner ?? squareInner ?? '').trim();
      if (inner && EDITION_DECORATOR_REGEX.test(inner)) {
        return ' ';
      }
      return full;
    })
    .replace(/\s+/g, ' ')
    .trim();
  if (withoutEditionBrackets) {
    cleaned = withoutEditionBrackets;
  }

  // Remove sufixos finais após hífen que sejam decoradores de edição ou feat. (iterativo da direita p/ esquerda)
  cleaned = stripTrailingDashSegments(cleaned, isEditionOrCollabSegment);

  return cleaned.replace(/\s+/g, ' ').trim();
}

function stripTrailingVersionExpressions(normalized: string): string {
  let current = normalized;
  while (current) {
    const next = current.replace(TRAILING_VERSION_EXPRESSION_REGEX, '').trim();
    if (!next || next === current) break;
    current = next;
  }
  return current;
}

function cleanTitleForComparison(rawTitle: string, stripBrackets: boolean): string {
  let cleaned = stripEditionDecorators(rawTitle)
    .replace(INLINE_FEAT_REGEX, '')
    .replace(COLLAB_TAIL_REGEX, '')
    .replace(DANGLING_DASH_REGEX, '')
    .trim();

  // Remove parênteses/colchetes que carregam modificadores de versão (ou todos quando stripBrackets=true)
  // para que `computeTitleSimilarity` compare o nome real da música sem dupla contagem com `modifierScore`.
  const withoutBrackets = cleaned
    .replace(BRACKET_SEGMENT_REGEX, (full, parenInner?: string, squareInner?: string) => {
      if (stripBrackets) return ' ';
      const inner = (parenInner ?? squareInner ?? '').trim();
      if (inner && (hasAnyVersionModifier(inner) || EDITION_DECORATOR_REGEX.test(inner))) {
        return ' ';
      }
      return full;
    })
    .replace(/\s+/g, ' ')
    .trim();
  if (withoutBrackets) {
    cleaned = withoutBrackets;
  }

  // Remove segmentos finais após hífen que sejam modificadores de versão ou decoradores de edição
  cleaned = stripTrailingDashSegments(
    cleaned,
    (segment) => hasAnyVersionModifier(segment) || isEditionOrCollabSegment(segment)
  );

  const normalized = normalizeText(cleaned);
  return stripTrailingVersionExpressions(normalized) || normalized;
}

function detectVersionModifiers(rawTitle: string): Set<string> {
  const normalized = stripDiacritics(rawTitle || '').toLowerCase();
  const detected = new Set<string>();
  if (!normalized) return detected;
  for (const { key, regex } of VERSION_MODIFIER_PATTERNS) {
    if (regex.test(normalized)) {
      detected.add(key);
    }
  }
  return detected;
}

/** Separa o nome da música do que está entre parênteses/colchetes ou em segmentos de versão após " - ". */
function splitDelimitedSegments(rawTitle: string): { base: string; delimited: string } {
  const title = stripDiacritics(rawTitle || '');
  const bracketed = title.match(BRACKET_SEGMENT_REGEX) || [];
  const withoutBrackets = title.replace(BRACKET_SEGMENT_REGEX, ' ').trim();
  const base = stripTrailingDashSegments(
    withoutBrackets,
    (segment) => hasAnyVersionModifier(segment) || isEditionOrCollabSegment(segment)
  );
  return { base, delimited: [...bracketed, withoutBrackets.slice(base.length)].join(' ') };
}

/**
 * Modificadores que só aparecem como palavra final solta do título ("We Live"): fazem parte do
 * nome da música e não equivalem à versão delimitada de outra ("We (Live)").
 */
function detectAmbiguousTrailingModifiers(rawTitle: string): Set<string> {
  const { base, delimited } = splitDelimitedSegments(rawTitle);
  const delimitedMods = detectVersionModifiers(delimited);
  const ambiguous = new Set<string>();
  for (const { key, regex } of TRAILING_AMBIGUOUS_WORD_PATTERNS) {
    // "We Live (Live)" traz a versão delimitada além do nome: deixa de ser ambíguo
    if (regex.test(base) && !delimitedMods.has(key)) ambiguous.add(key);
  }
  return ambiguous;
}

function tokenize(normalized: string): Set<string> {
  const tokens = normalized.split(' ').filter((t) => t.length > 0);
  return new Set(tokens);
}

function computeTokenDice(aNorm: string, bNorm: string): number {
  if (!aNorm || !bNorm) return 0;
  if (aNorm === bNorm) return 1;
  const aTokens = tokenize(aNorm);
  const bTokens = tokenize(bNorm);
  if (aTokens.size === 0 || bTokens.size === 0) return 0;
  let shared = 0;
  for (const token of aTokens) {
    if (bTokens.has(token)) shared += 1;
  }
  return (2 * shared) / (aTokens.size + bTokens.size);
}

function computeTitleSimilarity(
  sourceTitle: string,
  candidateRawTitle: string,
  candidateCleanTitle: string
): { score: number; ratio: number } {
  const srcFull = cleanTitleForComparison(sourceTitle, false);
  const srcBase = cleanTitleForComparison(sourceTitle, true);
  const candVariants = Array.from(
    new Set(
      [
        cleanTitleForComparison(candidateCleanTitle, false),
        cleanTitleForComparison(candidateCleanTitle, true),
        cleanTitleForComparison(candidateRawTitle, false),
        cleanTitleForComparison(candidateRawTitle, true),
      ].filter(Boolean)
    )
  );
  const srcVariants = Array.from(new Set([srcFull, srcBase].filter(Boolean)));
  if (srcVariants.length === 0 || candVariants.length === 0) {
    return { score: 0, ratio: 0 };
  }

  let bestScore = 0;
  let bestRatio = 0;

  for (const s of srcVariants) {
    for (const c of candVariants) {
      if (s === c) {
        return { score: 36, ratio: 1 };
      }

      const [shorter, longer] = s.length <= c.length ? [s, c] : [c, s];
      if (
        shorter.length >= 4 &&
        shorter.length / longer.length >= 0.5 &&
        ` ${longer} `.includes(` ${shorter} `)
      ) {
        if (30 > bestScore) bestScore = 30;
        if (0.85 > bestRatio) bestRatio = 0.85;
      }

      const dice = computeTokenDice(s, c);
      const diceScore = Math.round(dice * 34);
      if (diceScore > bestScore) bestScore = diceScore;
      if (dice > bestRatio) bestRatio = dice;
    }
  }

  return { score: bestScore, ratio: bestRatio };
}

function collectUniqueArtists(values: Array<string | undefined | null>): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  const push = (raw?: string | null) => {
    if (!raw || typeof raw !== 'string') return;
    const trimmed = raw.trim();
    if (!trimmed || isGenericArtistName(trimmed)) return;
    const key = normalizeArtistKey(trimmed);
    if (!key || seen.has(key)) return;
    seen.add(key);
    result.push(trimmed);
  };

  for (const val of values) {
    push(val);
    if (val) {
      for (const split of splitArtistCollaborators(val)) {
        push(split);
      }
    }
  }
  return result;
}

function computeArtistScore(
  source: ExternalTrackCandidate,
  candidate: TrackSummary,
  candPrimaryArtist: string,
  candSecondaryArtist?: string
): number {
  const sourcePrimary = (source.artist || '').trim();
  const sourceArtists = collectUniqueArtists([sourcePrimary, ...(source.artists || [])]);
  const candArtists = collectUniqueArtists([
    candPrimaryArtist,
    candSecondaryArtist,
    candidate.artist,
    ...(candidate.artists?.map((a) => a?.name) || []),
  ]);

  if (sourceArtists.length === 0) return 0;

  // 1. Match direto do artista principal via helper compartilhado
  if (sourcePrimary && !isGenericArtistName(sourcePrimary)) {
    for (const cand of candArtists) {
      if (artistCandidateMatchesTarget(cand, sourcePrimary)) {
        return 29;
      }
    }
  }

  // 2. Match entre colaboradores/artistas secundários
  for (const src of sourceArtists) {
    for (const cand of candArtists) {
      if (artistCandidateMatchesTarget(cand, src)) {
        return 24;
      }
    }
  }

  // 3. Sobreposição de tokens entre artista de origem e candidato
  let bestOverlap = 0;
  for (const src of sourceArtists) {
    const srcNorm = normalizeText(src);
    for (const cand of candArtists) {
      const dice = computeTokenDice(srcNorm, normalizeText(cand));
      if (dice > bestOverlap) bestOverlap = dice;
    }
  }
  if (bestOverlap >= 0.5) {
    return Math.round(bestOverlap * 24);
  }

  // 4. Artista presente no título bruto (ex.: "Artista - Música" em canal agregador)
  const candTitleNorm = normalizeText(candidate.title || '');
  for (const src of sourceArtists) {
    const srcNorm = normalizeText(src);
    if (srcNorm.length >= 3 && ` ${candTitleNorm} `.includes(` ${srcNorm} `)) {
      return 16;
    }
  }

  return candArtists.length > 0 ? -20 : 0;
}

function computeDurationScore(sourceDurationSec?: number, candidateDurationSec?: number): number {
  if (
    typeof sourceDurationSec !== 'number' ||
    typeof candidateDurationSec !== 'number' ||
    !Number.isFinite(sourceDurationSec) ||
    !Number.isFinite(candidateDurationSec) ||
    sourceDurationSec <= 0 ||
    candidateDurationSec <= 0
  ) {
    return 0;
  }

  const delta = Math.abs(sourceDurationSec - candidateDurationSec);
  if (delta <= 4) return 35;
  if (delta <= 10) return 20;
  if (delta <= 18) return 5;
  if (delta <= 25) return -15;
  return -35;
}

/**
 * Pontua um candidato retornado pelo `MediaProvider` contra a faixa importada (0..100).
 */
export function scoreTrackCandidate(
  source: ExternalTrackCandidate,
  candidate: TrackSummary
): number {
  if (!source || !candidate) return 0;

  const allowShort = Boolean(
    typeof source.durationSec === 'number' && source.durationSec > 0 && source.durationSec < 45
  );
  if (!isValidMusicTrack(candidate, { allowShort })) {
    return 0;
  }

  const candMeta = extractTrackMetadata(candidate.title, candidate.artist);
  const titleSim = computeTitleSimilarity(source.title, candidate.title, candMeta.cleanTitle);
  const artistScore = computeArtistScore(
    source,
    candidate,
    candMeta.primaryArtist,
    candMeta.secondaryArtist
  );
  const durationScore = computeDurationScore(source.durationSec, candidate.duration);

  const sourceMods = detectVersionModifiers(source.title);
  const candMods = detectVersionModifiers(candidate.title);
  let modifierScore = 0;
  let hasUnexpectedModifier = false;
  const sourceAmbiguousMods = detectAmbiguousTrailingModifiers(source.title);
  const candAmbiguousMods = detectAmbiguousTrailingModifiers(candidate.title);
  for (const mod of candMods) {
    const onlySourceIsAmbiguous = sourceAmbiguousMods.has(mod) && !candAmbiguousMods.has(mod);
    if (!sourceMods.has(mod) || onlySourceIsAmbiguous) {
      hasUnexpectedModifier = true;
      break;
    }
  }

  if (hasUnexpectedModifier) {
    modifierScore = -40;
  } else if (sourceMods.size > 0) {
    let matchedAny = false;
    for (const mod of sourceMods) {
      if (candMods.has(mod)) {
        matchedAny = true;
        break;
      }
    }
    modifierScore = matchedAny ? 15 : -15;
  }

  let albumBonus = 0;
  if (source.album && candidate.album) {
    const srcAlbum = normalizeText(source.album);
    const candAlbum = normalizeText(candidate.album);
    if (srcAlbum.length >= 3 && srcAlbum === candAlbum) {
      albumBonus = 5;
    }
  }

  const hasValidDurationPair =
    typeof source.durationSec === 'number' &&
    Number.isFinite(source.durationSec) &&
    source.durationSec > 0 &&
    typeof candidate.duration === 'number' &&
    Number.isFinite(candidate.duration) &&
    candidate.duration > 0;
  // Quando a fonte não fornece duração, dá margem segura acima do limiar apenas em título
  // praticamente exato (substring como "Amor" em "Meu Amor" não basta) e sem modificador inesperado
  const isNearExactTitle = titleSim.ratio >= 0.95;
  const noDurationConfirmationBonus =
    !hasValidDurationPair &&
    !hasUnexpectedModifier &&
    modifierScore >= 0 &&
    isNearExactTitle &&
    artistScore >= 24
      ? 10
      : 0;

  let total =
    titleSim.score +
    artistScore +
    durationScore +
    modifierScore +
    albumBonus +
    noDurationConfirmationBonus;
  // Evita falso positivo quando o título não corresponde, mesmo com mesmo artista e duração igual
  if (titleSim.ratio < 0.2) {
    total = Math.min(total - 35, 25);
  }
  // Sem duração para confirmar, título apenas parecido é no máximo sugestão, mesmo que os bônus de
  // versão/álbum somem ("Amor (Ao Vivo)" x "Meu Amor (Ao Vivo)")
  if (!hasValidDurationPair && !isNearExactTitle) {
    total = Math.min(total, DEFAULT_HIGH_CONFIDENCE_SCORE - 1);
  }
  // Versão pedida de forma explícita ("Song - Live") sem confirmação no candidato é só sugestão
  const requestedMods = detectVersionModifiers(splitDelimitedSegments(source.title).delimited);
  const candAlbumMods = detectVersionModifiers(candidate.album || '');
  const hasUnconfirmedVersion = DISTINCT_RECORDING_MODIFIERS.some((mod) => {
    if (!requestedMods.has(mod) || candAlbumMods.has(mod)) return false;
    if (!candMods.has(mod)) return true;
    // "We Live" pode ser o nome da música: a palavra solta precisa da duração para confirmar "We (Live)"
    return candAmbiguousMods.has(mod) && durationScore < 35;
  });
  if (hasUnconfirmedVersion) {
    total = Math.min(total, DEFAULT_HIGH_CONFIDENCE_SCORE - 1);
  }

  return Math.max(0, Math.min(100, Math.round(total)));
}

function buildFallbackCleanTitle(rawTitle: string): string {
  let cleaned = stripEditionDecorators(rawTitle)
    .replace(BRACKET_SEGMENT_REGEX, ' ')
    .replace(COLLAB_TAIL_REGEX, '')
    .replace(DANGLING_DASH_REGEX, '')
    .replace(/\s+/g, ' ')
    .trim();

  cleaned = stripTrailingDashSegments(
    cleaned,
    (segment) =>
      hasAnyVersionModifier(segment) ||
      isVersionSuffixOnly(segment) ||
      isEditionOrCollabSegment(segment)
  )
    .replace(DANGLING_DASH_REGEX, '')
    .trim();

  return cleaned || (rawTitle || '').trim();
}

function buildCacheKey(source: ExternalTrackCandidate): string {
  const artistKey = normalizeArtistKey(source.artist || '');
  const titleKey = cleanTitleForComparison(source.title || '', false) || normalizeText(source.title || '');
  const modsKey = Array.from(detectVersionModifiers(source.title || '')).sort().join(',');
  return `${artistKey}::${titleKey}::${modsKey}`;
}

function delayMs(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener?.('abort', onAbort);
      resolve();
    };
    const onAbort = () => {
      cancelBackgroundTimer(handle);
      finish();
    };
    // Usa timer nativo resiliente a segundo plano para evitar congelamento do JavaTimerManager do RN
    const handle = scheduleBackgroundTimer(finish, ms);
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}

type AbortRaceResult<T> = { aborted: true } | { aborted: false; value: T };

/** Interrompe a espera imediatamente quando `signal` aborta sem deixar rejeições órfãs. */
function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<AbortRaceResult<T>> {
  if (!signal) {
    return promise.then((value) => ({ aborted: false as const, value }));
  }
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.resolve({ aborted: true as const });
  }
  return new Promise<AbortRaceResult<T>>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      promise.catch(() => {});
      resolve({ aborted: true });
    };
    signal.addEventListener?.('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener?.('abort', onAbort);
        resolve({ aborted: false, value });
      },
      (err) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener?.('abort', onAbort);
        reject(err);
      }
    );
  });
}

async function defaultSearchTracksFull(query: string): Promise<TrackSummary[]> {
  return (await searchTracksPage(query)).tracks;
}

/** Desempate: a publicação do próprio artista vem antes de reenvios de terceiros com a mesma nota. */
function isPublishedBySourceArtist(source: ExternalTrackCandidate, track: TrackSummary): boolean {
  const publishers = [track.artist, ...(track.artists?.map((a) => a?.name) || [])];
  return publishers.some((name) =>
    Boolean(name && source.artist && artistCandidateMatchesTarget(name, source.artist))
  );
}

function evaluateCandidates(
  source: ExternalTrackCandidate,
  candidatesById: Map<string, TrackSummary>,
  highThreshold: number,
  lowThreshold: number
): Omit<TrackMatchResult, 'source'> {
  const scored: Array<{ track: TrackSummary; score: number; byArtist: boolean }> = [];
  for (const track of candidatesById.values()) {
    const score = scoreTrackCandidate(source, track);
    if (score > 0) {
      scored.push({ track, score, byArtist: isPublishedBySourceArtist(source, track) });
    }
  }
  scored.sort((a, b) => b.score - a.score || Number(b.byArtist) - Number(a.byArtist));

  const best = scored[0] || null;
  const bestScore = best ? best.score : 0;
  const alternatives = scored.slice(0, MAX_MATCH_ALTERNATIVES).map((item) => item.track);

  if (best && bestScore >= highThreshold) {
    return {
      status: 'matched',
      bestMatch: best.track,
      score: bestScore,
      alternatives,
    };
  }
  if (best && bestScore >= lowThreshold) {
    return {
      status: 'low_confidence',
      bestMatch: best.track,
      score: bestScore,
      alternatives,
    };
  }
  return {
    status: 'not_found',
    bestMatch: null,
    score: bestScore,
    alternatives: bestScore > 0 ? alternatives : [],
  };
}

/**
 * Orquestra matching em lote com concorrência controlada, cache em memória,
 * 2ª busca limpa para baixa confiança, recuperação de faixas omitidas pela busca rápida,
 * retry único e cancelamento cooperativo.
 */
export async function matchExternalTracks(
  candidates: readonly ExternalTrackCandidate[],
  options: MatchExternalTracksOptions = {}
): Promise<BatchMatchResult> {
  const total = Array.isArray(candidates) ? candidates.length : 0;
  if (total === 0) {
    return { results: [], matched: [], lowConfidence: [], notFound: [], cancelled: false };
  }

  const searchFn = options.searchTracks ?? defaultSearchTracks;
  const fullSearchFn =
    options.searchTracksFull ?? (options.searchTracks ? undefined : defaultSearchTracksFull);
  const concurrency = Math.max(
    1,
    Math.min(5, Math.floor(options.concurrency ?? DEFAULT_MATCH_CONCURRENCY))
  );
  const requestDelayMs = Math.max(0, options.requestDelayMs ?? DEFAULT_REQUEST_DELAY_MS);
  const retryBackoffMs = Math.max(0, options.retryBackoffMs ?? DEFAULT_RETRY_BACKOFF_MS);
  const highThreshold = options.highConfidenceThreshold ?? DEFAULT_HIGH_CONFIDENCE_SCORE;
  const lowThreshold = options.lowConfidenceThreshold ?? DEFAULT_LOW_CONFIDENCE_SCORE;
  const isCancelled = () => Boolean(options.signal?.aborted || options.shouldCancel?.());
  const sharedCache = options.sharedCache;
  const rateLimitCooldownMs = retryBackoffMs > 0 ? Math.max(2000, retryBackoffMs * 4) : 0;

  // Controle adaptativo simples (AIMD): reduz concorrência sob 429/timeout e recupera após sucessos
  let activeConcurrencyLimit = concurrency;
  let inFlightRequests = 0;
  let consecutiveCleanSuccesses = 0;
  let sharedCooldownUntil = 0;
  let nextSearchAt = 0;
  const slotWaiters: Array<() => void> = [];

  const acquireSlot = async (cost: number): Promise<boolean> => {
    while (true) {
      if (isCancelled()) return false;
      if (inFlightRequests >= activeConcurrencyLimit) {
        await new Promise<void>((resolve) => {
          let done = false;
          const finish = () => {
            if (done) return;
            done = true;
            options.signal?.removeEventListener?.('abort', finish);
            const idx = slotWaiters.indexOf(finish);
            if (idx >= 0) slotWaiters.splice(idx, 1);
            resolve();
          };
          slotWaiters.push(finish);
          options.signal?.addEventListener?.('abort', finish, { once: true });
        });
        continue;
      }
      const wait = Math.max(sharedCooldownUntil, nextSearchAt) - Date.now();
      if (wait > 0) {
        await delayMs(wait, options.signal);
        continue;
      }
      nextSearchAt = Date.now() + requestDelayMs * cost;
      inFlightRequests += 1;
      return true;
    }
  };

  const releaseSlot = () => {
    inFlightRequests = Math.max(0, inFlightRequests - 1);
    while (slotWaiters.length > 0 && inFlightRequests < activeConcurrencyLimit) {
      slotWaiters.shift()?.();
    }
  };

  // Erros de busca travada, para não insistir quando `retryStalledSearch` é `false`
  const stalledErrors = new Set<unknown>();

  type SearchFn = (query: string) => Promise<TrackSummary[]>;

  const executeOneSearch = async (
    query: string,
    search: SearchFn
  ): Promise<{ hits: TrackSummary[]; stalled: boolean }> => {
    if (!(await acquireSlot(search === fullSearchFn ? FULL_SEARCH_COST : 1))) {
      throw new Error('Aborted');
    }
    const startedAt = Date.now();
    try {
      const raced = await raceWithAbort(search(query), options.signal);
      if (raced.aborted) {
        throw new Error('Aborted');
      }
      consecutiveCleanSuccesses += 1;
      if (activeConcurrencyLimit < concurrency && consecutiveCleanSuccesses >= 3) {
        activeConcurrencyLimit += 1;
        consecutiveCleanSuccesses = 0;
      }
      return {
        hits: Array.isArray(raced.value) ? raced.value : [],
        stalled: Date.now() - startedAt >= STALLED_SEARCH_MS,
      };
    } catch (err) {
      if (!isCancelled()) {
        consecutiveCleanSuccesses = 0;
        const msg = err instanceof Error ? err.message : String(err || '');
        const isRateLimit = RATE_LIMIT_ERROR_REGEX.test(msg);
        const isTimeout = TIMEOUT_ERROR_REGEX.test(msg);
        if (isRateLimit || isTimeout || Date.now() - startedAt >= STALLED_SEARCH_MS) {
          stalledErrors.add(err);
          activeConcurrencyLimit = Math.max(1, activeConcurrencyLimit - 1);
        }
        if (isRateLimit && rateLimitCooldownMs > 0) {
          sharedCooldownUntil = Math.max(sharedCooldownUntil, Date.now() + rateLimitCooldownMs);
        }
      }
      throw err;
    } finally {
      releaseSlot();
    }
  };

  const runSearchWithSingleRetry = async (
    query: string,
    search: SearchFn = searchFn
  ): Promise<{ hits: TrackSummary[]; stalled: boolean }> => {
    try {
      return await executeOneSearch(query, search);
    } catch (firstErr) {
      if (isCancelled()) throw firstErr;
      if (options.retryStalledSearch === false && stalledErrors.has(firstErr)) throw firstErr;
      const cooldownRemaining = Math.max(0, sharedCooldownUntil - Date.now());
      await delayMs(Math.max(retryBackoffMs, cooldownRemaining), options.signal);
      if (isCancelled()) throw firstErr;
      return await executeOneSearch(query, search);
    }
  };

  const batchCache = new Map<string, Promise<Omit<TrackMatchResult, 'source'>>>();
  const orderedResults: Array<TrackMatchResult | undefined> = new Array(total);
  let cursor = 0;
  let doneCount = 0;
  let cancelled = false;

  const resolveSingle = async (
    source: ExternalTrackCandidate
  ): Promise<Omit<TrackMatchResult, 'source'>> => {
    const primaryTitle = stripEditionDecorators(source.title || '');
    const primaryQuery = `${source.artist || ''} ${primaryTitle}`.trim();
    if (!primaryQuery) {
      return { status: 'not_found', bestMatch: null, score: 0, alternatives: [] };
    }

    const candidatesById = new Map<string, TrackSummary>();
    const searchAndEvaluate = async (query: string, search?: SearchFn) => {
      const { hits, stalled } = await runSearchWithSingleRetry(query, search);
      for (const hit of hits) {
        if (hit?.id && !candidatesById.has(hit.id)) {
          candidatesById.set(hit.id, hit);
        }
      }
      const evaluated = evaluateCandidates(source, candidatesById, highThreshold, lowThreshold);
      // Resultado incompleto de fonte travada não prova que a música não existe
      if (stalled && evaluated.status === 'not_found') {
        throw new Error('Tempo esgotado na busca (timeout).');
      }
      return evaluated;
    };

    try {
      let evaluated = await searchAndEvaluate(primaryQuery);
      if (evaluated.score < highThreshold && !isCancelled()) {
        const cleanTitle = buildFallbackCleanTitle(source.title || '');
        const fallbackQuery = `${source.artist || ''} ${cleanTitle}`.trim();
        if (
          fallbackQuery &&
          fallbackQuery.toLowerCase() !== primaryQuery.toLowerCase()
        ) {
          evaluated = await searchAndEvaluate(fallbackQuery);
        }
      }

      // A busca rápida às vezes omite a gravação original: repete uma vez e, se ainda faltar, usa a completa
      if (fullSearchFn) {
        for (const search of [searchFn, fullSearchFn]) {
          if (evaluated.score >= highThreshold || isCancelled()) break;
          try {
            evaluated = await searchAndEvaluate(primaryQuery, search);
          } catch (err) {
            // Sem sugestão para mostrar, a falha conta como busca não concluída e a fila tenta de novo
            if (evaluated.status === 'not_found') throw err;
            break;
          }
        }
      }
      return evaluated;
    } catch (err) {
      return {
        status: 'not_found',
        bestMatch: null,
        score: 0,
        alternatives: [],
        error: err instanceof Error ? err.message : String(err),
      };
    }
  };

  const runWorker = async () => {
    while (true) {
      if (isCancelled()) {
        cancelled = true;
        return;
      }
      const index = cursor++;
      if (index >= total) return;

      const source = candidates[index];
      options.onTrackStarted?.(index, source);
      const cacheKey = buildCacheKey(source);
      const preCached = sharedCache?.get(cacheKey);
      let outcome: Omit<TrackMatchResult, 'source'>;

      if (preCached) {
        outcome = preCached;
      } else {
        let cachedPromise = batchCache.get(cacheKey);
        if (!cachedPromise) {
          cachedPromise = resolveSingle(source);
          batchCache.set(cacheKey, cachedPromise);
        }

        const raced = await raceWithAbort(cachedPromise, options.signal);
        if (raced.aborted || isCancelled()) {
          cancelled = true;
          return;
        }
        outcome = raced.value;
        if (sharedCache && !outcome.error) {
          sharedCache.set(cacheKey, outcome);
        }
      }

      if (isCancelled()) {
        cancelled = true;
        return;
      }

      const resolvedResult: TrackMatchResult = { source, ...outcome };
      orderedResults[index] = resolvedResult;
      await options.onTrackResolved?.(index, resolvedResult);
      doneCount += 1;
      options.onProgress?.(doneCount, total, source.title || '');
    }
  };

  const workerCount = Math.min(concurrency, total);
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));

  if (isCancelled()) {
    cancelled = true;
  }

  const results = orderedResults.filter((r): r is TrackMatchResult => r !== undefined);
  const matched = results.filter((r) => r.status === 'matched');
  const lowConfidence = results.filter((r) => r.status === 'low_confidence');
  const notFound = results.filter((r) => r.status === 'not_found');

  return {
    results,
    matched,
    lowConfidence,
    notFound,
    cancelled,
  };
}
