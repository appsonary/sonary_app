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
const { initDatabase, getAppSetting } = require('../services/database');
const netInfoMock = require('./mocks/netInfoMock');
const { startNetworkMonitor } = require('../services/networkStatus');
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
  DEFAULT_PROVIDER_SEEDED_KEY,
  ensureDefaultExtensionInstalledIfNeeded,
  getDefaultProviderManifestUrl,
  setDefaultProviderManifestUrlForTest,
  normalizeGitHubManifestUrl,
  validateExtensionManifest,
  isPrivateOrLocalHost,
  isHostAllowedByAllowlist,
  inspectExtensionFromUrl,
  installReviewedExtension,
  checkForExtensionUpdate,
  hydrateInstalledExtension,
  hydrateExtensionMetadataFast,
  hydrateExtensionBundleAndVerify,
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
const { PlaylistCover } = require('../components/PlaylistCover');
const { SearchDiscoveryHome } = require('../components/SearchDiscoveryHome');
const { TrackCard } = require('../components/TrackCard');
const {
  actAsync,
  getAllText,
  resetAllMocks,
} = require('./helpers/testUtils');
const {
  getTestExtensionFixture,
  TEST_EXTENSION_MANIFEST_URL,
  TEST_EXTENSION_BUNDLE_URL,
} = require('./helpers/extensionFixture');

const PROJECT_ROOT = path.resolve(__dirname, '..');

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
  const { manifest, bundle } = getTestExtensionFixture();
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
    assert.strictEqual(extractDirectMediaIdSafe('https://short.example.com/abcDEF12345'), null);
    assert.throws(() => getMediaProvider(), (err) => err instanceof NoMediaProviderInstalledError);
  } finally {
    if (prevProvider) registerMediaProvider(prevProvider);
  }
});

