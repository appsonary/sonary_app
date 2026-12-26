// tests/import_session_resilience.test.js
// A sessão do serviço externo (login na WebView de importação) não pode cair no meio da leitura:
// nem por oscilação de rede/extensão (desmontagem), nem por outra WebView incognito apagando cookies.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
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
const { ExternalImportModal } = require('../components/ExternalImportModal');
const {
  beginImportWebSession,
  clearStaleImportWebSessionOnBoot,
  isImportWebSessionActive,
  resetImportWebSessionForTest,
} = require('../services/importWebSession');
const { KOTLIN_FILES } = require('../plugins/withPlaylistImportFGS');
const { actAsync, flushPromises, resetAllMocks } = require('./helpers/testUtils');

const PROJECT_ROOT = path.resolve(__dirname, '..');

const externalSource = {
  id: 'example-music',
  name: 'Example Music',
  loginUrl: 'https://auth.example-music.com/login',
  readyUrlPrefixes: ['https://open.example-music.com/'],
};
const importAuthHosts = ['auth.example-music.com', 'open.example-music.com'];

let cookieClears = 0;
let scriptFetches = 0;
let hostMessages = [];
let prevProvider = null;

function installNativeCookieModule() {
  NativeModules.SonaryPlaylistImportService = {
    startOrUpdate: async () => {},
    finish: async () => {},
    stop: async () => {},
    clearWebSessionCookies: async () => {
      cookieClears += 1;
      return true;
    },
  };
}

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

/** Monta o modal e leva até a lista de playlists (sessão aberta). */
async function openToPlaylistSelect(props) {
  let tree;
  await actAsync(async () => {
    tree = renderer.create(React.createElement(ExternalImportModal, props));
  });
  await actAsync(async () => {
    findWebView(tree).props.onLoadEnd({ nativeEvent: { url: 'https://open.example-music.com/' } });
  });
  await actAsync(async () => {
    send(tree, { type: 'import_ready', sourceId: 'example-music' });
  });
  const listReq = hostMessages.find((m) => m.type === 'list_playlists');
  assert.ok(listReq, 'deve pedir a lista de playlists após import_ready');
  await actAsync(async () => {
    send(tree, {
      type: 'import_playlists_result',
      requestId: listReq.requestId,
      playlists: [{ id: 'pl_big', name: 'Playlist Grande', trackCount: 2 }],
    });
  });
  assert.ok(hasTestId(tree, 'external-import-playlist-select'));
  return tree;
}

