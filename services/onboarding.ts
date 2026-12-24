import { AUTH_CACHED_USER_KEY } from './auth';
import {
  FAVORITES_PLAYLIST_ID,
  getAppSetting,
  PLAYBACK_SESSION_KEY,
  SEARCH_HISTORY_KEY,
  setAppSetting,
} from './database';
import { DEFAULT_PROVIDER_SEEDED_KEY, EXTENSION_SETTINGS_KEY } from './mediaExtensionManager';

export const ONBOARDING_STATE_KEY = 'onboarding_state_v1';
export const ONBOARDING_TASTE_KEY = 'onboarding_taste_v1';

export const ONBOARDING_GENRES = [
  'Pop',
  'Rock',
  'MPB',
  'Sertanejo',
  'Funk',
  'Rap & Trap',
  'Pagode',
  'Eletrônica',
  'Lo-Fi',
  'Acústico',
  'Indie',
  'R&B',
  'Jazz',
  'Gospel',
] as const;

export const MAX_ONBOARDING_GENRES = 5;
export const MAX_ONBOARDING_ARTISTS = 5;

export interface OnboardingArtistPick {
  key: string;
  name: string;
  channelId?: string;
  avatarUrl?: string;
}

export interface OnboardingTasteProfile {
  genres: string[];
  artists: OnboardingArtistPick[];
  updatedAt: number;
}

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

function normalizeTasteKey(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

export function hasOnboardingTasteSelections(
  profile: OnboardingTasteProfile | null | undefined
): boolean {
  return Boolean(profile && (profile.genres.length > 0 || profile.artists.length > 0));
}

export function normalizeOnboardingTasteProfile(
  input: Partial<OnboardingTasteProfile> | null | undefined,
  nowMs: number = Date.now()
): OnboardingTasteProfile {
  const seenGenres = new Set<string>();
  const genres: string[] = [];
  for (const raw of input?.genres || []) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    const norm = normalizeTasteKey(trimmed);
    if (!norm || seenGenres.has(norm)) continue;
    seenGenres.add(norm);
    genres.push(trimmed);
    if (genres.length >= MAX_ONBOARDING_GENRES) break;
  }

  const seenArtists = new Set<string>();
  const artists: OnboardingArtistPick[] = [];
  for (const raw of input?.artists || []) {
    if (!raw || typeof raw.name !== 'string') continue;
    const name = raw.name.trim();
    const key = normalizeTasteKey(raw.key || name);
    if (!name || !key || seenArtists.has(key)) continue;
    seenArtists.add(key);
    artists.push({
      key,
      name,
      ...(typeof raw.channelId === 'string' && raw.channelId.trim()
        ? { channelId: raw.channelId.trim() }
        : {}),
      ...(typeof raw.avatarUrl === 'string' && raw.avatarUrl.trim()
        ? { avatarUrl: raw.avatarUrl.trim() }
        : {}),
    });
    if (artists.length >= MAX_ONBOARDING_ARTISTS) break;
  }

  const updatedAt =
    typeof input?.updatedAt === 'number' && Number.isFinite(input.updatedAt) && input.updatedAt > 0
      ? input.updatedAt
      : nowMs;

  return { genres, artists, updatedAt };
}

export function parseOnboardingTaste(raw: string | null | undefined): OnboardingTasteProfile | null {
  if (!raw || typeof raw !== 'string') return null;
  try {
    const parsed = JSON.parse(raw) as Partial<OnboardingTasteProfile>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const normalized = normalizeOnboardingTasteProfile(parsed, 0);
    return hasOnboardingTasteSelections(normalized) ? normalized : null;
  } catch {
    return null;
  }
}

export async function loadOnboardingTaste(
  rawValueOverride?: string | null
): Promise<OnboardingTasteProfile | null> {
  try {
    const raw =
      rawValueOverride !== undefined ? rawValueOverride : await getAppSetting(ONBOARDING_TASTE_KEY);
    return parseOnboardingTaste(raw);
  } catch {
    return null;
  }
}

export async function saveOnboardingTaste(
  profile: Partial<OnboardingTasteProfile>
): Promise<OnboardingTasteProfile> {
  const normalized = normalizeOnboardingTasteProfile(profile, Date.now());
  await setAppSetting(
    ONBOARDING_TASTE_KEY,
    hasOnboardingTasteSelections(normalized) ? JSON.stringify(normalized) : ''
  );
  return normalized;
}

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
