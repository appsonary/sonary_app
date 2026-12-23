// tests/background_resilience.test.js
// Testes TDD para o item 5 da auditoria: timers nativos em segundo plano, timeouts OkHttp e WakeMode.NETWORK.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { NativeEventEmitter, NativeModules } = require('react-native');

const withTrackPlayerFGS = require('../plugins/withTrackPlayerFGS');
const withPlaylistImportFGS = require('../plugins/withPlaylistImportFGS');
const withAndroidStartupFix = require('../plugins/withAndroidStartupFix');
const withStreamHeadCacheProxy = require('../plugins/withStreamHeadCacheProxy');
const vm = require('node:vm');
const {
  buildSandboxHtml,
  createWebViewProviderBridge,
} = require('../components/MediaProviderWebViewHost');
const { getTestExtensionFixture } = require('./helpers/extensionFixture');

test.afterEach(() => {
  delete NativeModules.SonaryStreamProxy;
});

test('Item 5b: backgroundTimer agenda no módulo nativo SonaryStreamProxy, dispara via evento e cancela corretamente', () => {
  const scheduled = [];
  const cancelled = [];
  NativeModules.SonaryStreamProxy = {
    scheduleTimer: (id, delayMs) => scheduled.push({ id, delayMs }),
    cancelTimer: (id) => cancelled.push(id),
    cancelAllTimers: () => cancelled.push('*'),
    addListener: () => {},
    removeListeners: () => {},
  };

  const backgroundTimer = require('../services/backgroundTimer');
  backgroundTimer.resetBackgroundTimerForTest();

  let firedCount = 0;
  const handle = backgroundTimer.scheduleBackgroundTimer(() => {
    firedCount += 1;
  }, 15_000);

  assert.strictEqual(scheduled.length, 1, 'Deve delegar o agendamento para NativeModules.SonaryStreamProxy.scheduleTimer');
  assert.strictEqual(scheduled[0].delayMs, 15_000);

  NativeEventEmitter.__emit('SonaryBackgroundTimerFired', { timerId: scheduled[0].id });
  assert.strictEqual(firedCount, 1, 'Callback deve disparar ao receber SonaryBackgroundTimerFired');

  // Re-emitir o mesmo timerId não pode disparar duas vezes
  NativeEventEmitter.__emit('SonaryBackgroundTimerFired', { timerId: scheduled[0].id });
  assert.strictEqual(firedCount, 1);

  // Cancelamento impede execução e avisa o módulo nativo
  let cancelledFired = false;
  const h2 = backgroundTimer.scheduleBackgroundTimer(() => {
    cancelledFired = true;
  }, 5_000);
  backgroundTimer.cancelBackgroundTimer(h2);
  assert.ok(cancelled.includes(scheduled[1].id), 'cancelBackgroundTimer deve chamar cancelTimer nativo');
  NativeEventEmitter.__emit('SonaryBackgroundTimerFired', { timerId: scheduled[1].id });
  assert.strictEqual(cancelledFired, false);

  // cancelAllBackgroundTimers limpa todos os pendentes
  let h3Fired = false;
  backgroundTimer.scheduleBackgroundTimer(() => {
    h3Fired = true;
  }, 5_000);
  backgroundTimer.cancelAllBackgroundTimers();
  NativeEventEmitter.__emit('SonaryBackgroundTimerFired', { timerId: scheduled[2].id });
  assert.strictEqual(h3Fired, false);

  backgroundTimer.cancelBackgroundTimer(handle);
});

test('Item 5b: fallback JS do backgroundTimer mantém o event loop ativo enquanto aguardado e limpa em cancelAllBackgroundTimers', async () => {
  delete NativeModules.SonaryStreamProxy;
  const backgroundTimer = require('../services/backgroundTimer');
  backgroundTimer.resetBackgroundTimerForTest();

  // Sem .unref(), Promises aguardando apenas o timer não disparam beforeExit prematuro no Node 22
  let capturedHandle = null;
  let hadRefWhilePending = false;
  await new Promise((resolve) => {
    capturedHandle = backgroundTimer.scheduleBackgroundTimer(resolve, 10);
    hadRefWhilePending =
      typeof capturedHandle.jsTimer?.hasRef === 'function'
        ? capturedHandle.jsTimer.hasRef()
        : true;
  });
  assert.strictEqual(capturedHandle.kind, 'js');
  assert.strictEqual(hadRefWhilePending, true, 'JS fallback timer não pode usar unref()');

  let leakedFired = false;
  backgroundTimer.scheduleBackgroundTimer(() => {
    leakedFired = true;
  }, 15);
  backgroundTimer.cancelAllBackgroundTimers();
  await new Promise((resolve) => setTimeout(resolve, 35));
  assert.strictEqual(leakedFired, false, 'cancelAllBackgroundTimers deve cancelar timers JS pendentes');
});

