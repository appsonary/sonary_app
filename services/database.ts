import * as SQLite from 'expo-sqlite';

/**
 * Identificador reservado da playlist de sistema para "Músicas Curtidas"
 */
export const FAVORITES_PLAYLIST_ID = '__favorites__';

/**
 * Prefixo reservado para faixas descobertas localmente no dispositivo (MediaStore).
 * Garante separação de IDs remotos e bloqueio automático em backups/streaming.
 */
export const LOCAL_TRACK_ID_PREFIX = 'local_';

export function isLocalDeviceTrackId(id?: string | null): boolean {
  return typeof id === 'string' && id.startsWith(LOCAL_TRACK_ID_PREFIX);
}

/**
 * Interface que representa os metadados e localização de uma faixa persistida offline.
 */
export interface DownloadedTrack {
  id: string;
  title: string;
  artist: string;
  duration: number;
  thumbnailUrl: string;
  localUri: string;
  downloadedAt: number;
}

/**
 * Resumo de uma playlist para listagem e cards de navegação.
 */
export interface PlaylistSummary {
  id: string;
  name: string;
  description: string | null;
  thumbnailUrl: string | null;
  hasCustomCover: boolean;
  coverThumbnails: string[];
  isSystem: boolean;
  trackCount: number;
  totalDuration: number;
  createdAt: number;
  updatedAt: number;
}

/**
 * Item de faixa pertencente a uma playlist.
 * Inclui informação reativa sobre disponibilidade offline no dispositivo.
 */
export interface PlaylistTrackItem {
  playlistId: string;
  id: string;
  trackId: string;
  title: string;
  artist: string;
  duration: number;
  thumbnailUrl: string;
  position: number;
  addedAt: number;
  localUri?: string | null;
  isDownloaded: boolean;
  isLocalDevice?: boolean;
  isCorrupted?: boolean;
  corruptionReason?: string | null;
}

/**
 * Resumo de playlist exibida na aba Baixadas (com contagem de faixas disponíveis offline).
 */
export interface OfflinePlaylistSummary extends PlaylistSummary {
  downloadedTrackCount: number;
  totalTrackCount: number;
  downloadedDuration: number;
}

/**
 * Faixa de áudio descoberta localmente no armazenamento do dispositivo (MediaStore).
 */
export interface LocalDeviceTrack {
  id: string;
  mediaStoreId: string;
  contentUri: string;
  fileName: string;
  folderName: string;
  relativePath: string;
  mimeType: string;
  fileSize: number;
  dateModified: number;
  /** Título efetivo (customTitle ?? title) */
  title: string;
  /** Artista efetivo (customArtist ?? artist) */
  artist: string;
  /** Capa efetiva (customArtworkUri ?? artworkUri ?? '') */
  thumbnailUrl: string;
  /** URI local para compatibilidade com PlayableTrack */
  localUri: string;
  album: string | null;
  duration: number;
  rawTitle: string;
  rawArtist: string;
  artworkUri: string | null;
  customTitle: string | null;
  customArtist: string | null;
  customArtworkUri: string | null;
  isCorrupted: boolean;
  corruptionReason: string | null;
  isHidden: boolean;
  scannedAt: number;
}

export interface LocalDeviceTrackUpsertInput {
  id: string;
  mediaStoreId: string;
  contentUri: string;
  fileName: string;
  folderName: string;
  relativePath: string;
  mimeType?: string | null;
  fileSize: number;
  dateModified: number;
  title: string;
  artist: string;
  album?: string | null;
  duration: number;
  artworkUri?: string | null;
  isCorrupted: boolean;
  corruptionReason?: string | null;
  scannedAt: number;
}

/**
 * Detalhes completos de uma playlist, incluindo suas faixas ordenadas.
 */
export interface PlaylistDetail extends PlaylistSummary {
  tracks: PlaylistTrackItem[];
}

/**
 * Dados mínimos necessários para adicionar uma faixa a uma playlist ou favoritos.
 */
export interface TrackInput {
  id: string;
  title: string;
  artist: string;
  duration: number;
  thumbnailUrl: string;
}

const MAX_PLAYLIST_DETAIL_CACHE = 20;

let dbInstance: SQLite.SQLiteDatabase | null = null;
let initPromise: Promise<void> | null = null;
let cacheEpoch = 0;
/** Fim da última transação enfileirada (nunca rejeita). */
let transactionChain: Promise<void> = Promise.resolve();
let lastMockGeneration: number | undefined = undefined;

let playlistsCache: PlaylistSummary[] | null = null;
const playlistDetailCache = new Map<string, PlaylistDetail>();
let downloadedTracksCache: DownloadedTrack[] | null = null;
const downloadedByIdMap = new Map<string, DownloadedTrack>();
let favoriteIdsCache: Set<string> | null = null;
let searchHistoryCache: string[] | null = null;

let playlistsInFlight: Promise<PlaylistSummary[]> | null = null;
const playlistDetailInFlight = new Map<string, Promise<PlaylistDetail | null>>();
let downloadedTracksInFlight: Promise<DownloadedTrack[]> | null = null;
let favoriteIdsInFlight: Promise<Set<string>> | null = null;
let searchHistoryInFlight: Promise<string[]> | null = null;

function clonePlaylists(list: PlaylistSummary[]): PlaylistSummary[] {
  return list.map((p) => ({
    ...p,
    coverThumbnails: [...(p.coverThumbnails || [])],
  }));
}

function clonePlaylistDetail(detail: PlaylistDetail): PlaylistDetail {
  return {
    ...detail,
    coverThumbnails: [...(detail.coverThumbnails || [])],
    tracks: detail.tracks.map((t) => ({ ...t })),
  };
}

function cloneDownloadedTracks(list: DownloadedTrack[]): DownloadedTrack[] {
  return list.map((t) => ({ ...t }));
}

function setPlaylistDetailCache(id: string, detail: PlaylistDetail): void {
  playlistDetailCache.delete(id);
  playlistDetailCache.set(id, clonePlaylistDetail(detail));
  if (playlistDetailCache.size > MAX_PLAYLIST_DETAIL_CACHE) {
    const oldestKey = playlistDetailCache.keys().next().value;
    if (oldestKey !== undefined) {
      playlistDetailCache.delete(oldestKey);
    }
  }
}

function syncMockGeneration(): void {
  const gen = (dbInstance as { _generation?: number } | null)?._generation;
  if (typeof gen === 'number') {
    if (lastMockGeneration !== undefined && gen !== lastMockGeneration) {
      invalidateDatabaseCaches();
      transactionChain = Promise.resolve();
    }
    lastMockGeneration = gen;
  }
}

/**
 * Invalida todos os caches em memória do banco de dados.
 */
export function invalidateDatabaseCaches(): void {
  cacheEpoch += 1;
  playlistsCache = null;
  playlistDetailCache.clear();
  downloadedTracksCache = null;
  downloadedByIdMap.clear();
  favoriteIdsCache = null;
  searchHistoryCache = null;
  playlistsInFlight = null;
  playlistDetailInFlight.clear();
  downloadedTracksInFlight = null;
  favoriteIdsInFlight = null;
  searchHistoryInFlight = null;
}

/**
 * Retorna snapshot síncrono das playlists em cache para hidratação imediata da UI.
 */
export function getCachedPlaylists(): PlaylistSummary[] | null {
  syncMockGeneration();
  return playlistsCache ? clonePlaylists(playlistsCache) : null;
}

/**
 * Retorna snapshot síncrono dos detalhes da playlist em cache para hidratação imediata da UI.
 */
export function getCachedPlaylistById(id: string): PlaylistDetail | null {
  syncMockGeneration();
  const cached = playlistDetailCache.get(id);
  if (!cached) return null;
  setPlaylistDetailCache(id, cached);
  return clonePlaylistDetail(cached);
}

/**
 * Obtém a instância singleton do banco SQLite.
 */
async function getDatabase(): Promise<SQLite.SQLiteDatabase> {
  if (!dbInstance) {
    dbInstance = await SQLite.openDatabaseAsync('sonary.db');
  }
  syncMockGeneration();
  return dbInstance;
}

/**
 * Executa `task` em transação, uma por vez. O `withTransactionAsync` do expo-sqlite emite
 * BEGIN/COMMIT direto na conexão única, então duas transações simultâneas falhariam com
 * "cannot start a transaction within a transaction". Não é reentrante: `task` não pode chamar
 * outra função que também use este helper.
 */
