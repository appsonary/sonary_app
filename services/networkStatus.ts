import { useEffect, useState } from 'react';
import NetInfo, { NetInfoState } from '@react-native-community/netinfo';
import {
  BackgroundTimerHandle,
  cancelBackgroundTimer,
  scheduleBackgroundTimer,
} from './backgroundTimer';
import {
  isMediaProviderAvailable,
  isMediaProviderBooting,
  subscribeMediaProviderState,
} from './mediaProvider';

export type NetworkStatus = 'online' | 'weak' | 'offline';

export interface NetworkStatusSnapshot {
  status: NetworkStatus;
  /** True quando houve transição recente de offline -> online (para toast "Conexão restabelecida"). */
  reconnected: boolean;
  /** Incrementado a cada nova queda para diferenciar quedas consecutivas. */
  offlineCycleId: number;
  /** Incrementado somente quando um novo alerta de conexão fraca deve ser exibido (respeitando cooldown). */
  weakAlertId: number;
}

export interface NetworkSample {
  durationMs: number;
  timedOut?: boolean;
  networkError?: boolean;
}

export const OFFLINE_DEBOUNCE_MS = 1800;
export const WEAK_SLOW_THRESHOLD_MS = 4000;
export const WEAK_SLOW_WINDOW_MS = 30_000;
export const WEAK_BUFFERING_THRESHOLD_MS = 7000;
export const WEAK_ALERT_COOLDOWN_MS = 45_000;
export const OFFLINE_UNAVAILABLE_OPACITY = 0.42;

type NetworkListener = (snapshot: NetworkStatusSnapshot) => void;
type ConnectionTypeListener = (connectionType: string) => void;
type SilentReconnectListener = () => void;

let currentStatus: NetworkStatus = 'online';
let currentConnectionType: string = 'unknown';
let offlineCycleId = 0;
let weakAlertId = 0;
let lastWeakAlertAt = 0;
let hasEverBeenOffline = false;
let disconnectedAt: number | null = null;
let wasNetInfoDisconnected = false;

let isMonitorStarted = false;
let netInfoUnsubscribe: (() => void) | null = null;
let offlineDebounceTimer: BackgroundTimerHandle | null = null;
let bufferingWeakTimer: ReturnType<typeof setTimeout> | null = null;
let slowSampleTimestamps: number[] = [];

const listeners = new Set<NetworkListener>();
const connectionTypeListeners = new Set<ConnectionTypeListener>();
const silentReconnectListeners = new Set<SilentReconnectListener>();

function unrefTimer(timer: ReturnType<typeof setTimeout> | null): void {
  if (timer && typeof (timer as any).unref === 'function') {
    (timer as any).unref();
  }
}

function clearOfflineDebounce(): void {
  if (offlineDebounceTimer) {
    cancelBackgroundTimer(offlineDebounceTimer);
    offlineDebounceTimer = null;
  }
}

function clearBufferingWeakTimer(): void {
  if (bufferingWeakTimer) {
    clearTimeout(bufferingWeakTimer);
    bufferingWeakTimer = null;
  }
}

function buildSnapshot(reconnected: boolean = false): NetworkStatusSnapshot {
  return {
    status: currentStatus,
    reconnected,
    offlineCycleId,
    weakAlertId,
  };
}

function notifyListeners(reconnected: boolean = false): void {
  const snapshot = buildSnapshot(reconnected);
  for (const listener of Array.from(listeners)) {
    try {
      listener(snapshot);
    } catch {
      // Isola falhas de assinantes individuais
    }
  }
}

function notifyConnectionTypeListeners(connectionType: string): void {
  for (const listener of Array.from(connectionTypeListeners)) {
    try {
      listener(connectionType);
    } catch {
      // Isola falhas de assinantes individuais
    }
  }
}

function notifySilentReconnectListeners(): void {
  for (const listener of Array.from(silentReconnectListeners)) {
    try {
      listener();
    } catch {
      // Isola falhas de assinantes individuais
    }
  }
}

function isNetInfoOffline(state: NetInfoState): boolean {
  if (state.isConnected === false) return true;
  if (state.isInternetReachable === false) return true;
  return false;
}

function isNetInfoSlowCellular(state: NetInfoState): boolean {
  if (state.type !== 'cellular') return false;
  const details = state.details as { cellularGeneration?: string | null } | null;
  return details?.cellularGeneration === '2g';
}

function transitionToOffline(): void {
  clearOfflineDebounce();
  clearBufferingWeakTimer();
  slowSampleTimestamps = [];
  if (currentStatus === 'offline') return;
  currentStatus = 'offline';
  hasEverBeenOffline = true;
  offlineCycleId += 1;
  notifyListeners(false);
}

function transitionToOnline(): void {
  clearOfflineDebounce();
  const wasOffline = currentStatus === 'offline' && hasEverBeenOffline;
  if (currentStatus === 'online') return;
  currentStatus = 'online';
  slowSampleTimestamps = [];
  notifyListeners(wasOffline);
}

