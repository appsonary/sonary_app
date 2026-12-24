/**
 * Etapa 2 do onboarding: conectar uma fonte (só para quem não tem uma ativa) e importar playlists.
 * Tudo é opcional. Instalar e importar acontecem nos modais já existentes, abertos por cima desta tela.
 */

import React, { useEffect, useState } from 'react';
import {
  ActivityIndicator,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { AlertTriangle, Check, CheckCircle2, ListMusic, Plug, WifiOff } from 'lucide-react-native';
import type { ExternalImportSource } from '../services/api';
import { getAppSetting } from '../services/database';
import {
  ExternalImportJobState,
  formatExternalImportPending,
} from '../services/externalImportQueue';
import {
  DEFAULT_PROVIDER_SEEDED_KEY,
  ensureDefaultExtensionInstalledIfNeeded,
  ExtensionRuntimeStatus,
  getDefaultProviderManifestUrl,
  setExtensionEnabled,
} from '../services/mediaExtensionManager';
import { theme } from '../theme';
import { ImportSourceIcon } from './ImportSourceIcon';

const SLOW_SOURCE_MS = 20_000;
const IMPORT_SOURCES_WAIT_MS = 8_000;

export interface OnboardingSetupProps {
  /** Etapa visível: os tempos de espera só contam a partir daqui. */
  active: boolean;
  sourceStatus: ExtensionRuntimeStatus;
  isOffline: boolean;
  importSources: ExternalImportSource[];
  /** A fonte declara importação, mesmo que a lista de serviços ainda não tenha chegado. */
  supportsImport: boolean;
  importJob: ExternalImportJobState | null;
  onOpenSource: () => void;
  onOpenImport: () => void;
  onNext: (result: { imported: boolean }) => void;
}

interface SetupAction {
  label: string;
  onPress: () => void;
  testID: string;
}

interface SetupView {
  id: string;
  icon: React.ReactNode;
  title: string;
  body: string;
  notice?: string;
  content?: React.ReactNode;
  primary?: SetupAction;
  /** Ações em texto, abaixo da principal. */
  links?: SetupAction[];
}

/** Fica true depois de `ms` com `running` ligado; volta a false quando ele desliga. */
function useElapsed(running: boolean, ms: number): boolean {
  const [elapsed, setElapsed] = useState(false);
  useEffect(() => {
    setElapsed(false);
    if (!running) return;
    const timer = setTimeout(() => setElapsed(true), ms);
    (timer as { unref?: () => void }).unref?.();
    return () => clearTimeout(timer);
  }, [running, ms]);
  return elapsed;
}

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

export const OnboardingSetup: React.FC<OnboardingSetupProps> = ({
  active,
  sourceStatus,
  isOffline,
  importSources,
  supportsImport,
  importJob,
  onOpenSource,
  onOpenImport,
  onNext,
}) => {
  const isConnected = sourceStatus === 'active';
  const [canRetryDefault, setCanRetryDefault] = useState(false);
  const [isBusy, setIsBusy] = useState(false);
  const [sourceError, setSourceError] = useState<string | null>(null);
  // "Concluir" no resumo da importação apaga o job; o resultado continua visível aqui
  const [lastJob, setLastJob] = useState<ExternalImportJobState | null>(importJob);

  useEffect(() => {
    if (importJob) setLastJob(importJob);
  }, [importJob]);

  useEffect(() => {
    if (isConnected) setSourceError(null);
    // Quem removeu a fonte padrão fica com a chave gravada: nunca oferecemos instalá-la de novo
    if (sourceStatus !== 'not_installed' || !getDefaultProviderManifestUrl()) {
      setCanRetryDefault(false);
      return;
    }
    let cancelled = false;
    void getAppSetting(DEFAULT_PROVIDER_SEEDED_KEY)
      .then((seeded) => {
        if (!cancelled) setCanRetryDefault(seeded !== '1');
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [isConnected, sourceStatus]);

  const isSourceSlow = useElapsed(active && sourceStatus === 'loading', SLOW_SOURCE_MS);
  const isWaitingServices = isConnected && supportsImport && importSources.length === 0;
  const servicesTimedOut = useElapsed(active && isWaitingServices, IMPORT_SOURCES_WAIT_MS);

  const job = importJob ?? (lastJob?.status === 'completed' ? lastJob : null);
  const isImporting = job?.status === 'running' || job?.status === 'paused_offline';
  const advance = () => onNext({ imported: isImporting || (job?.playlistsImported ?? 0) > 0 });

  const runSourceAction = async (action: () => Promise<unknown>, failure: string) => {
    if (isBusy) return;
    setSourceError(null);
    setIsBusy(true);
    try {
      if ((await action()) === false) setSourceError(failure);
    } catch {
      setSourceError(failure);
    } finally {
      setIsBusy(false);
    }
  };

  const notNow: SetupAction = { label: 'Agora não', onPress: advance, testID: 'onboarding-not-now' };
  const proceed: SetupAction = {
    label: 'Continuar',
    onPress: advance,
    testID: 'onboarding-setup-continue',
  };

  const buildSourceView = (): SetupView => {
    const icon = <Plug color="#FFFFFF" size={30} strokeWidth={1.8} />;

    if (sourceStatus === 'loading') {
      return {
        id: 'source-loading',
        icon: <ActivityIndicator color="#FFFFFF" size="large" />,
        title: 'Preparando sua fonte…',
        body: isSourceSlow
          ? 'Está demorando mais que o normal. Você já pode usar o app enquanto terminamos.'
          : 'É ela que traz as músicas online. Leva só alguns segundos.',
        primary: isSourceSlow ? proceed : undefined,
        links: isSourceSlow ? [] : [notNow],
      };
    }
    if (sourceStatus === 'disabled') {
      return {
        id: 'source-disabled',
        icon,
        title: 'Sua fonte está pausada',
        body: 'Reative para buscar músicas online e importar playlists.',
        primary: {
          label: 'Reativar fonte',
          testID: 'onboarding-enable-source',
          onPress: () =>
            void runSourceAction(
              () => setExtensionEnabled(true),
              'Não foi possível reativar a fonte. Tente de novo.'
            ),
        },
        links: [notNow],
      };
    }
    if (sourceStatus === 'error') {
      return {
        id: 'source-error',
        icon,
        title: 'Sua fonte precisa de atenção',
        body: 'Ela não iniciou como deveria. Veja o que aconteceu ou deixe para depois.',
        primary: { label: 'Ver fonte', testID: 'onboarding-open-source', onPress: onOpenSource },
        links: [notNow],
      };
    }
    if (canRetryDefault) {
      return {
        id: 'source-retry',
        icon,
        title: 'Falta conectar sua fonte',
        body: isOffline
          ? 'Assim que a internet voltar, preparamos tudo para você.'
          : 'A fonte de músicas ainda não foi instalada. Vamos tentar de novo?',
        notice: isOffline ? 'Você está sem internet.' : undefined,
        primary: isOffline
          ? undefined
          : {
              label: 'Tentar de novo',
              testID: 'onboarding-retry-source',
              onPress: () =>
                void runSourceAction(
                  () => ensureDefaultExtensionInstalledIfNeeded(),
                  'Ainda não foi possível conectar. Você pode tentar mais tarde.'
                ),
            },
        links: isOffline
          ? [notNow]
          : [
              {
                label: 'Usar outra fonte',
                testID: 'onboarding-open-source',
                onPress: onOpenSource,
              },
              notNow,
            ],
      };
    }
    return {
      id: 'source-connect',
      icon,
      title: 'Conecte uma fonte de músicas',
      body: 'É dela que vêm a busca e as músicas online. Sem uma fonte, você ainda ouve os arquivos do celular.',
      notice: isOffline
        ? 'Você está sem internet. Conecte-se para continuar ou deixe para depois.'
        : undefined,
      primary: isOffline
        ? undefined
        : { label: 'Conectar fonte', testID: 'onboarding-open-source', onPress: onOpenSource },
      links: [notNow],
    };
  };

  const buildImportView = (): SetupView => {
    const icon = <ListMusic color="#FFFFFF" size={30} strokeWidth={1.8} />;
    const openImport = (label: string): SetupAction => ({
      label,
      testID: 'onboarding-open-import',
      onPress: onOpenImport,
    });

    if (job && isImporting) {
      const total = job.playlists.reduce((sum, pl) => sum + pl.tracks.length, 0);
      const done = job.playlists.reduce((sum, pl) => sum + pl.resolvedIndices.length, 0);
      const percent = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;
      const isPaused = job.status === 'paused_offline';
      return {
        id: 'import-running',
        icon,
        title: isPaused ? 'Importação pausada' : 'Importando suas playlists',
        body: isPaused
          ? 'Ela continua sozinha quando a internet voltar.'
          : 'Pode usar o app: a importação continua em segundo plano.',
        content: (
          <View style={styles.progressBlock}>
            <View style={styles.progressTrack}>
              <View style={[styles.progressFill, { width: `${percent}%` }]} />
            </View>
            <Text style={styles.progressText} testID="onboarding-import-progress">
              {`${done} de ${plural(total, 'música', 'músicas')}`}
            </Text>
          </View>
        ),
        primary: proceed,
        links: [openImport('Ver andamento')],
      };
    }
    if (job?.status === 'completed') {
      // Depois de "Concluir" a lista de pendências não existe mais; não há o que abrir
      const pending = importJob ? formatExternalImportPending(job) : '';
      return {
        id: 'import-done',
        icon: <CheckCircle2 color={theme.colors.success} size={32} />,
        title: job.playlistsImported > 0 ? 'Suas playlists chegaram' : 'Importação concluída',
        body: `${plural(job.playlistsImported, 'playlist', 'playlists')} • ${plural(
          job.tracksImported,
          'música',
          'músicas'
        )}`,
        notice: pending || undefined,
        primary: proceed,
        links: pending ? [openImport('Ver músicas')] : [],
      };
    }
    if (importSources.length > 0) {
      return {
        id: 'import-invite',
        icon,
        title: 'Traga suas playlists',
        body: 'Entre na sua conta de outro serviço e escolha o que quer trazer para o Sonary.',
        notice: isOffline ? 'Você está sem internet. Importe depois, pela Biblioteca.' : undefined,
        content: (
          <View style={styles.services}>
            {importSources.slice(0, 6).map((source) => (
              <View key={source.id} style={styles.serviceChip}>
                <ImportSourceIcon iconBase64={source.iconBase64} size={18} />
                <Text style={styles.serviceName} numberOfLines={1}>
                  {source.name}
                </Text>
              </View>
            ))}
          </View>
        ),
        primary: isOffline ? proceed : openImport('Importar playlists'),
        links: isOffline ? [] : [notNow],
      };
    }
    if (isWaitingServices && !servicesTimedOut && !isOffline) {
      return {
        id: 'import-loading',
        icon: <ActivityIndicator color="#FFFFFF" size="large" />,
        title: 'Só mais um instante…',
        body: 'Verificando de onde você pode trazer suas playlists.',
        links: [notNow],
      };
    }
    return {
      id: 'ready',
      icon: <CheckCircle2 color={theme.colors.success} size={32} />,
      title: 'Fonte pronta',
      body: 'Tudo conectado. Vamos escolher sua primeira música.',
      primary: proceed,
    };
  };

  // Importação em andamento ou concluída continua visível mesmo se a fonte cair no meio
  const isImportStep = isConnected || isImporting || job?.status === 'completed';
  const view = isImportStep ? buildImportView() : buildSourceView();
  // A espera longa tem tela própria; a ação que a iniciou não pode travar o botão dela
  const isActionBusy = isBusy && !isImportStep && sourceStatus !== 'loading';
  const notice = (!isImportStep && !isOffline && sourceError) || view.notice;

  return (
    <View style={styles.container} testID={`onboarding-setup-${view.id}`}>
      <ScrollView
        style={styles.scroll}
        contentContainerStyle={styles.scrollContent}
        showsVerticalScrollIndicator={false}
        nestedScrollEnabled
      >
        <View style={styles.emblem}>{view.icon}</View>
        <Text style={styles.title} accessibilityRole="header" accessibilityLiveRegion="polite">
          {view.title}
        </Text>
        <Text style={styles.body}>{view.body}</Text>
        {view.content}
        {notice ? (
          <View style={styles.notice} testID="onboarding-notice" accessibilityLiveRegion="polite">
            {isOffline ? (
              <WifiOff color={theme.colors.warning} size={16} />
            ) : (
              <AlertTriangle color={theme.colors.warning} size={16} />
            )}
            <Text style={styles.noticeText}>{notice}</Text>
          </View>
        ) : null}
        {isConnected ? (
          <View style={styles.connectedRow} testID="onboarding-source-connected">
            <Check color={theme.colors.success} size={15} strokeWidth={2.4} />
            <Text style={styles.connectedText}>Fonte conectada</Text>
          </View>
        ) : null}
      </ScrollView>

      <View style={styles.actions}>
        {view.primary ? (
          <TouchableOpacity
            style={[styles.primaryBtn, isActionBusy && styles.btnDisabled]}
            onPress={view.primary.onPress}
            disabled={isActionBusy}
            activeOpacity={0.85}
            accessibilityRole="button"
            accessibilityLabel={view.primary.label}
            accessibilityState={{ busy: isActionBusy, disabled: isActionBusy }}
            testID={view.primary.testID}
          >
            {isActionBusy ? (
              <ActivityIndicator size="small" color="#030303" />
            ) : (
              <Text style={styles.primaryText}>{view.primary.label}</Text>
            )}
          </TouchableOpacity>
        ) : null}
        {(view.links ?? []).map((action) => (
          <TouchableOpacity
            key={action.testID}
            style={styles.linkBtn}
            onPress={action.onPress}
            activeOpacity={0.7}
            accessibilityRole="button"
            accessibilityLabel={action.label}
            testID={action.testID}
          >
            <Text style={styles.linkText}>{action.label}</Text>
          </TouchableOpacity>
        ))}
      </View>
    </View>
  );
};

const styles = StyleSheet.create({
  container: { flex: 1, width: '100%', maxWidth: 460, alignSelf: 'center' },
  scroll: { flex: 1 },
  scrollContent: {
    flexGrow: 1,
    justifyContent: 'center',
    alignItems: 'center',
    paddingHorizontal: 28,
    paddingVertical: 16,
  },
  emblem: {
    width: 72,
    height: 72,
    borderRadius: 36,
    backgroundColor: 'rgba(255, 255, 255, 0.08)',
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 24,
  },
  title: {
    color: theme.colors.textPrimary,
    fontSize: 26,
    lineHeight: 32,
    fontWeight: '700',
    letterSpacing: -0.4,
    textAlign: 'center',
  },
  body: {
    color: theme.colors.textSecondary,
    fontSize: 15,
    lineHeight: 22,
    textAlign: 'center',
    marginTop: 10,
  },
  services: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'center',
    gap: 8,
    marginTop: 22,
  },
  serviceChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 14,
    paddingVertical: 9,
    borderRadius: theme.radii.circular,
    backgroundColor: theme.colors.chipInactive,
    maxWidth: 220,
  },
  serviceName: { color: theme.colors.textPrimary, fontSize: 13, fontWeight: '600', flexShrink: 1 },
  progressBlock: { width: '100%', marginTop: 26, gap: 10 },
  progressTrack: {
    height: 4,
    borderRadius: 2,
    overflow: 'hidden',
    backgroundColor: 'rgba(255, 255, 255, 0.15)',
  },
  progressFill: { height: 4, backgroundColor: '#FFFFFF' },
  progressText: { color: theme.colors.textSecondary, fontSize: 13, textAlign: 'center' },
  notice: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    marginTop: 22,
    paddingHorizontal: 14,
    paddingVertical: 12,
    borderRadius: theme.radii.dialog,
    backgroundColor: theme.colors.surface,
    borderWidth: 1,
    borderColor: theme.colors.borderSubtle,
  },
  noticeText: { color: theme.colors.textPrimary, fontSize: 13, lineHeight: 19, flexShrink: 1 },
  connectedRow: { flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 24 },
  connectedText: { color: theme.colors.textSecondary, fontSize: 13 },
  actions: { paddingHorizontal: 24, paddingBottom: 16, gap: 4 },
  primaryBtn: {
    minHeight: 52,
    borderRadius: 26,
    backgroundColor: '#FFFFFF',
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 20,
  },
  btnDisabled: { opacity: 0.7 },
  primaryText: { color: '#030303', fontSize: 16, fontWeight: '700' },
  linkBtn: { minHeight: 48, alignItems: 'center', justifyContent: 'center' },
  linkText: { color: theme.colors.textSecondary, fontSize: 15, fontWeight: '600' },
});
