// tests/settings_dev_mode.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const React = require('react');
const renderer = require('react-test-renderer');
const App = require('../App').default;
const { SettingsModal } = require('../components/SettingsModal');
const { UpdateModal } = require('../components/UpdateModal');
const { initDatabase, getAppSetting } = require('../services/database');
const {
  DEV_MODE_PASSKEY,
  DEV_MODE_SETTING_KEY,
  disableDevMode,
  enableDevModeWithPasskey,
  hydrateDevMode,
  isDevModeEnabled,
  resetDevModeForTest,
  subscribeDevMode,
  verifyDevModePasskey,
} = require('../services/devMode');
const { actAsync, getAllText, resetAllMocks } = require('./helpers/testUtils');

test.beforeEach(async () => {
  resetAllMocks();
  await initDatabase();
});

test('devMode service: defaults to OFF, validates passkey "dev", persists in SQLite, and hydrates across restarts', async () => {
  assert.strictEqual(DEV_MODE_PASSKEY, 'dev');
  assert.strictEqual(isDevModeEnabled(), false);
  assert.strictEqual(await hydrateDevMode(), false);

  const notifications = [];
  const unsub = subscribeDevMode((val) => notifications.push(val));

  try {
    // Reject invalid keys without mutating state or SQLite
    assert.strictEqual(verifyDevModePasskey(''), false);
    assert.strictEqual(verifyDevModePasskey('DEV'), false);
    assert.strictEqual(verifyDevModePasskey('dev123'), false);
    assert.strictEqual(await enableDevModeWithPasskey('wrong'), false);
    assert.strictEqual(isDevModeEnabled(), false);
    assert.strictEqual(await getAppSetting(DEV_MODE_SETTING_KEY), null);
    assert.deepStrictEqual(notifications, []);

    // Accept exact "dev" (with whitespace trimming)
    assert.strictEqual(verifyDevModePasskey('dev'), true);
    assert.strictEqual(verifyDevModePasskey('  dev  '), true);
    assert.strictEqual(await enableDevModeWithPasskey('  dev '), true);
    assert.strictEqual(isDevModeEnabled(), true);
    assert.strictEqual(await getAppSetting(DEV_MODE_SETTING_KEY), '1');
    assert.deepStrictEqual(notifications, [true]);

    // Simulate cold start (memory reset, SQLite preserved) -> hydrateDevMode restores ON
    unsub();
    resetDevModeForTest();
    assert.strictEqual(isDevModeEnabled(), false);
    assert.strictEqual(await hydrateDevMode(), true);
    assert.strictEqual(isDevModeEnabled(), true);

    // Disable persists '0' and stays OFF after hydration
    await disableDevMode();
    assert.strictEqual(isDevModeEnabled(), false);
    assert.strictEqual(await getAppSetting(DEV_MODE_SETTING_KEY), '0');

    resetDevModeForTest();
    assert.strictEqual(await hydrateDevMode(), false);
    assert.strictEqual(isDevModeEnabled(), false);
  } finally {
    unsub();
  }
});

