/**
 * Progresso da leitura das playlists (Fase 1 da importação) salvo no SQLite.
 *
 * A Fase 1 precisa da sessão do serviço externo aberta na WebView. Se a sessão expirar ou o app for
 * fechado no meio, o que já foi lido não se perde: depois de entrar de novo, a leitura continua da
 * playlist e da página onde parou.
 *
 * Chaves em `app_settings`, todas com o prefixo `IMPORT_READ_PROGRESS_KEY`:
 * - `IMPORT_READ_PROGRESS_KEY`: resumo da leitura (playlists escolhidas, situação de cada uma, avisos);
 * - `…:pl:<índice>`: faixas de uma playlist já lida, gravadas uma única vez;
 * - `…:cur`: ponto de retomada da playlist em leitura, regravado no máximo a cada `CHECKPOINT_WRITE_INTERVAL_MS`.
 *
 * Quando a leitura para no meio por um motivo que não é da sessão (página do serviço morta, limite do
 * serviço), as playlists já lidas vão para a Fase 2 na hora e ficam marcadas como `imported`, com as faixas
 * apagadas daqui (`markImportReadHandedOff`). Só o que faltava ler continua salvo, para continuar depois.
 *
 * Nada disso sobra no fim. Tudo é apagado de uma vez (`clearImportReadProgress`) quando:
 * - a Fase 2 assume o lote;
 * - a leitura termina sem nada para importar;
 * - a pessoa cancela ou descarta;
 * - no boot, a leitura passou do prazo (`IMPORT_READ_PROGRESS_TTL_MS`), já virou job da Fase 2 ou ficou
 *   sem o resumo.
 * Nunca guarda cookies, tokens ou credenciais: só os metadados públicos das playlists e das faixas.
 */

import {
  deleteAppSetting,
  deleteAppSettingsWithPrefix,
  getAppSetting,
  listAppSettingKeysWithPrefix,
  setAppSetting,
} from './database';
import type { ExternalPlaylistSummary, ExternalTrackCandidate } from './mediaProvider';
import type { ReadCheckpoint } from './importReadCheckpoint';

export const IMPORT_READ_PROGRESS_KEY = 'external_import_read_v1';
const PLAYLIST_KEY_PREFIX = `${IMPORT_READ_PROGRESS_KEY}:pl:`;
const CHECKPOINT_KEY = `${IMPORT_READ_PROGRESS_KEY}:cur`;
/** Leitura parada há mais tempo que isso é descartada: as playlists provavelmente mudaram. */
export const IMPORT_READ_PROGRESS_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const CHECKPOINT_WRITE_INTERVAL_MS = 2_000;
// Chave do job da Fase 2 (externalImportQueue), lida só no boot para saber se a leitura já virou job
const PHASE2_JOB_KEY = 'external_import_job_v1';

/** `imported`: lida e já entregue à Fase 2; as faixas não ficam mais aqui. */
export type ImportReadOutcome = 'pending' | 'done' | 'skipped' | 'imported';

export interface ImportReadProgressMeta {
  readId: string;
  sourceId: string;
  sourceName: string;
  likedSongsMode: 'favorites' | 'new_playlist';
  playlists: ExternalPlaylistSummary[];
  outcomes: ImportReadOutcome[];
  warnings: string[];
  createdAt: number;
  updatedAt: number;
}

export interface LoadedImportReadProgress extends ImportReadProgressMeta {
  /** Faixas das playlists lidas, pelo índice em `playlists`. */
  doneTracks: Map<number, ExternalTrackCandidate[]>;
  /** Playlist interrompida no meio, com as páginas já recebidas. */
  current: { index: number; checkpoint: ReadCheckpoint } | null;
}

let activeMeta: ImportReadProgressMeta | null = null;
let writeChain: Promise<void> = Promise.resolve();
let pendingCheckpoint: { index: number; checkpoint: ReadCheckpoint } | null = null;
let checkpointTimer: ReturnType<typeof setTimeout> | null = null;
let lastCheckpointWriteAt = 0;

function enqueueWrite(fn: () => Promise<void>): Promise<void> {
  const next = writeChain.then(fn, fn).catch(() => {
    // Falha de escrita não interrompe a leitura: no pior caso, a retomada começa de um ponto anterior
  });
  writeChain = next;
  return next;
}

