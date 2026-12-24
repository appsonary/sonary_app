// tests/search_discovery_home.test.js
const test = require('node:test');
const assert = require('node:assert');
const React = require('react');
const TestRenderer = require('react-test-renderer');
const { dbInstance } = require('./mocks/sqliteMock');

const {
  addTrackToPlaylist,
  createPlaylist,
  exportUserDatabaseSnapshot,
  FAVORITES_PLAYLIST_ID,
  getAppSetting,
  getDiscoveryLibrarySignals,
  getPlaybackHistory,
  importUserDatabaseSnapshot,
  incrementPlaybackHistoryPlayCount,
  invalidateDatabaseCaches,
  recordPlaybackHistory,
  saveDownloadedTrack,
  setAppSetting,
} = require('../services/database');
const { validateAndNormalizeBackupJson } = require('../services/backup');
const {
  artistCandidateMatchesTarget,
  buildRecentTracks,
  computeFavoriteArtists,
  DISCOVERY_CACHE_KEY,
  DISCOVERY_CACHE_TTL_MS,
  fetchPersonalizedRecommendations,
  getAnchorRecommendationSeedKeys,
  getCachedRecommendations,
  resolveFavoriteArtistAvatars,
  selectRecommendationSeeds,
  shouldRefreshRecommendations,
  userPrefersNoiseTracks,
} = require('../services/searchDiscovery');
const {
  getMediaProvider,
  reconcileStreamMetadata,
  registerMediaProvider,
  resetMediaProvider,
} = require('../services/mediaProvider');
const { SearchDiscoveryHome } = require('../components/SearchDiscoveryHome');
const App = require('../App').default;
const { actAsync, findInputByPlaceholder, resetAllMocks } = require('./helpers/testUtils');

test.beforeEach(() => {
  dbInstance.reset();
  invalidateDatabaseCaches();
});

test('Database: playCount inicia em 1, preserva em replay imediato, incrementa via incrementPlaybackHistoryPlayCount e mantém compatibilidade de backup', async () => {
  await recordPlaybackHistory({
    id: 'vid_001',
    title: 'Track One',
    artist: 'Artist One',
    duration: 200,
    thumbnailUrl: 'https://cdn.example.com/covers/vid_001.jpg',
  });

  let history = await getPlaybackHistory(10);
  assert.strictEqual(history.length, 1);
  assert.strictEqual(history[0].playCount, 1);

  // Replay imediato (pulo rápido) atualiza playedAt mas não incrementa playCount
  await recordPlaybackHistory({
    id: 'vid_001',
    title: 'Track One',
    artist: 'Artist One',
    duration: 200,
    thumbnailUrl: 'https://cdn.example.com/covers/vid_001.jpg',
  });
  history = await getPlaybackHistory(10);
  assert.strictEqual(history[0].playCount, 1);

  // Reprodução real (>= 30s) incrementa playCount
  await incrementPlaybackHistoryPlayCount('vid_001');
  await incrementPlaybackHistoryPlayCount('vid_001');
  history = await getPlaybackHistory(10);
  assert.strictEqual(history[0].playCount, 3);

  // Export inclui playCount
  const snap = await exportUserDatabaseSnapshot();
  assert.strictEqual(snap.playbackHistory[0].playCount, 3);

  // Backup v1 legado sem playCount continua válido e restaura com playCount = 1
  const legacyJson = JSON.stringify({
    app: 'sonary-pro',
    schemaVersion: 1,
    appVersion: '1.0.17',
    exportedAt: Date.now(),
    data: {
      playlists: [],
      playbackHistory: [
        {
          trackId: 'vid_legacy',
          title: 'Legacy Song',
          artist: 'Legacy Artist',
          duration: 180,
          thumbnailUrl: 'https://cdn.example.com/covers/vid_legacy.jpg',
          playedAt: Date.now() - 5000,
        },
      ],
      searchHistory: [],
      offlineTrackRefs: [],
    },
  });
  const validated = validateAndNormalizeBackupJson(legacyJson);
  await importUserDatabaseSnapshot(
    {
      playlists: [],
      playbackHistory: validated.data.playbackHistory,
      searchHistory: [],
      offlineTrackRefs: [],
    },
    'merge'
  );

  history = await getPlaybackHistory(10);
  const legacyRow = history.find((h) => h.trackId === 'vid_legacy');
  const existingRow = history.find((h) => h.trackId === 'vid_001');
  assert.ok(legacyRow);
  assert.strictEqual(legacyRow.playCount, 1);
  assert.strictEqual(existingRow.playCount, 3);

  // Merge adota MAX(local, backup) quando o backup possui playCount maior
  await importUserDatabaseSnapshot(
    {
      playlists: [],
      playbackHistory: [
        {
          trackId: 'vid_001',
          title: 'Track One',
          artist: 'Artist One',
          duration: 200,
          thumbnailUrl: 'https://cdn.example.com/covers/vid_001.jpg',
          playedAt: Date.now() - 10_000,
          playCount: 9,
        },
      ],
      searchHistory: [],
      offlineTrackRefs: [],
    },
    'merge'
  );
  history = await getPlaybackHistory(10);
  assert.strictEqual(history.find((h) => h.trackId === 'vid_001').playCount, 9);

  // Replace limpa cache persistente de descoberta para não vazar recomendações do perfil anterior
  await setAppSetting(DISCOVERY_CACHE_KEY, JSON.stringify({ tracks: [], seedKeys: [], updatedAt: Date.now() }));
  await importUserDatabaseSnapshot(
    {
      playlists: [],
      playbackHistory: [
        {
          trackId: 'vid_replaced',
          title: 'Replaced Track',
          artist: 'New Artist',
          duration: 190,
          thumbnailUrl: 'https://cdn.example.com/covers/vid_replaced.jpg',
          playedAt: Date.now(),
          playCount: 4,
        },
      ],
      searchHistory: [],
      offlineTrackRefs: [],
    },
    'replace'
  );
  history = await getPlaybackHistory(10);
  assert.strictEqual(history.length, 1);
  assert.strictEqual(history[0].trackId, 'vid_replaced');
  assert.strictEqual(history[0].playCount, 4);
  assert.strictEqual(await getAppSetting(DISCOVERY_CACHE_KEY), null);
});

