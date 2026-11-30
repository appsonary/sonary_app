// tests/network_status_and_offline_ui.test.js
const test = require('node:test');
const assert = require('node:assert');
const React = require('react');
const renderer = require('react-test-renderer');
const { StyleSheet } = require('react-native');
const netInfoMock = require('./mocks/netInfoMock');
const { mockPlayer } = require('./mocks/trackPlayerMock');
const {
  OFFLINE_DEBOUNCE_MS,
  OFFLINE_UNAVAILABLE_OPACITY,
  WEAK_ALERT_COOLDOWN_MS,
  WEAK_BUFFERING_THRESHOLD_MS,
  WEAK_SLOW_THRESHOLD_MS,
  getNetworkSnapshot,
  getNetworkStatus,
  reportNetworkSample,
  reportRemoteBuffering,
  startNetworkMonitor,
  subscribeNetworkStatus,
} = require('../services/networkStatus');
const { createHttpClient } = require('../media-provider/infra/httpClient');
const { TOAST_VARIANT_COLORS, ToastBanner } = require('../components/ToastBanner');
const { TrackCard } = require('../components/TrackCard');
const { QuickPicksSection } = require('../components/QuickPicksSection');
const { PlaylistDetailModal } = require('../components/PlaylistDetailModal');
const { DirectLinkResultCard } = require('../components/DirectLinkResultCard');
const NowPlayingModal = require('../components/NowPlayingModal').default;
const App = require('../App').default;
const api = require('../services/api');
const {
  initDatabase,
  createPlaylist,
  addTrackToPlaylist,
  saveDownloadedTrack,
} = require('../services/database');
const {
  actAsync,
  findButtonByText,
  findInputByPlaceholder,
  findSearchActionButton,
  getAllText,
  resetAllMocks,
} = require('./helpers/testUtils');

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test.beforeEach(async () => {
  resetAllMocks();
  await initDatabase();
});

test('ToastBanner: renderiza variantes warning (âmbar) e offline (cinza) com labels corretos', async () => {
  const cases = [
    {
      variant: 'warning',
      color: TOAST_VARIANT_COLORS.warning,
      label: 'Fechar aviso de conexão',
      msg: 'Conexão fraca — o áudio pode demorar para carregar',
    },
    {
      variant: 'offline',
      color: TOAST_VARIANT_COLORS.offline,
      label: 'Fechar aviso sem conexão',
      msg: 'Você está offline',
    },
  ];

  for (const cfg of cases) {
    let dismissed = false;
    let tree;
    await actAsync(async () => {
      tree = renderer.create(
        React.createElement(ToastBanner, {
          message: cfg.msg,
          variant: cfg.variant,
          onDismiss: () => {
            dismissed = true;
          },
        })
      );
    });

    const anchor = tree.root.findByProps({ testID: 'toast-banner' });
    const barView = anchor.find(
      (n) => typeof n.type === 'string' && typeof n.props?.onLayout === 'function'
    );
    const barStyle = StyleSheet.flatten(barView.props.style);
    assert.strictEqual(barStyle.backgroundColor, cfg.color);

    const btn = anchor.find(
      (n) => n.type === 'TouchableOpacity' && n.props.accessibilityLabel === cfg.label
    );
    assert.ok(getAllText(btn).includes(cfg.msg));

    await actAsync(async () => {
      btn.props.onPress();
    });
    assert.strictEqual(dismissed, true);

    await actAsync(async () => {
      tree.unmount();
    });
  }
});

