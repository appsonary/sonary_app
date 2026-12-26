// tests/import_webview_recovery.test.js
// O renderer da WebView de importação pode morrer no meio da leitura (web player pesado, playlists
// enormes, aparelho com pouca memória). A importação precisa remontar a WebView sem apagar o login,
// esperar a sessão voltar e ler de novo a playlist interrompida.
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
const { ExternalImportModal, MAX_WEBVIEW_RECOVERIES } = require('../components/ExternalImportModal');
const { resetImportWebSessionForTest } = require('../services/importWebSession');
const { actAsync, flushPromises, resetAllMocks } = require('./helpers/testUtils');

const externalSource = {
  id: 'example-music',
  name: 'Example Music',
  loginUrl: 'https://auth.example-music.com/login',
  readyUrlPrefixes: ['https://open.example-music.com/'],
};
const importAuthHosts = ['auth.example-music.com', 'open.example-music.com'];

let cookieClears = 0;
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
    ...overrides,
  };
}

function findWebView(tree) {
  const found = tree.root.findAll(
    (n) => n.props && n.props.testID === 'external-import-webview' && typeof n.type === 'string'
  );
  return found[0] || null;
}

function hasTestId(tree, testID) {
  return tree.root.findAll((n) => n.props && n.props.testID === testID).length > 0;
}

function send(tree, payload) {
  findWebView(tree).props.onMessage({ nativeEvent: { data: JSON.stringify(payload) } });
}

function messagesOfType(type) {
  return hostMessages.filter((m) => m.type === type);
}

async function crashRenderer(tree) {
  await actAsync(async () => {
    findWebView(tree).props.onRenderProcessGone({ nativeEvent: { didCrash: true } });
  });
}

/** Página recarregada terminou de carregar e confirmou a sessão. */
async function reloadedPageReady(tree) {
  await actAsync(async () => {
    findWebView(tree).props.onLoadEnd({ nativeEvent: { url: 'https://open.example-music.com/' } });
  });
  await actAsync(async () => {
    send(tree, { type: 'import_ready', sourceId: 'example-music' });
  });
}

const PLAYLISTS = [
  { id: 'pl_a', name: 'Playlist A', trackCount: 1 },
  { id: 'pl_b', name: 'Playlist B', trackCount: 1 },
];

async function mountToLogin() {
  let tree;
  await actAsync(async () => {
    tree = renderer.create(React.createElement(ExternalImportModal, baseProps()));
  });
  await actAsync(async () => {
    findWebView(tree).props.onLoadEnd({ nativeEvent: { url: 'https://open.example-music.com/' } });
  });
  await actAsync(async () => {
    send(tree, { type: 'import_ready', sourceId: 'example-music' });
  });
  return tree;
}

async function answerPlaylistList(tree, req) {
  await actAsync(async () => {
    send(tree, { type: 'import_playlists_result', requestId: req.requestId, playlists: PLAYLISTS });
  });
}

async function openToPlaylistSelect() {
  const tree = await mountToLogin();
  const listReq = messagesOfType('list_playlists')[0];
  assert.ok(listReq);
  await answerPlaylistList(tree, listReq);
  assert.ok(hasTestId(tree, 'external-import-playlist-select'));
  return tree;
}

async function startImportOf(tree, ids) {
  for (const id of ids) {
    await actAsync(async () => {
      tree.root.findByProps({ testID: `external-import-playlist-${id}` }).props.onPress();
    });
  }
  let importPromise;
  await actAsync(async () => {
    importPromise = tree.root.findByProps({ testID: 'external-import-start-btn' }).props.onPress();
  });
  return { importPromise };
}

async function answerTracks(tree, req, title) {
  await actAsync(async () => {
    send(tree, {
      type: 'import_tracks_result',
      requestId: req.requestId,
      playlistId: req.playlistId,
      tracks: [{ title, artist: 'Banda', durationSec: 200 }],
    });
  });
}