test('SearchDiscovery: buildRecentTracks limita a 5, inclui locais válidos e exclui locais corrompidos/ocultos', () => {
  const history = [
    { id: 'h1', trackId: 'local_ok', title: 'Old Local', artist: 'Old', duration: 150, thumbnailUrl: '', playedAt: 7000, playCount: 1 },
    { id: 'h2', trackId: 'local_bad', title: 'Bad File', artist: 'Bad', duration: 150, thumbnailUrl: '', playedAt: 6000, playCount: 1 },
    { id: 'h3', trackId: 'trk_1', title: 'Song 1', artist: 'A1', duration: 200, thumbnailUrl: 'https://ex/1.jpg', playedAt: 5000, playCount: 2 },
    { id: 'h4', trackId: 'trk_2', title: 'Song 2', artist: 'A2', duration: 210, thumbnailUrl: 'https://ex/2.jpg', playedAt: 4000, playCount: 1 },
    { id: 'h5', trackId: 'trk_3', title: 'Song 3', artist: 'A3', duration: 220, thumbnailUrl: 'https://ex/3.jpg', playedAt: 3000, playCount: 1 },
    { id: 'h6', trackId: 'trk_4', title: 'Song 4', artist: 'A4', duration: 230, thumbnailUrl: 'https://ex/4.jpg', playedAt: 2000, playCount: 1 },
    { id: 'h7', trackId: 'trk_5', title: 'Song 5', artist: 'A5', duration: 240, thumbnailUrl: 'https://ex/5.jpg', playedAt: 1000, playCount: 1 },
  ];

  const localDeviceTracks = [
    {
      id: 'local_ok',
      title: 'Edited Local Title',
      artist: 'Edited Artist',
      duration: 155,
      thumbnailUrl: 'file:///local/cover.jpg',
      isCorrupted: false,
      isHidden: false,
    },
    {
      id: 'local_bad',
      title: 'Bad File',
      artist: 'Bad',
      duration: 150,
      thumbnailUrl: '',
      isCorrupted: true,
      isHidden: false,
    },
  ];

  const recent = buildRecentTracks(history, localDeviceTracks);
  assert.strictEqual(recent.length, 5);
  assert.strictEqual(recent[0].id, 'local_ok');
  assert.strictEqual(recent[0].title, 'Edited Local Title');
  assert.strictEqual(recent[0].isLocalDevice, true);
  assert.strictEqual(recent.some((t) => t.id === 'local_bad'), false);
  assert.strictEqual(recent.some((t) => t.id === 'trk_5'), false);

  // Mesmo quando TODAS as faixas locais foram ocultadas ou o índice local está vazio, locais não vazam
  const hiddenOnlyLocals = [
    { id: 'local_ok', title: 'Hidden Local', artist: 'Secret Artist', duration: 155, thumbnailUrl: '', isCorrupted: false, isHidden: true },
  ];
  assert.strictEqual(
    buildRecentTracks([history[0]], hiddenOnlyLocals).length,
    0
  );
  assert.strictEqual(
    buildRecentTracks([history[0]], []).length,
    0
  );
  assert.strictEqual(
    computeFavoriteArtists([history[0]], [], {}, Date.now(), 8, hiddenOnlyLocals).length,
    0
  );
  assert.strictEqual(
    selectRecommendationSeeds([history[0]], [], Date.now(), 3, hiddenOnlyLocals).length,
    0
  );
});

test('SearchDiscovery: computeFavoriteArtists pontua por playCount + Curtidas, limita a 8, aceita local_* válido e ignora Artista desconhecido', () => {
  const prevProvider = getMediaProvider();
  registerMediaProvider({
    ...prevProvider,
    normalizeArtistLabel: (raw) => String(raw || '').replace(/Official$/i, '').trim(),
  });
  try {
  const now = 1_700_000_000_000;
  const history = [
    { id: '1', trackId: 'local_1', title: 'Lady of Bones', artist: 'Silence Tell Stories', duration: 300, thumbnailUrl: 'file:///a.jpg', playedAt: now - 1000, playCount: 5 },
    { id: '2', trackId: 'local_2', title: 'AUDIO-2026', artist: 'Artista desconhecido', duration: 10, thumbnailUrl: '', playedAt: now - 500, playCount: 20 },
    { id: '3', trackId: 'trk_a', title: 'HEEL', artist: 'LeonThomasOfficial', duration: 236, thumbnailUrl: 'https://ex/lt.jpg', playedAt: now - 2000, playCount: 2 },
    { id: '4', trackId: 'trk_b', title: 'Mutt', artist: 'LeonThomas', duration: 210, thumbnailUrl: 'https://ex/lt2.jpg', playedAt: now - 3000, playCount: 1 },
    ...Array.from({ length: 8 }, (_, idx) => ({
      id: `extra_${idx}`,
      trackId: `trk_extra_${idx}`,
      title: `Track ${idx}`,
      artist: `Extra Artist ${idx}`,
      duration: 200,
      thumbnailUrl: `https://ex/e${idx}.jpg`,
      playedAt: now - 4000 - idx * 100,
      playCount: 1,
    })),
  ];
  const favorites = [
    {
      playlistId: FAVORITES_PLAYLIST_ID,
      id: 'trk_a',
      trackId: 'trk_a',
      title: 'HEEL',
      artist: 'LeonThomasOfficial',
      duration: 236,
      thumbnailUrl: 'https://ex/lt.jpg',
      position: 0,
      addedAt: now - 1000,
      isDownloaded: false,
    },
  ];

  const artists = computeFavoriteArtists(history, favorites, {}, now);
  assert.strictEqual(artists.length, 8);
  assert.strictEqual(artists.some((a) => a.name.toLowerCase().includes('desconhecido')), false);
  assert.strictEqual(artists[0].name, 'Silence Tell Stories');
  assert.strictEqual(artists[1].name, 'LeonThomas');
  } finally {
    registerMediaProvider(prevProvider);
  }
});

