// tests/import_retry_queue.test.js
// Fase 2 da importação externa: falha de busca (timeout, rede, fonte recarregando) não é
// "música não encontrada". A faixa volta para a fila; só vai para a revisão após esgotar as tentativas.
const test = require('node:test');
const assert = require('node:assert');
const React = require('react');
const renderer = require('react-test-renderer');
const { AppState, NativeEventEmitter, NativeModules } = require('react-native');
const { initDatabase, getAppSetting, getPlaylists, getPlaylistById } = require('../services/database');
const SQLite = require('expo-sqlite');
const database = require('../services/database');
const {
  EXTERNAL_IMPORT_JOB_KEY,
  PLAYLIST_IMPORT_EVENT_NAME,
  cancelExternalImportJob,
  dismissExternalImportJob,
  getExternalImportJobSnapshot,
  hydrateExternalImportJob,
  resetExternalImportMemoryOnlyForTests,
  startExternalImportJob,
  waitForExternalImportJobIdle,
} = require('../services/externalImportQueue');
const {
  getMediaProvider,
  hasRegisteredMediaProvider,
  isMediaProviderBooting,
  registerMediaProvider,
  resetMediaProvider,
  setMediaProviderBooting,
} = require('../services/mediaProvider');
const {
  getExtensionManagerSnapshot,
  inspectExtensionFromUrl,
  installReviewedExtension,
  resetExtensionManagerForTest,
} = require('../services/mediaExtensionManager');
const { resetBackgroundTimerForTest } = require('../services/backgroundTimer');
const {
  MediaProviderWebViewHost,
  READY_TIMEOUT_MS,
} = require('../components/MediaProviderWebViewHost');
const { ExternalImportModal } = require('../components/ExternalImportModal');
const { LibrarySection } = require('../components/LibrarySection');
const { matchExternalTracks } = require('../services/trackMatcher');
const { actAsync, getAllText, resetAllMocks } = require('./helpers/testUtils');
const {
  getTestExtensionFixture,
  TEST_EXTENSION_MANIFEST_URL,
} = require('./helpers/extensionFixture');

function makeTrack(id, title, artist = 'Banda', duration = 200) {
  return {
    id,
    title,
    artist,
    duration,
    formattedDuration: '3:20',
    thumbnailUrl: `https://example.com/${id}.jpg`,
  };
}

function tracksOf(...titles) {
  return titles.map((title) => ({ title, artist: 'Banda', durationSec: 200 }));
}

const FAST_MATCH = { concurrency: 1, requestDelayMs: 0, retryBackoffMs: 0 };
const NO_WAIT_POLICY = {
  retryRoundDelaysMs: [0],
  outageBackoffMs: [0],
};

function startJob(tracks, { searchTracks, retryPolicyOverride, name = 'Playlist Instável' }) {
  return startExternalImportJob(
    {
      sourceId: 'example-music',
      sourceName: 'Example Music',
      playlists: [{ externalId: 'pl_unstable', name, likedSongsMode: 'favorites', tracks }],
    },
    {
      isOffline: false,
      hasMediaProvider: true,
      matchOptionsOverride: { ...FAST_MATCH, searchTracks },
      retryPolicyOverride: { ...NO_WAIT_POLICY, ...retryPolicyOverride },
    }
  );
}

/** Busca que acha a faixa pelo título; `shouldFail(query, callNumber)` decide quando lançar. */
function makeSearch(shouldFail) {
  const calls = [];
  const search = async (query) => {
    calls.push(query);
    if (shouldFail(query, calls.length)) {
      throw new Error('Timeout (15000ms) ao executar "searchTracks" na extensão.');
    }
    const title = query.replace(/^Banda\s+/, '');
    return [makeTrack(`id_${title.replace(/\s+/g, '_')}`, title)];
  };
  return { search, calls };
}

async function playlistTrackIds(name) {
  const pl = (await getPlaylists()).find((p) => p.name === name);
  if (!pl) return [];
  return (await getPlaylistById(pl.id)).tracks.map((t) => t.trackId);
}

function waitUntil(predicate, timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      if (predicate()) return resolve();
      if (Date.now() - started > timeoutMs) return reject(new Error('condição não atingida'));
      setTimeout(tick, 5);
    };
    tick();
  });
}

test.beforeEach(async () => {
  resetAllMocks();
  setMediaProviderBooting(false);
  await initDatabase();
});

test.afterEach(async () => {
  AppState.currentState = 'active';
  delete NativeModules.SonaryStreamProxy;
  delete NativeModules.SonaryPlaylistImportService;
  resetBackgroundTimerForTest();
  setMediaProviderBooting(false);
  await dismissExternalImportJob().catch(() => {});
});

test('falha passageira volta para a fila e a faixa é importada na nova rodada', async () => {
  let failuresLeft = 2;
  const { search } = makeSearch((query) => {
    if (query.includes('Faixa Instável') && failuresLeft > 0) {
      failuresLeft -= 1;
      return true;
    }
    return false;
  });

  const job = await startJob(tracksOf('Faixa Boa', 'Faixa Instável', 'Outra Boa'), {
    searchTracks: search,
    retryPolicyOverride: { maxSearchAttempts: 3, outageErrorThreshold: 10 },
  });
  const done = await job.completion;

  assert.strictEqual(done.status, 'completed');
  assert.strictEqual(done.notFoundItems.length, 0, 'falha de busca não pode virar "não encontrada"');
  assert.strictEqual(done.tracksImported, 3);
  assert.deepStrictEqual(done.playlists[0].resolvedIndices, [0, 1, 2]);
  assert.strictEqual(done.playlists[0].retryAttempts, undefined, 'tentativas limpas ao concluir');
  const ids = await playlistTrackIds('Playlist Instável');
  assert.ok(ids.includes('id_Faixa_Instável'));
});

test('ao esgotar as tentativas a faixa vai para a revisão marcada como "busca falhou"', async () => {
  const { search, calls } = makeSearch((query) => query.includes('Sempre Falha'));

  const job = await startJob(tracksOf('Faixa Boa', 'Sempre Falha'), {
    searchTracks: search,
    retryPolicyOverride: { maxSearchAttempts: 3, outageErrorThreshold: 10 },
  });
  const done = await job.completion;

  assert.strictEqual(done.status, 'completed');
  assert.strictEqual(done.tracksImported, 1);
  assert.strictEqual(done.notFoundItems.length, 1);
  const item = done.notFoundItems[0];
  assert.strictEqual(item.source.title, 'Sempre Falha');
  assert.strictEqual(item.searchFailed, true);
  // Busca travada não é repetida na hora: uma busca por tentativa
  assert.strictEqual(calls.filter((q) => q.includes('Sempre Falha')).length, 3);

  const persisted = JSON.parse(await getAppSetting(EXTERNAL_IMPORT_JOB_KEY));
  assert.strictEqual(persisted.notFoundItems[0].searchFailed, true, 'marca sobrevive a reinício');
  assert.strictEqual(persisted.retryState, undefined);
});

test('queda da fonte (erros seguidos) interrompe a rodada sem gastar tentativas', async () => {
  // Com 1 tentativa por faixa, qualquer erro contado iria direto para a revisão
  let outageCalls = 4; // 2 faixas da rodada + 2 testes de uma música só
  const { search, calls } = makeSearch(() => {
    if (outageCalls > 0) {
      outageCalls -= 1;
      return true;
    }
    return false;
  });

  const job = await startJob(tracksOf('Um', 'Dois', 'Três', 'Quatro', 'Cinco'), {
    searchTracks: search,
    retryPolicyOverride: { maxSearchAttempts: 1, outageErrorThreshold: 2 },
  });
  const done = await job.completion;

  assert.strictEqual(done.status, 'completed');
  assert.strictEqual(done.notFoundItems.length, 0, 'faixas da queda não podem ir para a revisão');
  assert.strictEqual(done.tracksImported, 5);
  assert.strictEqual(
    calls.length,
    4 + 5,
    'a rodada parou na queda (não queimou as 5 faixas) e a seguinte buscou cada faixa uma vez'
  );
});

test('fonte recarregando: espera o novo registro em vez de buscar e falhar', async () => {
  const prevProvider = hasRegisteredMediaProvider() ? getMediaProvider() : null;
  const { search, calls } = makeSearch(() => false);
  setMediaProviderBooting(true);
  try {
    const job = await startJob(tracksOf('Um', 'Dois'), {
      searchTracks: search,
      retryPolicyOverride: { outageBackoffMs: [60_000] },
    });
    await waitUntil(() => getExternalImportJobSnapshot()?.retryState?.kind === 'waiting_provider');
    assert.strictEqual(calls.length, 0, 'nenhuma busca enquanto a sandbox recarrega');

    // Sandbox pronta de novo: registro do provedor acorda a espera de 60s na hora
    registerMediaProvider({ ...(prevProvider || {}), id: 'reloaded-provider' });
    const done = await job.completion;
    assert.strictEqual(done.status, 'completed');
    assert.strictEqual(done.tracksImported, 2);
    assert.strictEqual(done.retryState, undefined);
  } finally {
    if (prevProvider) registerMediaProvider(prevProvider);
  }
});