test('NetworkStatus: debounce ignora queda transitória (handoff) e transiciona corretamente offline <-> online', async () => {
  const events = [];
  const unsub = subscribeNetworkStatus((snap) => events.push(snap));

  assert.strictEqual(getNetworkStatus(), 'online');

  // Queda rápida seguida de reconexão antes do debounce -> não deve ir para offline
  netInfoMock.__emitNetInfoState({ isConnected: false, isInternetReachable: false, type: 'none' });
  await sleep(150);
  netInfoMock.__emitNetInfoState({ isConnected: true, isInternetReachable: true, type: 'cellular' });
  await sleep(150);
  assert.strictEqual(getNetworkStatus(), 'online');
  assert.strictEqual(events.length, 0);

  // Queda real mantida além do debounce -> transiciona para offline
  netInfoMock.__emitNetInfoState({ isConnected: false, isInternetReachable: false, type: 'none' });
  await sleep(OFFLINE_DEBOUNCE_MS + 120);
  assert.strictEqual(getNetworkStatus(), 'offline');
  assert.strictEqual(events[events.length - 1].status, 'offline');
  assert.strictEqual(events[events.length - 1].offlineCycleId, 1);

  // Retorno para online -> imediato com reconnected: true
  netInfoMock.__emitNetInfoState({ isConnected: true, isInternetReachable: true, type: 'wifi' });
  assert.strictEqual(getNetworkStatus(), 'online');
  assert.strictEqual(events[events.length - 1].reconnected, true);

  unsub();
});

test('NetworkStatus: detecta conexão fraca por timeout ou 2 requisições lentas e respeita cooldown', async () => {
  const events = [];
  const unsub = subscribeNetworkStatus((snap) => events.push(snap));
  const t0 = 1_000_000;

  // 1 requisição lenta isolada não dispara alerta
  reportNetworkSample({ durationMs: WEAK_SLOW_THRESHOLD_MS + 200 }, t0);
  assert.strictEqual(getNetworkStatus(), 'online');
  assert.strictEqual(getNetworkSnapshot().weakAlertId, 0);

  // 2ª requisição lenta dentro da janela dispara weak + alerta #1
  reportNetworkSample({ durationMs: WEAK_SLOW_THRESHOLD_MS + 500 }, t0 + 2000);
  assert.strictEqual(getNetworkStatus(), 'weak');
  assert.strictEqual(getNetworkSnapshot().weakAlertId, 1);

  // Timeout dentro do cooldown não incrementa weakAlertId
  reportNetworkSample({ durationMs: 10_000, timedOut: true }, t0 + 10_000);
  assert.strictEqual(getNetworkSnapshot().weakAlertId, 1);

  // Timeout após cooldown incrementa weakAlertId para #2
  reportNetworkSample(
    { durationMs: 10_000, timedOut: true },
    t0 + 2000 + WEAK_ALERT_COOLDOWN_MS + 1000
  );
  assert.strictEqual(getNetworkSnapshot().weakAlertId, 2);

  // Requisição rápida restaura status para online
  reportNetworkSample({ durationMs: 320 }, t0 + 2000 + WEAK_ALERT_COOLDOWN_MS + 2000);
  assert.strictEqual(getNetworkStatus(), 'online');

  unsub();
});

