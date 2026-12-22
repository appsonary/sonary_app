// tests/background_resilience.test.js
// Testes TDD para o item 5 da auditoria: timers nativos em segundo plano, timeouts OkHttp e WakeMode.NETWORK.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { NativeEventEmitter, NativeModules } = require('react-native');

const withTrackPlayerFGS = require('../plugins/withTrackPlayerFGS');
const withAndroidStartupFix = require('../plugins/withAndroidStartupFix');
const withStreamHeadCacheProxy = require('../plugins/withStreamHeadCacheProxy');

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

    const changedSecond = withTrackPlayerFGS.patchTrackPlayerMusicService(tmpDir);
    assert.strictEqual(changedSecond, false, 'Segunda execução deve ser idempotente');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
