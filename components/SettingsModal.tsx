import React, { useCallback, useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Animated,
  Image,
  Keyboard,
  KeyboardAvoidingView,
  Modal,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  useWindowDimensions,
  View,
} from 'react-native';
import {
  AlertTriangle,
  Check,
  ChevronRight,
  Code2,
  KeyRound,
  LogOut,
  Play,
  Settings,
  SkipBack,
  SkipForward,
  Trash2,
  X,
} from 'lucide-react-native';
import {
  AuthApiError,
  deleteCurrentAccount,
  signOutAccount,
  useAuthState,
  UserPlan,
} from '../services/auth';
import { useIsOffline } from '../services/networkStatus';
import {
  disableDevMode,
  enableDevModeWithPasskey,
  useDevMode,
} from '../services/devMode';
import {
  PlayerButtonStyle,
  setPlayerButtonStyle,
  usePlayerButtonStyle,
} from '../services/playerButtonStyle';
import { useBackModalLock } from '../services/backNavigation';
import { MaterialTextInput } from './MaterialTextInput';
import { useBottomSheetController } from './sheetMotion';
import { ToastVariant } from './ToastBanner';
import { theme } from '../theme';

export interface SettingsModalProps {
  visible: boolean;
  onClose: () => void;
  onOpenDevMenu?: () => void;
  onShowToast?: (message: string, variant?: ToastVariant) => void;
}

function getUserInitials(name: string | null | undefined, email: string): string {
  const source = (name || '').trim() || email.split('@')[0] || 'S';
  const parts = source.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
  }
  return source.slice(0, 2).toUpperCase();
}

function getPlanLabel(plan: UserPlan): string {
  if (plan === 'pro') return 'Pro';
  if (plan === 'beta') return 'Beta';
  return 'Free';
}

/**
 * Bottom sheet de Configurações do aplicativo.
 * Gerencia a feature flag em runtime do Modo Desenvolvedor protegida por chave inline.
 */