test('TrackCard & QuickPicksSection: escurecem faixas não baixadas quando offline e preservam baixadas/locais', async () => {
  // Inicia já offline via NetInfo.fetch()
  netInfoMock.__emitNetInfoState({ isConnected: false, isInternetReachable: false, type: 'none' });
  startNetworkMonitor();
  await sleep(30);
  assert.strictEqual(getNetworkStatus(), 'offline');

  let onlineCardTree;
  let downloadedCardTree;
  let localCardTree;

  await actAsync(async () => {
    onlineCardTree = renderer.create(
      React.createElement(TrackCard, {
        id: 'vid_online_1',
        title: 'Online Only',
        artist: 'Artist A',
        durationText: '3:20',
        isDownloaded: false,
        onPress: () => {},
        onPlayNext: () => {},
      })
    );
    downloadedCardTree = renderer.create(
      React.createElement(TrackCard, {
        id: 'vid_dl_1',
        title: 'Downloaded Song',
        artist: 'Artist B',
        durationText: '2:50',
        isDownloaded: true,
        onPress: () => {},
        onPlayNext: () => {},
      })
    );
    localCardTree = renderer.create(
      React.createElement(TrackCard, {
        id: 'local_123',
        title: 'Device Song',
        artist: 'Artist C',
        durationText: '4:00',
        isDownloaded: false,
        isLocalDevice: true,
        onPress: () => {},
      })
    );
  });

  // Faixa online fica escurecida (opacity 0.42) e com acessibilidade marcada
  const onlineBtn = onlineCardTree.root.findByProps({
    accessibilityLabel: 'Online Only de Artist A (indisponível offline)',
  });
  assert.strictEqual(onlineBtn.props.accessibilityState?.disabled, true);
  const dimmedViews = onlineBtn.findAll(
    (n) => StyleSheet.flatten(n.props?.style)?.opacity === OFFLINE_UNAVAILABLE_OPACITY
  );
  assert.ok(dimmedViews.length >= 2, 'Thumbnail e info da faixa online devem estar escurecidas');

  // Botão de menu 3-pontinhos permanece clicável e sem escurecimento
  const menuBtn = onlineCardTree.root.findByProps({
    accessibilityLabel: 'Mais opções para Online Only',
  });
  assert.notStrictEqual(StyleSheet.flatten(menuBtn.props?.style)?.opacity, OFFLINE_UNAVAILABLE_OPACITY);

  // Faixa baixada e faixa local permanecem sem escurecimento
  const dlBtn = downloadedCardTree.root.findByProps({
    accessibilityLabel: 'Tocar Downloaded Song de Artist B',
  });
  assert.strictEqual(
    dlBtn.findAll((n) => StyleSheet.flatten(n.props?.style)?.opacity === OFFLINE_UNAVAILABLE_OPACITY)
      .length,
    0
  );

  const localBtn = localCardTree.root.findByProps({
    accessibilityLabel: 'Tocar Device Song de Artist C',
  });
  assert.strictEqual(
    localBtn.findAll((n) => StyleSheet.flatten(n.props?.style)?.opacity === OFFLINE_UNAVAILABLE_OPACITY)
      .length,
    0
  );

  // QuickPicksSection também escurece somente faixas não baixadas
  let qpTree;
  await actAsync(async () => {
    qpTree = renderer.create(
      React.createElement(QuickPicksSection, {
        tracks: [
          { id: 'qp_1', title: 'QP Online', artist: 'Art 1', thumbnailUrl: '' },
          { id: 'qp_2', title: 'QP Offline', artist: 'Art 2', thumbnailUrl: '' },
        ],
        downloadedTrackIds: new Set(['qp_2']),
        onSelectTrack: () => {},
      })
    );
  });
  assert.ok(
    qpTree.root.findByProps({ accessibilityLabel: 'QP Online de Art 1 (indisponível offline)' })
  );
  assert.ok(qpTree.root.findByProps({ accessibilityLabel: 'Tocar QP Offline de Art 2' }));

  await actAsync(async () => {
    onlineCardTree.unmount();
    downloadedCardTree.unmount();
    localCardTree.unmount();
    qpTree.unmount();
  });
});

test('PlaylistDetailModal: escurece apenas faixas não baixadas quando offline e restaura ao reconectar', async () => {
  const pl = await createPlaylist('Eletrônica');
  await addTrackToPlaylist(pl.id, {
    id: 'tr_online',
    title: 'Believe Me',
    artist: 'Navos',
    duration: 185,
    thumbnailUrl: '',
  });
  await addTrackToPlaylist(pl.id, {
    id: 'tr_saved',
    title: 'Alive',
    artist: 'Alok',
    duration: 210,
    thumbnailUrl: '',
  });
  await saveDownloadedTrack({
    id: 'tr_saved',
    title: 'Alive',
    artist: 'Alok',
    duration: 210,
    thumbnailUrl: '',
    localUri: 'file:///tracks/tr_saved.m4a',
    downloadedAt: Date.now(),
  });

  netInfoMock.__emitNetInfoState({ isConnected: false, isInternetReachable: false, type: 'none' });
  startNetworkMonitor();
  await sleep(30);

  let tree;
  await actAsync(async () => {
    tree = renderer.create(
      React.createElement(PlaylistDetailModal, {
        visible: true,
        playlistId: pl.id,
        downloadedTrackIds: new Set(['tr_saved']),
        onClose: () => {},
        onPlayTrack: () => {},
        onPlayAll: () => {},
      })
    );
  });

  const onlineRow = tree.root.findByProps({
    accessibilityLabel: 'Believe Me de Navos (indisponível offline)',
  });
  assert.ok(
    onlineRow.findAll(
      (n) => StyleSheet.flatten(n.props?.style)?.opacity === OFFLINE_UNAVAILABLE_OPACITY
    ).length >= 2
  );

  const savedRow = tree.root.findByProps({
    accessibilityLabel: 'Tocar Alive de Alok',
  });
  assert.strictEqual(
    savedRow.findAll(
      (n) => StyleSheet.flatten(n.props?.style)?.opacity === OFFLINE_UNAVAILABLE_OPACITY
    ).length,
    0
  );

  // Ao reconectar, a faixa online volta ao brilho normal imediatamente
  await actAsync(async () => {
    netInfoMock.__emitNetInfoState({ isConnected: true, isInternetReachable: true, type: 'wifi' });
  });
  assert.ok(tree.root.findByProps({ accessibilityLabel: 'Tocar Believe Me de Navos' }));

  await actAsync(async () => {
    tree.unmount();
  });
});

