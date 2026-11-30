// tests/ttfa_timeline_and_start_window.test.js
// Fase 0 (instrumentação TTFA) + Fase 1 (quick wins JS) do diagnóstico GENJUTSU_TTFA_REPORT.md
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
const { initDatabase } = require('../services/database');
const api = require('../services/api');
const { startNetworkMonitor } = require('../services/networkStatus');
const {
  initGenjutsuProxy,
  cacheHeadFromStream,
  prefetchOnTouch,
  beginPlaybackStartWindow,
  endPlaybackStartWindow,
  isPlaybackStartWindowActive,
  getPrewarmerStateLabel,
  getProxyRequestLog,
  setGenjutsuRequestLogEnabled,
  setPrewarmBudgetForTest,
  resetHeadCacheForTest,
} = require('../services/headCache');
const player = require('../services/player');
const {
  beginStartTimeline,
  markStartTimeline,
  markPlaybackStateForTimeline,
  setStartTimelineSource,
  startFirstAudioProbe,
  getRecentStartTimelines,
  summarizeStartTimeline,
  markPressIn,
} = require('../services/playbackTimeline');
const { setDevModeEnabledForTest, resetDevModeForTest } = require('../services/devMode');
const withStreamHeadCacheProxy = require('../plugins/withStreamHeadCacheProxy');
const { DevMenuModal } = require('../components/DevMenuModal');
const App = require('../App').default;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createNativeProxyMock(initialCachedIds = [], requestLog = []) {
  const cached = new Set(initialCachedIds);
  const calls = {
    prefetchHead: [],
    prepareTailStream: [],
    provideTailStream: [],
    setRequestLogEnabled: [],
  };
  return {
    calls,
    startServer: async () => ({ port: 43210, token: 'tok', cachedIds: Array.from(cached) }),
    prefetchHead: async (videoId, streamUrl) => {
      calls.prefetchHead.push({
        videoId,
        streamUrl,
        playerStateAtCall: mockPlayer.state,
        playCallsAtCall: mockPlayer.callLog.filter((c) => c.method === 'play').length,
      });
      cached.add(videoId);
      return { cached: true, sizeBytes: 163840, evictedIds: [] };
    },
    prepareTailStream: async (videoId) => {
      calls.prepareTailStream.push(videoId);
    },
    provideTailStream: async (videoId, streamUrl, headersJson, contentLength) => {
      calls.provideTailStream.push({ videoId, streamUrl, contentLength });
      return { headValid: true };
    },
    failTailStream: async () => {},
    invalidateTailCache: async () => {},
    removeCachedHead: async () => {},
    getCacheStats: async () => ({
      count: cached.size,
      totalBytes: cached.size * 163840,
      maxBytes: 30 * 1024 * 1024,
      port: 43210,
      isRunning: true,
    }),
    clearCache: async () => cached.clear(),
    setRequestLogEnabled: async (enabled) => {
      calls.setRequestLogEnabled.push(enabled);
    },
    getRequestLog: async () => requestLog,
    clearRequestLog: async () => {},
  };
}

function makeStream(id, extra = {}) {
  return {
    videoId: id,
    title: `Title ${id}`,
    artist: 'Artist',
    duration: 200,
    thumbnailUrl: '',
    streamUrl: `https://rr1---sn.googlevideo.com/videoplayback?id=${id}`,
    mimeType: 'audio/mp4',
    format: 'm4a',
    bitrate: 128000,
    contentLength: 3_000_000,
    ...extra,
  };
}

async function renderAppAndSearch(track, query) {
  api.searchTracksPage = async () => ({ tracks: [track], artists: [], continuationToken: null });
  let tree;
  await actAsync(async () => {
    tree = renderer.create(React.createElement(App));
  });
  const input = findInputByPlaceholder(tree.root, 'Buscar');
  await actAsync(async () => {
    input.props.onChangeText(query);
  });
  await actAsync(async () => {
    await findSearchActionButton(tree.root).props.onPress();
  });
  return tree;
}

const originalGetAudioStream = api.getAudioStream;
const originalSearchTracksPage = api.searchTracksPage;
const originalGetTrackRadio = api.getTrackRadio;
const originalGetRelatedTracks = api.getRelatedTracks;

test.beforeEach(async () => {
  delete NativeModules.SonaryStreamProxy;
  api.getTrackRadio = async () => ({ seedId: '', title: '', tracks: [] });
  api.getRelatedTracks = async () => [];
  resetAllMocks();
  await initDatabase();
});

test.afterEach(() => {
  delete NativeModules.SonaryStreamProxy;
  api.getAudioStream = originalGetAudioStream;
  api.searchTracksPage = originalSearchTracksPage;
  api.getTrackRadio = originalGetTrackRadio;
  api.getRelatedTracks = originalGetRelatedTracks;
  resetHeadCacheForTest();
  resetDevModeForTest();
});

