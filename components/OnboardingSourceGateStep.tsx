/**
 * Etapa inicial do onboarding em builds sem fonte pré-instalada (ou quando a fonte está
 * pausada/com erro no 1º acesso). Explica de forma simples o papel da fonte e desbloqueia
 * as etapas online somente após conectar — ou direciona ao ramo de músicas do celular.
 */

import React, { useState } from 'react';
import {
  ActivityIndicator,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import {
  AlignLeft,
  AlertTriangle,
  CheckCircle2,
  ListMusic,
  Plug,
  Radio,
  Search,
  WifiOff,
} from 'lucide-react-native';
import {
  ExtensionRuntimeStatus,
  setExtensionEnabled,
} from '../services/mediaExtensionManager';
import { theme } from '../theme';

const SOURCE_BENEFITS = [
  { label: 'Busca de músicas e artistas', Icon: Search },
  { label: 'Letras sincronizadas', Icon: AlignLeft },
  { label: 'Importação de playlists', Icon: ListMusic },
  { label: 'Rádio e recomendações', Icon: Radio },
] as const;

export interface OnboardingSourceGateStepProps {
  sourceStatus: ExtensionRuntimeStatus;
  isOffline: boolean;
  onOpenSource: () => void;
  onContinueWithSource: () => void;
  onSkipWithoutSource: () => void;
}

export const OnboardingSourceGateStep: React.FC<OnboardingSourceGateStepProps> = ({
  sourceStatus,
  isOffline,
  onOpenSource,
  onContinueWithSource,
  onSkipWithoutSource,
}) => {
  const [isBusy, setIsBusy] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const isConnected = sourceStatus === 'active';
  const isLoading = sourceStatus === 'loading';
  const isDisabled = sourceStatus === 'disabled';
  const isError = sourceStatus === 'error';

  const handleEnableSource = async () => {
    if (isBusy) return;
    setErrorMessage(null);
    setIsBusy(true);
    try {
      await setExtensionEnabled(true);
    } catch {
      setErrorMessage('Não foi possível reativar a fonte. Tente novamente.');
    } finally {
      setIsBusy(false);
    }
  };

  const title = isConnected
    ? 'Fonte conectada!'
    : isLoading
      ? 'Preparando sua fonte…'
      : isDisabled
        ? 'Sua fonte está pausada'
        : isError
          ? 'Sua fonte precisa de atenção'
          : 'Conecte sua fonte de músicas';

  const body = isConnected
    ? 'Tudo pronto para personalizar o Sonary com a sua cara.'
    : isLoading
      ? 'Isso leva só alguns segundos.'
      : isDisabled
        ? 'Reative a fonte para liberar a busca online, playlists e recomendações.'
        : isError
          ? 'Ela não iniciou como deveria. Veja os detalhes ou continue sem fonte.'
          : 'O Sonary é um player aberto: conecte uma fonte externa para liberar todo o catálogo online.';

  const notice =
    !isConnected && isOffline && !isLoading
      ? 'Você está sem internet. Conecte-se para adicionar uma fonte ou continue offline.'
      : !isConnected
        ? errorMessage
        : null;

  return (
    <View style={styles.container} testID="onboarding-step-source-gate">
      <ScrollView
        style={styles.scroll}
        contentContainerStyle={styles.scrollContent}
        showsVerticalScrollIndicator={false}
        nestedScrollEnabled
      >
        <Text style={styles.eyebrow}>FONTE DE MÚSICAS</Text>
        <View style={styles.emblem}>
          {isConnected ? (
            <CheckCircle2 color={theme.colors.success} size={34} />
          ) : isLoading ? (
            <ActivityIndicator color="#FFFFFF" size="large" />
          ) : (
            <Plug color="#FFFFFF" size={30} strokeWidth={1.8} />
          )}
        </View>
        <Text style={styles.title} accessibilityRole="header" accessibilityLiveRegion="polite">
          {title}
        </Text>
        <Text style={styles.body}>{body}</Text>

        {!isConnected && !isLoading ? (
          <View style={styles.benefitsCard}>
            {SOURCE_BENEFITS.map(({ label, Icon }) => (
              <View key={label} style={styles.benefitRow}>
                <View style={styles.benefitIcon}>
                  <Icon color="#E5E5EA" size={16} strokeWidth={2} />
                </View>
                <Text style={styles.benefitText}>{label}</Text>
              </View>
            ))}
          </View>
        ) : null}

        {notice ? (
          <View style={styles.notice} testID="onboarding-source-gate-notice">
            {isOffline ? (
              <WifiOff color={theme.colors.warning} size={16} />
            ) : (
              <AlertTriangle color={theme.colors.warning} size={16} />
            )}
            <Text style={styles.noticeText}>{notice}</Text>
          </View>
        ) : null}
      </ScrollView>

      <View style={styles.actions}>
        {isConnected ? (
          <TouchableOpacity
            style={styles.primaryBtn}
            onPress={onContinueWithSource}
            activeOpacity={0.85}
            accessibilityRole="button"
            accessibilityLabel="Continuar"
            testID="onboarding-source-gate-continue"
          >
            <Text style={styles.primaryText}>Continuar</Text>
          </TouchableOpacity>
        ) : isDisabled ? (
          <TouchableOpacity
            style={[styles.primaryBtn, isBusy && styles.btnDisabled]}
            onPress={() => void handleEnableSource()}
            disabled={isBusy}
            activeOpacity={0.85}
            accessibilityRole="button"
            accessibilityLabel="Reativar fonte"
            accessibilityState={{ busy: isBusy, disabled: isBusy }}
            testID="onboarding-source-gate-enable"
          >
            {isBusy ? (
              <ActivityIndicator size="small" color="#030303" />
            ) : (
              <Text style={styles.primaryText}>Reativar fonte</Text>
            )}
          </TouchableOpacity>
        ) : !isLoading && (!isOffline || isError) ? (
          <TouchableOpacity
            style={styles.primaryBtn}
            onPress={onOpenSource}
            activeOpacity={0.85}
            accessibilityRole="button"
            accessibilityLabel={isError ? 'Ver fonte' : 'Conectar fonte'}
            testID="onboarding-source-gate-open"
          >
            <Text style={styles.primaryText}>{isError ? 'Ver fonte' : 'Conectar fonte'}</Text>
          </TouchableOpacity>
        ) : null}

        {!isConnected ? (
          <TouchableOpacity
            style={styles.linkBtn}
            onPress={onSkipWithoutSource}
            activeOpacity={0.7}
            accessibilityRole="button"
            accessibilityLabel="Usar sem fonte por enquanto"
            testID="onboarding-skip-source-gate"
          >
            <Text style={styles.linkText}>Usar sem fonte por enquanto</Text>
          </TouchableOpacity>
        ) : null}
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
    paddingHorizontal: 26,
    paddingVertical: 14,
  },
  eyebrow: {
    color: theme.colors.textSecondary,
    fontSize: 11,
    fontWeight: '700',
    letterSpacing: 1.2,
    textAlign: 'center',
    marginBottom: 14,
  },
  emblem: {
    width: 72,
    height: 72,
    borderRadius: 36,
    backgroundColor: 'rgba(255, 255, 255, 0.08)',
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 20,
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
  benefitsCard: {
    width: '100%',
    marginTop: 24,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: 16,
    backgroundColor: 'rgba(255, 255, 255, 0.04)',
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.08)',
    gap: 10,
  },
  benefitRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  benefitIcon: {
    width: 32,
    height: 32,
    borderRadius: 16,
    backgroundColor: 'rgba(255, 255, 255, 0.07)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  benefitText: {
    color: theme.colors.textPrimary,
    fontSize: 14,
    fontWeight: '500',
    flexShrink: 1,
  },
  notice: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    marginTop: 18,
    paddingHorizontal: 14,
    paddingVertical: 12,
    borderRadius: theme.radii.dialog,
    backgroundColor: theme.colors.surface,
    borderWidth: 1,
    borderColor: theme.colors.borderSubtle,
  },
  noticeText: { color: theme.colors.textPrimary, fontSize: 13, lineHeight: 19, flexShrink: 1 },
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