function cancelPendingCheckpoint(): void {
  if (checkpointTimer) {
    clearTimeout(checkpointTimer);
    checkpointTimer = null;
  }
  pendingCheckpoint = null;
}

function writeMeta(meta: ImportReadProgressMeta): Promise<void> {
  const snapshot = JSON.stringify({ ...meta, updatedAt: Date.now() });
  return enqueueWrite(() => setAppSetting(IMPORT_READ_PROGRESS_KEY, snapshot));
}

function writePendingCheckpointNow(): Promise<void> {
  if (checkpointTimer) {
    clearTimeout(checkpointTimer);
    checkpointTimer = null;
  }
  const entry = pendingCheckpoint;
  pendingCheckpoint = null;
  if (!entry || !activeMeta) return writeChain;
  lastCheckpointWriteAt = Date.now();
  const payload = JSON.stringify({
    readId: activeMeta.readId,
    index: entry.index,
    nextOffset: entry.checkpoint.nextOffset,
    tracks: entry.checkpoint.tracks,
    segments: entry.checkpoint.segments,
  });
  return enqueueWrite(() => setAppSetting(CHECKPOINT_KEY, payload));
}

/** Começa uma leitura nova: apaga qualquer leitura anterior e grava o resumo. */
export async function beginImportReadProgress(
  input: Omit<ImportReadProgressMeta, 'readId' | 'outcomes' | 'warnings' | 'createdAt' | 'updatedAt'>
): Promise<ImportReadProgressMeta> {
  cancelPendingCheckpoint();
  const now = Date.now();
  const meta: ImportReadProgressMeta = {
    ...input,
    playlists: input.playlists.map((pl) => ({ ...pl })),
    readId: `read_${now}_${Math.random().toString(36).slice(2, 8)}`,
    outcomes: input.playlists.map(() => 'pending'),
    warnings: [],
    createdAt: now,
    updatedAt: now,
  };
  activeMeta = meta;
  await enqueueWrite(() => deleteAppSettingsWithPrefix(IMPORT_READ_PROGRESS_KEY));
  await writeMeta(meta);
  return meta;
}

/** Continua uma leitura salva: as próximas gravações completam a mesma leitura. */
export function adoptImportReadProgress(meta: ImportReadProgressMeta): void {
  cancelPendingCheckpoint();
  activeMeta = {
    ...meta,
    playlists: meta.playlists.map((pl) => ({ ...pl })),
    outcomes: [...meta.outcomes],
    warnings: [...meta.warnings],
  };
}

/** Guarda o ponto de retomada da playlist em leitura (no máximo uma gravação a cada 2s). */
export function saveImportReadCheckpoint(index: number, checkpoint: ReadCheckpoint): void {
  if (!activeMeta) return;
  pendingCheckpoint = { index, checkpoint };
  const wait = CHECKPOINT_WRITE_INTERVAL_MS - (Date.now() - lastCheckpointWriteAt);
  if (wait <= 0) {
    void writePendingCheckpointNow();
    return;
  }
  if (!checkpointTimer) {
    checkpointTimer = setTimeout(() => {
      checkpointTimer = null;
      void writePendingCheckpointNow();
    }, wait);
    (checkpointTimer as { unref?: () => void }).unref?.();
  }
}

/** Playlist lida por inteiro: grava as faixas uma vez e descarta o ponto de retomada. */
export function markImportReadPlaylistDone(
  index: number,
  tracks: ExternalTrackCandidate[],
  warnings: string[]
): Promise<void> {
  const meta = activeMeta;
  if (!meta || index < 0 || index >= meta.outcomes.length) return writeChain;
  cancelPendingCheckpoint();
  meta.outcomes[index] = 'done';
  meta.warnings = [...warnings];
  const payload = JSON.stringify(tracks);
  void enqueueWrite(() => setAppSetting(`${PLAYLIST_KEY_PREFIX}${index}`, payload));
  void enqueueWrite(() => deleteAppSettingsWithPrefix(CHECKPOINT_KEY));
  return writeMeta(meta);
}

/** Playlist que não será lida (vazia, indisponível): fica de fora, com o aviso. */
export function markImportReadPlaylistSkipped(index: number, warnings: string[]): Promise<void> {
  const meta = activeMeta;
  if (!meta || index < 0 || index >= meta.outcomes.length) return writeChain;
  cancelPendingCheckpoint();
  meta.outcomes[index] = 'skipped';
  meta.warnings = [...warnings];
  void enqueueWrite(() => deleteAppSettingsWithPrefix(CHECKPOINT_KEY));
  return writeMeta(meta);
}

