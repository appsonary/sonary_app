// tests/import_retry_queue.test.js
// Fase 2 da importação externa: falha de busca (timeout, rede, fonte recarregando) não é
// "música não encontrada". A faixa volta para a fila; só vai para a revisão após esgotar as tentativas.
const test = require('node:test');
const assert = require('node:assert');
const React = require('react');
const renderer = require('react-test-renderer');
const { initDatabase, getAppSetting, getPlaylists, getPlaylistById } = require('../services/database');
const {
  EXTERNAL_IMPORT_JOB_KEY,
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
  registerMediaProvider,
  setMediaProviderBooting,
} = require('../services/mediaProvider');
const { ExternalImportModal } = require('../components/ExternalImportModal');
const { matchExternalTracks } = require('../services/trackMatcher');
const { actAsync, getAllText, resetAllMocks } = require('./helpers/testUtils');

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
  // 3 tentativas x (busca + 1 retry interno do matcher)
  assert.strictEqual(calls.filter((q) => q.includes('Sempre Falha')).length, 6);

  const persisted = JSON.parse(await getAppSetting(EXTERNAL_IMPORT_JOB_KEY));
  assert.strictEqual(persisted.notFoundItems[0].searchFailed, true, 'marca sobrevive a reinício');
  assert.strictEqual(persisted.retryState, undefined);
});

test('queda da fonte (erros seguidos) interrompe a rodada sem gastar tentativas', async () => {
  // Com 1 tentativa por faixa, qualquer erro contado iria direto para a revisão
  let outageCalls = 4; // 2 faixas x (busca + retry interno)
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
  assert.strictEqual(calls.length, 2, 'só a tentativa que faltava (busca + retry interno)');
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
