/**
 * Onboarding interativo do Sonary em 3 etapas reais:
 * 1) Seu som (gêneros + busca opcional de artistas)
 * 2) Suas playlists (fonte + importação externa)
 * 3) Primeiro play (faixas reais prontas para tocar ou entrar no app)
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
import { OnboardingSetup, OnboardingSetupProps } from './OnboardingSetup';
import { OnboardingTasteStep } from './OnboardingTasteStep';

const HEADER_LOGO = require('../assets/brand-logo-header.png');
const ANDROID_STATUS_BAR_HEIGHT = Platform.OS === 'android' ? StatusBar.currentHeight ?? 0 : 0;
const STEP_TASTE = 0;
const STEP_SETUP = 1;
const STEP_FIRST_PLAY = 2;
const PAGE_COUNT = 3;
const GLOW_LAYERS = [
  { color: '#8F0011', outputRange: [1, 0, 0] },
  { color: '#1DB954', outputRange: [0, 1, 0] },
  { color: '#5B21B6', outputRange: [0, 0, 1] },
] as const;
const FADE_MS = 220;

export interface OnboardingFinishResult {
  imported: boolean;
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
  onFinish: (result: OnboardingFinishResult) => void;
  /** Voltar na primeira tela ou botão Fechar quando aberto pelo menu ("Personalizar experiência"). */
  onClose: (tasteChanged?: boolean) => void;
}

export const OnboardingFlow: React.FC<OnboardingFlowProps> = ({
  mode,
  initialTaste = null,
  onClose,
  onFinish,
  ...setupProps
}) => {
  const { width, height } = useWindowDimensions();
  const [page, setPage] = useState(STEP_TASTE);
  const [reduceMotion, setReduceMotion] = useState(false);
  const [selectedGenres, setSelectedGenres] = useState<string[]>(() => initialTaste?.genres ?? []);
  const [selectedArtists, setSelectedArtists] = useState<OnboardingArtistPick[]>(
    () => initialTaste?.artists ?? []
  );
  const [savedTaste, setSavedTaste] = useState<OnboardingTasteProfile | null>(initialTaste);
  const [hasImported, setHasImported] = useState(false);

  const pageRef = useRef(STEP_TASTE);
  const tasteChangedRef = useRef(false);
  const isLeavingRef = useRef(false);
  const pagerRef = useRef<ScrollView>(null);
  const scrollX = useRef(new Animated.Value(0)).current;
  // Na primeira execução já nasce opaco, para a tela inicial não aparecer antes
  const opacity = useRef(new Animated.Value(mode === 'first_run' ? 1 : 0)).current;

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

  // Mantém a página ao dobrar ou girar a tela
  useEffect(() => {
    pagerRef.current?.scrollTo?.({ x: pageRef.current * width, animated: false });
  }, [width]);

  const selectPage = (next: number): number => {
    const target = Math.max(0, Math.min(PAGE_COUNT - 1, next));
    if (target !== pageRef.current) {
      Keyboard?.dismiss?.();
    }
    pageRef.current = target;
    setPage(target);
    return target;
  };

  const goToPage = (next: number) => {
    const target = selectPage(next);
    pagerRef.current?.scrollTo?.({ x: target * width, animated: !reduceMotion });
  };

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
        goToPage(pageRef.current - 1);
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
    setSelectedGenres((prev) => {
      if (prev.includes(genre)) return prev.filter((item) => item !== genre);
      if (prev.length >= MAX_ONBOARDING_GENRES) return prev;
      return [...prev, genre];
    });
  }, []);

  const handleToggleArtist = useCallback((artist: OnboardingArtistPick) => {
    tasteChangedRef.current = true;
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
    goToPage(STEP_SETUP);
  }, [persistTasteDraft]);

  const handleTasteSkip = useCallback(() => {
    goToPage(STEP_SETUP);
  }, []);

  const handleSetupNext = useCallback((result: { imported: boolean }) => {
    if (result.imported) setHasImported(true);
    goToPage(STEP_FIRST_PLAY);
  }, []);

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

  const glowInputRange = [0, width, width * 2];

  return (
    <Animated.View
      style={[styles.root, { opacity }]}
      testID="onboarding-flow"
      accessibilityViewIsModal
    >
      {GLOW_LAYERS.map(({ color, outputRange }) => (
        <Animated.View
          key={color}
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
          accessibilityLabel={`Etapa ${page + 1} de ${PAGE_COUNT}`}
          testID="onboarding-progress"
        >
          {Array.from({ length: PAGE_COUNT }, (_, index) => (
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
        bounces={false}
        overScrollMode="never"
        showsHorizontalScrollIndicator={false}
        scrollEventThrottle={16}
        onScroll={Animated.event([{ nativeEvent: { contentOffset: { x: scrollX } } }], {
          useNativeDriver: true,
        })}
        onMomentumScrollEnd={(event: { nativeEvent: { contentOffset: { x: number } } }) => {
          const next = Math.round(event.nativeEvent.contentOffset.x / Math.max(1, width));
          if (pageRef.current === STEP_TASTE && next > STEP_TASTE && tasteChangedRef.current) {
            void persistTasteDraft();
          }
          selectPage(next);
        }}
        testID="onboarding-pager"
      >
        <View style={{ width }} {...hiddenUnless(page === STEP_TASTE)}>
          <OnboardingTasteStep
            active={page === STEP_TASTE}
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

        <View style={{ width }} {...hiddenUnless(page === STEP_SETUP)}>
          <OnboardingSetup
            {...setupProps}
            active={page === STEP_SETUP}
            onNext={handleSetupNext}
          />
        </View>

        <View style={{ width }} {...hiddenUnless(page === STEP_FIRST_PLAY)}>
          <OnboardingFirstPlayStep
            active={page === STEP_FIRST_PLAY}
            sourceStatus={setupProps.sourceStatus}
            isOffline={setupProps.isOffline}
            taste={activeTaste}
            hasImportedPlaylists={effectiveImported}
            onPlayTrack={(track, list, index) => {
              if (tasteChangedRef.current) void persistTasteDraft();
              leave(() =>
                onFinish({
                  imported: effectiveImported,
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
                  tasteChanged: tasteChangedRef.current,
                })
              );
            }}
          />
        </View>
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
