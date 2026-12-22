import TrackPlayer, {
  AppKilledPlaybackBehavior,
  Capability,
  Event,
  RepeatMode,
  State,
  Track,
} from 'react-native-track-player';
import { getInstalledExtensionRangeParamHosts } from './mediaProvider';

export { RepeatMode, Track };

/**
 * Espelho JS da fila nativa (evita `getQueue`/`getActiveTrackIndex` no caminho crítico do toque).
 * Versionado: qualquer mutação da fila (por este módulo) ou evento nativo de troca de faixa
 * invalida o espelho; ele só volta a ser válido após um `refreshQueueSnapshot()` sem mutação concorrente.
 */
let queueMirror: Track[] = [];
let activeIndexMirror: number | undefined;
let queueMirrorVersion = 0;
let queueMirrorValid = false;

export interface VersionedQueueSnapshot {
  queue: Track[];
  activeIndex: number | undefined;
  version: number;
}

export function invalidateQueueMirror(): void {
  queueMirrorVersion += 1;
  queueMirrorValid = false;
}

/** Retorna o espelho da fila se estiver consistente com a fila nativa; senão `null`. */
export function getFreshQueueSnapshot(): VersionedQueueSnapshot | null {
  if (!queueMirrorValid) return null;
  return {
    queue: [...queueMirror],
    activeIndex: activeIndexMirror,
    version: queueMirrorVersion,
  };
}

export function isQueueMirrorVersionCurrent(version: number): boolean {
  return queueMirrorValid && version === queueMirrorVersion;
}

/**
 * Lê fila + índice ativo da ponte nativa (em paralelo, 1 round-trip efetivo) e atualiza o espelho
 * se nenhuma mutação ocorreu durante a leitura.
 */
export async function refreshQueueSnapshot(): Promise<{
  queue: Track[];
  activeIndex: number | undefined;
}> {
  // Versão capturada antes de qualquer await: mutações concorrentes desde a chamada invalidam a leitura
  const startedVersion = queueMirrorVersion;
  await setupPlayer();
  const [queue, activeIndex] = await Promise.all([
    TrackPlayer.getQueue(),
    TrackPlayer.getActiveTrackIndex(),
  ]);
  if (startedVersion === queueMirrorVersion) {
    queueMirror = [...queue];
    activeIndexMirror = activeIndex;
    queueMirrorValid = true;
  } else {
    // Leitura descartada por mutação concorrente: sem nova tentativa o espelho ficaria inválido
    // até a próxima sincronização e o próximo toque cairia no caminho lento (bridge + render).
    scheduleQueueMirrorSelfHeal();
  }
  return { queue, activeIndex };
}

/**
 * Autorregeneração do espelho: após rajadas de mutações (pré-enfileiramento de recomendadas,
 * blocos de playlist) ou leituras descartadas por corrida, revalida o espelho em background
 * assim que a fila para de mudar. Debounce agrupa a rajada em uma única leitura no bridge.
 */
export const QUEUE_MIRROR_SELF_HEAL_DELAY_MS = 250;
let queueMutationsInFlight = 0;
let selfHealTimer: ReturnType<typeof setTimeout> | null = null;
let selfHealDelayOverrideMs: number | null = null;

function scheduleQueueMirrorSelfHeal(): void {
  if (selfHealTimer) {
    clearTimeout(selfHealTimer);
  }
  const delay = selfHealDelayOverrideMs ?? QUEUE_MIRROR_SELF_HEAL_DELAY_MS;
  selfHealTimer = setTimeout(() => {
    selfHealTimer = null;
    // Mutação em andamento reagenda ao terminar; espelho já válido dispensa a leitura
    if (queueMutationsInFlight > 0 || queueMirrorValid) return;
    void refreshQueueSnapshot().catch(() => {});
  }, delay);
  const timer = selfHealTimer as { unref?: () => void };
  if (typeof timer.unref === 'function') {
    timer.unref();
  }
}

export function setQueueMirrorSelfHealDelayForTest(ms: number | null): void {
  selfHealDelayOverrideMs = ms;
}

export function resetQueueMirrorForTest(): void {
  queueMirror = [];
  activeIndexMirror = undefined;
  queueMirrorVersion += 1;
  queueMirrorValid = false;
  queueMutationsInFlight = 0;
  selfHealDelayOverrideMs = null;
  if (selfHealTimer) {
    clearTimeout(selfHealTimer);
    selfHealTimer = null;
  }
}

