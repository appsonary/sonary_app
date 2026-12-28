const test = require('node:test');
const assert = require('node:assert');
const React = require('react');
const renderer = require('react-test-renderer');

const NowPlayingModal = require('../components/NowPlayingModal').default;
const { initDatabase } = require('../services/database');
const { actAsync, resetAllMocks } = require('./helpers/testUtils');

test.beforeEach(async () => {
  resetAllMocks();
  await initDatabase();
});

const makeTrack = (n) => ({ id: `q_${n}`, title: `Faixa ${n}`, artist: 'Artista', duration: 180 });
const ROW = 60;

async function openQueue(initialQueue, onMoveQueueTrack, rendererOptions) {
  const render = (queue) =>
    React.createElement(NowPlayingModal, {
      visible: true,
      onClose: () => {},
      track: { id: 'atual', title: 'Atual', artist: 'Artista', duration: 200 },
      isPlaying: false,
      isBuffering: false,
      onTogglePlay: () => {},
      onSkipNext: () => {},
      onSkipPrevious: () => {},
      onSeekRelative: () => {},
      onMoveQueueTrack,
      queue,
    });
  let tree;
  await actAsync(async () => {
    tree = renderer.create(render(initialQueue), rendererOptions);
  });
  const root = tree.root;
  await actAsync(async () => {
    root
      .find((n) => n.type === 'TouchableOpacity' && n.props.accessibilityLabel === 'Fila')
      .props.onPress();
  });

  const styleOf = (node) => Object.assign({}, ...node.props.style.filter(Boolean).map((s) => ({ ...s })));
  const row = (n) => {
    let node = root.find(
      (c) => c.type === 'TouchableOpacity' && c.props.accessibilityLabel === `Tocar Faixa ${n} na fila`
    ).parent;
    const animated = [];
    while (node && animated.length < 2) {
      if (typeof node.type === 'string' && Array.isArray(node.props.style)) {
        const style = styleOf(node);
        if (style.transform) animated.push(style);
      }
      node = node.parent;
    }
    return { opacity: animated[0].opacity, slot: animated[1].transform[0].translateY / ROW };
  };
  const press = (label) =>
    actAsync(async () =>
      root
        .find((n) => n.type === 'TouchableOpacity' && n.props.accessibilityLabel === label)
        .props.onPress()
    );
  return {
    press,
    isOpen: () => root.findAll((n) => n.props?.testID === 'queue-drag-overlay').length > 0,
    animatedViews: () =>
      root.findAll((n) => typeof n.type === 'string' && Array.isArray(n.props.style) && n.props.style.length === 2 && styleOf(n).transform && styleOf(n).height === ROW),
    update: (queue) => actAsync(async () => tree.update(render(queue))),
    unmount: () => actAsync(async () => tree.unmount()),
    gesture: (n) =>
      root.find(
        (c) =>
          c.type === 'GestureDetector' &&
          c.findAll((x) => x.props?.accessibilityLabel === `Arrastar Faixa ${n} para reordenar na fila`)
            .length > 0
      ).props.gesture._state.handlers,
    slotsKey: () =>
      root.find((n) => typeof n._fiber?.key === 'string' && n._fiber.key.startsWith('queue-slots-'))._fiber
        .key,
    overlay: () => styleOf(root.find((n) => typeof n.type === 'string' && n.props.testID === 'queue-drag-overlay')),
    // Ordem visual, garantindo uma linha visível por slot (sem buraco nem sobreposição)
    order: (ids) => {
      const placed = ids.map((n) => ({ n, ...row(n) }));
      placed.forEach((r) => assert.strictEqual(r.opacity, 1, `Faixa ${r.n} não pode ficar invisível`));
      assert.deepStrictEqual(
        placed.map((r) => r.slot).sort((a, b) => a - b),
        ids.map((_, i) => i),
        'Cada slot deve ter exatamente uma linha'
      );
      return placed.sort((a, b) => a.slot - b.slot).map((r) => r.n);
    },
  };
}

test('Fila: soltar o card já encostado no destino libera o overlay flutuante', async () => {
  const moves = [];
  const q = await openQueue([1, 2, 3].map(makeTrack), (from, to) => {
    moves.push([from, to]);
  });
  const g = q.gesture(3);
  await actAsync(async () => g.onBegin({}));
  await actAsync(async () => g.onUpdate({ translationY: -400 }));
  assert.strictEqual(q.overlay().opacity, 1, 'O card flutua durante o arraste');
  await actAsync(async () => {
    g.onEnd({ translationY: -400 });
    g.onFinalize({}, true);
  });
  assert.deepStrictEqual(moves, [[2, 0]]);
  assert.strictEqual(q.overlay().opacity, 0, 'O card não pode continuar flutuando após soltar');
  assert.deepStrictEqual(q.order([1, 2, 3]), [3, 1, 2]);
  await q.unmount();
});

