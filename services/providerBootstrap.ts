/**
 * Ponto único de composição do provedor de mídia no core do Sonary.
 *
 * O core do app NÃO importa nem embute nenhum provedor de terceiros (`media-provider/`).
 * Provedores são instalados explicitamente pelo usuário como extensões isoladas via
 * `services/mediaExtensionManager.ts` + `components/MediaProviderWebViewHost.tsx`.
 */

import { setMediaProviderBootstrap } from './mediaProvider';

// Nenhum provedor embutido é registrado automaticamente no boot do app.
setMediaProviderBootstrap(null);

export function ensureDefaultMediaProviderRegistered(): void {
  // No-op proposital: desacoplamento total do media-provider no core do app.
}
