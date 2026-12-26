// tests/rpc_timeout_resilience.test.js
// Testes de resiliência de timeout RPC da extensão, sonda de WebView congelada e proteção anti-429 na busca.
const test = require('node:test');
const assert = require('node:assert');
const vm = require('vm');
const React = require('react');
const renderer = require('react-test-renderer');
const { NativeEventEmitter, NativeModules } = require('react-native');
const AppModule = require('../App');
const App = AppModule.default;
const api = require('../services/api');
const {
  buildSandboxHtml,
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
      rpcId: rpcCall.id,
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
  const stuckCall = sent.filter((m) => m.type === 'rpc_call')[1];
  bridge.handleMessage(
    JSON.stringify({
      type: 'http_fetch',
      id: 'f_stuck_2',
      rpcId: stuckCall.id,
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

test('Bridge RPC isola timeout por RPC paralelo e aborta fetches órfãos ao expirar', async () => {
  const { manifest } = getTestExtensionFixture();
  const fetchSignalsByUrl = new Map();
  let releaseWorker2Fetch = null;

  global.fetch = (url, init) => {
    fetchSignalsByUrl.set(String(url), init?.signal);
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        const err = new Error('Aborted');
        err.name = 'AbortError';
        reject(err);
      };
      init?.signal?.addEventListener?.('abort', onAbort, { once: true });
      if (String(url).includes('worker2')) {
        releaseWorker2Fetch = () => {
          init?.signal?.removeEventListener?.('abort', onAbort);
          resolve({
            ok: true,
            status: 200,
            statusText: 'OK',
            url: String(url),
            headers: { forEach: () => {} },
            text: async () => '{"ok":true}',
          });
        };
      }
    });
  };

  const sent = [];
  const { bridge } = createWebViewProviderBridge({
    manifest,
    sendToSandbox: (msg) => sent.push(msg),
    rpcTimeoutMs: 45,
    rpcMaxTimeoutMs: 180,
  });
  bridge.handleMessage(JSON.stringify({ type: 'ready', providerId: manifest.id }));

  // 1. Worker 1 dispara r_1 (travado sem fetch próprio) enquanto Worker 2 dispara r_2 com fetch correlacionado ativo
  const stuckRpc1 = bridge.callMethod('searchTracks', ['stuck worker 1']);
  const activeRpc2 = bridge.callMethod('searchTracks', ['active worker 2']);
  const rpcCalls = sent.filter((m) => m.type === 'rpc_call');
  assert.strictEqual(rpcCalls.length, 2);
  const [call1, call2] = rpcCalls;

  bridge.handleMessage(
    JSON.stringify({
      type: 'http_fetch',
      id: 'f_worker2',
      rpcId: call2.id,
      url: 'https://media.example.com/worker2',
      init: { method: 'GET' },
    })
  );

  // r_1 NÃO deve ser estendido até 180ms pelo fetch de r_2 — deve estourar no timeout base (45ms)
  await assert.rejects(() => stuckRpc1, /Timeout \(45ms\)/);

  // r_2 continua vivo além de 45ms porque o fetch correlacionado é dele, e conclui normalmente
  await new Promise((r) => setTimeout(r, 25));
  assert.strictEqual(fetchSignalsByUrl.get('https://media.example.com/worker2')?.aborted, false);
  releaseWorker2Fetch();
  await new Promise((r) => setTimeout(r, 10));
  bridge.handleMessage(
    JSON.stringify({
      type: 'rpc_result',
      id: call2.id,
      result: [{ id: 'w2_ok', title: 'Worker 2 Track' }],
    })
  );
  const res2 = await activeRpc2;
  assert.strictEqual(res2[0].id, 'w2_ok');

  // 2. Quando um RPC com fetch correlacionado atinge o teto de timeout, seu AbortController é abortado (sem fetch órfão)
  const orphanRpc = bridge.callMethod('searchTracks', ['orphan fetch']);
  const call3 = sent.filter((m) => m.type === 'rpc_call')[2];
  bridge.handleMessage(
    JSON.stringify({
      type: 'http_fetch',
      id: 'f_orphan',
      rpcId: call3.id,
      url: 'https://media.example.com/orphan',
      init: { method: 'GET' },
    })
  );
  await assert.rejects(() => orphanRpc, /Timeout \(180ms\)/);
  assert.strictEqual(
    fetchSignalsByUrl.get('https://media.example.com/orphan')?.aborted,
    true,
    'Fetch correlacionado a RPC expirado deve ser abortado no host'
  );

  bridge.dispose();

  // 3. Verifica no bootstrapScript real (VM) que `sandboxFetch` propaga `rpcId` distinto sob 2 RPCs paralelos
  const capturedHttpFetches = [];
  const bundleCode = `
    globalThis.__SONARY_REGISTER_PROVIDER__({
      id: "vm-rpc-corr",
      searchTracks: function(q) {
        return fetch("https://media.example.com/q?s=" + encodeURIComponent(q)).then(function() { return []; });
      }
    });
  `;
  const html = buildSandboxHtml(bundleCode);
  const scripts = Array.from(html.matchAll(/<script>([\s\S]*?)<\/script>/g)).map((m) => m[1]);
  let vmWin = null;
  const vmBridge = createWebViewProviderBridge({
    manifest,
    sendToSandbox: (msg) => vmWin.__SONARY_ON_HOST_MESSAGE__(msg),
    rpcTimeoutMs: 500,
  });
  vmWin = {
    ReactNativeWebView: {
      postMessage: (raw) => {
        const parsed = JSON.parse(String(raw));
        if (parsed.type === 'http_fetch') capturedHttpFetches.push(parsed);
        vmBridge.bridge.handleMessage(String(raw));
      },
    },
    addEventListener: () => {},
  };
  const ctx = vm.createContext({
    window: vmWin,
    globalThis: undefined,
    JSON,
    Object,
    Array,
    String,
    Number,
    Boolean,
    Error,
    encodeURIComponent,
  });
  ctx.globalThis = ctx;
  vm.runInContext(scripts[0], ctx);
  vm.runInContext(scripts[1], ctx);

  global.fetch = async (url) => ({
    ok: true,
    status: 200,
    statusText: 'OK',
    url: String(url),
    headers: { forEach: () => {} },
    text: async () => '[]',
  });
  await Promise.all([
    vmBridge.provider.searchTracks('first'),
    vmBridge.provider.searchTracks('second'),
  ]);
  assert.strictEqual(capturedHttpFetches.length, 2);
  assert.ok(capturedHttpFetches[0].rpcId && capturedHttpFetches[1].rpcId, 'sandboxFetch deve propagar rpcId');
  assert.notStrictEqual(
    capturedHttpFetches[0].rpcId,
    capturedHttpFetches[1].rpcId,
    'RPCs paralelos devem correlacionar seus respectivos fetches a rpcIds distintos'
  );
  vmBridge.bridge.dispose();
});

/** Liga o bootstrap real da sandbox (Promise e async/await próprios do VM, como na WebView) à bridge. */
function createVmSandbox(bundleCode, bridgeOptions) {
  const { manifest } = getTestExtensionFixture();
  const fromSandbox = [];
  const sentRpcIdByArg = new Map();
  let vmWin = null;
  const { bridge, provider } = createWebViewProviderBridge({
    manifest,
    ...bridgeOptions,
    sendToSandbox: (msg) => {
      if (msg.type === 'rpc_call') sentRpcIdByArg.set(msg.args[0], msg.id);
      vmWin.__SONARY_ON_HOST_MESSAGE__(msg);
    },
  });
  vmWin = {
    ReactNativeWebView: {
      postMessage: (raw) => {
        fromSandbox.push(JSON.parse(String(raw)));
        bridge.handleMessage(String(raw));
      },
    },
    addEventListener: () => {},
  };
  const ctx = vm.createContext({ window: vmWin });
  const html = buildSandboxHtml(bundleCode);
  for (const match of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) {
    vm.runInContext(match[1], ctx);
  }
  return { bridge, provider, fromSandbox, sentRpcIdByArg };
}

/** Rede falsa: responde após `delayFor(path)` ms (null = nunca) e respeita o abort. */
function installFakeNetwork(delayFor) {
  const requests = new Map();
  global.fetch = (url, init) =>
    new Promise((resolve, reject) => {
      const path = String(url).replace('https://media.example.com/', '');
      requests.set(path, init?.signal);
      init?.signal?.addEventListener?.(
        'abort',
        () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })),
        { once: true }
      );
      const delay = delayFor(path);
      if (delay === null) return;
      setTimeout(
        () =>
          resolve({
            ok: true,
            status: 200,
            statusText: 'OK',
            url: String(url),
            headers: { forEach: () => {} },
            text: async () => '[]',
          }),
        delay
      );
    });
  return requests;
}

