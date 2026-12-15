import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Animated,
  Easing,
  Image,
  PanResponder,
  Platform,
  ScrollView,
  StatusBar,
  StyleSheet,
  Text,
  TouchableOpacity,
  useWindowDimensions,
  View,
} from 'react-native';
import {
  AlertTriangle,
  ArrowDownToLine,
  ArrowLeft,
  ArrowUpRight,
  BarChart2,
  Code2,
  Compass,
  HardDriveDownload,
  Heart,
  LogOut,
  Plug,
  RefreshCw,
  Settings,
} from 'lucide-react-native';
import { signOutAccount, useAuthState, UserPlan } from '../services/auth';
import { useIsOffline } from '../services/networkStatus';
import type { ExtensionRuntimeStatus } from '../services/mediaExtensionManager';
import { BACK_PRIORITY, useBackHandler } from '../services/backNavigation';
import type {
  InstalledAppVersion,
  RemoteReleaseInfo,
  UpdateDownloadState,
} from '../services/updater';
import { getEaseOutCubic } from '../theme';
import { useDevMode } from '../services/devMode';
import type { ToastVariant } from './ToastBanner';

const HEADER_LOGO = require('../assets/brand-logo-header.png');
const ANDROID_STATUS_BAR_HEIGHT =
  Platform.OS === 'android' ? StatusBar.currentHeight ?? 0 : 0;

export const DRAWER_WIDTH_RATIO = 0.78;
export const DRAWER_SHELL_TRANSLATE_RATIO = DRAWER_WIDTH_RATIO;
export const DRAWER_OPEN_MS = 260;
export const DRAWER_CLOSE_MS = 200;
const DISMISS_VELOCITY_THRESHOLD = 0.45;
const DISMISS_DISTANCE_RATIO = 0.25;

function getDrawerEasing(): ((t: number) => number) | undefined {
  if (typeof Easing?.bezier === 'function') {
    return Easing.bezier(0.22, 1, 0.36, 1);
  }
  return getEaseOutCubic(Easing);
}

export interface SideDrawerMenuProps {
  visible: boolean;
  progress?: Animated.Value;
  onClose: () => void;
  onTransitionStateChange?: (active: boolean) => void;
  installedVersion?: InstalledAppVersion | null;
  availableUpdate?: RemoteReleaseInfo | null;
  updateDownloadState?: UpdateDownloadState | null;
  downloadQueueCount?: number;
  isDevMode?: boolean;
  onOpenDownloadQueue: () => void;
  onOpenStats: () => void;
  onOpenUpdates: () => void;
  onOpenBackup?: () => void;
  onOpenMediaProvider?: () => void;
  mediaProviderStatus?: ExtensionRuntimeStatus;
  onOpenSettings: () => void;
  onOpenOnboarding?: () => void;
  onOpenDevMenu?: () => void;
  onOpenSupport: () => void;
  onShowToast?: (message: string, variant?: ToastVariant) => void;
}

function getAccountInitials(name: string | null | undefined, email: string): string {
  const source = (name || '').trim() || email.split('@')[0] || 'S';
  const parts = source.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
  }
  return source.slice(0, 2).toUpperCase();
}

function getDrawerPlanLabel(plan: UserPlan): string | null {
  if (plan === 'pro') return 'Pro';
  if (plan === 'beta') return 'Beta';
  return null;
}

