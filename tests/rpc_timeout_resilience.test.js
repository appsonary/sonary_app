// tests/rpc_timeout_resilience.test.js
// Testes de resiliência de timeout RPC da extensão, sonda de WebView congelada e proteção anti-429 na busca.
const test = require('node:test');
const assert = require('node:assert');
const React = require('react');
const renderer = require('react-test-renderer');
const { NativeEventEmitter, NativeModules } = require('react-native');
const AppModule = require('../App');
const App = AppModule.default;
const api = require('../services/api');
const {
  createWebViewProviderBridge,
  MediaProviderWebViewHost,
  RPC_ACTIVE_MAX_TIMEOUT_MS,
  RPC_TIMEOUT_MS,
  SILENT_RPC_PROBE_DELAY_MS,
} = require('../components/MediaProviderWebViewHost');
const {
  executeExtensionFetch,
  inspectExtensionFromUrl,
  installReviewedExtension,
  isExtensionRateLimitedRecently,
  resetExtensionManagerForTest,
} = require('../services/mediaExtensionManager');
const { resetBackgroundTimerForTest } = require('../services/backgroundTimer');
const { initDatabase } = require('../services/database');
const {
  getTestExtensionFixture,
  TEST_EXTENSION_MANIFEST_URL,
} = require('./helpers/extensionFixture');
const {
  actAsync,
  findInputByPlaceholder,
  findSearchActionButton,
  getAllText,
  resetAllMocks,
} = require('./helpers/testUtils');

const origSearchTracksPage = api.searchTracksPage;
const origFetch = global.fetch;

test.beforeEach(async () => {
  delete NativeModules.SonaryStreamProxy;
  resetBackgroundTimerForTest();
  resetExtensionManagerForTest();
  resetAllMocks();
  api.searchTracksPage = origSearchTracksPage;
  AppModule.setSearchRetryDelayForTest(0);
  await initDatabase();
});

test.afterEach(() => {
  delete NativeModules.SonaryStreamProxy;
  resetBackgroundTimerForTest();
  resetExtensionManagerForTest();
  api.searchTracksPage = origSearchTracksPage;
  AppModule.setSearchRetryDelayForTest(null);
  global.fetch = origFetch;
  global.__sonaryWebViewMock = undefined;
});

test('Bridge RPC estende timeout até rpcMaxTimeoutMs enquanto há fetch ativo (zero retries), mas respeita teto rígido', async () => {
  const { manifest } = getTestExtensionFixture();
  assert.strictEqual(RPC_TIMEOUT_MS, 15_000);
  assert.strictEqual(RPC_ACTIVE_MAX_TIMEOUT_MS, 30_000);

  let releaseFetch = null;
  let fetchCalls = 0;
  global.fetch = () => {
    fetchCalls += 1;
    return new Promise((resolve) => {
      releaseFetch = () =>
        resolve({
          ok: true,
          status: 200,
          statusText: 'OK',
          url: 'https://media.example.com/search',
          headers: { forEach: () => {} },
          text: async () => '{"ok":true}',
        });
    });
  };

  const sent = [];
  const { bridge } = createWebViewProviderBridge({
    manifest,
    sendToSandbox: (msg) => sent.push(msg),
    rpcTimeoutMs: 40,
    rpcMaxTimeoutMs: 140,
  });
  bridge.handleMessage(JSON.stringify({ type: 'ready', providerId: manifest.id }));

  // 1. RPC com fetch ativo ultrapassa rpcTimeoutMs (40ms) mas conclui antes do teto (140ms) -> resolve sem erro e com 1 fetch
  const rpcPromise = bridge.callMethod('searchTracksPage', ['chris brown', { targetCount: 30 }]);
  const rpcCall = sent.find((m) => m.type === 'rpc_call');
  assert.ok(rpcCall);

  // Sandbox dispara http_fetch imediatamente
  bridge.handleMessage(
    JSON.stringify({
      type: 'http_fetch',
      id: 'f_slow_1',
      url: 'https://media.example.com/search',
      init: { method: 'GET' },
    })
  );

  // Aguarda passar dos 40ms originais (65ms < 140ms)
  await new Promise((r) => setTimeout(r, 65));
  assert.strictEqual(fetchCalls, 1, 'Não deve duplicar requisições HTTP enquanto aguarda');
  releaseFetch();
  await new Promise((r) => setTimeout(r, 10));
  bridge.handleMessage(
    JSON.stringify({
      type: 'rpc_result',
      id: rpcCall.id,
      result: { tracks: [{ id: 'cb_1', title: 'With You' }], continuationToken: null },
    })
  );

  const page = await rpcPromise;
  assert.strictEqual(page.tracks[0].id, 'cb_1');

  // 2. Fetch preso além do teto rígido (140ms) ainda estoura Timeout sem travar para sempre
  const stuckPromise = bridge.callMethod('searchTracksPage', ['stuck']);
  bridge.handleMessage(
    JSON.stringify({
      type: 'http_fetch',
      id: 'f_stuck_2',
      url: 'https://media.example.com/search',
      init: { method: 'GET' },
    })
  );
  await assert.rejects(() => stuckPromise, /Timeout \(140ms\)/);

  bridge.dispose();
});

