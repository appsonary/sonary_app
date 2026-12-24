/**
 * Etapa 1 do onboarding: boas-vindas curta + seleção de artistas favoritos em carrossel de avatares
 * circulares (mesma identidade visual de "Artistas favoritos" da Home) e fileira horizontal compacta
 * de estilos musicais com ícones.
 */

import React, { useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Image,
  Keyboard,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { LinearGradient } from 'expo-linear-gradient';
import {
  Check,
  Coffee,
  Disc3,
  Flame,
  Guitar,
  Headphones,
  Heart,
  LucideIcon,
  Mic2,
  Moon,
  Music2,
  Plus,
  Radio,
  Search,
  Sparkles,
  Star,
  Sun,
  User,
  X,
  Zap,
} from 'lucide-react-native';
import { ArtistSearchResult, searchArtists } from '../services/api';
import {
  ExtensionRuntimeStatus,
  isExtensionRateLimitedRecently,
} from '../services/mediaExtensionManager';
import {
  MAX_ONBOARDING_ARTISTS,
  MAX_ONBOARDING_GENRES,
  ONBOARDING_GENRES,
  OnboardingArtistPick,
} from '../services/onboarding';
import { normalizeArtistKey } from '../services/searchDiscovery';
import { theme } from '../theme';

const ARTIST_SEARCH_DEBOUNCE_MS = 450;
const ARTIST_SEARCH_LIMIT = 8;

type GenreName = (typeof ONBOARDING_GENRES)[number];

const GENRE_ICONS: Record<GenreName, LucideIcon> = {
  Pop: Headphones,
  Rock: Guitar,
  MPB: Sun,
  Sertanejo: Music2,
  Funk: Flame,
  'Rap & Trap': Mic2,
  Pagode: Sparkles,
  Eletrônica: Zap,
  'Lo-Fi': Coffee,
  Acústico: Moon,
  Indie: Radio,
  'R&B': Heart,
  Jazz: Disc3,
  Gospel: Star,
};

export interface OnboardingTasteStepProps {
  active: boolean;
  sourceStatus: ExtensionRuntimeStatus;
  isOffline: boolean;
  selectedGenres: string[];
  selectedArtists: OnboardingArtistPick[];
  onToggleGenre: (genre: string) => void;
  onToggleArtist: (artist: OnboardingArtistPick) => void;
  onContinue: () => void;
  onSkipStep: () => void;
}

export const OnboardingTasteStep: React.FC<OnboardingTasteStepProps> = ({
  active,
  sourceStatus,
  isOffline,
  selectedGenres,
  selectedArtists,
  onToggleGenre,
  onToggleArtist,
  onContinue,
  onSkipStep,
}) => {
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<ArtistSearchResult[]>([]);
  const [isSearching, setIsSearching] = useState(false);
  const [searchNotice, setSearchNotice] = useState<string | null>(null);
  const [isKeyboardVisible, setIsKeyboardVisible] = useState(false);
  const searchSeqRef = useRef(0);

  const canSearchArtists = sourceStatus === 'active' && !isOffline;
  const isSourceLoading = sourceStatus === 'loading' && !isOffline;

  useEffect(() => {
    const showEvent = Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow';
    const hideEvent = Platform.OS === 'ios' ? 'keyboardWillHide' : 'keyboardDidHide';
    const showSub = Keyboard?.addListener?.(showEvent, () => setIsKeyboardVisible(true));
    const hideSub = Keyboard?.addListener?.(hideEvent, () => setIsKeyboardVisible(false));
    return () => {
      showSub?.remove?.();
      hideSub?.remove?.();
    };
  }, []);

  useEffect(() => {
    const trimmed = query.trim();
    if (!active || !canSearchArtists || trimmed.length < 2) {
      searchSeqRef.current += 1;
      setResults([]);
      setIsSearching(false);
      setSearchNotice(null);
      return;
    }

    const seq = ++searchSeqRef.current;
    setSearchNotice(null);
    const timer = setTimeout(() => {
      if (seq !== searchSeqRef.current) return;
      if (isExtensionRateLimitedRecently()) {
        setIsSearching(false);
        setResults([]);
        setSearchNotice('Muitas buscas seguidas. Tente de novo em instantes.');
        return;
      }
      setIsSearching(true);
      void searchArtists(trimmed, ARTIST_SEARCH_LIMIT)
        .then((list) => {
          if (seq !== searchSeqRef.current) return;
          const valid = Array.isArray(list) ? list.filter((item) => item?.name) : [];
          setResults(valid);
          setSearchNotice(valid.length === 0 ? 'Nenhum artista encontrado.' : null);
        })
        .catch(() => {
          if (seq !== searchSeqRef.current) return;
          setResults([]);
          setSearchNotice('Não foi possível buscar agora. Você pode escolher só os estilos.');
        })
        .finally(() => {
          if (seq === searchSeqRef.current) {
            setIsSearching(false);
          }
        });
    }, ARTIST_SEARCH_DEBOUNCE_MS);
    (timer as { unref?: () => void }).unref?.();
    return () => clearTimeout(timer);
  }, [active, canSearchArtists, query]);

  const selectedArtistKeys = new Set(selectedArtists.map((a) => a.key));
  const selectedGenreSet = new Set(selectedGenres);
  const totalSelected = selectedGenres.length + selectedArtists.length;

  const toArtistPick = (item: ArtistSearchResult): OnboardingArtistPick => ({
    key: normalizeArtistKey(item.name),
    name: item.name.trim(),
    ...(item.id ? { channelId: item.id } : {}),
    ...(item.thumbnailUrl ? { avatarUrl: item.thumbnailUrl } : {}),
  });

  return (
    <View style={styles.container} testID="onboarding-step-taste">
      {/* Parte superior fixa: cabeçalho + Artistas favoritos */}
      <View style={styles.topSection}>
        <Text style={styles.eyebrow}>SEU SOM</Text>
        <Text style={styles.title} accessibilityRole="header">
          Deixe o Sonary com a sua cara
        </Text>
        <Text style={styles.body}>
          {canSearchArtists || isSourceLoading
            ? 'Escolha seus artistas e estilos favoritos para sua tela inicial já nascer no seu ritmo.'
            : 'Escolha seus estilos favoritos para sua tela inicial já nascer no seu ritmo.'}
        </Text>

        {/* Destaque principal: Artistas favoritos em carrossel circular */}
        {canSearchArtists ? (
          <View style={styles.sectionBlock}>
            <View style={styles.sectionHeaderRow}>
              <Text style={styles.sectionLabel}>Artistas favoritos</Text>
              <Text style={styles.counterText}>
                {`${selectedArtists.length}/${MAX_ONBOARDING_ARTISTS}`}
              </Text>
            </View>

            <View style={styles.searchInputRow}>
              <Search color="#A1A1AA" size={18} />
              <TextInput
                style={styles.searchInput}
                value={query}
                onChangeText={setQuery}
                placeholder="Buscar artista (ex: Linkin Park, Djavan...)"
                placeholderTextColor="#71717A"
                returnKeyType="search"
                autoCorrect={false}
                autoCapitalize="words"
                accessibilityLabel="Buscar artistas favoritos"
                testID="onboarding-artist-search"
              />
              {isSearching ? (
                <ActivityIndicator size="small" color="#FFFFFF" />
              ) : query.length > 0 ? (
                <TouchableOpacity
                  onPress={() => setQuery('')}
                  hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                  accessibilityRole="button"
                  accessibilityLabel="Limpar busca de artista"
                  testID="onboarding-artist-search-clear"
                >
                  <X color="#A1A1AA" size={16} />
                </TouchableOpacity>
              ) : null}
            </View>

            {searchNotice ? (
              <Text style={styles.searchNotice} testID="onboarding-artist-search-notice">
                {searchNotice}
              </Text>
            ) : null}

            {results.length > 0 ? (
              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                nestedScrollEnabled
                keyboardShouldPersistTaps="handled"
                style={styles.bleedCarousel}
                contentContainerStyle={styles.artistsCarouselContent}
                testID="onboarding-artist-results-carousel"
              >
                {results.map((item, idx) => {
                  const pick = toArtistPick(item);
                  const isSelected = selectedArtistKeys.has(pick.key);
                  const atLimit = !isSelected && selectedArtists.length >= MAX_ONBOARDING_ARTISTS;
                  return (
                    <TouchableOpacity
                      key={item.id || `${pick.key}_${idx}`}
                      style={[styles.artistItem, atLimit && styles.itemMuted]}
                      onPress={() => onToggleArtist(pick)}
                      disabled={atLimit}
                      activeOpacity={0.78}
                      accessibilityRole="button"
                      accessibilityLabel={item.name}
                      accessibilityState={{ selected: isSelected, disabled: atLimit }}
                      testID={`onboarding-artist-result-${idx}`}
                    >
                      <View style={styles.avatarWrap}>
                        <View
                          style={[
                            styles.avatarRing,
                            isSelected && styles.avatarRingSelected,
                          ]}
                        >
                          {item.thumbnailUrl ? (
                            <Image
                              source={{ uri: item.thumbnailUrl }}
                              style={styles.avatarImage}
                              resizeMode="cover"
                            />
                          ) : (
                            <View style={styles.avatarFallback}>
                              <User color={theme.colors.textSecondary} size={28} />
                            </View>
                          )}
                        </View>
                        <View
                          style={[
                            styles.avatarCornerBadge,
                            isSelected
                              ? styles.avatarBadgeSelected
                              : styles.avatarBadgeUnselected,
                          ]}
                        >
                          {isSelected ? (
                            <Check color="#030303" size={12} strokeWidth={2.8} />
                          ) : (
                            <Plus color="#FFFFFF" size={12} strokeWidth={2.4} />
                          )}
                        </View>
                      </View>
                      <Text
                        style={[
                          styles.artistName,
                          isSelected && styles.artistNameSelected,
                        ]}
                        numberOfLines={1}
                        ellipsizeMode="tail"
                      >
                        {item.name}
                      </Text>
                    </TouchableOpacity>
                  );
                })}
              </ScrollView>
            ) : null}
          </View>
        ) : isSourceLoading ? (
          <View style={styles.loadingHint} testID="onboarding-artist-loading-hint">
            <ActivityIndicator size="small" color="#A1A1AA" />
            <Text style={styles.loadingHintText}>Conectando sua fonte para busca de artistas…</Text>
          </View>
        ) : null}

        {/* Carrossel circular dos artistas já escolhidos (mesmo estilo de "Artistas favoritos") */}
        {selectedArtists.length > 0 ? (
          <View style={styles.sectionBlock}>
            <View style={styles.sectionHeaderRow}>
              <Text style={styles.sectionSubLabel}>SEUS ESCOLHIDOS</Text>
              <Text style={styles.counterText}>toque para remover</Text>
            </View>
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              nestedScrollEnabled
              keyboardShouldPersistTaps="handled"
              style={styles.bleedCarousel}
              contentContainerStyle={styles.selectedArtistsCarouselContent}
              testID="onboarding-selected-artists-carousel"
            >
              {selectedArtists.map((artist) => (
                <TouchableOpacity
                  key={artist.key}
                  style={styles.artistItem}
                  onPress={() => onToggleArtist(artist)}
                  activeOpacity={0.78}
                  accessibilityRole="button"
                  accessibilityLabel={`Remover ${artist.name}`}
                  testID={`onboarding-selected-artist-${artist.key}`}
                >
                  <View style={styles.avatarWrap}>
                    <View style={[styles.avatarRing, styles.avatarRingSelected]}>
                      {artist.avatarUrl ? (
                        <Image
                          source={{ uri: artist.avatarUrl }}
                          style={styles.avatarImage}
                          resizeMode="cover"
                        />
                      ) : (
                        <View style={styles.avatarFallback}>
                          <User color={theme.colors.textSecondary} size={28} />
                        </View>
                      )}
                    </View>
                    <View style={[styles.avatarCornerBadge, styles.avatarBadgeRemove]}>
                      <X color="#FFFFFF" size={12} strokeWidth={2.5} />
                    </View>
                  </View>
                  <Text style={[styles.artistName, styles.artistNameSelected]} numberOfLines={1}>
                    {artist.name}
                  </Text>
                </TouchableOpacity>
              ))}
            </ScrollView>
          </View>
        ) : null}
      </View>

      {/* Scroll isolado apenas na lista de estilos rápidos (oculta durante busca com teclado aberto) */}
      {!(isKeyboardVisible && canSearchArtists) ? (
        <View style={styles.genresSection}>
          <View style={styles.sectionHeaderRow}>
            <Text style={styles.sectionLabel}>Estilos rápidos</Text>
            <Text style={styles.counterText}>
              {`${selectedGenres.length}/${MAX_ONBOARDING_GENRES}`}
            </Text>
          </View>

          <View style={styles.genresListFrame}>
            <ScrollView
              style={styles.genresScroll}
              contentContainerStyle={styles.genreList}
              showsVerticalScrollIndicator={false}
              nestedScrollEnabled
              keyboardShouldPersistTaps="handled"
              testID="onboarding-genres-list"
            >
              {ONBOARDING_GENRES.map((genre) => {
                const Icon = GENRE_ICONS[genre];
                const isSelected = selectedGenreSet.has(genre);
                const atLimit = !isSelected && selectedGenres.length >= MAX_ONBOARDING_GENRES;
                return (
                  <TouchableOpacity
                    key={genre}
                    style={[
                      styles.genreRow,
                      isSelected && styles.genreRowSelected,
                      atLimit && styles.itemMuted,
                    ]}
                    onPress={() => onToggleGenre(genre)}
                    disabled={atLimit}
                    activeOpacity={0.78}
                    accessibilityRole="button"
                    accessibilityLabel={genre}
                    accessibilityState={{ selected: isSelected, disabled: atLimit }}
                    testID={`onboarding-genre-${genre}`}
                  >
                    <View
                      style={[
                        styles.genreIconBadge,
                        isSelected && styles.genreIconBadgeSelected,
                      ]}
                    >
                      <Icon
                        color={isSelected ? '#030303' : '#D4D4D8'}
                        size={16}
                        strokeWidth={2}
                      />
                    </View>
                    <Text style={[styles.genreText, isSelected && styles.genreTextSelected]}>
                      {genre}
                    </Text>
                    <View
                      style={[
                        styles.genreCheckBadge,
                        isSelected && styles.genreCheckBadgeSelected,
                      ]}
                    >
                      {isSelected ? (
                        <Check color="#030303" size={14} strokeWidth={2.6} />
                      ) : (
                        <Plus color="#A1A1AA" size={14} strokeWidth={2.2} />
                      )}
                    </View>
                  </TouchableOpacity>
                );
              })}
            </ScrollView>
            <LinearGradient
              colors={['rgba(3, 3, 3, 0)', 'rgba(3, 3, 3, 0.92)']}
              style={styles.genresBottomFade}
              pointerEvents="none"
            />
          </View>
        </View>
      ) : (
        <View style={styles.keyboardSpacer} />
      )}

      <View style={styles.actions}>
        <TouchableOpacity
          style={styles.primaryBtn}
          onPress={onContinue}
          activeOpacity={0.85}
          accessibilityRole="button"
          accessibilityLabel="Continuar"
          testID="onboarding-taste-continue"
        >
          <Text style={styles.primaryText}>
            {totalSelected > 0 ? `Continuar (${totalSelected})` : 'Continuar'}
          </Text>
        </TouchableOpacity>
        <TouchableOpacity
          style={styles.linkBtn}
          onPress={onSkipStep}
          activeOpacity={0.7}
          accessibilityRole="button"
          accessibilityLabel="Pular etapa"
          testID="onboarding-taste-skip"
        >
          <Text style={styles.linkText}>Pular etapa</Text>
        </TouchableOpacity>
      </View>
    </View>
  );
};

const styles = StyleSheet.create({
  container: { flex: 1, width: '100%', maxWidth: 460, alignSelf: 'center' },
  topSection: {
    paddingHorizontal: 24,
    paddingTop: 8,
  },
  eyebrow: {
    color: theme.colors.textSecondary,
    fontSize: 11,
    fontWeight: '700',
    letterSpacing: 1.2,
    textAlign: 'center',
    marginBottom: 4,
  },
  title: {
    color: theme.colors.textPrimary,
    fontSize: 25,
    lineHeight: 30,
    fontWeight: '700',
    letterSpacing: -0.4,
    textAlign: 'center',
  },
  body: {
    color: theme.colors.textSecondary,
    fontSize: 14.5,
    lineHeight: 20,
    textAlign: 'center',
    marginTop: 6,
    marginBottom: 18,
  },
  sectionBlock: {
    marginBottom: 16,
  },
  genresSection: {
    flex: 1,
    minHeight: 0,
    paddingHorizontal: 24,
  },
  genresListFrame: {
    flex: 1,
    minHeight: 0,
    position: 'relative',
    overflow: 'hidden',
  },
  genresScroll: {
    flex: 1,
  },
  genresBottomFade: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    height: 24,
  },
  keyboardSpacer: {
    flex: 1,
  },
  sectionHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 10,
  },
  sectionLabel: {
    color: theme.colors.textPrimary,
    fontSize: 14.5,
    fontWeight: '700',
  },
  sectionSubLabel: {
    color: '#8E8E93',
    fontSize: 11,
    fontWeight: '700',
    letterSpacing: 1.1,
  },
  counterText: {
    color: theme.colors.textSecondary,
    fontSize: 12,
    fontWeight: '600',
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
    marginTop: 12,
    textAlign: 'center',
  },
  bleedCarousel: {
    marginHorizontal: -24,
  },
  artistsCarouselContent: {
    paddingHorizontal: 24,
    paddingTop: 14,
    paddingBottom: 4,
    gap: 14,
  },
  selectedArtistsCarouselContent: {
    paddingHorizontal: 24,
    paddingTop: 2,
    paddingBottom: 4,
    gap: 14,
  },
  artistItem: {
    width: 82,
    alignItems: 'center',
  },
  itemMuted: {
    opacity: 0.42,
  },
  avatarWrap: {
    width: 74,
    height: 74,
    position: 'relative',
  },
  avatarRing: {
    width: 74,
    height: 74,
    borderRadius: 37,
    overflow: 'hidden',
    backgroundColor: '#181818',
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.12)',
  },
  avatarRingSelected: {
    borderWidth: 2,
    borderColor: '#FFFFFF',
  },
  avatarImage: {
    width: '100%',
    height: '100%',
  },
  avatarFallback: {
    flex: 1,
    backgroundColor: theme.colors.elevated,
    alignItems: 'center',
    justifyContent: 'center',
  },
  avatarCornerBadge: {
    position: 'absolute',
    right: 0,
    bottom: 0,
    width: 24,
    height: 24,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 2,
    borderColor: theme.colors.background,
  },
  avatarBadgeSelected: {
    backgroundColor: '#FFFFFF',
  },
  avatarBadgeUnselected: {
    backgroundColor: '#27272A',
  },
  avatarBadgeRemove: {
    backgroundColor: '#27272A',
  },
  artistName: {
    marginTop: 7,
    width: '100%',
    textAlign: 'center',
    fontSize: 12,
    fontWeight: '600',
    color: '#D4D4D8',
  },
  artistNameSelected: {
    color: '#FFFFFF',
    fontWeight: '700',
  },
  genreList: {
    gap: 6,
    paddingBottom: 22,
  },
  genreRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    minHeight: 48,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 12,
    backgroundColor: 'rgba(255, 255, 255, 0.04)',
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.07)',
  },
  genreRowSelected: {
    backgroundColor: 'rgba(255, 255, 255, 0.1)',
    borderColor: 'rgba(255, 255, 255, 0.24)',
  },
  genreIconBadge: {
    width: 32,
    height: 32,
    borderRadius: 16,
    backgroundColor: 'rgba(255, 255, 255, 0.07)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  genreIconBadgeSelected: {
    backgroundColor: '#FFFFFF',
  },
  genreText: {
    flex: 1,
    color: '#E5E5EA',
    fontSize: 14.5,
    fontWeight: '500',
  },
  genreTextSelected: {
    color: '#FFFFFF',
    fontWeight: '700',
  },
  genreCheckBadge: {
    width: 26,
    height: 26,
    borderRadius: 13,
    backgroundColor: 'rgba(255, 255, 255, 0.08)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  genreCheckBadgeSelected: {
    backgroundColor: '#FFFFFF',
  },
  loadingHint: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    marginBottom: 20,
  },
  loadingHintText: {
    color: theme.colors.textSecondary,
    fontSize: 13,
  },
  actions: { paddingHorizontal: 24, paddingTop: 10, paddingBottom: 16, gap: 4 },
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
