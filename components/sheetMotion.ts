import { useCallback, useEffect, useMemo, useRef } from 'react';
import {
  Animated,
  Dimensions,
  LayoutChangeEvent,
  PanResponder,
  PanResponderInstance,
} from 'react-native';
import {
  animateSheetIn,
  animateSheetOut,
  getSheetDragOffset,
  getSheetGesture,
  getSheetTravel,
  settleSheetBack,
  SheetGesture,
} from './springMotion';

export const SHEET_ENTER_MS = 220;
const INITIAL_SHEET_OFFSET = 320;
const DISMISS_SHEET_OFFSET = 560;
const MODAL_SHOW_FALLBACK_MS = 180;
/** Quadros de espera pela primeira medida da folha antes de usar a distância padrão. */
const MAX_MEASURE_FRAMES = 4;

/**
 * Agenda execução no próximo frame de UI quando `requestAnimationFrame` está disponível
 * (React Native Android/iOS), garantindo que o frame inicial oculto seja pintado antes
 * da transição iniciar. Em ambiente de teste headless sem rAF, executa imediatamente.
 */
export function scheduleNextFrame(callback: () => void): () => void {
  if (typeof requestAnimationFrame === 'function') {
    const id = requestAnimationFrame(callback);
    return () => cancelAnimationFrame(id);
  }
  callback();
  return () => {};
}

/**
 * Espera alguns quadros pela altura da folha (o `onLayout` chega depois da montagem) para ela partir
 * da borda da tela, e não de uma altura fixa.
 */
export function whenSheetMeasured(
  heightRef: { current: number },
  callback: () => void
): () => void {
  let cancel = () => {};
  const attempt = (framesLeft: number) => {
    if (heightRef.current > 0 || framesLeft <= 0) {
      callback();
      return;
    }
    cancel = scheduleNextFrame(() => attempt(framesLeft - 1));
  };
  attempt(MAX_MEASURE_FRAMES);
  return () => cancel();
}

export interface UseModalEnterOptions {
  visible: boolean;
  onReset: () => void;
  onAnimateIn: () => { stop: () => void } | void;
}

/**
 * Sincroniza animações de entrada dentro de `<Modal>` com o evento nativo `onShow`.
 * No Android, `<Modal>` cria a janela Dialog de forma assíncrona (~60–120ms); iniciar
 * animações curtas antes do `onShow` faz a transição terminar antes do Dialog aparecer.
 */
export function useModalEnterAnimation({
  visible,
  onReset,
  onAnimateIn,
}: UseModalEnterOptions): { onModalShow: () => void } {
  const hasEnteredRef = useRef(false);
  const visibleRef = useRef(visible);
  visibleRef.current = visible;

  const animRef = useRef<{ stop: () => void } | null>(null);
  const fallbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancelFrameRef = useRef<(() => void) | null>(null);

  const callbacksRef = useRef({ onReset, onAnimateIn });
  callbacksRef.current = { onReset, onAnimateIn };

  const clearPendingTimers = useCallback(() => {
    if (fallbackTimerRef.current) {
      clearTimeout(fallbackTimerRef.current);
      fallbackTimerRef.current = null;
    }
    if (cancelFrameRef.current) {
      cancelFrameRef.current();
      cancelFrameRef.current = null;
    }
  }, []);

  const triggerEnter = useCallback(() => {
    if (!visibleRef.current || hasEnteredRef.current) return;
    hasEnteredRef.current = true;
    clearPendingTimers();

    cancelFrameRef.current = scheduleNextFrame(() => {
      cancelFrameRef.current = null;
      if (!visibleRef.current) return;
      animRef.current?.stop();
      const maybeAnim = callbacksRef.current.onAnimateIn();
      if (maybeAnim && typeof maybeAnim.stop === 'function') {
        animRef.current = maybeAnim;
      }
    });
  }, [clearPendingTimers]);

  useEffect(() => {
    clearPendingTimers();
    animRef.current?.stop();
    animRef.current = null;

    if (!visible) {
      hasEnteredRef.current = false;
      callbacksRef.current.onReset();
      return;
    }

    if (!hasEnteredRef.current) {
      callbacksRef.current.onReset();
      // Fallback de segurança caso alguma build/mock não dispare `onShow`
      fallbackTimerRef.current = setTimeout(triggerEnter, MODAL_SHOW_FALLBACK_MS);
    }

    return () => {
      clearPendingTimers();
      animRef.current?.stop();
      animRef.current = null;
    };
  }, [visible, clearPendingTimers, triggerEnter]);

  return { onModalShow: triggerEnter };
}