test('MediaProviderWebViewHost: sonda local detecta WebView silenciosamente congelada, recarrega e reexecuta RPC uma única vez (zero HTTP duplicado)', async () => {
  const { manifest, bundle } = getTestExtensionFixture();
  const scheduled = [];
  NativeModules.SonaryStreamProxy = {
    scheduleTimer: (id, delayMs) => scheduled.push({ id, delayMs }),
    cancelTimer: () => {},
    cancelAllTimers: () => {},
    addListener: () => {},
    removeListeners: () => {},
  };
  resetBackgroundTimerForTest();

  global.fetch = async (url) => ({
    ok: true,
    status: 200,
    text: async () => (String(url).endsWith('.json') ? JSON.stringify(manifest) : bundle),
  });

  const sentToSandbox = [];
  global.__sonaryWebViewMock = {
    onInjectJavaScript: (code) => {
      const match = String(code).match(/window\.__SONARY_ON_HOST_MESSAGE__\((\{[\s\S]*\})\);/);
      if (match) sentToSandbox.push(JSON.parse(match[1]));
    },
  };

  let tree;
  try {
    const review = await inspectExtensionFromUrl(TEST_EXTENSION_MANIFEST_URL);
    await installReviewedExtension(review);

    await actAsync(async () => {
      tree = renderer.create(
        React.createElement(MediaProviderWebViewHost, { disableBootDefer: true })
      );
    });

    const wv1 = tree.root.findByType('WebView');
    await actAsync(async () => {
      wv1.props.onMessage({
        nativeEvent: { data: JSON.stringify({ type: 'ready', providerId: manifest.id }) },
      });
    });

    // Garante sentAt > lastSandboxActivityAt (WebView congelou após ready)
    await new Promise((r) => setTimeout(r, 5));

    const provider = api.getMediaProvider();
    const searchPromise = provider.searchTracksPage('chris brown', { targetCount: 30 });
    await Promise.resolve();

    const probeTimer = scheduled.find((t) => t.delayMs === SILENT_RPC_PROBE_DELAY_MS);
    assert.ok(probeTimer, 'Deve agendar sonda local leve para RPC silencioso');

    // Dispara a sonda -> envia ping(1200)
    await actAsync(async () => {
      NativeEventEmitter.__emit('SonaryBackgroundTimerFired', { timerId: probeTimer.id });
    });
    const pingTimer = scheduled.find((t) => t.delayMs === 1200);
    assert.ok(pingTimer, 'Sonda silenciosa deve enviar ping local');

    // Ping expira sem pong -> WebView é remontada e RPC mudo é encaminhado 1x para a nova instância
    await actAsync(async () => {
      NativeEventEmitter.__emit('SonaryBackgroundTimerFired', { timerId: pingTimer.id });
    });
    const wv2 = tree.root.findByType('WebView');
    assert.notStrictEqual(wv2, wv1, 'WebView congelada deve ser remontada');

    sentToSandbox.length = 0;
    await actAsync(async () => {
      wv2.props.onMessage({
        nativeEvent: { data: JSON.stringify({ type: 'ready', providerId: manifest.id }) },
      });
    });

    const replayedCall = sentToSandbox.find(
      (m) => m.type === 'rpc_call' && m.method === 'searchTracksPage'
    );
    assert.ok(replayedCall, 'RPC silencioso deve ser reexecutado na nova WebView');

    await actAsync(async () => {
      wv2.props.onMessage({
        nativeEvent: {
          data: JSON.stringify({
            type: 'rpc_result',
            id: replayedCall.id,
            result: {
              tracks: [
                {
                  id: 'cb_replayed',
                  title: 'Loyal',
                  artist: 'Chris Brown',
                  duration: 260,
                  formattedDuration: '4:20',
                  thumbnailUrl: '',
                },
              ],
              continuationToken: null,
            },
          }),
        },
      });
    });

    const result = await searchPromise;
    assert.strictEqual(result.tracks[0].id, 'cb_replayed');
  } finally {
    if (tree) await actAsync(async () => tree.unmount());
  }
});

test('Bridge dispose NUNCA reexecuta RPC que já teve atividade/HTTP na sandbox (anti-429)', async () => {
  const { manifest } = getTestExtensionFixture();
  global.fetch = () => new Promise(() => {}); // pendente

  let forwardedCount = 0;
  const sent = [];
  const { bridge } = createWebViewProviderBridge({
    manifest,
    sendToSandbox: (msg) => sent.push(msg),
    onCallWhileDisposed: () => {
      forwardedCount += 1;
      return Promise.resolve({ tracks: [], continuationToken: null });
    },
    rpcTimeoutMs: 5000,
  });
  bridge.handleMessage(JSON.stringify({ type: 'ready', providerId: manifest.id }));
  await new Promise((r) => setTimeout(r, 5));

  const activeRpc = bridge.callMethod('searchTracksPage', ['chris brown']);
  // Sandbox já iniciou requisição HTTP -> não pode ser duplicada em dispose()
  bridge.handleMessage(
    JSON.stringify({
      type: 'http_fetch',
      id: 'f_active_no_replay',
      url: 'https://media.example.com/search',
      init: { method: 'GET' },
    })
  );

  bridge.dispose('Recarregando runtime da extensão.');
  await assert.rejects(() => activeRpc, /Recarregando runtime/);
  assert.strictEqual(forwardedCount, 0, 'RPC com atividade HTTP não pode sofrer replay em dispose');
});