test('SearchDiscovery: fetchPersonalizedRecommendations usa getArtistRadio para local_* e getTrackRadio primário com fallback getRelatedTracks, deduplica/exclui recentes, respeita force/TTL/fallback e resolve avatares sem alucinação', async () => {
  const prevProvider = getMediaProvider();
  const relatedCalls = [];
  const trackRadioCalls = [];
  const artistRadioCalls = [];
  let shouldFailNetwork = false;
  let returnEmptyRadio = false;

  const makeTrack = (id, title, artist) => ({
    id,
    title,
    artist,
    duration: 210,
    formattedDuration: '3:30',
    thumbnailUrl: `https://cdn.example.com/covers/${id}.jpg`,
  });

  registerMediaProvider({
    ...prevProvider,
    async getRelatedTracks(mediaId) {
      relatedCalls.push(mediaId);
      if (shouldFailNetwork) throw new Error('Offline');
      return Array.from({ length: 6 }, (_, i) =>
        makeTrack(`rel_${mediaId}_${i}`, `Related Fallback ${i}`, `Fallback Artist ${i}`)
      );
    },
    async getTrackRadio(mediaId) {
      trackRadioCalls.push(mediaId);
      if (shouldFailNetwork) throw new Error('Offline');
      if (returnEmptyRadio) return { seedId: mediaId, title: 'Rádio', tracks: [] };
      return {
        seedId: mediaId,
        title: 'Rádio da Música',
        tracks: [
          makeTrack('recent_excluded', 'Already Recent', 'Recent Artist'),
          makeTrack('shared_dup', 'Shared Song', 'Shared Artist'),
          ...Array.from({ length: 8 }, (_, i) =>
            makeTrack(`tradio_${mediaId}_${i}`, `Track Radio ${i}`, `Radio Artist ${i}`)
          ),
        ],
      };
    },
    async getArtistRadio(artistName) {
      artistRadioCalls.push(artistName);
      if (shouldFailNetwork) throw new Error('Offline');
      return {
        seedId: artistName,
        title: `Rádio de ${artistName}`,
        tracks: [
          makeTrack('shared_dup', 'Shared Song', 'Shared Artist'),
          ...Array.from({ length: 8 }, (_, i) =>
            makeTrack(`radio_${i}`, `Radio Song ${i}`, artistName)
          ),
        ],
      };
    },
    async searchArtists(query) {
      if (query === 'Silence Tell Stories') {
        return [
          { id: 'UC_unrelated', name: 'Random Stories Channel', thumbnailUrl: 'https://cdn.example.com/avatars/wrong.jpg' },
          { id: 'UC_tribute', name: 'Silence Tell Stories Tribute', thumbnailUrl: 'https://cdn.example.com/avatars/tribute.jpg' },
        ];
      }
      return [
        {
          id: `UC_${query}`,
          name: query,
          thumbnailUrl: `https://cdn.example.com/avatars/${encodeURIComponent(query)}.jpg`,
        },
      ];
    },
  });

  try {
    const now = 1_700_000_000_000;
    const history = [
      { id: '1', trackId: 'local_fav', title: 'Lady of Bones', artist: 'Silence Tell Stories', duration: 300, thumbnailUrl: '', playedAt: now, playCount: 8 },
      { id: '2', trackId: 'trk_seed1', title: 'HEEL', artist: 'Leon Thomas', duration: 236, thumbnailUrl: '', playedAt: now - 1000, playCount: 4 },
    ];

    const seeds = selectRecommendationSeeds(history, [], now, 3, undefined, { random: () => 0 });
    assert.strictEqual(seeds.length, 2);
    assert.strictEqual(seeds[0].isLocalDevice, true);

    const first = await fetchPersonalizedRecommendations(
      seeds,
      new Set(['trk_seed1', 'local_fav', 'recent_excluded']),
      { nowMs: now, random: () => 0.1 }
    );
    assert.strictEqual(first.fromCache, false);
    assert.strictEqual(first.tracks.length, 10);
    assert.strictEqual(first.tracks.some((t) => t.id === 'recent_excluded'), false);
    assert.strictEqual(
      first.tracks.filter((t) => t.id === 'shared_dup').length,
      1,
      'Faixa repetida entre sementes deve ser deduplicada'
    );
    assert.strictEqual(first.tracks[0].id, 'shared_dup', 'Co-ocorrência entre 2 sementes deve subir para o topo');
    assert.deepStrictEqual(trackRadioCalls, ['trk_seed1']);
    assert.deepStrictEqual(relatedCalls, []);
    assert.deepStrictEqual(artistRadioCalls, ['Silence Tell Stories']);

    // Segunda chamada dentro do TTL usa cache SQLite sem bater na rede
    const second = await fetchPersonalizedRecommendations(seeds, new Set(['trk_seed1']), {
      nowMs: now + 60_000,
    });
    assert.strictEqual(second.fromCache, true);
    assert.strictEqual(trackRadioCalls.length, 1);
    assert.strictEqual(artistRadioCalls.length, 1);

    // Regra de mudança de âncoras: 1 de 3 não invalida, >= 2 de 3 invalida
    const threeSeedCache = {
      tracks: first.tracks,
      seedKeys: ['s1', 's2', 's3'],
      updatedAt: now,
    };
    assert.strictEqual(shouldRefreshRecommendations(threeSeedCache, ['s1', 's2', 's4'], now + 1000), false);
    assert.strictEqual(shouldRefreshRecommendations(threeSeedCache, ['s1', 's4', 's5'], now + 1000), true);

    // force: true ignora TTL e aciona fallback getRelatedTracks quando getTrackRadio vem vazio
    returnEmptyRadio = true;
    const forced = await fetchPersonalizedRecommendations(seeds, new Set(['trk_seed1', 'local_fav']), {
      force: true,
      nowMs: now + 120_000,
      random: () => 0.1,
    });
    assert.strictEqual(forced.fromCache, false);
    assert.strictEqual(trackRadioCalls.length, 2);
    assert.deepStrictEqual(relatedCalls, ['trk_seed1']);
    assert.ok(forced.tracks.some((t) => t.id.startsWith('rel_trk_seed1_')));
    returnEmptyRadio = false;

    // Após TTL expirado em modo offline: preserva cache anterior silenciosamente sem erro
    const cached = await getCachedRecommendations();
    assert.strictEqual(shouldRefreshRecommendations(cached, seeds.map((s) => s.key), now + DISCOVERY_CACHE_TTL_MS + 120_001), true);
    shouldFailNetwork = true;
    const offlineFallback = await fetchPersonalizedRecommendations(seeds, new Set(), {
      nowMs: now + DISCOVERY_CACHE_TTL_MS + 120_001,
    });
    assert.strictEqual(offlineFallback.tracks.length, 10);

    // Resolução de avatares: aceita match legítimo e rejeita artista não relacionado / tributo
    assert.strictEqual(artistCandidateMatchesTarget('Random Stories Channel', 'Silence Tell Stories'), false);
    assert.strictEqual(artistCandidateMatchesTarget('Silence Tell Stories Tribute', 'Silence Tell Stories'), false);
    assert.strictEqual(artistCandidateMatchesTarget('Leon Thomas Official', 'Leon Thomas'), true);

    const enriched = await resolveFavoriteArtistAvatars(
      [
        { key: 'leon thomas', name: 'Leon Thomas', avatarUrl: '', score: 5 },
        { key: 'silence tell stories', name: 'Silence Tell Stories', avatarUrl: 'file:///local/fallback.jpg', score: 8 },
      ],
      { nowMs: now }
    );
    assert.ok(enriched[0].avatarUrl.includes('cdn.example.com/avatars'));
    assert.strictEqual(enriched[0].channelId, 'UC_Leon Thomas');
    assert.strictEqual(enriched[1].avatarUrl, 'file:///local/fallback.jpg');
    assert.strictEqual(enriched[1].channelId, undefined);
  } finally {
    registerMediaProvider(prevProvider);
  }
});

