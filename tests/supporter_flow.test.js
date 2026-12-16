// tests/supporter_flow.test.js
const test = require('node:test');
const assert = require('node:assert');
const React = require('react');
const renderer = require('react-test-renderer');
const { SupportSection } = require('../components/SupportSection');
const { initDatabase, incrementDailySupportPlayCount } = require('../services/database');
const { resetAuthForTest, getAuthState } = require('../services/auth');
const { setAuthEnabledForTest, setAuthApiBaseUrlForTest } = require('../services/authApi');
const { triggerSupportNotificationIfEligible } = require('../services/supportNotifications');
const {
  getSupportPageUrl,
  openSupportPage,
  resetSupporterFlowForTest,
} = require('../services/supporterFlow');
const { actAsync, findButtonByText, getAllText, resetAllMocks } = require('./helpers/testUtils');
const { AppState, Linking } = require('./mocks/reactNativeMock');

const USER = {
  id: 'user-1',
  email: 'fulano@gmail.com',
  name: 'Fulano',
  avatarUrl: null,
  plan: 'free',
  createdAt: '2026-01-01T00:00:00.000Z',
};
const realFetch = global.fetch;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Responde `/me` com um plano por chamada (repete o último). */
function mockMe(...plans) {
  const counter = { calls: 0 };
  global.fetch = async (url) => {
    assert.ok(String(url).endsWith('/api/v1/me'), `Unexpected fetch: ${url}`);
    const plan = plans[Math.min(counter.calls, plans.length - 1)];
    counter.calls += 1;
    const body = { user: { ...USER, plan } };
    return {
      ok: true,
      status: 200,
      headers: { get: () => 'application/json' },
      json: async () => body,
      text: async () => JSON.stringify(body),
    };
  };
  return counter;
}

function signIn(plan = 'free') {
  setAuthEnabledForTest(true);
  setAuthApiBaseUrlForTest('https://appsonary.com');
  resetAuthForTest({ authenticated: true, user: { ...USER, plan } });
}

function mockBrowser(result = { type: 'opened' }) {
  const opened = [];
  global.__webBrowserMock = {
    openBrowserAsync: async (url, options) => {
      opened.push({ url, options });
      return result;
    },
  };
  return opened;
}

async function render(props = {}) {
  let tree;
  await actAsync(async () => {
    tree = renderer.create(React.createElement(SupportSection, props));
  });
  return tree;
}

async function leaveAndReturn() {
  await actAsync(async () => {
    AppState.__emitState('background');
    AppState.__emitState('active');
    await wait(60);
  });
}

test.beforeEach(async () => {
  resetAllMocks();
  resetSupporterFlowForTest({ recheckDelayMs: 5 });
  AppState.currentState = 'active';
  await initDatabase();
});

test.afterEach(() => {
  global.fetch = realFetch;
});

test('Free: shows price and account, opens the site in a Custom Tab that survives app switching', async () => {
  signIn();
  const opened = mockBrowser();
  const tree = await render();
  const text = getAllText(tree.root);
  assert.ok(text.includes('R$ 9,90'));
  assert.ok(text.includes('fulano@gmail.com'));
  assert.ok(!/pix|nuvem/i.test(text), 'Must not promise Pix or cloud backup');

  await actAsync(async () => {
    await findButtonByText(tree.root, 'Apoiar com').props.onPress();
  });
  assert.strictEqual(opened[0].url, 'https://appsonary.com/apoiar');
  assert.strictEqual(opened[0].options.showInRecents, true);
  assert.strictEqual(Linking.openedUrls.length, 0);
  await actAsync(async () => tree.unmount());
});

test('Return from site: retries /me until pro and switches to the confirmed card', async () => {
  signIn();
  mockBrowser();
  const me = mockMe('free', 'pro');
  const tree = await render();
  await actAsync(async () => {
    await findButtonByText(tree.root, 'Apoiar com').props.onPress();
  });
  assert.strictEqual(me.calls, 0, 'Must not check before the user returns');

  await leaveAndReturn();
  assert.strictEqual(me.calls, 2);
  assert.strictEqual(getAuthState().user.plan, 'pro');
  const text = getAllText(tree.root);
  assert.ok(text.includes('Apoio confirmado!'));
  assert.ok(text.includes('Gerenciar apoio'));
  assert.ok(!text.includes('Apoiar com'));
  await actAsync(async () => tree.unmount());
});

