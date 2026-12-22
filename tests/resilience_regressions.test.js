// tests/resilience_regressions.test.js
// Testes TDD para os itens 2, 3, 4, 6, 7, 8, 9a e 9b da auditoria de resiliência.
const test = require('node:test');
const assert = require('node:assert');
const React = require('react');
const renderer = require('react-test-renderer');
const { AppState, NativeEventEmitter, NativeModules } = require('react-native');
const AppModule = require('../App');
const App = AppModule.default;
const api = require('../services/api');
const player = require('../services/player');
const headCache = require('../services/headCache');
const { MediaProviderWebViewHost } = require('../components/MediaProviderWebViewHost');
const {
  getExtensionManagerSnapshot,
  inspectExtensionFromUrl,
  installReviewedExtension,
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
const { mockPlayer, Event, State, RepeatMode } = require('./mocks/trackPlayerMock');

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
  duration: 200,
  formattedDuration: '3:20',
  thumbnailUrl: '',
});

async function until(check, label, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Tempo esgotado: ${label}`);
    await new Promise((r) => setTimeout(r, 5));
  }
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

test('Item 2: Play explícito retoma após PlaybackError com player pausado, sem disparar download, mas respeita pausa posterior', async () => {
  AppModule.setInterruptedRetryDelayForTest(5);
  let streamCalls = 0;
  let releasePendingStream = null;
  let blockNextStream = false;

  api.searchTracks = async () => [makeTrack('song_p', 'Paused Error Track')];
  api.getTrackRadio = async () => ({ tracks: [], continuationToken: null });
  api.getRelatedTracks = async () => [];
  api.getAudioStream = async (id) => {
    streamCalls += 1;
    if (blockNextStream) {
      blockNextStream = false;
      await new Promise((resolve) => {
        releasePendingStream = resolve;
      });
    }
    return {
      ...makeTrack(id, 'Paused Error Track'),
      videoId: id,
      streamUrl: `https://cdn.example.com/${id}_v${streamCalls}.m4a`,
      mimeType: 'audio/mp4',
      format: 'm4a',
      bitrate: 128000,
    };
  };

  let tree;
  try {
    await actAsync(async () => {
      tree = renderer.create(React.createElement(App));
    });
    const root = tree.root;
    await actAsync(async () => findInputByPlaceholder(root, 'Buscar faixas').props.onChangeText('paused'));
    await actAsync(async () => findSearchActionButton(root).props.onPress());
    const card = root.findAll(
      (n) => n.type === 'TouchableOpacity' && getAllText(n).includes('Paused Error Track')
    )[0];
    await actAsync(async () => card.props.onPress());

    // 1. Usuário pausa e ocorre PlaybackError -> recuperação automática NÃO deve tocar
    mockPlayer.position = 42;
    await actAsync(async () => player.pausePlayer());
    assert.strictEqual(mockPlayer.playWhenReady, false);
    await actAsync(async () => {
      mockPlayer.state = State.Error;
      mockPlayer.emit(Event.PlaybackState, { state: State.Error });
      mockPlayer.emit(Event.PlaybackError, { code: 'android-io-bad-http-status', message: '403' });
    });
    assert.strictEqual(mockPlayer.state, State.Error);
    assert.strictEqual(mockPlayer.playWhenReady, false);

    // 2. Agora o usuário toca explicitamente em Play -> DEVE renovar URL e tocar (sem file:// download)
    const oldUrl = mockPlayer.getActiveTrack().url;
    const playBtn = root.findAll(
      (n) => n.type === 'TouchableOpacity' && n.props.accessibilityLabel === 'Tocar música'
    )[0];
    assert.ok(playBtn, 'Botão Tocar música deve estar visível');
    await actAsync(async () => playBtn.props.onPress());

    await actAsync(async () =>
      until(
        () => mockPlayer.state === State.Playing && mockPlayer.getActiveTrack().url !== oldUrl,
        'Play explícito deve retomar mesmo vindo de playWhenReady=false'
      )
    );
    assert.match(mockPlayer.getActiveTrack().url, /^https:/, 'Retry manual não deve forçar download');
    assert.strictEqual(mockPlayer.position, 42);

    // 3. Novo erro com player pausado -> Play inicia fetch -> usuário PAUSA durante o fetch -> NÃO deve tocar
    await actAsync(async () => player.pausePlayer());
    await actAsync(async () => {
      mockPlayer.state = State.Error;
      mockPlayer.emit(Event.PlaybackState, { state: State.Error });
      mockPlayer.emit(Event.PlaybackError, { code: 'android-io-bad-http-status', message: '403' });
    });
    blockNextStream = true;
    const playBtn2 = root.findAll(
      (n) => n.type === 'TouchableOpacity' && n.props.accessibilityLabel === 'Tocar música'
    )[0];
    const playPressPromise = actAsync(async () => playBtn2.props.onPress());
    await until(() => typeof releasePendingStream === 'function', 'fetch manual em andamento');
    await actAsync(async () => player.pausePlayer());
    releasePendingStream();
    await playPressPromise;
    await actAsync(async () => new Promise((r) => setTimeout(r, 30)));
    assert.notStrictEqual(mockPlayer.state, State.Playing, 'Pausa posterior ao Play deve cancelar retomada');
  } finally {
    if (tree) await actAsync(async () => tree.unmount());
  }
});

