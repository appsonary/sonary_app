// tests/onboarding.test.js
const test = require('node:test');
const assert = require('node:assert');
const React = require('react');
const renderer = require('react-test-renderer');
const App = require('../App').default;
const { OnboardingFlow } = require('../components/OnboardingFlow');
const { OnboardingSetup } = require('../components/OnboardingSetup');
const { OnboardingFirstPlayStep } = require('../components/OnboardingFirstPlayStep');
const {
  addTrackToPlaylist,
  createPlaylist,
  getAppSetting,
  initDatabase,
  setAppSetting,
} = require('../services/database');
const {
  DEFAULT_PROVIDER_SEEDED_KEY,
  setDefaultProviderManifestUrlForTest,
  uninstallExtension,
} = require('../services/mediaExtensionManager');
const {
  getMediaProvider,
  registerMediaProvider,
} = require('../services/mediaProvider');
const {
  loadOnboardingTaste,
  ONBOARDING_STATE_KEY,
  ONBOARDING_TASTE_KEY,
  prepareOnboarding,
  resolveOnboardingState,
} = require('../services/onboarding');
const { getCachedRecommendations } = require('../services/searchDiscovery');
const { NativeModules, PermissionsAndroid } = require('./mocks/reactNativeMock');
const { actAsync, getAllText, resetAllMocks } = require('./helpers/testUtils');
const { UpdateModal } = require('../components/UpdateModal');
const { resetAuthForTest } = require('../services/auth');
const { setAuthEnabledForTest } = require('../services/authApi');
const { dispatchBackPress } = require('../services/backNavigation');

test.beforeEach(async () => {
  resetAllMocks();
  global.__SONARY_SKIP_ONBOARDING__ = false;
  await initDatabase();
});
test.afterEach(() => {
  global.__SONARY_SKIP_ONBOARDING__ = true;
  setDefaultProviderManifestUrlForTest(null);
});

const hosts = (root, testID) =>
  root.findAll((n) => typeof n.type === 'string' && n.props.testID === testID);
const has = (root, testID) => hosts(root, testID).length > 0;
const press = (root, testID) => actAsync(async () => hosts(root, testID)[0].props.onPress());
const step = (root) => hosts(root, 'onboarding-progress')[0].props.accessibilityLabel;

async function mount(element) {
  let tree;
  await actAsync(async () => {
    tree = renderer.create(element);
  });
  await actAsync(async () => {});
  return tree;
}
const unmount = (tree) => actAsync(async () => tree.unmount());

async function finishFirstRunFlow(root) {
  await press(root, 'onboarding-taste-skip');
  const step2Exit = has(root, 'onboarding-setup-continue')
    ? 'onboarding-setup-continue'
    : 'onboarding-not-now';
  await press(root, step2Exit);
  await press(root, 'onboarding-start');
}

const SOURCE = { id: 'svc', name: 'Serviço X', loginUrl: 'https://x.example.com', readyUrlPrefixes: [] };
const job = (overrides = {}) => ({
  jobId: 'j',
  status: 'running',
  playlists: [{ tracks: [{}, {}, {}, {}], resolvedIndices: [0] }],
  playlistsImported: 1,
  tracksImported: 3,
  lowConfidenceItems: [],
  notFoundItems: [],
  ...overrides,
});

function setupProps(overrides = {}) {
  const calls = [];
  return {
    calls,
    props: {
      active: true,
      sourceStatus: 'active',
      isOffline: false,
      importSources: [SOURCE],
      supportsImport: true,
      importJob: null,
      onOpenSource: () => calls.push('source'),
      onOpenImport: () => calls.push('import'),
      onNext: (r) => calls.push(r),
      ...overrides,
    },
  };
}

function flowProps(overrides = {}) {
  const calls = [];
  return {
    calls,
    props: {
      mode: 'first_run',
      sourceStatus: 'active',
      isOffline: false,
      importSources: [SOURCE],
      supportsImport: true,
      importJob: null,
      onOpenSource: () => calls.push('source'),
      onOpenImport: () => calls.push('import'),
      onFinish: (r) => calls.push({ finish: r }),
      onClose: (changed) => calls.push({ close: Boolean(changed) }),
      ...overrides,
    },
  };
}

