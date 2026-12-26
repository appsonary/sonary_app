// tests/import_read_resume.test.js
// Retomada da leitura de uma playlist grande na Fase 1: se a leitura cair no meio (renderer morto,
// falha de rede da fonte), o app pede de novo a partir da última página recebida, sem reler o começo
// e sem duplicar faixas.
const test = require('node:test');
const assert = require('node:assert');
const React = require('react');
const renderer = require('react-test-renderer');
const { NativeModules } = require('react-native');
const { initDatabase } = require('../services/database');
const { getExternalImportJobSnapshot } = require('../services/externalImportQueue');
const {
  getMediaProvider,
  hasRegisteredMediaProvider,
  registerMediaProvider,
} = require('../services/mediaProvider');
const {
  ExternalImportModal,
  MAX_READ_RESUMES_PER_PLAYLIST,
  parseExternalImportWebViewMessage,
} = require('../components/ExternalImportModal');
const {
  applyReadCheckpointChunk,
  createReadCheckpoint,
  mergeResumedTracks,
} = require('../services/importReadCheckpoint');
const { resetImportWebSessionForTest } = require('../services/importWebSession');
const { actAsync, flushPromises, resetAllMocks } = require('./helpers/testUtils');

const track = (n) => ({ title: `Faixa ${n}`, artist: 'Banda', durationSec: 200 });
const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => track(from + i));
const titlesOf = (tracks) => tracks.map((t) => t.title);

// ---------- Ponto de retomada (puro) ----------

test('páginas em sequência formam o ponto de retomada', () => {
  let cp = createReadCheckpoint();
  cp = applyReadCheckpointChunk(cp, { offset: 0, nextOffset: 100, tracks: range(1, 98) }, 5000);
  cp = applyReadCheckpointChunk(cp, { offset: 100, nextOffset: 200, tracks: range(99, 198) }, 5000);
  assert.strictEqual(cp.nextOffset, 200, 'o offset segue os itens brutos, não a contagem de faixas');
  assert.deepStrictEqual(titlesOf(cp.tracks), titlesOf(range(1, 198)));
});

test('página que recomeça num offset já visto descarta o que veio dali em diante', () => {
  let cp = createReadCheckpoint();
  cp = applyReadCheckpointChunk(cp, { offset: 0, nextOffset: 100, tracks: range(1, 100) }, 5000);
  cp = applyReadCheckpointChunk(cp, { offset: 100, nextOffset: 200, tracks: range(101, 200) }, 5000);
  // A fonte trocou de caminho e recomeçou do início
  cp = applyReadCheckpointChunk(cp, { offset: 0, nextOffset: 50, tracks: range(1, 50) }, 5000);
  assert.strictEqual(cp.nextOffset, 50);
  assert.deepStrictEqual(titlesOf(cp.tracks), titlesOf(range(1, 50)));
});

test('página que deixaria um buraco é ignorada, e o teto de faixas é respeitado', () => {
  let cp = createReadCheckpoint();
  const untouched = applyReadCheckpointChunk(cp, { offset: 100, nextOffset: 200, tracks: range(1, 5) }, 5000);
  assert.strictEqual(untouched, cp, 'sem a página 0, a 100 não encaixa');
  cp = applyReadCheckpointChunk(cp, { offset: 0, nextOffset: 100, tracks: range(1, 100) }, 5000);
  assert.strictEqual(
    applyReadCheckpointChunk(cp, { offset: 150, nextOffset: 250, tracks: range(1, 5) }, 5000),
    cp
  );
  assert.strictEqual(
    applyReadCheckpointChunk(cp, { offset: 100, nextOffset: 90, tracks: [] }, 5000),
    cp,
    'offsets invertidos'
  );
  const capped = applyReadCheckpointChunk(cp, { offset: 100, nextOffset: 200, tracks: range(101, 200) }, 120);
  assert.strictEqual(capped.tracks.length, 120);
});

