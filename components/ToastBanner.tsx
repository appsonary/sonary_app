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
import { AlertCircle, CheckCircle2, Info } from 'lucide-react-native';
import { getEaseOutCubic } from '../theme';

export type ToastVariant = 'success' | 'error' | 'info';

export const TOAST_ANIMATION_MS = 220;
export const DEFAULT_TOAST_HEIGHT = 38;

export const TOAST_VARIANT_COLORS: Record<ToastVariant, string> = {
  success: '#1F8A3B',
  error: '#D92D20',
  info: '#2563EB',
};

export interface ToastBannerProps {
  message: string | null | undefined;
  variant?: ToastVariant;
  onDismiss?: () => void;
  onHeightChange?: (height: number) => void;
  bottomInset?: number;
}

/**
 * Faixa inferior full-width estilo Spotify/YouTube para feedback de sucesso, erro e info.
 * Sobe suavemente na borda inferior (empurrando o menu/mini player na tela principal via `onHeightChange`)
 * e também funciona de forma consistente no rodapé de modais fullscreen.
 */
export function ToastBanner({
  message,
  variant = 'success',
  onDismiss,
  onHeightChange,
  bottomInset = Platform.OS === 'ios' ? 14 : 0,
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
    <View style={styles.anchor} pointerEvents="box-none" testID="toast-banner">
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
              : isInfo
                ? 'Fechar notificação informativa'
                : 'Fechar notificação de sucesso'
          }
        >
          {isError ? (
            <AlertCircle color="#FFFFFF" size={15} strokeWidth={2.2} />
          ) : isInfo ? (
            <Info color="#FFFFFF" size={15} strokeWidth={2.2} />
          ) : (
            <CheckCircle2 color="#FFFFFF" size={15} strokeWidth={2.2} />
          )}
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
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    paddingHorizontal: 16,
    paddingVertical: 8,
  },
  toastText: {
    color: '#FFFFFF',
    fontSize: 13,
    fontWeight: '600',
    lineHeight: 17,
    textAlign: 'center',
    flexShrink: 1,
  },
});

export default ToastBanner;