test('SettingsModal: bottom sheet toggle prompts inline passkey "dev", rejects wrong key, unlocks Dev Menu shortcut, and disables without key', async () => {
  const toasts = [];
  let openedDevMenuCount = 0;
  let closedCount = 0;

  let tree;
  await actAsync(async () => {
    tree = renderer.create(
      React.createElement(SettingsModal, {
        visible: true,
        onClose: () => {
          closedCount += 1;
        },
        onOpenDevMenu: () => {
          openedDevMenuCount += 1;
        },
        onShowToast: (msg, variant) => {
          toasts.push({ msg, variant });
        },
      })
    );
  });

  const root = tree.root;
  assert.ok(root.findByProps({ testID: 'settings-modal-sheet' }));
  assert.ok(getAllText(root).includes('Configurações'));
  assert.ok(getAllText(root).includes('Modo Desenvolvedor'));

  const toggle = root.findByProps({ testID: 'settings-dev-mode-toggle' });
  assert.strictEqual(toggle.props.accessibilityState.checked, false);
  assert.strictEqual(
    root.findAll((n) => n.props && n.props.testID === 'settings-dev-passkey-box').length,
    0,
    'Passkey box must be hidden initially'
  );
  assert.strictEqual(
    root.findAll((n) => n.props && n.props.testID === 'settings-open-dev-menu-btn').length,
    0,
    'Abrir Menu Dev shortcut must be hidden when OFF'
  );

  // Tap toggle OFF -> opens inline passkey prompt
  await actAsync(async () => {
    toggle.props.onPress();
  });
  assert.ok(root.findByProps({ testID: 'settings-dev-passkey-box' }));
  const input = root.findByProps({ testID: 'settings-dev-passkey-input' });
  assert.strictEqual(input.props.secureTextEntry, true);

  // Wrong passkey -> shows inline error and keeps flag OFF
  await actAsync(async () => {
    input.props.onChangeText('errada');
  });
  const confirmBtn = root.findByProps({ testID: 'settings-dev-passkey-confirm' });
  await actAsync(async () => {
    await confirmBtn.props.onPress();
  });
  assert.strictEqual(isDevModeEnabled(), false);
  const errorNode = root.findByProps({ testID: 'settings-dev-passkey-error' });
  assert.ok(getAllText(errorNode).includes('Chave incorreta'));

  // Typing clears inline error; valid passkey "dev" activates flag
  await actAsync(async () => {
    root.findByProps({ testID: 'settings-dev-passkey-input' }).props.onChangeText('dev');
  });
  assert.strictEqual(
    root.findAll((n) => n.props && n.props.testID === 'settings-dev-passkey-error').length,
    0
  );
  await actAsync(async () => {
    await root.findByProps({ testID: 'settings-dev-passkey-confirm' }).props.onPress();
  });

  assert.strictEqual(isDevModeEnabled(), true);
  assert.strictEqual(
    root.findByProps({ testID: 'settings-dev-mode-toggle' }).props.accessibilityState.checked,
    true
  );
  assert.strictEqual(
    root.findAll((n) => n.props && n.props.testID === 'settings-dev-passkey-box').length,
    0,
    'Passkey box must close after unlocking'
  );
  assert.ok(
    toasts.some((t) => t.msg.includes('Modo Desenvolvedor ativado') && t.variant === 'success')
  );

  // Shortcut "Abrir Menu Dev" appears and triggers dismiss + callback
  const shortcutBtn = root.findByProps({ testID: 'settings-open-dev-menu-btn' });
  await actAsync(async () => {
    shortcutBtn.props.onPress();
  });
  assert.strictEqual(closedCount, 1);
  assert.strictEqual(openedDevMenuCount, 1);

  // Turning toggle OFF disables immediately without asking for passkey
  await actAsync(async () => {
    await root.findByProps({ testID: 'settings-dev-mode-toggle' }).props.onPress();
  });
  assert.strictEqual(isDevModeEnabled(), false);
  assert.strictEqual(
    root.findAll((n) => n.props && n.props.testID === 'settings-dev-passkey-box').length,
    0
  );
  assert.strictEqual(
    root.findAll((n) => n.props && n.props.testID === 'settings-open-dev-menu-btn').length,
    0
  );
  assert.ok(
    toasts.some((t) => t.msg.includes('Modo Desenvolvedor desativado') && t.variant === 'info')
  );

  await actAsync(async () => {
    tree.unmount();
  });
});