test('GitHub URL normalization & origin security rejects non-GitHub and HTTP URLs', () => {
  assert.strictEqual(
    normalizeGitHubManifestUrl(TEST_EXTENSION_MANIFEST_URL),
    TEST_EXTENSION_MANIFEST_URL
  );
  assert.strictEqual(
    normalizeGitHubManifestUrl('https://github.com/example-org/example-provider/blob/main/dist/manifest.json'),
    'https://raw.githubusercontent.com/example-org/example-provider/main/dist/manifest.json'
  );
  assert.strictEqual(
    normalizeGitHubManifestUrl('https://github.com/example-org/example-provider'),
    'https://github.com/example-org/example-provider/releases/latest/download/manifest.json'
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
  assert.strictEqual(isPrivateOrLocalHost('media.example.com'), false);

  const allowed = ['media.example.com', '*.stream-cdn.example.com'];
  assert.strictEqual(isHostAllowedByAllowlist('media.example.com', allowed), true);
  assert.strictEqual(isHostAllowedByAllowlist('edge1.stream-cdn.example.com', allowed), true);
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

  const res = await executeExtensionFetch('https://media.example.com/api/v1/search', {}, 5000, allowed);
  assert.strictEqual(fetchedUrl, 'https://media.example.com/api/v1/search');
  assert.strictEqual(res.ok, true);
  assert.strictEqual(res.bodyText, '{"ok":true}');
});

test('2-step install verifies SHA-256, persists atomically, detects on-disk tampering on boot, and supports disable/uninstall', async () => {
  const { manifest: realManifest, bundle: realBundle } = getTestExtensionFixture();

  global.fetch = async (url) => {
    if (String(url).endsWith('manifest.json')) {
      return { ok: true, status: 200, text: async () => JSON.stringify(realManifest) };
    }
    if (String(url).endsWith('bundle.js')) {
      return { ok: true, status: 200, text: async () => realBundle };
    }
    return { ok: false, status: 404, text: async () => '' };
  };

  const review = await inspectExtensionFromUrl(TEST_EXTENSION_MANIFEST_URL);
  assert.strictEqual(review.manifest.id, realManifest.id);
  assert.ok(review.manifest.allowedHosts.includes('media.example.com'));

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

test('E2E Sandbox VM: extension bundle.js boots inside CSP HTML and handles RPC + host.fetch', async () => {
  const { manifest: rawFixtureManifest, bundle: realBundle } = getTestExtensionFixture();
  const realManifest = validateExtensionManifest(rawFixtureManifest);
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
    provider.extractDirectMediaId('https://short.example.com/abcDEF12345'),
    'abcDEF12345'
  );
  assert.strictEqual(
    provider.extractDirectMediaId('https://media.example.com/track/abcDEF12345'),
    'abcDEF12345'
  );
  assert.strictEqual(
    provider.extractDirectMediaId('https://media.example.com/item?id=abcDEF12345'),
    'abcDEF12345'
  );
  assert.strictEqual(provider.hasLetterboxArtwork('https://img.example.com/media/abcDEF12345/thumb_4x3.jpg'), true);

  // Testa chamada RPC assíncrona real (reconcileStreamMetadata) através da ponte
  const reconciled = await provider.reconcileStreamMetadataAsync(
    { title: 'Numb', artist: 'Linkin Park - Auto' },
    { title: 'Numb', artist: 'Linkin Park', rawAuthor: 'Linkin Park - Auto', isOfficialArtTrack: true }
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
  assert.ok(drawerText.includes('Fonte de músicas'));
  assert.ok(drawerText.includes('Desconectada'));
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
    const noProviderBanner = appTree.root.findByProps({ testID: 'toast-banner' });
    assert.ok(
      getAllText(noProviderBanner).includes('Sem fonte de músicas'),
      'Deve exibir toast persistente no rodapé informando que não há fonte de músicas conectada'
    );

    // 3. Modal de extensão executa fluxo em 2 passos digitando URL GitHub
    const { manifest: realManifest, bundle: realBundle } = getTestExtensionFixture();
    global.fetch = async (url) => {
      if (String(url).endsWith('manifest.json')) {
        return { ok: true, status: 200, text: async () => JSON.stringify(realManifest) };
      }
      return { ok: true, status: 200, text: async () => realBundle };
    };

    let modalClosed = false;
    let onInstalledCalled = false;
    let toastPayload = null;
    let modalTree;
    await actAsync(async () => {
      modalTree = renderer.create(
        React.createElement(MediaProviderExtensionModal, {
          visible: true,
          onClose: () => {
            modalClosed = true;
          },
          onInstalled: () => {
            onInstalledCalled = true;
          },
          onShowToast: (message, variant) => {
            toastPayload = { message, variant };
          },
        })
      );
    });

    assert.strictEqual(
      modalTree.root.findAllByProps({ testID: 'extension-dev-shortcut-btn' }).length,
      0,
      'Não deve exibir atalho hardcoded para fonte externa'
    );
    const urlInput = modalTree.root.findByProps({ testID: 'extension-url-input' });
    await actAsync(async () => {
      urlInput.props.onChangeText(TEST_EXTENSION_MANIFEST_URL);
    });

    const inspectBtn = modalTree.root.findByProps({ testID: 'extension-inspect-btn' });
    await actAsync(async () => {
      await inspectBtn.props.onPress();
    });

    // Passo 2: confirmação simples + detalhes técnicos recolhíveis
    const reviewStep = modalTree.root.findByProps({ testID: 'extension-review-step' });
    assert.ok(reviewStep, 'Deve exibir passo 2 de confirmação');
    assert.ok(getAllText(reviewStep).includes('Verificada'));

    const techToggle = modalTree.root.findByProps({ testID: 'extension-tech-details-toggle' });
    await actAsync(async () => {
      techToggle.props.onPress();
    });
    const techBody = modalTree.root.findByProps({ testID: 'extension-tech-details-body' });
    assert.ok(getAllText(techBody).includes('media.example.com'));

    const confirmBtn = modalTree.root.findByProps({ testID: 'extension-confirm-install-btn' });
    await actAsync(async () => {
      await confirmBtn.props.onPress();
    });

    const successModal = modalTree.root.findByProps({ testID: 'extension-install-success-modal' });
    assert.ok(getAllText(successModal).includes('Tudo pronto'));
    assert.strictEqual(toastPayload, null, 'Não deve disparar toast ao usar o modal de sucesso');
    assert.strictEqual(modalClosed, false, 'Deve aguardar clique no modal de sucesso antes de fechar');

    const successBtn = modalTree.root.findByProps({ testID: 'extension-install-success-btn' });
    await actAsync(async () => {
      successBtn.props.onPress();
    });
    assert.strictEqual(onInstalledCalled, true);
    assert.strictEqual(modalClosed, true);
  } finally {
    if (prevProvider) registerMediaProvider(prevProvider);
  }
});

test('Letterbox artwork crop works without any MediaProvider connected (or paused) via 4:3 aspect detection + SQLite cache + zero-flash reveal', async () => {
  const {
    hasLetterboxArtwork,
    isArtworkAspectRatioKnown,
    hydrateArtworkLetterboxCache,
    persistArtworkLetterboxCacheNow,
    resetDetectedLetterboxCacheForTest,
  } = require('../services/api');
  const prevProvider = hasRegisteredMediaProvider() ? getMediaProvider() : null;
  setMediaProviderBootstrap(null);
  resetMediaProvider();

  const flattenStyle = (style) =>
    Object.assign({}, ...(Array.isArray(style) ? style.filter(Boolean) : [style || {}]));
  const hasScale135 = (img) => {
    const flat = Array.isArray(img.props.style) ? img.props.style.filter(Boolean) : [img.props.style];
    return flat.some((s) => Array.isArray(s?.transform) && s.transform.some((t) => t?.scale === 1.35));
  };
  const isHiddenPendingReveal = (img) => flattenStyle(img.props.style).opacity === 0;

  try {
    assert.strictEqual(hasRegisteredMediaProvider(), false);

    const uri4x3A = 'https://cdn.example.com/thumbs/rock_a.jpg';
    const uri4x3B = 'https://cdn.example.com/thumbs/rock_b.jpg';
    const uriSquare = 'https://cdn.example.com/thumbs/square_c.jpg';
    const uri16x9 = 'https://cdn.example.com/thumbs/wide_d.jpg';
    const uriLocalArt = 'file:///data/user/0/com.sonarypro.app/files/local_artwork/art_1.jpg';

    // 1. Cold start #1 sem provedor e sem cache: imagem fica oculta (opacity 0) até onLoad confirmar proporção (zero flash de barras pretas)
    let coverTree;
    await actAsync(async () => {
      coverTree = renderer.create(
        React.createElement(PlaylistCover, {
          coverThumbnails: [uri4x3A, uri4x3B, uriSquare, uri16x9],
          size: 120,
        })
      );
    });

    const findImg = (tree, uri) =>
      tree.root.findAllByType('Image').find((n) => n.props.source?.uri === uri);

    assert.strictEqual(hasScale135(findImg(coverTree, uri4x3A)), false);
    assert.strictEqual(
      isHiddenPendingReveal(findImg(coverTree, uri4x3A)),
      true,
      'URI desconhecida sem provedor deve aguardar onLoad com opacity 0 para evitar flash de barras pretas'
    );

    await actAsync(async () => {
      findImg(coverTree, uri4x3A).props.onLoad({ nativeEvent: { source: { width: 480, height: 360 } } });
      findImg(coverTree, uri4x3B).props.onLoad({ nativeEvent: { source: { width: 640, height: 480 } } });
      findImg(coverTree, uriSquare).props.onLoad({ nativeEvent: { source: { width: 544, height: 544 } } });
      findImg(coverTree, uri16x9).props.onLoad({ nativeEvent: { source: { width: 1280, height: 720 } } });
    });

    assert.strictEqual(hasScale135(findImg(coverTree, uri4x3A)), true, '480x360 deve aplicar crop 1.35 sem provedor');
    assert.strictEqual(isHiddenPendingReveal(findImg(coverTree, uri4x3A)), false, 'Após onLoad, capa 4:3 é revelada já recortada');
    assert.strictEqual(hasScale135(findImg(coverTree, uri4x3B)), true, '640x480 deve aplicar crop 1.35 sem provedor');
    assert.strictEqual(hasScale135(findImg(coverTree, uriSquare)), false, '544x544 (1:1) não deve sofrer zoom');
    assert.strictEqual(isHiddenPendingReveal(findImg(coverTree, uriSquare)), false, 'Capa 1:1 é revelada após onLoad');
    assert.strictEqual(hasScale135(findImg(coverTree, uri16x9)), false, '1280x720 (16:9) não deve sofrer zoom');
    assert.strictEqual(hasLetterboxArtwork(uri4x3A), true, 'Cache LRU deve manter 4:3 para renders futuros');

    // 2. Simula novo Cold Start (limpa RAM, mantém SQLite) e hidrata cache persistido: frame 0 já nasce visível e recortado!
    await persistArtworkLetterboxCacheNow();
    resetDetectedLetterboxCacheForTest();
    assert.strictEqual(hasLetterboxArtwork(uri4x3A), false);
    assert.strictEqual(isArtworkAspectRatioKnown(uri4x3A), false);

    await hydrateArtworkLetterboxCache();
    assert.strictEqual(hasLetterboxArtwork(uri4x3A), true);
    assert.strictEqual(isArtworkAspectRatioKnown(uri4x3A), true);
    assert.strictEqual(isArtworkAspectRatioKnown(uriSquare), true);
    assert.strictEqual(hasLetterboxArtwork(uriSquare), false);

    let coldStartTree;
    await actAsync(async () => {
      coldStartTree = renderer.create(
        React.createElement(PlaylistCover, {
          coverThumbnails: [uri4x3A],
          size: 120,
        })
      );
    });
    assert.strictEqual(hasScale135(findImg(coldStartTree, uri4x3A)), true, 'Frame 0 pós-cold start já nasce recortado');
    assert.strictEqual(isHiddenPendingReveal(findImg(coldStartTree, uri4x3A)), false, 'Frame 0 pós-cold start já nasce visível');

    // 3. Extensão instalada e PAUSADA em cold start: regras declarativas syncRules garantem frame 0 recortado sem WebView
    const { manifest: realManifest, bundle: realBundle } = getTestExtensionFixture();
    global.fetch = async (url) => {
      if (String(url).endsWith('manifest.json')) {
        return { ok: true, status: 200, text: async () => JSON.stringify(realManifest) };
      }
      return { ok: true, status: 200, text: async () => realBundle };
    };
    const review = await inspectExtensionFromUrl(TEST_EXTENSION_MANIFEST_URL);
    await installReviewedExtension(review);
    await setExtensionEnabled(false);
    resetDetectedLetterboxCacheForTest();
    await hydrateInstalledExtension();
    assert.strictEqual(hasRegisteredMediaProvider(), false);
    const pausedThumbUri = 'https://img.example.com/media/pausedColdStart/thumb_4x3.jpg';
    assert.strictEqual(hasLetterboxArtwork(pausedThumbUri), true, 'Extensão pausada mantém syncRules de letterbox no frame 0');
    assert.strictEqual(isArtworkAspectRatioKnown(pausedThumbUri), true);
    await uninstallExtension();

    // 4. Arte local (local_artwork/) nunca fica oculta nem recebe crop letterbox
    let localCoverTree;
    await actAsync(async () => {
      localCoverTree = renderer.create(
        React.createElement(PlaylistCover, {
          coverThumbnails: [uriLocalArt],
          size: 120,
        })
      );
    });
    assert.strictEqual(isHiddenPendingReveal(findImg(localCoverTree, uriLocalArt)), false);
    await actAsync(async () => {
      findImg(localCoverTree, uriLocalArt).props.onLoad({
        nativeEvent: { source: { width: 480, height: 360 } },
      });
    });
    assert.strictEqual(hasScale135(findImg(localCoverTree, uriLocalArt)), false);

    // 5. TrackCard fora da aba offline (ex.: Ouvidas recentemente) também oculta até onLoad e recorta 4:3 sem provedor
    const recentUri = 'https://cdn.example.com/thumbs/recent_4x3.jpg';
    let cardTree;
    await actAsync(async () => {
      cardTree = renderer.create(
        React.createElement(TrackCard, {
          id: 'recent_1',
          title: 'Faixa Recente',
          artist: 'Artista',
          duration: 180,
          thumbnailUrl: recentUri,
          onPress: () => {},
        })
      );
    });
    assert.strictEqual(isHiddenPendingReveal(findImg(cardTree, recentUri)), true);
    await actAsync(async () => {
      findImg(cardTree, recentUri).props.onLoad({ nativeEvent: { source: { width: 480, height: 360 } } });
    });
    assert.strictEqual(hasScale135(findImg(cardTree, recentUri)), true);
    assert.strictEqual(isHiddenPendingReveal(findImg(cardTree, recentUri)), false);

    // TrackCard local nunca sofre zoom nem fica oculto
    let localCardTree;
    await actAsync(async () => {
      localCardTree = renderer.create(
        React.createElement(TrackCard, {
          id: 'local_99',
          title: 'Áudio Local',
          artist: 'Local',
          duration: 180,
          thumbnailUrl: 'https://cdn.example.com/thumbs/any_local.jpg',
          isLocalDevice: true,
          onPress: () => {},
        })
      );
    });
    assert.strictEqual(findImg(localCardTree, 'https://cdn.example.com/thumbs/any_local.jpg').props.onLoad, undefined);
    assert.strictEqual(isHiddenPendingReveal(findImg(localCardTree, 'https://cdn.example.com/thumbs/any_local.jpg')), false);
  } finally {
    if (prevProvider) registerMediaProvider(prevProvider);
  }
});

test('Cold-start fast boot: 2-phase extension hydration defers FileSystem/SHA-256 while preserving integrity, and SearchDiscoveryHome avoids false empty/banner flashes', async () => {
  const { manifest: realManifest, bundle: realBundle } = getTestExtensionFixture();

  global.fetch = async (url) => {
    if (String(url).endsWith('manifest.json')) {
      return { ok: true, status: 200, text: async () => JSON.stringify(realManifest) };
    }
    return { ok: true, status: 200, text: async () => realBundle };
  };

  const review = await inspectExtensionFromUrl(TEST_EXTENSION_MANIFEST_URL);
  const installed = await installReviewedExtension(review);

  // Fase 1 (Tier 0): hidrata metadados sem ler bundle.js do disco
  const { resetExtensionManagerForTest } = require('../services/mediaExtensionManager');
  resetExtensionManagerForTest();

  let readCount = 0;
  const origRead = FileSystem.readAsStringAsync;
  FileSystem.readAsStringAsync = async (...args) => {
    readCount += 1;
    return origRead(...args);
  };
  try {
    const metaSnap = await hydrateExtensionMetadataFast();
    assert.strictEqual(metaSnap.hydrated, true);
    assert.strictEqual(metaSnap.status, 'loading');
    assert.strictEqual(metaSnap.bundleCode, null, 'Fase 1 não deve ler bundleCode ainda');
    assert.strictEqual(readCount, 0, 'Fase 1 não deve tocar no FileSystem');

    // Fase 2 (Tier 1): lê bundle.js e valida SHA-256 integralmente
    const verifiedSnap = await hydrateExtensionBundleAndVerify();
    assert.strictEqual(readCount, 1);
    assert.strictEqual(verifiedSnap.bundleCode, realBundle);
    assert.strictEqual(verifiedSnap.status, 'loading');

    // Adulteração em disco continua sendo bloqueada na Fase 2
    await FileSystem.writeAsStringAsync(installed.bundleUri, `${realBundle}\n/* evil */`);
    resetExtensionManagerForTest();
    await hydrateExtensionMetadataFast();
    const tamperedSnap = await hydrateExtensionBundleAndVerify();
    assert.strictEqual(tamperedSnap.status, 'error');
    assert.match(tamperedSnap.error || '', /SHA-256/i);
  } finally {
    FileSystem.readAsStringAsync = origRead;
    await uninstallExtension();
  }

  // SearchDiscoveryHome durante hidratação: exibe skeleton (não empty state) e oculta banner Conectar fonte
  let hydratingTree;
  await actAsync(async () => {
    hydratingTree = renderer.create(
      React.createElement(SearchDiscoveryHome, {
        playlists: [],
        recentTracks: [],
        favoriteArtists: [],
        recommendedTracks: [],
        isPlaying: false,
        downloadedIds: new Set(),
        downloadingId: null,
        queuedDownloadIds: new Set(),
        downloadProgress: 0,
        hasMediaProvider: false,
        isHydratingHome: true,
        showProviderMissingCard: false,
        onSelectGenre: () => {},
        onSelectPlaylist: () => {},
        onPlayRecentTrack: () => {},
        onSelectFavoriteArtist: () => {},
        onPlayRecommendedTrack: () => {},
        onAddToPlaylist: () => {},
        onDownloadTrack: () => {},
        onPlayNext: () => {},
        onAddToQueue: () => {},
        onOpenMediaProvider: () => {},
      })
    );
  });

  assert.ok(
    hydratingTree.root.findByProps({ testID: 'search-playlists-skeleton' }),
    'Deve exibir skeleton de playlists durante hidratação inicial'
  );
  assert.strictEqual(
    getAllText(hydratingTree.root).includes('crie sua primeira playlist'),
    false,
    'Não deve exibir empty state falso durante cold start'
  );
  assert.strictEqual(
    hydratingTree.root.findAllByProps({ testID: 'search-no-provider-card' }).length,
    0,
    'Não deve piscar banner Conectar fonte enquanto extensão está hidratando/carregando'
  );
});

test('No MediaProvider connected: Genjutsu head-cache is disabled and online tracks appear unavailable (except downloaded and local tracks)', async () => {
  const { NativeModules, Platform } = require('react-native');
  const {
    initGenjutsuProxy,
    hasCachedHead,
    tryBuildGenjutsuPlaybackUrl,
    getPrewarmerStateLabel,
    prefetchOnTouch,
  } = require('../services/headCache');
  const { setMediaProviderBooting } = require('../services/mediaProvider');
  const { OFFLINE_UNAVAILABLE_OPACITY } = require('../services/networkStatus');

  const prevProvider = hasRegisteredMediaProvider() ? getMediaProvider() : null;
  const origOS = Platform.OS;
  const origProxy = NativeModules.SonaryStreamProxy;
  Platform.OS = 'android';
  NativeModules.SonaryStreamProxy = {
    startServer: async () => ({
      port: 18765,
      token: 'tok_test',
      cachedIds: ['cached_online_1'],
    }),
    prefetchHead: async () => ({ cached: true, sizeBytes: 163840 }),
    provideTailStream: async () => ({ headValid: true }),
    failTailStream: async () => {},
    getCacheStats: async () => ({
      count: 1,
      totalBytes: 163840,
      maxBytes: 30 * 1024 * 1024,
      port: 18765,
      isRunning: true,
    }),
    clearCache: async () => {},
  };

  setMediaProviderBootstrap(null);
  resetMediaProvider();
  setMediaProviderBooting(false);

  const hasDimOpacity = (tree) =>
    tree.root.findAllByType('View').some((v) => {
      const flat = Object.assign(
        {},
        ...(Array.isArray(v.props.style) ? v.props.style.filter(Boolean) : [v.props.style || {}])
      );
      return flat.opacity === OFFLINE_UNAVAILABLE_OPACITY;
    });

  try {
    // 1. Genjutsu com head em disco, mas SEM provedor: não deve retornar HIT nem proxy URL
    await initGenjutsuProxy();
    assert.strictEqual(hasCachedHead('cached_online_1'), false);
    assert.strictEqual(tryBuildGenjutsuPlaybackUrl('cached_online_1'), null);
    assert.match(getPrewarmerStateLabel(), /Sem fonte de músicas/i);
    prefetchOnTouch('cached_online_1'); // no-op seguro sem lançar erro

    // 2. UI: faixa online sem download fica indisponível (dimmed + disabled)
    let onlineCard;
    await actAsync(async () => {
      onlineCard = renderer.create(
        React.createElement(TrackCard, {
          id: 'online_only_1',
          title: 'Online Only',
          artist: 'Artist',
          duration: 180,
          thumbnailUrl: 'https://cdn.example.com/a.jpg',
          isDownloaded: false,
          onPress: () => {},
        })
      );
    });
    assert.strictEqual(hasDimOpacity(onlineCard), true, 'Faixa online sem fonte deve ficar esmaecida');
    assert.strictEqual(
      onlineCard.root.findAllByType('TouchableOpacity')[0].props.accessibilityState?.disabled,
      true
    );

    // 3. Exceção: faixa baixada continua 100% disponível (sem opacity 0.42 e sem disabled)
    let downloadedCard;
    await actAsync(async () => {
      downloadedCard = renderer.create(
        React.createElement(TrackCard, {
          id: 'dl_ok_1',
          title: 'Baixada',
          artist: 'Artist',
          duration: 180,
          thumbnailUrl: 'https://cdn.example.com/b.jpg',
          isDownloaded: true,
          onPress: () => {},
        })
      );
    });
    assert.strictEqual(hasDimOpacity(downloadedCard), false, 'Faixa baixada deve permanecer disponível');
    assert.strictEqual(
      downloadedCard.root.findAllByType('TouchableOpacity')[0].props.accessibilityState,
      undefined
    );

    // 4. Exceção: faixa local do aparelho continua 100% disponível
    let localCard;
    await actAsync(async () => {
      localCard = renderer.create(
        React.createElement(TrackCard, {
          id: 'local_77',
          title: 'Local',
          artist: 'Device',
          duration: 180,
          thumbnailUrl: '',
          isLocalDevice: true,
          onPress: () => {},
        })
      );
    });
    assert.strictEqual(hasDimOpacity(localCard), false, 'Faixa local deve permanecer disponível');

    // 5. Durante boot da extensão instalada (booting=true), não esmaece prematuramente
    await actAsync(async () => {
      setMediaProviderBooting(true);
    });
    assert.strictEqual(hasDimOpacity(onlineCard), false, 'Não deve piscar esmaecido enquanto extensão está carregando');

    // 6. Quando o provedor conecta, Genjutsu volta a funcionar e faixa online fica disponível
    if (prevProvider) {
      await actAsync(async () => {
        registerMediaProvider(prevProvider);
      });
      assert.strictEqual(hasCachedHead('cached_online_1'), true);
      assert.ok(tryBuildGenjutsuPlaybackUrl('cached_online_1'));
      assert.strictEqual(hasDimOpacity(onlineCard), false);
    }
  } finally {
    setMediaProviderBooting(false);
    Platform.OS = origOS;
    if (origProxy === undefined) {
      delete NativeModules.SonaryStreamProxy;
    } else {
      NativeModules.SonaryStreamProxy = origProxy;
    }
    if (prevProvider) registerMediaProvider(prevProvider);
  }
});

test('Removing MediaProvider requires 2-step warning + typing "remover fonte" confirmation', async () => {
  const { manifest: realManifest, bundle: realBundle } = getTestExtensionFixture();
  global.fetch = async (url) => {
    if (String(url).endsWith('manifest.json')) {
      return { ok: true, status: 200, text: async () => JSON.stringify(realManifest) };
    }
    return { ok: true, status: 200, text: async () => realBundle };
  };

  const review = await inspectExtensionFromUrl(TEST_EXTENSION_MANIFEST_URL);
  await installReviewedExtension(review);

  let modalTree;
  await actAsync(async () => {
    modalTree = renderer.create(
      React.createElement(MediaProviderExtensionModal, {
        visible: true,
        onClose: () => {},
      })
    );
  });

  // 0. Clicar em "Trocar de fonte" exige aviso + digitar "trocar fonte" antes de abrir o campo de link
  await actAsync(async () => {
    modalTree.root.findByProps({ testID: 'extension-replace-btn' }).props.onPress();
  });
  const replaceModal = modalTree.root.findByProps({ testID: 'extension-replace-confirm-modal' });
  assert.ok(getAllText(replaceModal).includes('playlists'));
  assert.strictEqual(
    modalTree.root.findAllByProps({ testID: 'extension-install-step' }).length,
    0,
    'Não deve abrir input de troca antes de confirmar o alerta'
  );
  await actAsync(async () => {
    modalTree.root.findByProps({ testID: 'extension-replace-continue-btn' }).props.onPress();
  });
  const replacePhraseInput = modalTree.root.findByProps({ testID: 'extension-replace-phrase-input' });
  const replaceConfirmBtn = () =>
    modalTree.root.findByProps({ testID: 'extension-replace-confirm-btn' });
  assert.strictEqual(replaceConfirmBtn().props.disabled, true);
  await actAsync(async () => {
    replacePhraseInput.props.onChangeText('trocar');
  });
  assert.strictEqual(replaceConfirmBtn().props.disabled, true);
  await actAsync(async () => {
    replacePhraseInput.props.onChangeText(' Trocar Fonte ');
  });
  assert.strictEqual(replaceConfirmBtn().props.disabled, false);
  await actAsync(async () => {
    replaceConfirmBtn().props.onPress();
  });
  assert.ok(modalTree.root.findByProps({ testID: 'extension-install-step' }));
  // Volta para a tela instalada para testar o fluxo de remoção
  const backFromReplace = modalTree.root.findByProps({ testID: 'extension-replace-back-btn' });
  await actAsync(async () => {
    backFromReplace.props.onPress();
  });

  // 1. Clicar em "Remover fonte" não remove imediatamente: abre aviso sobre playlists
  const uninstallBtn = modalTree.root.findByProps({ testID: 'extension-uninstall-btn' });
  await actAsync(async () => {
    uninstallBtn.props.onPress();
  });
  const confirmModal = modalTree.root.findByProps({ testID: 'extension-uninstall-confirm-modal' });
  assert.ok(getAllText(confirmModal).includes('playlists'));
  assert.ok(getExtensionManagerSnapshot().installed, 'Fonte não deve ser removida antes da confirmação');

  // 2. Cancelar fecha o modal de confirmação sem remover
  const cancelBtn = modalTree.root.findByProps({ testID: 'extension-uninstall-cancel-btn' });
  await actAsync(async () => {
    cancelBtn.props.onPress();
  });
  assert.strictEqual(
    modalTree.root.findAllByProps({ testID: 'extension-uninstall-confirm-modal' }).length,
    0
  );
  assert.ok(getExtensionManagerSnapshot().installed);

  // 3. Abrir novamente e avançar para a etapa de digitar "remover fonte"
  await actAsync(async () => {
    modalTree.root.findByProps({ testID: 'extension-uninstall-btn' }).props.onPress();
  });
  await actAsync(async () => {
    modalTree.root.findByProps({ testID: 'extension-uninstall-continue-btn' }).props.onPress();
  });

  const phraseInput = modalTree.root.findByProps({ testID: 'extension-uninstall-phrase-input' });
  const confirmRemoveBtn = () =>
    modalTree.root.findByProps({ testID: 'extension-uninstall-confirm-btn' });

  // Botão começa desabilitado e continua desabilitado com frase incorreta
  assert.strictEqual(confirmRemoveBtn().props.disabled, true);
  await actAsync(async () => {
    phraseInput.props.onChangeText('remover');
  });
  assert.strictEqual(confirmRemoveBtn().props.disabled, true);

  // 4. Digitar "Remover fonte " (case/espaços tolerados) habilita e executa remoção
  await actAsync(async () => {
    phraseInput.props.onChangeText('  Remover fonte ');
  });
  assert.strictEqual(confirmRemoveBtn().props.disabled, false);

  await actAsync(async () => {
    await confirmRemoveBtn().props.onPress();
  });

  assert.strictEqual(getExtensionManagerSnapshot().status, 'not_installed');
  assert.strictEqual(getExtensionManagerSnapshot().installed, null);
  assert.strictEqual(
    modalTree.root.findAllByProps({ testID: 'extension-uninstall-confirm-modal' }).length,
    0
  );
  assert.ok(modalTree.root.findByProps({ testID: 'extension-install-step' }));
});

test('Default provider bootstrap: no-op when env unset, auto-installs once on 1st online boot, respects uninstall and retries after offline', async () => {
  const { manifest, bundle } = getTestExtensionFixture();
  const manifestUrl = TEST_EXTENSION_MANIFEST_URL;
  const bundleUrl = TEST_EXTENSION_BUNDLE_URL;

  // 1. Sem EXPO_PUBLIC_DEFAULT_PROVIDER_URL -> no-op sem chamadas de rede
  assert.strictEqual(getDefaultProviderManifestUrl(), null);
  assert.strictEqual(await ensureDefaultExtensionInstalledIfNeeded(), false);
  assert.strictEqual(getExtensionManagerSnapshot().status, 'not_installed');

  // 2. Com URL configurada, porém offline no boot -> não chama fetch nem grava flag seeded
  setDefaultProviderManifestUrlForTest(manifestUrl);
  netInfoMock.__emitNetInfoState({ isConnected: false, isInternetReachable: false, type: 'none' });
  startNetworkMonitor();
  await new Promise((r) => setTimeout(r, 15));

  let fetchCalls = 0;
  const okFetch = async (url) => {
    fetchCalls += 1;
    const s = String(url);
    if (s === manifestUrl) {
      return { ok: true, status: 200, text: async () => JSON.stringify(manifest) };
    }
    if (s === bundleUrl) {
      return { ok: true, status: 200, text: async () => bundle };
    }
    return { ok: false, status: 404, text: async () => '' };
  };
  global.fetch = okFetch;
  assert.strictEqual(await ensureDefaultExtensionInstalledIfNeeded(), false);
  assert.strictEqual(fetchCalls, 0, 'Offline não deve tentar baixar manifest/bundle');
  assert.notStrictEqual(await getAppSetting(DEFAULT_PROVIDER_SEEDED_KEY), '1');

  // 3. Volta online, mas servidor falha (503) -> não marca seeded e restaura estado limpo not_installed
  netInfoMock.__emitNetInfoState({ isConnected: true, isInternetReachable: true, type: 'wifi' });
  global.fetch = async () => ({ ok: false, status: 503, text: async () => '' });
  assert.strictEqual(await ensureDefaultExtensionInstalledIfNeeded(), false);
  assert.strictEqual(getExtensionManagerSnapshot().status, 'not_installed');
  assert.notStrictEqual(await getAppSetting(DEFAULT_PROVIDER_SEEDED_KEY), '1');

  // 4. Online saudável: chamadas concorrentes compartilham lock single-flight e instalam 1x
  global.fetch = okFetch;
  fetchCalls = 0;
  const [r1, r2] = await Promise.all([
    ensureDefaultExtensionInstalledIfNeeded(),
    ensureDefaultExtensionInstalledIfNeeded(),
  ]);
  assert.strictEqual(r1, true);
  assert.strictEqual(r2, true);
  assert.strictEqual(fetchCalls, 2, 'Deve baixar manifest + bundle uma única vez (single-flight)');
  assert.strictEqual(getExtensionManagerSnapshot().installed?.manifest.id, manifest.id);
  assert.strictEqual(getExtensionManagerSnapshot().bundleCode, bundle);
  assert.strictEqual(await getAppSetting(DEFAULT_PROVIDER_SEEDED_KEY), '1');

  // 5. Usuário desinstala manualmente -> próximo boot NÃO reinstala a fonte padrão
  await uninstallExtension();
  assert.strictEqual(getExtensionManagerSnapshot().status, 'not_installed');
  assert.strictEqual(await getAppSetting(DEFAULT_PROVIDER_SEEDED_KEY), '1');
  fetchCalls = 0;
  assert.strictEqual(await ensureDefaultExtensionInstalledIfNeeded(), false);
  assert.strictEqual(fetchCalls, 0);
  assert.strictEqual(getExtensionManagerSnapshot().status, 'not_installed');
});

test('Default provider bootstrap: rejects non-GitHub URL / tampered SHA-256 and release.yml wires secret', async () => {
  const { manifest } = getTestExtensionFixture();
  const manifestUrl = TEST_EXTENSION_MANIFEST_URL;
  const bundleUrl = TEST_EXTENSION_BUNDLE_URL;

  // URL fora do GitHub é rejeitada silenciosamente sem instalar
  setDefaultProviderManifestUrlForTest('https://evil.example.com/manifest.json');
  assert.strictEqual(await ensureDefaultExtensionInstalledIfNeeded(), false);
  assert.strictEqual(getExtensionManagerSnapshot().installed, null);

  // Bundle adulterado (SHA-256 inválido) é bloqueado sem gravar seeded
  setDefaultProviderManifestUrlForTest(manifestUrl);
  global.fetch = async (url) => {
    const s = String(url);
    if (s === manifestUrl) {
      return { ok: true, status: 200, text: async () => JSON.stringify(manifest) };
    }
    if (s === bundleUrl) {
      return { ok: true, status: 200, text: async () => 'console.log("tampered");' };
    }
    return { ok: false, status: 404, text: async () => '' };
  };
  assert.strictEqual(await ensureDefaultExtensionInstalledIfNeeded(), false);
  assert.strictEqual(getExtensionManagerSnapshot().installed, null);
  assert.strictEqual(getExtensionManagerSnapshot().status, 'not_installed');
  assert.notStrictEqual(await getAppSetting(DEFAULT_PROVIDER_SEEDED_KEY), '1');

  // Workflow oficial injeta o Secret no build de release
  const releaseYml = fs.readFileSync(
    path.join(PROJECT_ROOT, '.github', 'workflows', 'release.yml'),
    'utf8'
  );
  assert.ok(
    releaseYml.includes('EXPO_PUBLIC_DEFAULT_PROVIDER_URL: ${{ secrets.SONARY_DEFAULT_PROVIDER_URL }}'),
    'release.yml deve injetar EXPO_PUBLIC_DEFAULT_PROVIDER_URL via Secret SONARY_DEFAULT_PROVIDER_URL'
  );
});

test('checkForExtensionUpdate: bypasses HTTP cache on manifest/bundle and resolves pinned GitHub release tags to latest', async () => {
  const { manifest: baseManifest, bundle: baseBundle } = getTestExtensionFixture();
  const pinnedManifestUrl =
    'https://github.com/example-org/example-provider/releases/download/v1.0.0/manifest.json';
  const pinnedBundleUrl =
    'https://github.com/example-org/example-provider/releases/download/v1.0.0/bundle.js';
  const latestManifestUrl =
    'https://github.com/example-org/example-provider/releases/latest/download/manifest.json';
  const latestBundleUrl =
    'https://github.com/example-org/example-provider/releases/latest/download/bundle.js';

  const v2Bundle = `${baseBundle}\n// v2.0.0`;
  const v2Sha256 = crypto.createHash('sha256').update(v2Bundle, 'utf8').digest('hex');
  const v2Manifest = { ...baseManifest, version: '2.0.0', sha256: v2Sha256 };

  const requests = [];
  global.fetch = async (url, init = {}) => {
    const s = String(url);
    requests.push({ url: s, cache: init.cache, headers: init.headers || {} });
    if (s === pinnedManifestUrl) {
      return { ok: true, status: 200, text: async () => JSON.stringify(baseManifest) };
    }
    if (s === pinnedBundleUrl) {
      return { ok: true, status: 200, text: async () => baseBundle };
    }
    if (s === latestManifestUrl) {
      return { ok: true, status: 200, text: async () => JSON.stringify(v2Manifest) };
    }
    if (s === latestBundleUrl) {
      return { ok: true, status: 200, text: async () => v2Bundle };
    }
    return { ok: false, status: 404, text: async () => '' };
  };

  // 1. Instala a partir de uma URL de tag fixa
  const initialReview = await inspectExtensionFromUrl(pinnedManifestUrl);
  await installReviewedExtension(initialReview);
  assert.strictEqual(getExtensionManagerSnapshot().installed?.manifestUrl, pinnedManifestUrl);

  // 2. Procurar atualização consulta /releases/latest/download/manifest.json sem cache
  requests.length = 0;
  const check = await checkForExtensionUpdate();
  assert.strictEqual(check.hasUpdate, true);
  assert.strictEqual(check.review.manifest.version, '2.0.0');
  assert.strictEqual(check.review.manifestUrl, latestManifestUrl);
  assert.strictEqual(check.review.bundleUrl, latestBundleUrl);
  assert.strictEqual(requests.length, 1);
  assert.strictEqual(requests[0].url, latestManifestUrl);
  assert.strictEqual(requests[0].cache, 'no-store');
  assert.match(requests[0].headers['Cache-Control'] || '', /no-cache/i);
  assert.match(requests[0].headers['Cache-Control'] || '', /no-store/i);
  assert.strictEqual(requests[0].headers.Pragma, 'no-cache');

  // 3. Confirmar atualização baixa bundle sem cache e passa a acompanhar /releases/latest/
  await installReviewedExtension(check.review);
  assert.strictEqual(requests.length, 2);
  assert.strictEqual(requests[1].url, latestBundleUrl);
  assert.strictEqual(requests[1].cache, 'no-store');
  assert.match(requests[1].headers['Cache-Control'] || '', /no-store/i);
  assert.strictEqual(getExtensionManagerSnapshot().installed?.manifest.version, '2.0.0');
  assert.strictEqual(getExtensionManagerSnapshot().installed?.manifestUrl, latestManifestUrl);

  // 4. Novo check já na v2.0.0 reporta hasUpdate=false
  const secondCheck = await checkForExtensionUpdate();
  assert.strictEqual(secondCheck.hasUpdate, false);
});
