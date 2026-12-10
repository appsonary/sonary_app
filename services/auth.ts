/**
 * Gerenciador de autenticação, sessão criptografada (expo-secure-store),
 * renovação com rotação + lock single-flight e check-in diário (DAU) do Sonary.
 *
 * Invariantes:
 * - Tokens (`accessToken` e `refreshToken`) NUNCA saem do `expo-secure-store`.
 * - Offline-first: erros de rede/timeout/5xx NUNCA encerram a sessão local.
 * - Apenas HTTP 401 (após falha no refresh) ou HTTP 403 (conta bloqueada) encerram a sessão.
 * - Logout e exclusão de conta preservam intactos playlists, downloads e arquivos locais.
 */

import { useEffect, useState } from 'react';
import { Platform } from 'react-native';
import * as SecureStore from 'expo-secure-store';
import {
  GoogleSignin,
  isCancelledResponse,
  isErrorWithCode,
  isSuccessResponse,
  statusCodes,
} from '@react-native-google-signin/google-signin';
import { getAppSetting, setAppSetting } from './database';
import { isCurrentlyOffline } from './networkStatus';
import {
  AuthApiError,
  AuthUser,
  deleteAuthenticatedAccount,
  fetchAuthenticatedUser,
  getTodayBrtDate,
  GOOGLE_WEB_CLIENT_ID,
  isAuthEnabled,
  loginWithGoogleIdToken,
  logoutAuthSession,
  normalizeAuthUser,
  refreshAuthSession,
  sendDailyCheckin,
} from './authApi';

export type { AuthUser, UserPlan } from './authApi';
export {
  AuthApiError,
  DEV_EMULATOR_API_BASE_URL,
  getAuthApiBaseUrl,
  getTodayBrtDate,
  GOOGLE_WEB_CLIENT_ID,
  isAuthEnabled,
  PRIVACY_URL,
  PROD_API_BASE_URL,
  TERMS_URL,
} from './authApi';

// Chaves de tokens armazenados EXCLUSIVAMENTE no Android Keystore / SecureStore
export const SECURE_ACCESS_TOKEN_KEY = 'sonary_auth_access_token';
export const SECURE_REFRESH_TOKEN_KEY = 'sonary_auth_refresh_token';

// Cache local leve (sem tokens) em SQLite app_settings para boot instantâneo offline
export const AUTH_CACHED_USER_KEY = 'auth_cached_user_v1';
export const AUTH_LAST_CHECKIN_DATE_KEY = 'auth_last_checkin_date_v1';

export type AuthStatus = 'disabled' | 'hydrating' | 'authenticated' | 'unauthenticated';

export interface AuthStateSnapshot {
  status: AuthStatus;
  hydrated: boolean;
  user: AuthUser | null;
  lastCheckinDate: string | null;
  /** Mensagem amigável exibida na tela de login quando a sessão é encerrada (401/403). */
  notice: string | null;
}

export type GoogleSignInOutcome =
  | { status: 'success'; user: AuthUser }
  | { status: 'cancelled' }
  | { status: 'error'; message: string; blocked?: boolean };

type AuthStateListener = (snapshot: AuthStateSnapshot) => void;

let currentState: AuthStateSnapshot = isAuthEnabled()
  ? {
      status: 'hydrating',
      hydrated: false,
      user: null,
      lastCheckinDate: null,
      notice: null,
    }
  : {
      status: 'disabled',
      hydrated: true,
      user: null,
      lastCheckinDate: null,
      notice: null,
    };

let memoryAccessToken: string | null = null;
let memoryRefreshToken: string | null = null;
let tokenWriteSeq = 0;
let googleConfigured = false;
let sessionEpoch = 0;

let activeHydratePromise: Promise<AuthStateSnapshot> | null = null;
let activeRefreshPromise: Promise<string> | null = null;
let activeCheckinPromise: Promise<boolean> | null = null;
let activeProfileSyncPromise: Promise<AuthUser | null> | null = null;
let activeResumeSyncPromise: Promise<void> | null = null;

