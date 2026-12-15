// tests/extension_app_update_sync.test.js
// A fonte instalada é atualizada junto com o app, na primeira abertura após cada atualização.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const React = require('react');
const renderer = require('react-test-renderer');
const FileSystem = require('expo-file-system');
const App = require('../App').default;
const netInfoMock = require('./mocks/netInfoMock');
const { isCurrentlyOffline, startNetworkMonitor } = require('../services/networkStatus');
const { initDatabase, getAppSetting, setAppSetting } = require('../services/database');
const {
  DEFAULT_PROVIDER_SEEDED_KEY,
  ensureDefaultExtensionInstalledIfNeeded,
  EXTENSION_SYNCED_APP_VERSION_KEY: SYNC_KEY,
  getExtensionManagerSnapshot,
  hydrateInstalledExtension,
  inspectExtensionFromUrl,
  installReviewedExtension,
  setDefaultProviderManifestUrlForTest,
  setExtensionEnabled,
  syncExtensionAfterAppUpdate,
  uninstallExtension,
} = require('../services/mediaExtensionManager');
const { actAsync, getAllText, resetAllMocks } = require('./helpers/testUtils');
const { getTestExtensionFixture } = require('./helpers/extensionFixture');

const originalFetch = global.fetch;
const { manifest: base, bundle, manifestUrl, bundleUrl } = getTestExtensionFixture();

// Servidor com uma versão da fonte; `calls` registra o que foi baixado
function publish(version, { manifest = {}, code = `${bundle}\n// ${version}`, onBundle } = {}) {
  const calls = [];
  const sha256 = crypto.createHash('sha256').update(code, 'utf8').digest('hex');
  global.fetch = async (url) => {
    calls.push(String(url));
    if (String(url) === manifestUrl) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ ...base, version, sha256, ...manifest }) };
    }
    if (String(url) === bundleUrl) {
      await onBundle?.();
      return { ok: true, status: 200, text: async () => code };
    }
    return { ok: false, status: 404, text: async () => '' };
  };
  return calls;
}
const installed = () => getExtensionManagerSnapshot().installed;

test.beforeEach(async () => {
  resetAllMocks();
  await initDatabase();
  publish('1.0.37');
  await installReviewedExtension(await inspectExtensionFromUrl(manifestUrl));
});
test.afterEach(() => {
  global.fetch = originalFetch;
});

test('app atualizado: baixa a versão nova da fonte uma vez e não consulta de novo na mesma versão do app', async () => {
  const calls = publish('1.0.38');
  const results = await Promise.all([
    syncExtensionAfterAppUpdate('1.0.36+38'),
    syncExtensionAfterAppUpdate('1.0.36+38'),
  ]);
  assert.deepStrictEqual(results, ['updated', 'updated']);
  assert.deepStrictEqual(calls, [manifestUrl, bundleUrl]);
  assert.strictEqual(installed().manifest.version, '1.0.38');
  assert.strictEqual((await hydrateInstalledExtension()).bundleCode, `${bundle}\n// 1.0.38`);

  const later = publish('1.0.39');
  assert.strictEqual(await syncExtensionAfterAppUpdate('1.0.36+38'), 'unchanged');
  assert.deepStrictEqual(later, []);
  assert.strictEqual(await syncExtensionAfterAppUpdate('1.0.37+39'), 'updated');
  assert.strictEqual(installed().manifest.version, '1.0.39');
});

test('fonte já atual: só consulta o manifesto e não reinstala', async () => {
  const calls = publish('1.0.37');
  assert.strictEqual(await syncExtensionAfterAppUpdate('1.0.36+38'), 'unchanged');
  assert.deepStrictEqual(calls, [manifestUrl]);
  assert.strictEqual(await getAppSetting(SYNC_KEY), '1.0.36+38');
});