const ASYNC_BUNDLE = `
  var base = "https://media.example.com/";
  async function step(value) { await null; return value; }
  __SONARY_REGISTER_PROVIDER__({
    id: "vm-async",
    searchTracks: async function(q) {
      await Promise.resolve();
      if (q === "stuck") await new Promise(function() {});
      if (q === "zombie") {
        await fetch(base + "zombie/1");
        try {
          await fetch(base + "zombie/2");
        } catch (e) {
          await step();
          try {
            await fetch(base + "zombie/3");
          } catch (e2) {
            await fetch(base + "zombie/4");
          }
        }
        return [];
      }
      await fetch(base + q + "/1");
      await step(1);
      await 2;
      await fetch(base + q + "/2");
      await new Promise(function(r) { setTimeout(r, 1); });
      await Promise.all([fetch(base + q + "/3"), step().then(function() { return fetch(base + q + "/4"); })]);
      return [{ id: q }];
    }
  });
`;

test('Sandbox: 3 RPCs concorrentes com async/await nativo mantêm o rpcId em todos os fetches pós-await', async () => {
  const requests = installFakeNetwork(() => 45);
  const { bridge, provider, fromSandbox, sentRpcIdByArg } = createVmSandbox(ASYNC_BUNDLE, {
    rpcTimeoutMs: 80,
    rpcMaxTimeoutMs: 1500,
  });

  const stuck = provider.searchTracks('stuck');
  const workerA = provider.searchTracks('a');
  const workerB = provider.searchTracks('b');

  // O travado não é estendido pelos fetches pós-await dos outros dois
  await assert.rejects(() => stuck, /Timeout \(80ms\)/);
  // Os ativos passam do timeout base porque os fetches pós-await são reconhecidos como deles
  assert.deepStrictEqual(await workerA, [{ id: 'a' }]);
  assert.deepStrictEqual(await workerB, [{ id: 'b' }]);

  const fetches = fromSandbox.filter((m) => m.type === 'http_fetch');
  assert.strictEqual(fetches.length, 8);
  assert.strictEqual(requests.size, 8);
  for (const msg of fetches) {
    const owner = msg.url.replace('https://media.example.com/', '').split('/')[0];
    assert.strictEqual(msg.rpcId, sentRpcIdByArg.get(owner), `${msg.url} atribuído ao RPC errado`);
  }
  bridge.dispose();
});

