/**
 * Host invisível (0x0) que executa o bundle.js da extensão de MediaProvider
 * dentro de uma WebView isolada (sem cache, cookies ou acesso a arquivos, CSP default-src 'none')
 * comunicando-se exclusivamente via JSON-RPC + ponte controlada host.fetch.
 *
 * NÃO usar `incognito`: no Android ele chama `CookieManager.removeAllCookies` (único por processo)
 * a cada montagem. Como esta sandbox remonta sozinha na recuperação (`reloadNonce`), isso apagava
 * o login da WebView de importação externa no meio da leitura das playlists. A sandbox não
 * precisa de cookies: roda em about:blank e não faz rede própria (tudo passa por host.fetch).
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AppState,
  findNodeHandle,
  InteractionManager,
  NativeModules,
  Platform,
  StyleSheet,
  View,
} from 'react-native';
import { WebView, type WebViewMessageEvent } from 'react-native-webview';
import {
  BackgroundTimerHandle,
  cancelBackgroundTimer,
  scheduleBackgroundTimer,
} from '../services/backgroundTimer';
import {
  ExternalImportJobState,
  getExternalImportJobSnapshot,
  subscribeExternalImportJob,
} from '../services/externalImportQueue';
import {
  createDeclarativeSyncHelpers,
  executeExtensionFetch,
  ExtensionFetchInit,
  ExtensionManagerSnapshot,
  ExtensionManifest,
  getExtensionManagerSnapshot,
  hydrateExtensionBundleAndVerify,
  MAX_EXTERNAL_IMPORT_SCRIPT_BYTES,
  reportExtensionRuntimeError,
  reportExtensionRuntimeReady,
  subscribeExtensionManager,
  validateExternalImportSource,
} from '../services/mediaExtensionManager';
import {
  ExternalImportScriptPayload,
  ExternalImportSource,
  getMediaProvider,
  hasRegisteredMediaProvider,
  InvalidMediaResponseError,
  MediaProvider,
  MediaProviderUnavailableError,
  registerMediaProvider,
  resetMediaProvider,
  setMediaProviderBooting,
} from '../services/mediaProvider';

export const RPC_TIMEOUT_MS = 15_000;
export const RPC_ACTIVE_MAX_TIMEOUT_MS = 30_000;
export const SILENT_RPC_PROBE_DELAY_MS = 5_000;
const BOOT_DEFER_MS = 250;
export const READY_TIMEOUT_MS = 10_000;
const PING_TIMEOUT_MS = 1200;
const RECENT_SANDBOX_ACTIVITY_MS = 5000;
const MAX_SANDBOX_TIMERS = 256;
const MAX_SANDBOX_TIMER_DELAY_MS = 300_000;
const MAX_AUTO_RECOVERIES_PER_WINDOW = 5;
const AUTO_RECOVERY_WINDOW_MS = 60_000;
const CONSECUTIVE_SILENT_TIMEOUTS_FOR_RECOVERY = 2;

export interface WebViewRpcCallOptions {
  replayed?: boolean;
}

export interface WebViewRpcBridgeHandle {
  callMethod: <T = unknown>(
    method: string,
    args: unknown[],
    options?: WebViewRpcCallOptions
  ) => Promise<T>;
  ping: (timeoutMs?: number) => Promise<boolean>;
  isReady: () => boolean;
  getLastSandboxActivityAt: () => number;
  handleMessage: (rawData: string) => void;
  dispose: (reason?: string) => void;
}

interface PendingRpc {
  method: string;
  args: unknown[];
  sentAt: number;
  replayed: boolean;
  hasOwnActivity: boolean;
  lastOwnActivityAt: number;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: BackgroundTimerHandle;
  probeTimer: BackgroundTimerHandle | null;
}

interface ActiveFetchEntry {
  controller: AbortController;
  rpcId: string | null;
}

/**
 * Monta o HTML estático blindado para a sandbox WebView em `about:blank`.
 * A CSP `default-src 'none'; script-src 'unsafe-inline'` bloqueia qualquer acesso direto
 * à rede/imagens/frames dentro da WebView, obrigando todo HTTP a passar pelo firewall `host.fetch`.
 */