export interface UseBottomSheetOptions {
  visible: boolean;
  onClose: () => void;
  /** Distâncias usadas só enquanto a folha não foi medida por `onSheetLayout`. */
  initialOffset?: number;
  dismissOffset?: number;
}

export interface BottomSheetController {
  translateY: Animated.Value;
  backdropOpacity: Animated.Value;
  onModalShow: () => void;
  onSheetLayout: (event: LayoutChangeEvent) => void;
  dismissSheet: (afterDismiss?: () => void) => void;
  panResponder: PanResponderInstance;
}

/**
 * Controlador compartilhado para Bottom Sheets com entrada sincronizada ao `<Modal onShow>`,
 * gesto de arrasto com elástico superior e saída animada antes do `onClose`.
 */
export function useBottomSheetController({
  visible,
  onClose,
  initialOffset = INITIAL_SHEET_OFFSET,
  dismissOffset = DISMISS_SHEET_OFFSET,
}: UseBottomSheetOptions): BottomSheetController {
  const translateY = useRef(new Animated.Value(initialOffset)).current;
  const backdropOpacity = useRef(new Animated.Value(0)).current;
  const isDismissingRef = useRef(false);
  const exitAnimRef = useRef<Animated.CompositeAnimation | null>(null);
  const heightRef = useRef(0);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (visible) {
      isDismissingRef.current = false;
    }
    return () => {
      exitAnimRef.current?.stop();
    };
  }, [visible]);

  const { onModalShow } = useModalEnterAnimation({
    visible,
    onReset: () => {
      isDismissingRef.current = false;
      heightRef.current = 0;
      // Fora da tela até a entrada começar: uma folha alta apareceria pela metade
      translateY.setValue(Math.max(initialOffset, Dimensions.get('window').height));
      backdropOpacity.setValue(0);
    },
    onAnimateIn: () => {
      let anim: Animated.CompositeAnimation | null = null;
      const cancelWait = whenSheetMeasured(heightRef, () => {
        if (isDismissingRef.current) return;
        anim = animateSheetIn(
          translateY,
          backdropOpacity,
          getSheetTravel(heightRef.current, initialOffset)
        );
        anim.start();
      });
      return {
        stop: () => {
          cancelWait();
          anim?.stop();
        },
      };
    },
  });

  const onSheetLayout = useCallback((event: LayoutChangeEvent) => {
    heightRef.current = event.nativeEvent.layout.height;
  }, []);

  const runDismiss = useCallback(
    (afterDismiss?: () => void, gesture?: SheetGesture) => {
      if (isDismissingRef.current) return;
      isDismissingRef.current = true;
      exitAnimRef.current?.stop();
      const anim = animateSheetOut(
        translateY,
        backdropOpacity,
        getSheetTravel(heightRef.current, dismissOffset),
        gesture
      );
      exitAnimRef.current = anim;
      anim.start(({ finished }) => {
        if (finished) {
          onCloseRef.current();
          afterDismiss?.();
        } else {
          isDismissingRef.current = false;
        }
      });
    },
    [translateY, backdropOpacity, dismissOffset]
  );

  const dismissSheet = useCallback(
    (afterDismiss?: () => void) => runDismiss(afterDismiss),
    [runDismiss]
  );

  const dismissRef = useRef(runDismiss);
  dismissRef.current = runDismiss;

  const panResponder = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => true,
        onMoveShouldSetPanResponder: (_, gs) =>
          Math.abs(gs.dy) > 3 && Math.abs(gs.dy) > Math.abs(gs.dx),
        onPanResponderMove: (_, gs) => {
          translateY.setValue(getSheetDragOffset(gs.dy));
        },
        onPanResponderRelease: (_, gs) => {
          const gesture = getSheetGesture(gs);
          if (gs.dy > 70 || gs.vy > 0.5) {
            dismissRef.current(undefined, gesture);
          } else {
            settleSheetBack(translateY, gesture).start();
          }
        },
        onPanResponderTerminate: (_, gs) => {
          settleSheetBack(translateY, {
            from: getSheetDragOffset(gs?.dy ?? 0),
            velocity: 0,
          }).start();
        },
      }),
    [translateY]
  );

  return {
    translateY,
    backdropOpacity,
    onModalShow,
    onSheetLayout,
    dismissSheet,
    panResponder,
  };
}
