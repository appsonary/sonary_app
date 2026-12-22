// tests/playlist_unavailable_resilience.test.js
// Testes TDD para faixas indisponíveis encapsuladas em MediaProviderUnavailableError,
// sondagem limitada, limite por faixa para erros temporários e liberação da rádio.
const test = require('node:test');
const assert = require('node:assert');
const React = require('react');
const renderer = require('react-test-renderer');
const { AppState, NativeEventEmitter, NativeModules } = require('react-native');
const AppModule = require('../App');
const App = AppModule.default;
const api = require('../services/api');
const { MediaProviderUnavailableError } = require('../services/mediaProvider');
const backgroundTimer = require('../services/backgroundTimer');
const networkStatus = require('../services/networkStatus');
const netInfoMock = require('./mocks/netInfoMock');
const {
  initDatabase,
  createPlaylist,
  addTrackToPlaylist,
} = require('../services/database');
const {
  actAsync,
  findButtonByText,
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
  duration: 200,
  formattedDuration: '3:20',
  thumbnailUrl: '',
});

function makeRealUnavailableError() {
  return new MediaProviderUnavailableError({
    'innertube-visionos': 'Status do player InnerTube: UNPLAYABLE (Video unavailable)',
    'piped-fallback': 'HTTP 500: Server Error',
  });
}

