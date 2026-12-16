// tests/spring_motion.test.js
const test = require('node:test');
const assert = require('node:assert');
const React = require('react');
const renderer = require('react-test-renderer');
const { Animated, Dimensions } = require('react-native');
const motion = require('../components/springMotion');
const { useBottomSheetController } = require('../components/sheetMotion');
const { SideDrawerMenu } = require('../components/SideDrawerMenu');
const { actAsync, resetAllMocks } = require('./helpers/testUtils');

test.beforeEach(() => resetAllMocks());

/** Mesma fórmula da mola crítica em SpringAnimation.java (react-native 0.74). */
function simulate(config, from, hz) {
  const omega = Math.sqrt(config.stiffness / config.mass);
  const x0 = config.toValue - from;
  const v0 = -config.velocity;
  const positions = [from];
  for (let frame = 1; frame < hz * 3; frame += 1) {
    const t = frame / hz;
    const envelope = Math.exp(-omega * t);
    const position = config.toValue - envelope * (x0 + (v0 + omega * x0) * t);
    const speed = Math.abs(envelope * (v0 * (t * omega - 1) + t * x0 * omega * omega));
    positions.push(position);
    if (
      speed <= config.restSpeedThreshold &&
      Math.abs(config.toValue - position) <= config.restDisplacementThreshold
    ) {
      return { positions, ms: t * 1000 };
    }
  }
  throw new Error('a mola não terminou');
}

async function captureSprings(fn) {
  const springs = [];
  const original = Animated.spring;
  Animated.spring = (value, config) => {
    springs.push({ value, from: value._value, config });
    return original(value, config);
  };
  try {
    await fn();
  } finally {
    Animated.spring = original;
  }
  return springs;
}

test('Molas: sem quadro repetido em 60/90/120 Hz, sem ultrapassar o destino e com fim em tempo curto', () => {
  const cases = [
    ['abrir player', { toValue: 0, from: 790, stiffness: motion.PLAYER_OPEN_STIFFNESS }, 700],
    ['fechar player', { toValue: 790, from: 0, stiffness: motion.PLAYER_CLOSE_STIFFNESS, rest: 1 }, 520],
    ['soltar rápido', { toValue: 790, from: 120, stiffness: motion.PLAYER_GESTURE_STIFFNESS, velocity: 9000, rest: 1 }, 420],
    ['abrir folha', { toValue: 0, from: 450, stiffness: motion.SHEET_ENTER_STIFFNESS }, 520],
    ['fechar folha', { toValue: 450, from: 0, stiffness: motion.SHEET_EXIT_STIFFNESS, rest: 8 }, 280],
  ];
  for (const [name, options, maxMs] of cases) {
    const config = motion.settleConfig(options);
    for (const hz of [60, 90, 120]) {
      const { positions, ms } = simulate(config, options.from, hz);
      const direction = Math.sign(options.toValue - options.from);
      for (let i = 1; i < positions.length; i += 1) {
        const step = (positions[i] - positions[i - 1]) * direction;
        assert.ok(step > 0, `${name} ${hz}Hz: quadro ${i} não avançou`);
        assert.ok((options.toValue - positions[i]) * direction >= 0, `${name} ${hz}Hz passou do destino`);
      }
      assert.ok(ms <= maxMs, `${name} ${hz}Hz levou ${Math.round(ms)}ms`);
    }
  }
});

test('Molas: velocidade do dedo é mantida, e só limitada quando faria passar do destino', () => {
  const base = { toValue: 790, from: 100, stiffness: 420 };
  assert.strictEqual(motion.settleConfig({ ...base, velocity: 1500 }).velocity, 1500);
  const limit = Math.sqrt(420) * 690;
  assert.ok(Math.abs(motion.settleConfig({ ...base, velocity: 99999 }).velocity - limit) < 1e-6);
  assert.strictEqual(Math.abs(motion.settleConfig({ toValue: 0, from: 0, stiffness: 420, velocity: 800 }).velocity), 0);
});

