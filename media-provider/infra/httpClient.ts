/**
 * Camada HTTP com timeout estrito via AbortController e isolamento de cookies.
 */

export const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;

export interface HttpNetworkSample {
  durationMs: number;
  timedOut: boolean;
  networkError: boolean;
}

type HttpNetworkSampleReporter = (sample: HttpNetworkSample) => void;

let globalNetworkSampleReporter: HttpNetworkSampleReporter | null = null;

export function setHttpNetworkSampleReporter(
  reporter: HttpNetworkSampleReporter | null
): void {
  globalNetworkSampleReporter = reporter;
}

export interface HttpClient {
  fetch(url: string, init?: RequestInit, timeoutMs?: number): Promise<Response>;
}

export function createHttpClient(
  defaultTimeoutMs: number = DEFAULT_REQUEST_TIMEOUT_MS
): HttpClient {
  return {
    async fetch(
      url: string,
      init?: RequestInit,
      timeoutMs: number = defaultTimeoutMs
    ): Promise<Response> {
      const controller = new AbortController();
      let timedOut = false;
      const timeoutId = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, timeoutMs);
      (timeoutId as { unref?: () => void }).unref?.();
      const startedAt = Date.now();

      try {
        const headers = {
          Accept: 'application/json',
          'User-Agent': 'SonaryMobile/1.0',
          ...(init?.headers || {}),
        };
        const response = await fetch(url, {
          ...init,
          // Evita que o CookieJar nativo anexe cookies de sessão WEB a chamadas anônimas (causa HTTP 403 no ExoPlayer)
          credentials: init?.credentials ?? 'omit',
          signal: controller.signal,
          headers,
        });
        globalNetworkSampleReporter?.({
          durationMs: Date.now() - startedAt,
          timedOut: false,
          networkError: false,
        });
        return response;
      } catch (err) {
        const isAbort =
          timedOut ||
          (err instanceof Error && err.name === 'AbortError');
        globalNetworkSampleReporter?.({
          durationMs: Date.now() - startedAt,
          timedOut: isAbort,
          networkError: !isAbort,
        });
        throw err;
      } finally {
        clearTimeout(timeoutId);
      }
    },
  };
}
