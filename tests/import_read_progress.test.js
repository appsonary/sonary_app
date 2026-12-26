// tests/import_read_progress.test.js
// Progresso da Fase 1 (leitura das playlists) salvo no SQLite: se a sessão do serviço expirar ou o app
// fechar no meio, a leitura continua de onde parou depois de entrar de novo. E nada sobra no banco no fim:
// importação concluída, cancelada, descartada ou vencida apaga todas as chaves.
const test = require('node:test');
const assert = require('node:assert');
const React = require('react');
const renderer = require('react-test-renderer');
const { NativeModules } = require('react-native');
const {
  getAppSetting,
  initDatabase,
  listAppSettingKeysWithPrefix,
  setAppSetting,
} = require('../services/database');
const { getExternalImportJobSnapshot } = require('../services/externalImportQueue');
const {
  getMediaProvider,
  hasRegisteredMediaProvider,
  registerMediaProvider,
} = require('../services/mediaProvider');
const { ExternalImportModal } = require('../components/ExternalImportModal');
const { applyReadCheckpointChunk, createReadCheckpoint } = require('../services/importReadCheckpoint');
const {
  IMPORT_READ_PROGRESS_KEY,
  IMPORT_READ_PROGRESS_TTL_MS,
  beginImportReadProgress,
  cleanupImportReadProgressOnBoot,
  clearImportReadProgress,
  flushImportReadProgress,
  loadImportReadProgress,
  markImportReadPlaylistDone,
  markImportReadPlaylistSkipped,
  resetImportReadProgressForTest,
  saveImportReadCheckpoint,
} = require('../services/importReadProgress');
const { resetImportWebSessionForTest } = require('../services/importWebSession');
const { actAsync, flushPromises, resetAllMocks } = require('./helpers/testUtils');

const track = (n) => ({ title: `Faixa ${n}`, artist: 'Banda', durationSec: 200 });
const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => track(from + i));
const titlesOf = (tracks) => tracks.map((t) => t.title);
const readKeys = () => listAppSettingKeysWithPrefix(IMPORT_READ_PROGRESS_KEY);

const PLAYLISTS = [
  { id: 'pl_a', name: 'Playlist A', trackCount: 3, coverUrl: null },
  { id: 'pl_b', name: 'Playlist B', trackCount: 250, coverUrl: null },
  { id: 'pl_c', name: 'Playlist C', trackCount: 1, coverUrl: null },
];

function beginRead(playlists = PLAYLISTS) {
  return beginImportReadProgress({
    sourceId: 'example-music',
    sourceName: 'Example Music',
    likedSongsMode: 'favorites',
    playlists,
  });
}

function checkpointOf(pages) {
  let cp = createReadCheckpoint();
  for (const [offset, nextOffset, tracks] of pages) {
    cp = applyReadCheckpointChunk(cp, { offset, nextOffset, tracks }, 5000);
  }
  return cp;
}

test.beforeEach(async () => {
  resetAllMocks();
  resetImportWebSessionForTest();
  await initDatabase();
});

// ---------- Serviço ----------

test('playlists lidas e a página onde a leitura parou voltam do banco', async () => {
  await beginRead();
  await markImportReadPlaylistDone(0, range(1, 3), ['aviso 1']);
  saveImportReadCheckpoint(1, checkpointOf([[0, 100, range(1, 100)]]));
  await flushImportReadProgress();
  resetImportReadProgressForTest(); // processo novo

  const saved = await loadImportReadProgress('example-music');
  assert.deepStrictEqual(saved.outcomes, ['done', 'pending', 'pending']);
  assert.deepStrictEqual(titlesOf(saved.doneTracks.get(0)), titlesOf(range(1, 3)));
  assert.deepStrictEqual(saved.warnings, ['aviso 1']);
  assert.strictEqual(saved.current.index, 1);
  assert.strictEqual(saved.current.checkpoint.nextOffset, 100);
  assert.strictEqual(saved.current.checkpoint.tracks.length, 100);
  assert.strictEqual(await loadImportReadProgress('outra-fonte'), null, 'só a fonte da leitura');
});