test('player: playTrackPreservingQueue envia remove/add/skip/play em pipeline e na ordem correta', async () => {
  await player.playTrackList(
    [
      { id: 'a', url: 'file:///a.m4a', title: 'A', artist: 'X' },
      { id: 'b', url: 'file:///b.m4a', title: 'B', artist: 'X' },
      { id: 'dup', url: 'file:///dup.m4a', title: 'Dup', artist: 'X' },
    ],
    0
  );
  mockPlayer.callLog = [];

  const res = await player.playTrackPreservingQueue({
    id: 'dup',
    url: 'https://example.com/dup.m4a',
    title: 'Dup',
    artist: 'X',
  });

  assert.strictEqual(res.preservedUpcomingCount, 1);
  const methods = mockPlayer.callLog.map((c) => c.method);
  assert.deepStrictEqual(methods, ['remove', 'add', 'skip', 'play']);
  assert.deepStrictEqual(
    mockPlayer.queue.map((t) => t.id),
    ['a', 'dup', 'b'],
    'Duplicata removida e faixa inserida logo após a ativa'
  );
  assert.strictEqual(mockPlayer.queue[mockPlayer.activeTrackIndex].id, 'dup');
  assert.strictEqual(mockPlayer.state, State.Playing);
});

test('player: espelho da fila só fica válido após refresh e é invalidado por mutações', async () => {
  assert.strictEqual(player.getFreshQueueSnapshot(), null, 'Começa inválido');

  await player.playTrack({ id: 't1', url: 'file:///t1.m4a', title: 'T1', artist: 'X' });
  assert.strictEqual(player.getFreshQueueSnapshot(), null, 'Mutação mantém espelho inválido');

  await player.refreshQueueSnapshot();
  const snap = player.getFreshQueueSnapshot();
  assert.ok(snap, 'Refresh sem mutação concorrente valida o espelho');
  assert.deepStrictEqual(snap.queue.map((t) => t.id), ['t1']);
  assert.strictEqual(snap.activeIndex, 0);
  assert.strictEqual(player.isQueueMirrorVersionCurrent(snap.version), true);

  await player.addTrackToEndOfQueue({ id: 't2', url: 'file:///t2.m4a', title: 'T2', artist: 'X' });
  assert.strictEqual(player.getFreshQueueSnapshot(), null);
  assert.strictEqual(player.isQueueMirrorVersionCurrent(snap.version), false);

  // Refresh concorrente com mutação não pode validar dados possivelmente obsoletos
  const refreshing = player.refreshQueueSnapshot();
  player.invalidateQueueMirror();
  await refreshing;
  assert.strictEqual(player.getFreshQueueSnapshot(), null);
});

test('headCache: janela crítica de início adia head-chunks e pausa o pre-warmer até State.Playing', async () => {
  const nativeMock = createNativeProxyMock();
  NativeModules.SonaryStreamProxy = nativeMock;
  netInfoMock.__emitNetInfoState({ type: 'wifi', isConnected: true, isInternetReachable: true });
  startNetworkMonitor();
  await sleep(20);
  await initGenjutsuProxy();

  api.getAudioStream = async (id) => makeStream(id);

  beginPlaybackStartWindow('track_w');
  assert.strictEqual(isPlaybackStartWindowActive(), true);
  assert.strictEqual(getPrewarmerStateLabel(), 'Pausado (Início de faixa)');

  cacheHeadFromStream(makeStream('track_w'));
  prefetchOnTouch('track_touch');
  await sleep(10);
  assert.strictEqual(nativeMock.calls.prefetchHead.length, 0, 'Nada baixado dentro da janela');

  // Fechar para outra faixa não libera a janela atual
  endPlaybackStartWindow('outra_faixa');
  assert.strictEqual(isPlaybackStartWindowActive(), true);

  endPlaybackStartWindow('track_w');
  await sleep(10);
  assert.strictEqual(isPlaybackStartWindowActive(), false);
  assert.deepStrictEqual(
    nativeMock.calls.prefetchHead.map((c) => c.videoId).sort(),
    ['track_touch', 'track_w'],
    'Heads adiados são baixados ao fechar a janela'
  );
});

test('headCache: janela crítica fecha sozinha pelo timeout de segurança', async () => {
  beginPlaybackStartWindow('track_timeout', 30);
  assert.strictEqual(isPlaybackStartWindowActive(), true);
  await sleep(60);
  assert.strictEqual(isPlaybackStartWindowActive(), false);
});

