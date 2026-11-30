/**
 * Linha do tempo granular de início de reprodução (TTFA), somente em Modo Desenvolvedor.
 *
 * Quebra o tempo entre o toque e o 1º áudio real em etapas:
 *   pressIn → tap → snapshot da fila → (URL pronta no MISS) → chamada nativa enviada →
 *   chamada nativa resolvida → estados nativos (loading/buffering/ready/playing) → 1º áudio
 * e correlaciona com o log de requisições do micro-proxy Genjutsu (Range, 1º byte, cauda, upstream).
 *
 * Todos os timestamps são epoch ms (Date.now()), comparáveis com System.currentTimeMillis() do Kotlin.
 * Fora do Modo Desenvolvedor todas as funções são no-op.
 */

import { isDevModeEnabled } from './devMode';
import type { ProxyRequestLogEntry } from './headCache';

export type StartTimelineSource = 'genjutsu_hit' | 'network_miss' | 'local';

export type StartTimelineMark =
  | 'queue_snapshot'
  | 'url_ready'
  | 'native_sent'
  | 'native_resolved'
  | 'state_loading'
  | 'state_buffering'
  | 'state_ready'
  | 'state_playing'
  | 'first_audio';

export type StartTimelineStatus = 'running' | 'done' | 'timeout' | 'superseded';

export interface StartTimeline {
  id: number;
  trackId: string;
  trackTitle: string;
  source?: StartTimelineSource;
  tapAt: number;
  pressInAt?: number;
  marks: Partial<Record<StartTimelineMark, number>>;
  queueSnapshotFromMirror?: boolean;
  proxyRequests: ProxyRequestLogEntry[];
  status: StartTimelineStatus;
}

export const MAX_START_TIMELINES = 10;
export const PRESS_IN_MAX_AGE_MS = 2000;
export const FIRST_AUDIO_PROBE_INTERVAL_MS = 20;
export const FIRST_AUDIO_PROBE_MAX_MS = 2500;
/** Posição mínima (s) para considerar que o áudio começou a sair de fato. */
export const FIRST_AUDIO_POSITION_EPSILON_SEC = 0.05;
/** Tolerância (ms) acima do tempo decorrido para descartar posição residual da faixa anterior. */
const FIRST_AUDIO_STALE_TOLERANCE_MS = 500;

let timelines: StartTimeline[] = [];
let current: StartTimeline | null = null;
let nextId = 1;
const pressIns = new Map<string, number>();
let probeTimer: ReturnType<typeof setTimeout> | null = null;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of Array.from(listeners)) {
    try {
      listener();
    } catch {
      // Isola falhas de assinantes
    }
  }
}

function unref(timer: ReturnType<typeof setTimeout> | null): void {
  if (timer && typeof (timer as { unref?: () => void }).unref === 'function') {
    (timer as { unref: () => void }).unref();
  }
}

function cancelProbe(): void {
  if (probeTimer) {
    clearTimeout(probeTimer);
    probeTimer = null;
  }
}

export function markPressIn(trackId: string, at: number = Date.now()): void {
  if (!trackId || !isDevModeEnabled()) return;
  pressIns.set(trackId, at);
  if (pressIns.size > 20) {
    const oldest = pressIns.keys().next().value;
    if (oldest !== undefined) pressIns.delete(oldest);
  }
}

export function beginStartTimeline(input: {
  trackId: string;
  trackTitle: string;
  tapAt: number;
}): void {
  if (!isDevModeEnabled() || !input.trackId) {
    current = null;
    return;
  }
  cancelProbe();
  if (current && current.status === 'running') {
    current.status = 'superseded';
  }
  const pressInAt = pressIns.get(input.trackId);
  pressIns.delete(input.trackId);
  const timeline: StartTimeline = {
    id: nextId++,
    trackId: input.trackId,
    trackTitle: input.trackTitle,
    tapAt: input.tapAt,
    pressInAt:
      pressInAt !== undefined &&
      pressInAt <= input.tapAt &&
      input.tapAt - pressInAt <= PRESS_IN_MAX_AGE_MS
        ? pressInAt
        : undefined,
    marks: {},
    proxyRequests: [],
    status: 'running',
  };
  current = timeline;
  timelines = [timeline, ...timelines].slice(0, MAX_START_TIMELINES);
  notify();
}

function getRunning(trackId?: string): StartTimeline | null {
  if (!current || current.status !== 'running') return null;
  if (trackId && current.trackId !== trackId) return null;
  return current;
}

export function markStartTimeline(
  mark: StartTimelineMark,
  trackId?: string,
  at: number = Date.now()
): void {
  const t = getRunning(trackId);
  if (!t || t.marks[mark] !== undefined) return;
  t.marks[mark] = at;
}

export function setStartTimelineSource(source: StartTimelineSource, trackId?: string): void {
  const t = getRunning(trackId);
  if (t) t.source = source;
}

