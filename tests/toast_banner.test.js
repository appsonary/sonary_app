// tests/toast_banner.test.js
const test = require('node:test');
const assert = require('node:assert');
const React = require('react');
const renderer = require('react-test-renderer');
const { Animated, StyleSheet } = require('react-native');
const {
  DEFAULT_TOAST_HEIGHT,
  TOAST_VARIANT_COLORS,
  ToastBanner,
} = require('../components/ToastBanner');
const NowPlayingModal = require('../components/NowPlayingModal').default;
const { DevMenuModal } = require('../components/DevMenuModal');
const App = require('../App').default;
const { actAsync, getAllText, resetAllMocks } = require('./helpers/testUtils');
const { initDatabase } = require('../services/database');

test.beforeEach(async () => {
  resetAllMocks();
  await initDatabase();
});

test('ToastBanner: renderiza faixa inferior full-width com cores sólidas por variante, até 2 linhas e dispensa ao tocar', async () => {
  const variants = [
    { variant: 'success', color: TOAST_VARIANT_COLORS.success, label: 'Fechar notificação de sucesso', icon: 'CheckCircle2' },
    { variant: 'error', color: TOAST_VARIANT_COLORS.error, label: 'Fechar notificação de erro', icon: 'AlertCircle' },
    { variant: 'info', color: TOAST_VARIANT_COLORS.info, label: 'Fechar notificação informativa', icon: 'Info' },
  ];

  for (const cfg of variants) {
    let dismissed = false;
    let measured = 0;
    let tree;
    await actAsync(async () => {
      tree = renderer.create(
        React.createElement(ToastBanner, {
          message: `Mensagem ${cfg.variant}`,
          variant: cfg.variant,
          onDismiss: () => {
            dismissed = true;
          },
          onHeightChange: (h) => {
            measured = h;
          },
        })
      );
    });

    const anchor = tree.root.findByProps({ testID: 'toast-banner' });
    const anchorStyle = StyleSheet.flatten(anchor.props.style);
    assert.strictEqual(anchorStyle.position, 'absolute');
    assert.strictEqual(anchorStyle.bottom, 0);
    assert.strictEqual(anchorStyle.left, 0);
    assert.strictEqual(anchorStyle.right, 0);

    const barView = anchor.find(
      (n) => typeof n.type === 'string' && typeof n.props?.onLayout === 'function'
    );
    const barStyle = StyleSheet.flatten(barView.props.style);
    assert.strictEqual(barStyle.backgroundColor, cfg.color);

    await actAsync(async () => {
      barView.props.onLayout({ nativeEvent: { layout: { height: 42 } } });
    });
    assert.strictEqual(measured, 42);

    const btn = anchor.find(
      (n) => n.type === 'TouchableOpacity' && n.props.accessibilityLabel === cfg.label
    );
    assert.ok(btn.find((n) => n.type === 'LucideIcon' && n.props.name === cfg.icon && n.props.color === '#FFFFFF'));
    const textNode = btn.findByType('Text');
    assert.strictEqual(textNode.props.numberOfLines, 2);
    assert.ok(getAllText(btn).includes(`Mensagem ${cfg.variant}`));

    await actAsync(async () => {
      btn.props.onPress();
    });
    assert.strictEqual(dismissed, true);

    // Transição de saída desmonta o toast quando message vira null
    await actAsync(async () => {
      tree.update(React.createElement(ToastBanner, { message: null, variant: cfg.variant }));
    });
    assert.strictEqual(tree.root.findAllByProps({ testID: 'toast-banner' }).length, 0);

    await actAsync(async () => {
      tree.unmount();
    });
  }
});

