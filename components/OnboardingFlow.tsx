/**
 * Onboarding interativo e adaptativo do Sonary:
 * - Com fonte ativa (ou auto-instalando a fonte padrão online no 1º boot): 4 etapas reais
 *   (Seu som → Suas playlists → Músicas do celular → Primeiro play).
 * - Sem fonte ativa (em `first_run` ou em `replay`, inclusive se abrir offline): começa em
 *   "Conectar fonte" (nunca exibe "Seu som" antes de conectar):
 *   - Ao conectar a fonte: desbloqueia Seu som → Suas playlists → Músicas do celular → Primeiro play (5 etapas).
 *   - Ao escolher continuar sem fonte: segue para o ramo offline (2 de 2 — Músicas do celular).
 *
 * É uma camada da própria tela (não um <Modal>) para que os modais de fonte e importação abram por
 * cima e o host da extensão continue montado.
 */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AccessibilityInfo,
  Animated,
  Easing,
  Image,
  Keyboard,
  Platform,
  ScrollView,
  StatusBar,
  StyleSheet,
  Text,
  TouchableOpacity,
  useWindowDimensions,
  View,
} from 'react-native';
import type { TrackSummary } from '../services/api';
import { BACK_PRIORITY, useBackHandler } from '../services/backNavigation';
import {
  ExtensionRuntimeStatus,
  getDefaultProviderManifestUrl,
} from '../services/mediaExtensionManager';
import {
  hasOnboardingTasteSelections,
  MAX_ONBOARDING_ARTISTS,
  MAX_ONBOARDING_GENRES,
  OnboardingArtistPick,
  OnboardingMode,
  OnboardingTasteProfile,
  saveOnboardingTaste,
} from '../services/onboarding';
import { getEaseOutCubic, theme } from '../theme';
import { OnboardingFirstPlayStep } from './OnboardingFirstPlayStep';
import { OnboardingGlow } from './OnboardingGlow';
import {
  OnboardingLocalMediaStep,
  OnboardingLocalScanResult,
} from './OnboardingLocalMediaStep';
import { OnboardingSetup, OnboardingSetupProps } from './OnboardingSetup';
import { OnboardingSourceGateStep } from './OnboardingSourceGateStep';
import { OnboardingTasteStep } from './OnboardingTasteStep';

const HEADER_LOGO = require('../assets/brand-logo-header.png');
const ANDROID_STATUS_BAR_HEIGHT = Platform.OS === 'android' ? StatusBar.currentHeight ?? 0 : 0;
const FADE_MS = 220;

const GLOW_STANDARD_4 = [
  { color: '#8F0011', outputRange: [1, 0, 0, 0] },
  { color: '#1DB954', outputRange: [0, 1, 0, 0] },
  { color: '#1D4ED8', outputRange: [0, 0, 1, 0] },
  { color: '#5B21B6', outputRange: [0, 0, 0, 1] },
] as const;

const GLOW_SOURCE_FIRST_5 = [
  { color: '#8F0011', outputRange: [1, 1, 0, 0, 0] },
  { color: '#1DB954', outputRange: [0, 0, 1, 0, 0] },
  { color: '#1D4ED8', outputRange: [0, 0, 0, 1, 0] },
  { color: '#5B21B6', outputRange: [0, 0, 0, 0, 1] },
] as const;

const GLOW_OFFLINE_2 = [
  { color: '#8F0011', outputRange: [1, 0] },
  { color: '#1D4ED8', outputRange: [0, 1] },
] as const;

function shouldStartWithSourceGate(
  mode: OnboardingMode,
  sourceStatus: ExtensionRuntimeStatus,
  isOffline: boolean
): boolean {
  if (sourceStatus === 'active' || sourceStatus === 'loading') return false;
  if (sourceStatus === 'disabled' || sourceStatus === 'error') return true;
  // `not_installed`: só pula a porta de fonte quando o 1º boot online está prestes a auto-instalar a fonte padrão
  const willAutoInstallDefault =
    mode === 'first_run' && !isOffline && Boolean(getDefaultProviderManifestUrl());
  return !willAutoInstallDefault;
}