test('Item 5b: SonaryStreamProxyModule Kotlin gera scheduleTimer, cancelTimer, evento SonaryBackgroundTimerFired e limpa jobs em invalidate()', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sonary-proxy-timers-'));
  try {
    const manifestDir = path.join(tmpDir, 'android', 'app', 'src', 'main');
    fs.mkdirSync(manifestDir, { recursive: true });
    fs.writeFileSync(
      path.join(manifestDir, 'AndroidManifest.xml'),
      '<manifest><application android:name=".MainApplication"></application></manifest>',
      'utf8'
    );
    withStreamHeadCacheProxy.applyStreamHeadCacheProxyPatches(tmpDir);
    const modKotlin = fs.readFileSync(
      path.join(manifestDir, 'java', 'com', 'sonarypro', 'app', 'streamproxy', 'SonaryStreamProxyModule.kt'),
      'utf8'
    );
    assert.ok(modKotlin.includes('SonaryBackgroundTimerFired'), 'Deve declarar evento SonaryBackgroundTimerFired');
    assert.ok(modKotlin.includes('fun scheduleTimer('), 'Deve expor @ReactMethod scheduleTimer');
    assert.ok(modKotlin.includes('fun cancelTimer('), 'Deve expor @ReactMethod cancelTimer');
    assert.ok(modKotlin.includes('fun cancelAllTimers('), 'Deve expor @ReactMethod cancelAllTimers');
    assert.ok(modKotlin.includes('cancelAllTimerJobs()'), 'invalidate() deve cancelar todos os timer jobs');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Item 5c: patchMainApplicationOkHttpTimeouts configura OkHttpClientProvider com timeouts finitos de forma idempotente', () => {
  assert.strictEqual(
    typeof withAndroidStartupFix.patchMainApplicationOkHttpTimeouts,
    'function',
    'withAndroidStartupFix deve exportar patchMainApplicationOkHttpTimeouts'
  );

  const sampleMainApp = `package com.sonarypro.app

import android.app.Application

class MainApplication : Application() {
  override fun onCreate() {
    super.onCreate()
  }
}
`;

  const patchedOnce = withAndroidStartupFix.patchMainApplicationOkHttpTimeouts(sampleMainApp);
  assert.ok(patchedOnce.includes('OkHttpClientProvider.setOkHttpClientFactory'), 'Deve registrar factory no OkHttpClientProvider');
  assert.ok(patchedOnce.includes('.connectTimeout('), 'Deve configurar connectTimeout finito');
  assert.ok(patchedOnce.includes('.readTimeout('), 'Deve configurar readTimeout finito');
  assert.ok(patchedOnce.includes('.writeTimeout('), 'Deve configurar writeTimeout finito');
  assert.ok(patchedOnce.includes('import com.facebook.react.modules.network.OkHttpClientProvider'));
  assert.ok(patchedOnce.includes('import java.util.concurrent.TimeUnit'));

  const patchedTwice = withAndroidStartupFix.patchMainApplicationOkHttpTimeouts(patchedOnce);
  assert.strictEqual(patchedTwice, patchedOnce, 'Patch de OkHttp no MainApplication deve ser idempotente');
});

test('Item 5c: executeExtensionFetch usa o agendador nativo de timer para abortar fetch preso em segundo plano', async () => {
  const scheduled = [];
  const cancelled = [];
  NativeModules.SonaryStreamProxy = {
    scheduleTimer: (id, delayMs) => scheduled.push({ id, delayMs }),
    cancelTimer: (id) => cancelled.push(id),
    cancelAllTimers: () => {},
    addListener: () => {},
    removeListeners: () => {},
  };

  const backgroundTimer = require('../services/backgroundTimer');
  backgroundTimer.resetBackgroundTimerForTest();

  const { executeExtensionFetch } = require('../services/mediaExtensionManager');
  const origFetch = global.fetch;
  global.fetch = (_url, init) =>
    new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => {
        const err = new Error('Aborted');
        err.name = 'AbortError';
        reject(err);
      });
    });

  try {
    const fetchPromise = executeExtensionFetch('https://example.com/slow', {}, 8000, ['example.com']);
    assert.strictEqual(scheduled.length, 1, 'executeExtensionFetch deve agendar timeout via backgroundTimer nativo');
    assert.strictEqual(scheduled[0].delayMs, 8000);

    NativeEventEmitter.__emit('SonaryBackgroundTimerFired', { timerId: scheduled[0].id });

    await assert.rejects(fetchPromise, (err) => err && err.name === 'AbortError');
  } finally {
    global.fetch = origFetch;
  }
});