function triggerWeakSignal(now: number = Date.now()): void {
  if (currentStatus === 'offline') return;
  const shouldEmitAlert = lastWeakAlertAt === 0 || now - lastWeakAlertAt >= WEAK_ALERT_COOLDOWN_MS;
  const statusChanged = currentStatus !== 'weak';

  currentStatus = 'weak';
  if (shouldEmitAlert) {
    lastWeakAlertAt = now;
    weakAlertId += 1;
  }
  if (statusChanged || shouldEmitAlert) {
    notifyListeners(false);
  }
}

function handleNetInfoState(state: NetInfoState, immediateOffline: boolean = false): void {
  const nextType = typeof state?.type === 'string' && state.type ? state.type : 'unknown';
  if (nextType !== currentConnectionType) {
    currentConnectionType = nextType;
    notifyConnectionTypeListeners(currentConnectionType);
  }

  if (isNetInfoOffline(state)) {
    wasNetInfoDisconnected = true;
    if (disconnectedAt === null) {
      disconnectedAt = Date.now();
    }
    if (currentStatus === 'offline') return;
    if (immediateOffline) {
      transitionToOffline();
      return;
    }
    if (!offlineDebounceTimer) {
      offlineDebounceTimer = scheduleBackgroundTimer(() => {
        offlineDebounceTimer = null;
        transitionToOffline();
      }, OFFLINE_DEBOUNCE_MS);
    }
    return;
  }

  // Rede voltou ou está conectada
  const prevDisconnectedAt = disconnectedAt;
  const hadRealDisconnect = wasNetInfoDisconnected;
  disconnectedAt = null;
  wasNetInfoDisconnected = false;
  clearOfflineDebounce();

  if (currentStatus === 'offline') {
    transitionToOnline();
  } else if (prevDisconnectedAt !== null && Date.now() - prevDisconnectedAt >= OFFLINE_DEBOUNCE_MS) {
    // O prazo do debounce passou com a tela bloqueada sem o timer disparar: emite offline -> online completo
    transitionToOffline();
    transitionToOnline();
  } else if (hadRealDisconnect) {
    // Retorno real dentro do debounce: permite retomar áudio/fila sem exibir toast ou banner de offline
    notifySilentReconnectListeners();
  }

  if (isNetInfoSlowCellular(state)) {
    triggerWeakSignal();
  } else if (currentStatus === 'weak') {
    transitionToOnline();
  }
}

/**
 * Inicia a assinatura única do NetInfo (idempotente).
 */
export function startNetworkMonitor(): void {
  if (isMonitorStarted) return;
  isMonitorStarted = true;

  try {
    if (typeof NetInfo?.addEventListener === 'function') {
      netInfoUnsubscribe = NetInfo.addEventListener((state) => {
        handleNetInfoState(state, false);
      });
    }
    if (typeof NetInfo?.fetch === 'function') {
      void NetInfo.fetch()
        .then((initialState) => {
          if (initialState && isMonitorStarted) {
            handleNetInfoState(initialState, true);
          }
        })
        .catch(() => {});
    }
  } catch {
    // Fallback silencioso em ambientes sem módulo nativo
  }
}

export function getNetworkStatus(): NetworkStatus {
  return currentStatus;
}

export function getNetworkSnapshot(): NetworkStatusSnapshot {
  return buildSnapshot(false);
}

export function isCurrentlyOffline(): boolean {
  return currentStatus === 'offline';
}

export function getConnectionType(): string {
  return currentConnectionType;
}

export function isWifiConnection(): boolean {
  return currentConnectionType === 'wifi';
}

export function subscribeConnectionType(listener: ConnectionTypeListener): () => void {
  startNetworkMonitor();
  connectionTypeListeners.add(listener);
  return () => {
    connectionTypeListeners.delete(listener);
  };
}