test.beforeEach(async () => {
  resetAllMocks();
  resetImportWebSessionForTest();
  await initDatabase();
  cookieClears = 0;
  hostMessages = [];
  NativeModules.SonaryPlaylistImportService = {
    startOrUpdate: async () => {},
    finish: async () => {},
    stop: async () => {},
    clearWebSessionCookies: async () => {
      cookieClears += 1;
      return true;
    },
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
    id: 'webview-recovery-provider',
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

test('a WebView de importação trata a morte do renderer e não guarda dados de formulário', async () => {
  const tree = await mountToLogin();
  const wv = findWebView(tree);
  assert.strictEqual(typeof wv.props.onRenderProcessGone, 'function');
  assert.strictEqual(typeof wv.props.onContentProcessDidTerminate, 'function');
  assert.strictEqual(wv.props.saveFormDataDisabled, true);
  assert.strictEqual(wv.props.incognito, true, 'a primeira montagem começa sem sessão anterior');
  await actAsync(async () => {
    tree.unmount();
  });
});

test('renderer morre lendo uma playlist: remonta sem incognito, espera a sessão e lê de novo', async () => {
  const tree = await openToPlaylistSelect();
  const { importPromise } = await startImportOf(tree, ['pl_a', 'pl_b']);
  await actAsync(async () => {
    await flushPromises();
  });
  const firstFetch = messagesOfType('fetch_playlist_tracks');
  assert.strictEqual(firstFetch.length, 1);
  assert.strictEqual(firstFetch[0].playlistId, 'pl_a');
  const wvBefore = findWebView(tree);

  await crashRenderer(tree);
  const wvAfter = findWebView(tree);
  assert.ok(wvAfter, 'a WebView é remontada');
  assert.notStrictEqual(wvAfter, wvBefore, 'é uma nova instância (novo renderer)');
  assert.strictEqual(
    wvAfter.props.incognito,
    false,
    'no Android incognito apagaria o login que sobreviveu à queda'
  );
  assert.strictEqual(cookieClears, 0, 'a recuperação não apaga os cookies do login');
  assert.strictEqual(
    messagesOfType('fetch_playlist_tracks').length,
    1,
    'não pede nada à página antes de ela confirmar a sessão'
  );

  await reloadedPageReady(tree);
  await actAsync(async () => {
    await flushPromises();
  });
  const fetches = messagesOfType('fetch_playlist_tracks');
  assert.strictEqual(fetches.length, 2, 'lê de novo a playlist interrompida');
  assert.strictEqual(fetches[1].playlistId, 'pl_a');
  assert.strictEqual(messagesOfType('list_playlists').length, 1, 'fora do login não recarrega a lista');

  await answerTracks(tree, fetches[1], 'Faixa A');
  await actAsync(async () => {
    await flushPromises();
  });
  const fetchB = messagesOfType('fetch_playlist_tracks')[2];
  assert.strictEqual(fetchB.playlistId, 'pl_b');
  await answerTracks(tree, fetchB, 'Faixa B');
  await actAsync(async () => {
    await importPromise;
  });

  const snap = getExternalImportJobSnapshot();
  assert.strictEqual(snap.playlists.length, 2, 'as duas playlists entram no job');
  assert.ok(
    !(snap.warnings || []).some((w) => /Playlist A/.test(w)),
    'a playlist recuperada não vira aviso'
  );
  await actAsync(async () => {
    tree.unmount();
  });
});

test('renderer morre ao listar as playlists no login: pede a lista de novo quando a sessão volta', async () => {
  const tree = await mountToLogin();
  assert.strictEqual(messagesOfType('list_playlists').length, 1);

  await crashRenderer(tree);
  assert.ok(!hasTestId(tree, 'external-import-playlist-select'));
  await reloadedPageReady(tree);

  const lists = messagesOfType('list_playlists');
  assert.strictEqual(lists.length, 2, 'pede a lista na página recarregada');
  await answerPlaylistList(tree, lists[1]);
  assert.ok(hasTestId(tree, 'external-import-playlist-select'));
  assert.strictEqual(cookieClears, 0);
  await actAsync(async () => {
    tree.unmount();
  });
});

test('sessão expira na página recarregada: para a leitura e avisa as playlists que ficaram de fora', async () => {
  const tree = await openToPlaylistSelect();
  const { importPromise } = await startImportOf(tree, ['pl_a', 'pl_b']);
  await actAsync(async () => {
    await flushPromises();
  });
  await crashRenderer(tree);
  await actAsync(async () => {
    findWebView(tree).props.onLoadEnd({ nativeEvent: { url: 'https://open.example-music.com/' } });
  });
  await actAsync(async () => {
    send(tree, { type: 'import_auth_required', sourceId: 'example-music' });
  });
  await actAsync(async () => {
    await importPromise;
    await flushPromises();
  });

  assert.strictEqual(
    messagesOfType('fetch_playlist_tracks').length,
    1,
    'não tenta ler numa página sem sessão'
  );
  assert.ok(
    hasTestId(tree, 'external-import-webview-wrap'),
    'a WebView continua montada para o usuário entrar de novo'
  );
  await actAsync(async () => {
    tree.unmount();
  });
});

test(`depois de ${MAX_WEBVIEW_RECOVERIES} recargas seguidas desiste e mostra o motivo`, async () => {
  const tree = await openToPlaylistSelect();
  const { importPromise } = await startImportOf(tree, ['pl_a', 'pl_b']);
  await actAsync(async () => {
    await flushPromises();
  });

  for (let n = 0; n < MAX_WEBVIEW_RECOVERIES; n += 1) {
    await crashRenderer(tree);
    await reloadedPageReady(tree);
    await actAsync(async () => {
      await flushPromises();
    });
  }
  const fetchesBeforeLimit = messagesOfType('fetch_playlist_tracks').length;
  const wvBeforeLimit = findWebView(tree);

  await crashRenderer(tree);
  await actAsync(async () => {
    await importPromise;
    await flushPromises();
  });

  assert.strictEqual(findWebView(tree), wvBeforeLimit, 'no limite não remonta mais');
  assert.strictEqual(
    messagesOfType('fetch_playlist_tracks').length,
    fetchesBeforeLimit,
    'não insiste nas próximas playlists com a página morta'
  );
  const texts = tree.root
    .findAll((n) => typeof n.type === 'string' && n.type === 'Text')
    .map((n) => [].concat(n.props.children).join(''));
  assert.ok(
    texts.some((t) => t.includes('parou de responder várias vezes')),
    'explica por que a importação parou'
  );
  assert.strictEqual(cookieClears, 0);
  await actAsync(async () => {
    tree.unmount();
  });
});

test('cancelar enquanto espera a página voltar encerra a leitura sem pedir mais nada', async () => {
  const tree = await openToPlaylistSelect();
  const { importPromise } = await startImportOf(tree, ['pl_a', 'pl_b']);
  await actAsync(async () => {
    await flushPromises();
  });
  await crashRenderer(tree);

  await actAsync(async () => {
    tree.root
      .findAll(
        (n) =>
          n.props &&
          n.props.testID === 'external-import-cancel-btn' &&
          typeof n.props.onPress === 'function'
      )[0]
      .props.onPress();
  });
  await actAsync(async () => {
    tree.root
      .findAll(
        (n) =>
          n.props &&
          n.props.testID === 'external-import-cancel-confirm-btn' &&
          typeof n.props.onPress === 'function'
      )[0]
      .props.onPress();
  });
  await actAsync(async () => {
    await importPromise;
    await flushPromises();
  });
  // Se a página recarregada ainda estiver montada e confirmar a sessão, nada é pedido a ela
  if (findWebView(tree)) {
    await reloadedPageReady(tree);
    await actAsync(async () => {
      await flushPromises();
    });
  }

  assert.strictEqual(messagesOfType('fetch_playlist_tracks').length, 1, 'nada é lido depois de cancelar');
  assert.strictEqual(getExternalImportJobSnapshot()?.playlists.length ?? 0, 0, 'nenhum job é criado');
  await actAsync(async () => {
    tree.unmount();
  });
});
