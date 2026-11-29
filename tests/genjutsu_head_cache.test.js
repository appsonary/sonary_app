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
  clearGenjutsuCache,
  setPrewarmIntervalForTest,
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
const App = require('../App').default;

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

test('Pre-warmer Genjutsu: respeita ordem de prioridade, filtros (baixadas/locais), pausa em 4G/offline/buffering/downloads e throttle', async () => {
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

  // Começa em 4G -> não deve rodar pre-warmer ainda
  netInfoMock.__emitNetInfoState({ type: 'cellular', isConnected: true, isInternetReachable: true });
  startNetworkMonitor();
  await sleep(20);
  assert.strictEqual(getConnectionType(), 'cellular');
  assert.strictEqual(isWifiConnection(), false);

  setPrewarmIntervalForTest(15);
  await initGenjutsuProxy();

  const recentIds = Array.from({ length: 12 }, (_, i) => `recent_${i + 1}`);
  const recommendedIds = Array.from({ length: 12 }, (_, i) => `reco_${i + 1}`);
  const playlistTrackIds = ['pl_fav_1', 'local_999', 'dl_1', 'pl_other_2'];
  const topSearchIds = ['search_1', 'search_2', 'search_3', 'search_4'];

  updatePrewarmPriorityQueue({
    recentIds,
    recommendedIds,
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
  assert.ok(!queueSnapshot.includes('search_4'), 'Deve limitar busca ao Top 3');
  assert.strictEqual(queueSnapshot[0], 'recent_1');
  assert.ok(
    queueSnapshot.indexOf('recent_10') < queueSnapshot.indexOf('reco_1'),
    'Recentes vêm antes de Para você'
  );
  assert.ok(
    queueSnapshot.indexOf('reco_10') < queueSnapshot.indexOf('pl_fav_1'),
    'Para você vem antes de playlists'
  );
  assert.ok(
    queueSnapshot.indexOf('pl_other_2') < queueSnapshot.indexOf('search_1'),
    'Playlists vêm antes do Top 3 da busca'
  );

  // Em 4G não deve ter disparado nenhum pre-warm
  await sleep(60);
  assert.strictEqual(prefetchedOrder.length, 0, 'Pre-warmer deve permanecer pausado no 4G');

  // Ativa Wi-Fi, mas com playback em buffering -> continua pausado
  setGenjutsuPlaybackBuffering(true);
  netInfoMock.__emitNetInfoState({ type: 'wifi', isConnected: true, isInternetReachable: true });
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

  // App ativo + Wi-Fi + sem downloads + sem buffering -> começa a aquecer em ordem de prioridade!
  setGenjutsuAppActive(true);
  await sleep(90);
  assert.ok(prefetchedOrder.length >= 2, `Esperava >=2 faixas aquecidas, veio ${prefetchedOrder.length}`);
  assert.strictEqual(prefetchedOrder[0], 'recent_1');
  assert.strictEqual(prefetchedOrder[1], 'recent_3');
  assert.ok(nativeMock.calls.prefetchHead.length >= 2);
});

test('prefetchOnTouch: no 4G aquece apenas getAudioStream; no Wi-Fi aquece getAudioStream + prefetchHead', async () => {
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

  // 4G: dispara getAudioStream mas não chama prefetchHead
  netInfoMock.__emitNetInfoState({ type: 'cellular', isConnected: true, isInternetReachable: true });
  prefetchOnTouch('touch_4g_track');
  await sleep(30);
  assert.deepStrictEqual(streamCalls, ['touch_4g_track']);
  assert.strictEqual(nativeMock.calls.prefetchHead.length, 0);

  // Wi-Fi: dispara getAudioStream e grava head-chunk
  netInfoMock.__emitNetInfoState({ type: 'wifi', isConnected: true, isInternetReachable: true });
  prefetchOnTouch('touch_wifi_track');
  await sleep(30);
  assert.deepStrictEqual(streamCalls, ['touch_4g_track', 'touch_wifi_track']);
  assert.strictEqual(nativeMock.calls.prefetchHead.length, 1);
  assert.strictEqual(nativeMock.calls.prefetchHead[0].videoId, 'touch_wifi_track');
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
  const prevDev = global.__DEV__;
  global.__DEV__ = true;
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
    global.__DEV__ = prevDev;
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