export const SideDrawerMenu: React.FC<SideDrawerMenuProps> = ({
  visible,
  progress: externalProgress,
  onClose,
  onTransitionStateChange,
  installedVersion,
  availableUpdate,
  updateDownloadState,
  downloadQueueCount = 0,
  isDevMode = false,
  onOpenDownloadQueue,
  onOpenStats,
  onOpenUpdates,
  onOpenBackup,
  onOpenMediaProvider,
  mediaProviderStatus,
  onOpenSettings,
  onOpenOnboarding,
  onOpenDevMenu,
  onOpenSupport,
  onShowToast,
}) => {
  const { width } = useWindowDimensions();
  const drawerWidth = width * DRAWER_WIDTH_RATIO;
  const drawerWidthRef = useRef(drawerWidth);
  drawerWidthRef.current = drawerWidth;

  const internalProgress = useRef(new Animated.Value(0)).current;
  const progress = externalProgress ?? internalProgress;

  const [shouldRender, setShouldRender] = useState(visible);
  const [isConfirmingLogout, setIsConfirmingLogout] = useState(false);
  const [isLoggingOut, setIsLoggingOut] = useState(false);
  const [logoutError, setLogoutError] = useState<string | null>(null);
  const runtimeDevMode = useDevMode();
  const authState = useAuthState();
  const isOffline = useIsOffline();
  const activeAnimRef = useRef<Animated.CompositeAnimation | null>(null);
  const isClosingRef = useRef(false);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const onTransitionRef = useRef(onTransitionStateChange);
  onTransitionRef.current = onTransitionStateChange;

  const finishClose = useCallback((afterClose?: () => void) => {
    isClosingRef.current = false;
    setShouldRender(false);
    onTransitionRef.current?.(false);
    onCloseRef.current();
    afterClose?.();
  }, []);

  const dismissDrawer = useCallback(
    (afterClose?: () => void) => {
      if (isClosingRef.current) return;
      isClosingRef.current = true;
      activeAnimRef.current?.stop();

      const anim = Animated.parallel([
        Animated.timing(progress, {
          toValue: 0,
          duration: DRAWER_CLOSE_MS,
          easing: getDrawerEasing(),
          useNativeDriver: true,
        }),
      ]);
      activeAnimRef.current = anim;
      anim.start(({ finished }) => {
        if (finished) {
          finishClose(afterClose);
        } else {
          isClosingRef.current = false;
        }
      });
    },
    [progress, finishClose]
  );

  const dismissRef = useRef(dismissDrawer);
  dismissRef.current = dismissDrawer;

  useEffect(() => {
    if (visible) {
      isClosingRef.current = false;
      setShouldRender(true);
      onTransitionRef.current?.(true);
      activeAnimRef.current?.stop();
      const anim = Animated.parallel([
        Animated.timing(progress, {
          toValue: 1,
          duration: DRAWER_OPEN_MS,
          easing: getDrawerEasing(),
          useNativeDriver: true,
        }),
      ]);
      activeAnimRef.current = anim;
      anim.start();
    } else if (shouldRender && !isClosingRef.current) {
      isClosingRef.current = true;
      activeAnimRef.current?.stop();
      const anim = Animated.parallel([
        Animated.timing(progress, {
          toValue: 0,
          duration: DRAWER_CLOSE_MS,
          easing: getDrawerEasing(),
          useNativeDriver: true,
        }),
      ]);
      activeAnimRef.current = anim;
      anim.start(({ finished }) => {
        if (finished) {
          isClosingRef.current = false;
          setShouldRender(false);
          onTransitionRef.current?.(false);
        } else {
          isClosingRef.current = false;
        }
      });
    }
  }, [visible, progress, shouldRender]);

  useEffect(() => {
    if (!visible) {
      setIsConfirmingLogout(false);
      setIsLoggingOut(false);
      setLogoutError(null);
    }
  }, [visible]);

  useEffect(() => {
    return () => {
      activeAnimRef.current?.stop();
    };
  }, []);

  // Overlay inline na camada Activity: usa useBackHandler para interceptar o Voltar do Android
  useBackHandler(
    shouldRender,
    () => {
      if (isLoggingOut) return true;
      if (isConfirmingLogout) {
        setIsConfirmingLogout(false);
        setLogoutError(null);
        return true;
      }
      dismissDrawer();
      return true;
    },
    BACK_PRIORITY.INLINE_OVERLAY
  );

  const handleConfirmLogout = useCallback(async () => {
    if (isLoggingOut) return;
    setLogoutError(null);
    setIsLoggingOut(true);
    try {
      await signOutAccount();
      setIsConfirmingLogout(false);
      dismissDrawer();
      onShowToast?.('Você saiu da sua conta.', 'info');
    } catch {
      setLogoutError('Não foi possível sair da conta agora. Tente novamente.');
    } finally {
      setIsLoggingOut(false);
    }
  }, [dismissDrawer, isLoggingOut, onShowToast]);

  const panResponder = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => false,
        onMoveShouldSetPanResponder: (_, gs) =>
          gs.dx > 6 && Math.abs(gs.dx) > Math.abs(gs.dy) * 1.2,
        onPanResponderMove: (_, gs) => {
          const w = Math.max(1, drawerWidthRef.current);
          const clampedDx = Math.min(w, Math.max(0, gs.dx));
          progress.setValue(1 - clampedDx / w);
        },
        onPanResponderRelease: (_, gs) => {
          const w = Math.max(1, drawerWidthRef.current);
          if (
            gs.dx > w * DISMISS_DISTANCE_RATIO ||
            gs.vx > DISMISS_VELOCITY_THRESHOLD
          ) {
            dismissRef.current();
          } else {
            activeAnimRef.current?.stop();
            const anim = Animated.parallel([
              Animated.timing(progress, {
                toValue: 1,
                duration: 180,
                easing: getDrawerEasing(),
                useNativeDriver: true,
              }),
            ]);
            activeAnimRef.current = anim;
            anim.start();
          }
        },
        onPanResponderTerminate: () => {
          activeAnimRef.current?.stop();
          const anim = Animated.parallel([
            Animated.timing(progress, {
              toValue: 1,
              duration: 180,
              easing: getDrawerEasing(),
              useNativeDriver: true,
            }),
          ]);
          activeAnimRef.current = anim;
          anim.start();
        },
      }),
    [progress]
  );

  const scrimOpacity = useMemo(
    () =>
      progress.interpolate({
        inputRange: [0, 1],
        outputRange: [0, 0.55],
        extrapolate: 'clamp',
      }),
    [progress]
  );

  const drawerTranslateX = useMemo(
    () =>
      progress.interpolate({
        inputRange: [0, 1],
        outputRange: [drawerWidth, 0],
        extrapolate: 'clamp',
      }),
    [progress, drawerWidth]
  );

  if (!shouldRender) {
    return null;
  }

  const versionName = installedVersion?.versionName || '1.0.4';
  const isDownloadingUpdate = updateDownloadState?.status === 'downloading';
  const isUpdateReady = updateDownloadState?.status === 'ready';
  const updateProgressPct = Math.round((updateDownloadState?.progress || 0) * 100);
  const updateTargetVersion =
    availableUpdate?.versionName || updateDownloadState?.versionName || null;
  const hasUpdate = Boolean(availableUpdate || isDownloadingUpdate || isUpdateReady);
  const showDevItem =
    Boolean(isDevMode) &&
    runtimeDevMode &&
    typeof onOpenDevMenu === 'function';

  const updateSubtitle = isDownloadingUpdate
    ? `Baixando${updateTargetVersion ? ` v${updateTargetVersion}` : ''}... ${updateProgressPct}%`
    : isUpdateReady
      ? `${updateTargetVersion ? `v${updateTargetVersion} pronta` : 'Atualização pronta'} para instalar`
      : hasUpdate && availableUpdate
        ? `Nova versão v${availableUpdate.versionName} disponível`
        : undefined;

  const groupedItems: Array<{
    id: string;
    label: string;
    accessibilityLabel?: string;
    subtitle?: string;
    icon: React.ReactNode;
    onPress: () => void;
    rightAccessory?: React.ReactNode;
  }> = [
    {
      id: 'downloads',
      label: 'Fila de downloads',
      icon: <ArrowDownToLine color="#D4D4D8" size={20} strokeWidth={1.6} />,
      onPress: () => dismissDrawer(onOpenDownloadQueue),
      rightAccessory:
        downloadQueueCount > 0 ? (
          <View style={styles.countPill} testID="drawer-downloads-pill">
            <Text style={styles.countPillText}>{downloadQueueCount}</Text>
          </View>
        ) : (
          <Text style={styles.emptyStatusText} testID="drawer-downloads-empty-pill">
            Vazia
          </Text>
        ),
    },
    {
      id: 'stats',
      label: 'Estatísticas',
      icon: <BarChart2 color="#D4D4D8" size={20} strokeWidth={1.6} />,
      onPress: () => dismissDrawer(onOpenStats),
    },
    ...(typeof onOpenMediaProvider === 'function'
      ? [
          {
            id: 'media-provider',
            label: 'Fonte de músicas',
            icon: <Plug color="#D4D4D8" size={20} strokeWidth={1.6} />,
            onPress: () => dismissDrawer(onOpenMediaProvider),
            rightAccessory:
              mediaProviderStatus === 'active' ? (
                <View style={styles.providerActivePill} testID="drawer-provider-active-pill">
                  <Text style={styles.providerActivePillText}>Conectada</Text>
                </View>
              ) : mediaProviderStatus === 'disabled' ? (
                <View style={styles.providerInactivePill} testID="drawer-provider-disabled-pill">
                  <Text style={styles.providerInactivePillText}>Pausada</Text>
                </View>
              ) : mediaProviderStatus === 'error' ? (
                <View style={styles.providerInactivePill} testID="drawer-provider-error-pill">
                  <Text style={styles.providerInactivePillText}>Erro</Text>
                </View>
              ) : (
                <View style={styles.providerInactivePill} testID="drawer-provider-empty-pill">
                  <Text style={styles.providerInactivePillText}>Desconectada</Text>
                </View>
              ),
          },
        ]
      : []),
    ...(typeof onOpenBackup === 'function'
      ? [
          {
            id: 'backup',
            label: 'Backup e dados',
            icon: <HardDriveDownload color="#D4D4D8" size={20} strokeWidth={1.6} />,
            onPress: () => dismissDrawer(onOpenBackup),
          },
        ]
      : []),
    {
      id: 'updates',
      label: 'Atualizações',
      accessibilityLabel: 'Atualizações do aplicativo',
      subtitle: updateSubtitle,
      icon: <RefreshCw color={hasUpdate ? '#EF233C' : '#D4D4D8'} size={20} strokeWidth={1.6} />,
      onPress: () => dismissDrawer(onOpenUpdates),
      rightAccessory: hasUpdate ? (
        <View style={styles.updatePillBadge} testID="drawer-updates-pill">
          <Text style={styles.updateRightActionText}>
            {isDownloadingUpdate
              ? `${updateProgressPct}%`
              : isUpdateReady
                ? 'Instalar'
                : 'Atualizar'}
          </Text>
        </View>
      ) : (
        <Text style={styles.emptyStatusText} testID="drawer-updates-status">
          Atualizado
        </Text>
      ),
    },
    {
      id: 'settings',
      label: 'Configurações',
      icon: <Settings color="#D4D4D8" size={20} strokeWidth={1.6} />,
      onPress: () => dismissDrawer(onOpenSettings),
    },
    ...(typeof onOpenOnboarding === 'function'
      ? [
          {
            id: 'onboarding',
            label: 'Conhecer o Sonary',
            icon: <Compass color="#D4D4D8" size={20} strokeWidth={1.6} />,
            onPress: () => dismissDrawer(onOpenOnboarding),
          },
        ]
      : []),
  ];

  return (
    <View style={styles.overlayRoot} pointerEvents="box-none" testID="side-drawer-overlay">
      <Animated.View
        style={[styles.scrim, { opacity: scrimOpacity }]}
        pointerEvents="auto"
      >
        <TouchableOpacity
          style={styles.scrimTouchTarget}
          activeOpacity={1}
          onPress={() => dismissDrawer()}
          accessibilityRole="button"
          accessibilityLabel="Fechar menu"
        />
      </Animated.View>

      <Animated.View
        style={[
          styles.drawerPanel,
          {
            width: drawerWidth,
            transform: [{ translateX: drawerTranslateX }],
          },
        ]}
        testID="side-drawer-panel"
        {...panResponder.panHandlers}
      >
        <View style={styles.drawerInner}>
          <ScrollView
            style={styles.menuScroll}
            contentContainerStyle={styles.menuScrollContent}
            showsVerticalScrollIndicator={false}
            bounces={false}
          >
            {/* Cabeçalho: seta voltar minimalista à esquerda + logo original Sonary à direita */}
            <View style={styles.header} testID="drawer-header">
              <TouchableOpacity
                style={styles.backButton}
                onPress={() => dismissDrawer()}
                activeOpacity={0.7}
                hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
                accessibilityRole="button"
                accessibilityLabel="Voltar"
              >
                <ArrowLeft color="#E4E4E7" size={22} strokeWidth={1.8} />
              </TouchableOpacity>
              <View style={styles.headerBrandRight} testID="drawer-header-brand">
                <Image
                  source={HEADER_LOGO}
                  style={styles.logoImage}
                  resizeMode="contain"
                  accessibilityRole="image"
                  accessibilityLabel="Sonary"
                />
              </View>
            </View>

            {/* Card neutro em destaque: Apoiar o Sonary */}
            <TouchableOpacity
              style={styles.supportCard}
              onPress={() => dismissDrawer(onOpenSupport)}
              activeOpacity={0.8}
              accessibilityRole="button"
              accessibilityLabel="Apoiar o Sonary"
            >
              <View style={styles.supportIconWrap}>
                <Heart color="#E53935" size={22} strokeWidth={1.8} />
              </View>
              <View style={styles.supportTextCol}>
                <Text style={styles.supportTitle} numberOfLines={1}>
                  Apoiar o Sonary
                </Text>
                <Text style={styles.supportSubtitle} numberOfLines={2}>
                  Ajude a manter o projeto vivo
                </Text>
              </View>
              <ArrowUpRight color="#8E8E93" size={18} strokeWidth={1.7} />
            </TouchableOpacity>

            {/* Lista limpa com as opções principais */}
            <View style={styles.menuGroup} testID="drawer-menu-group">
              {groupedItems.map((item) => (
                <TouchableOpacity
                  key={item.id}
                  style={[styles.menuItem, Boolean(item.subtitle) && styles.menuItemWithSubtitle]}
                  onPress={item.onPress}
                  activeOpacity={0.7}
                  accessibilityRole="button"
                  accessibilityLabel={item.accessibilityLabel || item.label}
                >
                  <View style={styles.menuItemLeft}>
                    {item.icon}
                    <View style={styles.menuItemTextCol}>
                      <Text style={styles.menuItemLabel} numberOfLines={1}>
                        {item.label}
                      </Text>
                      {item.subtitle ? (
                        <Text style={styles.menuItemSubtitle} numberOfLines={1}>
                          {item.subtitle}
                        </Text>
                      ) : null}
                    </View>
                  </View>
                  {item.rightAccessory ? (
                    <View style={styles.menuItemRight}>{item.rightAccessory}</View>
                  ) : null}
                </TouchableOpacity>
              ))}
            </View>

            {/* Separador sutil + Modo Desenvolvedor discreto (apenas em dev) */}
            {showDevItem && onOpenDevMenu ? (
              <>
                <View style={styles.sectionDivider} testID="drawer-dev-divider" />
                <TouchableOpacity
                  style={styles.devItem}
                  onPress={() => dismissDrawer(onOpenDevMenu)}
                  activeOpacity={0.7}
                  accessibilityRole="button"
                  accessibilityLabel="Modo Desenvolvedor"
                >
                  <Code2 color="#71717A" size={20} strokeWidth={1.6} />
                  <Text style={styles.devItemLabel} numberOfLines={1}>
                    Modo Desenvolvedor
                  </Text>
                </TouchableOpacity>
              </>
            ) : null}
          </ScrollView>

          {/* Rodapé: card de conta estilo Vercel quando autenticado, ou versão minimalista no modo open-source */}
          <View style={styles.footer} testID="drawer-footer-card">
            {authState.status === 'authenticated' ? (
              isConfirmingLogout ? (
                <View style={styles.logoutConfirmBox} testID="drawer-logout-confirm-box">
                  <View style={styles.logoutConfirmHeader}>
                    <AlertTriangle color={isOffline ? '#FFC107' : '#FF4E45'} size={15} />
                    <Text style={styles.logoutConfirmTitle}>Sair da conta?</Text>
                  </View>
                  <Text style={styles.logoutConfirmBody}>
                    {isOffline
                      ? 'Você está sem internet. Se sair agora, precisará de conexão para entrar novamente. Suas músicas baixadas e playlists continuam salvas neste aparelho.'
                      : 'Deseja sair da sua conta? Suas músicas baixadas e playlists continuam salvas neste aparelho.'}
                  </Text>
                  {logoutError ? (
                    <Text style={styles.logoutErrorText} testID="drawer-logout-error">
                      {logoutError}
                    </Text>
                  ) : null}
                  <View style={styles.logoutConfirmActions}>
                    <TouchableOpacity
                      style={styles.logoutCancelBtn}
                      onPress={() => {
                        setIsConfirmingLogout(false);
                        setLogoutError(null);
                      }}
                      disabled={isLoggingOut}
                      activeOpacity={0.75}
                      accessibilityRole="button"
                      accessibilityLabel="Cancelar saída da conta"
                      testID="drawer-logout-cancel-btn"
                    >
                      <Text style={styles.logoutCancelBtnText}>Cancelar</Text>
                    </TouchableOpacity>
                    <TouchableOpacity
                      style={styles.logoutConfirmBtn}
                      onPress={() => void handleConfirmLogout()}
                      disabled={isLoggingOut}
                      activeOpacity={0.85}
                      accessibilityRole="button"
                      accessibilityLabel="Confirmar saída da conta"
                      testID="drawer-logout-confirm-btn"
                    >
                      {isLoggingOut ? (
                        <ActivityIndicator size="small" color="#FFFFFF" />
                      ) : (
                        <Text style={styles.logoutConfirmBtnText}>Sair da conta</Text>
                      )}
                    </TouchableOpacity>
                  </View>
                </View>
              ) : (
                <View style={styles.accountFooterRow} testID="drawer-account-footer">
                  <TouchableOpacity
                    style={styles.accountProfileTouch}
                    onPress={() => dismissDrawer(onOpenSettings)}
                    activeOpacity={0.75}
                    accessibilityRole="button"
                    accessibilityLabel="Gerenciar conta"
                    testID="drawer-account-profile-btn"
                  >
                    {authState.user?.avatarUrl ? (
                      <Image
                        source={{ uri: authState.user.avatarUrl }}
                        style={styles.accountAvatar}
                        testID="drawer-account-avatar"
                      />
                    ) : (
                      <View
                        style={styles.accountAvatarFallback}
                        testID="drawer-account-initials"
                      >
                        <Text style={styles.accountAvatarInitials}>
                          {getAccountInitials(
                            authState.user?.name,
                            authState.user?.email || 'Sonary'
                          )}
                        </Text>
                      </View>
                    )}

                    <View style={styles.accountInfoCol}>
                      <View style={styles.accountNameRow}>
                        <Text style={styles.accountName} numberOfLines={1}>
                          {authState.user?.name ||
                            authState.user?.email?.split('@')[0] ||
                            'Conta conectada'}
                        </Text>
                        {authState.user && getDrawerPlanLabel(authState.user.plan) ? (
                          <View
                            style={[
                              styles.accountPlanBadge,
                              authState.user.plan === 'pro' && styles.accountPlanBadgePro,
                              authState.user.plan === 'beta' && styles.accountPlanBadgeBeta,
                            ]}
                            testID="drawer-account-plan-badge"
                          >
                            <Text
                              style={[
                                styles.accountPlanText,
                                authState.user.plan === 'pro' && styles.accountPlanTextPro,
                                authState.user.plan === 'beta' && styles.accountPlanTextBeta,
                              ]}
                            >
                              {getDrawerPlanLabel(authState.user.plan)}
                            </Text>
                          </View>
                        ) : null}
                      </View>
                      <Text style={styles.accountEmail} numberOfLines={1}>
                        {authState.user?.email || 'Sincronizará quando houver internet'}
                      </Text>
                    </View>
                  </TouchableOpacity>

                  <TouchableOpacity
                    style={styles.accountLogoutButton}
                    onPress={() => {
                      setLogoutError(null);
                      setIsConfirmingLogout(true);
                    }}
                    activeOpacity={0.75}
                    hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                    accessibilityRole="button"
                    accessibilityLabel="Sair da conta"
                    testID="drawer-logout-btn"
                  >
                    <LogOut color="#A1A1AA" size={18} strokeWidth={1.8} />
                  </TouchableOpacity>
                </View>
              )
            ) : (
              <View style={styles.versionBlock}>
                <View style={styles.versionTitleRow}>
                  <Text style={styles.versionBrand}>Sonary</Text>
                  <Text style={styles.versionText} testID="drawer-version-pill">
                    {`v${versionName}`}
                  </Text>
                </View>
              </View>
            )}
          </View>
        </View>
      </Animated.View>
    </View>
  );
};