test('Fluxo HIT: cauda (getAudioStream/provideTailStream) só é resolvida após o play nativo', async () => {
  const nativeMock = createNativeProxyMock(['hit_after_play']);
  NativeModules.SonaryStreamProxy = nativeMock;

  const streamCalls = [];
  api.getAudioStream = async (id) => {
    streamCalls.push({
      id,
      playCallsAtCall: mockPlayer.callLog.filter((c) => c.method === 'play').length,
    });
    return makeStream(id);
  };

  const track = {
    id: 'hit_after_play',
    title: 'Tail After Play',
    artist: 'Fast',
    duration: 200,
    formattedDuration: '3:20',
    thumbnailUrl: '',
  };
  const tree = await renderAppAndSearch(track, 'tail after play');

  await actAsync(async () => {
    await findButtonByText(tree.root, 'Tail After Play').props.onPress();
  });

  const queued = mockPlayer.queue.find((t) => t.id === 'hit_after_play');
  assert.ok(queued?.url.startsWith('http://127.0.0.1:43210/stream/hit_after_play'));
  assert.strictEqual(streamCalls.length, 1);
  assert.ok(
    streamCalls[0].playCallsAtCall >= 1,
    'getAudioStream da cauda deve ser disparado depois de TrackPlayer.play()'
  );
  assert.strictEqual(nativeMock.calls.provideTailStream.length, 1);
  assert.deepStrictEqual(nativeMock.calls.prepareTailStream, ['hit_after_play']);

  await actAsync(async () => {
    tree.unmount();
  });
});

test('Fluxo MISS: head-chunk do cacheHeadFromStream só é baixado após State.Playing', async () => {
  const nativeMock = createNativeProxyMock();
  NativeModules.SonaryStreamProxy = nativeMock;
  setPrewarmBudgetForTest(0); // Garante MISS real (pre-warmer não aquece a faixa antes do toque)
  netInfoMock.__emitNetInfoState({ type: 'wifi', isConnected: true, isInternetReachable: true });
  startNetworkMonitor();
  await sleep(20);

  api.getAudioStream = async (id) => makeStream(id);

  const track = {
    id: 'miss_defer_head',
    title: 'Deferred Head Miss',
    artist: 'Miss Artist',
    duration: 200,
    formattedDuration: '3:20',
    thumbnailUrl: '',
  };
  const tree = await renderAppAndSearch(track, 'deferred head');

  await actAsync(async () => {
    await findButtonByText(tree.root, 'Deferred Head Miss').props.onPress();
  });
  await sleep(20);

  assert.strictEqual(mockPlayer.state, State.Playing);
  const headCalls = nativeMock.calls.prefetchHead.filter((c) => c.videoId === 'miss_defer_head');
  assert.strictEqual(headCalls.length, 1, 'Head deve ser baixado uma única vez');
  assert.ok(
    headCalls[0].playCallsAtCall >= 1 && headCalls[0].playerStateAtCall === State.Playing,
    'prefetchHead não pode competir com o ExoPlayer antes do State.Playing'
  );
  assert.strictEqual(isPlaybackStartWindowActive(), false, 'Janela fechada após o play');

  await actAsync(async () => {
    tree.unmount();
  });
});

test('Snapshot da fila: 2º toque reaproveita o espelho JS sem getQueue/getActiveTrackIndex no bridge', async () => {
  api.getAudioStream = async (id) => makeStream(id);
  const trackA = {
    id: 'mirror_a',
    title: 'Mirror Song A',
    artist: 'Mirror',
    duration: 200,
    formattedDuration: '3:20',
    thumbnailUrl: '',
  };
  const trackB = { ...trackA, id: 'mirror_b', title: 'Mirror Song B' };
  api.searchTracksPage = async () => ({
    tracks: [trackA, trackB],
    artists: [],
    continuationToken: null,
  });

  let tree;
  await actAsync(async () => {
    tree = renderer.create(React.createElement(App));
  });
  await actAsync(async () => {
    findInputByPlaceholder(tree.root, 'Buscar').props.onChangeText('mirror');
  });
  await actAsync(async () => {
    await findSearchActionButton(tree.root).props.onPress();
  });

  await actAsync(async () => {
    await findButtonByText(tree.root, 'Mirror Song A').props.onPress();
  });
  await sleep(20);

  const originalGetQueue = mockPlayer.getQueue;
  const originalGetActiveIdx = mockPlayer.getActiveTrackIndex;
  let bridgeReadsBeforePlay = 0;
  let playSeen = false;
  mockPlayer.getQueue = async function () {
    if (!playSeen) bridgeReadsBeforePlay += 1;
    return originalGetQueue.call(this);
  };
  mockPlayer.getActiveTrackIndex = async function () {
    if (!playSeen) bridgeReadsBeforePlay += 1;
    return originalGetActiveIdx.call(this);
  };
  const onPlaying = (evt) => {
    if (evt.state === State.Playing) playSeen = true;
  };
  mockPlayer.on('playback-state', onPlaying);

  try {
    await actAsync(async () => {
      await findButtonByText(tree.root, 'Mirror Song B').props.onPress();
    });
    assert.strictEqual(
      bridgeReadsBeforePlay,
      0,
      'Com espelho válido, nenhuma leitura de fila no bridge antes do play'
    );
    assert.strictEqual(mockPlayer.queue[mockPlayer.activeTrackIndex].id, 'mirror_b');
  } finally {
    mockPlayer.off('playback-state', onPlaying);
    delete mockPlayer.getQueue;
    delete mockPlayer.getActiveTrackIndex;
    await actAsync(async () => {
      tree.unmount();
    });
  }
});