test('Sandbox: RPC expirado tem o fetch pós-await abortado e sua cascata não toca na rede nem contamina outro RPC', async () => {
  const requests = installFakeNetwork((path) => (path === 'zombie/1' ? 5 : null));
  const { bridge, provider, fromSandbox, sentRpcIdByArg } = createVmSandbox(ASYNC_BUNDLE, {
    rpcTimeoutMs: 80,
    rpcMaxTimeoutMs: 160,
  });

  const zombie = provider.searchTracks('zombie');
  await new Promise((r) => setTimeout(r, 120));
  // Único RPC restante quando o zumbi expira: não pode herdar os fetches dele
  const innocent = provider.searchTracks('stuck');
  const innocentResult = assert.rejects(() => innocent, /Timeout \(80ms\)/);

  await assert.rejects(() => zombie, /Timeout \(160ms\)/);
  assert.strictEqual(requests.get('zombie/2')?.aborted, true);
  await innocentResult;

  const zombieId = sentRpcIdByArg.get('zombie');
  const cascade = fromSandbox.filter((m) => m.type === 'http_fetch' && /zombie\/[34]$/.test(m.url));
  assert.strictEqual(cascade.length, 2, 'o catch da extensão tentou os dois fallbacks');
  assert.ok(cascade.every((m) => m.rpcId === zombieId));
  assert.deepStrictEqual(Array.from(requests.keys()), ['zombie/1', 'zombie/2']);
  bridge.dispose();
});

test('Bridge: último RPC travado não herda a atividade dos que acabaram de responder; timer próprio conta', async () => {
  installFakeNetwork(() => 35);
  const { bridge, provider } = createVmSandbox(
    `__SONARY_REGISTER_PROVIDER__({
      id: "vm-last",
      searchTracks: async function(q) {
        if (q === "stuck") await new Promise(function() {});
        if (q === "timers") {
          for (var i = 0; i < 6; i++) await new Promise(function(r) { setTimeout(r, 25); });
          return [{ id: q }];
        }
        await fetch("https://media.example.com/" + q + "/1");
        await fetch("https://media.example.com/" + q + "/2");
        return [{ id: q }];
      }
    });`,
    { rpcTimeoutMs: 100, rpcMaxTimeoutMs: 1500 }
  );
  const stuck = assert.rejects(() => provider.searchTracks('stuck'), /Timeout \(100ms\)/);
  await Promise.all([provider.searchTracks('a'), provider.searchTracks('b')]);
  await stuck;

  // Atividade própria sem fetch (timers) continua estendendo o prazo
  assert.deepStrictEqual(await provider.searchTracks('timers'), [{ id: 'timers' }]);
  bridge.dispose();
});

test('Bridge: trabalho em segundo plano de um RPC já concluído continua com acesso à rede', async () => {
  const requests = installFakeNetwork(() => 0);
  const { bridge, provider } = createVmSandbox(
    `__SONARY_REGISTER_PROVIDER__({
      id: "vm-bg",
      searchTracks: async function() {
        setTimeout(function() { fetch("https://media.example.com/prefetch"); }, 5);
        return [];
      }
    });`,
    { rpcTimeoutMs: 80 }
  );
  await provider.searchTracks('x');
  await new Promise((r) => setTimeout(r, 40));
  assert.strictEqual(requests.has('prefetch'), true);
  bridge.dispose();
});
