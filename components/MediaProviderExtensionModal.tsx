/**
 * Bottom sheet de instalação, revisão de segurança e gerenciamento
 * da extensão de provedor de mídia isolada em WebView.
 */

import React, { useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Animated,
  Linking,
  Modal,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import {
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  ExternalLink,
  Globe,
  Power,
  Puzzle,
  RefreshCw,
  ShieldCheck,
  Trash2,
  X,
} from 'lucide-react-native';
import {
  checkForExtensionUpdate,
  DEV_PROVISIONAL_MANIFEST_URL,
  ExtensionManagerSnapshot,
  getExtensionManagerSnapshot,
  inspectExtensionFromUrl,
  installReviewedExtension,
  PendingExtensionReview,
  setExtensionEnabled,
  subscribeExtensionManager,
  uninstallExtension,
} from '../services/mediaExtensionManager';
import { useBackModalLock } from '../services/backNavigation';
import { useDevMode } from '../services/devMode';
import { MaterialTextInput } from './MaterialTextInput';
import { useBottomSheetController } from './sheetMotion';
import { theme } from '../theme';

export interface MediaProviderExtensionModalProps {
  visible: boolean;
  onClose: () => void;
  onShowToast?: (message: string, variant?: 'success' | 'info' | 'warning' | 'error') => void;
  showDevShortcut?: boolean;
}

export const MediaProviderExtensionModal: React.FC<MediaProviderExtensionModalProps> = ({
  visible,
  onClose,
  onShowToast,
  showDevShortcut,
}) => {
  useBackModalLock(visible);
  const runtimeDevMode = useDevMode();
  const canShowDevShortcut =
    typeof showDevShortcut === 'boolean'
      ? showDevShortcut
      : Boolean((typeof __DEV__ !== 'undefined' && __DEV__) || runtimeDevMode);

  const {
    translateY,
    backdropOpacity,
    onModalShow,
    dismissSheet,
    panResponder,
  } = useBottomSheetController({
    visible,
    onClose,
    initialOffset: 440,
    dismissOffset: 500,
  });

  const [snapshot, setSnapshot] = useState<ExtensionManagerSnapshot>(() =>
    getExtensionManagerSnapshot()
  );
  const [urlInput, setUrlInput] = useState('');
  const [pendingReview, setPendingReview] = useState<PendingExtensionReview | null>(null);
  const [isInspecting, setIsInspecting] = useState(false);
  const [isInstalling, setIsInstalling] = useState(false);
  const [isCheckingUpdate, setIsCheckingUpdate] = useState(false);
  const [isMutating, setIsMutating] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [showReplaceInput, setShowReplaceInput] = useState(false);

  useEffect(() => {
    const unsub = subscribeExtensionManager(setSnapshot);
    setSnapshot(getExtensionManagerSnapshot());
    return unsub;
  }, []);

  useEffect(() => {
    if (!visible) {
      setPendingReview(null);
      setErrorMessage(null);
      setStatusMessage(null);
      setShowReplaceInput(false);
    }
  }, [visible]);

  const handleInspect = async (overrideUrl?: string) => {
    const target = (overrideUrl ?? urlInput).trim();
    if (!target) {
      setErrorMessage('Informe a URL do repositório ou manifest.json no GitHub.');
      return;
    }
    setErrorMessage(null);
    setStatusMessage(null);
    setIsInspecting(true);
    try {
      const review = await inspectExtensionFromUrl(target);
      setPendingReview(review);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Não foi possível ler o manifesto.');
    } finally {
      setIsInspecting(false);
    }
  };

  const handleConfirmInstall = async () => {
    if (!pendingReview) return;
    setErrorMessage(null);
    setIsInstalling(true);
    try {
      const installed = await installReviewedExtension(pendingReview);
      setPendingReview(null);
      setShowReplaceInput(false);
      setUrlInput('');
      setStatusMessage(`Extensão "${installed.manifest.name}" instalada com SHA-256 verificado.`);
      onShowToast?.('Provedor de mídia instalado e isolado', 'success');
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Falha ao instalar extensão.');
    } finally {
      setIsInstalling(false);
    }
  };

  const handleToggleEnabled = async () => {
    if (!snapshot.installed) return;
    setErrorMessage(null);
    setStatusMessage(null);
    setIsMutating(true);
    try {
      const nextEnabled = !snapshot.installed.enabled;
      await setExtensionEnabled(nextEnabled);
      onShowToast?.(
        nextEnabled ? 'Provedor de mídia ativado' : 'Provedor de mídia desativado',
        'info'
      );
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Falha ao alterar estado da extensão.');
    } finally {
      setIsMutating(false);
    }
  };

  const handleCheckUpdate = async () => {
    setErrorMessage(null);
    setStatusMessage(null);
    setIsCheckingUpdate(true);
    try {
      const result = await checkForExtensionUpdate();
      if (result.hasUpdate) {
        setPendingReview(result.review);
      } else {
        setStatusMessage('A extensão já está na versão mais recente.');
      }
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Não foi possível verificar atualizações.');
    } finally {
      setIsCheckingUpdate(false);
    }
  };

  const handleUninstall = async () => {
    setErrorMessage(null);
    setStatusMessage(null);
    setIsMutating(true);
    try {
      await uninstallExtension();
      setPendingReview(null);
      setShowReplaceInput(false);
      onShowToast?.('Extensão removida. App em modo local/offline.', 'info');
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Falha ao remover extensão.');
    } finally {
      setIsMutating(false);
    }
  };

  const installed = snapshot.installed;
  const isBusy = isInspecting || isInstalling || isCheckingUpdate || isMutating;

  const statusBadge = (() => {
    if (snapshot.status === 'active') {
      return { label: 'Ativo e isolado', color: theme.colors.success, bg: 'rgba(43, 166, 64, 0.16)' };
    }
    if (snapshot.status === 'loading') {
      return { label: 'Iniciando sandbox…', color: theme.colors.info, bg: 'rgba(33, 150, 243, 0.16)' };
    }
    if (snapshot.status === 'disabled') {
      return { label: 'Desativado', color: theme.colors.textSecondary, bg: 'rgba(255, 255, 255, 0.08)' };
    }
    if (snapshot.status === 'error') {
      return { label: 'Bloqueado / Erro', color: theme.colors.danger, bg: 'rgba(255, 78, 69, 0.16)' };
    }
    return { label: 'Não instalado', color: theme.colors.textSecondary, bg: 'rgba(255, 255, 255, 0.08)' };
  })();

  return (
    <Modal
      visible={visible}
      transparent
      animationType="none"
      onRequestClose={() => dismissSheet()}
      onShow={onModalShow}
      statusBarTranslucent
    >
      <View style={styles.overlay}>
        <Animated.View style={[styles.backdrop, { opacity: backdropOpacity }]}>
          <TouchableOpacity
            style={styles.backdropTouch}
            activeOpacity={1}
            onPress={() => dismissSheet()}
            accessibilityRole="button"
            accessibilityLabel="Fechar provedor de mídia"
          />
        </Animated.View>

        <Animated.View
          style={[styles.sheet, { transform: [{ translateY }] }]}
          testID="media-provider-extension-modal"
        >
          <View style={styles.handleZone} {...panResponder.panHandlers}>
            <View style={styles.handleBar} />
          </View>

          <View style={styles.header}>
            {pendingReview ? (
              <TouchableOpacity
                style={styles.headerIconBtn}
                onPress={() => {
                  setPendingReview(null);
                  setErrorMessage(null);
                }}
                accessibilityRole="button"
                accessibilityLabel="Voltar"
              >
                <ArrowLeft color="#FFFFFF" size={20} />
              </TouchableOpacity>
            ) : (
              <View style={styles.headerIconWrap}>
                <Puzzle color="#FFFFFF" size={19} />
              </View>
            )}
            <View style={styles.headerTitleCol}>
              <Text style={styles.headerTitle} numberOfLines={1}>
                {pendingReview ? 'Revisar permissões' : 'Provedor de mídia'}
              </Text>
              <Text style={styles.headerSubtitle} numberOfLines={1}>
                Extensão isolada • Origem pública no GitHub
              </Text>
            </View>
            <TouchableOpacity
              style={styles.headerIconBtn}
              onPress={() => dismissSheet()}
              accessibilityRole="button"
              accessibilityLabel="Fechar"
            >
              <X color="#AAAAAA" size={20} />
            </TouchableOpacity>
          </View>

          <ScrollView
            style={styles.scroll}
            contentContainerStyle={styles.scrollContent}
            showsVerticalScrollIndicator={false}
            keyboardShouldPersistTaps="handled"
          >
            {errorMessage ? (
              <View style={styles.errorBanner} testID="extension-error-banner">
                <AlertTriangle color={theme.colors.danger} size={16} />
                <Text style={styles.errorText}>{errorMessage}</Text>
              </View>
            ) : null}

            {statusMessage ? (
              <View style={styles.successBanner} testID="extension-success-banner">
                <CheckCircle2 color={theme.colors.success} size={16} />
                <Text style={styles.successText}>{statusMessage}</Text>
              </View>
            ) : null}

            {snapshot.error && !pendingReview ? (
              <View style={styles.errorBanner} testID="extension-runtime-error">
                <AlertTriangle color={theme.colors.danger} size={16} />
                <Text style={styles.errorText}>{snapshot.error}</Text>
              </View>
            ) : null}

            {/* PASSO 2: REVISÃO DE SEGURANÇA & CONSENTIMENTO */}
            {pendingReview ? (
              <View style={styles.section} testID="extension-review-step">
                <View style={styles.reviewCard}>
                  <View style={styles.reviewTopRow}>
                    <Text style={styles.reviewName}>{pendingReview.manifest.name}</Text>
                    <View style={styles.versionPill}>
                      <Text style={styles.versionPillText}>v{pendingReview.manifest.version}</Text>
                    </View>
                  </View>
                  <Text style={styles.reviewMeta}>ID: {pendingReview.manifest.id}</Text>
                  {pendingReview.manifest.description ? (
                    <Text style={styles.reviewDesc}>{pendingReview.manifest.description}</Text>
                  ) : null}

                  <TouchableOpacity
                    style={styles.repoLinkRow}
                    onPress={() => void Linking.openURL(pendingReview.manifest.repo)}
                    activeOpacity={0.75}
                    accessibilityRole="link"
                    accessibilityLabel="Auditar repositório no GitHub"
                  >
                    <ExternalLink color="#AAAAAA" size={14} />
                    <Text style={styles.repoLinkText} numberOfLines={1}>
                      {pendingReview.manifest.repo}
                    </Text>
                  </TouchableOpacity>

                  <View style={styles.hashRow}>
                    <ShieldCheck color={theme.colors.success} size={15} />
                    <Text style={styles.hashText}>
                      SHA-256: {pendingReview.manifest.sha256.slice(0, 16)}…
                    </Text>
                  </View>
                </View>

                <View style={styles.permissionsBox}>
                  <Text style={styles.permissionsTitle}>
                    Domínios de rede solicitados ({pendingReview.manifest.allowedHosts.length})
                  </Text>
                  <Text style={styles.permissionsHint}>
                    A extensão roda isolada sem acesso a arquivos ou dados do app. O firewall
                    bloqueará qualquer requisição fora dos domínios abaixo e bloqueará toda a rede
                    local (127.0.0.1 / LAN):
                  </Text>
                  <View style={styles.hostsWrap}>
                    {pendingReview.manifest.allowedHosts.map((host) => (
                      <View key={host} style={styles.hostChip}>
                        <Globe color="#AAAAAA" size={12} />
                        <Text style={styles.hostChipText}>{host}</Text>
                      </View>
                    ))}
                  </View>
                </View>

                <View style={styles.disclaimerBox}>
                  <AlertTriangle color={theme.colors.warning} size={15} />
                  <Text style={styles.disclaimerText}>
                    Extensões são fornecidas por terceiros. O Sonary não hospeda nem se
                    responsabiliza pelas fontes de mídia conectadas por você.
                  </Text>
                </View>

                <View style={styles.actionsRow}>
                  <TouchableOpacity
                    style={styles.secondaryBtn}
                    onPress={() => setPendingReview(null)}
                    disabled={isBusy}
                    accessibilityRole="button"
                    accessibilityLabel="Cancelar instalação"
                  >
                    <Text style={styles.secondaryBtnText}>Cancelar</Text>
                  </TouchableOpacity>
                  <TouchableOpacity
                    style={[styles.primaryBtn, isBusy && styles.btnDisabled]}
                    onPress={() => void handleConfirmInstall()}
                    disabled={isBusy}
                    accessibilityRole="button"
                    accessibilityLabel="Confirmar e instalar"
                    testID="extension-confirm-install-btn"
                  >
                    {isInstalling ? (
                      <ActivityIndicator color="#030303" size="small" />
                    ) : (
                      <Text style={styles.primaryBtnText}>
                        {pendingReview.isUpdate ? 'Atualizar extensão' : 'Confirmar e instalar'}
                      </Text>
                    )}
                  </TouchableOpacity>
                </View>
              </View>
            ) : installed && !showReplaceInput ? (
              /* ESTADO INSTALADO: GERENCIAMENTO */
              <View style={styles.section} testID="extension-installed-view">
                <View style={styles.installedCard}>
                  <View style={styles.reviewTopRow}>
                    <Text style={styles.reviewName}>{installed.manifest.name}</Text>
                    <View style={[styles.statusPill, { backgroundColor: statusBadge.bg }]}>
                      <Text style={[styles.statusPillText, { color: statusBadge.color }]}>
                        {statusBadge.label}
                      </Text>
                    </View>
                  </View>
                  <Text style={styles.reviewMeta}>
                    {installed.manifest.id} • v{installed.manifest.version}
                  </Text>
                  <TouchableOpacity
                    style={styles.repoLinkRow}
                    onPress={() => void Linking.openURL(installed.manifest.repo)}
                    activeOpacity={0.75}
                    accessibilityRole="link"
                    accessibilityLabel="Abrir repositório da extensão"
                  >
                    <ExternalLink color="#AAAAAA" size={14} />
                    <Text style={styles.repoLinkText} numberOfLines={1}>
                      {installed.manifest.repo}
                    </Text>
                  </TouchableOpacity>
                  <View style={styles.hashRow}>
                    <ShieldCheck color={theme.colors.success} size={15} />
                    <Text style={styles.hashText}>
                      SHA-256 verificado: {installed.manifest.sha256.slice(0, 16)}…
                    </Text>
                  </View>
                </View>

                <View style={styles.permissionsBox}>
                  <Text style={styles.permissionsTitle}>
                    Domínios autorizados ({installed.manifest.allowedHosts.length})
                  </Text>
                  <View style={styles.hostsWrap}>
                    {installed.manifest.allowedHosts.map((host) => (
                      <View key={host} style={styles.hostChip}>
                        <Globe color="#AAAAAA" size={12} />
                        <Text style={styles.hostChipText}>{host}</Text>
                      </View>
                    ))}
                  </View>
                </View>

                <View style={styles.manageList}>
                  <TouchableOpacity
                    style={styles.manageBtn}
                    onPress={() => void handleToggleEnabled()}
                    disabled={isBusy}
                    accessibilityRole="button"
                    accessibilityLabel={installed.enabled ? 'Desativar extensão' : 'Ativar extensão'}
                    testID="extension-toggle-enabled-btn"
                  >
                    <Power
                      color={installed.enabled ? theme.colors.warning : theme.colors.success}
                      size={18}
                    />
                    <Text style={styles.manageBtnText}>
                      {installed.enabled ? 'Desativar temporariamente' : 'Ativar extensão'}
                    </Text>
                  </TouchableOpacity>

                  <TouchableOpacity
                    style={styles.manageBtn}
                    onPress={() => void handleCheckUpdate()}
                    disabled={isBusy}
                    accessibilityRole="button"
                    accessibilityLabel="Verificar atualização da extensão"
                    testID="extension-check-update-btn"
                  >
                    {isCheckingUpdate ? (
                      <ActivityIndicator color="#FFFFFF" size="small" />
                    ) : (
                      <RefreshCw color="#FFFFFF" size={18} />
                    )}
                    <Text style={styles.manageBtnText}>Verificar atualização</Text>
                  </TouchableOpacity>

                  <TouchableOpacity
                    style={styles.manageBtn}
                    onPress={() => setShowReplaceInput(true)}
                    disabled={isBusy}
                    accessibilityRole="button"
                    accessibilityLabel="Trocar URL da extensão"
                  >
                    <Puzzle color="#AAAAAA" size={18} />
                    <Text style={styles.manageBtnText}>Instalar outra extensão</Text>
                  </TouchableOpacity>

                  <TouchableOpacity
                    style={[styles.manageBtn, styles.dangerBtn]}
                    onPress={() => void handleUninstall()}
                    disabled={isBusy}
                    accessibilityRole="button"
                    accessibilityLabel="Remover extensão"
                    testID="extension-uninstall-btn"
                  >
                    <Trash2 color={theme.colors.danger} size={18} />
                    <Text style={[styles.manageBtnText, styles.dangerBtnText]}>
                      Remover extensão
                    </Text>
                  </TouchableOpacity>
                </View>
              </View>
            ) : (
              /* PASSO 1: INSERIR URL DO GITHUB */
              <View style={styles.section} testID="extension-install-step">
                <Text style={styles.introText}>
                  O Sonary funciona sem provedores embutidos. Cole abaixo o link de um repositório
                  público no GitHub contendo o manifest.json de uma extensão compatível.
                </Text>

                <MaterialTextInput
                  label="URL do repositório ou manifest.json (GitHub)"
                  placeholder="https://github.com/usuario/extensao"
                  value={urlInput}
                  onChangeText={(txt) => {
                    setUrlInput(txt);
                    if (errorMessage) setErrorMessage(null);
                  }}
                  autoCapitalize="none"
                  autoCorrect={false}
                  keyboardType="url"
                  testID="extension-url-input"
                />

                {canShowDevShortcut ? (
                  <TouchableOpacity
                    style={styles.devShortcutCard}
                    onPress={() => {
                      setUrlInput(DEV_PROVISIONAL_MANIFEST_URL);
                      setErrorMessage(null);
                    }}
                    activeOpacity={0.75}
                    accessibilityRole="button"
                    accessibilityLabel="Preencher extensão provisória da branch dev"
                    testID="extension-dev-shortcut-btn"
                  >
                    <Text style={styles.devShortcutTitle}>
                      Atalho de teste (branch dev)
                    </Text>
                    <Text style={styles.devShortcutUrl} numberOfLines={2}>
                      {DEV_PROVISIONAL_MANIFEST_URL}
                    </Text>
                  </TouchableOpacity>
                ) : null}

                <View style={styles.securityNote}>
                  <ShieldCheck color={theme.colors.success} size={15} />
                  <Text style={styles.securityNoteText}>
                    Antes de instalar, você verá todos os domínios solicitados e o hash SHA-256
                    verificado automaticamente.
                  </Text>
                </View>

                <View style={styles.actionsRow}>
                  {showReplaceInput ? (
                    <TouchableOpacity
                      style={styles.secondaryBtn}
                      onPress={() => setShowReplaceInput(false)}
                      disabled={isBusy}
                    >
                      <Text style={styles.secondaryBtnText}>Voltar</Text>
                    </TouchableOpacity>
                  ) : null}
                  <TouchableOpacity
                    style={[styles.primaryBtn, isBusy && styles.btnDisabled]}
                    onPress={() => void handleInspect()}
                    disabled={isBusy}
                    accessibilityRole="button"
                    accessibilityLabel="Verificar extensão"
                    testID="extension-inspect-btn"
                  >
                    {isInspecting ? (
                      <ActivityIndicator color="#030303" size="small" />
                    ) : (
                      <Text style={styles.primaryBtnText}>Verificar extensão</Text>
                    )}
                  </TouchableOpacity>
                </View>
              </View>
            )}
          </ScrollView>
        </Animated.View>
      </View>
    </Modal>
  );
};

const styles = StyleSheet.create({
  overlay: {
    flex: 1,
    justifyContent: 'flex-end',
  },
  backdrop: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: 'rgba(0, 0, 0, 0.72)',
  },
  backdropTouch: {
    flex: 1,
  },
  sheet: {
    backgroundColor: '#121214',
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    borderTopWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.08)',
    maxHeight: '88%',
    paddingBottom: 24,
  },
  handleZone: {
    alignItems: 'center',
    paddingVertical: 10,
  },
  handleBar: {
    width: 38,
    height: 4,
    borderRadius: 2,
    backgroundColor: 'rgba(255, 255, 255, 0.2)',
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 20,
    paddingBottom: 14,
    borderBottomWidth: 1,
    borderBottomColor: 'rgba(255, 255, 255, 0.06)',
    gap: 12,
  },
  headerIconWrap: {
    width: 36,
    height: 36,
    borderRadius: 10,
    backgroundColor: '#212124',
    alignItems: 'center',
    justifyContent: 'center',
  },
  headerIconBtn: {
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
  },
  headerTitleCol: {
    flex: 1,
  },
  headerTitle: {
    color: '#FFFFFF',
    fontSize: 17,
    fontWeight: '700',
  },
  headerSubtitle: {
    color: '#AAAAAA',
    fontSize: 12,
    marginTop: 2,
  },
  scroll: {
    maxHeight: 540,
  },
  scrollContent: {
    padding: 20,
    gap: 14,
  },
  section: {
    gap: 14,
  },
  introText: {
    color: '#CCCCCC',
    fontSize: 13.5,
    lineHeight: 20,
  },
  errorBanner: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
    backgroundColor: 'rgba(255, 78, 69, 0.14)',
    borderWidth: 1,
    borderColor: 'rgba(255, 78, 69, 0.3)',
    borderRadius: 12,
    padding: 12,
  },
  errorText: {
    color: '#FFB4B0',
    fontSize: 12.5,
    lineHeight: 18,
    flex: 1,
  },
  successBanner: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
    backgroundColor: 'rgba(43, 166, 64, 0.14)',
    borderWidth: 1,
    borderColor: 'rgba(43, 166, 64, 0.3)',
    borderRadius: 12,
    padding: 12,
  },
  successText: {
    color: '#B8F3C2',
    fontSize: 12.5,
    lineHeight: 18,
    flex: 1,
  },
  devShortcutCard: {
    backgroundColor: '#1B1B1F',
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.1)',
    borderRadius: 12,
    padding: 12,
    gap: 4,
  },
  devShortcutTitle: {
    color: '#FFFFFF',
    fontSize: 12.5,
    fontWeight: '600',
  },
  devShortcutUrl: {
    color: '#8E8E93',
    fontSize: 11.5,
  },
  securityNote: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 8,
    paddingHorizontal: 2,
  },
  securityNoteText: {
    color: '#AAAAAA',
    fontSize: 12,
    lineHeight: 17,
    flex: 1,
  },
  reviewCard: {
    backgroundColor: '#1B1B1F',
    borderRadius: 14,
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.08)',
    padding: 14,
    gap: 8,
  },
  installedCard: {
    backgroundColor: '#1B1B1F',
    borderRadius: 14,
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.08)',
    padding: 14,
    gap: 8,
  },
  reviewTopRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  reviewName: {
    color: '#FFFFFF',
    fontSize: 15,
    fontWeight: '700',
    flex: 1,
  },
  reviewMeta: {
    color: '#AAAAAA',
    fontSize: 12,
  },
  reviewDesc: {
    color: '#CCCCCC',
    fontSize: 12.5,
    lineHeight: 18,
  },
  versionPill: {
    backgroundColor: 'rgba(255, 255, 255, 0.1)',
    borderRadius: 999,
    paddingHorizontal: 8,
    paddingVertical: 3,
  },
  versionPillText: {
    color: '#FFFFFF',
    fontSize: 11.5,
    fontWeight: '600',
  },
  statusPill: {
    borderRadius: 999,
    paddingHorizontal: 9,
    paddingVertical: 3,
  },
  statusPillText: {
    fontSize: 11.5,
    fontWeight: '600',
  },
  repoLinkRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingTop: 2,
  },
  repoLinkText: {
    color: '#D4D4D8',
    fontSize: 12,
    textDecorationLine: 'underline',
    flex: 1,
  },
  hashRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  hashText: {
    color: '#AAAAAA',
    fontSize: 11.5,
    fontFamily: 'monospace',
  },
  permissionsBox: {
    backgroundColor: '#17171A',
    borderRadius: 12,
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.06)',
    padding: 12,
    gap: 8,
  },
  permissionsTitle: {
    color: '#FFFFFF',
    fontSize: 13,
    fontWeight: '600',
  },
  permissionsHint: {
    color: '#AAAAAA',
    fontSize: 12,
    lineHeight: 17,
  },
  hostsWrap: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
  },
  hostChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    backgroundColor: '#242429',
    borderRadius: 8,
    paddingHorizontal: 8,
    paddingVertical: 5,
  },
  hostChipText: {
    color: '#E4E4E7',
    fontSize: 11.5,
  },
  disclaimerBox: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 8,
    backgroundColor: 'rgba(255, 193, 7, 0.1)',
    borderRadius: 10,
    padding: 10,
  },
  disclaimerText: {
    color: '#FFE082',
    fontSize: 12,
    lineHeight: 17,
    flex: 1,
  },
  actionsRow: {
    flexDirection: 'row',
    gap: 10,
    marginTop: 4,
  },
  primaryBtn: {
    flex: 1,
    height: 46,
    borderRadius: 999,
    backgroundColor: '#FFFFFF',
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 16,
  },
  primaryBtnText: {
    color: '#030303',
    fontSize: 14,
    fontWeight: '700',
  },
  secondaryBtn: {
    height: 46,
    borderRadius: 999,
    backgroundColor: '#242429',
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 18,
  },
  secondaryBtnText: {
    color: '#FFFFFF',
    fontSize: 13.5,
    fontWeight: '600',
  },
  btnDisabled: {
    opacity: 0.6,
  },
  manageList: {
    gap: 8,
  },
  manageBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    backgroundColor: '#1B1B1F',
    borderRadius: 12,
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.06)',
    paddingHorizontal: 14,
    paddingVertical: 13,
  },
  manageBtnText: {
    color: '#FFFFFF',
    fontSize: 14,
    fontWeight: '500',
  },
  dangerBtn: {
    borderColor: 'rgba(255, 78, 69, 0.25)',
    backgroundColor: 'rgba(255, 78, 69, 0.08)',
  },
  dangerBtnText: {
    color: theme.colors.danger,
  },
});