test('SearchDiscoveryHome UI: oculta seções vazias no cold start e renderiza todas na ordem exata quando há histórico', async () => {
  const baseProps = {
    playlists: [
      {
        id: FAVORITES_PLAYLIST_ID,
        name: 'Músicas Curtidas',
        description: null,
        thumbnailUrl: null,
        hasCustomCover: false,
        coverThumbnails: [],
        isSystem: true,
        trackCount: 3,
        totalDuration: 600,
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: 'pl_1',
        name: 'Treino',
        description: null,
        thumbnailUrl: null,
        hasCustomCover: false,
        coverThumbnails: [],
        isSystem: false,
        trackCount: 5,
        totalDuration: 900,
        createdAt: 1,
        updatedAt: 1,
      },
    ],
    recentTracks: [],
    favoriteArtists: [],
    recommendedTracks: [],
    isPlaying: false,
    downloadedIds: new Set(),
    downloadingId: null,
    queuedDownloadIds: new Set(),
    downloadProgress: 0,
    onSelectGenre: () => {},
    onSelectPlaylist: () => {},
    onPlayRecentTrack: () => {},
    onSelectFavoriteArtist: () => {},
    onPlayRecommendedTrack: () => {},
    onRefreshRecommendations: () => {},
    onAddToPlaylist: () => {},
    onDownloadTrack: () => {},
    onPlayNext: () => {},
    onAddToQueue: () => {},
  };

  // 1. Cold start: apenas Chips + Suas Playlists (em carrossel horizontal)
  let renderer;
  await TestRenderer.act(async () => {
    renderer = TestRenderer.create(React.createElement(SearchDiscoveryHome, baseProps));
  });

  assert.ok(renderer.root.findByProps({ testID: 'genre-chips-carousel' }));
  const plCarousel = renderer.root.findByProps({ testID: 'search-playlists-carousel' });
  assert.strictEqual(plCarousel.props.horizontal, true);
  assert.strictEqual(renderer.root.findAllByProps({ testID: 'search-recent-tracks' }).length, 0);
  assert.strictEqual(renderer.root.findAllByProps({ testID: 'search-favorite-artists' }).length, 0);
  assert.strictEqual(renderer.root.findAllByProps({ testID: 'search-recommendations' }).length, 0);

  // 2. Com histórico, artistas e recomendações: verifica ordem exata e interações
  let refreshed = false;
  let openedArtist = null;

  await TestRenderer.act(async () => {
    renderer.update(
      React.createElement(SearchDiscoveryHome, {
        ...baseProps,
        recentTracks: Array.from({ length: 6 }, (_, i) => ({
          id: `rec_${i}`,
          title: `Recent ${i}`,
          artist: `Artist ${i}`,
          duration: 180,
          formattedDuration: '3:00',
          thumbnailUrl: `https://cdn.example.com/covers/rec_${i}.jpg`,
          isLocalDevice: false,
          playedAt: 1000 - i,
          playCount: 1,
        })),
        favoriteArtists: [
          { key: 'leon thomas', name: 'Leon Thomas', avatarUrl: 'https://ex/lt.jpg', score: 12 },
          ...Array.from({ length: 9 }, (_, i) => ({
            key: `fav_artist_${i}`,
            name: `Fav Artist ${i}`,
            avatarUrl: `https://ex/fa_${i}.jpg`,
            score: 10 - i,
          })),
        ],
        recommendedTracks: Array.from({ length: 12 }, (_, i) => ({
          id: `reco_${i}`,
          title: `Recommended ${i}`,
          artist: `Rec Artist ${i}`,
          duration: 200,
          formattedDuration: '3:20',
          thumbnailUrl: `https://cdn.example.com/covers/reco_${i}.jpg`,
        })),
        onRefreshRecommendations: () => {
          refreshed = true;
        },
        onSelectFavoriteArtist: (artist) => {
          openedArtist = artist.name;
        },
      })
    );
  });

  const expectedOrder = [
    'genre-chips-carousel',
    'search-playlists-catalog',
    'search-recent-tracks',
    'search-favorite-artists',
    'search-recommendations',
  ];
  const orderedMatches = renderer.root
    .findAll((n) => typeof n.type === 'string' && expectedOrder.includes(n.props?.testID))
    .map((n) => n.props.testID);
  assert.deepStrictEqual(orderedMatches, expectedOrder);

  // Limites estritos: 5 recentes, 8 artistas e 10 recomendações
  const recentSection = renderer.root.findByProps({ testID: 'search-recent-tracks' });
  const artistsSection = renderer.root.findByProps({ testID: 'search-favorite-artists' });
  const recoSection = renderer.root.findByProps({ testID: 'search-recommendations' });
  assert.strictEqual(
    recentSection.findAll(
      (n) =>
        n.type === 'TouchableOpacity' &&
        String(n.props?.accessibilityLabel || '').startsWith('Tocar ')
    ).length,
    5
  );
  assert.strictEqual(
    artistsSection.findAll(
      (n) =>
        n.type === 'TouchableOpacity' &&
        String(n.props?.accessibilityLabel || '').startsWith('Abrir perfil do artista ')
    ).length,
    8
  );
  assert.strictEqual(
    recoSection.findAll(
      (n) =>
        n.type === 'TouchableOpacity' &&
        String(n.props?.accessibilityLabel || '').startsWith('Tocar ')
    ).length,
    10
  );

  // Interações: botão Atualizar recomendações e toque no artista
  await TestRenderer.act(async () => {
    renderer.root.findByProps({ testID: 'refresh-recommendations-button' }).props.onPress();
    renderer.root.findByProps({ accessibilityLabel: 'Abrir perfil do artista Leon Thomas' }).props.onPress();
  });
  assert.strictEqual(refreshed, true);
  assert.strictEqual(openedArtist, 'Leon Thomas');

  await TestRenderer.act(async () => {
    renderer.unmount();
  });
});