export const SettingsModal: React.FC<SettingsModalProps> = ({
  visible,
  onClose,
  onOpenDevMenu,
  onShowToast,
}) => {
  useBackModalLock(visible);
  const authState = useAuthState();
  const isOffline = useIsOffline();
  const isDevMode = useDevMode();
  const playerButtonStyle = usePlayerButtonStyle();
  const { height: windowHeight } = useWindowDimensions();

  const [isPromptingPasskey, setIsPromptingPasskey] = useState(false);
  const [passkey, setPasskey] = useState('');
  const [passkeyError, setPasskeyError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isAccountActionBusy, setIsAccountActionBusy] = useState(false);
  const [isConfirmingLogout, setIsConfirmingLogout] = useState(false);
  const [isConfirmingDelete, setIsConfirmingDelete] = useState(false);
  const [accountError, setAccountError] = useState<string | null>(null);
  const [keyboardHeight, setKeyboardHeight] = useState(0);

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
    initialOffset: 380,
    dismissOffset: 440,
  });

  useEffect(() => {
    if (!visible) {
      setIsPromptingPasskey(false);
      setPasskey('');
      setPasskeyError(null);
      setIsSubmitting(false);
      setIsAccountActionBusy(false);
      setIsConfirmingLogout(false);
      setIsConfirmingDelete(false);
      setAccountError(null);
      setKeyboardHeight(0);
      return;
    }

    const showEvent = Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow';
    const hideEvent = Platform.OS === 'ios' ? 'keyboardWillHide' : 'keyboardDidHide';
    const showSub = Keyboard?.addListener?.(showEvent, (event: any) => {
      const h = event?.endCoordinates?.height;
      setKeyboardHeight(typeof h === 'number' && h > 0 ? h : 0);
    });
    const hideSub = Keyboard?.addListener?.(hideEvent, () => {
      setKeyboardHeight(0);
    });

    return () => {
      showSub?.remove?.();
      hideSub?.remove?.();
    };
  }, [visible]);

  const handleDismiss = useCallback(
    (afterDismiss?: () => void) => {
      Keyboard?.dismiss?.();
      dismissSheet(afterDismiss);
    },
    [dismissSheet]
  );

  const handleSelectPlayerButtonStyle = useCallback(
    async (nextStyle: PlayerButtonStyle) => {
      if (nextStyle === playerButtonStyle) return;
      try {
        await setPlayerButtonStyle(nextStyle);
      } catch {
        onShowToast?.('Não foi possível salvar o estilo dos botões.', 'error');
      }
    },
    [onShowToast, playerButtonStyle]
  );

  const handleToggleDevMode = useCallback(async () => {
    if (isSubmitting) return;

    if (isDevMode) {
      setIsSubmitting(true);
      try {
        await disableDevMode();
        setIsPromptingPasskey(false);
        setPasskey('');
        setPasskeyError(null);
        onShowToast?.('Modo Desenvolvedor desativado', 'info');
      } catch {
        onShowToast?.('Não foi possível desativar o Modo Desenvolvedor.', 'error');
      } finally {
        setIsSubmitting(false);
      }
      return;
    }

    setPasskey('');
    setPasskeyError(null);
    setIsPromptingPasskey((prev) => !prev);
  }, [isDevMode, isSubmitting, onShowToast]);

  const handleCancelPasskey = useCallback(() => {
    Keyboard?.dismiss?.();
    setIsPromptingPasskey(false);
    setPasskey('');
    setPasskeyError(null);
  }, []);

  const handleConfirmPasskey = useCallback(async () => {
    if (isSubmitting) return;
    setIsSubmitting(true);
    try {
      const unlocked = await enableDevModeWithPasskey(passkey);
      if (!unlocked) {
        setPasskeyError('Chave incorreta. Tente novamente.');
        return;
      }
      Keyboard?.dismiss?.();
      setIsPromptingPasskey(false);
      setPasskey('');
      setPasskeyError(null);
      onShowToast?.('Modo Desenvolvedor ativado', 'success');
    } catch {
      setPasskeyError('Não foi possível ativar o Modo Desenvolvedor.');
    } finally {
      setIsSubmitting(false);
    }
  }, [isSubmitting, onShowToast, passkey]);

  const handleConfirmLogout = useCallback(async () => {
    if (isAccountActionBusy) return;
    setAccountError(null);
    setIsAccountActionBusy(true);
    try {
      await signOutAccount();
      setIsConfirmingLogout(false);
      handleDismiss();
      onShowToast?.('Você saiu da sua conta.', 'info');
    } catch {
      setAccountError('Não foi possível sair da conta agora. Tente novamente.');
    } finally {
      setIsAccountActionBusy(false);
    }
  }, [handleDismiss, isAccountActionBusy, onShowToast]);

  const handleConfirmDeleteAccount = useCallback(async () => {
    if (isAccountActionBusy) return;
    setAccountError(null);
    setIsAccountActionBusy(true);
    try {
      await deleteCurrentAccount();
      setIsConfirmingDelete(false);
      handleDismiss();
      onShowToast?.('Sua conta foi excluída.', 'info');
    } catch (err) {
      const message =
        err instanceof AuthApiError
          ? err.message
          : 'Não foi possível excluir sua conta. Verifique sua conexão e tente novamente.';
      setAccountError(message);
    } finally {
      setIsAccountActionBusy(false);
    }
  }, [handleDismiss, isAccountActionBusy, onShowToast]);

  const handleRequestClose = useCallback(() => {
    if (isSubmitting || isAccountActionBusy) return;
    if (isConfirmingLogout) {
      setIsConfirmingLogout(false);
      setAccountError(null);
      return;
    }
    if (isConfirmingDelete) {
      setIsConfirmingDelete(false);
      setAccountError(null);
      return;
    }
    if (!isDevMode && isPromptingPasskey) {
      handleCancelPasskey();
      return;
    }
    handleDismiss();
  }, [
    handleCancelPasskey,
    handleDismiss,
    isAccountActionBusy,
    isConfirmingDelete,
    isConfirmingLogout,
    isDevMode,
    isPromptingPasskey,
    isSubmitting,
  ]);

  if (!visible) return null;

  return (
    <Modal
      visible={visible}
      transparent
      statusBarTranslucent={true}
      hardwareAccelerated={true}
      animationType="none"
      onShow={onModalShow}
      onRequestClose={handleRequestClose}
    >
      <Animated.View style={[styles.modalRoot, { opacity: backdropOpacity }]}>
        <TouchableOpacity
          style={styles.backdropScrim}
          activeOpacity={1}
          onPress={() => handleDismiss()}
          accessibilityRole="button"
          accessibilityLabel="Fechar configurações ao tocar fora"
        />
        <KeyboardAvoidingView
          behavior={Platform.OS === 'ios' ? 'padding' : undefined}
          pointerEvents="box-none"
          style={[
            styles.keyboardWrapper,
            Platform.OS === 'android' && keyboardHeight > 0 && { paddingBottom: keyboardHeight },
          ]}
        >
          <Animated.View
            onLayout={onSheetLayout}
            renderToHardwareTextureAndroid
            style={[
              styles.container,
              keyboardHeight > 0 && {
                maxHeight: Math.max(260, windowHeight - keyboardHeight - 40),
                marginBottom: 0,
                paddingBottom: 16,
              },
              { transform: [{ translateY }] },
            ]}
            testID="settings-modal-sheet"
          >
              <View
                style={styles.dragArea}
                {...panResponder.panHandlers}
                accessibilityRole="adjustable"
                accessibilityLabel="Arraste para baixo para recolher configurações"
              >
                <View style={styles.dragHandle} />
              </View>

              <View style={styles.header}>
                <View style={styles.headerIconBox}>
                  <Settings color="#FFFFFF" size={20} />
                </View>
                <View style={styles.headerInfo} {...panResponder.panHandlers}>
                  <Text style={styles.headerTitle} numberOfLines={1}>
                    Configurações
                  </Text>
                  <Text style={styles.headerSubtitle} numberOfLines={1}>
                    Preferências do aplicativo
                  </Text>
                </View>
                <TouchableOpacity
                  style={styles.closeBtn}
                  onPress={() => handleDismiss()}
                  hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
                  accessibilityRole="button"
                  accessibilityLabel="Fechar configurações"
                >
                  <X color="#FFFFFF" size={20} />
                </TouchableOpacity>
              </View>

              <View style={styles.divider} />

              <ScrollView
                style={styles.bodyScroll}
                contentContainerStyle={styles.bodyContent}
                showsVerticalScrollIndicator={false}
                keyboardShouldPersistTaps="handled"
              >
                {authState.status === 'authenticated' ? (
                  <>
                    <Text style={styles.sectionLabel}>CONTA</Text>

                    <View style={styles.settingCard} testID="settings-account-card">
                      <View style={styles.accountHeaderRow}>
                        {authState.user?.avatarUrl ? (
                          <Image
                            source={{ uri: authState.user.avatarUrl }}
                            style={styles.accountAvatar}
                            testID="settings-account-avatar"
                          />
                        ) : (
                          <View
                            style={styles.accountAvatarFallback}
                            testID="settings-account-initials"
                          >
                            <Text style={styles.accountAvatarInitials}>
                              {getUserInitials(
                                authState.user?.name,
                                authState.user?.email || 'Sonary'
                              )}
                            </Text>
                          </View>
                        )}

                        <View style={styles.accountMeta}>
                          <View style={styles.accountNameRow}>
                            <Text style={styles.accountName} numberOfLines={1}>
                              {authState.user?.name ||
                                authState.user?.email?.split('@')[0] ||
                                'Conta conectada'}
                            </Text>
                            {authState.user ? (
                              <View
                                style={[
                                  styles.planBadge,
                                  authState.user.plan === 'pro' && styles.planBadgePro,
                                  authState.user.plan === 'beta' && styles.planBadgeBeta,
                                ]}
                                testID="settings-account-plan-badge"
                              >
                                <Text
                                  style={[
                                    styles.planBadgeText,
                                    authState.user.plan === 'pro' && styles.planBadgeTextPro,
                                    authState.user.plan === 'beta' && styles.planBadgeTextBeta,
                                  ]}
                                >
                                  {getPlanLabel(authState.user.plan)}
                                </Text>
                              </View>
                            ) : null}
                          </View>
                          <Text style={styles.accountEmail} numberOfLines={1}>
                            {authState.user?.email || 'Sincronizará quando houver internet'}
                          </Text>
                        </View>
                      </View>

                      {accountError ? (
                        <Text style={styles.accountErrorText} testID="settings-account-error">
                          {accountError}
                        </Text>
                      ) : null}

                      {isConfirmingLogout ? (
                        <View
                          style={styles.deleteConfirmBox}
                          testID="settings-logout-confirm-box"
                        >
                          <View style={styles.deleteConfirmHeader}>
                            <AlertTriangle color={isOffline ? '#FFC107' : '#FF4E45'} size={16} />
                            <Text style={styles.deleteConfirmTitle}>Sair da conta?</Text>
                          </View>
                          <Text style={styles.deleteConfirmBody}>
                            {isOffline
                              ? 'Você está sem internet. Se sair agora, precisará de conexão para entrar novamente. Suas músicas baixadas e playlists continuam salvas neste aparelho.'
                              : 'Deseja sair da sua conta? Suas músicas baixadas e playlists continuam salvas neste aparelho.'}
                          </Text>
                          <View style={styles.passkeyActions}>
                            <TouchableOpacity
                              style={styles.cancelBtn}
                              onPress={() => {
                                setIsConfirmingLogout(false);
                                setAccountError(null);
                              }}
                              disabled={isAccountActionBusy}
                              activeOpacity={0.75}
                              accessibilityRole="button"
                              accessibilityLabel="Cancelar saída da conta"
                              testID="settings-logout-cancel-btn"
                            >
                              <Text style={styles.cancelBtnText}>Cancelar</Text>
                            </TouchableOpacity>
                            <TouchableOpacity
                              style={styles.deleteConfirmBtn}
                              onPress={() => void handleConfirmLogout()}
                              disabled={isAccountActionBusy}
                              activeOpacity={0.85}
                              accessibilityRole="button"
                              accessibilityLabel="Confirmar saída da conta"
                              testID="settings-logout-confirm-btn"
                            >
                              {isAccountActionBusy ? (
                                <ActivityIndicator size="small" color="#FFFFFF" />
                              ) : (
                                <Text style={styles.deleteConfirmBtnText}>Sair da conta</Text>
                              )}
                            </TouchableOpacity>
                          </View>
                        </View>
                      ) : isConfirmingDelete ? (
                        <View
                          style={styles.deleteConfirmBox}
                          testID="settings-delete-confirm-box"
                        >
                          <View style={styles.deleteConfirmHeader}>
                            <AlertTriangle color="#FF4E45" size={16} />
                            <Text style={styles.deleteConfirmTitle}>Excluir conta permanentemente?</Text>
                          </View>
                          <Text style={styles.deleteConfirmBody}>
                            Sua conta e seu histórico de acesso serão apagados permanentemente dos
                            nossos servidores. Suas músicas baixadas e playlists continuam salvas
                            neste aparelho.
                          </Text>
                          <View style={styles.passkeyActions}>
                            <TouchableOpacity
                              style={styles.cancelBtn}
                              onPress={() => {
                                setIsConfirmingDelete(false);
                                setAccountError(null);
                              }}
                              disabled={isAccountActionBusy}
                              activeOpacity={0.75}
                              accessibilityRole="button"
                              accessibilityLabel="Cancelar exclusão da conta"
                              testID="settings-delete-cancel-btn"
                            >
                              <Text style={styles.cancelBtnText}>Cancelar</Text>
                            </TouchableOpacity>
                            <TouchableOpacity
                              style={styles.deleteConfirmBtn}
                              onPress={() => void handleConfirmDeleteAccount()}
                              disabled={isAccountActionBusy}
                              activeOpacity={0.85}
                              accessibilityRole="button"
                              accessibilityLabel="Confirmar exclusão permanente da conta"
                              testID="settings-delete-confirm-btn"
                            >
                              {isAccountActionBusy ? (
                                <ActivityIndicator size="small" color="#FFFFFF" />
                              ) : (
                                <Text style={styles.deleteConfirmBtnText}>Excluir conta</Text>
                              )}
                            </TouchableOpacity>
                          </View>
                        </View>
                      ) : (
                        <View style={styles.accountActionsRow}>
                          <TouchableOpacity
                            style={styles.accountLogoutBtn}
                            onPress={() => {
                              setAccountError(null);
                              setIsConfirmingLogout(true);
                            }}
                            disabled={isAccountActionBusy}
                            activeOpacity={0.75}
                            accessibilityRole="button"
                            accessibilityLabel="Sair da conta"
                            testID="settings-logout-btn"
                          >
                            <LogOut color="#D4D4D8" size={15} />
                            <Text style={styles.accountLogoutText}>Sair da conta</Text>
                          </TouchableOpacity>

                          <TouchableOpacity
                            style={styles.accountDeleteBtn}
                            onPress={() => {
                              setAccountError(null);
                              setIsConfirmingDelete(true);
                            }}
                            disabled={isAccountActionBusy}
                            activeOpacity={0.75}
                            accessibilityRole="button"
                            accessibilityLabel="Excluir conta"
                            testID="settings-delete-account-btn"
                          >
                            <Trash2 color="#FF4E45" size={15} />
                            <Text style={styles.accountDeleteText}>Excluir conta</Text>
                          </TouchableOpacity>
                        </View>
                      )}
                    </View>
                  </>
                ) : null}

                <Text
                  style={[
                    styles.sectionLabel,
                    authState.status === 'authenticated' && styles.sectionLabelSpaced,
                  ]}
                >
                  APARÊNCIA
                </Text>

                <View style={[styles.settingCard, styles.appearanceCard]}>
                  <Text style={styles.settingTitle}>Botões do player</Text>
                  <Text style={styles.settingSubtitle}>
                    Escolha o visual dos controles de reprodução
                  </Text>

                  <View style={styles.styleOptionsRow} accessibilityRole="radiogroup">
                    {(
                      [
                        {
                          id: 'outline' as const,
                          label: 'Contornado',
                          testID: 'settings-player-style-outline',
                        },
                        {
                          id: 'filled' as const,
                          label: 'Preenchido',
                          testID: 'settings-player-style-filled',
                        },
                      ]
                    ).map((option) => {
                      const isSelected = playerButtonStyle === option.id;
                      const isOutline = option.id === 'outline';
                      return (
                        <TouchableOpacity
                          key={option.id}
                          style={[
                            styles.styleOptionCard,
                            isSelected && styles.styleOptionCardSelected,
                          ]}
                          onPress={() => void handleSelectPlayerButtonStyle(option.id)}
                          activeOpacity={0.8}
                          accessibilityRole="radio"
                          accessibilityLabel={`Estilo ${option.label}`}
                          accessibilityState={{ selected: isSelected, checked: isSelected }}
                          testID={option.testID}
                        >
                          <View style={styles.stylePreviewRow}>
                            <SkipBack
                              color="#FFFFFF"
                              size={16}
                              fill={isOutline ? 'none' : '#FFFFFF'}
                              strokeWidth={isOutline ? 1.75 : 2}
                            />
                            <View
                              style={[
                                styles.stylePreviewPlayCircle,
                                isOutline
                                  ? styles.stylePreviewPlayCircleOutline
                                  : styles.stylePreviewPlayCircleFilled,
                              ]}
                            >
                              <Play
                                color={isOutline ? '#FFFFFF' : '#030303'}
                                fill={isOutline ? 'none' : '#030303'}
                                size={15}
                                strokeWidth={isOutline ? 1.75 : 2}
                                style={{ marginLeft: 1.5 }}
                              />
                            </View>
                            <SkipForward
                              color="#FFFFFF"
                              size={16}
                              fill={isOutline ? 'none' : '#FFFFFF'}
                              strokeWidth={isOutline ? 1.75 : 2}
                            />
                          </View>

                          <View style={styles.styleOptionFooter}>
                            <Text
                              style={[
                                styles.styleOptionLabel,
                                isSelected && styles.styleOptionLabelSelected,
                              ]}
                            >
                              {option.label}
                            </Text>
                            {isSelected && (
                              <View style={styles.styleOptionCheck}>
                                <Check color="#FFFFFF" size={11} strokeWidth={3} />
                              </View>
                            )}
                          </View>
                        </TouchableOpacity>
                      );
                    })}
                  </View>
                </View>

                <Text style={[styles.sectionLabel, styles.sectionLabelSpaced]}>AVANÇADO</Text>

                <View style={styles.settingCard}>
                  <View style={styles.settingRow}>
                    <View
                      style={[
                        styles.settingIconBox,
                        isDevMode && styles.settingIconBoxActive,
                      ]}
                    >
                      <Code2
                        color={isDevMode ? '#FF4E45' : '#D4D4D8'}
                        size={18}
                      />
                    </View>

                    <View style={styles.settingMeta}>
                      <Text style={styles.settingTitle}>Modo Desenvolvedor</Text>
                      <Text style={styles.settingSubtitle}>
                        {isDevMode
                          ? 'Ativo — ferramentas de teste liberadas'
                          : 'Libera diagnóstico, cache e simulações'}
                      </Text>
                    </View>

                    <TouchableOpacity
                      style={[
                        styles.toggleTrack,
                        isDevMode && styles.toggleTrackActive,
                      ]}
                      onPress={() => void handleToggleDevMode()}
                      disabled={isSubmitting}
                      activeOpacity={0.8}
                      hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                      accessibilityRole="switch"
                      accessibilityLabel="Alternar Modo Desenvolvedor"
                      accessibilityState={{ checked: isDevMode }}
                      testID="settings-dev-mode-toggle"
                    >
                      <View
                        style={[
                          styles.toggleThumb,
                          isDevMode && styles.toggleThumbActive,
                        ]}
                      />
                    </TouchableOpacity>
                  </View>

                  {!isDevMode && isPromptingPasskey && (
                    <View style={styles.passkeyBox} testID="settings-dev-passkey-box">
                      <MaterialTextInput
                        label="Chave de acesso"
                        value={passkey}
                        onChangeText={(text) => {
                          setPasskey(text);
                          if (passkeyError) setPasskeyError(null);
                        }}
                        placeholder="Digite a chave"
                        secureTextEntry={true}
                        autoCapitalize="none"
                        autoCorrect={false}
                        returnKeyType="done"
                        onSubmitEditing={() => void handleConfirmPasskey()}
                        editable={!isSubmitting}
                        leftAccessory={
                          <KeyRound color="#8E8E93" size={15} />
                        }
                        accessibilityLabel="Chave de acesso do Modo Desenvolvedor"
                        testID="settings-dev-passkey-input"
                      />

                      {passkeyError ? (
                        <Text
                          style={styles.errorText}
                          testID="settings-dev-passkey-error"
                        >
                          {passkeyError}
                        </Text>
                      ) : null}

                      <View style={styles.passkeyActions}>
                        <TouchableOpacity
                          style={styles.cancelBtn}
                          onPress={handleCancelPasskey}
                          disabled={isSubmitting}
                          activeOpacity={0.75}
                          accessibilityRole="button"
                          accessibilityLabel="Cancelar ativação do Modo Desenvolvedor"
                        >
                          <Text style={styles.cancelBtnText}>Cancelar</Text>
                        </TouchableOpacity>

                        <TouchableOpacity
                          style={styles.confirmBtn}
                          onPress={() => void handleConfirmPasskey()}
                          disabled={isSubmitting}
                          activeOpacity={0.85}
                          accessibilityRole="button"
                          accessibilityLabel="Confirmar ativação do Modo Desenvolvedor"
                          testID="settings-dev-passkey-confirm"
                        >
                          <Text style={styles.confirmBtnText}>Ativar</Text>
                        </TouchableOpacity>
                      </View>
                    </View>
                  )}

                  {isDevMode && typeof onOpenDevMenu === 'function' && (
                    <TouchableOpacity
                      style={styles.devShortcutBtn}
                      onPress={() => handleDismiss(onOpenDevMenu)}
                      activeOpacity={0.75}
                      accessibilityRole="button"
                      accessibilityLabel="Abrir Menu Dev"
                      testID="settings-open-dev-menu-btn"
                    >
                      <View style={styles.devShortcutLeft}>
                        <Code2 color="#FF4E45" size={16} />
                        <Text style={styles.devShortcutText}>Abrir Menu Dev</Text>
                      </View>
                      <ChevronRight color="#8E8E93" size={16} />
                    </TouchableOpacity>
                  )}
                </View>
              </ScrollView>
          </Animated.View>
        </KeyboardAvoidingView>
      </Animated.View>
    </Modal>
  );
};

