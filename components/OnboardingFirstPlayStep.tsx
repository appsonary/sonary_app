/**
 * Etapa 3 do onboarding: Primeiro play guiado.
 * Carrega até 5 faixas reais a partir do gosto escolhido (já aquecendo o cache da Home "Para você")
 * ou das playlists importadas (zero rede), permitindo sair do onboarding já ouvindo música.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Image,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { CheckCircle2, Music2, Play, Search, Sparkles, WifiOff, X } from 'lucide-react-native';
import {
  formatDurationSeconds,
  isValidMusicTrack,
  searchTracks,
  TrackSummary,
} from '../services/api';
import { FAVORITES_PLAYLIST_ID, getPlaylistById, getPlaylists } from '../services/database';
import {
  ExtensionRuntimeStatus,
  isExtensionRateLimitedRecently,
} from '../services/mediaExtensionManager';
import {
  hasOnboardingTasteSelections,
  OnboardingTasteProfile,
} from '../services/onboarding';
import {
  buildOnboardingRecommendationSeeds,
  fetchPersonalizedRecommendations,
  saveCachedRecommendations,
} from '../services/searchDiscovery';
import { theme } from '../theme';

const STARTER_TRACKS_LIMIT = 5;
const STARTER_SEEDS_LIMIT = 2;
const STARTER_SEED_TIMEOUT_MS = 5_000;
const TRACK_SEARCH_DEBOUNCE_MS = 450;
const QUICK_VIBES = ['Lo-Fi', 'Pop', 'Rock', 'MPB'] as const;

type StarterSource = 'taste' | 'imported' | 'quick_vibe' | 'none';

export interface OnboardingFirstPlayStepProps {
  active: boolean;
  /** Quando true, inicia o pré-carregamento em segundo plano antes de o usuário chegar nesta etapa. */
  prefetch?: boolean;
  /** Indica se o usuário alterou o gosto nesta sessão (evita descartar cache válido sem necessidade). */
  tasteChanged?: boolean;
  /** Timeout por semente (sobrescrevível em testes). */
  seedTimeoutMs?: number;
  sourceStatus: ExtensionRuntimeStatus;
  isOffline: boolean;
  taste: OnboardingTasteProfile | null;
  hasImportedPlaylists: boolean;
  onPlayTrack: (track: TrackSummary, list: TrackSummary[], index: number) => void;
  onFinishSilent: () => void;
}

async function loadTracksFromImportedPlaylists(): Promise<TrackSummary[]> {
  try {
    const playlists = await getPlaylists();
    const candidates = playlists
      .filter((pl) => pl.id !== FAVORITES_PLAYLIST_ID && pl.trackCount > 0)
      .slice(0, 2);
    const collected: TrackSummary[] = [];
    const seen = new Set<string>();
    for (const pl of candidates) {
      if (collected.length >= STARTER_TRACKS_LIMIT) break;
      const detail = await getPlaylistById(pl.id);
      for (const item of detail?.tracks || []) {
        const id = item.trackId || item.id;
        if (!id || seen.has(id)) continue;
        seen.add(id);
        const duration = Math.max(0, Math.floor(Number(item.duration || 0)));
        collected.push({
          id,
          title: item.title,
          artist: item.artist,
          duration,
          formattedDuration: formatDurationSeconds(duration),
          thumbnailUrl: item.thumbnailUrl || '',
        });
        if (collected.length >= STARTER_TRACKS_LIMIT) break;
      }
    }
    return collected;
  } catch {
    return [];
  }
}

