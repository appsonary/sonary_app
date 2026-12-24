/**
 * Gerenciador de ciclo de vida, integridade (SHA-256) e firewall de rede
 * para extensões de provedor de mídia executadas em WebView isolada.
 */

import * as FileSystem from 'expo-file-system';
import { getAppSetting, setAppSetting } from './database';
import {
  ExternalImportSource,
  resetMediaProvider,
  setInstalledExtensionLetterboxSubstrings,
  setInstalledExtensionRangeParamHosts,
  setMediaProviderBooting,
} from './mediaProvider';
import {
  cancelBackgroundTimer,
  scheduleBackgroundTimer,
} from './backgroundTimer';
import { isCurrentlyOffline, reportNetworkSample } from './networkStatus';
import { sha256Hex } from './sha256';
import { compareSemver } from './updater';

export const EXTENSION_SETTINGS_KEY = 'media_provider_extension_v1';
export const DEFAULT_PROVIDER_SEEDED_KEY = 'media_provider_default_seeded_v1';
/** Versão do app para a qual a fonte instalada já foi sincronizada. */
export const EXTENSION_SYNCED_APP_VERSION_KEY = 'media_provider_synced_app_version_v1';

const EXTENSIONS_DIR = `${FileSystem.documentDirectory}extensions/active/`;
const BUNDLE_FILE_URI = `${EXTENSIONS_DIR}bundle.js`;
const BUNDLE_PART_URI = `${EXTENSIONS_DIR}bundle.js.part`;

const MAX_MANIFEST_BYTES = 128 * 1024; // 128 KB
const MAX_BUNDLE_BYTES = 2 * 1024 * 1024; // 2 MB
const MAX_FETCH_RESPONSE_BYTES = 4 * 1024 * 1024; // 4 MB
const MAX_ALLOWED_HOSTS = 50;
export const MAX_IMPORT_AUTH_HOSTS = 20;
export const MAX_EXTERNAL_IMPORT_SCRIPT_BYTES = 512 * 1024; // 512 KB
const MAX_IMPORT_ICON_BASE64_CHARS = 32 * 1024; // ~24 KB binário
const PNG_BASE64_REGEX = /^iVBORw0KGgo[A-Za-z0-9+/]+={0,2}$/;
const DEFAULT_EXTENSION_FETCH_TIMEOUT_MS = 10_000;
export const EXTENSION_RATE_LIMIT_COOLDOWN_MS = 60_000;

const ALLOWED_GITHUB_ORIGIN_HOSTS = new Set([
  'github.com',
  'raw.githubusercontent.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
]);

const SAFE_ID_REGEX = /^[a-zA-Z0-9_-]{3,64}$/;
const SHA256_HEX_REGEX = /^[a-f0-9]{64}$/i;
const GITHUB_REPO_URL_REGEX = /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/?$/i;
const SAFE_HOST_PATTERN_REGEX = /^(\*\.)?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;

export interface ExtensionSyncRules {
  mediaIdPattern?: string;
  directLinkHosts?: string[];
  directLinkQueryParams?: string[];
  directLinkPathPrefixes?: string[];
  rangeParamHosts?: string[];
  letterboxThumbSubstrings?: string[];
  fallbackArtworkTemplate?: string;
  stripArtistSuffixes?: string[];
  syntheticArtistNames?: string[];
  versionSuffixes?: string[];
}

export interface ExtensionManifest {
  schemaVersion: 1;
  id: string;
  name: string;
  version: string;
  description?: string;
  repo: string;
  entry: string;
  sha256: string;
  allowedHosts: string[];
  importAuthHosts?: string[];
  syncRules?: ExtensionSyncRules;
}

export interface PendingExtensionReview {
  manifestUrl: string;
  bundleUrl: string;
  manifest: ExtensionManifest;
  isUpdate: boolean;
  isReplacement: boolean;
  previousVersion?: string;
}

export interface InstalledExtensionRecord {
  manifestUrl: string;
  bundleUrl: string;
  bundleUri: string;
  manifest: ExtensionManifest;
  enabled: boolean;
  installedAt: number;
  updatedAt: number;
}

export type ExtensionRuntimeStatus =
  | 'not_installed'
  | 'disabled'
  | 'loading'
  | 'active'
  | 'error';

export interface ExtensionManagerSnapshot {
  status: ExtensionRuntimeStatus;
  installed: InstalledExtensionRecord | null;
  bundleCode: string | null;
  error: string | null;
  hydrated: boolean;
}

export interface ExtensionFetchInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
}

export interface ExtensionFetchResponsePayload {
  ok: boolean;
  status: number;
  statusText: string;
  url: string;
  headers: Record<string, string>;
  bodyText: string;
}

type ExtensionSnapshotListener = (snapshot: ExtensionManagerSnapshot) => void;

let currentState: ExtensionManagerSnapshot = {
  status: 'not_installed',
  installed: null,
  bundleCode: null,
  error: null,
  hydrated: false,
};

const listeners = new Set<ExtensionSnapshotListener>();
let defaultProviderUrlOverrideForTest: string | null = null;
let defaultProviderBootstrapPromise: Promise<boolean> | null = null;
let defaultProviderBootstrapEpoch = 0;
let appUpdateSyncPromise: Promise<ExtensionAppUpdateSyncResult> | null = null;
let lastExtensionRateLimitAt = 0;

/** Indica se o firewall da extensão observou HTTP 429 recentemente (trava anti-retry em rate limit). */
export function isExtensionRateLimitedRecently(
  windowMs: number = EXTENSION_RATE_LIMIT_COOLDOWN_MS
): boolean {
  return lastExtensionRateLimitAt > 0 && Date.now() - lastExtensionRateLimitAt < windowMs;
}

/**
 * Lê a URL de fonte padrão injetada em tempo de build (`EXPO_PUBLIC_DEFAULT_PROVIDER_URL`).
 * Vazia por padrão para manter builds locais/open-source 100% sem fonte embutida.
 */
export function getDefaultProviderManifestUrl(): string | null {
  if (defaultProviderUrlOverrideForTest !== null) {
    const trimmed = defaultProviderUrlOverrideForTest.trim();
    return trimmed || null;
  }
  // Acesso direto sem `?.` é obrigatório para o babel-preset-expo inlinear EXPO_PUBLIC_* no bundle Hermes
  const raw = process.env.EXPO_PUBLIC_DEFAULT_PROVIDER_URL;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed || null;
}

