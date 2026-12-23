/**
 * Motor de Matching Agnóstico de Faixas.
 * Converte metadados importados (`title`, `artist`, `album`, `durationSec`) nas faixas
 * correspondentes do `MediaProvider` ativo usando pontuação determinística (0..100).
 */

import {
  ExternalTrackCandidate,
  searchTracks as defaultSearchTracks,
  TrackSummary,
} from './api';
import { cancelBackgroundTimer, scheduleBackgroundTimer } from './backgroundTimer';
import { artistCandidateMatchesTarget, normalizeArtistKey } from './searchDiscovery';
import {
  COLLAB_TAIL_REGEX,
  extractTrackMetadata,
  isGenericArtistName,
  isValidMusicTrack,
  OFFICIAL_TITLE_TAG_REGEX,
  splitArtistCollaborators,
} from './trackMetadata';

export const DEFAULT_HIGH_CONFIDENCE_SCORE = 65;
export const DEFAULT_LOW_CONFIDENCE_SCORE = 40;
export const DEFAULT_MATCH_CONCURRENCY = 3;
export const DEFAULT_REQUEST_DELAY_MS = 50;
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
  concurrency?: number;
  requestDelayMs?: number;
  retryBackoffMs?: number;
  highConfidenceThreshold?: number;
  lowConfidenceThreshold?: number;
  signal?: AbortSignal;
  shouldCancel?: () => boolean;
  /** Cache compartilhado entre playlists do mesmo job para evitar buscas repetidas. */
  sharedCache?: Map<string, Omit<TrackMatchResult, 'source'>>;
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

const INLINE_FEAT_REGEX =
  /\s*(?:\((?:feat\.?|ft\.?|part\.?|with)\s+[^)]*\)|\[(?:feat\.?|ft\.?|part\.?|with)\s+[^\]]*\])/gi;
const BRACKET_SEGMENT_REGEX = /\s*(?:\([^)]*\)|\[[^\]]*\])/g;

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