test('App integration: hidrata descoberta, não trava botão Atualizar em concorrência com troca de faixa e oculta/restaura no foco da busca', async () => {
  resetAllMocks();
  const prevProvider = getMediaProvider();
  let resolveDeferredRelated = null;
  let refreshCallCount = 0;

  registerMediaProvider({
    ...prevProvider,
    async getRelatedTracks(mediaId) {
      refreshCallCount += 1;
      if (refreshCallCount === 2) {
        await new Promise((resolve) => {
          resolveDeferredRelated = resolve;
        });
      }
      return Array.from({ length: 6 }, (_, i) => ({
        id: `app_rel_${refreshCallCount}_${i}`,
        title: `Reco ${refreshCallCount}-${i}`,
        artist: `Reco Artist ${i}`,
        duration: 205,
        formattedDuration: '3:25',
        thumbnailUrl: `https://cdn.example.com/covers/app_rel_${refreshCallCount}_${i}.jpg`,
      }));
    },
    async searchArtists(query) {
      return [
        { id: `UC_${query}`, name: query, thumbnailUrl: `https://cdn.example.com/avatars/${encodeURIComponent(query)}.jpg` },
      ];
    },
    async getAudioStream(mediaId) {
      return {
        streamUrl: `https://audio.example/${mediaId}.m4a`,
        title: `Stream ${mediaId}`,
        artist: 'Stream Artist',
        duration: 205,
        thumbnailUrl: `https://cdn.example.com/covers/${mediaId}.jpg`,
        mimeType: 'audio/mp4',
      };
    },
  });

  let tree;
  try {
    await recordPlaybackHistory({
      id: 'seed_app_1',
      title: 'First Seed Song',
      artist: 'Seed Artist',
      duration: 210,
      thumbnailUrl: 'https://cdn.example.com/covers/seed_app_1.jpg',
    });

    await actAsync(async () => {
      tree = TestRenderer.create(React.createElement(App));
    });
    await actAsync(async () => {});

    // Boot hidrata Ouvidas recentemente, Artistas favoritos e Para você
    assert.ok(tree.root.findByProps({ testID: 'search-recent-tracks' }));
    assert.ok(tree.root.findByProps({ testID: 'search-favorite-artists' }));
    assert.ok(tree.root.findByProps({ testID: 'search-recommendations' }));

    // Inicia refresh manual (fica pendente na rede) e dispara reprodução concorrente (skipNetwork: true)
    const refreshBtn = tree.root.findByProps({ testID: 'refresh-recommendations-button' });
    await actAsync(async () => {
      refreshBtn.props.onPress();
    });

    const playFirstReco = tree.root
      .findByProps({ testID: 'search-recommendations' })
      .findAll(
        (n) =>
          n.type === 'TouchableOpacity' &&
          String(n.props?.accessibilityLabel || '').startsWith('Tocar ')
      )[0];
    await actAsync(async () => {
      playFirstReco.props.onPress();
    });

    // Resolve o refresh pendente e confirma que o botão NÃO ficou travado em disabled
    assert.ok(resolveDeferredRelated, 'Refresh manual deve ter disparado fetch pendente');
    await actAsync(async () => {
      resolveDeferredRelated();
    });
    await actAsync(async () => {});

    const refreshBtnAfter = tree.root.findByProps({ testID: 'refresh-recommendations-button' });
    assert.strictEqual(refreshBtnAfter.props.disabled, false);

    // Foco na busca oculta SearchDiscoveryHome e desfoco restaura
    const searchInput = findInputByPlaceholder(tree.root, 'Buscar faixas, artistas ou álbuns...');
    assert.ok(searchInput, 'Campo de busca deve existir na tela inicial');
    await actAsync(async () => {
      searchInput.props.onFocus();
    });
    assert.strictEqual(tree.root.findAllByProps({ testID: 'search-discovery-home' }).length, 0);

    await actAsync(async () => {
      searchInput.props.onBlur();
    });
    assert.strictEqual(
      tree.root.findAll((n) => n.type === 'View' && n.props?.testID === 'search-discovery-home').length,
      1
    );
  } finally {
    if (tree) {
      await actAsync(async () => {
        tree.unmount();
      });
    }
    registerMediaProvider(prevProvider);
  }
});