test('resolveOnboardingState: instalação nova, quem atualizou, estado salvo e falha de leitura', () => {
  const fresh = { settings: {}, playlists: [{ id: '__favorites__' }], historyCount: 0, localTrackCount: 0 };
  assert.strictEqual(resolveOnboardingState(fresh), 'pending');
  assert.strictEqual(resolveOnboardingState({ ...fresh, settings: null }), null);
  for (const prior of [
    { settings: { auth_cached_user_v1: '{}' } },
    { settings: { [DEFAULT_PROVIDER_SEEDED_KEY]: '1' } },
    { settings: { search_history: '["x"]' } },
    { playlists: [{ id: 'minha' }] },
    { historyCount: 1 },
    { localTrackCount: 1 },
  ]) {
    assert.strictEqual(resolveOnboardingState({ ...fresh, ...prior }), 'done', JSON.stringify(prior));
  }
  // Fechou o app no meio (mesmo já tendo salvo gosto): o onboarding continua pendente
  const midway = {
    [ONBOARDING_STATE_KEY]: 'pending',
    [ONBOARDING_TASTE_KEY]: JSON.stringify({ genres: ['Rock'], artists: [], updatedAt: 1 }),
    auth_cached_user_v1: '{}',
  };
  assert.strictEqual(resolveOnboardingState({ ...fresh, settings: midway }), 'pending');
  assert.strictEqual(
    resolveOnboardingState({ ...fresh, settings: { [ONBOARDING_STATE_KEY]: 'done' } }),
    'done'
  );
});

test('falha ao ler o banco não mostra nem grava estado', async () => {
  const shown = await prepareOnboarding({ settings: null, playlists: [], historyCount: 0, localTrackCount: 0 });
  assert.strictEqual(shown, false);
  assert.strictEqual(await getAppSetting(ONBOARDING_STATE_KEY), null);
});

test('App: aparece na instalação nova em 3 etapas (sem Fechar no topo), reaparece se interrompido e some depois de concluído', async () => {
  let tree = await mount(React.createElement(App));
  assert.ok(has(tree.root, 'onboarding-flow'));
  assert.strictEqual(step(tree.root), 'Etapa 1 de 3');
  assert.ok(!has(tree.root, 'onboarding-close'), 'em first_run não há botão de pular tudo no topo');
  assert.strictEqual(await getAppSetting(ONBOARDING_STATE_KEY), 'pending');
  await unmount(tree);

  tree = await mount(React.createElement(App));
  assert.ok(has(tree.root, 'onboarding-flow'), 'interrompido: aparece de novo');
  await finishFirstRunFlow(tree.root);
  assert.ok(!has(tree.root, 'onboarding-flow'));
  assert.strictEqual(await getAppSetting(ONBOARDING_STATE_KEY), 'done');
  await unmount(tree);

  tree = await mount(React.createElement(App));
  assert.ok(!has(tree.root, 'onboarding-flow'));
  await unmount(tree);
});

test('App: quem já usava e atualizou não vê o onboarding', async () => {
  await createPlaylist('Antiga');
  const tree = await mount(React.createElement(App));
  assert.ok(!has(tree.root, 'onboarding-flow'));
  assert.strictEqual(await getAppSetting(ONBOARDING_STATE_KEY), 'done');
  await unmount(tree);
});

test('App: menu "Personalizar experiência" reabre em modo replay com botão Fechar e Voltar fecha sem alterar estado', async () => {
  await setAppSetting(ONBOARDING_STATE_KEY, 'done');
  const tree = await mount(React.createElement(App));
  const byLabel = (label) =>
    tree.root.find((n) => n.type === 'TouchableOpacity' && n.props.accessibilityLabel === label);
  const menu = tree.root.find((n) => typeof n.props.onOpenMenu === 'function');
  await actAsync(async () => menu.props.onOpenMenu());
  await actAsync(async () => byLabel('Personalizar experiência').props.onPress());
  assert.ok(has(tree.root, 'onboarding-flow'));
  assert.ok(has(tree.root, 'onboarding-close'), 'modo replay mostra botão Fechar no topo');
  await actAsync(async () => assert.strictEqual(dispatchBackPress(), true));
  assert.ok(!has(tree.root, 'onboarding-flow'));
  assert.strictEqual(await getAppSetting(ONBOARDING_STATE_KEY), 'done');

  // Reabre e fecha pelo botão Fechar do topo
  await actAsync(async () => menu.props.onOpenMenu());
  await actAsync(async () => byLabel('Personalizar experiência').props.onPress());
  await press(tree.root, 'onboarding-close');
  assert.ok(!has(tree.root, 'onboarding-flow'));
  await unmount(tree);
});