test('fonte sem resposta por muito tempo pausa o job e retoma quando ela volta', async () => {
  const prevProvider = hasRegisteredMediaProvider() ? getMediaProvider() : null;
  let providerDown = true;
  const { search } = makeSearch(() => providerDown);
  try {
    const job = await startJob(tracksOf('Um', 'Dois', 'Três'), {
      searchTracks: search,
      retryPolicyOverride: { maxSearchAttempts: 1, outageErrorThreshold: 2, maxOutageStreak: 2 },
    });
    const paused = await job.completion;

    assert.strictEqual(paused.status, 'paused_offline');
    assert.strictEqual(paused.pauseReason, 'provider_unresponsive');
    assert.strictEqual(paused.notFoundItems.length, 0, 'queda longa não descarta faixas');
    assert.strictEqual(paused.tracksImported, 0);
    const persisted = JSON.parse(await getAppSetting(EXTERNAL_IMPORT_JOB_KEY));
    assert.strictEqual(persisted.pauseReason, 'provider_unresponsive');

    // A sandbox recarrega e registra o provedor de novo: o job retoma sozinho
    providerDown = false;
    registerMediaProvider({ ...(prevProvider || {}), id: 'recovered-provider' });
    await waitUntil(() => getExternalImportJobSnapshot()?.status === 'completed');
    const done = await waitForExternalImportJobIdle();
    assert.strictEqual(done.tracksImported, 3);
    assert.strictEqual(done.pauseReason, undefined);
  } finally {
    if (prevProvider) registerMediaProvider(prevProvider);
  }
});

test('job pausado por fonte sem resposta retoma ao voltar ao app (hydrate)', async () => {
  let providerDown = true;
  const { search } = makeSearch(() => providerDown);
  const job = await startJob(tracksOf('Um', 'Dois'), {
    searchTracks: search,
    retryPolicyOverride: { maxSearchAttempts: 1, outageErrorThreshold: 1, maxOutageStreak: 1 },
  });
  assert.strictEqual((await job.completion).pauseReason, 'provider_unresponsive');

  providerDown = false;
  await hydrateExternalImportJob({ isOffline: false, hasMediaProvider: true });
  const done = await waitForExternalImportJobIdle();
  assert.strictEqual(done.status, 'completed');
  assert.strictEqual(done.tracksImported, 2);
});

test('cancelar durante a espera de nova tentativa encerra na hora, sem esperar o atraso', async () => {
  const { search } = makeSearch((query) => query.includes('Sempre Falha'));
  const job = await startJob(tracksOf('Faixa Boa', 'Sempre Falha'), {
    searchTracks: search,
    retryPolicyOverride: { maxSearchAttempts: 3, outageErrorThreshold: 10, retryRoundDelaysMs: [60_000] },
  });
  await waitUntil(() => getExternalImportJobSnapshot()?.retryState?.kind === 'retrying');
  const snap = getExternalImportJobSnapshot();
  assert.strictEqual(snap.retryState.pendingCount, 1);
  assert.strictEqual(snap.playlists[0].retryAttempts['1'], 1);

  const persisted = JSON.parse(await getAppSetting(EXTERNAL_IMPORT_JOB_KEY));
  assert.deepStrictEqual(persisted.playlists[0].retryAttempts, { 1: 1 }, 'tentativas salvas no SQLite');
  assert.strictEqual(persisted.retryState, undefined, 'espera não é persistida');

  const started = Date.now();
  await cancelExternalImportJob();
  const done = await job.completion;
  assert.strictEqual(done.status, 'cancelled');
  assert.ok(Date.now() - started < 1000, 'cancelamento acorda a espera de 60s');
  assert.strictEqual(done.tracksImported, 1, 'faixa já importada é preservada');
});

test('tentativas salvas sobrevivem a reinício e continuam contando', async () => {
  const { search, calls } = makeSearch((query) => query.includes('Sempre Falha'));
  const job = await startJob(tracksOf('Sempre Falha'), {
    searchTracks: search,
    retryPolicyOverride: { maxSearchAttempts: 2, outageErrorThreshold: 10, retryRoundDelaysMs: [60_000] },
  });
  await waitUntil(() => getExternalImportJobSnapshot()?.retryState?.kind === 'retrying');
  void job.completion.catch(() => {});

  // Processo morre durante a espera
  resetExternalImportMemoryOnlyForTests();
  calls.length = 0;
  await hydrateExternalImportJob({
    isOffline: false,
    hasMediaProvider: true,
    matchOptionsOverride: { ...FAST_MATCH, searchTracks: search },
    retryPolicyOverride: { ...NO_WAIT_POLICY, maxSearchAttempts: 2, outageErrorThreshold: 10 },
  });
  const done = await waitForExternalImportJobIdle();
  assert.strictEqual(done.status, 'completed');
  assert.strictEqual(calls.length, 1, 'só a tentativa que faltava');
  assert.strictEqual(done.notFoundItems.length, 1);
  assert.strictEqual(done.notFoundItems[0].searchFailed, true);
});