test('MediaProvider Core Fallbacks: reconcileStreamMetadata heals generic artist without provider hook and artistCandidateMatchesTarget discards synthetic labels', () => {
  const prevProvider = getMediaProvider();
  registerMediaProvider({
    ...prevProvider,
    reconcileStreamMetadata: undefined,
    normalizeArtistLabel: (raw) => (String(raw || '').trim() === 'Synthetic Label' ? '' : String(raw || '').trim()),
  });

  try {
    // 1. Generic track artist heals from valid stream artist
    const healed = reconcileStreamMetadata(
      { title: 'Get Lucky', artist: 'Artista Desconhecido' },
      { title: 'Get Lucky', artist: 'Daft Punk' }
    );
    assert.strictEqual(healed.artist, 'Daft Punk');
    assert.strictEqual(healed.artistChanged, true);
    assert.strictEqual(healed.titleChanged, false);

    // 2. Valid track artist is preserved over stream artist
    const preserved = reconcileStreamMetadata(
      { title: 'Instant Crush', artist: 'Daft Punk' },
      { title: 'Instant Crush (Live)', artist: 'Other Uploader' }
    );
    assert.strictEqual(preserved.artist, 'Daft Punk');
    assert.strictEqual(preserved.artistChanged, false);

    // 3. Empty track + empty stream resolves to placeholder with artistChanged=false
    const placeholder = reconcileStreamMetadata(
      { title: '', artist: '' },
      { title: '', artist: '' }
    );
    assert.strictEqual(placeholder.artist, 'Artista Desconhecido');
    assert.strictEqual(placeholder.artistChanged, false);
    assert.strictEqual(placeholder.title, 'Faixa Desconhecida');

    // 4. artistCandidateMatchesTarget does not fall back to raw label when provider strips synthetic label to empty
    assert.strictEqual(artistCandidateMatchesTarget('Synthetic Label', 'Synthetic Label'), false);
  } finally {
    registerMediaProvider(prevProvider);
  }
});

test('SearchDiscovery: decaimento temporal supera playCount antigo, desconta skips e incorpora playlists/downloads via getDiscoveryLibrarySignals', async () => {
  const now = 1_750_000_000_000;
  const DAY = 24 * 60 * 60 * 1000;

  const pl1 = await createPlaylist('Indie & Dream Pop');
  const pl2 = await createPlaylist('Favoritas da Semana');
  await addTrackToPlaylist(pl1.id, {
    id: 'trk_pl_curated',
    title: 'Perspective',
    artist: 'Cafuné',
    duration: 210,
    thumbnailUrl: 'https://cdn.example.com/cafune.jpg',
  });
  await addTrackToPlaylist(pl2.id, {
    id: 'trk_pl_curated',
    title: 'Perspective',
    artist: 'Cafuné',
    duration: 210,
    thumbnailUrl: 'https://cdn.example.com/cafune.jpg',
  });
  await saveDownloadedTrack(
    {
      id: 'trk_pl_curated',
      title: 'Perspective',
      artist: 'Cafuné',
      duration: 210,
      thumbnailUrl: 'https://cdn.example.com/cafune.jpg',
    },
    'file:///offline/cafune.m4a'
  );

  const signals = await getDiscoveryLibrarySignals();
  assert.strictEqual(signals.playlistTracks.length, 1);
  assert.strictEqual(signals.playlistTracks[0].trackId, 'trk_pl_curated');
  assert.strictEqual(signals.playlistTracks[0].playlistCount, 2);
  assert.strictEqual(signals.downloadedTrackIds.has('trk_pl_curated'), true);

  const history = [
    // Antiga com muitos plays (90 dias atrás)
    { id: 'h1', trackId: 'trk_old_binge', title: 'Save The World', artist: 'Swedish House Mafia', duration: 214, thumbnailUrl: '', playedAt: now - 90 * DAY, playCount: 15 },
    // Recente curtida com poucos plays
    { id: 'h2', trackId: 'trk_recent_fav', title: 'Tek It', artist: 'Cafuné Alt', duration: 192, thumbnailUrl: '', playedAt: now - 2 * DAY, playCount: 3 },
    // Pulo rápido hoje (playCount = 1, sem curtida nem playlist)
    { id: 'h3', trackId: 'trk_skip', title: 'Random Skip', artist: 'Skip Artist', duration: 180, thumbnailUrl: '', playedAt: now, playCount: 1 },
    // Audição real (playCount = 2)
    { id: 'h4', trackId: 'trk_real', title: 'Real Listen', artist: 'Real Artist', duration: 205, thumbnailUrl: '', playedAt: now - 3 * DAY, playCount: 2 },
    // Ruído / mix longo não deve virar semente quando há opções limpas
    { id: 'h5', trackId: 'trk_noise_seed', title: 'Some Song (Cover)', artist: 'Cover Guy', duration: 200, thumbnailUrl: '', playedAt: now, playCount: 20 },
    { id: 'h6', trackId: 'trk_long_mix', title: '1 Hour Lo-Fi Mix', artist: 'Mix Channel', duration: 3600, thumbnailUrl: '', playedAt: now, playCount: 20 },
  ];

  const favorites = [
    {
      playlistId: FAVORITES_PLAYLIST_ID,
      id: 'trk_recent_fav',
      trackId: 'trk_recent_fav',
      title: 'Tek It',
      artist: 'Cafuné Alt',
      duration: 192,
      thumbnailUrl: '',
      position: 0,
      addedAt: now - 1 * DAY,
      isDownloaded: false,
    },
  ];

  const anchors = getAnchorRecommendationSeedKeys(history, favorites, now, 3, undefined, {
    playlistTracks: signals.playlistTracks,
    downloadedTrackIds: signals.downloadedTrackIds,
  });

  // Top 3 âncoras devem priorizar curtida recente + curadoria em playlists/download + audição real,
  // superando a antiga de 90 dias, o pulo rápido e os ruídos/mixes
  assert.strictEqual(anchors[0], 'trk_recent_fav');
  assert.strictEqual(anchors[1], 'trk_pl_curated');
  assert.strictEqual(anchors[2], 'trk_real');
  assert.strictEqual(anchors.includes('trk_noise_seed'), false);
  assert.strictEqual(anchors.includes('trk_long_mix'), false);
  assert.strictEqual(anchors.includes('trk_skip'), false);
  assert.strictEqual(anchors.includes('trk_old_binge'), false);
  assert.strictEqual(userPrefersNoiseTracks(history, favorites), false);
});

