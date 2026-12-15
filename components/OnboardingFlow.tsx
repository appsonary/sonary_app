/**
 * Apresentação do Sonary: carrossel de funcionalidades seguido da preparação opcional.
 * É uma camada da própria tela (não um <Modal>) para que os modais de fonte e importação abram por
 * cima e o host da extensão continue montado.
 */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AccessibilityInfo,
  Animated,
  Easing,
  Image,
  Platform,
  ScrollView,
  StatusBar,
  StyleSheet,
  Text,
  TouchableOpacity,
  useWindowDimensions,
  View,
} from 'react-native';
import { BACK_PRIORITY, useBackHandler } from '../services/backNavigation';
import type { OnboardingMode } from '../services/onboarding';
import { getEaseOutCubic, theme } from '../theme';
import { OnboardingGlow } from './OnboardingGlow';
import { ONBOARDING_SLIDES, PreviewFrame } from './OnboardingPreviews';
import { OnboardingSetup, OnboardingSetupProps } from './OnboardingSetup';

const HEADER_LOGO = require('../assets/brand-logo-header.png');
const ANDROID_STATUS_BAR_HEIGHT = Platform.OS === 'android' ? StatusBar.currentHeight ?? 0 : 0;
const SETUP_PAGE = ONBOARDING_SLIDES.length;
const PAGE_COUNT = SETUP_PAGE + 1;
/** Uma cor por etapa; a preparação volta ao vermelho da marca. */
const PAGE_GLOWS = [...ONBOARDING_SLIDES.map((slide) => slide.glow), ONBOARDING_SLIDES[0].glow];
/** Cabeçalho, textos, botão e respiros: o que sobra da tela é da miniatura. */
const CHROME_HEIGHT = 420;
const CONTINUE_AREA_HEIGHT = 76;
const FADE_MS = 220;

export interface OnboardingFlowProps extends Omit<OnboardingSetupProps, 'active'> {
  mode: OnboardingMode;
  /** Voltar na primeira tela quando o onboarding foi aberto pelo menu. */
  onClose: () => void;
}

