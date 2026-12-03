import { useEffect, useState } from 'react';
import { getAppSetting, setAppSetting } from './database';

export type PlayerButtonStyle = 'outline' | 'filled';

export const PLAYER_BUTTON_STYLE_SETTING_KEY = 'player_button_style';
export const DEFAULT_PLAYER_BUTTON_STYLE: PlayerButtonStyle = 'outline';

type PlayerButtonStyleListener = (style: PlayerButtonStyle) => void;

let currentStyle: PlayerButtonStyle = DEFAULT_PLAYER_BUTTON_STYLE;
let hydratePromise: Promise<PlayerButtonStyle> | null = null;
let stateEpoch = 0;
const listeners = new Set<PlayerButtonStyleListener>();

function normalizePlayerButtonStyle(raw: unknown): PlayerButtonStyle {
  return raw === 'filled' ? 'filled' : 'outline';
}

function notifyListeners(): void {
  for (const listener of Array.from(listeners)) {
    try {
      listener(currentStyle);
    } catch {
      // Isola falhas individuais de assinantes
    }
  }
}

export function getPlayerButtonStyle(): PlayerButtonStyle {
  return currentStyle;
}

export function subscribePlayerButtonStyle(
  listener: PlayerButtonStyleListener
): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function usePlayerButtonStyle(): PlayerButtonStyle {
  const [style, setStyle] = useState<PlayerButtonStyle>(() => currentStyle);

  useEffect(() => {
    setStyle(currentStyle);
    return subscribePlayerButtonStyle((next) => {
      setStyle((prev) => (prev === next ? prev : next));
    });
  }, []);

  return style;
}

export async function hydratePlayerButtonStyle(
  rawValueOverride?: string | null
): Promise<PlayerButtonStyle> {
  if (rawValueOverride === undefined && hydratePromise) return hydratePromise;
  const startedEpoch = stateEpoch;
  const pending = (async () => {
    try {
      const raw =
        rawValueOverride !== undefined
          ? rawValueOverride
          : await getAppSetting(PLAYER_BUTTON_STYLE_SETTING_KEY);
      if (startedEpoch !== stateEpoch) {
        return currentStyle;
      }
      const next = normalizePlayerButtonStyle(raw);
      if (next !== currentStyle) {
        currentStyle = next;
        notifyListeners();
      }
      return currentStyle;
    } catch {
      return currentStyle;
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

export async function setPlayerButtonStyle(
  style: PlayerButtonStyle
): Promise<PlayerButtonStyle> {
  const next = normalizePlayerButtonStyle(style);
  stateEpoch += 1;
  if (next !== currentStyle) {
    currentStyle = next;
    notifyListeners();
  }
  await setAppSetting(PLAYER_BUTTON_STYLE_SETTING_KEY, next);
  return currentStyle;
}

export function resetPlayerButtonStyleForTest(): void {
  currentStyle = DEFAULT_PLAYER_BUTTON_STYLE;
  hydratePromise = null;
  stateEpoch += 1;
  notifyListeners();
}