test('App: exibe toast offline fixo, dispensa ao tocar, bloqueia stream ao clicar em faixa online e avisa reconexão', async () => {
  const originalSearch = api.searchTracks;
  const originalGetAudioStream = api.getAudioStream;
  let streamCallCount = 0;

  api.searchTracks = async () => [
    {
      id: 'stream_only_1',
      title: 'Cloud Track',
      artist: 'DJ Cloud',
      duration: 200,
      formattedDuration: '3:20',
      thumbnailUrl: '',
    },
  ];
  api.getAudioStream = async () => {
    streamCallCount += 1;
    throw new Error('Não deveria chamar getAudioStream estando offline');
  };

  let tree;
  try {
    await actAsync(async () => {
      tree = renderer.create(React.createElement(App));
    });

    // Faz busca enquanto online para ter um resultado visível na lista
    const input = findInputByPlaceholder(tree.root, 'Buscar');
    assert.ok(input, 'Campo de busca deve existir');
    await actAsync(async () => {
      input.props.onChangeText('cloud');
    });
    const searchBtn = findSearchActionButton(tree.root);
    await actAsync(async () => {
      searchBtn.props.onPress();
    });

    // Fica offline (aguarda debounce)
    await actAsync(async () => {
      netInfoMock.__emitNetInfoState({
        isConnected: false,
        isInternetReachable: false,
        type: 'none',
      });
      await sleep(OFFLINE_DEBOUNCE_MS + 120);
    });

    // Toast cinza offline deve estar visível
    const offlineBanner = tree.root.findByProps({ testID: 'toast-banner' });
    assert.ok(getAllText(offlineBanner).includes('Você está offline'));
    const dismissBtn = offlineBanner.findByProps({
      accessibilityLabel: 'Fechar aviso sem conexão',
    });

    // Usuário toca para fechar o banner offline
    await actAsync(async () => {
      dismissBtn.props.onPress();
    });
    assert.strictEqual(
      tree.root.findAllByProps({ testID: 'toast-banner' }).length,
      0,
      'Banner offline deve fechar ao tocar'
    );

    // Clicar na faixa online escurecida NÃO chama getAudioStream e reexibe o banner offline
    const dimmedTrackBtns = tree.root.findAllByProps({
      accessibilityLabel: 'Cloud Track de DJ Cloud (indisponível offline)',
    });
    assert.ok(dimmedTrackBtns.length >= 1, 'Faixa online deve estar marcada como indisponível offline');
    await actAsync(async () => {
      dimmedTrackBtns[0].props.onPress();
    });
    assert.strictEqual(streamCallCount, 0);
    const reopenedBanner = tree.root.findByProps({ testID: 'toast-banner' });
    assert.ok(getAllText(reopenedBanner).includes('Você está offline'));

    // Reconexão exibe toast verde "Conexão restabelecida"
    await actAsync(async () => {
      netInfoMock.__emitNetInfoState({
        isConnected: true,
        isInternetReachable: true,
        type: 'wifi',
      });
    });
    const reconnectedBanner = tree.root.findByProps({ testID: 'toast-banner' });
    assert.ok(getAllText(reconnectedBanner).includes('Conexão restabelecida'));
  } finally {
    api.searchTracks = originalSearch;
    api.getAudioStream = originalGetAudioStream;
    if (tree) {
      await actAsync(async () => {
        tree.unmount();
      });
    }
  }
});

