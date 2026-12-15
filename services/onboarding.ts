import { AUTH_CACHED_USER_KEY } from './auth';
import {
  FAVORITES_PLAYLIST_ID,
  PLAYBACK_SESSION_KEY,
  SEARCH_HISTORY_KEY,
  setAppSetting,
} from './database';
import { DEFAULT_PROVIDER_SEEDED_KEY, EXTENSION_SETTINGS_KEY } from './mediaExtensionManager';

export const ONBOARDING_STATE_KEY = 'onboarding_state_v1';

export type OnboardingState = 'pending' | 'done';
/** `first_run`: abriu sozinho na instalação. `replay`: aberto pelo menu. */
export type OnboardingMode = 'first_run' | 'replay';

/** Chaves de `app_settings` que só têm valor para quem já usou o app. */
const PRIOR_USE_SETTING_KEYS = [
  EXTENSION_SETTINGS_KEY,
  DEFAULT_PROVIDER_SEEDED_KEY,
  AUTH_CACHED_USER_KEY,
  SEARCH_HISTORY_KEY,
  PLAYBACK_SESSION_KEY,
];

export interface OnboardingBootData {
  /** Leitura de `app_settings` feita no boot, ou null se ela falhou. */
  settings: Record<string, string | null> | null;
  playlists: ReadonlyArray<{ id: string }>;
  historyCount: number;
  localTrackCount: number;
}

/**
 * Decide se o onboarding aparece neste boot. Sem estado salvo, qualquer dado de uso indica alguém
 * que já usava o app e apenas atualizou. Retorna null quando não há como saber.
 */
export function resolveOnboardingState(data: OnboardingBootData): OnboardingState | null {
  const { settings } = data;
  if (!settings) return null;
  const saved = settings[ONBOARDING_STATE_KEY];
  if (saved === 'pending' || saved === 'done') return saved;
  const hasPriorUse =
    PRIOR_USE_SETTING_KEYS.some((key) => Boolean(settings[key])) ||
    data.playlists.some((playlist) => playlist.id !== FAVORITES_PLAYLIST_ID) ||
    data.historyCount > 0 ||
    data.localTrackCount > 0;
  return hasPriorUse ? 'done' : 'pending';
}

/**
 * Resolve e grava o estado no boot; retorna true se o onboarding deve aparecer. Gravar `pending`
 * antes do login garante que ele volte a aparecer se o app for fechado no meio, quando já haverá
 * conta e fonte salvas.
 */
export async function prepareOnboarding(data: OnboardingBootData): Promise<boolean> {
  if ((globalThis as { __SONARY_SKIP_ONBOARDING__?: boolean }).__SONARY_SKIP_ONBOARDING__) {
    return false;
  }
  const state = resolveOnboardingState(data);
  if (state && data.settings?.[ONBOARDING_STATE_KEY] !== state) {
    await setAppSetting(ONBOARDING_STATE_KEY, state).catch(() => {});
  }
  return state === 'pending';
}

export async function completeOnboarding(): Promise<void> {
  await setAppSetting(ONBOARDING_STATE_KEY, 'done');
}
