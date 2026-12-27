// tests/app_updater.test.js
const test = require('node:test');
const assert = require('node:assert');
const React = require('react');
const renderer = require('react-test-renderer');
const { AppState, Linking, NativeEventEmitter, NativeModules, Platform } = require('react-native');
const fs = require('fs');
const os = require('os');
const path = require('path');
const FileSystem = require('expo-file-system');
const {
  actAsync,
  findButtonByText,
  getAllText,
  resetAllMocks,
} = require('./helpers/testUtils');
const { initDatabase } = require('../services/database');
const {
  compareSemver,
  isNewerRelease,
  isTrustedGitHubUrl,
  checkForAppUpdate,
  getCachedAvailableUpdate,
  saveCachedAvailableUpdate,
  clearCachedAvailableUpdate,
  downloadUpdateApk,
  installUpdateApk,
  cleanupCachedUpdateApks,
  supportsBackgroundUpdateDownload,
  startBackgroundUpdateDownload,
  cancelBackgroundUpdateDownload,
  getUpdateDownloadState,
  subscribeUpdateDownload,
  releaseFromDownloadState,
  UPDATER_DOWNLOAD_EVENT,
  AUTO_DOWNLOAD_RETRY_COOLDOWN_MS,
  SILENT_INSTALL_GRACE_MS,
  canAutoDownloadOnCurrentNetwork,
  isEligibleForSilentInstall,
  notifyUpdaterPlaybackActive,
  scheduleSilentUpdateInstall,
} = require('../services/updater');
const { UpdateModal } = require('../components/UpdateModal');
const { SideDrawerMenu } = require('../components/SideDrawerMenu');
const { patchBuildGradleSigning } = require('../plugins/withReleaseSigning');
const {
  patchBuildGradleString,
  patchMainApplicationString,
  patchAndroidManifestString,
} = require('../plugins/withAppUpdater');
const { patchTrackPlayerMusicService } = require('../plugins/withTrackPlayerFGS');
const { computeNextVersion, parseReleaseArgs } = require('../scripts/release');

test.beforeEach(async () => {
  resetAllMocks();
  delete NativeModules.SonaryAppUpdater;
  NativeEventEmitter.__reset();
  Linking.__reset();
  AppState.currentState = 'active';
  await initDatabase();
});

test.afterEach(() => {
  delete NativeModules.SonaryAppUpdater;
  NativeEventEmitter.__reset();
  Linking.__reset();
  AppState.currentState = 'active';
});

test('Updater: compareSemver, isNewerRelease e isTrustedGitHubUrl', () => {
  assert.strictEqual(compareSemver('1.0.2', '1.0.1'), 1);
  assert.strictEqual(compareSemver('v1.1.0', '1.0.9'), 1);
  assert.strictEqual(compareSemver('1.0.1', '1.0.1'), 0);
  assert.strictEqual(compareSemver('1.0.0', '1.0.1'), -1);

  assert.strictEqual(
    isNewerRelease(
      { versionName: '1.0.1', versionCode: 3 },
      { versionName: '1.0.1', versionCode: 4 }
    ),
    true
  );
  assert.strictEqual(
    isNewerRelease(
      { versionName: '1.0.1', versionCode: 3 },
      { versionName: '1.0.2', versionCode: null }
    ),
    true
  );
  assert.strictEqual(
    isNewerRelease(
      { versionName: '1.0.2', versionCode: 4 },
      { versionName: '1.0.1', versionCode: 3 }
    ),
    false
  );

  assert.strictEqual(
    isTrustedGitHubUrl('https://github.com/appsonary/sonary_app/releases/download/v1.0.2/sonary.apk'),
    true
  );
  assert.strictEqual(
    isTrustedGitHubUrl('https://objects.githubusercontent.com/github-production-release-asset/foo.apk'),
    true
  );
  assert.strictEqual(
    isTrustedGitHubUrl('http://github.com/appsonary/sonary_app/releases/download/v1.0.2/sonary.apk'),
    false
  );
  assert.strictEqual(
    isTrustedGitHubUrl('https://evil.example.com/sonary.apk'),
    false
  );
});

test('Updater: checkForAppUpdate lê latest.json, aplica throttle de 15min e persiste release disponível no SQLite', async () => {
  NativeModules.SonaryAppUpdater = {
    getInstalledVersion: async () => ({ versionName: '1.0.1', versionCode: 3 }),
  };
  let calls = 0;
  let remoteVersion = { versionName: '1.2.0', versionCode: 5 };
  const fetchMock = async (url) => {
    calls += 1;
    assert.ok(url.endsWith('/releases/latest/download/latest.json'));
    return {
      ok: true,
      status: 200,
      json: async () => ({
        versionName: remoteVersion.versionName,
        versionCode: remoteVersion.versionCode,
        apkName: `sonary-pro-v${remoteVersion.versionName}.apk`,
        apkUrl: `https://github.com/appsonary/sonary_app/releases/download/v${remoteVersion.versionName}/sonary-pro-v${remoteVersion.versionName}.apk`,
        sha256: 'a'.repeat(64),
        sizeBytes: 42000000,
        releaseNotes: 'Auto-updater nativo adicionado.',
      }),
    };
  };

  const t0 = 1_700_000_000_000;
  const first = await checkForAppUpdate({ fetchImpl: fetchMock, nowMs: t0 });
  assert.strictEqual(first.status, 'update_available');
  assert.strictEqual(first.release.versionName, '1.2.0');
  assert.strictEqual(calls, 1);

  // Release descoberta deve ficar persistida no SQLite
  const cachedAfterAuto = await getCachedAvailableUpdate();
  assert.ok(cachedAfterAuto);
  assert.strictEqual(cachedAfterAuto.versionName, '1.2.0');

  // Segunda chamada dentro de 15min sem force deve respeitar throttle SEM apagar cache
  const throttled = await checkForAppUpdate({ fetchImpl: fetchMock, nowMs: t0 + 60_000 });
  assert.strictEqual(throttled.status, 'throttled');
  assert.strictEqual(calls, 1);
  const cachedDuringThrottle = await getCachedAvailableUpdate();
  assert.ok(cachedDuringThrottle);
  assert.strictEqual(cachedDuringThrottle.versionName, '1.2.0');

  // Após 15min sem force, novo cold start volta a consultar o servidor
  const afterWindow = await checkForAppUpdate({
    fetchImpl: fetchMock,
    nowMs: t0 + 15 * 60 * 1000,
  });
  assert.strictEqual(afterWindow.status, 'update_available');
  assert.strictEqual(calls, 2);

  // Checagem manual (force: true) com versão ainda mais nova sobrescreve o cache
  remoteVersion = { versionName: '1.3.0', versionCode: 6 };
  const forced = await checkForAppUpdate({
    force: true,
    fetchImpl: fetchMock,
    nowMs: t0 + 120_000,
  });
  assert.strictEqual(forced.status, 'update_available');
  assert.strictEqual((await getCachedAvailableUpdate())?.versionName, '1.3.0');

  // Quando a versão instalada alcança a versão em cache, o cache é limpo automaticamente
  NativeModules.SonaryAppUpdater.getInstalledVersion = async () => ({
    versionName: '1.3.0',
    versionCode: 6,
  });
  assert.strictEqual(await getCachedAvailableUpdate(), null);

  // Salvar manualmente e receber up_to_date limpa o cache
  NativeModules.SonaryAppUpdater.getInstalledVersion = async () => ({
    versionName: '1.0.1',
    versionCode: 3,
  });
  await saveCachedAvailableUpdate(forced.release);
  assert.strictEqual((await getCachedAvailableUpdate())?.versionName, '1.3.0');
  remoteVersion = { versionName: '1.0.1', versionCode: 3 };
  const upToDate = await checkForAppUpdate({ force: true, fetchImpl: fetchMock, nowMs: t0 + 180_000 });
  assert.strictEqual(upToDate.status, 'up_to_date');
  assert.strictEqual(await getCachedAvailableUpdate(), null);
  await clearCachedAvailableUpdate();
});

test('Updater: checkForAppUpdate faz fallback para API do GitHub quando latest.json não existe', async () => {
  NativeModules.SonaryAppUpdater = {
    getInstalledVersion: async () => ({ versionName: '1.0.1', versionCode: 3 }),
  };
  const fetchMock = async (url) => {
    if (url.endsWith('latest.json')) {
      return { ok: false, status: 404, json: async () => ({}) };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        tag_name: 'v1.3.0',
        body: 'Notas via API',
        html_url: 'https://github.com/appsonary/sonary_app/releases/tag/v1.3.0',
        assets: [
          {
            name: 'sonary-pro-v1.3.0-release.apk',
            size: 51200000,
            browser_download_url:
              'https://github.com/appsonary/sonary_app/releases/download/v1.3.0/sonary-pro-v1.3.0-release.apk',
          },
        ],
      }),
    };
  };

  const res = await checkForAppUpdate({ force: true, fetchImpl: fetchMock });
  assert.strictEqual(res.status, 'update_available');
  assert.strictEqual(res.release.versionName, '1.3.0');
  assert.strictEqual(res.release.releaseNotes, 'Notas via API');
});

test('Updater: downloadUpdateApk valida URL, SHA-256 e delega instalação ao módulo nativo', async () => {
  let installedUri = null;
  let canInstall = false;

  NativeModules.SonaryAppUpdater = {
    verifySha256: async (_uri, expected) => expected === 'b'.repeat(64),
    canRequestPackageInstalls: async () => canInstall,
    installApk: async (uri) => {
      installedUri = uri;
    },
  };

  await assert.rejects(
    () =>
      downloadUpdateApk({
        versionName: '2.0.0',
        versionCode: 9,
        apkName: 'evil.apk',
        apkUrl: 'https://evil.example.com/evil.apk',
        sha256: null,
        sizeBytes: null,
        releaseNotes: '',
        releaseUrl: 'https://github.com/appsonary/sonary_app/releases',
      }),
    /não é confiável/
  );

  // Hash inválido deve apagar arquivo e falhar
  await assert.rejects(
    () =>
      downloadUpdateApk({
        versionName: '2.0.0',
        versionCode: 9,
        apkName: 'sonary-pro-v2.0.0.apk',
        apkUrl: 'https://github.com/appsonary/sonary_app/releases/download/v2.0.0/sonary-pro-v2.0.0.apk',
        sha256: 'c'.repeat(64),
        sizeBytes: 3145728,
        releaseNotes: '',
        releaseUrl: 'https://github.com/appsonary/sonary_app/releases',
      }),
    /SHA-256/
  );

  // Hash válido baixa e persiste
  const dl = await downloadUpdateApk({
    versionName: '2.0.0',
    versionCode: 9,
    apkName: 'sonary-pro-v2.0.0.apk',
    apkUrl: 'https://github.com/appsonary/sonary_app/releases/download/v2.0.0/sonary-pro-v2.0.0.apk',
    sha256: 'b'.repeat(64),
    sizeBytes: 3145728,
    releaseNotes: '',
    releaseUrl: 'https://github.com/appsonary/sonary_app/releases',
  });
  assert.strictEqual(dl.sha256Verified, true);
  assert.ok(FileSystem.files.has(dl.localUri));

  // Sem permissão de fontes desconhecidas retorna permission_required
  assert.strictEqual(await installUpdateApk(dl.localUri), 'permission_required');
  assert.strictEqual(installedUri, null);

  // Com permissão concedida abre instalador nativo
  canInstall = true;
  assert.strictEqual(await installUpdateApk(dl.localUri), 'installed');
  assert.strictEqual(installedUri, dl.localUri);

  await cleanupCachedUpdateApks();
  assert.strictEqual(FileSystem.files.has(dl.localUri), false);
});

test('Updater UI: UpdateModal exibe notas, fluxo de atualização e não exibe botão de pular versão', async () => {
  let closed = false;
  let installCalled = false;

  NativeModules.SonaryAppUpdater = {
    verifySha256: async () => true,
    canRequestPackageInstalls: async () => true,
    installApk: async () => {
      installCalled = true;
    },
  };

  let tree;
  await actAsync(async () => {
    tree = renderer.create(
      React.createElement(UpdateModal, {
        visible: true,
        installedVersion: { versionName: '1.0.1', versionCode: 3 },
        release: {
          versionName: '1.2.0',
          versionCode: 5,
          apkName: 'sonary-pro-v1.2.0.apk',
          apkUrl: 'https://github.com/appsonary/sonary_app/releases/download/v1.2.0/sonary-pro-v1.2.0.apk',
          sha256: 'a'.repeat(64),
          sizeBytes: 40 * 1024 * 1024,
          releaseNotes: 'Melhorias de estabilidade.',
          releaseUrl: 'https://github.com/appsonary/sonary_app/releases/tag/v1.2.0',
        },
        onClose: () => {
          closed = true;
        },
      })
    );
  });

  const modalText = getAllText(tree.root);
  assert.ok(modalText.includes('Atualização disponível'));
  assert.ok(modalText.includes('v1.0.1 →'));
  assert.ok(modalText.includes('v1.2.0'));
  assert.ok(modalText.includes('NOVIDADES DA VERSÃO'));
  assert.ok(!/github/i.test(modalText), 'UpdateModal must not mention GitHub');
  assert.ok(modalText.includes('Melhorias de estabilidade.'));
  assert.ok(modalText.includes('Atualizar agora (40.0 MB)'));
  assert.ok(modalText.includes('Lembrar mais tarde'));
  assert.ok(!modalText.includes('Pular esta versão'));

  const skipBtns = tree.root.findAll(
    (n) => n.type === 'TouchableOpacity' && n.props.accessibilityLabel === 'Ignorar esta versão'
  );
  assert.strictEqual(skipBtns.length, 0);

  const laterBtn = tree.root.find(
    (n) => n.type === 'TouchableOpacity' && n.props.accessibilityLabel === 'Atualizar depois'
  );
  assert.ok(laterBtn);
  await actAsync(async () => {
    laterBtn.props.onPress();
  });
  assert.strictEqual(closed, true);

  const updateBtn = tree.root.find(
    (n) => n.type === 'TouchableOpacity' && n.props.accessibilityLabel === 'Atualizar agora'
  );
  assert.ok(updateBtn);
  await actAsync(async () => {
    await updateBtn.props.onPress();
  });
  assert.strictEqual(installCalled, true);
});