test('App: permissão de notificação espera o fim do onboarding', async () => {
  const { check, request } = PermissionsAndroid;
  let requests = 0;
  PermissionsAndroid.check = async () => false;
  PermissionsAndroid.request = async () => {
    requests += 1;
    return 'granted';
  };
  try {
    const tree = await mount(React.createElement(App));
    await actAsync(async () => new Promise((r) => setTimeout(r, 1300)));
    assert.strictEqual(requests, 0);
    await finishFirstRunFlow(tree.root);
    assert.strictEqual(requests, 1);
    await unmount(tree);

    const again = await mount(React.createElement(App));
    await actAsync(async () => new Promise((r) => setTimeout(r, 1300)));
    assert.strictEqual(requests, 2, 'sem onboarding, o pedido no boot continua como antes');
    await unmount(again);
  } finally {
    Object.assign(PermissionsAndroid, { check, request });
  }
});

test('OnboardingFlow: navegação entre 3 etapas, Voltar e persistência de gêneros/artistas na Etapa 1', async () => {
  const prevProvider = getMediaProvider();
  let searchedArtist = null;
  registerMediaProvider({
    ...prevProvider,
    async searchArtists(q) {
      searchedArtist = q;
      return [{ id: 'UC_djavan', name: 'Djavan', thumbnailUrl: 'https://cdn.example.com/djavan.jpg' }];
    },
  });

  try {
    const { props } = flowProps();
    const tree = await mount(React.createElement(OnboardingFlow, props));
    const { root } = tree;

    assert.strictEqual(step(root), 'Etapa 1 de 3');
    assert.strictEqual(dispatchBackPress(), false, 'em first_run Voltar na tela 1 sai do app');

    // Seleciona gênero e busca artista com debounce
    await press(root, 'onboarding-genre-MPB');
    await actAsync(async () => {
      hosts(root, 'onboarding-artist-search')[0].props.onChangeText('Djavan');
    });
    await actAsync(async () => new Promise((r) => setTimeout(r, 520)));
    assert.strictEqual(searchedArtist, 'Djavan');
    assert.ok(has(root, 'onboarding-artist-result-0'));
    await press(root, 'onboarding-artist-result-0');
    assert.ok(has(root, 'onboarding-selected-artist-djavan'));

    // Avança para Etapa 2 e verifica persistência do gosto
    await press(root, 'onboarding-taste-continue');
    assert.strictEqual(step(root), 'Etapa 2 de 3');
    const saved = await loadOnboardingTaste();
    assert.deepStrictEqual(saved.genres, ['MPB']);
    assert.strictEqual(saved.artists[0].name, 'Djavan');
    assert.strictEqual(saved.artists[0].channelId, 'UC_djavan');

    // Volta para Etapa 1 via BackHandler
    await actAsync(async () => assert.strictEqual(dispatchBackPress(), true));
    assert.strictEqual(step(root), 'Etapa 1 de 3');

    await unmount(tree);
  } finally {
    registerMediaProvider(prevProvider);
  }
});

test('OnboardingFlow: offline oculta busca de artistas mas mantém seleção de gêneros funcional', async () => {
  const { props } = flowProps({ isOffline: true });
  const tree = await mount(React.createElement(OnboardingFlow, props));
  assert.ok(!has(tree.root, 'onboarding-artist-search'));
  await press(tree.root, 'onboarding-genre-Rock');
  await press(tree.root, 'onboarding-taste-continue');
  const saved = await loadOnboardingTaste();
  assert.deepStrictEqual(saved.genres, ['Rock']);
  await unmount(tree);
});

test('Etapa 2 (fonte e importação): cada situação mostra só o passo necessário e avança para Etapa 3', async () => {
  for (const [overrides, view, action, call] of [
    [{ sourceStatus: 'not_installed' }, 'source-connect', 'onboarding-open-source', 'source'],
    [{ sourceStatus: 'error' }, 'source-error', 'onboarding-open-source', 'source'],
    [{ sourceStatus: 'disabled' }, 'source-disabled', null],
    [{ sourceStatus: 'loading' }, 'source-loading', null],
    [{}, 'import-invite', 'onboarding-open-import', 'import'],
    [{ importSources: [], supportsImport: false }, 'ready', null],
    [{ importSources: [] }, 'import-loading', null],
  ]) {
    const { props, calls } = setupProps(overrides);
    const tree = await mount(React.createElement(OnboardingSetup, props));
    assert.ok(has(tree.root, `onboarding-setup-${view}`), view);
    assert.strictEqual(has(tree.root, 'onboarding-source-connected'), props.sourceStatus === 'active');
    if (action) {
      await press(tree.root, action);
      assert.deepStrictEqual(calls, [call]);
    }
    const nextBtn = view === 'ready' ? 'onboarding-setup-continue' : 'onboarding-not-now';
    await press(tree.root, nextBtn);
    assert.deepStrictEqual(calls.at(-1), { imported: false });
    await unmount(tree);
  }
});

