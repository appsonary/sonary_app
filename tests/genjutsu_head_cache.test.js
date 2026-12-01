// tests/genjutsu_head_cache.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const React = require('react');
const renderer = require('react-test-renderer');
const { NativeModules } = require('react-native');
const netInfoMock = require('./mocks/netInfoMock');
const { mockPlayer, State } = require('./mocks/trackPlayerMock');
const {
  actAsync,
  findButtonByText,
  findInputByPlaceholder,
  findSearchActionButton,
  getAllText,
  resetAllMocks,
} = require('./helpers/testUtils');
const FileSystem = require('expo-file-system');
const { initDatabase } = require('../services/database');
const api = require('../services/api');
const {
  isWifiConnection,
  getConnectionType,
  startNetworkMonitor,
} = require('../services/networkStatus');
const {
  initGenjutsuProxy,
  tryBuildGenjutsuPlaybackUrl,
  updatePrewarmPriorityQueue,
  setGenjutsuAppActive,
  setGenjutsuPlaybackBuffering,
  setGenjutsuHasActiveDownloads,
  prefetchOnTouch,
  hasCachedHead,
  cacheHeadFromStream,
  recordStartMetric,
  getGenjutsuDiagnostics,
  getPrewarmerStateLabel,
  clearGenjutsuCache,
  setPrewarmIntervalForTest,
  setPrewarmBudgetForTest,
  getPrewarmQueueForTest,
  resetHeadCacheForTest,
} = require('../services/headCache');
const {
  createExtractAudioStreamUseCase,
  createInnerTubeAudioStrategy,
} = require('../media-provider/use-cases/extractAudioStream');
const { createTtlCache } = require('../media-provider/infra/ttlCache');
const withStreamHeadCacheProxy = require('../plugins/withStreamHeadCacheProxy');
const { DevMenuModal } = require('../components/DevMenuModal');
const { ArtistProfileModal } = require('../components/ArtistProfileModal');
const { PlaylistDetailModal } = require('../components/PlaylistDetailModal');
const { createPlaylist, addTrackToPlaylist } = require('../services/database');
const { setDevModeEnabledForTest, resetDevModeForTest } = require('../services/devMode');
const appModule = require('../App');
const App = appModule.default;
const { setPostPlayQueueDelayForTest } = appModule;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createMockNativeProxy(initialCachedIds = []) {
  const cachedMap = new Map();
  for (const id of initialCachedIds) {
    cachedMap.set(id, 163840);
  }
  const calls = {
    startServer: 0,
    prefetchHead: [],
    prepareTailStream: [],
    provideTailStream: [],
    failTailStream: [],
    invalidateTailCache: 0,
    removeCachedHead: [],
    clearCache: 0,
  };

  let nextEvictedIds = [];
  let nextHeadValid = true;

  const mock = {
    calls,
    cachedMap,
    setNextEvictedIds(ids) {
      nextEvictedIds = Array.isArray(ids) ? [...ids] : [];
    },
    setNextHeadValid(valid) {
      nextHeadValid = Boolean(valid);
    },
    startServer: async () => {
      calls.startServer += 1;
      return {
        port: 43210,
        token: 'session-tok-abc',
        cachedIds: Array.from(cachedMap.keys()),
      };
    },
    prefetchHead: async (videoId, streamUrl, headersJson, contentLength) => {
      calls.prefetchHead.push({ videoId, streamUrl, headersJson, contentLength });
      const evictedIds = nextEvictedIds;
      nextEvictedIds = [];
      for (const id of evictedIds) {
        cachedMap.delete(id);
      }
      cachedMap.set(videoId, 163840);
      return { cached: true, sizeBytes: 163840, evictedIds };
    },
    prepareTailStream: async (videoId) => {
      calls.prepareTailStream.push(videoId);
    },
    provideTailStream: async (videoId, streamUrl, headersJson, contentLength) => {
      calls.provideTailStream.push({ videoId, streamUrl, headersJson, contentLength });
      const headValid = nextHeadValid;
      nextHeadValid = true;
      if (!headValid) {
        cachedMap.delete(videoId);
      }
      return { headValid };
    },
    failTailStream: async (videoId, reason) => {
      calls.failTailStream.push({ videoId, reason });
    },
    invalidateTailCache: async () => {
      calls.invalidateTailCache += 1;
    },
    removeCachedHead: async (videoId) => {
      calls.removeCachedHead.push(videoId);
      cachedMap.delete(videoId);
    },
    getCacheStats: async () => {
      let totalBytes = 0;
      for (const size of cachedMap.values()) totalBytes += size;
      return {
        count: cachedMap.size,
        totalBytes,
        maxBytes: 30 * 1024 * 1024,
        port: 43210,
        isRunning: true,
      };
    },
    clearCache: async () => {
      calls.clearCache += 1;
      cachedMap.clear();
    },
  };
  return mock;
}

const originalGetAudioStream = api.getAudioStream;
const originalInvalidateStreamCache = api.invalidateStreamCache;
const originalSearchTracksPage = api.searchTracksPage;
const originalGetTrackRadio = api.getTrackRadio;
const originalGetRelatedTracks = api.getRelatedTracks;

test.beforeEach(async () => {
  delete NativeModules.SonaryStreamProxy;
  api.getAudioStream = originalGetAudioStream;
  api.invalidateStreamCache = originalInvalidateStreamCache;
  api.searchTracksPage = originalSearchTracksPage;
  api.getTrackRadio = async () => ({ seedId: '', title: '', tracks: [] });
  api.getRelatedTracks = async () => [];
  resetAllMocks();
  await initDatabase();
});

test.afterEach(() => {
  delete NativeModules.SonaryStreamProxy;
  api.getAudioStream = originalGetAudioStream;
  api.invalidateStreamCache = originalInvalidateStreamCache;
  api.searchTracksPage = originalSearchTracksPage;
  api.getTrackRadio = originalGetTrackRadio;
  api.getRelatedTracks = originalGetRelatedTracks;
  resetHeadCacheForTest();
});

test('extractAudioStream: extrai contentLength e deduplica chamadas simultâneas via inFlightPromises', async () => {
  let postPlayerCalls = 0;
  let resolvePlayer;
  const playerPromise = new Promise((res) => {
    resolvePlayer = res;
  });

  const innerTubeStrategy = createInnerTubeAudioStrategy({
    postPlayer: async (videoId) => {
      postPlayerCalls += 1;
      await playerPromise;
      return {
        playabilityStatus: { status: 'OK' },
        videoDetails: {
          title: 'Bohemian Rhapsody',
          author: 'Queen - Topic',
          lengthSeconds: '354',
          shortDescription: 'Provided to YouTube by Universal Music Group',
        },
        streamingData: {
          adaptiveFormats: [
            {
              itag: 140,
              url: `https://rr1---sn.googlevideo.com/videoplayback?id=${videoId}`,
              mimeType: 'audio/mp4; codecs="mp4a.40.2"',
              bitrate: 130980,
              contentLength: '5741234',
            },
          ],
        },
      };
    },
  });

  const useCase = createExtractAudioStreamUseCase({
    strategies: [innerTubeStrategy],
    cache: createTtlCache(60_000),
  });

  const p1 = useCase.execute('dQw4w9WgXcQ');
  const p2 = useCase.execute('dQw4w9WgXcQ');
  assert.strictEqual(postPlayerCalls, 1, 'Duas chamadas simultâneas devem fazer apenas 1 postPlayer');

  resolvePlayer();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.strictEqual(r1.streamUrl, r2.streamUrl);
  assert.strictEqual(r1.contentLength, 5741234);
  assert.strictEqual(postPlayerCalls, 1);
});