test.beforeEach(async () => {
  resetAllMocks();
  resetImportWebSessionForTest();
  await initDatabase();
  cookieClears = 0;
  scriptFetches = 0;
  hostMessages = [];
  installNativeCookieModule();
  global.__sonaryWebViewMock = {
    onInjectJavaScript: (code) => {
      const match = String(code).match(/window\.__SONARY_IMPORT_ON_HOST_MESSAGE__\((\{[\s\S]*\})\);/);
      if (match) hostMessages.push(JSON.parse(match[1]));
    },
  };
  prevProvider = hasRegisteredMediaProvider() ? getMediaProvider() : null;
  registerMediaProvider({
    ...prevProvider,
    id: 'session-resilience-provider',
    async getExternalImportSources() {
      return [externalSource];
    },
    async getExternalImportScript(sourceId) {
      scriptFetches += 1;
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

test('queda de rede com a sessão aberta mantém a WebView montada, avisa e bloqueia importar até voltar', async () => {
  const tree = await openToPlaylistSelect(baseProps());

  await actAsync(async () => {
    tree.update(React.createElement(ExternalImportModal, baseProps({ isOffline: true })));
  });

  assert.ok(findWebView(tree), 'a WebView (e o login) não pode ser desmontada ao ficar offline');
  assert.ok(!hasTestId(tree, 'external-import-unavailable'), 'não troca a sessão pela tela vazia');
  assert.ok(hasTestId(tree, 'external-import-playlist-select'), 'continua na lista de playlists');
  assert.ok(hasTestId(tree, 'external-import-offline-banner'));

  await actAsync(async () => {
    tree.root.findByProps({ testID: 'external-import-playlist-pl_big' }).props.onPress();
  });
  const startBtn = () => tree.root.findByProps({ testID: 'external-import-start-btn' });
  assert.strictEqual(startBtn().props.disabled, true, 'importar offline falharia em todas as playlists');
  await actAsync(async () => {
    await startBtn().props.onPress();
  });
  assert.ok(
    !hostMessages.some((m) => m.type === 'fetch_playlist_tracks'),
    'não inicia a leitura enquanto offline'
  );
  assert.strictEqual(cookieClears, 0, 'o login não pode ser apagado durante a queda');

  await actAsync(async () => {
    tree.update(React.createElement(ExternalImportModal, baseProps()));
  });
  assert.ok(findWebView(tree));
  assert.ok(!hasTestId(tree, 'external-import-offline-banner'));
  assert.strictEqual(startBtn().props.disabled, false);
  assert.strictEqual(scriptFetches, 1, 'a oscilação de rede não recarrega o script da fonte');
  await actAsync(async () => {
    tree.unmount();
  });
});

test('recarga da extensão (sem provedor por instantes) não derruba a sessão nem a leitura em andamento', async () => {
  const tree = await openToPlaylistSelect(baseProps());
  await actAsync(async () => {
    tree.root.findByProps({ testID: 'external-import-playlist-pl_big' }).props.onPress();
  });
  let importPromise;
  await actAsync(async () => {
    importPromise = tree.root.findByProps({ testID: 'external-import-start-btn' }).props.onPress();
  });
  const fetchReq = hostMessages.find((m) => m.type === 'fetch_playlist_tracks');
  assert.ok(fetchReq);

  // Extensão recarregando no meio da leitura
  await actAsync(async () => {
    tree.update(React.createElement(ExternalImportModal, baseProps({ hasMediaProvider: false })));
  });
  assert.ok(findWebView(tree), 'a leitura continua na mesma WebView');
  assert.ok(!hasTestId(tree, 'external-import-unavailable'));
  assert.strictEqual(cookieClears, 0);

  // Leitura termina com o provedor ainda indisponível: a Fase 2 começa pausada (valor atual, não o do clique)
  await actAsync(async () => {
    send(tree, {
      type: 'import_tracks_result',
      requestId: fetchReq.requestId,
      playlistId: 'pl_big',
      tracks: [
        { title: 'Faixa Um', artist: 'Banda', durationSec: 200 },
        { title: 'Faixa Dois', artist: 'Banda', durationSec: 210 },
      ],
    });
    await importPromise;
  });
  const snap = getExternalImportJobSnapshot();
  assert.strictEqual(snap.status, 'paused_offline', 'sem provedor, nenhuma faixa vira "não encontrada"');
  assert.strictEqual(snap.notFoundItems.length, 0);

  // Na Fase 2 a WebView sai da tela e o login é apagado
  await actAsync(async () => {
    await flushPromises();
  });
  assert.strictEqual(findWebView(tree), null, 'Fase 2 não precisa da WebView');
  assert.strictEqual(cookieClears, 1, 'cookies do login apagados ao desmontar a WebView');
  await actAsync(async () => {
    tree.unmount();
  });
});

test('fechar o modal apaga os cookies do login uma única vez', async () => {
  const tree = await openToPlaylistSelect(baseProps());
  assert.ok(isImportWebSessionActive());
  assert.strictEqual(cookieClears, 0);

  await actAsync(async () => {
    tree.update(React.createElement(ExternalImportModal, baseProps({ visible: false })));
  });
  await actAsync(async () => {
    await flushPromises();
  });
  assert.strictEqual(cookieClears, 1);
  assert.ok(!isImportWebSessionActive());

  await actAsync(async () => {
    tree.unmount();
  });
  assert.strictEqual(cookieClears, 1, 'desmontar depois não apaga de novo');
});

test('limpeza de boot respeita uma sessão aberta e não rejeita sem módulo nativo', async () => {
  const end = beginImportWebSession();
  assert.strictEqual(await clearStaleImportWebSessionOnBoot(), false);
  assert.strictEqual(cookieClears, 0, 'não apaga o login de quem abriu a importação antes do timer');
  end();
  await flushPromises();
  assert.strictEqual(cookieClears, 1);
  end();
  await flushPromises();
  assert.strictEqual(cookieClears, 1, 'encerrar duas vezes é idempotente');

  assert.strictEqual(await clearStaleImportWebSessionOnBoot(), true);
  assert.strictEqual(cookieClears, 2);

  NativeModules.SonaryPlaylistImportService.clearWebSessionCookies = async () => {
    throw new Error('WebView indisponível');
  };
  assert.strictEqual(await clearStaleImportWebSessionOnBoot(), false);
  delete NativeModules.SonaryPlaylistImportService;
  assert.strictEqual(await clearStaleImportWebSessionOnBoot(), false);
});

test('sandbox da extensão não usa incognito (que apaga os cookies do app inteiro a cada recarga)', () => {
  const src = fs.readFileSync(path.join(PROJECT_ROOT, 'components', 'MediaProviderWebViewHost.tsx'), 'utf8');
  const webViewJsx = src.slice(src.indexOf('<WebView'), src.indexOf('/>', src.indexOf('<WebView')));
  assert.ok(!/\bincognito=/.test(webViewJsx), 'incognito na sandbox derruba o login da importação');
  assert.ok(webViewJsx.includes('cacheEnabled={false}'));
  assert.ok(webViewJsx.includes('sharedCookiesEnabled={false}'));
  assert.ok(webViewJsx.includes('thirdPartyCookiesEnabled={false}'));

  // Boot apaga sobras de login de um processo encerrado
  const appSrc = fs.readFileSync(path.join(PROJECT_ROOT, 'App.tsx'), 'utf8');
  assert.ok(appSrc.includes('clearStaleImportWebSessionOnBoot()'));
});

test('módulo nativo de importação expõe clearWebSessionCookies via CookieManager na UI thread', () => {
  const kt = KOTLIN_FILES['SonaryPlaylistImportModule.kt'];
  assert.ok(kt.includes('import android.webkit.CookieManager'));
  assert.ok(kt.includes('import com.facebook.react.bridge.UiThreadUtil'));
  assert.ok(/@ReactMethod\s+fun clearWebSessionCookies\(promise: Promise\)/.test(kt));
  assert.ok(kt.includes('UiThreadUtil.runOnUiThread'));
  assert.ok(kt.includes('removeAllCookies'));
  assert.ok(kt.includes('flush()'));
  assert.ok(kt.includes('promise.resolve(false)'), 'aparelho sem WebView não pode rejeitar');
});