test('falha de rede, bundle adulterado ou offline: mantém a fonte atual e tenta na próxima abertura', async () => {
  const before = getExtensionManagerSnapshot();
  global.fetch = async () => ({ ok: false, status: 503, text: async () => '' });
  assert.strictEqual(await syncExtensionAfterAppUpdate('1.0.36+38'), 'unchanged');
  publish('1.0.38', { manifest: { sha256: 'f'.repeat(64) } });
  assert.strictEqual(await syncExtensionAfterAppUpdate('1.0.36+38'), 'unchanged');
  // Emitido antes do monitor: o estado inicial offline vale na hora, sem o debounce das transições
  netInfoMock.__emitNetInfoState({ isConnected: false, isInternetReachable: false, type: 'none' });
  startNetworkMonitor();
  await new Promise((r) => setTimeout(r, 15));
  assert.strictEqual(isCurrentlyOffline(), true);
  const calls = publish('1.0.38');
  assert.strictEqual(await syncExtensionAfterAppUpdate('1.0.36+38'), 'unchanged');
  assert.deepStrictEqual(calls, []);
  assert.deepStrictEqual(getExtensionManagerSnapshot(), before);
  assert.notStrictEqual(await getAppSetting(SYNC_KEY), '1.0.36+38');

  netInfoMock.__emitNetInfoState({ isConnected: true, isInternetReachable: true, type: 'wifi' });
  assert.strictEqual(await syncExtensionAfterAppUpdate('1.0.36+38'), 'updated');
});

test('domínios novos: fonte de terceiros exige revisão; a fonte padrão do build atualiza direto', async () => {
  for (const extra of [
    { allowedHosts: [...base.allowedHosts, 'novo.example.com'] },
    { importAuthHosts: ['login.example.com'] },
  ]) {
    publish('1.0.38', { manifest: extra });
    assert.strictEqual(await syncExtensionAfterAppUpdate(`a-${JSON.stringify(extra)}`), 'needs_review');
    assert.strictEqual(installed().manifest.version, '1.0.37');
  }
  setDefaultProviderManifestUrlForTest(manifestUrl);
  assert.strictEqual(await syncExtensionAfterAppUpdate('1.0.36+38'), 'updated');
  assert.deepStrictEqual(installed().manifest.importAuthHosts, ['login.example.com']);
});

test('não instala versão anterior nem outra fonte publicada no mesmo link', async () => {
  publish('1.0.36');
  assert.strictEqual(await syncExtensionAfterAppUpdate('v1'), 'unchanged');
  publish('2.0.0', { manifest: { id: 'outra-fonte' } });
  assert.strictEqual(await syncExtensionAfterAppUpdate('v2'), 'unchanged');
  assert.strictEqual(installed().manifest.version, '1.0.37');
});

test('fonte pausada continua pausada e é atualizada depois de reativada; sem fonte, nada é baixado', async () => {
  await setExtensionEnabled(false);
  const calls = publish('1.0.38');
  assert.strictEqual(await syncExtensionAfterAppUpdate('1.0.36+38'), 'unchanged');
  assert.strictEqual(getExtensionManagerSnapshot().status, 'disabled');
  assert.deepStrictEqual(calls, []);
  await setExtensionEnabled(true);
  assert.strictEqual(await syncExtensionAfterAppUpdate('1.0.36+38'), 'updated');

  await uninstallExtension();
  const none = publish('1.0.39');
  assert.strictEqual(await syncExtensionAfterAppUpdate('1.0.37+39'), 'unchanged');
  assert.deepStrictEqual(none, []);
});

test('remover ou pausar a fonte durante o download não é desfeito pela atualização', async () => {
  publish('1.0.38', { onBundle: () => setExtensionEnabled(false) });
  assert.strictEqual(await syncExtensionAfterAppUpdate('1.0.36+38'), 'unchanged');
  assert.strictEqual(getExtensionManagerSnapshot().status, 'disabled');
  await setExtensionEnabled(true);
  publish('1.0.38', { onBundle: uninstallExtension });
  assert.strictEqual(await syncExtensionAfterAppUpdate('1.0.36+38'), 'unchanged');
  assert.strictEqual(getExtensionManagerSnapshot().status, 'not_installed');
  assert.strictEqual((await FileSystem.getInfoAsync(`${FileSystem.documentDirectory}extensions/active/bundle.js`)).exists, false);
});

test('boot do App: atualiza a fonte sozinho; com domínios novos, avisa e mantém a atual', async () => {
  publish('1.0.38');
  let tree;
  await actAsync(async () => {
    tree = renderer.create(React.createElement(App));
  });
  await actAsync(async () => new Promise((r) => setTimeout(r, 50)));
  assert.strictEqual(installed().manifest.version, '1.0.38');
  assert.ok(await getAppSetting(SYNC_KEY));
  await actAsync(async () => tree.unmount());

  await setAppSetting(SYNC_KEY, 'app-antigo');
  publish('1.0.39', { manifest: { allowedHosts: [...base.allowedHosts, 'novo.example.com'] } });
  await actAsync(async () => {
    tree = renderer.create(React.createElement(App));
  });
  await actAsync(async () => new Promise((r) => setTimeout(r, 50)));
  assert.strictEqual(installed().manifest.version, '1.0.38');
  assert.match(getAllText(tree.root), /precisa da sua revisão em Fonte de músicas/);
  await actAsync(async () => tree.unmount());
});