test('SearchDiscovery: re-ranking filtra covers/duplicatas canônicas, aplica teto por artista/conhecidos e rotaciona sem repetir no force refresh', async () => {
  const prevProvider = getMediaProvider();
  const makeTrack = (id, title, artist) => ({
    id,
    title,
    artist,
    duration: 200,
    formattedDuration: '3:20',
    thumbnailUrl: `https://cdn.example.com/${id}.jpg`,
  });

  registerMediaProvider({
    ...prevProvider,
    async getTrackRadio(mediaId) {
      if (mediaId === 'seed_a') {
        return {
          seedId: mediaId,
          title: 'Radio A',
          tracks: [
            makeTrack('noise_cover', 'Like I Want You (Cover)', 'Joseph Solomon'),
            makeTrack('noise_slowed', 'Track Slowed + Reverb', 'Edit Channel'),
            makeTrack('dup_vid', 'Starlight (Official Video)', 'Indie Band'),
            makeTrack('known_1', 'Known Hit 1', 'Known Artist 1'),
            makeTrack('known_2', 'Known Hit 2', 'Known Artist 2'),
            makeTrack('known_3', 'Known Hit 3', 'Known Artist 3'),
            makeTrack('known_4', 'Known Hit 4', 'Known Artist 4'),
            makeTrack('known_5', 'Known Hit 5', 'Known Artist 5'),
            makeTrack('same_art_1', 'Song One', 'Repeat Artist'),
            makeTrack('same_art_2', 'Song Two', 'Repeat Artist'),
            ...Array.from({ length: 12 }, (_, i) =>
              makeTrack(`fresh_a_${i}`, `Fresh A ${i}`, `New Artist A${i}`)
            ),
          ],
        };
      }
      return {
        seedId: mediaId,
        title: 'Radio B',
        tracks: [
          // Versão limpa da mesma música canônica de dup_vid (co-ocorrência + prefere versão sem Official Video e herda duração)
          { id: 'dup_clean', title: 'Starlight', artist: 'Indie Band', duration: 0, formattedDuration: '', thumbnailUrl: 'https://cdn.example.com/dup_clean.jpg' },
          // Faixa vinda do MPTRt_ sem duração não deve virar "0:00"
          { id: 'fresh_b_nodur', title: 'Fresh No Duration', artist: 'New Artist NoDur', duration: 0, formattedDuration: '', thumbnailUrl: 'https://cdn.example.com/nodur.jpg' },
          ...Array.from({ length: 12 }, (_, i) =>
            makeTrack(`fresh_b_${i}`, `Fresh B ${i}`, `New Artist B${i}`)
          ),
        ],
      };
    },
  });

  try {
    const now = 1_750_000_000_000;
    const seeds = [
      { key: 'seed_a', trackId: 'seed_a', title: 'Seed A', artistName: 'Seed Artist A', isLocalDevice: false, score: 5 },
      { key: 'seed_b', trackId: 'seed_b', title: 'Seed B', artistName: 'Seed Artist B', isLocalDevice: false, score: 4 },
    ];
    const knownArtistKeys = new Set([
      'known artist 1',
      'known artist 2',
      'known artist 3',
      'known artist 4',
      'known artist 5',
    ]);

    const first = await fetchPersonalizedRecommendations(seeds, new Set(), {
      nowMs: now,
      knownArtistKeys,
      random: () => 0.1,
    });

    assert.strictEqual(first.tracks.length, 10);
    // Covers e slowed filtrados
    assert.strictEqual(first.tracks.some((t) => t.id === 'noise_cover' || t.id === 'noise_slowed'), false);
    // Co-ocorrência sobe ao topo, escolhe versão limpa em vez de (Official Video) e herda duração real
    assert.strictEqual(first.tracks[0].id, 'dup_clean');
    assert.strictEqual(first.tracks[0].duration, 200);
    assert.strictEqual(first.tracks[0].formattedDuration, '3:20');
    assert.strictEqual(first.tracks.some((t) => t.id === 'dup_vid'), false);
    // Faixa vinda do MPTRt_ sem duração mantém formattedDuration vazio (nunca "0:00")
    const noDurTrack = first.tracks.find((t) => t.id === 'fresh_b_nodur');
    assert.ok(noDurTrack);
    assert.strictEqual(noDurTrack.formattedDuration, '');
    // Máximo 1 faixa por artista
    assert.ok(first.tracks.filter((t) => t.artist === 'Repeat Artist').length <= 1);
    // Teto de artistas conhecidos (<= 3 de 10, >= 70% descoberta)
    const knownCount = first.tracks.filter((t) => knownArtistKeys.has(t.artist.toLowerCase())).length;
    assert.ok(knownCount <= 3, `Esperado <= 3 faixas de artistas conhecidos, veio ${knownCount}`);

    // Refresh manual (force: true) evita repetir as 10 faixas anteriores via recentShownIds
    const firstIds = new Set(first.tracks.map((t) => t.id));
    const second = await fetchPersonalizedRecommendations(seeds, new Set(), {
      force: true,
      nowMs: now + 5_000,
      recentShownIds: firstIds,
      knownArtistKeys,
      random: () => 0.2,
    });

    assert.strictEqual(second.fromCache, false);
    assert.strictEqual(second.tracks.length, 10);
    const overlap = second.tracks.filter((t) => firstIds.has(t.id));
    assert.strictEqual(overlap.length, 0, 'Refresh com pool suficiente não deve repetir faixas recém-exibidas');
  } finally {
    registerMediaProvider(prevProvider);
  }
});