test('App E2E: Configurações unlocks Modo Desenvolvedor in runtime across SideDrawerMenu, DevMenuModal, UpdateModal, and survives restart', async () => {
  const prevDev = global.__DEV__;
  global.__DEV__ = true; // Must NOT auto-enable dev mode anymore

  try {
    let tree;
    await actAsync(async () => {
      tree = renderer.create(React.createElement(App));
    });

    const openDrawer = async (root) => {
      const btn = root.find(
        (n) => n.type === 'TouchableOpacity' && n.props.accessibilityLabel === 'Abrir menu'
      );
      await actAsync(async () => {
        btn.props.onPress();
      });
    };

    // 1. Fresh boot starts with Modo Desenvolvedor hidden even when __DEV__ === true
    await openDrawer(tree.root);
    assert.strictEqual(
      tree.root.findAll((n) => n.props && n.props.accessibilityLabel === 'Modo Desenvolvedor')
        .length,
      0
    );

    // 2. Tap Configurações in drawer -> opens SettingsModal bottom sheet
    const settingsBtn = tree.root.find(
      (n) => n.type === 'TouchableOpacity' && n.props.accessibilityLabel === 'Configurações'
    );
    await actAsync(async () => {
      settingsBtn.props.onPress();
    });
    assert.ok(tree.root.findByProps({ testID: 'settings-modal-sheet' }));

    // 3. Toggle ON and enter "dev"
    await actAsync(async () => {
      tree.root.findByProps({ testID: 'settings-dev-mode-toggle' }).props.onPress();
    });
    await actAsync(async () => {
      tree.root.findByProps({ testID: 'settings-dev-passkey-input' }).props.onChangeText('dev');
    });
    await actAsync(async () => {
      await tree.root.findByProps({ testID: 'settings-dev-passkey-confirm' }).props.onPress();
    });
    assert.strictEqual(isDevModeEnabled(), true);

    // 4. Open DevMenuModal directly via shortcut in Settings
    await actAsync(async () => {
      tree.root.findByProps({ testID: 'settings-open-dev-menu-btn' }).props.onPress();
    });
    assert.ok(getAllText(tree.root).includes('Menu Dev'));
    assert.ok(getAllText(tree.root).includes('Modo Desenvolvedor ativo'));

    // Close DevMenuModal
    const closeDevBtn = tree.root.find(
      (n) =>
        n.type === 'TouchableOpacity' &&
        n.props.accessibilityLabel === 'Fechar menu de desenvolvimento'
    );
    await actAsync(async () => {
      closeDevBtn.props.onPress();
    });

    // 5. Reopen drawer -> Modo Desenvolvedor item now appears
    await openDrawer(tree.root);
    assert.strictEqual(
      tree.root.findAll(
        (n) =>
          n.type === 'TouchableOpacity' &&
          n.props &&
          n.props.accessibilityLabel === 'Modo Desenvolvedor'
      ).length,
      1
    );

    // 6. UpdateModal now shows "Simular atualização disponível"
    let updTree;
    await actAsync(async () => {
      updTree = renderer.create(
        React.createElement(UpdateModal, {
          visible: true,
          installedVersion: { versionName: '1.0.20', versionCode: 22 },
          release: null,
          isChecking: false,
          onClose: () => {},
        })
      );
    });
    assert.strictEqual(
      updTree.root.findAll(
        (n) =>
          n.type === 'TouchableOpacity' &&
          n.props.accessibilityLabel === 'Simular atualização disponível'
      ).length,
      1
    );

    await actAsync(async () => {
      updTree.unmount();
      tree.unmount();
    });

    // 7. Cold restart (reset in-memory flag, keep SQLite) -> App hydrates and keeps Dev Mode ON
    resetDevModeForTest();
    assert.strictEqual(isDevModeEnabled(), false);

    let restartedTree;
    await actAsync(async () => {
      restartedTree = renderer.create(React.createElement(App));
    });
    assert.strictEqual(isDevModeEnabled(), true);

    await openDrawer(restartedTree.root);
    assert.strictEqual(
      restartedTree.root.findAll(
        (n) =>
          n.type === 'TouchableOpacity' &&
          n.props &&
          n.props.accessibilityLabel === 'Modo Desenvolvedor'
      ).length,
      1
    );

    // 8. Disable via Settings -> Modo Desenvolvedor vanishes immediately
    const settingsBtn2 = restartedTree.root.find(
      (n) => n.type === 'TouchableOpacity' && n.props.accessibilityLabel === 'Configurações'
    );
    await actAsync(async () => {
      settingsBtn2.props.onPress();
    });
    await actAsync(async () => {
      await restartedTree.root.findByProps({ testID: 'settings-dev-mode-toggle' }).props.onPress();
    });
    assert.strictEqual(isDevModeEnabled(), false);

    const closeSettingsBtn = restartedTree.root.find(
      (n) => n.type === 'TouchableOpacity' && n.props.accessibilityLabel === 'Fechar configurações'
    );
    await actAsync(async () => {
      closeSettingsBtn.props.onPress();
    });

    await openDrawer(restartedTree.root);
    assert.strictEqual(
      restartedTree.root.findAll(
        (n) =>
          n.type === 'TouchableOpacity' &&
          n.props &&
          n.props.accessibilityLabel === 'Modo Desenvolvedor'
      ).length,
      0
    );

    await actAsync(async () => {
      restartedTree.unmount();
    });
  } finally {
    if (prevDev === undefined) delete global.__DEV__;
    else global.__DEV__ = prevDev;
  }
});

