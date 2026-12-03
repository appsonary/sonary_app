/**
 * Bottom sheet de configuração e gerenciamento da Fonte de Músicas (extensão isolada).
 * Projetado com linguagem simples e Progressive Disclosure (detalhes técnicos recolhíveis).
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
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  ClipboardPaste,
  ExternalLink,
  Globe,
  Plug,
  Power,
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

async function readClipboardText(): Promise<string> {
  try {
    const nav = (globalThis as { navigator?: { clipboard?: { readText?: () => Promise<string> } } })
      .navigator;
    if (nav?.clipboard && typeof nav.clipboard.readText === 'function') {
      const text = await nav.clipboard.readText();
      return String(text || '').trim();
    }
  } catch {
    // fallback para RN Clipboard
  }
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const rn = require('react-native') as {
      Clipboard?: { getString?: () => Promise<string> };
      NativeModules?: { Clipboard?: { getString?: () => Promise<string> } };
    };
    const nativeCb = rn?.NativeModules?.Clipboard;
    if (nativeCb && typeof nativeCb.getString === 'function') {
      return String((await nativeCb.getString()) || '').trim();
    }
    if (rn?.Clipboard && typeof rn.Clipboard.getString === 'function') {
      return String((await rn.Clipboard.getString()) || '').trim();
    }
  } catch {
    // ambiente sem clipboard
  }
  return '';
}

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
  const [showTechDetails, setShowTechDetails] = useState(false);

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
      setShowTechDetails(false);
    }
  }, [visible]);

  const handlePasteFromClipboard = async () => {
    const pasted = await readClipboardText();
    if (!pasted) {
      setErrorMessage('Nenhum link encontrado na área de transferência.');
      return;
    }
    setUrlInput(pasted);
    setErrorMessage(null);
  };

  const handleInspect = async (overrideUrl?: string) => {
    const target = (overrideUrl ?? urlInput).trim();
    if (!target) {
      setErrorMessage('Cole o link do GitHub da fonte de músicas para continuar.');
      return;
    }
    setErrorMessage(null);
    setStatusMessage(null);
    setShowTechDetails(false);
    setIsInspecting(true);
    try {
      const review = await inspectExtensionFromUrl(target);
      setPendingReview(review);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Não foi possível verificar esse link.');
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
      setShowTechDetails(false);
      setUrlInput('');
      setStatusMessage(`"${installed.manifest.name}" conectada e pronta para uso.`);
      onShowToast?.('Fonte de músicas conectada!', 'success');
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Não foi possível concluir a instalação.');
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
        nextEnabled ? 'Fonte de músicas reativada' : 'Fonte de músicas pausada',
        'info'
      );
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Falha ao alterar o estado da fonte.');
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
        setShowTechDetails(false);
        setPendingReview(result.review);
      } else {
        setStatusMessage('Sua fonte já está na versão mais recente.');
      }
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Não foi possível procurar atualizações.');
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
      setShowTechDetails(false);
      onShowToast?.('Fonte removida. Suas músicas offline continuam disponíveis.', 'info');
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Falha ao remover a fonte.');
    } finally {
      setIsMutating(false);
    }
  };

  const installed = snapshot.installed;
  const isBusy = isInspecting || isInstalling || isCheckingUpdate || isMutating;

  const statusBadge = (() => {
    if (snapshot.status === 'active') {
      return { label: 'Conectada', color: '#4ADE80', bg: 'rgba(43, 166, 64, 0.16)' };
    }
    if (snapshot.status === 'loading') {
      return { label: 'Conectando…', color: theme.colors.info, bg: 'rgba(33, 150, 243, 0.16)' };
    }
    if (snapshot.status === 'disabled') {
      return { label: 'Pausada', color: theme.colors.textSecondary, bg: 'rgba(255, 255, 255, 0.08)' };
    }
    if (snapshot.status === 'error') {
      return { label: 'Com problema', color: theme.colors.danger, bg: 'rgba(255, 78, 69, 0.16)' };
    }
    return { label: 'Não conectada', color: theme.colors.textSecondary, bg: 'rgba(255, 255, 255, 0.08)' };
  })();

  const renderTechnicalAccordion = (repo: string, sha256: string, allowedHosts: string[]) => (
    <View style={styles.accordionBox}>
      <TouchableOpacity
        style={styles.accordionHeader}
        onPress={() => setShowTechDetails((prev) => !prev)}
        activeOpacity={0.75}
        accessibilityRole="button"
        accessibilityLabel="Ver detalhes técnicos e endereços"
        testID="extension-tech-details-toggle"
      >
        <Text style={styles.accordionTitle}>
          Detalhes técnicos ({allowedHosts.length}{' '}
          {allowedHosts.length === 1 ? 'endereço' : 'endereços'})
        </Text>
        {showTechDetails ? (
          <ChevronUp color="#AAAAAA" size={16} />
        ) : (
          <ChevronDown color="#AAAAAA" size={16} />
        )}
      </TouchableOpacity>

      {showTechDetails ? (
        <View style={styles.accordionBody} testID="extension-tech-details-body">
          <TouchableOpacity
            style={styles.repoLinkRow}
            onPress={() => void Linking.openURL(repo)}
            activeOpacity={0.75}
            accessibilityRole="link"
            accessibilityLabel="Abrir código no GitHub"
          >
            <ExternalLink color="#AAAAAA" size={13} />
            <Text style={styles.repoLinkText} numberOfLines={1}>
              {repo}
            </Text>
          </TouchableOpacity>

          <View style={styles.hashRow}>
            <ShieldCheck color={theme.colors.success} size={14} />
            <Text style={styles.hashText}>SHA-256: {sha256.slice(0, 18)}…</Text>
          </View>

          <Text style={styles.hostsCaption}>Endereços autorizados:</Text>
          <View style={styles.hostsWrap}>
            {allowedHosts.map((host) => (
              <View key={host} style={styles.hostChip}>
                <Globe color="#AAAAAA" size={11} />
                <Text style={styles.hostChipText}>{host}</Text>
              </View>
            ))}
          </View>
        </View>
      ) : null}
    </View>
  );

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
            accessibilityLabel="Fechar fonte de músicas"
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
                  setShowTechDetails(false);
                }}
                accessibilityRole="button"
                accessibilityLabel="Voltar"
              >
                <ArrowLeft color="#FFFFFF" size={20} />
              </TouchableOpacity>
            ) : (
              <View style={styles.headerIconWrap}>
                <Plug color="#FFFFFF" size={19} />
              </View>
            )}
            <View style={styles.headerTitleCol}>
              <Text style={styles.headerTitle} numberOfLines={1}>
                {pendingReview ? 'Confirmar instalação' : 'Fonte de músicas'}
              </Text>
              <Text style={styles.headerSubtitle} numberOfLines={1}>
                {pendingReview
                  ? 'Revise antes de ativar no Sonary'
                  : 'Escolha de onde o Sonary busca músicas online'}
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

            {/* PASSO 2: CONFIRMAÇÃO SIMPLES + DETALHES TÉCNICOS RECOLHÍVEIS */}
            {pendingReview ? (
              <View style={styles.section} testID="extension-review-step">
                <View style={styles.reviewCard}>
                  <View style={styles.reviewTopRow}>
                    <Text style={styles.reviewName}>{pendingReview.manifest.name}</Text>
                    <View style={styles.verifiedPill}>
                      <ShieldCheck color="#4ADE80" size={13} />
                      <Text style={styles.verifiedPillText}>Verificada</Text>
                    </View>
                  </View>
                  <Text style={styles.reviewMeta}>Versão {pendingReview.manifest.version}</Text>
                  {pendingReview.manifest.description ? (
                    <Text style={styles.reviewDesc}>{pendingReview.manifest.description}</Text>
                  ) : null}
                </View>

                <View style={styles.guaranteesBox}>
                  <Text style={styles.guaranteesTitle}>Sua privacidade está protegida</Text>
                  <View style={styles.guaranteeRow}>
                    <Check color="#4ADE80" size={15} strokeWidth={2.4} />
                    <Text style={styles.guaranteeText}>
                      Não acessa seus arquivos, fotos nem dados do aparelho
                    </Text>
                  </View>
                  <View style={styles.guaranteeRow}>
                    <Check color="#4ADE80" size={15} strokeWidth={2.4} />
                    <Text style={styles.guaranteeText}>
                      Conecta apenas aos {pendingReview.manifest.allowedHosts.length} sites
                      autorizados por esta fonte
                    </Text>
                  </View>
                </View>

                {renderTechnicalAccordion(
                  pendingReview.manifest.repo,
                  pendingReview.manifest.sha256,
                  pendingReview.manifest.allowedHosts
                )}

                <Text style={styles.calmDisclaimer}>
                  Esta fonte é mantida por terceiros. O Sonary não se responsabiliza pelo conteúdo,
                  licenciamento ou disponibilidade de fontes externas. Você pode removê-la a
                  qualquer momento.
                </Text>

                <View style={styles.actionsRow}>
                  <TouchableOpacity
                    style={styles.secondaryBtn}
                    onPress={() => {
                      setPendingReview(null);
                      setShowTechDetails(false);
                    }}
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
                    accessibilityLabel="Instalar e ativar"
                    testID="extension-confirm-install-btn"
                  >
                    {isInstalling ? (
                      <ActivityIndicator color="#030303" size="small" />
                    ) : (
                      <Text style={styles.primaryBtnText}>
                        {pendingReview.isUpdate ? 'Atualizar fonte' : 'Instalar e ativar'}
                      </Text>
                    )}
                  </TouchableOpacity>
                </View>
              </View>
            ) : installed && !showReplaceInput ? (
              /* ESTADO INSTALADO: GERENCIAMENTO SIMPLES */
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
                  <Text style={styles.reviewMeta}>Versão {installed.manifest.version}</Text>
                  {installed.manifest.description ? (
                    <Text style={styles.reviewDesc}>{installed.manifest.description}</Text>
                  ) : null}
                </View>

                {renderTechnicalAccordion(
                  installed.manifest.repo,
                  installed.manifest.sha256,
                  installed.manifest.allowedHosts
                )}

                <View style={styles.manageList}>
                  <TouchableOpacity
                    style={styles.manageBtn}
                    onPress={() => void handleToggleEnabled()}
                    disabled={isBusy}
                    accessibilityRole="button"
                    accessibilityLabel={installed.enabled ? 'Pausar fonte' : 'Reativar fonte'}
                    testID="extension-toggle-enabled-btn"
                  >
                    <Power
                      color={installed.enabled ? theme.colors.warning : theme.colors.success}
                      size={18}
                    />
                    <Text style={styles.manageBtnText}>
                      {installed.enabled ? 'Pausar fonte' : 'Reativar fonte'}
                    </Text>
                  </TouchableOpacity>

                  <TouchableOpacity
                    style={styles.manageBtn}
                    onPress={() => void handleCheckUpdate()}
                    disabled={isBusy}
                    accessibilityRole="button"
                    accessibilityLabel="Procurar atualização"
                    testID="extension-check-update-btn"
                  >
                    {isCheckingUpdate ? (
                      <ActivityIndicator color="#FFFFFF" size="small" />
                    ) : (
                      <RefreshCw color="#FFFFFF" size={18} />
                    )}
                    <Text style={styles.manageBtnText}>Procurar atualização</Text>
                  </TouchableOpacity>

                  <TouchableOpacity
                    style={styles.manageBtn}
                    onPress={() => {
                      setShowReplaceInput(true);
                      setShowTechDetails(false);
                    }}
                    disabled={isBusy}
                    accessibilityRole="button"
                    accessibilityLabel="Trocar de fonte"
                  >
                    <Plug color="#AAAAAA" size={18} />
                    <Text style={styles.manageBtnText}>Trocar de fonte</Text>
                  </TouchableOpacity>

                  <TouchableOpacity
                    style={[styles.manageBtn, styles.dangerBtn]}
                    onPress={() => void handleUninstall()}
                    disabled={isBusy}
                    accessibilityRole="button"
                    accessibilityLabel="Remover fonte"
                    testID="extension-uninstall-btn"
                  >
                    <Trash2 color={theme.colors.danger} size={18} />
                    <Text style={[styles.manageBtnText, styles.dangerBtnText]}>
                      Remover fonte
                    </Text>
                  </TouchableOpacity>
                </View>
              </View>
            ) : (
              /* PASSO 1: COLAR LINK DO GITHUB */
              <View style={styles.section} testID="extension-install-step">
                <Text style={styles.introText}>
                  Para buscar e ouvir músicas online, cole abaixo o link do GitHub da fonte que
                  você deseja conectar.
                </Text>

                <View style={styles.stepsStrip}>
                  <View style={styles.stepPill}>
                    <Text style={styles.stepNum}>1</Text>
                    <Text style={styles.stepLabel}>Cole o link</Text>
                  </View>
                  <Text style={styles.stepArrow}>→</Text>
                  <View style={styles.stepPill}>
                    <Text style={styles.stepNum}>2</Text>
                    <Text style={styles.stepLabel}>Confirme e ouça</Text>
                  </View>
                </View>

                <MaterialTextInput
                  label="Link da fonte (GitHub)"
                  placeholder="https://github.com/usuario/fonte"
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

                <View style={styles.quickHelpersRow}>
                  <TouchableOpacity
                    style={styles.pasteBtn}
                    onPress={() => void handlePasteFromClipboard()}
                    activeOpacity={0.75}
                    accessibilityRole="button"
                    accessibilityLabel="Colar link"
                    testID="extension-paste-btn"
                  >
                    <ClipboardPaste color="#E4E4E7" size={15} />
                    <Text style={styles.pasteBtnText}>Colar link</Text>
                  </TouchableOpacity>

                  {canShowDevShortcut ? (
                    <TouchableOpacity
                      style={styles.devShortcutBtn}
                      onPress={() => {
                        setUrlInput(DEV_PROVISIONAL_MANIFEST_URL);
                        setErrorMessage(null);
                      }}
                      activeOpacity={0.75}
                      accessibilityRole="button"
                      accessibilityLabel="Usar fonte oficial"
                      testID="extension-dev-shortcut-btn"
                    >
                      <Text style={styles.devShortcutBtnText}>Usar fonte oficial</Text>
                    </TouchableOpacity>
                  ) : null}
                </View>

                <View style={styles.securityNote}>
                  <ShieldCheck color="#4ADE80" size={15} />
                  <Text style={styles.securityNoteText}>
                    Verificação automática de segurança antes de instalar.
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
                    accessibilityLabel="Continuar"
                    testID="extension-inspect-btn"
                  >
                    {isInspecting ? (
                      <ActivityIndicator color="#030303" size="small" />
                    ) : (
                      <Text style={styles.primaryBtnText}>Continuar</Text>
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
    overflow: 'hidden',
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
    marginBottom: -72,
    paddingBottom: 92,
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
    color: '#D4D4D8',
    fontSize: 14,
    lineHeight: 20,
  },
  stepsStrip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  stepPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    backgroundColor: '#1B1B1F',
    borderRadius: 999,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.06)',
  },
  stepNum: {
    color: '#FFFFFF',
    fontSize: 11.5,
    fontWeight: '700',
    backgroundColor: 'rgba(255, 255, 255, 0.12)',
    width: 18,
    height: 18,
    borderRadius: 9,
    textAlign: 'center',
    lineHeight: 18,
    overflow: 'hidden',
  },
  stepLabel: {
    color: '#CCCCCC',
    fontSize: 12,
    fontWeight: '500',
  },
  stepArrow: {
    color: '#71717A',
    fontSize: 13,
  },
  quickHelpersRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  pasteBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    backgroundColor: '#1E1E22',
    borderRadius: 999,
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.1)',
    paddingHorizontal: 13,
    paddingVertical: 8,
  },
  pasteBtnText: {
    color: '#F4F4F5',
    fontSize: 12.5,
    fontWeight: '600',
  },
  devShortcutBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#1A1A1F',
    borderRadius: 999,
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.08)',
    paddingHorizontal: 13,
    paddingVertical: 8,
  },
  devShortcutBtnText: {
    color: '#AAAAAA',
    fontSize: 12.5,
    fontWeight: '500',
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
  securityNote: {
    flexDirection: 'row',
    alignItems: 'center',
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
    gap: 6,
  },
  installedCard: {
    backgroundColor: '#1B1B1F',
    borderRadius: 14,
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.08)',
    padding: 14,
    gap: 6,
  },
  reviewTopRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  reviewName: {
    color: '#FFFFFF',
    fontSize: 15.5,
    fontWeight: '700',
    flex: 1,
  },
  reviewMeta: {
    color: '#AAAAAA',
    fontSize: 12,
  },
  reviewDesc: {
    color: '#CCCCCC',
    fontSize: 13,
    lineHeight: 19,
    marginTop: 2,
  },
  verifiedPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    backgroundColor: 'rgba(43, 166, 64, 0.16)',
    borderRadius: 999,
    paddingHorizontal: 9,
    paddingVertical: 3,
  },
  verifiedPillText: {
    color: '#4ADE80',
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
  guaranteesBox: {
    backgroundColor: '#17171A',
    borderRadius: 12,
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.06)',
    padding: 13,
    gap: 9,
  },
  guaranteesTitle: {
    color: '#FFFFFF',
    fontSize: 13,
    fontWeight: '600',
  },
  guaranteeRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 8,
  },
  guaranteeText: {
    color: '#D4D4D8',
    fontSize: 12.5,
    lineHeight: 18,
    flex: 1,
  },
  accordionBox: {
    backgroundColor: '#161619',
    borderRadius: 12,
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.06)',
    overflow: 'hidden',
  },
  accordionHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 13,
    paddingVertical: 11,
  },
  accordionTitle: {
    color: '#AAAAAA',
    fontSize: 12.5,
    fontWeight: '600',
  },
  accordionBody: {
    paddingHorizontal: 13,
    paddingBottom: 13,
    gap: 8,
    borderTopWidth: 1,
    borderTopColor: 'rgba(255, 255, 255, 0.05)',
    paddingTop: 10,
  },
  repoLinkRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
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
    color: '#8E8E93',
    fontSize: 11.5,
    fontFamily: 'monospace',
  },
  hostsCaption: {
    color: '#8E8E93',
    fontSize: 11.5,
    marginTop: 2,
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
    paddingVertical: 4,
  },
  hostChipText: {
    color: '#E4E4E7',
    fontSize: 11,
  },
  calmDisclaimer: {
    color: '#8E8E93',
    fontSize: 12,
    lineHeight: 17,
    textAlign: 'center',
    paddingHorizontal: 4,
  },
  actionsRow: {
    flexDirection: 'row',
    gap: 10,
    marginTop: 2,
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