test('tela da Fase 2 mostra nova tentativa, espera da fonte e pausa por fonte sem resposta', async () => {
  const baseJob = {
    jobId: 'impjob_ui',
    sourceId: 'example-music',
    sourceName: 'Example Music',
    status: 'running',
    playlists: [
      {
        externalId: 'pl_ui',
        name: 'Playlist UI',
        description: null,
        coverUrl: null,
        isLikedSongs: false,
        likedSongsMode: 'favorites',
        targetPlaylistId: null,
        targetPlaylistName: 'Playlist UI',
        tracks: tracksOf('Um', 'Dois', 'Três'),
        resolvedIndices: [0],
        matchedTrackIds: [],
        matchedCount: 0,
        status: 'matching',
      },
    ],
    activePlaylistIndex: 0,
    currentTrackTitle: '',
    playlistsImported: 0,
    tracksImported: 0,
    lowConfidenceItems: [],
    notFoundItems: [],
    warnings: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  const props = (jobState) => ({
    visible: true,
    sources: [],
    importAuthHosts: [],
    hasMediaProvider: true,
    isOffline: false,
    jobState,
    onClose: () => {},
    onPlaylistsUpdated: () => {},
  });
  const phaseText = (tree) => getAllText(tree.root.findByProps({ testID: 'external-import-sync-phase' }));

  let tree;
  await actAsync(async () => {
    tree = renderer.create(
      React.createElement(
        ExternalImportModal,
        props({ ...baseJob, retryState: { kind: 'retrying', pendingCount: 2, until: Date.now() + 2000 } })
      )
    );
  });
  assert.ok(phaseText(tree).includes('Tentando de novo 2 músicas (1 de 3)'));

  await actAsync(async () => {
    tree.update(
      React.createElement(
        ExternalImportModal,
        props({ ...baseJob, retryState: { kind: 'waiting_provider', pendingCount: 2, until: Date.now() } })
      )
    );
  });
  assert.ok(phaseText(tree).includes('Aguardando a fonte de músicas responder (1 de 3)'));

  await actAsync(async () => {
    tree.update(
      React.createElement(
        ExternalImportModal,
        props({ ...baseJob, status: 'paused_offline', pauseReason: 'provider_unresponsive' })
      )
    );
  });
  assert.ok(phaseText(tree).includes('A fonte de músicas não respondeu'));

  await actAsync(async () => {
    tree.update(React.createElement(ExternalImportModal, props({ ...baseJob, status: 'paused_offline', pauseReason: 'offline' })));
  });
  assert.ok(phaseText(tree).includes('Retoma ao reconectar'));

  // Resumo: só a faixa cuja busca falhou recebe a explicação
  const finished = {
    ...baseJob,
    status: 'completed',
    notFoundItems: [
      {
        key: 'nf_failed',
        playlistExternalId: 'pl_ui',
        targetPlaylistId: null,
        targetPlaylistName: 'Playlist UI',
        source: { title: 'Instável', artist: 'Banda' },
        status: 'not_found',
        alternatives: [],
        searchFailed: true,
      },
      {
        key: 'nf_real',
        playlistExternalId: 'pl_ui',
        targetPlaylistId: null,
        targetPlaylistName: 'Playlist UI',
        source: { title: 'Inexistente', artist: 'Banda' },
        status: 'not_found',
        alternatives: [],
      },
    ],
  };
  await actAsync(async () => {
    tree.update(React.createElement(ExternalImportModal, props(finished)));
  });
  const hints = tree.root.findAll((n) => n.props && /^external-import-search-failed-/.test(n.props.testID || '') && typeof n.type === 'string');
  assert.strictEqual(hints.length, 1);
  assert.strictEqual(hints[0].props.testID, 'external-import-search-failed-0');
  await actAsync(async () => {
    tree.unmount();
  });
});

test('cancelar durante busca pendurada encerra na hora sem esperar timeout nem salvar faixa tardia', async () => {
  let resolveHung;
  let hungStarted;
  const hungStartedPromise = new Promise((r) => {
    hungStarted = r;
  });

  const search = async (query) => {
    if (query.includes('Faixa Rápida')) {
      return [makeTrack('id_rapida', 'Faixa Rápida')];
    }
    hungStarted();
    return new Promise((resolve) => {
      resolveHung = resolve;
    });
  };

  const job = await startJob(tracksOf('Faixa Rápida', 'Faixa Pendurada'), {
    searchTracks: search,
    retryPolicyOverride: { maxSearchAttempts: 2, outageErrorThreshold: 10 },
  });

  await hungStartedPromise;

  let tree;
  await actAsync(async () => {
    tree = renderer.create(
      React.createElement(ExternalImportModal, {
        visible: true,
        sources: [],
        importAuthHosts: [],
        hasMediaProvider: true,
        onClose: () => {},
        onPlaylistsUpdated: () => {},
      })
    );
  });

  const startedAt = Date.now();
  await actAsync(async () => {
    tree.root.findByProps({ testID: 'external-import-cancel-btn' }).props.onPress();
  });
  await actAsync(async () => {
    tree.root.findByProps({ testID: 'external-import-cancel-confirm-btn' }).props.onPress();
    await job.completion;
  });
  const elapsedMs = Date.now() - startedAt;

  const done = await job.completion;
  assert.strictEqual(done.status, 'cancelled');
  assert.ok(elapsedMs < 500, `Cancelamento deve ser imediato sem esperar RPC (${elapsedMs}ms)`);
  assert.strictEqual(done.tracksImported, 1);

  const summaryText = getAllText(tree.root.findByProps({ testID: 'external-import-summary' }));
  assert.ok(summaryText.includes('Importação cancelada'));

  // Mesmo que a busca antiga responda depois, não deve gravar nada nem disparar erro
  resolveHung?.([makeTrack('id_tardia', 'Faixa Pendurada')]);
  await new Promise((r) => setTimeout(r, 20));
  const ids = await playlistTrackIds('Playlist Instável');
  assert.deepStrictEqual(ids, ['id_rapida']);

  await actAsync(async () => {
    tree.unmount();
  });
});

test('cache compartilhado evita buscar a mesma música novamente em outra playlist do mesmo job', async () => {
  const { search, calls } = makeSearch(() => false);
  const job = await startExternalImportJob(
    {
      sourceId: 'example-music',
      sourceName: 'Example Music',
      playlists: [
        {
          externalId: 'pl_a',
          name: 'Playlist A',
          likedSongsMode: 'favorites',
          tracks: tracksOf('Música Comum', 'Exclusiva A'),
        },
        {
          externalId: 'pl_b',
          name: 'Playlist B',
          likedSongsMode: 'favorites',
          tracks: tracksOf('Música Comum', 'Exclusiva B'),
        },
      ],
    },
    {
      isOffline: false,
      hasMediaProvider: true,
      matchOptionsOverride: { ...FAST_MATCH, searchTracks: search },
      retryPolicyOverride: NO_WAIT_POLICY,
    }
  );
  const done = await job.completion;

  assert.strictEqual(done.status, 'completed');
  assert.strictEqual(done.tracksImported, 4);
  assert.strictEqual(
    calls.filter((q) => q.includes('Música Comum')).length,
    1,
    'Faixa presente em duas playlists do mesmo job deve ser buscada apenas uma vez'
  );
  assert.ok((await playlistTrackIds('Playlist A')).includes('id_Música_Comum'));
  assert.ok((await playlistTrackIds('Playlist B')).includes('id_Música_Comum'));
});

test('trackMatcher reduz concorrência sob HTTP 429 e conclui lote sem perder faixas', async () => {
  const failedOnce = new Set();
  let inFlight = 0;
  let completedSuccesses = 0;
  let maxInFlightWhileThrottled = 0;

  const batch = await matchExternalTracks(
    tracksOf('Faixa 1', 'Faixa 2', 'Faixa 3', 'Faixa 4', 'Faixa 5', 'Faixa 6'),
    {
      concurrency: 3,
      requestDelayMs: 0,
      retryBackoffMs: 0,
      searchTracks: async (query) => {
        if ((query.includes('Faixa 1') || query.includes('Faixa 2')) && !failedOnce.has(query)) {
          failedOnce.add(query);
          throw new Error('HTTP 429 Too Many Requests');
        }
        inFlight += 1;
        if (failedOnce.size >= 2 && completedSuccesses < 3 && inFlight > maxInFlightWhileThrottled) {
          maxInFlightWhileThrottled = inFlight;
        }
        await new Promise((r) => setTimeout(r, 15));
        inFlight -= 1;
        completedSuccesses += 1;
        const title = query.replace(/^Banda\s+/, '');
        return [makeTrack(`id_${title.replace(/\s+/g, '_')}`, title)];
      },
    }
  );

  assert.strictEqual(batch.cancelled, false);
  assert.strictEqual(batch.matched.length, 6);
  assert.strictEqual(failedOnce.size, 2);
  assert.strictEqual(
    maxInFlightWhileThrottled,
    1,
    `Após 2x HTTP 429 concorrência deve cair de 3 para 1 (observado: ${maxInFlightWhileThrottled})`
  );
});

test('Cenário Climax 26/33: app vai para background com setTimeout JS congelado e conclui 33/33 via timers nativos', async () => {
  const origSetTimeout = global.setTimeout;
  const origClearTimeout = global.clearTimeout;
  let jsFrozen = false;
  let nativeTimersFired = 0;

  NativeModules.SonaryStreamProxy = {
    scheduleTimer: (id, _delayMs) => {
      setImmediate(() => {
        nativeTimersFired += 1;
        NativeEventEmitter.__emit('SonaryBackgroundTimerFired', { timerId: id });
      });
    },
    cancelTimer: () => {},
    cancelAllTimers: () => {},
    addListener: () => {},
    removeListeners: () => {},
  };
  resetBackgroundTimerForTest();

  const tracks = Array.from({ length: 33 }, (_, i) => ({
    title: `Climax Track ${i + 1}`,
    artist: 'Banda',
    durationSec: 200,
  }));

  let processed = 0;
  const searchTracks = async (query) => {
    processed += 1;
    if (processed === 26 && !jsFrozen) {
      jsFrozen = true;
      AppState.__emitState('background');
      // Congela JavaTimerManager JS daqui em diante
      global.setTimeout = () => ({ unref() {} });
      global.clearTimeout = () => {};
    }
    const title = query.replace(/^Banda\s+/, '');
    return [makeTrack(`id_${title.replace(/\s+/g, '_')}`, title)];
  };

  try {
    const job = await startExternalImportJob(
      {
        sourceId: 'example-music',
        sourceName: 'Example Music',
        playlists: [{ externalId: 'pl_climax', name: 'Climax', likedSongsMode: 'favorites', tracks }],
      },
      {
        isOffline: false,
        hasMediaProvider: true,
        matchOptionsOverride: { concurrency: 3, requestDelayMs: 50, retryBackoffMs: 350, searchTracks },
        retryPolicyOverride: NO_WAIT_POLICY,
      }
    );

    const done = await job.completion;
    assert.strictEqual(done.status, 'completed');
    assert.strictEqual(done.tracksImported, 33);
    assert.strictEqual(done.playlists[0].resolvedIndices.length, 33);
    assert.ok(nativeTimersFired >= 7, `Timers nativos devem impulsionar as faixas 26..33 (disparados: ${nativeTimersFired})`);
  } finally {
    global.setTimeout = origSetTimeout;
    global.clearTimeout = origClearTimeout;
    AppState.__emitState('active');
  }
});

test('waitBeforeRetry acorda em 0ms quando onReady dispara durante persistência SQLite (época de registro)', async () => {
  const prevProvider = hasRegisteredMediaProvider() ? getMediaProvider() : null;
  const origSetAppSetting = database.setAppSetting;
  let injectedReadyDuringPersist = false;
  let failBatch = true;

  database.setAppSetting = async (key, value) => {
    const res = await origSetAppSetting(key, value);
    // Simula onReady da nova WebView disparando durante o enqueuePersistJob logo após outageDetected
    if (key === EXTERNAL_IMPORT_JOB_KEY && failBatch && !injectedReadyDuringPersist) {
      try {
        const parsed = JSON.parse(value);
        if (parsed.status === 'running' && parsed.playlists?.[0]?.status === 'matching') {
          injectedReadyDuringPersist = true;
          failBatch = false;
          registerMediaProvider({ ...(prevProvider || {}), id: 'fast-reloaded-provider' });
        }
      } catch {
        // ignore
      }
    }
    return res;
  };

  const { search } = makeSearch(() => failBatch);
  try {
    const startedAt = Date.now();
    const job = await startJob(tracksOf('Faixa 1', 'Faixa 2', 'Faixa 3', 'Faixa 4'), {
      searchTracks: search,
      retryPolicyOverride: {
        maxSearchAttempts: 1,
        outageErrorThreshold: 2,
        outageBackoffMs: [60_000],
      },
    });
    const done = await job.completion;
    const elapsed = Date.now() - startedAt;

    assert.strictEqual(injectedReadyDuringPersist, true);
    assert.strictEqual(done.status, 'completed');
    assert.strictEqual(done.tracksImported, 4);
    assert.ok(elapsed < 1000, `Não deve dormir os 60s quando onReady ocorreu durante persistência (${elapsed}ms)`);
  } finally {
    database.setAppSetting = origSetAppSetting;
    if (prevProvider) registerMediaProvider(prevProvider);
  }
});

test('hydrateExternalImportJob acorda backoff imediatamente ao voltar ao app e não derruba job quando isMediaProviderBooting() === true', async () => {
  let failOnce = true;
  const { search } = makeSearch(() => failOnce);

  const job = await startJob(tracksOf('Faixa A', 'Faixa B'), {
    searchTracks: search,
    retryPolicyOverride: {
      maxSearchAttempts: 3,
      outageErrorThreshold: 10,
      retryRoundDelaysMs: [60_000],
    },
  });

  await waitUntil(() => getExternalImportJobSnapshot()?.retryState?.kind === 'retrying');

  // 1. Chamada de hydrate com hasMediaProvider: false ENQUANTO booting=true não pode pausar o job como offline
  setMediaProviderBooting(true);
  await hydrateExternalImportJob({ isOffline: false, hasMediaProvider: false });
  assert.strictEqual(
    getExternalImportJobSnapshot()?.status,
    'running',
    'Boot transitório da sandbox não pode derrubar job para paused_offline'
  );

  // 2. Quando a sandbox termina de carregar e o app volta a active, hydrate acorda a espera de 60s na hora
  failOnce = false;
  setMediaProviderBooting(false);
  const wakeStart = Date.now();
  await hydrateExternalImportJob({ isOffline: false, hasMediaProvider: true });
  const done = await job.completion;
  assert.strictEqual(done.status, 'completed');
  assert.strictEqual(done.tracksImported, 2);
  assert.ok(Date.now() - wakeStart < 1000, 'hydrateExternalImportJob deve acordar waitBeforeRetry na hora');
});

test('MediaProviderWebViewHost: suspende recargas em background sem matar a extensão, elimina provider zumbi e alterna keepAlive nativo', async () => {
  const { manifest, bundle } = getTestExtensionFixture();
  const origFetch = global.fetch;
  global.fetch = async (url) => ({
    ok: true,
    status: 200,
    text: async () => (String(url).endsWith('.json') ? JSON.stringify(manifest) : bundle),
  });

  const keepAliveCalls = [];
  NativeModules.SonaryPlaylistImportService = {
    startOrUpdate: async () => {},
    finish: async () => {},
    stop: async () => {},
    setWebViewRendererKeepAlive: async (tag, keepAlive) => {
      keepAliveCalls.push({ tag, keepAlive });
      return true;
    },
  };

  let sentToHost = [];
  global.__sonaryWebViewMock = {
    onInjectJavaScript: (code) => {
      const match = String(code).match(/window\.__SONARY_ON_HOST_MESSAGE__\((\{[\s\S]*\})\);/);
      if (match) sentToHost.push(JSON.parse(match[1]));
    },
  };

  let tree;
  try {
    resetExtensionManagerForTest();
    const review = await inspectExtensionFromUrl(TEST_EXTENSION_MANIFEST_URL);
    await installReviewedExtension(review);

    await actAsync(async () => {
      tree = renderer.create(
        React.createElement(MediaProviderWebViewHost, { disableBootDefer: true }),
        { createNodeMock: () => ({ _tag: 77 }) }
      );
    });

    // Boot inicial -> ready
    let wv = tree.root.findByType('WebView');
    await actAsync(async () => {
      wv.props.onMessage({
        nativeEvent: { data: JSON.stringify({ type: 'ready', providerId: manifest.id }) },
      });
    });

    // Job em execução ativa keepAlive = true no renderer nativo
    let releaseTrack;
    const job = await startJob(tracksOf('KeepAlive Track'), {
      searchTracks: () =>
        new Promise((resolve) => {
          releaseTrack = () => resolve([makeTrack('trk_ka', 'KeepAlive Track')]);
        }),
    });
    await actAsync(async () => {
      await waitUntil(() => keepAliveCalls.some((c) => c.tag === 77 && c.keepAlive === true));
    });

    // 1. Sem provider zumbi: durante recovery, chamada no provider antigo aguarda nova bridge e conclui com sucesso
    const oldProvider = getMediaProvider();
    await actAsync(async () => {
      wv.props.onRenderProcessGone({ nativeEvent: { didCrash: false } });
    });
    assert.strictEqual(isMediaProviderBooting(), true);

    sentToHost = [];
    const forwardedCall = oldProvider.searchTracks('Climax');
    const wvReloaded = tree.root.findByType('WebView');
    assert.notStrictEqual(wvReloaded, wv);
    await actAsync(async () => {
      wvReloaded.props.onMessage({
        nativeEvent: { data: JSON.stringify({ type: 'ready', providerId: manifest.id }) },
      });
    });
    const rpcCallMsg = sentToHost.find((m) => m.type === 'rpc_call' && m.method === 'searchTracks');
    assert.ok(rpcCallMsg, 'Chamada feita durante recovery deve ser roteada à nova bridge sem erro de runtime encerrado');
    await actAsync(async () => {
      wvReloaded.props.onMessage({
        nativeEvent: {
          data: JSON.stringify({
            type: 'rpc_result',
            id: rpcCallMsg.id,
            result: [makeTrack('trk_forwarded', 'Climax')],
          }),
        },
      });
    });
    const forwardedTracks = await forwardedCall;
    assert.strictEqual(forwardedTracks[0].id, 'trk_forwarded');

    // 2. Em background, falhas repetidas suspendem recargas após 1 tentativa sem derrubar extensão para status='error'
    await actAsync(async () => {
      AppState.__emitState('background');
    });
    const wvBeforeBg = tree.root.findByType('WebView');
    // 1ª queda em background: permite 1 recarga
    await actAsync(async () => {
      wvBeforeBg.props.onRenderProcessGone({ nativeEvent: { didCrash: false } });
    });
    const wvBg1 = tree.root.findByType('WebView');
    assert.notStrictEqual(wvBg1, wvBeforeBg);

    // 2ª, 3ª, 4ª, 5ª, 6ª quedas em background: suspende em vez de estourar 5 falhas e matar a extensão
    for (let i = 0; i < 6; i += 1) {
      await actAsync(async () => {
        tree.root.findByType('WebView').props.onRenderProcessGone({ nativeEvent: { didCrash: false } });
      });
    }
    assert.strictEqual(tree.root.findByType('WebView'), wvBg1, 'Não deve continuar recarregando em loop em background');
    assert.notStrictEqual(
      getExtensionManagerSnapshot().status,
      'error',
      'Extensão não pode morrer em status=error enquanto congelada em background'
    );
    assert.strictEqual(isMediaProviderBooting(), true);

    // 3. Ao voltar para 'active', recarrega imediatamente e volta ao normal
    await actAsync(async () => {
      AppState.__emitState('active');
    });
    const wvAfterResume = tree.root.findByType('WebView');
    assert.notStrictEqual(wvAfterResume, wvBg1, 'Retorno a active deve recarregar a sandbox imediatamente');
    await actAsync(async () => {
      wvAfterResume.props.onMessage({
        nativeEvent: { data: JSON.stringify({ type: 'ready', providerId: manifest.id }) },
      });
    });
    assert.strictEqual(isMediaProviderBooting(), false);
    assert.strictEqual(getExtensionManagerSnapshot().status, 'active');

    // Concluir o job devolve keepAlive = false
    releaseTrack();
    await job.completion;
    await actAsync(async () => {
      await waitUntil(() => keepAliveCalls[keepAliveCalls.length - 1]?.keepAlive === false);
    });
  } finally {
    global.__sonaryWebViewMock = undefined;
    global.fetch = origFetch;
    AppState.__emitState('active');
    if (tree) await actAsync(async () => tree.unmount());
  }
});

test('MediaProviderWebViewHost: ping no retorno do background segura booting=true e redireciona buscas sem erro quando ping falha', async () => {
  const { manifest, bundle } = getTestExtensionFixture();
  const origFetch = global.fetch;
  const origDateNow = Date.now;
  let fakeNow = origDateNow();
  Date.now = () => fakeNow;

  const scheduled = [];
  NativeModules.SonaryStreamProxy = {
    scheduleTimer: (id, delayMs) => scheduled.push({ id, delayMs }),
    cancelTimer: () => {},
    cancelAllTimers: () => {},
    addListener: () => {},
    removeListeners: () => {},
  };
  resetBackgroundTimerForTest();

  global.fetch = async (url) => ({
    ok: true,
    status: 200,
    text: async () => (String(url).endsWith('.json') ? JSON.stringify(manifest) : bundle),
  });

  let sentToHost = [];
  global.__sonaryWebViewMock = {
    onInjectJavaScript: (code) => {
      const match = String(code).match(/window\.__SONARY_ON_HOST_MESSAGE__\((\{[\s\S]*\})\);/);
      if (match) sentToHost.push(JSON.parse(match[1]));
    },
  };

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

    const wv1 = tree.root.findByType('WebView');
    await actAsync(async () => {
      wv1.props.onMessage({
        nativeEvent: { data: JSON.stringify({ type: 'ready', providerId: manifest.id }) },
      });
    });

    // 1. Atividade recente (< 5s): retorno a active NÃO dispara ping nem ativa booting
    await actAsync(async () => {
      AppState.__emitState('background');
      fakeNow += 1000;
      AppState.__emitState('active');
    });
    assert.strictEqual(sentToHost.filter((m) => m.type === 'ping').length, 0);
    assert.strictEqual(isMediaProviderBooting(), false);

    // 2. Sem atividade recente (> 5s): retorno a active dispara ping(1200) segurando booting=true
    const providerBeforePing = getMediaProvider();
    await actAsync(async () => {
      AppState.__emitState('background');
      fakeNow += 10_000;
      AppState.__emitState('active');
    });
    const pingTimer = scheduled.find((t) => t.delayMs === 1200);
    assert.ok(pingTimer, 'Deve agendar ping de 1200ms ao retornar sem atividade recente');
    assert.strictEqual(isMediaProviderBooting(), true, 'Deve segurar booting=true durante o ping de retorno');

    // Chamada disparada durante o ping fica retida na comporta (não bate na bridge congelada)
    sentToHost = [];
    const resumedSearch = providerBeforePing.searchTracks('Resumed Song');
    await Promise.resolve();
    assert.strictEqual(
      sentToHost.filter((m) => m.type === 'rpc_call').length,
      0,
      'Busca durante o ping de retorno não deve ser enviada para a bridge possivelmente congelada'
    );

    // Ping estoura (bridge antiga congelada) -> recarrega WebView e redireciona a busca retida para a nova bridge
    await actAsync(async () => {
      NativeEventEmitter.__emit('SonaryBackgroundTimerFired', { timerId: pingTimer.id });
    });
    const wv2 = tree.root.findByType('WebView');
    assert.notStrictEqual(wv2, wv1);
    await actAsync(async () => {
      wv2.props.onMessage({
        nativeEvent: { data: JSON.stringify({ type: 'ready', providerId: manifest.id }) },
      });
    });
    const forwardedRpc = sentToHost.find((m) => m.type === 'rpc_call' && m.method === 'searchTracks');
    assert.ok(forwardedRpc, 'Busca retida durante o ping deve executar na nova bridge assim que ficar pronta');
    await actAsync(async () => {
      wv2.props.onMessage({
        nativeEvent: {
          data: JSON.stringify({
            type: 'rpc_result',
            id: forwardedRpc.id,
            result: [makeTrack('trk_resumed', 'Resumed Song')],
          }),
        },
      });
    });
    const tracks = await resumedSearch;
    assert.strictEqual(tracks[0].id, 'trk_resumed');
  } finally {
    Date.now = origDateNow;
    global.__sonaryWebViewMock = undefined;
    global.fetch = origFetch;
    AppState.__emitState('active');
    if (tree) await actAsync(async () => tree.unmount());
  }
});

