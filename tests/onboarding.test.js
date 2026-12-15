// tests/onboarding.test.js
const test = require('node:test');
const assert = require('node:assert');
const React = require('react');
const renderer = require('react-test-renderer');
const App = require('../App').default;
const { OnboardingFlow } = require('../components/OnboardingFlow');
const { OnboardingSetup } = require('../components/OnboardingSetup');
const {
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
  ONBOARDING_STATE_KEY,
  prepareOnboarding,
  resolveOnboardingState,
} = require('../services/onboarding');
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
      onFinish: (r) => calls.push(r),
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
  // Fechou o app no meio: a conta e a fonte já salvas não encerram o onboarding
  const midway = { [ONBOARDING_STATE_KEY]: 'pending', auth_cached_user_v1: '{}' };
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

test('App: aparece na instalação nova, reaparece se interrompido e some depois de concluído', async () => {
  let tree = await mount(React.createElement(App));
  assert.ok(has(tree.root, 'onboarding-flow'));
  assert.strictEqual(await getAppSetting(ONBOARDING_STATE_KEY), 'pending');
  await unmount(tree);

  tree = await mount(React.createElement(App));
  assert.ok(has(tree.root, 'onboarding-flow'), 'interrompido: aparece de novo');
  await press(tree.root, 'onboarding-skip');
  assert.strictEqual(step(tree.root), 'Etapa 5 de 5', 'Pular leva à preparação, não para fora');
  const exit = has(tree.root, 'onboarding-start') ? 'onboarding-start' : 'onboarding-not-now';
  await press(tree.root, exit);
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

test('App: menu reabre o onboarding sem mudar o estado e Voltar na primeira tela fecha', async () => {
  await setAppSetting(ONBOARDING_STATE_KEY, 'done');
  const tree = await mount(React.createElement(App));
  const byLabel = (label) =>
    tree.root.find((n) => n.type === 'TouchableOpacity' && n.props.accessibilityLabel === label);
  const menu = tree.root.find((n) => typeof n.props.onOpenMenu === 'function');
  await actAsync(async () => menu.props.onOpenMenu());
  await actAsync(async () => byLabel('Conhecer o Sonary').props.onPress());
  assert.ok(has(tree.root, 'onboarding-flow'));
  await actAsync(async () => assert.strictEqual(dispatchBackPress(), true));
  assert.ok(!has(tree.root, 'onboarding-flow'));
  assert.strictEqual(await getAppSetting(ONBOARDING_STATE_KEY), 'done');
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
    await press(tree.root, 'onboarding-skip');
    const exit = has(tree.root, 'onboarding-start') ? 'onboarding-start' : 'onboarding-not-now';
    await press(tree.root, exit);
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

test('carrossel: Continuar, deslizar e Voltar; na primeira execução o Voltar da tela 1 sai do app', async () => {
  const { props } = setupProps();
  const tree = await mount(
    React.createElement(OnboardingFlow, { ...props, mode: 'first_run', onClose: () => assert.fail() })
  );
  const { root } = tree;
  assert.strictEqual(step(root), 'Etapa 1 de 5');
  assert.strictEqual(dispatchBackPress(), false);
  await press(root, 'onboarding-continue');
  assert.strictEqual(step(root), 'Etapa 2 de 5');
  await actAsync(async () =>
    hosts(root, 'onboarding-pager')[0].props.onMomentumScrollEnd({
      nativeEvent: { contentOffset: { x: 375 * 3 } },
    })
  );
  assert.strictEqual(step(root), 'Etapa 4 de 5');
  await actAsync(async () => dispatchBackPress());
  assert.strictEqual(step(root), 'Etapa 3 de 5');
  const visible = (id) => hosts(root, `onboarding-slide-${id}`)[0].props.importantForAccessibility;
  assert.strictEqual(visible('offline'), 'auto');
  assert.strictEqual(visible('search'), 'no-hide-descendants');
  await unmount(tree);
});

test('fonte: cada situação mostra só o passo necessário', async () => {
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
    if (view !== 'ready') {
      await press(tree.root, 'onboarding-not-now');
      assert.deepStrictEqual(calls.at(-1), { imported: false });
    }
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
  await press(tree.root, 'onboarding-start');
  assert.deepStrictEqual(calls, ['import', { imported: true }]);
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
    await press(tree.root, 'onboarding-skip');
    const exit = has(tree.root, 'onboarding-start') ? 'onboarding-start' : 'onboarding-not-now';
    await press(tree.root, exit);
    assert.strictEqual(isUpdateVisible(), true);
    await unmount(tree);
  } finally {
    delete NativeModules.SonaryAppUpdater;
  }
});