test('playlist concluída apaga o ponto de retomada dela; limpar não deixa nenhuma chave', async () => {
  await beginRead();
  saveImportReadCheckpoint(0, checkpointOf([[0, 2, range(1, 2)]]));
  await flushImportReadProgress();
  assert.ok((await readKeys()).includes(`${IMPORT_READ_PROGRESS_KEY}:cur`));
  await markImportReadPlaylistDone(0, range(1, 3), []);
  assert.ok(
    !(await readKeys()).includes(`${IMPORT_READ_PROGRESS_KEY}:cur`),
    'concluir a playlist apaga o ponto de retomada dela'
  );
  await markImportReadPlaylistSkipped(2, ['vazia']);
  assert.deepStrictEqual(
    (await readKeys()).sort(),
    [IMPORT_READ_PROGRESS_KEY, `${IMPORT_READ_PROGRESS_KEY}:pl:0`].sort()
  );

  await clearImportReadProgress();
  assert.deepStrictEqual(await readKeys(), []);
  assert.strictEqual(await loadImportReadProgress(), null);
});

test('leitura nova apaga a anterior inteira', async () => {
  await beginRead();
  await markImportReadPlaylistDone(0, range(1, 3), []);
  await markImportReadPlaylistDone(1, range(1, 250), []);
  await beginRead([PLAYLISTS[2]]);
  assert.deepStrictEqual(await readKeys(), [IMPORT_READ_PROGRESS_KEY]);
});

test('o ponto de retomada é gravado no máximo a cada 2s, sempre com a página mais recente', async () => {
  await beginRead();
  saveImportReadCheckpoint(1, checkpointOf([[0, 100, range(1, 100)]]));
  await flushPromises();
  const first = JSON.parse(await getAppSetting(`${IMPORT_READ_PROGRESS_KEY}:cur`));
  assert.strictEqual(first.nextOffset, 100, 'a primeira página é gravada na hora');
  saveImportReadCheckpoint(1, checkpointOf([[0, 100, range(1, 100)], [100, 200, range(101, 200)]]));
  saveImportReadCheckpoint(
    1,
    checkpointOf([[0, 100, range(1, 100)], [100, 200, range(101, 200)], [200, 250, range(201, 250)]])
  );
  await flushPromises();
  const stillFirst = JSON.parse(await getAppSetting(`${IMPORT_READ_PROGRESS_KEY}:cur`));
  assert.strictEqual(stillFirst.nextOffset, 100, 'dentro de 2s não regrava');
  await flushImportReadProgress();
  const latest = JSON.parse(await getAppSetting(`${IMPORT_READ_PROGRESS_KEY}:cur`));
  assert.strictEqual(latest.nextOffset, 250, 'a interrupção grava a página mais recente');
});

test('playlist marcada como lida sem as faixas no banco volta a pendente; ponto incoerente é ignorado', async () => {
  await beginRead();
  await markImportReadPlaylistDone(0, range(1, 3), []);
  await markImportReadPlaylistDone(2, [track(9)], []);
  await setAppSetting(`${IMPORT_READ_PROGRESS_KEY}:pl:0`, 'lixo');
  const meta = JSON.parse(await getAppSetting(IMPORT_READ_PROGRESS_KEY));
  await setAppSetting(
    `${IMPORT_READ_PROGRESS_KEY}:cur`,
    JSON.stringify({
      readId: meta.readId,
      index: 1,
      nextOffset: 200,
      tracks: range(1, 10),
      segments: [{ offset: 0, nextOffset: 100, count: 10 }],
    })
  );
  resetImportReadProgressForTest();
  const saved = await loadImportReadProgress();
  assert.deepStrictEqual(saved.outcomes, ['pending', 'pending', 'done']);
  assert.strictEqual(saved.current, null, 'segmentos não chegam ao offset salvo');
});

test('leitura parada há mais de 7 dias é apagada ao ser lida', async () => {
  await beginRead();
  await markImportReadPlaylistDone(0, range(1, 3), []);
  const meta = JSON.parse(await getAppSetting(IMPORT_READ_PROGRESS_KEY));
  meta.updatedAt = Date.now() - IMPORT_READ_PROGRESS_TTL_MS - 1000;
  await setAppSetting(IMPORT_READ_PROGRESS_KEY, JSON.stringify(meta));
  resetImportReadProgressForTest();
  assert.strictEqual(await loadImportReadProgress(), null);
  assert.deepStrictEqual(await readKeys(), []);
});