async function until(check, label, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Tempo esgotado: ${label}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

async function playPlaylistByName(root, name) {
  await actAsync(async () => findButtonByText(root, 'Playlists').props.onPress());
  const plCard = root.findAll(
    (n) => n.type === 'TouchableOpacity' && getAllText(n).includes(name)
  )[0];
  assert.ok(plCard, `Playlist "${name}" deve existir na tela`);
  await actAsync(async () => plCard.props.onPress());
  const playAllBtn = root.findAll(
    (n) => n.type === 'TouchableOpacity' && getAllText(n).includes('Tocar')
  )[0];
  assert.ok(playAllBtn, 'Botão Tocar deve estar visível');
  await actAsync(async () => playAllBtn.props.onPress());
}

test.beforeEach(async () => {
  delete NativeModules.SonaryStreamProxy;
  backgroundTimer.resetBackgroundTimerForTest();
  Object.assign(api, original);
  resetAllMocks();
  AppState.currentState = 'active';
  await initDatabase();
});

test.afterEach(() => {
  delete NativeModules.SonaryStreamProxy;
  backgroundTimer.resetBackgroundTimerForTest();
  api.resetMediaProvider();
  Object.assign(api, original);
  AppModule.setInterruptedRetryDelayForTest(null);
  AppModule.setBufferingStallWatchdogForTest(null);
  AppModule.setPlaylistRemainderRetryDelayForTest(null);
  AppModule.setAwaitingNextTrackRetryDelayForTest(null);
  AppState.currentState = 'active';
});

test('Repro 1 (cellular): [a,bad1,bad2,d,e] com MediaProviderUnavailableError real termina em [a,d,e]', async () => {
  AppModule.setPlaylistRemainderRetryDelayForTest(15);
  netInfoMock.__emitNetInfoState({
    type: 'cellular',
    isConnected: true,
    isInternetReachable: true,
    details: { cellularGeneration: '5g' },
  });
  networkStatus.startNetworkMonitor();

  const pl = await createPlaylist('Repro 1 Cellular');
  for (const id of ['r1_a', 'r1_bad1', 'r1_bad2', 'r1_d', 'r1_e']) {
    await addTrackToPlaylist(pl.id, {
      id,
      title: `Track ${id}`,
      artist: 'Band',
      duration: 180,
      thumbnailUrl: '',
    });
  }

  api.getAudioStream = async (id) => {
    if (id === 'r1_bad1' || id === 'r1_bad2') {
      throw makeRealUnavailableError();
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
    await playPlaylistByName(tree.root, 'Repro 1 Cellular');
    await actAsync(async () =>
      until(
        () => mockPlayer.queue.map((t) => t.id).join(',') === 'r1_a,r1_d,r1_e',
        'r1_d e r1_e devem entrar na fila mesmo com bad1 e bad2 lançando MediaProviderUnavailableError'
      )
    );
  } finally {
    if (tree) await actAsync(async () => tree.unmount());
  }
});

test('Repro 2 (Wi-Fi): [a,bad1,bad2,bad3,bad4,d,e] com MediaProviderUnavailableError real termina em [a,d,e]', async () => {
  AppModule.setPlaylistRemainderRetryDelayForTest(15);
  netInfoMock.__emitNetInfoState({
    type: 'wifi',
    isConnected: true,
    isInternetReachable: true,
  });
  networkStatus.startNetworkMonitor();

  const pl = await createPlaylist('Repro 2 WiFi');
  for (const id of ['r2_a', 'r2_bad1', 'r2_bad2', 'r2_bad3', 'r2_bad4', 'r2_d', 'r2_e']) {
    await addTrackToPlaylist(pl.id, {
      id,
      title: `Track ${id}`,
      artist: 'Band',
      duration: 180,
      thumbnailUrl: '',
    });
  }

  api.getAudioStream = async (id) => {
    if (id.startsWith('r2_bad')) {
      throw makeRealUnavailableError();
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
    await playPlaylistByName(tree.root, 'Repro 2 WiFi');
    await actAsync(async () =>
      until(
        () => mockPlayer.queue.map((t) => t.id).join(',') === 'r2_a,r2_d,r2_e',
        'r2_d e r2_e devem entrar em Wi-Fi (lote=4) mesmo com 4 faixas indisponíveis'
      )
    );
  } finally {
    if (tree) await actAsync(async () => tree.unmount());
  }
});

test('Repro 3: [a,bad1] com MediaProviderUnavailableError real + PlaybackQueueEnded libera rádio e toca', async () => {
  AppModule.setPlaylistRemainderRetryDelayForTest(15);
  AppModule.setAwaitingNextTrackRetryDelayForTest(15);

  const pl = await createPlaylist('Repro 3 Radio Fallback');
  for (const id of ['r3_a', 'r3_bad1']) {
    await addTrackToPlaylist(pl.id, {
      id,
      title: `Track ${id}`,
      artist: 'Band',
      duration: 180,
      thumbnailUrl: '',
    });
  }

  api.getTrackRadio = async () => ({
    seedId: 'r3_a',
    title: 'Radio',
    tracks: [makeTrack('r3_radio_1', 'Radio Track 1')],
  });
  api.getRelatedTracks = async () => [];
  api.getAudioStream = async (id) => {
    if (id === 'r3_bad1') {
      throw makeRealUnavailableError();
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
    await playPlaylistByName(tree.root, 'Repro 3 Radio Fallback');
    await actAsync(async () => new Promise((r) => setTimeout(r, 40)));

    await actAsync(async () => {
      mockPlayer.state = State.Ended;
      mockPlayer.emit(Event.PlaybackState, { state: State.Ended });
      mockPlayer.emit(Event.PlaybackQueueEnded, { track: 0, position: 180 });
    });

    await actAsync(async () =>
      until(
        () => mockPlayer.getActiveTrack()?.id === 'r3_radio_1' && mockPlayer.state === State.Playing,
        'rádio deve entrar e tocar quando a única faixa restante da playlist é indisponível'
      )
    );
  } finally {
    if (tree) await actAsync(async () => tree.unmount());
  }
});

test('Repro 4: [a,bad1] com HTTP 503 permanente + PlaybackQueueEnded esgota limite por faixa e libera rádio dentro das 5 tentativas', async () => {
  AppModule.setPlaylistRemainderRetryDelayForTest(15);
  AppModule.setAwaitingNextTrackRetryDelayForTest(20);

  const pl = await createPlaylist('Repro 4 503 Permanente');
  for (const id of ['r4_a', 'r4_bad1']) {
    await addTrackToPlaylist(pl.id, {
      id,
      title: `Track ${id}`,
      artist: 'Band',
      duration: 180,
      thumbnailUrl: '',
    });
  }

  let bad1Attempts = 0;
  api.getTrackRadio = async () => ({
    seedId: 'r4_a',
    title: 'Radio',
    tracks: [makeTrack('r4_radio_1', 'Radio Fallback 503')],
  });
  api.getRelatedTracks = async () => [];
  api.getAudioStream = async (id) => {
    if (id === 'r4_bad1') {
      bad1Attempts += 1;
      throw new Error('HTTP 503 Service Unavailable');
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
    await playPlaylistByName(tree.root, 'Repro 4 503 Permanente');

    // Dispara PlaybackQueueEnded imediatamente enquanto r4_bad1 está falhando com 503
    await actAsync(async () => {
      mockPlayer.state = State.Ended;
      mockPlayer.emit(Event.PlaybackState, { state: State.Ended });
      mockPlayer.emit(Event.PlaybackQueueEnded, { track: 0, position: 180 });
    });

    await actAsync(async () =>
      until(
        () => mockPlayer.getActiveTrack()?.id === 'r4_radio_1' && mockPlayer.state === State.Playing,
        'após tentativas limitadas em 503 permanente, a rádio deve entrar e tocar'
      )
    );
    assert.ok(bad1Attempts >= 2 && bad1Attempts <= 5, `tentativas em bad1 devem ser limitadas (recebeu ${bad1Attempts})`);
  } finally {
    if (tree) await actAsync(async () => tree.unmount());
  }
});

test('Classificação: LOGIN_REQUIRED, 403 e 429 dentro de MediaProviderUnavailableError NÃO são tratados como permanentes', async () => {
  AppModule.setPlaylistRemainderRetryDelayForTest(15);
  const pl = await createPlaylist('Nao Permanentes');
  for (const id of ['np_a', 'np_login', 'np_403', 'np_429']) {
    await addTrackToPlaylist(pl.id, {
      id,
      title: `Track ${id}`,
      artist: 'Band',
      duration: 180,
      thumbnailUrl: '',
    });
  }

  let failTransient = true;
  api.getAudioStream = async (id) => {
    if (failTransient && id !== 'np_a') {
      if (id === 'np_login') {
        throw new MediaProviderUnavailableError({
          'innertube-visionos': 'Status do player InnerTube: LOGIN_REQUIRED (Sign in to confirm)',
          'piped': 'HTTP 500: Server Error',
        });
      }
      if (id === 'np_403') {
        throw new MediaProviderUnavailableError({
          'innertube-visionos': 'HTTP 403 Forbidden',
        });
      }
      throw new MediaProviderUnavailableError({
        'innertube-visionos': 'HTTP 429 Too Many Requests',
      });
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
    await playPlaylistByName(tree.root, 'Nao Permanentes');
    // Espera os retries rápidos esgotarem e moverem para reconnectOnlyTracks (sem descartar!)
    await actAsync(async () => new Promise((r) => setTimeout(r, 150)));
    assert.deepStrictEqual(mockPlayer.queue.map((t) => t.id), ['np_a']);

    // Após reconexão real, todas as 3 faixas devem ser tentadas novamente e entrar na fila
    netInfoMock.__emitNetInfoState({ isConnected: false, isInternetReachable: false, type: 'none' });
    await actAsync(async () => until(() => networkStatus.isCurrentlyOffline(), 'ficou offline'));
    failTransient = false;
    await actAsync(async () => {
      netInfoMock.__emitNetInfoState({ isConnected: true, isInternetReachable: true, type: 'wifi' });
    });

    await actAsync(async () =>
      until(() => mockPlayer.queue.length === 4, 'faixas com LOGIN_REQUIRED/403/429 devem entrar na reconexão')
    );
    assert.deepStrictEqual(
      mockPlayer.queue.map((t) => t.id),
      ['np_a', 'np_login', 'np_403', 'np_429']
    );
  } finally {
    if (tree) await actAsync(async () => tree.unmount());
  }
});

test('Queda geral em playlist de 50 faixas: limita requisições durante a falha e enfileira todas em ordem após reconexão', async () => {
  AppModule.setPlaylistRemainderRetryDelayForTest(20);
  netInfoMock.__emitNetInfoState({
    type: 'wifi',
    isConnected: true,
    isInternetReachable: true,
  });
  networkStatus.startNetworkMonitor();

  const pl = await createPlaylist('Playlist 50 Faixas');
  const expectedIds = [];
  for (let i = 0; i < 50; i += 1) {
    const id = `pl50_${String(i).padStart(2, '0')}`;
    expectedIds.push(id);
    await addTrackToPlaylist(pl.id, {
      id,
      title: `Track ${id}`,
      artist: 'Band',
      duration: 180,
      thumbnailUrl: '',
    });
  }

  let outage = true;
  let requestsDuringOutage = 0;
  api.getAudioStream = async (id) => {
    if (outage && id !== 'pl50_00') {
      requestsDuringOutage += 1;
      throw new Error('Network request failed');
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
    await playPlaylistByName(tree.root, 'Playlist 50 Faixas');

    // Aguarda todas as sondagens limitadas terminarem (3 retries de 20ms)
    await actAsync(async () => new Promise((r) => setTimeout(r, 220)));
    const countAfterRetries = requestsDuringOutage;
    // Aguarda mais um pouco para provar que parou de sondar (sem laço infinito)
    await actAsync(async () => new Promise((r) => setTimeout(r, 80)));

    assert.strictEqual(
      requestsDuringOutage,
      countAfterRetries,
      'sondagem durante queda geral deve parar após o limite de retries'
    );
    assert.ok(
      requestsDuringOutage <= 32,
      `requisições durante queda geral em 50 faixas devem ser limitadas (disparou ${requestsDuringOutage})`
    );
    assert.deepStrictEqual(mockPlayer.queue.map((t) => t.id), ['pl50_00']);

    // Rede cai de vez e volta -> todas as 50 faixas devem entrar em ordem e sem duplicatas!
    netInfoMock.__emitNetInfoState({ isConnected: false, isInternetReachable: false, type: 'none' });
    await actAsync(async () => until(() => networkStatus.isCurrentlyOffline(), 'ficou offline'));
    outage = false;
    await actAsync(async () => {
      netInfoMock.__emitNetInfoState({ isConnected: true, isInternetReachable: true, type: 'wifi' });
    });

    await actAsync(async () =>
      until(() => mockPlayer.queue.length === 50, 'todas as 50 faixas devem entrar após reconexão')
    );
    assert.deepStrictEqual(
      mockPlayer.queue.map((t) => t.id),
      expectedIds,
      'todas as 50 faixas devem estar na ordem original e sem duplicatas'
    );
  } finally {
    if (tree) await actAsync(async () => tree.unmount());
  }
});

test('Avanço sem depender só de mensagem: 6 faixas com MediaProviderUnavailableError ambíguo (502/Timeout) em cellular ainda alcançam d e e', async () => {
  AppModule.setPlaylistRemainderRetryDelayForTest(15);
  netInfoMock.__emitNetInfoState({
    type: 'cellular',
    isConnected: true,
    isInternetReachable: true,
    details: { cellularGeneration: '5g' },
  });
  networkStatus.startNetworkMonitor();

  const pl = await createPlaylist('Sondagem Untried First');
  const ids = ['uf_a', 'uf_b1', 'uf_b2', 'uf_b3', 'uf_b4', 'uf_b5', 'uf_b6', 'uf_d', 'uf_e'];
  for (const id of ids) {
    await addTrackToPlaylist(pl.id, {
      id,
      title: `Track ${id}`,
      artist: 'Band',
      duration: 180,
      thumbnailUrl: '',
    });
  }

  api.getAudioStream = async (id) => {
    if (id.startsWith('uf_b')) {
      throw new MediaProviderUnavailableError({
        'innertube-visionos': 'HTTP 502 Bad Gateway',
        'piped-fallback': 'Request timeout',
      });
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
    await playPlaylistByName(tree.root, 'Sondagem Untried First');

    await actAsync(async () =>
      until(
        () => mockPlayer.queue.map((t) => t.id).join(',') === 'uf_a,uf_d,uf_e',
        'mesmo com 3 lotes seguidos falhando por erro temporário ambíguo, retry começa pelas não tentadas e alcança d e e'
      )
    );
  } finally {
    if (tree) await actAsync(async () => tree.unmount());
  }
});