test('Updater UI: UpdateModal parseia lista de novidades e omite opcionais quando ausentes', async () => {
  let tree;
  await actAsync(async () => {
    tree = renderer.create(
      React.createElement(UpdateModal, {
        visible: true,
        installedVersion: null,
        release: {
          versionName: '1.3.0',
          versionCode: 6,
          apkName: 'sonary-pro-v1.3.0.apk',
          apkUrl: 'https://github.com/appsonary/sonary_app/releases/download/v1.3.0/sonary-pro-v1.3.0.apk',
          sha256: null,
          sizeBytes: null,
          releaseNotes: '- Áudio: Correções de estabilidade\n* Desempenho: Mais rápido\n• Interface: Ajustes',
          releaseUrl: '',
        },
        onClose: () => {},
      })
    );
  });

  const modalText = getAllText(tree.root);
  assert.ok(modalText.includes('v1.3.0'));
  assert.ok(!modalText.includes('→'));
  assert.ok(!modalText.includes('Ver no GitHub'));
  assert.ok(!modalText.includes('Pular esta versão'));
  assert.ok(modalText.includes('Áudio: Correções de estabilidade'));
  assert.ok(modalText.includes('Desempenho: Mais rápido'));
  assert.ok(modalText.includes('Interface: Ajustes'));
  assert.ok(modalText.includes('Atualizar agora'));
  assert.ok(
    tree.root.find((n) => n.type === 'LucideIcon' && n.props.name === 'AudioLines')
  );
  assert.ok(
    tree.root.find((n) => n.type === 'LucideIcon' && n.props.name === 'Zap')
  );
});

test('Updater UI: UpdateModal exibe estado atualizado e verificando quando release é null', async () => {
  let checkNowCalls = 0;
  let tree;

  await actAsync(async () => {
    tree = renderer.create(
      React.createElement(UpdateModal, {
        visible: true,
        installedVersion: { versionName: '1.0.4', versionCode: 6 },
        release: null,
        isChecking: true,
        onClose: () => {},
      })
    );
  });
  assert.ok(getAllText(tree.root).includes('Verificando atualizações...'));

  await actAsync(async () => {
    tree.update(
      React.createElement(UpdateModal, {
        visible: true,
        installedVersion: { versionName: '1.0.4', versionCode: 6 },
        release: null,
        isChecking: false,
        onCheckNow: () => {
          checkNowCalls += 1;
        },
        onClose: () => {},
      })
    );
  });

  const upToDateText = getAllText(tree.root);
  assert.ok(upToDateText.includes('App atualizado'));
  assert.ok(upToDateText.includes('v1.0.4'));
  assert.ok(upToDateText.includes('Você já está na versão mais recente'));

  const recheckBtn = tree.root.find(
    (n) =>
      n.type === 'TouchableOpacity' &&
      n.props.accessibilityLabel === 'Verificar atualizações novamente'
  );
  assert.ok(recheckBtn);
  await actAsync(async () => {
    recheckBtn.props.onPress();
  });
  assert.strictEqual(checkNowCalls, 1);
});

test('Updater App: aba Apoiar não exibe botão de atualizações e menu lateral abre UpdateModal mesmo sem atualização disponível', async () => {
  const App = require('../App').default;
  const originalFetch = global.fetch;
  global.fetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      versionName: '1.0.4',
      versionCode: 6,
      apkName: 'sonary-pro-v1.0.4.apk',
      apkUrl: 'https://github.com/appsonary/sonary_app/releases/download/v1.0.4/sonary-pro-v1.0.4.apk',
    }),
  });
  NativeModules.SonaryAppUpdater = {
    getInstalledVersion: async () => ({ versionName: '1.0.4', versionCode: 6 }),
  };

  let appTree;
  try {
    await actAsync(async () => {
      appTree = renderer.create(React.createElement(App));
    });
    const openMenu = async () => {
      const menuBtn = appTree.root.find(
        (n) =>
          n.type === 'TouchableOpacity' &&
          n.props.accessibilityLabel === 'Abrir menu'
      );
      await actAsync(async () => {
        menuBtn.props.onPress();
      });
    };

    await openMenu();
    const supportBtn = appTree.root.find(
      (n) =>
        n.type === 'TouchableOpacity' &&
        n.props.accessibilityLabel === 'Apoiar o Sonary'
    );
    await actAsync(async () => {
      supportBtn.props.onPress();
    });
    const supportUpdateBtns = appTree.root.findAll(
      (n) =>
        n.type === 'TouchableOpacity' &&
        n.props.accessibilityLabel === 'Verificar atualizações do aplicativo'
    );
    assert.strictEqual(supportUpdateBtns.length, 0);

    await openMenu();
    const drawerUpdatesBtn = appTree.root.find(
      (n) =>
        n.type === 'TouchableOpacity' &&
        n.props.accessibilityLabel === 'Atualizações do aplicativo'
    );
    await actAsync(async () => {
      drawerUpdatesBtn.props.onPress();
    });
    const text = getAllText(appTree.root);
    assert.ok(text.includes('App atualizado'));
    assert.ok(text.includes('v1.0.4'));
  } finally {
    if (appTree) {
      await actAsync(async () => {
        appTree.unmount();
      });
    }
    global.fetch = originalFetch;
  }
});

test('Updater UI: botão de simular atualização aparece apenas com Modo Desenvolvedor ativo e simula tela de update', async () => {
  const { setDevModeEnabledForTest } = require('../services/devMode');

  try {
    // 1. Modo Desenvolvedor desativado: botão de simular NÃO deve existir
    setDevModeEnabledForTest(false);

    let prodTree;
    await actAsync(async () => {
      prodTree = renderer.create(
        React.createElement(UpdateModal, {
          visible: true,
          installedVersion: { versionName: '1.0.4', versionCode: 6 },
          release: null,
          isChecking: false,
          onClose: () => {},
        })
      );
    });
    const prodSimButtons = prodTree.root.findAll(
      (n) =>
        n.type === 'TouchableOpacity' &&
        n.props.accessibilityLabel === 'Simular atualização disponível'
    );
    assert.strictEqual(prodSimButtons.length, 0);

    // 2. Modo Desenvolvedor ativo: botão aparece e simula atualização disponível
    setDevModeEnabledForTest(true);
    let devTree;
    await actAsync(async () => {
      devTree = renderer.create(
        React.createElement(UpdateModal, {
          visible: true,
          installedVersion: { versionName: '1.0.4', versionCode: 6 },
          release: null,
          isChecking: false,
          onClose: () => {},
        })
      );
    });
    const simBtn = devTree.root.find(
      (n) =>
        n.type === 'TouchableOpacity' &&
        n.props.accessibilityLabel === 'Simular atualização disponível'
    );
    assert.ok(simBtn);

    await actAsync(async () => {
      simBtn.props.onPress();
    });

    const simText = getAllText(devTree.root);
    assert.ok(simText.includes('Atualização disponível'));
    assert.ok(simText.includes('v1.0.4 →'));
    assert.ok(simText.includes('v1.0.5'));
    assert.ok(simText.includes('124.3 MB'));
    assert.ok(simText.includes('Atualizar agora (124.3 MB)'));
  } finally {
    setDevModeEnabledForTest(false);
  }
});

test('Updater CNG Plugins: patchBuildGradleSigning e withAppUpdater são idempotentes', () => {
  const sampleGradle = `android {
    signingConfigs {
        debug {
            storeFile file('debug.keystore')
            storePassword 'android'
            keyAlias 'androiddebugkey'
            keyPassword 'android'
        }
    }
    buildTypes {
        release {
            signingConfig signingConfigs.debug
        }
    }
}`;
  const patchedGradle = patchBuildGradleSigning(sampleGradle);
  assert.ok(patchedGradle.includes('sonaryReleaseSigningConfig'));
  assert.ok(patchedGradle.includes('SONARY_REQUIRE_RELEASE_SIGNING'));
  assert.strictEqual(patchBuildGradleSigning(patchedGradle), patchedGradle);

  const sampleAppKt = `package com.sonarypro.app

class MainApplication {
  override fun getPackages() = PackageList(this).packages.apply {
  }
}`;
  const patchedAppKt = patchMainApplicationString(sampleAppKt);
  assert.ok(patchedAppKt.includes('import com.sonarypro.app.updater.SonaryUpdaterPackage'));
  assert.ok(patchedAppKt.includes('add(SonaryUpdaterPackage())'));
  assert.strictEqual(patchMainApplicationString(patchedAppKt), patchedAppKt);

  const sampleManifest = `<manifest xmlns:android="http://schemas.android.com/apk/res/android">
  <application android:name=".MainApplication">
  </application>
</manifest>`;
  const patchedManifest = patchAndroidManifestString(sampleManifest);
  assert.ok(patchedManifest.includes('android.permission.REQUEST_INSTALL_PACKAGES'));
  assert.ok(patchedManifest.includes('${applicationId}.updater.fileprovider'));
  assert.strictEqual(patchAndroidManifestString(patchedManifest), patchedManifest);
});

test('Release script: computeNextVersion e parseReleaseArgs validam bumps e flags', () => {
  assert.strictEqual(computeNextVersion('1.0.1', 'patch'), '1.0.2');
  assert.strictEqual(computeNextVersion('1.0.1', 'minor'), '1.1.0');
  assert.strictEqual(computeNextVersion('1.0.1', 'major'), '2.0.0');
  assert.strictEqual(computeNextVersion('1.0.1', 'current'), '1.0.1');
  assert.strictEqual(computeNextVersion('1.0.1', '1.4.0'), '1.4.0');

  assert.throws(() => computeNextVersion('1.0.2', '1.0.1'), /deve ser maior/);
  assert.throws(() => computeNextVersion('1.0.2', 'invalid'), /inválido/);

  assert.deepStrictEqual(parseReleaseArgs([]), {
    target: 'patch',
    dryRun: false,
    noPush: false,
  });
  assert.deepStrictEqual(parseReleaseArgs(['minor', '--dry-run', '--no-push']), {
    target: 'minor',
    dryRun: true,
    noPush: true,
  });
});


test('Updater Background: start/cancel/state/events e proteção do cleanupCachedUpdateApks', async () => {
  assert.strictEqual(supportsBackgroundUpdateDownload(), false);

  let startedPayload = null;
  let cancelCalls = 0;
  let clearCalls = 0;
  let nativeState = { status: 'idle', progress: 0 };

  NativeModules.SonaryAppUpdater = {
    getInstalledVersion: async () => ({ versionName: '1.0.4', versionCode: 6 }),
    startBackgroundDownload: async (params) => {
      startedPayload = params;
      nativeState = {
        status: 'downloading',
        versionName: params.versionName,
        versionCode: params.versionCode,
        apkName: params.apkName,
        apkUrl: params.apkUrl,
        sha256: params.sha256,
        sizeBytes: params.sizeBytes,
        releaseNotes: params.releaseNotes,
        releaseUrl: params.releaseUrl,
        progress: 0.25,
        updatedAt: Date.now(),
      };
    },
    cancelBackgroundDownload: async () => {
      cancelCalls += 1;
      nativeState = { status: 'idle', progress: 0 };
    },
    getDownloadState: async () => nativeState,
    clearDownloadState: async () => {
      clearCalls += 1;
      nativeState = { status: 'idle', progress: 0 };
    },
  };

  assert.strictEqual(supportsBackgroundUpdateDownload(), true);

  const release = {
    versionName: '1.1.0',
    versionCode: 7,
    apkName: 'sonary-pro-v1.1.0.apk',
    apkUrl: 'https://github.com/appsonary/sonary_app/releases/download/v1.1.0/sonary-pro-v1.1.0.apk',
    sha256: 'd'.repeat(64),
    sizeBytes: 48 * 1024 * 1024,
    releaseNotes: 'Download em background',
    releaseUrl: 'https://github.com/appsonary/sonary_app/releases/tag/v1.1.0',
  };

  const received = [];
  const unsub = subscribeUpdateDownload((s) => received.push(s));

  await startBackgroundUpdateDownload(release);
  assert.strictEqual(startedPayload.versionName, '1.1.0');

  const current = await getUpdateDownloadState();
  assert.strictEqual(current.status, 'downloading');
  assert.strictEqual(current.progress, 0.25);

  const reconstructed = releaseFromDownloadState(current);
  assert.strictEqual(reconstructed.versionName, '1.1.0');
  assert.strictEqual(reconstructed.apkUrl, release.apkUrl);

  // Arquivo .part deve ser preservado durante download ativo
  const updatesDir = `${FileSystem.cacheDirectory || FileSystem.documentDirectory}updates/`;
  await FileSystem.makeDirectoryAsync(updatesDir, { intermediates: true });
  const partUri = `${updatesDir}sonary-pro-v1.1.0.apk.part`;
  FileSystem.files.set(partUri, { size: 500000 });
  await cleanupCachedUpdateApks();
  assert.strictEqual(FileSystem.files.has(partUri), true);

  // Quando pronto (ready) para versão mais nova, preserva o APK pronto e limpa obsoletos
  const readyUri = `${updatesDir}sonary-pro-v1.1.0.apk`;
  const staleUri = `${updatesDir}sonary-pro-v1.0.3.apk`;
  FileSystem.files.set(readyUri, { size: 2_500_000 });
  FileSystem.files.set(staleUri, { size: 2_500_000 });
  nativeState = { ...nativeState, status: 'ready', localUri: readyUri, progress: 1 };
  await cleanupCachedUpdateApks();
  assert.strictEqual(FileSystem.files.has(readyUri), true);
  assert.strictEqual(FileSystem.files.has(staleUri), false);

  // Quando a versão instalada já alcançou a baixada, limpa estado e arquivo
  NativeModules.SonaryAppUpdater.getInstalledVersion = async () => ({
    versionName: '1.1.0',
    versionCode: 7,
  });
  await cleanupCachedUpdateApks();
  assert.strictEqual(clearCalls, 1);
  assert.strictEqual(FileSystem.files.has(readyUri), false);

  // Evento nativo chega aos subscribers
  NativeEventEmitter.__emit(UPDATER_DOWNLOAD_EVENT, {
    status: 'downloading',
    versionName: '1.1.0',
    progress: 0.62,
  });
  assert.strictEqual(received.length, 1);
  assert.strictEqual(received[0].progress, 0.62);

  await cancelBackgroundUpdateDownload();
  assert.strictEqual(cancelCalls, 1);
  unsub();
});