export function subscribeNetworkStatus(listener: NetworkListener): () => void {
  startNetworkMonitor();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Notifica retornos reais do NetInfo (desconectado -> conectado) ocorridos dentro da janela de
 * debounce (sem transição visual para offline/toast), permitindo retomar reprodução presa.
 */
export function subscribeSilentReconnect(listener: SilentReconnectListener): () => void {
  startNetworkMonitor();
  silentReconnectListeners.add(listener);
  return () => {
    silentReconnectListeners.delete(listener);
  };
}

/**
 * Reporta telemetria passiva de chamadas HTTP do provedor de mídia.
 * Detecta conexão fraca via timeout ou 2 requisições lentas consecutivas sem polling ativo.
 */
export function reportNetworkSample(sample: NetworkSample, now: number = Date.now()): void {
  if (currentStatus === 'offline') return;

  if (sample.timedOut) {
    slowSampleTimestamps.push(now);
    triggerWeakSignal(now);
    return;
  }

  if (sample.networkError) {
    // Em erro de rede sem NetInfo ainda ter disparado, solicita rechecagem imediata
    if (typeof NetInfo?.fetch === 'function') {
      void NetInfo.fetch()
        .then((state) => {
          if (state && isNetInfoOffline(state)) {
            transitionToOffline();
          }
        })
        .catch(() => {});
    }
    return;
  }

  if (sample.durationMs >= WEAK_SLOW_THRESHOLD_MS) {
    slowSampleTimestamps = slowSampleTimestamps.filter((ts) => now - ts <= WEAK_SLOW_WINDOW_MS);
    slowSampleTimestamps.push(now);
    if (slowSampleTimestamps.length >= 2) {
      triggerWeakSignal(now);
    }
  } else {
    slowSampleTimestamps = [];
    if (currentStatus === 'weak') {
      currentStatus = 'online';
      notifyListeners(false);
    }
  }
}

/**
 * Reporta estado de buffering contínuo em streams remotos (http/https).
 */
export function reportRemoteBuffering(isBufferingRemote: boolean): void {
  if (!isBufferingRemote || currentStatus === 'offline') {
    clearBufferingWeakTimer();
    return;
  }
  if (bufferingWeakTimer) return;
  bufferingWeakTimer = setTimeout(() => {
    bufferingWeakTimer = null;
    if (currentStatus !== 'offline') {
      triggerWeakSignal();
    }
  }, WEAK_BUFFERING_THRESHOLD_MS);
  unrefTimer(bufferingWeakTimer);
}

/**
 * Hook React leve para componentes reagirem ao estado completo de rede.
 */
export function useNetworkStatus(): NetworkStatus {
  const [status, setStatus] = useState<NetworkStatus>(() => currentStatus);

  useEffect(() => {
    setStatus(currentStatus);
    return subscribeNetworkStatus((snap) => {
      setStatus(snap.status);
    });
  }, []);

  return status;
}

/**
 * Hook React leve para listas de músicas reagirem apenas a online <-> offline,
 * evitando re-renders desnecessários durante oscilações de `weak`.
 */
export function useIsOffline(): boolean {
  const [offline, setOffline] = useState<boolean>(() => currentStatus === 'offline');

  useEffect(() => {
    setOffline(currentStatus === 'offline');
    return subscribeNetworkStatus((snap) => {
      const next = snap.status === 'offline';
      setOffline((prev) => (prev === next ? prev : next));
    });
  }, []);

  return offline;
}

/**
 * Retorna true quando a reprodução de faixas online está indisponível:
 * - aparelho sem internet (offline), OU
 * - nenhuma fonte de músicas (MediaProvider) conectada/ativa (excluindo o breve estado de boot).
 * Faixas baixadas e arquivos locais do dispositivo continuam disponíveis normalmente.
 */
export function useIsOnlinePlaybackUnavailable(): boolean {
  const isOffline = useIsOffline();
  const [providerUnavailable, setProviderUnavailable] = useState<boolean>(
    () => !isMediaProviderAvailable() && !isMediaProviderBooting()
  );

  useEffect(() => {
    const sync = () => {
      setProviderUnavailable(!isMediaProviderAvailable() && !isMediaProviderBooting());
    };
    sync();
    return subscribeMediaProviderState(sync);
  }, []);

  return isOffline || providerUnavailable;
}

export type OnlineContentStatus = 'ready' | 'loading' | 'unavailable';

function getProviderContentStatus(): OnlineContentStatus {
  if (isMediaProviderAvailable()) return 'ready';
  return isMediaProviderBooting() ? 'loading' : 'unavailable';
}

/**
 * Diz se já dá para buscar conteúdo da fonte. Quem busca uma única vez por faixa deve depender deste
 * valor: no cold start a faixa restaurada pode aparecer antes de a fonte ficar pronta.
 */
export function useOnlineContentStatus(): OnlineContentStatus {
  const isOffline = useIsOffline();
  const [providerStatus, setProviderStatus] = useState<OnlineContentStatus>(getProviderContentStatus);

  useEffect(() => {
    const sync = () => setProviderStatus(getProviderContentStatus());
    sync();
    return subscribeMediaProviderState(sync);
  }, []);

  return isOffline ? 'unavailable' : providerStatus;
}

/**
 * Reset determinístico exclusivo para testes automatizados.
 */
export function resetNetworkStatusForTest(): void {
  clearOfflineDebounce();
  clearBufferingWeakTimer();
  if (netInfoUnsubscribe) {
    try {
      netInfoUnsubscribe();
    } catch {}
    netInfoUnsubscribe = null;
  }
  isMonitorStarted = false;
  currentStatus = 'online';
  currentConnectionType = 'unknown';
  offlineCycleId = 0;
  weakAlertId = 0;
  lastWeakAlertAt = 0;
  hasEverBeenOffline = false;
  disconnectedAt = null;
  wasNetInfoDisconnected = false;
  slowSampleTimestamps = [];
  listeners.clear();
  connectionTypeListeners.clear();
  silentReconnectListeners.clear();
}