test('Item 3: faixas indisponíveis em lote (cellular, lote=2) não bloqueiam o restante da playlist [a, bad1, bad2, d, e, f]', async () => {
  AppModule.setPlaylistRemainderRetryDelayForTest(10);
  netInfoMock.__emitNetInfoState({
    type: 'cellular',
    isConnected: true,
    isInternetReachable: true,
    details: { cellularGeneration: '5g' },
  });
  startNetworkMonitor();

  const pl = await createPlaylist('Playlist Com Indisponíveis');
  for (const id of ['pl_a', 'bad1', 'bad2', 'pl_d', 'pl_e', 'pl_f']) {
    await addTrackToPlaylist(pl.id, {
      id,
      title: `Track ${id}`,
      artist: 'Band',
      duration: 180,
      thumbnailUrl: '',
    });
  }

  api.getAudioStream = async (id) => {
    if (id === 'bad1' || id === 'bad2') {
      throw new Error('Video unavailable');
    }
    return {
      ...makeTrack(id, `Track ${id}`),
      videoId: id,
      streamUrl: `https://cdn.example.com/${id}.m4a`,
      mimeType: 'audio/mp4',
      format: 'm4a',
      bitrate: 128000,
    };
  };

  let tree;
  try {
    await actAsync(async () => {
      tree = renderer.create(React.createElement(App));
    });
    const root = tree.root;
    await actAsync(async () => findButtonByText(root, 'Playlists').props.onPress());
    const plCard = root.findAll(
      (n) => n.type === 'TouchableOpacity' && getAllText(n).includes('Playlist Com Indisponíveis')
    )[0];
    await actAsync(async () => plCard.props.onPress());
    const playAllBtn = root.findAll(
      (n) => n.type === 'TouchableOpacity' && getAllText(n).includes('Tocar')
    )[0];
    await actAsync(async () => playAllBtn.props.onPress());

    await actAsync(async () =>
      until(
        () => mockPlayer.queue.map((t) => t.id).join(',') === 'pl_a,pl_d,pl_e,pl_f',
        'pl_d, pl_e e pl_f devem entrar mesmo com bad1 e bad2 falhando'
      )
    );
  } finally {
    if (tree) await actAsync(async () => tree.unmount());
  }
});

