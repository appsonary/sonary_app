import React, { useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { Check, Copy, ExternalLink, Globe } from 'lucide-react-native';
import { theme } from '../theme';
import { useAuthState } from '../services/auth';
import { copyTextToClipboard } from '../services/clipboard';
import { useIsOffline } from '../services/networkStatus';
import {
  checkSupporterPlan,
  openSupportPage,
  SUPPORTER_PRICE_LABEL,
  useSupporterCheck,
} from '../services/supporterFlow';

export const SONARY_OFFICIAL_SITE_URL = 'https://appsonary.com/';

const SUPPORT_TERMS = [
  'Cartão de crédito, em página segura do Asaas',
  'Sem fidelidade: cancele quando quiser',
  'Sua conta ganha o selo Pro',
] as const;

export interface SupportSectionProps {
  onShowToast?: (message: string) => void;
}

export const SupportSection: React.FC<SupportSectionProps> = ({ onShowToast }) => {
  const { status, user: authUser } = useAuthState();
  const user = status === 'authenticated' ? authUser : null;
  const isPro = user?.plan === 'pro';
  const isOffline = useIsOffline();
  const check = useSupporterCheck();
  const checkPhase = user && check.userId === user.id ? check.phase : 'idle';

  const [isOpening, setIsOpening] = useState(false);
  const [siteLinkCopied, setSiteLinkCopied] = useState(false);
  const siteCopyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (siteCopyTimerRef.current) {
        clearTimeout(siteCopyTimerRef.current);
      }
    };
  }, []);

  const handleOpenSupportPage = async () => {
    if (isOpening) return;
    setIsOpening(true);
    const opened = await openSupportPage();
    setIsOpening(false);
    if (!opened) {
      onShowToast?.('Não foi possível abrir o navegador. Acesse appsonary.com/apoiar.');
    }
  };

  const handleCopySiteUrl = async () => {
    await copyTextToClipboard(SONARY_OFFICIAL_SITE_URL);
    setSiteLinkCopied(true);
    if (siteCopyTimerRef.current) {
      clearTimeout(siteCopyTimerRef.current);
    }
    const timer = setTimeout(() => {
      setSiteLinkCopied(false);
      siteCopyTimerRef.current = null;
    }, 2000);
    if (timer && typeof (timer as any).unref === 'function') {
      (timer as any).unref();
    }
    siteCopyTimerRef.current = timer;
    onShowToast?.('Link do site copiado!');
  };

  const isCtaDisabled = isOffline || isOpening;

  return (
    <View style={styles.container}>
      <ScrollView
        style={styles.scrollView}
        contentContainerStyle={styles.scrollContent}
        showsVerticalScrollIndicator={false}
      >
        {/* Cabeçalho */}
        <View style={styles.header}>
          <Text style={styles.eyebrow}>PROJETO INDEPENDENTE</Text>
          <Text style={styles.title}>Apoie o Sonary</Text>
          <Text style={styles.subtitle}>
            100% gratuito e sem anúncios. Seu apoio ajuda a manter os servidores e o
            desenvolvimento.
          </Text>
        </View>

        {/* Resultado da conferência após voltar do site */}
        {!isPro && (checkPhase === 'checking' || checkPhase === 'unconfirmed') && (
          <View style={styles.card} testID="support-check-card" accessibilityLiveRegion="polite">
            {checkPhase === 'checking' ? (
              <View style={styles.checkRow}>
                <ActivityIndicator size="small" color={theme.colors.textPrimary} />
                <Text style={styles.rowText}>Verificando seu apoio…</Text>
              </View>
            ) : (
              <>
                <Text style={styles.cardTitle}>Ainda não identificamos a confirmação</Text>
                <Text style={styles.hint}>
                  Se você já pagou, não pague de novo: a confirmação pode levar alguns minutos.
                  Confira também se entrou no site com esta mesma conta.
                </Text>
                <TouchableOpacity
                  style={[styles.secondaryButton, isOffline && styles.buttonDisabled]}
                  onPress={() => void checkSupporterPlan()}
                  disabled={isOffline}
                  activeOpacity={0.8}
                  accessibilityRole="button"
                  accessibilityState={{ disabled: isOffline }}
                >
                  <Text style={styles.buttonText}>Verificar novamente</Text>
                </TouchableOpacity>
              </>
            )}
          </View>
        )}

        {isPro ? (
          <View style={styles.card} testID="support-pro-card">
            <Text style={styles.cardTitle}>
              {checkPhase === 'confirmed' ? 'Apoio confirmado!' : 'Sua conta é Pro'}
            </Text>
            <Text style={styles.hint}>
              Obrigado por fazer parte do Sonary. No site você acompanha seu apoio, regulariza
              uma fatura ou cancela a renovação.
            </Text>
            <TouchableOpacity
              style={[styles.secondaryButton, isCtaDisabled && styles.buttonDisabled]}
              onPress={handleOpenSupportPage}
              disabled={isCtaDisabled}
              activeOpacity={0.8}
              accessibilityRole="button"
              accessibilityState={{ disabled: isCtaDisabled }}
              accessibilityHint="Abre o site do Sonary"
            >
              <Text style={styles.buttonText}>Gerenciar apoio</Text>
              <ExternalLink color="#FFFFFF" size={16} strokeWidth={2.2} />
            </TouchableOpacity>
            {isOffline && (
              <Text style={styles.hint}>Conecte-se à internet para abrir o site.</Text>
            )}
          </View>
        ) : (
          <View style={styles.card} testID="support-plan-card">
            <View>
              <Text style={styles.cardTitle}>Apoio mensal</Text>
              <View style={styles.priceRow}>
                <Text style={styles.price}>{SUPPORTER_PRICE_LABEL}</Text>
                <Text style={styles.pricePeriod}>/mês</Text>
              </View>
            </View>
            <View style={styles.terms}>
              {SUPPORT_TERMS.map((term) => (
                <View key={term} style={styles.termRow}>
                  <Check color={theme.colors.success} size={18} strokeWidth={2.4} />
                  <Text style={styles.rowText}>{term}</Text>
                </View>
              ))}
            </View>
            {user?.email ? (
              <Text style={styles.hint} testID="support-account-hint">
                No site, entre com a mesma conta do app:{' '}
                <Text style={styles.accountEmail}>{user.email}</Text>
              </Text>
            ) : null}
            <TouchableOpacity
              style={[styles.ctaButton, isCtaDisabled && styles.buttonDisabled]}
              onPress={handleOpenSupportPage}
              disabled={isCtaDisabled}
              activeOpacity={0.85}
              accessibilityRole="button"
              accessibilityState={{ disabled: isCtaDisabled }}
              accessibilityHint="Abre o site do Sonary para concluir o apoio"
            >
              <Text style={styles.buttonText}>{`Apoiar com ${SUPPORTER_PRICE_LABEL}/mês`}</Text>
              <ExternalLink color="#FFFFFF" size={17} strokeWidth={2.2} />
            </TouchableOpacity>
            {isOffline && (
              <Text style={styles.hint}>Conecte-se à internet para apoiar.</Text>
            )}
          </View>
        )}

        {/* Divulgação: ação secundária */}
        <View style={styles.communityCard} testID="support-community-card">
          <Text style={styles.communityTitle}>Espalhe o Sonary por aí</Text>
          <Text style={styles.hint}>
            Indicar para amigos e familiares também ajuda a manter o projeto vivo.
          </Text>
          <View style={styles.siteLinkBox} testID="support-site-link-box">
            <View style={styles.siteLinkLeft}>
              <Globe color={theme.colors.textSecondary} size={16} strokeWidth={2} />
              <Text style={styles.siteLinkText} numberOfLines={1} selectable={true}>
                {SONARY_OFFICIAL_SITE_URL}
              </Text>
            </View>
            <TouchableOpacity
              style={[styles.siteCopyButton, siteLinkCopied && styles.siteCopyButtonCopied]}
              onPress={handleCopySiteUrl}
              activeOpacity={0.85}
              hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}
              accessibilityRole="button"
              accessibilityLabel={
                siteLinkCopied
                  ? 'Link do site oficial copiado'
                  : 'Copiar link do site oficial do Sonary'
              }
            >
              {siteLinkCopied ? (
                <Check color="#FFFFFF" size={15} strokeWidth={2.5} />
              ) : (
                <Copy color="#FFFFFF" size={15} strokeWidth={2.2} />
              )}
              <Text style={styles.siteCopyButtonText}>
                {siteLinkCopied ? 'Copiado' : 'Copiar'}
              </Text>
            </TouchableOpacity>
          </View>
        </View>

        {/* Rodapé de Transparência */}
        <Text style={styles.transparencyFooter}>
          Apoio opcional • Sem anúncios • Acesso livre para todos
        </Text>
      </ScrollView>
    </View>
  );
};

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: 'transparent',
  },
  scrollView: {
    flex: 1,
    zIndex: 1,
  },
  scrollContent: {
    paddingHorizontal: theme.spacing.lg,
    paddingTop: theme.spacing.sm,
    paddingBottom: 164,
    gap: theme.spacing.lg,
  },
  header: {
    gap: 6,
  },
  eyebrow: {
    fontSize: theme.typography.fontSize.badge,
    fontWeight: theme.typography.fontWeight.bold,
    color: theme.colors.textSecondary,
    letterSpacing: 1.2,
  },
  title: {
    fontSize: theme.typography.fontSize.display,
    lineHeight: theme.typography.lineHeight.display,
    fontWeight: theme.typography.fontWeight.extraBold,
    color: theme.colors.textPrimary,
    letterSpacing: -0.4,
  },
  subtitle: {
    fontSize: theme.typography.fontSize.trackTitle,
    lineHeight: theme.typography.lineHeight.trackTitle,
    color: theme.colors.textSecondary,
  },
  card: {
    backgroundColor: '#161616',
    borderWidth: 1,
    borderColor: theme.colors.border,
    borderRadius: 16,
    padding: 18,
    gap: 16,
  },
  cardTitle: {
    fontSize: 18,
    fontWeight: theme.typography.fontWeight.bold,
    color: theme.colors.textPrimary,
    letterSpacing: -0.2,
  },
  priceRow: {
    flexDirection: 'row',
    alignItems: 'baseline',
    gap: 4,
  },
  price: {
    fontSize: 32,
    fontWeight: theme.typography.fontWeight.extraBold,
    color: theme.colors.textPrimary,
    letterSpacing: -0.6,
  },
  pricePeriod: {
    fontSize: theme.typography.fontSize.trackTitle,
    color: theme.colors.textSecondary,
  },
  terms: {
    gap: 10,
  },
  termRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
  },
  checkRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  rowText: {
    flex: 1,
    fontSize: theme.typography.fontSize.trackTitle,
    lineHeight: theme.typography.lineHeight.trackTitle,
    color: '#E4E4E7',
  },
  hint: {
    fontSize: 13,
    lineHeight: 19,
    color: theme.colors.textSecondary,
  },
  accountEmail: {
    color: theme.colors.textPrimary,
    fontWeight: theme.typography.fontWeight.semiBold,
  },
  ctaButton: {
    minHeight: 48,
    paddingHorizontal: 16,
    borderRadius: theme.radii.circular,
    backgroundColor: theme.colors.brandPrimary,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
  },
  secondaryButton: {
    minHeight: 48,
    paddingHorizontal: 16,
    borderRadius: theme.radii.circular,
    backgroundColor: theme.colors.border,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
  },
  buttonDisabled: {
    opacity: 0.45,
  },
  buttonText: {
    fontSize: 15,
    fontWeight: theme.typography.fontWeight.bold,
    color: theme.colors.textPrimary,
  },
  communityCard: {
    borderWidth: 1,
    borderColor: theme.colors.border,
    borderRadius: 16,
    padding: 18,
    gap: 8,
  },
  communityTitle: {
    fontSize: theme.typography.fontSize.cardTitle,
    fontWeight: theme.typography.fontWeight.bold,
    color: theme.colors.textPrimary,
  },
  siteLinkBox: {
    width: '100%',
    marginTop: 6,
    backgroundColor: '#0B0B0B',
    borderWidth: 1,
    borderColor: theme.colors.border,
    borderRadius: 12,
    paddingLeft: 14,
    paddingRight: 6,
    paddingVertical: 6,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
  },
  siteLinkLeft: {
    flex: 1,
    minWidth: 0,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  siteLinkText: {
    flex: 1,
    fontSize: 13.5,
    fontWeight: theme.typography.fontWeight.semiBold,
    color: theme.colors.textPrimary,
  },
  siteCopyButton: {
    minHeight: 36,
    paddingHorizontal: 14,
    borderRadius: 9,
    backgroundColor: theme.colors.border,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
  },
  siteCopyButtonCopied: {
    backgroundColor: theme.colors.success,
  },
  siteCopyButtonText: {
    fontSize: 13,
    fontWeight: theme.typography.fontWeight.bold,
    color: theme.colors.textPrimary,
  },
  transparencyFooter: {
    fontSize: theme.typography.fontSize.caption,
    lineHeight: 18,
    color: theme.colors.textMuted,
    textAlign: 'center',
    paddingHorizontal: 8,
  },
});

export default SupportSection;
