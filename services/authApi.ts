/**
 * Cliente HTTP puro para a API de autenticação e check-in diário do Sonary (`appsonary.com/api/v1`).
 * Regra arquitetural: o app conversa exclusivamente com esta API REST (zero acesso direto ao Supabase).
 */

import { isCurrentlyOffline } from './networkStatus';

export const PROD_API_BASE_URL = 'https://appsonary.com';
export const DEV_EMULATOR_API_BASE_URL = 'http://10.0.2.2:3000';
export const GOOGLE_WEB_CLIENT_ID =
  '321364239729-ou0qi7ggjkdh5vj0342pq586s3trubb8.apps.googleusercontent.com';

export const TERMS_URL = 'https://appsonary.com/termos';
export const PRIVACY_URL = 'https://appsonary.com/privacidade';

export type UserPlan = 'free' | 'beta' | 'pro';

export interface AuthUser {
  id: string;
  email: string;
  name: string | null;
  avatarUrl: string | null;
  plan: UserPlan;
  createdAt: string;
}

export interface AuthSessionResponse {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
  user: AuthUser;
}

export interface DailyCheckinResponse {
  ok: true;
  date: string;
}

export type AuthApiErrorCode =
  | 'unauthorized'
  | 'blocked'
  | 'bad_request'
  | 'server'
  | 'network'
  | 'timeout';

export class AuthApiError extends Error {
  public readonly status: number;
  public readonly code: AuthApiErrorCode;

  constructor(message: string, status: number, code: AuthApiErrorCode) {
    super(message);
    this.name = 'AuthApiError';
    this.status = status;
    this.code = code;
    Object.setPrototypeOf(this, AuthApiError.prototype);
  }
}

const DEFAULT_TIMEOUT_MS = 12_000;
const REFRESH_TIMEOUT_MS = 25_000;
const LOGOUT_TIMEOUT_MS = 4_000;

let baseUrlOverrideForTest: string | null = null;
let authEnabledOverrideForTest: boolean | null = null;

function isDevEnvironment(): boolean {
  if (typeof __DEV__ === 'boolean') {
    return __DEV__;
  }
  return process.env.NODE_ENV !== 'production';
}

/**
 * Define se o fluxo de Login com Google e o check-in diário (DAU) estão ativos neste build.
 * Padrão `false` para que contribuidores open-source rodem o app sem precisar de API própria.
 * Ative via `EXPO_PUBLIC_AUTH_ENABLED=true` (ex.: `.env` local ou CI de release oficial).
 */
export function isAuthEnabled(): boolean {
  if (authEnabledOverrideForTest !== null) {
    return authEnabledOverrideForTest;
  }
  // Acesso direto sem `?.` é obrigatório para o babel-preset-expo inlinear EXPO_PUBLIC_* no bundle Hermes
  const raw = process.env.EXPO_PUBLIC_AUTH_ENABLED;
  if (typeof raw !== 'string') return false;
  const normalized = raw.trim().toLowerCase();
  return normalized === 'true' || normalized === '1';
}

export function setAuthEnabledForTest(enabled: boolean | null): void {
  authEnabledOverrideForTest = enabled;
}

function isAllowedApiBaseUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === 'https:') {
      return Boolean(parsed.hostname);
    }
    if (parsed.protocol === 'http:' && isDevEnvironment()) {
      const host = parsed.hostname.toLowerCase();
      return (
        host === '10.0.2.2' ||
        host === 'localhost' ||
        host === '127.0.0.1' ||
        /^192\.168\.\d{1,3}\.\d{1,3}$/.test(host) ||
        /^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
      );
    }
    return false;
  } catch {
    return false;
  }
}

export function getAuthApiBaseUrl(): string {
  const defaultUrl = isDevEnvironment() ? DEV_EMULATOR_API_BASE_URL : PROD_API_BASE_URL;
  // Acesso direto sem `?.` é obrigatório para o babel-preset-expo inlinear EXPO_PUBLIC_* no bundle Hermes
  const envApiUrl = process.env.EXPO_PUBLIC_API_URL;
  const candidate = baseUrlOverrideForTest ?? envApiUrl;

  if (typeof candidate === 'string' && candidate.trim()) {
    const normalized = candidate.trim().replace(/\/+$/, '');
    if (isAllowedApiBaseUrl(normalized)) {
      return normalized;
    }
  }
  return defaultUrl;
}