test('Item 5d: patchTrackPlayerMusicService injeta wakeMode = WakeMode.NETWORK em PlayerConfig de forma idempotente', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sonary-rntp-wakemode-'));
  try {
    const serviceDir = path.join(
      tmpDir,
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
    fs.mkdirSync(serviceDir, { recursive: true });
    const servicePath = path.join(serviceDir, 'MusicService.kt');
    const sampleMusicService = `package com.doublesymmetry.trackplayer.service
import com.doublesymmetry.kotlinaudio.models.*

class MusicService {
    fun setupPlayer() {
        val playerConfig = PlayerConfig(
            interceptPlayerActionsTriggeredExternally = true,
            handleAudioBecomingNoisy = true,
            handleAudioFocus = false,
            audioContentType = AudioContentType.MUSIC
        )
    }
    override fun onTaskRemoved(rootIntent: Intent?) {
        super.onTaskRemoved(rootIntent)
        exitProcess(0)
    }
}
`;
    fs.writeFileSync(servicePath, sampleMusicService, 'utf8');

    const changedFirst = withTrackPlayerFGS.patchTrackPlayerMusicService(tmpDir);
    assert.strictEqual(changedFirst, true);
    const patched = fs.readFileSync(servicePath, 'utf8');
    assert.ok(patched.includes('wakeMode = WakeMode.NETWORK'), 'Deve configurar wakeMode = WakeMode.NETWORK no PlayerConfig');
    assert.ok(patched.includes('NotificationForwarderActivity'), 'Deve manter proteção existente de onTaskRemoved');
    assert.ok(
      patched.includes('sonary.playlistimport.running'),
      'Deve proteger exitProcess(0) contra encerramento durante importação de playlist ativa'
    );

    const changedSecond = withTrackPlayerFGS.patchTrackPlayerMusicService(tmpDir);
    assert.strictEqual(changedSecond, false, 'Segunda execução deve ser idempotente');

    // Upgrade a partir da guarda antiga de 2 propriedades (downloads + updater)
    const legacyTwoProp = patched.replace(
      'System.getProperty("sonary.downloads.running") != "true" && System.getProperty("sonary.updater.running") != "true" && System.getProperty("sonary.playlistimport.running") != "true"',
      'System.getProperty("sonary.downloads.running") != "true" && System.getProperty("sonary.updater.running") != "true"'
    );
    fs.writeFileSync(servicePath, legacyTwoProp, 'utf8');
    assert.strictEqual(withTrackPlayerFGS.patchTrackPlayerMusicService(tmpDir), true);
    const upgraded = fs.readFileSync(servicePath, 'utf8');
    assert.ok(upgraded.includes('sonary.playlistimport.running'));
    assert.strictEqual(withTrackPlayerFGS.patchTrackPlayerMusicService(tmpDir), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Frente 1: trackMatcher agenda delays e retries via NativeModules.SonaryStreamProxy.scheduleTimer e avança mesmo com setTimeout JS congelado', async () => {
  const scheduled = [];
  const cancelled = [];
  const origSetTimeout = global.setTimeout;
  const origClearTimeout = global.clearTimeout;
  let jsTimeoutCalls = 0;

  NativeModules.SonaryStreamProxy = {
    scheduleTimer: (id, delayMs) => {
      scheduled.push({ id, delayMs });
      // Simula coroutine Kotlin disparando fora do JavaTimerManager do JS
      setImmediate(() => {
        NativeEventEmitter.__emit('SonaryBackgroundTimerFired', { timerId: id });
      });
    },
    cancelTimer: (id) => cancelled.push(id),
    cancelAllTimers: () => {},
    addListener: () => {},
    removeListeners: () => {},
  };

  const backgroundTimer = require('../services/backgroundTimer');
  backgroundTimer.resetBackgroundTimerForTest();
  const { matchExternalTracks } = require('../services/trackMatcher');

  // Congela setTimeout global do JS (simulando JavaTimerManager.onHostPause)
  global.setTimeout = () => {
    jsTimeoutCalls += 1;
    return { unref() {} };
  };
  global.clearTimeout = () => {};

  try {
    let failedOnce = false;
    const batch = await matchExternalTracks(
      [
        { title: 'Alpha', artist: 'Band', durationSec: 200 },
        { title: 'Beta', artist: 'Band', durationSec: 200 },
        { title: 'Gamma', artist: 'Band', durationSec: 200 },
      ],
      {
        concurrency: 1,
        requestDelayMs: 50,
        retryBackoffMs: 350,
        searchTracks: async (q) => {
          if (q.includes('Beta') && !failedOnce) {
            failedOnce = true;
            throw new Error('Timeout transitorio');
          }
          const title = q.replace(/^Band\s+/, '');
          return [
            {
              id: `trk_${title}`,
              title,
              artist: 'Band',
              duration: 200,
              formattedDuration: '3:20',
              thumbnailUrl: 'https://example.com/cover.jpg',
            },
          ];
        },
      }
    );

    assert.strictEqual(batch.cancelled, false);
    assert.strictEqual(batch.matched.length, 3);
    assert.strictEqual(jsTimeoutCalls, 0, 'trackMatcher não deve depender de setTimeout JS em background');
    assert.ok(
      scheduled.some((t) => t.delayMs === 50),
      'Deve agendar requestDelayMs (50ms) no timer nativo'
    );
    assert.ok(
      scheduled.some((t) => t.delayMs === 350),
      'Deve agendar retryBackoffMs (350ms) no timer nativo'
    );

    // Cancelamento via AbortSignal deve cancelar o timer nativo sem vazamento
    const abortScheduled = [];
    NativeModules.SonaryStreamProxy.scheduleTimer = (id, delayMs) => {
      abortScheduled.push({ id, delayMs });
    };
    const controller = new AbortController();
    const cancelPromise = matchExternalTracks(
      [
        { title: 'Um', artist: 'Band', durationSec: 200 },
        { title: 'Dois', artist: 'Band', durationSec: 200 },
      ],
      {
        concurrency: 1,
        requestDelayMs: 10_000,
        retryBackoffMs: 0,
        signal: controller.signal,
        searchTracks: async (q) => {
          const title = q.replace(/^Band\s+/, '');
          return [
            {
              id: `trk_${title}`,
              title,
              artist: 'Band',
              duration: 200,
              formattedDuration: '3:20',
              thumbnailUrl: 'https://example.com/cover.jpg',
            },
          ];
        },
      }
    );
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(abortScheduled.length, 1);
    controller.abort();
    const abortedBatch = await cancelPromise;
    assert.strictEqual(abortedBatch.cancelled, true);
    assert.ok(
      cancelled.includes(abortScheduled[0].id),
      'AbortSignal deve cancelar coroutine nativa pendente'
    );
  } finally {
    global.setTimeout = origSetTimeout;
    global.clearTimeout = origClearTimeout;
    backgroundTimer.resetBackgroundTimerForTest();
  }
});

test('Frente 2b: timers setTimeout/clearTimeout dentro do bundle.js da sandbox delegam para scheduleBackgroundTimer e limpam em dispose()', async () => {
  const scheduled = [];
  const cancelled = [];
  NativeModules.SonaryStreamProxy = {
    scheduleTimer: (id, delayMs) => scheduled.push({ id, delayMs }),
    cancelTimer: (id) => cancelled.push(id),
    cancelAllTimers: () => {},
    addListener: () => {},
    removeListeners: () => {},
  };

  const backgroundTimer = require('../services/backgroundTimer');
  backgroundTimer.resetBackgroundTimerForTest();

  try {
    const { manifest } = getTestExtensionFixture();
    const bundleCode = `
      (function() {
        globalThis.__SONARY_REGISTER_PROVIDER__({
          id: "timer-test-provider",
          searchTracks: function(query) {
            return new Promise(function(resolve) {
              var cancelledId = setTimeout(function() {
                resolve([{ id: "should_not_fire" }]);
              }, 9999);
              clearTimeout(cancelledId);
              setTimeout(function(label) {
                resolve([{ id: "native_timer_ok", title: label, artist: "A", duration: 180, formattedDuration: "3:00", thumbnailUrl: "" }]);
              }, 2500, query);
            });
          },
          warmUp: function() {
            return new Promise(function() {
              setTimeout(function() {}, 30000);
            });
          }
        });
      })();
    `;
    const html = buildSandboxHtml(bundleCode);
    const scripts = Array.from(html.matchAll(/<script>([\s\S]*?)<\/script>/g)).map((m) => m[1]);
    assert.strictEqual(scripts.length, 2);

    let sandboxWindow = null;
    const { provider, bridge } = createWebViewProviderBridge({
      manifest,
      sendToSandbox: (msg) => sandboxWindow.__SONARY_ON_HOST_MESSAGE__(msg),
    });

    sandboxWindow = {
      ReactNativeWebView: {
        postMessage: (data) => bridge.handleMessage(String(data)),
      },
      addEventListener: () => {},
    };
    const sandboxCtx = vm.createContext({
      window: sandboxWindow,
      globalThis: undefined,
      console,
      URL,
      AbortController,
      setTimeout: () => {
        throw new Error('setTimeout > 0ms não deve usar timer nativo do Chromium/VM');
      },
      clearTimeout: () => {},
      Promise,
      JSON,
      Object,
      Array,
      String,
      Number,
      Boolean,
      RegExp,
      Math,
      Date,
      Error,
      isFinite,
    });
    sandboxCtx.globalThis = sandboxCtx;

    vm.runInContext(scripts[0], sandboxCtx);
    vm.runInContext(scripts[1], sandboxCtx);

    const searchPromise = provider.searchTracks('Climax');
    await Promise.resolve();
    await Promise.resolve();
    assert.ok(
      scheduled.some((t) => t.delayMs === 9999),
      'Timer de 9999ms deve ter sido agendado no nativo'
    );
    const cancelledNative = scheduled.find((t) => t.delayMs === 9999);
    assert.ok(
      cancelled.includes(cancelledNative.id),
      'clearTimeout dentro do bundle deve cancelar timer nativo correspondente'
    );
    const activeNative = scheduled.find((t) => t.delayMs === 2500);
    assert.ok(activeNative, 'Timer de 2500ms deve ter sido agendado no nativo');

    NativeEventEmitter.__emit('SonaryBackgroundTimerFired', { timerId: activeNative.id });
    const tracks = await searchPromise;
    assert.strictEqual(tracks.length, 1);
    assert.strictEqual(tracks[0].id, 'native_timer_ok');
    assert.strictEqual(tracks[0].title, 'Climax');

    // Timer pendente no sandbox deve ser cancelado ao dar dispose()
    void provider.warmUp().catch(() => {});
    await Promise.resolve();
    await Promise.resolve();
    const leakTimer = scheduled.find((t) => t.delayMs === 30000);
    assert.ok(leakTimer);
    bridge.dispose();
    assert.ok(
      cancelled.includes(leakTimer.id),
      'bridge.dispose() deve cancelar todos os timers pendentes do sandbox'
    );
  } finally {
    backgroundTimer.resetBackgroundTimerForTest();
  }
});

test('Frente 2a & 4: withPlaylistImportFGS gera setWebViewRendererKeepAlive, RUNNING_PROPERTY e onTaskRemoved no Kotlin', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sonary-playlist-fgs-'));
  try {
    const manifestDir = path.join(tmpDir, 'android', 'app', 'src', 'main');
    fs.mkdirSync(manifestDir, { recursive: true });
    fs.writeFileSync(
      path.join(manifestDir, 'AndroidManifest.xml'),
      '<manifest><application android:name=".MainApplication"></application></manifest>',
      'utf8'
    );

    assert.strictEqual(withPlaylistImportFGS.applyPlaylistImportFGSPatches(tmpDir), true);
    const ktDir = path.join(manifestDir, 'java', 'com', 'sonarypro', 'app', 'playlistimport');
    const serviceKt = fs.readFileSync(path.join(ktDir, 'SonaryPlaylistImportService.kt'), 'utf8');
    const moduleKt = fs.readFileSync(path.join(ktDir, 'SonaryPlaylistImportModule.kt'), 'utf8');

    assert.ok(serviceKt.includes('sonary.playlistimport.running'));
    assert.ok(serviceKt.includes('System.setProperty(RUNNING_PROPERTY, "true")'));
    assert.ok(serviceKt.includes('System.clearProperty(RUNNING_PROPERTY)'));
    assert.ok(serviceKt.includes('override fun onTaskRemoved(rootIntent: Intent?)'));
    assert.ok(serviceKt.includes('NotificationForwarderActivity'));
    assert.ok(serviceKt.includes('SonaryPlaylistImportModule.emitTaskRemovedEvent()'));
    assert.ok(serviceKt.includes('postDelayed('));
    assert.ok(serviceKt.includes('1500L'));

    assert.ok(moduleKt.includes('fun setWebViewRendererKeepAlive(reactTag: Int, keepAlive: Boolean, promise: Promise)'));
    assert.ok(moduleKt.includes('UIManagerHelper.getUIManagerForReactTag'));
    assert.ok(moduleKt.includes('setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, !keepAlive)'));
    assert.ok(moduleKt.includes('fun emitTaskRemovedEvent()'));
    assert.ok(moduleKt.includes('"task_removed"'));

    assert.strictEqual(withPlaylistImportFGS.applyPlaylistImportFGSPatches(tmpDir), false, 'Patch deve ser idempotente');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Auditoria #4: setTimeout(fn, 0) e setTimeout(fn) no bundle da sandbox delegam para scheduleBackgroundTimer(delayMs=0) sem usar timer do Chromium/VM', async () => {
  const scheduled = [];
  NativeModules.SonaryStreamProxy = {
    scheduleTimer: (id, delayMs) => scheduled.push({ id, delayMs }),
    cancelTimer: () => {},
    cancelAllTimers: () => {},
    addListener: () => {},
    removeListeners: () => {},
  };
  const backgroundTimer = require('../services/backgroundTimer');
  backgroundTimer.resetBackgroundTimerForTest();

  try {
    const { manifest } = getTestExtensionFixture();
    const bundleCode = `
      (function() {
        globalThis.__SONARY_REGISTER_PROVIDER__({
          id: "zero-delay-timer-provider",
          searchTracks: function() {
            return new Promise(function(resolve) {
              var out = [];
              setTimeout(function() {
                out.push("zero");
                setTimeout(function() {
                  out.push("omitted");
                  resolve([{ id: out.join("_"), title: "OK", artist: "A", duration: 180, formattedDuration: "3:00", thumbnailUrl: "" }]);
                });
              }, 0);
            });
          }
        });
      })();
    `;
    const html = buildSandboxHtml(bundleCode);
    const scripts = Array.from(html.matchAll(/<script>([\s\S]*?)<\/script>/g)).map((m) => m[1]);
    let sandboxWindow = null;
    const { provider, bridge } = createWebViewProviderBridge({
      manifest,
      sendToSandbox: (msg) => sandboxWindow.__SONARY_ON_HOST_MESSAGE__(msg),
    });
    sandboxWindow = {
      ReactNativeWebView: { postMessage: (data) => bridge.handleMessage(String(data)) },
      addEventListener: () => {},
    };
    const sandboxCtx = vm.createContext({
      window: sandboxWindow,
      globalThis: undefined,
      console,
      URL,
      AbortController,
      setTimeout: () => {
        throw new Error('setTimeout(fn, 0) e setTimeout(fn) não podem usar o setTimeout nativo do Chromium/VM');
      },
      clearTimeout: () => {
        throw new Error('clearTimeout não pode usar o clearTimeout nativo do Chromium/VM');
      },
      Promise,
      JSON,
      Object,
      Array,
      String,
      Number,
      Boolean,
      RegExp,
      Math,
      Date,
      Error,
      isFinite,
    });
    sandboxCtx.globalThis = sandboxCtx;

    vm.runInContext(scripts[0], sandboxCtx);
    vm.runInContext(scripts[1], sandboxCtx);

    const searchPromise = provider.searchTracks('q');
    await Promise.resolve();
    await Promise.resolve();

    const zeroTimers1 = scheduled.filter((t) => t.delayMs === 0);
    assert.strictEqual(zeroTimers1.length, 1, 'setTimeout(fn, 0) deve agendar timer nativo com delayMs=0');
    NativeEventEmitter.__emit('SonaryBackgroundTimerFired', { timerId: zeroTimers1[0].id });

    await Promise.resolve();
    const zeroTimers2 = scheduled.filter((t) => t.delayMs === 0);
    assert.strictEqual(zeroTimers2.length, 2, 'setTimeout(fn) sem delay deve agendar timer nativo com delayMs=0');
    NativeEventEmitter.__emit('SonaryBackgroundTimerFired', { timerId: zeroTimers2[1].id });

    const tracks = await searchPromise;
    assert.strictEqual(tracks[0].id, 'zero_omitted');
    bridge.dispose();
  } finally {
    backgroundTimer.resetBackgroundTimerForTest();
  }
});