test('SettingsModal: onRequestClose collapses inline passkey prompt first, Cancelar/close resets state, and onSubmitEditing unlocks', async () => {
  let closedCount = 0;
  let tree;
  await actAsync(async () => {
    tree = renderer.create(
      React.createElement(SettingsModal, {
        visible: true,
        onClose: () => {
          closedCount += 1;
        },
      })
    );
  });

  // Open inline prompt and enter wrong text
  await actAsync(async () => {
    tree.root.findByProps({ testID: 'settings-dev-mode-toggle' }).props.onPress();
  });
  await actAsync(async () => {
    tree.root.findByProps({ testID: 'settings-dev-passkey-input' }).props.onChangeText('bad');
  });

  // 1st Android back (onRequestClose) collapses inline passkey box without closing modal
  const modalNode = tree.root.findByType('Modal');
  await actAsync(async () => {
    modalNode.props.onRequestClose();
  });
  assert.strictEqual(closedCount, 0, 'First back press must only collapse inline passkey box');
  assert.strictEqual(
    tree.root.findAll((n) => n.props && n.props.testID === 'settings-dev-passkey-box').length,
    0
  );

  // Reopen prompt, tap Cancelar -> collapses cleanly
  await actAsync(async () => {
    tree.root.findByProps({ testID: 'settings-dev-mode-toggle' }).props.onPress();
  });
  const cancelBtn = tree.root.find(
    (n) =>
      n.type === 'TouchableOpacity' &&
      n.props.accessibilityLabel === 'Cancelar ativação do Modo Desenvolvedor'
  );
  await actAsync(async () => {
    cancelBtn.props.onPress();
  });
  assert.strictEqual(
    tree.root.findAll((n) => n.props && n.props.testID === 'settings-dev-passkey-box').length,
    0
  );

  // Reopen prompt, submit via keyboard Done (onSubmitEditing) with "dev" -> unlocks
  await actAsync(async () => {
    tree.root.findByProps({ testID: 'settings-dev-mode-toggle' }).props.onPress();
  });
  await actAsync(async () => {
    tree.root.findByProps({ testID: 'settings-dev-passkey-input' }).props.onChangeText('dev');
  });
  await actAsync(async () => {
    await tree.root.findByProps({ testID: 'settings-dev-passkey-input' }).props.onSubmitEditing();
  });
  assert.strictEqual(isDevModeEnabled(), true);

  // 2nd back press now closes modal
  await actAsync(async () => {
    tree.root.findByType('Modal').props.onRequestClose();
  });
  assert.strictEqual(closedCount, 1);

  await actAsync(async () => {
    tree.unmount();
  });
});

test('Build unification: package.json, babel.config.js, and scripts/build-apk.js no longer branch on EXPO_PUBLIC_DEV_MENU or build:apk:dev', () => {
  const pkg = JSON.parse(
    fs.readFileSync(path.resolve(__dirname, '../package.json'), 'utf8')
  );
  assert.strictEqual(pkg.scripts['build:apk'], 'node scripts/build-apk.js');
  assert.strictEqual(pkg.scripts['build:apk:dev'], undefined);

  const babelSrc = fs.readFileSync(
    path.resolve(__dirname, '../babel.config.js'),
    'utf8'
  );
  assert.strictEqual(babelSrc.includes('EXPO_PUBLIC_DEV_MENU'), false);

  const buildApkSrc = fs.readFileSync(
    path.resolve(__dirname, '../scripts/build-apk.js'),
    'utf8'
  );
  assert.strictEqual(buildApkSrc.includes('EXPO_PUBLIC_DEV_MENU'), false);
});