export function setStartTimelineQueueSnapshotOrigin(fromMirror: boolean, trackId?: string): void {
  const t = getRunning(trackId);
  if (t) t.queueSnapshotFromMirror = fromMirror;
}

const STATE_TO_MARK: Record<string, StartTimelineMark> = {
  loading: 'state_loading',
  buffering: 'state_buffering',
  ready: 'state_ready',
  playing: 'state_playing',
};

/**
 * Registra estados nativos do player (chamado direto do listener do evento, fora do React).
 * Só considera estados após a chamada nativa ter sido enviada.
 */
export function markPlaybackStateForTimeline(state: string, at: number = Date.now()): void {
  const t = getRunning();
  if (!t || t.marks.native_sent === undefined) return;
  const mark = STATE_TO_MARK[String(state)];
  if (mark && t.marks[mark] === undefined) {
    t.marks[mark] = at;
  }
}

async function finalize(
  t: StartTimeline,
  status: StartTimelineStatus,
  fetchProxyLog?: () => Promise<ProxyRequestLogEntry[]>,
  onComplete?: (timeline: StartTimeline) => void
): Promise<void> {
  if (t.status !== 'running') return;
  t.status = status;
  if (onComplete) {
    try {
      onComplete({
        ...t,
        marks: { ...t.marks },
        proxyRequests: [...t.proxyRequests],
      });
    } catch {
      // Isola falhas do callback
    }
  }
  if (fetchProxyLog) {
    try {
      const entries = await fetchProxyLog();
      t.proxyRequests = entries.filter(
        (e) =>
          e &&
          e.videoId === t.trackId &&
          e.acceptedAt >= t.tapAt - 100 &&
          e.acceptedAt <= t.tapAt + 30_000
      );
    } catch {
      t.proxyRequests = [];
    }
  }
  notify();
}

/**
 * Após State.Playing, faz polling curto de `getProgress()` até a posição avançar e retrocalcula
 * o instante real do 1º áudio (`sentAt - position * 1000`), eliminando atraso de renders do JS.
 */
export function startFirstAudioProbe(deps: {
  getProgress: () => Promise<{ position: number }>;
  fetchProxyLog?: () => Promise<ProxyRequestLogEntry[]>;
  onComplete?: (timeline: StartTimeline) => void;
  intervalMs?: number;
  maxMs?: number;
}): void {
  const t = getRunning();
  if (!t) return;
  cancelProbe();
  const intervalMs = deps.intervalMs ?? FIRST_AUDIO_PROBE_INTERVAL_MS;
  const deadline = Date.now() + (deps.maxMs ?? FIRST_AUDIO_PROBE_MAX_MS);

  const tick = async () => {
    probeTimer = null;
    if (current !== t || t.status !== 'running') return;
    const sentAt = Date.now();
    let position = 0;
    try {
      position = (await deps.getProgress())?.position ?? 0;
    } catch {
      position = 0;
    }
    if (current !== t || t.status !== 'running') return;
    const now = Date.now();
    const floorAt = Math.max(t.tapAt, t.marks.native_sent ?? t.tapAt);
    const posMs = position * 1000;
    // Descarta posição residual da faixa anterior quando excede o tempo decorrido desde o envio nativo
    const isPlausiblePosition =
      posMs <= Math.max(0, now - floorAt) + FIRST_AUDIO_STALE_TOLERANCE_MS;
    if (position > FIRST_AUDIO_POSITION_EPSILON_SEC && isPlausiblePosition) {
      t.marks.first_audio = Math.max(floorAt, Math.round(sentAt - posMs));
      void finalize(t, 'done', deps.fetchProxyLog, deps.onComplete);
      return;
    }
    if (now >= deadline) {
      void finalize(t, 'timeout', deps.fetchProxyLog, deps.onComplete);
      return;
    }
    probeTimer = setTimeout(() => {
      void tick();
    }, intervalMs);
    unref(probeTimer);
  };

  void tick();
}

export function getRecentStartTimelines(): StartTimeline[] {
  return timelines.map((t) => ({
    ...t,
    marks: { ...t.marks },
    proxyRequests: [...t.proxyRequests],
  }));
}

