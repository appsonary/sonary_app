/**
 * Ponto único de composição/registro do provedor de mídia padrão.
 * Ao extrair o provedor para uma dependência externa no package.json,
 * basta atualizar o import abaixo.
 */

import {
  getMediaProviderHooks,
  hasRegisteredMediaProvider,
  registerMediaProvider,
  setMediaProviderBootstrap,
} from './mediaProvider';
import { createDefaultMediaProvider } from '../media-provider';
import { setHttpNetworkSampleReporter } from '../media-provider/infra/httpClient';
import { reportNetworkSample } from './networkStatus';

setHttpNetworkSampleReporter((sample) => {
  reportNetworkSample(sample);
});

export function ensureDefaultMediaProviderRegistered(): void {
  if (!hasRegisteredMediaProvider()) {
    registerMediaProvider(createDefaultMediaProvider(getMediaProviderHooks()));
  }
}

setMediaProviderBootstrap(ensureDefaultMediaProviderRegistered);