test('Pre-warmer Genjutsu: funciona em Wi-Fi e Dados Móveis (4G/5G), respeita prioridade/filtros e pausa em 2G/buffering/downloads/background', async () => {
  const nativeMock = createMockNativeProxy();
  NativeModules.SonaryStreamProxy = nativeMock;

  const prefetchedOrder = [];
  api.getAudioStream = async (id) => {
    prefetchedOrder.push(id);
    return {
      videoId: id,
      title: `Track ${id}`,
      artist: 'Artist',
      duration: 200,
      thumbnailUrl: '',
      streamUrl: `https://cdn.example.com/${id}.m4a`,
      mimeType: 'audio/mp4',
      format: 'm4a',
      bitrate: 128000,
      contentLength: 3_200_000,
      headers: { 'User-Agent': 'SonaryTest' },
    };
  };

  // Começa em 2G (conexão fraca) -> deve permanecer pausado
  netInfoMock.__emitNetInfoState({
    type: 'cellular',
    isConnected: true,
    isInternetReachable: true,
    details: { cellularGeneration: '2g' },
  });
  startNetworkMonitor();
  await sleep(20);
  assert.strictEqual(getConnectionType(), 'cellular');
  assert.strictEqual(isWifiConnection(), false);

  setPrewarmIntervalForTest(15);
  await initGenjutsuProxy();

  const recentIds = Array.from({ length: 12 }, (_, i) => `recent_${i + 1}`);
  const recommendedIds = Array.from({ length: 12 }, (_, i) => `reco_${i + 1}`);
  const contextTrackIds = ['artist_1', 'artist_2', 'artist_3', 'artist_4'];
  const playlistTrackIds = ['pl_fav_1', 'local_999', 'dl_1', 'pl_other_2'];
  const topSearchIds = ['search_1', 'search_2', 'search_3', 'search_4'];

  updatePrewarmPriorityQueue({
    recentIds,
    recommendedIds,
    contextTrackIds,
    playlistTrackIds,
    topSearchIds,
    downloadedIds: new Set(['dl_1', 'recent_2']),
  });

  const queueSnapshot = getPrewarmQueueForTest();
  // Máx 10 recentes (pulando recent_2 baixada) -> 9 itens
  assert.ok(!queueSnapshot.includes('recent_11'), 'Deve limitar recentes a 10');
  assert.ok(!queueSnapshot.includes('recent_2'), 'Deve pular faixa baixada');
  assert.ok(!queueSnapshot.includes('local_999'), 'Deve pular faixa local_*');
  assert.ok(!queueSnapshot.includes('dl_1'), 'Deve pular faixa baixada da playlist');
  assert.ok(!queueSnapshot.includes('artist_4'), 'Deve limitar contexto (artista/álbum) ao Top 3');
  assert.ok(!queueSnapshot.includes('search_4'), 'Deve limitar busca ao Top 3');
  assert.strictEqual(queueSnapshot[0], 'recent_1');
  assert.ok(
    queueSnapshot.indexOf('recent_10') < queueSnapshot.indexOf('reco_1'),
    'Recentes vêm antes de Para você'
  );
  assert.ok(
    queueSnapshot.indexOf('reco_10') < queueSnapshot.indexOf('artist_1'),
    'Para você vem antes de contexto aberto (artista/álbum)'
  );
  assert.ok(
    queueSnapshot.indexOf('artist_3') < queueSnapshot.indexOf('pl_fav_1'),
    'Contexto aberto (artista/álbum) vem antes de playlists'
  );
  assert.ok(
    queueSnapshot.indexOf('pl_other_2') < queueSnapshot.indexOf('search_1'),
    'Playlists vêm antes do Top 3 da busca'
  );

  // Em 2G (weak) não deve ter disparado nenhum pre-warm
  await sleep(60);
  assert.strictEqual(prefetchedOrder.length, 0, 'Pre-warmer deve permanecer pausado em 2G (weak)');
  assert.strictEqual(getPrewarmerStateLabel(), 'Pausado (Conexão fraca)');

  // Sobe para 4G saudável, mas com playback em buffering -> continua pausado
  setGenjutsuPlaybackBuffering(true);
  netInfoMock.__emitNetInfoState({
    type: 'cellular',
    isConnected: true,
    isInternetReachable: true,
    details: { cellularGeneration: '4g' },
  });
  await sleep(50);
  assert.strictEqual(prefetchedOrder.length, 0, 'Pre-warmer deve pausar durante buffering');

  // Libera buffering, mas ativa download -> continua pausado
  setGenjutsuPlaybackBuffering(false);
  setGenjutsuHasActiveDownloads(true);
  await sleep(50);
  assert.strictEqual(prefetchedOrder.length, 0, 'Pre-warmer deve pausar com downloads ativos');

  // Libera downloads, mas app em background -> continua pausado
  setGenjutsuHasActiveDownloads(false);
  setGenjutsuAppActive(false);
  await sleep(50);
  assert.strictEqual(prefetchedOrder.length, 0, 'Pre-warmer deve pausar fora de foco');

  // App ativo + 4G saudável + sem downloads + sem buffering -> começa a aquecer em Dados Móveis!
  setGenjutsuAppActive(true);
  assert.ok(
    getPrewarmerStateLabel().includes('Dados móveis'),
    `Esperava status Dados móveis, veio: ${getPrewarmerStateLabel()}`
  );
  await sleep(90);
  assert.ok(prefetchedOrder.length >= 2, `Esperava >=2 faixas aquecidas em 4G, veio ${prefetchedOrder.length}`);
  assert.strictEqual(prefetchedOrder[0], 'recent_1');
  assert.strictEqual(prefetchedOrder[1], 'recent_3');
  assert.ok(nativeMock.calls.prefetchHead.length >= 2);
});

test('prefetchOnTouch: grava head-chunk em 4G/5G saudável e Wi-Fi, mas evita head-chunk em 2G (weak)', async () => {
  const nativeMock = createMockNativeProxy();
  NativeModules.SonaryStreamProxy = nativeMock;

  const streamCalls = [];
  api.getAudioStream = async (id) => {
    streamCalls.push(id);
    return {
      videoId: id,
      title: `Track ${id}`,
      artist: 'Artist',
      duration: 180,
      thumbnailUrl: '',
      streamUrl: `https://cdn.example.com/${id}.m4a`,
      mimeType: 'audio/mp4',
      format: 'm4a',
      bitrate: 128000,
      contentLength: 2_500_000,
    };
  };

  startNetworkMonitor();
  await initGenjutsuProxy();

  // 2G (weak): aquece apenas getAudioStream, não grava head-chunk
  netInfoMock.__emitNetInfoState({
    type: 'cellular',
    isConnected: true,
    isInternetReachable: true,
    details: { cellularGeneration: '2g' },
  });
  prefetchOnTouch('touch_2g_track');
  await sleep(30);
  assert.deepStrictEqual(streamCalls, ['touch_2g_track']);
  assert.strictEqual(nativeMock.calls.prefetchHead.length, 0);

  // 4G/5G saudável: aquece getAudioStream e grava head-chunk
  netInfoMock.__emitNetInfoState({
    type: 'cellular',
    isConnected: true,
    isInternetReachable: true,
    details: { cellularGeneration: '4g' },
  });
  prefetchOnTouch('touch_4g_track');
  await sleep(30);
  assert.deepStrictEqual(streamCalls, ['touch_2g_track', 'touch_4g_track']);
  assert.strictEqual(nativeMock.calls.prefetchHead.length, 1);
  assert.strictEqual(nativeMock.calls.prefetchHead[0].videoId, 'touch_4g_track');

  // Wi-Fi: aquece getAudioStream e grava head-chunk
  netInfoMock.__emitNetInfoState({ type: 'wifi', isConnected: true, isInternetReachable: true });
  prefetchOnTouch('touch_wifi_track');
  await sleep(30);
  assert.deepStrictEqual(streamCalls, ['touch_2g_track', 'touch_4g_track', 'touch_wifi_track']);
  assert.strictEqual(nativeMock.calls.prefetchHead.length, 2);
  assert.strictEqual(nativeMock.calls.prefetchHead[1].videoId, 'touch_wifi_track');
});

