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
  const slotsNode = () =>
    root.find((n) => typeof n._fiber?.key === 'string' && n._fiber.key.startsWith('queue-slots-'));
  const queueScrollView = () => {
    let node = slotsNode().parent;
    while (node && node.type !== 'ScrollView') node = node.parent;
    return node;
  };
  const rowAnimatedNodes = (n) => {
    let node = root.find(
      (c) => c.type === 'TouchableOpacity' && c.props.accessibilityLabel === `Tocar Faixa ${n} na fila`
    ).parent;
    const animated = [];
    while (node && animated.length < 2) {
      if (typeof node.type === 'string' && Array.isArray(node.props.style)) {
        const style = styleOf(node);
        if (style.transform) animated.push(node);
      }
      node = node.parent;
    }
    return animated;
  };
  const row = (n) => {
    const animated = rowAnimatedNodes(n).map(styleOf);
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
    row,
    rowShellProps: (n) => rowAnimatedNodes(n).map((node) => node.props),
    isOpen: () => root.findAll((n) => n.props?.testID === 'queue-drag-overlay').length > 0,
    animatedViews: () =>
      root.findAll((n) => typeof n.type === 'string' && Array.isArray(n.props.style) && n.props.style.length === 2 && styleOf(n).transform && styleOf(n).height === ROW),
    mountedTrackIds: () =>
      root
        .findAll(
          (c) =>
            c.type === 'TouchableOpacity' &&
            typeof c.props?.accessibilityLabel === 'string' &&
            /^Tocar Faixa \d+ na fila$/.test(c.props.accessibilityLabel)
        )
        .map((c) => Number(c.props.accessibilityLabel.match(/^Tocar Faixa (\d+) na fila$/)[1])),
    mountedGestureDetectors: () =>
      root.findAll(
        (c) =>
          c.type === 'GestureDetector' &&
          c.findAll(
            (x) =>
              typeof x.props?.accessibilityLabel === 'string' &&
              x.props.accessibilityLabel.startsWith('Arrastar Faixa ')
          ).length > 0
      ),
    slotsHeight: () => styleOf(slotsNode()).height,
    mountedExpoImages: () => slotsNode().findAll((n) => n.type === 'ExpoImage'),
    scrollTo: (y) =>
      actAsync(async () =>
        queueScrollView().props.onScroll({ nativeEvent: { contentOffset: { x: 0, y } } })
      ),
    setQueueScrollMetrics: (viewportH, contentH) =>
      actAsync(async () => {
        queueScrollView().props.onLayout?.({ nativeEvent: { layout: { height: viewportH } } });
        queueScrollView().props.onContentSizeChange?.(360, contentH);
      }),
    update: (queue) => actAsync(async () => tree.update(render(queue))),
    unmount: () => actAsync(async () => tree.unmount()),
    gesture: (n) =>
      root.find(
        (c) =>
          c.type === 'GestureDetector' &&
          c.findAll((x) => x.props?.accessibilityLabel === `Arrastar Faixa ${n} para reordenar na fila`)
            .length > 0
      ).props.gesture._state.handlers,
    slotsKey: () => slotsNode()._fiber.key,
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

test('Fila grande (120 faixas): virtualiza na abertura com pool fixo de 29 cascas mantendo altura total do container', async () => {
  const tracks = Array.from({ length: 120 }, (_, i) => makeTrack(i + 1));
  const q = await openQueue(tracks, () => {});
  assert.strictEqual(q.slotsHeight(), 120 * ROW, 'Container deve reservar altura exata para 120 linhas');
  const mountedDetectors = q.mountedGestureDetectors();
  assert.ok(
    mountedDetectors.length > 0 && mountedDetectors.length <= 32,
    `Esperava janela virtual <= 32 linhas na abertura, recebeu ${mountedDetectors.length}`
  );
  assert.strictEqual(mountedDetectors.length, 28, 'Chunk inicial deve exibir exatamente 28 linhas (0..27)');
  assert.strictEqual(
    q.animatedViews().length,
    29 * 2 + 1,
    'Pool fixo deve montar exatamente 29 cascas (28 janela + 1 reserva) + 1 overlay'
  );
  assert.deepStrictEqual(
    q.mountedTrackIds(),
    Array.from({ length: 28 }, (_, i) => i + 1)
  );
  await q.unmount();
});

test('Fila grande (120 faixas): arraste longo mantém linha de origem pinada durante auto-scroll e posiciona slots finais sem buracos', async (t) => {
  const tracks = Array.from({ length: 120 }, (_, i) => makeTrack(i + 1));
  const moves = [];
  const scrollEvents = [];
  const q = await openQueue(
    tracks,
    (from, to) => {
      moves.push([from, to]);
    },
    {
      createNodeMock: () => ({
        setNativeProps: () => {},
        scrollTo: (opts) => scrollEvents.push(opts.y),
      }),
    }
  );
  await q.setQueueScrollMetrics(360, 120 * ROW + 12);

  t.mock.timers.enable({ apis: ['setInterval', 'Date'] });
  try {
    const g = q.gesture(1);
    await actAsync(async () => g.onBegin({}));
    await actAsync(async () => g.onUpdate({ translationY: 320 }));
    assert.strictEqual(q.overlay().opacity, 1, 'Overlay deve ficar ativo ao iniciar arraste');

    // Avança o auto-scroll quadro a quadro até y ~= 6008 (chunk 20, janela 91..119)
    await actAsync(async () => {
      t.mock.timers.tick(596 * 16);
    });
    const scrolledY = scrollEvents[scrollEvents.length - 1] ?? 0;
    assert.ok(scrolledY >= 6000, `Auto-scroll deveria alcançar y >= 6000 (atual: ${scrolledY})`);

    const mountedDuringDrag = q.mountedTrackIds();
    assert.ok(
      mountedDuringDrag.includes(1),
      'Faixa 1 precisa permanecer montada (pinada) mesmo fora da janela inferior'
    );
    assert.ok(
      !mountedDuringDrag.includes(2),
      'Linhas não pinadas do topo devem desmontar quando a janela avança para o fim'
    );
    assert.strictEqual(q.overlay().opacity, 1, 'Overlay deve permanecer ativo durante o auto-scroll longo');

    await actAsync(async () => g.onUpdate({ translationY: 300 }));
    await actAsync(async () => {
      g.onEnd({ translationY: 300 });
      g.onFinalize({}, true);
    });

    assert.deepStrictEqual(moves, [[0, 105]]);
    assert.strictEqual(q.overlay().opacity, 0, 'Overlay deve fechar imediatamente após o drop');

    const mountedAfterDrop = q.mountedTrackIds();
    assert.ok(mountedAfterDrop.includes(1), 'Faixa 1 deve estar montada na janela inferior');
    const placed = mountedAfterDrop.map((n) => ({ n, ...q.row(n) }));
    placed.forEach((r) => assert.strictEqual(r.opacity, 1, `Faixa ${r.n} não pode ficar invisível`));
    assert.strictEqual(
      placed.find((r) => r.n === 1)?.slot,
      105,
      'Faixa 1 deve ocupar exatamente o slot 105 após o drop'
    );
    const slots = placed.map((r) => r.slot).sort((a, b) => a - b);
    const minSlot = slots[0];
    assert.deepStrictEqual(
      slots,
      Array.from({ length: slots.length }, (_, i) => minSlot + i),
      'Janela inferior não pode ter buracos nem sobreposição de slots'
    );
  } finally {
    t.mock.timers.reset();
    await q.unmount();
  }
});

test('Fila grande (120 faixas): avançar de chunk preserva referências de props das cascas animadas na interseção', async () => {
  const tracks = Array.from({ length: 120 }, (_, i) => makeTrack(i + 1));
  const q = await openQueue(tracks, () => {});
  const beforeChunk0 = q.animatedViews().map((n) => n.props);
  assert.strictEqual(q.mountedTrackIds().length, 28);
  assert.strictEqual(beforeChunk0.length, 29 * 2 + 1); // 29 cascas fixas no pool (2 Views cada) + overlay

  // Chunk 2 (y = 600, anchorRow = 10): janela 1..28 (interseção 2..28 fica nos mesmos slots do pool)
  const intersectionBeforeChunk2 = new Map(
    Array.from({ length: 27 }, (_, i) => i + 2).map((id) => [id, q.rowShellProps(id)])
  );
  await q.scrollTo(600);
  const afterChunk2 = q.animatedViews().map((n) => n.props);
  assert.strictEqual(q.mountedTrackIds().length, 28);
  assert.strictEqual(afterChunk2.length, 29 * 2 + 1);
  assert.deepStrictEqual(
    afterChunk2,
    beforeChunk0,
    'Nenhuma casca do pool fixo pode remontar ou re-renderizar ao avançar de chunk'
  );
  intersectionBeforeChunk2.forEach((propsPair, id) => {
    const afterPair = q.rowShellProps(id);
    assert.strictEqual(
      afterPair[0],
      propsPair[0],
      `animatedRowStyle da Faixa ${id} na interseção deve conservar referência de props idêntica`
    );
    assert.strictEqual(
      afterPair[1],
      propsPair[1],
      `slotAnimatedStyle da Faixa ${id} na interseção deve conservar referência de props idêntica`
    );
  });

  // Chunk 3 (y = 900, anchorRow = 15): janela 6..33 (interseção 7..29 conserva exatamente os mesmos slots)
  const intersectionBeforeChunk3 = new Map(
    Array.from({ length: 23 }, (_, i) => i + 7).map((id) => [id, q.rowShellProps(id)])
  );
  await q.scrollTo(900);
  const afterChunk3 = q.animatedViews().map((n) => n.props);
  assert.strictEqual(q.mountedTrackIds().length, 28);
  assert.strictEqual(afterChunk3.length, 29 * 2 + 1);
  assert.deepStrictEqual(afterChunk3, beforeChunk0);
  intersectionBeforeChunk3.forEach((propsPair, id) => {
    const afterPair = q.rowShellProps(id);
    assert.strictEqual(afterPair[0], propsPair[0]);
    assert.strictEqual(afterPair[1], propsPair[1]);
  });
  await q.unmount();
});

test('Fila grande (120 faixas): fling rápido 0 -> 6000 recicla pool com zero mount/unmount e configura ExpoImage', async () => {
  const tracks = Array.from({ length: 120 }, (_, i) => ({
    ...makeTrack(i + 1),
    artwork: `https://cdn.example.invalid/cover_${i + 1}.jpg`,
  }));
  const q = await openQueue(tracks, () => {});
  const beforeFling = q.animatedViews().map((n) => n.props);
  assert.strictEqual(beforeFling.length, 29 * 2 + 1);

  // Salto direto 0 -> 6000 (chunk 20, windowStart = 91, windowEnd = 118 -> faixas 92..119)
  await q.scrollTo(6000);
  const afterFling6000 = q.animatedViews().map((n) => n.props);
  assert.strictEqual(afterFling6000.length, beforeFling.length);
  beforeFling.forEach((props, idx) => {
    assert.strictEqual(
      afterFling6000[idx],
      props,
      '100% das cascas QueueRowShell devem manter referência idêntica no fling 0 -> 6000 (0 mounts/unmounts)'
    );
  });

  const idsAt6000 = q.mountedTrackIds().sort((a, b) => a - b);
  assert.deepStrictEqual(
    idsAt6000,
    Array.from({ length: 28 }, (_, i) => i + 92),
    'Janela em y=6000 deve cobrir 28 faixas contíguas (92..119)'
  );
  const placed6000 = idsAt6000.map((n) => ({ n, ...q.row(n) }));
  placed6000.forEach((r) => assert.strictEqual(r.opacity, 1, `Faixa ${r.n} deve ficar visível`));
  assert.deepStrictEqual(
    placed6000.map((r) => r.slot).sort((a, b) => a - b),
    Array.from({ length: 28 }, (_, i) => 91 + i),
    'Slots em y=6000 devem ser contíguos (91..118) sem buracos nem sobreposição'
  );

  // Salto até o fim da lista (y = 6600, chunk 22 -> janela final 92..119, faixas 93..120)
  await q.scrollTo(6600);
  const afterFlingEnd = q.animatedViews().map((n) => n.props);
  beforeFling.forEach((props, idx) => {
    assert.strictEqual(
      afterFlingEnd[idx],
      props,
      '100% das cascas QueueRowShell devem permanecer recicladas até o fim da fila'
    );
  });
  const idsAtEnd = q.mountedTrackIds().sort((a, b) => a - b);
  assert.deepStrictEqual(
    idsAtEnd,
    Array.from({ length: 28 }, (_, i) => i + 93),
    'Janela final deve exibir exatamente as faixas 93..120'
  );
  const placedEnd = idsAtEnd.map((n) => ({ n, ...q.row(n) }));
  placedEnd.forEach((r) => assert.strictEqual(r.opacity, 1, `Faixa ${r.n} deve ficar visível`));
  assert.deepStrictEqual(
    placedEnd.map((r) => r.slot).sort((a, b) => a - b),
    Array.from({ length: 28 }, (_, i) => 92 + i),
    'Slots finais devem ser exatamente 92..119 sem buracos nem sobreposição'
  );

  const images = q.mountedExpoImages();
  assert.strictEqual(images.length, 28, 'Cada faixa ativa deve renderizar sua miniatura via ExpoImage');
  images.forEach((img) => {
    assert.strictEqual(img.props.transition, 0, 'Miniatura ExpoImage deve usar transition={0}');
    assert.strictEqual(img.props.contentFit, 'cover');
  });
  assert.deepStrictEqual(
    images.map((img) => img.props.recyclingKey).sort(),
    idsAtEnd.map((n) => `q_${n}`).sort(),
    'Cada ExpoImage deve declarar recyclingKey igual ao id da faixa atual'
  );
  await q.unmount();
});

test('Fila grande (120 faixas): coalescing por rAF pula chunks intermediários durante fling rápido', async () => {
  const tracks = Array.from({ length: 120 }, (_, i) => makeTrack(i + 1));
  const q = await openQueue(tracks, () => {});
  const beforeFling = q.animatedViews().map((n) => n.props);
  const initialIds = q.mountedTrackIds().sort((a, b) => a - b);
  assert.deepStrictEqual(initialIds, Array.from({ length: 28 }, (_, i) => i + 1));

  const prevRaf = global.requestAnimationFrame;
  const prevCancelRaf = global.cancelAnimationFrame;
  const queuedFrames = new Map();
  let nextRafId = 1;
  let rafCalls = 0;

  global.requestAnimationFrame = (cb) => {
    rafCalls += 1;
    const id = nextRafId++;
    queuedFrames.set(id, cb);
    return id;
  };
  global.cancelAnimationFrame = (id) => {
    queuedFrames.delete(id);
  };

  try {
    // Dispara 5 eventos de scroll de um fling antes do próximo frame
    for (const y of [300, 900, 2100, 3900, 6000]) {
      await q.scrollTo(y);
    }

    assert.strictEqual(rafCalls, 1, 'Múltiplos chunks no mesmo frame devem coalescer em 1 único rAF');
    assert.strictEqual(queuedFrames.size, 1);
    assert.deepStrictEqual(
      q.mountedTrackIds().sort((a, b) => a - b),
      initialIds,
      'Chunks intermediários não devem disparar re-render antes do rAF'
    );

    // Libera 1 único frame: pool salta direto para o destino final (y = 6000)
    await actAsync(async () => {
      const callbacks = Array.from(queuedFrames.values());
      queuedFrames.clear();
      callbacks.forEach((cb) => cb(16));
    });

    const finalIds = q.mountedTrackIds().sort((a, b) => a - b);
    assert.deepStrictEqual(
      finalIds,
      Array.from({ length: 28 }, (_, i) => i + 92),
      'Um único rAF deve aplicar diretamente a janela final de y = 6000'
    );
    const afterFling = q.animatedViews().map((n) => n.props);
    beforeFling.forEach((props, idx) => {
      assert.strictEqual(afterFling[idx], props, 'Cascas do pool não podem remontar ao aplicar o rAF');
    });
  } finally {
    global.requestAnimationFrame = prevRaf;
    global.cancelAnimationFrame = prevCancelRaf;
    await q.unmount();
  }
});

test('Fila grande (120 faixas): encolher a fila após scroll longo sem onScroll clampa scrollY e mantém overlay alinhado', async () => {
  const tracks = Array.from({ length: 120 }, (_, i) => makeTrack(i + 1));
  const q = await openQueue(tracks, () => {});
  await q.setQueueScrollMetrics(360, 120 * ROW + 12);
  await q.scrollTo(5000);

  // Encolhe para 5 faixas sem disparar onScroll (comportamento do ReactScrollView no Android em layout)
  await q.update(tracks.slice(115));
  await q.setQueueScrollMetrics(360, 5 * ROW + 12);

  const g = q.gesture(118); // índice 2 (y esperado = 120)
  await actAsync(async () => g.onBegin({}));
  assert.strictEqual(
    q.overlay().transform[0].translateY,
    2 * ROW,
    'Overlay deve nascer na posição exata da linha (120) e não colado no topo por scrollY antigo'
  );
  await actAsync(async () => g.onFinalize({}, false));
  await q.unmount();
});