async function withQueueMutation<T>(fn: () => Promise<T>): Promise<T> {
  invalidateQueueMirror();
  queueMutationsInFlight += 1;
  try {
    return await fn();
  } finally {
    queueMutationsInFlight = Math.max(0, queueMutationsInFlight - 1);
    invalidateQueueMirror();
    scheduleQueueMirrorSelfHeal();
  }
}

/**
 * Assina mudanças de estado do player direto no emissor nativo (fora do ciclo de render do React),
 * para timestamps precisos de TTFA.
 */
export function subscribePlaybackStateEvents(
  listener: (state: string, at: number) => void
): () => void {
  const subscribe = (TrackPlayer as { addEventListener?: unknown }).addEventListener;
  if (typeof subscribe !== 'function') {
    return () => {};
  }
  const sub = TrackPlayer.addEventListener(Event.PlaybackState, (evt: { state?: unknown }) => {
    listener(String(evt?.state ?? ''), Date.now());
  });
  return () => {
    try {
      sub?.remove?.();
    } catch {
      // ignore
    }
  };
}

export const PLAYER_SETUP_OPTIONS = {
  autoHandleInterruptions: true,
  playBuffer: 0.5,
  minBuffer: 15,
  maxBuffer: 50,
  backBuffer: 5,
  maxCacheSize: 51200,
} as const;

const RANGE_PARAM_REGEX = /[?&]range=/i;

function matchesHostPattern(hostname: string, pattern: string): boolean {
  const host = hostname.trim().toLowerCase();
  const norm = pattern.trim().toLowerCase();
  if (!host || !norm) return false;
  if (norm.startsWith('*.')) {
    const suffix = norm.slice(2);
    return (
      suffix.includes('.') &&
      (host === suffix || (host.endsWith(`.${suffix}`) && host.length > suffix.length + 1))
    );
  }
  return host === norm;
}

/**
 * Anexa `range=0-(contentLength-1)` em URLs HTTP cujos hosts estejam declarados em
 * `manifest.syncRules.rangeParamHosts` (ou `hostPatterns`), sem alterar URLs já particionadas.
 */
export function buildUnthrottledPlaybackUrl(
  streamUrl: string,
  contentLength?: number,
  hostPatterns?: readonly string[]
): string {
  if (!streamUrl || !contentLength || !Number.isFinite(contentLength) || contentLength <= 0) {
    return streamUrl;
  }
  const endByte = Math.floor(contentLength) - 1;
  if (endByte < 0) {
    return streamUrl;
  }
  const patterns = hostPatterns ?? getInstalledExtensionRangeParamHosts();
  if (!patterns || patterns.length === 0) {
    return streamUrl;
  }
  let parsed: URL;
  try {
    parsed = new URL(streamUrl);
  } catch {
    return streamUrl;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return streamUrl;
  }
  if (!patterns.some((p) => matchesHostPattern(parsed.hostname, p))) {
    return streamUrl;
  }
  const hashIdx = streamUrl.indexOf('#');
  const base = hashIdx >= 0 ? streamUrl.slice(0, hashIdx) : streamUrl;
  const fragment = hashIdx >= 0 ? streamUrl.slice(hashIdx) : '';
  if (RANGE_PARAM_REGEX.test(base)) {
    return streamUrl;
  }
  const sep = base.includes('?') ? '&' : '?';
  return `${base}${sep}range=0-${endByte}${fragment}`;
}

// Controle de concorrência e estado da inicialização singleton
let setupPlayerPromise: Promise<boolean> | null = null;
let isPlayerInitialized = false;

/**
 * Inicializa o serviço nativo do TrackPlayer com tratamento estrito de concorrência.
 * Garante idempotência: se chamado concorrentemente ou repetidas vezes,
 * retorna a mesma Promise em andamento ou true imediato se já inicializado.
 */
