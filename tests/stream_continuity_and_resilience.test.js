// tests/stream_continuity_and_resilience.test.js
// Regressão para continuidade de stream após head Genjutsu (dados móveis),
// recuperação de WebView em background/instabilidade, stall watchdog e fila contínua.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const React = require('react');
const renderer = require('react-test-renderer');
const { AppState, NativeEventEmitter, NativeModules } = require('react-native');
const AppModule = require('../App');
const App = AppModule.default;
const api = require('../services/api');
const player = require('../services/player');
const headCache = require('../services/headCache');
const withStreamHeadCacheProxy = require('../plugins/withStreamHeadCacheProxy');
const {
  createWebViewProviderBridge,
  MediaProviderWebViewHost,
} = require('../components/MediaProviderWebViewHost');
const {
  installReviewedExtension,
  inspectExtensionFromUrl,
  resetExtensionManagerForTest,
} = require('../services/mediaExtensionManager');
const {
  getTestExtensionFixture,
  TEST_EXTENSION_MANIFEST_URL,
} = require('./helpers/extensionFixture');
const netInfoMock = require('./mocks/netInfoMock');
const { startNetworkMonitor } = require('../services/networkStatus');
const {
  initDatabase,
  createPlaylist,
  addTrackToPlaylist,
} = require('../services/database');
const {
  actAsync,
  findButtonByText,
  findInputByPlaceholder,
  findSearchActionButton,
  getAllText,
  resetAllMocks,
} = require('./helpers/testUtils');
const { mockPlayer, Event, State } = require('./mocks/trackPlayerMock');

const original = {
  searchTracks: api.searchTracks,
  getAudioStream: api.getAudioStream,
  invalidateStreamCache: api.invalidateStreamCache,
  getTrackRadio: api.getTrackRadio,
  getRelatedTracks: api.getRelatedTracks,
};

const makeTrack = (id, title = `Title ${id}`) => ({
  id,
  title,
  artist: 'Artist',
  duration: 229,
  formattedDuration: '3:49',
  thumbnailUrl: '',
});

