import React, { useCallback, useState } from 'react';
import {
  ActivityIndicator,
  Image,
  Linking,
  SafeAreaView,
  StatusBar,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import Svg, { Path } from 'react-native-svg';
import { AlertCircle, WifiOff } from 'lucide-react-native';
import {
  clearAuthNotice,
  PRIVACY_URL,
  signInWithGoogle,
  TERMS_URL,
} from '../services/auth';
import { useIsOffline } from '../services/networkStatus';
import { AtmosphericGradient } from './AtmosphericGradient';
import { theme } from '../theme';

const HEADER_LOGO = require('../assets/brand-logo-header.png');

export interface LoginScreenProps {
  /** Aviso de sessão encerrada (ex.: conta bloqueada 403 ou sessão expirada 401). */
  notice?: string | null;
  onLoginSuccess?: () => void;
}

const GoogleGlyph: React.FC<{ size?: number }> = ({ size = 20 }) => (
  <Svg width={size} height={size} viewBox="0 0 24 24">
    <Path
      fill="#4285F4"
      d="M23.49 12.27c0-.79-.07-1.54-.2-2.27H12v4.3h6.44a5.5 5.5 0 0 1-2.39 3.61v3h3.86c2.26-2.08 3.58-5.15 3.58-8.64z"
    />
    <Path
      fill="#34A853"
      d="M12 24c3.24 0 5.95-1.07 7.93-2.91l-3.86-3c-1.07.72-2.44 1.15-4.07 1.15-3.13 0-5.78-2.11-6.73-4.96H1.28v3.09A12 12 0 0 0 12 24z"
    />
    <Path
      fill="#FBBC05"
      d="M5.27 14.28A7.2 7.2 0 0 1 4.9 12c0-.79.14-1.56.37-2.28V6.63H1.28A12 12 0 0 0 0 12c0 1.94.46 3.77 1.28 5.37l3.99-3.09z"
    />
    <Path
      fill="#EA4335"
      d="M12 4.75c1.76 0 3.34.61 4.58 1.8l3.44-3.44C17.95 1.19 15.24 0 12 0A12 12 0 0 0 1.28 6.63l3.99 3.09c.95-2.85 3.6-4.97 6.73-4.97z"
    />
  </Svg>
);

export const LoginScreen: React.FC<LoginScreenProps> = ({
  notice,
  onLoginSuccess,
}) => {
  const isOffline = useIsOffline();
  const [isLoading, setIsLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [isBlockedError, setIsBlockedError] = useState(false);

  const displayedError = errorMessage || notice || null;

  const handleGoogleLogin = useCallback(async () => {
    if (isLoading) return;
    setErrorMessage(null);
    setIsBlockedError(false);
    clearAuthNotice();
    setIsLoading(true);
    try {
      const result = await signInWithGoogle();
      if (result.status === 'success') {
        onLoginSuccess?.();
        return;
      }
      if (result.status === 'error') {
        setErrorMessage(result.message);
        setIsBlockedError(Boolean(result.blocked));
      }
    } finally {
      setIsLoading(false);
    }
  }, [isLoading, onLoginSuccess]);

  const handleOpenLink = useCallback((url: string) => {
    void Linking.openURL(url).catch(() => {});
  }, []);

  return (
    <SafeAreaView style={styles.root} testID="login-screen">
      <StatusBar
        barStyle="light-content"
        backgroundColor="transparent"
        translucent={true}
      />
      <AtmosphericGradient height={360} glowColor="#6E000D" />

      <View style={styles.content}>
        <View style={styles.hero}>
          <Image
            source={HEADER_LOGO}
            style={styles.logo}
            resizeMode="contain"
            accessibilityRole="image"
            accessibilityLabel="Sonary"
          />
          <Text style={styles.title}>Sua música, do seu jeito</Text>
          <Text style={styles.subtitle}>
            Entre com sua conta Google para começar. Depois de entrar, suas músicas
            salvas continuam tocando mesmo sem internet.
          </Text>
        </View>

        <View style={styles.actionsSection}>
          {isOffline && !displayedError ? (
            <View style={styles.offlineBanner} testID="login-offline-banner">
              <WifiOff color="#AAAAAA" size={16} />
              <Text style={styles.offlineBannerText}>
                Você está sem internet. Conecte-se para fazer login.
              </Text>
            </View>
          ) : null}

          {displayedError ? (
            <View
              style={[
                styles.errorBanner,
                isBlockedError && styles.errorBannerBlocked,
              ]}
              testID="login-error-banner"
            >
              <AlertCircle color="#FF4E45" size={18} />
              <Text style={styles.errorBannerText}>{displayedError}</Text>
            </View>
          ) : null}

          <TouchableOpacity
            style={[
              styles.googleButton,
              isLoading && styles.googleButtonDisabled,
            ]}
            onPress={() => void handleGoogleLogin()}
            disabled={isLoading}
            activeOpacity={0.85}
            accessibilityRole="button"
            accessibilityLabel="Continuar com Google"
            accessibilityState={{ busy: isLoading, disabled: isLoading }}
            testID="login-google-btn"
          >
            {isLoading ? (
              <ActivityIndicator size="small" color="#030303" />
            ) : (
              <GoogleGlyph size={20} />
            )}
            <Text style={styles.googleButtonText}>
              {isLoading ? 'Entrando...' : 'Continuar com Google'}
            </Text>
          </TouchableOpacity>
        </View>

        <View style={styles.legalFooter}>
          <Text style={styles.legalText}>
            Ao continuar, você concorda com os{' '}
            <Text
              style={styles.legalLink}
              onPress={() => handleOpenLink(TERMS_URL)}
              accessibilityRole="link"
              testID="login-terms-link"
            >
              Termos de Uso
            </Text>{' '}
            e a{' '}
            <Text
              style={styles.legalLink}
              onPress={() => handleOpenLink(PRIVACY_URL)}
              accessibilityRole="link"
              testID="login-privacy-link"
            >
              Política de Privacidade
            </Text>
            .
          </Text>
        </View>
      </View>
    </SafeAreaView>
  );
};

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: theme.colors.background,
  },
  content: {
    flex: 1,
    paddingHorizontal: 24,
    paddingTop: 48,
    paddingBottom: 28,
    justifyContent: 'space-between',
    maxWidth: 460,
    width: '100%',
    alignSelf: 'center',
  },
  hero: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    paddingHorizontal: 8,
  },
  logo: {
    height: 52,
    width: 152,
    marginBottom: 24,
  },
  title: {
    color: theme.colors.textPrimary,
    fontSize: 26,
    fontWeight: '700',
    textAlign: 'center',
    letterSpacing: -0.4,
    marginBottom: 12,
  },
  subtitle: {
    color: theme.colors.textSecondary,
    fontSize: 14,
    lineHeight: 21,
    textAlign: 'center',
  },
  actionsSection: {
    gap: 14,
    marginBottom: 20,
  },
  offlineBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    backgroundColor: '#121214',
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.08)',
    borderRadius: 12,
    paddingHorizontal: 14,
    paddingVertical: 12,
  },
  offlineBannerText: {
    flex: 1,
    color: theme.colors.textSecondary,
    fontSize: 13,
    lineHeight: 18,
  },
  errorBanner: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
    backgroundColor: 'rgba(255, 78, 69, 0.12)',
    borderWidth: 1,
    borderColor: 'rgba(255, 78, 69, 0.35)',
    borderRadius: 12,
    paddingHorizontal: 14,
    paddingVertical: 12,
  },
  errorBannerBlocked: {
    backgroundColor: 'rgba(255, 0, 0, 0.14)',
    borderColor: 'rgba(255, 78, 69, 0.55)',
  },
  errorBannerText: {
    flex: 1,
    color: '#FFD2CF',
    fontSize: 13,
    lineHeight: 19,
    fontWeight: '500',
  },
  googleButton: {
    minHeight: 52,
    borderRadius: 14,
    backgroundColor: '#FFFFFF',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 12,
    paddingHorizontal: 20,
  },
  googleButtonDisabled: {
    opacity: 0.72,
  },
  googleButtonText: {
    color: '#030303',
    fontSize: 15,
    fontWeight: '700',
    letterSpacing: -0.1,
  },
  legalFooter: {
    paddingHorizontal: 8,
    alignItems: 'center',
  },
  legalText: {
    color: theme.colors.textMuted,
    fontSize: 12,
    lineHeight: 18,
    textAlign: 'center',
  },
  legalLink: {
    color: theme.colors.textSecondary,
    textDecorationLine: 'underline',
  },
});

export default LoginScreen;