export async function setupPlayer(): Promise<boolean> {
  if (isPlayerInitialized) {
    return true;
  }

  if (setupPlayerPromise) {
    return setupPlayerPromise;
  }

  setupPlayerPromise = (async () => {
    try {
      try {
        await TrackPlayer.setupPlayer(PLAYER_SETUP_OPTIONS);
      } catch (nativeError: unknown) {
        // Trata Fast Refresh / Re-execuções em desenvolvimento onde o serviço nativo já foi instanciado
        const errorMessage = nativeError instanceof Error ? nativeError.message : String(nativeError);
        const isAlreadyInitialized =
          errorMessage.includes('already initialized') ||
          errorMessage.includes('player_already_initialized');

        if (!isAlreadyInitialized) {
          throw nativeError;
        }
      }

      // Configuração completa de capacidades para a MediaSession do Android
      await TrackPlayer.updateOptions({
        android: {
          // Desaloca o Foreground Service ao fechar o app pelo painel de tarefas recentes
          appKilledPlaybackBehavior:
            AppKilledPlaybackBehavior.StopPlaybackAndRemoveNotification,
          // Mantém o FGS vivo durante retentativas de rede e transição de fila em segundo plano
          stopForegroundGracePeriod: 45,
        },
        capabilities: [
          Capability.Play,
          Capability.Pause,
          Capability.SkipToNext,
          Capability.SkipToPrevious,
          Capability.SeekTo,
          Capability.JumpForward,
          Capability.JumpBackward,
          Capability.Stop,
        ],
        compactCapabilities: [
          Capability.Play,
          Capability.Pause,
          Capability.SkipToNext,
        ],
        notificationCapabilities: [
          Capability.Play,
          Capability.Pause,
          Capability.SkipToNext,
          Capability.SkipToPrevious,
          Capability.SeekTo,
          Capability.JumpForward,
          Capability.JumpBackward,
          Capability.Stop,
        ],
      });

      isPlayerInitialized = true;
      return true;
    } catch (error) {
      isPlayerInitialized = false;
      throw error;
    } finally {
      setupPlayerPromise = null;
    }
  })();

  return setupPlayerPromise;
}

export const DEFAULT_USER_AGENT = 'SonaryPlayer/1.0';

export interface PlayTrackParams {
  id: string;
  url: string;
  title: string;
  artist: string;
  artwork?: string;
  duration?: number;
  userAgent?: string;
  headers?: Record<string, string>;
  contentType?: string;
}

function normalizeTrackHeaders(
  isHttp: boolean,
  userAgent?: string,
  headers?: Record<string, string>
): Record<string, string> | undefined {
  if (headers) {
    return headers;
  }
  if (!isHttp) {
    return undefined;
  }
  return {
    'User-Agent': userAgent || DEFAULT_USER_AGENT,
  };
}