test('App handleSearch: faz no máximo 1 retry em timeout transitório, bloqueia retry após HTTP 429, deduplica duplo envio e mostra erro amigável', async () => {
  let calls = 0;
  api.searchTracksPage = async (q) => {
    calls += 1;
    if (calls === 1) {
      throw new Error('Timeout (15000ms) ao executar "searchTracksPage" na extensão.');
    }
    return {
      tracks: [
        {
          id: 'cb_retry_ok',
          title: 'Forever',
          artist: 'Chris Brown',
          duration: 278,
          formattedDuration: '4:38',
          thumbnailUrl: '',
        },
      ],
      artists: [],
      continuationToken: null,
    };
  };

  let tree;
  try {
    await actAsync(async () => {
      tree = renderer.create(React.createElement(App));
    });
    const root = tree.root;

    // 1. Timeout transitório sem 429 -> 1 retry automático bem-sucedido
    await actAsync(async () => {
      findInputByPlaceholder(root, 'Buscar faixas').props.onChangeText('chris brown');
    });
    await actAsync(async () => {
      findSearchActionButton(root).props.onPress();
    });
    assert.strictEqual(calls, 2, 'Deve tentar 1x novamente após timeout transitório');
    assert.ok(getAllText(root).includes('Forever'));

    // 2. Quando o firewall observou HTTP 429 recente -> ZERO retries em timeout (proteção anti-429)
    global.fetch = async () => ({
      ok: false,
      status: 429,
      statusText: 'Too Many Requests',
      url: 'https://media.example.com/api',
      headers: { forEach: () => {} },
      text: async () => 'rate limited',
    });
    await executeExtensionFetch('https://media.example.com/api', {}, 5000, ['media.example.com']);
    assert.strictEqual(isExtensionRateLimitedRecently(), true);

    calls = 0;
    api.searchTracksPage = async () => {
      calls += 1;
      throw new Error('Timeout (15000ms) ao executar "searchTracksPage" na extensão.');
    };
    await actAsync(async () => {
      findInputByPlaceholder(root, 'Buscar faixas').props.onChangeText('usher');
    });
    await actAsync(async () => {
      findSearchActionButton(root).props.onPress();
    });
    assert.strictEqual(calls, 1, 'Não deve fazer retry quando houve HTTP 429 recente');
    const errText = getAllText(root);
    assert.ok(
      errText.includes('A busca demorou mais que o esperado'),
      'Deve exibir mensagem amigável em vez de erro técnico bruto'
    );
    assert.strictEqual(
      errText.includes('Timeout (15000ms)'),
      false,
      'Não deve expor erro técnico bruto ao usuário'
    );

    // 3. Erro direto de 429 nunca dispara retry e mostra mensagem de aguardar
    resetExtensionManagerForTest();
    calls = 0;
    api.searchTracksPage = async () => {
      calls += 1;
      throw new Error('HTTP 429 Too Many Requests');
    };
    await actAsync(async () => {
      findInputByPlaceholder(root, 'Buscar faixas').props.onChangeText('rihanna');
    });
    await actAsync(async () => {
      findSearchActionButton(root).props.onPress();
    });
    assert.strictEqual(calls, 1, 'Erro 429 nunca pode disparar retry');
    assert.ok(getAllText(root).includes('Muitas buscas em sequência'));

    // 4. Duplo disparo simultâneo com a mesma query é deduplicado (1 chamada)
    let releaseConcurrent = null;
    calls = 0;
    api.searchTracksPage = () => {
      calls += 1;
      return new Promise((resolve) => {
        releaseConcurrent = () => resolve({ tracks: [], artists: [], continuationToken: null });
      });
    };
    await actAsync(async () => {
      findInputByPlaceholder(root, 'Buscar faixas').props.onChangeText('ne-yo');
    });
    const inputNode = findInputByPlaceholder(root, 'Buscar faixas');
    await actAsync(async () => {
      const p1 = inputNode.props.onSubmitEditing();
      const p2 = inputNode.props.onSubmitEditing();
      releaseConcurrent();
      await Promise.all([p1, p2]);
    });
    assert.strictEqual(calls, 1, 'Envios duplicados simultâneos da mesma query devem ser ignorados');
  } finally {
    if (tree) await actAsync(async () => tree.unmount());
  }
});