test('Updater Background UI: UpdateModal hidrata progresso, permite minimizar sem cancelar e instala ao concluir', async () => {
  let startCalls = 0;
  let cancelCalls = 0;
  let installedUri = null;
  let closedCount = 0;
  let nativeState = { status: 'idle', progress: 0 };

  NativeModules.SonaryAppUpdater = {
    canRequestPackageInstalls: async () => true,
    installApk: async (uri) => {
      installedUri = uri;
    },
    startBackgroundDownload: async (params) => {
      startCalls += 1;
      nativeState = {
        status: 'downloading',
        versionName: params.versionName,
        apkName: params.apkName,
        apkUrl: params.apkUrl,
        progress: 0.1,
      };
    },
    cancelBackgroundDownload: async () => {
      cancelCalls += 1;
      nativeState = { status: 'idle', progress: 0 };
    },
    getDownloadState: async () => nativeState,
  };

  const release = {
    versionName: '1.2.0',
    versionCode: 8,
    apkName: 'sonary-pro-v1.2.0.apk',
    apkUrl: 'https://github.com/appsonary/sonary_app/releases/download/v1.2.0/sonary-pro-v1.2.0.apk',
    sha256: null,
    sizeBytes: 30 * 1024 * 1024,
    releaseNotes: 'Suporte a download em 2º plano.',
    releaseUrl: 'https://github.com/appsonary/sonary_app/releases/tag/v1.2.0',
  };

  let tree;
  await actAsync(async () => {
    tree = renderer.create(
      React.createElement(UpdateModal, {
        visible: true,
        installedVersion: { versionName: '1.0.4', versionCode: 6 },
        release,
        onClose: () => {
          closedCount += 1;
        },
      })
    );
  });

  const updateBtn = tree.root.find(
    (n) => n.type === 'TouchableOpacity' && n.props.accessibilityLabel === 'Atualizar agora'
  );
  await actAsync(async () => {
    await updateBtn.props.onPress();
  });
  assert.strictEqual(startCalls, 1);

  // Recebe progresso em tempo real sem botão extra de "baixar em segundo plano"
  await actAsync(async () => {
    NativeEventEmitter.__emit(UPDATER_DOWNLOAD_EVENT, {
      status: 'downloading',
      versionName: '1.2.0',
      progress: 0.45,
    });
  });
  const downloadingText = getAllText(tree.root);
  assert.ok(downloadingText.includes('45%'));
  assert.ok(!downloadingText.includes('Baixar em segundo plano'));

  // Tocar no backdrop durante download em background fecha o modal SEM cancelar
  const backdrop = tree.root.find(
    (n) => n.type === 'TouchableOpacity' && n.props.activeOpacity === 1
  );
  await actAsync(async () => {
    backdrop.props.onPress();
  });
  assert.strictEqual(closedCount, 1);
  assert.strictEqual(cancelCalls, 0);

  // Evento ready com app em foreground aciona installApk
  await actAsync(async () => {
    NativeEventEmitter.__emit(UPDATER_DOWNLOAD_EVENT, {
      status: 'ready',
      versionName: '1.2.0',
      localUri: 'file:///cache/updates/sonary-pro-v1.2.0.apk',
      progress: 1,
    });
  });
  assert.strictEqual(installedUri, 'file:///cache/updates/sonary-pro-v1.2.0.apk');
});

test('Updater Background UI: SideDrawerMenu exibe progresso e estado pronto no rodapé', async () => {
  const baseProps = {
    visible: true,
    onClose: () => {},
    installedVersion: { versionName: '1.0.4', versionCode: 6 },
    availableUpdate: {
      versionName: '1.2.0',
      versionCode: 8,
      apkName: 'sonary-pro-v1.2.0.apk',
      apkUrl: 'https://github.com/appsonary/sonary_app/releases/download/v1.2.0/sonary-pro-v1.2.0.apk',
      sha256: null,
      sizeBytes: null,
      releaseNotes: '',
      releaseUrl: 'https://github.com/appsonary/sonary_app/releases/latest',
    },
    onOpenDownloadQueue: () => {},
    onOpenStats: () => {},
    onOpenUpdates: () => {},
    onOpenSettings: () => {},
    onOpenSupport: () => {},
  };

  let tree;
  await actAsync(async () => {
    tree = renderer.create(
      React.createElement(SideDrawerMenu, {
        ...baseProps,
        updateDownloadState: {
          status: 'downloading',
          versionName: '1.2.0',
          progress: 0.68,
        },
      })
    );
  });
  const downloadingText = getAllText(tree.root);
  assert.ok(downloadingText.includes('Baixando v1.2.0... 68%'));
  assert.ok(downloadingText.includes('68%'));

  await actAsync(async () => {
    tree.update(
      React.createElement(SideDrawerMenu, {
        ...baseProps,
        updateDownloadState: {
          status: 'ready',
          versionName: '1.2.0',
          progress: 1,
        },
      })
    );
  });
  const readyText = getAllText(tree.root);
  assert.ok(readyText.includes('v1.2.0 pronta para instalar'));
  assert.ok(readyText.includes('Instalar'));
});