function runSerializedTransaction<T>(
  db: SQLite.SQLiteDatabase,
  task: () => Promise<T>
): Promise<T> {
  const execute = async (): Promise<T> => {
    const dbWithTx = db as unknown as {
      withTransactionAsync?: (fn: () => Promise<void>) => Promise<void>;
    };
    if (typeof dbWithTx.withTransactionAsync !== 'function') {
      return task();
    }
    let result!: T;
    await dbWithTx.withTransactionAsync(async () => {
      result = await task();
    });
    return result;
  };
  const run = transactionChain.then(execute);
  // A fila avança mesmo quando a transação falha; o erro vai só para quem a pediu
  transactionChain = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

const DB_SCHEMA_VERSION = 1;

const FULL_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS downloaded_tracks (
    id TEXT PRIMARY KEY,
    title TEXT,
    artist TEXT,
    duration INTEGER,
    thumbnailUrl TEXT,
    localUri TEXT,
    downloadedAt INTEGER
  );
  CREATE TABLE IF NOT EXISTS playlists (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT,
    thumbnailUrl TEXT,
    isSystem INTEGER DEFAULT 0,
    createdAt INTEGER NOT NULL,
    updatedAt INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS playlist_tracks (
    playlistId TEXT NOT NULL,
    trackId TEXT NOT NULL,
    title TEXT NOT NULL,
    artist TEXT NOT NULL,
    duration INTEGER NOT NULL,
    thumbnailUrl TEXT,
    position INTEGER NOT NULL,
    addedAt INTEGER NOT NULL,
    PRIMARY KEY (playlistId, trackId)
  );
  CREATE INDEX IF NOT EXISTS idx_playlist_tracks_pos ON playlist_tracks(playlistId, position);
  CREATE INDEX IF NOT EXISTS idx_playlist_tracks_trackId ON playlist_tracks(trackId);
  CREATE TABLE IF NOT EXISTS playback_history (
    id TEXT PRIMARY KEY,
    trackId TEXT NOT NULL,
    title TEXT NOT NULL,
    artist TEXT NOT NULL,
    duration INTEGER NOT NULL,
    thumbnailUrl TEXT,
    playedAt INTEGER NOT NULL,
    playCount INTEGER NOT NULL DEFAULT 1
  );
  CREATE INDEX IF NOT EXISTS idx_playback_history_playedAt ON playback_history(playedAt DESC);
  CREATE INDEX IF NOT EXISTS idx_playback_history_trackId ON playback_history(trackId);
  CREATE TABLE IF NOT EXISTS app_settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS lyrics_cache (
    trackId TEXT PRIMARY KEY,
    type TEXT NOT NULL,
    payload TEXT NOT NULL,
    updatedAt INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS download_queue (
    trackId TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    artist TEXT NOT NULL,
    duration INTEGER NOT NULL,
    thumbnailUrl TEXT,
    status TEXT NOT NULL,
    progress REAL NOT NULL DEFAULT 0,
    error TEXT,
    streamUrl TEXT,
    headersJson TEXT,
    position INTEGER NOT NULL,
    createdAt INTEGER NOT NULL,
    updatedAt INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_download_queue_pos ON download_queue(position ASC, createdAt ASC);
  CREATE TABLE IF NOT EXISTS local_device_tracks (
    id TEXT PRIMARY KEY,
    mediaStoreId TEXT NOT NULL,
    contentUri TEXT NOT NULL,
    fileName TEXT NOT NULL,
    folderName TEXT NOT NULL,
    relativePath TEXT NOT NULL,
    mimeType TEXT,
    fileSize INTEGER NOT NULL DEFAULT 0,
    dateModified INTEGER NOT NULL DEFAULT 0,
    title TEXT NOT NULL,
    artist TEXT NOT NULL,
    album TEXT,
    duration INTEGER NOT NULL DEFAULT 0,
    artworkUri TEXT,
    customTitle TEXT,
    customArtist TEXT,
    customArtworkUri TEXT,
    isCorrupted INTEGER NOT NULL DEFAULT 0,
    corruptionReason TEXT,
    isHidden INTEGER NOT NULL DEFAULT 0,
    scannedAt INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_local_device_tracks_folder ON local_device_tracks(folderName);
  CREATE INDEX IF NOT EXISTS idx_local_device_tracks_corrupted ON local_device_tracks(isCorrupted, isHidden);
`;

const PERFORMANCE_PRAGMAS_SQL = `
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;
  PRAGMA temp_store = MEMORY;
  PRAGMA cache_size = -8000;
`;

/**
 * Inicializa o banco de dados em caminho rápido (PRAGMA user_version):
 * em cold starts subsequentes pula todos os DDLs e migrações, rodando apenas os PRAGMAs de performance.
 */
export async function initDatabase(): Promise<void> {
  syncMockGeneration();
  if (initPromise) {
    return initPromise;
  }

  initPromise = (async () => {
    try {
      const db = await getDatabase();

      // Pragmas de performance para leituras concorrentes sem bloqueio (WAL + cache em memória)
      await db.execAsync(PERFORMANCE_PRAGMAS_SQL);

      let currentVersion = 0;
      try {
        const versionRow = await db.getFirstAsync<{ user_version?: number }>(
          `PRAGMA user_version;`
        );
        currentVersion = Number(versionRow?.user_version ?? 0);
      } catch {
        currentVersion = 0;
      }

      if (currentVersion < DB_SCHEMA_VERSION) {
        // Todos os CREATE TABLE / CREATE INDEX em um único batch nativo
        await db.execAsync(FULL_SCHEMA_SQL);

        // Migração aditiva segura para bancos antigos que ainda não possuem playCount
        try {
          const histCols = await db.getAllAsync<{ name?: string }>(
            `PRAGMA table_info(playback_history);`
          );
          if (
            Array.isArray(histCols) &&
            histCols.length > 0 &&
            !histCols.some((c) => c.name === 'playCount')
          ) {
            await db.execAsync(
              `ALTER TABLE playback_history ADD COLUMN playCount INTEGER NOT NULL DEFAULT 1;`
            );
          }
        } catch {
          // Ignora em ambientes de mock ou se a coluna já existir
        }

        // Criação idempotente da playlist reservada de sistema para Favoritos
        const now = Date.now();
        await db.runAsync(
          `INSERT OR IGNORE INTO playlists (
            id, name, description, thumbnailUrl, isSystem, createdAt, updatedAt
          ) VALUES (?, ?, ?, ?, 1, ?, ?);`,
          [
            FAVORITES_PLAYLIST_ID,
            'Músicas Curtidas',
            'Suas faixas favoritas salvas com ❤️',
            null,
            now,
            now,
          ]
        );

        await db.execAsync(`PRAGMA user_version = ${DB_SCHEMA_VERSION};`);
      }
    } catch (err) {
      initPromise = null;
      throw err;
    }
  })();

  return initPromise;
}

/* ==========================================================================
   DOWNLOADED TRACKS (MÚSICAS BAIXADAS OFFLINE)
   ========================================================================== */

function invalidateDownloadedCaches(): void {
  cacheEpoch += 1;
  downloadedTracksCache = null;
  downloadedByIdMap.clear();
  downloadedTracksInFlight = null;
  playlistDetailCache.clear();
  playlistDetailInFlight.clear();
  playlistsCache = null;
  playlistsInFlight = null;
}

function invalidatePlaylistCaches(playlistId: string): void {
  cacheEpoch += 1;
  playlistsCache = null;
  playlistsInFlight = null;
  playlistDetailCache.delete(playlistId);
  playlistDetailInFlight.delete(playlistId);
  if (playlistId === FAVORITES_PLAYLIST_ID) {
    favoriteIdsCache = null;
    favoriteIdsInFlight = null;
  }
}

/**
 * Persiste ou atualiza uma faixa baixada no banco SQLite.
 */
export async function saveDownloadedTrack(track: DownloadedTrack): Promise<void> {
  await initDatabase();
  const db = await getDatabase();
  await db.runAsync(
    `INSERT OR REPLACE INTO downloaded_tracks (
      id, title, artist, duration, thumbnailUrl, localUri, downloadedAt
    ) VALUES (?, ?, ?, ?, ?, ?, ?);`,
    [
      track.id,
      track.title,
      track.artist,
      track.duration,
      track.thumbnailUrl,
      track.localUri,
      track.downloadedAt,
    ]
  );
  invalidateDownloadedCaches();
}

/**
 * Retorna todas as faixas salvas offline ordenadas pela data de download (mais recentes primeiro).
 */
export async function getDownloadedTracks(): Promise<DownloadedTrack[]> {
  await initDatabase();
  if (downloadedTracksCache !== null) {
    return cloneDownloadedTracks(downloadedTracksCache);
  }
  if (downloadedTracksInFlight) {
    return cloneDownloadedTracks(await downloadedTracksInFlight);
  }

  const epoch = cacheEpoch;
  const pending = (async () => {
    const db = await getDatabase();
    const rows = await db.getAllAsync<DownloadedTrack>(
      `SELECT id, title, artist, duration, thumbnailUrl, localUri, downloadedAt 
       FROM downloaded_tracks 
       ORDER BY downloadedAt DESC;`
    );
    if (epoch === cacheEpoch) {
      downloadedTracksCache = cloneDownloadedTracks(rows);
      downloadedByIdMap.clear();
      for (const row of rows) {
        downloadedByIdMap.set(row.id, { ...row });
      }
    }
    return rows;
  })();

  downloadedTracksInFlight = pending;
  try {
    return cloneDownloadedTracks(await pending);
  } finally {
    if (downloadedTracksInFlight === pending) {
      downloadedTracksInFlight = null;
    }
  }
}

/**
 * Obtém uma faixa baixada pelo seu ID, se existir.
 */
export async function getDownloadedTrackById(id: string): Promise<DownloadedTrack | null> {
  await initDatabase();
  if (downloadedTracksCache === null) {
    await getDownloadedTracks();
  }
  const hit = downloadedByIdMap.get(id);
  return hit ? { ...hit } : null;
}

/**
 * Remove uma faixa baixada do banco de dados SQLite.
 */
export async function deleteDownloadedTrack(id: string): Promise<void> {
  await initDatabase();
  const db = await getDatabase();
  await db.runAsync(`DELETE FROM downloaded_tracks WHERE id = ?;`, [id]);
  invalidateDownloadedCaches();
}

/**
 * Verifica se uma faixa está persistida no banco SQLite.
 */
export async function isDownloaded(id: string): Promise<boolean> {
  await initDatabase();
  if (downloadedTracksCache === null) {
    await getDownloadedTracks();
  }
  return downloadedByIdMap.has(id);
}

/**
 * Retorna os IDs presentes no banco para uma lista de IDs informada (consulta em lote).
 */
export async function getDownloadedTrackIds(ids: string[]): Promise<Set<string>> {
  if (!ids || ids.length === 0) {
    return new Set<string>();
  }
  await initDatabase();
  if (downloadedTracksCache === null) {
    await getDownloadedTracks();
  }
  return new Set<string>(ids.filter((id) => downloadedByIdMap.has(id)));
}

/* ==========================================================================
   PLAYLISTS & COLEÇÕES (CRUD RELACIONAL LOCAL-FIRST)
   ========================================================================== */

/**
 * Cria uma nova playlist no banco de dados.
 */
export async function createPlaylist(
  name: string,
  description?: string
): Promise<PlaylistSummary> {
  await initDatabase();
  const db = await getDatabase();

  const trimmedName = name.trim() || 'Minha Playlist';
  const id = `pl_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;
  const now = Date.now();

  await db.runAsync(
    `INSERT INTO playlists (
      id, name, description, thumbnailUrl, isSystem, createdAt, updatedAt
    ) VALUES (?, ?, ?, ?, 0, ?, ?);`,
    [id, trimmedName, description?.trim() || null, null, now, now]
  );

  cacheEpoch += 1;
  playlistsCache = null;
  playlistsInFlight = null;

  return {
    id,
    name: trimmedName,
    description: description?.trim() || null,
    thumbnailUrl: null,
    hasCustomCover: false,
    coverThumbnails: [],
    isSystem: false,
    trackCount: 0,
    totalDuration: 0,
    createdAt: now,
    updatedAt: now,
  };
}

export interface CreatePlaylistWithTracksInput {
  name: string;
  description?: string | null;
  customCoverUri?: string | null;
  tracks: Array<{
    trackId: string;
    title: string;
    artist: string;
    duration: number;
    thumbnailUrl: string;
    position: number;
    addedAt: number;
  }>;
}

/**
 * Cria uma nova playlist com capa customizada opcional e todas as suas faixas em uma única transação atômica.
 */
export async function createPlaylistWithTracks(
  input: CreatePlaylistWithTracksInput
): Promise<PlaylistSummary> {
  await initDatabase();
  const db = await getDatabase();

  const trimmedName = input.name.trim() || 'Minha Playlist';
  const trimmedDesc = input.description?.trim() || null;
  const customCoverUri = input.customCoverUri || null;
  const id = `pl_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;
  const now = Date.now();
  const orderedTracks = [...input.tracks].sort((a, b) => a.position - b.position);

  const runCreate = async () => {
    await db.runAsync(
      `INSERT INTO playlists (
        id, name, description, thumbnailUrl, isSystem, createdAt, updatedAt
      ) VALUES (?, ?, ?, ?, 0, ?, ?);`,
      [id, trimmedName, trimmedDesc, customCoverUri, now, now]
    );

    for (let idx = 0; idx < orderedTracks.length; idx += 1) {
      const t = orderedTracks[idx];
      await db.runAsync(
        `INSERT OR REPLACE INTO playlist_tracks (
          playlistId, trackId, title, artist, duration, thumbnailUrl, position, addedAt
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?);`,
        [
          id,
          t.trackId,
          t.title,
          t.artist,
          t.duration,
          t.thumbnailUrl || '',
          idx,
          t.addedAt || now,
        ]
      );
    }
  };

  await runSerializedTransaction(db, runCreate);

  invalidatePlaylistCaches(id);

  const hasCustomCover = Boolean(customCoverUri);
  const coverThumbnails = hasCustomCover
    ? []
    : orderedTracks
        .map((t) => t.thumbnailUrl)
        .filter((uri): uri is string => Boolean(uri))
        .slice(0, 4);
  const totalDuration = orderedTracks.reduce((acc, t) => acc + (t.duration || 0), 0);

  return {
    id,
    name: trimmedName,
    description: trimmedDesc,
    thumbnailUrl: customCoverUri || coverThumbnails[0] || null,
    hasCustomCover,
    coverThumbnails,
    isSystem: false,
    trackCount: orderedTracks.length,
    totalDuration,
    createdAt: now,
    updatedAt: now,
  };
}

/**
 * Retorna a lista de todas as playlists, calculando dinamicamente:
 * - Quantidade de faixas (`trackCount`)
 * - Duração total acumulada em segundos (`totalDuration`)
 * - Thumbnail calculada a partir da primeira faixa da lista se não houver capa customizada
 * 
 * Ordenação: A playlist de sistema "Músicas Curtidas" é retornada sempre em primeiro lugar,
 * seguida pelas playlists do usuário, da mais recentemente ouvida ou atualizada para a mais antiga.
 */
export async function getPlaylists(): Promise<PlaylistSummary[]> {
  await initDatabase();
  if (playlistsCache !== null) {
    return clonePlaylists(playlistsCache);
  }
  if (playlistsInFlight) {
    return clonePlaylists(await playlistsInFlight);
  }

  const epoch = cacheEpoch;
  const pending = (async () => {
    const db = await getDatabase();
    const rows = await db.getAllAsync<{
      id: string;
      name: string;
      description: string | null;
      thumbnailUrl: string | null;
      isSystem: number;
      createdAt: number;
      updatedAt: number;
      trackCount: number;
      totalDuration: number;
      firstTrackThumbnail: string | null;
    }>(`
      SELECT 
        p.id,
        p.name,
        p.description,
        p.thumbnailUrl,
        p.isSystem,
        p.createdAt,
        p.updatedAt,
        COUNT(pt.trackId) AS trackCount,
        COALESCE(SUM(pt.duration), 0) AS totalDuration,
        (
          SELECT pt2.thumbnailUrl 
          FROM playlist_tracks pt2 
          WHERE pt2.playlistId = p.id 
          ORDER BY pt2.position ASC 
          LIMIT 1
        ) AS firstTrackThumbnail
      FROM playlists p
      LEFT JOIN playlist_tracks pt ON p.id = pt.playlistId
      GROUP BY p.id
      ORDER BY p.isSystem DESC, p.updatedAt DESC;
    `);

    const thumbRows = await db.getAllAsync<{
      playlistId: string;
      thumbnailUrl: string;
      position: number;
    }>(`
      SELECT playlistId, thumbnailUrl, position
      FROM playlist_tracks
      WHERE thumbnailUrl IS NOT NULL AND thumbnailUrl != ''
      ORDER BY playlistId ASC, position ASC;
    `);

    const firstFourByPlaylist = new Map<string, string[]>();
    for (const row of thumbRows) {
      if (!row.playlistId || !row.thumbnailUrl) continue;
      let list = firstFourByPlaylist.get(row.playlistId);
      if (!list) {
        list = [];
        firstFourByPlaylist.set(row.playlistId, list);
      }
      if (list.length < 4) {
        list.push(row.thumbnailUrl);
      }
    }

    const mapped = rows.map((r) => {
      const hasCustomCover = Boolean(r.thumbnailUrl);
      const queriedThumbs = firstFourByPlaylist.get(r.id) || [];
      const coverThumbnails = hasCustomCover
        ? []
        : queriedThumbs.length > 0
          ? queriedThumbs
          : r.firstTrackThumbnail
            ? [r.firstTrackThumbnail]
            : [];

      return {
        id: r.id,
        name: r.name,
        description: r.description,
        thumbnailUrl: r.thumbnailUrl || coverThumbnails[0] || r.firstTrackThumbnail || null,
        hasCustomCover,
        coverThumbnails,
        isSystem: Boolean(r.isSystem),
        trackCount: Number(r.trackCount || 0),
        totalDuration: Number(r.totalDuration || 0),
        createdAt: r.createdAt,
        updatedAt: r.updatedAt,
      };
    });

    const lastPlayed = await getPlaylistsLastPlayed();
    const recency = (p: PlaylistSummary) => Math.max(p.updatedAt, lastPlayed[p.id] ?? 0);
    mapped.sort(
      (a, b) => Number(b.isSystem) - Number(a.isSystem) || recency(b) - recency(a)
    );

    if (epoch === cacheEpoch) {
      playlistsCache = clonePlaylists(mapped);
    }
    return mapped;
  })();

  playlistsInFlight = pending;
  try {
    return clonePlaylists(await pending);
  } finally {
    if (playlistsInFlight === pending) {
      playlistsInFlight = null;
    }
  }
}

const PLAYLISTS_LAST_PLAYED_KEY = 'playlists_last_played_v1';

async function getPlaylistsLastPlayed(): Promise<Record<string, number>> {
  try {
    const parsed: unknown = JSON.parse((await getAppSetting(PLAYLISTS_LAST_PLAYED_KEY)) || '{}');
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, number>) : {};
  } catch {
    return {};
  }
}

/**
 * Registra que a playlist foi ouvida agora, para ela subir na lista.
 * Fica fora de `updatedAt`, que o merge de backup usa para saber qual edição é a mais recente.
 */
export async function markPlaylistPlayed(id: string): Promise<void> {
  const [playlists, lastPlayed] = await Promise.all([getPlaylists(), getPlaylistsLastPlayed()]);
  const next: Record<string, number> = {};
  // Regrava só as playlists existentes, descartando as que foram excluídas
  for (const playlist of playlists) {
    if (playlist.id === id) next[id] = Date.now();
    else if (lastPlayed[playlist.id]) next[playlist.id] = lastPlayed[playlist.id];
  }
  await setAppSetting(PLAYLISTS_LAST_PLAYED_KEY, JSON.stringify(next));
  // Só a ordem muda: o cache de detalhes das playlists continua válido
  cacheEpoch += 1;
  playlistsCache = null;
  playlistsInFlight = null;
}

/**
 * Obtém os detalhes completos de uma playlist e todas as suas faixas ordenadas por posição.
 * Cruza em tempo real com downloaded_tracks para indicar se cada música está baixada offline.
 */
export async function getPlaylistById(id: string): Promise<PlaylistDetail | null> {
  await initDatabase();
  const cached = playlistDetailCache.get(id);
  if (cached) {
    setPlaylistDetailCache(id, cached);
    return clonePlaylistDetail(cached);
  }
  const existingFlight = playlistDetailInFlight.get(id);
  if (existingFlight) {
    const res = await existingFlight;
    return res ? clonePlaylistDetail(res) : null;
  }

  const epoch = cacheEpoch;
  const pending = (async () => {
    const db = await getDatabase();

    const playlistRow = await db.getFirstAsync<{
      id: string;
      name: string;
      description: string | null;
      thumbnailUrl: string | null;
      isSystem: number;
      createdAt: number;
      updatedAt: number;
    }>(
      `SELECT id, name, description, thumbnailUrl, isSystem, createdAt, updatedAt
       FROM playlists 
       WHERE id = ?;`,
      [id]
    );

    if (!playlistRow) {
      return null;
    }

    const tracksRows = await db.getAllAsync<{
      playlistId: string;
      trackId: string;
      title: string;
      artist: string;
      duration: number;
      thumbnailUrl: string;
      position: number;
      addedAt: number;
      localUri: string | null;
      isDownloaded: number;
      isLocalDevice?: number;
      isCorrupted?: number;
      corruptionReason?: string | null;
    }>(
      `SELECT 
        pt.playlistId,
        pt.trackId,
        COALESCE(ldt.customTitle, pt.title) AS title,
        COALESCE(ldt.customArtist, pt.artist) AS artist,
        pt.duration,
        COALESCE(ldt.customArtworkUri, ldt.artworkUri, pt.thumbnailUrl) AS thumbnailUrl,
        pt.position,
        pt.addedAt,
        COALESCE(dt.localUri, CASE WHEN ldt.id IS NOT NULL AND ldt.isCorrupted = 0 AND ldt.isHidden = 0 THEN ldt.contentUri ELSE NULL END) AS localUri,
        CASE WHEN dt.id IS NOT NULL OR (ldt.id IS NOT NULL AND ldt.isCorrupted = 0 AND ldt.isHidden = 0) THEN 1 ELSE 0 END AS isDownloaded,
        CASE WHEN ldt.id IS NOT NULL THEN 1 ELSE 0 END AS isLocalDevice,
        COALESCE(ldt.isCorrupted, 0) AS isCorrupted,
        ldt.corruptionReason AS corruptionReason
      FROM playlist_tracks pt
      LEFT JOIN downloaded_tracks dt ON pt.trackId = dt.id
      LEFT JOIN local_device_tracks ldt ON pt.trackId = ldt.id
      WHERE pt.playlistId = ?
      ORDER BY pt.position ASC;`,
      [id]
    );

    const tracks: PlaylistTrackItem[] = tracksRows.map((t) => ({
      playlistId: t.playlistId,
      id: t.trackId,
      trackId: t.trackId,
      title: t.title,
      artist: t.artist,
      duration: t.duration,
      thumbnailUrl: t.thumbnailUrl || '',
      position: t.position,
      addedAt: t.addedAt,
      localUri: t.localUri,
      isDownloaded: Boolean(t.isDownloaded),
      isLocalDevice: Boolean(t.isLocalDevice) || isLocalDeviceTrackId(t.trackId),
      isCorrupted: Boolean(t.isCorrupted),
      corruptionReason: t.corruptionReason ?? null,
    }));

    const totalDuration = tracks.reduce((acc, t) => acc + (t.duration || 0), 0);
    const hasCustomCover = Boolean(playlistRow.thumbnailUrl);
    const coverThumbnails = hasCustomCover
      ? []
      : tracks
          .map((t) => t.thumbnailUrl)
          .filter((uri): uri is string => Boolean(uri))
          .slice(0, 4);
    const calculatedThumbnail =
      playlistRow.thumbnailUrl || coverThumbnails[0] || null;

    const detail: PlaylistDetail = {
      id: playlistRow.id,
      name: playlistRow.name,
      description: playlistRow.description,
      thumbnailUrl: calculatedThumbnail,
      hasCustomCover,
      coverThumbnails,
      isSystem: Boolean(playlistRow.isSystem),
      trackCount: tracks.length,
      totalDuration,
      createdAt: playlistRow.createdAt,
      updatedAt: playlistRow.updatedAt,
      tracks,
    };

    if (epoch === cacheEpoch) {
      setPlaylistDetailCache(id, detail);
      if (id === FAVORITES_PLAYLIST_ID) {
        favoriteIdsCache = new Set(tracks.map((t) => t.trackId));
      }
    }
    return detail;
  })();

  playlistDetailInFlight.set(id, pending);
  try {
    const result = await pending;
    return result ? clonePlaylistDetail(result) : null;
  } finally {
    if (playlistDetailInFlight.get(id) === pending) {
      playlistDetailInFlight.delete(id);
    }
  }
}

/**
 * Atualiza o nome, descrição e (opcionalmente) capa customizada de uma playlist.
 * Passe `thumbnailUrl: null` para remover a capa customizada e voltar à capa automática.
 * Playlists de sistema não têm o nome ou capa alterados para manter a integridade visual.
 */
export async function updatePlaylist(
  id: string,
  name: string,
  description?: string,
  thumbnailUrl?: string | null
): Promise<void> {
  await initDatabase();
  const db = await getDatabase();
  const now = Date.now();

  if (id === FAVORITES_PLAYLIST_ID) {
    await db.runAsync(
      `UPDATE playlists SET description = ?, updatedAt = ? WHERE id = ?;`,
      [description?.trim() || null, now, id]
    );
    invalidatePlaylistCaches(id);
    return;
  }

  if (thumbnailUrl !== undefined) {
    await db.runAsync(
      `UPDATE playlists SET name = ?, description = ?, thumbnailUrl = ?, updatedAt = ? WHERE id = ?;`,
      [name.trim() || 'Minha Playlist', description?.trim() || null, thumbnailUrl || null, now, id]
    );
  } else {
    await db.runAsync(
      `UPDATE playlists SET name = ?, description = ?, updatedAt = ? WHERE id = ?;`,
      [name.trim() || 'Minha Playlist', description?.trim() || null, now, id]
    );
  }
  invalidatePlaylistCaches(id);
}

/**
 * Exclui uma playlist e todas as associações de faixas correspondentes.
 * Não permite a exclusão da playlist de sistema (Músicas Curtidas).
 */
export async function deletePlaylist(id: string): Promise<boolean> {
  if (id === FAVORITES_PLAYLIST_ID) {
    return false; // Playlist de sistema protegida
  }

  await initDatabase();
  const db = await getDatabase();

  await db.runAsync(`DELETE FROM playlist_tracks WHERE playlistId = ?;`, [id]);
  await db.runAsync(`DELETE FROM playlists WHERE id = ?;`, [id]);
  invalidatePlaylistCaches(id);
  return true;
}

/**
 * Adiciona uma faixa a uma playlist.
 * Se a faixa já estiver na playlist, atualiza os metadados mantendo a posição original.
 */
export async function addTrackToPlaylist(
  playlistId: string,
  track: TrackInput
): Promise<void> {
  await initDatabase();
  const db = await getDatabase();
  const now = Date.now();

  // Verifica se a faixa já existe para manter a posição atual
  const existing = await db.getFirstAsync<{ position: number }>(
    `SELECT position FROM playlist_tracks WHERE playlistId = ? AND trackId = ?;`,
    [playlistId, track.id]
  );

  let position = existing ? existing.position : 0;

  if (!existing) {
    const maxRow = await db.getFirstAsync<{ nextPos: number }>(
      `SELECT COALESCE(MAX(position), -1) + 1 AS nextPos 
       FROM playlist_tracks 
       WHERE playlistId = ?;`,
      [playlistId]
    );
    position = maxRow ? maxRow.nextPos : 0;
  }

  await db.runAsync(
    `INSERT OR REPLACE INTO playlist_tracks (
      playlistId, trackId, title, artist, duration, thumbnailUrl, position, addedAt
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?);`,
    [
      playlistId,
      track.id,
      track.title,
      track.artist,
      track.duration,
      track.thumbnailUrl,
      position,
      now,
    ]
  );

  await db.runAsync(`UPDATE playlists SET updatedAt = ? WHERE id = ?;`, [
    now,
    playlistId,
  ]);
  invalidatePlaylistCaches(playlistId);
}

/**
 * Adiciona múltiplas faixas a uma playlist dentro de uma única transação SQLite.
 * Preserva a posição original de faixas já existentes e invalida o cache uma única vez.
 */
export async function addTracksToPlaylistBatch(
  playlistId: string,
  tracks: TrackInput[]
): Promise<void> {
  if (!tracks.length) return;
  await initDatabase();
  const db = await getDatabase();
  const now = Date.now();

  const runBatch = async () => {
    const maxRow = await db.getFirstAsync<{ nextPos: number }>(
      `SELECT COALESCE(MAX(position), -1) + 1 AS nextPos 
       FROM playlist_tracks 
       WHERE playlistId = ?;`,
      [playlistId]
    );
    let nextPosition = maxRow ? maxRow.nextPos : 0;

    for (const track of tracks) {
      const existing = await db.getFirstAsync<{ position: number }>(
        `SELECT position FROM playlist_tracks WHERE playlistId = ? AND trackId = ?;`,
        [playlistId, track.id]
      );
      const position = existing ? existing.position : nextPosition++;

      await db.runAsync(
        `INSERT OR REPLACE INTO playlist_tracks (
          playlistId, trackId, title, artist, duration, thumbnailUrl, position, addedAt
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?);`,
        [
          playlistId,
          track.id,
          track.title,
          track.artist,
          track.duration,
          track.thumbnailUrl,
          position,
          now,
        ]
      );
    }

    await db.runAsync(`UPDATE playlists SET updatedAt = ? WHERE id = ?;`, [
      now,
      playlistId,
    ]);
  };

  await runSerializedTransaction(db, runBatch);

  invalidatePlaylistCaches(playlistId);
}

/**
 * Remove uma faixa de uma playlist específica.
 */
export async function removeTrackFromPlaylist(
  playlistId: string,
  trackId: string
): Promise<void> {
  await initDatabase();
  const db = await getDatabase();
  const now = Date.now();

  await db.runAsync(
    `DELETE FROM playlist_tracks WHERE playlistId = ? AND trackId = ?;`,
    [playlistId, trackId]
  );

  await db.runAsync(`UPDATE playlists SET updatedAt = ? WHERE id = ?;`, [
    now,
    playlistId,
  ]);
  invalidatePlaylistCaches(playlistId);
}

/**
 * Reordena as faixas de uma playlist com base em uma nova lista ordenada de IDs.
 */
export async function reorderPlaylistTracks(
  playlistId: string,
  orderedTrackIds: string[]
): Promise<void> {
  if (!orderedTrackIds || orderedTrackIds.length === 0) return;

  await initDatabase();
  const db = await getDatabase();
  const now = Date.now();

  const executeReorder = async () => {
    for (let i = 0; i < orderedTrackIds.length; i++) {
      await db.runAsync(
        `UPDATE playlist_tracks SET position = ? WHERE playlistId = ? AND trackId = ?;`,
        [i, playlistId, orderedTrackIds[i]]
      );
    }

    await db.runAsync(`UPDATE playlists SET updatedAt = ? WHERE id = ?;`, [
      now,
      playlistId,
    ]);
  };

  await runSerializedTransaction(db, executeReorder);

  invalidatePlaylistCaches(playlistId);
}

/* ==========================================================================
   MÚSICAS CURTIDAS (FAVORITOS DE SISTEMA)
   ========================================================================== */

async function ensureFavoriteIdsCache(): Promise<Set<string>> {
  await initDatabase();
  if (favoriteIdsCache !== null) {
    return favoriteIdsCache;
  }
  if (favoriteIdsInFlight) {
    return favoriteIdsInFlight;
  }

  const epoch = cacheEpoch;
  const pending = (async () => {
    const detail = await getPlaylistById(FAVORITES_PLAYLIST_ID);
    const favSet = new Set<string>(detail ? detail.tracks.map((t) => t.trackId) : []);
    if (epoch === cacheEpoch) {
      favoriteIdsCache = favSet;
    }
    return favSet;
  })();

  favoriteIdsInFlight = pending;
  try {
    return await pending;
  } finally {
    if (favoriteIdsInFlight === pending) {
      favoriteIdsInFlight = null;
    }
  }
}

/**
 * Verifica se uma faixa específica está favoritada nas Músicas Curtidas.
 */
export async function isFavorite(trackId: string): Promise<boolean> {
  const favSet = await ensureFavoriteIdsCache();
  return favSet.has(trackId);
}

/**
 * Alterna o estado de favorito de uma faixa (adiciona se não existir, remove se existir).
 * Retorna true se a faixa agora está curtida, false se foi descurtida.
 */
export async function toggleFavorite(track: TrackInput): Promise<boolean> {
  const currentlyFavorite = await isFavorite(track.id);
  if (currentlyFavorite) {
    await removeTrackFromPlaylist(FAVORITES_PLAYLIST_ID, track.id);
    return false;
  } else {
    await addTrackToPlaylist(FAVORITES_PLAYLIST_ID, track);
    return true;
  }
}

/**
 * Retorna os IDs favoritados para uma lista de IDs informada (consulta em lote).
 * Usado para preencher os corações nos resultados da busca sem causar lag na UI.
 */
export async function getFavoriteTrackIds(trackIds: string[]): Promise<Set<string>> {
  if (!trackIds || trackIds.length === 0) {
    return new Set<string>();
  }
  const favSet = await ensureFavoriteIdsCache();
  return new Set<string>(trackIds.filter((id) => favSet.has(id)));
}

/**
 * Retorna todas as faixas favoritadas na playlist Músicas Curtidas.
 */
export async function getFavoriteTracks(): Promise<PlaylistTrackItem[]> {
  const detail = await getPlaylistById(FAVORITES_PLAYLIST_ID);
  return detail ? detail.tracks : [];
}

export interface DiscoveryPlaylistTrackSignal {
  trackId: string;
  title: string;
  artist: string;
  duration: number;
  thumbnailUrl: string;
  playlistCount: number;
  latestAddedAt: number;
}

export interface DiscoveryLibrarySignals {
  playlistTracks: DiscoveryPlaylistTrackSignal[];
  downloadedTrackIds: Set<string>;
}

/**
 * Coleta sinais de gosto já existentes na biblioteca local (playlists do usuário + baixadas)
 * sem alterar schema nem duplicar leituras de disco.
 */
export async function getDiscoveryLibrarySignals(): Promise<DiscoveryLibrarySignals> {
  await initDatabase();
  const db = await getDatabase();
  const [rows, downloaded] = await Promise.all([
    db.getAllAsync<{
      trackId: string;
      title: string;
      artist: string;
      duration: number;
      thumbnailUrl: string | null;
      addedAt: number;
    }>(
      `SELECT trackId, title, artist, duration, thumbnailUrl, addedAt FROM playlist_tracks WHERE playlistId != ? ORDER BY addedAt DESC;`,
      [FAVORITES_PLAYLIST_ID]
    ),
    getDownloadedTracks().catch(() => [] as DownloadedTrack[]),
  ]);

  const byTrackId = new Map<string, DiscoveryPlaylistTrackSignal>();
  for (const row of rows || []) {
    if (!row?.trackId) continue;
    const existing = byTrackId.get(row.trackId);
    const addedAt = Number(row.addedAt || 0);
    if (!existing) {
      byTrackId.set(row.trackId, {
        trackId: row.trackId,
        title: row.title || 'Música',
        artist: row.artist || 'Artista',
        duration: Math.max(0, Math.floor(Number(row.duration || 0))),
        thumbnailUrl: row.thumbnailUrl || '',
        playlistCount: 1,
        latestAddedAt: addedAt,
      });
    } else {
      existing.playlistCount += 1;
      if (addedAt > existing.latestAddedAt) {
        existing.latestAddedAt = addedAt;
      }
      if (!existing.thumbnailUrl && row.thumbnailUrl) {
        existing.thumbnailUrl = row.thumbnailUrl;
      }
    }
  }

  return {
    playlistTracks: Array.from(byTrackId.values()),
    downloadedTrackIds: new Set<string>(downloaded.map((d) => d.id)),
  };
}

/* ==========================================================================
   PLAYLIST DUPLICATE DETECTION (DETECÇÃO DE DUPLICATAS)
   ========================================================================== */

/**
 * Verifica de forma atômica se uma faixa já existe em uma playlist específica.
 */
export async function isTrackInPlaylist(playlistId: string, trackId: string): Promise<boolean> {
  await initDatabase();
  const db = await getDatabase();
  const row = await db.getFirstAsync<{ trackId: string }>(
    `SELECT trackId FROM playlist_tracks WHERE playlistId = ? AND trackId = ? LIMIT 1;`,
    [playlistId, trackId]
  );
  return !!row;
}

/* ==========================================================================
   PLAYBACK HISTORY (HISTÓRICO LOCAL DE REPRODUÇÃO)
   ========================================================================== */

export interface HistoryTrackItem {
  id: string;
  trackId: string;
  title: string;
  artist: string;
  thumbnailUrl: string;
  duration: number;
  playedAt: number;
  playCount: number;
}

let lastHistoryTimestamp = 0;
function getMonotonicNow(): number {
  const now = Date.now();
  if (now <= lastHistoryTimestamp) {
    lastHistoryTimestamp += 1;
    return lastHistoryTimestamp;
  }
  lastHistoryTimestamp = now;
  return now;
}

/**
 * Registra uma faixa no histórico local de reprodução.
 * Se a faixa já foi ouvida anteriormente, atualiza o timestamp `playedAt`.
 * Aplica retenção automática garantindo no máximo 500 faixas recentes.
 */
export async function recordPlaybackHistory(track: TrackInput): Promise<void> {
  await initDatabase();
  const db = await getDatabase();
  const now = getMonotonicNow();

  const existing = await db.getFirstAsync<{ id: string }>(
    `SELECT id FROM playback_history WHERE trackId = ? LIMIT 1;`,
    [track.id]
  );

  if (existing) {
    await db.runAsync(
      `UPDATE playback_history SET title = ?, artist = ?, duration = ?, thumbnailUrl = ?, playedAt = ? WHERE id = ?;`,
      [track.title, track.artist, track.duration, track.thumbnailUrl, now, existing.id]
    );
  } else {
    const id = `hist_${track.id}_${now}`;
    await db.runAsync(
      `INSERT INTO playback_history (id, trackId, title, artist, duration, thumbnailUrl, playedAt, playCount) VALUES (?, ?, ?, ?, ?, ?, ?, 1);`,
      [id, track.id, track.title, track.artist, track.duration, track.thumbnailUrl, now]
    );
  }

  // Retenção automática dos 500 itens mais recentes
  await db.runAsync(
    `DELETE FROM playback_history WHERE id NOT IN (SELECT id FROM playback_history ORDER BY playedAt DESC LIMIT 500);`
  );
}

/**
 * Incrementa o contador real de reproduções (`playCount`) de uma faixa no histórico.
 * Chamado somente após reprodução real contínua (>= 30s) para evitar contar pulos rápidos.
 */
export async function incrementPlaybackHistoryPlayCount(trackId: string): Promise<void> {
  if (!trackId) return;
  await initDatabase();
  const db = await getDatabase();
  await db.runAsync(
    `UPDATE playback_history SET playCount = COALESCE(playCount, 1) + 1 WHERE trackId = ?;`,
    [trackId]
  );
}

/**
 * Obtém o histórico de reprodução ordenado do mais recente para o mais antigo.
 */
export async function getPlaybackHistory(limit: number = 50): Promise<HistoryTrackItem[]> {
  await initDatabase();
  const db = await getDatabase();
  const rows = await db.getAllAsync<HistoryTrackItem>(
    `SELECT id, trackId, title, artist, thumbnailUrl, duration, playedAt, COALESCE(playCount, 1) AS playCount FROM playback_history ORDER BY playedAt DESC LIMIT ?;`,
    [limit]
  );
  return rows.map((row) => ({
    ...row,
    playCount: Math.max(1, Number(row.playCount || 1)),
  }));
}

/**
 * Limpa todo o histórico de faixas ouvidas.
 */
export async function clearPlaybackHistory(): Promise<void> {
  await initDatabase();
  const db = await getDatabase();
  await db.runAsync(`DELETE FROM playback_history;`);
}

/* ==========================================================================
   PLAYBACK SESSION RESTORATION (RETOMADA DE SESSÃO)
   ========================================================================== */

export interface PlaybackSessionState {
  track: TrackInput;
  positionSec: number;
  playlistContext?: { type: string; id?: string };
  savedAt: number;
}

/**
 * Persiste o estado da sessão atual no SQLite para permitir retomada após reabertura.
 */
export async function savePlaybackSession(state: PlaybackSessionState): Promise<void> {
  await initDatabase();
  const db = await getDatabase();
  const json = JSON.stringify(state);
  await db.runAsync(
    `INSERT OR REPLACE INTO app_settings (key, value) VALUES ('playback_session', ?);`,
    [json]
  );
}

/**
 * Recupera o último estado de sessão salvo se houver.
 */
export async function getPlaybackSession(): Promise<PlaybackSessionState | null> {
  await initDatabase();
  const db = await getDatabase();
  const row = await db.getFirstAsync<{ value: string }>(
    `SELECT value FROM app_settings WHERE key = 'playback_session' LIMIT 1;`
  );
  if (!row || !row.value) return null;
  try {
    return JSON.parse(row.value) as PlaybackSessionState;
  } catch {
    return null;
  }
}

export const PLAYBACK_SESSION_KEY = 'playback_session';
export const SEARCH_HISTORY_KEY = 'search_history';
const MAX_SEARCH_HISTORY = 12;

export function parseSearchHistoryJson(raw: string | null | undefined, limit: number = MAX_SEARCH_HISTORY): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed
        .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
        .slice(0, limit);
    }
  } catch {
    // ignore malformed json
  }
  return [];
}

/**
 * Popula o cache L1 de histórico de buscas a partir de uma leitura em lote já feita no boot.
 */
export function primeSearchHistoryCache(raw: string | null | undefined): string[] {
  const list = parseSearchHistoryJson(raw, MAX_SEARCH_HISTORY);
  searchHistoryCache = [...list];
  return list;
}

/**
 * Retorna os termos de busca recentes salvos localmente no SQLite.
 */
export async function getSearchHistory(limit: number = MAX_SEARCH_HISTORY): Promise<string[]> {
  await initDatabase();
  if (searchHistoryCache !== null) {
    return searchHistoryCache.slice(0, limit);
  }
  if (searchHistoryInFlight) {
    return (await searchHistoryInFlight).slice(0, limit);
  }

  const epoch = cacheEpoch;
  const pending = (async () => {
    const db = await getDatabase();
    const row = await db.getFirstAsync<{ value: string }>(
      `SELECT value FROM app_settings WHERE key = ? LIMIT 1;`,
      [SEARCH_HISTORY_KEY]
    );
    let list: string[] = [];
    if (row && row.value) {
      try {
        const parsed = JSON.parse(row.value);
        if (Array.isArray(parsed)) {
          list = parsed.filter(
            (item): item is string => typeof item === 'string' && item.trim().length > 0
          );
        }
      } catch {
        list = [];
      }
    }
    if (epoch === cacheEpoch) {
      searchHistoryCache = [...list];
    }
    return list;
  })();

  searchHistoryInFlight = pending;
  try {
    return (await pending).slice(0, limit);
  } finally {
    if (searchHistoryInFlight === pending) {
      searchHistoryInFlight = null;
    }
  }
}

async function writeSearchHistory(list: string[]): Promise<string[]> {
  await initDatabase();
  const normalizedList = list.slice(0, MAX_SEARCH_HISTORY);
  const db = await getDatabase();
  await db.runAsync(
    `INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?);`,
    [SEARCH_HISTORY_KEY, JSON.stringify(normalizedList)]
  );
  cacheEpoch += 1;
  searchHistoryCache = [...normalizedList];
  searchHistoryInFlight = null;
  return normalizedList;
}

/**
 * Salva uma busca recente no topo da lista (sem duplicatas) no SQLite.
 */
export async function recordSearchHistory(query: string): Promise<string[]> {
  const trimmed = query.trim();
  if (!trimmed) return getSearchHistory();
  const existing = await getSearchHistory(MAX_SEARCH_HISTORY);
  const normalized = trimmed.toLowerCase();
  const next = [
    trimmed,
    ...existing.filter((item) => item.trim().toLowerCase() !== normalized),
  ];
  return writeSearchHistory(next);
}

/**
 * Remove um item específico do histórico de buscas recente.
 */
export async function removeSearchHistoryItem(query: string): Promise<string[]> {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return getSearchHistory();
  const existing = await getSearchHistory(MAX_SEARCH_HISTORY);
  const next = existing.filter((item) => item.trim().toLowerCase() !== normalized);
  return writeSearchHistory(next);
}

/**
 * Limpa todo o histórico de buscas recente salvo no SQLite.
 */
export async function clearSearchHistory(): Promise<void> {
  await writeSearchHistory([]);
}

/* ==========================================================================
   LYRICS PERSISTENT CACHE (CACHE L2 DE LETRAS - SQLITE)
   ========================================================================== */

const DEFAULT_LYRICS_TTL_MS = 14 * 24 * 60 * 60 * 1000; // 14 dias

export async function saveCachedLyrics(
  trackId: string,
  type: 'synced' | 'plain' | 'none',
  payloadJson: string
): Promise<void> {
  if (!trackId) return;
  await initDatabase();
  const db = await getDatabase();
  await db.runAsync(
    `INSERT OR REPLACE INTO lyrics_cache (trackId, type, payload, updatedAt) VALUES (?, ?, ?, ?);`,
    [trackId, type, payloadJson, Date.now()]
  );
}

export async function getCachedLyrics(
  trackId: string,
  maxAgeMs: number = DEFAULT_LYRICS_TTL_MS
): Promise<{ type: 'synced' | 'plain' | 'none'; payload: string; updatedAt: number } | null> {
  if (!trackId) return null;
  await initDatabase();
  const db = await getDatabase();
  const row = await db.getFirstAsync<{
    type: 'synced' | 'plain' | 'none';
    payload: string;
    updatedAt: number;
  }>(
    `SELECT type, payload, updatedAt FROM lyrics_cache WHERE trackId = ? LIMIT 1;`,
    [trackId]
  );
  if (!row || !row.payload) return null;
  if (Date.now() - row.updatedAt > maxAgeMs) {
    return null;
  }
  return row;
}

/* ==========================================================================
   SUPPORT NOTIFICATION STATE (AGRADECIMENTO E APOIO)
   ========================================================================== */

export const SUPPORT_NOTIFICATION_STATE_KEY = 'support_notification_state';
export const SUPPORT_DAILY_MIN_PLAYS = 15;

export interface SupportNotificationState {
  dateKey: string;
  dailyPlayCount: number;
  lastNotifiedDate: string | null;
}

let supportStateMutex: Promise<void> = Promise.resolve();

function withSupportStateLock<T>(fn: () => Promise<T>): Promise<T> {
  const next = supportStateMutex.then(fn, fn);
  supportStateMutex = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}

/**
 * Formata a data local do dispositivo como YYYY-MM-DD (nunca UTC).
 */
export function getTodayLocalDateKey(date: Date = new Date()): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function normalizeSupportNotificationState(
  raw: Partial<SupportNotificationState> | null | undefined,
  todayKey: string
): SupportNotificationState {
  const isSameDay = raw?.dateKey === todayKey;
  const dailyPlayCount =
    isSameDay && typeof raw?.dailyPlayCount === 'number' && Number.isFinite(raw.dailyPlayCount)
      ? Math.max(0, Math.floor(raw.dailyPlayCount))
      : 0;
  return {
    dateKey: todayKey,
    dailyPlayCount,
    lastNotifiedDate: typeof raw?.lastNotifiedDate === 'string' ? raw.lastNotifiedDate : null,
  };
}

/**
 * Verifica se a contagem e a trava diárias permitem disparar a notificação de apoio.
 */
export function canTriggerSupportNotification(
  state: SupportNotificationState,
  date: Date = new Date()
): boolean {
  const todayKey = getTodayLocalDateKey(date);
  const dailyCount = state.dateKey === todayKey ? state.dailyPlayCount : 0;
  if (dailyCount <= SUPPORT_DAILY_MIN_PLAYS) {
    return false;
  }
  if (state.lastNotifiedDate === todayKey) {
    return false;
  }
  return true;
}

async function readRawSupportState(): Promise<Partial<SupportNotificationState> | null> {
  await initDatabase();
  const db = await getDatabase();
  const row = await db.getFirstAsync<{ value: string }>(
    `SELECT value FROM app_settings WHERE key = ? LIMIT 1;`,
    [SUPPORT_NOTIFICATION_STATE_KEY]
  );
  if (!row || !row.value) return null;
  try {
    return JSON.parse(row.value) as Partial<SupportNotificationState>;
  } catch {
    return null;
  }
}

async function writeSupportState(state: SupportNotificationState): Promise<void> {
  await initDatabase();
  const db = await getDatabase();
  await db.runAsync(
    `INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?);`,
    [SUPPORT_NOTIFICATION_STATE_KEY, JSON.stringify(state)]
  );
}

/**
 * Obtém o estado atual de notificações de apoio já normalizado para a data local.
 */
export async function getSupportNotificationState(
  date: Date = new Date()
): Promise<SupportNotificationState> {
  return withSupportStateLock(async () => {
    const todayKey = getTodayLocalDateKey(date);
    const raw = await readRawSupportState();
    return normalizeSupportNotificationState(raw, todayKey);
  });
}

/**
 * Incrementa o contador diário de faixas realmente ouvidas (>= 30s), resetando na virada do dia.
 */
export async function incrementDailySupportPlayCount(
  date: Date = new Date()
): Promise<SupportNotificationState> {
  return withSupportStateLock(async () => {
    const todayKey = getTodayLocalDateKey(date);
    const current = normalizeSupportNotificationState(await readRawSupportState(), todayKey);
    const updated: SupportNotificationState = {
      ...current,
      dailyPlayCount: current.dailyPlayCount + 1,
    };
    await writeSupportState(updated);
    return updated;
  });
}

/**
 * Registra que a notificação de apoio foi enviada na data local informada.
 */
export async function markSupportNotificationSent(
  date: Date = new Date()
): Promise<SupportNotificationState> {
  return withSupportStateLock(async () => {
    const todayKey = getTodayLocalDateKey(date);
    const current = normalizeSupportNotificationState(await readRawSupportState(), todayKey);
    const updated: SupportNotificationState = {
      ...current,
      lastNotifiedDate: todayKey,
    };
    await writeSupportState(updated);
    return updated;
  });
}

/**
 * Zera o contador diário e todas as travas de notificação de apoio (uso em testes/dev).
 */
export async function resetSupportNotificationState(
  date: Date = new Date()
): Promise<SupportNotificationState> {
  return withSupportStateLock(async () => {
    const resetState: SupportNotificationState = {
      dateKey: getTodayLocalDateKey(date),
      dailyPlayCount: 0,
      lastNotifiedDate: null,
    };
    await writeSupportState(resetState);
    return resetState;
  });
}

/* ==========================================================================
   PERSISTENT DOWNLOAD QUEUE (FILA DE DOWNLOADS EM SQLITE / WAL)
   ========================================================================== */

export type PersistedDownloadStatus = 'pending' | 'downloading' | 'completed' | 'error';

export interface PersistedDownloadQueueRow {
  trackId: string;
  title: string;
  artist: string;
  duration: number;
  thumbnailUrl: string;
  status: PersistedDownloadStatus;
  progress: number;
  error: string | null;
  streamUrl: string | null;
  headersJson: string | null;
  position: number;
  createdAt: number;
  updatedAt: number;
}

export interface UpsertDownloadQueueInput {
  trackId: string;
  title: string;
  artist: string;
  duration: number;
  thumbnailUrl?: string;
  status: PersistedDownloadStatus;
  progress?: number;
  error?: string | null;
  streamUrl?: string | null;
  headersJson?: string | null;
}

export async function getPersistedDownloadQueue(): Promise<PersistedDownloadQueueRow[]> {
  await initDatabase();
  const db = await getDatabase();
  return db.getAllAsync<PersistedDownloadQueueRow>(
    `SELECT trackId, title, artist, duration, thumbnailUrl, status, progress, error,
            streamUrl, headersJson, position, createdAt, updatedAt
     FROM download_queue
     ORDER BY position ASC, createdAt ASC;`
  );
}

export async function upsertPersistedDownloadQueueBatch(
  items: UpsertDownloadQueueInput[]
): Promise<void> {
  if (!items || items.length === 0) return;
  await initDatabase();
  const db = await getDatabase();
  const now = Date.now();

  const writeBatch = async () => {
    // Lido dentro da transação para que lotes enfileirados não repitam posições
    const maxRow = await db.getFirstAsync<{ nextPos: number }>(
      `SELECT COALESCE(MAX(position), -1) + 1 AS nextPos FROM download_queue;`
    );
    let nextPos = maxRow ? maxRow.nextPos : 0;
    for (const item of items) {
      await db.runAsync(
        `INSERT OR REPLACE INTO download_queue (
          trackId, title, artist, duration, thumbnailUrl, status, progress, error,
          streamUrl, headersJson, position, createdAt, updatedAt
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);`,
        [
          item.trackId,
          item.title || 'Música',
          item.artist || 'Artista',
          Math.max(0, Math.floor(item.duration || 0)),
          item.thumbnailUrl || '',
          item.status,
          item.progress ?? 0,
          item.error ?? null,
          item.streamUrl ?? null,
          item.headersJson ?? null,
          nextPos++,
          now,
          now,
        ]
      );
    }
  };

  await runSerializedTransaction(db, writeBatch);
}

export async function upsertPersistedDownloadQueueItem(
  item: UpsertDownloadQueueInput
): Promise<void> {
  return upsertPersistedDownloadQueueBatch([item]);
}

export async function updatePersistedDownloadQueueState(
  trackId: string,
  status: PersistedDownloadStatus,
  progress: number,
  error: string | null = null
): Promise<void> {
  if (!trackId) return;
  await initDatabase();
  const db = await getDatabase();
  await db.runAsync(
    `UPDATE download_queue SET status = ?, progress = ?, error = ?, updatedAt = ? WHERE trackId = ?;`,
    [status, progress, error, Date.now(), trackId]
  );
}

export async function resetInterruptedDownloadsToPending(): Promise<void> {
  await initDatabase();
  const db = await getDatabase();
  await db.runAsync(
    `UPDATE download_queue SET status = 'pending', progress = 0, updatedAt = ? WHERE status = 'downloading';`,
    [Date.now()]
  );
}

export async function removePersistedDownloadQueueItem(trackId: string): Promise<void> {
  if (!trackId) return;
  await initDatabase();
  const db = await getDatabase();
  await db.runAsync(`DELETE FROM download_queue WHERE trackId = ?;`, [trackId]);
}

export async function clearPersistedFinishedDownloads(): Promise<void> {
  await initDatabase();
  const db = await getDatabase();
  await db.runAsync(`DELETE FROM download_queue WHERE status IN ('completed', 'error');`);
}

export async function clearPersistedCompletedDownloads(): Promise<void> {
  await initDatabase();
  const db = await getDatabase();
  await db.runAsync(`DELETE FROM download_queue WHERE status = 'completed';`);
}

export async function clearPersistedActiveDownloads(): Promise<void> {
  await initDatabase();
  const db = await getDatabase();
  await db.runAsync(`DELETE FROM download_queue WHERE status IN ('pending', 'downloading');`);
}

export async function getAppSetting(key: string): Promise<string | null> {
  if (!key) return null;
  await initDatabase();
  const db = await getDatabase();
  const row = await db.getFirstAsync<{ value: string }>(
    `SELECT value FROM app_settings WHERE key = ? LIMIT 1;`,
    [key]
  );
  return row?.value ?? null;
}

/**
 * Lê múltiplas chaves de `app_settings` em uma única consulta SQLite (`WHERE key IN (...)`),
 * evitando múltiplos round-trips na ponte nativa durante o cold start.
 */
export async function getAppSettingsBatch(
  keys: readonly string[]
): Promise<Record<string, string | null>> {
  const result: Record<string, string | null> = {};
  const uniqueKeys = Array.from(new Set(keys.filter((k) => typeof k === 'string' && k.length > 0)));
  for (const k of uniqueKeys) {
    result[k] = null;
  }
  if (uniqueKeys.length === 0) return result;

  await initDatabase();
  const db = await getDatabase();
  const placeholders = uniqueKeys.map(() => '?').join(', ');
  const rows = await db.getAllAsync<{ key: string; value: string }>(
    `SELECT key, value FROM app_settings WHERE key IN (${placeholders});`,
    uniqueKeys
  );
  for (const row of rows) {
    if (row && typeof row.key === 'string') {
      result[row.key] = row.value ?? null;
    }
  }
  return result;
}

export async function setAppSetting(key: string, value: string): Promise<void> {
  if (!key) return;
  await initDatabase();
  const db = await getDatabase();
  await db.runAsync(
    `INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?);`,
    [key, value]
  );
}

/** Remove a chave (em vez de gravar valor vazio, que deixaria a linha para trás). */
export async function deleteAppSetting(key: string): Promise<void> {
  if (!key) return;
  await initDatabase();
  const db = await getDatabase();
  await db.runAsync(`DELETE FROM app_settings WHERE key = ?;`, [key]);
}

/**
 * Remove todas as chaves que começam com `prefix`. Usa substr em vez de LIKE: o `_` das chaves
 * seria curinga no LIKE.
 */
export async function deleteAppSettingsWithPrefix(prefix: string): Promise<void> {
  if (!prefix) return;
  await initDatabase();
  const db = await getDatabase();
  await db.runAsync(`DELETE FROM app_settings WHERE substr(key, 1, ?) = ?;`, [prefix.length, prefix]);
}

/** Lista as chaves que começam com `prefix` (sem os valores). */
export async function listAppSettingKeysWithPrefix(prefix: string): Promise<string[]> {
  if (!prefix) return [];
  await initDatabase();
  const db = await getDatabase();
  const rows = await db.getAllAsync<{ key: string }>(
    `SELECT key FROM app_settings WHERE substr(key, 1, ?) = ?;`,
    [prefix.length, prefix]
  );
  return rows.map((r) => r.key).filter((k) => typeof k === 'string');
}

/* ==========================================================================
   BACKUP SNAPSHOT EXPORT & ATOMIC IMPORT (SUPER SEED)
   ========================================================================== */

export interface DatabaseBackupTrack {
  trackId: string;
  title: string;
  artist: string;
  duration: number;
  thumbnailUrl: string;
  position: number;
  addedAt: number;
}

export interface DatabaseBackupPlaylist {
  id: string;
  name: string;
  description: string | null;
  isSystem: boolean;
  customCoverUri: string | null;
  createdAt: number;
  updatedAt: number;
  tracks: DatabaseBackupTrack[];
}

export interface DatabaseBackupHistoryItem {
  trackId: string;
  title: string;
  artist: string;
  duration: number;
  thumbnailUrl: string;
  playedAt: number;
  playCount?: number;
}

export interface DatabaseBackupOfflineRef {
  id: string;
  title: string;
  artist: string;
  duration: number;
  thumbnailUrl: string;
}

export interface DatabaseUserSnapshot {
  playlists: DatabaseBackupPlaylist[];
  playbackHistory: DatabaseBackupHistoryItem[];
  searchHistory: string[];
  offlineTrackRefs: DatabaseBackupOfflineRef[];
}

export interface ImportSnapshotStats {
  playlistsImported: number;
  playlistsUpdated: number;
  tracksImported: number;
  favoritesImported: number;
  historyImported: number;
  searchHistoryImported: number;
  removedCustomCoverUris: string[];
  unusedCustomCoverUris: string[];
}

/**
 * Coleta um snapshot consistente de todos os dados de usuário persistidos no SQLite
 * (playlists, Músicas Curtidas, históricos e referências leves de faixas offline).
 */
export async function exportUserDatabaseSnapshot(): Promise<DatabaseUserSnapshot> {
  await initDatabase();
  const summaries = await getPlaylists();
  const playlists: DatabaseBackupPlaylist[] = [];

  for (const summary of summaries) {
    const detail = await getPlaylistById(summary.id);
    if (!detail) continue;
    // Músicas locais do dispositivo (local_*) nunca entram no backup
    const cloudTracks = detail.tracks.filter((t) => !isLocalDeviceTrackId(t.trackId));
    playlists.push({
      id: detail.id,
      name: detail.name,
      description: detail.description ?? null,
      isSystem: detail.isSystem,
      customCoverUri: !detail.isSystem && detail.hasCustomCover ? detail.thumbnailUrl : null,
      createdAt: detail.createdAt,
      updatedAt: detail.updatedAt,
      tracks: cloudTracks.map((t, index) => ({
        trackId: t.trackId,
        title: t.title,
        artist: t.artist,
        duration: t.duration,
        thumbnailUrl: t.thumbnailUrl || '',
        position: index,
        addedAt: t.addedAt,
      })),
    });
  }

  const historyRows = await getPlaybackHistory(500);
  const playbackHistory: DatabaseBackupHistoryItem[] = historyRows
    .filter((h) => !isLocalDeviceTrackId(h.trackId))
    .map((h) => ({
      trackId: h.trackId,
      title: h.title,
      artist: h.artist,
      duration: h.duration,
      thumbnailUrl: h.thumbnailUrl || '',
      playedAt: h.playedAt,
      playCount: Math.max(1, Number(h.playCount || 1)),
    }));

  const searchHistory = await getSearchHistory(MAX_SEARCH_HISTORY);
  const downloaded = await getDownloadedTracks();
  const offlineTrackRefs: DatabaseBackupOfflineRef[] = downloaded
    .filter((d) => !isLocalDeviceTrackId(d.id))
    .map((d) => ({
      id: d.id,
      title: d.title,
      artist: d.artist,
      duration: d.duration,
      thumbnailUrl: d.thumbnailUrl || '',
    }));

  return {
    playlists,
    playbackHistory,
    searchHistory,
    offlineTrackRefs,
  };
}

/**
 * Restaura um snapshot de usuário no SQLite em transação atômica.
 * - `merge`: preserva dados locais e mescla playlists, curtidas e históricos sem duplicar.
 * - `replace`: limpa playlists de usuário, curtidas e históricos locais antes de restaurar (mantém `downloaded_tracks`).
 */
export async function importUserDatabaseSnapshot(
  snapshot: DatabaseUserSnapshot,
  mode: 'merge' | 'replace' = 'merge'
): Promise<ImportSnapshotStats> {
  await initDatabase();
  const db = await getDatabase();

  const existingSummaries = await getPlaylists();
  const existingHistory = await getPlaybackHistory(500);
  const existingSearch = await getSearchHistory(MAX_SEARCH_HISTORY);

  const removedCustomCoverUris: string[] = [];
  const unusedCustomCoverUris: string[] = [];
  if (mode === 'replace') {
    for (const pl of existingSummaries) {
      if (!pl.isSystem && pl.hasCustomCover && pl.thumbnailUrl) {
        removedCustomCoverUris.push(pl.thumbnailUrl);
      }
    }
  }

  const stats: ImportSnapshotStats = {
    playlistsImported: 0,
    playlistsUpdated: 0,
    tracksImported: 0,
    favoritesImported: 0,
    historyImported: 0,
    searchHistoryImported: 0,
    removedCustomCoverUris,
    unusedCustomCoverUris,
  };

  const runImport = async () => {
    if (mode === 'replace') {
      await db.runAsync(`DELETE FROM playlist_tracks;`);
      await db.runAsync(`DELETE FROM playlists WHERE isSystem = 0;`);
      await db.runAsync(`DELETE FROM playback_history;`);
      await db.runAsync(
        `INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?);`,
        [SEARCH_HISTORY_KEY, '[]']
      );
      await db.runAsync(`DELETE FROM app_settings WHERE key = ?;`, ['search_discovery_cache_v1']);
    }

    for (const pl of snapshot.playlists) {
      const isFavorites = pl.id === FAVORITES_PLAYLIST_ID;
      const existingPl = await db.getFirstAsync<{
        id: string;
        name: string;
        description: string | null;
        thumbnailUrl: string | null;
        updatedAt: number;
      }>(
        `SELECT id, name, description, thumbnailUrl, isSystem, createdAt, updatedAt FROM playlists WHERE id = ?;`,
        [pl.id]
      );

      if (isFavorites) {
        if (pl.description !== null && pl.description !== undefined) {
          await db.runAsync(
            `UPDATE playlists SET description = ?, updatedAt = ? WHERE id = ?;`,
            [pl.description, pl.updatedAt || Date.now(), FAVORITES_PLAYLIST_ID]
          );
        }
      } else if (!existingPl) {
        await db.runAsync(
          `INSERT INTO playlists (
            id, name, description, thumbnailUrl, isSystem, createdAt, updatedAt
          ) VALUES (?, ?, ?, ?, 0, ?, ?);`,
          [
            pl.id,
            pl.name,
            pl.description,
            pl.customCoverUri || null,
            pl.createdAt || Date.now(),
            pl.updatedAt || Date.now(),
          ]
        );
        stats.playlistsImported += 1;
      } else if (mode === 'merge') {
        const shouldUpdateMeta = (pl.updatedAt || 0) > (existingPl.updatedAt || 0);
        const shouldAdoptCover = Boolean(
          pl.customCoverUri && (shouldUpdateMeta || !existingPl.thumbnailUrl)
        );
        const nextCover = shouldAdoptCover
          ? pl.customCoverUri
          : (existingPl.thumbnailUrl ?? null);

        if (shouldUpdateMeta || shouldAdoptCover) {
          if (shouldAdoptCover && existingPl.thumbnailUrl && existingPl.thumbnailUrl !== pl.customCoverUri) {
            removedCustomCoverUris.push(existingPl.thumbnailUrl);
          }
          await db.runAsync(
            `UPDATE playlists SET name = ?, description = ?, thumbnailUrl = ?, updatedAt = ? WHERE id = ?;`,
            [
              shouldUpdateMeta ? pl.name : existingPl.name,
              shouldUpdateMeta ? pl.description : existingPl.description,
              nextCover,
              Math.max(pl.updatedAt || 0, existingPl.updatedAt || 0, Date.now()),
              pl.id,
            ]
          );
          stats.playlistsUpdated += 1;
        } else if (pl.customCoverUri) {
          unusedCustomCoverUris.push(pl.customCoverUri);
        }
      }

      const maxPosRow = await db.getFirstAsync<{ nextPos: number }>(
        `SELECT COALESCE(MAX(position), -1) + 1 AS nextPos FROM playlist_tracks WHERE playlistId = ?;`,
        [pl.id]
      );
      let nextPos = maxPosRow ? maxPosRow.nextPos : 0;

      const orderedTracks = [...pl.tracks].sort((a, b) => a.position - b.position);
      for (const track of orderedTracks) {
        if (mode === 'merge') {
          const alreadyExists = await db.getFirstAsync<{ trackId: string }>(
            `SELECT trackId FROM playlist_tracks WHERE playlistId = ? AND trackId = ? LIMIT 1;`,
            [pl.id, track.trackId]
          );
          if (alreadyExists) continue;
        }

        const position = mode === 'replace' ? track.position : nextPos++;
        await db.runAsync(
          `INSERT OR REPLACE INTO playlist_tracks (
            playlistId, trackId, title, artist, duration, thumbnailUrl, position, addedAt
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?);`,
          [
            pl.id,
            track.trackId,
            track.title,
            track.artist,
            track.duration,
            track.thumbnailUrl || '',
            position,
            track.addedAt || Date.now(),
          ]
        );
        stats.tracksImported += 1;
        if (isFavorites) {
          stats.favoritesImported += 1;
        }
      }
    }

    // Histórico de reprodução
    const existingHistoryByTrack = new Map<string, HistoryTrackItem>();
    if (mode === 'merge') {
      for (const item of existingHistory) {
        existingHistoryByTrack.set(item.trackId, item);
      }
    }

    for (const h of snapshot.playbackHistory) {
      const incomingCount = Math.max(1, Math.floor(Number(h.playCount || 1)));
      const existing = existingHistoryByTrack.get(h.trackId);
      if (existing) {
        const existingCount = Math.max(1, Math.floor(Number(existing.playCount || 1)));
        const mergedCount = Math.max(existingCount, incomingCount);
        if (h.playedAt > existing.playedAt || mergedCount > existingCount) {
          const nextPlayedAt = Math.max(existing.playedAt, h.playedAt);
          const useIncomingMeta = h.playedAt >= existing.playedAt;
          await db.runAsync(
            `UPDATE playback_history SET title = ?, artist = ?, duration = ?, thumbnailUrl = ?, playedAt = ?, playCount = ? WHERE id = ?;`,
            [
              useIncomingMeta ? h.title : existing.title,
              useIncomingMeta ? h.artist : existing.artist,
              useIncomingMeta ? h.duration : existing.duration,
              useIncomingMeta ? h.thumbnailUrl || '' : existing.thumbnailUrl || '',
              nextPlayedAt,
              mergedCount,
              existing.id,
            ]
          );
          stats.historyImported += 1;
        }
      } else {
        const histId = `hist_${h.trackId}_${h.playedAt}`;
        await db.runAsync(
          `INSERT OR REPLACE INTO playback_history (id, trackId, title, artist, duration, thumbnailUrl, playedAt, playCount) VALUES (?, ?, ?, ?, ?, ?, ?, ?);`,
          [
            histId,
            h.trackId,
            h.title,
            h.artist,
            h.duration,
            h.thumbnailUrl || '',
            h.playedAt,
            incomingCount,
          ]
        );
        stats.historyImported += 1;
      }
    }

    await db.runAsync(
      `DELETE FROM playback_history WHERE id NOT IN (SELECT id FROM playback_history ORDER BY playedAt DESC LIMIT 500);`
    );

    // Histórico de buscas
    const mergedSearch: string[] = [];
    const seenSearch = new Set<string>();
    const searchCandidates =
      mode === 'replace'
        ? snapshot.searchHistory
        : [...existingSearch, ...snapshot.searchHistory];
    for (const rawTerm of searchCandidates) {
      const trimmed = rawTerm.trim();
      const key = trimmed.toLowerCase();
      if (!trimmed || seenSearch.has(key)) continue;
      seenSearch.add(key);
      mergedSearch.push(trimmed);
      if (mergedSearch.length >= MAX_SEARCH_HISTORY) break;
    }

    await db.runAsync(
      `INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?);`,
      [SEARCH_HISTORY_KEY, JSON.stringify(mergedSearch)]
    );
    stats.searchHistoryImported =
      mode === 'replace'
        ? mergedSearch.length
        : Math.max(0, mergedSearch.length - existingSearch.length);
  };

  await runSerializedTransaction(db, runImport);

  invalidateDatabaseCaches();
  return stats;
}


/* ==========================================================================
   LOCAL DEVICE TRACKS (MÚSICAS LOCAIS DO DISPOSITIVO VIA MEDIASTORE)
   ========================================================================== */

interface RawLocalDeviceTrackRow {
  id: string;
  mediaStoreId: string;
  contentUri: string;
  fileName: string;
  folderName: string;
  relativePath: string;
  mimeType: string | null;
  fileSize: number;
  dateModified: number;
  title: string;
  artist: string;
  album: string | null;
  duration: number;
  artworkUri: string | null;
  customTitle: string | null;
  customArtist: string | null;
  customArtworkUri: string | null;
  isCorrupted: number;
  corruptionReason: string | null;
  isHidden: number;
  scannedAt: number;
}

function mapRawLocalTrack(row: RawLocalDeviceTrackRow): LocalDeviceTrack {
  const effectiveTitle = (row.customTitle && row.customTitle.trim()) || row.title || row.fileName || 'Música';
  const effectiveArtist = (row.customArtist && row.customArtist.trim()) || row.artist || 'Artista desconhecido';
  const effectiveArtwork = row.customArtworkUri || row.artworkUri || '';

  return {
    id: row.id,
    mediaStoreId: row.mediaStoreId,
    contentUri: row.contentUri,
    fileName: row.fileName,
    folderName: row.folderName,
    relativePath: row.relativePath,
    mimeType: row.mimeType || '',
    fileSize: Number(row.fileSize || 0),
    dateModified: Number(row.dateModified || 0),
    title: effectiveTitle,
    artist: effectiveArtist,
    thumbnailUrl: effectiveArtwork,
    localUri: row.contentUri,
    album: row.album ?? null,
    duration: Number(row.duration || 0),
    rawTitle: row.title,
    rawArtist: row.artist,
    artworkUri: row.artworkUri ?? null,
    customTitle: row.customTitle ?? null,
    customArtist: row.customArtist ?? null,
    customArtworkUri: row.customArtworkUri ?? null,
    isCorrupted: Boolean(row.isCorrupted),
    corruptionReason: row.corruptionReason ?? null,
    isHidden: Boolean(row.isHidden),
    scannedAt: Number(row.scannedAt || 0),
  };
}

/**
 * Retorna todas as faixas locais descobertas no dispositivo.
 */
export async function getLocalDeviceTracks(options?: {
  includeHidden?: boolean;
  includeCorrupted?: boolean;
}): Promise<LocalDeviceTrack[]> {
  await initDatabase();
  const db = await getDatabase();
  const rows = await db.getAllAsync<RawLocalDeviceTrackRow>(
    `SELECT id, mediaStoreId, contentUri, fileName, folderName, relativePath, mimeType,
            fileSize, dateModified, title, artist, album, duration, artworkUri,
            customTitle, customArtist, customArtworkUri, isCorrupted, corruptionReason,
            isHidden, scannedAt
     FROM local_device_tracks
     ORDER BY dateModified DESC, scannedAt DESC;`
  );
  const includeHidden = options?.includeHidden ?? false;
  const includeCorrupted = options?.includeCorrupted ?? true;
  return rows
    .map(mapRawLocalTrack)
    .filter((t) => (includeHidden || !t.isHidden) && (includeCorrupted || !t.isCorrupted));
}

/**
 * Busca uma faixa local do dispositivo pelo ID (`local_<mediaStoreId>`).
 */
export async function getLocalDeviceTrackById(id: string): Promise<LocalDeviceTrack | null> {
  if (!isLocalDeviceTrackId(id)) return null;
  await initDatabase();
  const db = await getDatabase();
  const row = await db.getFirstAsync<RawLocalDeviceTrackRow>(
    `SELECT id, mediaStoreId, contentUri, fileName, folderName, relativePath, mimeType,
            fileSize, dateModified, title, artist, album, duration, artworkUri,
            customTitle, customArtist, customArtworkUri, isCorrupted, corruptionReason,
            isHidden, scannedAt
     FROM local_device_tracks
     WHERE id = ? LIMIT 1;`,
    [id]
  );
  return row ? mapRawLocalTrack(row) : null;
}

/**
 * Sincroniza o catálogo local com o resultado da varredura MediaStore.
 * Preserva overrides manuais (`customTitle`, `customArtist`, `customArtworkUri`) e `isHidden`,
 * removendo registros cujos arquivos não existem mais no dispositivo.
 */
export async function syncLocalDeviceTracks(
  scannedRows: LocalDeviceTrackUpsertInput[]
): Promise<LocalDeviceTrack[]> {
  await initDatabase();
  const db = await getDatabase();
  const existing = await getLocalDeviceTracks({ includeHidden: true, includeCorrupted: true });
  const existingById = new Map<string, LocalDeviceTrack>(existing.map((t) => [t.id, t]));
  const nextIds = new Set<string>(scannedRows.map((r) => r.id));

  const runSync = async () => {
    for (const prev of existing) {
      if (!nextIds.has(prev.id)) {
        await db.runAsync(`DELETE FROM local_device_tracks WHERE id = ?;`, [prev.id]);
      }
    }

    for (const row of scannedRows) {
      const prev = existingById.get(row.id);
      await db.runAsync(
        `INSERT OR REPLACE INTO local_device_tracks (
          id, mediaStoreId, contentUri, fileName, folderName, relativePath, mimeType,
          fileSize, dateModified, title, artist, album, duration, artworkUri,
          customTitle, customArtist, customArtworkUri, isCorrupted, corruptionReason,
          isHidden, scannedAt
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);`,
        [
          row.id,
          row.mediaStoreId,
          row.contentUri,
          row.fileName,
          row.folderName,
          row.relativePath,
          row.mimeType || '',
          row.fileSize,
          row.dateModified,
          row.title,
          row.artist,
          row.album ?? null,
          row.duration,
          row.artworkUri ?? null,
          prev?.customTitle ?? null,
          prev?.customArtist ?? null,
          prev?.customArtworkUri ?? null,
          row.isCorrupted ? 1 : 0,
          row.corruptionReason ?? null,
          prev?.isHidden ? 1 : 0,
          row.scannedAt,
        ]
      );
    }
  };

  await runSerializedTransaction(db, runSync);

  invalidateDownloadedCaches();
  return getLocalDeviceTracks({ includeHidden: false, includeCorrupted: true });
}

/**
 * Atualiza metadados manuais (Título, Artista e Capa) de uma faixa local no SQLite,
 * propagando os novos valores para `playlist_tracks` e `playback_history` sem alterar o arquivo original.
 */
export async function updateLocalTrackMetadata(
  id: string,
  updates: {
    customTitle?: string | null;
    customArtist?: string | null;
    customArtworkUri?: string | null;
  }
): Promise<LocalDeviceTrack | null> {
  await initDatabase();
  const current = await getLocalDeviceTrackById(id);
  if (!current) return null;

  const nextCustomTitle =
    updates.customTitle !== undefined
      ? (updates.customTitle?.trim() || null)
      : current.customTitle;
  const nextCustomArtist =
    updates.customArtist !== undefined
      ? (updates.customArtist?.trim() || null)
      : current.customArtist;
  const nextCustomArtworkUri =
    updates.customArtworkUri !== undefined
      ? (updates.customArtworkUri || null)
      : current.customArtworkUri;

  const db = await getDatabase();
  await db.runAsync(
    `UPDATE local_device_tracks SET customTitle = ?, customArtist = ?, customArtworkUri = ? WHERE id = ?;`,
    [nextCustomTitle, nextCustomArtist, nextCustomArtworkUri, id]
  );

  const effectiveTitle = nextCustomTitle || current.rawTitle || current.fileName || 'Música';
  const effectiveArtist = nextCustomArtist || current.rawArtist || 'Artista desconhecido';
  const effectiveThumb = nextCustomArtworkUri || current.artworkUri || '';

  await db.runAsync(
    `UPDATE playlist_tracks SET title = ?, artist = ?, thumbnailUrl = ? WHERE trackId = ?;`,
    [effectiveTitle, effectiveArtist, effectiveThumb, id]
  );
  await db.runAsync(
    `UPDATE playback_history SET title = ?, artist = ?, thumbnailUrl = ? WHERE trackId = ?;`,
    [effectiveTitle, effectiveArtist, effectiveThumb, id]
  );

  invalidateDatabaseCaches();
  return getLocalDeviceTrackById(id);
}

/**
 * Atualiza status de corrupção de uma faixa local (ex.: falha de decodificação em runtime ou revalidação).
 * Quando `refreshedMeta` é informado (ex.: arquivo recuperado na revalidação), também atualiza metadados extraídos.
 */
export async function markLocalTrackCorrupted(
  id: string,
  isCorrupted: boolean,
  reason: string | null = null,
  refreshedMeta?: {
    title?: string;
    artist?: string;
    album?: string | null;
    duration?: number;
    artworkUri?: string | null;
  }
): Promise<void> {
  await initDatabase();
  const db = await getDatabase();
  if (!isCorrupted && refreshedMeta) {
    const current = await getLocalDeviceTrackById(id);
    if (current) {
      const nextRawTitle = refreshedMeta.title || current.rawTitle;
      const nextRawArtist = refreshedMeta.artist || current.rawArtist;
      const nextAlbum = refreshedMeta.album !== undefined ? refreshedMeta.album : current.album;
      const nextDuration =
        typeof refreshedMeta.duration === 'number' && refreshedMeta.duration > 0
          ? refreshedMeta.duration
          : current.duration;
      const nextArtwork =
        refreshedMeta.artworkUri !== undefined ? refreshedMeta.artworkUri : current.artworkUri;
      await db.runAsync(
        `UPDATE local_device_tracks SET isCorrupted = 0, corruptionReason = NULL, title = ?, artist = ?, album = ?, duration = ?, artworkUri = ? WHERE id = ?;`,
        [nextRawTitle, nextRawArtist, nextAlbum, nextDuration, nextArtwork, id]
      );
      invalidateDownloadedCaches();
      return;
    }
  }
  await db.runAsync(
    `UPDATE local_device_tracks SET isCorrupted = ?, corruptionReason = ? WHERE id = ?;`,
    [isCorrupted ? 1 : 0, isCorrupted ? (reason || 'Arquivo corrompido ou incompatível') : null, id]
  );
  invalidateDownloadedCaches();
}

/**
 * Oculta ou restaura uma faixa local na biblioteca do Sonary sem tocar no arquivo físico.
 */
export async function setLocalTrackHidden(id: string, hidden: boolean): Promise<void> {
  await initDatabase();
  const db = await getDatabase();
  await db.runAsync(
    `UPDATE local_device_tracks SET isHidden = ? WHERE id = ?;`,
    [hidden ? 1 : 0, id]
  );
  invalidateDownloadedCaches();
}

/**
 * Restaura todas as faixas locais ocultadas manualmente pelo usuário.
 */
export async function restoreAllHiddenLocalTracks(): Promise<void> {
  await initDatabase();
  const db = await getDatabase();
  await db.runAsync(`UPDATE local_device_tracks SET isHidden = 0 WHERE isHidden = 1;`);
  invalidateDownloadedCaches();
}

/**
 * Remove o registro de uma faixa local do SQLite (após exclusão física confirmada no dispositivo).
 */
export async function deleteLocalDeviceTrackRecord(id: string): Promise<void> {
  await initDatabase();
  const db = await getDatabase();
  await db.runAsync(`DELETE FROM local_device_tracks WHERE id = ?;`, [id]);
  await db.runAsync(`DELETE FROM playlist_tracks WHERE trackId = ?;`, [id]);
  await db.runAsync(`DELETE FROM playback_history WHERE trackId = ?;`, [id]);
  invalidateDatabaseCaches();
}

/**
 * Retorna playlists (incluindo Músicas Curtidas) que possuem ao menos 1 faixa disponível offline
 * (baixada pelo Sonary ou arquivo local válido do dispositivo).
 */
export async function getOfflinePlaylistsSummary(
  excludedLocalFolders?: Iterable<string>
): Promise<OfflinePlaylistSummary[]> {
  await initDatabase();
  const db = await getDatabase();
  const excludedSet = new Set<string>(
    Array.from(excludedLocalFolders || []).map((f) => f.toLowerCase())
  );

  const [playlists, downloaded, localTracks, plTrackRows] = await Promise.all([
    getPlaylists(),
    getDownloadedTracks(),
    getLocalDeviceTracks({ includeHidden: false, includeCorrupted: false }),
    db.getAllAsync<{ playlistId: string; trackId: string; duration: number }>(
      `SELECT playlistId, trackId, duration FROM playlist_tracks ORDER BY playlistId ASC, position ASC;`
    ),
  ]);

  const offlineIds = new Set<string>(downloaded.map((d) => d.id));
  for (const lt of localTracks) {
    if (!excludedSet.has(lt.folderName.toLowerCase())) {
      offlineIds.add(lt.id);
    }
  }

  const statsByPlaylist = new Map<string, { count: number; duration: number }>();
  for (const row of plTrackRows) {
    if (!offlineIds.has(row.trackId)) continue;
    const prev = statsByPlaylist.get(row.playlistId) || { count: 0, duration: 0 };
    prev.count += 1;
    prev.duration += Number(row.duration || 0);
    statsByPlaylist.set(row.playlistId, prev);
  }

  const result: OfflinePlaylistSummary[] = [];
  for (const pl of playlists) {
    const stat = statsByPlaylist.get(pl.id);
    if (!stat || stat.count <= 0) continue;
    result.push({
      ...pl,
      downloadedTrackCount: stat.count,
      totalTrackCount: pl.trackCount,
      downloadedDuration: stat.duration,
    });
  }

  return result;
}