export interface OnboardingFinishResult {
  imported: boolean;
  localMediaActivated?: boolean;
  tasteChanged?: boolean;
  starterPlayback?: {
    track: TrackSummary;
    list: TrackSummary[];
    index: number;
  };
}

export interface OnboardingFlowProps extends Omit<OnboardingSetupProps, 'active' | 'onNext'> {
  mode: OnboardingMode;
  initialTaste?: OnboardingTasteProfile | null;
  onEnableLocalMedia?: () => Promise<OnboardingLocalScanResult>;
  onFinish: (result: OnboardingFinishResult) => void;
  /** Voltar na primeira tela ou botão Fechar quando aberto pelo menu ("Personalizar experiência"). */
  onClose: (tasteChanged?: boolean) => void;
}

export const OnboardingFlow: React.FC<OnboardingFlowProps> = ({
  mode,
  initialTaste = null,
  onEnableLocalMedia,
  onClose,
  onFinish,
  ...setupProps
}) => {
  const { width, height } = useWindowDimensions();

  // Fixado no mount para evitar troca brusca de layout durante a transição loading → active
  const [needsSourceFirst] = useState(() =>
    shouldStartWithSourceGate(mode, setupProps.sourceStatus, setupProps.isOffline)
  );
  const [offlineBranch, setOfflineBranch] = useState(false);

  const [page, setPage] = useState(0);
  const [reduceMotion, setReduceMotion] = useState(false);
  const [selectedGenres, setSelectedGenres] = useState<string[]>(() => initialTaste?.genres ?? []);
  const [selectedArtists, setSelectedArtists] = useState<OnboardingArtistPick[]>(
    () => initialTaste?.artists ?? []
  );
  const [savedTaste, setSavedTaste] = useState<OnboardingTasteProfile | null>(initialTaste);
  const [hasImported, setHasImported] = useState(false);
  const [localMediaActivated, setLocalMediaActivated] = useState(false);
  const [hasTasteChanged, setHasTasteChanged] = useState(false);

  const pageCount = !needsSourceFirst ? 4 : offlineBranch ? 2 : 5;
  const tastePageIndex = needsSourceFirst ? 1 : 0;
  const setupPageIndex = needsSourceFirst ? 2 : 1;
  const localPageIndex = needsSourceFirst ? 3 : 2;
  const firstPlayPageIndex = needsSourceFirst ? 4 : 3;
  const isSourceActive = setupProps.sourceStatus === 'active';
  const pagerScrollEnabled = !needsSourceFirst || offlineBranch || isSourceActive;

  const pageRef = useRef(0);
  const offlineBranchRef = useRef(false);
  const tasteChangedRef = useRef(false);
  const isLeavingRef = useRef(false);
  const pagerRef = useRef<ScrollView>(null);
  const scrollX = useRef(new Animated.Value(0)).current;
  // Na primeira execução já nasce opaco, para a tela inicial não aparecer antes
  const opacity = useRef(new Animated.Value(mode === 'first_run' ? 1 : 0)).current;

  offlineBranchRef.current = offlineBranch;

  const fadeTo = useCallback(
    (toValue: number, onEnd?: () => void) => {
      Animated.timing(opacity, {
        toValue,
        duration: FADE_MS,
        easing: getEaseOutCubic(Easing),
        useNativeDriver: true,
      }).start(() => onEnd?.());
    },
    [opacity]
  );

  useEffect(() => {
    if (mode === 'replay') fadeTo(1);
  }, [fadeTo, mode]);

  useEffect(() => {
    let mounted = true;
    void AccessibilityInfo?.isReduceMotionEnabled?.()
      .then((enabled) => {
        if (mounted) setReduceMotion(enabled);
      })
      .catch(() => {});
    return () => {
      mounted = false;
    };
  }, []);

  // Mantém a página ao dobrar/girar a tela ou alternar ramo offline
  useEffect(() => {
    pagerRef.current?.scrollTo?.({ x: pageRef.current * width, animated: false });
  }, [width, offlineBranch]);

  const selectPage = useCallback((next: number, maxPages: number): number => {
    const target = Math.max(0, Math.min(maxPages - 1, next));
    if (target !== pageRef.current) {
      Keyboard?.dismiss?.();
    }
    pageRef.current = target;
    setPage(target);
    return target;
  }, []);

  const goToPage = useCallback(
    (next: number, maxPages: number = pageCount) => {
      const target = selectPage(next, maxPages);
      pagerRef.current?.scrollTo?.({ x: target * width, animated: !reduceMotion });
    },
    [pageCount, reduceMotion, selectPage, width]
  );

  const leave = (afterExit: () => void) => {
    if (isLeavingRef.current) return;
    isLeavingRef.current = true;
    Keyboard?.dismiss?.();
    fadeTo(0, afterExit);
  };

  useBackHandler(
    true,
    () => {
      if (isLeavingRef.current) return true;
      if (pageRef.current > 0) {
        const nextPage = pageRef.current - 1;
        if (offlineBranchRef.current && nextPage === 0) {
          setOfflineBranch(false);
          goToPage(0, 5);
          return true;
        }
        goToPage(nextPage);
        return true;
      }
      // Na primeira execução o Android sai do app e o onboarding continua pendente
      if (mode === 'first_run') return false;
      leave(() => onClose(tasteChangedRef.current));
      return true;
    },
    BACK_PRIORITY.ONBOARDING
  );

  const handleToggleGenre = useCallback((genre: string) => {
    tasteChangedRef.current = true;
    setHasTasteChanged(true);
    setSelectedGenres((prev) => {
      if (prev.includes(genre)) return prev.filter((item) => item !== genre);
      if (prev.length >= MAX_ONBOARDING_GENRES) return prev;
      return [...prev, genre];
    });
  }, []);

  const handleToggleArtist = useCallback((artist: OnboardingArtistPick) => {
    tasteChangedRef.current = true;
    setHasTasteChanged(true);
    setSelectedArtists((prev) => {
      if (prev.some((item) => item.key === artist.key)) {
        return prev.filter((item) => item.key !== artist.key);
      }
      if (prev.length >= MAX_ONBOARDING_ARTISTS) return prev;
      return [...prev, artist];
    });
  }, []);

  const persistTasteDraft = useCallback(async (): Promise<OnboardingTasteProfile | null> => {
    const hasSelections = selectedGenres.length > 0 || selectedArtists.length > 0;
    if (!tasteChangedRef.current && !hasSelections) return savedTaste;
    try {
      const saved = await saveOnboardingTaste({
        genres: selectedGenres,
        artists: selectedArtists,
      });
      const next = hasOnboardingTasteSelections(saved) ? saved : null;
      setSavedTaste(next);
      return next;
    } catch {
      return savedTaste;
    }
  }, [savedTaste, selectedArtists, selectedGenres]);

  const handleTasteContinue = useCallback(() => {
    void persistTasteDraft();
    goToPage(setupPageIndex);
  }, [goToPage, persistTasteDraft, setupPageIndex]);

  const handleTasteSkip = useCallback(() => {
    goToPage(setupPageIndex);
  }, [goToPage, setupPageIndex]);

  const handleSetupNext = useCallback(
    (result: { imported: boolean }) => {
      if (result.imported) setHasImported(true);
      goToPage(localPageIndex);
    },
    [goToPage, localPageIndex]
  );

  const handleLocalInlineNext = useCallback(
    (activated: boolean) => {
      if (activated) setLocalMediaActivated(true);
      goToPage(firstPlayPageIndex);
    },
    [firstPlayPageIndex, goToPage]
  );

  const handleEnterOfflineBranch = useCallback(() => {
    setOfflineBranch(true);
    goToPage(1, 2);
  }, [goToPage]);

  const handleBackToSourceGate = useCallback(() => {
    setOfflineBranch(false);
    goToPage(0, 5);
  }, [goToPage]);

  const effectiveImported =
    hasImported ||
    setupProps.importJob?.status === 'running' ||
    setupProps.importJob?.status === 'paused_offline' ||
    (setupProps.importJob?.playlistsImported ?? 0) > 0;

  const activeTaste: OnboardingTasteProfile | null =
    selectedGenres.length > 0 || selectedArtists.length > 0
      ? {
          genres: selectedGenres,
          artists: selectedArtists,
          updatedAt: savedTaste?.updatedAt || Date.now(),
        }
      : null;

  const hiddenUnless = (isCurrent: boolean) =>
    ({
      importantForAccessibility: isCurrent ? 'auto' : 'no-hide-descendants',
      accessibilityElementsHidden: !isCurrent,
    }) as const;

  const glowLayers = !needsSourceFirst
    ? GLOW_STANDARD_4
    : offlineBranch
      ? GLOW_OFFLINE_2
      : GLOW_SOURCE_FIRST_5;
  const glowInputRange = Array.from({ length: pageCount }, (_, i) => i * width);

  return (
    <Animated.View
      style={[styles.root, { opacity }]}
      testID="onboarding-flow"
      accessibilityViewIsModal
    >
      {glowLayers.map(({ color, outputRange }) => (
        <Animated.View
          key={`${pageCount}-${color}`}
          style={[
            styles.glowLayer,
            {
              opacity: scrollX.interpolate({
                inputRange: glowInputRange,
                outputRange: [...outputRange],
                extrapolate: 'clamp',
              }),
            },
          ]}
          pointerEvents="none"
          testID="onboarding-glow"
        >
          <OnboardingGlow color={color} width={width} height={Math.round(height * 0.62)} />
        </Animated.View>
      ))}

      <View style={styles.header}>
        <Image
          source={HEADER_LOGO}
          style={styles.logo}
          resizeMode="contain"
          accessibilityRole="image"
          accessibilityLabel="Sonary"
        />
        <View
          style={styles.dots}
          accessible
          accessibilityLabel={`Etapa ${page + 1} de ${pageCount}`}
          testID="onboarding-progress"
        >
          {Array.from({ length: pageCount }, (_, index) => (
            <View key={index} style={[styles.dot, index === page && styles.dotActive]} />
          ))}
        </View>
        {mode === 'replay' ? (
          <TouchableOpacity
            style={styles.skipBtn}
            onPress={() => {
              if (tasteChangedRef.current) void persistTasteDraft();
              leave(() => onClose(tasteChangedRef.current));
            }}
            activeOpacity={0.7}
            accessibilityRole="button"
            accessibilityLabel="Fechar personalização"
            testID="onboarding-close"
          >
            <Text style={styles.skipText}>Fechar</Text>
          </TouchableOpacity>
        ) : (
          <View style={styles.skipBtn} />
        )}
      </View>

      <Animated.ScrollView
        ref={pagerRef as any}
        style={styles.pager}
        horizontal
        pagingEnabled
        scrollEnabled={pagerScrollEnabled}
        bounces={false}
        overScrollMode="never"
        showsHorizontalScrollIndicator={false}
        scrollEventThrottle={16}
        onScroll={Animated.event([{ nativeEvent: { contentOffset: { x: scrollX } } }], {
          useNativeDriver: true,
        })}
        onMomentumScrollEnd={(event: { nativeEvent: { contentOffset: { x: number } } }) => {
          const next = Math.round(event.nativeEvent.contentOffset.x / Math.max(1, width));
          if (
            !offlineBranch &&
            pageRef.current === tastePageIndex &&
            next > tastePageIndex &&
            tasteChangedRef.current
          ) {
            void persistTasteDraft();
          }
          if (offlineBranch && next === 0) {
            setOfflineBranch(false);
            selectPage(0, 5);
            return;
          }
          selectPage(next, pageCount);
        }}
        testID="onboarding-pager"
      >
        {needsSourceFirst ? (
          <View style={{ width }} {...hiddenUnless(page === 0)}>
            <OnboardingSourceGateStep
              sourceStatus={setupProps.sourceStatus}
              isOffline={setupProps.isOffline}
              onOpenSource={setupProps.onOpenSource}
              onContinueWithSource={() => goToPage(1, 5)}
              onSkipWithoutSource={handleEnterOfflineBranch}
            />
          </View>
        ) : null}

        {needsSourceFirst && offlineBranch ? (
          <View style={{ width }} {...hiddenUnless(page === 1)}>
            <OnboardingLocalMediaStep
              variant="terminal"
              onEnableLocalMedia={onEnableLocalMedia}
              onPlayLocalTrack={(track, list, index) =>
                leave(() =>
                  onFinish({
                    imported: false,
                    localMediaActivated: true,
                    starterPlayback: { track, list, index },
                  })
                )
              }
              onFinishLocal={(activated) =>
                leave(() =>
                  onFinish({
                    imported: false,
                    localMediaActivated: activated,
                  })
                )
              }
              onBackToSource={handleBackToSourceGate}
            />
          </View>
        ) : (
          <>
            <View style={{ width }} {...hiddenUnless(page === tastePageIndex)}>
              <OnboardingTasteStep
                active={page === tastePageIndex}
                sourceStatus={setupProps.sourceStatus}
                isOffline={setupProps.isOffline}
                selectedGenres={selectedGenres}
                selectedArtists={selectedArtists}
                onToggleGenre={handleToggleGenre}
                onToggleArtist={handleToggleArtist}
                onContinue={handleTasteContinue}
                onSkipStep={handleTasteSkip}
              />
            </View>

            <View style={{ width }} {...hiddenUnless(page === setupPageIndex)}>
              <OnboardingSetup
                {...setupProps}
                active={page === setupPageIndex}
                onNext={handleSetupNext}
              />
            </View>

            <View style={{ width }} {...hiddenUnless(page === localPageIndex)}>
              <OnboardingLocalMediaStep
                variant="inline"
                onEnableLocalMedia={onEnableLocalMedia}
                onPlayLocalTrack={(track, list, index) => {
                  if (tasteChangedRef.current) void persistTasteDraft();
                  leave(() =>
                    onFinish({
                      imported: effectiveImported,
                      localMediaActivated: true,
                      tasteChanged: tasteChangedRef.current,
                      starterPlayback: { track, list, index },
                    })
                  );
                }}
                onNext={handleLocalInlineNext}
              />
            </View>

            <View style={{ width }} {...hiddenUnless(page === firstPlayPageIndex)}>
              <OnboardingFirstPlayStep
                active={page === firstPlayPageIndex}
                prefetch={!offlineBranch && page >= setupPageIndex}
                tasteChanged={hasTasteChanged}
                sourceStatus={setupProps.sourceStatus}
                isOffline={setupProps.isOffline}
                taste={activeTaste}
                hasImportedPlaylists={effectiveImported}
                onPlayTrack={(track, list, index) => {
                  if (tasteChangedRef.current) void persistTasteDraft();
                  leave(() =>
                    onFinish({
                      imported: effectiveImported,
                      localMediaActivated,
                      tasteChanged: tasteChangedRef.current,
                      starterPlayback: { track, list, index },
                    })
                  );
                }}
                onFinishSilent={() => {
                  if (tasteChangedRef.current) void persistTasteDraft();
                  leave(() =>
                    onFinish({
                      imported: effectiveImported,
                      localMediaActivated,
                      tasteChanged: tasteChangedRef.current,
                    })
                  );
                }}
              />
            </View>
          </>
        )}
      </Animated.ScrollView>
    </Animated.View>
  );
};

const styles = StyleSheet.create({
  root: {
    ...StyleSheet.absoluteFillObject,
    zIndex: 200,
    paddingTop: ANDROID_STATUS_BAR_HEIGHT,
    backgroundColor: theme.colors.background,
  },
  glowLayer: { position: 'absolute', top: 0, left: 0, right: 0 },
  header: {
    height: 56,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
  },
  logo: { width: 84, height: 28 },
  dots: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  dot: { width: 6, height: 6, borderRadius: 3, backgroundColor: 'rgba(255, 255, 255, 0.28)' },
  dotActive: { width: 20, backgroundColor: '#FFFFFF' },
  skipBtn: { width: 84, minHeight: 48, alignItems: 'flex-end', justifyContent: 'center' },
  skipText: { color: theme.colors.textSecondary, fontSize: 15, fontWeight: '600' },
  pager: { flex: 1 },
});