export function setDefaultProviderManifestUrlForTest(url: string | null | undefined): void {
  defaultProviderUrlOverrideForTest = typeof url === 'string' ? url : null;
}

function emitSnapshot(): void {
  const snap = getExtensionManagerSnapshot();
  for (const listener of Array.from(listeners)) {
    try {
      listener(snap);
    } catch {
      // Isola falhas de assinantes
    }
  }
}

export function getExtensionManagerSnapshot(): ExtensionManagerSnapshot {
  return {
    ...currentState,
    installed: currentState.installed
      ? {
          ...currentState.installed,
          manifest: {
            ...currentState.installed.manifest,
            allowedHosts: [...currentState.installed.manifest.allowedHosts],
            ...(currentState.installed.manifest.importAuthHosts
              ? { importAuthHosts: [...currentState.installed.manifest.importAuthHosts] }
              : {}),
          },
        }
      : null,
  };
}

export function subscribeExtensionManager(
  listener: ExtensionSnapshotListener
): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function resetExtensionManagerForTest(): void {
  defaultProviderBootstrapEpoch += 1;
  defaultProviderBootstrapPromise = null;
  appUpdateSyncPromise = null;
  defaultProviderUrlOverrideForTest = null;
  lastExtensionRateLimitAt = 0;
  setInstalledExtensionLetterboxSubstrings(null);
  setInstalledExtensionRangeParamHosts(null);
  setMediaProviderBooting(false);
  currentState = {
    status: 'not_installed',
    installed: null,
    bundleCode: null,
    error: null,
    hydrated: false,
  };
  emitSnapshot();
}

/**
 * Detecta endereços locais, loopback, link-local ou redes privadas (anti-SSRF).
 * Protege o micro-proxy local Genjutsu (127.0.0.1) e dispositivos da LAN do usuário.
 */
export function isPrivateOrLocalHost(rawHostname: string): boolean {
  const host = (rawHostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host === '0.0.0.0' ||
    host === '::' ||
    host === '::1'
  ) {
    return true;
  }

  // IPv6 local/privado (fc00::/7, fe80::/10, ::ffff:127.x / 10.x / 192.168.x)
  if (host.includes(':')) {
    if (
      host.startsWith('fc') ||
      host.startsWith('fd') ||
      host.startsWith('fe8') ||
      host.startsWith('fe9') ||
      host.startsWith('fea') ||
      host.startsWith('feb') ||
      host.startsWith('::ffff:')
    ) {
      return true;
    }
    return true; // Bloqueia IPv6 literal em geral para evitar bypass de allowlist por domínio
  }

  // IPv4 literal ou notação numérica inteira/hex
  if (/^\d+$/.test(host) || /^0x[0-9a-f]+$/i.test(host)) {
    return true;
  }
  const ipv4Match = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4Match) {
    const a = Number(ipv4Match[1]);
    const b = Number(ipv4Match[2]);
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return true; // Bloqueia qualquer IPv4 literal: extensões devem declarar domínios públicos
  }

  return false;
}

/**
 * Valida se `hostname` corresponde a um domínio público permitido em `allowedHosts`.
 */
export function isHostAllowedByAllowlist(
  hostname: string,
  allowedHosts: readonly string[]
): boolean {
  const normalized = (hostname || '').trim().toLowerCase();
  if (!normalized || isPrivateOrLocalHost(normalized)) {
    return false;
  }

  for (const rawPattern of allowedHosts) {
    const pattern = (rawPattern || '').trim().toLowerCase();
    if (!pattern) continue;
    if (pattern.startsWith('*.')) {
      const suffix = pattern.slice(2);
      if (
        suffix.includes('.') &&
        normalized.endsWith(`.${suffix}`) &&
        normalized.length > suffix.length + 1
      ) {
        return true;
      }
    } else if (normalized === pattern) {
      return true;
    }
  }
  return false;
}

/**
 * Valida se uma URL de navegação/login da WebView interativa de importação usa HTTPS
 * e pertence a um domínio público declarado em `manifest.importAuthHosts`.
 */
export function isImportUrlAllowed(
  url: string,
  importAuthHosts?: readonly string[] | null
): boolean {
  if (!url || typeof url !== 'string') return false;
  if (!Array.isArray(importAuthHosts) || importAuthHosts.length === 0) return false;
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') return false;
  return isHostAllowedByAllowlist(parsed.hostname, importAuthHosts);
}

/** Ícone inválido é descartado sem rejeitar a fonte: a UI usa o ícone genérico. */
function sanitizeImportIconBase64(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || raw.length > MAX_IMPORT_ICON_BASE64_CHARS) return undefined;
  const icon = raw.trim();
  return icon.length % 4 === 0 && PNG_BASE64_REGEX.test(icon) ? icon : undefined;
}

/**
 * Valida uma fonte de importação externa declarada pela extensão contra `manifest.importAuthHosts`.
 * Rejeita fontes com `loginUrl` ou qualquer prefixo de `readyUrlPrefixes` fora da allowlist HTTPS.
 */
export function validateExternalImportSource(
  raw: unknown,
  importAuthHosts?: readonly string[] | null
): ExternalImportSource | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (!Array.isArray(importAuthHosts) || importAuthHosts.length === 0) return null;

  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === 'string' ? obj.id.trim() : '';
  const name = typeof obj.name === 'string' ? obj.name.trim() : '';
  const loginUrl = typeof obj.loginUrl === 'string' ? obj.loginUrl.trim() : '';
  if (!id || id.length > 64 || !name || name.length > 80) return null;
  if (!isImportUrlAllowed(loginUrl, importAuthHosts)) return null;

  if (!Array.isArray(obj.readyUrlPrefixes) || obj.readyUrlPrefixes.length === 0) {
    return null;
  }
  const readyUrlPrefixes: string[] = [];
  for (const rawPrefix of obj.readyUrlPrefixes) {
    if (typeof rawPrefix !== 'string') return null;
    const prefix = rawPrefix.trim();
    if (!isImportUrlAllowed(prefix, importAuthHosts)) return null;
    readyUrlPrefixes.push(prefix);
    if (readyUrlPrefixes.length >= 20) break;
  }
  if (readyUrlPrefixes.length === 0) return null;

  const description =
    typeof obj.description === 'string' && obj.description.trim()
      ? obj.description.trim().slice(0, 200)
      : undefined;
  const rawUa = typeof obj.userAgent === 'string' ? obj.userAgent.replace(/[\r\n]+/g, ' ').trim() : '';
  const userAgent = rawUa ? rawUa.slice(0, 300) : undefined;
  const iconBase64 = sanitizeImportIconBase64(obj.iconBase64);

  return {
    id,
    name,
    ...(description ? { description } : {}),
    loginUrl,
    readyUrlPrefixes,
    ...(userAgent ? { userAgent } : {}),
    ...(iconBase64 ? { iconBase64 } : {}),
  };
}