test('App integration: hidrata "Para você" automaticamente quando o MediaProvider fica pronto após o boot', async () => {
  resetAllMocks();
  const prevProvider = getMediaProvider();
  resetMediaProvider();

  let tree;
  try {
    await recordPlaybackHistory({
      id: 'seed_late_boot',
      title: 'Perspective',
      artist: 'Cafuné',
      duration: 210,
      thumbnailUrl: 'https://cdn.example.com/cafune.jpg',
    });

    // Monta o App ANTES de o MediaProvider estar registrado (simula WebView subindo)
    await actAsync(async () => {
      tree = TestRenderer.create(React.createElement(App));
    });
    await actAsync(async () => {});
    assert.strictEqual(tree.root.findAllByProps({ testID: 'search-recommendations' }).length, 0);

    // Agora a WebView conclui boot e registra o MediaProvider
    let radioCalled = false;
    await actAsync(async () => {
      registerMediaProvider({
        ...prevProvider,
        async getTrackRadio(mediaId) {
          radioCalled = true;
          return {
            seedId: mediaId,
            title: 'Radio',
            tracks: Array.from({ length: 6 }, (_, i) => ({
              id: `late_reco_${i}`,
              title: `Late Reco ${i}`,
              artist: `Late Artist ${i}`,
              duration: 200,
              formattedDuration: '3:20',
              thumbnailUrl: `https://cdn.example.com/late_${i}.jpg`,
            })),
          };
        },
        async searchArtists(query) {
          return [{ id: `UC_${query}`, name: query, thumbnailUrl: `https://cdn.example.com/${query}.jpg` }];
        },
      });
    });
    await actAsync(async () => {});

    assert.strictEqual(radioCalled, true, 'Deve disparar busca de recomendações assim que o MediaProvider ativa');
    assert.ok(tree.root.findByProps({ testID: 'search-recommendations' }));
  } finally {
    if (tree) {
      await actAsync(async () => {
        tree.unmount();
      });
    }
    registerMediaProvider(prevProvider);
  }
});

test('SearchDiscovery: gosto do onboarding preenche Dia 1 e cede espaço naturalmente ao histórico real', async () => {
  const now = 1_750_000_000_000;
  const onboardingTaste = {
    genres: ['MPB', 'Lo-Fi'],
    artists: [
      { key: 'djavan', name: 'Djavan', channelId: 'UC_djavan', avatarUrl: 'https://cdn.example.com/dj.jpg' },
    ],
    updatedAt: now,
  };

  // Dia 1 sem histórico: artistas e sementes vêm do onboarding
  const day1Artists = computeFavoriteArtists([], [], {}, now, 8, undefined, onboardingTaste);
  assert.strictEqual(day1Artists.length, 1);
  assert.strictEqual(day1Artists[0].name, 'Djavan');
  assert.strictEqual(day1Artists[0].avatarUrl, 'https://cdn.example.com/dj.jpg');

  const day1Seeds = selectRecommendationSeeds([], [], now, 4, undefined, { onboardingTaste });
  assert.strictEqual(day1Seeds.length, 3);
  assert.strictEqual(day1Seeds[0].seedSource, 'onboarding_artist');
  assert.strictEqual(day1Seeds[1].seedSource, 'onboarding_genre');
  assert.strictEqual(day1Seeds[2].seedSource, 'onboarding_genre');

  const day1Anchors = getAnchorRecommendationSeedKeys([], [], now, 3, undefined, { onboardingTaste });
  assert.deepStrictEqual(day1Anchors, [
    'onboarding_artist:djavan',
    'onboarding_genre:mpb',
    'onboarding_genre:lo-fi',
  ]);

  // Busca de recomendações resolve sementes de artista e gênero do onboarding
  const prevProvider = getMediaProvider();
  registerMediaProvider({
    ...prevProvider,
    async getArtistRadio(artistName) {
      return {
        seedId: 'art',
        title: artistName,
        tracks: [
          { id: 'ob_a1', title: 'Sina', artist: 'Djavan', duration: 240, formattedDuration: '4:00', thumbnailUrl: 'https://ex/1.jpg' },
          { id: 'ob_a2', title: 'Oceano', artist: 'Gilberto Gil', duration: 220, formattedDuration: '3:40', thumbnailUrl: 'https://ex/2.jpg' },
        ],
      };
    },
    async searchTracks(q) {
      return [
        { id: `ob_g_${q}`, title: `${q} Vibes`, artist: `${q} Band`, duration: 210, formattedDuration: '3:30', thumbnailUrl: 'https://ex/3.jpg' },
      ];
    },
  });
  try {
    const reco = await fetchPersonalizedRecommendations(day1Seeds, new Set(), { force: true, nowMs: now });
    assert.ok(reco.tracks.length >= 3);
  } finally {
    registerMediaProvider(prevProvider);
  }

  // Após ouvir 4 artistas reais distintos, as sementes de onboarding saem naturalmente
  const realHistory = [
    { id: 'h1', trackId: 't1', title: 'Song 1', artist: 'Real Artist 1', duration: 200, thumbnailUrl: '', playedAt: now - 1000, playCount: 4 },
    { id: 'h2', trackId: 't2', title: 'Song 2', artist: 'Real Artist 2', duration: 200, thumbnailUrl: '', playedAt: now - 2000, playCount: 3 },
    { id: 'h3', trackId: 't3', title: 'Song 3', artist: 'Real Artist 3', duration: 200, thumbnailUrl: '', playedAt: now - 3000, playCount: 3 },
    { id: 'h4', trackId: 't4', title: 'Song 4', artist: 'Real Artist 4', duration: 200, thumbnailUrl: '', playedAt: now - 4000, playCount: 2 },
  ];
  const maturedSeeds = selectRecommendationSeeds(realHistory, [], now, 4, undefined, { onboardingTaste });
  assert.strictEqual(maturedSeeds.length, 4);
  assert.strictEqual(
    maturedSeeds.some((s) => s.seedSource === 'onboarding_artist' || s.seedSource === 'onboarding_genre'),
    false,
    'com 4 sementes reais, o onboarding não deve mais ocupar slots'
  );
  const maturedArtists = computeFavoriteArtists(realHistory, [], {}, now, 8, undefined, onboardingTaste);
  assert.strictEqual(maturedArtists[0].name, 'Real Artist 1');
});