test('Updater CNG Plugins: manifest/gradle WorkManager e MusicService.kt protegem sonary.updater.running', () => {
  const sampleManifest = `<manifest xmlns:android="http://schemas.android.com/apk/res/android">
  <application android:name=".MainApplication">
  </application>
</manifest>`;
  const patchedManifest = patchAndroidManifestString(sampleManifest);
  assert.ok(patchedManifest.includes('android.permission.FOREGROUND_SERVICE_DATA_SYNC'));
  assert.ok(patchedManifest.includes('androidx.work.impl.foreground.SystemForegroundService'));
  assert.ok(patchedManifest.includes('com.sonarypro.app.updater.SonaryUpdaterCancelReceiver'));
  assert.strictEqual(patchAndroidManifestString(patchedManifest), patchedManifest);

  const sampleGradle = `dependencies {\n    implementation("com.facebook.react:react-android")\n}`;
  const patchedGradle = patchBuildGradleString(sampleGradle);
  assert.ok(patchedGradle.includes('androidx.work:work-runtime-ktx:2.9.0'));
  assert.strictEqual(patchBuildGradleString(patchedGradle), patchedGradle);

  // Verifica migração do MusicService.kt já patcheado com guarda legada -> dupla guarda
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sonary-fgs-'));
  try {
    const musicServiceDir = path.join(
      tmpRoot,
      'node_modules',
      'react-native-track-player',
      'android',
      'src',
      'main',
      'java',
      'com',
      'doublesymmetry',
      'trackplayer',
      'service'
    );
    fs.mkdirSync(musicServiceDir, { recursive: true });
    const musicServiceFile = path.join(musicServiceDir, 'MusicService.kt');
    fs.writeFileSync(
      musicServiceFile,
      `class MusicService {
    override fun onTaskRemoved(rootIntent: Intent?) {
        super.onTaskRemoved(rootIntent)
        if (System.getProperty("sonary.downloads.running") != "true") {
            exitProcess(0)
        }
    }
}`,
      'utf8'
    );

    assert.strictEqual(patchTrackPlayerMusicService(tmpRoot), true);
    const updated = fs.readFileSync(musicServiceFile, 'utf8');
    assert.ok(updated.includes('System.getProperty("sonary.downloads.running") != "true"'));
    assert.ok(updated.includes('System.getProperty("sonary.updater.running") != "true"'));
    assert.strictEqual(patchTrackPlayerMusicService(tmpRoot), false);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Updater Background UI: UpdateModal hidrata estado downloading/ready ao reabrir e auto-instala via autoInstallOnOpen', async () => {
  let installedUri = null;
  let nativeState = {
    status: 'downloading',
    versionName: '1.2.0',
    versionCode: 8,
    apkName: 'sonary-pro-v1.2.0.apk',
    apkUrl: 'https://github.com/appsonary/sonary_app/releases/download/v1.2.0/sonary-pro-v1.2.0.apk',
    progress: 0.72,
  };

  NativeModules.SonaryAppUpdater = {
    startBackgroundDownload: async () => {},
    getDownloadState: async () => nativeState,
    canRequestPackageInstalls: async () => true,
    installApk: async (uri) => {
      installedUri = uri;
    },
  };

  const release = {
    versionName: '1.2.0',
    versionCode: 8,
    apkName: 'sonary-pro-v1.2.0.apk',
    apkUrl: 'https://github.com/appsonary/sonary_app/releases/download/v1.2.0/sonary-pro-v1.2.0.apk',
    sha256: null,
    sizeBytes: 30 * 1024 * 1024,
    releaseNotes: 'Notas v1.2.0',
    releaseUrl: 'https://github.com/appsonary/sonary_app/releases/tag/v1.2.0',
  };

  // 1. Reabre modal com download já em andamento -> hidrata 72%
  let tree;
  await actAsync(async () => {
    tree = renderer.create(
      React.createElement(UpdateModal, {
        visible: true,
        installedVersion: { versionName: '1.0.5', versionCode: 7 },
        release,
        onClose: () => {},
      })
    );
  });
  assert.ok(getAllText(tree.root).includes('72%'));
  assert.strictEqual(installedUri, null);

  // 2. Reabre modal com APK já pronto sem autoInstallOnOpen -> mostra CTA "Instalar agora" sem repetir tamanho de download e sem instalar sozinho
  nativeState = {
    ...nativeState,
    status: 'ready',
    progress: 1,
    localUri: 'file:///cache/updates/sonary-pro-v1.2.0.apk',
  };
  await actAsync(async () => {
    tree.update(
      React.createElement(UpdateModal, {
        visible: false,
        installedVersion: { versionName: '1.0.5', versionCode: 7 },
        release,
        onClose: () => {},
      })
    );
  });
  await actAsync(async () => {
    tree.update(
      React.createElement(UpdateModal, {
        visible: true,
        installedVersion: { versionName: '1.0.5', versionCode: 7 },
        release,
        onClose: () => {},
      })
    );
  });
  const readyModalText = getAllText(tree.root);
  assert.ok(readyModalText.includes('Atualização pronta para instalar'));
  assert.ok(readyModalText.includes('Instalar agora'));
  assert.ok(!readyModalText.includes('30.0 MB'));
  assert.strictEqual(installedUri, null);

  // 3. Reabre com autoInstallOnOpen=true (deep link da notificação) -> dispara installApk automaticamente
  await actAsync(async () => {
    tree.update(
      React.createElement(UpdateModal, {
        visible: true,
        installedVersion: { versionName: '1.0.5', versionCode: 7 },
        release,
        autoInstallOnOpen: true,
        onClose: () => {},
      })
    );
  });
  assert.strictEqual(installedUri, 'file:///cache/updates/sonary-pro-v1.2.0.apk');
});

test('Updater App: deep link com.sonarypro.app://update abre UpdateModal pronto e dispara installApk; versão já instalada limpa estado', async () => {
  const App = require('../App').default;
  let installedUri = null;
  let clearCalls = 0;
  let nativeState = {
    status: 'ready',
    versionName: '1.2.0',
    versionCode: 8,
    apkName: 'sonary-pro-v1.2.0.apk',
    apkUrl: 'https://github.com/appsonary/sonary_app/releases/download/v1.2.0/sonary-pro-v1.2.0.apk',
    localUri: 'file:///cache/updates/sonary-pro-v1.2.0.apk',
    progress: 1,
  };

  NativeModules.SonaryAppUpdater = {
    getInstalledVersion: async () => ({ versionName: '1.0.5', versionCode: 7 }),
    startBackgroundDownload: async () => {},
    getDownloadState: async () => nativeState,
    clearDownloadState: async () => {
      clearCalls += 1;
      nativeState = { status: 'idle', progress: 0 };
    },
    canRequestPackageInstalls: async () => true,
    installApk: async (uri) => {
      installedUri = uri;
    },
  };

  // 1. Deep link via evento URL com APK pronto -> reconstrói release, abre modal e aciona installApk
  let appTree;
  try {
    await actAsync(async () => {
      appTree = renderer.create(React.createElement(App));
    });
    await actAsync(async () => {
      Linking.__emitUrl('com.sonarypro.app://update');
    });
    assert.strictEqual(installedUri, 'file:///cache/updates/sonary-pro-v1.2.0.apk');
  } finally {
    if (appTree) {
      await actAsync(async () => {
        appTree.unmount();
      });
    }
  }

  // 2. Versão já instalada (>= ready) não deve exibir badge obsoleto e deve limpar estado persistido
  installedUri = null;
  clearCalls = 0;
  nativeState = {
    status: 'ready',
    versionName: '1.2.0',
    versionCode: 8,
    apkName: 'sonary-pro-v1.2.0.apk',
    apkUrl: 'https://github.com/appsonary/sonary_app/releases/download/v1.2.0/sonary-pro-v1.2.0.apk',
    localUri: 'file:///cache/updates/sonary-pro-v1.2.0.apk',
    progress: 1,
  };
  NativeModules.SonaryAppUpdater.getInstalledVersion = async () => ({
    versionName: '1.2.0',
    versionCode: 8,
  });

  let updatedTree;
  try {
    await actAsync(async () => {
      updatedTree = renderer.create(React.createElement(App));
    });
    assert.strictEqual(clearCalls, 1);

    const menuBtn = updatedTree.root.find(
      (n) => n.type === 'TouchableOpacity' && n.props.accessibilityLabel === 'Abrir menu'
    );
    await actAsync(async () => {
      menuBtn.props.onPress();
    });
    const drawerText = getAllText(updatedTree.root);
    assert.ok(drawerText.includes('Atualizado'));
    assert.ok(!drawerText.includes('pronta para instalar'));
  } finally {
    if (updatedTree) {
      await actAsync(async () => {
        updatedTree.unmount();
      });
    }
  }
});

test('Updater UI Dev: clicar em "Atualizar agora" na tela simulada executa download de 5s + instalação com sucesso', async (t) => {
  const { setDevModeEnabledForTest } = require('../services/devMode');

  try {
    setDevModeEnabledForTest(true);
    t.mock.timers.enable({ apis: ['setInterval'] });

    let devTree;
    await actAsync(async () => {
      devTree = renderer.create(
        React.createElement(UpdateModal, {
          visible: true,
          installedVersion: { versionName: '1.0.5', versionCode: 7 },
          release: null,
          isChecking: false,
          onClose: () => {},
        })
      );
    });

    const simBtn = devTree.root.find(
      (n) =>
        n.type === 'TouchableOpacity' &&
        n.props.accessibilityLabel === 'Simular atualização disponível'
    );
    await actAsync(async () => {
      simBtn.props.onPress();
    });

    // Não exibe botão extra duplicado de simulação na tela de atualização
    assert.ok(!getAllText(devTree.root).includes('Simular download e instalação'));

    const updateBtn = devTree.root.find(
      (n) => n.type === 'TouchableOpacity' && n.props.accessibilityLabel === 'Atualizar agora'
    );
    await actAsync(async () => {
      await updateBtn.props.onPress();
    });
    assert.ok(getAllText(devTree.root).includes('0%'));

    await actAsync(async () => {
      t.mock.timers.tick(2500);
    });
    assert.ok(getAllText(devTree.root).includes('50%'));

    await actAsync(async () => {
      t.mock.timers.tick(2500);
    });
    const finalText = getAllText(devTree.root);
    assert.ok(finalText.includes('Atualização v1.0.6 instalada com sucesso (simulação dev).'));
    assert.ok(finalText.includes('Fechar'));

    await actAsync(async () => {
      devTree.unmount();
    });
  } finally {
    setDevModeEnabledForTest(false);
  }
});

test('Updater App: cold start gerencia pré-download silencioso em Wi-Fi, 4G/5G, elegibilidade ociosa e fallback de 1 toque', async () => {
  const App = require('../App').default;
  const netInfoMock = require('./mocks/netInfoMock');
  const { startNetworkMonitor } = require('../services/networkStatus');
  const cachedRelease = {
    versionName: '1.2.0',
    versionCode: 8,
    apkName: 'sonary-pro-v1.2.0.apk',
    apkUrl: 'https://github.com/appsonary/sonary_app/releases/download/v1.2.0/sonary-pro-v1.2.0.apk',
    sha256: null,
    sizeBytes: 36 * 1024 * 1024,
    releaseNotes: 'Nova versão persistida.',
    releaseUrl: 'https://github.com/appsonary/sonary_app/releases/tag/v1.2.0',
  };

  let installedUri = null;
  let canInstall = true;
  let silentDownloadCalls = [];
  let nativeState = { status: 'idle', progress: 0 };
  NativeModules.SonaryAppUpdater = {
    getInstalledVersion: async () => ({ versionName: '1.0.5', versionCode: 7 }),
    startBackgroundDownload: async (params) => {
      silentDownloadCalls.push(params);
    },
    getDownloadState: async () => nativeState,
    clearDownloadState: async () => {
      nativeState = { status: 'idle', progress: 0 };
    },
    canRequestPackageInstalls: async () => canInstall,
    installApk: async (uri) => {
      installedUri = uri;
    },
  };

  await saveCachedAvailableUpdate(cachedRelease);

  // 1a. Cold start em rede móvel (4G/5G) com atualização persistida -> NÃO inicia auto-download e abre UpdateModal
  netInfoMock.__emitNetInfoState({ isConnected: true, isInternetReachable: true, type: 'cellular' });
  startNetworkMonitor();
  await global.flushPromises();

  let tree1;
  try {
    await actAsync(async () => {
      tree1 = renderer.create(React.createElement(App));
    });
    const text1 = getAllText(tree1.root);
    assert.strictEqual(silentDownloadCalls.length, 0);
    assert.ok(text1.includes('Atualização disponível'));
    assert.ok(text1.includes('v1.2.0'));
    assert.ok(!text1.includes('Pular esta versão'));
    assert.strictEqual(installedUri, null);
  } finally {
    if (tree1) {
      await actAsync(async () => {
        tree1.unmount();
      });
    }
  }

  // 1b. Cold start em Wi-Fi com atualização persistida -> inicia pré-download silencioso SEM abrir UpdateModal
  netInfoMock.__emitNetInfoState({ isConnected: true, isInternetReachable: true, type: 'wifi' });
  let tree1Wifi;
  try {
    await actAsync(async () => {
      tree1Wifi = renderer.create(React.createElement(App));
    });
    assert.strictEqual(silentDownloadCalls.length, 1);
    assert.strictEqual(silentDownloadCalls[0].silent, true);
    assert.strictEqual(silentDownloadCalls[0].versionName, '1.2.0');
    assert.ok(!getAllText(tree1Wifi.root).includes('Atualização disponível'));
  } finally {
    if (tree1Wifi) {
      await actAsync(async () => {
        tree1Wifi.unmount();
      });
    }
  }

  // 2. Cold start com download em andamento -> NÃO abre UpdateModal
  nativeState = {
    status: 'downloading',
    versionName: '1.2.0',
    versionCode: 8,
    apkName: 'sonary-pro-v1.2.0.apk',
    apkUrl: cachedRelease.apkUrl,
    progress: 0.4,
  };
  let tree2;
  try {
    await actAsync(async () => {
      tree2 = renderer.create(React.createElement(App));
    });
    const text2 = getAllText(tree2.root);
    assert.ok(!text2.includes('Atualização disponível'));
  } finally {
    if (tree2) {
      await actAsync(async () => {
        tree2.unmount();
      });
    }
  }

  // 3a. Cold start com APK pronto (ready) elegível para instalação ociosa (Android 12+ + permissão ativa + SHA-256) -> NÃO interrompe com modal
  nativeState = {
    status: 'ready',
    versionName: '1.3.0',
    versionCode: 9,
    apkName: 'sonary-pro-v1.3.0.apk',
    apkUrl: 'https://github.com/appsonary/sonary_app/releases/download/v1.3.0/sonary-pro-v1.3.0.apk',
    sha256: 'a'.repeat(64),
    localUri: 'file:///cache/updates/sonary-pro-v1.3.0.apk',
    progress: 1,
    silentDownload: true,
    silentInstallBlockedVersion: null,
  };
  canInstall = true;
  let tree3Silent;
  try {
    await actAsync(async () => {
      tree3Silent = renderer.create(React.createElement(App));
    });
    const text3Silent = getAllText(tree3Silent.root);
    assert.ok(!text3Silent.includes('Atualização pronta para instalar'));
    assert.strictEqual(installedUri, null);
  } finally {
    if (tree3Silent) {
      await actAsync(async () => {
        tree3Silent.unmount();
      });
    }
  }

  // 3b. Cold start com APK pronto (ready) sem permissão (1ª vez) -> abre UpdateModal direto em "Instalar agora" sem auto-instalar
  canInstall = false;
  let tree3;
  try {
    await actAsync(async () => {
      tree3 = renderer.create(React.createElement(App));
    });
    const text3 = getAllText(tree3.root);
    assert.ok(text3.includes('Atualização pronta para instalar'));
    assert.ok(text3.includes('v1.3.0'));
    assert.ok(text3.includes('Instalar agora'));
    assert.strictEqual(installedUri, null);
  } finally {
    if (tree3) {
      await actAsync(async () => {
        tree3.unmount();
      });
    }
  }
});

test('Updater App: cold start abre UpdateModal automaticamente quando a checagem automática descobre nova release', async () => {
  const App = require('../App').default;
  const originalFetch = global.fetch;
  const originalSetTimeout = global.setTimeout;
  const scheduledUpdateChecks = [];

  global.setTimeout = (fn, delay, ...args) => {
    if (delay === 3500) {
      scheduledUpdateChecks.push(() => fn(...args));
      return { unref() {} };
    }
    return originalSetTimeout(fn, delay, ...args);
  };

  global.fetch = async (url) => {
    assert.ok(url.endsWith('/releases/latest/download/latest.json'));
    return {
      ok: true,
      status: 200,
      json: async () => ({
        versionName: '1.4.0',
        versionCode: 11,
        apkName: 'sonary-pro-v1.4.0.apk',
        apkUrl: 'https://github.com/appsonary/sonary_app/releases/download/v1.4.0/sonary-pro-v1.4.0.apk',
        sha256: null,
        sizeBytes: 38 * 1024 * 1024,
        releaseNotes: 'Descoberta automaticamente no cold start.',
        releaseUrl: 'https://github.com/appsonary/sonary_app/releases/tag/v1.4.0',
      }),
    };
  };

  NativeModules.SonaryAppUpdater = {
    getInstalledVersion: async () => ({ versionName: '1.0.5', versionCode: 7 }),
    getDownloadState: async () => ({ status: 'idle', progress: 0 }),
  };

  let appTree;
  try {
    await actAsync(async () => {
      appTree = renderer.create(React.createElement(App));
    });

    // Sem cache inicial, modal ainda não deve estar aberto antes da checagem automática
    assert.ok(!getAllText(appTree.root).includes('Atualização disponível'));
    assert.strictEqual(scheduledUpdateChecks.length, 1);

    // Dispara o timer de 3,5s da checagem automática
    await actAsync(async () => {
      scheduledUpdateChecks[0]();
    });

    const text = getAllText(appTree.root);
    assert.ok(text.includes('Atualização disponível'));
    assert.ok(text.includes('v1.4.0'));
    assert.ok(text.includes('Descoberta automaticamente no cold start.'));
    assert.ok(!text.includes('Pular esta versão'));

    // Também deve ter persistido no SQLite para próximos cold starts
    const cached = await getCachedAvailableUpdate();
    assert.strictEqual(cached?.versionName, '1.4.0');
  } finally {
    global.setTimeout = originalSetTimeout;
    global.fetch = originalFetch;
    if (appTree) {
      await actAsync(async () => {
        appTree.unmount();
      });
    }
  }
});

test('Updater: fallback de backup em appsonary.com funciona quando GitHub falha e mantém allowlist sincronizada com Android nativo', async () => {
  const { isTrustedUpdateUrl, FALLBACK_MANIFEST_URL } = require('../services/updater');
  const { generateReleaseArtifacts } = require('../scripts/generate-release-manifest');

  assert.strictEqual(FALLBACK_MANIFEST_URL, 'https://appsonary.com/releases/latest.json');
  assert.strictEqual(isTrustedUpdateUrl('https://appsonary.com/releases/sonary-pro-v1.5.0.apk'), true);
  assert.strictEqual(isTrustedUpdateUrl('https://releases.appsonary.com/sonary-pro-v1.5.0.apk'), true);
  assert.strictEqual(isTrustedUpdateUrl('http://appsonary.com/releases/sonary-pro-v1.5.0.apk'), false);
  assert.strictEqual(isTrustedUpdateUrl('https://fakeappsonary.com/sonary-pro-v1.5.0.apk'), false);

  // Garante paridade da allowlist no plugin nativo Android (SonaryUpdaterWorker.kt)
  const pluginSrc = fs.readFileSync(
    path.join(__dirname, '..', 'plugins', 'withAppUpdater.js'),
    'utf8'
  );
  assert.ok(pluginSrc.includes('host == "appsonary.com"'));
  assert.ok(pluginSrc.includes('host.endsWith(".appsonary.com")'));

  NativeModules.SonaryAppUpdater = {
    getInstalledVersion: async () => ({ versionName: '1.0.12', versionCode: 14 }),
  };

  const requestedUrls = [];
  const fetchMock = async (url) => {
    requestedUrls.push(String(url));
    if (String(url).includes('github.com')) {
      return { ok: false, status: 451, json: async () => ({}) };
    }
    if (String(url) === FALLBACK_MANIFEST_URL) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          versionName: '1.0.13',
          versionCode: 15,
          apkName: 'sonary-pro-v1.0.13.apk',
          apkUrl: 'https://releases.appsonary.com/sonary-pro-v1.0.13.apk',
          releaseUrl: 'https://appsonary.com/releases/',
          sha256: 'd'.repeat(64),
          sizeBytes: 48000000,
          releaseNotes: 'Atualização via servidor de backup.',
        }),
      };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };

  const result = await checkForAppUpdate({ force: true, fetchImpl: fetchMock });
  assert.strictEqual(result.status, 'update_available');
  assert.strictEqual(result.release.versionName, '1.0.13');
  assert.strictEqual(result.release.apkUrl, 'https://releases.appsonary.com/sonary-pro-v1.0.13.apk');
  assert.strictEqual(requestedUrls.length, 3);
  assert.strictEqual(requestedUrls[2], FALLBACK_MANIFEST_URL);

  const cached = await getCachedAvailableUpdate();
  assert.strictEqual(cached?.versionName, '1.0.13');
  assert.strictEqual(cached?.apkUrl, 'https://releases.appsonary.com/sonary-pro-v1.0.13.apk');

  // Valida geração de manifest apontando para domínio de backup
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sonary-manifest-'));
  const fakeApk = path.join(tmpDir, 'app-release.apk');
  fs.writeFileSync(fakeApk, Buffer.from('fake-apk-content'));
  try {
    const generated = generateReleaseArtifacts({
      apkPath: fakeApk,
      outDir: path.join(tmpDir, 'out'),
      releaseBaseUrl: 'https://releases.appsonary.com',
    });
    assert.ok(generated.manifest.apkUrl.startsWith('https://releases.appsonary.com/'));
    assert.strictEqual(generated.manifest.releaseUrl, 'https://releases.appsonary.com/');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Updater: fallback inválido ou 404 preserva cache e aplica cooldown de 15min no modo automático (proteção GitHub API)', async () => {
  const { UPDATE_CHECK_INTERVAL_MS } = require('../services/updater');
  assert.strictEqual(UPDATE_CHECK_INTERVAL_MS, 15 * 60 * 1000);

  NativeModules.SonaryAppUpdater = {
    getInstalledVersion: async () => ({ versionName: '1.0.5', versionCode: 7 }),
  };

  const existingRelease = {
    versionName: '1.2.0',
    versionCode: 8,
    apkName: 'sonary-pro-v1.2.0.apk',
    apkUrl: 'https://github.com/appsonary/sonary_app/releases/download/v1.2.0/sonary-pro-v1.2.0.apk',
    sha256: null,
    sizeBytes: 35 * 1024 * 1024,
    releaseNotes: 'Persistida antes da falha.',
    releaseUrl: 'https://github.com/appsonary/sonary_app/releases/tag/v1.2.0',
  };
  await saveCachedAvailableUpdate(existingRelease);

  // 1. GitHub falha (403) + backup responde 200 mas com manifesto malformado -> erro, preserva cache e ativa cooldown de 15min
  const t0 = 1_700_010_000_000;
  let fetchCalls = 0;
  const malformedRes = await checkForAppUpdate({
    nowMs: t0,
    fetchImpl: async (url) => {
      fetchCalls += 1;
      if (String(url).includes('appsonary.com')) {
        return { ok: true, status: 200, json: async () => ({ versionName: '', apkUrl: 'http://evil.invalid' }) };
      }
      return { ok: false, status: 403, json: async () => ({}) };
    },
  });
  assert.strictEqual(malformedRes.status, 'error');
  assert.strictEqual((await getCachedAvailableUpdate())?.versionName, '1.2.0');
  const callsAfterFailure = fetchCalls;

  // 2. Próxima checagem automática dentro de 15min é bloqueada por cooldown sem disparar requisições à API REST
  const throttledAfterError = await checkForAppUpdate({
    nowMs: t0 + 60_000,
    fetchImpl: async () => {
      fetchCalls += 1;
      return { ok: false, status: 500, json: async () => ({}) };
    },
  });
  assert.strictEqual(throttledAfterError.status, 'throttled');
  assert.strictEqual(fetchCalls, callsAfterFailure);

  // 3. Checagem manual (force: true) com rascunho + backup 404 continua preservando cache
  const draftAnd404 = await checkForAppUpdate({
    force: true,
    nowMs: t0 + 2_000,
    fetchImpl: async (url) => {
      if (String(url).includes('api.github.com')) {
        return { ok: true, status: 200, json: async () => ({ draft: true, tag_name: 'v1.3.0', assets: [] }) };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    },
  });
  assert.strictEqual(draftAnd404.status, 'error');
  assert.strictEqual((await getCachedAvailableUpdate())?.versionName, '1.2.0');

  // 4. Sem fallback + release em rascunho após cooldown -> retorna up_to_date sem apagar cache e grava novo cooldown
  const t1 = t0 + UPDATE_CHECK_INTERVAL_MS;
  const draftOnly = await checkForAppUpdate({
    nowMs: t1,
    fallbackManifestUrl: null,
    fetchImpl: async (url) => {
      if (String(url).includes('api.github.com')) {
        return { ok: true, status: 200, json: async () => ({ draft: true, tag_name: 'v1.3.0', assets: [] }) };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    },
  });
  assert.strictEqual(draftOnly.status, 'up_to_date');
  assert.strictEqual((await getCachedAvailableUpdate())?.versionName, '1.2.0');

  const throttledAfterDraft = await checkForAppUpdate({
    nowMs: t1 + 10_000,
    fetchImpl: async () => {
      throw new Error('should not call fetch during cooldown');
    },
  });
  assert.strictEqual(throttledAfterDraft.status, 'throttled');

  // 5. Após a janela de 15min sem force, recupera normalmente
  const recovered = await checkForAppUpdate({
    nowMs: t1 + UPDATE_CHECK_INTERVAL_MS,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        versionName: '1.3.0',
        versionCode: 9,
        apkName: 'sonary-pro-v1.3.0.apk',
        apkUrl: 'https://github.com/appsonary/sonary_app/releases/download/v1.3.0/sonary-pro-v1.3.0.apk',
        sha256: null,
        sizeBytes: 36 * 1024 * 1024,
        releaseNotes: 'Recuperada.',
      }),
    }),
  });
  assert.strictEqual(recovered.status, 'update_available');
  assert.strictEqual(recovered.release.versionName, '1.3.0');
});