test('LibrarySection exibe subtítulo fiel para waiting_provider, retrying e pauseReason provider_unresponsive', async () => {
  const baseJob = {
    jobId: 'impjob_banner',
    sourceId: 'example-music',
    sourceName: 'Example Music',
    status: 'running',
    playlists: [
      {
        externalId: 'pl_climax',
        name: 'Climax',
        description: null,
        coverUrl: null,
        isLikedSongs: false,
        likedSongsMode: 'favorites',
        targetPlaylistId: null,
        targetPlaylistName: 'Climax',
        tracks: tracksOf('A', 'B', 'C'),
        resolvedIndices: [0, 1],
        matchedTrackIds: [],
        matchedCount: 2,
        status: 'matching',
      },
    ],
    activePlaylistIndex: 0,
    currentTrackTitle: '',
    playlistsImported: 1,
    tracksImported: 2,
    lowConfidenceItems: [],
    notFoundItems: [],
    warnings: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };

  const renderBanner = (job) =>
    React.createElement(LibrarySection, {
      playlists: [],
      isLoading: false,
      isQuickCreateVisible: false,
      quickCreateName: '',
      onChangeQuickCreateName: () => {},
      onToggleQuickCreate: () => {},
      onSubmitQuickCreate: () => {},
      onSelectPlaylist: () => {},
      externalImportJob: job,
    });

  let tree;
  try {
    await actAsync(async () => {
      tree = renderer.create(
        renderBanner({
          ...baseJob,
          retryState: { kind: 'waiting_provider', pendingCount: 1, until: Date.now() + 5000 },
        })
      );
    });
    assert.ok(
      getAllText(tree.root.findByProps({ testID: 'library-external-import-banner' })).includes(
        '2 de 3 músicas • Aguardando fonte...'
      )
    );

    await actAsync(async () => {
      tree.update(
        renderBanner({
          ...baseJob,
          retryState: { kind: 'retrying', pendingCount: 1, until: Date.now() + 2000 },
        })
      );
    });
    assert.ok(
      getAllText(tree.root.findByProps({ testID: 'library-external-import-banner' })).includes(
        '2 de 3 músicas • Tentando novamente...'
      )
    );

    await actAsync(async () => {
      tree.update(
        renderBanner({
          ...baseJob,
          status: 'paused_offline',
          pauseReason: 'provider_unresponsive',
          retryState: null,
        })
      );
    });
    assert.ok(
      getAllText(tree.root.findByProps({ testID: 'library-external-import-banner' })).includes(
        'Fonte sem resposta • Toque para ver'
      )
    );
  } finally {
    if (tree) await actAsync(async () => tree.unmount());
  }
});

