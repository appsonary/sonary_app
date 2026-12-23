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
import { AppState, InteractionManager, StyleSheet, View } from 'react-native';
import { WebView, type WebViewMessageEvent } from 'react-native-webview';
import {
  BackgroundTimerHandle,
  cancelBackgroundTimer,
  scheduleBackgroundTimer,
} from '../services/backgroundTimer';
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
  InvalidMediaResponseError,
  MediaProvider,
  MediaProviderUnavailableError,
  registerMediaProvider,
  resetMediaProvider,
  setMediaProviderBooting,
} from '../services/mediaProvider';

const RPC_TIMEOUT_MS = 15_000;
const BOOT_DEFER_MS = 250;
const PING_TIMEOUT_MS = 2500;
const MAX_AUTO_RECOVERIES_PER_WINDOW = 5;
const AUTO_RECOVERY_WINDOW_MS = 60_000;
const CONSECUTIVE_SILENT_TIMEOUTS_FOR_RECOVERY = 2;

export interface WebViewRpcBridgeHandle {
  callMethod: <T = unknown>(method: string, args: unknown[]) => Promise<T>;
  ping: (timeoutMs?: number) => Promise<boolean>;
  handleMessage: (rawData: string) => void;
  dispose: (reason?: string) => void;
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: BackgroundTimerHandle;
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
  var activeProvider = null;