test('Return without confirmation: neutral message after 3 checks, and manual recheck works', async () => {
  signIn('beta');
  mockBrowser();
  const me = mockMe('beta', 'beta', 'beta', 'pro');
  const tree = await render();
  await actAsync(async () => {
    await findButtonByText(tree.root, 'Apoiar com').props.onPress();
  });
  await leaveAndReturn();
  assert.strictEqual(me.calls, 3);
  assert.ok(getAllText(tree.root).includes('Ainda não identificamos a confirmação'));

  // Uma nova volta ao app sem abrir o site não dispara outra rodada
  await leaveAndReturn();
  assert.strictEqual(me.calls, 3);

  await actAsync(async () => {
    findButtonByText(tree.root, 'Verificar novamente').props.onPress();
    await wait(20);
  });
  assert.ok(getAllText(tree.root).includes('Apoio confirmado!'));
  await actAsync(async () => tree.unmount());
});

test('Check result does not leak to another account', async () => {
  signIn();
  mockBrowser();
  mockMe('free');
  const tree = await render();
  await openSupportPage();
  await leaveAndReturn();
  assert.ok(getAllText(tree.root).includes('Ainda não identificamos'));
  await actAsync(async () => {
    resetAuthForTest({ authenticated: true, user: { ...USER, id: 'user-2' } });
  });
  assert.ok(!getAllText(tree.root).includes('Ainda não identificamos'));
  await actAsync(async () => tree.unmount());
});

test('Custom Tab unavailable (locked): falls back to external browser, then to a toast', async () => {
  signIn();
  mockBrowser({ type: 'locked' });
  let toast = null;
  const tree = await render({ onShowToast: (msg) => (toast = msg) });
  const press = () =>
    actAsync(async () => {
      await findButtonByText(tree.root, 'Apoiar com').props.onPress();
    });
  await press();
  assert.deepStrictEqual(Linking.openedUrls, ['https://appsonary.com/apoiar']);
  assert.strictEqual(toast, null);

  const originalOpenURL = Linking.openURL;
  Linking.openURL = async () => {
    throw new Error('no browser');
  };
  try {
    await press();
  } finally {
    Linking.openURL = originalOpenURL;
  }
  assert.ok(toast.includes('appsonary.com/apoiar'));
  await actAsync(async () => tree.unmount());
});

test('Pro: manages support on the site without triggering plan checks', async () => {
  signIn('pro');
  const opened = mockBrowser();
  const me = mockMe('pro');
  const tree = await render();
  assert.ok(getAllText(tree.root).includes('Sua conta é Pro'));
  await actAsync(async () => {
    await findButtonByText(tree.root, 'Gerenciar apoio').props.onPress();
  });
  await leaveAndReturn();
  assert.strictEqual(opened.length, 1);
  assert.strictEqual(me.calls, 0);
  await actAsync(async () => tree.unmount());
});

test('Auth disabled (open source build): opens the official site with no account hint', async () => {
  setAuthEnabledForTest(false);
  resetAuthForTest();
  assert.strictEqual(getSupportPageUrl(), 'https://appsonary.com/apoiar');
  const tree = await render();
  assert.strictEqual(tree.root.findAllByProps({ testID: 'support-account-hint' }).length, 0);
  assert.ok(findButtonByText(tree.root, 'Apoiar com'));
  await actAsync(async () => tree.unmount());
});

test('Support notification: suppressed for pro, still sent for free', async () => {
  for (let i = 0; i < 16; i += 1) await incrementDailySupportPlayCount();
  signIn('pro');
  assert.strictEqual(await triggerSupportNotificationIfEligible(), false);
  signIn('free');
  assert.strictEqual(await triggerSupportNotificationIfEligible(), true);
});

test('Offline: support button is disabled with an explanation', async () => {
  const netInfoMock = require('./mocks/netInfoMock');
  const { startNetworkMonitor, OFFLINE_DEBOUNCE_MS } = require('../services/networkStatus');
  signIn();
  startNetworkMonitor();
  const tree = await render();
  await actAsync(async () => {
    netInfoMock.__emitNetInfoState({ isConnected: false, isInternetReachable: false });
    await wait(OFFLINE_DEBOUNCE_MS + 100);
  });
  assert.strictEqual(findButtonByText(tree.root, 'Apoiar com').props.disabled, true);
  assert.ok(getAllText(tree.root).includes('Conecte-se à internet para apoiar'));
  await actAsync(async () => tree.unmount());
});