test('limpeza no boot: apaga a leitura órfã, vencida ou que já virou job da Fase 2; mantém a válida', async () => {
  // Órfã: faixas sem o resumo
  await setAppSetting(`${IMPORT_READ_PROGRESS_KEY}:pl:0`, JSON.stringify(range(1, 3)));
  assert.strictEqual(await cleanupImportReadProgressOnBoot(), true);
  assert.deepStrictEqual(await readKeys(), []);

  // Válida: fica
  await beginRead();
  await markImportReadPlaylistDone(0, range(1, 3), []);
  resetImportReadProgressForTest();
  assert.strictEqual(await cleanupImportReadProgressOnBoot(), false);
  assert.strictEqual((await readKeys()).length, 2);

  // Já virou job da Fase 2 (o app fechou entre criar o job e apagar a leitura)
  await setAppSetting('external_import_job_v1', JSON.stringify({ createdAt: Date.now() + 1 }));
  assert.strictEqual(await cleanupImportReadProgressOnBoot(), true);
  assert.deepStrictEqual(await readKeys(), []);

  // Vencida
  await beginRead();
  const meta = JSON.parse(await getAppSetting(IMPORT_READ_PROGRESS_KEY));
  meta.updatedAt = 1;
  await setAppSetting(IMPORT_READ_PROGRESS_KEY, JSON.stringify(meta));
  await setAppSetting('external_import_job_v1', JSON.stringify({ createdAt: 0 }));
  resetImportReadProgressForTest();
  assert.strictEqual(await cleanupImportReadProgressOnBoot(), true);
  assert.deepStrictEqual(await readKeys(), []);
});

// ---------- Modal ----------

const externalSource = {
  id: 'example-music',
  name: 'Example Music',
  loginUrl: 'https://auth.example-music.com/login',
  readyUrlPrefixes: ['https://open.example-music.com/'],
};
const otherSource = {
  id: 'other-music',
  name: 'Other Music',
  loginUrl: 'https://auth.example-music.com/other',
  readyUrlPrefixes: ['https://open.example-music.com/'],
};
const importAuthHosts = ['auth.example-music.com', 'open.example-music.com'];

let hostMessages = [];
let prevProvider = null;

function modalProps(overrides = {}) {
  return {
    visible: true,
    sources: [externalSource],
    importAuthHosts,
    hasMediaProvider: true,
    isOffline: false,
    onClose: () => {},
    onPlaylistsUpdated: () => {},
    matchOptionsOverride: { requestDelayMs: 0, retryBackoffMs: 0 },
    readResumeDelayMs: 0,
    ...overrides,
  };
}

function setupModalEnv() {
  hostMessages = [];
  NativeModules.SonaryPlaylistImportService = {
    startOrUpdate: async () => {},
    finish: async () => {},
    stop: async () => {},
    clearWebSessionCookies: async () => true,
  };
  global.__sonaryWebViewMock = {
    onInjectJavaScript: (code) => {
      const match = String(code).match(/window\.__SONARY_IMPORT_ON_HOST_MESSAGE__\((\{[\s\S]*\})\);/);
      if (match) hostMessages.push(JSON.parse(match[1]));
    },
  };
  prevProvider = hasRegisteredMediaProvider() ? getMediaProvider() : null;
  registerMediaProvider({
    ...prevProvider,
    id: 'read-progress-provider',
    async getExternalImportSources() {
      return [externalSource, otherSource];
    },
    async getExternalImportScript(sourceId) {
      return { sourceId, scriptCode: 'window.__exampleImportLoaded = true;' };
    },
    async searchTracks() {
      return [];
    },
    async searchTracksPage() {
      return { tracks: [], artists: [], nextCursor: null };
    },
  });
}

function teardownModalEnv() {
  global.__sonaryWebViewMock = undefined;
  resetImportWebSessionForTest();
  if (prevProvider) registerMediaProvider(prevProvider);
}

function findWebView(tree) {
  return (
    tree.root.findAll(
      (n) => n.props && n.props.testID === 'external-import-webview' && typeof n.type === 'string'
    )[0] || null
  );
}
const hasTestId = (tree, testID) =>
  tree.root.findAll((n) => n.props && n.props.testID === testID).length > 0;
const press = async (tree, testID) => {
  await actAsync(async () => {
    tree.root
      .findAll((n) => n.props && n.props.testID === testID && typeof n.props.onPress === 'function')[0]
      .props.onPress();
    await flushPromises();
  });
  await actAsync(async () => {
    await flushPromises();
  });
};
function allText(tree) {
  return tree.root
    .findAll((n) => typeof n.type === 'string' && n.type === 'Text')
    .map((n) => [].concat(n.props.children).join(''));
}
async function sendAct(tree, payload) {
  await actAsync(async () => {
    findWebView(tree).props.onMessage({ nativeEvent: { data: JSON.stringify(payload) } });
    await flushPromises();
  });
}
const fetches = () => hostMessages.filter((m) => m.type === 'fetch_playlist_tracks');
const lastFetch = () => fetches()[fetches().length - 1];

