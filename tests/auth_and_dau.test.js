// tests/auth_and_dau.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const React = require('react');
const renderer = require('react-test-renderer');
const App = require('../App').default;
const { LoginScreen } = require('../components/LoginScreen');
const { SettingsModal } = require('../components/SettingsModal');
const secureStoreMock = require('./mocks/secureStoreMock');
const googleSignInMock = require('./mocks/googleSignInMock');
const netInfoMock = require('./mocks/netInfoMock');
const { AppState, Linking } = require('./mocks/reactNativeMock');
const {
  createPlaylist,
  getAppSetting,
  getDownloadedTracks,
  getPlaylists,
  initDatabase,
  saveDownloadedTrack,
} = require('../services/database');
const {
  AUTH_CACHED_USER_KEY,
  AUTH_LAST_CHECKIN_DATE_KEY,
  deleteCurrentAccount,
  DEV_EMULATOR_API_BASE_URL,
  executeAuthorizedRequest,
  getAuthApiBaseUrl,
  getAuthState,
  getTodayBrtDate,
  GOOGLE_WEB_CLIENT_ID,
  hydrateAuthSession,
  isAuthEnabled,
  performDailyCheckinIfNeeded,
  PRIVACY_URL,
  PROD_API_BASE_URL,
  refreshSessionSingleFlight,
  resetAuthForTest,
  SECURE_ACCESS_TOKEN_KEY,
  SECURE_REFRESH_TOKEN_KEY,
  signInWithGoogle,
  signOutAccount,
  syncAuthenticatedProfile,
  syncSessionOnResume,
  TERMS_URL,
} = require('../services/auth');
const {
  fetchAuthenticatedUser,
  setAuthApiBaseUrlForTest,
  setAuthEnabledForTest,
} = require('../services/authApi');
const {
  resetNetworkStatusForTest,
  startNetworkMonitor,
} = require('../services/networkStatus');
const { actAsync, getAllText, resetAllMocks } = require('./helpers/testUtils');

async function setNetworkOfflineImmediate(offline) {
  resetNetworkStatusForTest();
  netInfoMock.__resetState();
  netInfoMock.__emitNetInfoState({
    type: offline ? 'none' : 'wifi',
    isConnected: !offline,
    isInternetReachable: !offline,
  });
  startNetworkMonitor();
  await new Promise((r) => setTimeout(r, 5));
}

const PROJECT_ROOT = path.resolve(__dirname, '..');
const originalFetch = global.fetch;

function makeJsonResponse(status, body) {
  const text = body !== undefined ? JSON.stringify(body) : '';
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => text,
    json: async () => body,
  };
}

const SAMPLE_USER = {
  id: 'usr-001',
  email: 'maria@gmail.com',
  name: 'Maria Silva',
  avatarUrl: 'https://lh3.googleusercontent.com/a/avatar',
  plan: 'beta',
  createdAt: '2026-12-05T18:00:00.000Z',
};

test.beforeEach(async () => {
  global.fetch = originalFetch;
  global.__SONARY_SKIP_BOOT_WARMUP__ = true;
  resetAllMocks();
  setAuthEnabledForTest(true);
  resetAuthForTest({ authenticated: true });
  await initDatabase();
});

test.afterEach(() => {
  global.fetch = originalFetch;
  global.__SONARY_SKIP_BOOT_WARMUP__ = true;
  setAuthApiBaseUrlForTest(null);
  setAuthEnabledForTest(null);
});

test('Security invariant: zero direct Supabase SDK, URLs or keys in app code and manifests', () => {
  const filesToCheck = [
    'package.json',
    'app.json',
    'services/authApi.ts',
    'services/auth.ts',
    'components/LoginScreen.tsx',
    'components/SettingsModal.tsx',
  ];
  for (const rel of filesToCheck) {
    const content = fs.readFileSync(path.join(PROJECT_ROOT, rel), 'utf8');
    assert.strictEqual(
      /supabase\.co|@supabase\/|SUPABASE_URL|SUPABASE_ANON_KEY/i.test(content),
      false,
      `${rel} não pode conter SDK, URL ou chaves do Supabase`
    );
  }
});