test('Auditoria #1: WebView remontada presa sem ready destrava no retorno a active (resume_stuck_booting) e via watchdog READY_TIMEOUT_MS', async () => {
  const { manifest, bundle } = getTestExtensionFixture();
  const origFetch = global.fetch;
  global.fetch = async (url) => ({
    ok: true,
    status: 200,
    text: async () => (String(url).endsWith('.json') ? JSON.stringify(manifest) : bundle),
  });

  const scheduled = [];
  const cancelled = [];
  NativeModules.SonaryStreamProxy = {
    scheduleTimer: (id, delayMs) => scheduled.push({ id, delayMs }),
    cancelTimer: (id) => cancelled.push(id),
    cancelAllTimers: () => {},
    addListener: () => {},
    removeListeners: () => {},
  };
  resetBackgroundTimerForTest();

  let sentToHost = [];
  global.__sonaryWebViewMock = {
    onInjectJavaScript: (code) => {
      const match = String(code).match(/window\.__SONARY_ON_HOST_MESSAGE__\((\{[\s\S]*\})\);/);
      if (match) sentToHost.push(JSON.parse(match[1]));
    },
  };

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

    // Boot inicial emite ready (cancela o 1º watchdog de boot)
    const wv0 = tree.root.findByType('WebView');
    const initialWatchdog = scheduled.find((t) => t.delayMs === READY_TIMEOUT_MS);
    assert.ok(initialWatchdog, 'Deve agendar watchdog READY_TIMEOUT_MS via timer nativo');
    await actAsync(async () => {
      wv0.props.onMessage({
        nativeEvent: { data: JSON.stringify({ type: 'ready', providerId: manifest.id }) },
      });
    });
    assert.ok(cancelled.includes(initialWatchdog.id), 'onReady deve cancelar o watchdog de boot');

    // (a) 1ª queda em background abre recoveryGate e remonta WebView que NÃO emite ready
    const providerBeforeBg = getMediaProvider();
    await actAsync(async () => {
      AppState.__emitState('background');
    });
    await actAsync(async () => {
      wv0.props.onRenderProcessGone({ nativeEvent: { didCrash: false } });
    });
    const wvStuckBg = tree.root.findByType('WebView');
    assert.notStrictEqual(wvStuckBg, wv0);
    assert.strictEqual(isMediaProviderBooting(), true);

    // Chamada pendente aguardando recoveryGate durante a WebView presa
    const pendingCall = providerBeforeBg.searchTracks('Desbloqueada No Retorno');

    // Usuário volta para 'active' enquanto a WebView ainda está presa sem ready -> força recarga!
    sentToHost = [];
    await actAsync(async () => {
      AppState.__emitState('active');
    });
    const wvRecoveredOnResume = tree.root.findByType('WebView');
    assert.notStrictEqual(
      wvRecoveredOnResume,
      wvStuckBg,
      'AppState -> active com bridge !isReady() deve acionar resume_stuck_booting'
    );

    await actAsync(async () => {
      wvRecoveredOnResume.props.onMessage({
        nativeEvent: { data: JSON.stringify({ type: 'ready', providerId: manifest.id }) },
      });
    });
    const rpcMsg = sentToHost.find((m) => m.type === 'rpc_call' && m.method === 'searchTracks');
    assert.ok(rpcMsg, 'Chamada aguardando recoveryGate deve executar sem deadlock na WebView recarregada');
    await actAsync(async () => {
      wvRecoveredOnResume.props.onMessage({
        nativeEvent: {
          data: JSON.stringify({
            type: 'rpc_result',
            id: rpcMsg.id,
            result: [makeTrack('trk_unblocked', 'Desbloqueada No Retorno')],
          }),
        },
      });
    });
    assert.strictEqual((await pendingCall)[0].id, 'trk_unblocked');

    // (b) Watchdog READY_TIMEOUT_MS estoura quando uma nova WebView trava antes de ready
    const providerBeforeTimeout = getMediaProvider();
    scheduled.length = 0;
    await actAsync(async () => {
      wvRecoveredOnResume.props.onRenderProcessGone({ nativeEvent: { didCrash: false } });
    });
    const wvStuckFg = tree.root.findByType('WebView');
    const watchdogTimer = scheduled.find((t) => t.delayMs === READY_TIMEOUT_MS);
    assert.ok(watchdogTimer, 'WebView remontada deve agendar watchdog READY_TIMEOUT_MS');

    const callWaitingWatchdog = providerBeforeTimeout.searchTracks('Desbloqueada Por Watchdog');
    sentToHost = [];
    await actAsync(async () => {
      NativeEventEmitter.__emit('SonaryBackgroundTimerFired', { timerId: watchdogTimer.id });
    });
    const wvAfterWatchdog = tree.root.findByType('WebView');
    assert.notStrictEqual(
      wvAfterWatchdog,
      wvStuckFg,
      'Estouro de READY_TIMEOUT_MS deve disparar nova recarga automaticamente'
    );
    await actAsync(async () => {
      wvAfterWatchdog.props.onMessage({
        nativeEvent: { data: JSON.stringify({ type: 'ready', providerId: manifest.id }) },
      });
    });
    const rpcMsg2 = sentToHost.find((m) => m.type === 'rpc_call' && m.method === 'searchTracks');
    assert.ok(rpcMsg2);
    await actAsync(async () => {
      wvAfterWatchdog.props.onMessage({
        nativeEvent: {
          data: JSON.stringify({
            type: 'rpc_result',
            id: rpcMsg2.id,
            result: [makeTrack('trk_watchdog_ok', 'Desbloqueada Por Watchdog')],
          }),
        },
      });
    });
    assert.strictEqual((await callWaitingWatchdog)[0].id, 'trk_watchdog_ok');
  } finally {
    global.__sonaryWebViewMock = undefined;
    global.fetch = origFetch;
    AppState.__emitState('active');
    if (tree) await actAsync(async () => tree.unmount());
  }
});