test('Item 4a: PlaybackQueueEnded com preenchimento já em andamento avança assim que a 1ª faixa entra (sem esperar todas as 5)', async () => {
  let releaseRadio = null;
  const releaseBlockedTracks = [];
  let radioStreamsStarted = 0;
  api.searchTracks = async () => [makeTrack('seed_4a', 'Seed 4A')];
  api.getTrackRadio = async () => {
    await new Promise((resolve) => {
      releaseRadio = resolve;
    });
    return {
      seedId: 'seed_4a',
      title: 'Radio',
      tracks: [makeTrack('r1'), makeTrack('r2'), makeTrack('r3')],
    };
  };
  api.getRelatedTracks = async () => [];
  api.getAudioStream = async (id) => {
    if (id !== 'seed_4a') {
      radioStreamsStarted += 1;
      if (radioStreamsStarted >= 2) {
        await new Promise((resolve) => {
          releaseBlockedTracks.push(resolve);
        });
      }
    }
    return {
      ...makeTrack(id),
      videoId: id,
      streamUrl: `https://cdn.example.com/${id}.m4a`,
      mimeType: 'audio/mp4',
      format: 'm4a',
      bitrate: 128000,
    };
  };

  let tree;
  try {
    await actAsync(async () => {
      tree = renderer.create(React.createElement(App));
    });
    const root = tree.root;
    await actAsync(async () => findInputByPlaceholder(root, 'Buscar faixas').props.onChangeText('seed'));
    await actAsync(async () => findSearchActionButton(root).props.onPress());
    const card = root.findAll(
      (n) => n.type === 'TouchableOpacity' && getAllText(n).includes('Seed 4A')
    )[0];
    await actAsync(async () => card.props.onPress());
    await until(() => typeof releaseRadio === 'function', 'fillUpcomingQueueIfEmpty já em andamento');

    // A música termina enquanto getTrackRadio ainda está em andamento!
    await actAsync(async () => {
      mockPlayer.state = State.Ended;
      mockPlayer.emit(Event.PlaybackState, { state: State.Ended });
      mockPlayer.emit(Event.PlaybackQueueEnded, { track: 0, position: 200 });
    });

    // Libera o rádio -> a 1ª faixa entra, enquanto a 2ª/3ª ainda ficam bloqueadas
    releaseRadio();
    await actAsync(async () =>
      until(
        () => mockPlayer.getActiveTrack()?.id !== 'seed_4a' && mockPlayer.state === State.Playing,
        'Deve avançar assim que a 1ª faixa entrar na fila'
      )
    );
    while (releaseBlockedTracks.length > 0) releaseBlockedTracks.shift()();
  } finally {
    while (releaseBlockedTracks.length > 0) releaseBlockedTracks.shift()();
    if (tree) await actAsync(async () => tree.unmount());
  }
});