test('NetworkStatus: isInternetReachable=null no cold start não marca offline; 2G marca weak e troca para Wi-Fi restaura online', async () => {
  const events = [];
  netInfoMock.__emitNetInfoState({
    isConnected: true,
    isInternetReachable: null,
    type: 'wifi',
    details: { cellularGeneration: null },
  });
  const unsub = subscribeNetworkStatus((snap) => events.push(snap));
  await sleep(20);
  assert.strictEqual(getNetworkStatus(), 'online', 'isInternetReachable=null não deve causar falso positivo offline');

  netInfoMock.__emitNetInfoState({
    isConnected: true,
    isInternetReachable: true,
    type: 'cellular',
    details: { cellularGeneration: '2g' },
  });
  assert.strictEqual(getNetworkStatus(), 'weak');
  assert.strictEqual(getNetworkSnapshot().weakAlertId, 1);

  // Troca de 2G para Wi-Fi deve restaurar imediatamente para online (sem reconnected=true)
  netInfoMock.__emitNetInfoState({
    isConnected: true,
    isInternetReachable: true,
    type: 'wifi',
    details: { cellularGeneration: null },
  });
  assert.strictEqual(getNetworkStatus(), 'online');
  assert.strictEqual(events[events.length - 1].reconnected, false);

  unsub();
});

test('NetworkStatus: reportRemoteBuffering marca weak após 7s contínuos e cancela quando interrompido antes', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    reportRemoteBuffering(true);
    t.mock.timers.tick(WEAK_BUFFERING_THRESHOLD_MS - 100);
    assert.strictEqual(getNetworkStatus(), 'online');

    // Buffering encerrado antes dos 7s cancela o alerta
    reportRemoteBuffering(false);
    t.mock.timers.tick(1000);
    assert.strictEqual(getNetworkStatus(), 'online');
    assert.strictEqual(getNetworkSnapshot().weakAlertId, 0);

    // Buffering contínuo >= 7s dispara weak
    reportRemoteBuffering(true);
    t.mock.timers.tick(WEAK_BUFFERING_THRESHOLD_MS);
    assert.strictEqual(getNetworkStatus(), 'weak');
    assert.strictEqual(getNetworkSnapshot().weakAlertId, 1);
  } finally {
    reportRemoteBuffering(false);
    t.mock.timers.reset();
  }
});

test('HttpClient + ProviderBootstrap: timeout via AbortController reporta conexão fraca automaticamente', async (t) => {
  const originalFetch = global.fetch;
  // Fake timers evitam que o timeoutId.unref() do HttpClient encerre o event loop no Node 22 antes do abort
  t.mock.timers.enable({ apis: ['setTimeout'] });
  global.fetch = (_url, init) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        const err = new Error('Aborted');
        err.name = 'AbortError';
        reject(err);
      });
    });

  try {
    const client = createHttpClient(25);
    const rejectionCheck = assert.rejects(() => client.fetch('https://example.test/timeout'), {
      name: 'AbortError',
    });
    t.mock.timers.tick(25);
    await rejectionCheck;
    assert.strictEqual(getNetworkStatus(), 'weak');
    assert.strictEqual(getNetworkSnapshot().weakAlertId, 1);
  } finally {
    t.mock.timers.reset();
    global.fetch = originalFetch;
  }
});