test('Fluxo HIT no App.tsx: inicia TrackPlayer imediatamente via 127.0.0.1 antes de getAudioStream resolver e envia tail em paralelo', async () => {
  const nativeMock = createMockNativeProxy(['hit_track_01']);
  NativeModules.SonaryStreamProxy = nativeMock;

  const track = {
    id: 'hit_track_01',
    title: 'Instant Genjutsu Song',
    artist: 'Fast Artist',
    duration: 210,
    formattedDuration: '3:30',
    thumbnailUrl: 'https://i.ytimg.com/vi/hit_track_01/hqdefault.jpg',
  };

  api.searchTracksPage = async () => ({
    tracks: [track],
    artists: [],
    continuationToken: null,
  });

  let resolveStream;
  let streamCallCount = 0;
  api.getAudioStream = async (id) => {
    streamCallCount += 1;
    await new Promise((res) => {
      resolveStream = res;
    });
    return {
      videoId: id,
      title: track.title,
      artist: track.artist,
      duration: 210,
      thumbnailUrl: track.thumbnailUrl,
      streamUrl: 'https://rr2---sn.googlevideo.com/videoplayback?fresh=1',
      mimeType: 'audio/mp4',
      format: 'm4a',
      bitrate: 128000,
      contentLength: 3_456_789,
      headers: { 'User-Agent': 'SonaryTestUA' },
    };
  };

  let tree;
  await actAsync(async () => {
    tree = renderer.create(React.createElement(App));
  });

  // Faz busca para exibir o card da faixa
  const input = findInputByPlaceholder(tree.root, 'Buscar');
  await actAsync(async () => {
    input.props.onChangeText('genjutsu');
  });
  const searchBtn = findSearchActionButton(tree.root);
  await actAsync(async () => {
    await searchBtn.props.onPress();
  });

  // Toca na faixa com HIT garantido no head_cache (getAudioStream ainda pendente!)
  const trackBtn = findButtonByText(tree.root, 'Instant Genjutsu Song');
  assert.ok(trackBtn, 'Card da faixa deve estar renderizado');

  await actAsync(async () => {
    await trackBtn.props.onPress();
  });

  // TrackPlayer já deve ter recebido a URL do proxy local 127.0.0.1 ANTES de getAudioStream resolver
  const addedTrack = mockPlayer.queue.find((t) => t.id === 'hit_track_01');
  assert.ok(addedTrack, 'TrackPlayer.add deve ter sido chamado imediatamente');
  assert.strictEqual(
    addedTrack.url,
    'http://127.0.0.1:43210/stream/hit_track_01?token=session-tok-abc'
  );
  assert.strictEqual(mockPlayer.state, State.Playing);
  assert.strictEqual(streamCallCount, 1, 'getAudioStream deve ter sido disparado em paralelo');
  assert.strictEqual(
    nativeMock.calls.provideTailStream.length,
    0,
    'Tail ainda não foi enviado antes de getAudioStream resolver'
  );

  // Agora resolve getAudioStream -> deve chamar provideTailStream com URL fresca e contentLength
  await actAsync(async () => {
    resolveStream();
  });

  assert.strictEqual(nativeMock.calls.provideTailStream.length, 1);
  assert.strictEqual(nativeMock.calls.provideTailStream[0].videoId, 'hit_track_01');
  assert.strictEqual(
    nativeMock.calls.provideTailStream[0].streamUrl,
    'https://rr2---sn.googlevideo.com/videoplayback?fresh=1'
  );
  assert.strictEqual(nativeMock.calls.provideTailStream[0].contentLength, 3_456_789);

  const diag = await getGenjutsuDiagnostics();
  assert.strictEqual(diag.lastStart?.source, 'genjutsu_hit');
  assert.strictEqual(typeof diag.lastStart?.ttfaMs, 'number');

  await actAsync(async () => {
    tree.unmount();
  });
});

test('Invariante Offline: faixa presente no head_cache continua bloqueada quando offline e reexibe banner cinza', async () => {
  const nativeMock = createMockNativeProxy(['offline_cached_head_01']);
  NativeModules.SonaryStreamProxy = nativeMock;

  const track = {
    id: 'offline_cached_head_01',
    title: 'Head Cached Only Song',
    artist: 'Offline Guard Artist',
    duration: 195,
    formattedDuration: '3:15',
    thumbnailUrl: 'https://i.ytimg.com/vi/offline_cached_head_01/hqdefault.jpg',
  };

  api.searchTracksPage = async () => ({
    tracks: [track],
    artists: [],
    continuationToken: null,
  });

  let streamCalls = 0;
  api.getAudioStream = async () => {
    streamCalls += 1;
    throw new Error('Não deveria chamar getAudioStream offline');
  };

  let tree;
  await actAsync(async () => {
    tree = renderer.create(React.createElement(App));
  });

  // Busca enquanto online
  const input = findInputByPlaceholder(tree.root, 'Buscar');
  await actAsync(async () => {
    input.props.onChangeText('head cached');
  });
  const searchBtn = findSearchActionButton(tree.root);
  await actAsync(async () => {
    await searchBtn.props.onPress();
  });

  // Confirma que a faixa está no head_cache (HIT seria válido online)
  assert.ok(tryBuildGenjutsuPlaybackUrl('offline_cached_head_01') !== null);

  // Vai para offline (imediato via debounce ou reinicialização)
  netInfoMock.__emitNetInfoState({
    isConnected: false,
    isInternetReachable: false,
    type: 'none',
  });
  await actAsync(async () => {
    await sleep(1950);
  });

  const trackBtn = findButtonByText(tree.root, 'Head Cached Only Song');
  assert.ok(trackBtn);
  await actAsync(async () => {
    await trackBtn.props.onPress();
  });

  assert.strictEqual(mockPlayer.queue.length, 0, 'Não pode tocar faixa apenas com head_cache estando offline');
  assert.strictEqual(streamCalls, 0);
  const allText = getAllText(tree.root);
  assert.ok(allText.includes('Você está offline'), 'Deve exibir banner cinza offline');

  await actAsync(async () => {
    tree.unmount();
  });
});