test('Auditoria #2: evento task_removed preserva status running e resolvedIndices no SQLite sem cancelar, e unmount do Host limpa seu provider', async () => {
  let stopCalls = 0;
  NativeModules.SonaryPlaylistImportService = {
    startOrUpdate: async () => {},
    finish: async () => {},
    stop: async () => {
      stopCalls += 1;
    },
    addListener: () => {},
    removeListeners: () => {},
  };

  let releaseTrack2;
  let track2Started;
  const track2StartedPromise = new Promise((r) => {
    track2Started = r;
  });

  const searchTracks = async (query) => {
    if (query.includes('Faixa 1')) {
      return [makeTrack('trk_1', 'Faixa 1')];
    }
    if (query.includes('Faixa 2')) {
      track2Started();
      return new Promise((resolve) => {
        releaseTrack2 = () => resolve([makeTrack('trk_2', 'Faixa 2')]);
      });
    }
    return [makeTrack('trk_3', 'Faixa 3')];
  };

  const job = await startJob(tracksOf('Faixa 1', 'Faixa 2', 'Faixa 3'), {
    searchTracks,
  });
  await track2StartedPromise;

  // Usuário desliza o app nos Recentes -> serviço nativo emite task_removed
  NativeEventEmitter.__emit(PLAYLIST_IMPORT_EVENT_NAME, { type: 'task_removed' });
  const stoppedState = await job.completion;

  assert.strictEqual(stoppedState.status, 'running', 'task_removed não pode marcar job como cancelled');
  assert.strictEqual(stoppedState.pauseReason, undefined);
  assert.deepStrictEqual(stoppedState.playlists[0].resolvedIndices, [0]);
  assert.ok(stopCalls >= 1, 'Deve chamar notifyNativeStop ao sair por task_removed');

  const persisted = JSON.parse(await getAppSetting(EXTERNAL_IMPORT_JOB_KEY));
  assert.strictEqual(persisted.status, 'running', 'SQLite deve preservar status running para retomada');
  assert.deepStrictEqual(persisted.playlists[0].resolvedIndices, [0]);

  // Próxima abertura do app (memória limpa + hydrateExternalImportJob) retoma da Faixa 2 até concluir
  resetExternalImportMemoryOnlyForTests();
  const { search: resumeSearch, calls: resumeCalls } = makeSearch(() => false);
  await hydrateExternalImportJob({
    isOffline: false,
    hasMediaProvider: true,
    matchOptionsOverride: { ...FAST_MATCH, searchTracks: resumeSearch },
    retryPolicyOverride: NO_WAIT_POLICY,
  });
  const resumedDone = await waitForExternalImportJobIdle();
  assert.strictEqual(resumedDone.status, 'completed');
  assert.strictEqual(resumedDone.tracksImported, 3);
  assert.strictEqual(
    resumeCalls.some((q) => q.includes('Faixa 1')),
    false,
    'Não deve reprocessar faixa já salva antes do task_removed'
  );
  releaseTrack2?.();

  // Unmount do MediaProviderWebViewHost limpa apenas o provider registrado por esta instância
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
    const wv = tree.root.findByType('WebView');
    await actAsync(async () => {
      wv.props.onMessage({
        nativeEvent: { data: JSON.stringify({ type: 'ready', providerId: manifest.id }) },
      });
    });
    assert.strictEqual(hasRegisteredMediaProvider(), true);

    await actAsync(async () => {
      tree.unmount();
    });
    tree = null;
    assert.strictEqual(
      hasRegisteredMediaProvider(),
      false,
      'Unmount do Host deve resetar o provider descartado para evitar provider órfão'
    );
    assert.strictEqual(isMediaProviderBooting(), false);
  } finally {
    global.fetch = origFetch;
    if (tree) await actAsync(async () => tree.unmount());
  }
});

test('Auditoria #3: últimas 2 músicas (31/33) durante booting da sandbox não gastam tentativas e recuperação zera activeOutageStreak', async () => {
  const prevProvider = hasRegisteredMediaProvider() ? getMediaProvider() : null;
  const allTracks = Array.from({ length: 33 }, (_, i) => ({
    title: `Faixa ${i + 1}`,
    artist: 'Banda',
    durationSec: 200,
  }));

  let bootedOutageCount = 0;
  let remainingFailuresWhileBooting = 0;
  const searchTracks = async (query) => {
    // Nas últimas 2 músicas (32 e 33), simula 2 ciclos de booting da sandbox seguidos de recuperação
    if ((query.includes('Faixa 32') || query.includes('Faixa 33')) && bootedOutageCount < 2) {
      bootedOutageCount += 1;
      remainingFailuresWhileBooting = 2;
      setMediaProviderBooting(true);
      setTimeout(() => {
        registerMediaProvider({ ...(prevProvider || {}), id: `recovered_${bootedOutageCount}` });
      }, 15);
      throw new Error('Sandbox pausada em segundo plano.');
    }
    if (remainingFailuresWhileBooting > 0 && isMediaProviderBooting()) {
      remainingFailuresWhileBooting -= 1;
      throw new Error('Sandbox pausada em segundo plano.');
    }
    const title = query.replace(/^Banda\s+/, '');
    return [makeTrack(`id_${title.replace(/\s+/g, '_')}`, title)];
  };

  try {
    // maxSearchAttempts: 1 garante que qualquer tentativa descontada mandaria a faixa para notFoundItems!
    // maxOutageStreak: 1 prova que activeOutageStreak foi zerado na 1ª recuperação para suportar a 2ª sem pausar!
    const job = await startExternalImportJob(
      {
        sourceId: 'example-music',
        sourceName: 'Example Music',
        playlists: [{ externalId: 'pl_tail', name: 'Climax Final', likedSongsMode: 'favorites', tracks: allTracks }],
      },
      {
        isOffline: false,
        hasMediaProvider: true,
        matchOptionsOverride: { concurrency: 1, requestDelayMs: 0, retryBackoffMs: 0, searchTracks },
        retryPolicyOverride: {
          maxSearchAttempts: 1,
          outageErrorThreshold: 4,
          outageBackoffMs: [60_000],
          maxOutageStreak: 1,
          retryRoundDelaysMs: [0],
        },
      }
    );

    const done = await job.completion;
    assert.strictEqual(done.status, 'completed');
    assert.strictEqual(done.tracksImported, 33);
    assert.strictEqual(done.notFoundItems.length, 0, 'Nenhuma das 2 últimas músicas pode perder tentativas durante booting');
    assert.strictEqual(done.playlists[0].retryAttempts, undefined);
    assert.strictEqual(bootedOutageCount, 2, 'Deve sobreviver a 2 quedas separadas por recuperação graças ao reset de activeOutageStreak');
  } finally {
    if (prevProvider) registerMediaProvider(prevProvider);
  }
});