const styles = StyleSheet.create({
  overlayRoot: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    zIndex: 20,
  },
  scrim: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    zIndex: 20,
    backgroundColor: '#000000',
  },
  scrimTouchTarget: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
  },
  drawerPanel: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    zIndex: 30,
    backgroundColor: '#0B0B0C',
    borderLeftWidth: 1,
    borderLeftColor: 'rgba(255, 255, 255, 0.08)',
    overflow: 'hidden',
  },
  drawerInner: {
    flex: 1,
    paddingTop: Platform.OS === 'android' ? ANDROID_STATUS_BAR_HEIGHT + 12 : 12,
    paddingBottom: 24,
    paddingHorizontal: 20,
  },
  menuScroll: {
    flex: 1,
  },
  menuScrollContent: {
    paddingBottom: 16,
  },
  header: {
    minHeight: 40,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 22,
  },
  backButton: {
    width: 36,
    height: 36,
    alignItems: 'flex-start',
    justifyContent: 'center',
  },
  headerBrandRight: {
    alignItems: 'flex-end',
    justifyContent: 'center',
  },
  logoImage: {
    height: 34,
    width: Math.round(34 * (1222 / 420)),
    aspectRatio: 1222 / 420,
  },
  supportCard: {
    backgroundColor: '#171719',
    borderRadius: 14,
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.06)',
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingVertical: 15,
    marginBottom: 20,
  },
  supportIconWrap: {
    width: 28,
    height: 28,
    alignItems: 'center',
    justifyContent: 'center',
  },
  supportTextCol: {
    flex: 1,
    marginLeft: 14,
    marginRight: 8,
  },
  supportTitle: {
    fontSize: 15,
    fontWeight: '600',
    color: '#FFFFFF',
    letterSpacing: -0.2,
  },
  supportSubtitle: {
    fontSize: 12.5,
    lineHeight: 17,
    color: '#8E8E93',
    marginTop: 2,
  },
  menuGroup: {
    paddingHorizontal: 4,
  },
  menuItem: {
    minHeight: 50,
    paddingHorizontal: 4,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  menuItemWithSubtitle: {
    paddingVertical: 8,
  },
  menuItemLeft: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 16,
  },
  menuItemTextCol: {
    flex: 1,
    minWidth: 0,
  },
  menuItemRight: {
    flexDirection: 'row',
    alignItems: 'center',
    marginLeft: 12,
  },
  menuItemLabel: {
    fontSize: 15.5,
    fontWeight: '400',
    color: '#F4F4F5',
    letterSpacing: -0.15,
  },
  menuItemSubtitle: {
    fontSize: 12,
    color: '#8E8E93',
    marginTop: 2,
  },
  countPill: {
    minWidth: 24,
    height: 22,
    borderRadius: 11,
    paddingHorizontal: 7,
    backgroundColor: 'rgba(255, 255, 255, 0.12)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  countPillText: {
    fontSize: 12,
    fontWeight: '600',
    color: '#FFFFFF',
  },
  emptyStatusText: {
    fontSize: 13,
    fontWeight: '400',
    color: '#71717A',
  },
  providerActivePill: {
    backgroundColor: 'rgba(43, 166, 64, 0.18)',
    borderRadius: 999,
    paddingHorizontal: 8,
    paddingVertical: 2,
  },
  providerActivePillText: {
    fontSize: 11,
    color: '#4ADE80',
    fontWeight: '600',
  },
  providerInactivePill: {
    backgroundColor: 'rgba(255, 78, 69, 0.18)',
    borderRadius: 999,
    paddingHorizontal: 8,
    paddingVertical: 2,
  },
  providerInactivePillText: {
    fontSize: 11,
    color: '#FF4E45',
    fontWeight: '600',
  },
  sectionDivider: {
    height: 1,
    backgroundColor: 'rgba(255, 255, 255, 0.08)',
    marginTop: 10,
    marginBottom: 8,
  },
  devItem: {
    height: 48,
    paddingHorizontal: 8,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 16,
  },
  devItemLabel: {
    fontSize: 15,
    fontWeight: '400',
    color: '#71717A',
    letterSpacing: -0.1,
  },
  footer: {
    borderTopWidth: 1,
    borderTopColor: 'rgba(255, 255, 255, 0.08)',
    paddingTop: 16,
    paddingHorizontal: 4,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
  },
  versionBlock: {
    flex: 1,
    gap: 5,
  },
  versionTitleRow: {
    flexDirection: 'row',
    alignItems: 'baseline',
    gap: 8,
  },
  versionBrand: {
    fontSize: 13.5,
    fontWeight: '600',
    color: '#F4F4F5',
    letterSpacing: -0.1,
  },
  versionText: {
    fontSize: 13,
    fontWeight: '400',
    color: '#71717A',
  },
  updatePillBadge: {
    backgroundColor: '#C81428',
    borderRadius: 999,
    height: 24,
    paddingHorizontal: 10,
    alignItems: 'center',
    justifyContent: 'center',
  },
  updateRightActionText: {
    fontSize: 11.5,
    fontWeight: '600',
    color: '#FFFFFF',
  },
  accountFooterRow: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
  },
  accountProfileTouch: {
    flex: 1,
    minWidth: 0,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  accountAvatar: {
    width: 36,
    height: 36,
    borderRadius: 18,
    backgroundColor: '#222226',
  },
  accountAvatarFallback: {
    width: 36,
    height: 36,
    borderRadius: 18,
    backgroundColor: '#1E1E22',
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.1)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  accountAvatarInitials: {
    color: '#FFFFFF',
    fontSize: 13,
    fontWeight: '700',
  },
  accountInfoCol: {
    flex: 1,
    minWidth: 0,
  },
  accountNameRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  accountName: {
    color: '#F4F4F5',
    fontSize: 13.5,
    fontWeight: '600',
    flexShrink: 1,
  },
  accountEmail: {
    color: '#8E8E93',
    fontSize: 11.5,
    marginTop: 1,
  },
  accountPlanBadge: {
    paddingHorizontal: 6,
    paddingVertical: 1,
    borderRadius: 999,
    backgroundColor: 'rgba(255, 255, 255, 0.08)',
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.12)',
  },
  accountPlanBadgeBeta: {
    backgroundColor: 'rgba(255, 193, 7, 0.14)',
    borderColor: 'rgba(255, 193, 7, 0.42)',
  },
  accountPlanBadgePro: {
    backgroundColor: 'rgba(255, 0, 0, 0.16)',
    borderColor: 'rgba(255, 78, 69, 0.48)',
  },
  accountPlanText: {
    fontSize: 9.5,
    fontWeight: '700',
    color: '#AAAAAA',
    textTransform: 'uppercase',
    letterSpacing: 0.4,
  },
  accountPlanTextBeta: {
    color: '#FFD54F',
  },
  accountPlanTextPro: {
    color: '#FF6B6B',
  },
  accountLogoutButton: {
    width: 36,
    height: 36,
    borderRadius: 10,
    backgroundColor: '#171719',
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.08)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  logoutConfirmBox: {
    flex: 1,
    gap: 10,
  },
  logoutConfirmHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  logoutConfirmTitle: {
    color: '#FFFFFF',
    fontSize: 13.5,
    fontWeight: '700',
  },
  logoutConfirmBody: {
    color: '#A1A1AA',
    fontSize: 12,
    lineHeight: 17,
  },
  logoutErrorText: {
    color: '#FF4E45',
    fontSize: 11.5,
  },
  logoutConfirmActions: {
    flexDirection: 'row',
    gap: 8,
  },
  logoutCancelBtn: {
    flex: 1,
    height: 38,
    borderRadius: 10,
    backgroundColor: '#1E1E22',
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.08)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  logoutCancelBtnText: {
    color: '#E4E4E7',
    fontSize: 12.5,
    fontWeight: '600',
  },
  logoutConfirmBtn: {
    flex: 1,
    height: 38,
    borderRadius: 10,
    backgroundColor: '#D91B2C',
    alignItems: 'center',
    justifyContent: 'center',
  },
  logoutConfirmBtnText: {
    color: '#FFFFFF',
    fontSize: 12.5,
    fontWeight: '700',
  },
});

export default SideDrawerMenu;