export function buildSandboxHtml(bundleCode: string): string {
  // Evita fechamento prematuro da tag <script> caso o bundle contenha literal "</script"
  const safeBundle = bundleCode.replace(/<\/script/gi, '<\\/script');

  const bootstrapScript = `
(function() {
  "use strict";
  var pendingFetches = Object.create(null);
  var fetchSeq = 1;
  var pendingTimers = Object.create(null);
  var timerSeq = 1000001;
  var activeProvider = null;
  var currentRpcId = null;

  // --- Contexto de RPC em cadeias assíncronas -------------------------------------------------
  // Um "await" nativo de Promise nativa não chama Promise.prototype.then. Ele só passa por "then"
  // quando "promise.constructor" difere da Promise intrínseca; por isso o construtor exposto é um
  // substituto equivalente e "then" é um getter, lido de forma síncrona no próprio "await".
  var NativePromise = Promise;
  var nativeThen = NativePromise.prototype.then;
  var settledPromise = NativePromise.resolve();
  // Quantos "await" seguidos de valor comum (que não passam por "then") mantêm o contexto
  var RPC_SCOPE_DEPTH = 8;

  function scheduleRpcScopeEdge(rpcId, depth) {
    nativeThen.call(settledPromise, function() {
      currentRpcId = rpcId;
      if (depth > 1) scheduleRpcScopeEdge(rpcId, depth - 1);
    });
  }

  // A fila de microtasks é FIFO: abrir e fechar o escopo em volta de "fn" cobre exatamente as
  // continuações que "fn" enfileira, inclusive a retomada de uma função async.
  function runWithRpcId(rpcId, fn, thisArg, args) {
    var prevRpcId = currentRpcId;
    currentRpcId = rpcId;
    scheduleRpcScopeEdge(rpcId, RPC_SCOPE_DEPTH);
    try {
      return fn.apply(thisArg, args);
    } finally {
      currentRpcId = prevRpcId;
      scheduleRpcScopeEdge(null, RPC_SCOPE_DEPTH);
    }
  }

  function bindToRpcId(rpcId, fn) {
    if (typeof fn !== "function") return fn;
    return function() {
      return runWithRpcId(rpcId, fn, this, arguments);
    };
  }

  function SandboxPromise(executor) {
    if (!(this instanceof SandboxPromise)) {
      throw new TypeError("Promise constructor cannot be invoked without 'new'");
    }
    return Reflect.construct(NativePromise, [executor], new.target);
  }
  Object.setPrototypeOf(SandboxPromise, NativePromise);
  SandboxPromise.prototype = NativePromise.prototype;
  Object.defineProperty(SandboxPromise, "name", { value: "Promise", configurable: true });
  Object.defineProperty(NativePromise.prototype, "constructor", {
    value: SandboxPromise,
    writable: true,
    configurable: true
  });
  Object.defineProperty(NativePromise.prototype, "then", {
    configurable: true,
    get: function() {
      var readRpcId = currentRpcId;
      return function then(onFulfilled, onRejected) {
        var boundRpcId = readRpcId || currentRpcId;
        return nativeThen.call(
          this,
          bindToRpcId(boundRpcId, onFulfilled),
          bindToRpcId(boundRpcId, onRejected)
        );
      };
    },
    set: function(value) {
      Object.defineProperty(this, "then", { value: value, writable: true, configurable: true });
    }
  });
  globalThis.Promise = SandboxPromise;
  window.Promise = SandboxPromise;

  function postToHost(msg) {
    if (window.ReactNativeWebView && typeof window.ReactNativeWebView.postMessage === "function") {
      window.ReactNativeWebView.postMessage(JSON.stringify(msg));
    }
  }

  function sandboxSetTimeout(fn, delay) {
    var args = Array.prototype.slice.call(arguments, 2);
    var ms = Number(delay);
    if (!isFinite(ms) || ms < 0) ms = 0;
    var id = timerSeq++;
    var cb = typeof fn === "function" ? fn : function() {};
    var boundRpcId = currentRpcId;
    pendingTimers[id] = function() {
      runWithRpcId(boundRpcId, cb, globalThis, args);
    };
    postToHost({
      type: "timer_set",
      id: id,
      rpcId: boundRpcId || undefined,
      delayMs: Math.round(ms)
    });
    return id;
  }

  function sandboxClearTimeout(id) {
    if (id != null && Object.prototype.hasOwnProperty.call(pendingTimers, id)) {
      delete pendingTimers[id];
      postToHost({ type: "timer_clear", id: id, rpcId: currentRpcId || undefined });
    }
  }

  globalThis.setTimeout = sandboxSetTimeout;
  window.setTimeout = sandboxSetTimeout;
  globalThis.clearTimeout = sandboxClearTimeout;
  window.clearTimeout = sandboxClearTimeout;

  function createHeadersMap(raw) {
    var map = Object.create(null);
    if (raw && typeof raw === "object") {
      Object.keys(raw).forEach(function(k) {
        map[k.toLowerCase()] = String(raw[k]);
      });
    }
    return {
      get: function(name) {
        var key = String(name || "").toLowerCase();
        return Object.prototype.hasOwnProperty.call(map, key) ? map[key] : null;
      },
      has: function(name) {
        return Object.prototype.hasOwnProperty.call(map, String(name || "").toLowerCase());
      },
      forEach: function(cb) {
        Object.keys(map).forEach(function(k) { cb(map[k], k); });
      }
    };
  }

  function sandboxFetch(url, init) {
    var boundRpcId = currentRpcId;
    return new Promise(function(resolve, reject) {
      var id = "f_" + (fetchSeq++);
      var reqHeaders = {};
      if (init && init.headers) {
        if (typeof init.headers.forEach === "function") {
          init.headers.forEach(function(v, k) { reqHeaders[k] = String(v); });
        } else if (typeof init.headers === "object") {
          Object.keys(init.headers).forEach(function(k) {
            if (init.headers[k] !== undefined && init.headers[k] !== null) {
              reqHeaders[k] = String(init.headers[k]);
            }
          });
        }
      }

      var signal = init && init.signal;
      if (signal && signal.aborted) {
        var abortErr = new Error("Aborted");
        abortErr.name = "AbortError";
        reject(abortErr);
        return;
      }

      var onAbort = function() {
        delete pendingFetches[id];
        postToHost({ type: "http_fetch_abort", id: id, rpcId: boundRpcId || undefined });
        var abortErr = new Error("Aborted");
        abortErr.name = "AbortError";
        reject(abortErr);
      };
      if (signal && typeof signal.addEventListener === "function") {
        signal.addEventListener("abort", onAbort, { once: true });
      }

      pendingFetches[id] = {
        resolve: bindToRpcId(boundRpcId, function(payload) {
          if (signal && typeof signal.removeEventListener === "function") {
            signal.removeEventListener("abort", onAbort);
          }
          var textBody = String(payload && payload.bodyText || "");
          resolve({
            ok: Boolean(payload && payload.ok),
            status: Number(payload && payload.status || 0),
            statusText: String(payload && payload.statusText || ""),
            url: String(payload && payload.url || url),
            headers: createHeadersMap(payload && payload.headers),
            text: function() { return Promise.resolve(textBody); },
            json: function() {
              try {
                return Promise.resolve(JSON.parse(textBody));
              } catch (e) {
                return Promise.reject(e);
              }
            }
          });
        }),
        reject: bindToRpcId(boundRpcId, function(errPayload) {
          if (signal && typeof signal.removeEventListener === "function") {
            signal.removeEventListener("abort", onAbort);
          }
          var err = new Error(String((errPayload && errPayload.message) || "Network request failed"));
          if (errPayload && errPayload.name) err.name = String(errPayload.name);
          reject(err);
        })
      };

      postToHost({
        type: "http_fetch",
        id: id,
        rpcId: boundRpcId || undefined,
        url: String(url),
        init: {
          method: (init && init.method) ? String(init.method) : "GET",
          headers: reqHeaders,
          body: (init && typeof init.body === "string") ? init.body : undefined
        }
      });
    });
  }

  globalThis.fetch = sandboxFetch;
  window.fetch = sandboxFetch;

  globalThis.__SONARY_REGISTER_PROVIDER__ = function(provider) {
    activeProvider = provider;
    postToHost({
      type: "ready",
      providerId: provider && provider.id ? String(provider.id) : "extension"
    });
  };

  window.__SONARY_ON_HOST_MESSAGE__ = function(msg) {
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "ping") {
      postToHost({ type: "pong", id: msg.id });
      return;
    }
    if (msg.type === "timer_fire") {
      var timerCb = pendingTimers[msg.id];
      if (timerCb) {
        delete pendingTimers[msg.id];
        try {
          timerCb();
        } catch (_err) {
          // Isola exceção do timer para não derrubar o receptor de mensagens
        }
      }
      return;
    }
    if (msg.type === "http_fetch_result") {
      var entry = pendingFetches[msg.id];
      if (entry) {
        delete pendingFetches[msg.id];
        entry.resolve(msg.payload);
      }
      return;
    }
    if (msg.type === "http_fetch_error") {
      var errEntry = pendingFetches[msg.id];
      if (errEntry) {
        delete pendingFetches[msg.id];
        errEntry.reject(msg.error);
      }
      return;
    }
    if (msg.type === "rpc_call") {
      var reqId = msg.id;
      var method = msg.method;
      var args = Array.isArray(msg.args) ? msg.args : [];
      if (!activeProvider || typeof activeProvider[method] !== "function") {
        postToHost({
          type: "rpc_error",
          id: reqId,
          error: { name: "Error", message: "Método não suportado pela extensão: " + String(method) }
        });
        return;
      }
      Promise.resolve()
        .then(function() {
          return runWithRpcId(reqId, activeProvider[method], activeProvider, args);
        })
        .then(function(result) {
          postToHost({ type: "rpc_result", id: reqId, result: result === undefined ? null : result });
        })
        .catch(function(err) {
          postToHost({
            type: "rpc_error",
            id: reqId,
            error: {
              name: (err && err.name) ? String(err.name) : "Error",
              message: (err && err.message) ? String(err.message) : String(err),
              instanceErrors: (err && err.instanceErrors && typeof err.instanceErrors === "object")
                ? err.instanceErrors
                : undefined
            }
          });
        });
    }
  };

  window.addEventListener("error", function(ev) {
    postToHost({
      type: "fatal_error",
      message: String((ev && ev.message) || "Erro de execução na extensão")
    });
  });
})();
`;

  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline';" />
</head>
<body>
<script>${bootstrapScript}</script>
<script>${safeBundle}</script>
</body>
</html>`;
}

function reconstructRpcError(raw: {
  name?: string;
  message?: string;
  instanceErrors?: Record<string, string>;
}): Error {
  const name = raw?.name || 'Error';
  const message = raw?.message || 'Erro na extensão de provedor de mídia.';
  if (
    (name === 'MediaProviderUnavailableError' || name === 'AllInstancesFailedError') &&
    raw?.instanceErrors &&
    typeof raw.instanceErrors === 'object'
  ) {
    return new MediaProviderUnavailableError(raw.instanceErrors);
  }
  if (name === 'InvalidMediaResponseError' || name === 'InvalidApiResponseError') {
    return new InvalidMediaResponseError(message);
  }
  const err = new Error(message);
  err.name = name;
  return err;
}

function isUnsupportedRpcMethodError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err || '');
  return /m[ée]todo n[ãa]o suportado/i.test(msg);
}

/**
 * Cria a ponte RPC + MediaProvider isolado sobre um canal `sendToSandbox` (usado pela WebView e pelos testes).
 */
export function createWebViewProviderBridge(options: {
  manifest: ExtensionManifest;
  sendToSandbox: (msg: Record<string, unknown>) => void;
  onReady?: () => void;
  onFatalError?: (message: string) => void;
  onUnresponsive?: (reason: string) => void;
  onRpcSuccess?: () => void;
  beforeCall?: () => Promise<void> | null;
  onCallWhileDisposed?: <T = unknown>(
    method: string,
    args: unknown[],
    options?: WebViewRpcCallOptions
  ) => Promise<T> | null;
  rpcTimeoutMs?: number;
  rpcMaxTimeoutMs?: number;
  silentProbeDelayMs?: number;
  silentProbePingTimeoutMs?: number;
}): { provider: MediaProvider; bridge: WebViewRpcBridgeHandle } {
  const {
    manifest,
    sendToSandbox,
    onReady,
    onFatalError,
    onUnresponsive,
    onRpcSuccess,
    beforeCall,
    onCallWhileDisposed,
  } = options;
  const timeoutMs = options.rpcTimeoutMs ?? RPC_TIMEOUT_MS;
  const maxTimeoutMs = Math.max(timeoutMs, options.rpcMaxTimeoutMs ?? timeoutMs * 2);
  const silentProbeDelayMs = options.silentProbeDelayMs ?? 0;
  const silentProbePingTimeoutMs = options.silentProbePingTimeoutMs ?? PING_TIMEOUT_MS;

  let rpcSeq = 1;
  let pingSeq = 1;
  let isReady = false;
  let disposed = false;
  let lastSandboxActivityAt = 0;
  let consecutiveSilentTimeouts = 0;
  let silentProbeInFlight = false;
  const pendingRpcs = new Map<string, PendingRpc>();
  // Só timeouts: um RPC concluído ainda pode ter trabalho legítimo em segundo plano na extensão
  const expiredRpcIds = new Set<string>();
  const pendingPings = new Map<string, { resolve: (ok: boolean) => void; timer: BackgroundTimerHandle }>();
  const activeFetchControllers = new Map<string, ActiveFetchEntry>();
  const activeSandboxTimers = new Map<number, BackgroundTimerHandle>();

  const hasActiveFetchForRpc = (rpcId: string): boolean => {
    for (const fetchEntry of activeFetchControllers.values()) {
      if (fetchEntry.rpcId === rpcId) return true;
    }
    return false;
  };

  const abortFetchesForRpc = (rpcId: string): void => {
    for (const [fetchId, fetchEntry] of Array.from(activeFetchControllers.entries())) {
      if (fetchEntry.rpcId === rpcId) {
        activeFetchControllers.delete(fetchId);
        fetchEntry.controller.abort();
      }
    }
  };
  const queuedBeforeReady: Array<{
    method: string;
    args: unknown[];
    replayed: boolean;
    dispatch: () => void;
    resolve: (value: unknown) => void;
    reject: (err: Error) => void;
  }> = [];

  const syncHelpers = createDeclarativeSyncHelpers(manifest.syncRules);

  const callMethod = <T = unknown>(
    method: string,
    args: unknown[],
    callOptions?: WebViewRpcCallOptions
  ): Promise<T> => {
    const replayed = Boolean(callOptions?.replayed);
    const runCall = (): Promise<T> => {
      if (disposed) {
        const forwarded = onCallWhileDisposed?.<T>(method, args, { replayed });
        if (forwarded) return forwarded;
        return Promise.reject(new Error('Runtime da extensão foi encerrado.'));
      }

      return new Promise<T>((resolve, reject) => {
        const dispatch = () => {
          if (disposed) {
            const forwarded = onCallWhileDisposed?.<T>(method, args, { replayed });
            if (forwarded) {
              forwarded.then(resolve, reject);
              return;
            }
            reject(new Error('Runtime da extensão foi encerrado.'));
            return;
          }
          const id = `r_${rpcSeq++}`;
          const sentAt = Date.now();
          let lastCheckAt = sentAt;
          const hardDeadline = sentAt + maxTimeoutMs;

          const entry: PendingRpc = {
            method,
            args,
            sentAt,
            replayed,
            hasOwnActivity: false,
            lastOwnActivityAt: 0,
            resolve: (val) => resolve(val as T),
            reject,
            timer: null as unknown as BackgroundTimerHandle,
            probeTimer: null,
          };

          const onTimeoutTick = () => {
            if (!pendingRpcs.has(id)) return;
            const now = Date.now();
            // Estende até o teto somente quando ESTE RPC tem fetch/atividade própria (evita contaminação entre workers)
            const hasOwnRecentActivity =
              entry.lastOwnActivityAt > lastCheckAt &&
              now - entry.lastOwnActivityAt < timeoutMs / 2;
            const isActivelyWorking =
              now < hardDeadline &&
              (hasActiveFetchForRpc(id) || hasOwnRecentActivity);
            if (isActivelyWorking) {
              lastCheckAt = now;
              const nextDelay = Math.max(1, Math.min(timeoutMs, hardDeadline - now));
              entry.timer = scheduleBackgroundTimer(onTimeoutTick, nextDelay);
              return;
            }

            pendingRpcs.delete(id);
            expiredRpcIds.add(id);
            abortFetchesForRpc(id);
            if (entry.probeTimer) {
              cancelBackgroundTimer(entry.probeTimer);
              entry.probeTimer = null;
            }
            const reportedMs = lastCheckAt > sentAt ? maxTimeoutMs : timeoutMs;
            // Só conta como WebView morta/congelada quando não houve nenhuma atividade do sandbox após o envio
            if (lastSandboxActivityAt < sentAt) {
              consecutiveSilentTimeouts += 1;
              if (consecutiveSilentTimeouts >= CONSECUTIVE_SILENT_TIMEOUTS_FOR_RECOVERY && !disposed) {
                consecutiveSilentTimeouts = 0;
                onUnresponsive?.(`WebView sem resposta após ${CONSECUTIVE_SILENT_TIMEOUTS_FOR_RECOVERY} timeouts (${method})`);
              }
            }
            reject(new Error(`Timeout (${reportedMs}ms) ao executar "${method}" na extensão.`));
          };

          entry.timer = scheduleBackgroundTimer(onTimeoutTick, timeoutMs);

          // Sonda local leve (zero tráfego HTTP) se a WebView ficar totalmente muda após o disparo
          if (silentProbeDelayMs > 0 && silentProbeDelayMs < timeoutMs) {
            entry.probeTimer = scheduleBackgroundTimer(() => {
              entry.probeTimer = null;
              if (
                disposed ||
                !pendingRpcs.has(id) ||
                silentProbeInFlight ||
                lastSandboxActivityAt >= sentAt ||
                activeFetchControllers.size > 0
              ) {
                return;
              }
              silentProbeInFlight = true;
              void ping(silentProbePingTimeoutMs).then((alive) => {
                silentProbeInFlight = false;
                if (
                  !alive &&
                  !disposed &&
                  pendingRpcs.has(id) &&
                  lastSandboxActivityAt < sentAt &&
                  activeFetchControllers.size === 0
                ) {
                  onUnresponsive?.(`silent_rpc_ping_timeout (${method})`);
                }
              });
            }, silentProbeDelayMs);
          }

          pendingRpcs.set(id, entry);

          try {
            sendToSandbox({ type: 'rpc_call', id, method, args });
          } catch (err) {
            cancelBackgroundTimer(entry.timer);
            if (entry.probeTimer) {
              cancelBackgroundTimer(entry.probeTimer);
            }
            pendingRpcs.delete(id);
            reject(err instanceof Error ? err : new Error(String(err)));
          }
        };

        if (isReady) {
          dispatch();
        } else {
          queuedBeforeReady.push({
            method,
            args,
            replayed,
            dispatch,
            resolve: (val) => resolve(val as T),
            reject,
          });
        }
      });
    };

    const gate = !disposed ? beforeCall?.() : null;
    if (gate) {
      return gate.then(runCall);
    }
    return runCall();
  };

  const ping = (pingTimeoutMs: number = PING_TIMEOUT_MS): Promise<boolean> => {
    if (disposed || !isReady) {
      return Promise.resolve(!disposed);
    }
    return new Promise<boolean>((resolve) => {
      const id = `p_${pingSeq++}`;
      const timer = scheduleBackgroundTimer(() => {
        pendingPings.delete(id);
        resolve(false);
      }, Math.max(100, pingTimeoutMs));
      pendingPings.set(id, { resolve, timer });
      try {
        sendToSandbox({ type: 'ping', id });
      } catch {
        cancelBackgroundTimer(timer);
        pendingPings.delete(id);
        resolve(false);
      }
    });
  };

  const handleMessage = (rawData: string) => {
    if (disposed || !rawData) return;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(rawData);
    } catch {
      return;
    }

    lastSandboxActivityAt = Date.now();
    consecutiveSilentTimeouts = 0;
    const originRpcId = typeof msg.rpcId === 'string' ? msg.rpcId : null;
    const originRpc = originRpcId ? pendingRpcs.get(originRpcId) : undefined;
    if (originRpc) {
      // Timers e fetches só contam como atividade do RPC que os criou
      originRpc.hasOwnActivity = true;
      originRpc.lastOwnActivityAt = lastSandboxActivityAt;
    }

    if (msg.type === 'pong' && typeof msg.id === 'string') {
      const pending = pendingPings.get(msg.id);
      if (pending) {
        cancelBackgroundTimer(pending.timer);
        pendingPings.delete(msg.id);
        pending.resolve(true);
      }
      return;
    }

    if (msg.type === 'ready') {
      isReady = true;
      while (queuedBeforeReady.length > 0) {
        const entry = queuedBeforeReady.shift();
        entry?.dispatch();
      }
      onReady?.();
      return;
    }

    if (msg.type === 'timer_set' && typeof msg.id === 'number') {
      const timerId = msg.id;
      const prev = activeSandboxTimers.get(timerId);
      if (prev) {
        cancelBackgroundTimer(prev);
        activeSandboxTimers.delete(timerId);
      }
      if (activeSandboxTimers.size >= MAX_SANDBOX_TIMERS) {
        const oldestKey = activeSandboxTimers.keys().next().value;
        if (oldestKey !== undefined) {
          cancelBackgroundTimer(activeSandboxTimers.get(oldestKey));
          activeSandboxTimers.delete(oldestKey);
        }
      }
      const delayMs = Math.max(
        0,
        Math.min(MAX_SANDBOX_TIMER_DELAY_MS, Math.round(Number(msg.delayMs) || 0))
      );
      const handle = scheduleBackgroundTimer(() => {
        activeSandboxTimers.delete(timerId);
        if (!disposed) {
          try {
            sendToSandbox({ type: 'timer_fire', id: timerId });
          } catch {
            // ignore
          }
        }
      }, delayMs);
      activeSandboxTimers.set(timerId, handle);
      return;
    }

    if (msg.type === 'timer_clear' && typeof msg.id === 'number') {
      const handle = activeSandboxTimers.get(msg.id);
      if (handle) {
        activeSandboxTimers.delete(msg.id);
        cancelBackgroundTimer(handle);
      }
      return;
    }

    if (msg.type === 'fatal_error') {
      const message = String(msg.message || 'Erro fatal na extensão.');
      dispose(message);
      onFatalError?.(message);
      return;
    }

    if (msg.type === 'rpc_result' && typeof msg.id === 'string') {
      const pending = pendingRpcs.get(msg.id);
      if (pending) {
        cancelBackgroundTimer(pending.timer);
        if (pending.probeTimer) {
          cancelBackgroundTimer(pending.probeTimer);
        }
        pendingRpcs.delete(msg.id);
        onRpcSuccess?.();
        pending.resolve(msg.result);
      }
      return;
    }

    if (msg.type === 'rpc_error' && typeof msg.id === 'string') {
      const pending = pendingRpcs.get(msg.id);
      if (pending) {
        cancelBackgroundTimer(pending.timer);
        if (pending.probeTimer) {
          cancelBackgroundTimer(pending.probeTimer);
        }
        pendingRpcs.delete(msg.id);
        pending.reject(reconstructRpcError((msg.error || {}) as Record<string, any>));
      }
      return;
    }

    if (msg.type === 'http_fetch_abort' && typeof msg.id === 'string') {
      const fetchEntry = activeFetchControllers.get(msg.id);
      if (fetchEntry) {
        activeFetchControllers.delete(msg.id);
        fetchEntry.controller.abort();
      }
      return;
    }

    if (msg.type === 'http_fetch' && typeof msg.id === 'string' && typeof msg.url === 'string') {
      const reqId = msg.id;
      if (originRpcId && expiredRpcIds.has(originRpcId)) {
        // Cascata de fallback de um RPC que o host já descartou: encerra sem tocar na rede
        sendToSandbox({
          type: 'http_fetch_error',
          id: reqId,
          error: { name: 'AbortError', message: 'RPC aborted' },
        });
        return;
      }
      const reqUrl = msg.url;
      const reqInit = (msg.init || {}) as ExtensionFetchInit;
      const ownerRpcId = originRpc ? originRpcId : null;
      const fetchController = new AbortController();
      const fetchEntry: ActiveFetchEntry = {
        controller: fetchController,
        rpcId: ownerRpcId,
      };
      activeFetchControllers.set(reqId, fetchEntry);
      void executeExtensionFetch(reqUrl, reqInit, undefined, manifest.allowedHosts, fetchController.signal)
        .then((payload) => {
          if (!disposed) {
            const doneAt = Date.now();
            lastSandboxActivityAt = doneAt;
            if (ownerRpcId) {
              const ownerPending = pendingRpcs.get(ownerRpcId);
              if (ownerPending) {
                ownerPending.lastOwnActivityAt = doneAt;
              }
            }
            sendToSandbox({ type: 'http_fetch_result', id: reqId, payload });
          }
        })
        .catch((err: unknown) => {
          if (!disposed) {
            if (!fetchController.signal.aborted) {
              const doneAt = Date.now();
              lastSandboxActivityAt = doneAt;
              if (ownerRpcId) {
                const ownerPending = pendingRpcs.get(ownerRpcId);
                if (ownerPending) {
                  ownerPending.lastOwnActivityAt = doneAt;
                }
              }
            }
            sendToSandbox({
              type: 'http_fetch_error',
              id: reqId,
              error: {
                name: err instanceof Error ? err.name : 'Error',
                message: err instanceof Error ? err.message : String(err),
              },
            });
          }
        })
        .finally(() => {
          if (activeFetchControllers.get(reqId) === fetchEntry) {
            activeFetchControllers.delete(reqId);
          }
        });
    }
  };

  const dispose = (reason: string = 'Extensão desativada.') => {
    if (disposed) return;
    disposed = true;
    const pendingQueued = queuedBeforeReady.splice(0, queuedBeforeReady.length);
    for (const entry of pendingQueued) {
      const forwarded = onCallWhileDisposed?.(entry.method, entry.args, {
        replayed: entry.replayed,
      });
      if (forwarded) {
        forwarded.then(entry.resolve, entry.reject);
      } else {
        entry.reject(new Error(reason));
      }
    }
    for (const [, pending] of pendingRpcs) {
      cancelBackgroundTimer(pending.timer);
      if (pending.probeTimer) {
        cancelBackgroundTimer(pending.probeTimer);
      }
      // Replay único somente quando a sandbox congelou antes de enviar qualquer mensagem/fetch (zero duplicação HTTP)
      const forwarded =
        !pending.hasOwnActivity && lastSandboxActivityAt < pending.sentAt && !pending.replayed
          ? onCallWhileDisposed?.(pending.method, pending.args, { replayed: true })
          : null;
      if (forwarded) {
        forwarded.then(pending.resolve, pending.reject);
      } else {
        pending.reject(new Error(reason));
      }
    }
    pendingRpcs.clear();
    for (const [, pending] of pendingPings) {
      cancelBackgroundTimer(pending.timer);
      pending.resolve(false);
    }
    pendingPings.clear();
    for (const [, fetchEntry] of activeFetchControllers) {
      fetchEntry.controller.abort();
    }
    activeFetchControllers.clear();
    for (const [, handle] of activeSandboxTimers) {
      cancelBackgroundTimer(handle);
    }
    activeSandboxTimers.clear();
  };

  const provider: MediaProvider = {
    id: manifest.id,
    extractDirectMediaId: syncHelpers.extractDirectMediaId,
    hasLetterboxArtwork: syncHelpers.hasLetterboxArtwork,
    resolveFallbackArtworkUrl: syncHelpers.resolveFallbackArtworkUrl,
    normalizeArtistLabel: syncHelpers.normalizeArtistLabel,
    isProviderVersionSuffix: syncHelpers.isProviderVersionSuffix,
    reconcileStreamMetadataAsync: (track, stream) =>
      callMethod('reconcileStreamMetadata', [track, stream]),
    searchTracksPage: (query, opts) => callMethod('searchTracksPage', [query, opts]),
    searchTracks: (query) => callMethod('searchTracks', [query]),
    searchArtists: (query, limit) => callMethod('searchArtists', [query, limit]),
    getAudioStream: (mediaId) => callMethod('getAudioStream', [mediaId]),
    invalidateStreamCache: (mediaId) => {
      if (isReady && !disposed) {
        void callMethod('invalidateStreamCache', [mediaId]).catch(() => {});
      }
    },
    warmUp: async () => {
      await callMethod('warmUp', []).catch(() => undefined);
    },
    getRelatedTracks: (mediaId, trackTitle, trackArtist) =>
      callMethod('getRelatedTracks', [mediaId, trackTitle, trackArtist]),
    getRelatedContent: (mediaId, trackTitle, trackArtist) =>
      callMethod('getRelatedContent', [mediaId, trackTitle, trackArtist]),
    getTrackRadio: (mediaId, continuationToken, trackTitle, trackArtist) =>
      callMethod('getTrackRadio', [mediaId, continuationToken, trackTitle, trackArtist]),
    getArtistRadio: (artistName, channelId, trackTitle) =>
      callMethod('getArtistRadio', [artistName, channelId, trackTitle]),
    getArtistTopTracks: (browseId, params, fallbackArtist, timeoutMsArg) =>
      callMethod('getArtistTopTracks', [browseId, params, fallbackArtist, timeoutMsArg]),
    getArtistProfile: (artistName, channelId) =>
      callMethod('getArtistProfile', [artistName, channelId]),
    getAlbumDetail: (browseId, fallbackMeta) =>
      callMethod('getAlbumDetail', [browseId, fallbackMeta]),
    clearArtistAndAlbumCaches: () => {
      if (isReady && !disposed) {
        void callMethod('clearArtistAndAlbumCaches', []).catch(() => {});
      }
    },
    getExternalImportSources: async () => {
      if (!manifest.importAuthHosts || manifest.importAuthHosts.length === 0) {
        return [];
      }
      try {
        const raw = await callMethod<ExternalImportSource[] | null>(
          'getExternalImportSources',
          []
        );
        if (!Array.isArray(raw)) return [];
        return raw
          .map((item) => validateExternalImportSource(item, manifest.importAuthHosts))
          .filter((item): item is ExternalImportSource => item !== null);
      } catch (err) {
        if (isUnsupportedRpcMethodError(err)) return [];
        throw err;
      }
    },
    getExternalImportScript: async (sourceId: string) => {
      if (!manifest.importAuthHosts || manifest.importAuthHosts.length === 0 || !sourceId) {
        return null;
      }
      try {
        const raw = await callMethod<ExternalImportScriptPayload | null>(
          'getExternalImportScript',
          [sourceId]
        );
        if (
          !raw ||
          typeof raw !== 'object' ||
          typeof raw.sourceId !== 'string' ||
          typeof raw.scriptCode !== 'string' ||
          !raw.scriptCode.trim()
        ) {
          return null;
        }
        if (raw.scriptCode.length > MAX_EXTERNAL_IMPORT_SCRIPT_BYTES) {
          throw new Error(
            `Script de importação excede o limite de segurança (${Math.round(
              MAX_EXTERNAL_IMPORT_SCRIPT_BYTES / 1024
            )} KB).`
          );
        }
        return {
          sourceId: raw.sourceId.trim(),
          scriptCode: raw.scriptCode,
        };
      } catch (err) {
        if (isUnsupportedRpcMethodError(err)) return null;
        throw err;
      }
    },
  };

  return {
    provider,
    bridge: {
      callMethod,
      ping,
      isReady: () => isReady && !disposed,
      getLastSandboxActivityAt: () => lastSandboxActivityAt,
      handleMessage,
      dispose,
    },
  };
}

interface DeferredGate<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: Error) => void;
  settled: boolean;
}

function createDeferredGate<T>(): DeferredGate<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  const gate: DeferredGate<T> = {
    promise,
    resolve: (val) => {
      if (gate.settled) return;
      gate.settled = true;
      resolve(val);
    },
    reject: (err) => {
      if (gate.settled) return;
      gate.settled = true;
      // Evita UnhandledPromiseRejection se nenhum chamador estiver aguardando a comporta
      promise.catch(() => {});
      reject(err);
    },
    settled: false,
  };
  return gate;
}

export interface MediaProviderWebViewHostProps {
  /** Desabilita o atraso pós-boot (útil em testes). */
  disableBootDefer?: boolean;
}

export const MediaProviderWebViewHost: React.FC<MediaProviderWebViewHostProps> = ({
  disableBootDefer = false,
}) => {
  const [snapshot, setSnapshot] = useState<ExtensionManagerSnapshot>(() =>
    getExtensionManagerSnapshot()
  );
  const [canMountWebView, setCanMountWebView] = useState(disableBootDefer);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [keepRendererAlive, setKeepRendererAlive] = useState<boolean>(
    () => getExternalImportJobSnapshot()?.status === 'running'
  );
  const containerRef = useRef<View | null>(null);
  const webViewRef = useRef<WebView | null>(null);
  const bridgeRef = useRef<WebViewRpcBridgeHandle | null>(null);
  const lastRegisteredProviderRef = useRef<MediaProvider | null>(null);
  const recoveryTimestampsRef = useRef<number[]>([]);
  const recoveryGateRef = useRef<DeferredGate<WebViewRpcBridgeHandle> | null>(null);
  const resumeGateRef = useRef<DeferredGate<void> | null>(null);
  const bgRecoveryAttemptedRef = useRef(false);
  const bgRecoverySuspendedRef = useRef(false);
  const keepRendererAliveRef = useRef(keepRendererAlive);
  keepRendererAliveRef.current = keepRendererAlive;

  const ensureRecoveryGate = useCallback(() => {
    if (!recoveryGateRef.current || recoveryGateRef.current.settled) {
      recoveryGateRef.current = createDeferredGate<WebViewRpcBridgeHandle>();
    }
    return recoveryGateRef.current;
  }, []);

  const resolveRecoveryGate = useCallback((nextBridge: WebViewRpcBridgeHandle) => {
    const gate = recoveryGateRef.current;
    recoveryGateRef.current = null;
    gate?.resolve(nextBridge);
  }, []);

  const rejectRecoveryGate = useCallback((reason: string) => {
    const gate = recoveryGateRef.current;
    recoveryGateRef.current = null;
    gate?.reject(new Error(reason));
  }, []);

  const resolveResumeGate = useCallback(() => {
    const gate = resumeGateRef.current;
    resumeGateRef.current = null;
    gate?.resolve(undefined);
  }, []);

  const syncRendererKeepAlive = useCallback((keepAlive: boolean) => {
    if (Platform.OS !== 'android') return;
    const nativeMod = (NativeModules as Record<string, unknown> | undefined)
      ?.SonaryPlaylistImportService as
      | { setWebViewRendererKeepAlive?: (tag: number, keep: boolean) => Promise<boolean> }
      | undefined;
    if (typeof nativeMod?.setWebViewRendererKeepAlive !== 'function') return;
    const tag =
      typeof findNodeHandle === 'function' && containerRef.current
        ? findNodeHandle(containerRef.current)
        : null;
    if (typeof tag === 'number' && tag > 0) {
      void nativeMod.setWebViewRendererKeepAlive(tag, keepAlive).catch(() => {});
    }
  }, []);

  useEffect(() => {
    const unsub = subscribeExtensionManager(setSnapshot);
    setSnapshot(getExtensionManagerSnapshot());
    return unsub;
  }, []);

  useEffect(() => {
    const syncJob = (job: ExternalImportJobState | null) => {
      setKeepRendererAlive(job?.status === 'running');
    };
    syncJob(getExternalImportJobSnapshot());
    return subscribeExternalImportJob(syncJob);
  }, []);

  useEffect(() => {
    return () => {
      rejectRecoveryGate('Host da extensão desmontado.');
      resolveResumeGate();
      setMediaProviderBooting(false);
      const registeredByThisHost = lastRegisteredProviderRef.current;
      lastRegisteredProviderRef.current = null;
      if (registeredByThisHost && hasRegisteredMediaProvider()) {
        try {
          if (getMediaProvider() === registeredByThisHost) {
            resetMediaProvider();
          }
        } catch {
          // ignore
        }
      }
    };
  }, [rejectRecoveryGate, resolveResumeGate]);

  // Protege Cold Start: adia a montagem da WebView para depois do primeiro frame/interações
  useEffect(() => {
    if (disableBootDefer || canMountWebView) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const scheduleMount = () => {
      if (cancelled) return;
      timer = setTimeout(() => {
        if (!cancelled) setCanMountWebView(true);
      }, BOOT_DEFER_MS);
      (timer as { unref?: () => void }).unref?.();
    };

    const handle =
      typeof InteractionManager?.runAfterInteractions === 'function'
        ? InteractionManager.runAfterInteractions(scheduleMount)
        : (scheduleMount(), null);

    return () => {
      cancelled = true;
      handle?.cancel?.();
      if (timer) clearTimeout(timer);
    };
  }, [disableBootDefer, canMountWebView]);

  const shouldRun = Boolean(
    canMountWebView &&
      snapshot.installed &&
      snapshot.installed.enabled &&
      snapshot.bundleCode &&
      (snapshot.status === 'loading' || snapshot.status === 'active')
  );

  const manifest = snapshot.installed?.manifest ?? null;
  const bundleCode = snapshot.bundleCode ?? null;
  const bundleKey = manifest
    ? `${manifest.id}:${manifest.version}:${manifest.sha256}:${snapshot.installed?.updatedAt ?? 0}`
    : 'none';

  useEffect(() => {
    if (!shouldRun) return;
    syncRendererKeepAlive(keepRendererAlive);
    return () => {
      if (keepRendererAlive) {
        syncRendererKeepAlive(false);
      }
    };
  }, [shouldRun, keepRendererAlive, bundleKey, reloadNonce, syncRendererKeepAlive]);

  const triggerWebViewRecovery = useCallback((reason: string) => {
    const isBackground = (AppState?.currentState || 'active') !== 'active';
    // Em segundo plano, permite no máximo 1 tentativa de recarga; se o OEM voltar a congelar
    // o processo isolado (ex.: economia de bateria), suspende até o retorno ao app sem matar a extensão.
    if (isBackground && bgRecoveryAttemptedRef.current) {
      bgRecoverySuspendedRef.current = true;
      console.warn(
        `[MediaProviderWebViewHost] Suspendendo recargas em segundo plano até retorno ao app (${reason}).`
      );
      setMediaProviderBooting(true);
      rejectRecoveryGate('Sandbox pausada em segundo plano aguardando retorno ao app.');
      bridgeRef.current?.dispose('Sandbox pausada em segundo plano.');
      bridgeRef.current = null;
      return;
    }

    const now = Date.now();
    recoveryTimestampsRef.current = recoveryTimestampsRef.current.filter(
      (ts) => now - ts < AUTO_RECOVERY_WINDOW_MS
    );
    if (recoveryTimestampsRef.current.length >= MAX_AUTO_RECOVERIES_PER_WINDOW) {
      bgRecoverySuspendedRef.current = false;
      rejectRecoveryGate('Limite de recargas da WebView atingido.');
      bridgeRef.current?.dispose('Limite de recargas da WebView atingido.');
      bridgeRef.current = null;
      lastRegisteredProviderRef.current = null;
      resetMediaProvider();
      setMediaProviderBooting(false);
      reportExtensionRuntimeError(
        `WebView da extensão parou de responder repetidamente (${reason}).`
      );
      return;
    }

    if (isBackground) {
      bgRecoveryAttemptedRef.current = true;
    }
    recoveryTimestampsRef.current.push(now);
    console.warn(`[MediaProviderWebViewHost] Recarregando sandbox isolada (${reason})...`);
    // Sinaliza booting e abre a comporta ANTES de descartar a bridge antiga (evita provider zumbi)
    setMediaProviderBooting(true);
    ensureRecoveryGate();
    bridgeRef.current?.dispose('Recarregando runtime da extensão.');
    bridgeRef.current = null;
    setReloadNonce((n) => n + 1);
  }, [ensureRecoveryGate, rejectRecoveryGate]);

  // Ao voltar do segundo plano: retoma recargas suspensas, reidrata se em erro ou valida via ping leve
  // mantendo booting=true durante a checagem rápida para não disparar buscas em bridge congelada.
  useEffect(() => {
    let prevState = AppState?.currentState || 'active';
    const sub = AppState?.addEventListener?.('change', (nextState) => {
      const returnedFromBackground = prevState !== 'active' && nextState === 'active';
      prevState = nextState;
      if (!returnedFromBackground) return;
      bgRecoveryAttemptedRef.current = false;

      const latest = getExtensionManagerSnapshot();
      if (latest.status === 'error' && latest.installed?.enabled) {
        bgRecoverySuspendedRef.current = false;
        recoveryTimestampsRef.current = [];
        void hydrateExtensionBundleAndVerify();
        return;
      }
      if (!shouldRun) return;

      if (bgRecoverySuspendedRef.current) {
        bgRecoverySuspendedRef.current = false;
        recoveryTimestampsRef.current = [];
        triggerWebViewRecovery('resume_from_bg_suspended');
        return;
      }

      const activeBridge = bridgeRef.current;
      if (!activeBridge || !activeBridge.isReady()) {
        triggerWebViewRecovery('resume_stuck_booting');
        return;
      }

      const lastActivity = activeBridge.getLastSandboxActivityAt();
      if (lastActivity > 0 && Date.now() - lastActivity < RECENT_SANDBOX_ACTIVITY_MS) {
        return;
      }

      if (!resumeGateRef.current || resumeGateRef.current.settled) {
        resumeGateRef.current = createDeferredGate<void>();
      }
      setMediaProviderBooting(true);
      void activeBridge.ping(PING_TIMEOUT_MS).then((alive) => {
        if (bridgeRef.current !== activeBridge) {
          resolveResumeGate();
          return;
        }
        if (alive) {
          setMediaProviderBooting(false);
          resolveResumeGate();
          return;
        }
        triggerWebViewRecovery('resume_ping_timeout');
        resolveResumeGate();
      });
    });
    return () => {
      sub?.remove?.();
    };
  }, [shouldRun, triggerWebViewRecovery, resolveResumeGate]);

  const html = useMemo(() => {
    if (!shouldRun || !bundleCode) return null;
    return buildSandboxHtml(bundleCode);
  }, [shouldRun, bundleCode]);

  useEffect(() => {
    if (!shouldRun || !manifest || !html) {
      bgRecoverySuspendedRef.current = false;
      bgRecoveryAttemptedRef.current = false;
      rejectRecoveryGate('Extensão inativa.');
      resolveResumeGate();
      bridgeRef.current?.dispose('Extensão inativa.');
      bridgeRef.current = null;
      return;
    }

    let readyTimeoutHandle: BackgroundTimerHandle | null = null;

    const { provider, bridge } = createWebViewProviderBridge({
      manifest,
      rpcMaxTimeoutMs: RPC_ACTIVE_MAX_TIMEOUT_MS,
      silentProbeDelayMs: SILENT_RPC_PROBE_DELAY_MS,
      sendToSandbox: (msg) => {
        const serialized = JSON.stringify(msg);
        webViewRef.current?.injectJavaScript(
          `window.__SONARY_ON_HOST_MESSAGE__ && window.__SONARY_ON_HOST_MESSAGE__(${serialized}); true;`
        );
      },
      beforeCall: () => {
        const gate = resumeGateRef.current;
        return gate && !gate.settled ? gate.promise : null;
      },
      onCallWhileDisposed: <T,>(
        method: string,
        args: unknown[],
        callOptions?: WebViewRpcCallOptions
      ) => {
        const gate = recoveryGateRef.current;
        if (!gate || gate.settled) return null;
        return gate.promise.then((nextBridge) =>
          nextBridge.callMethod<T>(method, args, callOptions)
        );
      },
      onRpcSuccess: () => {
        bgRecoveryAttemptedRef.current = false;
      },
      onReady: () => {
        cancelBackgroundTimer(readyTimeoutHandle);
        readyTimeoutHandle = null;
        // Não limpa recoveryTimestampsRef aqui: a janela deslizante de 60s expira sozinha,
        // evitando loop infinito em crash imediatamente após onReady.
        lastRegisteredProviderRef.current = provider;
        registerMediaProvider(provider);
        reportExtensionRuntimeReady();
        resolveRecoveryGate(bridge);
        syncRendererKeepAlive(keepRendererAliveRef.current);
      },
      onFatalError: (errMsg) => {
        cancelBackgroundTimer(readyTimeoutHandle);
        readyTimeoutHandle = null;
        rejectRecoveryGate(errMsg);
        resolveResumeGate();
        lastRegisteredProviderRef.current = null;
        resetMediaProvider();
        setMediaProviderBooting(false);
        reportExtensionRuntimeError(errMsg);
      },
      onUnresponsive: (reason) => {
        triggerWebViewRecovery(reason);
      },
    });

    bridgeRef.current = bridge;
    // Watchdog de boot: evita comporta presa caso a WebView remontada congele antes de emitir ready
    readyTimeoutHandle = scheduleBackgroundTimer(() => {
      readyTimeoutHandle = null;
      if (bridgeRef.current === bridge && !bridge.isReady()) {
        triggerWebViewRecovery('ready_timeout');
      }
    }, READY_TIMEOUT_MS);

    return () => {
      cancelBackgroundTimer(readyTimeoutHandle);
      readyTimeoutHandle = null;
      bridge.dispose('Extensão recarregada ou desmontada.');
      if (bridgeRef.current === bridge) {
        bridgeRef.current = null;
      }
    };
  }, [
    shouldRun,
    bundleKey,
    reloadNonce,
    html,
    triggerWebViewRecovery,
    resolveRecoveryGate,
    rejectRecoveryGate,
    resolveResumeGate,
    syncRendererKeepAlive,
  ]);

  if (!shouldRun || !html) {
    return null;
  }

  return (
    <View
      ref={containerRef}
      style={styles.hiddenContainer}
      pointerEvents="none"
      testID="media-provider-webview-host"
    >
      <WebView
        key={`${bundleKey}:${reloadNonce}`}
        ref={webViewRef}
        source={{ html, baseUrl: 'about:blank' }}
        originWhitelist={['about:blank']}
        javaScriptEnabled={true}
        domStorageEnabled={false}
        allowFileAccess={false}
        allowFileAccessFromFileURLs={false}
        allowUniversalAccessFromFileURLs={false}
        thirdPartyCookiesEnabled={false}
        sharedCookiesEnabled={false}
        cacheEnabled={false}
        setSupportMultipleWindows={false}
        onShouldStartLoadWithRequest={(req) => req.url === 'about:blank'}
        onMessage={(event: WebViewMessageEvent) => {
          bridgeRef.current?.handleMessage(event.nativeEvent.data);
        }}
        onRenderProcessGone={() => {
          triggerWebViewRecovery('render_process_gone');
        }}
        onContentProcessDidTerminate={() => {
          triggerWebViewRecovery('content_process_terminated');
        }}
        onError={(syntheticEvent) => {
          const desc = syntheticEvent?.nativeEvent?.description || 'Falha na WebView isolada.';
          reportExtensionRuntimeError(desc);
        }}
        style={styles.hiddenWebView}
      />
    </View>
  );
};

const styles = StyleSheet.create({
  hiddenContainer: {
    position: 'absolute',
    width: 0,
    height: 0,
    opacity: 0,
    overflow: 'hidden',
  },
  hiddenWebView: {
    width: 0,
    height: 0,
    opacity: 0,
  },
});