test('juntar o resultado: completo substitui, retomado continua, ponto diferente não junta', () => {
  let cp = createReadCheckpoint();
  cp = applyReadCheckpointChunk(cp, { offset: 0, nextOffset: 100, tracks: range(1, 100) }, 5000);
  assert.deepStrictEqual(titlesOf(mergeResumedTracks(cp, range(1, 150), undefined, 5000)), titlesOf(range(1, 150)));
  assert.deepStrictEqual(titlesOf(mergeResumedTracks(cp, range(101, 150), 100, 5000)), titlesOf(range(1, 150)));
  assert.strictEqual(mergeResumedTracks(cp, range(81, 150), 80, 5000), null);
  assert.strictEqual(mergeResumedTracks(null, range(101, 150), 100, 5000), null);
  assert.strictEqual(mergeResumedTracks(cp, range(101, 200), 100, 150).length, 150);
});

test('mensagens da página: checkpoint e resumedFrom só passam válidos', () => {
  const progress = parseExternalImportWebViewMessage(
    JSON.stringify({
      type: 'import_tracks_progress',
      requestId: 'r',
      loaded: 2,
      checkpoint: { offset: 0, nextOffset: 3, tracks: [track(1), { title: '' }, track(2)] },
    })
  );
  assert.deepStrictEqual(progress.checkpoint, { offset: 0, nextOffset: 3, tracks: [track(1), track(2)] });

  for (const checkpoint of [
    { offset: -1, nextOffset: 3, tracks: [] },
    { offset: 5, nextOffset: 3, tracks: [] },
    { offset: 0.5, nextOffset: 3, tracks: [] },
    { offset: 0, nextOffset: 3, tracks: 'x' },
    { offset: 0, nextOffset: 3, tracks: Array.from({ length: 1001 }, () => track(1)) },
  ]) {
    const msg = parseExternalImportWebViewMessage(
      JSON.stringify({ type: 'import_tracks_progress', requestId: 'r', loaded: 1, checkpoint })
    );
    assert.strictEqual(msg.checkpoint, undefined, JSON.stringify(checkpoint).slice(0, 60));
  }

  const result = (resumedFrom) =>
    parseExternalImportWebViewMessage(
      JSON.stringify({ type: 'import_tracks_result', requestId: 'r', playlistId: 'p', tracks: [], resumedFrom })
    );
  assert.strictEqual(result(200).resumedFrom, 200);
  assert.strictEqual(result(0).resumedFrom, undefined);
  assert.strictEqual(result(-3).resumedFrom, undefined);
  assert.strictEqual(result('200').resumedFrom, 200);
  assert.strictEqual(result(1.5).resumedFrom, undefined);
});

// ---------- Modal ----------

const externalSource = {
  id: 'example-music',
  name: 'Example Music',
  loginUrl: 'https://auth.example-music.com/login',
  readyUrlPrefixes: ['https://open.example-music.com/'],
};
const importAuthHosts = ['auth.example-music.com', 'open.example-music.com'];
const PLAYLISTS = [
  { id: 'pl_big', name: 'Playlist Grande', trackCount: 250 },
  { id: 'pl_small', name: 'Playlist Pequena', trackCount: 1 },
];

let hostMessages = [];
let prevProvider = null;