  function postToHost(msg) {
    if (window.ReactNativeWebView && typeof window.ReactNativeWebView.postMessage === "function") {
      window.ReactNativeWebView.postMessage(JSON.stringify(msg));
    }
  }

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
        postToHost({ type: "http_fetch_abort", id: id });
        var abortErr = new Error("Aborted");
        abortErr.name = "AbortError";
        reject(abortErr);
      };
      if (signal && typeof signal.addEventListener === "function") {
        signal.addEventListener("abort", onAbort, { once: true });
      }

      pendingFetches[id] = {
        resolve: function(payload) {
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
        },
        reject: function(errPayload) {
          if (signal && typeof signal.removeEventListener === "function") {
            signal.removeEventListener("abort", onAbort);
          }
          var err = new Error(String((errPayload && errPayload.message) || "Network request failed"));
          if (errPayload && errPayload.name) err.name = String(errPayload.name);
          reject(err);
        }
      };

      postToHost({
        type: "http_fetch",
        id: id,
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
          return activeProvider[method].apply(activeProvider, args);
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
  rpcTimeoutMs?: number;
}): { provider: MediaProvider; bridge: WebViewRpcBridgeHandle } {
  const { manifest, sendToSandbox, onReady, onFatalError, onUnresponsive } = options;
  const timeoutMs = options.rpcTimeoutMs ?? RPC_TIMEOUT_MS;

  let rpcSeq = 1;
  let pingSeq = 1;
  let isReady = false;
  let disposed = false;
  let lastSandboxActivityAt = 0;
  let consecutiveSilentTimeouts = 0;
  const pendingRpcs = new Map<string, PendingRpc>();
  const pendingPings = new Map<string, { resolve: (ok: boolean) => void; timer: BackgroundTimerHandle }>();
  const activeFetchControllers = new Map<string, AbortController>();
  const queuedBeforeReady: Array<() => void> = [];

  const syncHelpers = createDeclarativeSyncHelpers(manifest.syncRules);

  const callMethod = <T = unknown>(method: string, args: unknown[]): Promise<T> => {
    if (disposed) {
      return Promise.reject(new Error('Runtime da extensão foi encerrado.'));
    }

    return new Promise<T>((resolve, reject) => {
      const dispatch = () => {
        if (disposed) {
          reject(new Error('Runtime da extensão foi encerrado.'));
          return;
        }
        const id = `r_${rpcSeq++}`;
        const sentAt = Date.now();
        const timer = scheduleBackgroundTimer(() => {
          pendingRpcs.delete(id);
          // Só conta como WebView morta/congelada quando não houve nenhuma atividade do sandbox após o envio
          if (lastSandboxActivityAt < sentAt) {
            consecutiveSilentTimeouts += 1;
            if (consecutiveSilentTimeouts >= CONSECUTIVE_SILENT_TIMEOUTS_FOR_RECOVERY && !disposed) {
              consecutiveSilentTimeouts = 0;
              onUnresponsive?.(`WebView sem resposta após ${CONSECUTIVE_SILENT_TIMEOUTS_FOR_RECOVERY} timeouts (${method})`);
            }
          }
          reject(new Error(`Timeout (${timeoutMs}ms) ao executar "${method}" na extensão.`));
        }, timeoutMs);

        pendingRpcs.set(id, {
          resolve: (val) => resolve(val as T),
          reject,
          timer,
        });

        try {
          sendToSandbox({ type: 'rpc_call', id, method, args });
        } catch (err) {
          cancelBackgroundTimer(timer);
          pendingRpcs.delete(id);
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      };

      if (isReady) {
        dispatch();
      } else {
        queuedBeforeReady.push(dispatch);
      }
    });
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
        const fn = queuedBeforeReady.shift();
        fn?.();
      }
      onReady?.();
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
        pendingRpcs.delete(msg.id);
        pending.resolve(msg.result);
      }
      return;
    }

    if (msg.type === 'rpc_error' && typeof msg.id === 'string') {
      const pending = pendingRpcs.get(msg.id);
      if (pending) {
        cancelBackgroundTimer(pending.timer);
        pendingRpcs.delete(msg.id);
        pending.reject(reconstructRpcError((msg.error || {}) as Record<string, any>));
      }
      return;
    }

    if (msg.type === 'http_fetch_abort' && typeof msg.id === 'string') {
      const ctrl = activeFetchControllers.get(msg.id);
      if (ctrl) {
        activeFetchControllers.delete(msg.id);
        ctrl.abort();
      }
      return;
    }

    if (msg.type === 'http_fetch' && typeof msg.id === 'string' && typeof msg.url === 'string') {
      const reqId = msg.id;
      const reqUrl = msg.url;
      const reqInit = (msg.init || {}) as ExtensionFetchInit;
      const fetchController = new AbortController();
      activeFetchControllers.set(reqId, fetchController);
      void executeExtensionFetch(reqUrl, reqInit, undefined, manifest.allowedHosts, fetchController.signal)
        .then((payload) => {
          if (!disposed) {
            sendToSandbox({ type: 'http_fetch_result', id: reqId, payload });
          }
        })
        .catch((err: unknown) => {
          if (!disposed) {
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
          if (activeFetchControllers.get(reqId) === fetchController) {
            activeFetchControllers.delete(reqId);
          }
        });
    }
  };

  const dispose = (reason: string = 'Extensão desativada.') => {
    if (disposed) return;
    disposed = true;
    queuedBeforeReady.length = 0;
    for (const [, pending] of pendingRpcs) {
      cancelBackgroundTimer(pending.timer);
      pending.reject(new Error(reason));
    }
    pendingRpcs.clear();
    for (const [, pending] of pendingPings) {
      cancelBackgroundTimer(pending.timer);
      pending.resolve(false);
    }
    pendingPings.clear();
    for (const [, ctrl] of activeFetchControllers) {
      ctrl.abort();
    }
    activeFetchControllers.clear();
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
    bridge: { callMethod, ping, handleMessage, dispose },
  };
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
  const webViewRef = useRef<WebView | null>(null);
  const bridgeRef = useRef<WebViewRpcBridgeHandle | null>(null);
  const recoveryTimestampsRef = useRef<number[]>([]);

  useEffect(() => {
    const unsub = subscribeExtensionManager(setSnapshot);
    setSnapshot(getExtensionManagerSnapshot());
    return unsub;
  }, []);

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

  const triggerWebViewRecovery = useCallback((reason: string) => {
    const now = Date.now();
    recoveryTimestampsRef.current = recoveryTimestampsRef.current.filter(
      (ts) => now - ts < AUTO_RECOVERY_WINDOW_MS
    );
    if (recoveryTimestampsRef.current.length >= MAX_AUTO_RECOVERIES_PER_WINDOW) {
      bridgeRef.current?.dispose('Limite de recargas da WebView atingido.');
      bridgeRef.current = null;
      resetMediaProvider();
      setMediaProviderBooting(false);
      reportExtensionRuntimeError(
        `WebView da extensão parou de responder repetidamente (${reason}).`
      );
      return;
    }
    recoveryTimestampsRef.current.push(now);
    console.warn(`[MediaProviderWebViewHost] Recarregando sandbox isolada (${reason})...`);
    bridgeRef.current?.dispose('Recarregando runtime da extensão.');
    bridgeRef.current = null;
    setMediaProviderBooting(true);
    setReloadNonce((n) => n + 1);
  }, []);

  // Ao voltar do segundo plano: se estava em erro após atingir limite, tenta reidratar;
  // se estava ativa, verifica com ping leve se o renderer Android não congelou/morreu.
  useEffect(() => {
    let prevState = AppState?.currentState || 'active';
    const sub = AppState?.addEventListener?.('change', (nextState) => {
      const returnedFromBackground = prevState !== 'active' && nextState === 'active';
      prevState = nextState;
      if (!returnedFromBackground) return;
      const latest = getExtensionManagerSnapshot();
      if (latest.status === 'error' && latest.installed?.enabled) {
        recoveryTimestampsRef.current = [];
        void hydrateExtensionBundleAndVerify();
        return;
      }
      if (!shouldRun) return;
      const activeBridge = bridgeRef.current;
      if (!activeBridge) return;
      void activeBridge.ping(PING_TIMEOUT_MS).then((alive) => {
        if (!alive && bridgeRef.current === activeBridge) {
          triggerWebViewRecovery('resume_ping_timeout');
        }
      });
    });
    return () => {
      sub?.remove?.();
    };
  }, [shouldRun, triggerWebViewRecovery]);

  const html = useMemo(() => {
    if (!shouldRun || !bundleCode) return null;
    return buildSandboxHtml(bundleCode);
  }, [shouldRun, bundleCode]);

  useEffect(() => {
    if (!shouldRun || !manifest || !html) {
      bridgeRef.current?.dispose('Extensão inativa.');
      bridgeRef.current = null;
      return;
    }

    const { provider, bridge } = createWebViewProviderBridge({
      manifest,
      sendToSandbox: (msg) => {
        const serialized = JSON.stringify(msg);
        webViewRef.current?.injectJavaScript(
          `window.__SONARY_ON_HOST_MESSAGE__ && window.__SONARY_ON_HOST_MESSAGE__(${serialized}); true;`
        );
      },
      onReady: () => {
        // Não limpa recoveryTimestampsRef aqui: a janela deslizante de 60s expira sozinha,
        // evitando loop infinito em crash imediatamente após onReady.
        registerMediaProvider(provider);
        reportExtensionRuntimeReady();
      },
      onFatalError: (errMsg) => {
        resetMediaProvider();
        reportExtensionRuntimeError(errMsg);
      },
      onUnresponsive: (reason) => {
        triggerWebViewRecovery(reason);
      },
    });

    bridgeRef.current = bridge;

    return () => {
      bridge.dispose('Extensão recarregada ou desmontada.');
      if (bridgeRef.current === bridge) {
        bridgeRef.current = null;
      }
    };
  }, [shouldRun, bundleKey, reloadNonce, html, triggerWebViewRecovery]);

  if (!shouldRun || !html) {
    return null;
  }

  return (
    <View style={styles.hiddenContainer} pointerEvents="none" testID="media-provider-webview-host">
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
