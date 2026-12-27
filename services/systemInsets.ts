import { useEffect, useState } from 'react';
import { AppState, Dimensions, NativeModules, Platform } from 'react-native';

interface SonarySystemInsetsNative {
  getConstants?: () => { bottomInsetDp?: number };
  getBottomInsetDp?: () => Promise<number>;
}

function getNativeModule(): SonarySystemInsetsNative | null {
  if (Platform.OS !== 'android') return null;
  return (NativeModules?.SonarySystemInsets as SonarySystemInsetsNative) ?? null;
}

export function normalizeNavBarInsetDp(raw: unknown): number {
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0
    ? Math.round(raw)
    : 0;
}

export function getInitialAndroidNavBarInset(): number {
  const mod = getNativeModule();
  return normalizeNavBarInsetDp(mod?.getConstants?.()?.bottomInsetDp);
}

/**
 * Retorna a altura real da barra de navegação do Android (gestos ~24dp ou 3 botões ~48dp)
 * em dp para isolar o edge-to-edge exclusivamente na tela do player expandido.
 */
export function useAndroidNavBarInset(): number {
  const [inset, setInset] = useState<number>(getInitialAndroidNavBarInset);

  useEffect(() => {
    const mod = getNativeModule();
    if (!mod?.getBottomInsetDp) return undefined;
    let active = true;

    const refresh = () => {
      void mod
        .getBottomInsetDp?.()
        .then((val) => {
          if (!active) return;
          const next = normalizeNavBarInsetDp(val);
          setInset((prev) => (prev === next ? prev : next));
        })
        .catch(() => {});
    };

    refresh();
    const dimSub = Dimensions?.addEventListener?.('change', refresh);
    const appSub = AppState?.addEventListener?.('change', (state) => {
      if (state === 'active') refresh();
    });

    return () => {
      active = false;
      dimSub?.remove?.();
      appSub?.remove?.();
    };
  }, []);

  return inset;
}