test('AuthApi config: supports EXPO_PUBLIC_AUTH_ENABLED toggle and dev/prod URL selection', () => {
  // Padrão open-source sem env: auth desativado
  setAuthEnabledForTest(null);
  assert.strictEqual(isAuthEnabled(), false);

  setAuthEnabledForTest(true);
  assert.strictEqual(isAuthEnabled(), true);

  setAuthApiBaseUrlForTest(null);
  assert.strictEqual(getAuthApiBaseUrl(), DEV_EMULATOR_API_BASE_URL);

  // Permite escolher explicitamente prod ou dev via variável de ambiente
  setAuthApiBaseUrlForTest('https://appsonary.com/');
  assert.strictEqual(getAuthApiBaseUrl(), PROD_API_BASE_URL);

  setAuthApiBaseUrlForTest('http://192.168.0.15:3000/');
  assert.strictEqual(getAuthApiBaseUrl(), 'http://192.168.0.15:3000');

  setAuthApiBaseUrlForTest('http://evil.example.com');
  assert.strictEqual(getAuthApiBaseUrl(), DEV_EMULATOR_API_BASE_URL);

  // Em produção (__DEV__ === false), URL local http://10.0.2.2:3000 é bloqueada e cai para appsonary.com
  const prevDev = global.__DEV__;
  global.__DEV__ = false;
  try {
    setAuthApiBaseUrlForTest(null);
    assert.strictEqual(getAuthApiBaseUrl(), PROD_API_BASE_URL);

    setAuthApiBaseUrlForTest('http://10.0.2.2:3000');
    assert.strictEqual(getAuthApiBaseUrl(), PROD_API_BASE_URL);
  } finally {
    global.__DEV__ = prevDev;
    setAuthApiBaseUrlForTest(null);
  }
});

test('Open-source standalone mode (EXPO_PUBLIC_AUTH_ENABLED=false): skips LoginScreen, makes zero API calls, and hides Account UI', async () => {
  setAuthEnabledForTest(false);
  secureStoreMock.__reset();
  resetAuthForTest();
  global.__SONARY_SKIP_BOOT_WARMUP__ = false;

  let fetchCalls = 0;
  global.fetch = async () => {
    fetchCalls += 1;
    throw new Error('Auth disabled must not call API');
  };

  assert.strictEqual(getAuthState().status, 'disabled');
  assert.strictEqual(await performDailyCheckinIfNeeded(), false);
  assert.strictEqual(await syncAuthenticatedProfile(), null);

  let appTree;
  await actAsync(async () => {
    appTree = renderer.create(React.createElement(App));
  });
  assert.strictEqual(
    appTree.root.findAll((n) => n.props?.testID === 'login-screen').length,
    0,
    'Modo open-source não pode exibir LoginScreen'
  );
  assert.ok(appTree.root.findByProps({ testID: 'bottom-nav-fade' }));
  assert.strictEqual(fetchCalls, 0);
  appTree.unmount();

  let settingsTree;
  await actAsync(async () => {
    settingsTree = renderer.create(
      React.createElement(SettingsModal, { visible: true, onClose: () => {} })
    );
  });
  assert.strictEqual(
    settingsTree.root.findAll((n) => n.props?.testID === 'settings-account-card').length,
    0,
    'Seção CONTA deve ficar oculta quando auth está desativado'
  );
  settingsTree.unmount();
});

test('BRT date helper converts UTC timestamps to America/Sao_Paulo YYYY-MM-DD', () => {
  // 2026-12-09 01:30 UTC == 2026-12-08 22:30 BRT
  assert.strictEqual(getTodayBrtDate(new Date('2026-12-09T01:30:00.000Z')), '2026-12-08');
  // 2026-12-09 03:00 UTC == 2026-12-09 00:00 BRT
  assert.strictEqual(getTodayBrtDate(new Date('2026-12-09T03:00:00.000Z')), '2026-12-09');
});