/**
 * Valida e normaliza uma URL pública do GitHub para o `manifest.json` da extensão.
 */
export function normalizeGitHubManifestUrl(rawInput: string): string {
  const trimmed = (rawInput || '').trim();
  if (!trimmed) {
    throw new Error('Informe a URL do repositório ou manifest.json no GitHub.');
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('URL inválida. Informe um link completo começando com https://');
  }

  if (parsed.protocol !== 'https:') {
    throw new Error('Apenas conexões HTTPS são permitidas para instalar extensões.');
  }

  const host = parsed.hostname.toLowerCase();
  if (!ALLOWED_GITHUB_ORIGIN_HOSTS.has(host)) {
    throw new Error('Por segurança, apenas extensões hospedadas no GitHub (github.com) são aceitas.');
  }

  if (host === 'raw.githubusercontent.com') {
    const parts = parsed.pathname.split('/').filter(Boolean);
    if (parts.length < 4) {
      throw new Error('URL raw do GitHub incompleta. Informe o caminho até o manifest.json.');
    }
    if (!parsed.pathname.endsWith('.json')) {
      return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}/manifest.json`;
    }
    return parsed.toString();
  }

  if (host === 'github.com') {
    const parts = parsed.pathname.split('/').filter(Boolean);
    if (parts.length < 2) {
      throw new Error('Informe um repositório válido: https://github.com/usuario/repositorio');
    }
    const owner = parts[0];
    const repo = parts[1].replace(/\.git$/i, '');

    // https://github.com/owner/repo/blob/<ref>/.../manifest.json -> raw.githubusercontent.com
    if (parts[2] === 'blob' && parts.length >= 5) {
      const rest = parts.slice(3).join('/');
      return `https://raw.githubusercontent.com/${owner}/${repo}/${rest}`;
    }

    // https://github.com/owner/repo/tree/<ref>/... -> raw.githubusercontent.com/.../manifest.json
    if (parts[2] === 'tree' && parts.length >= 4) {
      const rest = parts.slice(3).join('/').replace(/\/+$/, '');
      return `https://raw.githubusercontent.com/${owner}/${repo}/${rest}/manifest.json`;
    }

    // https://github.com/owner/repo/releases/...
    if (parts[2] === 'releases') {
      if (parsed.pathname.endsWith('.json')) {
        return parsed.toString();
      }
      return `https://github.com/${owner}/${repo}/releases/latest/download/manifest.json`;
    }

    // URL curta do repositório -> busca manifest.json na última Release
    if (parts.length === 2) {
      return `https://github.com/${owner}/${repo}/releases/latest/download/manifest.json`;
    }
  }

  if (!parsed.pathname.endsWith('.json')) {
    throw new Error('A URL precisa apontar para um repositório GitHub ou arquivo manifest.json.');
  }
  return parsed.toString();
}

function resolveGitHubEntryUrl(manifestUrl: string, entry: string): string {
  const trimmed = (entry || '').trim();
  if (!trimmed) {
    throw new Error('Manifesto inválido: campo "entry" ausente.');
  }
  let resolved: URL;
  try {
    resolved = new URL(trimmed, manifestUrl);
  } catch {
    throw new Error('Manifesto inválido: URL de "entry" malformada.');
  }
  if (resolved.protocol !== 'https:') {
    throw new Error('Manifesto inválido: "entry" deve usar HTTPS.');
  }
  if (!ALLOWED_GITHUB_ORIGIN_HOSTS.has(resolved.hostname.toLowerCase())) {
    throw new Error('Por segurança, o bundle.js ("entry") também precisa estar hospedado no GitHub.');
  }
  return resolved.toString();
}

function sanitizeStringArray(value: unknown, maxItems: number, maxLen: number): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const result: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || trimmed.length > maxLen) continue;
    result.push(trimmed);
    if (result.length >= maxItems) break;
  }
  return result;
}

function validatePublicHostList(
  rawList: unknown,
  fieldName: string,
  maxItems: number,
  required: boolean
): string[] | undefined {
  if (rawList === undefined) {
    if (required) {
      throw new Error(`Manifesto inválido: "${fieldName}" deve listar ao menos 1 domínio público.`);
    }
    return undefined;
  }
  if (!Array.isArray(rawList)) {
    throw new Error(`Manifesto inválido: "${fieldName}" deve ser uma lista de domínios públicos.`);
  }
  if (required && rawList.length === 0) {
    throw new Error(`Manifesto inválido: "${fieldName}" deve listar ao menos 1 domínio público.`);
  }
  if (rawList.length > maxItems) {
    throw new Error(`Manifesto inválido: limite máximo de ${maxItems} domínios em ${fieldName}.`);
  }

  const hosts: string[] = [];
  const seen = new Set<string>();
  for (const h of rawList) {
    if (typeof h !== 'string') {
      throw new Error(`Manifesto inválido: cada item de ${fieldName} deve ser texto.`);
    }
    const normalized = h.trim().toLowerCase();
    const hostToCheck = normalized.startsWith('*.') ? normalized.slice(2) : normalized;
    if (!SAFE_HOST_PATTERN_REGEX.test(normalized) || isPrivateOrLocalHost(hostToCheck)) {
      throw new Error(`Domínio não permitido em ${fieldName}: "${h}".`);
    }
    if (!seen.has(normalized)) {
      seen.add(normalized);
      hosts.push(normalized);
    }
  }
  return hosts;
}

