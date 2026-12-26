/**
 * Etapa de músicas locais do celular no onboarding.
 * - Modo `inline` (fluxo com fonte): etapa dedicada entre Suas playlists e Primeiro play, com
 *   "Ativar músicas do celular" (re-escaneia sempre ao tocar) e "Agora não" / "Continuar" avançando.
 * - Modo `terminal` (ramo sem fonte): etapa final que permite tocar faixas locais imediatamente,
 *   ir para a aba Baixadas ou voltar para conectar uma fonte online.
 */

import React, { useState } from 'react';
import {
  ActivityIndicator,
  Image,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import {
  AlertTriangle,
  CheckCircle2,
  Music2,
  Play,
  Smartphone,
} from 'lucide-react-native';
import type { TrackSummary } from '../services/api';
import { theme } from '../theme';

const LOCAL_PREVIEW_LIMIT = 5;

export interface OnboardingLocalScanResult {
  granted: boolean;
  validCount: number;
  tracks: TrackSummary[];
  errorMessage?: string;
}

export interface OnboardingLocalMediaStepProps {
  /** `inline`: etapa intermediária que avança para o Primeiro play. `terminal`: etapa final do ramo sem fonte. */
  variant: 'inline' | 'terminal';
  onEnableLocalMedia?: () => Promise<OnboardingLocalScanResult>;
  /** Usado apenas no modo `terminal` (etapa final offline) para entrar tocando. */
  onPlayLocalTrack?: (track: TrackSummary, list: TrackSummary[], index: number) => void;
  /** Usado no modo `inline` para avançar para a próxima etapa. */
  onNext?: (activated: boolean) => void;
  /** Usado no modo `terminal` para concluir o onboarding. */
  onFinishLocal?: (activated: boolean) => void;
  /** Usado no modo `terminal` para voltar à etapa de conectar fonte. */
  onBackToSource?: () => void;
}

type LocalStepPhase = 'idle' | 'scanning' | 'found' | 'empty' | 'denied';

export const OnboardingLocalMediaStep: React.FC<OnboardingLocalMediaStepProps> = ({
  variant,
  onEnableLocalMedia,
  onPlayLocalTrack,
  onNext,
  onFinishLocal,
  onBackToSource,
}) => {
  const [phase, setPhase] = useState<LocalStepPhase>('idle');
  const [tracks, setTracks] = useState<TrackSummary[]>([]);
  const [validCount, setValidCount] = useState(0);
  const [notice, setNotice] = useState<string | null>(null);

  const isInline = variant === 'inline';
  const canActivateLocal = typeof onEnableLocalMedia === 'function';
  const canPlayTrack = !isInline && typeof onPlayLocalTrack === 'function';

  const proceed = (activated: boolean) => {
    if (isInline) {
      onNext?.(activated);
    } else {
      onFinishLocal?.(activated);
    }
  };

  const handleActivate = async () => {
    if (!onEnableLocalMedia || phase === 'scanning') return;
    setPhase('scanning');
    setNotice(null);
    try {
      const result = await onEnableLocalMedia();
      if (!result.granted) {
        setNotice(
          result.errorMessage ||
            'Permissão não concedida. Você pode ativar depois pela aba Baixadas.'
        );
        setPhase('denied');
        return;
      }
      const list = Array.isArray(result.tracks) ? result.tracks.slice(0, LOCAL_PREVIEW_LIMIT) : [];
      setTracks(list);
      setValidCount(result.validCount || list.length);
      setPhase(list.length > 0 ? 'found' : 'empty');
    } catch {
      setNotice('Não foi possível escanear agora. Você pode tentar depois pela aba Baixadas.');
      setPhase('denied');
    }
  };

  const eyebrow = isInline ? 'NO SEU APARELHO' : 'SEM FONTE ONLINE';

  const title =
    phase === 'scanning'
      ? 'Procurando suas músicas…'
      : phase === 'found'
        ? `${validCount} ${validCount === 1 ? 'música encontrada' : 'músicas encontradas'}`
        : phase === 'empty'
          ? 'Nenhuma música no celular'
          : 'Músicas do seu celular';

  const body =
    phase === 'scanning'
      ? 'Verificando os arquivos de áudio salvos no aparelho.'
      : phase === 'found'
        ? isInline
          ? 'Suas músicas locais já estão na biblioteca. Você pode continuar.'
          : 'Toque em uma faixa para já entrar ouvindo ou abra sua biblioteca offline.'
        : phase === 'empty'
          ? isInline
            ? 'Não encontramos arquivos de áudio no aparelho agora. Vamos para o próximo passo.'
            : 'Não encontramos arquivos de áudio agora. Você pode conectar uma fonte online ou explorar o app.'
          : isInline
            ? 'Traga também os MP3 e áudios já salvos no aparelho para ouvir tudo em um só lugar.'
            : 'Sem uma fonte online, o Sonary já funciona como player para os arquivos de áudio do aparelho.';

  const skipLabel = isInline ? 'Agora não' : 'Entrar assim mesmo';

  return (
    <View style={styles.container} testID="onboarding-step-local-media">
      <ScrollView
        style={styles.scroll}
        contentContainerStyle={styles.scrollContent}
        showsVerticalScrollIndicator={false}
        nestedScrollEnabled
      >
        <Text style={styles.eyebrow}>{eyebrow}</Text>

        {phase !== 'found' ? (
          <View style={styles.emblem}>
            {phase === 'scanning' ? (
              <ActivityIndicator color="#FFFFFF" size="large" />
            ) : phase === 'empty' ? (
              <CheckCircle2 color={theme.colors.success} size={32} />
            ) : (
              <Smartphone color="#FFFFFF" size={30} strokeWidth={1.8} />
            )}
          </View>
        ) : null}

        <Text style={styles.title} accessibilityRole="header" accessibilityLiveRegion="polite">
          {title}
        </Text>
        <Text style={styles.body}>{body}</Text>

        {phase === 'found' && tracks.length > 0 ? (
          <View style={styles.trackList} testID="onboarding-local-tracks">
            {tracks.map((track, index) => {
              const rowContent = (
                <>
                  {track.thumbnailUrl ? (
                    <Image source={{ uri: track.thumbnailUrl }} style={styles.trackCover} />
                  ) : (
                    <View style={[styles.trackCover, styles.coverFallback]}>
                      <Music2 color="#A1A1AA" size={20} />
                    </View>
                  )}
                  <View style={styles.trackInfo}>
                    <Text style={styles.trackTitle} numberOfLines={1}>
                      {track.title}
                    </Text>
                    <Text style={styles.trackArtist} numberOfLines={1}>
                      {track.artist}
                    </Text>
                  </View>
                  {track.formattedDuration ? (
                    <Text style={styles.trackDuration}>{track.formattedDuration}</Text>
                  ) : null}
                  {canPlayTrack ? (
                    <View style={styles.playBadge}>
                      <Play color="#030303" fill="#030303" size={14} />
                    </View>
                  ) : null}
                </>
              );

              return canPlayTrack ? (
                <TouchableOpacity
                  key={track.id}
                  style={styles.trackRow}
                  onPress={() => onPlayLocalTrack(track, tracks, index)}
                  activeOpacity={0.8}
                  accessibilityRole="button"
                  accessibilityLabel={`Tocar ${track.title} de ${track.artist}`}
                  testID={`onboarding-local-track-${index}`}
                >
                  {rowContent}
                </TouchableOpacity>
              ) : (
                <View
                  key={track.id}
                  style={styles.trackRow}
                  testID={`onboarding-local-track-${index}`}
                >
                  {rowContent}
                </View>
              );
            })}
          </View>
        ) : null}

        {notice ? (
          <View style={styles.notice} testID="onboarding-local-notice">
            <AlertTriangle color={theme.colors.warning} size={16} />
            <Text style={styles.noticeText}>{notice}</Text>
          </View>
        ) : null}
      </ScrollView>

      <View style={styles.actions}>
        {phase === 'idle' && canActivateLocal ? (
          <>
            <TouchableOpacity
              style={styles.primaryBtn}
              onPress={() => void handleActivate()}
              activeOpacity={0.85}
              accessibilityRole="button"
              accessibilityLabel="Puxar músicas do celular"
              testID="onboarding-enable-local-media"
            >
              <Text style={styles.primaryText}>Puxar músicas do celular</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={styles.linkBtn}
              onPress={() => proceed(false)}
              activeOpacity={0.7}
              accessibilityRole="button"
              accessibilityLabel={skipLabel}
              testID="onboarding-skip-local-media"
            >
              <Text style={styles.linkText}>{skipLabel}</Text>
            </TouchableOpacity>
          </>
        ) : phase === 'scanning' ? (
          <TouchableOpacity
            style={styles.linkBtn}
            onPress={() => proceed(false)}
            activeOpacity={0.7}
            accessibilityRole="button"
            accessibilityLabel={skipLabel}
            testID="onboarding-skip-local-media"
          >
            <Text style={styles.linkText}>{skipLabel}</Text>
          </TouchableOpacity>
        ) : phase === 'found' ? (
          <TouchableOpacity
            style={styles.primaryBtn}
            onPress={() => proceed(true)}
            activeOpacity={0.85}
            accessibilityRole="button"
            accessibilityLabel={isInline ? 'Continuar' : 'Ir para minhas músicas'}
            testID={isInline ? 'onboarding-local-continue' : 'onboarding-finish-local'}
          >
            <Text style={styles.primaryText}>
              {isInline ? 'Continuar' : 'Ir para minhas músicas'}
            </Text>
          </TouchableOpacity>
        ) : (
          <>
            <TouchableOpacity
              style={styles.primaryBtn}
              onPress={() => proceed(phase === 'empty')}
              activeOpacity={0.85}
              accessibilityRole="button"
              accessibilityLabel={isInline ? 'Continuar' : 'Entrar no app'}
              testID={
                isInline
                  ? 'onboarding-local-continue'
                  : phase === 'empty'
                    ? 'onboarding-finish-local'
                    : 'onboarding-skip-local-media'
              }
            >
              <Text style={styles.primaryText}>{isInline ? 'Continuar' : 'Entrar no app'}</Text>
            </TouchableOpacity>
            {!isInline && onBackToSource ? (
              <TouchableOpacity
                style={styles.linkBtn}
                onPress={onBackToSource}
                activeOpacity={0.7}
                accessibilityRole="button"
                accessibilityLabel="Conectar uma fonte online"
                testID="onboarding-back-to-source"
              >
                <Text style={styles.linkText}>Conectar uma fonte online</Text>
              </TouchableOpacity>
            ) : null}
          </>
        )}
      </View>
    </View>
  );
};

const styles = StyleSheet.create({
  container: { flex: 1, width: '100%', maxWidth: 460, alignSelf: 'center' },
  scroll: { flex: 1 },
  scrollContent: {
    flexGrow: 1,
    justifyContent: 'center',
    alignItems: 'center',
    paddingHorizontal: 24,
    paddingVertical: 14,
  },
  eyebrow: {
    color: theme.colors.textSecondary,
    fontSize: 11,
    fontWeight: '700',
    letterSpacing: 1.2,
    textAlign: 'center',
    marginBottom: 14,
  },
  emblem: {
    width: 72,
    height: 72,
    borderRadius: 36,
    backgroundColor: 'rgba(255, 255, 255, 0.08)',
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 20,
  },
  title: {
    color: theme.colors.textPrimary,
    fontSize: 26,
    lineHeight: 32,
    fontWeight: '700',
    letterSpacing: -0.4,
    textAlign: 'center',
  },
  body: {
    color: theme.colors.textSecondary,
    fontSize: 15,
    lineHeight: 22,
    textAlign: 'center',
    marginTop: 10,
    marginBottom: 18,
  },
  trackList: {
    width: '100%',
    gap: 8,
    marginTop: 4,
  },
  trackRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    padding: 10,
    borderRadius: 14,
    backgroundColor: 'rgba(255, 255, 255, 0.05)',
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.08)',
  },
  trackCover: {
    width: 48,
    height: 48,
    borderRadius: theme.radii.track,
  },
  coverFallback: {
    backgroundColor: 'rgba(255, 255, 255, 0.08)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  trackInfo: {
    flex: 1,
    minWidth: 0,
  },
  trackTitle: {
    color: theme.colors.textPrimary,
    fontSize: 14.5,
    fontWeight: '600',
  },
  trackArtist: {
    color: theme.colors.textSecondary,
    fontSize: 12.5,
    marginTop: 2,
  },
  trackDuration: {
    color: theme.colors.textSecondary,
    fontSize: 12,
  },
  playBadge: {
    width: 34,
    height: 34,
    borderRadius: 17,
    backgroundColor: '#FFFFFF',
    alignItems: 'center',
    justifyContent: 'center',
    paddingLeft: 2,
  },
  notice: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    marginTop: 16,
    paddingHorizontal: 14,
    paddingVertical: 12,
    borderRadius: theme.radii.dialog,
    backgroundColor: theme.colors.surface,
    borderWidth: 1,
    borderColor: theme.colors.borderSubtle,
  },
  noticeText: { color: theme.colors.textPrimary, fontSize: 13, lineHeight: 19, flexShrink: 1 },
  actions: { paddingHorizontal: 24, paddingBottom: 16, gap: 4 },
  primaryBtn: {
    minHeight: 52,
    borderRadius: 26,
    backgroundColor: '#FFFFFF',
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 20,
  },
  primaryText: { color: '#030303', fontSize: 16, fontWeight: '700' },
  linkBtn: { minHeight: 48, alignItems: 'center', justifyContent: 'center' },
  linkText: { color: theme.colors.textSecondary, fontSize: 15, fontWeight: '600' },
});
