/**
 * Fluxo de apoio mensal: abre `appsonary.com/apoiar` em Custom Tab e, quando o usuário volta
 * ao app, confere no `/api/v1/me` se a conta já virou `pro`.
 *
 * O pagamento acontece inteiro no site/Asaas: nenhum dado de cartão ou CPF passa pelo app.
 */

import { useEffect, useState } from 'react';
import { AppState, Linking } from 'react-native';
import { getAuthState, syncAuthenticatedProfile } from './auth';
import { getAuthApiBaseUrl, isAuthEnabled, PROD_API_BASE_URL } from './authApi';

export const SUPPORTER_PRICE_LABEL = 'R$ 9,90';

// O backend só reconsulta o Asaas a cada 15s por assinatura; intervalos menores seriam desperdício.
export const SUPPORTER_RECHECK_DELAY_MS = 16_000;
export const SUPPORTER_CHECK_ATTEMPTS = 3;

export type SupporterCheckPhase = 'idle' | 'checking' | 'unconfirmed' | 'confirmed';

export interface SupporterCheckState {
  phase: SupporterCheckPhase;
  /** Conta verificada: o resultado não vale para outra conta que entre depois. */
  userId: string | null;
}

const IDLE_STATE: SupporterCheckState = { phase: 'idle', userId: null };

let state: SupporterCheckState = IDLE_STATE;
let runSeq = 0;
let recheckDelayMs = SUPPORTER_RECHECK_DELAY_MS;
let returnSub: { remove?: () => void } | null = null;
const listeners = new Set<(next: SupporterCheckState) => void>();

function setState(next: SupporterCheckState): void {
  state = next;
  for (const listener of Array.from(listeners)) {
    listener(next);
  }
}

export function useSupporterCheck(): SupporterCheckState {
  const [current, setCurrent] = useState(state);
  useEffect(() => {
    setCurrent(state);
    listeners.add(setCurrent);
    return () => {
      listeners.delete(setCurrent);
    };
  }, []);
  return current;
}

/** Mesmo servidor em que o app está logado, para o plano ser liberado na conta certa. */
export function getSupportPageUrl(): string {
  return `${isAuthEnabled() ? getAuthApiBaseUrl() : PROD_API_BASE_URL}/apoiar`;
}

function stopWaitingForReturn(): void {
  returnSub?.remove?.();
  returnSub = null;
}

function getSignedInUser() {
  const auth = getAuthState();
  return auth.status === 'authenticated' ? auth.user : null;
}

/** Confere o plano algumas vezes, respeitando o intervalo mínimo de consulta do backend. */
export async function checkSupporterPlan(): Promise<void> {
  const userId = getSignedInUser()?.id;
  if (!userId) return;

  const run = ++runSeq;
  setState({ phase: 'checking', userId });

  for (let attempt = 0; attempt < SUPPORTER_CHECK_ATTEMPTS; attempt += 1) {
    if (attempt > 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, recheckDelayMs));
      if (run !== runSeq) return;
    }
    await syncAuthenticatedProfile();
    if (run !== runSeq) return;

    const user = getSignedInUser();
    if (user?.id !== userId) {
      setState(IDLE_STATE);
      return;
    }
    if (user.plan === 'pro') {
      setState({ phase: 'confirmed', userId });
      return;
    }
  }
  setState({ phase: 'unconfirmed', userId });
}

async function openInCustomTab(url: string): Promise<boolean> {
  try {
    // Carregado sob demanda: um APK sem o módulo nativo cai no navegador em vez de quebrar no boot
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const WebBrowser = require('expo-web-browser') as typeof import('expo-web-browser');
    const result = await WebBrowser.openBrowserAsync(url, {
      toolbarColor: '#030303',
      showTitle: true,
      // Sem isto o Android descarta a aba quando o usuário vai ao app do banco aprovar o cartão
      showInRecents: true,
    });
    // A lib não lança quando falha ao abrir: devolve `locked`
    return String(result.type) !== 'locked';
  } catch {
    return false;
  }
}

/**
 * Abre a página de apoio. Para quem ainda não é `pro`, agenda a conferência do plano na volta.
 * Retorna `false` se nenhum navegador pôde ser aberto.
 */
export async function openSupportPage(): Promise<boolean> {
  stopWaitingForReturn();
  runSeq += 1;
  setState(IDLE_STATE);

  const user = getSignedInUser();
  if (user && user.plan !== 'pro') {
    returnSub = AppState.addEventListener('change', (nextState) => {
      if (nextState !== 'active') return;
      stopWaitingForReturn();
      void checkSupporterPlan();
    });
  }

  const url = getSupportPageUrl();
  if (await openInCustomTab(url)) return true;
  try {
    await Linking.openURL(url);
    return true;
  } catch {
    stopWaitingForReturn();
    return false;
  }
}

export function resetSupporterFlowForTest(options?: { recheckDelayMs?: number }): void {
  stopWaitingForReturn();
  runSeq += 1;
  recheckDelayMs = options?.recheckDelayMs ?? SUPPORTER_RECHECK_DELAY_MS;
  setState(IDLE_STATE);
}