export function subscribeStartTimelines(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function clearStartTimelines(): void {
  cancelProbe();
  timelines = [];
  current = null;
  pressIns.clear();
  notify();
}

function delta(from?: number, to?: number): number | null {
  if (from === undefined || to === undefined || !from || !to) return null;
  return Math.round(to - from);
}

function fmt(ms: number | null): string {
  return ms === null ? '—' : `${ms} ms`;
}

const SOURCE_LABEL: Record<StartTimelineSource, string> = {
  genjutsu_hit: 'GENJUTSU HIT',
  network_miss: 'MISS',
  local: 'LOCAL',
};

export interface StartTimelineSummary {
  headline: string;
  steps: string[];
  proxyLines: string[];
}

/**
 * 1º byte entregue pelo proxy ao ExoPlayer (relógio nativo), quando o log do proxy está disponível.
 * É o marco mais fiel do início real no HIT: o ExoPlayer já está lendo o head local.
 */
export function getProxyFirstByteAt(t: StartTimeline): number | undefined {
  const firstByte = t.proxyRequests
    .map((e) => e.firstByteAt)
    .filter((at) => typeof at === 'number' && at > 0 && at >= t.tapAt)
    .sort((a, b) => a - b)[0];
  return firstByte;
}

export function summarizeStartTimeline(t: StartTimeline): StartTimelineSummary {
  const m = t.marks;
  const sourceLabel = t.source ? SOURCE_LABEL[t.source] : '?';
  const proxyFirstByteAt = getProxyFirstByteAt(t);
  const statusSuffix =
    t.status === 'running'
      ? ' (medindo...)'
      : t.status === 'superseded'
        ? ' (interrompido)'
        : '';
  // Marco principal: relógio nativo (1º byte no proxy) > play aceito pelo nativo.
  // Eventos de estado/posição chegam ao JS atrasados pelos renders e são exibidos como "UI".
  const headline = proxyFirstByteAt
    ? `${sourceLabel} • ${t.trackTitle} • início nativo ${fmt(
        delta(t.tapAt, proxyFirstByteAt)
      )} (1º byte proxy)${statusSuffix}`
    : `${sourceLabel} • ${t.trackTitle} • início nativo ${fmt(
        delta(t.tapAt, m.native_resolved)
      )} (play aceito)${statusSuffix}`;

  const steps: string[] = [];
  if (t.pressInAt) steps.push(`pressIn→tap: ${fmt(delta(t.pressInAt, t.tapAt))}`);
  steps.push(
    `tap→snapshot fila: ${fmt(delta(t.tapAt, m.queue_snapshot))}${
      t.queueSnapshotFromMirror === undefined
        ? ''
        : t.queueSnapshotFromMirror
          ? ' (espelho JS)'
          : ' (bridge)'
    }`
  );
  if (m.url_ready) steps.push(`tap→URL pronta: ${fmt(delta(t.tapAt, m.url_ready))}`);
  steps.push(`tap→chamada nativa: ${fmt(delta(t.tapAt, m.native_sent))}`);
  steps.push(`nativa enviada→resolvida: ${fmt(delta(m.native_sent, m.native_resolved))}`);
  if (proxyFirstByteAt) {
    steps.push(`nativa→1º byte proxy: ${fmt(delta(m.native_sent, proxyFirstByteAt))}`);
  }
  // Abaixo: instantes em que o JS processou os eventos (inclui atraso de renders do App)
  if (m.state_loading) {
    steps.push(`nativa→loading (UI): ${fmt(delta(m.native_sent, m.state_loading))}`);
  }
  if (m.state_buffering) {
    steps.push(`nativa→buffering (UI): ${fmt(delta(m.native_sent, m.state_buffering))}`);
  }
  if (m.state_ready) {
    steps.push(`nativa→ready (UI): ${fmt(delta(m.native_sent, m.state_ready))}`);
  }
  steps.push(`nativa→playing (UI): ${fmt(delta(m.native_sent, m.state_playing))}`);
  const originLabel = t.pressInAt ? 'pressIn' : 'tap';
  steps.push(`${originLabel}→1º áudio real: ${fmt(delta(t.pressInAt ?? t.tapAt, m.first_audio))}`);

  const proxyLines = t.proxyRequests.map((e, idx) => {
    const range = e.rangeHeader ? `Range ${e.rangeHeader}` : 'sem Range';
    const parts = [
      `#${idx + 1} ${e.method || '?'} ${range} • ${e.branch} ${e.status || ''}`.trim(),
      `nativa→accept ${fmt(delta(m.native_sent, e.acceptedAt))}`,
      `accept→1º byte ${fmt(delta(e.acceptedAt, e.firstByteAt))}`,
    ];
    if (e.headBytes > 0) parts.push(`head ${Math.round(e.headBytes / 1024)} KB`);
    if (e.tailWaitStartAt) {
      parts.push(
        `espera cauda ${e.tailReadyAt ? fmt(delta(e.tailWaitStartAt, e.tailReadyAt)) : 'não chegou'}`
      );
    }
    if (e.upstreamStartAt) {
      parts.push(
        `upstream ${fmt(delta(e.upstreamStartAt, e.upstreamResponseAt))} (HTTP ${
          e.upstreamStatus || '?'
        })`
      );
    }
    if (e.error) parts.push(`erro ${e.error}`);
    return parts.join(' • ');
  });

  return { headline, steps, proxyLines };
}

/** Exporta as timelines em JSON (para copiar/compartilhar a partir do Dev Menu). */
export function serializeStartTimelines(): string {
  return JSON.stringify(getRecentStartTimelines(), null, 2);
}

export function resetPlaybackTimelineForTest(): void {
  cancelProbe();
  timelines = [];
  current = null;
  nextId = 1;
  pressIns.clear();
  listeners.clear();
}