/** Página logada: import_ready e a lista de playlists respondida. */
async function loggedIn(tree, playlists = PLAYLISTS) {
  await actAsync(async () => {
    findWebView(tree).props.onLoadEnd({ nativeEvent: { url: 'https://open.example-music.com/' } });
  });
  await sendAct(tree, { type: 'import_ready', sourceId: 'example-music' });
  const lists = hostMessages.filter((m) => m.type === 'list_playlists');
  await sendAct(tree, {
    type: 'import_playlists_result',
    requestId: lists[lists.length - 1].requestId,
    playlists,
  });
  await actAsync(async () => {
    await flushPromises();
  });
  assert.ok(hasTestId(tree, 'external-import-playlist-select'));
}

async function mount(props = modalProps()) {
  let tree;
  await actAsync(async () => {
    tree = renderer.create(React.createElement(ExternalImportModal, props));
  });
  return tree;
}

/** Começa a importar as três playlists e lê a A inteira e a primeira página da B. */
async function readUntilMiddleOfB(tree) {
  for (const id of ['pl_a', 'pl_b', 'pl_c']) {
    await actAsync(async () => {
      tree.root.findByProps({ testID: `external-import-playlist-${id}` }).props.onPress();
    });
  }
  let importPromise;
  await actAsync(async () => {
    importPromise = tree.root.findByProps({ testID: 'external-import-start-btn' }).props.onPress();
    await flushPromises();
  });
  await actAsync(async () => {
    await flushPromises();
  });
  const a = lastFetch();
  assert.strictEqual(a.playlistId, 'pl_a');
  await sendAct(tree, { type: 'import_tracks_result', requestId: a.requestId, playlistId: 'pl_a', tracks: range(1, 3) });
  const b = lastFetch();
  assert.strictEqual(b.playlistId, 'pl_b');
  await sendAct(tree, {
    type: 'import_tracks_progress',
    requestId: b.requestId,
    loaded: 100,
    total: 250,
    checkpoint: { offset: 0, nextOffset: 100, tracks: range(101, 200) },
  });
  return { importPromise, b };
}

/** Continua a leitura salva e termina B (a partir da página 100) e C. */
async function resumeAndFinish(tree) {
  assert.ok(hasTestId(tree, 'external-import-saved-read'), 'oferece continuar a leitura interrompida');
  assert.ok(allText(tree).some((t) => t.includes('1 de 3 playlists lidas')));
  await press(tree, 'external-import-resume-read-btn');
  const b = lastFetch();
  assert.strictEqual(b.playlistId, 'pl_b', 'a playlist A já lida não é lida de novo');
  assert.strictEqual(b.resumeOffset, 100, 'retoma da página onde parou');
  assert.strictEqual(b.resumeLoaded, 100);
  await sendAct(tree, {
    type: 'import_tracks_result',
    requestId: b.requestId,
    playlistId: 'pl_b',
    tracks: range(201, 350),
    resumedFrom: 100,
  });
  const c = lastFetch();
  assert.strictEqual(c.playlistId, 'pl_c');
  await sendAct(tree, { type: 'import_tracks_result', requestId: c.requestId, playlistId: 'pl_c', tracks: [track(900)] });
  await actAsync(async () => {
    await flushPromises();
  });
  const snap = getExternalImportJobSnapshot();
  assert.deepStrictEqual(
    snap.playlists.map((p) => [p.externalId, p.tracks.length]),
    [
      ['pl_a', 3],
      ['pl_b', 250],
      ['pl_c', 1],
    ]
  );
  assert.deepStrictEqual(
    titlesOf(snap.playlists[1].tracks),
    titlesOf([...range(101, 200), ...range(201, 350)])
  );
}

test('sessão expira no meio da leitura: volta ao login, guarda o progresso e continua de onde parou', async (t) => {
  setupModalEnv();
  t.after(teardownModalEnv);
  const tree = await mount();
  await loggedIn(tree);
  await readUntilMiddleOfB(tree);

  await sendAct(tree, { type: 'import_auth_required', sourceId: 'example-music' });
  await actAsync(async () => {
    await flushPromises();
  });
  assert.ok(!hasTestId(tree, 'external-import-playlist-select'));
  assert.strictEqual(
    tree.root.findByProps({ testID: 'external-import-webview-wrap' }).props.pointerEvents,
    'auto',
    'a página do serviço volta para a pessoa entrar de novo'
  );
  assert.strictEqual(getExternalImportJobSnapshot(), null, 'nada vai para a Fase 2 com a leitura pela metade');
  const keys = await readKeys();
  assert.ok(keys.includes(`${IMPORT_READ_PROGRESS_KEY}:pl:0`), 'playlist A salva');
  assert.ok(keys.includes(`${IMPORT_READ_PROGRESS_KEY}:cur`), 'página da B salva');

  await loggedIn(tree);
  await resumeAndFinish(tree);
  assert.deepStrictEqual(await readKeys(), [], 'nenhum resíduo da leitura depois que a Fase 2 assume');
  await actAsync(async () => {
    tree.unmount();
  });
});