test('Updater App: cold start offline reexecuta check na reconexão e aguarda outros modais fecharem antes de abrir UpdateModal', async () => {
  const App = require('../App').default;
  const netInfoMock = require('./mocks/netInfoMock');
  const { startNetworkMonitor } = require('../services/networkStatus');
  const originalFetch = global.fetch;
  const originalSetTimeout = global.setTimeout;
  const scheduledUpdateChecks = [];

  global.setTimeout = (fn, delay, ...args) => {
    if (delay === 3500) {
      scheduledUpdateChecks.push(() => fn(...args));
      return { unref() {} };
    }
    return originalSetTimeout(fn, delay, ...args);
  };

  let fetchCalls = 0;
  global.fetch = async (url) => {
    fetchCalls += 1;
    assert.ok(String(url).endsWith('/releases/latest/download/latest.json'));
    return {
      ok: true,
      status: 200,
      json: async () => ({
        versionName: '1.5.0',
        versionCode: 12,
        apkName: 'sonary-pro-v1.5.0.apk',
        apkUrl: 'https://github.com/appsonary/sonary_app/releases/download/v1.5.0/sonary-pro-v1.5.0.apk',
        sha256: null,
        sizeBytes: 39 * 1024 * 1024,
        releaseNotes: 'Descoberta após reconectar.',
        releaseUrl: 'https://github.com/appsonary/sonary_app/releases/tag/v1.5.0',
      }),
    };
  };

  NativeModules.SonaryAppUpdater = {
    getInstalledVersion: async () => ({ versionName: '1.0.5', versionCode: 7 }),
    getDownloadState: async () => ({ status: 'idle', progress: 0 }),
  };

  // Inicia offline antes do cold start
  netInfoMock.__emitNetInfoState({ isConnected: false, isInternetReachable: false, type: 'none' });
  startNetworkMonitor();
  await global.flushPromises();

  let appTree;
  try {
    await actAsync(async () => {
      appTree = renderer.create(React.createElement(App));
    });

    // Dispara timer de 3,5s ainda offline -> não chama rede e marca retry na reconexão
    assert.strictEqual(scheduledUpdateChecks.length, 1);
    await actAsync(async () => {
      scheduledUpdateChecks[0]();
    });
    assert.strictEqual(fetchCalls, 0);
    assert.ok(!getAllText(appTree.root).includes('Atualização disponível'));

    // Usuário abre o menu lateral (outro overlay/modal aberto) antes de reconectar
    const menuBtn = appTree.root.find(
      (n) => n.type === 'TouchableOpacity' && n.props.accessibilityLabel === 'Abrir menu'
    );
    await actAsync(async () => {
      menuBtn.props.onPress();
    });

    // Internet volta -> check roda automaticamente, descobre v1.5.0 mas aguarda menu fechar
    await actAsync(async () => {
      netInfoMock.__emitNetInfoState({ isConnected: true, isInternetReachable: true, type: 'wifi' });
    });
    assert.strictEqual(fetchCalls, 1);
    assert.ok(!getAllText(appTree.root).includes('Atualização disponível'));

    // Usuário fecha o menu lateral -> UpdateModal abre automaticamente
    const closeDrawerBtn = appTree.root.find(
      (n) => n.type === 'TouchableOpacity' && n.props.accessibilityLabel === 'Fechar menu'
    );
    await actAsync(async () => {
      closeDrawerBtn.props.onPress();
    });
    const finalText = getAllText(appTree.root);
    assert.ok(finalText.includes('Atualização disponível'));
    assert.ok(finalText.includes('v1.5.0'));
  } finally {
    global.setTimeout = originalSetTimeout;
    global.fetch = originalFetch;
    if (appTree) {
      await actAsync(async () => {
        appTree.unmount();
      });
    }
  }
});

test('Updater Silent: trava anti-loop de 12h, elegibilidade Android 12+ e ponte de ociosidade', async () => {
  assert.strictEqual(AUTO_DOWNLOAD_RETRY_COOLDOWN_MS, 12 * 60 * 60 * 1000);

  let nativeState = { status: 'idle', progress: 0 };
  const startCalls = [];
  const playbackCalls = [];
  let scheduleCalls = 0;

  NativeModules.SonaryAppUpdater = {
    startBackgroundDownload: async (params) => {
      startCalls.push(params);
    },
    getDownloadState: async () => nativeState,
    setPlaybackActive: (active) => {
      playbackCalls.push(active);
    },
    scheduleSilentInstallIfReady: async () => {
      scheduleCalls += 1;
      return true;
    },
  };

  const release = {
    versionName: '1.6.0',
    versionCode: 16,
    apkName: 'sonary-pro-v1.6.0.apk',
    apkUrl: 'https://github.com/appsonary/sonary_app/releases/download/v1.6.0/sonary-pro-v1.6.0.apk',
    sha256: 'e'.repeat(64),
    sizeBytes: 50 * 1024 * 1024,
    releaseNotes: 'Silent update',
    releaseUrl: 'https://github.com/appsonary/sonary_app/releases/tag/v1.6.0',
  };

  const t0 = 1_700_100_000_000;
  // 1. Primeira tentativa silenciosa dispara com silent: true
  assert.strictEqual(await startBackgroundUpdateDownload(release, { silent: true, nowMs: t0 }), true);
  assert.strictEqual(startCalls.length, 1);
  assert.strictEqual(startCalls[0].silent, true);

  // 2. Mesmo se o download falhou, nova tentativa silenciosa dentro de 12h é bloqueada (protege GitHub)
  nativeState = { status: 'error', versionName: '1.6.0', progress: 0, error: 'HTTP 503' };
  assert.strictEqual(
    await startBackgroundUpdateDownload(release, { silent: true, nowMs: t0 + 60 * 60 * 1000 }),
    false
  );
  assert.strictEqual(startCalls.length, 1);

  // 3. Clique manual (silent: false) nunca é bloqueado pelo cooldown de 12h
  assert.strictEqual(
    await startBackgroundUpdateDownload(release, { silent: false, nowMs: t0 + 60 * 60 * 1000 }),
    true
  );
  assert.strictEqual(startCalls.length, 2);
  assert.strictEqual(startCalls[1].silent, false);

  // 4. Após 12h, se já estiver ready para a mesma versão, não baixa de novo
  nativeState = { status: 'ready', versionName: '1.6.0', progress: 1, localUri: 'file:///cache/updates/sonary-pro-v1.6.0.apk' };
  assert.strictEqual(
    await startBackgroundUpdateDownload(release, {
      silent: true,
      nowMs: t0 + AUTO_DOWNLOAD_RETRY_COOLDOWN_MS + 1,
    }),
    false
  );
  assert.strictEqual(startCalls.length, 2);

  // 5. Após 12h e em estado error, permite nova tentativa silenciosa
  nativeState = { status: 'error', versionName: '1.6.0', progress: 0, error: 'retry' };
  assert.strictEqual(
    await startBackgroundUpdateDownload(release, {
      silent: true,
      nowMs: t0 + AUTO_DOWNLOAD_RETRY_COOLDOWN_MS + 1,
    }),
    true
  );
  assert.strictEqual(startCalls.length, 3);

  // 6. Elegibilidade para instalação silenciosa
  const originalVersion = Platform.Version;
  try {
    Platform.Version = 33;
    assert.strictEqual(
      isEligibleForSilentInstall(release, { silentInstallBlockedVersion: null }, true),
      true
    );
    assert.strictEqual(
      isEligibleForSilentInstall(release, { silentInstallBlockedVersion: null }, false),
      false
    );
    assert.strictEqual(
      isEligibleForSilentInstall(release, { silentInstallBlockedVersion: '1.6.0' }, true),
      false
    );
    assert.strictEqual(
      isEligibleForSilentInstall(release, { silentInstallBlockedVersion: '1.5.0' }, true),
      true
    );
    Platform.Version = 30;
    assert.strictEqual(
      isEligibleForSilentInstall(release, { silentInstallBlockedVersion: null }, true),
      false
    );
  } finally {
    Platform.Version = originalVersion;
  }

  // 7. Ponte de playback e agendamento ocioso
  notifyUpdaterPlaybackActive(true);
  notifyUpdaterPlaybackActive(false);
  assert.deepStrictEqual(playbackCalls, [true, false]);
  assert.strictEqual(await scheduleSilentUpdateInstall(), true);
  assert.strictEqual(scheduleCalls, 1);
});

test('Updater App: AppState background agenda install ocioso, retorno do background checa update e bloqueio da ROM exibe modal 1-toque', async () => {
  const App = require('../App').default;
  const netInfoMock = require('./mocks/netInfoMock');
  const { startNetworkMonitor } = require('../services/networkStatus');
  const originalFetch = global.fetch;

  let fetchCalls = 0;
  let scheduleCalls = 0;
  const silentStarts = [];
  const playbackEvents = [];
  let nativeState = { status: 'idle', progress: 0 };

  global.fetch = async (url) => {
    fetchCalls += 1;
    assert.ok(String(url).endsWith('/releases/latest/download/latest.json'));
    return {
      ok: true,
      status: 200,
      json: async () => ({
        versionName: '1.7.0',
        versionCode: 17,
        apkName: 'sonary-pro-v1.7.0.apk',
        apkUrl: 'https://github.com/appsonary/sonary_app/releases/download/v1.7.0/sonary-pro-v1.7.0.apk',
        sha256: 'f'.repeat(64),
        sizeBytes: 52 * 1024 * 1024,
        releaseNotes: '- Áudio: Nova engine silenciosa',
        releaseUrl: 'https://github.com/appsonary/sonary_app/releases/tag/v1.7.0',
      }),
    };
  };

  NativeModules.SonaryAppUpdater = {
    getInstalledVersion: async () => ({ versionName: '1.0.5', versionCode: 7 }),
    startBackgroundDownload: async (params) => {
      silentStarts.push(params);
      nativeState = {
        status: 'downloading',
        versionName: params.versionName,
        versionCode: params.versionCode,
        apkName: params.apkName,
        apkUrl: params.apkUrl,
        sha256: params.sha256,
        sizeBytes: params.sizeBytes,
        releaseNotes: params.releaseNotes,
        releaseUrl: params.releaseUrl,
        progress: 0.5,
        silentDownload: Boolean(params.silent),
      };
    },
    getDownloadState: async () => nativeState,
    canRequestPackageInstalls: async () => true,
    setPlaybackActive: (active) => {
      playbackEvents.push(active);
    },
    scheduleSilentInstallIfReady: async () => {
      scheduleCalls += 1;
      return true;
    },
  };

  netInfoMock.__emitNetInfoState({ isConnected: true, isInternetReachable: true, type: 'wifi' });
  startNetworkMonitor();
  await global.flushPromises();

  let appTree;
  try {
    await actAsync(async () => {
      appTree = renderer.create(React.createElement(App));
    });
    assert.ok(playbackEvents.length >= 1);

    // Vai para background e volta para active -> dispara checagem leve no AppState e inicia pré-download silencioso em Wi-Fi
    await actAsync(async () => {
      AppState.__emitState('background');
    });
    assert.strictEqual(scheduleCalls, 0);

    await actAsync(async () => {
      AppState.__emitState('active');
    });
    assert.strictEqual(fetchCalls, 1);
    assert.strictEqual(silentStarts.length, 1);
    assert.strictEqual(silentStarts[0].silent, true);
    assert.ok(!getAllText(appTree.root).includes('Atualização disponível'));

    // Download silencioso conclui (ready) e dispositivo é elegível -> NÃO abre modal; ao ir para background, agenda install ocioso
    nativeState = {
      ...nativeState,
      status: 'ready',
      localUri: 'file:///cache/updates/sonary-pro-v1.7.0.apk',
      progress: 1,
      silentDownload: true,
      silentInstallBlockedVersion: null,
    };
    await actAsync(async () => {
      NativeEventEmitter.__emit(UPDATER_DOWNLOAD_EVENT, nativeState);
    });
    assert.ok(!getAllText(appTree.root).includes('Atualização pronta para instalar'));

    await actAsync(async () => {
      AppState.__emitState('background');
    });
    assert.strictEqual(scheduleCalls, 1);

    // Simula ROM/Play Protect retornando STATUS_PENDING_USER_ACTION (marca silentInstallBlockedVersion) -> abre modal 1-toque "Instalar agora"
    nativeState = {
      ...nativeState,
      silentInstallBlockedVersion: '1.7.0',
    };
    await actAsync(async () => {
      AppState.__emitState('active');
      NativeEventEmitter.__emit(UPDATER_DOWNLOAD_EVENT, nativeState);
    });
    const fallbackText = getAllText(appTree.root);
    assert.ok(fallbackText.includes('Atualização pronta para instalar'));
    assert.ok(fallbackText.includes('Instalar agora'));
    assert.ok(!fallbackText.includes('52.0 MB'));
  } finally {
    global.fetch = originalFetch;
    if (appTree) {
      await actAsync(async () => {
        appTree.unmount();
      });
    }
  }
});