test('fonte padrão: oferece tentar de novo, mostra a falha e nunca reinstala a removida', async () => {
  setDefaultProviderManifestUrlForTest('https://raw.githubusercontent.com/o/r/main/manifest.json');
  const { props } = setupProps({ sourceStatus: 'not_installed' });
  let tree = await mount(React.createElement(OnboardingSetup, props));
  assert.ok(has(tree.root, 'onboarding-setup-source-retry'));
  await press(tree.root, 'onboarding-retry-source'); // fetch bloqueado nos testes
  assert.match(getAllText(hosts(tree.root, 'onboarding-notice')[0]), /Ainda não foi possível conectar/);
  await unmount(tree);

  tree = await mount(React.createElement(OnboardingSetup, { ...props, isOffline: true }));
  assert.ok(!has(tree.root, 'onboarding-retry-source'));
  assert.ok(has(tree.root, 'onboarding-notice'));
  await unmount(tree);

  await uninstallExtension();
  tree = await mount(React.createElement(OnboardingSetup, props));
  assert.ok(has(tree.root, 'onboarding-setup-source-connect'));
  assert.ok(!has(tree.root, 'onboarding-retry-source'));
  await unmount(tree);
});

test('importação: andamento, pendências e resultado continuam após "Concluir" apagar o job', async () => {
  const { props, calls } = setupProps({ importJob: job() });
  const tree = await mount(React.createElement(OnboardingSetup, props));
  const update = (importJob) =>
    actAsync(async () => tree.update(React.createElement(OnboardingSetup, { ...props, importJob })));
  assert.strictEqual(getAllText(hosts(tree.root, 'onboarding-import-progress')[0]).includes('1 de 4 músicas'), true);

  await update(job({ status: 'completed', notFoundItems: [{}] }));
  assert.ok(has(tree.root, 'onboarding-setup-import-done'));
  assert.match(getAllText(hosts(tree.root, 'onboarding-notice')[0]), /1 não encontrada/);
  await press(tree.root, 'onboarding-open-import');

  await update(null);
  assert.ok(has(tree.root, 'onboarding-setup-import-done'));
  assert.ok(!has(tree.root, 'onboarding-notice'));
  await press(tree.root, 'onboarding-setup-continue');
  assert.deepStrictEqual(calls, ['import', { imported: true }]);
  await unmount(tree);
});

test('Etapa 3 (Primeiro play): carrega faixas reais do gosto, aquece cache da Home e dispara play ao tocar', async () => {
  const prevProvider = getMediaProvider();
  registerMediaProvider({
    ...prevProvider,
    async getArtistRadio(artistName) {
      return {
        seedId: 'artist_seed',
        title: `Rádio de ${artistName}`,
        tracks: Array.from({ length: 6 }, (_, i) => ({
          id: `starter_${i}`,
          title: `Starter Song ${i}`,
          artist: `Artist ${i}`,
          duration: 205,
          formattedDuration: '3:25',
          thumbnailUrl: `https://cdn.example.com/s_${i}.jpg`,
        })),
      };
    },
  });

  try {
    let played = null;
    const tree = await mount(
      React.createElement(OnboardingFirstPlayStep, {
        active: true,
        sourceStatus: 'active',
        isOffline: false,
        taste: {
          genres: ['MPB'],
          artists: [{ key: 'djavan', name: 'Djavan', channelId: 'UC_djavan' }],
          updatedAt: Date.now(),
        },
        hasImportedPlaylists: false,
        onPlayTrack: (track, list, index) => {
          played = { track, list, index };
        },
        onFinishSilent: () => {},
      })
    );

    assert.ok(has(tree.root, 'onboarding-starter-tracks'));
    assert.ok(has(tree.root, 'onboarding-starter-track-0'));
    const cached = await getCachedRecommendations();
    assert.ok(cached && cached.tracks.length >= 5, 'deve aquecer o cache de Para você para a Home');

    await press(tree.root, 'onboarding-starter-track-0');
    assert.ok(played);
    assert.strictEqual(played.index, 0);
    assert.strictEqual(played.list.length, 5);
    await unmount(tree);
  } finally {
    registerMediaProvider(prevProvider);
  }
});