test('Fila: sincronização com a ordem antiga não desfaz nem remonta a lista enquanto o drop é confirmado', async () => {
  let confirmMove;
  const q = await openQueue([1, 2, 3].map(makeTrack), () => new Promise((resolve) => (confirmMove = resolve)));
  const key = q.slotsKey();
  const g = q.gesture(1);
  await actAsync(async () => {
    g.onBegin({});
    g.onUpdate({ translationY: 60 });
    g.onEnd({ translationY: 60 });
    g.onFinalize({}, true);
  });
  assert.deepStrictEqual(q.order([1, 2, 3]), [2, 1, 3]);

  await q.update([1, 2, 3, 4].map(makeTrack));
  assert.deepStrictEqual(q.order([1, 2, 3]), [2, 1, 3], 'A ordem escolhida se mantém');

  await q.update([2, 1, 3, 4].map(makeTrack));
  await actAsync(async () => confirmMove());
  assert.deepStrictEqual(q.order([1, 2, 3, 4]), [2, 1, 3, 4]);
  assert.strictEqual(q.slotsKey(), key, 'Nenhuma etapa pode remontar as linhas');
  await q.unmount();
});

test('Fila: faixa inserida no meio durante o arraste não desloca o destino nem remonta a lista', async () => {
  const moves = [];
  const q = await openQueue([1, 2, 3].map(makeTrack), (from, to) => {
    moves.push([from, to]);
  });
  const key = q.slotsKey();
  let g = q.gesture(1);
  await actAsync(async () => {
    g.onBegin({});
    g.onUpdate({ translationY: 60 });
  });
  await q.update([9, 1, 2, 3].map(makeTrack));
  await actAsync(async () => {
    g.onEnd({ translationY: 60 });
    g.onFinalize({}, true);
  });
  assert.deepStrictEqual(moves, [[1, 2]], 'Os índices devem valer para a fila atual');
  assert.deepStrictEqual(q.order([1, 2, 3, 9]), [9, 2, 1, 3]);

  // Arraste cancelado: a mudança represada também precisa aparecer
  g = q.gesture(3);
  await actAsync(async () => {
    g.onBegin({});
    g.onUpdate({ translationY: -10 });
  });
  await q.update([9, 2, 8, 1, 3].map(makeTrack));
  await actAsync(async () => g.onFinalize({}, false));
  assert.deepStrictEqual(q.order([1, 2, 3, 8, 9]), [9, 2, 8, 1, 3]);
  assert.strictEqual(q.slotsKey(), key);
  await q.unmount();
});

test('Fila: reabrir não toca na view nativa destruída da abertura anterior', async () => {
  let isSheetMounted = true;
  const staleCalls = [];
  const q = await openQueue([1, 2, 3].map(makeTrack), () => {}, {
    createNodeMock: () => ({
      setNativeProps: (props) => {
        if (!isSheetMounted) staleCalls.push(props);
      },
      scrollTo: () => {},
    }),
  });
  await q.press('Fechar fila');
  assert.strictEqual(q.isOpen(), false, 'A folha deve desmontar ao fechar');
  isSheetMounted = false;
  await q.press('Fila');
  assert.strictEqual(q.isOpen(), true);
  assert.deepStrictEqual(staleCalls, [], 'setNativeProps em view destruída fecha o app em release');
  await q.unmount();
});

test('Fila: as Views animadas das linhas não re-renderizam quando índice ou faixa mudam', async () => {
  const q = await openQueue([1, 2, 3].map(makeTrack), () => {});
  const before = q.animatedViews().map((n) => n.props);
  assert.ok(before.length >= 3);
  await q.update([9, 1, 2, 3].map(makeTrack));
  const after = q.animatedViews().map((n) => n.props);
  before.forEach((props) =>
    assert.ok(after.includes(props), 'Re-render da casca reenviaria valores animados velhos à view nativa')
  );
  assert.deepStrictEqual(q.order([1, 2, 3, 9]), [9, 1, 2, 3]);
  await q.unmount();
});