/**
 * As playlists lidas foram entregues à Fase 2 e o resto fica para depois. Chame depois que o job
 * estiver salvo: as faixas saem daqui e os avisos, que já foram para o job, não se repetem.
 */
export async function markImportReadHandedOff(indices: number[]): Promise<void> {
  const meta = activeMeta;
  if (!meta) return;
  for (const index of indices) {
    if (meta.outcomes[index] !== 'done') continue;
    meta.outcomes[index] = 'imported';
    // Chave exata: o prefixo de :pl:1 também pegaria :pl:10, :pl:11…
    void enqueueWrite(() => deleteAppSetting(`${PLAYLIST_KEY_PREFIX}${index}`));
  }
  meta.warnings = [];
  if (pendingCheckpoint) {
    await writePendingCheckpointNow();
  }
  await writeMeta(meta);
}

/** Leitura interrompida: grava já o ponto de retomada pendente e espera as gravações. */
export async function flushImportReadProgress(): Promise<void> {
  if (pendingCheckpoint) {
    await writePendingCheckpointNow();
  }
  await writeChain;
}

/** Apaga toda a leitura salva, inclusive faixas e ponto de retomada. */
export async function clearImportReadProgress(): Promise<void> {
  cancelPendingCheckpoint();
  activeMeta = null;
  await enqueueWrite(() => deleteAppSettingsWithPrefix(IMPORT_READ_PROGRESS_KEY));
}

function isObject(raw: unknown): raw is Record<string, unknown> {
  return Boolean(raw) && typeof raw === 'object' && !Array.isArray(raw);
}