test('Etapa 3 (Primeiro play): permite buscar música específica, tocar o resultado e restaurar sugestões ao limpar', async () => {
  const prevProvider = getMediaProvider();
  let searchedQuery = null;
  registerMediaProvider({
    ...prevProvider,
    async searchTracks(q) {
      searchedQuery = q;
      return [
        {
          id: 'searched_1',
          title: 'Numb',
          artist: 'Linkin Park',
          duration: 187,
          formattedDuration: '3:07',
          thumbnailUrl: 'https://cdn.example.com/numb.jpg',
        },
      ];
    },
  });

  try {
    let played = null;
    const tree = await mount(
      React.createElement(OnboardingFirstPlayStep, {
        active: true,
        sourceStatus: 'active',
        isOffline: false,
        taste: null,
        hasImportedPlaylists: false,
        onPlayTrack: (track) => {
          played = track;
        },
        onFinishSilent: () => {},
      })
    );

    assert.ok(has(tree.root, 'onboarding-track-search'));
    await actAsync(async () => {
      hosts(tree.root, 'onboarding-track-search')[0].props.onChangeText('Numb');
    });
    await actAsync(async () => new Promise((r) => setTimeout(r, 520)));
    assert.strictEqual(searchedQuery, 'Numb');
    assert.ok(has(tree.root, 'onboarding-starter-track-0'));
    await press(tree.root, 'onboarding-starter-track-0');
    assert.strictEqual(played.id, 'searched_1');

    // Limpar volta para o estado inicial
    await press(tree.root, 'onboarding-track-search-clear');
    assert.ok(has(tree.root, 'onboarding-first-play-ready'));
    await unmount(tree);
  } finally {
    registerMediaProvider(prevProvider);
  }
});

test('Etapa 3 (Primeiro play): usa faixas de playlists importadas sem rede quando gosto foi pulado, e degrada bem offline', async () => {
  const pl = await createPlaylist('Importada');
  await addTrackToPlaylist(pl.id, {
    id: 'imp_1',
    title: 'Imported Track',
    artist: 'Imported Artist',
    duration: 190,
    thumbnailUrl: 'https://cdn.example.com/imp.jpg',
  });

  let played = null;
  let tree = await mount(
    React.createElement(OnboardingFirstPlayStep, {
      active: true,
      sourceStatus: 'active',
      isOffline: false,
      taste: null,
      hasImportedPlaylists: true,
      onPlayTrack: (track) => {
        played = track;
      },
      onFinishSilent: () => {},
    })
  );
  assert.ok(has(tree.root, 'onboarding-starter-track-0'));
  await press(tree.root, 'onboarding-starter-track-0');
  assert.strictEqual(played.id, 'imp_1');
  await unmount(tree);

  // Offline sem gosto e sem playlists: exibe estado pronto limpo
  tree = await mount(
    React.createElement(OnboardingFirstPlayStep, {
      active: true,
      sourceStatus: 'not_installed',
      isOffline: true,
      taste: null,
      hasImportedPlaylists: false,
      onPlayTrack: () => assert.fail(),
      onFinishSilent: () => {},
    })
  );
  assert.ok(has(tree.root, 'onboarding-first-play-ready'));
  assert.ok(has(tree.root, 'onboarding-start'));
  await unmount(tree);
});

test('App: com login ativo, o onboarding só aparece depois de entrar', async () => {
  setAuthEnabledForTest(true);
  resetAuthForTest();
  const tree = await mount(React.createElement(App));
  assert.ok(has(tree.root, 'login-screen'));
  assert.ok(!has(tree.root, 'onboarding-flow'));
  assert.strictEqual(await getAppSetting(ONBOARDING_STATE_KEY), 'pending');
  await unmount(tree);
});

test('App: aviso de atualização pronta espera o fim do onboarding', async () => {
  NativeModules.SonaryAppUpdater = {
    getInstalledVersion: async () => ({ versionName: '1.0.5', versionCode: 7 }),
    getDownloadState: async () => ({
      status: 'ready',
      versionName: '1.2.0',
      versionCode: 8,
      apkName: 'sonary-pro-v1.2.0.apk',
      apkUrl: 'https://github.com/appsonary/sonary_app/releases/download/v1.2.0/sonary-pro-v1.2.0.apk',
      localUri: 'file:///cache/updates/sonary-pro-v1.2.0.apk',
      progress: 1,
    }),
    clearDownloadState: async () => {},
  };
  try {
    const tree = await mount(React.createElement(App));
    const isUpdateVisible = () => tree.root.findByType(UpdateModal).props.visible;
    assert.ok(has(tree.root, 'onboarding-flow'));
    assert.strictEqual(isUpdateVisible(), false);
    await finishFirstRunFlow(tree.root);
    assert.strictEqual(isUpdateVisible(), true);
    await unmount(tree);
  } finally {
    delete NativeModules.SonaryAppUpdater;
  }
});