test('Updater CNG Plugins & CI: permissões silenciosas Android 12+/14+, InstallReceiver e RELEASE_NOTES no workflow', () => {
  const sampleManifest = `<manifest xmlns:android="http://schemas.android.com/apk/res/android">
  <application android:name=".MainApplication">
  </application>
</manifest>`;
  const patchedManifest = patchAndroidManifestString(sampleManifest);
  assert.ok(patchedManifest.includes('android.permission.UPDATE_PACKAGES_WITHOUT_USER_ACTION'));
  assert.ok(patchedManifest.includes('android.permission.ENFORCE_UPDATE_OWNERSHIP'));
  assert.ok(
    patchedManifest.includes(
      '<receiver android:name="com.sonarypro.app.updater.SonaryUpdaterInstallReceiver" android:exported="false"/>'
    )
  );
  assert.strictEqual(patchAndroidManifestString(patchedManifest), patchedManifest);

  const appJson = JSON.parse(
    fs.readFileSync(path.join(__dirname, '..', 'app.json'), 'utf8')
  );
  const perms = appJson.expo?.android?.permissions || [];
  assert.ok(perms.includes('android.permission.UPDATE_PACKAGES_WITHOUT_USER_ACTION'));
  assert.ok(perms.includes('android.permission.ENFORCE_UPDATE_OWNERSHIP'));

  const releaseYml = fs.readFileSync(
    path.join(__dirname, '..', '.github', 'workflows', 'release.yml'),
    'utf8'
  );
  assert.ok(releaseYml.includes('fetch-depth: 0'));
  assert.ok(releaseYml.includes('RELEASE_NOTES="$RAW_NOTES" node scripts/generate-release-manifest.js'));
});