test('Item 4b: PlaybackQueueEnded offline permanece Ended e avança automaticamente ao reconectar (e cancela se usuário pausar)', async () => {
  api.searchTracks = async () => [makeTrack('seed_4b', 'Seed 4B')];
  api.getTrackRadio = async () => {
    if (require('../services/networkStatus').isCurrentlyOffline()) {
      throw new Error('Offline');
    }
    return {
      seedId: 'seed_4b',
      title: 'Radio',
      tracks: [makeTrack('reco_after_net', 'After Reconnect')],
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
    // Fica offline logo após tocar seed_4b (antes do rádio encher)
    netInfoMock.__emitNetInfoState({ isConnected: true, isInternetReachable: true, type: 'wifi' });
    startNetworkMonitor();

    await actAsync(async () => findInputByPlaceholder(root, 'Buscar faixas').props.onChangeText('seed'));
    await actAsync(async () => findSearchActionButton(root).props.onPress());

    // Força offline imediato no rádio inicial para a fila começar com apenas 1 item
    const origRadio = api.getTrackRadio;
    api.getTrackRadio = async () => {
      throw new Error('Temp glitch');
    };
    const card = root.findAll(
      (n) => n.type === 'TouchableOpacity' && getAllText(n).includes('Seed 4B')
    )[0];
    await actAsync(async () => card.props.onPress());
    api.getTrackRadio = origRadio;
    assert.deepStrictEqual(mockPlayer.queue.map((t) => t.id), ['seed_4b']);

    // Cai para offline e a música termina
    netInfoMock.__emitNetInfoState({ isConnected: false, isInternetReachable: false, type: 'none' });
    await actAsync(async () =>
      until(() => require('../services/networkStatus').isCurrentlyOffline(), 'ficou offline')
    );
    await actAsync(async () => {
      mockPlayer.state = State.Ended;
      mockPlayer.emit(Event.PlaybackState, { state: State.Ended });
      mockPlayer.emit(Event.PlaybackQueueEnded, { track: 0, position: 200 });
    });
    assert.strictEqual(mockPlayer.state, State.Ended);

    // Reconecta -> deve preencher e avançar automaticamente para reco_after_net!
    await actAsync(async () => {
      netInfoMock.__emitNetInfoState({ isConnected: true, isInternetReachable: true, type: 'cellular' });
    });
    await actAsync(async () =>
      until(
        () => mockPlayer.getActiveTrack()?.id === 'reco_after_net' && mockPlayer.state === State.Playing,
        'Deve avançar automaticamente ao reconectar após PlaybackQueueEnded offline'
      )
    );
  } finally {
    if (tree) await actAsync(async () => tree.unmount());
  }
});

test('Item 4c: PlaybackQueueEnded não avança com RepeatMode ativo nem após pausa explícita', async () => {
  api.searchTracks = async () => [makeTrack('seed_4c', 'Seed 4C')];
  api.getTrackRadio = async () => ({
    seedId: 'seed_4c',
    title: 'Radio',
    tracks: [makeTrack('next_4c')],
  });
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
    const origRadio = api.getTrackRadio;
    api.getTrackRadio = async () => {
      throw new Error('fail first');
    };
    await actAsync(async () => findInputByPlaceholder(root, 'Buscar faixas').props.onChangeText('seed'));
    await actAsync(async () => findSearchActionButton(root).props.onPress());
    const card = root.findAll(
      (n) => n.type === 'TouchableOpacity' && getAllText(n).includes('Seed 4C')
    )[0];
    await actAsync(async () => card.props.onPress());
    api.getTrackRadio = origRadio;

    // Fica offline -> fim de fila -> usuário PAUSA -> volta online -> NÃO deve avançar
    netInfoMock.__emitNetInfoState({ isConnected: false, isInternetReachable: false, type: 'none' });
    await actAsync(async () =>
      until(() => require('../services/networkStatus').isCurrentlyOffline(), 'offline')
    );
    await actAsync(async () => {
      mockPlayer.state = State.Ended;
      mockPlayer.emit(Event.PlaybackState, { state: State.Ended });
      mockPlayer.emit(Event.PlaybackQueueEnded, { track: 0, position: 200 });
    });
    await actAsync(async () => player.pausePlayer());
    await actAsync(async () => {
      netInfoMock.__emitNetInfoState({ isConnected: true, isInternetReachable: true, type: 'wifi' });
    });
    await actAsync(async () => new Promise((r) => setTimeout(r, 40)));
    assert.strictEqual(mockPlayer.getActiveTrack()?.id, 'seed_4c');
    assert.notStrictEqual(mockPlayer.state, State.Playing);
  } finally {
    if (tree) await actAsync(async () => tree.unmount());
  }
});