export function validateExtensionManifest(raw: unknown): ExtensionManifest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Manifesto da extensão inválido (esperado objeto JSON).');
  }
  const obj = raw as Record<string, unknown>;

  if (obj.schemaVersion !== 1) {
    throw new Error(`Versão de manifesto não suportada (schemaVersion: ${String(obj.schemaVersion)}).`);
  }

  const id = typeof obj.id === 'string' ? obj.id.trim() : '';
  if (!SAFE_ID_REGEX.test(id)) {
    throw new Error('Manifesto inválido: "id" deve conter 3–64 caracteres alfanuméricos, "-" ou "_".');
  }

  const name = typeof obj.name === 'string' ? obj.name.trim() : '';
  if (!name || name.length > 80) {
    throw new Error('Manifesto inválido: "name" é obrigatório (máx. 80 caracteres).');
  }

  const version = typeof obj.version === 'string' ? obj.version.trim() : '';
  if (!version || version.length > 32) {
    throw new Error('Manifesto inválido: "version" é obrigatório.');
  }

  const repo = typeof obj.repo === 'string' ? obj.repo.trim() : '';
  if (!GITHUB_REPO_URL_REGEX.test(repo)) {
    throw new Error('Manifesto inválido: "repo" deve apontar para https://github.com/usuario/repositorio.');
  }

  const entry = typeof obj.entry === 'string' ? obj.entry.trim() : '';
  if (!entry || entry.length > 512) {
    throw new Error('Manifesto inválido: "entry" é obrigatório.');
  }

  const sha256 = typeof obj.sha256 === 'string' ? obj.sha256.trim().toLowerCase() : '';
  if (!SHA256_HEX_REGEX.test(sha256)) {
    throw new Error('Manifesto inválido: "sha256" deve ser um hash SHA-256 hexadecimal de 64 caracteres.');
  }

  const allowedHosts = validatePublicHostList(obj.allowedHosts, 'allowedHosts', MAX_ALLOWED_HOSTS, true)!;
  const importAuthHosts = validatePublicHostList(
    obj.importAuthHosts,
    'importAuthHosts',
    MAX_IMPORT_AUTH_HOSTS,
    false
  );

  let syncRules: ExtensionSyncRules | undefined;
  if (obj.syncRules && typeof obj.syncRules === 'object' && !Array.isArray(obj.syncRules)) {
    const sr = obj.syncRules as Record<string, unknown>;
    const fallbackTemplate =
      typeof sr.fallbackArtworkTemplate === 'string' &&
      sr.fallbackArtworkTemplate.startsWith('https://') &&
      sr.fallbackArtworkTemplate.includes('{id}')
        ? sr.fallbackArtworkTemplate.trim()
        : undefined;
    syncRules = {
      mediaIdPattern:
        typeof sr.mediaIdPattern === 'string' && sr.mediaIdPattern.length <= 64
          ? sr.mediaIdPattern.trim()
          : undefined,
      directLinkHosts: sanitizeStringArray(sr.directLinkHosts, 20, 80),
      directLinkQueryParams: sanitizeStringArray(sr.directLinkQueryParams, 10, 32),
      directLinkPathPrefixes: sanitizeStringArray(sr.directLinkPathPrefixes, 20, 40),
      rangeParamHosts: sanitizeStringArray(sr.rangeParamHosts, 20, 80),
      letterboxThumbSubstrings: sanitizeStringArray(sr.letterboxThumbSubstrings, 15, 64),
      fallbackArtworkTemplate: fallbackTemplate,
      stripArtistSuffixes: sanitizeStringArray(sr.stripArtistSuffixes, 20, 40),
      syntheticArtistNames: sanitizeStringArray(sr.syntheticArtistNames, 20, 60),
      versionSuffixes: sanitizeStringArray(sr.versionSuffixes, 20, 60),
    };
  }

  return {
    schemaVersion: 1,
    id,
    name,
    version,
    description:
      typeof obj.description === 'string' ? obj.description.trim().slice(0, 240) : undefined,
    repo,
    entry,
    sha256,
    allowedHosts,
    ...(importAuthHosts && importAuthHosts.length > 0 ? { importAuthHosts } : {}),
    syncRules,
  };
}

