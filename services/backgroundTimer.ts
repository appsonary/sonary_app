import { NativeEventEmitter, NativeModules } from 'react-native';

const BACKGROUND_TIMER_EVENT = 'SonaryBackgroundTimerFired';

interface NativeBackgroundTimerModule {
  scheduleTimer?: (timerId: string, delayMs: number) => void;
  cancelTimer?: (timerId: string) => void;
  cancelAllTimers?: () => void;
  addListener?: (eventName: string) => void;
  removeListeners?: (count: number) => void;
}

export interface BackgroundTimerHandle {
  kind: 'native' | 'js';
  id: string;
  jsTimer?: ReturnType<typeof setTimeout>;
  cancelled: boolean;
}

let seq = 1;
const pendingNativeCallbacks = new Map<string, () => void>();
const activeJsTimers = new Set<BackgroundTimerHandle>();
let activeNativeModuleRef: NativeBackgroundTimerModule | null = null;
let eventSub: { remove: () => void } | null = null;

function getNativeTimerModule(): NativeBackgroundTimerModule | null {
  const mod = NativeModules?.SonaryStreamProxy as NativeBackgroundTimerModule | undefined;
  if (
    mod &&
    typeof mod.scheduleTimer === 'function' &&
    typeof mod.cancelTimer === 'function'
  ) {
    return mod;
  }
  return null;
}

function ensureNativeSubscription(mod: NativeBackgroundTimerModule): void {
  if (eventSub && activeNativeModuleRef === mod) return;
  try {
    eventSub?.remove();
  } catch {
    // ignore
  }
  eventSub = null;
  activeNativeModuleRef = mod;
  try {
    const emitter = new NativeEventEmitter(mod as never);
    eventSub = emitter.addListener(
      BACKGROUND_TIMER_EVENT,
      (payload?: { timerId?: string }) => {
        const timerId = payload?.timerId;
        if (!timerId) return;
        const cb = pendingNativeCallbacks.get(timerId);
        if (!cb) return;
        pendingNativeCallbacks.delete(timerId);
        cb();
      }
    );
  } catch {
    eventSub = null;
    activeNativeModuleRef = null;
  }
}

/**
 * Agenda um timer resiliente a segundo plano (tela bloqueada) usando coroutines nativas
 * em `SonaryStreamProxyModule` no Android — evitando o congelamento do `JavaTimerManager`
 * do RN 0.74 sem manter uma HeadlessJsTask / Choreographer 60Hz ativa.
 *
 * Usar APENAS para timers críticos de reprodução/recuperação/timeout de rede, sempre
 * cancelando explicitamente ao concluir, pausar, parar ou desmontar.
 */
export function scheduleBackgroundTimer(
  callback: () => void,
  delayMs: number
): BackgroundTimerHandle {
  const safeDelay = Math.max(0, Math.round(Number(delayMs) || 0));
  const id = `bt_${seq++}`;
  const mod = getNativeTimerModule();

  if (mod) {
    ensureNativeSubscription(mod);
    if (eventSub) {
      const handle: BackgroundTimerHandle = {
        kind: 'native',
        id,
        cancelled: false,
      };
      pendingNativeCallbacks.set(id, () => {
        if (!handle.cancelled) {
          handle.cancelled = true;
          callback();
        }
      });
      try {
        mod.scheduleTimer!(id, safeDelay);
        return handle;
      } catch {
        pendingNativeCallbacks.delete(id);
      }
    }
  }

  const handle: BackgroundTimerHandle = {
    kind: 'js',
    id,
    cancelled: false,
  };
  const jsTimer = setTimeout(() => {
    activeJsTimers.delete(handle);
    handle.jsTimer = undefined;
    if (!handle.cancelled) {
      handle.cancelled = true;
      callback();
    }
  }, safeDelay);
  // Não chamar unref(): callers aguardam Promises resolvidas por este timer (evita beforeExit no Node 22)
  handle.jsTimer = jsTimer;
  activeJsTimers.add(handle);
  return handle;
}

export function cancelBackgroundTimer(
  handle: BackgroundTimerHandle | null | undefined
): void {
  if (!handle || handle.cancelled) return;
  handle.cancelled = true;
  if (handle.kind === 'native') {
    pendingNativeCallbacks.delete(handle.id);
    try {
      getNativeTimerModule()?.cancelTimer?.(handle.id);
    } catch {
      // ignore
    }
    return;
  }
  activeJsTimers.delete(handle);
  if (handle.jsTimer !== undefined) {
    clearTimeout(handle.jsTimer);
    handle.jsTimer = undefined;
  }
}

export function cancelAllBackgroundTimers(): void {
  pendingNativeCallbacks.clear();
  for (const handle of Array.from(activeJsTimers)) {
    cancelBackgroundTimer(handle);
  }
  try {
    getNativeTimerModule()?.cancelAllTimers?.();
  } catch {
    // ignore
  }
}

export function resetBackgroundTimerForTest(): void {
  pendingNativeCallbacks.clear();
  for (const handle of Array.from(activeJsTimers)) {
    cancelBackgroundTimer(handle);
  }
  try {
    eventSub?.remove();
  } catch {
    // ignore
  }
  eventSub = null;
  activeNativeModuleRef = null;
}
