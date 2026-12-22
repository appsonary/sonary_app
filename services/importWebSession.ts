import { NativeModules, Platform } from 'react-native';

/**
 * Ciclo de vida dos cookies da sessão de importação externa (login do serviço na WebView).
 *
 * O CookieManager do Android é único por processo. Por isso nenhuma WebView do app usa
 * `incognito` como forma de limpeza: cada WebView incognito montada (inclusive a sandbox da
 * extensão, que recarrega sozinha) apagava os cookies de todas as outras e derrubava o login
 * no meio da leitura das playlists. Em vez disso, os cookies são apagados explicitamente
 * quando a WebView de importação sai da tela e no boot do app (sobras de um processo morto).
 */

interface NativeWebSessionSpec {
  clearWebSessionCookies: () => Promise<boolean>;
}

let activeSessionCount = 0;

function getNativeModule(): NativeWebSessionSpec | null {
  if (Platform.OS !== 'android') return null;
  const mod = (NativeModules as Record<string, unknown> | undefined)?.SonaryPlaylistImportService;
  if (
    mod &&
    typeof mod === 'object' &&
    typeof (mod as NativeWebSessionSpec).clearWebSessionCookies === 'function'
  ) {
    return mod as NativeWebSessionSpec;
  }
  return null;
}

/** Registra uma WebView de importação montada; devolve a função que a encerra e apaga os cookies. */
export function beginImportWebSession(): () => void {
  activeSessionCount += 1;
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    activeSessionCount = Math.max(0, activeSessionCount - 1);
    if (activeSessionCount === 0) {
      void clearImportWebSessionCookies();
    }
  };
}

export function isImportWebSessionActive(): boolean {
  return activeSessionCount > 0;
}

/** Apaga os cookies das WebViews. Nunca rejeita; `false` quando não havia o que apagar ou sem suporte. */
export async function clearImportWebSessionCookies(): Promise<boolean> {
  const mod = getNativeModule();
  if (!mod) return false;
  try {
    return Boolean(await mod.clearWebSessionCookies());
  } catch {
    return false;
  }
}

/** Limpeza de boot: não apaga a sessão se o usuário já abriu a importação antes do timer. */
export async function clearStaleImportWebSessionOnBoot(): Promise<boolean> {
  if (isImportWebSessionActive()) return false;
  return clearImportWebSessionCookies();
}

export function resetImportWebSessionForTest(): void {
  activeSessionCount = 0;
}