test('Auditoria #5: queda de !isProviderReady() com isOffline=false grava pauseReason provider_unresponsive e retoma ao registrar provider', async () => {
  const prevProvider = hasRegisteredMediaProvider() ? getMediaProvider() : null;
  const { search } = makeSearch(() => false);

  try {
    // 1. Início com rede online mas sem provedor -> pausa com provider_unresponsive (não 'offline')
    resetMediaProvider();
    const job = await startExternalImportJob(
      {
        sourceId: 'example-music',
        sourceName: 'Example Music',
        playlists: [
          {
            externalId: 'pl_no_prov',
            name: 'Sem Extensão',
            likedSongsMode: 'favorites',
            tracks: tracksOf('Música 1', 'Música 2'),
          },
        ],
      },
      {
        isOffline: false,
        hasMediaProvider: false,
        matchOptionsOverride: { ...FAST_MATCH, searchTracks: search },
        retryPolicyOverride: NO_WAIT_POLICY,
      }
    );

    const initial = await job.completion;
    assert.strictEqual(initial.status, 'paused_offline');
    assert.strictEqual(
      initial.pauseReason,
      'provider_unresponsive',
      'Sem provedor com Wi-Fi ativo deve pausar como provider_unresponsive, não offline'
    );

    // 2. Ao registrar o provedor, ensureProviderListenerAttached retoma automaticamente até concluir
    registerMediaProvider({ ...(prevProvider || {}), id: 'restored-ext-provider' });
    await waitUntil(() => getExternalImportJobSnapshot()?.status === 'completed');
    const done = await waitForExternalImportJobIdle();
    assert.strictEqual(done.status, 'completed');
    assert.strictEqual(done.tracksImported, 2);
    assert.strictEqual(done.pauseReason, undefined);
  } finally {
    if (prevProvider) registerMediaProvider(prevProvider);
  }
});

test('Fase 2: currentTrackTitle atualiza ao iniciar cada busca e batch SQLite preserva faixas em cancelamento/checkpoint intermediário', async () => {
  let releaseTrack2;
  let track2Started;
  const track2StartedPromise = new Promise((r) => {
    track2Started = r;
  });
  let releaseTrack4;
  let track4Started;
  const track4StartedPromise = new Promise((r) => {
    track4Started = r;
  });

  const searchTracks = async (query) => {
    if (query.includes('Faixa 1')) return [makeTrack('bt_1', 'Faixa 1')];
    if (query.includes('Faixa 2')) {
      track2Started();
      await new Promise((r) => {
        releaseTrack2 = r;
      });
      return [makeTrack('bt_2', 'Faixa 2')];
    }
    if (query.includes('Faixa 3')) return [makeTrack('bt_3', 'Faixa 3')];
    if (query.includes('Faixa 4')) {
      track4Started();
      await new Promise((r) => {
        releaseTrack4 = r;
      });
      return [makeTrack('bt_4', 'Faixa 4')];
    }
    return [];
  };

  try {
    const job = await startJob(tracksOf('Faixa 1', 'Faixa 2', 'Faixa 3', 'Faixa 4'), {
      searchTracks,
      name: 'Playlist Batch Responsive',
      retryPolicyOverride: { maxSearchAttempts: 2, outageErrorThreshold: 10 },
    });

    // Enquanto Faixa 2 ainda está sendo buscada, currentTrackTitle já deve mostrar "Faixa 2" (não congelado na "Faixa 1")
    await track2StartedPromise;
    assert.strictEqual(
      getExternalImportJobSnapshot()?.currentTrackTitle,
      'Faixa 2',
      'currentTrackTitle deve refletir a faixa em busca no momento'
    );

    // Libera Faixa 2 e Faixa 3 -> checkpoint automático (3 faixas) faz flush em lote no SQLite antes da Faixa 4
    releaseTrack2();
    await track4StartedPromise;
    assert.strictEqual(getExternalImportJobSnapshot()?.currentTrackTitle, 'Faixa 4');

    const persistedCp = JSON.parse(await getAppSetting(EXTERNAL_IMPORT_JOB_KEY));
    assert.deepStrictEqual(persistedCp.playlists[0].resolvedIndices, [0, 1, 2]);
    assert.deepStrictEqual(
      await playlistTrackIds('Playlist Batch Responsive'),
      ['bt_1', 'bt_2', 'bt_3'],
      'Faixas 1..3 devem estar gravadas no SQLite junto ao checkpoint automático'
    );

    // Cancelar durante Faixa 4 preserva as 3 faixas já concluídas
    await cancelExternalImportJob();
    const cancelled = await job.completion;
    assert.strictEqual(cancelled.status, 'cancelled');
    assert.strictEqual(cancelled.tracksImported, 3);
    assert.deepStrictEqual(await playlistTrackIds('Playlist Batch Responsive'), ['bt_1', 'bt_2', 'bt_3']);
  } finally {
    releaseTrack2?.();
    releaseTrack4?.();
  }
});

test('checkpoint nunca marca como resolvida uma faixa que ainda não está em playlist_tracks (queda logo após o checkpoint)', async () => {
  const db = SQLite.dbInstance;
  const originalRunAsync = db.runAsync;
  const name = 'Playlist Checkpoint';
  const titles = ['Faixa 0', 'Faixa 1', 'Faixa 2', 'Faixa 3', 'Faixa 4', 'Faixa 5'];
  const violations = [];
  let writingTrack2;
  const track2Writing = new Promise((r) => {
    writingTrack2 = r;
  });
  let crashed = false;
  let resolvedDuringWrite = false;
  let onCheckpoint;
  const checkpointWritten = new Promise((r) => {
    onCheckpoint = r;
  });
  let releaseOldRun;
  const oldRunGate = new Promise((r) => {
    releaseOldRun = r;
  });

  db.runAsync = async function (sql, params = []) {
    if (/INTO playlist_tracks/.test(sql) && params[1] === 'ck_2' && !crashed) {
      // Escrita lenta do lote do checkpoint: o outro worker resolve a Faixa 3 neste intervalo
      writingTrack2();
      await waitUntil(() => {
        const snap = getExternalImportJobSnapshot();
        return snap?.playlists[0].resolvedIndices.includes(3);
      });
      resolvedDuringWrite = true;
    }
    const result = await originalRunAsync.call(this, sql, params);
    if (params[0] === EXTERNAL_IMPORT_JOB_KEY && params[1]) {
      const pl = JSON.parse(params[1]).playlists[0];
      const saved = new Set(db.playlistTracks.map((t) => t.trackId));
      for (const idx of pl.resolvedIndices) {
        if (!saved.has(`ck_${idx}`)) violations.push(idx);
      }
      if (pl.resolvedIndices.length >= 3) onCheckpoint();
    }
    return result;
  };

  const searchTracks = async (query) => {
    const idx = Number(query.match(/Faixa (\d)/)[1]);
    if (idx === 3 && !crashed) await track2Writing;
    if (idx > 3 && !crashed) await oldRunGate;
    return [makeTrack(`ck_${idx}`, `Faixa ${idx}`)];
  };
  const hooks = {
    isOffline: false,
    hasMediaProvider: true,
    matchOptionsOverride: { ...FAST_MATCH, concurrency: 2, searchTracks },
    retryPolicyOverride: NO_WAIT_POLICY,
  };

  try {
    await startExternalImportJob(
      {
        sourceId: 'example-music',
        sourceName: 'Example Music',
        playlists: [{ externalId: 'pl_ck', name, likedSongsMode: 'favorites', tracks: tracksOf(...titles) }],
      },
      hooks
    );
    await checkpointWritten;
    assert.strictEqual(resolvedDuringWrite, true, 'o cenário precisa resolver uma faixa durante a escrita');

    // Queda do processo: só o SQLite sobrevive
    crashed = true;
    resetExternalImportMemoryOnlyForTests();
    releaseOldRun();

    await hydrateExternalImportJob(hooks);
    const done = await waitForExternalImportJobIdle();
    assert.strictEqual(done.status, 'completed');
    assert.deepStrictEqual(violations, []);
    assert.strictEqual(done.tracksImported, titles.length);
    assert.deepStrictEqual(
      (await playlistTrackIds(name)).sort(),
      titles.map((_, idx) => `ck_${idx}`)
    );
  } finally {
    db.runAsync = originalRunAsync;
    releaseOldRun();
  }
});

test('falha ao gravar no SQLite: passageira não perde faixa; permanente termina em revisão, sem job "running" zumbi', async () => {
  const db = SQLite.dbInstance;
  const originalRunAsync = db.runAsync;
  let failuresLeft = 3;
  db.runAsync = async function (sql, params = []) {
    if (/INTO playlist_tracks/.test(sql)) {
      if (params[1] === 'id_Ruim') throw new Error('constraint failed');
      if (failuresLeft > 0) {
        failuresLeft -= 1;
        throw new Error('database is locked');
      }
    }
    return originalRunAsync.call(this, sql, params);
  };
  try {
    const job = await startJob(tracksOf('Um', 'Dois', 'Ruim', 'Quatro'), {
      searchTracks: makeSearch(() => false).search,
      name: 'Playlist Falha DB',
      retryPolicyOverride: { maxSearchAttempts: 4 },
    });
    const done = await job.completion;
    assert.strictEqual(done.status, 'completed');
    assert.strictEqual(done.tracksImported, 3);
    assert.strictEqual(done.playlists[0].matchedCount, 3);
    assert.strictEqual(done.playlistsImported, 1);
    assert.deepStrictEqual(done.notFoundItems.map((i) => i.source.title), ['Ruim']);
    assert.deepStrictEqual((await playlistTrackIds('Playlist Falha DB')).sort(), [
      'id_Dois',
      'id_Quatro',
      'id_Um',
    ]);
  } finally {
    db.runAsync = originalRunAsync;
  }
});

