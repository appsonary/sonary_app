// tests/resilience_final_round.test.js
// Testes TDD para a rodada final de 5 defeitos de resiliência de reprodução.
const test = require('node:test');
const assert = require('node:assert');
const React = require('react');
const renderer = require('react-test-renderer');
const { AppState, NativeEventEmitter, NativeModules } = require('react-native');
const AppModule = require('../App');
const App = AppModule.default;
const api = require('../services/api');
const player = require('../services/player');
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
  if (typeof AppModule.setAwaitingNextTrackRetryDelayForTest === 'function') {
    AppModule.setAwaitingNextTrackRetryDelayForTest(null);
  }
  AppState.currentState = 'active';
});

test('Item 1a: AppState background -> active enquanto playlist [a,b,c,d] resolve não injeta rádio no meio', async () => {
  const pl = await createPlaylist('Playlist Sem Radio 1A');
  for (const id of ['pl1a_a', 'pl1a_b', 'pl1a_c', 'pl1a_d']) {
    await addTrackToPlaylist(pl.id, {
      id,
      title: `Track ${id}`,
      artist: 'Band',
      duration: 180,
      thumbnailUrl: '',
    });
  }

  let radioCalls = 0;
  api.getTrackRadio = async () => {
    radioCalls += 1;
    return {
      seedId: 'pl1a_a',
      title: 'Radio',
      tracks: [
        makeTrack('rad_1'),
        makeTrack('rad_2'),
        makeTrack('rad_3'),
        makeTrack('rad_4'),
        makeTrack('rad_5'),
      ],
    };
  };
  api.getRelatedTracks = async () => [];

  const pendingResolvers = [];
  api.getAudioStream = async (id) => {
    if (id !== 'pl1a_a') {
      await new Promise((resolve) => pendingResolvers.push({ id, resolve }));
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
    await actAsync(async () => findButtonByText(root, 'Playlists').props.onPress());
    const plCard = root.findAll(
      (n) => n.type === 'TouchableOpacity' && getAllText(n).includes('Playlist Sem Radio 1A')
    )[0];
    await actAsync(async () => plCard.props.onPress());
    const playAllBtn = root.findAll(
      (n) => n.type === 'TouchableOpacity' && getAllText(n).includes('Tocar')
    )[0];
    await actAsync(async () => playAllBtn.props.onPress());

    // Aguarda b, c, d começarem a resolver
    await until(() => pendingResolvers.length >= 2, 'faixas restantes da playlist em resolução');

    // Simula bloquear/desbloquear (background -> active) enquanto b, c, d ainda resolvem
    await actAsync(async () => {
      AppState.currentState = 'background';
      appStateListeners.forEach((cb) => cb('background'));
    });
    await actAsync(async () => {
      AppState.currentState = 'active';
      appStateListeners.forEach((cb) => cb('active'));
    });
    await actAsync(async () => new Promise((r) => setTimeout(r, 30)));

    // Libera resolução de b, c, d
    while (pendingResolvers.length > 0) {
      pendingResolvers.shift().resolve();
    }

    await actAsync(async () =>
      until(() => mockPlayer.queue.length >= 4, 'todas as 4 faixas da playlist na fila')
    );
    await actAsync(async () => new Promise((r) => setTimeout(r, 30)));

    assert.strictEqual(radioCalls, 0, 'getTrackRadio não deve ser chamado enquanto a playlist está resolvendo');
    assert.deepStrictEqual(
      mockPlayer.queue.map((t) => t.id),
      ['pl1a_a', 'pl1a_b', 'pl1a_c', 'pl1a_d']
    );
  } finally {
    while (pendingResolvers.length > 0) pendingResolvers.shift().resolve();
    if (tree) await actAsync(async () => tree.unmount());
    AppState.addEventListener = origAddListener;
  }
});

test('Item 1b: PlaybackQueueEnded enquanto playlist [a,b,c,d] resolve não chama rádio e avança para b assim que entra', async () => {
  netInfoMock.__emitNetInfoState({
    type: 'cellular',
    isConnected: true,
    isInternetReachable: true,
    details: { cellularGeneration: '5g' },
  });
  networkStatus.startNetworkMonitor();

  const pl = await createPlaylist('Playlist Sem Radio 1B');
  for (const id of ['pl1b_a', 'pl1b_b', 'pl1b_c', 'pl1b_d']) {
    await addTrackToPlaylist(pl.id, {
      id,
      title: `Track ${id}`,
      artist: 'Band',
      duration: 180,
      thumbnailUrl: '',
    });
  }

  let radioCalls = 0;
  api.getTrackRadio = async () => {
    radioCalls += 1;
    return {
      seedId: 'pl1b_a',
      title: 'Radio',
      tracks: [makeTrack('rad_b1'), makeTrack('rad_b2')],
    };
  };
  api.getRelatedTracks = async () => [];

  const resolversById = new Map();
  api.getAudioStream = async (id) => {
    if (id !== 'pl1b_a') {
      await new Promise((resolve) => resolversById.set(id, resolve));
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
      (n) => n.type === 'TouchableOpacity' && getAllText(n).includes('Playlist Sem Radio 1B')
    )[0];
    await actAsync(async () => plCard.props.onPress());
    const playAllBtn = root.findAll(
      (n) => n.type === 'TouchableOpacity' && getAllText(n).includes('Tocar')
    )[0];
    await actAsync(async () => playAllBtn.props.onPress());

    // Lote 1 em cellular = [pl1b_b, pl1b_c]
    await until(() => resolversById.has('pl1b_b') && resolversById.has('pl1b_c'), 'lote 1 em resolução');

    // Faixa a termina antes de b/c terminarem de resolver
    await actAsync(async () => {
      mockPlayer.state = State.Ended;
      mockPlayer.emit(Event.PlaybackState, { state: State.Ended });
      mockPlayer.emit(Event.PlaybackQueueEnded, { track: 0, position: 180 });
    });
    await actAsync(async () => new Promise((r) => setTimeout(r, 25)));
    assert.strictEqual(radioCalls, 0, 'Rádio não pode entrar enquanto b e c ainda estão resolvendo');

    // Libera b e c (d ainda nem resolveu) -> deve avançar para b imediatamente
    resolversById.get('pl1b_b')();
    resolversById.get('pl1b_c')();
    await actAsync(async () =>
      until(
        () => mockPlayer.getActiveTrack()?.id === 'pl1b_b' && mockPlayer.state === State.Playing,
        'deve avançar para pl1b_b assim que ela entrar'
      )
    );

    // Libera d e valida fila final
    await until(() => resolversById.has('pl1b_d'), 'pl1b_d iniciada');
    resolversById.get('pl1b_d')();
    await actAsync(async () =>
      until(() => mockPlayer.queue.length === 4, 'pl1b_d adicionada à fila')
    );

    assert.strictEqual(radioCalls, 0);
    assert.deepStrictEqual(
      mockPlayer.queue.map((t) => t.id),
      ['pl1b_a', 'pl1b_b', 'pl1b_c', 'pl1b_d']
    );
  } finally {
    for (const r of resolversById.values()) r();
    if (tree) await actAsync(async () => tree.unmount());
  }
});

test('Item 2: replay da última faixa após PlaybackQueueEnded offline não é interrompido ao reconectar (próxima só entra na fila)', async () => {
  api.searchTracks = async () => [makeTrack('last_2', 'Last Track 2')];
  let failInitialRadio = true;
  api.getTrackRadio = async () => {
    if (failInitialRadio || networkStatus.isCurrentlyOffline()) {
      throw new Error('Offline');
    }
    return {
      seedId: 'last_2',
      title: 'Radio',
      tracks: [makeTrack('next_2', 'Next After Replay')],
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
    netInfoMock.__emitNetInfoState({ isConnected: true, isInternetReachable: true, type: 'wifi' });
    networkStatus.startNetworkMonitor();

    await actAsync(async () => findInputByPlaceholder(root, 'Buscar faixas').props.onChangeText('last'));
    await actAsync(async () => findSearchActionButton(root).props.onPress());
    const card = root.findAll(
      (n) => n.type === 'TouchableOpacity' && getAllText(n).includes('Last Track 2')
    )[0];
    await actAsync(async () => card.props.onPress());
    failInitialRadio = false;
    assert.deepStrictEqual(mockPlayer.queue.map((t) => t.id), ['last_2']);

    // Fica offline e última faixa termina
    netInfoMock.__emitNetInfoState({ isConnected: false, isInternetReachable: false, type: 'none' });
    await actAsync(async () => until(() => networkStatus.isCurrentlyOffline(), 'ficou offline'));
    await actAsync(async () => {
      mockPlayer.state = State.Ended;
      mockPlayer.emit(Event.PlaybackState, { state: State.Ended });
      mockPlayer.emit(Event.PlaybackQueueEnded, { track: 0, position: 200 });
    });

    // Evento Playing atrasado (anterior ao fim da fila) enquanto estado real continua Ended não limpa espera
    await actAsync(async () => {
      mockPlayer.emit(Event.PlaybackState, { state: State.Playing });
    });
    assert.strictEqual(mockPlayer.state, State.Ended);

    // Usuário volta a barra (ex.: RemoteSeek na notificação) e toca a mesma faixa novamente
    await actAsync(async () => {
      mockPlayer.emit(Event.RemoteSeek, { position: 10 });
      await player.seekTo(10);
      await player.resumePlayer();
    });
    assert.strictEqual(mockPlayer.getActiveTrack()?.id, 'last_2');
    assert.strictEqual(mockPlayer.state, State.Playing);

    // Rede retorna -> next_2 deve entrar na fila, mas last_2 NÃO pode ser interrompida!
    await actAsync(async () => {
      netInfoMock.__emitNetInfoState({ isConnected: true, isInternetReachable: true, type: 'wifi' });
    });
    await actAsync(async () =>
      until(() => mockPlayer.queue.some((t) => t.id === 'next_2'), 'next_2 adicionada à fila')
    );
    await actAsync(async () => new Promise((r) => setTimeout(r, 40)));

    assert.strictEqual(
      mockPlayer.getActiveTrack()?.id,
      'last_2',
      'Replay em andamento não pode ser pulado quando a rede retorna'
    );
    assert.strictEqual(mockPlayer.state, State.Playing);
    assert.deepStrictEqual(mockPlayer.queue.map((t) => t.id), ['last_2', 'next_2']);
  } finally {
    if (tree) await actAsync(async () => tree.unmount());
  }
});

test('Item 3: PlaybackQueueEnded com erro transitório reagenda via backgroundTimer, avança ao recuperar e cancela sem sobrar timer ao pausar', async () => {
  assert.strictEqual(
    typeof AppModule.setAwaitingNextTrackRetryDelayForTest,
    'function',
    'App deve expor setAwaitingNextTrackRetryDelayForTest'
  );
  AppModule.setAwaitingNextTrackRetryDelayForTest(2000);

  const activeTimers = new Map();
  NativeModules.SonaryStreamProxy = {
    scheduleTimer: (id, delayMs) => activeTimers.set(id, delayMs),
    cancelTimer: (id) => activeTimers.delete(id),
    cancelAllTimers: () => activeTimers.clear(),
    addListener: () => {},
    removeListeners: () => {},
  };
  backgroundTimer.resetBackgroundTimerForTest();

  let radioAttempts = 0;
  let forceAlwaysFail = false;
  api.searchTracks = async () => [makeTrack('end_3', 'End Track 3')];
  api.getTrackRadio = async () => {
    radioAttempts += 1;
    // 1ª chamada: logo após selecionar a faixa; 2ª chamada: no PlaybackQueueEnded -> ambas falham
    if (forceAlwaysFail || radioAttempts <= 2) {
      throw new Error('Network request failed');
    }
    return {
      seedId: 'end_3',
      title: 'Radio',
      tracks: [makeTrack('retry_next_3', 'Recovered Next 3')],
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
    await actAsync(async () => findInputByPlaceholder(root, 'Buscar faixas').props.onChangeText('end'));
    await actAsync(async () => findSearchActionButton(root).props.onPress());
    const card = root.findAll(
      (n) => n.type === 'TouchableOpacity' && getAllText(n).includes('End Track 3')
    )[0];
    await actAsync(async () => card.props.onPress());

    // Parte A: PlaybackQueueEnded falha 1x sem passar por offline -> agenda retry via backgroundTimer
    await actAsync(async () => {
      mockPlayer.state = State.Ended;
      mockPlayer.emit(Event.PlaybackState, { state: State.Ended });
      mockPlayer.emit(Event.PlaybackQueueEnded, { track: 0, position: 200 });
    });

    await until(() => activeTimers.size === 1, 'deve agendar exatamente 1 backgroundTimer de retry');
    const [retryTimerId] = Array.from(activeTimers.keys());
    activeTimers.delete(retryTimerId);

    // Dispara o timer nativo -> 3ª tentativa de getTrackRadio funciona e avança!
    await actAsync(async () => {
      NativeEventEmitter.__emit('SonaryBackgroundTimerFired', { timerId: retryTimerId });
    });
    await actAsync(async () =>
      until(
        () => mockPlayer.getActiveTrack()?.id === 'retry_next_3' && mockPlayer.state === State.Playing,
        'retry do fim da fila deve preencher e avançar automaticamente'
      )
    );
    assert.strictEqual(activeTimers.size, 0, 'nenhum timer de retry deve sobrar após avanço bem-sucedido');

    // Parte B: Novo fim de fila falhando -> usuário PAUSA -> timer é cancelado e não sobra nenhum ativo
    forceAlwaysFail = true;
    await actAsync(async () => {
      mockPlayer.state = State.Ended;
      mockPlayer.emit(Event.PlaybackState, { state: State.Ended });
      mockPlayer.emit(Event.PlaybackQueueEnded, { track: 1, position: 200 });
    });
    await until(() => activeTimers.size === 1, 'timer agendado após falha no novo fim de fila');

    await actAsync(async () => player.pausePlayer());
    assert.strictEqual(activeTimers.size, 0, 'pausa deve cancelar o timer de fim de fila sem deixar sobras');
  } finally {
    if (tree) await actAsync(async () => tree.unmount());
  }
});

test('Item 4a+4b: se timer de debounce offline nunca dispara em background, retorno após prazo emite offline -> online (reconnected: true)', () => {
  const scheduled = [];
  NativeModules.SonaryStreamProxy = {
    scheduleTimer: (id, delayMs) => scheduled.push({ id, delayMs }),
    cancelTimer: () => {},
    cancelAllTimers: () => {},
    addListener: () => {},
    removeListeners: () => {},
  };
  backgroundTimer.resetBackgroundTimerForTest();

  const snapshots = [];
  const unsub = networkStatus.subscribeNetworkStatus((snap) => snapshots.push(snap));

  const origNow = Date.now;
  let fakeNow = 10_000;
  Date.now = () => fakeNow;
  try {
    // Desconecta -> agenda debounce via scheduleBackgroundTimer, mas simulamos que o timer NUNCA dispara
    netInfoMock.__emitNetInfoState({ isConnected: false, isInternetReachable: false, type: 'none' });
    assert.ok(
      scheduled.some((s) => s.delayMs === networkStatus.OFFLINE_DEBOUNCE_MS),
      'debounce de offline deve usar scheduleBackgroundTimer'
    );
    assert.strictEqual(networkStatus.getNetworkStatus(), 'online');

    // Passa mais que OFFLINE_DEBOUNCE_MS com a tela bloqueada e o timer nunca disparou
    fakeNow += networkStatus.OFFLINE_DEBOUNCE_MS + 500;
    netInfoMock.__emitNetInfoState({ isConnected: true, isInternetReachable: true, type: 'cellular' });

    assert.strictEqual(networkStatus.getNetworkStatus(), 'online');
    assert.ok(
      snapshots.some((s) => s.status === 'offline'),
      'deve emitir transição offline antes de online'
    );
    const last = snapshots[snapshots.length - 1];
    assert.strictEqual(last.status, 'online');
    assert.strictEqual(last.reconnected, true, 'deve emitir reconnected: true ao voltar após o prazo do debounce');
  } finally {
    Date.now = origNow;
    unsub();
  }
});

test('Item 4c: NetInfo desconectado -> PlaybackError -> tentativas esgotadas -> NetInfo conectado antes do debounce disparar retoma sem toast nem banner', async () => {
  AppModule.setInterruptedRetryDelayForTest(10);

  // Intercepta scheduleTimer: deixa timers curtos (<=100ms, retry do teste) dispararem, mas NUNCA dispara o debounce (>=1800ms)
  const neverFiringTimers = new Set();
  NativeModules.SonaryStreamProxy = {
    scheduleTimer: (id, delayMs) => {
      if (delayMs >= networkStatus.OFFLINE_DEBOUNCE_MS) {
        neverFiringTimers.add(id);
        return;
      }
      const t = setTimeout(() => {
        NativeEventEmitter.__emit('SonaryBackgroundTimerFired', { timerId: id });
      }, delayMs);
      t.unref?.();
    },
    cancelTimer: (id) => {
      neverFiringTimers.delete(id);
    },
    cancelAllTimers: () => {
      neverFiringTimers.clear();
    },
    addListener: () => {},
    removeListeners: () => {},
  };
  backgroundTimer.resetBackgroundTimerForTest();

  let streamFails = false;
  let streamSeq = 0;
  api.searchTracks = async () => [makeTrack('bg_4c', 'BG Reconnect 4C')];
  api.getTrackRadio = async () => ({ tracks: [], continuationToken: null });
  api.getRelatedTracks = async () => [];
  api.getAudioStream = async (id) => {
    if (streamFails) {
      throw new Error('Network request failed');
    }
    streamSeq += 1;
    return {
      ...makeTrack(id, 'BG Reconnect 4C'),
      videoId: id,
      streamUrl: `https://cdn.example.com/${id}_v${streamSeq}.m4a`,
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
    netInfoMock.__emitNetInfoState({ isConnected: true, isInternetReachable: true, type: 'cellular' });
    networkStatus.startNetworkMonitor();

    await actAsync(async () => findInputByPlaceholder(root, 'Buscar faixas').props.onChangeText('bg'));
    await actAsync(async () => findSearchActionButton(root).props.onPress());
    const card = root.findAll(
      (n) => n.type === 'TouchableOpacity' && getAllText(n).includes('BG Reconnect 4C')
    )[0];
    await actAsync(async () => card.props.onPress());

    // 1. NetInfo desconecta (debounce nunca dispara) + PlaybackError + retries se esgotam
    streamFails = true;
    netInfoMock.__emitNetInfoState({ isConnected: false, isInternetReachable: false, type: 'none' });
    assert.strictEqual(networkStatus.getNetworkStatus(), 'online');
    await actAsync(async () => {
      mockPlayer.state = State.Error;
      mockPlayer.emit(Event.PlaybackState, { state: State.Error });
      mockPlayer.emit(Event.PlaybackError, {
        code: 'android-io-network-connection-failed',
        message: 'Connection lost',
      });
    });

    // Aguarda todas as tentativas de INTERRUPTED_RETRY_DELAYS_MS se esgotarem
    await actAsync(async () =>
      until(
        () => getAllText(root).includes('Não foi possível retomar a música'),
        'tentativas automáticas esgotadas enquanto preso em erro'
      )
    );
    assert.strictEqual(mockPlayer.state, State.Error);

    // 2. Rede volta ANTES do debounce disparar -> deve retomar silenciosamente (sem banner offline nem toast reconectado)
    streamFails = false;
    await actAsync(async () => {
      netInfoMock.__emitNetInfoState({ isConnected: true, isInternetReachable: true, type: 'cellular' });
    });

    await actAsync(async () =>
      until(() => mockPlayer.state === State.Playing, 'deve retomar automaticamente no retorno real do NetInfo')
    );
    const fullText = getAllText(root);
    assert.ok(!fullText.includes('Conexão restabelecida'), 'oscilação dentro do debounce não deve exibir toast de reconexão');
    assert.ok(!fullText.includes('Você está offline'), 'oscilação dentro do debounce não deve exibir banner offline');
  } finally {
    if (tree) await actAsync(async () => tree.unmount());
  }
});

test('Item 5a: HTTP 503 Service Unavailable não descarta faixas da playlist [a,b,c,d,e]; após reconexão todas entram', async () => {
  AppModule.setPlaylistRemainderRetryDelayForTest(5000);
  const pl = await createPlaylist('Playlist 503');
  for (const id of ['p5_a', 'p5_b', 'p5_c', 'p5_d', 'p5_e']) {
    await addTrackToPlaylist(pl.id, {
      id,
      title: `Track ${id}`,
      artist: 'Band',
      duration: 180,
      thumbnailUrl: '',
    });
  }

  let failWith503 = true;
  api.getAudioStream = async (id) => {
    if (failWith503 && id !== 'p5_a') {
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
    const root = tree.root;
    await actAsync(async () => findButtonByText(root, 'Playlists').props.onPress());
    const plCard = root.findAll(
      (n) => n.type === 'TouchableOpacity' && getAllText(n).includes('Playlist 503')
    )[0];
    await actAsync(async () => plCard.props.onPress());
    const playAllBtn = root.findAll(
      (n) => n.type === 'TouchableOpacity' && getAllText(n).includes('Tocar')
    )[0];
    await actAsync(async () => playAllBtn.props.onPress());
    assert.deepStrictEqual(mockPlayer.queue.map((t) => t.id), ['p5_a']);

    // Rede cai, volta e o serviço 503 normaliza -> b, c, d, e devem TODAS entrar
    netInfoMock.__emitNetInfoState({ isConnected: false, isInternetReachable: false, type: 'none' });
    await actAsync(async () => until(() => networkStatus.isCurrentlyOffline(), 'ficou offline'));
    failWith503 = false;
    await actAsync(async () => {
      netInfoMock.__emitNetInfoState({ isConnected: true, isInternetReachable: true, type: 'wifi' });
    });

    await actAsync(async () =>
      until(() => mockPlayer.queue.length === 5, 'todas as 5 faixas devem entrar após 503 normalizar')
    );
    assert.deepStrictEqual(
      mockPlayer.queue.map((t) => t.id),
      ['p5_a', 'p5_b', 'p5_c', 'p5_d', 'p5_e']
    );
  } finally {
    if (tree) await actAsync(async () => tree.unmount());
  }
});

test('Item 5b: erro genérico desconhecido não bloqueia faixas seguintes, evita loop infinito e tenta de novo na reconexão', async () => {
  AppModule.setPlaylistRemainderRetryDelayForTest(15);
  const pl = await createPlaylist('Playlist Erro Generico');
  for (const id of ['p5u_a', 'p5u_b', 'p5u_c', 'p5u_d', 'p5u_e']) {
    await addTrackToPlaylist(pl.id, {
      id,
      title: `Track ${id}`,
      artist: 'Band',
      duration: 180,
      thumbnailUrl: '',
    });
  }

  let failBC = true;
  const attemptsById = new Map();
  api.getAudioStream = async (id) => {
    attemptsById.set(id, (attemptsById.get(id) || 0) + 1);
    if (failBC && (id === 'p5u_b' || id === 'p5u_c')) {
      throw new Error('Falha ao resolver stream');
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
      (n) => n.type === 'TouchableOpacity' && getAllText(n).includes('Playlist Erro Generico')
    )[0];
    await actAsync(async () => plCard.props.onPress());
    const playAllBtn = root.findAll(
      (n) => n.type === 'TouchableOpacity' && getAllText(n).includes('Tocar')
    )[0];
    await actAsync(async () => playAllBtn.props.onPress());

    // d e e não são bloqueadas por b e c
    await actAsync(async () =>
      until(() => mockPlayer.queue.map((t) => t.id).join(',') === 'p5u_a,p5u_d,p5u_e', 'd e e entram sem bloqueio')
    );

    // Espera os retries rápidos se esgotarem e confirma ausência de loop infinito
    await actAsync(async () => new Promise((r) => setTimeout(r, 120)));
    const bCountAfterStop = attemptsById.get('p5u_b') || 0;
    await actAsync(async () => new Promise((r) => setTimeout(r, 80)));
    assert.strictEqual(attemptsById.get('p5u_b'), bCountAfterStop, 'não deve ficar em loop infinito de retries');

    // Na próxima reconexão, b e c são tentadas novamente e reinseridas na ordem original
    netInfoMock.__emitNetInfoState({ isConnected: false, isInternetReachable: false, type: 'none' });
    await actAsync(async () => until(() => networkStatus.isCurrentlyOffline(), 'offline'));
    failBC = false;
    await actAsync(async () => {
      netInfoMock.__emitNetInfoState({ isConnected: true, isInternetReachable: true, type: 'wifi' });
    });

    await actAsync(async () =>
      until(() => mockPlayer.queue.length === 5, 'b e c devem ser recuperadas na reconexão')
    );
    assert.deepStrictEqual(
      mockPlayer.queue.map((t) => t.id),
      ['p5u_a', 'p5u_b', 'p5u_c', 'p5u_d', 'p5u_e']
    );
  } finally {
    if (tree) await actAsync(async () => tree.unmount());
  }
});