test('Folha: entra e sai pela altura medida, e soltar continua na velocidade do dedo', async () => {
  let controller;
  let closed = 0;
  const Sheet = ({ visible }) => {
    controller = useBottomSheetController({
      visible,
      onClose: () => {
        closed += 1;
      },
      initialOffset: 300,
    });
    return null;
  };
  let tree;
  await actAsync(async () => {
    tree = renderer.create(React.createElement(Sheet, { visible: false }));
  });
  assert.ok(
    controller.translateY._value >= Dimensions.get('window').height,
    'antes de abrir, a folha fica fora da tela'
  );

  const handlers = () => controller.panResponder.panHandlers;
  const enter = await captureSprings(async () => {
    const prevRaf = global.requestAnimationFrame;
    const prevCancel = global.cancelAnimationFrame;
    const frames = [];
    global.requestAnimationFrame = (cb) => frames.push(cb);
    global.cancelAnimationFrame = () => {};
    try {
      await actAsync(async () => {
        tree.update(React.createElement(Sheet, { visible: true }));
      });
      await actAsync(async () => {
        controller.onModalShow();
        frames.shift()();
        controller.onSheetLayout({ nativeEvent: { layout: { height: 640 } } });
        while (frames.length) frames.shift()();
      });
    } finally {
      global.requestAnimationFrame = prevRaf;
      global.cancelAnimationFrame = prevCancel;
    }
  });
  const slideIn = enter.find((s) => s.value === controller.translateY);
  assert.strictEqual(slideIn.from, 664, 'parte da altura real, mesmo medida depois do onShow');
  assert.strictEqual(slideIn.config.toValue, 0);

  const back = await captureSprings(async () => {
    handlers().onResponderMove?.({}, { dy: 40, dx: 0, vy: -0.4 });
    handlers().onResponderRelease?.({}, { dy: 40, dx: 0, vy: -0.4 });
  });
  assert.strictEqual(back.length, 1);
  assert.strictEqual(back[0].from, 40);
  assert.strictEqual(back[0].config.velocity, -400);
  assert.strictEqual(closed, 0);

  const exit = await captureSprings(async () => {
    await actAsync(async () => {
      handlers().onResponderMove?.({}, { dy: 120, dx: 0, vy: 1.2 });
      handlers().onResponderRelease?.({}, { dy: 120, dx: 0, vy: 1.2 });
    });
  });
  const slideOut = exit.find((s) => s.value === controller.translateY);
  assert.strictEqual(slideOut.from, 120);
  assert.strictEqual(slideOut.config.toValue, 664);
  assert.strictEqual(slideOut.config.velocity, 1200);
  assert.strictEqual(closed, 1);
  await actAsync(async () => tree.unmount());
});

test('Menu lateral: soltar o arrasto fecha na velocidade do dedo, em unidades de progresso', async () => {
  const progress = new Animated.Value(1);
  let closed = 0;
  const Host = () => {
    const [visible, setVisible] = React.useState(true);
    return React.createElement(SideDrawerMenu, {
      visible,
      progress,
      onClose: () => {
        closed += 1;
        setVisible(false);
      },
    });
  };
  let tree;
  await actAsync(async () => {
    tree = renderer.create(React.createElement(Host));
  });
  const width = Dimensions.get('window').width * 0.78;
  const panel = tree.root.findAll((n) => typeof n.props.onResponderRelease === 'function')[0];
  const springs = await captureSprings(async () => {
    await actAsync(async () => {
      panel.props.onResponderMove({}, { dx: width * 0.4, dy: 0, vx: 1 });
      panel.props.onResponderRelease({}, { dx: width * 0.4, dy: 0, vx: 1 });
    });
  });
  assert.strictEqual(springs.length, 1, 'fechar não dispara outra abertura');
  assert.ok(Math.abs(springs[0].from - 0.6) < 1e-9);
  assert.strictEqual(springs[0].config.toValue, 0);
  assert.ok(Math.abs(springs[0].config.velocity + 1000 / width) < 1e-9);
  assert.strictEqual(closed, 1);
  await actAsync(async () => tree.unmount());
});
