// tests/media_provider_extension.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const vm = require('vm');
const React = require('react');
const renderer = require('react-test-renderer');
const FileSystem = require('expo-file-system');
const App = require('../App').default;
const { initDatabase } = require('../services/database');
const { sha256Hex } = require('../services/sha256');
const {
  hasRegisteredMediaProvider,
  resetMediaProvider,
  setMediaProviderBootstrap,
  registerMediaProvider,
  getMediaProvider,
  extractDirectMediaIdSafe,
  NoMediaProviderInstalledError,
} = require('../services/mediaProvider');
const {
  DEV_PROVISIONAL_MANIFEST_URL,
  normalizeGitHubManifestUrl,
  validateExtensionManifest,
  isPrivateOrLocalHost,
  isHostAllowedByAllowlist,
  inspectExtensionFromUrl,
  installReviewedExtension,
  hydrateInstalledExtension,
  setExtensionEnabled,
  uninstallExtension,
  executeExtensionFetch,
  createDeclarativeSyncHelpers,
  getExtensionManagerSnapshot,
} = require('../services/mediaExtensionManager');
const {
  buildSandboxHtml,
  createWebViewProviderBridge,
} = require('../components/MediaProviderWebViewHost');
const { MediaProviderExtensionModal } = require('../components/MediaProviderExtensionModal');
const { SideDrawerMenu } = require('../components/SideDrawerMenu');
const {
  actAsync,
  getAllText,
  resetAllMocks,
} = require('./helpers/testUtils');

const PROJECT_ROOT = path.resolve(__dirname, '..');
const DIST_MANIFEST_PATH = path.join(PROJECT_ROOT, 'media-provider', 'dist', 'manifest.json');
const DIST_BUNDLE_PATH = path.join(PROJECT_ROOT, 'media-provider', 'dist', 'bundle.js');

const originalFetch = global.fetch;

test.beforeEach(async () => {
  global.fetch = originalFetch;
  resetAllMocks();
  await initDatabase();
});

test.afterEach(() => {
  global.fetch = originalFetch;
});

test('SHA-256 pure TS matches Node crypto.createHash for ASCII, UTF-8 and real bundle', () => {
  for (const sample of ['', 'sonary-pro', 'Música & Ação 🎵', 'a'.repeat(10000)]) {
    const expected = crypto.createHash('sha256').update(sample, 'utf8').digest('hex');
    assert.strictEqual(sha256Hex(sample), expected);
  }
  const bundle = fs.readFileSync(DIST_BUNDLE_PATH, 'utf8');
  const manifest = JSON.parse(fs.readFileSync(DIST_MANIFEST_PATH, 'utf8'));
  assert.strictEqual(sha256Hex(bundle), manifest.sha256);
});