test('app fechado no meio da leitura: ao abrir de novo e entrar, continua de onde parou', async (t) => {
  setupModalEnv();
  t.after(teardownModalEnv);
  const first = await mount();
  await loggedIn(first);
  await readUntilMiddleOfB(first);
  await actAsync(async () => {
    first.unmount();
  });
  await actAsync(async () => {
    await flushPromises();
  });
  resetImportReadProgressForTest(); // processo novo
  hostMessages = [];

  const second = await mount();
  await loggedIn(second);
  await resumeAndFinish(second);
  assert.deepStrictEqual(await readKeys(), []);
  await actAsync(async () => {
    second.unmount();
  });
});

test('playlist que mudou desde a interrupção é lida de novo do início', async (t) => {
  setupModalEnv();
  t.after(teardownModalEnv);
  const first = await mount();
  await loggedIn(first);
  await readUntilMiddleOfB(first);
  await actAsync(async () => {
    first.unmount();
  });
  resetImportReadProgressForTest();
  hostMessages = [];

  const second = await mount();
  await loggedIn(second, [PLAYLISTS[0], { ...PLAYLISTS[1], trackCount: 260 }, PLAYLISTS[2]]);
  await press(second, 'external-import-resume-read-btn');
  const b = lastFetch();
  assert.strictEqual(b.playlistId, 'pl_b');
  assert.strictEqual(b.resumeOffset, undefined, 'as páginas guardadas não batem mais com a playlist');
  await actAsync(async () => {
    second.unmount();
  });
});

test('cancelar a leitura descarta o progresso salvo', async (t) => {
  setupModalEnv();
  t.after(teardownModalEnv);
  const tree = await mount();
  await loggedIn(tree);
  const { importPromise } = await readUntilMiddleOfB(tree);
  await press(tree, 'external-import-cancel-btn');
  await press(tree, 'external-import-cancel-confirm-btn');
  await actAsync(async () => {
    await importPromise;
    await flushPromises();
  });
  assert.deepStrictEqual(await readKeys(), []);
  await actAsync(async () => {
    tree.unmount();
  });
});

test('importação lida de uma vez não deixa resíduo da leitura', async (t) => {
  setupModalEnv();
  t.after(teardownModalEnv);
  const tree = await mount();
  await loggedIn(tree);
  const { importPromise, b } = await readUntilMiddleOfB(tree);
  await sendAct(tree, { type: 'import_tracks_result', requestId: b.requestId, playlistId: 'pl_b', tracks: range(101, 350) });
  const c = lastFetch();
  await sendAct(tree, { type: 'import_tracks_result', requestId: c.requestId, playlistId: 'pl_c', tracks: [] });
  await actAsync(async () => {
    await importPromise;
    await flushPromises();
  });
  assert.deepStrictEqual(await readKeys(), []);
  assert.strictEqual(getExternalImportJobSnapshot().playlists.length, 2, 'a playlist vazia fica de fora');
  await actAsync(async () => {
    tree.unmount();
  });
});

test('sem sessão: importa só as playlists já lidas da leitura salva, ou descarta', async (t) => {
  setupModalEnv();
  t.after(teardownModalEnv);
  await beginRead();
  await markImportReadPlaylistDone(0, range(1, 3), []);
  saveImportReadCheckpoint(1, checkpointOf([[0, 100, range(1, 100)]]));
  await flushImportReadProgress();
  resetImportReadProgressForTest();

  // Duas fontes: a tela começa na escolha do serviço, antes de qualquer login
  const tree = await mount(modalProps({ sources: [externalSource, otherSource] }));
  await actAsync(async () => {
    await flushPromises();
  });
  assert.ok(hasTestId(tree, 'external-import-source-select'));
  assert.ok(hasTestId(tree, 'external-import-saved-read'));
  assert.ok(!hasTestId(tree, 'external-import-resume-read-btn'), 'continuar precisa de login');
  assert.ok(allText(tree).some((t) => t.includes('Entre no serviço para continuar')));

  await press(tree, 'external-import-import-read-btn');
  await actAsync(async () => {
    await flushPromises();
  });
  const snap = getExternalImportJobSnapshot();
  assert.deepStrictEqual(snap.playlists.map((p) => p.externalId), ['pl_a']);
  assert.strictEqual(snap.sourceId, 'example-music');
  assert.ok(snap.warnings.some((w) => w.includes('2 playlists não foram lidas porque a leitura foi interrompida')));
  assert.deepStrictEqual(await readKeys(), []);
  assert.strictEqual(fetches().length, 0, 'nada é pedido à página do serviço');
  await actAsync(async () => {
    tree.unmount();
  });
});