test('database: transações simultâneas são serializadas na conexão única e a fila avança após erro', async () => {
  const db = SQLite.dbInstance;
  const originalTx = db.withTransactionAsync;
  let active = false;
  let transactions = 0;
  let failNext = false;
  db.withTransactionAsync = async function (task) {
    if (active) throw new Error('cannot start a transaction within a transaction');
    active = true;
    transactions += 1;
    try {
      await new Promise((r) => setTimeout(r, 5));
      if (failNext) {
        failNext = false;
        throw new Error('disk full');
      }
      await originalTx.call(this, task);
    } finally {
      active = false;
    }
  };
  const localRow = {
    id: 'local_tx',
    mediaStoreId: '1',
    contentUri: 'content://media/external/audio/media/1',
    fileName: 'a.mp3',
    folderName: 'Download',
    relativePath: 'Download',
    fileSize: 500,
    dateModified: 1,
    title: 'Local',
    artist: 'Banda',
    duration: 100,
    scannedAt: 1,
  };
  try {
    const pl = await database.createPlaylist('Playlist Tx');
    failNext = true;
    const failing = assert.rejects(
      () => database.addTracksToPlaylistBatch(pl.id, [makeTrack('tx_fail', 'Falha')]),
      /disk full/
    );
    const [, , localTracks] = await Promise.all([
      failing,
      database.addTracksToPlaylistBatch(pl.id, [makeTrack('tx_1', 'Um'), makeTrack('tx_2', 'Dois')]),
      database.syncLocalDeviceTracks([localRow]),
      database.addTracksToPlaylistBatch(pl.id, [makeTrack('tx_3', 'Três')]),
      database.reorderPlaylistTracks(pl.id, ['tx_2', 'tx_1']),
      database.createPlaylistWithTracks({ name: 'Outra Tx', tracks: [] }),
      database.upsertPersistedDownloadQueueBatch([
        { trackId: 'dl_1', title: 'A', artist: 'B', duration: 1, thumbnailUrl: '', status: 'pending' },
      ]),
    ]);
    assert.strictEqual(transactions, 7);
    assert.deepStrictEqual(localTracks.map((t) => t.id), ['local_tx']);
    assert.deepStrictEqual((await playlistTrackIds('Playlist Tx')).sort(), ['tx_1', 'tx_2', 'tx_3']);
  } finally {
    db.withTransactionAsync = originalTx;
  }
});

test('queda entre criar a playlist e o 1º checkpoint de faixas: a retomada reusa a mesma playlist', async () => {
  const db = SQLite.dbInstance;
  const name = 'Playlist Sem Duplicata';
  let crashed = false;
  let releaseOldRun;
  const oldRunGate = new Promise((r) => {
    releaseOldRun = r;
  });
  const hooks = {
    isOffline: false,
    hasMediaProvider: true,
    matchOptionsOverride: {
      ...FAST_MATCH,
      searchTracks: async (query) => {
        const idx = Number(query.match(/Faixa (\d)/)[1]);
        if (idx > 0 && !crashed) await oldRunGate;
        return [makeTrack(`nd_${idx}`, `Faixa ${idx}`)];
      },
    },
    retryPolicyOverride: NO_WAIT_POLICY,
  };
  try {
    await startExternalImportJob(
      {
        sourceId: 'example-music',
        sourceName: 'Example Music',
        playlists: [
          { externalId: 'pl_nd', name, likedSongsMode: 'favorites', tracks: tracksOf('Faixa 0', 'Faixa 1', 'Faixa 2') },
        ],
      },
      hooks
    );
    await waitUntil(() => db.playlistTracks.some((t) => t.trackId === 'nd_0'));
    const persisted = JSON.parse(await getAppSetting(EXTERNAL_IMPORT_JOB_KEY));
    assert.deepStrictEqual(persisted.playlists[0].resolvedIndices, [], 'a queda precisa ser antes do checkpoint');

    crashed = true;
    resetExternalImportMemoryOnlyForTests();
    releaseOldRun();
    await hydrateExternalImportJob(hooks);
    const done = await waitForExternalImportJobIdle();

    assert.strictEqual(done.status, 'completed');
    assert.strictEqual(done.playlistsImported, 1);
    assert.strictEqual((await getPlaylists()).filter((p) => p.name === name).length, 1);
    assert.deepStrictEqual((await playlistTrackIds(name)).sort(), ['nd_0', 'nd_1', 'nd_2']);
  } finally {
    releaseOldRun();
  }
});

test('pausa offline ainda encerrando: cancelar vence a pausa e a volta da rede retoma o job', async () => {
  const startPausing = async (name) => {
    let searching;
    const started = new Promise((r) => {
      searching = r;
    });
    let calls = 0;
    const job = await startJob(tracksOf('Um', 'Dois'), {
      name,
      searchTracks: async (query) => {
        calls += 1;
        // A 1ª busca só termina pelo abort da pausa
        if (calls === 1) {
          searching();
          await new Promise(() => {});
        }
        const title = query.replace(/^Banda\s+/, '');
        return [makeTrack(`id_${title}`, title)];
      },
    });
    await started;
    await hydrateExternalImportJob({ isOffline: true });
    assert.strictEqual(getExternalImportJobSnapshot().status, 'paused_offline');
    return job;
  };

  const cancelledJob = await startPausing('Pausa Cancelada');
  await cancelExternalImportJob();
  await cancelledJob.completion;
  await waitForExternalImportJobIdle();
  assert.strictEqual(getExternalImportJobSnapshot().status, 'cancelled');
  assert.strictEqual(JSON.parse(await getAppSetting(EXTERNAL_IMPORT_JOB_KEY)).status, 'cancelled');

  const resumedJob = await startPausing('Pausa Retomada');
  await hydrateExternalImportJob({ isOffline: false });
  assert.strictEqual((await resumedJob.completion).status, 'completed');
  assert.strictEqual((await waitForExternalImportJobIdle()).tracksImported, 2);

  // Rede volta e cai de novo antes do fim: continua pausado, sem laço de retomadas
  const flappingJob = await startPausing('Pausa Oscilante');
  await hydrateExternalImportJob({ isOffline: false });
  await hydrateExternalImportJob({ isOffline: true });
  assert.strictEqual((await flappingJob.completion).status, 'paused_offline');
  await cancelExternalImportJob();
  assert.strictEqual(getExternalImportJobSnapshot().status, 'cancelled');
});

test('depois da queda testa uma música por vez, alternando, até a fonte voltar', async () => {
  // A 1ª música falha sempre: os testes precisam passar para a seguinte
  const { search, calls } = makeSearch((query, n) => query.includes('Um') || n <= 3);
  const job = await startJob(tracksOf('Um', 'Dois', 'Três', 'Quatro'), {
    searchTracks: search,
    retryPolicyOverride: { maxSearchAttempts: 1, outageErrorThreshold: 2 },
  });
  const done = await job.completion;

  assert.deepStrictEqual(
    calls,
    ['Banda Um', 'Banda Dois', 'Banda Um', 'Banda Dois', 'Banda Um', 'Banda Três', 'Banda Quatro'],
    'queda (2), teste com falha, teste com sucesso e então as demais'
  );
  assert.strictEqual(done.status, 'completed');
  assert.strictEqual(done.tracksImported, 3);
  assert.deepStrictEqual(done.notFoundItems.map((i) => i.source.title), ['Um']);
});

test('cancelar pede confirmação: avisa que demora é normal e só cancela depois do segundo toque', async () => {
  let release;
  const job = await startJob(tracksOf('Pendurada'), {
    searchTracks: () => new Promise((resolve) => (release = resolve)),
  });
  let closed = 0;
  let tree;
  await actAsync(async () => {
    tree = renderer.create(
      React.createElement(ExternalImportModal, {
        visible: true,
        sources: [],
        importAuthHosts: [],
        hasMediaProvider: true,
        onClose: () => (closed += 1),
        onPlaylistsUpdated: () => {},
      })
    );
  });
  const byId = (testID) => tree.root.findAllByProps({ testID });
  const press = (testID) => actAsync(async () => byId(testID)[0].props.onPress());

  await press('external-import-cancel-btn');
  assert.ok(getAllText(byId('external-import-cancel-confirm')[0]).includes('isso é normal'));
  assert.strictEqual(getExternalImportJobSnapshot().status, 'running');

  await press('external-import-cancel-dismiss-btn');
  assert.strictEqual(byId('external-import-cancel-confirm').length, 0);
  assert.strictEqual(getExternalImportJobSnapshot().status, 'running');

  // Voltar do Android fecha só a confirmação
  await press('external-import-cancel-btn');
  await actAsync(async () => tree.root.findAll((n) => n.props.onRequestClose)[0].props.onRequestClose());
  assert.strictEqual(byId('external-import-cancel-confirm').length, 0);
  assert.strictEqual(closed, 0);

  await press('external-import-cancel-btn');
  await actAsync(async () => {
    byId('external-import-cancel-confirm-btn')[0].props.onPress();
    await job.completion;
  });
  assert.strictEqual((await job.completion).status, 'cancelled');
  assert.strictEqual(byId('external-import-cancel-confirm').length, 0);
  release?.([]);
  await actAsync(async () => {
    tree.unmount();
  });
});