function cleanTitleForComparison(rawTitle: string, stripBrackets: boolean): string {
  let cleaned = (rawTitle || '')
    .replace(OFFICIAL_TITLE_TAG_REGEX, '')
    .replace(INLINE_FEAT_REGEX, '')
    .replace(COLLAB_TAIL_REGEX, '')
    .trim();
  if (stripBrackets) {
    const withoutBrackets = cleaned.replace(BRACKET_SEGMENT_REGEX, ' ').trim();
    if (withoutBrackets) {
      cleaned = withoutBrackets;
    }
  }
  return normalizeText(cleaned);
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
  if (delta <= 20) return -5;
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
  for (const mod of candMods) {
    if (!sourceMods.has(mod)) {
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

  let total = titleSim.score + artistScore + durationScore + modifierScore + albumBonus;
  // Evita falso positivo quando o título não corresponde, mesmo com mesmo artista e duração igual
  if (titleSim.ratio < 0.2) {
    total = Math.min(total - 35, 25);
  }

  return Math.max(0, Math.min(100, Math.round(total)));
}

function buildFallbackCleanTitle(rawTitle: string): string {
  return (rawTitle || '')
    .replace(BRACKET_SEGMENT_REGEX, ' ')
    .replace(COLLAB_TAIL_REGEX, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function buildCacheKey(source: ExternalTrackCandidate): string {
  const artistKey = normalizeArtistKey(source.artist || '');
  const titleKey = cleanTitleForComparison(source.title || '', false) || normalizeText(source.title || '');
  return `${artistKey}::${titleKey}`;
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

function evaluateCandidates(
  source: ExternalTrackCandidate,
  candidatesById: Map<string, TrackSummary>,
  highThreshold: number,
  lowThreshold: number
): Omit<TrackMatchResult, 'source'> {
  const scored: Array<{ track: TrackSummary; score: number }> = [];
  for (const track of candidatesById.values()) {
    const score = scoreTrackCandidate(source, track);
    if (score > 0) {
      scored.push({ track, score });
    }
  }
  scored.sort((a, b) => b.score - a.score);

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
 * 2ª busca limpa para baixa confiança, retry único e cancelamento cooperativo.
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
  const slotWaiters: Array<() => void> = [];

  const acquireSlot = async (): Promise<boolean> => {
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
      const cooldownWait = sharedCooldownUntil - Date.now();
      if (cooldownWait > 0) {
        await delayMs(cooldownWait, options.signal);
        continue;
      }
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

  const executeOneSearch = async (query: string): Promise<TrackSummary[]> => {
    if (!(await acquireSlot())) {
      throw new Error('Aborted');
    }
    try {
      const raced = await raceWithAbort(searchFn(query), options.signal);
      if (raced.aborted) {
        throw new Error('Aborted');
      }
      consecutiveCleanSuccesses += 1;
      if (activeConcurrencyLimit < concurrency && consecutiveCleanSuccesses >= 3) {
        activeConcurrencyLimit += 1;
        consecutiveCleanSuccesses = 0;
      }
      return Array.isArray(raced.value) ? raced.value : [];
    } catch (err) {
      if (!isCancelled()) {
        consecutiveCleanSuccesses = 0;
        const msg = err instanceof Error ? err.message : String(err || '');
        const isRateLimit = RATE_LIMIT_ERROR_REGEX.test(msg);
        const isTimeout = TIMEOUT_ERROR_REGEX.test(msg);
        if (isRateLimit || isTimeout) {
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

  const runSearchWithSingleRetry = async (query: string): Promise<TrackSummary[]> => {
    try {
      return await executeOneSearch(query);
    } catch (firstErr) {
      if (isCancelled()) throw firstErr;
      const cooldownRemaining = Math.max(0, sharedCooldownUntil - Date.now());
      await delayMs(Math.max(retryBackoffMs, cooldownRemaining), options.signal);
      if (isCancelled()) throw firstErr;
      return await executeOneSearch(query);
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
    const primaryQuery = `${source.artist || ''} ${source.title || ''}`.trim();
    if (!primaryQuery) {
      return { status: 'not_found', bestMatch: null, score: 0, alternatives: [] };
    }

    const candidatesById = new Map<string, TrackSummary>();
    try {
      const firstHits = await runSearchWithSingleRetry(primaryQuery);
      for (const hit of firstHits) {
        if (hit?.id && !candidatesById.has(hit.id)) {
          candidatesById.set(hit.id, hit);
        }
      }

      let evaluated = evaluateCandidates(source, candidatesById, highThreshold, lowThreshold);
      if (evaluated.score < highThreshold && !isCancelled()) {
        const cleanTitle = buildFallbackCleanTitle(source.title || '');
        const fallbackQuery = `${source.artist || ''} ${cleanTitle}`.trim();
        if (
          fallbackQuery &&
          fallbackQuery.toLowerCase() !== primaryQuery.toLowerCase()
        ) {
          await delayMs(requestDelayMs, options.signal);
          if (!isCancelled()) {
            const secondHits = await runSearchWithSingleRetry(fallbackQuery);
            for (const hit of secondHits) {
              if (hit?.id && !candidatesById.has(hit.id)) {
                candidatesById.set(hit.id, hit);
              }
            }
            evaluated = evaluateCandidates(source, candidatesById, highThreshold, lowThreshold);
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
    let handledByWorker = 0;
    while (true) {
      if (isCancelled()) {
        cancelled = true;
        return;
      }
      const index = cursor++;
      if (index >= total) return;

      const source = candidates[index];
      const cacheKey = buildCacheKey(source);
      const preCached = sharedCache?.get(cacheKey);
      let outcome: Omit<TrackMatchResult, 'source'>;

      if (preCached) {
        outcome = preCached;
      } else {
        let cachedPromise = batchCache.get(cacheKey);
        if (!cachedPromise) {
          if (handledByWorker > 0 && requestDelayMs > 0) {
            await delayMs(requestDelayMs, options.signal);
            if (isCancelled()) {
              cancelled = true;
              return;
            }
          }
          cachedPromise = resolveSingle(source);
          batchCache.set(cacheKey, cachedPromise);
          handledByWorker += 1;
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
