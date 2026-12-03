import { useEffect, useState } from 'react';
import { getAppSetting, setAppSetting } from './database';

export const DEV_MODE_SETTING_KEY = 'dev_mode_enabled';
export const DEV_MODE_PASSKEY = 'dev';

type DevModeListener = (enabled: boolean) => void;

let devModeEnabled = false;
let hydratePromise: Promise<boolean> | null = null;
let stateEpoch = 0;
let isTestOverride = false;
const listeners = new Set<DevModeListener>();

function notifyListeners(): void {
  for (const listener of Array.from(listeners)) {
    try {
      listener(devModeEnabled);
    } catch {
      // Isola falhas individuais de assinantes
    }
  }
}

export function isDevModeEnabled(): boolean {
  return devModeEnabled;
}

export function subscribeDevMode(listener: DevModeListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useDevMode(): boolean {
  const [enabled, setEnabled] = useState<boolean>(() => devModeEnabled);

  useEffect(() => {
    setEnabled(devModeEnabled);
    return subscribeDevMode((next) => {
      setEnabled((prev) => (prev === next ? prev : next));
    });
  }, []);

  return enabled;
}

export async function hydrateDevMode(rawValueOverride?: string | null): Promise<boolean> {
  if (isTestOverride) return devModeEnabled;
  if (rawValueOverride === undefined && hydratePromise) return hydratePromise;
  const startedEpoch = stateEpoch;
  const pending = (async () => {
    try {
      const raw =
        rawValueOverride !== undefined
          ? rawValueOverride
          : await getAppSetting(DEV_MODE_SETTING_KEY);
      // Ignora leitura obsoleta caso o usuário tenha alternado a flag durante o boot
      if (isTestOverride || startedEpoch !== stateEpoch) {
        return devModeEnabled;
      }
      const next = raw === '1';
      if (next !== devModeEnabled) {
        devModeEnabled = next;
        notifyListeners();
      }
      return devModeEnabled;
    } catch {
      return devModeEnabled;
    }
  })();
  hydratePromise = pending;
  try {
    return await pending;
  } finally {
    if (hydratePromise === pending) {
      hydratePromise = null;
    }
  }
}

export function verifyDevModePasskey(input: string): boolean {
  return typeof input === 'string' && input.trim() === DEV_MODE_PASSKEY;
}

export async function enableDevModeWithPasskey(input: string): Promise<boolean> {
  if (!verifyDevModePasskey(input)) {
    return false;
  }
  await setAppSetting(DEV_MODE_SETTING_KEY, '1');
  isTestOverride = false;
  stateEpoch += 1;
  if (!devModeEnabled) {
    devModeEnabled = true;
    notifyListeners();
  }
  return true;
}

export async function disableDevMode(): Promise<void> {
  await setAppSetting(DEV_MODE_SETTING_KEY, '0');
  isTestOverride = false;
  stateEpoch += 1;
  if (devModeEnabled) {
    devModeEnabled = false;
    notifyListeners();
  }
}

export function setDevModeEnabledForTest(enabled: boolean): void {
  isTestOverride = true;
  stateEpoch += 1;
  devModeEnabled = Boolean(enabled);
  notifyListeners();
}

export function resetDevModeForTest(): void {
  hydratePromise = null;
  isTestOverride = false;
  stateEpoch += 1;
  devModeEnabled = false;
  listeners.clear();
}