test('Google Sign-In: sends idToken with Web Client ID, stores tokens ONLY in SecureStore, and marks today check-in', async () => {
  secureStoreMock.__reset();
  resetAuthForTest({ authenticated: false });

  const calls = [];
  global.fetch = async (url, init) => {
    calls.push({ url, method: init?.method, body: init?.body, headers: init?.headers });
    if (url === `${DEV_EMULATOR_API_BASE_URL}/api/v1/auth/google`) {
      assert.strictEqual(init.method, 'POST');
      assert.deepStrictEqual(JSON.parse(init.body), { idToken: 'mock-google-id-token' });
      return makeJsonResponse(200, {
        accessToken: 'jwt-access-1',
        refreshToken: 'opaque-refresh-1',
        expiresIn: 900,
        user: SAMPLE_USER,
      });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  const result = await signInWithGoogle();
  assert.strictEqual(result.status, 'success');
  assert.strictEqual(result.user.email, SAMPLE_USER.email);
  assert.strictEqual(result.user.plan, 'beta');

  // Verify GoogleSignin was configured with exact Web Client ID
  const gState = googleSignInMock.__getState();
  assert.strictEqual(gState.configuredParams.webClientId, GOOGLE_WEB_CLIENT_ID);

  // Verify tokens stored exclusively in SecureStore
  const secureAll = secureStoreMock.__getAll();
  assert.strictEqual(secureAll[SECURE_ACCESS_TOKEN_KEY], 'jwt-access-1');
  assert.strictEqual(secureAll[SECURE_REFRESH_TOKEN_KEY], 'opaque-refresh-1');

  // Verify tokens are NEVER stored in SQLite app_settings
  const rawCachedUser = await getAppSetting(AUTH_CACHED_USER_KEY);
  assert.ok(rawCachedUser && !rawCachedUser.includes('jwt-access-1'));
  assert.ok(!rawCachedUser.includes('opaque-refresh-1'));
  assert.strictEqual(await getAppSetting(SECURE_ACCESS_TOKEN_KEY), null);
  assert.strictEqual(await getAppSetting(SECURE_REFRESH_TOKEN_KEY), null);

  // Login already marks today's DAU check-in -> no redundant /api/v1/checkin call
  const todayBrt = getTodayBrtDate();
  assert.strictEqual(getAuthState().lastCheckinDate, todayBrt);
  assert.strictEqual(await getAppSetting(AUTH_LAST_CHECKIN_DATE_KEY), todayBrt);

  const checkinSent = await performDailyCheckinIfNeeded();
  assert.strictEqual(checkinSent, false);
  assert.strictEqual(calls.length, 1);
});

test('Google Sign-In handles user cancellation, offline state, and 403 blocked account cleanly', async () => {
  secureStoreMock.__reset();
  resetAuthForTest({ authenticated: false });

  // 1. User cancels popup
  googleSignInMock.__setSignInHandler(async () => ({ type: 'cancelled', data: null }));
  const cancelRes = await signInWithGoogle();
  assert.strictEqual(cancelRes.status, 'cancelled');
  assert.strictEqual(getAuthState().status, 'hydrating');

  // 2. Offline check
  await setNetworkOfflineImmediate(true);
  const offlineRes = await signInWithGoogle();
  assert.strictEqual(offlineRes.status, 'error');
  assert.ok(offlineRes.message.toLowerCase().includes('internet'));
  await setNetworkOfflineImmediate(false);

  // 2b. Online device but API server unreachable (ex.: backend offline / connection refused)
  googleSignInMock.__reset();
  global.fetch = async () => {
    throw new TypeError('Network request failed');
  };
  const serverDownRes = await signInWithGoogle();
  assert.strictEqual(serverDownRes.status, 'error');
  assert.ok(serverDownRes.message.toLowerCase().includes('servidor'));
  assert.strictEqual(serverDownRes.message.toLowerCase().includes('sem conexão com a internet'), false);

  // 3. Blocked account (403)
  googleSignInMock.__reset();
  global.fetch = async () =>
    makeJsonResponse(403, { error: 'Sua conta foi bloqueada pela administração.' });

  const blockedRes = await signInWithGoogle();
  assert.strictEqual(blockedRes.status, 'error');
  assert.strictEqual(blockedRes.blocked, true);
  assert.strictEqual(blockedRes.message, 'Sua conta foi bloqueada pela administração.');
  assert.strictEqual(googleSignInMock.__getState().signOutCalls, 1);
  assert.deepStrictEqual(secureStoreMock.__getAll(), {});
});

test('Single-flight refresh lock: 5 concurrent 401s trigger ONLY ONE /api/v1/auth/refresh and immediately rotate refreshToken', async () => {
  secureStoreMock.__reset();
  resetAuthForTest({
    authenticated: true,
    user: SAMPLE_USER,
    accessToken: 'expired-at',
    refreshToken: 'rt-v1',
    lastCheckinDate: '2026-12-01',
  });

  let refreshCallCount = 0;
  let meCallCount = 0;

  global.fetch = async (url, init) => {
    if (url === `${DEV_EMULATOR_API_BASE_URL}/api/v1/auth/refresh`) {
      refreshCallCount += 1;
      const body = JSON.parse(init.body);
      assert.strictEqual(body.refreshToken, 'rt-v1');
      // Simulate async latency so all concurrent 401s collide on the lock
      await new Promise((r) => setTimeout(r, 25));
      return makeJsonResponse(200, {
        accessToken: 'fresh-at-v2',
        refreshToken: 'rt-v2',
        expiresIn: 900,
        user: { ...SAMPLE_USER, plan: 'pro' },
      });
    }
    if (url === `${DEV_EMULATOR_API_BASE_URL}/api/v1/me`) {
      meCallCount += 1;
      if (init.headers.Authorization === 'Bearer expired-at') {
        return makeJsonResponse(401, { error: 'Token expirado.' });
      }
      if (init.headers.Authorization === 'Bearer fresh-at-v2') {
        return makeJsonResponse(200, { user: { ...SAMPLE_USER, plan: 'pro' } });
      }
    }
    throw new Error(`Unexpected request: ${url}`);
  };

  const results = await Promise.all([
    executeAuthorizedRequest(fetchAuthenticatedUser),
    executeAuthorizedRequest(fetchAuthenticatedUser),
    executeAuthorizedRequest(fetchAuthenticatedUser),
    executeAuthorizedRequest(fetchAuthenticatedUser),
    executeAuthorizedRequest(fetchAuthenticatedUser),
  ]);

  assert.strictEqual(refreshCallCount, 1, 'Deve disparar exatamente 1 refresh para 5 401s concorrentes');
  assert.strictEqual(meCallCount, 10, '5 falhas 401 + 5 retries com o novo token');
  assert.strictEqual(results.length, 5);
  assert.strictEqual(results[0].plan, 'pro');

  // Verify token rotation persisted immediately to SecureStore + DAU updated
  assert.strictEqual(secureStoreMock.__getAll()[SECURE_REFRESH_TOKEN_KEY], 'rt-v2');
  assert.strictEqual(secureStoreMock.__getAll()[SECURE_ACCESS_TOKEN_KEY], 'fresh-at-v2');
  assert.strictEqual(getAuthState().lastCheckinDate, getTodayBrtDate());

  // Staggered 401 arriving after refresh already finished must reuse fresh-at-v2 without another refresh
  const reusedToken = await refreshSessionSingleFlight('expired-at');
  assert.strictEqual(reusedToken, 'fresh-at-v2');
  assert.strictEqual(refreshCallCount, 1);
});

test('Offline-first: network/timeout/5xx errors NEVER clear local session, while explicit 401/403 terminate session', async () => {
  secureStoreMock.__reset();
  resetAuthForTest({
    authenticated: true,
    user: SAMPLE_USER,
    accessToken: 'at-1',
    refreshToken: 'rt-1',
    lastCheckinDate: '2026-12-01',
  });

  // 1. Network failure on /me -> stays authenticated
  global.fetch = async () => {
    throw new TypeError('Network request failed');
  };
  await syncAuthenticatedProfile();
  assert.strictEqual(getAuthState().status, 'authenticated');
  assert.strictEqual(secureStoreMock.__getAll()[SECURE_REFRESH_TOKEN_KEY], 'rt-1');

  // 2. 500 server error on /refresh -> stays authenticated
  global.fetch = async (url) => {
    if (url.endsWith('/api/v1/me')) return makeJsonResponse(401, { error: 'Expirado' });
    if (url.endsWith('/api/v1/auth/refresh')) return makeJsonResponse(503, { error: 'Indisponível' });
    throw new Error(url);
  };
  await syncAuthenticatedProfile();
  assert.strictEqual(getAuthState().status, 'authenticated');
  assert.strictEqual(secureStoreMock.__getAll()[SECURE_REFRESH_TOKEN_KEY], 'rt-1');

  // 3. Explicit 401 on /refresh -> clears session and sets notice
  global.fetch = async (url) => {
    if (url.endsWith('/api/v1/me')) return makeJsonResponse(401, { error: 'Expirado' });
    if (url.endsWith('/api/v1/auth/refresh')) {
      return makeJsonResponse(401, { error: 'Sessão revogada por segurança.' });
    }
    throw new Error(url);
  };
  await syncAuthenticatedProfile();
  assert.strictEqual(getAuthState().status, 'unauthenticated');
  assert.strictEqual(getAuthState().notice, 'Sessão revogada por segurança.');
  assert.deepStrictEqual(secureStoreMock.__getAll(), {});

  // 4. Explicit 403 (blocked) on /me -> clears session immediately with blocked notice
  resetAuthForTest({
    authenticated: true,
    user: SAMPLE_USER,
    accessToken: 'at-2',
    refreshToken: 'rt-2',
  });
  global.fetch = async () => makeJsonResponse(403, { error: 'Conta suspensa.' });
  await syncAuthenticatedProfile();
  assert.strictEqual(getAuthState().status, 'unauthenticated');
  assert.strictEqual(getAuthState().notice, 'Conta suspensa.');
  assert.deepStrictEqual(secureStoreMock.__getAll(), {});
});

test('Daily check-in (DAU): sends Bearer-only POST with no body, skips once confirmed for today BRT, retries after network failure', async () => {
  secureStoreMock.__reset();
  resetAuthForTest({
    authenticated: true,
    user: SAMPLE_USER,
    accessToken: 'at-dau',
    refreshToken: 'rt-dau',
    lastCheckinDate: '2026-12-07',
  });

  const day1 = new Date('2026-12-08T15:00:00.000Z'); // 2026-12-08 BRT
  const day2 = new Date('2026-12-09T15:00:00.000Z'); // 2026-12-09 BRT
  let failNetwork = true;
  const requests = [];

  global.fetch = async (url, init) => {
    requests.push({ url, method: init?.method, body: init?.body, headers: init?.headers });
    if (failNetwork) {
      throw new TypeError('Failed to fetch');
    }
    return makeJsonResponse(200, {
      ok: true,
      date: requests.length === 2 ? '2026-12-08' : '2026-12-09',
    });
  };

  // Attempt 1 fails due to network -> does NOT update lastCheckinDate
  assert.strictEqual(await performDailyCheckinIfNeeded(day1), false);
  assert.strictEqual(getAuthState().lastCheckinDate, '2026-12-07');

  // Attempt 2 succeeds -> saves 2026-12-08 and sends NO body
  failNetwork = false;
  assert.strictEqual(await performDailyCheckinIfNeeded(day1), true);
  assert.strictEqual(requests[1].url, `${DEV_EMULATOR_API_BASE_URL}/api/v1/checkin`);
  assert.strictEqual(requests[1].method, 'POST');
  assert.strictEqual(requests[1].body, undefined, 'Check-in não pode enviar payload de dados');
  assert.strictEqual(requests[1].headers.Authorization, 'Bearer at-dau');
  assert.strictEqual(getAuthState().lastCheckinDate, '2026-12-08');
  assert.strictEqual(await getAppSetting(AUTH_LAST_CHECKIN_DATE_KEY), '2026-12-08');

  // Same day -> skipped (0 extra requests)
  assert.strictEqual(await performDailyCheckinIfNeeded(day1), false);
  assert.strictEqual(requests.length, 2);

  // Next BRT day -> fires again
  assert.strictEqual(await performDailyCheckinIfNeeded(day2), true);
  assert.strictEqual(requests.length, 3);
  assert.strictEqual(getAuthState().lastCheckinDate, '2026-12-09');
});

test('Logout and Delete Account clear auth tokens but preserve local playlists and downloaded tracks', async () => {
  await createPlaylist('Minha Playlist Offline');
  await saveDownloadedTrack({
    id: 'trk-local-1',
    title: 'Música Salva',
    artist: 'Artista Local',
    duration: 210,
    thumbnailUrl: '',
    localUri: 'file:///mock/tracks/trk-local-1.m4a',
    downloadedAt: Date.now(),
  });

  // 1. Offline logout still succeeds and keeps SQLite music data intact
  resetAuthForTest({
    authenticated: true,
    user: SAMPLE_USER,
    accessToken: 'at-out',
    refreshToken: 'rt-out',
  });
  await setNetworkOfflineImmediate(true);
  await signOutAccount();
  assert.strictEqual(getAuthState().status, 'unauthenticated');
  assert.deepStrictEqual(secureStoreMock.__getAll(), {});
  assert.ok((await getPlaylists()).some((p) => p.name === 'Minha Playlist Offline'));
  assert.strictEqual((await getDownloadedTracks()).length, 1);

  // 2. Delete Account calls DELETE /api/v1/account, revokes Google access, and preserves local music
  await setNetworkOfflineImmediate(false);
  resetAuthForTest({
    authenticated: true,
    user: SAMPLE_USER,
    accessToken: 'at-del',
    refreshToken: 'rt-del',
  });

  let deleteCalled = false;
  global.fetch = async (url, init) => {
    if (url === `${DEV_EMULATOR_API_BASE_URL}/api/v1/account` && init.method === 'DELETE') {
      assert.strictEqual(init.headers.Authorization, 'Bearer at-del');
      deleteCalled = true;
      return makeJsonResponse(200, { ok: true });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  await deleteCurrentAccount();
  assert.strictEqual(deleteCalled, true);
  assert.strictEqual(getAuthState().status, 'unauthenticated');
  assert.deepStrictEqual(secureStoreMock.__getAll(), {});
  assert.ok(googleSignInMock.__getState().revokeAccessCalls >= 1);
  assert.ok((await getPlaylists()).some((p) => p.name === 'Minha Playlist Offline'));
  assert.strictEqual((await getDownloadedTracks()).length, 1);
});

test('UI Flow: mandatory LoginScreen gate on fresh start, legal links, login into main shell, and offline re-entry', async () => {
  secureStoreMock.__reset();
  resetAuthForTest({ authenticated: false });

  global.fetch = async (url) => {
    if (url === `${DEV_EMULATOR_API_BASE_URL}/api/v1/auth/google`) {
      return makeJsonResponse(200, {
        accessToken: 'jwt-ui-1',
        refreshToken: 'rt-ui-1',
        expiresIn: 900,
        user: SAMPLE_USER,
      });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  let tree;
  await actAsync(async () => {
    tree = renderer.create(React.createElement(App));
  });

  // Unauthenticated -> renders LoginScreen gate
  assert.ok(tree.root.findByProps({ testID: 'login-screen' }));
  assert.ok(getAllText(tree.root).includes('Continuar com Google'));

  // Terms & Privacy links
  const termsLink = tree.root.findByProps({ testID: 'login-terms-link' });
  const privacyLink = tree.root.findByProps({ testID: 'login-privacy-link' });
  await actAsync(async () => {
    termsLink.props.onPress();
    privacyLink.props.onPress();
  });
  assert.ok(Linking.openedUrls.includes(TERMS_URL));
  assert.ok(Linking.openedUrls.includes(PRIVACY_URL));

  // Tap "Continuar com Google" -> transitions to main App shell
  const googleBtn = tree.root.findByProps({ testID: 'login-google-btn' });
  await actAsync(async () => {
    await googleBtn.props.onPress();
  });

  assert.strictEqual(
    tree.root.findAll((n) => n.props?.testID === 'login-screen').length,
    0,
    'LoginScreen deve sair após autenticação'
  );
  assert.ok(tree.root.findByProps({ testID: 'bottom-nav-fade' }));

  // Simulate cold start OFFLINE with persisted SecureStore tokens -> enters player directly
  resetAuthForTest({ authenticated: false });
  await secureStoreMock.setItemAsync(SECURE_ACCESS_TOKEN_KEY, 'jwt-ui-1');
  await secureStoreMock.setItemAsync(SECURE_REFRESH_TOKEN_KEY, 'rt-ui-1');
  await setNetworkOfflineImmediate(true);

  let offlineTree;
  await actAsync(async () => {
    offlineTree = renderer.create(React.createElement(App));
  });
  assert.strictEqual(
    offlineTree.root.findAll((n) => n.props?.testID === 'login-screen').length,
    0,
    'Usuário já logado deve entrar normalmente offline'
  );
  assert.ok(offlineTree.root.findByProps({ testID: 'bottom-nav-fade' }));
});

test('SettingsModal Account UI: renders user info, plan badge, logout, and explicit delete confirmation', async () => {
  resetAuthForTest({
    authenticated: true,
    user: { ...SAMPLE_USER, plan: 'pro' },
    accessToken: 'at-settings',
    refreshToken: 'rt-settings',
  });

  let deleteRequestCount = 0;
  global.fetch = async (url, init) => {
    if (url === `${DEV_EMULATOR_API_BASE_URL}/api/v1/account` && init.method === 'DELETE') {
      deleteRequestCount += 1;
      return makeJsonResponse(200, { ok: true });
    }
    return makeJsonResponse(200, { ok: true });
  };

  let closed = 0;
  let tree;
  await actAsync(async () => {
    tree = renderer.create(
      React.createElement(SettingsModal, {
        visible: true,
        onClose: () => {
          closed += 1;
        },
      })
    );
  });

  const text = getAllText(tree.root);
  assert.ok(text.includes('Maria Silva'));
  assert.ok(text.includes('maria@gmail.com'));
  assert.ok(text.includes('Pro'));
  assert.ok(tree.root.findByProps({ testID: 'settings-account-avatar' }));
  assert.ok(tree.root.findByProps({ testID: 'settings-logout-btn' }));

  // Tap Delete Account -> opens confirmation box (does NOT delete immediately)
  const deleteBtn = tree.root.findByProps({ testID: 'settings-delete-account-btn' });
  await actAsync(async () => {
    deleteBtn.props.onPress();
  });
  assert.strictEqual(deleteRequestCount, 0);
  assert.ok(tree.root.findByProps({ testID: 'settings-delete-confirm-box' }));
  assert.ok(getAllText(tree.root).includes('permanec') || getAllText(tree.root).includes('continuam salvas'));

  // Confirm delete -> sends DELETE /api/v1/account and logs out
  const confirmBtn = tree.root.findByProps({ testID: 'settings-delete-confirm-btn' });
  await actAsync(async () => {
    await confirmBtn.props.onPress();
  });
  assert.strictEqual(deleteRequestCount, 1);
  assert.strictEqual(getAuthState().status, 'unauthenticated');
  assert.ok(closed >= 1);
});

test('App foreground lifecycle triggers silent profile sync and DAU check-in when online', async () => {
  global.__SONARY_SKIP_BOOT_WARMUP__ = false;
  resetAuthForTest({
    authenticated: true,
    user: SAMPLE_USER,
    accessToken: 'at-fg',
    refreshToken: 'rt-fg',
    lastCheckinDate: '2026-12-01',
  });

  const seenUrls = [];
  global.fetch = async (url) => {
    seenUrls.push(url);
    if (url === `${DEV_EMULATOR_API_BASE_URL}/api/v1/me`) {
      return makeJsonResponse(200, { user: { ...SAMPLE_USER, name: 'Maria Atualizada' } });
    }
    if (url === `${DEV_EMULATOR_API_BASE_URL}/api/v1/checkin`) {
      return makeJsonResponse(200, { ok: true, date: getTodayBrtDate() });
    }
    return makeJsonResponse(404, { error: 'Not found' });
  };

  let tree;
  await actAsync(async () => {
    tree = renderer.create(React.createElement(App));
    await new Promise((r) => setTimeout(r, 30));
  });

  assert.ok(seenUrls.includes(`${DEV_EMULATOR_API_BASE_URL}/api/v1/me`));
  assert.ok(seenUrls.includes(`${DEV_EMULATOR_API_BASE_URL}/api/v1/checkin`));
  assert.strictEqual(getAuthState().user.name, 'Maria Atualizada');
  assert.strictEqual(getAuthState().lastCheckinDate, getTodayBrtDate());

  // Returning to foreground on the same day does NOT trigger another /api/v1/checkin
  const checkinCountBefore = seenUrls.filter((u) => u.endsWith('/api/v1/checkin')).length;
  await actAsync(async () => {
    AppState.__emitState('active');
  });
  const checkinCountAfter = seenUrls.filter((u) => u.endsWith('/api/v1/checkin')).length;
  assert.strictEqual(checkinCountAfter, checkinCountBefore);
  tree.unmount();
});

test('SettingsModal Logout UI requires explicit confirmation (with offline warning) before signing out', async () => {
  await setNetworkOfflineImmediate(true);
  resetAuthForTest({
    authenticated: true,
    user: SAMPLE_USER,
    accessToken: 'at-set-out',
    refreshToken: 'rt-set-out',
  });

  let closed = 0;
  let tree;
  await actAsync(async () => {
    tree = renderer.create(
      React.createElement(SettingsModal, {
        visible: true,
        onClose: () => {
          closed += 1;
        },
      })
    );
  });

  // Tap Sair da conta -> opens confirmation box, stays authenticated
  await actAsync(async () => {
    tree.root.findByProps({ testID: 'settings-logout-btn' }).props.onPress();
  });
  assert.strictEqual(getAuthState().status, 'authenticated');
  const confirmBox = tree.root.findByProps({ testID: 'settings-logout-confirm-box' });
  assert.ok(getAllText(confirmBox).includes('sem internet'));

  // Cancel keeps user logged in
  await actAsync(async () => {
    tree.root.findByProps({ testID: 'settings-logout-cancel-btn' }).props.onPress();
  });
  assert.strictEqual(getAuthState().status, 'authenticated');
  assert.strictEqual(
    tree.root.findAll((n) => n.props?.testID === 'settings-logout-confirm-box').length,
    0
  );

  // Confirm logs out cleanly
  await actAsync(async () => {
    tree.root.findByProps({ testID: 'settings-logout-btn' }).props.onPress();
  });
  await actAsync(async () => {
    await tree.root.findByProps({ testID: 'settings-logout-confirm-btn' }).props.onPress();
  });
  assert.strictEqual(getAuthState().status, 'unauthenticated');
  assert.ok(closed >= 1);
  tree.unmount();
});

test('App E2E Logout from SideDrawerMenu stops playback via resetPlayer, returns to LoginScreen, and preserves local library', async () => {
  const { mockPlayer } = require('./mocks/trackPlayerMock');
  await createPlaylist('Playlist Preservada');
  await saveDownloadedTrack({
    id: 'trk-keep-1',
    title: 'Música Salva',
    artist: 'Artista',
    duration: 180,
    thumbnailUrl: '',
    localUri: 'file:///mock/tracks/trk-keep-1.m4a',
    downloadedAt: Date.now(),
  });

  resetAuthForTest({
    authenticated: true,
    user: SAMPLE_USER,
    accessToken: 'at-e2e-out',
    refreshToken: 'rt-e2e-out',
  });
  global.fetch = async () => makeJsonResponse(200, { ok: true });

  await mockPlayer.add([
    {
      id: 'trk-keep-1',
      url: 'file:///mock/tracks/trk-keep-1.m4a',
      title: 'Música Salva',
      artist: 'Artista',
      duration: 180,
    },
  ]);
  await mockPlayer.play();

  let tree;
  await actAsync(async () => {
    tree = renderer.create(React.createElement(App));
  });

  // Open drawer via BrandHeader
  const menuBtn = tree.root.find(
    (n) => n.type === 'TouchableOpacity' && n.props.accessibilityLabel === 'Abrir menu'
  );
  await actAsync(async () => {
    menuBtn.props.onPress();
  });

  // Trigger logout -> confirm
  await actAsync(async () => {
    tree.root.findByProps({ testID: 'drawer-logout-btn' }).props.onPress();
  });
  await actAsync(async () => {
    await tree.root.findByProps({ testID: 'drawer-logout-confirm-btn' }).props.onPress();
  });

  // Must reset native TrackPlayer (stopping audio + removing Android notification)
  assert.ok(
    mockPlayer.callLog.some((c) => c.method === 'reset'),
    'Logout deve chamar TrackPlayer.reset() para parar áudio e limpar notificação'
  );
  // Must show LoginScreen gate
  assert.ok(tree.root.findByProps({ testID: 'login-screen' }));
  // Local playlists and downloaded tracks remain intact
  assert.ok((await getPlaylists()).some((p) => p.name === 'Playlist Preservada'));
  assert.strictEqual((await getDownloadedTracks()).length, 1);

  tree.unmount();
});

test('syncSessionOnResume serializes /me -> /checkin and skips /checkin when /refresh already recorded today DAU', async () => {
  secureStoreMock.__reset();
  resetAuthForTest({
    authenticated: true,
    user: SAMPLE_USER,
    accessToken: 'expired-resume-at',
    refreshToken: 'rt-resume-1',
    lastCheckinDate: '2026-12-01',
  });

  const calls = [];
  global.fetch = async (url, init) => {
    calls.push({ url, auth: init?.headers?.Authorization });
    if (url.endsWith('/api/v1/me')) {
      if (init?.headers?.Authorization === 'Bearer expired-resume-at') {
        return makeJsonResponse(401, { error: 'Expirado' });
      }
      return makeJsonResponse(200, { user: SAMPLE_USER });
    }
    if (url.endsWith('/api/v1/auth/refresh')) {
      await new Promise((r) => setTimeout(r, 15));
      return makeJsonResponse(200, {
        accessToken: 'fresh-resume-at',
        refreshToken: 'rt-resume-2',
        expiresIn: 900,
        user: SAMPLE_USER,
      });
    }
    if (url.endsWith('/api/v1/checkin')) {
      throw new Error('/checkin não deveria ser chamado após /refresh já registrar o DAU de hoje');
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  // Chamadas simultâneas (ex.: AppState + NetInfo) compartilham 1 única sincronização
  await Promise.all([syncSessionOnResume(), syncSessionOnResume()]);

  assert.strictEqual(
    calls.filter((c) => c.url.endsWith('/api/v1/auth/refresh')).length,
    1,
    'Deve disparar exatamente 1 /refresh'
  );
  assert.strictEqual(
    calls.filter((c) => c.url.endsWith('/api/v1/checkin')).length,
    0,
    'Não deve disparar /checkin redundante após /refresh'
  );
  assert.strictEqual(getAuthState().lastCheckinDate, getTodayBrtDate());
});

test('AppState foreground sync ignores inactive -> active overlays and triggers on background -> active', async () => {
  global.__SONARY_SKIP_BOOT_WARMUP__ = false;
  resetAuthForTest({
    authenticated: true,
    user: SAMPLE_USER,
    accessToken: 'at-appstate',
    refreshToken: 'rt-appstate',
    lastCheckinDate: getTodayBrtDate(),
  });

  let meCalls = 0;
  global.fetch = async (url) => {
    if (url.endsWith('/api/v1/me')) {
      meCalls += 1;
      return makeJsonResponse(200, { user: SAMPLE_USER });
    }
    return makeJsonResponse(200, { ok: true });
  };

  let tree;
  await actAsync(async () => {
    AppState.currentState = 'active';
    tree = renderer.create(React.createElement(App));
    await new Promise((r) => setTimeout(r, 25));
  });
  const callsAfterBoot = meCalls;
  assert.ok(callsAfterBoot >= 1);

  // Popup do sistema (inactive -> active) não deve redisparar /me
  await actAsync(async () => {
    AppState.__emitState('inactive');
    AppState.__emitState('active');
    await new Promise((r) => setTimeout(r, 20));
  });
  assert.strictEqual(meCalls, callsAfterBoot);

  // Retorno real do segundo plano (background -> active) deve sincronizar
  await actAsync(async () => {
    AppState.__emitState('background');
    AppState.__emitState('active');
    await new Promise((r) => setTimeout(r, 20));
  });
  assert.strictEqual(meCalls, callsAfterBoot + 1);

  tree.unmount();
});

test('Keystore resilience: transient SecureStore read failure preserves cached session and partial write updates memoryRefreshToken', async () => {
  secureStoreMock.__reset();
  resetAuthForTest({ authenticated: false });

  // 1. Erro transitório no SecureStore durante hydrateAuthSession não pode deslogar nem apagar cachedUser
  const originalGetItem = secureStoreMock.getItemAsync;
  secureStoreMock.getItemAsync = async () => {
    throw new Error('Android Keystore temporarily locked');
  };
  try {
    const snap = await hydrateAuthSession({
      rawCachedUser: JSON.stringify(SAMPLE_USER),
      rawLastCheckinDate: '2026-12-08',
    });
    assert.strictEqual(snap.status, 'authenticated');
    assert.strictEqual(snap.user?.email, SAMPLE_USER.email);
  } finally {
    secureStoreMock.getItemAsync = originalGetItem;
  }

  // 2. Se salvar accessToken falhar após salvar o novo refreshToken, a RAM já deve apontar para rt-v2
  secureStoreMock.__reset();
  resetAuthForTest({
    authenticated: true,
    user: SAMPLE_USER,
    accessToken: 'at-old',
    refreshToken: 'rt-v1',
  });

  const originalSetItem = secureStoreMock.setItemAsync;
  let failAccessWrite = true;
  secureStoreMock.setItemAsync = async (key, value) => {
    if (key === SECURE_ACCESS_TOKEN_KEY && failAccessWrite) {
      failAccessWrite = false;
      throw new Error('Transient Keystore write failure on accessToken');
    }
    return originalSetItem(key, value);
  };

  const sentRefreshTokens = [];
  global.fetch = async (url, init) => {
    if (url.endsWith('/api/v1/auth/refresh')) {
      const body = JSON.parse(init.body);
      sentRefreshTokens.push(body.refreshToken);
      return makeJsonResponse(200, {
        accessToken: sentRefreshTokens.length === 1 ? 'at-v2' : 'at-v3',
        refreshToken: sentRefreshTokens.length === 1 ? 'rt-v2' : 'rt-v3',
        expiresIn: 900,
        user: SAMPLE_USER,
      });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  try {
    await assert.rejects(() => refreshSessionSingleFlight('at-old'));
    // Próxima tentativa deve usar rt-v2 (já salvo), NUNCA reenviar rt-v1
    const nextToken = await refreshSessionSingleFlight('at-old');
    assert.strictEqual(nextToken, 'at-v3');
    assert.deepStrictEqual(sentRefreshTokens, ['rt-v1', 'rt-v2']);
  } finally {
    secureStoreMock.setItemAsync = originalSetItem;
  }
});