test('CNG Plugin withStreamHeadCacheProxy: gera arquivos Kotlin, network_security_config.xml e patches idempotentes', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sonary-genjutsu-plugin-'));
  try {
    const mainDir = path.join(tmpDir, 'android', 'app', 'src', 'main');
    const pkgDir = path.join(mainDir, 'java', 'com', 'sonarypro', 'app');
    fs.mkdirSync(pkgDir, { recursive: true });

    const manifestPath = path.join(mainDir, 'AndroidManifest.xml');
    fs.writeFileSync(
      manifestPath,
      `<manifest xmlns:android="http://schemas.android.com/apk/res/android">\n  <application android:name=".MainApplication" android:theme="@style/AppTheme">\n  </application>\n</manifest>`,
      'utf8'
    );

    const mainAppPath = path.join(pkgDir, 'MainApplication.kt');
    fs.writeFileSync(
      mainAppPath,
      `package com.sonarypro.app\n\nclass MainApplication {\n  fun getPackages() = PackageList(this).packages.apply {\n  }\n}\n`,
      'utf8'
    );

    // 1ª aplicação deve modificar tudo
    const firstChanged = withStreamHeadCacheProxy.applyStreamHeadCacheProxyPatches(tmpDir);
    assert.strictEqual(firstChanged, true);

    const ktDir = path.join(pkgDir, 'streamproxy');
    for (const file of [
      'SonaryHeadCacheStore.kt',
      'SonaryStreamProxyServer.kt',
      'SonaryStreamProxyModule.kt',
      'SonaryStreamProxyPackage.kt',
    ]) {
      assert.ok(fs.existsSync(path.join(ktDir, file)), `Deve gerar ${file}`);
    }

    const xmlPath = path.join(mainDir, 'res', 'xml', 'sonary_network_security_config.xml');
    assert.ok(fs.existsSync(xmlPath), 'Deve gerar sonary_network_security_config.xml em main');
    const xmlContent = fs.readFileSync(xmlPath, 'utf8');
    assert.ok(xmlContent.includes('cleartextTrafficPermitted="false"'));
    assert.ok(xmlContent.includes('>127.0.0.1<'));
    assert.ok(xmlContent.includes('>localhost<'));

    const debugXmlPath = path.join(
      tmpDir,
      'android',
      'app',
      'src',
      'debug',
      'res',
      'xml',
      'sonary_network_security_config.xml'
    );
    assert.ok(fs.existsSync(debugXmlPath), 'Deve gerar override sonary_network_security_config.xml em debug');
    const debugXmlContent = fs.readFileSync(debugXmlPath, 'utf8');
    assert.ok(
      debugXmlContent.includes('cleartextTrafficPermitted="true"'),
      'Variante debug deve liberar cleartext para Metro Bundler em LAN/10.0.2.2'
    );

    const proxyKt = fs.readFileSync(path.join(ktDir, 'SonaryStreamProxyServer.kt'), 'utf8');
    assert.ok(proxyKt.includes('fun prepareTailStream('), 'Proxy deve expor prepareTailStream');
    assert.ok(proxyKt.includes('fun invalidateTailCache('), 'Proxy deve expor invalidateTailCache');
    assert.ok(
      proxyKt.includes('HTTP_RANGE_NOT_SATISFIABLE'),
      'Proxy só deve apagar .head em HTTP 416 (preservando .head em 403/5xx de cauda)'
    );

    const manifestAfter = fs.readFileSync(manifestPath, 'utf8');
    assert.ok(
      manifestAfter.includes('android:networkSecurityConfig="@xml/sonary_network_security_config"')
    );

    const mainAppAfter = fs.readFileSync(mainAppPath, 'utf8');
    assert.ok(mainAppAfter.includes('import com.sonarypro.app.streamproxy.SonaryStreamProxyPackage'));
    assert.ok(mainAppAfter.includes('add(SonaryStreamProxyPackage())'));

    // 2ª aplicação deve ser 100% idempotente (retorna false)
    const secondChanged = withStreamHeadCacheProxy.applyStreamHeadCacheProxyPatches(tmpDir);
    assert.strictEqual(secondChanged, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('DevMenuModal: exibe card Cache Instantâneo (Genjutsu), TTFA e limpa cache ao tocar no botão', async () => {
  const { setDevModeEnabledForTest } = require('../services/devMode');
  setDevModeEnabledForTest(true);
  try {
    const nativeMock = createMockNativeProxy(['song_a', 'song_b', 'song_c']);
    NativeModules.SonaryStreamProxy = nativeMock;

    netInfoMock.__emitNetInfoState({ type: 'wifi', isConnected: true, isInternetReachable: true });
    startNetworkMonitor();
    await sleep(20);
    await initGenjutsuProxy();

    recordStartMetric({
      source: 'genjutsu_hit',
      ttfaMs: 34,
      trackId: 'song_a',
      trackTitle: 'Song A',
    });

    const toasts = [];
    let tree;
    await actAsync(async () => {
      tree = renderer.create(
        React.createElement(DevMenuModal, {
          visible: true,
          onClose: () => {},
          onShowToast: (msg, variant) => toasts.push({ msg, variant }),
        })
      );
    });

    const card = tree.root.findByProps({ testID: 'genjutsu-dev-card' });
    const cardText = getAllText(card);
    assert.ok(cardText.includes('3 faixas'), `Esperava "3 faixas" em: ${cardText}`);
    assert.ok(cardText.includes('/ 30 MB'), `Esperava "/ 30 MB" em: ${cardText}`);
    assert.ok(cardText.includes('GENJUTSU HIT • 34 ms'), `Esperava TTFA em: ${cardText}`);

    const clearBtn = findButtonByText(tree.root, 'Limpar cache Genjutsu');
    assert.ok(clearBtn, 'Botão Limpar cache Genjutsu deve existir');

    await actAsync(async () => {
      await clearBtn.props.onPress();
    });

    assert.strictEqual(nativeMock.calls.clearCache, 1);
    const updatedCardText = getAllText(tree.root.findByProps({ testID: 'genjutsu-dev-card' }));
    assert.ok(updatedCardText.includes('0 faixas'), `Esperava "0 faixas" após limpar: ${updatedCardText}`);
    assert.ok(
      toasts.some((t) => t.msg.includes('Cache Genjutsu limpo')),
      'Deve disparar toast de confirmação'
    );

    await actAsync(async () => {
      tree.unmount();
    });
  } finally {
    setDevModeEnabledForTest(false);
  }
});

test('Troca de rede Wi-Fi <-> 4G e reconexão invalidam streamCache + tailCache, e prepareTailStream precede provideTailStream', async () => {
  const nativeMock = createMockNativeProxy(['ip_bound_track']);
  NativeModules.SonaryStreamProxy = nativeMock;

  let streamCacheInvalidations = 0;
  api.invalidateStreamCache = () => {
    streamCacheInvalidations += 1;
  };

  netInfoMock.__emitNetInfoState({ type: 'wifi', isConnected: true, isInternetReachable: true });
  startNetworkMonitor();
  await sleep(20);
  await initGenjutsuProxy();

  // Boot inicial ('unknown' -> 'wifi') não deve disparar invalidação desnecessária
  assert.strictEqual(streamCacheInvalidations, 0);
  assert.strictEqual(nativeMock.calls.invalidateTailCache, 0);

  // Troca real Wi-Fi -> 4G (muda IP público do cliente no googlevideo.com)
  netInfoMock.__emitNetInfoState({ type: 'cellular', isConnected: true, isInternetReachable: true });
  await sleep(20);
  assert.strictEqual(streamCacheInvalidations, 1, 'Troca Wi-Fi -> 4G deve invalidar streamCache');
  assert.strictEqual(nativeMock.calls.invalidateTailCache, 1, 'Troca Wi-Fi -> 4G deve invalidar tailCache nativo');

  // Queda offline seguida de reconexão também deve invalidar assinaturas antigas
  netInfoMock.__emitNetInfoState({ type: 'none', isConnected: false, isInternetReachable: false });
  await sleep(1900);
  netInfoMock.__emitNetInfoState({ type: 'cellular', isConnected: true, isInternetReachable: true });
  await sleep(20);
  assert.strictEqual(streamCacheInvalidations, 2, 'Reconexão pós-offline deve invalidar streamCache');
  assert.strictEqual(nativeMock.calls.invalidateTailCache, 2);

  // Ao construir URL Genjutsu, prepareTailStream é chamado sincronamente antes de provideTailStream
  api.getAudioStream = async (id) => ({
    videoId: id,
    title: 'IP Bound Song',
    artist: 'Artist',
    duration: 180,
    thumbnailUrl: '',
    streamUrl: 'https://rr1---sn.googlevideo.com/videoplayback?ip=4g',
    mimeType: 'audio/mp4',
    format: 'm4a',
    bitrate: 128000,
    contentLength: 2_800_000,
  });

  const handle = tryBuildGenjutsuPlaybackUrl('ip_bound_track');
  assert.ok(handle);
  assert.deepStrictEqual(nativeMock.calls.prepareTailStream, ['ip_bound_track']);
  assert.strictEqual(nativeMock.calls.provideTailStream.length, 0);

  await handle.resolveTailInBackground();
  assert.strictEqual(nativeMock.calls.provideTailStream.length, 1);
});

test('Sincronização LRU e integridade: evictedIds no prefetchHead e headValid=false no provideTailStream atualizam cachedHeadIds em tempo real', async () => {
  const nativeMock = createMockNativeProxy(['oldest_lru_track', 'changed_len_track']);
  NativeModules.SonaryStreamProxy = nativeMock;

  netInfoMock.__emitNetInfoState({ type: 'wifi', isConnected: true, isInternetReachable: true });
  startNetworkMonitor();
  await sleep(20);
  await initGenjutsuProxy();

  assert.strictEqual(hasCachedHead('oldest_lru_track'), true);
  assert.strictEqual(hasCachedHead('changed_len_track'), true);

  // Simula evicção LRU nativa ao gravar nova faixa acima do teto de 30 MB
  nativeMock.setNextEvictedIds(['oldest_lru_track']);
  cacheHeadFromStream({
    videoId: 'fresh_lru_track',
    title: 'Fresh',
    artist: 'Artist',
    duration: 200,
    thumbnailUrl: '',
    streamUrl: 'https://cdn.example.com/fresh.m4a',
    mimeType: 'audio/mp4',
    format: 'm4a',
    bitrate: 128000,
    contentLength: 3_000_000,
  });
  await sleep(30);

  assert.strictEqual(hasCachedHead('fresh_lru_track'), true);
  assert.strictEqual(hasCachedHead('oldest_lru_track'), false, 'Faixa evictada pelo LRU nativo deve sair do Set JS');
  assert.strictEqual(tryBuildGenjutsuPlaybackUrl('oldest_lru_track'), null);

  // Simula contentLength divergente detectado pelo provideTailStream nativo
  api.getAudioStream = async (id) => ({
    videoId: id,
    title: 'Changed Asset',
    artist: 'Artist',
    duration: 205,
    thumbnailUrl: '',
    streamUrl: 'https://cdn.example.com/changed.m4a',
    mimeType: 'audio/mp4',
    format: 'm4a',
    bitrate: 128000,
    contentLength: 9_999_999,
  });
  nativeMock.setNextHeadValid(false);

  const hit = tryBuildGenjutsuPlaybackUrl('changed_len_track');
  assert.ok(hit);
  await hit.resolveTailInBackground();
  assert.strictEqual(
    hasCachedHead('changed_len_track'),
    false,
    'headValid=false deve remover imediatamente a entrada inválida de cachedHeadIds'
  );
});

test('Fluxo HIT no App.tsx reconcilia metadados da faixa em segundo plano quando a cauda resolve', async () => {
  const nativeMock = createMockNativeProxy(['heal_hit_01']);
  NativeModules.SonaryStreamProxy = nativeMock;

  api.searchTracksPage = async () => ({
    tracks: [
      {
        id: 'heal_hit_01',
        title: 'Get Lucky',
        artist: 'Artista Desconhecido',
        duration: 248,
        formattedDuration: '4:08',
        thumbnailUrl: 'https://i.ytimg.com/vi/heal_hit_01/hqdefault.jpg',
      },
    ],
    artists: [],
    continuationToken: null,
  });

  let resolveTail;
  api.getAudioStream = async (id) => {
    await new Promise((res) => {
      resolveTail = res;
    });
    return {
      videoId: id,
      title: 'Get Lucky',
      artist: 'Daft Punk',
      rawAuthor: 'Daft Punk - Topic',
      isOfficialArtTrack: true,
      duration: 248,
      thumbnailUrl: 'https://i.ytimg.com/vi/heal_hit_01/hqdefault.jpg',
      streamUrl: 'https://rr1---sn.googlevideo.com/videoplayback?daftpunk=1',
      mimeType: 'audio/mp4',
      format: 'm4a',
      bitrate: 128000,
      contentLength: 4_000_000,
    };
  };

  let tree;
  await actAsync(async () => {
    tree = renderer.create(React.createElement(App));
  });

  const input = findInputByPlaceholder(tree.root, 'Buscar');
  await actAsync(async () => {
    input.props.onChangeText('get lucky');
  });
  const searchBtn = findSearchActionButton(tree.root);
  await actAsync(async () => {
    await searchBtn.props.onPress();
  });

  const trackBtn = findButtonByText(tree.root, 'Get Lucky');
  await actAsync(async () => {
    await trackBtn.props.onPress();
  });

  // Playback começou imediatamente via Genjutsu HIT antes de getAudioStream resolver
  assert.strictEqual(mockPlayer.state, State.Playing);
  assert.ok(mockPlayer.queue[0].url.startsWith('http://127.0.0.1:43210/stream/heal_hit_01'));

  // Ao resolver a cauda, o artista genérico é curado em background nos resultados
  await actAsync(async () => {
    resolveTail();
  });

  assert.ok(
    getAllText(tree.root).includes('Daft Punk'),
    'Artista reconciliado deve ser atualizado em background após resolveTailInBackground'
  );

  await actAsync(async () => {
    tree.unmount();
  });
});

test('UI otimista instantânea + fast-path Genjutsu HIT pula FileSystem/SQLite antes do play e reverte em erro', async () => {
  const nativeMock = createMockNativeProxy(['fast_hit_01']);
  NativeModules.SonaryStreamProxy = nativeMock;

  api.searchTracksPage = async () => ({
    tracks: [
      {
        id: 'fast_hit_01',
        title: 'Instant Hit Song',
        artist: 'Paramore',
        duration: 215,
        formattedDuration: '3:35',
        thumbnailUrl: 'https://i.ytimg.com/vi/fast_hit_01/hqdefault.jpg',
      },
      {
        id: 'slow_miss_02',
        title: 'Slow Network Song',
        artist: 'Linkin Park',
        duration: 180,
        formattedDuration: '3:00',
        thumbnailUrl: 'https://i.ytimg.com/vi/slow_miss_02/hqdefault.jpg',
      },
    ],
    artists: [],
    continuationToken: null,
  });

  let rejectSlowStream;
  api.getAudioStream = async (id) => {
    if (id === 'fast_hit_01') {
      return {
        videoId: id,
        title: 'Instant Hit Song',
        artist: 'Paramore',
        duration: 215,
        thumbnailUrl: 'https://i.ytimg.com/vi/fast_hit_01/hqdefault.jpg',
        streamUrl: 'https://rr1---sn.googlevideo.com/videoplayback?fast=1',
        mimeType: 'audio/mp4',
        format: 'm4a',
        bitrate: 128000,
        contentLength: 3_400_000,
      };
    }
    await new Promise((_, rej) => {
      rejectSlowStream = rej;
    });
    throw new Error('unreachable');
  };

  let tree;
  await actAsync(async () => {
    tree = renderer.create(React.createElement(App));
  });

  const input = findInputByPlaceholder(tree.root, 'Buscar');
  await actAsync(async () => {
    input.props.onChangeText('paramore');
  });
  const searchBtn = findSearchActionButton(tree.root);
  await actAsync(async () => {
    await searchBtn.props.onPress();
  });

  // 1) Fast-path Genjutsu HIT: não consulta FileSystem.getInfoAsync para a faixa antes do play
  const origGetInfo = FileSystem.getInfoAsync;
  const fsInfoCallsForHit = [];
  FileSystem.getInfoAsync = async (uri) => {
    if (typeof uri === 'string' && uri.includes('fast_hit_01')) {
      fsInfoCallsForHit.push(uri);
    }
    return origGetInfo(uri);
  };

  try {
    const hitBtn = findButtonByText(tree.root, 'Instant Hit Song');
    await actAsync(async () => {
      await hitBtn.props.onPress();
    });
    assert.strictEqual(
      fsInfoCallsForHit.length,
      0,
      'Fast-path Genjutsu HIT não deve consultar FileSystem antes de tocar'
    );
    assert.strictEqual(mockPlayer.queue[0]?.id, 'fast_hit_01');
  } finally {
    FileSystem.getInfoAsync = origGetInfo;
  }

  // 2) UI otimista: ao clicar na 2ª faixa (MISS ainda pendente na rede), MiniPlayer atualiza antes de getAudioStream resolver
  const missBtn = findButtonByText(tree.root, 'Slow Network Song');
  let pendingPress;
  await actAsync(async () => {
    pendingPress = missBtn.props.onPress();
  });

  const findPlayerNode = () =>
    tree.root.find((n) => n.props && 'activeTrack' in n.props && 'onExpand' in n.props);

  const playerWhilePending = findPlayerNode();
  assert.strictEqual(
    playerWhilePending.props.activeTrack?.id,
    'slow_miss_02',
    'Player/MiniPlayer deve exibir imediatamente a nova faixa otimista antes da rede responder'
  );
  assert.strictEqual(playerWhilePending.props.activeTrack?.title, 'Slow Network Song');

  // 3) Se a rede falhar, a UI otimista reverte automaticamente para a faixa nativa anterior
  await actAsync(async () => {
    rejectSlowStream(new Error('Falha simulada'));
    await pendingPress;
  });

  const playerAfterFail = findPlayerNode();
  assert.strictEqual(
    playerAfterFail.props.activeTrack?.id,
    'fast_hit_01',
    'Após erro no carregamento, Player/MiniPlayer deve reverter da faixa otimista para a faixa nativa'
  );

  await actAsync(async () => {
    tree.unmount();
  });
});

test('Playlist (faixa não baixada, localUri=null): HIT usa fast-path e nada apaga registro offline/download antes do play', async () => {
  const nativeMock = createMockNativeProxy(['pl_hit_0001']);
  NativeModules.SonaryStreamProxy = nativeMock;

  const streamCalls = [];
  api.getAudioStream = async (id) => {
    streamCalls.push(id);
    return {
      videoId: id,
      title: id === 'pl_hit_0001' ? 'Playlist Hit Song' : 'Playlist Miss Song',
      artist: 'Travis Scott',
      duration: 200,
      thumbnailUrl: '',
      streamUrl: `https://rr1---sn.googlevideo.com/videoplayback?id=${id}`,
      mimeType: 'audio/mp4',
      format: 'm4a',
      bitrate: 128000,
      contentLength: 3_200_000,
    };
  };

  const pl = await createPlaylist('Trap Session');
  await addTrackToPlaylist(pl.id, { id: 'pl_hit_0001', title: 'Playlist Hit Song', artist: 'Travis Scott', duration: 200 });
  await addTrackToPlaylist(pl.id, { id: 'pl_miss_0002', title: 'Playlist Miss Song', artist: 'Travis Scott', duration: 200 });

  const origDelete = FileSystem.deleteAsync;
  const origGetInfo = FileSystem.getInfoAsync;
  const deletedForTracks = [];
  const infoForHit = [];
  FileSystem.deleteAsync = async (uri, opts) => {
    if (typeof uri === 'string' && /pl_(hit|miss)_000/.test(uri)) deletedForTracks.push(uri);
    return origDelete(uri, opts);
  };
  FileSystem.getInfoAsync = async (uri) => {
    if (typeof uri === 'string' && uri.includes('pl_hit_0001')) infoForHit.push(uri);
    return origGetInfo(uri);
  };

  let tree;
  try {
    await actAsync(async () => {
      tree = renderer.create(React.createElement(App));
    });
    const root = tree.root;
    const tabBtn = root.findAll(
      (n) => n.type === 'TouchableOpacity' && getAllText(n).includes('Playlists')
    );
    await actAsync(async () => {
      tabBtn[0].props.onPress();
    });
    const card = root.findAll(
      (n) => n.type === 'TouchableOpacity' && getAllText(n).includes('Trap Session')
    );
    await actAsync(async () => {
      card[0].props.onPress();
    });

    // 1) HIT a partir da playlist: fast-path (sem FileSystem) e proxy 127.0.0.1
    const playAll = findButtonByText(root, 'Tocar');
    await actAsync(async () => {
      await playAll.props.onPress();
    });
    assert.strictEqual(mockPlayer.queue[0]?.id, 'pl_hit_0001');
    assert.ok(
      String(mockPlayer.queue[0]?.url).startsWith('http://127.0.0.1:'),
      `HIT de playlist deve tocar pelo proxy Genjutsu, recebeu ${mockPlayer.queue[0]?.url}`
    );
    assert.strictEqual(infoForHit.length, 0, 'HIT de playlist não deve consultar FileSystem antes do play');

    // 2) Nenhuma faixa só-de-playlist pode ser tratada como "download apagado por fora"
    assert.deepStrictEqual(
      deletedForTracks,
      [],
      'Tocar faixa de playlist não baixada não pode chamar deleteDownloadedTrack'
    );
  } finally {
    FileSystem.deleteAsync = origDelete;
    FileSystem.getInfoAsync = origGetInfo;
    if (tree) {
      await actAsync(async () => {
        tree.unmount();
      });
    }
  }
});

test('Anti-Rate-Limit: HTTP 429 ativa circuit breaker imediato e cota por janela impede rajadas', async () => {
  const nativeMock = createMockNativeProxy();
  NativeModules.SonaryStreamProxy = nativeMock;

  let calls = 0;
  api.getAudioStream = async () => {
    calls += 1;
    throw new Error('HTTP 429: Too Many Requests');
  };

  netInfoMock.__emitNetInfoState({ type: 'wifi', isConnected: true, isInternetReachable: true });
  startNetworkMonitor();
  await sleep(20);
  setPrewarmIntervalForTest(10);
  await initGenjutsuProxy();

  updatePrewarmPriorityQueue({
    recentIds: ['rl_1', 'rl_2', 'rl_3', 'rl_4'],
  });

  await sleep(90);
  assert.strictEqual(calls, 1, 'HTTP 429 deve pausar imediatamente sem martelar a fila');
  assert.strictEqual(getPrewarmerStateLabel(), 'Pausado (Rate limit)');

  // Reseta para validar teto por janela (budget)
  resetHeadCacheForTest();
  NativeModules.SonaryStreamProxy = nativeMock;
  let successCalls = 0;
  api.getAudioStream = async (id) => {
    successCalls += 1;
    return {
      videoId: id,
      title: id,
      artist: 'Artist',
      duration: 180,
      thumbnailUrl: '',
      streamUrl: `https://cdn.example.com/${id}.m4a`,
      mimeType: 'audio/mp4',
      format: 'm4a',
      bitrate: 128000,
      contentLength: 2_000_000,
    };
  };

  netInfoMock.__emitNetInfoState({ type: 'cellular', isConnected: true, isInternetReachable: true });
  setPrewarmIntervalForTest(10);
  setPrewarmBudgetForTest(2);
  await initGenjutsuProxy();

  updatePrewarmPriorityQueue({
    recentIds: ['b_1', 'b_2', 'b_3', 'b_4', 'b_5'],
  });

  await sleep(120);
  assert.strictEqual(successCalls, 2, 'Cota por janela deve limitar rajada exatamente a 2 faixas');
  assert.strictEqual(getPrewarmerStateLabel(), 'Pausado (Limite janela)');
});

test('Busca Carregar Mais + Perfil do Artista alimentam a fila Genjutsu com Top 3 de cada contexto', async () => {
  const nativeMock = createMockNativeProxy();
  NativeModules.SonaryStreamProxy = nativeMock;
  setPrewarmBudgetForTest(0); // Mantém fila inspecionável sem drenar durante o teste
  api.getAudioStream = async (id) => ({
    videoId: id,
    title: id,
    artist: 'Artist',
    duration: 180,
    thumbnailUrl: '',
    streamUrl: `https://cdn.example.com/${id}.m4a`,
    mimeType: 'audio/mp4',
    format: 'm4a',
    bitrate: 128000,
    contentLength: 2_000_000,
  });

  let pageCalls = 0;
  api.searchTracksPage = async (_q, opts) => {
    pageCalls += 1;
    if (!opts?.continuationToken) {
      return {
        tracks: [
          { id: 'p1_1', title: 'Page 1 Song 1', artist: 'A', duration: 180, formattedDuration: '3:00', thumbnailUrl: '' },
          { id: 'p1_2', title: 'Page 1 Song 2', artist: 'A', duration: 180, formattedDuration: '3:00', thumbnailUrl: '' },
          { id: 'p1_3', title: 'Page 1 Song 3', artist: 'A', duration: 180, formattedDuration: '3:00', thumbnailUrl: '' },
          { id: 'p1_4', title: 'Page 1 Song 4', artist: 'A', duration: 180, formattedDuration: '3:00', thumbnailUrl: '' },
        ],
        artists: [],
        continuationToken: 'next-page-token',
      };
    }
    return {
      tracks: [
        { id: 'p2_1', title: 'Page 2 Song 1', artist: 'B', duration: 180, formattedDuration: '3:00', thumbnailUrl: '' },
        { id: 'p2_2', title: 'Page 2 Song 2', artist: 'B', duration: 180, formattedDuration: '3:00', thumbnailUrl: '' },
        { id: 'p2_3', title: 'Page 2 Song 3', artist: 'B', duration: 180, formattedDuration: '3:00', thumbnailUrl: '' },
        { id: 'p2_4', title: 'Page 2 Song 4', artist: 'B', duration: 180, formattedDuration: '3:00', thumbnailUrl: '' },
      ],
      artists: [],
      continuationToken: null,
    };
  };

  let appTree;
  await actAsync(async () => {
    appTree = renderer.create(React.createElement(App));
  });

  const input = findInputByPlaceholder(appTree.root, 'Buscar');
  await actAsync(async () => {
    input.props.onChangeText('rock');
  });
  const searchBtn = findSearchActionButton(appTree.root);
  await actAsync(async () => {
    await searchBtn.props.onPress();
  });

  assert.deepStrictEqual(getPrewarmQueueForTest().slice(0, 3), ['p1_1', 'p1_2', 'p1_3']);

  const loadMoreBtn = findButtonByText(appTree.root, 'Carregar mais');
  assert.ok(loadMoreBtn, 'Botão Carregar mais deve estar visível');
  await actAsync(async () => {
    await loadMoreBtn.props.onPress();
  });

  assert.strictEqual(pageCalls, 2);
  const afterLoadMore = getPrewarmQueueForTest();
  assert.deepStrictEqual(
    afterLoadMore,
    ['p2_1', 'p2_2', 'p2_3'],
    'Carregar mais deve atualizar topSearchIds com o Top 3 da nova página'
  );

  await actAsync(async () => {
    appTree.unmount();
  });

  // Perfil do Artista: enfileira Top 3 de profile.topTracks em contextTrackIds e limpa ao fechar
  let artistTree;
  await actAsync(async () => {
    artistTree = renderer.create(
      React.createElement(ArtistProfileModal, {
        visible: true,
        onClose: () => {},
        artistName: 'Paramore',
        channelId: 'UC_paramore',
        initialProfile: {
          name: 'Paramore',
          channelId: 'UC_paramore',
          avatarUrl: '',
          topTracks: [
            { id: 'art_1', title: 'Decode', artist: 'Paramore', duration: 260, formattedDuration: '4:20', thumbnailUrl: '' },
            { id: 'art_2', title: 'Misery Business', artist: 'Paramore', duration: 211, formattedDuration: '3:31', thumbnailUrl: '' },
            { id: 'art_3', title: 'Still Into You', artist: 'Paramore', duration: 216, formattedDuration: '3:36', thumbnailUrl: '' },
            { id: 'art_4', title: 'Hard Times', artist: 'Paramore', duration: 182, formattedDuration: '3:02', thumbnailUrl: '' },
          ],
          albums: [],
          singles: [],
        },
        onPlayTrack: () => {},
        onStartArtistRadio: () => {},
      })
    );
  });

  const queueWithArtist = getPrewarmQueueForTest();
  assert.ok(queueWithArtist.includes('art_1'));
  assert.ok(queueWithArtist.includes('art_2'));
  assert.ok(queueWithArtist.includes('art_3'));
  assert.ok(!queueWithArtist.includes('art_4'), 'Perfil do artista deve limitar pre-warm ao Top 3');

  await actAsync(async () => {
    artistTree.unmount();
  });
  assert.ok(
    !getPrewarmQueueForTest().includes('art_1'),
    'Fechar/desmontar perfil do artista deve limpar contextTrackIds'
  );
});

test('Fluxo MISS no App.tsx: aplica range=0-(len-1) no TrackPlayer mas mantém URL limpa no cacheHeadFromStream/prefetchHead', async () => {
  const nativeMock = createMockNativeProxy();
  NativeModules.SonaryStreamProxy = nativeMock;
  setPrewarmBudgetForTest(0); // Garante MISS real (impede pre-warmer de aquecer antes do toque)

  const cleanStreamUrl = 'https://rr3---sn.googlevideo.com/videoplayback?expire=999&itag=140';
  const track = {
    id: 'miss_range_01',
    title: 'Unthrottled Miss Song',
    artist: 'Range Artist',
    duration: 210,
    formattedDuration: '3:30',
    thumbnailUrl: 'https://i.ytimg.com/vi/miss_range_01/hqdefault.jpg',
  };

  api.searchTracksPage = async () => ({
    tracks: [track],
    artists: [],
    continuationToken: null,
  });

  api.getAudioStream = async (id) => ({
    videoId: id,
    title: track.title,
    artist: track.artist,
    duration: 210,
    thumbnailUrl: track.thumbnailUrl,
    streamUrl: cleanStreamUrl,
    mimeType: 'audio/mp4',
    format: 'm4a',
    bitrate: 128000,
    contentLength: 4_000_000,
    headers: { 'User-Agent': 'SonaryTestUA' },
  });

  netInfoMock.__emitNetInfoState({ type: 'wifi', isConnected: true, isInternetReachable: true });
  startNetworkMonitor();
  await sleep(20);

  let tree;
  await actAsync(async () => {
    tree = renderer.create(React.createElement(App));
  });

  const input = findInputByPlaceholder(tree.root, 'Buscar');
  await actAsync(async () => {
    input.props.onChangeText('unthrottled');
  });
  const searchBtn = findSearchActionButton(tree.root);
  await actAsync(async () => {
    await searchBtn.props.onPress();
  });

  assert.strictEqual(hasCachedHead('miss_range_01'), false, 'Faixa deve começar em estado MISS');

  const trackBtn = findButtonByText(tree.root, 'Unthrottled Miss Song');
  await actAsync(async () => {
    await trackBtn.props.onPress();
  });
  await sleep(20);

  assert.strictEqual(mockPlayer.state, State.Playing);
  const queued = mockPlayer.queue.find((t) => t.id === 'miss_range_01');
  assert.ok(queued, 'Faixa deve ter sido entregue ao TrackPlayer');
  assert.strictEqual(
    queued.url,
    `${cleanStreamUrl}&range=0-3999999`,
    'TrackPlayer deve receber URL com range=0-(contentLength-1)'
  );

  assert.strictEqual(nativeMock.calls.prefetchHead.length, 1);
  assert.strictEqual(
    nativeMock.calls.prefetchHead[0].streamUrl,
    cleanStreamUrl,
    'cacheHeadFromStream / prefetchHead deve manter streamUrl limpa sem range='
  );
  assert.strictEqual(nativeMock.calls.prefetchHead[0].streamUrl.includes('range='), false);

  await actAsync(async () => {
    tree.unmount();
  });
});

test('Paralelização no MISS: getAudioStream dispara antes de FileSystem.getInfoAsync resolver', async () => {
  const nativeMock = createMockNativeProxy();
  NativeModules.SonaryStreamProxy = nativeMock;
  setPrewarmBudgetForTest(0); // Garante MISS real (impede pre-warmer de aquecer antes do toque)

  const track = {
    id: 'parallel_miss_01',
    title: 'Parallel Miss Song',
    artist: 'Parallel Artist',
    duration: 200,
    formattedDuration: '3:20',
    thumbnailUrl: 'https://i.ytimg.com/vi/parallel_miss_01/hqdefault.jpg',
  };

  api.searchTracksPage = async () => ({
    tracks: [track],
    artists: [],
    continuationToken: null,
  });

  let streamCalled = false;
  api.getAudioStream = async (id) => {
    streamCalled = true;
    return {
      videoId: id,
      title: track.title,
      artist: track.artist,
      duration: 200,
      thumbnailUrl: track.thumbnailUrl,
      streamUrl: 'https://rr1---sn.googlevideo.com/videoplayback?parallel=1',
      mimeType: 'audio/mp4',
      format: 'm4a',
      bitrate: 128000,
      contentLength: 2_500_000,
    };
  };

  let tree;
  await actAsync(async () => {
    tree = renderer.create(React.createElement(App));
  });

  const input = findInputByPlaceholder(tree.root, 'Buscar');
  await actAsync(async () => {
    input.props.onChangeText('parallel');
  });
  const searchBtn = findSearchActionButton(tree.root);
  await actAsync(async () => {
    await searchBtn.props.onPress();
  });

  assert.strictEqual(hasCachedHead('parallel_miss_01'), false, 'Faixa deve estar em MISS antes do toque');

  const origGetInfo = FileSystem.getInfoAsync;
  let resolveFsInfo;
  let fsChecked = false;
  let streamAlreadyStartedWhenFsChecked = false;
  FileSystem.getInfoAsync = async (uri) => {
    if (typeof uri === 'string' && uri.includes('parallel_miss_01')) {
      fsChecked = true;
      streamAlreadyStartedWhenFsChecked = streamCalled;
      await new Promise((resolve) => {
        resolveFsInfo = resolve;
      });
    }
    return origGetInfo(uri);
  };

  try {
    const trackBtn = findButtonByText(tree.root, 'Parallel Miss Song');
    let pressPromise;
    await actAsync(async () => {
      pressPromise = trackBtn.props.onPress();
    });

    assert.strictEqual(fsChecked, true, 'FileSystem.getInfoAsync deve ter sido chamado no MISS');
    assert.strictEqual(
      streamCalled,
      true,
      'getAudioStream deve ter disparado antes de FileSystem.getInfoAsync resolver'
    );
    assert.strictEqual(
      streamAlreadyStartedWhenFsChecked,
      true,
      'getAudioStream deve ser iniciado em paralelo antes da conclusão do FileSystem'
    );

    await actAsync(async () => {
      resolveFsInfo?.();
      await pressPromise;
    });

    assert.strictEqual(mockPlayer.queue[0]?.id, 'parallel_miss_01');
  } finally {
    FileSystem.getInfoAsync = origGetInfo;
  }

  await actAsync(async () => {
    tree.unmount();
  });
});

test('Contenção pós-play: adia rádio pelo delay configurado, cancela ao trocar de faixa e dispara apenas para a faixa final', async () => {
  const nativeMock = createMockNativeProxy();
  NativeModules.SonaryStreamProxy = nativeMock;

  const trackA = {
    id: 'delay_track_a',
    title: 'Delay Song A',
    artist: 'Artist A',
    duration: 180,
    formattedDuration: '3:00',
    thumbnailUrl: '',
  };
  const trackB = {
    id: 'delay_track_b',
    title: 'Delay Song B',
    artist: 'Artist B',
    duration: 190,
    formattedDuration: '3:10',
    thumbnailUrl: '',
  };

  api.searchTracksPage = async () => ({
    tracks: [trackA, trackB],
    artists: [],
    continuationToken: null,
  });

  api.getAudioStream = async (id) => ({
    videoId: id,
    title: id === 'delay_track_a' ? trackA.title : trackB.title,
    artist: id === 'delay_track_a' ? trackA.artist : trackB.artist,
    duration: 180,
    thumbnailUrl: '',
    streamUrl: `https://cdn.example.com/${id}.m4a`,
    mimeType: 'audio/mp4',
    format: 'm4a',
    bitrate: 128000,
    contentLength: 1_500_000,
  });

  const radioCalls = [];
  api.getTrackRadio = async (seedId) => {
    radioCalls.push(seedId);
    return { seedId, title: 'Radio', tracks: [] };
  };

  setPostPlayQueueDelayForTest(60);
  let tree;
  try {
    await actAsync(async () => {
      tree = renderer.create(React.createElement(App));
    });

    const input = findInputByPlaceholder(tree.root, 'Buscar');
    await actAsync(async () => {
      input.props.onChangeText('delay');
    });
    const searchBtn = findSearchActionButton(tree.root);
    await actAsync(async () => {
      await searchBtn.props.onPress();
    });

    // Toca faixa A -> rádio NÃO deve disparar antes do delay de 60 ms
    const btnA = findButtonByText(tree.root, 'Delay Song A');
    await actAsync(async () => {
      await btnA.props.onPress();
    });
    await sleep(15);
    assert.deepStrictEqual(radioCalls, [], 'Rádio não deve disparar antes do delay pós-play');

    // Troca para faixa B antes dos 60 ms -> cancela o timer da faixa A
    const btnB = findButtonByText(tree.root, 'Delay Song B');
    await actAsync(async () => {
      await btnB.props.onPress();
    });
    await sleep(15);
    assert.deepStrictEqual(radioCalls, [], 'Rádio da faixa A deve ter sido cancelado e o da B ainda aguarda');

    // Após > 60 ms, dispara rádio apenas para a faixa B
    await actAsync(async () => {
      await sleep(80);
    });
    assert.deepStrictEqual(
      radioCalls,
      ['delay_track_b'],
      'Apenas a faixa final (B) deve disparar rádio após o delay pós-play'
    );
  } finally {
    setPostPlayQueueDelayForTest(null);
    if (tree) {
      await actAsync(async () => {
        tree.unmount();
      });
    }
  }
});

test('PlaylistDetailModal: popula contextTrackIds com Top 3 elegível, limpa ao desmontar e ignora quando offlineOnly=true', async () => {
  const nativeMock = createMockNativeProxy();
  NativeModules.SonaryStreamProxy = nativeMock;
  setPrewarmBudgetForTest(0); // Mantém fila inspecionável sem drenar

  const created = await createPlaylist('Treino Genjutsu');
  await addTrackToPlaylist(created.id, {
    id: 'pl_dl_1',
    title: 'Downloaded Song',
    artist: 'A',
    duration: 180,
    thumbnailUrl: '',
  });
  await addTrackToPlaylist(created.id, {
    id: 'local_device_01',
    title: 'Local MP3',
    artist: 'Local',
    duration: 200,
    thumbnailUrl: '',
  });
  await addTrackToPlaylist(created.id, {
    id: 'pl_online_1',
    title: 'Online 1',
    artist: 'A',
    duration: 180,
    thumbnailUrl: '',
  });
  await addTrackToPlaylist(created.id, {
    id: 'pl_online_2',
    title: 'Online 2',
    artist: 'A',
    duration: 180,
    thumbnailUrl: '',
  });
  await addTrackToPlaylist(created.id, {
    id: 'pl_online_3',
    title: 'Online 3',
    artist: 'A',
    duration: 180,
    thumbnailUrl: '',
  });
  await addTrackToPlaylist(created.id, {
    id: 'pl_online_4',
    title: 'Online 4',
    artist: 'A',
    duration: 180,
    thumbnailUrl: '',
  });

  // 1) offlineOnly={true}: não popula contextTrackIds
  let offlineTree;
  await actAsync(async () => {
    offlineTree = renderer.create(
      React.createElement(PlaylistDetailModal, {
        visible: true,
        offlineOnly: true,
        playlistId: created.id,
        downloadedTrackIds: new Set(['pl_dl_1']),
        onClose: () => {},
        onPlayTrack: () => {},
        onPlayAll: () => {},
      })
    );
  });
  assert.deepStrictEqual(
    getPrewarmQueueForTest(),
    [],
    'PlaylistDetailModal com offlineOnly=true não deve popular contextTrackIds'
  );
  await actAsync(async () => {
    offlineTree.unmount();
  });

  // 2) Modo normal: popula Top 3 elegível (pulando baixada e local_*) e limpa ao desmontar
  let onlineTree;
  await actAsync(async () => {
    onlineTree = renderer.create(
      React.createElement(PlaylistDetailModal, {
        visible: true,
        offlineOnly: false,
        playlistId: created.id,
        downloadedTrackIds: new Set(['pl_dl_1']),
        onClose: () => {},
        onPlayTrack: () => {},
        onPlayAll: () => {},
      })
    );
  });

  assert.deepStrictEqual(
    getPrewarmQueueForTest(),
    ['pl_online_1', 'pl_online_2', 'pl_online_3'],
    'PlaylistDetailModal deve popular contextTrackIds com Top 3 elegível (pulando baixadas e local_*)'
  );

  await actAsync(async () => {
    onlineTree.unmount();
  });
  assert.deepStrictEqual(
    getPrewarmQueueForTest(),
    [],
    'Desmontar PlaylistDetailModal deve limpar contextTrackIds'
  );
});

test('Spinner visual com debounce de 250ms: não pisca em troca rápida, aparece se atrasar >250ms e some imediatamente em State.Playing', async () => {
  api.searchTracksPage = async () => ({
    tracks: [
      {
        id: 'spin_track_01',
        title: 'Self aware',
        artist: 'Temper city',
        duration: 184,
        formattedDuration: '3:04',
        thumbnailUrl: 'https://i.ytimg.com/vi/spin_track_01/hqdefault.jpg',
      },
    ],
    artists: [],
    continuationToken: null,
  });

  let resolveStream;
  api.getAudioStream = async (id) => {
    await new Promise((res) => {
      resolveStream = res;
    });
    return {
      videoId: id,
      title: 'Self aware',
      artist: 'Temper city',
      duration: 184,
      thumbnailUrl: 'https://i.ytimg.com/vi/spin_track_01/hqdefault.jpg',
      streamUrl: 'https://rr1---sn.googlevideo.com/videoplayback?id=spin1',
      mimeType: 'audio/mp4',
      format: 'm4a',
      bitrate: 128000,
      contentLength: 2_900_000,
    };
  };

  let tree;
  await actAsync(async () => {
    tree = renderer.create(React.createElement(App));
  });

  const input = findInputByPlaceholder(tree.root, 'Buscar');
  await actAsync(async () => {
    input.props.onChangeText('self aware');
  });
  const searchBtn = findSearchActionButton(tree.root);
  await actAsync(async () => {
    await searchBtn.props.onPress();
  });

  const trackBtn = findButtonByText(tree.root, 'Self aware');
  let pendingPress;
  await actAsync(async () => {
    pendingPress = trackBtn.props.onPress();
  });

  const findMini = () =>
    tree.root.find((n) => n.props && 'activeTrack' in n.props && 'onExpand' in n.props);

  // Nos primeiros <250ms (ex.: troca instantânea), não pisca spinner e já mostra estado tocando otimista
  const miniImmediate = findMini();
  assert.strictEqual(miniImmediate.props.isBuffering, false, 'Não deve piscar spinner antes de 250ms');
  assert.strictEqual(miniImmediate.props.isLoadingAudio, false, 'isLoadingAudio visual respeita debounce');
  assert.strictEqual(miniImmediate.props.isPlaying, true, 'Deve exibir estado tocando otimista sem flash de Play');

  // Se demorar >250ms sem tocar, o spinner aparece normalmente
  await actAsync(async () => {
    await sleep(280);
  });
  const miniAfterDelay = findMini();
  assert.strictEqual(miniAfterDelay.props.isBuffering, true, 'Após >250ms pendente, spinner deve aparecer');

  // Assim que o stream resolve e entra em State.Playing, spinner some imediatamente
  await actAsync(async () => {
    resolveStream();
    await pendingPress;
  });
  const miniPlaying = findMini();
  assert.strictEqual(miniPlaying.props.isBuffering, false, 'Em State.Playing, spinner deve sumir na hora');
  assert.strictEqual(miniPlaying.props.isPlaying, true);

  await actAsync(async () => {
    tree.unmount();
  });
});

test('Toast informativo de TTFA (ms): só aparece quando Modo Desenvolvedor está ativo', async () => {
  const nativeMock = createMockNativeProxy(['dev_toast_hit_01']);
  NativeModules.SonaryStreamProxy = nativeMock;

  api.searchTracksPage = async () => ({
    tracks: [
      {
        id: 'dev_toast_hit_01',
        title: 'Dev Telemetry Track',
        artist: 'Telemetry Artist',
        duration: 190,
        formattedDuration: '3:10',
        thumbnailUrl: 'https://i.ytimg.com/vi/dev_toast_hit_01/hqdefault.jpg',
      },
    ],
    artists: [],
    continuationToken: null,
  });

  api.getAudioStream = async (id) => ({
    videoId: id,
    title: 'Dev Telemetry Track',
    artist: 'Telemetry Artist',
    duration: 190,
    thumbnailUrl: 'https://i.ytimg.com/vi/dev_toast_hit_01/hqdefault.jpg',
    streamUrl: 'https://rr1---sn.googlevideo.com/videoplayback?id=devtoast1',
    mimeType: 'audio/mp4',
    format: 'm4a',
    bitrate: 128000,
    contentLength: 2_800_000,
  });

  try {
    // 1) Modo Desenvolvedor DESATIVADO -> não exibe toast de ms
    setDevModeEnabledForTest(false);
    let treeOff;
    await actAsync(async () => {
      treeOff = renderer.create(React.createElement(App));
    });
    const inputOff = findInputByPlaceholder(treeOff.root, 'Buscar');
    await actAsync(async () => {
      inputOff.props.onChangeText('dev telemetry');
    });
    await actAsync(async () => {
      await findSearchActionButton(treeOff.root).props.onPress();
    });
    await actAsync(async () => {
      await findButtonByText(treeOff.root, 'Dev Telemetry Track').props.onPress();
    });

    assert.ok(
      !getAllText(treeOff.root).includes('Início em '),
      'Com Modo Desenvolvedor desativado, não deve exibir toast de tempo de início'
    );
    await actAsync(async () => {
      treeOff.unmount();
    });

    // 2) Modo Desenvolvedor ATIVADO -> exibe toast informativo apenas com o tempo em ms
    mockPlayer.resetState();
    setDevModeEnabledForTest(true);
    let treeOn;
    await actAsync(async () => {
      treeOn = renderer.create(React.createElement(App));
    });
    const inputOn = findInputByPlaceholder(treeOn.root, 'Buscar');
    await actAsync(async () => {
      inputOn.props.onChangeText('dev telemetry');
    });
    await actAsync(async () => {
      await findSearchActionButton(treeOn.root).props.onPress();
    });
    await actAsync(async () => {
      await findButtonByText(treeOn.root, 'Dev Telemetry Track').props.onPress();
    });
    // Simula o ExoPlayer avançando o áudio real para disparar o toast retrocalculado
    mockPlayer.position = 0.1;
    await actAsync(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
    });

    const textOn = getAllText(treeOn.root);
    assert.ok(
      /Início em \d+ ms(?! \()/.test(textOn),
      `Esperava toast informativo de TTFA apenas com ms em modo dev, texto encontrado: ${textOn}`
    );
    await actAsync(async () => {
      treeOn.unmount();
    });
  } finally {
    resetDevModeForTest();
  }
});