const listeners = new Set<AuthStateListener>();

function buildSnapshot(): AuthStateSnapshot {
  return {
    status: currentState.status,
    hydrated: currentState.hydrated,
    user: currentState.user ? { ...currentState.user } : null,
    lastCheckinDate: currentState.lastCheckinDate,
    notice: currentState.notice,
  };
}

function emitState(): void {
  const snap = buildSnapshot();
  for (const listener of Array.from(listeners)) {
    try {
      listener(snap);
    } catch {
      // Isola falhas de assinantes individuais
    }
  }
}

export function getAuthState(): AuthStateSnapshot {
  return buildSnapshot();
}

export function subscribeAuthState(listener: AuthStateListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useAuthState(): AuthStateSnapshot {
  const [state, setState] = useState<AuthStateSnapshot>(() => buildSnapshot());

  useEffect(() => {
    setState(buildSnapshot());
    return subscribeAuthState(setState);
  }, []);

  return state;
}

export function clearAuthNotice(): void {
  if (!currentState.notice) return;
  currentState = { ...currentState, notice: null };
  emitState();
}

function ensureGoogleSignInConfigured(): void {
  if (googleConfigured) return;
  GoogleSignin.configure({
    webClientId: GOOGLE_WEB_CLIENT_ID,
  });
  googleConfigured = true;
}

async function saveTokensSecurely(accessToken: string, refreshToken: string): Promise<void> {
  // Grava refreshToken primeiro e atualiza a RAM imediatamente para evitar reuso em falha parcial
  await SecureStore.setItemAsync(SECURE_REFRESH_TOKEN_KEY, refreshToken);
  tokenWriteSeq += 1;
  memoryRefreshToken = refreshToken;
  await SecureStore.setItemAsync(SECURE_ACCESS_TOKEN_KEY, accessToken);
  tokenWriteSeq += 1;
  memoryAccessToken = accessToken;
}

async function clearSecureTokens(): Promise<void> {
  tokenWriteSeq += 1;
  memoryAccessToken = null;
  memoryRefreshToken = null;
  await Promise.all([
    SecureStore.deleteItemAsync(SECURE_ACCESS_TOKEN_KEY).catch(() => {}),
    SecureStore.deleteItemAsync(SECURE_REFRESH_TOKEN_KEY).catch(() => {}),
  ]);
}

async function readSecureTokens(): Promise<{
  accessToken: string | null;
  refreshToken: string | null;
  storageError: boolean;
}> {
  if (memoryRefreshToken && memoryAccessToken) {
    return {
      accessToken: memoryAccessToken,
      refreshToken: memoryRefreshToken,
      storageError: false,
    };
  }
  const startedWriteSeq = tokenWriteSeq;
  let storageError = false;
  const readKey = async (key: string): Promise<string | null> => {
    try {
      return await SecureStore.getItemAsync(key);
    } catch {
      storageError = true;
      return null;
    }
  };
  const [access, refresh] = await Promise.all([
    readKey(SECURE_ACCESS_TOKEN_KEY),
    readKey(SECURE_REFRESH_TOKEN_KEY),
  ]);
  // Evita que leitura atrasada sobrescreva tokens gravados/limpos concorrentemente
  if (startedWriteSeq !== tokenWriteSeq) {
    return {
      accessToken: memoryAccessToken,
      refreshToken: memoryRefreshToken,
      storageError: false,
    };
  }
  if (!storageError) {
    memoryAccessToken = access && access.trim() ? access.trim() : null;
    memoryRefreshToken = refresh && refresh.trim() ? refresh.trim() : null;
  } else {
    if (access && access.trim()) memoryAccessToken = access.trim();
    if (refresh && refresh.trim()) memoryRefreshToken = refresh.trim();
  }
  return {
    accessToken: memoryAccessToken,
    refreshToken: memoryRefreshToken,
    storageError,
  };
}

async function persistCachedUser(user: AuthUser | null): Promise<void> {
  await setAppSetting(AUTH_CACHED_USER_KEY, user ? JSON.stringify(user) : '').catch(() => {});
}

async function persistLastCheckinDate(date: string | null): Promise<void> {
  await setAppSetting(AUTH_LAST_CHECKIN_DATE_KEY, date ?? '').catch(() => {});
}

function parseCachedUser(raw?: string | null): AuthUser | null {
  if (!raw || !raw.trim()) return null;
  try {
    return normalizeAuthUser(JSON.parse(raw));
  } catch {
    return null;
  }
}

function normalizeCheckinDate(raw?: string | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(trimmed) ? trimmed : null;
}

async function googleSignOutBestEffort(revoke: boolean = false): Promise<void> {
  try {
    ensureGoogleSignInConfigured();
    if (revoke && typeof GoogleSignin.revokeAccess === 'function') {
      await GoogleSignin.revokeAccess().catch(() => {});
    }
    if (typeof GoogleSignin.signOut === 'function') {
      await GoogleSignin.signOut().catch(() => {});
    }
  } catch {
    // Nunca bloqueia logout/limpeza local se o Google Play Services falhar ou estiver offline
  }
}

async function terminateLocalSession(notice: string | null, revokeGoogle: boolean = false): Promise<void> {
  sessionEpoch += 1;
  activeRefreshPromise = null;
  activeCheckinPromise = null;
  activeProfileSyncPromise = null;
  activeResumeSyncPromise = null;

  await clearSecureTokens();
  await Promise.all([persistCachedUser(null), persistLastCheckinDate(null)]);
  await googleSignOutBestEffort(revokeGoogle);

  currentState = {
    status: 'unauthenticated',
    hydrated: true,
    user: null,
    lastCheckinDate: null,
    notice,
  };
  emitState();
}

/**
 * Hidrata a sessão local no Tier 0 sem exigir internet.
 * Aceita overrides do batch inicial de `app_settings` para evitar queries extras no SQLite.
 */
export async function hydrateAuthSession(overrides?: {
  rawCachedUser?: string | null;
  rawLastCheckinDate?: string | null;
}): Promise<AuthStateSnapshot> {
  if (!isAuthEnabled()) {
    if (currentState.status !== 'disabled' || !currentState.hydrated) {
      currentState = {
        status: 'disabled',
        hydrated: true,
        user: null,
        lastCheckinDate: null,
        notice: null,
      };
      emitState();
    }
    return buildSnapshot();
  }
  if (currentState.hydrated && overrides === undefined) {
    return buildSnapshot();
  }
  if (activeHydratePromise && overrides === undefined) {
    return activeHydratePromise;
  }

  const startedEpoch = sessionEpoch;
  const pending = (async (): Promise<AuthStateSnapshot> => {
    try {
      const [tokens, rawUser, rawCheckin] = await Promise.all([
        readSecureTokens(),
        overrides?.rawCachedUser !== undefined
          ? Promise.resolve(overrides.rawCachedUser)
          : getAppSetting(AUTH_CACHED_USER_KEY).catch(() => null),
        overrides?.rawLastCheckinDate !== undefined
          ? Promise.resolve(overrides.rawLastCheckinDate)
          : getAppSetting(AUTH_LAST_CHECKIN_DATE_KEY).catch(() => null),
      ]);

      if (startedEpoch !== sessionEpoch) {
        return buildSnapshot();
      }

      const cachedUser = parseCachedUser(rawUser) ?? currentState.user;
      const lastCheckinDate = normalizeCheckinDate(rawCheckin) ?? currentState.lastCheckinDate;

      if (tokens.refreshToken) {
        currentState = {
          status: 'authenticated',
          hydrated: true,
          user: cachedUser,
          lastCheckinDate,
          notice: null,
        };
      } else if (tokens.storageError) {
        // Falha transitória do Android Keystore não deve apagar sessão/cache local
        currentState = cachedUser
          ? {
              status: 'authenticated',
              hydrated: true,
              user: cachedUser,
              lastCheckinDate,
              notice: null,
            }
          : {
              status: 'unauthenticated',
              hydrated: true,
              user: null,
              lastCheckinDate: null,
              notice: currentState.notice,
            };
      } else {
        if (tokens.accessToken) {
          await clearSecureTokens();
        }
        if (cachedUser) {
          await persistCachedUser(null);
        }
        currentState = {
          status: 'unauthenticated',
          hydrated: true,
          user: null,
          lastCheckinDate: null,
          notice: currentState.notice,
        };
      }
      emitState();
      return buildSnapshot();
    } catch {
      if (startedEpoch !== sessionEpoch) {
        return buildSnapshot();
      }
      currentState = {
        status: memoryRefreshToken ? 'authenticated' : 'unauthenticated',
        hydrated: true,
        user: currentState.user,
        lastCheckinDate: currentState.lastCheckinDate,
        notice: currentState.notice,
      };
      emitState();
      return buildSnapshot();
    }
  })();

  activeHydratePromise = pending;
  try {
    return await pending;
  } finally {
    if (activeHydratePromise === pending) {
      activeHydratePromise = null;
    }
  }
}

/**
 * Renova `accessToken` e rotaciona `refreshToken` usando lock single-flight estrito.
 * Múltiplas requisições simultâneas com 401 compartilham a mesma Promise e disparam apenas 1 refresh,
 * evitando falso positivo na detecção de reuso do backend.
 */
export async function refreshSessionSingleFlight(
  failedAccessToken?: string | null
): Promise<string> {
  if (activeRefreshPromise) {
    return activeRefreshPromise;
  }

  // Se outra requisição já renovou (ou preencheu quando era nulo) o accessToken, reutiliza o novo token
  if (
    memoryAccessToken &&
    (failedAccessToken === null ||
      (typeof failedAccessToken === 'string' &&
        failedAccessToken.length > 0 &&
        memoryAccessToken !== failedAccessToken))
  ) {
    return memoryAccessToken;
  }

  const startedEpoch = sessionEpoch;
  const run = (async (): Promise<string> => {
    const { refreshToken, storageError } = await readSecureTokens();
    if (!refreshToken) {
      if (storageError) {
        throw new AuthApiError('Falha temporária ao ler credenciais seguras.', 0, 'network');
      }
      await terminateLocalSession('Sua sessão expirou. Entre novamente com o Google.');
      throw new AuthApiError('Sessão ausente.', 401, 'unauthorized');
    }

    try {
      const refreshed = await refreshAuthSession(refreshToken);

      if (startedEpoch !== sessionEpoch) {
        throw new AuthApiError('Sessão encerrada durante a renovação.', 401, 'unauthorized');
      }

      // Sobrescreve o refreshToken imediatamente no armazenamento criptografado
      await saveTokensSecurely(refreshed.accessToken, refreshed.refreshToken);

      // Refresh no backend já registra automaticamente o check-in diário de hoje
      const todayBrt = getTodayBrtDate();
      await Promise.all([
        persistCachedUser(refreshed.user),
        persistLastCheckinDate(todayBrt),
      ]);

      currentState = {
        status: 'authenticated',
        hydrated: true,
        user: refreshed.user,
        lastCheckinDate: todayBrt,
        notice: null,
      };
      emitState();
      return refreshed.accessToken;
    } catch (err) {
      if (startedEpoch !== sessionEpoch) {
        throw err;
      }
      if (err instanceof AuthApiError) {
        if (err.status === 401) {
          await terminateLocalSession(
            err.message || 'Sua sessão expirou. Entre novamente com o Google.'
          );
        } else if (err.status === 403) {
          await terminateLocalSession(
            err.message || 'Sua conta está bloqueada. Entre em contato com o suporte.'
          );
        }
      }
      // Erro de rede, timeout ou 5xx: mantém sessão local intacta (offline-first)
      throw err;
    }
  })();

  activeRefreshPromise = run;
  try {
    return await run;
  } finally {
    if (activeRefreshPromise === run) {
      activeRefreshPromise = null;
    }
  }
}

/**
 * Executa uma operação autenticada contra `/api/v1/*` com renovação automática (1 tentativa via single-flight).
 * Nunca limpa sessão por erro de rede/timeout; limpa apenas em 401 pós-refresh ou 403 (conta bloqueada).
 */
export async function executeAuthorizedRequest<T>(
  operation: (accessToken: string) => Promise<T>
): Promise<T> {
  const startedEpoch = sessionEpoch;
  let { accessToken, refreshToken, storageError } = await readSecureTokens();

  if (!accessToken) {
    if (!refreshToken) {
      if (storageError) {
        throw new AuthApiError('Falha temporária ao ler credenciais seguras.', 0, 'network');
      }
      throw new AuthApiError('Usuário não autenticado.', 401, 'unauthorized');
    }
    accessToken = await refreshSessionSingleFlight(null);
  }

  try {
    return await operation(accessToken);
  } catch (err) {
    if (startedEpoch !== sessionEpoch) {
      throw err;
    }
    if (err instanceof AuthApiError && err.status === 403) {
      await terminateLocalSession(
        err.message || 'Sua conta está bloqueada. Entre em contato com o suporte.'
      );
      throw err;
    }
    if (err instanceof AuthApiError && err.status === 401) {
      const freshAccessToken = await refreshSessionSingleFlight(accessToken);
      try {
        return await operation(freshAccessToken);
      } catch (retryErr) {
        if (startedEpoch === sessionEpoch && retryErr instanceof AuthApiError) {
          if (retryErr.status === 401) {
            await terminateLocalSession(
              retryErr.message || 'Sua sessão expirou. Entre novamente com o Google.'
            );
          } else if (retryErr.status === 403) {
            await terminateLocalSession(
              retryErr.message || 'Sua conta está bloqueada. Entre em contato com o suporte.'
            );
          }
        }
        throw retryErr;
      }
    }
    throw err;
  }
}

/**
 * Fluxo completo de Login com Google (SDK nativo Android -> `POST /api/v1/auth/google`).
 */
export async function signInWithGoogle(): Promise<GoogleSignInOutcome> {
  if (!isAuthEnabled()) {
    return {
      status: 'error',
      message: 'Login com Google desativado neste build.',
    };
  }
  if (isCurrentlyOffline()) {
    return {
      status: 'error',
      message: 'Sem conexão com a internet. Conecte-se para entrar com o Google.',
    };
  }

  try {
    ensureGoogleSignInConfigured();

    if (Platform.OS === 'android' && typeof GoogleSignin.hasPlayServices === 'function') {
      await GoogleSignin.hasPlayServices({ showPlayServicesUpdateDialog: true });
    }

    const response = await GoogleSignin.signIn();

    if (isCancelledResponse(response)) {
      return { status: 'cancelled' };
    }

    const idToken = isSuccessResponse(response)
      ? response.data?.idToken
      : (response as { idToken?: string | null })?.idToken;

    if (!idToken || typeof idToken !== 'string') {
      return {
        status: 'error',
        message: 'Não foi possível obter a identificação da sua conta Google. Tente novamente.',
      };
    }

    const session = await loginWithGoogleIdToken(idToken);
    sessionEpoch += 1;

    await saveTokensSecurely(session.accessToken, session.refreshToken);

    // Login no backend já registra automaticamente o check-in diário de hoje
    const todayBrt = getTodayBrtDate();
    await Promise.all([
      persistCachedUser(session.user),
      persistLastCheckinDate(todayBrt),
    ]);

    currentState = {
      status: 'authenticated',
      hydrated: true,
      user: session.user,
      lastCheckinDate: todayBrt,
      notice: null,
    };
    emitState();

    return { status: 'success', user: session.user };
  } catch (err) {
    if (isErrorWithCode(err)) {
      if (err.code === statusCodes.SIGN_IN_CANCELLED) {
        return { status: 'cancelled' };
      }
      if (err.code === statusCodes.IN_PROGRESS) {
        return { status: 'cancelled' };
      }
      if (err.code === statusCodes.PLAY_SERVICES_NOT_AVAILABLE) {
        return {
          status: 'error',
          message: 'Google Play Services indisponível ou desatualizado neste aparelho.',
        };
      }
    }

    if (err instanceof AuthApiError) {
      if (err.status === 403) {
        // Permite escolher outra conta Google se a conta selecionada estiver bloqueada
        await googleSignOutBestEffort(false);
        return {
          status: 'error',
          message: err.message,
          blocked: true,
        };
      }
      return {
        status: 'error',
        message: err.message,
      };
    }

    return {
      status: 'error',
      message: 'Não foi possível concluir o login com o Google. Tente novamente.',
    };
  }
}

/**
 * Atualiza o perfil autenticado (`GET /api/v1/me`) silenciosamente quando online.
 * Em erro de rede/timeout, preserva o cache local sem deslogar o usuário.
 */
export async function syncAuthenticatedProfile(): Promise<AuthUser | null> {
  if (!isAuthEnabled() || currentState.status !== 'authenticated' || isCurrentlyOffline()) {
    return currentState.user;
  }
  if (activeProfileSyncPromise) {
    return activeProfileSyncPromise;
  }

  const startedEpoch = sessionEpoch;
  const run = (async (): Promise<AuthUser | null> => {
    try {
      const user = await executeAuthorizedRequest(fetchAuthenticatedUser);
      if (startedEpoch !== sessionEpoch || currentState.status !== 'authenticated') {
        return null;
      }
      await persistCachedUser(user);
      currentState = {
        ...currentState,
        user,
      };
      emitState();
      return user;
    } catch {
      // Falhas 401/403 já encerraram a sessão em executeAuthorizedRequest;
      // falhas de rede/timeout permanecem silenciosas (offline-first).
      return currentState.user;
    }
  })();

  activeProfileSyncPromise = run;
  try {
    return await run;
  } finally {
    if (activeProfileSyncPromise === run) {
      activeProfileSyncPromise = null;
    }
  }
}

/**
 * Dispara o check-in diário (DAU) silencioso no máximo 1 vez por dia (Horário de Brasília).
 * Não exibe erros nem atualiza `lastCheckinDate` em falha de rede/timeout.
 */
export async function performDailyCheckinIfNeeded(now: Date = new Date()): Promise<boolean> {
  if (!isAuthEnabled() || currentState.status !== 'authenticated' || isCurrentlyOffline()) {
    return false;
  }

  const todayBrt = getTodayBrtDate(now);
  if (currentState.lastCheckinDate === todayBrt) {
    return false;
  }

  if (activeCheckinPromise) {
    return activeCheckinPromise;
  }

  const startedEpoch = sessionEpoch;
  const run = (async (): Promise<boolean> => {
    try {
      const res = await executeAuthorizedRequest(sendDailyCheckin);
      if (startedEpoch !== sessionEpoch || currentState.status !== 'authenticated') {
        return false;
      }
      const confirmedDate = res.date || todayBrt;
      await persistLastCheckinDate(confirmedDate);
      currentState = {
        ...currentState,
        lastCheckinDate: confirmedDate,
      };
      emitState();
      return true;
    } catch {
      // Offline / timeout / erro transitório: tenta novamente na próxima abertura com internet
      return false;
    }
  })();

  activeCheckinPromise = run;
  try {
    return await run;
  } finally {
    if (activeCheckinPromise === run) {
      activeCheckinPromise = null;
    }
  }
}

/**
 * Sincroniza perfil (`/me`) e check-in diário (`/checkin`) sequencialmente sob single-flight.
 * Evita rajada paralela de 401 ao acordar após >15 min e dispensa `/checkin` se `/refresh` já rodou.
 */
export async function syncSessionOnResume(now?: Date): Promise<void> {
  if (!isAuthEnabled() || currentState.status !== 'authenticated' || isCurrentlyOffline()) {
    return;
  }
  if (activeResumeSyncPromise) {
    return activeResumeSyncPromise;
  }

  const run = (async (): Promise<void> => {
    await syncAuthenticatedProfile();
    await performDailyCheckinIfNeeded(now);
  })();

  activeResumeSyncPromise = run;
  try {
    await run;
  } finally {
    if (activeResumeSyncPromise === run) {
      activeResumeSyncPromise = null;
    }
  }
}

/**
 * Encerra a sessão no servidor (best-effort) e localmente, mantendo músicas e playlists intactas.
 */
export async function signOutAccount(): Promise<void> {
  const { refreshToken } = await readSecureTokens();

  // Invalida imediatamente chamadas em andamento antes de tentar revogar no servidor
  sessionEpoch += 1;
  activeRefreshPromise = null;
  activeCheckinPromise = null;
  activeProfileSyncPromise = null;
  activeResumeSyncPromise = null;

  if (refreshToken && !isCurrentlyOffline()) {
    await logoutAuthSession(refreshToken).catch(() => {});
  }

  await clearSecureTokens();
  await Promise.all([persistCachedUser(null), persistLastCheckinDate(null)]);
  await googleSignOutBestEffort(false);

  currentState = {
    status: 'unauthenticated',
    hydrated: true,
    user: null,
    lastCheckinDate: null,
    notice: null,
  };
  emitState();
}

/**
 * Exclui permanentemente a conta no servidor (`DELETE /api/v1/account`) e limpa a sessão local,
 * preservando músicas, downloads e playlists locais no smartphone.
 */
export async function deleteCurrentAccount(): Promise<void> {
  if (isCurrentlyOffline()) {
    throw new AuthApiError(
      'Conecte-se à internet para excluir sua conta.',
      0,
      'network'
    );
  }

  await executeAuthorizedRequest(deleteAuthenticatedAccount);
  await terminateLocalSession(null, true);
}

/**
 * Helper exclusivo para testes automatizados: reinicia memória e opcionalmente semeia sessão autenticada.
 */
export function resetAuthForTest(options?: {
  authenticated?: boolean;
  user?: AuthUser | null;
  accessToken?: string;
  refreshToken?: string;
  lastCheckinDate?: string | null;
}): void {
  sessionEpoch += 1;
  tokenWriteSeq += 1;
  googleConfigured = false;
  activeHydratePromise = null;
  activeRefreshPromise = null;
  activeCheckinPromise = null;
  activeProfileSyncPromise = null;
  activeResumeSyncPromise = null;

  if (options?.authenticated) {
    const user: AuthUser = options.user ?? {
      id: 'test-user-id',
      email: 'teste@gmail.com',
      name: 'Usuário Teste',
      avatarUrl: null,
      plan: 'free',
      createdAt: '2026-01-01T00:00:00.000Z',
    };
    const accessToken = options.accessToken ?? 'test-access-token';
    const refreshToken = options.refreshToken ?? 'test-refresh-token';
    const lastCheckinDate =
      options.lastCheckinDate !== undefined ? options.lastCheckinDate : getTodayBrtDate();

    memoryAccessToken = accessToken;
    memoryRefreshToken = refreshToken;
    void SecureStore.setItemAsync(SECURE_ACCESS_TOKEN_KEY, accessToken);
    void SecureStore.setItemAsync(SECURE_REFRESH_TOKEN_KEY, refreshToken);

    currentState = {
      status: 'authenticated',
      hydrated: true,
      user,
      lastCheckinDate,
      notice: null,
    };
  } else if (!isAuthEnabled()) {
    memoryAccessToken = null;
    memoryRefreshToken = null;
    currentState = {
      status: 'disabled',
      hydrated: true,
      user: null,
      lastCheckinDate: null,
      notice: null,
    };
  } else {
    memoryAccessToken = null;
    memoryRefreshToken = null;
    currentState = {
      status: 'hydrating',
      hydrated: false,
      user: null,
      lastCheckinDate: null,
      notice: null,
    };
  }

  emitState();
}