async function until(check, label, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Tempo esgotado: ${label}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

function createMockNativeProxy(initialCachedIds = []) {
  const cachedMap = new Map(initialCachedIds.map((id) => [id, 163840]));
  const calls = {
    startServer: 0,
    prepareTailStream: [],
    provideTailStream: [],
    failTailStream: [],
    invalidateTailCache: 0,
    removeCachedHead: [],
  };
  return {
    calls,
    cachedMap,
    startServer: async () => {
      calls.startServer += 1;
      return {
        port: 44123,
        token: 'tok-resilience',
        cachedIds: Array.from(cachedMap.keys()),
      };
    },
    prefetchHead: async (videoId) => {
      cachedMap.set(videoId, 163840);
      return { cached: true, sizeBytes: 163840, evictedIds: [] };
    },
    prepareTailStream: async (videoId) => {
      calls.prepareTailStream.push(videoId);
    },
    provideTailStream: async (videoId, streamUrl, headersJson, contentLength) => {
      calls.provideTailStream.push({ videoId, streamUrl, headersJson, contentLength });
      return { headValid: true };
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
    getCacheStats: async () => ({
      count: cachedMap.size,
      totalBytes: cachedMap.size * 163840,
      maxBytes: 30 * 1024 * 1024,
      port: 44123,
      isRunning: true,
    }),
    clearCache: async () => {
      cachedMap.clear();
    },
  };
}

test.beforeEach(async () => {
  delete NativeModules.SonaryStreamProxy;
  Object.assign(api, original);
  resetAllMocks();
  AppState.currentState = 'active';
  await initDatabase();
});

test.afterEach(() => {
  delete NativeModules.SonaryStreamProxy;
  api.resetMediaProvider();
  Object.assign(api, original);
  AppModule.setInterruptedRetryDelayForTest(null);
  AppModule.setBufferingStallWatchdogForTest(null);
  AppModule.setPlaylistRemainderRetryDelayForTest(null);
  headCache.setTailRetryDelayForTest(null);
  AppState.currentState = 'active';
  global.__sonaryWebViewMock = undefined;
});

test('CNG Proxy Kotlin: emite SonaryStreamProxyNeedTail, faz retry de IO/403 no upstream, protege prepareTailStream e evita emenda corrompida', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sonary-proxy-resilience-'));
  try {
    fs.mkdirSync(path.join(tmpDir, 'android', 'app', 'src', 'main'), { recursive: true });
    withStreamHeadCacheProxy.applyStreamHeadCacheProxyPatches(tmpDir);

    const ktDir = path.join(
      tmpDir,
      'android',
      'app',
      'src',
      'main',
      'java',
      'com',
      'sonarypro',
      'app',
      'streamproxy'
    );
    const serverKt = fs.readFileSync(path.join(ktDir, 'SonaryStreamProxyServer.kt'), 'utf8');
    const moduleKt = fs.readFileSync(path.join(ktDir, 'SonaryStreamProxyModule.kt'), 'utf8');

    assert.ok(serverKt.includes('TAIL_AWAIT_TIMEOUT_MS = 16_000L'));
    assert.ok(serverKt.includes('onNeedTailStream'));
    assert.ok(serverKt.includes('ClientDisconnectedException'));
    assert.ok(serverKt.includes('MAX_UPSTREAM_IO_RETRIES'));
    assert.ok(serverKt.includes('requestFreshTailStream'));
    assert.ok(serverKt.includes('mismatchedHeadAt'));
    assert.ok(serverKt.includes('writeError(output, 409, "Conflict")'));
    // prepareTailStream não pode mais cancelar um deferred pendente em uso
    const prepareBody = serverKt.slice(
      serverKt.indexOf('fun prepareTailStream'),
      serverKt.indexOf('fun provideTailStream')
    );
    assert.ok(!prepareBody.includes('prev.deferred.cancel()'));

    assert.ok(moduleKt.includes('const val NEED_TAIL_EVENT = "SonaryStreamProxyNeedTail"'));
    assert.ok(moduleKt.includes('RCTDeviceEventEmitter'));
    assert.ok(moduleKt.includes('fun addListener(eventName: String)'));
    assert.ok(moduleKt.includes('fun removeListeners(count: Int)'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('headCache: atende SonaryStreamProxyNeedTail sob demanda (com forceRefresh invalidando cache) e retenta falha transitória de cauda', async () => {
  const nativeMock = createMockNativeProxy(['vid_tail_1']);
  NativeModules.SonaryStreamProxy = nativeMock;
  headCache.setTailRetryDelayForTest(5);

  const invalidated = [];
  let streamAttempt = 0;
  api.invalidateStreamCache = (id) => {
    invalidated.push(id);
  };
  api.getAudioStream = async (id) => {
    streamAttempt += 1;
    if (streamAttempt === 1) {
      throw new Error('Transient 5G blip');
    }
    return {
      ...makeTrack(id),
      videoId: id,
      streamUrl: `https://cdn.example.com/${id}_v${streamAttempt}.m4a`,
      mimeType: 'audio/mp4',
      format: 'm4a',
      bitrate: 128000,
      contentLength: 3_200_000,
    };
  };

  await headCache.initGenjutsuProxy();

  // 1. Falha transitória na 1ª tentativa da cauda deve retentar 1x com cache invalidado e fornecer cauda
  const hit = headCache.tryBuildGenjutsuPlaybackUrl('vid_tail_1');
  assert.ok(hit);
  const resolved = await hit.resolveTailInBackground();
  assert.ok(resolved);
  assert.strictEqual(streamAttempt, 2);
  assert.strictEqual(nativeMock.calls.provideTailStream.length, 1);
  assert.strictEqual(nativeMock.calls.failTailStream.length, 0);
  assert.ok(invalidated.includes('vid_tail_1'));

  // 2. Evento nativo SonaryStreamProxyNeedTail(forceRefresh=true) renova URL sob demanda
  NativeEventEmitter.__emit(headCache.STREAM_PROXY_NEED_TAIL_EVENT, {
    videoId: 'vid_tail_1',
    forceRefresh: true,
  });
  await until(() => nativeMock.calls.provideTailStream.length === 2, 'provideTailStream sob demanda');
  assert.match(nativeMock.calls.provideTailStream[1].streamUrl, /_v3\.m4a$/);
  assert.ok(invalidated.length >= 2);
});

test('Player: setupPlayer configura stopForegroundGracePeriod >= 45s para manter FGS vivo em retentativas em segundo plano', async () => {
  await player.setupPlayer();
  assert.ok(
    mockPlayer.options?.android?.stopForegroundGracePeriod >= 45,
    `Esperava stopForegroundGracePeriod >= 45, veio: ${mockPlayer.options?.android?.stopForegroundGracePeriod}`
  );
});

test('MediaProviderWebViewHost: recupera automaticamente após onRenderProcessGone e após timeouts silenciosos de RPC', async () => {
  const { manifest, bundle } = getTestExtensionFixture();
  let unresponsiveCount = 0;
  const sentMessages = [];
  const { bridge } = createWebViewProviderBridge({
    manifest,
    sendToSandbox: (msg) => sentMessages.push(msg),
    onUnresponsive: () => {
      unresponsiveCount += 1;
    },
    rpcTimeoutMs: 20,
  });
  // Simula sandbox pronto
  bridge.handleMessage(JSON.stringify({ type: 'ready', providerId: manifest.id }));
  // Aguarda 5ms para que sentAt > lastSandboxActivityAt
  await new Promise((r) => setTimeout(r, 5));

  // 2 timeouts consecutivos sem resposta do sandbox devem acionar onUnresponsive
  await assert.rejects(() => bridge.callMethod('getAudioStream', ['a']), /Timeout/);
  assert.strictEqual(unresponsiveCount, 0);
  await assert.rejects(() => bridge.callMethod('getAudioStream', ['b']), /Timeout/);
  assert.strictEqual(unresponsiveCount, 1);
  bridge.dispose();

  // Teste de componente: onRenderProcessGone remonta WebView com nova key
  const origFetch = global.fetch;
  global.fetch = async (url) => ({
    ok: true,
    status: 200,
    text: async () => (String(url).endsWith('.json') ? JSON.stringify(manifest) : bundle),
  });
  let tree;
  try {
    resetExtensionManagerForTest();
    const review = await inspectExtensionFromUrl(TEST_EXTENSION_MANIFEST_URL);
    await installReviewedExtension(review);

    await actAsync(async () => {
      tree = renderer.create(
        React.createElement(MediaProviderWebViewHost, { disableBootDefer: true })
      );
    });
    const wvBefore = tree.root.findByType('WebView');
    assert.strictEqual(typeof wvBefore.props.onRenderProcessGone, 'function');

    // Simula WebView pronta, depois processo morto pelo Android em segundo plano
    let injectedCount = 0;
    global.__sonaryWebViewMock = {
      onInjectJavaScript: () => {
        injectedCount += 1;
      },
    };
    await actAsync(async () => {
      wvBefore.props.onMessage({
        nativeEvent: { data: JSON.stringify({ type: 'ready', providerId: manifest.id }) },
      });
    });

    await actAsync(async () => {
      wvBefore.props.onRenderProcessGone({ nativeEvent: { didCrash: false } });
    });

    // Novo WebView montado e pronto para receber ready novamente sem erro fatal permanente
    const wvAfter = tree.root.findByType('WebView');
    assert.notStrictEqual(wvAfter, wvBefore);
    await actAsync(async () => {
      wvAfter.props.onMessage({
        nativeEvent: { data: JSON.stringify({ type: 'ready', providerId: manifest.id }) },
      });
    });
    assert.strictEqual(api.hasRegisteredMediaProvider(), true);
    assert.strictEqual(injectedCount, 0);
  } finally {
    if (tree) await actAsync(async () => tree.unmount());
    global.fetch = origFetch;
  }
});

test('App: watchdog destrava buffering infinito aos 00:09 em stream Genjutsu (127.0.0.1) preservando fila e posição', async () => {
  const nativeMock = createMockNativeProxy(['song_stuck']);
  NativeModules.SonaryStreamProxy = nativeMock;
  AppModule.setBufferingStallWatchdogForTest(30);
  AppModule.setInterruptedRetryDelayForTest(5);

  let streamCalls = 0;
  api.searchTracks = async () => [makeTrack('song_stuck', 'like me x jazmine')];
  api.getTrackRadio = async () => ({ tracks: [], continuationToken: null });
  api.getRelatedTracks = async () => [];
  api.getAudioStream = async (id) => {
    streamCalls += 1;
    return {
      ...makeTrack(id, 'like me x jazmine'),
      videoId: id,
      streamUrl: `https://cdn.example.com/${id}_fresh_${streamCalls}.m4a`,
      mimeType: 'audio/mp4',
      format: 'm4a',
      bitrate: 128000,
      contentLength: 3_500_000,
    };
  };

  await headCache.initGenjutsuProxy();

  let tree;
  try {
    await actAsync(async () => {
      tree = renderer.create(React.createElement(App));
    });
    const root = tree.root;
    await actAsync(async () => findInputByPlaceholder(root, 'Buscar faixas').props.onChangeText('like me'));
    await actAsync(async () => findSearchActionButton(root).props.onPress());
    const card = root.findAll(
      (n) => n.type === 'TouchableOpacity' && getAllText(n).includes('like me x jazmine')
    )[0];
    await actAsync(async () => card.props.onPress());

    // Iniciou pelo proxy local Genjutsu
    assert.ok(mockPlayer.getActiveTrack().url.startsWith('http://127.0.0.1:44123/stream/song_stuck'));
    await actAsync(async () =>
      player.addTracksToQueue([
        { ...makeTrack('next_song'), url: 'https://cdn.example.com/next_song.m4a' },
      ])
    );

    // Simula o cenário exato da foto: travou aos 00:09 em State.Buffering
    mockPlayer.position = 9;
    mockPlayer.playWhenReady = true;
    await actAsync(async () => {
      mockPlayer.state = State.Buffering;
      mockPlayer.emit(Event.PlaybackState, { state: State.Buffering });
    });

    // Watchdog deve renovar para URL direta fresca, manter posição 9s e preservar next_song na fila
    await actAsync(async () =>
      until(
        () =>
          mockPlayer.getActiveTrack()?.url?.startsWith('https://cdn.example.com/song_stuck_fresh_') &&
          mockPlayer.state === State.Playing,
        'recuperação automática de buffering travado'
      )
    );
    assert.strictEqual(mockPlayer.position, 9);
    assert.deepStrictEqual(
      mockPlayer.queue.map((t) => t.id),
      ['song_stuck', 'next_song']
    );
  } finally {
    if (tree) await actAsync(async () => tree.unmount());
  }
});

test('App: PlaybackQueueEnded preenche próxima faixa e inicia reprodução automaticamente (inclusive em segundo plano)', async () => {
  let radioFails = true;
  api.searchTracks = async () => [makeTrack('only_track', 'First Track')];
  api.getTrackRadio = async () => {
    if (radioFails) throw new Error('Instabilidade temporária nos dados móveis');
    return {
      seedId: 'only_track',
      title: 'Radio',
      tracks: [makeTrack('auto_next_1', 'Auto Next Song')],
    };
  };
  api.getRelatedTracks = async () => [];
  api.getAudioStream = async (id) => ({
    ...makeTrack(id),
    videoId: id,
    streamUrl: `https://cdn.example.com/${id}.m4a`,
    mimeType: 'audio/mp4',
    format: 'm4a',
    bitrate: 128000,
  });

  let tree;
  try {
    await actAsync(async () => {
      tree = renderer.create(React.createElement(App));
    });
    const root = tree.root;
    await actAsync(async () => findInputByPlaceholder(root, 'Buscar faixas').props.onChangeText('first'));
    await actAsync(async () => findSearchActionButton(root).props.onPress());
    const card = root.findAll(
      (n) => n.type === 'TouchableOpacity' && getAllText(n).includes('First Track')
    )[0];
    await actAsync(async () => card.props.onPress());

    // Rádio inicial falhou durante instabilidade -> fila ficou com apenas 1 faixa
    assert.deepStrictEqual(
      mockPlayer.queue.map((t) => t.id),
      ['only_track']
    );

    // Conexão estabiliza enquanto o app está em segundo plano e a música termina
    radioFails = false;
    AppState.currentState = 'background';
    await actAsync(async () => {
      mockPlayer.state = State.Ended;
      mockPlayer.emit(Event.PlaybackState, { state: State.Ended });
      mockPlayer.emit(Event.PlaybackQueueEnded, { track: 0, position: 229 });
    });

    await actAsync(async () =>
      until(
        () =>
          mockPlayer.getActiveTrack()?.id === 'auto_next_1' &&
          mockPlayer.state === State.Playing,
        'auto-advance após PlaybackQueueEnded'
      )
    );
    assert.deepStrictEqual(
      mockPlayer.queue.map((t) => t.id),
      ['only_track', 'auto_next_1']
    );
  } finally {
    if (tree) await actAsync(async () => tree.unmount());
  }
});

test('App: playlist não descarta faixas que falharam em oscilação temporária e renova URLs das próximas faixas ao trocar de rede', async () => {
  AppModule.setPlaylistRemainderRetryDelayForTest(25);
  const pl = await createPlaylist('Dados Móveis');
  for (const id of ['pl_a', 'pl_b', 'pl_c']) {
    await addTrackToPlaylist(pl.id, {
      id,
      title: `Track ${id}`,
      artist: 'Band',
      duration: 180,
      thumbnailUrl: '',
    });
  }

  let failUpcoming = true;
  let versionCounter = 0;
  api.getAudioStream = async (id) => {
    if (failUpcoming && id !== 'pl_a') {
      throw new Error('Network hiccup');
    }
    versionCounter += 1;
    return {
      ...makeTrack(id, `Track ${id}`),
      videoId: id,
      streamUrl: `https://cdn.example.com/${id}_v${versionCounter}.m4a`,
      mimeType: 'audio/mp4',
      format: 'm4a',
      bitrate: 128000,
    };
  };

  netInfoMock.__emitNetInfoState({
    type: 'wifi',
    isConnected: true,
    isInternetReachable: true,
  });
  startNetworkMonitor();

  let tree;
  try {
    await actAsync(async () => {
      tree = renderer.create(React.createElement(App));
    });
    const root = tree.root;

    // Abre Playlists -> seleciona playlist -> toca todas
    await actAsync(async () => findButtonByText(root, 'Playlists').props.onPress());
    const plCard = root.findAll(
      (n) => n.type === 'TouchableOpacity' && getAllText(n).includes('Dados Móveis')
    )[0];
    await actAsync(async () => plCard.props.onPress());
    const playAllBtn = root.findAll(
      (n) => n.type === 'TouchableOpacity' && getAllText(n).includes('Tocar')
    )[0];
    await actAsync(async () => playAllBtn.props.onPress());

    // pl_a começou, mas pl_b e pl_c falharam na oscilação -> retidas para retry
    assert.strictEqual(mockPlayer.getActiveTrack()?.id, 'pl_a');

    // Rede estabiliza -> retry automático deve enfileirar pl_b e pl_c sem perdê-las
    failUpcoming = false;
    await actAsync(async () =>
      until(
        () => mockPlayer.queue.map((t) => t.id).join(',') === 'pl_a,pl_b,pl_c',
        'retomada das faixas restantes da playlist'
      )
    );

    const urlBeforeSwitchB = mockPlayer.queue[1].url;
    const urlBeforeSwitchC = mockPlayer.queue[2].url;

    // Troca Wi-Fi -> 5G (cellular) deve renovar URLs das próximas 2 faixas sem interromper pl_a
    await actAsync(async () => {
      netInfoMock.__emitNetInfoState({
        type: 'cellular',
        isConnected: true,
        isInternetReachable: true,
        details: { cellularGeneration: '5g' },
      });
    });

    await actAsync(async () =>
      until(
        () =>
          mockPlayer.queue[1]?.url !== urlBeforeSwitchB &&
          mockPlayer.queue[2]?.url !== urlBeforeSwitchC,
        'renovação das URLs futuras após troca de rede'
      )
    );
    assert.strictEqual(mockPlayer.getActiveTrack()?.id, 'pl_a');
    assert.strictEqual(mockPlayer.state, State.Playing);
    assert.deepStrictEqual(
      mockPlayer.queue.map((t) => t.id),
      ['pl_a', 'pl_b', 'pl_c']
    );
  } finally {
    if (tree) await actAsync(async () => tree.unmount());
  }
});

test('App: erro repetido em proxy 127.0.0.1 não dispara download completo e botão Play retoma após esgotar tentativas', async () => {
  const nativeMock = createMockNativeProxy(['song_retry']);
  NativeModules.SonaryStreamProxy = nativeMock;
  AppModule.setInterruptedRetryDelayForTest(5);

  let failStream = false;
  let streamCalls = 0;
  api.searchTracks = async () => [makeTrack('song_retry', 'Retry Track')];
  api.getTrackRadio = async () => ({ tracks: [], continuationToken: null });
  api.getRelatedTracks = async () => [];
  api.getAudioStream = async (id) => {
    streamCalls += 1;
    if (failStream) throw new Error('5G sem pacotes');
    return {
      ...makeTrack(id, 'Retry Track'),
      videoId: id,
      streamUrl: `https://cdn.example.com/${id}_ok_${streamCalls}.m4a`,
      mimeType: 'audio/mp4',
      format: 'm4a',
      bitrate: 128000,
      contentLength: 3_000_000,
    };
  };

  await headCache.initGenjutsuProxy();

  let tree;
  try {
    await actAsync(async () => {
      tree = renderer.create(React.createElement(App));
    });
    const root = tree.root;
    await actAsync(async () => findInputByPlaceholder(root, 'Buscar faixas').props.onChangeText('retry'));
    await actAsync(async () => findSearchActionButton(root).props.onPress());
    const card = root.findAll(
      (n) => n.type === 'TouchableOpacity' && getAllText(n).includes('Retry Track')
    )[0];
    await actAsync(async () => card.props.onPress());
    assert.ok(mockPlayer.getActiveTrack().url.startsWith('http://127.0.0.1:44123/stream/song_retry'));

    // Rede para de responder pacotes (sem NetInfo offline) -> 5 tentativas falham e desiste
    failStream = true;
    const callsBefore = streamCalls;
    mockPlayer.position = 9;
    mockPlayer.playWhenReady = true;
    await actAsync(async () => {
      mockPlayer.state = State.Error;
      mockPlayer.emit(Event.PlaybackState, { state: State.Error });
      mockPlayer.emit(Event.PlaybackError, { code: 'android-io-bad-http-status', message: '504' });
    });
    await actAsync(async () => until(() => streamCalls >= callsBefore + 5, 'tentativas esgotadas'));
    assert.strictEqual(mockPlayer.state, State.Error);

    // Rede volta a responder; toque no botão Play do Mini Player renova URL e retoma aos 9s
    failStream = false;
    const playBtn = root.findAll(
      (n) => n.type === 'TouchableOpacity' && n.props.accessibilityLabel === 'Tocar música'
    )[0];
    assert.ok(playBtn, 'Botão Play do Mini Player deve estar presente');
    await actAsync(async () => playBtn.props.onPress());

    await actAsync(async () =>
      until(
        () =>
          mockPlayer.state === State.Playing &&
          mockPlayer.getActiveTrack()?.url?.startsWith('https://cdn.example.com/song_retry_ok_'),
        'retomada manual via Play renovando stream'
      )
    );
    assert.strictEqual(mockPlayer.position, 9);
  } finally {
    if (tree) await actAsync(async () => tree.unmount());
  }
});

test('MediaProviderWebViewHost: ping/pong valida sandbox ao voltar do segundo plano', async () => {
  const { manifest } = getTestExtensionFixture();
  const sent = [];
  const { bridge } = createWebViewProviderBridge({
    manifest,
    sendToSandbox: (msg) => {
      sent.push(msg);
      if (msg.type === 'ping') {
        bridge.handleMessage(JSON.stringify({ type: 'pong', id: msg.id }));
      }
    },
  });
  bridge.handleMessage(JSON.stringify({ type: 'ready', providerId: manifest.id }));
  assert.strictEqual(await bridge.ping(200), true);
  assert.ok(sent.some((m) => m.type === 'ping'));
  bridge.dispose();

  // Sem pong -> retorna false no timeout
  const { bridge: deadBridge } = createWebViewProviderBridge({
    manifest,
    sendToSandbox: () => {},
  });
  deadBridge.handleMessage(JSON.stringify({ type: 'ready', providerId: manifest.id }));
  assert.strictEqual(await deadBridge.ping(120), false);
  deadBridge.dispose();
});