async function fetchTextWithLimit(
  url: string,
  maxBytes: number,
  timeoutMs: number = 12_000
): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  (timer as { unref?: () => void }).unref?.();
  try {
    const response = await fetch(url, {
      method: 'GET',
      credentials: 'omit',
      cache: 'no-store',
      signal: controller.signal,
      headers: {
        Accept: 'application/json, text/plain, */*',
        'Cache-Control': 'no-cache, no-store, max-age=0',
        Pragma: 'no-cache',
        'User-Agent': 'SonaryExtensionManager/1.0',
      },
    });
    if (!response.ok) {
      throw new Error(`Falha ao baixar arquivo do GitHub (HTTP ${response.status}).`);
    }
    const text = await response.text();
    if (text.length > maxBytes) {
      throw new Error(`Arquivo excede o limite máximo de segurança (${Math.round(maxBytes / 1024)} KB).`);
    }
    return text;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Passo 1 da instalação: baixa e valida `manifest.json` no GitHub para revisão do usuário.
 */
export async function inspectExtensionFromUrl(inputUrl: string): Promise<PendingExtensionReview> {
  const manifestUrl = normalizeGitHubManifestUrl(inputUrl);
  const rawText = await fetchTextWithLimit(manifestUrl, MAX_MANIFEST_BYTES);
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch {
    throw new Error('O arquivo manifest.json retornado pelo GitHub não é um JSON válido.');
  }

  const manifest = validateExtensionManifest(parsedJson);
  const bundleUrl = resolveGitHubEntryUrl(manifestUrl, manifest.entry);

  const prev = currentState.installed;
  const isUpdate = Boolean(prev && prev.manifest.id === manifest.id);
  const isReplacement = Boolean(prev && prev.manifest.id !== manifest.id);

  return {
    manifestUrl,
    bundleUrl,
    manifest,
    isUpdate,
    isReplacement,
    previousVersion: prev?.manifest.version,
  };
}

async function ensureExtensionsDir(): Promise<void> {
  const info = await FileSystem.getInfoAsync(EXTENSIONS_DIR);
  if (!info.exists) {
    await FileSystem.makeDirectoryAsync(EXTENSIONS_DIR, { intermediates: true });
  }
}

/**
 * Passo 2 da instalação: baixa `bundle.js`, valida SHA-256 contra `manifest.sha256`,
 * grava atomicamente em armazenamento privado e ativa o runtime.
 */
export async function installReviewedExtension(
  review: PendingExtensionReview,
  /** Reavaliado após o download, antes de tocar no disco: `false` cancela sem alterar a fonte atual. */
  canCommit?: () => boolean
): Promise<InstalledExtensionRecord> {
  const bundleCode = await fetchTextWithLimit(review.bundleUrl, MAX_BUNDLE_BYTES, 15_000);
  if (!bundleCode.trim()) {
    throw new Error('O bundle.js da extensão está vazio.');
  }

  const actualSha256 = sha256Hex(bundleCode);
  if (actualSha256 !== review.manifest.sha256.toLowerCase()) {
    throw new Error(
      `Falha de integridade SHA-256: esperado ${review.manifest.sha256.slice(0, 12)}…, obtido ${actualSha256.slice(0, 12)}…. Instalação cancelada.`
    );
  }

  if (canCommit && !canCommit()) {
    throw new Error('Instalação cancelada: a fonte instalada mudou durante o download.');
  }

  await ensureExtensionsDir();
  await FileSystem.deleteAsync(BUNDLE_PART_URI, { idempotent: true });
  await FileSystem.writeAsStringAsync(BUNDLE_PART_URI, bundleCode, {
    encoding: FileSystem.EncodingType.UTF8,
  });
  await FileSystem.deleteAsync(BUNDLE_FILE_URI, { idempotent: true });
  await FileSystem.moveAsync({ from: BUNDLE_PART_URI, to: BUNDLE_FILE_URI });

  const now = Date.now();
  const record: InstalledExtensionRecord = {
    manifestUrl: review.manifestUrl,
    bundleUrl: review.bundleUrl,
    bundleUri: BUNDLE_FILE_URI,
    manifest: review.manifest,
    enabled: true,
    installedAt: currentState.installed?.manifest.id === review.manifest.id
      ? currentState.installed.installedAt
      : now,
    updatedAt: now,
  };

  await setAppSetting(EXTENSION_SETTINGS_KEY, JSON.stringify(record));
  await setAppSetting(DEFAULT_PROVIDER_SEEDED_KEY, '1').catch(() => {});

  resetMediaProvider();
  setInstalledExtensionLetterboxSubstrings(record.manifest.syncRules?.letterboxThumbSubstrings);
  setInstalledExtensionRangeParamHosts(record.manifest.syncRules?.rangeParamHosts);
  setMediaProviderBooting(true);
  currentState = {
    status: 'loading',
    installed: record,
    bundleCode,
    error: null,
    hydrated: true,
  };
  emitSnapshot();
  return record;
}

/**
 * Fase 1 do boot (Tier 0, <1ms, zero FileSystem / zero SHA-256):
 * lê apenas os metadados persistidos da extensão para configurar `syncRules` (crop de capas)
 * e definir o estado inicial (`not_installed`, `disabled` ou `loading`), sem bloquear o 1º paint.
 */
export async function hydrateExtensionMetadataFast(
  rawSettingOverride?: string | null
): Promise<ExtensionManagerSnapshot> {
  try {
    const rawSetting =
      rawSettingOverride !== undefined
        ? rawSettingOverride
        : await getAppSetting(EXTENSION_SETTINGS_KEY);
    if (!rawSetting) {
      setInstalledExtensionLetterboxSubstrings(null);
      setInstalledExtensionRangeParamHosts(null);
      setMediaProviderBooting(false);
      currentState = {
        status: 'not_installed',
        installed: null,
        bundleCode: null,
        error: null,
        hydrated: true,
      };
      emitSnapshot();
      return getExtensionManagerSnapshot();
    }

    const record = JSON.parse(rawSetting) as InstalledExtensionRecord;
    validateExtensionManifest(record.manifest);
    setInstalledExtensionLetterboxSubstrings(record.manifest.syncRules?.letterboxThumbSubstrings);
    setInstalledExtensionRangeParamHosts(record.manifest.syncRules?.rangeParamHosts);

    if (!record.enabled) {
      resetMediaProvider();
      setMediaProviderBooting(false);
      currentState = {
        status: 'disabled',
        installed: record,
        bundleCode: null,
        error: null,
        hydrated: true,
      };
      emitSnapshot();
      return getExtensionManagerSnapshot();
    }

    const keepExistingBundle =
      currentState.installed?.manifest.id === record.manifest.id &&
      currentState.installed?.manifest.sha256 === record.manifest.sha256
        ? currentState.bundleCode
        : null;
    const keepStatus: ExtensionRuntimeStatus =
      keepExistingBundle && currentState.status === 'active' ? 'active' : 'loading';
    setMediaProviderBooting(keepStatus === 'loading');

    currentState = {
      status: keepStatus,
      installed: record,
      bundleCode: keepExistingBundle,
      error: null,
      hydrated: true,
    };
    emitSnapshot();
    return getExtensionManagerSnapshot();
  } catch (err) {
    resetMediaProvider();
    setMediaProviderBooting(false);
    currentState = {
      status: 'error',
      installed: currentState.installed,
      bundleCode: null,
      error: err instanceof Error ? err.message : 'Erro ao carregar extensão instalada.',
      hydrated: true,
    };
    emitSnapshot();
    return getExtensionManagerSnapshot();
  }
}

/**
 * Fase 2 do boot (Tier 1, pós-1º paint):
 * lê `bundle.js` do disco, verifica integridade SHA-256 contra `manifest.sha256`
 * e só então libera `bundleCode` para o `MediaProviderWebViewHost` executar na sandbox.
 */
export async function hydrateExtensionBundleAndVerify(): Promise<ExtensionManagerSnapshot> {
  if (!currentState.hydrated) {
    await hydrateExtensionMetadataFast();
  }
  const record = currentState.installed;
  if (!record || !record.enabled) {
    return getExtensionManagerSnapshot();
  }

  try {
    const fileInfo = await FileSystem.getInfoAsync(record.bundleUri || BUNDLE_FILE_URI);
    if (!fileInfo.exists) {
      resetMediaProvider();
      currentState = {
        status: 'error',
        installed: record,
        bundleCode: null,
        error: 'Arquivo da extensão não encontrado no dispositivo. Reinstale a extensão.',
        hydrated: true,
      };
      emitSnapshot();
      return getExtensionManagerSnapshot();
    }

    const bundleCode = await FileSystem.readAsStringAsync(record.bundleUri || BUNDLE_FILE_URI, {
      encoding: FileSystem.EncodingType.UTF8,
    });
    const actualSha256 = sha256Hex(bundleCode);
    if (actualSha256 !== record.manifest.sha256.toLowerCase()) {
      resetMediaProvider();
      currentState = {
        status: 'error',
        installed: record,
        bundleCode: null,
        error:
          'Verificação SHA-256 falhou no carregamento local. A extensão foi bloqueada por segurança.',
        hydrated: true,
      };
      emitSnapshot();
      return getExtensionManagerSnapshot();
    }

    currentState = {
      status: currentState.status === 'active' ? 'active' : 'loading',
      installed: record,
      bundleCode,
      error: null,
      hydrated: true,
    };
    emitSnapshot();
    return getExtensionManagerSnapshot();
  } catch (err) {
    resetMediaProvider();
    setMediaProviderBooting(false);
    currentState = {
      status: 'error',
      installed: record,
      bundleCode: null,
      error: err instanceof Error ? err.message : 'Erro ao carregar extensão instalada.',
      hydrated: true,
    };
    emitSnapshot();
    return getExtensionManagerSnapshot();
  }
}

/**
 * Carrega e revalida a extensão instalada (verificação SHA-256 em todo boot).
 */
export async function hydrateInstalledExtension(): Promise<ExtensionManagerSnapshot> {
  const metaSnap = await hydrateExtensionMetadataFast();
  if (!metaSnap.installed || !metaSnap.installed.enabled || metaSnap.status === 'error') {
    return metaSnap;
  }
  return hydrateExtensionBundleAndVerify();
}

export async function setExtensionEnabled(enabled: boolean): Promise<ExtensionManagerSnapshot> {
  if (!currentState.installed) {
    return getExtensionManagerSnapshot();
  }
  const updated: InstalledExtensionRecord = {
    ...currentState.installed,
    enabled,
    updatedAt: Date.now(),
  };
  await setAppSetting(EXTENSION_SETTINGS_KEY, JSON.stringify(updated));

  if (!enabled) {
    resetMediaProvider();
    currentState = {
      status: 'disabled',
      installed: updated,
      bundleCode: null,
      error: null,
      hydrated: true,
    };
    emitSnapshot();
    return getExtensionManagerSnapshot();
  }

  return hydrateInstalledExtension();
}

function resolveUpdateCheckManifestUrl(manifestUrl: string): string {
  try {
    const parsed = new URL(manifestUrl);
    if (parsed.hostname.toLowerCase() === 'github.com') {
      const parts = parsed.pathname.split('/').filter(Boolean);
      // URLs pinadas em uma tag (/releases/download/<tag>/<file>.json) devem checar /releases/latest/
      if (parts.length >= 6 && parts[2] === 'releases' && parts[3] === 'download') {
        const assetFile = parts.slice(5).join('/');
        return `https://github.com/${parts[0]}/${parts[1]}/releases/latest/download/${assetFile}`;
      }
    }
  } catch {
    // Mantém a URL original
  }
  return manifestUrl;
}

export async function checkForExtensionUpdate(): Promise<{
  hasUpdate: boolean;
  review: PendingExtensionReview;
}> {
  if (!currentState.installed) {
    throw new Error('Nenhuma extensão instalada para verificar atualização.');
  }
  const updateUrl = resolveUpdateCheckManifestUrl(currentState.installed.manifestUrl);
  const review = await inspectExtensionFromUrl(updateUrl);
  const hasUpdate =
    review.manifest.sha256.toLowerCase() !==
      currentState.installed.manifest.sha256.toLowerCase() ||
    review.manifest.version !== currentState.installed.manifest.version;
  return { hasUpdate, review };
}

export type ExtensionAppUpdateSyncResult = 'updated' | 'needs_review' | 'unchanged';

function declaresNewHosts(next: ExtensionManifest, current: ExtensionManifest): boolean {
  const addsHost = (after: string[] = [], before: string[] = []) =>
    after.some((host) => !before.includes(host));
  return (
    addsHost(next.allowedHosts, current.allowedHosts) ||
    addsHost(next.importAuthHosts, current.importAuthHosts)
  );
}

function isDefaultProviderManifest(manifestUrl: string): boolean {
  const defaultUrl = getDefaultProviderManifestUrl();
  if (!defaultUrl) return false;
  try {
    return normalizeGitHubManifestUrl(defaultUrl) === manifestUrl;
  } catch {
    return false;
  }
}

/**
 * Atualiza a fonte instalada na primeira abertura após cada atualização do app, sem ação do usuário.
 * A fonte atual só é trocada depois que a nova foi baixada e validada. Falhas de rede não marcam a
 * versão como sincronizada, permitindo retentativa na próxima abertura. Fonte que não seja a padrão
 * do build e peça domínios novos não é instalada: esses domínios exigem revisão do usuário.
 */
export async function syncExtensionAfterAppUpdate(
  appVersion: string
): Promise<ExtensionAppUpdateSyncResult> {
  if (appUpdateSyncPromise) {
    return appUpdateSyncPromise;
  }

  const run = (async (): Promise<ExtensionAppUpdateSyncResult> => {
    try {
      const current = currentState.installed;
      // Fonte pausada é atualizada na primeira abertura depois de reativada
      if (!appVersion || !current?.enabled || isCurrentlyOffline()) {
        return 'unchanged';
      }
      if ((await getAppSetting(EXTENSION_SYNCED_APP_VERSION_KEY)) === appVersion) {
        return 'unchanged';
      }

      const { hasUpdate, review } = await checkForExtensionUpdate();
      const isSameInstall = () =>
        Boolean(currentState.installed?.enabled) &&
        currentState.installed?.manifestUrl === current.manifestUrl &&
        currentState.installed?.manifest.sha256 === current.manifest.sha256;
      if (!isSameInstall()) {
        return 'unchanged';
      }

      let result: ExtensionAppUpdateSyncResult = 'unchanged';
      if (
        hasUpdate &&
        review.manifest.id === current.manifest.id &&
        compareSemver(review.manifest.version, current.manifest.version) >= 0
      ) {
        if (
          declaresNewHosts(review.manifest, current.manifest) &&
          !isDefaultProviderManifest(current.manifestUrl)
        ) {
          result = 'needs_review';
        } else {
          await installReviewedExtension(review, isSameInstall);
          result = 'updated';
        }
      }
      await setAppSetting(EXTENSION_SYNCED_APP_VERSION_KEY, appVersion);
      return result;
    } catch {
      return 'unchanged';
    }
  })();

  appUpdateSyncPromise = run;
  try {
    return await run;
  } finally {
    if (appUpdateSyncPromise === run) {
      appUpdateSyncPromise = null;
    }
  }
}

export async function uninstallExtension(): Promise<void> {
  defaultProviderBootstrapEpoch += 1;
  defaultProviderBootstrapPromise = null;
  resetMediaProvider();
  setInstalledExtensionLetterboxSubstrings(null);
  setInstalledExtensionRangeParamHosts(null);
  setMediaProviderBooting(false);
  await FileSystem.deleteAsync(BUNDLE_FILE_URI, { idempotent: true }).catch(() => {});
  await FileSystem.deleteAsync(BUNDLE_PART_URI, { idempotent: true }).catch(() => {});
  await setAppSetting(EXTENSION_SETTINGS_KEY, '');
  await setAppSetting(DEFAULT_PROVIDER_SEEDED_KEY, '1').catch(() => {});
  currentState = {
    status: 'not_installed',
    installed: null,
    bundleCode: null,
    error: null,
    hydrated: true,
  };
  emitSnapshot();
}

/**
 * Auto-instala a fonte padrão configurada em `EXPO_PUBLIC_DEFAULT_PROVIDER_URL` apenas no 1º boot
 * limpo (quando nenhuma fonte foi instalada nem removida manualmente antes) com lock single-flight.
 * Em falha transitória de rede/GitHub não marca `seeded`, permitindo retentativa ao reconectar.
 */
export async function ensureDefaultExtensionInstalledIfNeeded(
  rawSeededOverride?: string | null
): Promise<boolean> {
  const defaultUrl = getDefaultProviderManifestUrl();
  if (!defaultUrl || isCurrentlyOffline()) {
    return false;
  }
  if (defaultProviderBootstrapPromise) {
    return defaultProviderBootstrapPromise;
  }

  const startedEpoch = defaultProviderBootstrapEpoch;
  const run = (async (): Promise<boolean> => {
    try {
      if (!currentState.hydrated) {
        await hydrateExtensionMetadataFast();
      }
      if (
        startedEpoch !== defaultProviderBootstrapEpoch ||
        currentState.installed ||
        currentState.status !== 'not_installed'
      ) {
        return false;
      }

      const rawSeeded =
        rawSeededOverride !== undefined
          ? rawSeededOverride
          : await getAppSetting(DEFAULT_PROVIDER_SEEDED_KEY).catch(() => null);
      if (rawSeeded === '1') {
        return false;
      }

      setMediaProviderBooting(true);
      currentState = {
        ...currentState,
        status: 'loading',
        error: null,
      };
      emitSnapshot();

      const review = await inspectExtensionFromUrl(defaultUrl);
      if (startedEpoch !== defaultProviderBootstrapEpoch || currentState.installed) {
        return false;
      }

      // Fonte que o usuário instalar durante o download prevalece sobre a padrão
      await installReviewedExtension(
        review,
        () => startedEpoch === defaultProviderBootstrapEpoch && !currentState.installed
      );
      return true;
    } catch {
      if (startedEpoch === defaultProviderBootstrapEpoch && !currentState.installed) {
        setMediaProviderBooting(false);
        currentState = {
          status: 'not_installed',
          installed: null,
          bundleCode: null,
          error: null,
          hydrated: true,
        };
        emitSnapshot();
      }
      return false;
    }
  })();

  defaultProviderBootstrapPromise = run;
  try {
    return await run;
  } finally {
    if (defaultProviderBootstrapPromise === run) {
      defaultProviderBootstrapPromise = null;
    }
  }
}

export function reportExtensionRuntimeReady(): void {
  if (!currentState.installed || !currentState.installed.enabled) return;
  setMediaProviderBooting(false);
  currentState = {
    ...currentState,
    status: 'active',
    error: null,
  };
  emitSnapshot();
}

export function reportExtensionRuntimeError(message: string): void {
  resetMediaProvider();
  setMediaProviderBooting(false);
  currentState = {
    ...currentState,
    status: 'error',
    error: message || 'Erro inesperado no runtime isolado da extensão.',
  };
  emitSnapshot();
}

/**
 * Firewall HTTP controlado pelo host para todas as requisições vindas da WebView.
 */
export async function executeExtensionFetch(
  url: string,
  init: ExtensionFetchInit = {},
  timeoutMs: number = DEFAULT_EXTENSION_FETCH_TIMEOUT_MS,
  allowedHostsOverride?: readonly string[],
  externalSignal?: AbortSignal
): Promise<ExtensionFetchResponsePayload> {
  const allowedHosts =
    allowedHostsOverride ?? currentState.installed?.manifest.allowedHosts ?? [];

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`Requisição bloqueada: URL inválida (${url}).`);
  }

  if (parsed.protocol !== 'https:') {
    throw new Error(`Requisição bloqueada: protocolo não permitido (${parsed.protocol}).`);
  }

  if (!isHostAllowedByAllowlist(parsed.hostname, allowedHosts)) {
    throw new Error(
      `Requisição bloqueada pelo firewall da extensão: domínio "${parsed.hostname}" não declarado em allowedHosts.`
    );
  }

  const effectiveTimeout = Math.max(1000, Math.min(30_000, Number(timeoutMs) || DEFAULT_EXTENSION_FETCH_TIMEOUT_MS));
  const controller = new AbortController();
  let timedOut = false;
  let externallyAborted = false;
  const onExternalAbort = () => {
    externallyAborted = true;
    controller.abort();
  };
  if (externalSignal) {
    if (externalSignal.aborted) {
      const abortErr = new Error('Aborted');
      abortErr.name = 'AbortError';
      throw abortErr;
    }
    externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }
  const timer = scheduleBackgroundTimer(() => {
    timedOut = true;
    controller.abort();
  }, effectiveTimeout);

  const startedAt = Date.now();
  try {
    const response = await fetch(parsed.toString(), {
      method: init.method || 'GET',
      headers: init.headers,
      body: init.body,
      credentials: 'omit',
      signal: controller.signal,
    });
    const bodyText = await response.text();
    if (bodyText.length > MAX_FETCH_RESPONSE_BYTES) {
      throw new Error('Resposta excedeu o limite máximo permitido pela sandbox.');
    }

    if (response.status === 429) {
      lastExtensionRateLimitAt = Date.now();
    }

    reportNetworkSample({
      durationMs: Date.now() - startedAt,
      timedOut: false,
      networkError: false,
    });

    const headersRecord: Record<string, string> = {};
    if (response.headers && typeof response.headers.forEach === 'function') {
      response.headers.forEach((value: string, key: string) => {
        headersRecord[key.toLowerCase()] = value;
      });
    }

    return {
      ok: response.ok,
      status: response.status,
      statusText: response.statusText || '',
      url: response.url || parsed.toString(),
      headers: headersRecord,
      bodyText,
    };
  } catch (err) {
    if (!externallyAborted) {
      const isAbort = timedOut || (err instanceof Error && err.name === 'AbortError');
      reportNetworkSample({
        durationMs: Date.now() - startedAt,
        timedOut: isAbort,
        networkError: !isAbort,
      });
    }
    throw err;
  } finally {
    cancelBackgroundTimer(timer);
    externalSignal?.removeEventListener('abort', onExternalAbort);
  }
}