test('NowPlayingModal & DirectLinkResultCard: escurecem apenas itens remotos não baixados com acessibilidade e preservam baixados/locais', async () => {
  netInfoMock.__emitNetInfoState({ isConnected: false, isInternetReachable: false, type: 'none' });
  startNetworkMonitor();
  await sleep(30);
  assert.strictEqual(getNetworkStatus(), 'offline');

  const activeLocalTrack = {
    id: 'active_dl',
    url: 'file:///tracks/active_dl.m4a',
    title: 'Active Offline',
    artist: 'Artist 0',
    duration: 200,
  };
  const queueTracks = [
    {
      id: 'q_remote',
      url: 'https://stream.example/q_remote.m4a',
      title: 'Remote Queue',
      artist: 'Artist 1',
      duration: 180,
    },
    {
      id: 'q_dl',
      url: 'https://stream.example/q_dl.m4a',
      title: 'Downloaded Queue',
      artist: 'Artist 2',
      duration: 190,
    },
    {
      id: 'q_local',
      url: 'file:///tracks/q_local.m4a',
      title: 'Local Queue',
      artist: 'Artist 3',
      duration: 210,
    },
  ];
  const relatedTracks = [
    {
      id: 'rel_remote',
      title: 'Rel Remote',
      artist: 'Artist R1',
      duration: 200,
      formattedDuration: '3:20',
      thumbnailUrl: '',
    },
    {
      id: 'rel_dl',
      title: 'Rel Downloaded',
      artist: 'Artist R2',
      duration: 210,
      formattedDuration: '3:30',
      thumbnailUrl: '',
    },
  ];

  let modalTree;
  let directOnlineTree;
  let directDownloadedTree;

  try {
    await actAsync(async () => {
      modalTree = renderer.create(
        React.createElement(NowPlayingModal, {
          visible: true,
          onClose: () => {},
          track: activeLocalTrack,
          isPlaying: true,
          isBuffering: false,
          onTogglePlay: () => {},
          onSkipNext: () => {},
          onSkipPrevious: () => {},
          queue: queueTracks,
          relatedTracks,
          downloadedTrackIds: new Set(['q_dl', 'rel_dl']),
          onSelectQueueTrack: () => {},
          onPlayRelatedTrack: () => {},
        })
      );
      directOnlineTree = renderer.create(
        React.createElement(DirectLinkResultCard, {
          track: {
            id: 'dl_online',
            title: 'Direct Cloud',
            artist: 'Direct Artist',
            duration: 180,
            formattedDuration: '3:00',
            thumbnailUrl: '',
          },
          isActive: false,
          isPlaying: false,
          isDownloaded: false,
          isDownloading: false,
          isQueued: false,
          downloadProgress: 0,
          onPlay: () => {},
          onTogglePlay: () => {},
          onPlayNext: () => {},
          onAddToPlaylist: () => {},
          onDownload: () => {},
        })
      );
      directDownloadedTree = renderer.create(
        React.createElement(DirectLinkResultCard, {
          track: {
            id: 'dl_saved',
            title: 'Direct Saved',
            artist: 'Direct Artist',
            duration: 180,
            formattedDuration: '3:00',
            thumbnailUrl: '',
          },
          isActive: false,
          isPlaying: false,
          isDownloaded: true,
          isDownloading: false,
          isQueued: false,
          downloadProgress: 0,
          onPlay: () => {},
          onTogglePlay: () => {},
          onPlayNext: () => {},
          onAddToPlaylist: () => {},
          onDownload: () => {},
        })
      );
    });

    // Relacionados: apenas não baixada escurece e recebe acessibilidade offline
    const relRemoteBtn = modalTree.root.findByProps({
      accessibilityLabel: 'Rel Remote (indisponível offline)',
    });
    assert.strictEqual(relRemoteBtn.props.accessibilityState?.disabled, true);
    assert.ok(
      relRemoteBtn.findAll(
        (n) => StyleSheet.flatten(n.props?.style)?.opacity === OFFLINE_UNAVAILABLE_OPACITY
      ).length >= 2
    );

    const relDlBtn = modalTree.root.findByProps({
      accessibilityLabel: 'Tocar relacionada Rel Downloaded',
    });
    assert.strictEqual(relDlBtn.props.accessibilityState?.disabled, undefined);
    assert.strictEqual(
      relDlBtn.findAll(
        (n) => StyleSheet.flatten(n.props?.style)?.opacity === OFFLINE_UNAVAILABLE_OPACITY
      ).length,
      0
    );

    // Fila ("A Seguir"): abre sheet da fila e valida os 3 casos
    const openQueueBtn = modalTree.root.find(
      (n) => n.type === 'TouchableOpacity' && n.props?.accessibilityLabel === 'Fila'
    );
    await actAsync(async () => {
      openQueueBtn.props.onPress();
    });

    const qRemoteBtn = modalTree.root.findByProps({
      accessibilityLabel: 'Remote Queue na fila (indisponível offline)',
    });
    assert.strictEqual(qRemoteBtn.props.accessibilityState?.disabled, true);
    assert.ok(
      qRemoteBtn.findAll(
        (n) => StyleSheet.flatten(n.props?.style)?.opacity === OFFLINE_UNAVAILABLE_OPACITY
      ).length >= 2
    );

    const qDlBtn = modalTree.root.findByProps({
      accessibilityLabel: 'Tocar Downloaded Queue na fila',
    });
    assert.strictEqual(
      qDlBtn.findAll(
        (n) => StyleSheet.flatten(n.props?.style)?.opacity === OFFLINE_UNAVAILABLE_OPACITY
      ).length,
      0
    );

    const qLocalBtn = modalTree.root.findByProps({
      accessibilityLabel: 'Tocar Local Queue na fila',
    });
    assert.strictEqual(
      qLocalBtn.findAll(
        (n) => StyleSheet.flatten(n.props?.style)?.opacity === OFFLINE_UNAVAILABLE_OPACITY
      ).length,
      0
    );

    // DirectLinkResultCard: escurece heroBanner e mantém barra de ações acessível; baixada sem escurecimento
    const directOnlineBtns = directOnlineTree.root.findAllByProps({
      accessibilityLabel: 'Direct Cloud de Direct Artist (indisponível offline)',
    });
    assert.ok(directOnlineBtns.length >= 1);
    assert.strictEqual(directOnlineBtns[0].props.accessibilityState?.disabled, true);
    assert.strictEqual(
      StyleSheet.flatten(directOnlineBtns[0].props.style)?.opacity,
      OFFLINE_UNAVAILABLE_OPACITY
    );
    const playNextAction = directOnlineTree.root.findByProps({
      accessibilityLabel: 'Tocar Direct Cloud a seguir',
    });
    assert.notStrictEqual(
      StyleSheet.flatten(playNextAction.props.style)?.opacity,
      OFFLINE_UNAVAILABLE_OPACITY
    );

    const directSavedBtns = directDownloadedTree.root.findAllByProps({
      accessibilityLabel: 'Tocar Direct Saved de Direct Artist',
    });
    assert.ok(directSavedBtns.length >= 1);
    assert.strictEqual(
      directDownloadedTree.root.findAll(
        (n) => StyleSheet.flatten(n.props?.style)?.opacity === OFFLINE_UNAVAILABLE_OPACITY
      ).length,
      0
    );
  } finally {
    await actAsync(async () => {
      modalTree?.unmount();
      directOnlineTree?.unmount();
      directDownloadedTree?.unmount();
    });
  }
});