function normalizeTrackArtwork(artwork?: Track['artwork']): Track['artwork'] {
  if (typeof artwork === 'string') {
    const trimmed = artwork.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  return artwork || undefined;
}

function buildNormalizedTrack(params: PlayTrackParams): Track {
  const isHttp = typeof params.url === 'string' && params.url.startsWith('http');
  const userAgent = params.userAgent || (isHttp ? DEFAULT_USER_AGENT : undefined);
  const headers = normalizeTrackHeaders(isHttp, userAgent, params.headers);

  return {
    id: params.id,
    url: params.url,
    title: params.title,
    artist: params.artist,
    artwork: normalizeTrackArtwork(params.artwork),
    duration: params.duration,
    userAgent,
    headers,
    contentType: params.contentType || (isHttp ? 'audio/mp4' : undefined),
  };
}

function normalizeQueueTrack(t: Track): Track {
  const isHttp = typeof t.url === 'string' && t.url.startsWith('http');
  const userAgent = t.userAgent || (isHttp ? DEFAULT_USER_AGENT : undefined);
  return {
    ...t,
    artwork: normalizeTrackArtwork(t.artwork),
    userAgent,
    headers: normalizeTrackHeaders(isHttp, userAgent, t.headers as Record<string, string> | undefined),
    contentType: t.contentType || (isHttp ? 'audio/mp4' : undefined),
  };
}

async function replaceNativeQueue(tracks: Track[]): Promise<void> {
  if (typeof TrackPlayer.setQueue === 'function') {
    await TrackPlayer.setQueue(tracks);
    return;
  }
  await TrackPlayer.reset();
  if (tracks.length > 0) {
    await TrackPlayer.add(tracks);
  }
}

/**
 * Carrega uma única faixa no TrackPlayer e dispara a reprodução imediata.
 * Injeta headers e User-Agent de alta fidelidade para streams remotos prevenindo 403.
 */
export async function playTrack(params: PlayTrackParams): Promise<void> {
  await setupPlayer();
  const track = buildNormalizedTrack(params);

  await withQueueMutation(() => replaceQueueAndPlay([track]));
}

/**
 * Substitui a fila e dispara play em pipeline no bridge (sem round-trip intermediário).
 * Seguro porque o MusicModule do RNTP despacha cada @ReactMethod em ordem FIFO no MainScope
 * e os corpos de setQueue/add/skip/play não possuem pontos de suspensão.
 */
async function replaceQueueAndPlay(tracks: Track[], initialIndex: number = 0): Promise<void> {
  if (typeof TrackPlayer.setQueue === 'function') {
    const pending: Promise<unknown>[] = [TrackPlayer.setQueue(tracks)];
    if (initialIndex > 0 && initialIndex < tracks.length) {
      pending.push(TrackPlayer.skip(initialIndex));
    }
    pending.push(TrackPlayer.play());
    await Promise.all(pending);
    return;
  }
  await replaceNativeQueue(tracks);
  if (initialIndex > 0 && initialIndex < tracks.length) {
    await TrackPlayer.skip(initialIndex);
  }
  await TrackPlayer.play();
}

export interface PlayTrackQueueSnapshot {
  queue: Track[];
  activeIndex: number | undefined;
}

/**
 * Inicia a reprodução imediata da nova faixa preservando as faixas futuras já presentes
 * na fila ("A seguir"), removendo apenas eventuais duplicatas dela mesma.
 * Só reinicia a fila quando não houver nenhuma outra faixa na sequência.
 */
export async function playTrackPreservingQueue(
  params: PlayTrackParams,
  queueSnapshot?: PlayTrackQueueSnapshot
): Promise<{ preservedUpcomingCount: number }> {
  await setupPlayer();
  const track = buildNormalizedTrack(params);

  const [queue, activeIdx] = queueSnapshot
    ? ([queueSnapshot.queue, queueSnapshot.activeIndex] as const)
    : await Promise.all([
        TrackPlayer.getQueue(),
        TrackPlayer.getActiveTrackIndex(),
      ]);

  return withQueueMutation(async () => {
    if (activeIdx === undefined || activeIdx < 0 || activeIdx >= queue.length) {
      await replaceQueueAndPlay([track]);
      return { preservedUpcomingCount: 0 };
    }

    const duplicateIndices: number[] = [];
    let remainingUpcomingCount = 0;
    for (let i = activeIdx + 1; i < queue.length; i++) {
      if (queue[i].id === track.id) {
        duplicateIndices.push(i);
      } else {
        remainingUpcomingCount++;
      }
    }

    if (remainingUpcomingCount === 0) {
      await replaceQueueAndPlay([track]);
      return { preservedUpcomingCount: 0 };
    }

    // Pipeline no bridge (FIFO no MainScope do RNTP): remoções em ordem decrescente para manter
    // os índices anteriores intactos, depois add -> skip -> play sem round-trips intermediários.
    const pending: Promise<unknown>[] = [];
    for (let i = duplicateIndices.length - 1; i >= 0; i--) {
      pending.push(TrackPlayer.remove(duplicateIndices[i]));
    }
    const insertIndex = activeIdx + 1;
    pending.push(TrackPlayer.add(track, insertIndex));
    pending.push(TrackPlayer.skip(insertIndex));
    pending.push(TrackPlayer.play());
    await Promise.all(pending);

    return { preservedUpcomingCount: remainingUpcomingCount };
  });
}

/**
 * Indica se o usuário quer a música tocando (continua `true` quando a reprodução para por erro de rede
 * e vira `false` em pausa, stop ou perda de foco de áudio).
 */
export async function getPlayWhenReady(): Promise<boolean> {
  await setupPlayer();
  return TrackPlayer.getPlayWhenReady();
}

/**
 * Troca apenas a fonte de áudio da faixa ativa e continua da posição atual, mantendo as demais faixas.
 * Retorna `false` sem tocar na fila se a faixa ativa já não for `params.id`.
 *
 * Usa add -> skip -> remove em vez de `setQueue` para a faixa ativa manter sempre o mesmo id:
 * `setQueue` ativaria a faixa 0 por um instante, gerando histórico e recomendações indevidos.
 */
export async function replaceActiveTrackSource(params: PlayTrackParams): Promise<boolean> {
  await setupPlayer();
  const track = buildNormalizedTrack(params);
  const [queue, activeIdx, progress] = await Promise.all([
    TrackPlayer.getQueue(),
    TrackPlayer.getActiveTrackIndex(),
    TrackPlayer.getProgress(),
  ]);
  if (activeIdx === undefined || queue[activeIdx]?.id !== track.id) {
    return false;
  }

  await withQueueMutation(() =>
    Promise.all([
      TrackPlayer.add(track, activeIdx + 1),
      TrackPlayer.skip(activeIdx + 1, Math.max(0, progress.position || 0)),
      TrackPlayer.remove(activeIdx),
      TrackPlayer.play(),
    ])
  );
  return true;
}

/**
 * Atualiza a fonte de uma faixa futura inativa na fila nativa (sem interromper a faixa ativa),
 * adicionando a nova versão ANTES de remover a antiga e revalidando índice/ID sob fila serializada.
 */
export async function replaceUpcomingTrackAtIndex(
  index: number,
  expectedTrackId: string,
  params: PlayTrackParams
): Promise<boolean> {
  let replaced = false;
  const run = async () => {
    await setupPlayer();
    const [queue, activeIdx] = await Promise.all([
      TrackPlayer.getQueue(),
      TrackPlayer.getActiveTrackIndex(),
    ]);
    if (
      activeIdx === undefined ||
      index <= activeIdx ||
      index >= queue.length ||
      queue[index]?.id !== expectedTrackId
    ) {
      return;
    }
    const normalized = buildNormalizedTrack(params);
    await withQueueMutation(async () => {
      // Adiciona antes de remover para nunca deixar a fila vazia nem remover a faixa ativa em caso de corrida
      await TrackPlayer.add(normalized, index);
      await TrackPlayer.remove(index + 1);
    });
    replaced = true;
  };
  queueMoveChain = queueMoveChain.then(run, run);
  await queueMoveChain;
  return replaced;
}

/**
 * Insere uma faixa em uma posição futura específica da fila nativa (> activeIndex),
 * preservando a reprodução ativa e a ordem relativa da playlist.
 */
export async function insertUpcomingTrackAtIndex(
  track: Track,
  insertIndex: number
): Promise<boolean> {
  let inserted = false;
  const run = async () => {
    await setupPlayer();
    const [queue, activeIdx] = await Promise.all([
      TrackPlayer.getQueue(),
      TrackPlayer.getActiveTrackIndex(),
    ]);
    const minIndex = activeIdx !== undefined && activeIdx >= 0 ? activeIdx + 1 : 0;
    const clampedIndex = Math.max(minIndex, Math.min(queue.length, insertIndex));
    const normalized = normalizeQueueTrack(track);
    await withQueueMutation(async () => {
      if (clampedIndex >= queue.length) {
        await TrackPlayer.add(normalized);
      } else {
        await TrackPlayer.add(normalized, clampedIndex);
      }
    });
    inserted = true;
  };
  queueMoveChain = queueMoveChain.then(run, run);
  await queueMoveChain;
  return inserted;
}

/**
 * Carrega uma lista completa de faixas no TrackPlayer, seleciona o índice inicial e reproduz.
 * Permite reprodução contínua (Up Next / Auto-Advance nativo do ExoPlayer).
 */
export async function playTrackList(tracks: Track[], initialIndex: number = 0): Promise<void> {
  if (!tracks || tracks.length === 0) return;

  await setupPlayer();
  const normalizedTracks = tracks.map(normalizeQueueTrack);
  await withQueueMutation(() => replaceQueueAndPlay(normalizedTracks, initialIndex));
}

/**
 * Adiciona faixas adicionais ao fim da fila nativa sem interromper a reprodução ativa.
 */
export async function addTracksToQueue(tracks: Track[]): Promise<void> {
  if (!tracks || tracks.length === 0) return;
  await setupPlayer();

  const normalizedTracks = tracks.map(normalizeQueueTrack);

  await withQueueMutation(() => TrackPlayer.add(normalizedTracks));
}

/**
 * Avança para a próxima faixa na fila nativa de forma resiliente.
 * Retorna true se avançou com sucesso no ExoPlayer, false se atingiu o fim da fila ou houve erro.
 */
export async function skipToNext(): Promise<boolean> {
  try {
    await setupPlayer();
    await withQueueMutation(() => TrackPlayer.skipToNext());
    return true;
  } catch (err) {
    console.warn('[Player] Fim da fila ou erro no skipToNext:', err);
    return false;
  }
}

/**
 * Retrocede para a faixa anterior na fila nativa de forma resiliente.
 * Se a música já tocou mais de 3 segundos, reinicia a reprodução da faixa atual (padrão de mercado).
 * Se tocou menos de 3 segundos, retrocede para a faixa anterior da fila nativa.
 * Retorna true se a ação foi executada com sucesso, false caso contrário.
 */
export async function skipToPrevious(forcePreviousTrack: boolean = false): Promise<boolean> {
  try {
    await setupPlayer();
    if (forcePreviousTrack === true) {
      const activeIdx = await TrackPlayer.getActiveTrackIndex();
      if (activeIdx !== undefined && activeIdx > 0) {
        // Usa skip(index) direto porque TrackPlayer.skipToPrevious() no KotlinAudio/ExoPlayer também reinicia a faixa após 3s
        await withQueueMutation(() => TrackPlayer.skip(activeIdx - 1));
        return true;
      }
      return false;
    }
    const progress = await TrackPlayer.getProgress();
    if (progress.position > 3) {
      await TrackPlayer.seekTo(0);
      return true;
    }
    await withQueueMutation(() => TrackPlayer.skipToPrevious());
    return true;
  } catch (err) {
    if (forcePreviousTrack !== true) {
      try {
        await TrackPlayer.seekTo(0);
      } catch {}
    }
    console.warn('[Player] Início da fila ou erro no skipToPrevious:', err);
    return false;
  }
}

/**
 * Alterna entre Reprodução e Pausa baseado no estado atual da MediaSession.
 */
export async function togglePlayback(): Promise<void> {
  await setupPlayer();
  const playbackState = await TrackPlayer.getPlaybackState();
  const state = playbackState.state;

  if (state === State.Playing) {
    await TrackPlayer.pause();
  } else {
    await TrackPlayer.play();
  }
}

/**
 * Avança ou retrocede para uma posição específica em segundos.
 */
export async function seekTo(positionInSeconds: number): Promise<void> {
  await setupPlayer();
  await TrackPlayer.seekTo(positionInSeconds);
}

/**
 * Salta uma quantidade relativa de segundos (ex: +15s ou -15s).
 */
export async function seekRelative(seconds: number): Promise<void> {
  await setupPlayer();
  const progress = await TrackPlayer.getProgress();
  const target = Math.max(0, Math.min(progress.duration, progress.position + seconds));
  await TrackPlayer.seekTo(target);
}

/**
 * Obtém a lista atual de faixas na fila do TrackPlayer.
 */
export async function getQueue(): Promise<Track[]> {
  await setupPlayer();
  return TrackPlayer.getQueue();
}

/**
 * Interrompe a reprodução e limpa a fila do player.
 */
export async function resetPlayer(): Promise<void> {
  await setupPlayer();
  await withQueueMutation(() => TrackPlayer.reset());
}

/**
 * Define o modo de repetição nativo (Off, Track, Queue).
 */
export async function setRepeatMode(mode: RepeatMode): Promise<RepeatMode> {
  await setupPlayer();
  return TrackPlayer.setRepeatMode(mode);
}

/**
 * Obtém o modo de repetição atual do player nativo.
 */
export async function getRepeatMode(): Promise<RepeatMode> {
  await setupPlayer();
  return TrackPlayer.getRepeatMode();
}

/**
 * Define o volume de reprodução (0.0 até 1.0).
 */
export async function setVolume(level: number): Promise<void> {
  await setupPlayer();
  const clamped = Math.max(0, Math.min(1, level));
  await TrackPlayer.setVolume(clamped);
}

/**
 * Obtém o volume atual de reprodução (0.0 até 1.0).
 */
export async function getVolume(): Promise<number> {
  await setupPlayer();
  return TrackPlayer.getVolume();
}

/**
 * Obtém a faixa ativa atualmente no player nativo.
 */
export async function getActiveTrack(): Promise<Track | undefined> {
  await setupPlayer();
  return TrackPlayer.getActiveTrack();
}

/**
 * Obtém o estado atual de reprodução no player nativo (Playing, Paused, Ended, Error, etc.).
 */
export async function getPlaybackState(): Promise<{ state: State }> {
  await setupPlayer();
  return TrackPlayer.getPlaybackState();
}

/**
 * Obtém o progresso atual de reprodução (posição, duração, buffer).
 */
export async function getProgress(): Promise<{ position: number; duration: number; buffered: number }> {
  await setupPlayer();
  return TrackPlayer.getProgress();
}

/**
 * Pausa a reprodução nativa sem alterar a fila.
 */
export async function pausePlayer(): Promise<void> {
  await setupPlayer();
  await TrackPlayer.pause();
}

/**
 * Inicia ou retoma a reprodução nativa de forma idempotente (nunca pausa se já estiver tocando).
 */
export async function resumePlayer(): Promise<void> {
  await setupPlayer();
  await TrackPlayer.play();
}

/**
 * Obtém o índice da faixa ativa atualmente na fila nativa.
 */
export async function getActiveTrackIndex(): Promise<number | undefined> {
  await setupPlayer();
  return TrackPlayer.getActiveTrackIndex();
}

/**
 * Insere a faixa imediatamente a seguir na fila nativa (activeTrackIndex + 1)
 * sem interromper a reprodução da faixa atual.
 */
export async function playNextTrack(track: Track): Promise<void> {
  await setupPlayer();
  const queue = await TrackPlayer.getQueue();
  const activeIdx = await TrackPlayer.getActiveTrackIndex();

  const normalizedTrack = normalizeQueueTrack(track);

  await withQueueMutation(async () => {
    if (activeIdx === undefined || activeIdx < 0 || queue.length === 0) {
      await TrackPlayer.add(normalizedTrack);
    } else {
      await TrackPlayer.add(normalizedTrack, activeIdx + 1);
    }
  });
}

/**
 * Adiciona uma faixa ao final absoluto da fila nativa sem interromper o playback.
 */
export async function addTrackToEndOfQueue(track: Track): Promise<void> {
  await setupPlayer();
  const normalizedTrack = normalizeQueueTrack(track);
  await withQueueMutation(() => TrackPlayer.add(normalizedTrack));
}

/**
 * Remove uma faixa específica da fila pelo índice.
 * Impede a remoção da faixa ativa ou de índices inválidos para evitar quebra de playback.
 */
export async function removeTrackFromQueue(index: number): Promise<boolean> {
  await setupPlayer();
  const queue = await TrackPlayer.getQueue();
  const activeIdx = await TrackPlayer.getActiveTrackIndex();

  if (index < 0 || index >= queue.length) {
    return false;
  }

  if (activeIdx !== undefined && index === activeIdx) {
    return false;
  }

  await withQueueMutation(() => TrackPlayer.remove(index));
  return true;
}

let queueMoveChain: Promise<void> = Promise.resolve();

/**
 * Move uma faixa de uma posição para outra na fila nativa com validação estrita de limites.
 * Para faixas inativas do mesmo lado da faixa ativa, usa remove + add em vez de TrackPlayer.move,
 * evitando o bug do KotlinAudio v2.1.0 (que subtrai 1 ao mover para cima e dessincroniza a fila).
 */
export async function moveTrackInQueue(fromIndex: number, toIndex: number): Promise<boolean> {
  let moved = false;

  const run = async () => {
    await setupPlayer();
    const queue = await TrackPlayer.getQueue();

    if (
      fromIndex < 0 ||
      fromIndex >= queue.length ||
      toIndex < 0 ||
      toIndex >= queue.length ||
      fromIndex === toIndex
    ) {
      return;
    }

    const activeIdx = await TrackPlayer.getActiveTrackIndex();
    const trackToMove = queue[fromIndex];
    const canReorderViaRemoveAdd =
      Boolean(trackToMove) &&
      (activeIdx === undefined ||
        (fromIndex > activeIdx && toIndex > activeIdx) ||
        (fromIndex < activeIdx && toIndex < activeIdx));

    await withQueueMutation(async () => {
      if (canReorderViaRemoveAdd) {
        await TrackPlayer.remove(fromIndex);
        await TrackPlayer.add(trackToMove, toIndex);
      } else {
        await TrackPlayer.move(fromIndex, toIndex);
      }
    });
    moved = true;
  };

  queueMoveChain = queueMoveChain.then(run, run);
  await queueMoveChain;
  return moved;
}

/**
 * Salta diretamente para um índice absoluto na fila nativa.
 */
export async function skipToIndex(index: number): Promise<void> {
  await setupPlayer();
  await withQueueMutation(() => TrackPlayer.skip(index));
}

/**
 * Retorna uma cópia embaralhada via Fisher-Yates sem mutar o array original.
 */
export function shuffleArray<T>(items: T[]): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

/**
 * Ativa o modo Shuffle de forma não-destrutiva.
 * Mantém o histórico já reproduzido até a faixa ativa e embaralha apenas as próximas faixas.
 * Retorna a nova ordem da lista completa com a faixa ativa preservada.
 */
export async function enableShuffle(
  originalTracks: Track[],
  currentTrackId: string,
  activeIndex?: number
): Promise<Track[]> {
  await setupPlayer();
  if (!originalTracks || originalTracks.length <= 1) return originalTracks || [];

  const nativeIdx =
    activeIndex !== undefined ? activeIndex : await TrackPlayer.getActiveTrackIndex();
  const resolvedIdx =
    nativeIdx !== undefined &&
    nativeIdx >= 0 &&
    nativeIdx < originalTracks.length &&
    originalTracks[nativeIdx]?.id === currentTrackId
      ? nativeIdx
      : originalTracks.findIndex((t) => t.id === currentTrackId);

  const prefix =
    resolvedIdx >= 0 ? originalTracks.slice(0, resolvedIdx + 1) : [originalTracks[0]];
  const upcomingSource =
    resolvedIdx >= 0
      ? originalTracks.slice(resolvedIdx + 1)
      : originalTracks.slice(1);
  const remaining = shuffleArray(upcomingSource);

  const shuffledList = [...prefix, ...remaining];

  await withQueueMutation(async () => {
    await TrackPlayer.removeUpcomingTracks();
    if (remaining.length > 0) {
      await TrackPlayer.add(remaining);
    }
  });

  return shuffledList;
}

/**
 * Desativa o modo Shuffle (Un-shuffle verdadeiro), restaurando a ordem original das próximas faixas
 * a partir do snapshot imutável sem reiniciar ou duplicar faixas já reproduzidas até a faixa ativa.
 */
export async function disableShuffle(
  originalTracks: Track[],
  currentTrackId: string,
  activeIndex?: number
): Promise<Track[]> {
  await setupPlayer();
  if (!originalTracks || originalTracks.length <= 1) return originalTracks || [];

  const queue = await TrackPlayer.getQueue();
  const nativeIdx =
    activeIndex !== undefined ? activeIndex : await TrackPlayer.getActiveTrackIndex();
  const hasValidNativeIdx = nativeIdx !== undefined && nativeIdx >= 0 && nativeIdx < queue.length;

  const currentOriginalIdx = originalTracks.findIndex((t) => t.id === currentTrackId);

  let remainingOriginal: Track[];
  if (hasValidNativeIdx && queue[nativeIdx]?.id === currentTrackId) {
    if (
      currentOriginalIdx === nativeIdx &&
      queue
        .slice(0, nativeIdx + 1)
        .every((t, idx) => originalTracks[idx]?.id === t.id)
    ) {
      remainingOriginal = originalTracks.slice(currentOriginalIdx + 1);
    } else {
      // Usuário avançou de faixa enquanto o Shuffle estava ativo: restaura apenas o que ainda não está antes/na faixa ativa
      const prefixCounts = new Map<string, number>();
      for (let i = 0; i <= nativeIdx; i++) {
        const id = queue[i]?.id;
        if (id) prefixCounts.set(id, (prefixCounts.get(id) || 0) + 1);
      }
      remainingOriginal = [];
      for (const track of originalTracks) {
        const used = prefixCounts.get(track.id) || 0;
        if (used > 0) {
          prefixCounts.set(track.id, used - 1);
        } else {
          remainingOriginal.push(track);
        }
      }
    }
  } else {
    const startIdx = currentOriginalIdx >= 0 ? currentOriginalIdx : 0;
    remainingOriginal = originalTracks.slice(startIdx + 1);
  }

  await withQueueMutation(async () => {
    await TrackPlayer.removeUpcomingTracks();
    if (remainingOriginal.length > 0) {
      await TrackPlayer.add(remainingOriginal);
    }
  });

  return hasValidNativeIdx
    ? [...queue.slice(0, nativeIdx + 1), ...remainingOriginal]
    : originalTracks;
}

/**
 * Embaralha as próximas faixas da fila nativa mantendo a faixa atual em execução.
 * Mantido por retrocompatibilidade.
 */
export async function shuffleUpcomingQueue(): Promise<void> {
  await setupPlayer();
  const queue = await TrackPlayer.getQueue();
  const activeIdx = await TrackPlayer.getActiveTrackIndex();

  if (activeIdx === undefined || activeIdx >= queue.length - 1) return;

  const activeTrack = queue[activeIdx];
  await enableShuffle(queue, activeTrack.id, activeIdx);
}

/**
 * Substitui todas as faixas futuras da fila nativa (Rádio Inteligente)
 * preservando a reprodução ininterrupta da faixa atual no ExoPlayer/AVPlayer.
 */
export async function replaceUpcomingQueue(tracks: Track[]): Promise<void> {
  await setupPlayer();
  await withQueueMutation(async () => {
    await TrackPlayer.removeUpcomingTracks();

    if (!tracks || tracks.length === 0) return;

    const normalizedTracks = tracks.map(normalizeQueueTrack);

    await TrackPlayer.add(normalizedTracks);
  });
}