// Fonte padrão do build num repositório e fonte escolhida pelo usuário (a de `manifestUrl`) em outro
const DEFAULT_URL = 'https://raw.githubusercontent.com/oficial/fonte-padrao/main/dist/manifest.json';
const DEFAULT_BUNDLE_URL = DEFAULT_URL.replace('manifest.json', 'bundle.js');
function publishDefaultAnd(userVersion, { onDefaultBundle } = {}) {
  const calls = publish(userVersion);
  const userFetch = global.fetch;
  const code = `${bundle}\n// padrao`;
  const sha256 = crypto.createHash('sha256').update(code, 'utf8').digest('hex');
  global.fetch = async (url) => {
    if (String(url) === DEFAULT_URL) {
      calls.push(String(url));
      return { ok: true, status: 200, text: async () => JSON.stringify({ ...base, id: 'fonte-padrao', version: '9.0.0', sha256 }) };
    }
    if (String(url) === DEFAULT_BUNDLE_URL) {
      calls.push(String(url));
      await onDefaultBundle?.();
      return { ok: true, status: 200, text: async () => code };
    }
    return userFetch(url);
  };
  return calls;
}

test('fonte do usuário: atualizar o app só consulta o link dela, nunca instala a fonte padrão', async () => {
  setDefaultProviderManifestUrlForTest(DEFAULT_URL);
  // Mesmo sem o registro de que a fonte padrão já foi oferecida
  await setAppSetting(DEFAULT_PROVIDER_SEEDED_KEY, '');
  for (const [appVersion, userVersion, pause] of [
    ['v1', '1.0.38', false],
    ['v2', '1.0.38', false], // sem versão nova da fonte do usuário
    ['v3', '1.0.39', true], // fonte do usuário pausada
  ]) {
    if (pause) await setExtensionEnabled(false);
    const calls = publishDefaultAnd(userVersion);
    await setAppSetting(SYNC_KEY, appVersion);
    let tree;
    await actAsync(async () => {
      tree = renderer.create(React.createElement(App));
    });
    await actAsync(async () => new Promise((r) => setTimeout(r, 50)));
    await actAsync(async () => tree.unmount());
    assert.strictEqual(installed().manifestUrl, manifestUrl, appVersion);
    assert.strictEqual(installed().manifest.id, base.id, appVersion);
    assert.strictEqual(installed().manifest.version, '1.0.38', appVersion);
    assert.ok(!calls.some((u) => u.includes('fonte-padrao')), appVersion);
  }
});

test('fonte do usuário fora do ar: não recorre à fonte padrão', async () => {
  setDefaultProviderManifestUrlForTest(DEFAULT_URL);
  const calls = publishDefaultAnd('1.0.38');
  const withDefault = global.fetch;
  global.fetch = async (url) =>
    String(url) === manifestUrl ? { ok: false, status: 404, text: async () => '' } : withDefault(url);
  assert.strictEqual(await syncExtensionAfterAppUpdate('v1'), 'unchanged');
  assert.strictEqual(await ensureDefaultExtensionInstalledIfNeeded(), false);
  assert.strictEqual(installed().manifest.version, '1.0.37');
  assert.deepStrictEqual(calls, []);
});

test('primeiro uso: fonte instalada ou removida pelo usuário durante o download da padrão prevalece', async () => {
  for (const userInstalls of [true, false]) {
    await uninstallExtension();
    await setAppSetting(DEFAULT_PROVIDER_SEEDED_KEY, '');
    setDefaultProviderManifestUrlForTest(DEFAULT_URL);
    publishDefaultAnd('1.0.38', {
      onDefaultBundle: async () => {
        if (userInstalls) await installReviewedExtension(await inspectExtensionFromUrl(manifestUrl));
        else await uninstallExtension();
      },
    });
    assert.strictEqual(await ensureDefaultExtensionInstalledIfNeeded(), false);
    assert.strictEqual(installed()?.manifestUrl, userInstalls ? manifestUrl : undefined);
    const reloaded = await hydrateInstalledExtension();
    assert.strictEqual(reloaded.status, userInstalls ? 'loading' : 'not_installed');
  }
});