test('App integration: exibir toast empurra bottomDock para cima e retorna para 0 ao dispensar', async () => {
  let tree;
  await actAsync(async () => {
    tree = renderer.create(React.createElement(App));
  });

  const getDockTranslateY = () => {
    const dock = tree.root.findByProps({ testID: 'app-bottom-dock' });
    const flat = StyleSheet.flatten(dock.props.style);
    const t = Array.isArray(flat.transform) ? flat.transform.find((x) => x && 'translateY' in x) : null;
    return t ? t.translateY._value : 0;
  };

  assert.strictEqual(getDockTranslateY(), 0, 'bottomDock inicia sem deslocamento');

  // Abre menu lateral e toca em "Estatísticas" para disparar toast info ("Em breve no Sonary")
  const menuBtn = tree.root.find(
    (n) => n.type === 'TouchableOpacity' && n.props.accessibilityLabel === 'Abrir menu'
  );
  await actAsync(async () => {
    menuBtn.props.onPress();
  });
  const statsBtn = tree.root.find(
    (n) => n.type === 'TouchableOpacity' && n.props.accessibilityLabel === 'Estatísticas'
  );
  await actAsync(async () => {
    statsBtn.props.onPress();
  });

  const toastBanner = tree.root.findByProps({ testID: 'toast-banner' });
  assert.ok(toastBanner, 'Faixa inferior de toast deve aparecer na tela principal');
  assert.strictEqual(
    getDockTranslateY(),
    -DEFAULT_TOAST_HEIGHT,
    'bottomDock deve subir exatamente a altura da faixa de toast'
  );

  // Toca na faixa para dispensar imediatamente e confirma retorno do bottomDock para 0
  const dismissBtn = toastBanner.find(
    (n) => n.type === 'TouchableOpacity' && n.props.accessibilityLabel === 'Fechar notificação informativa'
  );
  await actAsync(async () => {
    dismissBtn.props.onPress();
  });

  assert.strictEqual(
    tree.root.findAllByProps({ testID: 'toast-banner' }).length,
    0,
    'Faixa de toast deve sumir após toque de dispensa'
  );
  assert.strictEqual(getDockTranslateY(), 0, 'bottomDock deve retornar suavemente para translateY = 0');

  await actAsync(async () => {
    tree.unmount();
  });
});

test('ToastBanner: reporta onHeightChange no primeiro layout mesmo quando altura iguala DEFAULT_TOAST_HEIGHT + bottomInset', async () => {
  const reported = [];
  let tree;
  await actAsync(async () => {
    tree = renderer.create(
      React.createElement(ToastBanner, {
        message: 'Toast iOS',
        variant: 'success',
        bottomInset: 14,
        onHeightChange: (h) => reported.push(h),
      })
    );
  });

  const anchor = tree.root.findByProps({ testID: 'toast-banner' });
  const barView = anchor.find(
    (n) => typeof n.type === 'string' && typeof n.props?.onLayout === 'function'
  );
  const expectedInitialHeight = DEFAULT_TOAST_HEIGHT + 14;
  await actAsync(async () => {
    barView.props.onLayout({ nativeEvent: { layout: { height: expectedInitialHeight } } });
  });
  // Segunda medição idêntica não deve disparar callback duplicado
  await actAsync(async () => {
    barView.props.onLayout({ nativeEvent: { layout: { height: expectedInitialHeight } } });
  });

  assert.deepStrictEqual(reported, [expectedInitialHeight]);
  await actAsync(async () => {
    tree.unmount();
  });
});

test('NowPlayingModal persistentMode: aplica collapsedToastLiftY apenas quando colapsado e sem arraste', async () => {
  const liftY = new Animated.Value(-DEFAULT_TOAST_HEIGHT);
  const baseProps = {
    visible: false,
    persistentMode: true,
    isModalActive: false,
    isMiniDragging: false,
    collapsedToastLiftY: liftY,
    onClose: () => {},
    track: {
      id: 'toast_lift_track',
      title: 'Blinding Lights',
      artist: 'The Weeknd',
      duration: 200,
    },
    isPlaying: false,
    onTogglePlay: () => {},
    onSkipNext: () => {},
    onSkipPrevious: () => {},
    onSeek: () => {},
  };

  let tree;
  await actAsync(async () => {
    tree = renderer.create(React.createElement(NowPlayingModal, baseProps));
  });

  const getOverlayTranslateY = () => {
    const overlay = tree.root.children[0];
    const flat = StyleSheet.flatten(overlay.props.style);
    const t = Array.isArray(flat.transform) ? flat.transform.find((x) => x && 'translateY' in x) : null;
    return t ? t.translateY._value : 0;
  };

  assert.strictEqual(getOverlayTranslateY(), -DEFAULT_TOAST_HEIGHT, 'Overlay colapsado deve subir com toastLiftY');

  await actAsync(async () => {
    tree.update(React.createElement(NowPlayingModal, { ...baseProps, isMiniDragging: true }));
  });
  assert.strictEqual(getOverlayTranslateY(), 0, 'Durante arraste, overlay não deve manter translateY do toast');

  await actAsync(async () => {
    tree.update(React.createElement(NowPlayingModal, { ...baseProps, visible: true, isModalActive: true }));
  });
  assert.strictEqual(getOverlayTranslateY(), 0, 'Quando expandido, overlay não deve aplicar collapsedToastLiftY');

  await actAsync(async () => {
    tree.unmount();
  });
});

