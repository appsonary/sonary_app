import React, { useEffect, useRef, useState } from 'react';
import {
  Animated,
  Easing,
  LayoutChangeEvent,
  Platform,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { getEaseOutCubic } from '../theme';

export type ToastVariant = 'success' | 'error' | 'info' | 'warning' | 'offline';

export const TOAST_ANIMATION_MS = 220;
export const DEFAULT_TOAST_HEIGHT = 30;

export const TOAST_VARIANT_COLORS: Record<ToastVariant, string> = {
  success: '#1F8A3B',
  error: '#D92D20',
  info: '#2563EB',
  warning: '#B45309',
  offline: '#2A2A2E',
};

export interface ToastBannerProps {
  message: string | null | undefined;
  variant?: ToastVariant;
  onDismiss?: () => void;
  onHeightChange?: (height: number) => void;
  bottomInset?: number;
  /** Eleva o anchor do toast acima da barra de navegação preta nas telas fora do player expandido. */
  bottomOffset?: number;
}

/**
 * Faixa inferior full-width para feedback de sucesso, erro e info.
 * Sobe suavemente na borda inferior (empurrando o menu/mini player na tela principal via `onHeightChange`)
 * e também funciona de forma consistente no rodapé de modais fullscreen.
 */
export function ToastBanner({
  message,
  variant = 'success',
  onDismiss,
  onHeightChange,
  bottomInset = Platform.OS === 'ios' ? 14 : 0,
  bottomOffset = 0,
}: ToastBannerProps) {
  const [rendered, setRendered] = useState<{ message: string; variant: ToastVariant } | null>(
    message ? { message, variant } : null
  );
  const measuredHeightRef = useRef(DEFAULT_TOAST_HEIGHT + bottomInset);
  const lastReportedHeightRef = useRef<number | null>(null);
  const translateY = useRef(
    new Animated.Value(message ? 0 : DEFAULT_TOAST_HEIGHT + bottomInset)
  ).current;
  const activeAnimRef = useRef<Animated.CompositeAnimation | null>(null);
  const isMountedVisibleRef = useRef(Boolean(message));

  const isVisible = Boolean(message);

  // Atualiza conteúdo exibido apenas quando há mensagem ativa (não interfere na saída)
  useEffect(() => {
    if (message) {
      setRendered({ message, variant });
    }
  }, [message, variant]);

  // Controla entrada/saída exclusivamente por `isVisible` para que reset de `variant`
  // durante o dismiss (ex.: setToastMessage(null) seguido de setToastVariant('success'))
  // não cancele a animação de saída deixando o toast preso na tela.
  useEffect(() => {
    const easeOut = getEaseOutCubic(Easing);
    activeAnimRef.current?.stop();

    if (isVisible) {
      const wasHidden = !isMountedVisibleRef.current;
      isMountedVisibleRef.current = true;

      if (wasHidden) {
        translateY.setValue(measuredHeightRef.current);
      }

      const anim = Animated.timing(translateY, {
        toValue: 0,
        duration: TOAST_ANIMATION_MS,
        easing: easeOut,
        useNativeDriver: true,
      });
      activeAnimRef.current = anim;
      anim.start();
    } else if (isMountedVisibleRef.current) {
      isMountedVisibleRef.current = false;
      const anim = Animated.timing(translateY, {
        toValue: measuredHeightRef.current,
        duration: TOAST_ANIMATION_MS,
        easing: easeOut,
        useNativeDriver: true,
      });
      activeAnimRef.current = anim;
      anim.start(({ finished }) => {
        if (finished !== false && !isMountedVisibleRef.current) {
          setRendered(null);
        }
      });
    }

    return () => {
      activeAnimRef.current?.stop();
    };
  }, [isVisible, translateY]);

  if (!rendered) return null;

  const activeVariant = rendered.variant;
  const isError = activeVariant === 'error';
  const isInfo = activeVariant === 'info';
  const isWarning = activeVariant === 'warning';
  const isOffline = activeVariant === 'offline';
  const backgroundColor = TOAST_VARIANT_COLORS[activeVariant] || TOAST_VARIANT_COLORS.success;

  const handleLayout = (event: LayoutChangeEvent) => {
    const h = Math.round(event.nativeEvent.layout.height);
    if (h > 0) {
      measuredHeightRef.current = h;
      if (h !== lastReportedHeightRef.current) {
        lastReportedHeightRef.current = h;
        onHeightChange?.(h);
      }
    }
  };

  return (
    <View
      style={bottomOffset > 0 ? [styles.anchor, { bottom: bottomOffset }] : styles.anchor}
      pointerEvents="box-none"
      testID="toast-banner"
    >
      <Animated.View
        onLayout={handleLayout}
        style={[
          styles.toastBar,
          {
            backgroundColor,
            paddingBottom: bottomInset,
            transform: [{ translateY }],
          },
        ]}
      >
        <TouchableOpacity
          style={styles.toastTouchable}
          activeOpacity={0.85}
          onPress={onDismiss}
          accessibilityRole="button"
          accessibilityLabel={
            isError
              ? 'Fechar notificação de erro'
              : isWarning
                ? 'Fechar aviso de conexão'
                : isOffline
                  ? 'Fechar aviso sem conexão'
                  : isInfo
                    ? 'Fechar notificação informativa'
                    : 'Fechar notificação de sucesso'
          }
        >
          <Text style={styles.toastText} numberOfLines={2} ellipsizeMode="tail">
            {rendered.message}
          </Text>
        </TouchableOpacity>
      </Animated.View>
    </View>
  );
}

const styles = StyleSheet.create({
  anchor: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    zIndex: 9999,
    elevation: 20,
    overflow: 'hidden',
  },
  toastBar: {
    width: '100%',
    minHeight: DEFAULT_TOAST_HEIGHT,
  },
  toastTouchable: {
    width: '100%',
    minHeight: DEFAULT_TOAST_HEIGHT,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 16,
    paddingVertical: 5,
  },
  toastText: {
    color: '#FFFFFF',
    fontSize: 12,
    fontWeight: '600',
    lineHeight: 16,
    textAlign: 'center',
    flexShrink: 1,
  },
});

export default ToastBanner;