function baseProps(overrides = {}) {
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

function findWebView(tree) {
  return (
    tree.root.findAll(
      (n) => n.props && n.props.testID === 'external-import-webview' && typeof n.type === 'string'
    )[0] || null
  );
}

function send(tree, payload) {
  findWebView(tree).props.onMessage({ nativeEvent: { data: JSON.stringify(payload) } });
}

async function sendAct(tree, payload) {
  await actAsync(async () => {
    send(tree, payload);
    await flushPromises();
  });
}

const fetches = () => hostMessages.filter((m) => m.type === 'fetch_playlist_tracks');
const lastFetch = () => fetches()[fetches().length - 1];

function phaseText(tree) {
  const node = tree.root.findAll(
    (n) => n.props && n.props.testID === 'external-import-sync-phase' && typeof n.type === 'string'
  )[0];
  return node ? [].concat(node.props.children).join('') : '';
}

function allText(tree) {
  return tree.root
    .findAll((n) => typeof n.type === 'string' && n.type === 'Text')
    .map((n) => [].concat(n.props.children).join(''));
}

async function pageReady(tree) {
  await actAsync(async () => {
    findWebView(tree).props.onLoadEnd({ nativeEvent: { url: 'https://open.example-music.com/' } });
  });
  await actAsync(async () => {
    send(tree, { type: 'import_ready', sourceId: 'example-music' });
  });
}

/** Abre o modal, lista as playlists e começa a importar as escolhidas. */
async function startImport(ids) {
  let tree;
  await actAsync(async () => {
    tree = renderer.create(React.createElement(ExternalImportModal, baseProps()));
  });
  await pageReady(tree);
  const listReq = hostMessages.find((m) => m.type === 'list_playlists');
  await sendAct(tree, { type: 'import_playlists_result', requestId: listReq.requestId, playlists: PLAYLISTS });
  for (const id of ids) {
    await actAsync(async () => {
      tree.root.findByProps({ testID: `external-import-playlist-${id}` }).props.onPress();
    });
  }
  let importPromise;
  await actAsync(async () => {
    importPromise = tree.root.findByProps({ testID: 'external-import-start-btn' }).props.onPress();
    await flushPromises();
  });
  return { tree, importPromise };
}

/** Página lida: progresso com o checkpoint dos itens brutos [offset, nextOffset). */
async function page(tree, req, offset, nextOffset, tracks, loaded) {
  await sendAct(tree, {
    type: 'import_tracks_progress',
    requestId: req.requestId,
    loaded,
    total: 250,
    checkpoint: { offset, nextOffset, tracks },
  });
}

async function finish(tree, importPromise) {
  await actAsync(async () => {
    await importPromise;
    await flushPromises();
  });
}

function importedTracks(externalId) {
  const snap = getExternalImportJobSnapshot();
  const pl = snap && snap.playlists.find((p) => p.externalId === externalId);
  return pl ? pl.tracks : null;
}

test.beforeEach(async () => {
  resetAllMocks();
  resetImportWebSessionForTest();
  await initDatabase();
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
    id: 'read-resume-provider',
    async getExternalImportSources() {
      return [externalSource];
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
});

test.afterEach(() => {
  global.__sonaryWebViewMock = undefined;
  resetImportWebSessionForTest();
  if (prevProvider) registerMediaProvider(prevProvider);
});

test('renderer morre no meio de uma playlist grande: retoma da última página, sem reler nem duplicar', async () => {
  const { tree, importPromise } = await startImport(['pl_big']);
  const first = lastFetch();
  assert.strictEqual(first.resumeOffset, undefined, 'a primeira leitura começa do início');
  await page(tree, first, 0, 100, range(1, 100), 100);
  await page(tree, first, 100, 200, range(101, 200), 200);

  await actAsync(async () => {
    findWebView(tree).props.onRenderProcessGone({ nativeEvent: { didCrash: true } });
  });
  await pageReady(tree);
  await actAsync(async () => {
    await flushPromises();
  });

  const resumed = lastFetch();
  assert.notStrictEqual(resumed.requestId, first.requestId);
  assert.strictEqual(resumed.playlistId, 'pl_big');
  assert.strictEqual(resumed.resumeOffset, 200, 'pede a partir da última página recebida');
  assert.strictEqual(resumed.resumeLoaded, 200);
  assert.match(phaseText(tree), /^Retomando playlist .*\(200\/250\)/, 'mostra que retomou, sem zerar a contagem');

  await sendAct(tree, {
    type: 'import_tracks_result',
    requestId: resumed.requestId,
    playlistId: 'pl_big',
    tracks: range(201, 250),
    resumedFrom: 200,
  });
  await finish(tree, importPromise);

  assert.deepStrictEqual(titlesOf(importedTracks('pl_big')), titlesOf(range(1, 250)));
  await actAsync(async () => {
    tree.unmount();
  });
});

test('falha de rede da fonte depois de páginas lidas retoma de onde parou e segue para a próxima playlist', async () => {
  const { tree, importPromise } = await startImport(['pl_big', 'pl_small']);
  const first = lastFetch();
  await page(tree, first, 0, 100, range(1, 100), 100);
  await sendAct(tree, {
    type: 'import_error',
    requestId: first.requestId,
    code: 'EXTRACTION_FAILED',
    message: 'Não foi possível ler as faixas no serviço externo.',
  });

  const resumed = lastFetch();
  assert.strictEqual(resumed.playlistId, 'pl_big');
  assert.strictEqual(resumed.resumeOffset, 100);
  await page(tree, resumed, 100, 250, range(101, 250), 250);
  await sendAct(tree, {
    type: 'import_tracks_result',
    requestId: resumed.requestId,
    playlistId: 'pl_big',
    tracks: range(101, 250),
    resumedFrom: 100,
  });

  const small = lastFetch();
  assert.strictEqual(small.playlistId, 'pl_small');
  assert.strictEqual(small.resumeOffset, undefined, 'a próxima playlist começa do zero');
  assert.doesNotMatch(phaseText(tree), /Retomando/, 'a próxima playlist não aparece como retomada');
  await sendAct(tree, {
    type: 'import_tracks_result',
    requestId: small.requestId,
    playlistId: 'pl_small',
    tracks: [track(900)],
  });
  await finish(tree, importPromise);

  assert.deepStrictEqual(titlesOf(importedTracks('pl_big')), titlesOf(range(1, 250)));
  assert.deepStrictEqual(titlesOf(importedTracks('pl_small')), ['Faixa 900']);
  assert.deepStrictEqual(getExternalImportJobSnapshot().warnings || [], []);
  await actAsync(async () => {
    tree.unmount();
  });
});

test('fonte que devolve a lista completa numa retomada (leitura pela tela) não duplica faixas', async () => {
  const { tree, importPromise } = await startImport(['pl_big']);
  const first = lastFetch();
  await page(tree, first, 0, 100, range(1, 100), 100);
  await sendAct(tree, { type: 'import_error', requestId: first.requestId, message: 'Falha de rede' });
  const resumed = lastFetch();
  assert.strictEqual(resumed.resumeOffset, 100);
  await sendAct(tree, {
    type: 'import_tracks_result',
    requestId: resumed.requestId,
    playlistId: 'pl_big',
    tracks: range(1, 250),
  });
  await finish(tree, importPromise);
  assert.deepStrictEqual(titlesOf(importedTracks('pl_big')), titlesOf(range(1, 250)));
  await actAsync(async () => {
    tree.unmount();
  });
});

test('retomada que volta de outro ponto não é juntada (evita buracos): lê de novo do começo', async () => {
  const { tree, importPromise } = await startImport(['pl_big']);
  const first = lastFetch();
  await page(tree, first, 0, 100, range(1, 100), 100);
  await sendAct(tree, { type: 'import_error', requestId: first.requestId, message: 'Falha de rede' });
  const resumed = lastFetch();
  await sendAct(tree, {
    type: 'import_tracks_result',
    requestId: resumed.requestId,
    playlistId: 'pl_big',
    tracks: range(151, 250),
    resumedFrom: 150,
  });
  const restart = lastFetch();
  assert.strictEqual(fetches().length, 3, 'não junta o trecho errado: pede a playlist de novo');
  assert.strictEqual(restart.playlistId, 'pl_big');
  assert.strictEqual(restart.resumeOffset, undefined, 'a nova leitura começa do início');
  assert.strictEqual(restart.resumeLoaded, undefined);
  assert.doesNotMatch(phaseText(tree), /Retomando/);
  await page(tree, restart, 0, 250, range(1, 250), 250);
  await sendAct(tree, {
    type: 'import_tracks_result',
    requestId: restart.requestId,
    playlistId: 'pl_big',
    tracks: range(1, 250),
  });
  await finish(tree, importPromise);
  assert.deepStrictEqual(titlesOf(importedTracks('pl_big')), titlesOf(range(1, 250)));
  assert.deepStrictEqual(getExternalImportJobSnapshot().warnings || [], []);
  await actAsync(async () => {
    tree.unmount();
  });
});

test('fonte recusa a retomada sem ler nada: volta ao começo uma única vez, e só então desiste', async () => {
  const { tree, importPromise } = await startImport(['pl_big', 'pl_small']);
  const first = lastFetch();
  await page(tree, first, 0, 100, range(1, 100), 100);
  await sendAct(tree, { type: 'import_error', requestId: first.requestId, message: 'Falha de rede' });
  const resumed = lastFetch();
  assert.strictEqual(resumed.resumeOffset, 100);
  // Ex.: o caminho REST da fonte não tem como retomar e falha em vez de devolver a primeira página
  await sendAct(tree, {
    type: 'import_error',
    requestId: resumed.requestId,
    code: 'EXTRACTION_FAILED',
    message: 'Não foi possível ler as faixas no serviço externo.',
  });
  const restart = lastFetch();
  assert.strictEqual(restart.playlistId, 'pl_big');
  assert.strictEqual(restart.resumeOffset, undefined, 'descarta o ponto salvo e lê do início');
  // A volta ao começo lê um trecho e falha: a retomada normal continua dali, sem nova volta ao começo
  await page(tree, restart, 0, 50, range(1, 50), 50);
  await sendAct(tree, { type: 'import_error', requestId: restart.requestId, message: 'Falha de rede' });
  const afterRestart = lastFetch();
  assert.strictEqual(afterRestart.resumeOffset, 50);
  assert.strictEqual(afterRestart.resumeLoaded, 50);
  await sendAct(tree, {
    type: 'import_error',
    requestId: afterRestart.requestId,
    code: 'EXTRACTION_FAILED',
    message: 'Não foi possível ler as faixas no serviço externo.',
  });
  const next = lastFetch();
  assert.strictEqual(next.playlistId, 'pl_small', 'só volta ao começo uma vez por playlist');
  assert.strictEqual(fetches().length, 5);
  await sendAct(tree, { type: 'import_tracks_result', requestId: next.requestId, playlistId: 'pl_small', tracks: [track(900)] });
  await finish(tree, importPromise);
  assert.strictEqual(importedTracks('pl_big'), null);
  assert.deepStrictEqual(titlesOf(importedTracks('pl_small')), ['Faixa 900']);
  assert.ok(
    getExternalImportJobSnapshot().warnings.some((w) => w.includes('Playlist Grande')),
    'a playlist que ficou de fora vira aviso'
  );
  await actAsync(async () => {
    tree.unmount();
  });
});

test('erro da fonte antes de qualquer página não é repetido; limite de serviço nunca é', async () => {
  const { tree, importPromise } = await startImport(['pl_big', 'pl_small']);
  const first = lastFetch();
  await sendAct(tree, {
    type: 'import_error',
    requestId: first.requestId,
    code: 'EXTRACTION_FAILED',
    message: 'Playlist indisponível.',
  });
  const next = lastFetch();
  assert.strictEqual(next.playlistId, 'pl_small', 'segue para a próxima playlist');
  await page(tree, next, 0, 1, [track(900)], 1);
  await sendAct(tree, {
    type: 'import_error',
    requestId: next.requestId,
    code: 'RATE_LIMITED',
    message: 'Limite do serviço.',
  });
  await finish(tree, importPromise);
  assert.strictEqual(fetches().length, 2, 'limite do serviço com páginas lidas também não é repetido');
  await actAsync(async () => {
    tree.unmount();
  });
});

test(`retomadas por playlist têm limite (${MAX_READ_RESUMES_PER_PLAYLIST}), e só uma sem avanço`, async () => {
  const { tree, importPromise } = await startImport(['pl_big']);
  let offset = 0;
  // Cada pedido lê uma página e cai: avança sempre, até o limite
  for (let n = 0; n <= MAX_READ_RESUMES_PER_PLAYLIST; n += 1) {
    const req = lastFetch();
    assert.strictEqual(req.resumeOffset ?? 0, offset);
    await page(tree, req, offset, offset + 10, range(offset + 1, offset + 10), offset + 10);
    offset += 10;
    await sendAct(tree, { type: 'import_error', requestId: req.requestId, message: 'Falha de rede' });
  }
  await finish(tree, importPromise);
  assert.strictEqual(fetches().length, MAX_READ_RESUMES_PER_PLAYLIST + 1);
  assert.strictEqual(importedTracks('pl_big'), null);
  await actAsync(async () => {
    tree.unmount();
  });

  // Sem avanço: a primeira queda depois da página lida retoma; a seguinte, parada no mesmo ponto, desiste
  hostMessages = [];
  const second = await startImport(['pl_big']);
  const a = lastFetch();
  await page(second.tree, a, 0, 100, range(1, 100), 100);
  await sendAct(second.tree, { type: 'import_error', requestId: a.requestId, message: 'Falha de rede' });
  const b = lastFetch();
  assert.strictEqual(b.resumeOffset, 100);
  await sendAct(second.tree, { type: 'import_error', requestId: b.requestId, message: 'Falha de rede' });
  await finish(second.tree, second.importPromise);
  assert.strictEqual(fetches().length, 2, 'erro da fonte sem avanço não é repetido');
  await actAsync(async () => {
    second.tree.unmount();
  });
});

test('progresso atrasado de um pedido antigo não entra no ponto de retomada', async () => {
  const { tree, importPromise } = await startImport(['pl_big']);
  const first = lastFetch();
  await page(tree, first, 0, 100, range(1, 100), 100);
  await sendAct(tree, { type: 'import_error', requestId: first.requestId, message: 'Falha de rede' });
  const resumed = lastFetch();
  // A página pode mandar progresso atrasado do pedido antigo: não entra no ponto de retomada
  await page(tree, first, 100, 200, range(500, 599), 200);
  await sendAct(tree, {
    type: 'import_tracks_result',
    requestId: resumed.requestId,
    playlistId: 'pl_big',
    tracks: range(101, 250),
    resumedFrom: 100,
  });
  await finish(tree, importPromise);
  assert.deepStrictEqual(titlesOf(importedTracks('pl_big')), titlesOf(range(1, 250)));
  await actAsync(async () => {
    tree.unmount();
  });
});

test('renderer cai duas vezes sem nenhuma página nova: desiste dessa playlist e segue para a próxima', async () => {
  const { tree, importPromise } = await startImport(['pl_big', 'pl_small']);
  const crash = async () => {
    await actAsync(async () => {
      findWebView(tree).props.onRenderProcessGone({ nativeEvent: { didCrash: true } });
    });
    await pageReady(tree);
    await actAsync(async () => {
      await flushPromises();
    });
  };
  const first = lastFetch();
  await crash();
  const again = lastFetch();
  assert.notStrictEqual(again.requestId, first.requestId, 'a primeira queda é tentada de novo');
  assert.strictEqual(again.playlistId, 'pl_big');
  // Cai de novo sem nenhuma página nova: insistir no mesmo ponto derrubaria a página outra vez
  await crash();
  const next = lastFetch();
  assert.strictEqual(next.playlistId, 'pl_small');
  assert.strictEqual(next.resumeOffset, undefined);
  await sendAct(tree, { type: 'import_tracks_result', requestId: next.requestId, playlistId: 'pl_small', tracks: [track(900)] });
  await finish(tree, importPromise);
  assert.strictEqual(importedTracks('pl_big'), null);
  assert.deepStrictEqual(titlesOf(importedTracks('pl_small')), ['Faixa 900']);
  assert.ok(
    getExternalImportJobSnapshot().warnings.some((w) => w.includes('Playlist Grande')),
    'a playlist que ficou de fora vira aviso'
  );
  await actAsync(async () => {
    tree.unmount();
  });
});