export function setAuthApiBaseUrlForTest(url: string | null): void {
  baseUrlOverrideForTest = url;
}

/**
 * Retorna a data atual no Horário de Brasília (`America/Sao_Paulo`) no formato `YYYY-MM-DD`.
 */
export function getTodayBrtDate(now: Date = new Date()): string {
  try {
    const formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Sao_Paulo',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    const parts = formatter.formatToParts(now);
    const year = parts.find((p) => p.type === 'year')?.value;
    const month = parts.find((p) => p.type === 'month')?.value;
    const day = parts.find((p) => p.type === 'day')?.value;
    if (year && month && day) {
      return `${year}-${month}-${day}`;
    }
  } catch {
    // Fallback determinístico UTC-3 caso o runtime não possua dados IANA de timezone
  }
  const brtMs = now.getTime() - 3 * 60 * 60 * 1000;
  const brt = new Date(brtMs);
  const yyyy = brt.getUTCFullYear();
  const mm = String(brt.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(brt.getUTCDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

function normalizePlan(raw: unknown): UserPlan {
  if (raw === 'beta' || raw === 'pro') return raw;
  return 'free';
}

export function normalizeAuthUser(raw: unknown): AuthUser | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === 'string' ? obj.id.trim() : '';
  const email = typeof obj.email === 'string' ? obj.email.trim() : '';
  if (!id || !email) return null;

  const name =
    typeof obj.name === 'string' && obj.name.trim().length > 0 ? obj.name.trim() : null;
  const avatarUrl =
    typeof obj.avatarUrl === 'string' && /^https?:\/\//i.test(obj.avatarUrl.trim())
      ? obj.avatarUrl.trim()
      : null;
  const createdAt =
    typeof obj.createdAt === 'string' && obj.createdAt.trim()
      ? obj.createdAt.trim()
      : new Date().toISOString();

  return {
    id,
    email,
    name,
    avatarUrl,
    plan: normalizePlan(obj.plan),
    createdAt,
  };
}

function parseSessionResponse(raw: unknown): AuthSessionResponse {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new AuthApiError('Resposta inválida do servidor de autenticação.', 500, 'server');
  }
  const obj = raw as Record<string, unknown>;
  const accessToken = typeof obj.accessToken === 'string' ? obj.accessToken.trim() : '';
  const refreshToken = typeof obj.refreshToken === 'string' ? obj.refreshToken.trim() : '';
  const user = normalizeAuthUser(obj.user);
  const expiresIn =
    typeof obj.expiresIn === 'number' && Number.isFinite(obj.expiresIn) && obj.expiresIn > 0
      ? obj.expiresIn
      : 900;

  if (!accessToken || !refreshToken || !user) {
    throw new AuthApiError('Resposta de sessão incompleta do servidor.', 500, 'server');
  }

  return {
    accessToken,
    refreshToken,
    expiresIn,
    user,
  };
}

function classifyHttpError(status: number, serverMessage?: string): AuthApiError {
  const fallback =
    status === 401
      ? 'Sua sessão expirou. Entre novamente com o Google.'
      : status === 403
        ? 'Sua conta está bloqueada ou sem permissão de acesso.'
        : status === 400
          ? 'Dados inválidos na solicitação.'
          : 'Não foi possível comunicar com o servidor. Tente novamente.';

  const message =
    typeof serverMessage === 'string' && serverMessage.trim()
      ? serverMessage.trim()
      : fallback;

  const code: AuthApiErrorCode =
    status === 401
      ? 'unauthorized'
      : status === 403
        ? 'blocked'
        : status === 400
          ? 'bad_request'
          : 'server';

  return new AuthApiError(message, status, code);
}

async function requestJson<T>(
  path: string,
  options: {
    method: 'GET' | 'POST' | 'DELETE';
    accessToken?: string;
    body?: Record<string, unknown>;
    timeoutMs?: number;
  }
): Promise<T> {
  const url = `${getAuthApiBaseUrl()}${path}`;
  const controller = new AbortController();
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  let timedOut = false;

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  (timer as { unref?: () => void }).unref?.();

  const headers: Record<string, string> = {
    Accept: 'application/json',
    'Cache-Control': 'no-store',
  };
  if (options.accessToken) {
    headers.Authorization = `Bearer ${options.accessToken}`;
  }
  let serializedBody: string | undefined;
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    serializedBody = JSON.stringify(options.body);
  }

  try {
    const response = await fetch(url, {
      method: options.method,
      headers,
      body: serializedBody,
      credentials: 'omit',
      signal: controller.signal,
    });

    const rawText = await response.text().catch(() => '');
    let parsed: unknown = null;
    if (rawText) {
      try {
        parsed = JSON.parse(rawText);
      } catch {
        parsed = null;
      }
    }

    if (!response.ok) {
      const serverMsg =
        parsed && typeof parsed === 'object' && typeof (parsed as { error?: unknown }).error === 'string'
          ? (parsed as { error: string }).error
          : undefined;
      throw classifyHttpError(response.status, serverMsg);
    }

    return parsed as T;
  } catch (err) {
    if (err instanceof AuthApiError) {
      throw err;
    }
    const isAbort = timedOut || (err instanceof Error && err.name === 'AbortError');
    if (isAbort) {
      throw new AuthApiError(
        'O servidor demorou para responder. Tente novamente em instantes.',
        0,
        'timeout'
      );
    }
    throw new AuthApiError(
      isCurrentlyOffline()
        ? 'Sem conexão com a internet. Verifique sua rede e tente novamente.'
        : 'Não foi possível conectar ao servidor. Tente novamente em instantes.',
      0,
      'network'
    );
  } finally {
    clearTimeout(timer);
  }
}