test('App: banner offline persiste >5s, retorna após toast transitório (se não dispensado), exibe warning e bloqueia toque na fila offline', async (t) => {
  let tree;
  try {
    await actAsync(async () => {
      tree = renderer.create(React.createElement(App));
    });

    // 1. Popula fila nativa com faixa local ativa + faixa remota na fila para testar bloqueio offline na fila
    await actAsync(async () => {
      await mockPlayer.reset();
      await mockPlayer.add([
        {
          id: 'local_active',
          url: 'file:///tracks/local_active.m4a',
          title: 'Local Active',
          artist: 'Artist L',
          duration: 200,
        },
        {
          id: 'remote_queued',
          url: 'https://stream.example/remote_queued.m4a',
          title: 'Remote Queued',
          artist: 'Artist R',
          duration: 190,
        },
      ]);
      await mockPlayer.skip(0);
      await mockPlayer.play();
    });

    // 2. Habilita timers falsos antes dos toasts para validar auto-dismiss do warning (4s),
    // persistência >5s do offline e prioridade com toast transitório (3s)
    t.mock.timers.enable({ apis: ['setTimeout'] });

    // Dispara sinal weak estando online -> exibe toast warning âmbar e expira após 4s
    await renderer.act(async () => {
      reportNetworkSample({ durationMs: 10_000, timedOut: true }, Date.now());
    });
    const warningBanner = tree.root.findByProps({ testID: 'toast-banner' });
    assert.ok(
      getAllText(warningBanner).includes('Conexão fraca — o áudio pode demorar para carregar')
    );
    assert.ok(warningBanner.findByProps({ accessibilityLabel: 'Fechar aviso de conexão' }));

    await renderer.act(async () => {
      t.mock.timers.tick(4100);
    });
    assert.strictEqual(tree.root.findAllByProps({ testID: 'toast-banner' }).length, 0);

    // 3. Entra em offline após debounce (1.8s)
    await renderer.act(async () => {
      netInfoMock.__emitNetInfoState({
        isConnected: false,
        isInternetReachable: false,
        type: 'none',
      });
      t.mock.timers.tick(OFFLINE_DEBOUNCE_MS + 50);
    });

    assert.ok(
      getAllText(tree.root.findByProps({ testID: 'toast-banner' })).includes(
        'Você está offline'
      )
    );

    // Banner offline NÃO desaparece após >5s
    await renderer.act(async () => {
      t.mock.timers.tick(5500);
    });
    assert.ok(
      getAllText(tree.root.findByProps({ testID: 'toast-banner' })).includes(
        'Você está offline'
      ),
      'Banner offline deve permanecer fixo após 5s'
    );

    // Dispara toast transitório (Estatísticas -> "Em breve no Sonary", 3s) enquanto offline
    const menuBtn = tree.root.find(
      (n) => n.type === 'TouchableOpacity' && n.props.accessibilityLabel === 'Abrir menu'
    );
    await renderer.act(async () => {
      menuBtn.props.onPress();
    });
    const statsBtn = tree.root.find(
      (n) => n.type === 'TouchableOpacity' && n.props.accessibilityLabel === 'Estatísticas'
    );
    await renderer.act(async () => {
      statsBtn.props.onPress();
    });
    assert.ok(
      getAllText(tree.root.findByProps({ testID: 'toast-banner' })).includes('Em breve no Sonary')
    );

    // Após 3s o toast transitório expira e o banner offline retorna automaticamente
    await renderer.act(async () => {
      t.mock.timers.tick(3100);
    });
    assert.ok(
      getAllText(tree.root.findByProps({ testID: 'toast-banner' })).includes(
        'Você está offline'
      ),
      'Banner offline deve reaparecer após toast transitório se não foi dispensado'
    );

    // Usuário dispensa manualmente o banner offline; após outro toast transitório, ele NÃO volta
    const dismissOfflineBtn = tree.root.findByProps({
      accessibilityLabel: 'Fechar aviso sem conexão',
    });
    await renderer.act(async () => {
      dismissOfflineBtn.props.onPress();
    });
    assert.strictEqual(tree.root.findAllByProps({ testID: 'toast-banner' }).length, 0);

    await renderer.act(async () => {
      menuBtn.props.onPress();
    });
    const statsBtn2 = tree.root.find(
      (n) => n.type === 'TouchableOpacity' && n.props.accessibilityLabel === 'Estatísticas'
    );
    await renderer.act(async () => {
      statsBtn2.props.onPress();
    });
    assert.ok(
      getAllText(tree.root.findByProps({ testID: 'toast-banner' })).includes('Em breve no Sonary')
    );
    await renderer.act(async () => {
      t.mock.timers.tick(3100);
    });
    assert.strictEqual(
      tree.root.findAllByProps({ testID: 'toast-banner' }).length,
      0,
      'Banner offline dispensado manualmente não deve voltar após toast transitório'
    );

    // 4. Expande NowPlayingModal pelo MiniPlayer e toca na faixa remota da fila -> não avança o player e reexibe banner offline
    const miniPlayerBtn = findButtonByText(tree.root, 'Local Active');
    assert.ok(miniPlayerBtn, 'MiniPlayer deve exibir a faixa local ativa');
    await renderer.act(async () => {
      miniPlayerBtn.props.onPress();
    });
    const nowPlayingEl = tree.root.findByType(NowPlayingModal);
    assert.strictEqual(await mockPlayer.getActiveTrackIndex(), 0);
    await renderer.act(async () => {
      await nowPlayingEl.props.onSelectQueueTrack(
        {
          id: 'remote_queued',
          url: 'https://stream.example/remote_queued.m4a',
          title: 'Remote Queued',
          artist: 'Artist R',
          duration: 190,
        },
        0
      );
    });
    assert.strictEqual(
      await mockPlayer.getActiveTrackIndex(),
      0,
      'Toque em faixa remota na fila offline não deve avançar o player'
    );
    assert.ok(
      getAllText(tree.root.findByProps({ testID: 'toast-banner' })).includes(
        'Você está offline'
      )
    );
  } finally {
    t.mock.timers.reset();
    if (tree) {
      await actAsync(async () => {
        tree.unmount();
      });
    }
  }
});