test('descartar a leitura salva apaga tudo e some da tela', async (t) => {
  setupModalEnv();
  t.after(teardownModalEnv);
  await beginRead();
  await markImportReadPlaylistDone(0, range(1, 3), []);
  resetImportReadProgressForTest();
  const tree = await mount(modalProps({ sources: [externalSource, otherSource] }));
  await actAsync(async () => {
    await flushPromises();
  });
  await press(tree, 'external-import-discard-read-btn');
  assert.ok(!hasTestId(tree, 'external-import-saved-read'));
  assert.deepStrictEqual(await readKeys(), []);
  await actAsync(async () => {
    tree.unmount();
  });
});

test('leitura em que nenhuma playlist rende faixas não deixa resíduo', async (t) => {
  setupModalEnv();
  t.after(teardownModalEnv);
  const tree = await mount();
  await loggedIn(tree);
  for (const id of ['pl_a', 'pl_c']) {
    await actAsync(async () => {
      tree.root.findByProps({ testID: `external-import-playlist-${id}` }).props.onPress();
    });
  }
  let importPromise;
  await actAsync(async () => {
    importPromise = tree.root.findByProps({ testID: 'external-import-start-btn' }).props.onPress();
    await flushPromises();
  });
  const a = lastFetch();
  await sendAct(tree, { type: 'import_error', requestId: a.requestId, code: 'EXTRACTION_FAILED', message: 'Indisponível.' });
  const c = lastFetch();
  assert.strictEqual(c.playlistId, 'pl_c');
  await sendAct(tree, { type: 'import_tracks_result', requestId: c.requestId, playlistId: 'pl_c', tracks: [] });
  await actAsync(async () => {
    await importPromise;
    await flushPromises();
  });
  assert.strictEqual(getExternalImportJobSnapshot(), null);
  assert.deepStrictEqual(await readKeys(), []);
  await actAsync(async () => {
    tree.unmount();
  });
});

// ---------- Meio-termo: página morta ou limite do serviço ----------

const { dismissExternalImportJob, waitForExternalImportJobIdle } = require('../services/externalImportQueue');
const { markImportReadHandedOff } = require('../services/importReadProgress');

test('entregar à Fase 2 apaga só as faixas das playlists entregues (chave exata, :pl:1 não leva :pl:10)', async () => {
  const many = Array.from({ length: 12 }, (_, i) => ({ id: `p${i}`, name: `P${i}`, trackCount: 1, coverUrl: null }));
  await beginRead(many);
  await markImportReadPlaylistDone(10, [track(10)], []);
  await markImportReadPlaylistDone(1, [track(1)], ['aviso']);
  await markImportReadHandedOff([1]);
  const keys = await readKeys();
  assert.ok(!keys.includes(`${IMPORT_READ_PROGRESS_KEY}:pl:1`));
  assert.ok(keys.includes(`${IMPORT_READ_PROGRESS_KEY}:pl:10`), 'a playlist 10 não foi entregue');
  resetImportReadProgressForTest();
  const saved = await loadImportReadProgress();
  assert.strictEqual(saved.outcomes[1], 'imported');
  assert.strictEqual(saved.outcomes[10], 'done');
  assert.deepStrictEqual([...saved.doneTracks.keys()], [10]);
  assert.deepStrictEqual(saved.warnings, [], 'os avisos já foram para o job');
});

async function finishPhase2AndClose(tree) {
  await actAsync(async () => {
    await waitForExternalImportJobIdle();
    await flushPromises();
  });
  await actAsync(async () => {
    tree.unmount();
  });
  await dismissExternalImportJob();
  resetImportReadProgressForTest();
  hostMessages = [];
}