const styles = StyleSheet.create({
  modalRoot: {
    flex: 1,
    justifyContent: 'flex-end',
  },
  backdropScrim: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: 'rgba(0, 0, 0, 0.72)',
  },
  keyboardWrapper: {
    flex: 1,
    justifyContent: 'flex-end',
    overflow: 'hidden',
  },
  container: {
    backgroundColor: '#181818',
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    maxHeight: '78%',
    marginBottom: -72,
    paddingBottom: 92,
    borderTopWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.08)',
  },
  dragArea: {
    alignItems: 'center',
    paddingTop: 10,
    paddingBottom: 6,
  },
  dragHandle: {
    width: 38,
    height: 4,
    borderRadius: 2,
    backgroundColor: 'rgba(255, 255, 255, 0.24)',
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 18,
    paddingTop: 6,
    paddingBottom: 14,
    gap: 12,
  },
  headerIconBox: {
    width: 40,
    height: 40,
    borderRadius: 12,
    backgroundColor: '#262626',
    alignItems: 'center',
    justifyContent: 'center',
  },
  headerInfo: {
    flex: 1,
  },
  headerTitle: {
    color: theme.colors.textPrimary,
    fontSize: 17,
    fontWeight: '700',
  },
  headerSubtitle: {
    color: theme.colors.textSecondary,
    fontSize: 12,
    marginTop: 2,
  },
  closeBtn: {
    width: 34,
    height: 34,
    borderRadius: 17,
    backgroundColor: '#262626',
    alignItems: 'center',
    justifyContent: 'center',
  },
  divider: {
    height: 1,
    backgroundColor: 'rgba(255, 255, 255, 0.08)',
  },
  bodyScroll: {
    flexGrow: 0,
  },
  bodyContent: {
    paddingHorizontal: 18,
    paddingTop: 16,
    paddingBottom: 18,
  },
  sectionLabel: {
    color: '#8E8E93',
    fontSize: 11,
    fontWeight: '700',
    letterSpacing: 0.8,
    marginBottom: 10,
  },
  sectionLabelSpaced: {
    marginTop: 18,
  },
  appearanceCard: {
    gap: 4,
  },
  styleOptionsRow: {
    flexDirection: 'row',
    gap: 10,
    marginTop: 10,
  },
  styleOptionCard: {
    flex: 1,
    backgroundColor: '#1A1A1E',
    borderRadius: 12,
    borderWidth: 1.5,
    borderColor: 'rgba(255, 255, 255, 0.08)',
    paddingVertical: 12,
    paddingHorizontal: 10,
    alignItems: 'center',
    gap: 10,
  },
  styleOptionCardSelected: {
    borderColor: theme.colors.brandPrimary,
    backgroundColor: 'rgba(255, 0, 0, 0.08)',
  },
  stylePreviewRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 12,
    height: 36,
  },
  stylePreviewPlayCircle: {
    width: 34,
    height: 34,
    borderRadius: 17,
    alignItems: 'center',
    justifyContent: 'center',
  },
  stylePreviewPlayCircleOutline: {
    backgroundColor: 'transparent',
    borderWidth: 1.5,
    borderColor: '#FFFFFF',
  },
  stylePreviewPlayCircleFilled: {
    backgroundColor: '#FFFFFF',
  },
  styleOptionFooter: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
  },
  styleOptionLabel: {
    color: theme.colors.textSecondary,
    fontSize: 12,
    fontWeight: '600',
  },
  styleOptionLabelSelected: {
    color: theme.colors.textPrimary,
  },
  styleOptionCheck: {
    width: 16,
    height: 16,
    borderRadius: 8,
    backgroundColor: theme.colors.brandPrimary,
    alignItems: 'center',
    justifyContent: 'center',
  },
  settingCard: {
    backgroundColor: '#121214',
    borderRadius: 14,
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.08)',
    padding: 14,
  },
  settingRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  settingIconBox: {
    width: 36,
    height: 36,
    borderRadius: 10,
    backgroundColor: '#222226',
    alignItems: 'center',
    justifyContent: 'center',
  },
  settingIconBoxActive: {
    backgroundColor: 'rgba(255, 78, 69, 0.14)',
  },
  settingMeta: {
    flex: 1,
  },
  settingTitle: {
    color: theme.colors.textPrimary,
    fontSize: 14,
    fontWeight: '600',
  },
  settingSubtitle: {
    color: theme.colors.textSecondary,
    fontSize: 12,
    marginTop: 2,
  },
  toggleTrack: {
    width: 48,
    height: 28,
    borderRadius: 14,
    backgroundColor: '#2C2C30',
    padding: 3,
    justifyContent: 'center',
    alignItems: 'flex-start',
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.08)',
  },
  toggleTrackActive: {
    backgroundColor: '#E11D48',
    alignItems: 'flex-end',
    borderColor: 'rgba(255, 78, 69, 0.6)',
  },
  toggleThumb: {
    width: 20,
    height: 20,
    borderRadius: 10,
    backgroundColor: '#D4D4D8',
  },
  toggleThumbActive: {
    backgroundColor: '#FFFFFF',
  },
  passkeyBox: {
    marginTop: 14,
    paddingTop: 14,
    borderTopWidth: 1,
    borderTopColor: 'rgba(255, 255, 255, 0.08)',
    gap: 12,
  },
  errorText: {
    color: theme.colors.danger,
    fontSize: 12,
    fontWeight: '500',
    marginTop: -4,
  },
  passkeyActions: {
    flexDirection: 'row',
    gap: 10,
  },
  cancelBtn: {
    flex: 1,
    height: 42,
    borderRadius: 10,
    backgroundColor: '#222226',
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.08)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  cancelBtnText: {
    color: '#D4D4D8',
    fontSize: 13,
    fontWeight: '600',
  },
  confirmBtn: {
    flex: 1,
    height: 42,
    borderRadius: 10,
    backgroundColor: '#FFFFFF',
    alignItems: 'center',
    justifyContent: 'center',
  },
  confirmBtnText: {
    color: '#030303',
    fontSize: 13,
    fontWeight: '700',
  },
  devShortcutBtn: {
    marginTop: 12,
    paddingTop: 12,
    borderTopWidth: 1,
    borderTopColor: 'rgba(255, 255, 255, 0.08)',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  devShortcutLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  devShortcutText: {
    color: '#FFFFFF',
    fontSize: 13,
    fontWeight: '600',
  },
  accountHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  accountAvatar: {
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: '#222226',
  },
  accountAvatarFallback: {
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: '#222226',
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.1)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  accountAvatarInitials: {
    color: '#FFFFFF',
    fontSize: 15,
    fontWeight: '700',
  },
  accountMeta: {
    flex: 1,
    minWidth: 0,
  },
  accountNameRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  accountName: {
    color: theme.colors.textPrimary,
    fontSize: 14,
    fontWeight: '700',
    flexShrink: 1,
  },
  accountEmail: {
    color: theme.colors.textSecondary,
    fontSize: 12,
    marginTop: 2,
  },
  planBadge: {
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 999,
    backgroundColor: 'rgba(255, 255, 255, 0.08)',
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.12)',
  },
  planBadgeBeta: {
    backgroundColor: 'rgba(255, 193, 7, 0.14)',
    borderColor: 'rgba(255, 193, 7, 0.42)',
  },
  planBadgePro: {
    backgroundColor: 'rgba(255, 0, 0, 0.16)',
    borderColor: 'rgba(255, 78, 69, 0.48)',
  },
  planBadgeText: {
    color: theme.colors.textSecondary,
    fontSize: 10,
    fontWeight: '700',
    textTransform: 'uppercase',
    letterSpacing: 0.4,
  },
  planBadgeTextBeta: {
    color: '#FFD54F',
  },
  planBadgeTextPro: {
    color: '#FF6B6B',
  },
  accountErrorText: {
    color: theme.colors.danger,
    fontSize: 12,
    lineHeight: 17,
    marginTop: 10,
  },
  accountActionsRow: {
    flexDirection: 'row',
    gap: 10,
    marginTop: 14,
    paddingTop: 12,
    borderTopWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.08)',
  },
  accountLogoutBtn: {
    flex: 1,
    minHeight: 40,
    borderRadius: 10,
    backgroundColor: '#222226',
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.08)',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    paddingHorizontal: 10,
  },
  accountLogoutText: {
    color: '#E4E4E7',
    fontSize: 12,
    fontWeight: '600',
  },
  accountDeleteBtn: {
    flex: 1,
    minHeight: 40,
    borderRadius: 10,
    backgroundColor: 'rgba(255, 78, 69, 0.1)',
    borderWidth: 1,
    borderColor: 'rgba(255, 78, 69, 0.28)',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    paddingHorizontal: 10,
  },
  accountDeleteText: {
    color: '#FF4E45',
    fontSize: 12,
    fontWeight: '600',
  },
  deleteConfirmBox: {
    marginTop: 14,
    paddingTop: 12,
    borderTopWidth: 1,
    borderColor: 'rgba(255, 78, 69, 0.25)',
    gap: 10,
  },
  deleteConfirmHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  deleteConfirmTitle: {
    color: '#FFFFFF',
    fontSize: 13,
    fontWeight: '700',
  },
  deleteConfirmBody: {
    color: theme.colors.textSecondary,
    fontSize: 12,
    lineHeight: 18,
  },
  deleteConfirmBtn: {
    flex: 1,
    height: 42,
    borderRadius: 10,
    backgroundColor: '#D91B2C',
    alignItems: 'center',
    justifyContent: 'center',
  },
  deleteConfirmBtnText: {
    color: '#FFFFFF',
    fontSize: 13,
    fontWeight: '700',
  },
});

export default SettingsModal;