test('Timeline TTFA (Modo Dev): marca etapas, mede 1º áudio por posição e correlaciona log do proxy', async () => {
  setDevModeEnabledForTest(true);
  const tap = Date.now();
  const proxyLog = [
    {
      videoId: 'tl_track',
      method: 'GET',
      rangeHeader: null,
      branch: 'head',
      status: 200,
      acceptedAt: tap + 12,
      firstByteAt: tap + 14,
      headBytes: 163840,
      totalBytes: 163840,
      tailWaitStartAt: tap + 15,
      tailReadyAt: tap + 300,
      upstreamStartAt: tap + 301,
      upstreamResponseAt: tap + 480,
      upstreamStatus: 206,
      endedAt: 0,
      error: null,
    },
    { ...{ videoId: 'outra', acceptedAt: tap + 5 } },
  ];

  markPressIn('tl_track', tap - 90);
  beginStartTimeline({ trackId: 'tl_track', trackTitle: 'Timeline Song', tapAt: tap });
  setStartTimelineSource('genjutsu_hit', 'tl_track');
  markStartTimeline('queue_snapshot', 'tl_track', tap + 1);
  markPlaybackStateForTimeline('loading', tap + 2); // ignorado: antes da chamada nativa
  markStartTimeline('native_sent', 'tl_track', tap + 3);
  markStartTimeline('native_resolved', 'tl_track', tap + 30);
  markPlaybackStateForTimeline('buffering', tap + 10);
  markPlaybackStateForTimeline('playing', tap + 120);

  let position = 0;
  startFirstAudioProbe({
    getProgress: async () => ({ position }),
    fetchProxyLog: async () => proxyLog,
    intervalMs: 5,
    maxMs: 1000,
  });
  await sleep(15);
  position = 0.2;
  await sleep(30);

  const [timeline] = getRecentStartTimelines();
  assert.strictEqual(timeline.status, 'done');
  assert.strictEqual(timeline.pressInAt, tap - 90);
  assert.strictEqual(timeline.marks.state_loading, undefined);
  assert.strictEqual(timeline.marks.state_buffering, tap + 10);
  assert.strictEqual(timeline.marks.state_playing, tap + 120);
  // first_audio usa o relógio real no momento em que a posição avança
  assert.strictEqual(typeof timeline.marks.first_audio, 'number');
  assert.ok(timeline.marks.first_audio >= tap);
  assert.strictEqual(timeline.proxyRequests.length, 1, 'Só requisições da faixa medida');

  const summary = summarizeStartTimeline(timeline);
  // Marco principal vem do relógio nativo do proxy (1º byte), não dos eventos atrasados do JS
  assert.strictEqual(
    summary.headline,
    'GENJUTSU HIT • Timeline Song • início nativo 14 ms (1º byte proxy)'
  );
  assert.ok(summary.steps.includes('pressIn→tap: 90 ms'));
  assert.ok(summary.steps.includes('nativa→1º byte proxy: 11 ms'));
  assert.ok(summary.steps.includes('nativa→playing (UI): 117 ms'));
  assert.ok(summary.proxyLines[0].includes('sem Range'));
  assert.ok(summary.proxyLines[0].includes('accept→1º byte 2 ms'));
  assert.ok(summary.proxyLines[0].includes('espera cauda 285 ms'));
  assert.ok(summary.proxyLines[0].includes('upstream 179 ms (HTTP 206)'));

  // Painel do Dev Menu renderiza a timeline
  let tree;
  await actAsync(async () => {
    tree = renderer.create(
      React.createElement(DevMenuModal, { visible: true, onClose: () => {}, onShowToast: () => {} })
    );
  });
  const cardText = getAllText(tree.root.findByProps({ testID: 'ttfa-timeline-card' }));
  assert.ok(cardText.includes('GENJUTSU HIT • Timeline Song • início nativo 14 ms'), cardText);
  assert.ok(cardText.includes('espera cauda 285 ms'), cardText);
  await actAsync(async () => {
    tree.unmount();
  });
});