export const OnboardingFirstPlayStep: React.FC<OnboardingFirstPlayStepProps> = ({
  active,
  prefetch = false,
  tasteChanged = false,
  seedTimeoutMs = STARTER_SEED_TIMEOUT_MS,
  sourceStatus,
  isOffline,
  taste,
  hasImportedPlaylists,
  onPlayTrack,
  onFinishSilent,
}) => {
  const [tracks, setTracks] = useState<TrackSummary[]>([]);
  const [starterSource, setStarterSource] = useState<StarterSource>('none');
  const [isLoading, setIsLoading] = useState(false);
  const [selectedQuickVibe, setSelectedQuickVibe] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState<TrackSummary[]>([]);
  const [isSearchingTracks, setIsSearchingTracks] = useState(false);
  const [searchNotice, setSearchNotice] = useState<string | null>(null);
  const loadSeqRef = useRef(0);
  const searchSeqRef = useRef(0);
  const loadedSignatureRef = useRef<string | null>(null);

  const isOnlineReady = sourceStatus === 'active' && !isOffline;
  const hasTaste = hasOnboardingTasteSelections(taste);
  const isSearchMode = isOnlineReady && searchQuery.trim().length >= 2;

  useEffect(() => {
    const trimmed = searchQuery.trim();
    if (!active || !isOnlineReady || trimmed.length < 2) {
      searchSeqRef.current += 1;
      setSearchResults([]);
      setIsSearchingTracks(false);
      setSearchNotice(null);
      return;
    }

    const seq = ++searchSeqRef.current;
    setSearchNotice(null);
    const timer = setTimeout(() => {
      if (seq !== searchSeqRef.current) return;
      if (isExtensionRateLimitedRecently()) {
        setIsSearchingTracks(false);
        setSearchResults([]);
        setSearchNotice('Muitas buscas seguidas. Tente de novo em instantes.');
        return;
      }
      setIsSearchingTracks(true);
      void searchTracks(trimmed)
        .then((raw) => {
          if (seq !== searchSeqRef.current) return;
          const valid = (Array.isArray(raw) ? raw : [])
            .filter((item) => item?.id && isValidMusicTrack(item))
            .slice(0, STARTER_TRACKS_LIMIT);
          setSearchResults(valid);
          setSearchNotice(valid.length === 0 ? 'Nenhuma música encontrada.' : null);
        })
        .catch(() => {
          if (seq !== searchSeqRef.current) return;
          setSearchResults([]);
          setSearchNotice('Não foi possível buscar agora. Tente uma das sugestões.');
        })
        .finally(() => {
          if (seq === searchSeqRef.current) {
            setIsSearchingTracks(false);
          }
        });
    }, TRACK_SEARCH_DEBOUNCE_MS);
    (timer as { unref?: () => void }).unref?.();
    return () => clearTimeout(timer);
  }, [active, isOnlineReady, searchQuery]);

  const inputSignature = useMemo(() => {
    const genresKey = (taste?.genres || []).join(',');
    const artistsKey = (taste?.artists || []).map((a) => a.key).join(',');
    return `${genresKey}|${artistsKey}|${hasImportedPlaylists ? '1' : '0'}|${
      isOnlineReady ? '1' : '0'
    }`;
  }, [hasImportedPlaylists, isOnlineReady, taste]);

  const shouldPrepare = active || prefetch;

  useEffect(() => {
    if (!shouldPrepare) return;
    if (loadedSignatureRef.current === inputSignature) return;
    loadedSignatureRef.current = inputSignature;
    setSelectedQuickVibe(null);

    const seq = ++loadSeqRef.current;

    const loadStarters = async () => {
      if (hasTaste && isOnlineReady && !isExtensionRateLimitedRecently()) {
        setIsLoading(true);
        try {
          const seeds = buildOnboardingRecommendationSeeds(taste, Date.now(), STARTER_SEEDS_LIMIT);
          const res = await fetchPersonalizedRecommendations(seeds, new Set(), {
            force: Boolean(tasteChanged),
            limit: 10,
            seedTimeoutMs,
            anchorSeedKeys: seeds.map((s) => s.key),
          });
          if (seq !== loadSeqRef.current) return;
          if (res.tracks.length > 0) {
            setTracks(res.tracks.slice(0, STARTER_TRACKS_LIMIT));
            setStarterSource('taste');
            return;
          }
        } catch {
          // Segue para fallback de playlists importadas ou pronto para explorar
        } finally {
          if (seq === loadSeqRef.current) setIsLoading(false);
        }
      }

      if (hasImportedPlaylists) {
        setIsLoading(true);
        try {
          const importedTracks = await loadTracksFromImportedPlaylists();
          if (seq !== loadSeqRef.current) return;
          if (importedTracks.length > 0) {
            setTracks(importedTracks);
            setStarterSource('imported');
            return;
          }
        } finally {
          if (seq === loadSeqRef.current) setIsLoading(false);
        }
      }

      if (seq === loadSeqRef.current) {
        setTracks([]);
        setStarterSource('none');
      }
    };

    void loadStarters();
  }, [
    hasImportedPlaylists,
    hasTaste,
    inputSignature,
    isOnlineReady,
    seedTimeoutMs,
    shouldPrepare,
    taste,
    tasteChanged,
  ]);

  const handleQuickVibe = useCallback(
    async (vibe: string) => {
      if (!isOnlineReady || isLoading || isExtensionRateLimitedRecently()) return;
      const seq = ++loadSeqRef.current;
      setSelectedQuickVibe(vibe);
      setIsLoading(true);
      try {
        const raw = await searchTracks(vibe);
        if (seq !== loadSeqRef.current) return;
        const valid = (Array.isArray(raw) ? raw : [])
          .filter((item) => item?.id && isValidMusicTrack(item))
          .slice(0, 10);
        if (valid.length > 0) {
          await saveCachedRecommendations({
            tracks: valid,
            seedKeys: [`onboarding_genre:${vibe.toLowerCase()}`],
            updatedAt: Date.now(),
          });
          if (seq !== loadSeqRef.current) return;
          setTracks(valid.slice(0, STARTER_TRACKS_LIMIT));
          setStarterSource('quick_vibe');
        }
      } catch {
        // Falha silenciosa: mantém opção direta de entrar no app
      } finally {
        if (seq === loadSeqRef.current) setIsLoading(false);
      }
    },
    [isLoading, isOnlineReady]
  );

  const visibleTracks = isSearchMode ? searchResults : tracks;
  const silentLabel = hasImportedPlaylists ? 'Ver minhas playlists' : 'Só entrar no app';
  const readyCtaLabel = hasImportedPlaylists ? 'Ver minhas playlists' : 'Começar a ouvir';

  const headerTitle =
    visibleTracks.length > 0 || isSearchMode
      ? 'Escolha seu primeiro play'
      : isLoading
        ? 'Preparando suas faixas…'
        : 'Tudo pronto';

  const headerBody =
    isSearchMode
      ? 'Toque na música para já entrar ouvindo.'
      : tracks.length > 0
        ? starterSource === 'imported'
          ? 'Suas playlists já estão aqui. Toque em uma faixa ou busque outra para entrar ouvindo.'
          : 'Toque em uma música ou busque a que está na cabeça — sua tela inicial já está pronta.'
        : isLoading
          ? 'Selecionando algumas faixas reais com base nas suas escolhas.'
          : isOffline
            ? 'Você está sem internet agora, mas já pode explorar o app ou ouvir músicas do celular.'
            : isOnlineReady
              ? 'Busque uma música ou escolha uma vibe rápida para começar ouvindo.'
              : 'Agora é só entrar no app e dar o play quando quiser.';

  return (
    <View style={styles.container} testID="onboarding-step-first-play">
      <ScrollView
        style={styles.scroll}
        contentContainerStyle={styles.scrollContent}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        nestedScrollEnabled
      >
        <Text style={styles.eyebrow}>PRIMEIRO PLAY</Text>
        <Text style={styles.title} accessibilityRole="header" accessibilityLiveRegion="polite">
          {headerTitle}
        </Text>
        <Text style={styles.body}>{headerBody}</Text>

        {isOnlineReady ? (
          <View style={styles.searchWrap}>
            <View style={styles.searchInputRow}>
              <Search color="#A1A1AA" size={18} />
              <TextInput
                style={styles.searchInput}
                value={searchQuery}
                onChangeText={setSearchQuery}
                placeholder="Buscar uma música..."
                placeholderTextColor="#71717A"
                returnKeyType="search"
                autoCorrect={false}
                accessibilityLabel="Buscar uma música para o primeiro play"
                testID="onboarding-track-search"
              />
              {isSearchingTracks ? (
                <ActivityIndicator size="small" color="#FFFFFF" />
              ) : searchQuery.length > 0 ? (
                <TouchableOpacity
                  onPress={() => setSearchQuery('')}
                  hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                  accessibilityRole="button"
                  accessibilityLabel="Limpar busca de música"
                  testID="onboarding-track-search-clear"
                >
                  <X color="#A1A1AA" size={16} />
                </TouchableOpacity>
              ) : null}
            </View>
            {searchNotice ? (
              <Text style={styles.searchNotice} testID="onboarding-track-search-notice">
                {searchNotice}
              </Text>
            ) : null}
          </View>
        ) : null}

        {(isSearchMode ? isSearchingTracks && visibleTracks.length === 0 : isLoading) ? (
          <View style={styles.loadingBlock} testID="onboarding-first-play-loading">
            <ActivityIndicator color="#FFFFFF" size="large" />
          </View>
        ) : visibleTracks.length > 0 ? (
          <View style={styles.trackList} testID="onboarding-starter-tracks">
            {visibleTracks.map((track, index) => (
              <TouchableOpacity
                key={track.id}
                style={styles.trackRow}
                onPress={() => onPlayTrack(track, visibleTracks, index)}
                activeOpacity={0.8}
                accessibilityRole="button"
                accessibilityLabel={`Tocar ${track.title} de ${track.artist}`}
                testID={`onboarding-starter-track-${index}`}
              >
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
                <View style={styles.playBadge}>
                  <Play color="#030303" fill="#030303" size={14} />
                </View>
              </TouchableOpacity>
            ))}
          </View>
        ) : !isSearchMode ? (
          <View style={styles.readyBlock} testID="onboarding-first-play-ready">
            <View style={styles.readyEmblem}>
              {isOffline ? (
                <WifiOff color={theme.colors.warning} size={30} />
              ) : isOnlineReady ? (
                <Sparkles color="#FFFFFF" size={30} />
              ) : (
                <CheckCircle2 color={theme.colors.success} size={32} />
              )}
            </View>

            {isOnlineReady && !isExtensionRateLimitedRecently() ? (
              <View style={styles.quickVibesRow}>
                {QUICK_VIBES.map((vibe) => (
                  <TouchableOpacity
                    key={vibe}
                    style={[
                      styles.quickVibeChip,
                      selectedQuickVibe === vibe && styles.quickVibeChipActive,
                    ]}
                    onPress={() => void handleQuickVibe(vibe)}
                    activeOpacity={0.8}
                    accessibilityRole="button"
                    accessibilityLabel={`Sugerir faixas de ${vibe}`}
                    testID={`onboarding-quick-vibe-${vibe}`}
                  >
                    <Text style={styles.quickVibeText}>{vibe}</Text>
                  </TouchableOpacity>
                ))}
              </View>
            ) : null}
          </View>
        ) : null}
      </ScrollView>

      <View style={styles.actions}>
        {visibleTracks.length > 0 || isSearchMode ? (
          <TouchableOpacity
            style={styles.linkBtn}
            onPress={onFinishSilent}
            activeOpacity={0.7}
            accessibilityRole="button"
            accessibilityLabel={silentLabel}
            testID="onboarding-start"
          >
            <Text style={styles.linkText}>{silentLabel}</Text>
          </TouchableOpacity>
        ) : (
          <TouchableOpacity
            style={styles.primaryBtn}
            onPress={onFinishSilent}
            activeOpacity={0.85}
            accessibilityRole="button"
            accessibilityLabel={readyCtaLabel}
            testID="onboarding-start"
          >
            <Text style={styles.primaryText}>{readyCtaLabel}</Text>
          </TouchableOpacity>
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
    paddingHorizontal: 24,
    paddingTop: 8,
    paddingBottom: 16,
  },
  eyebrow: {
    color: theme.colors.textSecondary,
    fontSize: 11,
    fontWeight: '700',
    letterSpacing: 1.2,
    textAlign: 'center',
    marginBottom: 6,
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
    marginTop: 8,
    marginBottom: 18,
  },
  searchWrap: {
    marginBottom: 14,
  },
  searchInputRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    minHeight: 46,
    paddingHorizontal: 14,
    borderRadius: 14,
    backgroundColor: 'rgba(255, 255, 255, 0.06)',
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.12)',
  },
  searchInput: {
    flex: 1,
    color: theme.colors.textPrimary,
    fontSize: 15,
    paddingVertical: 10,
  },
  searchNotice: {
    color: theme.colors.textSecondary,
    fontSize: 13,
    marginTop: 10,
    textAlign: 'center',
  },
  loadingBlock: {
    paddingVertical: 40,
    alignItems: 'center',
    justifyContent: 'center',
  },
  trackList: {
    gap: 8,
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
  readyBlock: {
    alignItems: 'center',
    paddingVertical: 16,
  },
  readyEmblem: {
    width: 72,
    height: 72,
    borderRadius: 36,
    backgroundColor: 'rgba(255, 255, 255, 0.08)',
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 22,
  },
  quickVibesRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'center',
    gap: 10,
  },
  quickVibeChip: {
    paddingHorizontal: 18,
    paddingVertical: 10,
    borderRadius: 20,
    backgroundColor: 'rgba(255, 255, 255, 0.07)',
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.14)',
  },
  quickVibeChipActive: {
    backgroundColor: 'rgba(255, 255, 255, 0.16)',
    borderColor: '#FFFFFF',
  },
  quickVibeText: {
    color: theme.colors.textPrimary,
    fontSize: 14,
    fontWeight: '600',
  },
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