export const OnboardingFlow: React.FC<OnboardingFlowProps> = ({
  mode,
  onClose,
  onFinish,
  ...setupProps
}) => {
  const { width, height } = useWindowDimensions();
  const [page, setPage] = useState(0);
  const [reduceMotion, setReduceMotion] = useState(false);
  const pageRef = useRef(0);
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
      leave(onClose);
      return true;
    },
    BACK_PRIORITY.ONBOARDING
  );

  const previewHeight = Math.round(Math.max(230, Math.min(540, height - CHROME_HEIGHT)));
  const aroundPage = (index: number, outputRange: number[]) =>
    scrollX.interpolate({
      inputRange: [(index - 1) * width, index * width, (index + 1) * width],
      outputRange,
      extrapolate: 'clamp',
    });
  const hiddenUnless = (isCurrent: boolean) =>
    ({
      importantForAccessibility: isCurrent ? 'auto' : 'no-hide-descendants',
      accessibilityElementsHidden: !isCurrent,
    }) as const;

  return (
    <Animated.View
      style={[styles.root, { opacity }]}
      testID="onboarding-flow"
      accessibilityViewIsModal
    >
      {PAGE_GLOWS.map((color, index) => (
        <Animated.View
          key={index}
          style={[styles.glowLayer, { opacity: aroundPage(index, [0, 1, 0]) }]}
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
        {page < SETUP_PAGE ? (
          <TouchableOpacity
            style={styles.skipBtn}
            onPress={() => goToPage(SETUP_PAGE)}
            activeOpacity={0.7}
            accessibilityRole="button"
            accessibilityLabel="Pular apresentação"
            testID="onboarding-skip"
          >
            <Text style={styles.skipText}>Pular</Text>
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
        onMomentumScrollEnd={(event: { nativeEvent: { contentOffset: { x: number } } }) =>
          selectPage(Math.round(event.nativeEvent.contentOffset.x / Math.max(1, width)))
        }
        testID="onboarding-pager"
      >
        {ONBOARDING_SLIDES.map(({ id, title, body, glow, Preview }, index) => (
          <View
            key={id}
            style={[styles.page, { width }]}
            {...hiddenUnless(index === page)}
            testID={`onboarding-slide-${id}`}
          >
            <ScrollView
              contentContainerStyle={styles.slideContent}
              showsVerticalScrollIndicator={false}
              nestedScrollEnabled
            >
              <Animated.View
                style={[
                  styles.previewBox,
                  !reduceMotion && {
                    opacity: aroundPage(index, [0, 1, 0]),
                    transform: [
                      { translateX: aroundPage(index, [width * 0.18, 0, -width * 0.18]) },
                    ],
                  },
                ]}
                {...hiddenUnless(false)}
                pointerEvents="none"
              >
                <PreviewFrame height={previewHeight}>
                  <Preview glow={glow} />
                </PreviewFrame>
              </Animated.View>
              <View style={styles.texts}>
                <Text style={styles.title} accessibilityRole="header">
                  {title}
                </Text>
                <Text style={styles.body}>{body}</Text>
              </View>
            </ScrollView>
          </View>
        ))}
        <View style={{ width }} {...hiddenUnless(page === SETUP_PAGE)}>
          <OnboardingSetup
            {...setupProps}
            active={page === SETUP_PAGE}
            onFinish={(result) => leave(() => onFinish(result))}
          />
        </View>
      </Animated.ScrollView>

      <Animated.View
        style={[
          styles.continueArea,
          {
            opacity: scrollX.interpolate({
              inputRange: [(SETUP_PAGE - 1) * width, (SETUP_PAGE - 0.5) * width],
              outputRange: [1, 0],
              extrapolate: 'clamp',
            }),
          },
        ]}
        pointerEvents={page < SETUP_PAGE ? 'box-none' : 'none'}
        {...hiddenUnless(page < SETUP_PAGE)}
      >
        <TouchableOpacity
          style={styles.continueBtn}
          onPress={() => goToPage(pageRef.current + 1)}
          disabled={page >= SETUP_PAGE}
          activeOpacity={0.85}
          accessibilityRole="button"
          accessibilityLabel="Continuar"
          testID="onboarding-continue"
        >
          <Text style={styles.continueText}>Continuar</Text>
        </TouchableOpacity>
      </Animated.View>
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
  page: { paddingBottom: CONTINUE_AREA_HEIGHT },
  slideContent: {
    flexGrow: 1,
    justifyContent: 'center',
    alignItems: 'center',
    paddingHorizontal: 28,
    paddingVertical: 12,
  },
  previewBox: { alignItems: 'center', marginBottom: 26 },
  // Altura de 2 + 2 linhas: a miniatura não muda de lugar entre as etapas
  texts: { alignItems: 'center', minHeight: 118 },
  title: {
    color: theme.colors.textPrimary,
    fontSize: 26,
    lineHeight: 32,
    fontWeight: '700',
    letterSpacing: -0.4,
    textAlign: 'center',
    maxWidth: 400,
  },
  body: {
    color: theme.colors.textSecondary,
    fontSize: 15,
    lineHeight: 22,
    textAlign: 'center',
    marginTop: 10,
    maxWidth: 360,
  },
  continueArea: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    height: CONTINUE_AREA_HEIGHT,
    paddingHorizontal: 24,
    alignItems: 'center',
  },
  continueBtn: {
    width: '100%',
    maxWidth: 412,
    minHeight: 52,
    borderRadius: 26,
    backgroundColor: '#FFFFFF',
    alignItems: 'center',
    justifyContent: 'center',
  },
  continueText: { color: '#030303', fontSize: 16, fontWeight: '700' },
});
