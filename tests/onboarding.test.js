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
const {
  dismissExternalImportJob,
  resolveExternalImportAlternative,
  startExternalImportJob,
} = require('../services/externalImportQueue');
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
  if (has(root, 'onboarding-step-source-gate')) {
    await press(root, 'onboarding-skip-source-gate');
    await press(root, 'onboarding-skip-local-media');
    return;
  }
  await press(root, 'onboarding-taste-skip');
  const step2Exit = has(root, 'onboarding-setup-continue')
    ? 'onboarding-setup-continue'
    : 'onboarding-not-now';
  await press(root, step2Exit);
  const step3Exit = has(root, 'onboarding-local-continue')
    ? 'onboarding-local-continue'
    : 'onboarding-skip-local-media';
  await press(root, step3Exit);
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

test('App: com fonte padrão no build, aparece em 4 etapas (sem Fechar no topo), reaparece se interrompido e some depois de concluído', async () => {
  setDefaultProviderManifestUrlForTest('https://raw.githubusercontent.com/o/r/main/manifest.json');
  let tree = await mount(React.createElement(App));
  assert.ok(has(tree.root, 'onboarding-flow'));
  assert.strictEqual(step(tree.root), 'Etapa 1 de 4');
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

test('OnboardingFlow (build sem fonte padrão): inicia em 1/5 com swipe bloqueado e só desbloqueia 2/5→5/5 após conectar fonte', async () => {
  const { props, calls } = flowProps({ sourceStatus: 'not_installed' });
  const tree = await mount(React.createElement(OnboardingFlow, props));
  const { root } = tree;

  assert.strictEqual(step(root), 'Etapa 1 de 5');
  assert.ok(has(root, 'onboarding-step-source-gate'));
  assert.strictEqual(hosts(root, 'onboarding-pager')[0].props.scrollEnabled, false);

  await press(root, 'onboarding-source-gate-open');
  assert.deepStrictEqual(calls, ['source']);

  // Usuário conecta a fonte no modal e o status passa para active
  await actAsync(async () => {
    tree.update(React.createElement(OnboardingFlow, { ...props, sourceStatus: 'active' }));
  });
  assert.ok(has(root, 'onboarding-source-gate-continue'));
  assert.strictEqual(hosts(root, 'onboarding-pager')[0].props.scrollEnabled, true);

  await press(root, 'onboarding-source-gate-continue');
  assert.strictEqual(step(root), 'Etapa 2 de 5');
  assert.ok(has(root, 'onboarding-artist-search'), 'com fonte conectada, busca de artistas está liberada');

  await press(root, 'onboarding-taste-skip');
  assert.strictEqual(step(root), 'Etapa 3 de 5');

  await press(root, 'onboarding-not-now');
  assert.strictEqual(step(root), 'Etapa 4 de 5');
  assert.ok(has(root, 'onboarding-step-local-media'));

  await press(root, 'onboarding-local-continue');
  assert.strictEqual(step(root), 'Etapa 5 de 5');

  await unmount(tree);
});

test('OnboardingFlow (build sem fonte padrão): ramo offline ativa músicas do celular, permite play local e Voltar retorna à Etapa 1', async () => {
  const localTrack = {
    id: 'local_101',
    title: 'Demo Acústica',
    artist: 'Minha Banda',
    duration: 215,
    formattedDuration: '3:35',
    thumbnailUrl: '',
  };
  const { props, calls } = flowProps({
    sourceStatus: 'not_installed',
    onEnableLocalMedia: async () => ({
      granted: true,
      validCount: 1,
      tracks: [localTrack],
    }),
  });

  const tree = await mount(React.createElement(OnboardingFlow, props));
  const { root } = tree;

  assert.strictEqual(step(root), 'Etapa 1 de 5');
  await press(root, 'onboarding-skip-source-gate');
  assert.strictEqual(step(root), 'Etapa 2 de 2');
  assert.ok(has(root, 'onboarding-step-local-media'));

  // Voltar retorna para a tela de conectar fonte (1 de 5)
  await actAsync(async () => assert.strictEqual(dispatchBackPress(), true));
  assert.strictEqual(step(root), 'Etapa 1 de 5');

  // Entra novamente no ramo offline e escaneia músicas locais
  await press(root, 'onboarding-skip-source-gate');
  await press(root, 'onboarding-enable-local-media');
  assert.ok(has(root, 'onboarding-local-track-0'));

  await press(root, 'onboarding-local-track-0');
  const finishCall = calls.find((c) => c && c.finish);
  assert.ok(finishCall);
  assert.strictEqual(finishCall.finish.localMediaActivated, true);
  assert.strictEqual(finishCall.finish.starterPlayback.track.id, 'local_101');
  await unmount(tree);
});

test('OnboardingFlow (build sem fonte padrão): permissão local negada oferece aviso e atalho para conectar fonte', async () => {
  const { props, calls } = flowProps({
    sourceStatus: 'not_installed',
    onEnableLocalMedia: async () => ({
      granted: false,
      validCount: 0,
      tracks: [],
    }),
  });
  const tree = await mount(React.createElement(OnboardingFlow, props));
  const { root } = tree;

  await press(root, 'onboarding-skip-source-gate');
  await press(root, 'onboarding-enable-local-media');
  assert.ok(has(root, 'onboarding-local-notice'));
  assert.ok(has(root, 'onboarding-back-to-source'));

  await press(root, 'onboarding-back-to-source');
  assert.strictEqual(step(root), 'Etapa 1 de 5');

  await press(root, 'onboarding-skip-source-gate');
  await press(root, 'onboarding-skip-local-media');
  const finishCall = calls.find((c) => c && c.finish);
  assert.strictEqual(finishCall.finish.localMediaActivated, false);
  await unmount(tree);
});

test('OnboardingFlow (modo replay sem fonte ativa): começa em Conectar fonte (nunca mostra Seu som sem fonte) e permite ir às músicas locais', async () => {
  const { props, calls } = flowProps({ mode: 'replay', sourceStatus: 'not_installed' });
  const tree = await mount(React.createElement(OnboardingFlow, props));
  const { root } = tree;

  assert.strictEqual(step(root), 'Etapa 1 de 5');
  assert.ok(has(root, 'onboarding-step-source-gate'));
  assert.ok(has(root, 'onboarding-close'), 'modo replay mantém botão Fechar no topo');

  await press(root, 'onboarding-source-gate-open');
  assert.deepStrictEqual(calls, ['source']);

  await press(root, 'onboarding-skip-source-gate');
  assert.strictEqual(step(root), 'Etapa 2 de 2');
  assert.ok(has(root, 'onboarding-step-local-media'));
  await unmount(tree);
});

test('OnboardingFlow (build com fonte padrão, mas offline no 1º acesso): entra no fluxo sem fonte para oferecer músicas locais', async () => {
  setDefaultProviderManifestUrlForTest('https://raw.githubusercontent.com/o/r/main/manifest.json');
  const { props } = flowProps({ sourceStatus: 'not_installed', isOffline: true });
  const tree = await mount(React.createElement(OnboardingFlow, props));
  assert.strictEqual(step(tree.root), 'Etapa 1 de 5');
  assert.ok(has(tree.root, 'onboarding-step-source-gate'));
  await press(tree.root, 'onboarding-skip-source-gate');
  assert.ok(has(tree.root, 'onboarding-step-local-media'));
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

test('OnboardingFlow: navegação entre 4 etapas (com fonte ativa), Voltar e persistência de gêneros/artistas na Etapa 1', async () => {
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
    const { props } = flowProps({
      onEnableLocalMedia: async () => ({
        granted: true,
        validCount: 2,
        tracks: [
          {
            id: 'local_1',
            title: 'Local Hit',
            artist: 'Local Artist',
            duration: 180,
            formattedDuration: '3:00',
            thumbnailUrl: '',
          },
        ],
      }),
    });
    const tree = await mount(React.createElement(OnboardingFlow, props));
    const { root } = tree;

    assert.strictEqual(step(root), 'Etapa 1 de 4');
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
    // Com resultados e artista selecionado abertos juntos, corpo usa scroll único e mantém estilos em wrap sem ScrollView isolado espremido
    const bodyScroll = hosts(root, 'onboarding-taste-scroll')[0];
    assert.ok(bodyScroll && bodyScroll.type === 'ScrollView');
    const genresWrap = hosts(root, 'onboarding-genres-list')[0];
    assert.strictEqual(genresWrap.type, 'View');
    assert.strictEqual(genresWrap.props.style.flexWrap, 'wrap');
    assert.ok(has(root, 'onboarding-genre-Rock'));

    // Avança para Etapa 2 e verifica persistência do gosto
    await press(root, 'onboarding-taste-continue');
    assert.strictEqual(step(root), 'Etapa 2 de 4');
    const saved = await loadOnboardingTaste();
    assert.deepStrictEqual(saved.genres, ['MPB']);
    assert.strictEqual(saved.artists[0].name, 'Djavan');
    assert.strictEqual(saved.artists[0].channelId, 'UC_djavan');

    // Avança para Etapa 3 (Músicas do celular) e testa varredura inline (prévia sem play, não pula Etapa 4)
    await press(root, 'onboarding-not-now');
    assert.strictEqual(step(root), 'Etapa 3 de 4');
    assert.ok(has(root, 'onboarding-enable-local-media'));
    await press(root, 'onboarding-enable-local-media');
    const localPreviewRow = hosts(root, 'onboarding-local-track-0')[0];
    assert.ok(localPreviewRow);
    assert.strictEqual(localPreviewRow.type, 'View');
    assert.strictEqual(localPreviewRow.props.onPress, undefined);
    assert.ok(has(root, 'onboarding-local-continue'));

    // Avança para Etapa 4 (Primeiro play) e volta via BackHandler
    await press(root, 'onboarding-local-continue');
    assert.strictEqual(step(root), 'Etapa 4 de 4');
    await actAsync(async () => assert.strictEqual(dispatchBackPress(), true));
    assert.strictEqual(step(root), 'Etapa 3 de 4');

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

test('Etapa 3 (Primeiro play): pré-carrega em segundo plano, reaproveita cache e não trava se 1 semente atrasar', async () => {
  const prevProvider = getMediaProvider();
  let artistCalls = 0;
  let searchCalls = 0;
  registerMediaProvider({
    ...prevProvider,
    async getArtistRadio(artistName) {
      artistCalls += 1;
      return {
        seedId: 'fast_seed',
        title: `Rádio de ${artistName}`,
        tracks: Array.from({ length: 5 }, (_, i) => ({
          id: `fast_${i}`,
          title: `Fast Track ${i}`,
          artist: `Fast Artist ${i}`,
          duration: 200,
          formattedDuration: '3:20',
          thumbnailUrl: `https://cdn.example.com/f_${i}.jpg`,
        })),
      };
    },
    async searchTracks() {
      searchCalls += 1;
      // Simula 2ª semente travada (nunca resolve dentro do seedTimeoutMs)
      return new Promise(() => {});
    },
  });

  try {
    const taste = {
      genres: ['Rock'],
      artists: [{ key: 'linkin park', name: 'Linkin Park', channelId: 'UC_lp' }],
      updatedAt: Date.now(),
    };
    // Monta ainda inativa (usuário na etapa anterior), mas com prefetch=true e timeout curto
    const tree = await mount(
      React.createElement(OnboardingFirstPlayStep, {
        active: false,
        prefetch: true,
        tasteChanged: true,
        seedTimeoutMs: 60,
        sourceStatus: 'active',
        isOffline: false,
        taste,
        hasImportedPlaylists: false,
        onPlayTrack: () => {},
        onFinishSilent: () => {},
      })
    );
    await actAsync(async () => new Promise((r) => setTimeout(r, 120)));

    assert.strictEqual(artistCalls, 1);
    assert.strictEqual(searchCalls, 1);
    assert.ok(has(tree.root, 'onboarding-starter-tracks'), 'deve concluir usando a semente rápida mesmo com a 2ª travada');
    await unmount(tree);

    // Nova montagem sem tasteChanged reaproveita o cache do SQLite sem chamar rede novamente
    const cachedTree = await mount(
      React.createElement(OnboardingFirstPlayStep, {
        active: true,
        tasteChanged: false,
        seedTimeoutMs: 60,
        sourceStatus: 'active',
        isOffline: false,
        taste,
        hasImportedPlaylists: false,
        onPlayTrack: () => {},
        onFinishSilent: () => {},
      })
    );
    assert.strictEqual(artistCalls, 1, 'não deve refazer chamadas de rede quando o cache já corresponde');
    assert.strictEqual(searchCalls, 1);
    assert.ok(has(cachedTree.root, 'onboarding-starter-track-0'));
    await unmount(cachedTree);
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

test('App: progresso e pendências da importação chegam ao vivo ao onboarding', async () => {
  const track = (n) => ({
    id: `onb_${n}`,
    title: `Faixa ${n}`,
    artist: 'Banda',
    duration: 200,
    formattedDuration: '3:20',
    thumbnailUrl: '',
  });
  const gates = new Map();
  const tree = await mount(React.createElement(App));
  try {
    assert.ok(has(tree.root, 'onboarding-flow'));
    const importJob = () => tree.root.findByType(OnboardingFlow).props.importJob;

    let started;
    await actAsync(async () => {
      started = await startExternalImportJob(
        {
          sourceId: 'svc',
          sourceName: 'Serviço X',
          playlists: [
            {
              externalId: 'pl_onb',
              name: 'Playlist Onboarding',
              likedSongsMode: 'favorites',
              tracks: [1, 2, 3].map((n) => ({ title: `Faixa ${n}`, artist: 'Banda', durationSec: 200 })),
            },
          ],
        },
        {
          isOffline: false,
          hasMediaProvider: true,
          matchOptionsOverride: {
            concurrency: 1,
            requestDelayMs: 0,
            retryBackoffMs: 0,
            searchTracks: async (query) => {
              const n = Number(query.match(/Faixa (\d)/)[1]);
              await new Promise((r) => gates.set(n, r));
              return n === 3 ? [] : [track(n)];
            },
          },
        }
      );
    });
    // Maior que o throttle de snapshots do serviço (180 ms)
    const release = (n) =>
      actAsync(async () => {
        gates.get(n)();
        await new Promise((r) => setTimeout(r, 220));
      });
    await release(1);
    assert.strictEqual(importJob().playlists[0].resolvedIndices.length, 1);
    await release(2);
    assert.strictEqual(importJob().status, 'running');
    assert.strictEqual(importJob().playlists[0].resolvedIndices.length, 2, 'não pode congelar durante running');

    await release(3);
    await actAsync(async () => started.completion);
    assert.strictEqual(importJob().status, 'completed');
    const [pending] = importJob().notFoundItems;
    assert.ok(pending && !pending.resolvedTrackId);
    await actAsync(async () => resolveExternalImportAlternative(pending.key, track(3)));
    assert.strictEqual(importJob().notFoundItems[0].resolvedTrackId, 'onb_3');
    assert.strictEqual(importJob().tracksImported, 3);
  } finally {
    for (const release of gates.values()) release();
    await actAsync(async () => dismissExternalImportJob());
    await unmount(tree);
  }
});