test('Updater Runtime Fix 1: canAutoDownloadOnCurrentNetwork usa rede unmetered nativa e não grava cooldown se nativo retornar false', async () => {
  // Sem isUnmeteredNetwork nativo: fallback para wifi / ethernet
  assert.strictEqual(await canAutoDownloadOnCurrentNetwork('wifi'), true);
  assert.strictEqual(await canAutoDownloadOnCurrentNetwork('ethernet'), true);
  assert.strictEqual(await canAutoDownloadOnCurrentNetwork('cellular'), false);
  assert.strictEqual(await canAutoDownloadOnCurrentNetwork('vpn'), false);

  let nativeUnmetered = true;
  let nativeStartResult = false;
  const startCalls = [];
  NativeModules.SonaryAppUpdater = {
    isUnmeteredNetwork: async () => nativeUnmetered,
    startBackgroundDownload: async (params) => {
      startCalls.push(params);
      return nativeStartResult;
    },
    getDownloadState: async () => ({ status: 'idle', progress: 0 }),
  };

  // VPN sobre Wi-Fi (fallback 'vpn', nativo unmetered=true) -> permitido
  assert.strictEqual(await canAutoDownloadOnCurrentNetwork('vpn'), true);
  // Wi-Fi roteado/hotspot tarifado (fallback 'wifi', nativo unmetered=false) -> bloqueado
  nativeUnmetered = false;
  assert.strictEqual(await canAutoDownloadOnCurrentNetwork('wifi'), false);

  const release = {
    versionName: '1.8.0',
    versionCode: 18,
    apkName: 'sonary-pro-v1.8.0.apk',
    apkUrl: 'https://github.com/appsonary/sonary_app/releases/download/v1.8.0/sonary-pro-v1.8.0.apk',
    sha256: 'a'.repeat(64),
    sizeBytes: 50 * 1024 * 1024,
    releaseNotes: 'Notas v1.8.0',
    releaseUrl: 'https://github.com/appsonary/sonary_app/releases/tag/v1.8.0',
  };

  const t0 = 1_700_200_000_000;
  // Quando nativo recusa (retorna false), NÃO grava cooldown de 12h no SQLite
  nativeStartResult = false;
  assert.strictEqual(await startBackgroundUpdateDownload(release, { silent: true, nowMs: t0 }), false);
  assert.strictEqual(startCalls.length, 1);

  // Minutos depois, quando o nativo aceitar (retorna true), consegue iniciar e grava o cooldown
  nativeStartResult = true;
  assert.strictEqual(
    await startBackgroundUpdateDownload(release, { silent: true, nowMs: t0 + 60_000 }),
    true
  );
  assert.strictEqual(startCalls.length, 2);

  // Tentativa seguinte dentro de 12h fica bloqueada pelo cooldown gravado
  assert.strictEqual(
    await startBackgroundUpdateDownload(release, { silent: true, nowMs: t0 + 120_000 }),
    false
  );
  assert.strictEqual(startCalls.length, 2);

  // Paridade nativa no plugin Kotlin
  const pluginSrc = fs.readFileSync(path.join(__dirname, '..', 'plugins', 'withAppUpdater.js'), 'utf8');
  assert.ok(pluginSrc.includes('NetworkCapabilities.NET_CAPABILITY_INTERNET'));
  assert.ok(pluginSrc.includes('NetworkCapabilities.NET_CAPABILITY_NOT_METERED'));
  assert.ok(pluginSrc.includes('ExistingWorkPolicy.REPLACE'));
  assert.ok(!pluginSrc.includes('if (silent) ExistingWorkPolicy.KEEP else ExistingWorkPolicy.REPLACE'));
  assert.ok(/if \(!silent\)\s*\{\s*val initialState = SonaryUpdaterState\(/.test(pluginSrc));
});

test('Updater Runtime Fix 2 & 3: playbackService sincroniza PlaybackState headless; Kotlin mantém isPlaybackActive em memória, agenda ao pausar em background e abandona sessões órfãs', async () => {
  const TrackPlayerMod = require('react-native-track-player');
  const TrackPlayer = TrackPlayerMod.default || TrackPlayerMod;
  const { playbackService } = require('../service');
  const playbackEvents = [];

  NativeModules.SonaryAppUpdater = {
    setPlaybackActive: (active) => {
      playbackEvents.push(active);
    },
  };

  await playbackService();
  TrackPlayer.emit(TrackPlayerMod.Event.PlaybackState, { state: TrackPlayerMod.State.Playing });
  TrackPlayer.emit(TrackPlayerMod.Event.PlaybackState, { state: TrackPlayerMod.State.Buffering });
  TrackPlayer.emit(TrackPlayerMod.Event.PlaybackState, { state: TrackPlayerMod.State.Loading });
  TrackPlayer.emit(TrackPlayerMod.Event.PlaybackState, { state: TrackPlayerMod.State.Paused });
  TrackPlayer.emit(TrackPlayerMod.Event.PlaybackState, { state: TrackPlayerMod.State.Stopped });

  assert.deepStrictEqual(playbackEvents, [true, true, true, false, false]);

  const pluginSrc = fs.readFileSync(path.join(__dirname, '..', 'plugins', 'withAppUpdater.js'), 'utf8');
  // Fix 2: isPlaybackActive em memória (SonaryUpdaterEvents), não em SharedPreferences
  assert.ok(pluginSrc.includes('var isPlaybackActive: Boolean = false'));
  assert.ok(!pluginSrc.includes('KEY_PLAYBACK_ACTIVE'));
  assert.ok(pluginSrc.includes('if (SonaryUpdaterEvents.isPlaybackActive) return false'));
  assert.ok(pluginSrc.includes('if (wasActive && !active && !SonaryUpdaterEvents.isUiForeground)'));
  // Fix 3: abandono de sessões órfãs no receiver e antes de createSession
  assert.ok(pluginSrc.includes('intent.getIntExtra(PackageInstaller.EXTRA_SESSION_ID, -1)'));
  assert.ok(pluginSrc.includes('appCtx.packageManager.packageInstaller.abandonSession(sessionId)'));
  assert.ok(pluginSrc.includes('packageInstaller.mySessions.forEach'));
});

test('Updater Runtime Fix 4: UpdateModal não auto-abre instalador ao finalizar pré-download silencioso e commit zero-click exige SHA-256', async () => {
  let installedUri = null;
  NativeModules.SonaryAppUpdater = {
    startBackgroundDownload: async () => true,
    getDownloadState: async () => ({ status: 'idle', progress: 0 }),
    canRequestPackageInstalls: async () => true,
    installApk: async (uri) => {
      installedUri = uri;
    },
  };

  const release = {
    versionName: '1.9.0',
    versionCode: 19,
    apkName: 'sonary-pro-v1.9.0.apk',
    apkUrl: 'https://github.com/appsonary/sonary_app/releases/download/v1.9.0/sonary-pro-v1.9.0.apk',
    sha256: 'b'.repeat(64),
    sizeBytes: 44 * 1024 * 1024,
    releaseNotes: 'Notas v1.9.0',
    releaseUrl: 'https://github.com/appsonary/sonary_app/releases/tag/v1.9.0',
  };

  let tree;
  await actAsync(async () => {
    tree = renderer.create(
      React.createElement(UpdateModal, {
        visible: true,
        installedVersion: { versionName: '1.0.5', versionCode: 7 },
        release,
        onClose: () => {},
      })
    );
  });

  // Pré-download silencioso termina enquanto modal está aberto -> vira "Instalar agora" SEM disparar installApk
  await actAsync(async () => {
    NativeEventEmitter.__emit(UPDATER_DOWNLOAD_EVENT, {
      status: 'ready',
      versionName: '1.9.0',
      localUri: 'file:///cache/updates/sonary-pro-v1.9.0.apk',
      progress: 1,
      silentDownload: true,
    });
  });
  const text = getAllText(tree.root);
  assert.ok(text.includes('Atualização pronta para instalar'));
  assert.ok(text.includes('Instalar agora'));
  assert.strictEqual(installedUri, null);

  // Download manual (silentDownload: false) continua disparando installApk ao concluir
  await actAsync(async () => {
    NativeEventEmitter.__emit(UPDATER_DOWNLOAD_EVENT, {
      status: 'ready',
      versionName: '1.9.0',
      localUri: 'file:///cache/updates/sonary-pro-v1.9.0.apk',
      progress: 1,
      silentDownload: false,
    });
  });
  assert.strictEqual(installedUri, 'file:///cache/updates/sonary-pro-v1.9.0.apk');

  const pluginSrc = fs.readFileSync(path.join(__dirname, '..', 'plugins', 'withAppUpdater.js'), 'utf8');
  assert.ok(pluginSrc.includes('if (state.sha256.isNullOrBlank() || !verifyFileSha256(canonicalApk, state.sha256))'));
});

test('Updater Runtime Fix 5: trocar de 4G/5G para Wi-Fi inicia pré-download silencioso para atualização pendente', async () => {
  const App = require('../App').default;
  const netInfoMock = require('./mocks/netInfoMock');
  const { startNetworkMonitor } = require('../services/networkStatus');

  const cachedRelease = {
    versionName: '1.9.5',
    versionCode: 20,
    apkName: 'sonary-pro-v1.9.5.apk',
    apkUrl: 'https://github.com/appsonary/sonary_app/releases/download/v1.9.5/sonary-pro-v1.9.5.apk',
    sha256: 'c'.repeat(64),
    sizeBytes: 49 * 1024 * 1024,
    releaseNotes: 'Atualização pendente na troca de rede.',
    releaseUrl: 'https://github.com/appsonary/sonary_app/releases/tag/v1.9.5',
  };

  let isUnmetered = false;
  const startCalls = [];
  NativeModules.SonaryAppUpdater = {
    getInstalledVersion: async () => ({ versionName: '1.0.5', versionCode: 7 }),
    isUnmeteredNetwork: async () => isUnmetered,
    startBackgroundDownload: async (params) => {
      startCalls.push(params);
      return true;
    },
    getDownloadState: async () => ({ status: 'idle', progress: 0 }),
    canRequestPackageInstalls: async () => true,
  };

  await saveCachedAvailableUpdate(cachedRelease);

  // Inicia no 4G/5G (tarifado): não faz pré-download silencioso
  netInfoMock.__emitNetInfoState({ isConnected: true, isInternetReachable: true, type: 'cellular' });
  startNetworkMonitor();
  await global.flushPromises();

  let appTree;
  try {
    await actAsync(async () => {
      appTree = renderer.create(React.createElement(App));
    });
    assert.strictEqual(startCalls.length, 0);

    // Usuário entra no Wi-Fi não-tarifado -> dispara pré-download silencioso automaticamente
    isUnmetered = true;
    await actAsync(async () => {
      netInfoMock.__emitNetInfoState({ isConnected: true, isInternetReachable: true, type: 'wifi' });
    });
    assert.strictEqual(startCalls.length, 1);
    assert.strictEqual(startCalls[0].silent, true);
    assert.strictEqual(startCalls[0].versionName, '1.9.5');
  } finally {
    if (appTree) {
      await actAsync(async () => {
        appTree.unmount();
      });
    }
  }
});

test('Updater Silent Notification: download silencioso exibe notificação silenciosa de progresso e cancela ao encerrar', () => {
  const pluginSrc = fs.readFileSync(
    path.join(__dirname, '..', 'plugins', 'withAppUpdater.js'),
    'utf8'
  );
  const workerStart = pluginSrc.indexOf("'SonaryUpdaterWorker.kt':");
  const workerEnd = pluginSrc.indexOf("'SonaryUpdaterInstaller.kt':");
  assert.ok(workerStart > -1 && workerEnd > workerStart);
  const workerSrc = pluginSrc.slice(workerStart, workerEnd);

  // Inicia e atualiza notificação silenciosa de progresso mesmo quando silent=true
  assert.ok(
    workerSrc.includes('trySetForegroundSafely(buildProgressForegroundInfo(titleLabel, 0, true))')
  );
  assert.ok(!/if\s*\(!silent\)\s*\{\s*trySetForegroundSafely/.test(workerSrc));
  assert.ok(!/if\s*\(!silent\s*&&\s*pct\s*!=\s*lastPct\)/.test(workerSrc));
  assert.ok(workerSrc.includes('if (pct != lastPct)'));

  // Notificação continua silenciosa (sem som/vibração/popup) e sempre limpa NOTIFICATION_ID no finally
  assert.ok(workerSrc.includes('NotificationManager.IMPORTANCE_LOW'));
  assert.ok(workerSrc.includes('.setSilent(true)'));
  assert.ok(workerSrc.includes('.setOnlyAlertOnce(true)'));
  assert.ok(
    /finally\s*\{[\s\S]*notificationManager\.cancel\(NOTIFICATION_ID\)[\s\S]*SonaryUpdaterEvents\.isWorkerRunning = false/.test(
      workerSrc
    )
  );
});

test('Updater Brecha 1 & 7: isEligibleForSilentInstall exige sha256 e respeita SILENT_INSTALL_GRACE_MS', () => {
  assert.strictEqual(SILENT_INSTALL_GRACE_MS, 10 * 60 * 1000);
  NativeModules.SonaryAppUpdater = {
    startBackgroundDownload: async () => true,
  };

  const originalVersion = Platform.Version;
  const now = 1_700_500_000_000;
  try {
    Platform.Version = 33;

    // Sem sha256 em release nem downloadState (ex.: fallback da API REST do GitHub) -> false
    assert.strictEqual(
      isEligibleForSilentInstall(
        { versionName: '2.0.0', sha256: null },
        { silentInstallBlockedVersion: null, sha256: null, updatedAt: now - 1000 },
        true,
        now
      ),
      false
    );

    // Com sha256 válido no downloadState e dentro do prazo de 10 min -> true
    assert.strictEqual(
      isEligibleForSilentInstall(
        { versionName: '2.0.0', sha256: null },
        {
          silentInstallBlockedVersion: null,
          sha256: 'a'.repeat(64),
          updatedAt: now - (SILENT_INSTALL_GRACE_MS - 1000),
        },
        true,
        now
      ),
      true
    );

    // Exatamente no limite ou além de SILENT_INSTALL_GRACE_MS -> false
    assert.strictEqual(
      isEligibleForSilentInstall(
        { versionName: '2.0.0', sha256: 'a'.repeat(64) },
        {
          silentInstallBlockedVersion: null,
          updatedAt: now - SILENT_INSTALL_GRACE_MS,
        },
        true,
        now
      ),
      false
    );

    // updatedAt = 0 ou ausente (compatibilidade legada) + sha256 válido -> true
    assert.strictEqual(
      isEligibleForSilentInstall(
        { versionName: '2.0.0', sha256: 'b'.repeat(64) },
        { silentInstallBlockedVersion: null, updatedAt: 0 },
        true,
        now
      ),
      true
    );
  } finally {
    Platform.Version = originalVersion;
  }
});

test('Updater Brecha 3 & 1: retorno do background dentro do throttle abre UpdateModal em bloqueio da ROM ou prazo vencido (e timer de foreground reavalia)', async () => {
  const App = require('../App').default;
  const netInfoMock = require('./mocks/netInfoMock');
  const { startNetworkMonitor } = require('../services/networkStatus');
  const { setAppSetting } = require('../services/database');
  const originalFetch = global.fetch;

  // Ativa throttle de 15 min para garantir que runAutoUpdateCheck retorne 'throttled'
  await setAppSetting('updater_last_check_at', String(Date.now()));
  let fetchCalls = 0;
  global.fetch = async () => {
    fetchCalls += 1;
    return { ok: false, status: 500, json: async () => ({}) };
  };

  let nativeState = { status: 'idle', progress: 0 };
  NativeModules.SonaryAppUpdater = {
    getInstalledVersion: async () => ({ versionName: '1.0.5', versionCode: 7 }),
    startBackgroundDownload: async () => true,
    getDownloadState: async () => nativeState,
    canRequestPackageInstalls: async () => true,
    scheduleSilentInstallIfReady: async () => true,
  };

  netInfoMock.__emitNetInfoState({ isConnected: true, isInternetReachable: true, type: 'wifi' });
  startNetworkMonitor();
  await global.flushPromises();

  // Caso A: retorna do background com status ready + silentInstallBlockedVersion marcado
  let treeA;
  try {
    await actAsync(async () => {
      treeA = renderer.create(React.createElement(App));
    });
    assert.ok(!getAllText(treeA.root).includes('Atualização pronta para instalar'));

    await actAsync(async () => {
      AppState.__emitState('background');
    });

    // Enquanto em background, APK ficou ready e a ROM bloqueou instalação silenciosa (sem emitir evento para JS)
    nativeState = {
      status: 'ready',
      versionName: '2.1.0',
      versionCode: 21,
      apkName: 'sonary-pro-v2.1.0.apk',
      apkUrl: 'https://github.com/appsonary/sonary_app/releases/download/v2.1.0/sonary-pro-v2.1.0.apk',
      sha256: 'c'.repeat(64),
      localUri: 'file:///cache/updates/sonary-pro-v2.1.0.apk',
      progress: 1,
      silentDownload: true,
      silentInstallBlockedVersion: '2.1.0',
      updatedAt: Date.now(),
    };

    await actAsync(async () => {
      AppState.__emitState('active');
    });

    assert.strictEqual(fetchCalls, 0);
    const textA = getAllText(treeA.root);
    assert.ok(textA.includes('Atualização pronta para instalar'));
    assert.ok(textA.includes('Instalar agora'));
    assert.ok(textA.includes('v2.1.0'));
  } finally {
    if (treeA) {
      await actAsync(async () => {
        treeA.unmount();
      });
    }
  }

  // Caso B: retorna do background com status ready e prazo SILENT_INSTALL_GRACE_MS expirado
  nativeState = { status: 'idle', progress: 0 };
  let treeB;
  try {
    await actAsync(async () => {
      treeB = renderer.create(React.createElement(App));
    });
    await actAsync(async () => {
      AppState.__emitState('background');
    });

    nativeState = {
      status: 'ready',
      versionName: '2.2.0',
      versionCode: 22,
      apkName: 'sonary-pro-v2.2.0.apk',
      apkUrl: 'https://github.com/appsonary/sonary_app/releases/download/v2.2.0/sonary-pro-v2.2.0.apk',
      sha256: 'd'.repeat(64),
      localUri: 'file:///cache/updates/sonary-pro-v2.2.0.apk',
      progress: 1,
      silentDownload: true,
      silentInstallBlockedVersion: null,
      updatedAt: Date.now() - SILENT_INSTALL_GRACE_MS - 5000,
    };

    await actAsync(async () => {
      AppState.__emitState('active');
    });

    assert.strictEqual(fetchCalls, 0);
    const textB = getAllText(treeB.root);
    assert.ok(textB.includes('Atualização pronta para instalar'));
    assert.ok(textB.includes('Instalar agora'));
    assert.ok(textB.includes('v2.2.0'));
  } finally {
    if (treeB) {
      await actAsync(async () => {
        treeB.unmount();
      });
    }
  }

  // Caso C: APK fica ready dentro do prazo em foreground -> agenda timer de prazo curto -> ao expirar, abre UpdateModal
  const originalSetTimeout = global.setTimeout;
  const originalDateNow = Date.now;
  let fakeNow = 1_700_800_000_000;
  Date.now = () => fakeNow;
  const expectedGraceDelay = SILENT_INSTALL_GRACE_MS - 2 * 60 * 1000;
  const graceTimers = [];
  global.setTimeout = (fn, delay, ...args) => {
    if (delay === expectedGraceDelay) {
      graceTimers.push({ delay, run: () => fn(...args) });
      return { unref() {} };
    }
    return originalSetTimeout(fn, delay, ...args);
  };

  nativeState = {
    status: 'ready',
    versionName: '2.2.5',
    versionCode: 23,
    apkName: 'sonary-pro-v2.2.5.apk',
    apkUrl: 'https://github.com/appsonary/sonary_app/releases/download/v2.2.5/sonary-pro-v2.2.5.apk',
    sha256: 'd'.repeat(64),
    localUri: 'file:///cache/updates/sonary-pro-v2.2.5.apk',
    progress: 1,
    silentDownload: true,
    silentInstallBlockedVersion: null,
    updatedAt: fakeNow - 2 * 60 * 1000,
  };

  let treeC;
  try {
    await actAsync(async () => {
      treeC = renderer.create(React.createElement(App));
    });
    assert.ok(!getAllText(treeC.root).includes('Atualização pronta para instalar'));
    assert.strictEqual(graceTimers.length, 1);
    assert.strictEqual(graceTimers[0].delay, SILENT_INSTALL_GRACE_MS - 2 * 60 * 1000);

    // Avança o relógio além do prazo e dispara o timer de foreground
    fakeNow += SILENT_INSTALL_GRACE_MS;
    await actAsync(async () => {
      graceTimers[0].run();
    });

    const textC = getAllText(treeC.root);
    assert.ok(textC.includes('Atualização pronta para instalar'));
    assert.ok(textC.includes('Instalar agora'));
    assert.ok(textC.includes('v2.2.5'));
  } finally {
    Date.now = originalDateNow;
    global.setTimeout = originalSetTimeout;
    global.fetch = originalFetch;
    if (treeC) {
      await actAsync(async () => {
        treeC.unmount();
      });
    }
  }
});

test('Updater Brecha 4: handleDetectedUpdate abre UpdateModal quando download silencioso retorna false (ex.: cooldown de 12h)', async () => {
  const App = require('../App').default;
  const netInfoMock = require('./mocks/netInfoMock');
  const { startNetworkMonitor } = require('../services/networkStatus');
  const { setAppSetting } = require('../services/database');

  const release = {
    versionName: '2.3.0',
    versionCode: 23,
    apkName: 'sonary-pro-v2.3.0.apk',
    apkUrl: 'https://github.com/appsonary/sonary_app/releases/download/v2.3.0/sonary-pro-v2.3.0.apk',
    sha256: 'e'.repeat(64),
    sizeBytes: 42 * 1024 * 1024,
    releaseNotes: 'Cooldown ativo deve abrir modal.',
    releaseUrl: 'https://github.com/appsonary/sonary_app/releases/tag/v2.3.0',
  };
  await saveCachedAvailableUpdate(release);
  await setAppSetting(
    'updater_auto_download_attempt',
    JSON.stringify({ versionName: '2.3.0', attemptedAt: Date.now() - 60_000 })
  );

  let startCalls = 0;
  NativeModules.SonaryAppUpdater = {
    getInstalledVersion: async () => ({ versionName: '1.0.5', versionCode: 7 }),
    isUnmeteredNetwork: async () => true,
    startBackgroundDownload: async () => {
      startCalls += 1;
      return true;
    },
    getDownloadState: async () => ({ status: 'idle', progress: 0 }),
    canRequestPackageInstalls: async () => true,
  };

  netInfoMock.__emitNetInfoState({ isConnected: true, isInternetReachable: true, type: 'wifi' });
  startNetworkMonitor();
  await global.flushPromises();

  let appTree;
  try {
    await actAsync(async () => {
      appTree = renderer.create(React.createElement(App));
    });
    assert.strictEqual(startCalls, 0);
    const text = getAllText(appTree.root);
    assert.ok(text.includes('Atualização disponível'));
    assert.ok(text.includes('v2.3.0'));
  } finally {
    if (appTree) {
      await actAsync(async () => {
        appTree.unmount();
      });
    }
  }
});

test('Updater Brecha 5: prompt pendente cancelado durante download não queima prompt ready e transição 4G -> Wi-Fi ready avisa uma vez', async () => {
  const App = require('../App').default;
  const netInfoMock = require('./mocks/netInfoMock');
  const { startNetworkMonitor } = require('../services/networkStatus');

  const release = {
    versionName: '2.4.0',
    versionCode: 24,
    apkName: 'sonary-pro-v2.4.0.apk',
    apkUrl: 'https://github.com/appsonary/sonary_app/releases/download/v2.4.0/sonary-pro-v2.4.0.apk',
    sha256: 'f'.repeat(64),
    sizeBytes: 45 * 1024 * 1024,
    releaseNotes: 'Transição de estágio available -> ready.',
    releaseUrl: 'https://github.com/appsonary/sonary_app/releases/tag/v2.4.0',
  };
  await saveCachedAvailableUpdate(release);

  let isUnmetered = false;
  let nativeState = { status: 'idle', progress: 0 };
  NativeModules.SonaryAppUpdater = {
    getInstalledVersion: async () => ({ versionName: '1.0.5', versionCode: 7 }),
    isUnmeteredNetwork: async () => isUnmetered,
    startBackgroundDownload: async (params) => {
      nativeState = {
        status: 'downloading',
        versionName: params.versionName,
        versionCode: params.versionCode,
        apkName: params.apkName,
        apkUrl: params.apkUrl,
        sha256: params.sha256,
        sizeBytes: params.sizeBytes,
        releaseNotes: params.releaseNotes,
        releaseUrl: params.releaseUrl,
        progress: 0.25,
        silentDownload: Boolean(params.silent),
      };
      return true;
    },
    getDownloadState: async () => nativeState,
    canRequestPackageInstalls: async () => false,
  };

  // Parte 1: Usuário vê o modal no 4G (available), dispensa, entra no Wi-Fi (baixa) -> ao ficar ready, modal reabre em "Instalar agora"
  netInfoMock.__emitNetInfoState({ isConnected: true, isInternetReachable: true, type: 'cellular' });
  startNetworkMonitor();
  await global.flushPromises();

  let tree1;
  try {
    await actAsync(async () => {
      tree1 = renderer.create(React.createElement(App));
    });
    assert.ok(getAllText(tree1.root).includes('Atualização disponível'));

    // Dispensa o modal de "available"
    const laterBtn = findButtonByText(tree1.root, 'Lembrar mais tarde');
    assert.ok(laterBtn, 'Botão Lembrar mais tarde deve existir');
    await actAsync(async () => {
      laterBtn.props.onPress();
    });
    assert.ok(!getAllText(tree1.root).includes('Atualização disponível'));

    // Entra no Wi-Fi -> dispara pré-download silencioso
    isUnmetered = true;
    await actAsync(async () => {
      netInfoMock.__emitNetInfoState({ isConnected: true, isInternetReachable: true, type: 'wifi' });
    });
    assert.strictEqual(nativeState.status, 'downloading');

    // Download termina -> ready (canInstall=false para cair direto no modal 1-toque) -> abre modal em "Instalar agora"
    nativeState = {
      ...nativeState,
      status: 'ready',
      localUri: 'file:///cache/updates/sonary-pro-v2.4.0.apk',
      progress: 1,
      silentDownload: true,
      updatedAt: Date.now(),
    };
    await actAsync(async () => {
      NativeEventEmitter.__emit(UPDATER_DOWNLOAD_EVENT, nativeState);
    });
    const readyText = getAllText(tree1.root);
    assert.ok(readyText.includes('Atualização pronta para instalar'));
    assert.ok(readyText.includes('Instalar agora'));
  } finally {
    if (tree1) {
      await actAsync(async () => {
        tree1.unmount();
      });
    }
  }

  // Parte 2: pendingAutoUpdatePrompt cancelado porque outro modal fechou durante downloading NÃO queima prompt ready
  const originalFetch = global.fetch;
  const originalSetTimeout = global.setTimeout;
  const scheduledChecks = [];
  global.setTimeout = (fn, delay, ...args) => {
    if (delay === 3500) {
      scheduledChecks.push(() => fn(...args));
      return { unref() {} };
    }
    return originalSetTimeout(fn, delay, ...args);
  };
  await clearCachedAvailableUpdate();
  isUnmetered = false;
  nativeState = { status: 'idle', progress: 0 };
  global.fetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      ...release,
      versionName: '2.5.0',
      versionCode: 25,
      apkName: 'sonary-pro-v2.5.0.apk',
      apkUrl: 'https://github.com/appsonary/sonary_app/releases/download/v2.5.0/sonary-pro-v2.5.0.apk',
    }),
  });
  netInfoMock.__emitNetInfoState({ isConnected: true, isInternetReachable: true, type: 'cellular' });

  let tree2;
  try {
    await actAsync(async () => {
      tree2 = renderer.create(React.createElement(App));
    });

    // Abre menu lateral antes da detecção -> prompt fica enfileirado em pendingAutoUpdatePrompt
    const menuBtn = tree2.root.find(
      (n) => n.type === 'TouchableOpacity' && n.props.accessibilityLabel === 'Abrir menu'
    );
    await actAsync(async () => {
      menuBtn.props.onPress();
    });
    assert.strictEqual(scheduledChecks.length, 1);
    await actAsync(async () => {
      scheduledChecks[0]();
    });
    assert.ok(!getAllText(tree2.root).includes('Atualização disponível'));

    // Download começa enquanto o menu lateral ainda está aberto
    nativeState = {
      status: 'downloading',
      versionName: '2.5.0',
      versionCode: 25,
      apkName: 'sonary-pro-v2.5.0.apk',
      apkUrl: 'https://github.com/appsonary/sonary_app/releases/download/v2.5.0/sonary-pro-v2.5.0.apk',
      sha256: 'f'.repeat(64),
      progress: 0.4,
      silentDownload: true,
    };
    await actAsync(async () => {
      NativeEventEmitter.__emit(UPDATER_DOWNLOAD_EVENT, nativeState);
    });

    // Usuário fecha menu lateral durante downloading -> pendência é limpa SEM queimar o prompt de ready
    const closeDrawerBtn = tree2.root.find(
      (n) => n.type === 'TouchableOpacity' && n.props.accessibilityLabel === 'Fechar menu'
    );
    await actAsync(async () => {
      closeDrawerBtn.props.onPress();
    });
    assert.ok(!getAllText(tree2.root).includes('Atualização disponível'));

    // Download conclui -> abre UpdateModal em "Instalar agora"
    nativeState = {
      ...nativeState,
      status: 'ready',
      localUri: 'file:///cache/updates/sonary-pro-v2.5.0.apk',
      progress: 1,
      updatedAt: Date.now(),
    };
    await actAsync(async () => {
      NativeEventEmitter.__emit(UPDATER_DOWNLOAD_EVENT, nativeState);
    });
    const text2 = getAllText(tree2.root);
    assert.ok(text2.includes('Atualização pronta para instalar'));
    assert.ok(text2.includes('v2.5.0'));
  } finally {
    global.setTimeout = originalSetTimeout;
    global.fetch = originalFetch;
    if (tree2) {
      await actAsync(async () => {
        tree2.unmount();
      });
    }
  }
});