test('Decoupling invariant: providerBootstrap.ts does not import media-provider and core handles null provider safely', () => {
  const bootstrapSrc = fs.readFileSync(
    path.join(PROJECT_ROOT, 'services', 'providerBootstrap.ts'),
    'utf8'
  );
  assert.strictEqual(
    /(?:from|require\()\s*['"][^'"]*media-provider/.test(bootstrapSrc),
    false,
    'providerBootstrap.ts não deve importar nada de media-provider/'
  );

  // Simula boot real sem bootstrap de teste
  const prevProvider = hasRegisteredMediaProvider() ? getMediaProvider() : null;
  setMediaProviderBootstrap(null);
  resetMediaProvider();
  try {
    assert.strictEqual(hasRegisteredMediaProvider(), false);
    assert.strictEqual(extractDirectMediaIdSafe('https://youtu.be/dQw4w9WgXcQ'), null);
    assert.throws(() => getMediaProvider(), (err) => err instanceof NoMediaProviderInstalledError);
  } finally {
    if (prevProvider) registerMediaProvider(prevProvider);
  }
});

test('GitHub URL normalization & origin security rejects non-GitHub and HTTP URLs', () => {
  assert.strictEqual(
    normalizeGitHubManifestUrl(DEV_PROVISIONAL_MANIFEST_URL),
    DEV_PROVISIONAL_MANIFEST_URL
  );
  assert.strictEqual(
    normalizeGitHubManifestUrl('https://github.com/appsonary/sonary_app/blob/dev/media-provider/dist/manifest.json'),
    'https://raw.githubusercontent.com/appsonary/sonary_app/dev/media-provider/dist/manifest.json'
  );
  assert.strictEqual(
    normalizeGitHubManifestUrl('https://github.com/appsonary/sonary_app'),
    'https://github.com/appsonary/sonary_app/releases/latest/download/manifest.json'
  );

  assert.throws(() => normalizeGitHubManifestUrl('http://github.com/appsonary/sonary_app'), /HTTPS/i);
  assert.throws(() => normalizeGitHubManifestUrl('https://evil.example.com/manifest.json'), /GitHub/i);
});

test('Firewall anti-SSRF & allowedHosts blocks Genjutsu 127.0.0.1, LAN IPs and undeclared domains', async () => {
  assert.strictEqual(isPrivateOrLocalHost('127.0.0.1'), true);
  assert.strictEqual(isPrivateOrLocalHost('localhost'), true);
  assert.strictEqual(isPrivateOrLocalHost('192.168.0.10'), true);
  assert.strictEqual(isPrivateOrLocalHost('10.0.0.5'), true);
  assert.strictEqual(isPrivateOrLocalHost('169.254.169.254'), true);
  assert.strictEqual(isPrivateOrLocalHost('[::1]'), true);
  assert.strictEqual(isPrivateOrLocalHost('music.youtube.com'), false);

  const allowed = ['music.youtube.com', '*.googlevideo.com'];
  assert.strictEqual(isHostAllowedByAllowlist('music.youtube.com', allowed), true);
  assert.strictEqual(isHostAllowedByAllowlist('rr1---sn-test.googlevideo.com', allowed), true);
  assert.strictEqual(isHostAllowedByAllowlist('evil.com', allowed), false);
  assert.strictEqual(isHostAllowedByAllowlist('127.0.0.1', allowed), false);

  await assert.rejects(
    () => executeExtensionFetch('http://127.0.0.1:8765/stream/abc', {}, 5000, allowed),
    /protocolo não permitido/i
  );
  await assert.rejects(
    () => executeExtensionFetch('https://127.0.0.1:8765/stream/abc', {}, 5000, allowed),
    /bloqueada pelo firewall/i
  );
  await assert.rejects(
    () => executeExtensionFetch('https://evil.example.com/steal', {}, 5000, allowed),
    /não declarado em allowedHosts/i
  );

  let fetchedUrl = null;
  global.fetch = async (url) => {
    fetchedUrl = url;
    return {
      ok: true,
      status: 200,
      statusText: 'OK',
      url,
      headers: { forEach: (cb) => cb('application/json', 'content-type') },
      text: async () => '{"ok":true}',
    };
  };

  const res = await executeExtensionFetch('https://music.youtube.com/youtubei/v1/search', {}, 5000, allowed);
  assert.strictEqual(fetchedUrl, 'https://music.youtube.com/youtubei/v1/search');
  assert.strictEqual(res.ok, true);
  assert.strictEqual(res.bodyText, '{"ok":true}');
});

test('2-step install verifies SHA-256, persists atomically, detects on-disk tampering on boot, and supports disable/uninstall', async () => {
  const realManifest = JSON.parse(fs.readFileSync(DIST_MANIFEST_PATH, 'utf8'));
  const realBundle = fs.readFileSync(DIST_BUNDLE_PATH, 'utf8');

  global.fetch = async (url) => {
    if (String(url).endsWith('manifest.json')) {
      return { ok: true, status: 200, text: async () => JSON.stringify(realManifest) };
    }
    if (String(url).endsWith('bundle.js')) {
      return { ok: true, status: 200, text: async () => realBundle };
    }
    return { ok: false, status: 404, text: async () => '' };
  };

  const review = await inspectExtensionFromUrl(DEV_PROVISIONAL_MANIFEST_URL);
  assert.strictEqual(review.manifest.id, realManifest.id);
  assert.ok(review.manifest.allowedHosts.includes('music.youtube.com'));

  // Hash divergente deve abortar instalação
  const badReview = {
    ...review,
    manifest: { ...review.manifest, sha256: '0'.repeat(64) },
  };
  await assert.rejects(() => installReviewedExtension(badReview), /SHA-256/i);

  // Instalação válida
  const installed = await installReviewedExtension(review);
  assert.strictEqual(installed.enabled, true);
  assert.strictEqual(getExtensionManagerSnapshot().status, 'loading');

  // Re-hidratação no boot valida SHA-256 e mantém pronto
  const hydrated = await hydrateInstalledExtension();
  assert.strictEqual(hydrated.status, 'loading');
  assert.strictEqual(hydrated.bundleCode, realBundle);

  // Adulteração em disco deve bloquear carregamento no boot
  await FileSystem.writeAsStringAsync(installed.bundleUri, `${realBundle}\n/* tampered */`);
  const tamperedSnap = await hydrateInstalledExtension();
  assert.strictEqual(tamperedSnap.status, 'error');
  assert.match(tamperedSnap.error || '', /SHA-256/i);

  // Restaura bundle válido e testa desativar / remover
  await FileSystem.writeAsStringAsync(installed.bundleUri, realBundle);
  const disabledSnap = await setExtensionEnabled(false);
  assert.strictEqual(disabledSnap.status, 'disabled');
  assert.strictEqual(disabledSnap.installed.enabled, false);

  await uninstallExtension();
  assert.strictEqual(getExtensionManagerSnapshot().status, 'not_installed');
  assert.strictEqual(getExtensionManagerSnapshot().installed, null);
});

test('E2E Sandbox VM: real media-provider/dist/bundle.js boots inside CSP HTML and handles RPC + host.fetch', async () => {
  const realManifest = validateExtensionManifest(
    JSON.parse(fs.readFileSync(DIST_MANIFEST_PATH, 'utf8'))
  );
  const realBundle = fs.readFileSync(DIST_BUNDLE_PATH, 'utf8');
  const html = buildSandboxHtml(realBundle);

  assert.ok(html.includes("default-src 'none'"), 'HTML da sandbox deve conter CSP restritiva');

  // Extrai os 2 blocos <script> do HTML blindado e executa em contexto VM isolado
  const scripts = Array.from(html.matchAll(/<script>([\s\S]*?)<\/script>/g)).map((m) => m[1]);
  assert.strictEqual(scripts.length, 2);

  let readyCount = 0;
  let sandboxWindow = null;

  const { provider, bridge } = createWebViewProviderBridge({
    manifest: realManifest,
    sendToSandbox: (msg) => {
      sandboxWindow.__SONARY_ON_HOST_MESSAGE__(msg);
    },
    onReady: () => {
      readyCount += 1;
    },
  });

  sandboxWindow = {
    ReactNativeWebView: {
      postMessage: (data) => bridge.handleMessage(String(data)),
    },
    addEventListener: () => {},
  };

  const sandboxCtx = vm.createContext({
    window: sandboxWindow,
    globalThis: undefined,
    console,
    URL,
    AbortController,
    setTimeout,
    clearTimeout,
    Promise,
    JSON,
    Object,
    Array,
    String,
    Number,
    Boolean,
    RegExp,
    Math,
    Date,
    Error,
    Map,
    Set,
    encodeURIComponent,
    decodeURIComponent,
  });
  sandboxCtx.globalThis = sandboxCtx;

  vm.runInContext(scripts[0], sandboxCtx);
  vm.runInContext(scripts[1], sandboxCtx);

  assert.strictEqual(readyCount, 1, 'Extensão real deve disparar handshake ready');
  assert.strictEqual(
    provider.extractDirectMediaId('https://youtu.be/dQw4w9WgXcQ'),
    'dQw4w9WgXcQ'
  );
  assert.strictEqual(provider.hasLetterboxArtwork('https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg'), true);

  // Testa chamada RPC assíncrona real (reconcileStreamMetadata) através da ponte
  const reconciled = await provider.reconcileStreamMetadataAsync(
    { title: 'Numb', artist: 'Linkin Park - Topic' },
    { title: 'Numb', artist: 'Linkin Park', rawAuthor: 'Linkin Park - Topic', isOfficialArtTrack: true }
  );
  assert.strictEqual(reconciled.artist, 'Linkin Park');
  assert.strictEqual(reconciled.title, 'Numb');

  bridge.dispose();
});

test('UI Journey: SideDrawerMenu badge, Search CTA without provider, and 2-step MediaProviderExtensionModal', async () => {
  // 1. SideDrawerMenu exibe "Provedor de mídia" sem mencionar GitHub
  let drawerTree;
  await actAsync(async () => {
    drawerTree = renderer.create(
      React.createElement(SideDrawerMenu, {
        visible: true,
        onClose: () => {},
        onOpenDownloadQueue: () => {},
        onOpenStats: () => {},
        onOpenUpdates: () => {},
        onOpenMediaProvider: () => {},
        mediaProviderStatus: 'not_installed',
        onOpenSettings: () => {},
        onOpenSupport: () => {},
      })
    );
  });
  const drawerText = getAllText(drawerTree.root);
  assert.ok(drawerText.includes('Provedor de mídia'));
  assert.ok(drawerText.includes('Não instalado'));
  assert.strictEqual(/github/i.test(drawerText), false, 'SideDrawerMenu não deve mencionar GitHub');

  // 2. App sem provedor exibe card CTA na aba Buscar
  const prevProvider = hasRegisteredMediaProvider() ? getMediaProvider() : null;
  setMediaProviderBootstrap(null);
  resetMediaProvider();

  let appTree;
  try {
    await actAsync(async () => {
      appTree = renderer.create(React.createElement(App));
    });
    const noProviderCard = appTree.root.findByProps({ testID: 'search-no-provider-card' });
    assert.ok(noProviderCard, 'Aba Buscar deve exibir card de instalar provedor quando ausente');

    // 3. Modal de extensão executa fluxo em 2 passos com atalho dev
    const realManifest = JSON.parse(fs.readFileSync(DIST_MANIFEST_PATH, 'utf8'));
    const realBundle = fs.readFileSync(DIST_BUNDLE_PATH, 'utf8');
    global.fetch = async (url) => {
      if (String(url).endsWith('manifest.json')) {
        return { ok: true, status: 200, text: async () => JSON.stringify(realManifest) };
      }
      return { ok: true, status: 200, text: async () => realBundle };
    };

    let modalTree;
    await actAsync(async () => {
      modalTree = renderer.create(
        React.createElement(MediaProviderExtensionModal, {
          visible: true,
          onClose: () => {},
          showDevShortcut: true,
        })
      );
    });

    const devBtn = modalTree.root.findByProps({ testID: 'extension-dev-shortcut-btn' });
    await actAsync(async () => {
      devBtn.props.onPress();
    });

    const inspectBtn = modalTree.root.findByProps({ testID: 'extension-inspect-btn' });
    await actAsync(async () => {
      await inspectBtn.props.onPress();
    });

    // Passo 2: revisão de permissões visível
    const reviewStep = modalTree.root.findByProps({ testID: 'extension-review-step' });
    assert.ok(reviewStep, 'Deve exibir passo 2 de revisão de permissões');
    assert.ok(getAllText(reviewStep).includes('music.youtube.com'));

    const confirmBtn = modalTree.root.findByProps({ testID: 'extension-confirm-install-btn' });
    await actAsync(async () => {
      await confirmBtn.props.onPress();
    });

    const installedView = modalTree.root.findByProps({ testID: 'extension-installed-view' });
    assert.ok(installedView, 'Deve exibir tela de gerenciamento após instalação');
  } finally {
    if (prevProvider) registerMediaProvider(prevProvider);
  }
});
