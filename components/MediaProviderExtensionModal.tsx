/**
 * Bottom sheet de configuração e gerenciamento da Fonte de Músicas (extensão isolada).
 * Projetado com linguagem simples e Progressive Disclosure (detalhes técnicos recolhíveis).
 */

import React, { useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Animated,
  KeyboardAvoidingView,
  Linking,
  Modal,
  Platform,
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

const UNINSTALL_CONFIRM_PHRASE = 'remover fonte';
const REPLACE_CONFIRM_PHRASE = 'trocar fonte';

export interface MediaProviderExtensionModalProps {
  visible: boolean;
  onClose: () => void;
  onInstalled?: () => void;
  onShowToast?: (message: string, variant?: 'success' | 'info' | 'warning' | 'error') => void;
}

export const MediaProviderExtensionModal: React.FC<MediaProviderExtensionModalProps> = ({
  visible,
  onClose,
  onInstalled,
  onShowToast,
}) => {
  useBackModalLock(visible);

  const {
    translateY,
    backdropOpacity,
    onModalShow,
    onSheetLayout,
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
  const [confirmDialog, setConfirmDialog] = useState<
    'closed' | 'uninstall_warning' | 'uninstall_phrase' | 'replace_warning' | 'replace_phrase'
  >('closed');
  const [confirmPhrase, setConfirmPhrase] = useState('');
  const [installedSuccessName, setInstalledSuccessName] = useState<string | null>(null);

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
      setConfirmDialog('closed');
      setConfirmPhrase('');
      setInstalledSuccessName(null);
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
      setInstalledSuccessName(installed.manifest.name);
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

  const expectedConfirmPhrase =
    confirmDialog === 'replace_phrase' ? REPLACE_CONFIRM_PHRASE : UNINSTALL_CONFIRM_PHRASE;
  const isConfirmPhraseValid = confirmPhrase.trim().toLowerCase() === expectedConfirmPhrase;

  const handleFinishInstallSuccess = () => {
    setInstalledSuccessName(null);
    onInstalled?.();
    onClose();
  };

  const openUninstallConfirm = () => {
    setErrorMessage(null);
    setConfirmPhrase('');
    setConfirmDialog('uninstall_warning');
  };

  const openReplaceConfirm = () => {
    setErrorMessage(null);
    setConfirmPhrase('');
    setConfirmDialog('replace_warning');
  };

  const closeConfirmDialog = () => {
    setConfirmDialog('closed');
    setConfirmPhrase('');
  };

  const handleUninstall = async () => {
    if (!isConfirmPhraseValid || isBusy) return;
    setErrorMessage(null);
    setStatusMessage(null);
    setIsMutating(true);
    try {
      await uninstallExtension();
      closeConfirmDialog();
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

  const renderTechnicalAccordion = (
    repo: string,
    sha256: string,
    allowedHosts: string[],
    importAuthHosts?: string[],
    inline = false
  ) => {
    const authHosts = importAuthHosts ?? [];
    const totalHosts = allowedHosts.length + authHosts.length;
    return (
      <View style={inline ? styles.inlineAccordionWrap : styles.accordionBox}>
        <TouchableOpacity
          style={inline ? styles.inlineAccordionHeader : styles.accordionHeader}
          onPress={() => setShowTechDetails((prev) => !prev)}
          activeOpacity={0.75}
          accessibilityRole="button"
          accessibilityLabel="Ver detalhes técnicos e endereços"
          testID="extension-tech-details-toggle"
        >
          <Text style={inline ? styles.inlineAccordionTitle : styles.accordionTitle}>
            Detalhes técnicos ({totalHosts}{' '}
            {totalHosts === 1 ? 'endereço' : 'endereços'})
          </Text>
          {showTechDetails ? (
            <ChevronUp color="#AAAAAA" size={15} />
          ) : (
            <ChevronDown color="#AAAAAA" size={15} />
          )}
        </TouchableOpacity>

        {showTechDetails ? (
          <View
            style={inline ? styles.inlineAccordionBody : styles.accordionBody}
            testID="extension-tech-details-body"
          >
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

            {authHosts.length > 0 ? (
              <View style={styles.importHostsSection} testID="extension-import-auth-hosts">
                <Text style={styles.hostsCaption}>
                  Domínios para janela de login/importação:
                </Text>
                <Text style={styles.importHostsNote}>
                  Esta extensão pode abrir uma janela de login anônima nos domínios abaixo para
                  importar suas playlists.
                </Text>
                <View style={styles.hostsWrap}>
                  {authHosts.map((host) => (
                    <View key={`auth_${host}`} style={styles.hostChip}>
                      <Globe color="#4ADE80" size={11} />
                      <Text style={styles.hostChipText}>{host}</Text>
                    </View>
                  ))}
                </View>
              </View>
            ) : null}
          </View>
        ) : null}
      </View>
    );
  };

  return (
    <Modal
      visible={visible}
      transparent
      animationType="none"
      onRequestClose={() => {
        if (installedSuccessName) {
          handleFinishInstallSuccess();
          return;
        }
        if (confirmDialog !== 'closed') {
          if (!isBusy) closeConfirmDialog();
          return;
        }
        dismissSheet();
      }}
      onShow={onModalShow}
      statusBarTranslucent
    >
      <View style={styles.overlay}>
        {!installedSuccessName ? (
          <>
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
              onLayout={onSheetLayout}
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
            ) : null}
            <View style={styles.headerTitleCol}>
              <Text style={styles.headerTitle} numberOfLines={1}>
                {pendingReview ? 'Confirmar instalação' : 'Fonte de músicas'}
              </Text>
              {pendingReview || !installed || showReplaceInput ? (
                <Text style={styles.headerSubtitle} numberOfLines={1}>
                  {pendingReview
                    ? 'Revise antes de ativar no Sonary'
                    : 'Escolha de onde o Sonary busca músicas online'}
                </Text>
              ) : null}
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
                  {pendingReview.manifest.importAuthHosts &&
                  pendingReview.manifest.importAuthHosts.length > 0 ? (
                    <View
                      style={styles.reviewImportHostsBox}
                      testID="extension-review-import-hosts"
                    >
                      <Text style={styles.reviewImportHostsTitle}>
                        Pode abrir janela de login para importar playlists em:
                      </Text>
                      <View style={styles.hostsWrap}>
                        {pendingReview.manifest.importAuthHosts.map((host) => (
                          <View key={`rev_auth_${host}`} style={styles.hostChip}>
                            <Globe color="#4ADE80" size={11} />
                            <Text style={styles.hostChipText}>{host}</Text>
                          </View>
                        ))}
                      </View>
                    </View>
                  ) : null}
                </View>

                {renderTechnicalAccordion(
                  pendingReview.manifest.repo,
                  pendingReview.manifest.sha256,
                  pendingReview.manifest.allowedHosts,
                  pendingReview.manifest.importAuthHosts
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
              /* ESTADO INSTALADO: LAYOUT EDITORIAL SONARY */
              <View style={styles.installedSection} testID="extension-installed-view">
                <View style={styles.installedIdentityRow}>
                  <View style={styles.installedEmblem}>
                    <Plug color={statusBadge.color} size={22} />
                  </View>
                  <View style={styles.installedIdentityCol}>
                    <Text style={styles.installedName} numberOfLines={1}>
                      {installed.manifest.name}
                    </Text>
                    <Text style={styles.installedMeta} numberOfLines={1}>
                      <Text style={[styles.installedStatusText, { color: statusBadge.color }]}>
                        {statusBadge.label}
                      </Text>
                      {'  •  '}Versão {installed.manifest.version}
                    </Text>
                  </View>
                </View>

                {installed.manifest.description ? (
                  <Text style={styles.installedDesc}>{installed.manifest.description}</Text>
                ) : null}

                {installed.manifest.importAuthHosts &&
                installed.manifest.importAuthHosts.length > 0 ? (
                  <View
                    style={styles.installedImportHostsBox}
                    testID="extension-installed-import-hosts"
                  >
                    <Text style={styles.reviewImportHostsTitle}>
                      Janela de login/importação autorizada para:
                    </Text>
                    <View style={styles.hostsWrap}>
                      {installed.manifest.importAuthHosts.map((host) => (
                        <View key={`inst_auth_${host}`} style={styles.hostChip}>
                          <Globe color="#4ADE80" size={11} />
                          <Text style={styles.hostChipText}>{host}</Text>
                        </View>
                      ))}
                    </View>
                  </View>
                ) : null}

                {renderTechnicalAccordion(
                  installed.manifest.repo,
                  installed.manifest.sha256,
                  installed.manifest.allowedHosts,
                  installed.manifest.importAuthHosts,
                  true
                )}

                <View style={styles.sectionDivider} />

                <Text style={styles.manageSectionTitle}>Gerenciar fonte</Text>

                <View style={styles.manageList}>
                  <TouchableOpacity
                    style={styles.manageRowItem}
                    onPress={() => void handleToggleEnabled()}
                    disabled={isBusy}
                    activeOpacity={0.65}
                    accessibilityRole="button"
                    accessibilityLabel={installed.enabled ? 'Pausar fonte' : 'Reativar fonte'}
                    testID="extension-toggle-enabled-btn"
                  >
                    <Power
                      color={installed.enabled ? theme.colors.warning : '#4ADE80'}
                      size={20}
                    />
                    <Text style={styles.manageRowText}>
                      {installed.enabled ? 'Pausar fonte' : 'Reativar fonte'}
                    </Text>
                  </TouchableOpacity>

                  <TouchableOpacity
                    style={styles.manageRowItem}
                    onPress={() => void handleCheckUpdate()}
                    disabled={isBusy}
                    activeOpacity={0.65}
                    accessibilityRole="button"
                    accessibilityLabel="Procurar atualização"
                    testID="extension-check-update-btn"
                  >
                    {isCheckingUpdate ? (
                      <ActivityIndicator color="#FFFFFF" size="small" />
                    ) : (
                      <RefreshCw color="#E4E4E7" size={20} />
                    )}
                    <Text style={styles.manageRowText}>Procurar atualização</Text>
                  </TouchableOpacity>

                  <TouchableOpacity
                    style={styles.manageRowItem}
                    onPress={openReplaceConfirm}
                    disabled={isBusy}
                    activeOpacity={0.65}
                    accessibilityRole="button"
                    accessibilityLabel="Trocar de fonte"
                    testID="extension-replace-btn"
                  >
                    <Plug color="#E4E4E7" size={20} />
                    <Text style={styles.manageRowText}>Trocar de fonte</Text>
                  </TouchableOpacity>

                  <TouchableOpacity
                    style={styles.manageRowItem}
                    onPress={openUninstallConfirm}
                    disabled={isBusy}
                    activeOpacity={0.65}
                    accessibilityRole="button"
                    accessibilityLabel="Remover fonte"
                    testID="extension-uninstall-btn"
                  >
                    <Trash2 color={theme.colors.danger} size={20} />
                    <Text style={[styles.manageRowText, styles.dangerBtnText]}>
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
                      testID="extension-replace-back-btn"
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
          </>
        ) : null}

        {confirmDialog !== 'closed' && installed ? (
          <KeyboardAvoidingView
            style={styles.confirmOverlay}
            behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
            testID={
              confirmDialog === 'replace_warning' || confirmDialog === 'replace_phrase'
                ? 'extension-replace-confirm-modal'
                : 'extension-uninstall-confirm-modal'
            }
          >
            <TouchableOpacity
              style={styles.confirmBackdrop}
              activeOpacity={1}
              onPress={() => {
                if (!isBusy) closeConfirmDialog();
              }}
              accessibilityRole="button"
              accessibilityLabel="Fechar confirmação"
            />
            <View style={styles.confirmCard}>
              <View style={styles.confirmHeader}>
                <Text style={styles.confirmTitle}>
                  {confirmDialog === 'replace_warning'
                    ? 'Trocar de fonte?'
                    : confirmDialog === 'replace_phrase'
                      ? 'Confirmar troca'
                      : confirmDialog === 'uninstall_warning'
                        ? 'Remover fonte?'
                        : 'Confirmar remoção'}
                </Text>
                <TouchableOpacity
                  style={styles.confirmCloseBtn}
                  onPress={closeConfirmDialog}
                  disabled={isBusy}
                  accessibilityRole="button"
                  accessibilityLabel="Fechar confirmação"
                >
                  <X color="#AAAAAA" size={18} />
                </TouchableOpacity>
              </View>

              {confirmDialog === 'replace_warning' ? (
                <>
                  <Text style={styles.confirmBody}>
                    Ao trocar para outra fonte, faixas salvas nas suas playlists podem ficar
                    indisponíveis, ser perdidas ou deixar de corresponder.
                  </Text>
                  <Text style={styles.confirmSubBody}>
                    Músicas baixadas e arquivos locais não são afetados.
                  </Text>

                  <View style={styles.confirmActionsRow}>
                    <TouchableOpacity
                      style={styles.confirmCancelBtn}
                      onPress={closeConfirmDialog}
                      disabled={isBusy}
                      accessibilityRole="button"
                      accessibilityLabel="Cancelar"
                      testID="extension-replace-cancel-btn"
                    >
                      <Text style={styles.confirmCancelBtnText}>Cancelar</Text>
                    </TouchableOpacity>
                    <TouchableOpacity
                      style={[styles.confirmContinueBtn, isBusy && styles.btnDisabled]}
                      onPress={() => {
                        setConfirmPhrase('');
                        setConfirmDialog('replace_phrase');
                      }}
                      disabled={isBusy}
                      accessibilityRole="button"
                      accessibilityLabel="Continuar troca de fonte"
                      testID="extension-replace-continue-btn"
                    >
                      <Text style={styles.confirmContinueBtnText}>Continuar</Text>
                    </TouchableOpacity>
                  </View>
                </>
              ) : confirmDialog === 'replace_phrase' ? (
                <>
                  <Text style={styles.confirmBody}>
                    Digite <Text style={styles.confirmHighlight}>{REPLACE_CONFIRM_PHRASE}</Text>{' '}
                    para trocar{' '}
                    <Text style={styles.confirmHighlight}>{installed.manifest.name}</Text>.
                  </Text>

                  <MaterialTextInput
                    label="Frase de confirmação"
                    placeholder={REPLACE_CONFIRM_PHRASE}
                    value={confirmPhrase}
                    onChangeText={setConfirmPhrase}
                    autoCapitalize="none"
                    autoCorrect={false}
                    testID="extension-replace-phrase-input"
                  />

                  <View style={styles.confirmActionsRow}>
                    <TouchableOpacity
                      style={styles.confirmCancelBtn}
                      onPress={closeConfirmDialog}
                      disabled={isBusy}
                      accessibilityRole="button"
                      accessibilityLabel="Cancelar"
                      testID="extension-replace-cancel-btn"
                    >
                      <Text style={styles.confirmCancelBtnText}>Cancelar</Text>
                    </TouchableOpacity>
                    <TouchableOpacity
                      style={[
                        styles.confirmContinueBtn,
                        (!isConfirmPhraseValid || isBusy) && styles.confirmBtnDisabled,
                      ]}
                      onPress={() => {
                        if (!isConfirmPhraseValid || isBusy) return;
                        closeConfirmDialog();
                        setShowReplaceInput(true);
                        setShowTechDetails(false);
                      }}
                      disabled={!isConfirmPhraseValid || isBusy}
                      accessibilityRole="button"
                      accessibilityLabel="Confirmar troca de fonte"
                      testID="extension-replace-confirm-btn"
                    >
                      <Text style={styles.confirmContinueBtnText}>Trocar fonte</Text>
                    </TouchableOpacity>
                  </View>
                </>
              ) : confirmDialog === 'uninstall_warning' ? (
                <>
                  <Text style={styles.confirmBody}>
                    Faixas salvas nas suas playlists podem ficar indisponíveis ou ser perdidas se
                    você trocar de fonte depois.
                  </Text>
                  <Text style={styles.confirmSubBody}>
                    Músicas baixadas e arquivos locais não são afetados.
                  </Text>

                  <View style={styles.confirmActionsRow}>
                    <TouchableOpacity
                      style={styles.confirmCancelBtn}
                      onPress={closeConfirmDialog}
                      disabled={isBusy}
                      accessibilityRole="button"
                      accessibilityLabel="Cancelar"
                      testID="extension-uninstall-cancel-btn"
                    >
                      <Text style={styles.confirmCancelBtnText}>Cancelar</Text>
                    </TouchableOpacity>
                    <TouchableOpacity
                      style={[styles.confirmContinueBtn, isBusy && styles.btnDisabled]}
                      onPress={() => {
                        setConfirmPhrase('');
                        setConfirmDialog('uninstall_phrase');
                      }}
                      disabled={isBusy}
                      accessibilityRole="button"
                      accessibilityLabel="Continuar remoção"
                      testID="extension-uninstall-continue-btn"
                    >
                      <Text style={styles.confirmContinueBtnText}>Continuar</Text>
                    </TouchableOpacity>
                  </View>
                </>
              ) : (
                <>
                  <Text style={styles.confirmBody}>
                    Digite <Text style={styles.confirmHighlight}>{UNINSTALL_CONFIRM_PHRASE}</Text>{' '}
                    para remover{' '}
                    <Text style={styles.confirmHighlight}>{installed.manifest.name}</Text>.
                  </Text>

                  <MaterialTextInput
                    label="Frase de confirmação"
                    placeholder={UNINSTALL_CONFIRM_PHRASE}
                    value={confirmPhrase}
                    onChangeText={setConfirmPhrase}
                    autoCapitalize="none"
                    autoCorrect={false}
                    testID="extension-uninstall-phrase-input"
                  />

                  <View style={styles.confirmActionsRow}>
                    <TouchableOpacity
                      style={styles.confirmCancelBtn}
                      onPress={closeConfirmDialog}
                      disabled={isBusy}
                      accessibilityRole="button"
                      accessibilityLabel="Cancelar"
                      testID="extension-uninstall-cancel-btn"
                    >
                      <Text style={styles.confirmCancelBtnText}>Cancelar</Text>
                    </TouchableOpacity>
                    <TouchableOpacity
                      style={[
                        styles.confirmDangerBtn,
                        (!isConfirmPhraseValid || isBusy) && styles.confirmBtnDisabled,
                      ]}
                      onPress={() => void handleUninstall()}
                      disabled={!isConfirmPhraseValid || isBusy}
                      accessibilityRole="button"
                      accessibilityLabel="Confirmar remoção da fonte"
                      testID="extension-uninstall-confirm-btn"
                    >
                      {isMutating ? (
                        <ActivityIndicator color={theme.colors.danger} size="small" />
                      ) : (
                        <Text style={styles.confirmDangerBtnText}>Remover fonte</Text>
                      )}
                    </TouchableOpacity>
                  </View>
                </>
              )}
            </View>
          </KeyboardAvoidingView>
        ) : null}

        {installedSuccessName ? (
          <View style={styles.confirmOverlay} testID="extension-install-success-modal">
            <TouchableOpacity
              style={styles.confirmBackdrop}
              activeOpacity={1}
              onPress={handleFinishInstallSuccess}
              accessibilityRole="button"
              accessibilityLabel="Fechar aviso de sucesso"
            />
            <View style={styles.confirmCard}>
              <View style={styles.successHeader}>
                <CheckCircle2 color="#4ADE80" size={22} />
                <Text style={styles.confirmTitle}>Tudo pronto!</Text>
              </View>

              <Text style={styles.confirmBody}>
                A fonte <Text style={styles.confirmHighlight}>{installedSuccessName}</Text> foi
                conectada ao Sonary.
              </Text>
              <Text style={styles.confirmSubBody}>
                Agora você já pode buscar, ouvir e baixar suas músicas online normalmente.
              </Text>

              <View style={styles.confirmActionsRow}>
                <TouchableOpacity
                  style={styles.confirmContinueBtn}
                  onPress={handleFinishInstallSuccess}
                  activeOpacity={0.8}
                  accessibilityRole="button"
                  accessibilityLabel="Começar a ouvir"
                  testID="extension-install-success-btn"
                >
                  <Text style={styles.confirmContinueBtnText}>Começar a ouvir</Text>
                </TouchableOpacity>
              </View>
            </View>
          </View>
        ) : null}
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
    backgroundColor: theme.colors.card,
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    borderTopWidth: 1,
    borderColor: theme.colors.borderSubtle,
    maxHeight: '88%',
    marginBottom: -72,
    paddingBottom: 92,
  },
  handleZone: {
    alignItems: 'center',
    paddingVertical: 10,
  },
  handleBar: {
    width: 36,
    height: 4,
    borderRadius: 2,
    backgroundColor: 'rgba(255, 255, 255, 0.22)',
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 20,
    paddingTop: 2,
    paddingBottom: 8,
    gap: 10,
  },
  headerIconBtn: {
    width: 32,
    height: 32,
    borderRadius: 16,
    alignItems: 'center',
    justifyContent: 'center',
  },
  headerTitleCol: {
    flex: 1,
  },
  headerTitle: {
    color: '#FFFFFF',
    fontSize: 19,
    fontWeight: '700',
  },
  headerSubtitle: {
    color: theme.colors.textSecondary,
    fontSize: 12.5,
    marginTop: 2,
  },
  scroll: {
    maxHeight: 540,
  },
  scrollContent: {
    paddingHorizontal: 20,
    paddingTop: 10,
    paddingBottom: 24,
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
  reviewImportHostsBox: {
    marginTop: 4,
    paddingTop: 8,
    borderTopWidth: 1,
    borderTopColor: 'rgba(255, 255, 255, 0.06)',
    gap: 6,
  },
  installedImportHostsBox: {
    backgroundColor: '#161619',
    borderRadius: 12,
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.06)',
    padding: 12,
    gap: 6,
  },
  reviewImportHostsTitle: {
    color: '#D4D4D8',
    fontSize: 12,
    lineHeight: 17,
    fontWeight: '500',
  },
  importHostsSection: {
    marginTop: 6,
    paddingTop: 8,
    borderTopWidth: 1,
    borderTopColor: 'rgba(255, 255, 255, 0.06)',
    gap: 4,
  },
  importHostsNote: {
    color: '#AAAAAA',
    fontSize: 11.5,
    lineHeight: 16,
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
  installedSection: {
    gap: 14,
  },
  installedIdentityRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 14,
  },
  installedEmblem: {
    width: 48,
    height: 48,
    borderRadius: 24,
    backgroundColor: theme.colors.elevated,
    borderWidth: 1,
    borderColor: theme.colors.borderSubtle,
    alignItems: 'center',
    justifyContent: 'center',
  },
  installedIdentityCol: {
    flex: 1,
    gap: 2,
  },
  installedName: {
    color: '#FFFFFF',
    fontSize: 18,
    fontWeight: '700',
  },
  installedMeta: {
    color: theme.colors.textSecondary,
    fontSize: 13.5,
  },
  installedStatusText: {
    fontWeight: '600',
  },
  installedDesc: {
    color: '#D4D4D8',
    fontSize: 14,
    lineHeight: 21,
  },
  inlineAccordionWrap: {
    gap: 10,
  },
  inlineAccordionHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'flex-start',
    gap: 6,
    paddingVertical: 2,
  },
  inlineAccordionTitle: {
    color: '#FFFFFF',
    fontSize: 13.5,
    fontWeight: '700',
  },
  inlineAccordionBody: {
    backgroundColor: theme.colors.elevated,
    borderRadius: 12,
    padding: 13,
    gap: 8,
    borderWidth: 1,
    borderColor: theme.colors.borderSubtle,
  },
  sectionDivider: {
    height: 1,
    backgroundColor: theme.colors.borderSubtle,
    marginVertical: 4,
  },
  manageSectionTitle: {
    color: '#FFFFFF',
    fontSize: 17,
    fontWeight: '700',
  },
  manageList: {
    gap: 2,
  },
  manageRowItem: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 16,
    paddingVertical: 13,
  },
  manageRowText: {
    color: '#FFFFFF',
    fontSize: 15,
    fontWeight: '500',
  },
  dangerBtnText: {
    color: theme.colors.danger,
  },
  confirmOverlay: {
    ...StyleSheet.absoluteFillObject,
    justifyContent: 'center',
    alignItems: 'center',
    paddingHorizontal: 20,
    zIndex: 20,
  },
  confirmBackdrop: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: 'rgba(0, 0, 0, 0.8)',
  },
  confirmCard: {
    width: '100%',
    maxWidth: 380,
    backgroundColor: theme.colors.card,
    borderRadius: 18,
    borderWidth: 1,
    borderColor: theme.colors.borderSubtle,
    padding: 20,
    gap: 12,
  },
  confirmHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 2,
  },
  successHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    marginBottom: 2,
  },
  confirmTitle: {
    flex: 1,
    color: '#FFFFFF',
    fontSize: 18,
    fontWeight: '700',
  },
  confirmCloseBtn: {
    padding: 4,
  },
  confirmBody: {
    color: '#D4D4D8',
    fontSize: 14,
    lineHeight: 20,
  },
  confirmSubBody: {
    color: theme.colors.textSecondary,
    fontSize: 12.5,
    lineHeight: 18,
  },
  confirmHighlight: {
    color: '#FFFFFF',
    fontWeight: '600',
  },
  confirmActionsRow: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    alignItems: 'center',
    gap: 10,
    marginTop: 8,
  },
  confirmCancelBtn: {
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
  confirmCancelBtnText: {
    color: theme.colors.textSecondary,
    fontSize: 14,
    fontWeight: '600',
  },
  confirmContinueBtn: {
    backgroundColor: '#FFFFFF',
    borderRadius: 22,
    paddingHorizontal: 22,
    paddingVertical: 10,
    minWidth: 104,
    alignItems: 'center',
    justifyContent: 'center',
  },
  confirmContinueBtnText: {
    color: '#030303',
    fontSize: 14,
    fontWeight: '700',
  },
  confirmDangerBtn: {
    backgroundColor: 'rgba(255, 78, 69, 0.14)',
    borderWidth: 1,
    borderColor: 'rgba(255, 78, 69, 0.35)',
    borderRadius: 22,
    paddingHorizontal: 20,
    paddingVertical: 10,
    minWidth: 128,
    alignItems: 'center',
    justifyContent: 'center',
  },
  confirmBtnDisabled: {
    opacity: 0.4,
  },
  confirmDangerBtnText: {
    color: theme.colors.danger,
    fontSize: 14,
    fontWeight: '700',
  },
});