/** Reabre a tela, entra e continua a leitura salva: B a partir da página 100, depois C. */
async function continueRemainder({ resumeOffset = 100, savedTracks = range(101, 200) } = {}) {
  const tree = await mount();
  await loggedIn(tree, PLAYLISTS);
  assert.ok(allText(tree).some((t) => t.includes('Leitura incompleta')));
  assert.ok(allText(tree).some((t) => t.includes('2 de 3 playlists ainda não foram lidas')));
  assert.ok(!hasTestId(tree, 'external-import-import-read-btn'), 'nada lido esperando importação');
  await press(tree, 'external-import-resume-read-btn');
  const b = lastFetch();
  assert.strictEqual(b.playlistId, 'pl_b', 'a playlist A, já entregue, não é lida de novo');
  assert.strictEqual(b.resumeOffset, resumeOffset);
  await sendAct(tree, {
    type: 'import_tracks_result',
    requestId: b.requestId,
    playlistId: 'pl_b',
    tracks: range(2001, 2010),
    resumedFrom: resumeOffset,
  });
  const c = lastFetch();
  assert.strictEqual(c.playlistId, 'pl_c');
  await sendAct(tree, { type: 'import_tracks_result', requestId: c.requestId, playlistId: 'pl_c', tracks: [track(900)] });
  await actAsync(async () => {
    await flushPromises();
  });
  const snap = getExternalImportJobSnapshot();
  assert.deepStrictEqual(
    snap.playlists.map((p) => p.externalId),
    ['pl_b', 'pl_c'],
    'só o que faltava: a playlist A não é importada duas vezes'
  );
  assert.deepStrictEqual(
    titlesOf(snap.playlists[0].tracks),
    titlesOf([...savedTracks, ...range(2001, 2010)]),
    'B junta as páginas salvas com o que veio depois, sem buraco nem repetição'
  );
  assert.ok(
    !snap.warnings.some((w) => w.includes('não foi lida') || w.includes('não foram lidas')),
    'os avisos da primeira parte não se repetem na segunda'
  );
  assert.deepStrictEqual(await readKeys(), [], 'nenhum resíduo depois da última parte');
  return tree;
}

test('limite do serviço no meio: as lidas sincronizam na hora e o resto continua depois de onde parou', async (t) => {
  setupModalEnv();
  t.after(teardownModalEnv);
  const tree = await mount();
  await loggedIn(tree);
  const { importPromise, b } = await readUntilMiddleOfB(tree);
  await sendAct(tree, {
    type: 'import_error',
    requestId: b.requestId,
    code: 'RATE_LIMITED',
    retryAfterSec: 120,
    message: 'Limite atingido',
  });
  await actAsync(async () => {
    await flushPromises();
  });

  const snap = getExternalImportJobSnapshot();
  assert.deepStrictEqual(snap.playlists.map((p) => p.externalId), ['pl_a'], 'A sincroniza sem esperar');
  assert.ok(snap.warnings.some((w) => w.includes('1 playlist não foi lida por causa do limite do serviço')));
  assert.ok(snap.warnings.some((w) => w.includes('a leitura continua de onde parou quando você voltar')));
  assert.ok(!snap.warnings.some((w) => w.includes('Importe')), 'não manda importar de novo à mão');
  assert.strictEqual(fetches().length, 2, 'não insiste durante o bloqueio');
  assert.deepStrictEqual(
    (await readKeys()).sort(),
    [IMPORT_READ_PROGRESS_KEY, `${IMPORT_READ_PROGRESS_KEY}:cur`].sort(),
    'fica só o que falta ler: as faixas de A já estão no job'
  );
  await actAsync(async () => {
    await importPromise;
  });
  await finishPhase2AndClose(tree);

  const second = await continueRemainder();
  await actAsync(async () => {
    second.unmount();
  });
});

test('limite do serviço na primeira playlist: nada vai para a Fase 2, o resumo explica e a leitura fica salva', async (t) => {
  setupModalEnv();
  t.after(teardownModalEnv);
  const tree = await mount();
  await loggedIn(tree);
  for (const id of ['pl_a', 'pl_b']) {
    await actAsync(async () => {
      tree.root.findByProps({ testID: `external-import-playlist-${id}` }).props.onPress();
    });
  }
  let importPromise;
  await actAsync(async () => {
    importPromise = tree.root.findByProps({ testID: 'external-import-start-btn' }).props.onPress();
    await flushPromises();
  });
  const a = lastFetch();
  await sendAct(tree, { type: 'import_error', requestId: a.requestId, code: 'RATE_LIMITED', retryAfterSec: 60, message: 'Limite atingido' });
  await actAsync(async () => {
    await importPromise;
    await flushPromises();
  });
  assert.strictEqual(getExternalImportJobSnapshot(), null);
  assert.ok(hasTestId(tree, 'external-import-summary'));
  assert.ok(allText(tree).some((t) => t.includes('a leitura continua de onde parou quando você voltar')));
  assert.deepStrictEqual(await readKeys(), [IMPORT_READ_PROGRESS_KEY]);

  await press(tree, 'external-import-back-to-playlists-btn');
  assert.ok(hasTestId(tree, 'external-import-saved-read'), 'de volta à lista, oferece continuar');
  const resumeBtn = tree.root.findAll(
    (n) => n.props && n.props.testID === 'external-import-resume-read-btn' && typeof n.props.onPress === 'function'
  )[0];
  assert.strictEqual(resumeBtn.props.disabled, true, 'só depois do prazo pedido pelo serviço');
  await actAsync(async () => {
    tree.unmount();
  });
});