test('Updater Brecha 6: download manual minimizado reabre UpdateModal ao concluir e erro em download silencioso avisa usuário', async () => {
  const App = require('../App').default;
  const netInfoMock = require('./mocks/netInfoMock');
  const { startNetworkMonitor } = require('../services/networkStatus');

  let nativeState = { status: 'idle', progress: 0 };
  NativeModules.SonaryAppUpdater = {
    getInstalledVersion: async () => ({ versionName: '1.0.5', versionCode: 7 }),
    startBackgroundDownload: async () => true,
    getDownloadState: async () => nativeState,
    canRequestPackageInstalls: async () => true,
    installApk: async () => {},
  };

  netInfoMock.__emitNetInfoState({ isConnected: true, isInternetReachable: true, type: 'wifi' });
  startNetworkMonitor();
  await global.flushPromises();

  // Caso A: download manual (silentDownload: false) em andamento com modal fechado -> termina ready em foreground -> reabre UpdateModal
  nativeState = {
    status: 'downloading',
    versionName: '2.6.0',
    versionCode: 26,
    apkName: 'sonary-pro-v2.6.0.apk',
    apkUrl: 'https://github.com/appsonary/sonary_app/releases/download/v2.6.0/sonary-pro-v2.6.0.apk',
    sha256: 'a'.repeat(64),
    progress: 0.6,
    silentDownload: false,
  };
  let treeA;
  try {
    await actAsync(async () => {
      treeA = renderer.create(React.createElement(App));
    });
    assert.ok(!getAllText(treeA.root).includes('Atualização pronta para instalar'));

    nativeState = {
      ...nativeState,
      status: 'ready',
      localUri: 'file:///cache/updates/sonary-pro-v2.6.0.apk',
      progress: 1,
      silentDownload: false,
      updatedAt: Date.now(),
    };
    await actAsync(async () => {
      NativeEventEmitter.__emit(UPDATER_DOWNLOAD_EVENT, nativeState);
    });
    const textA = getAllText(treeA.root);
    assert.ok(textA.includes('Atualização pronta para instalar'));
    assert.ok(textA.includes('v2.6.0'));
  } finally {
    if (treeA) {
      await actAsync(async () => {
        treeA.unmount();
      });
    }
  }

  // Caso B: download silencioso termina com status error -> abre UpdateModal para permitir tentativa manual
  nativeState = {
    status: 'downloading',
    versionName: '2.7.0',
    versionCode: 27,
    apkName: 'sonary-pro-v2.7.0.apk',
    apkUrl: 'https://github.com/appsonary/sonary_app/releases/download/v2.7.0/sonary-pro-v2.7.0.apk',
    sha256: 'b'.repeat(64),
    progress: 0.3,
    silentDownload: true,
  };
  let treeB;
  try {
    await actAsync(async () => {
      treeB = renderer.create(React.createElement(App));
    });
    assert.ok(!getAllText(treeB.root).includes('v2.7.0'));

    nativeState = {
      ...nativeState,
      status: 'error',
      error: 'Falha HTTP 502',
      silentDownload: true,
      updatedAt: Date.now(),
    };
    await actAsync(async () => {
      NativeEventEmitter.__emit(UPDATER_DOWNLOAD_EVENT, nativeState);
    });
    const textB = getAllText(treeB.root);
    assert.ok(textB.includes('v2.7.0'));
    assert.ok(textB.includes('Falha HTTP 502'));
  } finally {
    if (treeB) {
      await actAsync(async () => {
        treeB.unmount();
      });
    }
  }
});

test('Updater Brecha 1, 2 & 7 (Kotlin): plugin valida sha256/prazo, limita retries com fallback obrigatório e limpa cooldown na evicção do cache', () => {
  const pluginSrc = fs.readFileSync(
    path.join(__dirname, '..', 'plugins', 'withAppUpdater.js'),
    'utf8'
  );

  // 1. Prazo curto e validação de sha256 em SonaryUpdaterInstaller
  const installerStart = pluginSrc.indexOf("'SonaryUpdaterInstaller.kt':");
  const idleWorkerStart = pluginSrc.indexOf("'SonaryUpdaterIdleInstallWorker.kt':");
  const moduleStart = pluginSrc.indexOf("'SonaryUpdaterModule.kt':");
  assert.ok(installerStart > -1 && idleWorkerStart > installerStart && moduleStart > idleWorkerStart);

  const installerSrc = pluginSrc.slice(installerStart, idleWorkerStart);
  assert.ok(installerSrc.includes('const val SILENT_INSTALL_GRACE_MS = 10L * 60L * 1000L'));
  assert.ok(installerSrc.includes('if (state.sha256.isNullOrBlank()) return false'));
  assert.ok(
    installerSrc.includes('if (state.updatedAt > 0L && (nowMs - state.updatedAt) >= SILENT_INSTALL_GRACE_MS) return false')
  );

  // 2. SonaryUpdaterIdleInstallWorker: backoff LINEAR de 3 min, MAX_RETRY_ATTEMPTS = 3 e fallback obrigatório protegido
  const idleWorkerSrc = pluginSrc.slice(idleWorkerStart, moduleStart);
  assert.ok(idleWorkerSrc.includes('private const val MAX_RETRY_ATTEMPTS = 3'));
  assert.ok(idleWorkerSrc.includes('setBackoffCriteria(BackoffPolicy.LINEAR, 3L, TimeUnit.MINUTES)'));
  assert.ok(idleWorkerSrc.includes('runAttemptCount >= MAX_RETRY_ATTEMPTS'));
  assert.ok(!idleWorkerSrc.includes('graceExpired'));
  assert.ok(idleWorkerSrc.includes('if (updated.status == "ready")'));
  assert.ok(idleWorkerSrc.includes('store.setSilentInstallBlockedVersion(state.versionName)'));
  assert.ok(idleWorkerSrc.includes('SonaryUpdaterEvents.emitState(updated)'));
  assert.ok(idleWorkerSrc.includes('SonaryUpdaterInstaller.postReadyNotification(applicationContext, state.versionName)'));

  // 3. Limpeza de lastAutoAttempt e flag cacheEvicted na evicção de cache em getDownloadState + helper clearAutoAttempt no StateStore
  assert.ok(pluginSrc.includes('fun clearAutoAttempt()'));
  const moduleSrc = pluginSrc.slice(moduleStart);
  assert.ok(/if \(!exists\)\s*\{\s*store\.clear\(\)\s*store\.clearAutoAttempt\(\)/.test(moduleSrc));
  assert.ok(moduleSrc.includes('putBoolean("cacheEvicted", true)'));
});

test('Updater FIX-01: download manual (silentDownload: false) pronto em background abre UpdateModal imediatamente ao voltar para active', async () => {
  const App = require('../App').default;
  const netInfoMock = require('./mocks/netInfoMock');
  const { startNetworkMonitor } = require('../services/networkStatus');
  const { setAppSetting } = require('../services/database');
  const originalVersion = Platform.Version;

  await setAppSetting('updater_last_check_at', String(Date.now()));
  let nativeState = { status: 'idle', progress: 0 };
  NativeModules.SonaryAppUpdater = {
    getInstalledVersion: async () => ({ versionName: '1.0.5', versionCode: 7 }),
    startBackgroundDownload: async () => true,
    getDownloadState: async () => nativeState,
    canRequestPackageInstalls: async () => true,
    scheduleSilentInstallIfReady: async () => true,
  };

  netInfoMock.__emitNetInfoState({ isConnected: true, isInternetReachable: true, type: 'wifi' });
  startNetworkMonitor();
  await global.flushPromises();

  let appTree;
  try {
    Platform.Version = 33;
    await actAsync(async () => {
      appTree = renderer.create(React.createElement(App));
    });

    await actAsync(async () => {
      AppState.__emitState('background');
    });

    // Download manual conclui em background dentro da janela de 10 min com sha256 válido e permissão ativa
    nativeState = {
      status: 'ready',
      versionName: '2.8.0',
      versionCode: 28,
      apkName: 'sonary-pro-v2.8.0.apk',
      apkUrl: 'https://github.com/appsonary/sonary_app/releases/download/v2.8.0/sonary-pro-v2.8.0.apk',
      sha256: 'c'.repeat(64),
      localUri: 'file:///cache/updates/sonary-pro-v2.8.0.apk',
      progress: 1,
      silentDownload: false,
      silentInstallBlockedVersion: null,
      updatedAt: Date.now(),
    };

    await actAsync(async () => {
      AppState.__emitState('active');
    });

    const text = getAllText(appTree.root);
    assert.ok(text.includes('Atualização pronta para instalar'));
    assert.ok(text.includes('Instalar agora'));
    assert.ok(text.includes('v2.8.0'));
  } finally {
    Platform.Version = originalVersion;
    if (appTree) {
      await actAsync(async () => {
        appTree.unmount();
      });
    }
  }
});

test('Updater FIX-02: getUpdateDownloadState limpa cooldown de 12h no SQLite quando nativo sinaliza cacheEvicted', async () => {
  const { setAppSetting } = require('../services/database');
  const now = 1_700_900_000_000;
  const release = {
    versionName: '2.9.0',
    versionCode: 29,
    apkName: 'sonary-pro-v2.9.0.apk',
    apkUrl: 'https://github.com/appsonary/sonary_app/releases/download/v2.9.0/sonary-pro-v2.9.0.apk',
    sha256: 'd'.repeat(64),
    sizeBytes: 48 * 1024 * 1024,
    releaseNotes: 'Re-download após evicção de cache.',
    releaseUrl: 'https://github.com/appsonary/sonary_app/releases/tag/v2.9.0',
  };

  // Grava cooldown recente (< 12h) no SQLite
  await setAppSetting(
    'updater_auto_download_attempt',
    JSON.stringify({ versionName: '2.9.0', attemptedAt: now - 60_000 })
  );

  let nativeDownloadState = { status: 'idle', progress: 0 };
  const startCalls = [];
  NativeModules.SonaryAppUpdater = {
    getDownloadState: async () => nativeDownloadState,
    startBackgroundDownload: async (params) => {
      startCalls.push(params);
      return true;
    },
  };

  // Sem evicção, cooldown bloqueia o pré-download silencioso
  assert.strictEqual(
    await startBackgroundUpdateDownload(release, { silent: true, nowMs: now }),
    false
  );
  assert.strictEqual(startCalls.length, 0);

  // Nativo reporta cacheEvicted: true -> getUpdateDownloadState limpa cooldown do SQLite
  nativeDownloadState = { status: 'idle', cacheEvicted: true };
  const state = await getUpdateDownloadState();
  assert.strictEqual(state.status, 'idle');

  // Re-download silencioso volta a ser permitido imediatamente
  nativeDownloadState = { status: 'idle', progress: 0 };
  assert.strictEqual(
    await startBackgroundUpdateDownload(release, { silent: true, nowMs: now }),
    true
  );
  assert.strictEqual(startCalls.length, 1);
  assert.strictEqual(startCalls[0].versionName, '2.9.0');
});