test('Timeline TTFA: sem log do proxy, o marco principal é o play aceito pelo nativo', () => {
  setDevModeEnabledForTest(true);
  const tap = Date.now();
  beginStartTimeline({ trackId: 'np', trackTitle: 'No Proxy', tapAt: tap });
  setStartTimelineSource('network_miss', 'np');
  markStartTimeline('native_sent', 'np', tap + 400);
  markStartTimeline('native_resolved', 'np', tap + 450);
  const [timeline] = getRecentStartTimelines();
  const summary = summarizeStartTimeline(timeline);
  assert.strictEqual(
    summary.headline,
    'MISS • No Proxy • início nativo 450 ms (play aceito) (medindo...)'
  );
});

test('Timeline TTFA: no-op fora do Modo Desenvolvedor', () => {
  setDevModeEnabledForTest(false);
  beginStartTimeline({ trackId: 'x', trackTitle: 'X', tapAt: Date.now() });
  markStartTimeline('native_sent', 'x');
  assert.strictEqual(getRecentStartTimelines().length, 0);
});

test('App (Modo Dev): toque real registra timeline com fonte, snapshot, chamada nativa e playing', async () => {
  setDevModeEnabledForTest(true);
  const nativeMock = createNativeProxyMock(['app_tl_hit']);
  NativeModules.SonaryStreamProxy = nativeMock;
  api.getAudioStream = async (id) => makeStream(id);

  const track = {
    id: 'app_tl_hit',
    title: 'App Timeline Song',
    artist: 'Dev',
    duration: 200,
    formattedDuration: '3:20',
    thumbnailUrl: '',
  };
  const tree = await renderAppAndSearch(track, 'app timeline');
  assert.deepStrictEqual(
    nativeMock.calls.setRequestLogEnabled.slice(-1),
    [true],
    'Log do proxy ligado com Modo Desenvolvedor ativo'
  );

  await actAsync(async () => {
    await findButtonByText(tree.root, 'App Timeline Song').props.onPress();
  });
  mockPlayer.position = 0.1;
  await actAsync(async () => {
    await sleep(40);
  });

  const [timeline] = getRecentStartTimelines();
  assert.ok(timeline, 'Timeline criada no toque');
  assert.strictEqual(timeline.trackId, 'app_tl_hit');
  assert.strictEqual(timeline.source, 'genjutsu_hit');
  for (const mark of ['queue_snapshot', 'native_sent', 'native_resolved', 'state_playing']) {
    assert.strictEqual(typeof timeline.marks[mark], 'number', `Marca ${mark} ausente`);
  }
  assert.ok(timeline.marks.native_sent <= timeline.marks.state_playing);
  assert.ok(/Início em \d+ ms(?! \()/.test(getAllText(tree.root)));

  await actAsync(async () => {
    tree.unmount();
  });
});

test('headCache: log de requisições do proxy é ligado/desligado e lido com fallback seguro', async () => {
  assert.deepStrictEqual(await getProxyRequestLog(), [], 'Sem módulo nativo retorna vazio');

  const nativeMock = createNativeProxyMock([], [{ videoId: 'a', acceptedAt: 1 }]);
  NativeModules.SonaryStreamProxy = nativeMock;
  setGenjutsuRequestLogEnabled(true); // antes do proxy pronto: aplicado no init
  await initGenjutsuProxy();
  assert.deepStrictEqual(nativeMock.calls.setRequestLogEnabled, [true]);

  setGenjutsuRequestLogEnabled(false);
  assert.deepStrictEqual(nativeMock.calls.setRequestLogEnabled, [true, false]);
  assert.strictEqual((await getProxyRequestLog()).length, 1);
});

test('CNG Plugin: Kotlin do proxy gera telemetria por requisição (Range, ramo, 1º byte, cauda, upstream)', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sonary-ttfa-plugin-'));
  try {
    const mainDir = path.join(tmpDir, 'android', 'app', 'src', 'main');
    const pkgDir = path.join(mainDir, 'java', 'com', 'sonarypro', 'app');
    fs.mkdirSync(pkgDir, { recursive: true });
    fs.writeFileSync(
      path.join(mainDir, 'AndroidManifest.xml'),
      `<manifest xmlns:android="http://schemas.android.com/apk/res/android">\n  <application android:name=".MainApplication">\n  </application>\n</manifest>`,
      'utf8'
    );
    fs.writeFileSync(
      path.join(pkgDir, 'MainApplication.kt'),
      `package com.sonarypro.app\n\nclass MainApplication {\n  fun getPackages() = PackageList(this).packages.apply {\n  }\n}\n`,
      'utf8'
    );

    withStreamHeadCacheProxy.applyStreamHeadCacheProxyPatches(tmpDir);
    const ktDir = path.join(pkgDir, 'streamproxy');
    const serverKt = fs.readFileSync(path.join(ktDir, 'SonaryStreamProxyServer.kt'), 'utf8');
    const moduleKt = fs.readFileSync(path.join(ktDir, 'SonaryStreamProxyModule.kt'), 'utf8');

    assert.ok(serverKt.includes('class ProxyRequestTrace('));
    assert.ok(serverKt.includes('var requestLogEnabled: Boolean = false'), 'Log desligado por padrão');
    assert.ok(serverKt.includes('trace?.rangeHeader = req.rawRangeHeader'));
    assert.ok(serverKt.includes('trace?.tailWaitStartAt = System.currentTimeMillis()'));
    assert.ok(serverKt.includes('trace?.upstreamStartAt = System.currentTimeMillis()'));
    assert.ok(serverKt.includes('REQUEST_LOG_MAX'));
    // Head continua sendo escrito antes de aguardar a cauda (invariante do Genjutsu)
    const headWriteIdx = serverKt.indexOf('output.write(headBytes, startOffset.toInt(), headChunkWriteLen)');
    const tailAwaitIdx = serverKt.indexOf('awaitTailStream(entry.videoId)');
    assert.ok(headWriteIdx > 0 && tailAwaitIdx > headWriteIdx);

    assert.ok(moduleKt.includes('fun setRequestLogEnabled(enabled: Boolean, promise: Promise)'));
    assert.ok(moduleKt.includes('fun getRequestLog(promise: Promise)'));
    assert.ok(moduleKt.includes('fun clearRequestLog(promise: Promise)'));
    // Sem templates Kotlin quebrados pelo template literal do JS
    assert.ok(!serverKt.includes('${'.replace('$', '\\$')));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Início nativo imediato (HIT + espelho da fila): add/skip/play são despachados só com microtasks (sem esperar timers/frames)', async () => {
  const nativeMock = createNativeProxyMock(['imm_b']);
  NativeModules.SonaryStreamProxy = nativeMock;
  api.getAudioStream = async (id) => makeStream(id);

  const trackA = {
    id: 'imm_a',
    title: 'Immediate Song A',
    artist: 'Imm',
    duration: 200,
    formattedDuration: '3:20',
    thumbnailUrl: '',
  };
  const trackB = { ...trackA, id: 'imm_b', title: 'Immediate Song B' };
  api.searchTracksPage = async () => ({
    tracks: [trackA, trackB],
    artists: [],
    continuationToken: null,
  });

  let tree;
  await actAsync(async () => {
    tree = renderer.create(React.createElement(App));
  });
  await actAsync(async () => {
    findInputByPlaceholder(tree.root, 'Buscar').props.onChangeText('immediate');
  });
  await actAsync(async () => {
    await findSearchActionButton(tree.root).props.onPress();
  });
  await actAsync(async () => {
    await findButtonByText(tree.root, 'Immediate Song A').props.onPress();
  });
  await sleep(20);
  assert.ok(player.getFreshQueueSnapshot(), 'Pré-condição: espelho da fila válido após o 1º play');

  mockPlayer.callLog = [];
  let nativeCallsAfterMicrotasks = [];
  await actAsync(async () => {
    const pending = findButtonByText(tree.root, 'Immediate Song B').props.onPress();
    // Apenas microtasks (sem timers/frames): o play nativo já deve ter sido despachado
    for (let i = 0; i < 25; i += 1) {
      await Promise.resolve();
    }
    nativeCallsAfterMicrotasks = mockPlayer.callLog.map((c) => c.method);
    await pending;
  });
  await sleep(20);

  assert.ok(
    nativeCallsAfterMicrotasks.includes('play'),
    `play nativo deve sair sem esperar timers/renders, chamadas: ${nativeCallsAfterMicrotasks.join(',')}`
  );
  const queued = mockPlayer.queue[mockPlayer.activeTrackIndex];
  assert.strictEqual(queued?.id, 'imm_b');
  assert.ok(queued.url.startsWith('http://127.0.0.1:43210/stream/imm_b'));

  const diag = await require('../services/headCache').getGenjutsuDiagnostics();
  assert.strictEqual(diag.lastStart?.source, 'genjutsu_hit');
  assert.ok(diag.lastStart.ttfaMs >= 0);

  await actAsync(async () => {
    tree.unmount();
  });
});

test('Métrica TTFA: registrada no play aceito pelo nativo, mesmo que State.Playing chegue atrasado ao JS', async () => {
  const nativeMock = createNativeProxyMock(['late_evt']);
  NativeModules.SonaryStreamProxy = nativeMock;
  api.getAudioStream = async (id) => makeStream(id);

  // Simula a JS thread congestionada: o evento de estado só é processado bem depois do play
  const originalPlay = mockPlayer.play;
  mockPlayer.play = async function () {
    this.callLog.push({ method: 'play' });
    this.state = State.Playing;
    setTimeout(() => this.emit('playback-state', { state: State.Playing }), 300);
  };

  const track = {
    id: 'late_evt',
    title: 'Late Event Song',
    artist: 'Lag',
    duration: 200,
    formattedDuration: '3:20',
    thumbnailUrl: '',
  };
  try {
    const tree = await renderAppAndSearch(track, 'late event');
    await actAsync(async () => {
      await findButtonByText(tree.root, 'Late Event Song').props.onPress();
    });
    const diag = await require('../services/headCache').getGenjutsuDiagnostics();
    assert.strictEqual(diag.lastStart?.source, 'genjutsu_hit');
    assert.ok(
      diag.lastStart.ttfaMs < 300,
      `TTFA não pode incluir o atraso do evento JS (medido ${diag.lastStart.ttfaMs} ms)`
    );
    await sleep(350);
    await actAsync(async () => {
      tree.unmount();
    });
  } finally {
    mockPlayer.play = originalPlay;
    delete mockPlayer.play;
  }
});

test('player: espelho da fila se autorregenera após rajada de mutações e após leitura descartada por corrida', async () => {
  player.setQueueMirrorSelfHealDelayForTest(15);

  await player.playTrack({ id: 'sh1', url: 'file:///sh1.m4a', title: 'SH1', artist: 'X' });
  await player.addTracksToQueue([{ id: 'sh2', url: 'file:///sh2.m4a', title: 'SH2', artist: 'X' }]);
  await player.addTracksToQueue([{ id: 'sh3', url: 'file:///sh3.m4a', title: 'SH3', artist: 'X' }]);
  assert.strictEqual(player.getFreshQueueSnapshot(), null, 'Logo após mutações o espelho é inválido');

  await sleep(60);
  const healed = player.getFreshQueueSnapshot();
  assert.ok(healed, 'Espelho revalidado em background depois que a fila parou de mudar');
  assert.deepStrictEqual(healed.queue.map((t) => t.id), ['sh1', 'sh2', 'sh3']);
  assert.strictEqual(healed.activeIndex, 0);

  // Leitura descartada por mutação concorrente agenda nova tentativa
  const refreshing = player.refreshQueueSnapshot();
  player.invalidateQueueMirror();
  await refreshing;
  assert.strictEqual(player.getFreshQueueSnapshot(), null);
  await sleep(60);
  assert.ok(player.getFreshQueueSnapshot(), 'Corrida descartada é recuperada pela autorregeneração');
});

test('player: autorregeneração não lê a fila enquanto uma mutação está em andamento', async () => {
  player.setQueueMirrorSelfHealDelayForTest(5);
  await player.playTrack({ id: 'm1', url: 'file:///m1.m4a', title: 'M1', artist: 'X' });

  let releaseAdd;
  const originalAdd = mockPlayer.add;
  mockPlayer.add = async function (...args) {
    await new Promise((resolve) => {
      releaseAdd = resolve;
    });
    return originalAdd.apply(this, args);
  };
  let readsDuringMutation = 0;
  const originalGetQueue = mockPlayer.getQueue;
  let mutating = true;
  mockPlayer.getQueue = async function () {
    if (mutating) readsDuringMutation += 1;
    return originalGetQueue.call(this);
  };
  try {
    const adding = player.addTracksToQueue([
      { id: 'm2', url: 'file:///m2.m4a', title: 'M2', artist: 'X' },
    ]);
    await sleep(40);
    assert.strictEqual(readsDuringMutation, 0, 'Nenhuma leitura no bridge durante a mutação');
    mutating = false;
    releaseAdd();
    await adding;
    await sleep(40);
    assert.deepStrictEqual(player.getFreshQueueSnapshot()?.queue.map((t) => t.id), ['m1', 'm2']);
  } finally {
    mockPlayer.add = originalAdd;
    delete mockPlayer.add;
    delete mockPlayer.getQueue;
  }
});

test('HIT sem espelho da fila: nenhum render (otimista/spinner) antes do play nativo', async () => {
  const nativeMock = createNativeProxyMock(['defer_b']);
  NativeModules.SonaryStreamProxy = nativeMock;
  api.getAudioStream = async (id) => makeStream(id);

  const trackA = {
    id: 'defer_a',
    title: 'Defer Song A',
    artist: 'Defer',
    duration: 200,
    formattedDuration: '3:20',
    thumbnailUrl: '',
  };
  const trackB = { ...trackA, id: 'defer_b', title: 'Defer Song B' };
  api.searchTracksPage = async () => ({
    tracks: [trackA, trackB],
    artists: [],
    continuationToken: null,
  });

  let tree;
  await actAsync(async () => {
    tree = renderer.create(React.createElement(App));
  });
  await actAsync(async () => {
    findInputByPlaceholder(tree.root, 'Buscar').props.onChangeText('defer');
  });
  await actAsync(async () => {
    await findSearchActionButton(tree.root).props.onPress();
  });
  await actAsync(async () => {
    await findButtonByText(tree.root, 'Defer Song A').props.onPress();
  });
  await sleep(20);

  // Força o caminho sem espelho (cenário medido no aparelho: fila invalidada por pré-enfileiramento)
  player.setQueueMirrorSelfHealDelayForTest(60_000);
  player.invalidateQueueMirror();
  assert.strictEqual(player.getFreshQueueSnapshot(), null);

  const countOccurrences = (text, needle) => text.split(needle).length - 1;
  const titleCountBeforeTap = countOccurrences(getAllText(tree.root), 'Defer Song B');
  // Capturado no 1º comando nativo da seleção (antes de skip/play emitirem a troca de faixa no mock)
  let titleCountAtPlay = -1;
  const probedMethods = ['setQueue', 'reset', 'remove', 'add'];
  for (const method of probedMethods) {
    const original = mockPlayer[method];
    mockPlayer[method] = async function (...args) {
      if (titleCountAtPlay < 0) {
        titleCountAtPlay = countOccurrences(getAllText(tree.root), 'Defer Song B');
      }
      return original.apply(this, args);
    };
  }

  try {
    await actAsync(async () => {
      await findButtonByText(tree.root, 'Defer Song B').props.onPress();
    });
    await sleep(20);

    assert.strictEqual(
      titleCountAtPlay,
      titleCountBeforeTap,
      'Nenhum render otimista antes do 1º comando nativo no HIT'
    );
    const active = mockPlayer.queue[mockPlayer.activeTrackIndex];
    assert.strictEqual(active?.id, 'defer_b');
    assert.ok(active.url.startsWith('http://127.0.0.1:43210/stream/defer_b'));
    const [timeline] = getRecentStartTimelines();
    assert.ok(!timeline || timeline.queueSnapshotFromMirror !== true);
    assert.ok(
      countOccurrences(getAllText(tree.root), 'Defer Song B') > titleCountBeforeTap,
      'Feedback visual aparece logo após o play'
    );
  } finally {
    for (const method of probedMethods) {
      delete mockPlayer[method];
    }
    await actAsync(async () => {
      tree.unmount();
    });
  }
});

test('Sondagem de 1º áudio: retrocalcula início real por sentAt - position*1000, ignora posição residual e usa pressIn no toast', async () => {
  setDevModeEnabledForTest(true);
  const now = Date.now();
  // Simula atraso de ~700 ms de render no JS entre o toque e a chegada do State.Playing
  const pressIn = now - 750;
  const tap = now - 700;
  markPressIn('backcalc_track', pressIn);
  beginStartTimeline({ trackId: 'backcalc_track', trackTitle: 'Backcalc Song', tapAt: tap });
  setStartTimelineSource('genjutsu_hit', 'backcalc_track');
  markStartTimeline('native_sent', 'backcalc_track', tap + 5);
  markStartTimeline('native_resolved', 'backcalc_track', now - 10);
  markPlaybackStateForTimeline('playing', now);

  // 1ª leitura devolve posição residual da faixa anterior (45s) e deve ser descartada;
  // 2ª leitura devolve 0.58s de áudio real tocado -> início real ~120 ms após tap (~170 ms após pressIn)
  const samples = [45.0, 0.58];
  let sampleIdx = 0;
  let completedTimeline = null;
  startFirstAudioProbe({
    getProgress: async () => ({ position: samples[Math.min(sampleIdx++, samples.length - 1)] }),
    intervalMs: 5,
    maxMs: 500,
    onComplete: (tl) => {
      completedTimeline = tl;
    },
  });

  await sleep(40);
  assert.ok(completedTimeline, 'onComplete disparado após leitura válida');
  assert.strictEqual(completedTimeline.status, 'done');
  assert.ok(sampleIdx >= 2, 'Posição residual de 45s foi ignorada');

  const ttfaFromTap = completedTimeline.marks.first_audio - tap;
  const ttfaFromPressIn = completedTimeline.marks.first_audio - pressIn;
  assert.ok(
    ttfaFromTap >= 90 && ttfaFromTap <= 200,
    `Esperava ~120 ms a partir do tap (sem os 700 ms de render), obtido ${ttfaFromTap} ms`
  );
  assert.ok(
    ttfaFromPressIn >= 140 && ttfaFromPressIn <= 250,
    `Esperava ~170 ms a partir do pressIn, obtido ${ttfaFromPressIn} ms`
  );

  const summary = summarizeStartTimeline(completedTimeline);
  assert.ok(
    summary.steps.some((s) => s.startsWith('pressIn→1º áudio real: ')),
    `Esperava passo pressIn→1º áudio real, obtido: ${summary.steps.join(' | ')}`
  );
});