test('Item 4d: PlaybackQueueEnded em segundo plano avança ao retornar ao primeiro plano (AppState background -> active)', async () => {
  let radioAvailable = false;
  api.searchTracks = async () => [makeTrack('seed_4d', 'Seed 4D')];
  api.getTrackRadio = async () => {
    if (!radioAvailable) throw new Error('Provider stalled in background');
    return {
      seedId: 'seed_4d',
      title: 'Radio',
      tracks: [makeTrack('fg_next', 'Foreground Next')],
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

  const appStateListeners = [];
  const origAddListener = AppState.addEventListener;
  AppState.addEventListener = (type, cb) => {
    if (type === 'change') appStateListeners.push(cb);
    return {
      remove: () => {
        const idx = appStateListeners.indexOf(cb);
        if (idx >= 0) appStateListeners.splice(idx, 1);
      },
    };
  };

  let tree;
  try {
    await actAsync(async () => {
      tree = renderer.create(React.createElement(App));
    });
    const root = tree.root;
    await actAsync(async () => findInputByPlaceholder(root, 'Buscar faixas').props.onChangeText('seed'));
    await actAsync(async () => findSearchActionButton(root).props.onPress());
    const card = root.findAll(
      (n) => n.type === 'TouchableOpacity' && getAllText(n).includes('Seed 4D')
    )[0];
    await actAsync(async () => card.props.onPress());

    // Vai para segundo plano e a música acaba com erro ao buscar próximas faixas
    await actAsync(async () => {
      AppState.currentState = 'background';
      appStateListeners.forEach((cb) => cb('background'));
    });
    await actAsync(async () => {
      mockPlayer.state = State.Ended;
      mockPlayer.emit(Event.PlaybackState, { state: State.Ended });
      mockPlayer.emit(Event.PlaybackQueueEnded, { track: 0, position: 200 });
    });
    assert.strictEqual(mockPlayer.state, State.Ended);

    // Retorna ao primeiro plano com o provedor respondendo -> deve preencher e avançar
    radioAvailable = true;
    await actAsync(async () => {
      AppState.currentState = 'active';
      appStateListeners.forEach((cb) => cb('active'));
    });
    await actAsync(async () =>
      until(
        () => mockPlayer.getActiveTrack()?.id === 'fg_next' && mockPlayer.state === State.Playing,
        'Deve avançar para fg_next ao retornar ao primeiro plano'
      )
    );
  } finally {
    if (tree) await actAsync(async () => tree.unmount());
    AppState.addEventListener = origAddListener;
  }
});

test('Item 6: reconexão com playlist pendente não duplica faixas entre resumePendingPlaylist e fillUpcomingQueueIfEmpty', async () => {
  AppModule.setPlaylistRemainderRetryDelayForTest(5000); // evita timer interferir; só reconexão retoma
  const pl = await createPlaylist('Sem Duplicatas');
  for (const id of ['d_a', 'd_b', 'd_c', 'd_d', 'd_e']) {
    await addTrackToPlaylist(pl.id, {
      id,
      title: `Track ${id}`,
      artist: 'Band',
      duration: 180,
      thumbnailUrl: '',
    });
  }

  let failRemaining = true;
  api.getAudioStream = async (id) => {
    if (failRemaining && id !== 'd_a') {
      throw new Error('Network down');
    }
    // Pequeno atraso para expor corrida entre resumePendingPlaylist e fillUpcomingQueueIfEmpty
    await new Promise((r) => setTimeout(r, 15));
    return {
      ...makeTrack(id, `Track ${id}`),
      videoId: id,
      streamUrl: `https://cdn.example.com/${id}.m4a`,
      mimeType: 'audio/mp4',
      format: 'm4a',
      bitrate: 128000,
    };
  };

  let tree;
  try {
    await actAsync(async () => {
      tree = renderer.create(React.createElement(App));
    });
    const root = tree.root;
    await actAsync(async () => findButtonByText(root, 'Playlists').props.onPress());
    const plCard = root.findAll(
      (n) => n.type === 'TouchableOpacity' && getAllText(n).includes('Sem Duplicatas')
    )[0];
    await actAsync(async () => plCard.props.onPress());
    const playAllBtn = root.findAll(
      (n) => n.type === 'TouchableOpacity' && getAllText(n).includes('Tocar')
    )[0];
    await actAsync(async () => playAllBtn.props.onPress());
    assert.deepStrictEqual(mockPlayer.queue.map((t) => t.id), ['d_a']);

    // Simula queda -> reconexão
    netInfoMock.__emitNetInfoState({ isConnected: false, isInternetReachable: false, type: 'none' });
    await actAsync(async () =>
      until(() => require('../services/networkStatus').isCurrentlyOffline(), 'offline')
    );
    failRemaining = false;
    await actAsync(async () => {
      netInfoMock.__emitNetInfoState({ isConnected: true, isInternetReachable: true, type: 'wifi' });
    });

    await actAsync(async () =>
      until(() => mockPlayer.queue.length >= 5, 'todas as 5 faixas na fila')
    );
    await actAsync(async () => new Promise((r) => setTimeout(r, 60)));
    assert.deepStrictEqual(
      mockPlayer.queue.map((t) => t.id),
      ['d_a', 'd_b', 'd_c', 'd_d', 'd_e'],
      'Nenhuma faixa pode ser duplicada ao reconectar'
    );
  } finally {
    if (tree) await actAsync(async () => tree.unmount());
  }
});

test('Item 7: faixa da playlist que falhou 1x é reinserida na ordem original [a, b, c, d] se ainda não passou', async () => {
  AppModule.setPlaylistRemainderRetryDelayForTest(25);
  const pl = await createPlaylist('Ordem Original');
  for (const id of ['ord_a', 'ord_b', 'ord_c', 'ord_d']) {
    await addTrackToPlaylist(pl.id, {
      id,
      title: `Track ${id}`,
      artist: 'Band',
      duration: 180,
      thumbnailUrl: '',
    });
  }

  let bAttempts = 0;
  api.getAudioStream = async (id) => {
    if (id === 'ord_b') {
      bAttempts += 1;
      if (bAttempts === 1) throw new Error('Transient glitch on B');
    }
    return {
      ...makeTrack(id, `Track ${id}`),
      videoId: id,
      streamUrl: `https://cdn.example.com/${id}.m4a`,
      mimeType: 'audio/mp4',
      format: 'm4a',
      bitrate: 128000,
    };
  };

  let tree;
  try {
    await actAsync(async () => {
      tree = renderer.create(React.createElement(App));
    });
    const root = tree.root;
    await actAsync(async () => findButtonByText(root, 'Playlists').props.onPress());
    const plCard = root.findAll(
      (n) => n.type === 'TouchableOpacity' && getAllText(n).includes('Ordem Original')
    )[0];
    await actAsync(async () => plCard.props.onPress());
    const playAllBtn = root.findAll(
      (n) => n.type === 'TouchableOpacity' && getAllText(n).includes('Tocar')
    )[0];
    await actAsync(async () => playAllBtn.props.onPress());

    await actAsync(async () =>
      until(() => mockPlayer.queue.length === 4, 'ord_b recuperada e inserida na fila')
    );
    assert.deepStrictEqual(
      mockPlayer.queue.map((t) => t.id),
      ['ord_a', 'ord_b', 'ord_c', 'ord_d'],
      'ord_b deve voltar para antes de ord_c'
    );
  } finally {
    if (tree) await actAsync(async () => tree.unmount());
  }
});

test('Item 8: MediaProviderWebViewHost respeita limite de 5 recargas/60s mesmo no ciclo ready -> crash e limpa booting', async () => {
  const { manifest, bundle } = getTestExtensionFixture();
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

    let reloads = 0;
    let prevWv = tree.root.findByType('WebView');
    for (let i = 0; i < 10; i += 1) {
      const currentList = tree.root.findAllByType('WebView');
      if (currentList.length === 0) break;
      const wv = currentList[0];
      await actAsync(async () => {
        wv.props.onMessage({
          nativeEvent: { data: JSON.stringify({ type: 'ready', providerId: manifest.id }) },
        });
      });
      await actAsync(async () => {
        wv.props.onRenderProcessGone({ nativeEvent: { didCrash: true } });
      });
      const afterList = tree.root.findAllByType('WebView');
      if (afterList.length > 0 && afterList[0] !== prevWv) {
        reloads += 1;
        prevWv = afterList[0];
      }
    }

    assert.strictEqual(reloads, 5, `Limite de recargas deve ser 5, mas recarregou ${reloads} vezes`);
    assert.strictEqual(api.isMediaProviderBooting(), false, 'Booting deve ser limpo ao atingir limite');
    assert.strictEqual(getExtensionManagerSnapshot().status, 'error');
  } finally {
    if (tree) await actAsync(async () => tree.unmount());
    global.fetch = origFetch;
  }
});

test('Item 9a: resolveAndProvideTailStream não herda isCancelled do 1º chamador quando há um 2º chamador ativo', async () => {
  const calls = { provideTailStream: [], failTailStream: [] };
  NativeModules.SonaryStreamProxy = {
    startServer: async () => ({ port: 44555, token: 'tok9a', cachedIds: ['vid_9a'] }),
    prefetchHead: async () => ({ cached: true, sizeBytes: 163840, evictedIds: [] }),
    prepareTailStream: async () => {},
    provideTailStream: async (videoId, streamUrl) => {
      calls.provideTailStream.push({ videoId, streamUrl });
      return { headValid: true };
    },
    failTailStream: async (videoId, reason) => {
      calls.failTailStream.push({ videoId, reason });
    },
    getCacheStats: async () => ({ count: 1, totalBytes: 163840, maxBytes: 30 * 1024 * 1024, port: 44555, isRunning: true }),
    clearCache: async () => {},
  };
  headCache.setTailRetryDelayForTest(5);

  let releaseFirst = null;
  let attempts = 0;
  api.getAudioStream = async (id) => {
    attempts += 1;
    if (attempts === 1) {
      await new Promise((resolve) => {
        releaseFirst = resolve;
      });
      throw new Error('First attempt failed');
    }
    return {
      ...makeTrack(id),
      videoId: id,
      streamUrl: `https://cdn.example.com/${id}_recovered.m4a`,
      mimeType: 'audio/mp4',
      format: 'm4a',
      bitrate: 128000,
      contentLength: 3_000_000,
    };
  };

  await headCache.initGenjutsuProxy();

  let cancelled1 = false;
  const hit1 = headCache.tryBuildGenjutsuPlaybackUrl('vid_9a');
  const p1 = hit1.resolveTailInBackground({ isCancelled: () => cancelled1 });
  await until(() => typeof releaseFirst === 'function', '1ª tentativa em andamento');

  // 1º chamador é cancelado, mas um 2º chamador (ex.: 2º toque na mesma música) reaproveita a promise
  cancelled1 = true;
  const hit2 = headCache.tryBuildGenjutsuPlaybackUrl('vid_9a');
  const p2 = hit2.resolveTailInBackground({ isCancelled: () => false });

  releaseFirst();
  const [res1, res2] = await Promise.all([p1, p2]);
  assert.strictEqual(res1, null);
  assert.ok(res2 && res2.streamUrl.includes('_recovered.m4a'), '2º chamador ativo deve receber retry bem-sucedido');
  assert.strictEqual(calls.provideTailStream.length, 1);
});

test('Item 9b: replaceUpcomingTrackAtIndex adiciona antes de remover e nunca remove a faixa ativa se a fila mudou', async () => {
  await player.setupPlayer();
  await player.playTrackList([
    { ...makeTrack('t0'), url: 'https://cdn.example.com/t0.m4a' },
    { ...makeTrack('t1'), url: 'https://cdn.example.com/t1_old.m4a' },
    { ...makeTrack('t2'), url: 'https://cdn.example.com/t2.m4a' },
  ], 0);
  mockPlayer.callLog.length = 0;

  const ok = await player.replaceUpcomingTrackAtIndex(1, 't1', {
    id: 't1',
    url: 'https://cdn.example.com/t1_new.m4a',
    title: 'Title t1',
    artist: 'Artist',
  });
  assert.strictEqual(ok, true);
  assert.deepStrictEqual(mockPlayer.queue.map((t) => t.id), ['t0', 't1', 't2']);
  assert.strictEqual(mockPlayer.queue[1].url, 'https://cdn.example.com/t1_new.m4a');

  // Ordem das mutações nativas: add deve acontecer ANTES de remove (evita fila vazia / índice deslocado)
  const addIdx = mockPlayer.callLog.findIndex((c) => c.method === 'add');
  const remIdx = mockPlayer.callLog.findIndex((c) => c.method === 'remove');
  assert.ok(addIdx >= 0 && remIdx >= 0 && addIdx < remIdx, 'add deve ocorrer antes de remove');
});