/**
 * Avaliador síncrono declarativo e seguro (0 ms, sem eval/ReDoS) baseado em `manifest.syncRules`.
 */
export function createDeclarativeSyncHelpers(rules?: ExtensionSyncRules) {
  const directHosts = new Set((rules?.directLinkHosts || []).map((h) => h.toLowerCase()));
  const letterboxSubstrings = (rules?.letterboxThumbSubstrings || []).map((s) => s.toLowerCase());
  const stripSuffixes = (rules?.stripArtistSuffixes || []).map((s) => s.trim()).filter(Boolean);
  const syntheticNames = new Set(
    (rules?.syntheticArtistNames || []).map((s) => s.trim().toLowerCase())
  );
  const versionSuffixes = new Set(
    (rules?.versionSuffixes || []).map((s) => s.trim().toLowerCase())
  );
  const fallbackTemplate = rules?.fallbackArtworkTemplate || null;
  const queryParams =
    rules?.directLinkQueryParams && rules.directLinkQueryParams.length > 0
      ? rules.directLinkQueryParams
      : ['id', 'v'];
  const pathPrefixes =
    rules?.directLinkPathPrefixes && rules.directLinkPathPrefixes.length > 0
      ? new Set(rules.directLinkPathPrefixes.map((p) => p.trim().toLowerCase()).filter(Boolean))
      : null;

  // Extrai limites seguros de comprimento do mediaIdPattern sem compilar regex arbitrária (evita ReDoS)
  let idMinLen = 8;
  let idMaxLen = 64;
  if (rules?.mediaIdPattern) {
    const lengthMatch = rules.mediaIdPattern.match(/\{(\d+)(?:,(\d+))?\}/);
    if (lengthMatch) {
      const parsedMin = Number(lengthMatch[1]);
      const parsedMax = lengthMatch[2] ? Number(lengthMatch[2]) : parsedMin;
      if (parsedMin >= 3 && parsedMax >= parsedMin && parsedMax <= 128) {
        idMinLen = parsedMin;
        idMaxLen = parsedMax;
      }
    }
  }
  const isValidMediaId = (candidate?: string | null): candidate is string => {
    if (!candidate) return false;
    if (candidate.length < idMinLen || candidate.length > idMaxLen) return false;
    return /^[a-zA-Z0-9_-]+$/.test(candidate);
  };

  const extractDirectMediaId = (input: string): string | null => {
    const trimmed = (input || '').trim();
    if (!trimmed || /\s/.test(trimmed) || directHosts.size === 0) return null;

    let candidateUrl = trimmed;
    if (!/^https?:\/\//i.test(candidateUrl)) {
      const lower = candidateUrl.toLowerCase();
      const matchesBareHost = Array.from(directHosts).some((h) => lower.startsWith(`${h}/`));
      if (!matchesBareHost) return null;
      candidateUrl = `https://${candidateUrl}`;
    }

    let parsed: URL;
    try {
      parsed = new URL(candidateUrl);
    } catch {
      return null;
    }

    const host = parsed.hostname.toLowerCase();
    if (!directHosts.has(host)) return null;

    // 1. Parâmetros de query declarados (ex.: ?id=... ou ?v=...)
    for (const param of queryParams) {
      const paramVal = parsed.searchParams.get(param);
      if (isValidMediaId(paramVal)) {
        return paramVal;
      }
    }

    // 2. Segmentos de caminho (link curto na raiz `/<id>` ou prefixo `/<tipo>/<id>`)
    const segments = parsed.pathname.split('/').filter(Boolean);
    if (segments.length === 1 && isValidMediaId(segments[0])) {
      return segments[0];
    }
    if (segments.length >= 2) {
      const prefix = segments[0].toLowerCase();
      if (!pathPrefixes || pathPrefixes.has(prefix)) {
        if (isValidMediaId(segments[1])) {
          return segments[1];
        }
      }
    }

    return null;
  };

  const hasLetterboxArtwork = (uri?: string | null): boolean => {
    if (!uri || letterboxSubstrings.length === 0) return false;
    const lower = uri.toLowerCase();
    return letterboxSubstrings.some((sub) => lower.includes(sub));
  };

  const resolveFallbackArtworkUrl = (mediaId: string): string | null => {
    if (!fallbackTemplate || !mediaId || mediaId.startsWith('local_')) return null;
    if (!isValidMediaId(mediaId)) return null;
    return fallbackTemplate.replace('{id}', mediaId);
  };

  const normalizeArtistLabel = (rawArtist?: string | null): string => {
    let value = (rawArtist || '').trim();
    if (!value) return '';
    if (syntheticNames.has(value.toLowerCase())) return '';
    for (const suffix of stripSuffixes) {
      if (value.toLowerCase().endsWith(suffix.toLowerCase())) {
        value = value.slice(0, value.length - suffix.length).trim();
      }
    }
    return value;
  };

  const isProviderVersionSuffix = (suffix: string): boolean => {
    const trimmed = (suffix || '').trim().toLowerCase();
    return Boolean(trimmed && versionSuffixes.has(trimmed));
  };

  return {
    extractDirectMediaId,
    hasLetterboxArtwork,
    resolveFallbackArtworkUrl,
    normalizeArtistLabel,
    isProviderVersionSuffix,
  };
}
