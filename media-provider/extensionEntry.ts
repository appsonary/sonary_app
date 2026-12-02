/**
 * Ponto de entrada empacotado para execução do media-provider dentro da sandbox WebView do Sonary.
 * Registra a instância do MediaProvider no host global da sandbox (__SONARY_REGISTER_PROVIDER__).
 */

import { createDefaultMediaProvider } from './index';

declare const globalThis: {
  __SONARY_REGISTER_PROVIDER__?: (provider: ReturnType<typeof createDefaultMediaProvider>) => void;
};

const provider = createDefaultMediaProvider();

if (typeof globalThis.__SONARY_REGISTER_PROVIDER__ === 'function') {
  globalThis.__SONARY_REGISTER_PROVIDER__(provider);
}

export default provider;