test('DevMenuModal: botões manuais de teste de toast fecham o modal e disparam cada variante', async () => {
  const prevDev = global.__DEV__;
  global.__DEV__ = true;
  try {
    const cases = [
      { label: 'Testar toast de sucesso', variant: 'success' },
      { label: 'Testar toast informativo', variant: 'info' },
      { label: 'Testar toast de erro', variant: 'error' },
      { label: 'Testar toast longo (2 linhas)', variant: 'info' },
    ];

    for (const c of cases) {
      let closed = false;
      let dispatched = null;
      let tree;
      await actAsync(async () => {
        tree = renderer.create(
          React.createElement(DevMenuModal, {
            visible: true,
            onClose: () => {
              closed = true;
            },
            onShowToast: (msg, variant) => {
              dispatched = { msg, variant };
            },
          })
        );
      });

      const btn = tree.root.find(
        (n) => n.type === 'TouchableOpacity' && n.props.accessibilityLabel === c.label
      );
      await actAsync(async () => {
        btn.props.onPress();
      });

      assert.strictEqual(closed, true, `${c.label} deve fechar o Menu Dev para exibir o toast na tela`);
      assert.ok(dispatched && dispatched.msg.length > 0, `${c.label} deve disparar mensagem não vazia`);
      assert.strictEqual(dispatched.variant, c.variant, `${c.label} deve usar variante ${c.variant}`);

      await actAsync(async () => {
        tree.unmount();
      });
    }
  } finally {
    global.__DEV__ = prevDev;
  }
});

test('ToastBanner: mudança de variant durante animação de saída assíncrona não cancela o dismiss (bug info/error preso)', async () => {
  const originalTiming = Animated.timing;
  Animated.timing = (val, cfg) => {
    let timer = null;
    let doneCb = null;
    let stopped = false;
    return {
      start(cb) {
        doneCb = cb;
        timer = setTimeout(() => {
          timer = null;
          if (!stopped) {
            val.setValue(cfg.toValue);
            doneCb?.({ finished: true });
          }
        }, 20);
      },
      stop() {
        if (timer) {
          clearTimeout(timer);
          timer = null;
          stopped = true;
          doneCb?.({ finished: false });
        }
      },
    };
  };

  try {
    let tree;
    await actAsync(async () => {
      tree = renderer.create(
        React.createElement(ToastBanner, {
          message: 'Em breve no Sonary',
          variant: 'info',
        })
      );
    });
    assert.ok(tree.root.findAllByProps({ testID: 'toast-banner' }).length > 0);

    // Simula updates não agrupados no RN Paper dentro de setTimeout:
    // 1) setToastMessage(null) inicia saída assíncrona
    await actAsync(async () => {
      tree.update(React.createElement(ToastBanner, { message: null, variant: 'info' }));
    });
    // 2) setToastVariant('success') ocorre 0ms depois, antes da saída terminar
    await actAsync(async () => {
      tree.update(React.createElement(ToastBanner, { message: null, variant: 'success' }));
    });

    // Aguarda conclusão da animação de saída assíncrona
    await actAsync(async () => {
      await new Promise((r) => setTimeout(r, 40));
    });

    assert.strictEqual(
      tree.root.findAllByProps({ testID: 'toast-banner' }).length,
      0,
      'Toast info/error deve concluir a saída e desmontar mesmo se variant resetar para success'
    );

    await actAsync(async () => {
      tree.unmount();
    });
  } finally {
    Animated.timing = originalTiming;
  }
});