export async function loginWithGoogleIdToken(idToken: string): Promise<AuthSessionResponse> {
  const data = await requestJson<unknown>('/api/v1/auth/google', {
    method: 'POST',
    body: { idToken },
  });
  return parseSessionResponse(data);
}

export async function refreshAuthSession(refreshToken: string): Promise<AuthSessionResponse> {
  const data = await requestJson<unknown>('/api/v1/auth/refresh', {
    method: 'POST',
    body: { refreshToken },
    timeoutMs: REFRESH_TIMEOUT_MS,
  });
  return parseSessionResponse(data);
}

export async function fetchAuthenticatedUser(accessToken: string): Promise<AuthUser> {
  const data = await requestJson<{ user?: unknown }>('/api/v1/me', {
    method: 'GET',
    accessToken,
  });
  const user = normalizeAuthUser(data?.user);
  if (!user) {
    throw new AuthApiError('Perfil inválido retornado pelo servidor.', 500, 'server');
  }
  return user;
}

/**
 * Envia o check-in diário mínimo (DAU) enviando exclusivamente o Bearer token, sem payload.
 */
export async function sendDailyCheckin(accessToken: string): Promise<DailyCheckinResponse> {
  const data = await requestJson<{ ok?: unknown; date?: unknown }>('/api/v1/checkin', {
    method: 'POST',
    accessToken,
  });
  const date =
    typeof data?.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(data.date.trim())
      ? data.date.trim()
      : getTodayBrtDate();
  return { ok: true, date };
}

export async function logoutAuthSession(refreshToken: string): Promise<void> {
  await requestJson<{ ok?: boolean }>('/api/v1/auth/logout', {
    method: 'POST',
    body: { refreshToken },
    timeoutMs: LOGOUT_TIMEOUT_MS,
  });
}

export async function deleteAuthenticatedAccount(accessToken: string): Promise<void> {
  await requestJson<{ ok?: boolean }>('/api/v1/account', {
    method: 'DELETE',
    accessToken,
  });
}