test('página do serviço morta no meio: as lidas sincronizam, nada é pedido à página morta e o resto continua depois', async (t) => {
  setupModalEnv();
  t.after(teardownModalEnv);
  const tree = await mount();
  await loggedIn(tree);
  const { importPromise } = await readUntilMiddleOfB(tree);
  const crash = async () => {
    await actAsync(async () => {
      findWebView(tree).props.onRenderProcessGone({ nativeEvent: { didCrash: true } });
    });
  };
  const reloaded = async () => {
    await actAsync(async () => {
      findWebView(tree).props.onLoadEnd({ nativeEvent: { url: 'https://open.example-music.com/' } });
    });
    await sendAct(tree, { type: 'import_ready', sourceId: 'example-music' });
  };
  // Três quedas recuperadas, cada uma depois de uma página nova de B; a quarta passa do limite
  let offset = 100;
  for (let n = 0; n < 3; n += 1) {
    await crash();
    await reloaded();
    const req = lastFetch();
    assert.strictEqual(req.playlistId, 'pl_b');
    assert.strictEqual(req.resumeOffset, offset);
    await sendAct(tree, {
      type: 'import_tracks_progress',
      requestId: req.requestId,
      loaded: offset + 10,
      total: 250,
      checkpoint: { offset, nextOffset: offset + 10, tracks: range(1001 + offset, 1010 + offset) },
    });
    offset += 10;
  }
  assert.strictEqual(getExternalImportJobSnapshot(), null, 'ainda lendo B');
  await crash();
  await actAsync(async () => {
    await importPromise;
    await flushPromises();
  });

  const snap = getExternalImportJobSnapshot();
  assert.deepStrictEqual(snap.playlists.map((p) => p.externalId), ['pl_a']);
  assert.ok(snap.warnings.some((w) => w.includes('a leitura continua de onde parou quando você voltar')));
  const keys = await readKeys();
  assert.ok(keys.includes(IMPORT_READ_PROGRESS_KEY));
  assert.ok(!keys.includes(`${IMPORT_READ_PROGRESS_KEY}:pl:0`));
  const fetchesBefore = fetches().length;
  await finishPhase2AndClose(tree);
  assert.ok(fetchesBefore >= 2);

  const second = await continueRemainder({
    resumeOffset: 130,
    savedTracks: [...range(101, 200), ...range(1101, 1110), ...range(1111, 1120), ...range(1121, 1130)],
  });
  await actAsync(async () => {
    second.unmount();
  });
});

test('com a página morta, continuar e importar ficam travados até reabrir a tela', async (t) => {
  setupModalEnv();
  t.after(teardownModalEnv);
  // Leitura salva esperando continuar
  await beginRead();
  await markImportReadPlaylistDone(0, range(1, 3), []);
  await markImportReadHandedOff([0]);
  resetImportReadProgressForTest();

  const tree = await mount();
  await loggedIn(tree);
  for (let n = 0; n < 4; n += 1) {
    await actAsync(async () => {
      findWebView(tree).props.onRenderProcessGone({ nativeEvent: { didCrash: true } });
    });
    if (n < 3) {
      await actAsync(async () => {
        findWebView(tree).props.onLoadEnd({ nativeEvent: { url: 'https://open.example-music.com/' } });
      });
      await sendAct(tree, { type: 'import_ready', sourceId: 'example-music' });
    }
  }
  await actAsync(async () => {
    await flushPromises();
  });
  assert.ok(hasTestId(tree, 'external-import-playlist-select'));
  const byTestId = (id) =>
    tree.root.findAll((n) => n.props && n.props.testID === id && typeof n.props.onPress === 'function')[0];
  assert.strictEqual(byTestId('external-import-resume-read-btn').props.disabled, true);
  await actAsync(async () => {
    tree.root.findByProps({ testID: 'external-import-playlist-pl_c' }).props.onPress();
  });
  assert.strictEqual(byTestId('external-import-start-btn').props.disabled, true);
  const before = fetches().length;
  await press(tree, 'external-import-resume-read-btn');
  await press(tree, 'external-import-start-btn');
  assert.strictEqual(fetches().length, before, 'nada é pedido à página morta');
  assert.strictEqual((await readKeys()).length > 0, true, 'a leitura salva continua intacta');
  await actAsync(async () => {
    tree.unmount();
  });
});