function parseJson(raw: string | null): unknown {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function parsePlaylistSummary(raw: unknown): ExternalPlaylistSummary | null {
  if (!isObject(raw) || typeof raw.id !== 'string' || !raw.id || typeof raw.name !== 'string') {
    return null;
  }
  const trackCount = Number(raw.trackCount);
  return {
    id: raw.id,
    name: raw.name,
    ...(typeof raw.description === 'string' ? { description: raw.description } : {}),
    coverUrl: typeof raw.coverUrl === 'string' ? raw.coverUrl : null,
    trackCount: Number.isFinite(trackCount) && trackCount >= 0 ? Math.floor(trackCount) : 0,
    ...(raw.isLikedSongs === true ? { isLikedSongs: true } : {}),
  } as ExternalPlaylistSummary;
}

function parseTracks(raw: unknown): ExternalTrackCandidate[] | null {
  if (!Array.isArray(raw)) return null;
  const out: ExternalTrackCandidate[] = [];
  for (const item of raw) {
    if (isObject(item) && typeof item.title === 'string' && item.title) {
      out.push(item as unknown as ExternalTrackCandidate);
    }
  }
  return out;
}

function parseMeta(raw: unknown): ImportReadProgressMeta | null {
  if (!isObject(raw) || typeof raw.readId !== 'string' || typeof raw.sourceId !== 'string') return null;
  if (!Array.isArray(raw.playlists) || !Array.isArray(raw.outcomes)) return null;
  const playlists = raw.playlists.map(parsePlaylistSummary);
  if (playlists.length === 0 || playlists.some((p) => !p)) return null;
  if (raw.outcomes.length !== playlists.length) return null;
  const outcomes: ImportReadOutcome[] = raw.outcomes.map((o) =>
    o === 'done' || o === 'skipped' || o === 'imported' ? o : 'pending'
  );
  const createdAt = Number(raw.createdAt);
  const updatedAt = Number(raw.updatedAt);
  if (!Number.isFinite(createdAt) || !Number.isFinite(updatedAt)) return null;
  return {
    readId: raw.readId,
    sourceId: raw.sourceId,
    sourceName: typeof raw.sourceName === 'string' ? raw.sourceName : 'Serviço externo',
    likedSongsMode: raw.likedSongsMode === 'new_playlist' ? 'new_playlist' : 'favorites',
    playlists: playlists as ExternalPlaylistSummary[],
    outcomes,
    warnings: Array.isArray(raw.warnings)
      ? raw.warnings.filter((w): w is string => typeof w === 'string')
      : [],
    createdAt,
    updatedAt,
  };
}

/** Ponto de retomada salvo; descartado se as páginas não formam uma sequência coerente. */
function parseCheckpoint(
  raw: unknown,
  meta: ImportReadProgressMeta
): { index: number; checkpoint: ReadCheckpoint } | null {
  if (!isObject(raw) || raw.readId !== meta.readId) return null;
  const index = Number(raw.index);
  if (!Number.isInteger(index) || meta.outcomes[index] !== 'pending') return null;
  const tracks = parseTracks(raw.tracks);
  if (!tracks || !Array.isArray(raw.segments)) return null;
  const segments: ReadCheckpoint['segments'] = [];
  let expectedOffset = 0;
  let count = 0;
  for (const seg of raw.segments) {
    if (!isObject(seg)) return null;
    const offset = Number(seg.offset);
    const nextOffset = Number(seg.nextOffset);
    const segCount = Number(seg.count);
    if (
      offset !== expectedOffset ||
      !Number.isInteger(nextOffset) ||
      nextOffset < offset ||
      !Number.isInteger(segCount) ||
      segCount < 0
    ) {
      return null;
    }
    segments.push({ offset, nextOffset, count: segCount });
    expectedOffset = nextOffset;
    count += segCount;
  }
  if (count !== tracks.length || Number(raw.nextOffset) !== expectedOffset || expectedOffset === 0) {
    return null;
  }
  return { index, checkpoint: { nextOffset: expectedOffset, tracks, segments } };
}

/**
 * Lê a leitura salva da fonte. Uma playlist marcada como lida sem as faixas no banco volta a pendente.
 * Leitura vencida é apagada e devolve null.
 */
export async function loadImportReadProgress(
  sourceId?: string
): Promise<LoadedImportReadProgress | null> {
  await writeChain;
  const meta = parseMeta(parseJson(await getAppSetting(IMPORT_READ_PROGRESS_KEY).catch(() => null)));
  if (!meta) return null;
  if (Date.now() - meta.updatedAt > IMPORT_READ_PROGRESS_TTL_MS) {
    await clearImportReadProgress();
    return null;
  }
  if (sourceId && meta.sourceId !== sourceId) return null;

  const doneTracks = new Map<number, ExternalTrackCandidate[]>();
  for (let i = 0; i < meta.outcomes.length; i += 1) {
    if (meta.outcomes[i] !== 'done') continue;
    const tracks = parseTracks(
      parseJson(await getAppSetting(`${PLAYLIST_KEY_PREFIX}${i}`).catch(() => null))
    );
    if (tracks && tracks.length > 0) {
      doneTracks.set(i, tracks);
    } else {
      meta.outcomes[i] = 'pending';
    }
  }
  if (!meta.outcomes.includes('pending') && doneTracks.size === 0) {
    // Nada lido e nada a ler: resíduo
    await clearImportReadProgress();
    return null;
  }
  const current = parseCheckpoint(
    parseJson(await getAppSetting(CHECKPOINT_KEY).catch(() => null)),
    meta
  );
  return { ...meta, doneTracks, current };
}

/**
 * Limpeza no boot. Apaga a leitura salva quando:
 * - ela passou do prazo;
 * - já virou job da Fase 2 (o app fechou entre criar o job e apagar a leitura);
 * - ficaram faixas ou ponto de retomada sem o resumo.
 * Devolve true se apagou algo.
 */
export async function cleanupImportReadProgressOnBoot(): Promise<boolean> {
  try {
    if (activeMeta) return false;
    const keys = await listAppSettingKeysWithPrefix(IMPORT_READ_PROGRESS_KEY);
    if (keys.length === 0) return false;
    const meta = parseMeta(parseJson(await getAppSetting(IMPORT_READ_PROGRESS_KEY)));
    let stale = !meta || Date.now() - meta.updatedAt > IMPORT_READ_PROGRESS_TTL_MS;
    if (!stale && meta) {
      const job = parseJson(await getAppSetting(PHASE2_JOB_KEY));
      const jobCreatedAt = isObject(job) ? Number(job.createdAt) : NaN;
      stale = Number.isFinite(jobCreatedAt) && jobCreatedAt >= meta.updatedAt;
    }
    if (!stale) return false;
    await clearImportReadProgress();
    return true;
  } catch {
    return false;
  }
}

export function resetImportReadProgressForTest(): void {
  cancelPendingCheckpoint();
  activeMeta = null;
  writeChain = Promise.resolve();
  lastCheckpointWriteAt = 0;
}
