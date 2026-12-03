import React from 'react';
import {
  ActivityIndicator,
  Image,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  useWindowDimensions,
  View,
} from 'react-native';
import {
  Coffee,
  Disc3,
  Dumbbell,
  Guitar,
  Headphones,
  Moon,
  Plug,
  RefreshCw,
  Sun,
  User,
  Zap,
} from 'lucide-react-native';
import {
  FAVORITES_PLAYLIST_ID,
  PlaylistSummary,
} from '../services/database';
import {
  FavoriteArtistItem,
  RecentDiscoveryTrack,
} from '../services/searchDiscovery';
import { TrackSummary } from '../services/api';
import { FavoritesRubyBadge } from './LibrarySection';
import { PlaylistCover } from './PlaylistCover';
import { Skeleton } from './Skeleton';
import { TrackCard } from './TrackCard';
import { TrackRowSkeleton } from './TrackRowSkeleton';
import { theme } from '../theme';

const GENRE_CHIPS = [
  { label: 'Lo-Fi', Icon: Coffee },
  { label: 'Pop', Icon: Headphones },
  { label: 'Rock', Icon: Guitar },
  { label: 'Acústico', Icon: Moon },
  { label: 'MPB', Icon: Sun },
  { label: 'Eletrônica', Icon: Zap },
  { label: 'Jazz', Icon: Disc3 },
  { label: 'Treino', Icon: Dumbbell },
] as const;

export interface SearchDiscoveryHomeProps {
  playlists: PlaylistSummary[];
  recentTracks: RecentDiscoveryTrack[];
  favoriteArtists: FavoriteArtistItem[];
  recommendedTracks: TrackSummary[];
  isLoadingRecommendations?: boolean;
  isRefreshingRecommendations?: boolean;
  activeTrackId?: string;
  isPlaying: boolean;
  downloadedIds: Set<string>;
  downloadingId: string | null;
  queuedDownloadIds: Set<string>;
  downloadProgress: number;
  onSelectGenre: (genre: string) => void;
  onSelectPlaylist: (playlistId: string) => void;
  onPrefetchPlaylist?: (playlistId: string) => void;
  onPlayRecentTrack: (track: RecentDiscoveryTrack, index: number) => void;
  onSelectFavoriteArtist: (artist: FavoriteArtistItem) => void;
  onPlayRecommendedTrack: (track: TrackSummary, index: number) => void;
  onRefreshRecommendations?: () => void;
  onAddToPlaylist: (track: TrackSummary) => void;
  onDownloadTrack: (track: TrackSummary) => void;
  onPlayNext: (track: TrackSummary) => void;
  onAddToQueue: (track: TrackSummary) => void;
  hasMediaProvider?: boolean;
  isHydratingHome?: boolean;
  showProviderMissingCard?: boolean;
  onOpenMediaProvider?: () => void;
}

export const SearchDiscoveryHome: React.FC<SearchDiscoveryHomeProps> = ({
  playlists,
  recentTracks,
  favoriteArtists,
  recommendedTracks,
  isLoadingRecommendations = false,
  isRefreshingRecommendations = false,
  activeTrackId,
  isPlaying,
  downloadedIds,
  downloadingId,
  queuedDownloadIds,
  downloadProgress,
  onSelectGenre,
  onSelectPlaylist,
  onPrefetchPlaylist,
  onPlayRecentTrack,
  onSelectFavoriteArtist,
  onPlayRecommendedTrack,
  onRefreshRecommendations,
  onAddToPlaylist,
  onDownloadTrack,
  onPlayNext,
  onAddToQueue,
  hasMediaProvider = true,
  isHydratingHome = false,
  showProviderMissingCard,
  onOpenMediaProvider,
}) => {
  const { width } = useWindowDimensions();
  const isDesktop = width >= 768;
  // 3 colunas exatas na largura útil mobile (padding 16*2 + 2 gaps de 10px)
  const playlistCardWidth = isDesktop
    ? 148
    : Math.max(92, Math.floor((width - 32 - 20) / 3));

  const showRecommendationsSection =
    recommendedTracks.length > 0 || isLoadingRecommendations;
  const shouldShowProviderMissingCard =
    (showProviderMissingCard !== undefined ? showProviderMissingCard : !hasMediaProvider) &&
    typeof onOpenMediaProvider === 'function';

  return (
    <View style={styles.container} testID="search-discovery-home">
      {shouldShowProviderMissingCard ? (
        <TouchableOpacity
          style={styles.providerMissingCard}
          onPress={onOpenMediaProvider}
          activeOpacity={0.82}
          accessibilityRole="button"
          accessibilityLabel="Conectar fonte de músicas"
          testID="search-no-provider-card"
        >
          <Plug color="#FF3B30" size={18} strokeWidth={2} />
          <View style={styles.providerMissingTextCol}>
            <Text style={styles.providerMissingTitle} numberOfLines={1}>
              Nenhuma fonte conectada
            </Text>
            <Text style={styles.providerMissingSubtitle} numberOfLines={1}>
              Conecte para buscar e ouvir novas músicas
            </Text>
          </View>
          <TouchableOpacity
            style={styles.providerMissingCta}
            onPress={onOpenMediaProvider}
            activeOpacity={0.8}
            accessibilityRole="button"
            accessibilityLabel="Conectar fonte de músicas"
            testID="search-install-provider-btn"
          >
            <Text style={styles.providerMissingCtaText}>Conectar</Text>
          </TouchableOpacity>
        </TouchableOpacity>
      ) : null}

      {/* 1. Chips de gênero fixos (Descoberta Rápida) */}
      <View style={styles.exploreSection}>
        <Text style={styles.sectionEyebrow}>DESCOBERTA RÁPIDA</Text>
        <Text style={styles.sectionTitle}>O que você quer ouvir?</Text>
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          style={styles.genreChipsScroll}
          contentContainerStyle={styles.genreChipsRow}
          testID="genre-chips-carousel"
        >
          {GENRE_CHIPS.map(({ label, Icon }) => (
            <TouchableOpacity
              key={label}
              style={styles.genreChip}
              onPress={() => onSelectGenre(label)}
              activeOpacity={0.7}
              accessibilityRole="button"
              accessibilityLabel={`Explorar gênero ${label}`}
            >
              <Icon color="#D4D4D8" size={14} strokeWidth={2} />
              <Text style={styles.genreChipText}>{label}</Text>
            </TouchableOpacity>
          ))}
        </ScrollView>
      </View>

      {/* 2. Suas Playlists — carrossel horizontal estilo 3 colunas */}
      <View style={styles.sectionBlock} testID="search-playlists-catalog">
        <View style={styles.sectionHeaderPad}>
          <Text style={styles.sectionEyebrow}>SUAS COLEÇÕES</Text>
          <Text style={styles.sectionTitle}>Suas Playlists</Text>
        </View>

        {playlists.length > 0 ? (
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={styles.playlistCarouselContent}
            testID="search-playlists-carousel"
          >
            {playlists.map((pl) => {
              const isSystemFavorites = pl.id === FAVORITES_PLAYLIST_ID;
              const trackLabel = `${pl.trackCount} ${pl.trackCount === 1 ? 'música' : 'músicas'}`;
              return (
                <TouchableOpacity
                  key={pl.id}
                  style={[styles.playlistCard, { width: playlistCardWidth }]}
                  onPressIn={() => onPrefetchPlaylist?.(pl.id)}
                  onPress={() => onSelectPlaylist(pl.id)}
                  activeOpacity={0.78}
                  accessibilityRole="button"
                  accessibilityLabel={`Abrir playlist ${pl.name}`}
                >
                  {isSystemFavorites ? (
                    <FavoritesRubyBadge
                      iconSize={Math.round(playlistCardWidth * 0.36)}
                      style={[
                        styles.playlistArtworkBox,
                        styles.playlistFavoritesArtworkBox,
                      ]}
                    />
                  ) : (
                    <PlaylistCover
                      thumbnailUrl={pl.thumbnailUrl}
                      hasCustomCover={pl.hasCustomCover}
                      coverThumbnails={pl.coverThumbnails}
                      size={playlistCardWidth}
                      borderRadius={10}
                      iconSize={30}
                      placeholderColor="#52525B"
                      placeholderBackgroundColor="#16161A"
                      style={styles.playlistArtworkBox}
                    />
                  )}
                  <Text style={styles.playlistCardTitle} numberOfLines={1}>
                    {pl.name}
                  </Text>
                  <Text style={styles.playlistCardMeta} numberOfLines={1}>
                    {trackLabel}
                  </Text>
                </TouchableOpacity>
              );
            })}
          </ScrollView>
        ) : isHydratingHome ? (
          <View
            style={styles.playlistSkeletonRow}
            testID="search-playlists-skeleton"
            accessibilityLabel="Carregando playlists"
          >
            {[0, 1, 2].map((idx) => (
              <View
                key={`pl-skel-${idx}`}
                style={[styles.playlistCard, { width: playlistCardWidth }]}
              >
                <Skeleton
                  width={playlistCardWidth}
                  height={playlistCardWidth}
                  borderRadius={10}
                  style={styles.playlistArtworkBox}
                />
                <Skeleton
                  width={Math.round(playlistCardWidth * 0.78)}
                  height={13}
                  borderRadius={4}
                  style={styles.playlistSkeletonTitle}
                />
                <Skeleton
                  width={Math.round(playlistCardWidth * 0.5)}
                  height={11}
                  borderRadius={4}
                />
              </View>
            ))}
          </View>
        ) : (
          <View style={styles.sectionHeaderPad}>
            <Text style={styles.emptyPlaylistsText}>
              Pesquise por uma faixa ou crie sua primeira playlist.
            </Text>
          </View>
        )}
      </View>

      {/* 3. Ouvidas recentemente — lista vertical curta (5 faixas) */}
      {recentTracks.length > 0 && (
        <View style={styles.sectionBlock} testID="search-recent-tracks">
          <View style={styles.sectionHeaderPad}>
            <Text style={styles.sectionEyebrow}>RETOMAR</Text>
            <Text style={styles.sectionTitle}>Ouvidas recentemente</Text>
          </View>
          <View style={styles.trackListContainer}>
            {recentTracks.slice(0, 5).map((track, index) => (
              <TrackCard
                key={track.id}
                id={track.id}
                title={track.title}
                artist={track.artist}
                durationText={track.formattedDuration}
                thumbnailUrl={track.thumbnailUrl}
                isActive={activeTrackId === track.id}
                isPlaying={isPlaying}
                isLocalDevice={track.isLocalDevice}
                isDownloaded={!track.isLocalDevice && downloadedIds.has(track.id)}
                isDownloading={!track.isLocalDevice && downloadingId === track.id}
                isQueued={!track.isLocalDevice && queuedDownloadIds.has(track.id)}
                downloadProgress={downloadProgress}
                onPress={() => onPlayRecentTrack(track, index)}
                onAddToPlaylist={() => onAddToPlaylist(track)}
                onDownload={
                  !track.isLocalDevice ? () => onDownloadTrack(track) : undefined
                }
                onPlayNext={() => onPlayNext(track)}
                onAddToQueue={() => onAddToQueue(track)}
              />
            ))}
          </View>
        </View>
      )}

      {/* 4. Artistas favoritos — avatares circulares */}
      {favoriteArtists.length > 0 && (
        <View style={styles.sectionBlock} testID="search-favorite-artists">
          <View style={styles.sectionHeaderPad}>
            <Text style={styles.sectionEyebrow}>SEU TOP</Text>
            <Text style={styles.sectionTitle}>Artistas favoritos</Text>
          </View>
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={styles.artistsCarouselContent}
          >
            {favoriteArtists.slice(0, 8).map((artist) => (
              <TouchableOpacity
                key={artist.key}
                style={styles.artistItem}
                onPress={() => onSelectFavoriteArtist(artist)}
                activeOpacity={0.78}
                accessibilityRole="button"
                accessibilityLabel={`Abrir perfil do artista ${artist.name}`}
              >
                <View style={styles.avatarRing}>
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
                <Text style={styles.artistName} numberOfLines={1} ellipsizeMode="tail">
                  {artist.name}
                </Text>
              </TouchableOpacity>
            ))}
          </ScrollView>
        </View>
      )}

      {/* 5. Para você — lista vertical (10 faixas recomendadas) */}
      {showRecommendationsSection && (
        <View style={styles.sectionBlock} testID="search-recommendations">
          <View style={styles.sectionHeaderRow}>
            <View style={styles.sectionHeaderTitles}>
              <Text style={styles.sectionEyebrow}>BASEADO NO QUE VOCÊ OUVE</Text>
              <Text style={styles.sectionTitle}>Para você</Text>
            </View>
            {onRefreshRecommendations && (
              <TouchableOpacity
                style={styles.refreshButton}
                onPress={onRefreshRecommendations}
                disabled={isRefreshingRecommendations || isLoadingRecommendations}
                hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
                activeOpacity={0.7}
                accessibilityRole="button"
                accessibilityLabel="Atualizar recomendações"
                testID="refresh-recommendations-button"
              >
                {isRefreshingRecommendations ? (
                  <ActivityIndicator size="small" color={theme.colors.textSecondary} />
                ) : (
                  <RefreshCw color={theme.colors.textSecondary} size={17} strokeWidth={2} />
                )}
              </TouchableOpacity>
            )}
          </View>

          {recommendedTracks.length > 0 ? (
            <View style={styles.trackListContainer}>
              {recommendedTracks.slice(0, 10).map((track, index) => (
                <TrackCard
                  key={track.id}
                  id={track.id}
                  title={track.title}
                  artist={track.artist}
                  durationText={track.formattedDuration}
                  thumbnailUrl={track.thumbnailUrl}
                  isActive={activeTrackId === track.id}
                  isPlaying={isPlaying}
                  isDownloaded={downloadedIds.has(track.id)}
                  isDownloading={downloadingId === track.id}
                  isQueued={queuedDownloadIds.has(track.id)}
                  downloadProgress={downloadProgress}
                  onPress={() => onPlayRecommendedTrack(track, index)}
                  onAddToPlaylist={() => onAddToPlaylist(track)}
                  onDownload={() => onDownloadTrack(track)}
                  onPlayNext={() => onPlayNext(track)}
                  onAddToQueue={() => onAddToQueue(track)}
                />
              ))}
            </View>
          ) : (
            <TrackRowSkeleton count={4} fadeBottom />
          )}
        </View>
      )}
    </View>
  );
};

const styles = StyleSheet.create({
  container: {
    flex: 1,
    paddingTop: 12,
    paddingBottom: 24,
  },
  providerMissingCard: {
    flexDirection: 'row',
    alignItems: 'center',
    marginHorizontal: 16,
    marginBottom: 16,
    backgroundColor: 'rgba(255, 255, 255, 0.05)',
    borderRadius: 12,
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.08)',
    paddingHorizontal: 14,
    paddingVertical: 12,
    gap: 12,
  },
  providerMissingTextCol: {
    flex: 1,
    gap: 2,
  },
  providerMissingTitle: {
    color: '#FFFFFF',
    fontSize: 13.5,
    fontWeight: '600',
    letterSpacing: -0.2,
  },
  providerMissingSubtitle: {
    color: '#9A9AA0',
    fontSize: 12,
    lineHeight: 16,
  },
  providerMissingCta: {
    backgroundColor: '#FFFFFF',
    borderRadius: 999,
    paddingHorizontal: 13,
    paddingVertical: 7,
  },
  providerMissingCtaText: {
    color: '#030303',
    fontSize: 12.5,
    fontWeight: '700',
  },
  exploreSection: {
    paddingHorizontal: 16,
    marginBottom: 22,
  },
  sectionBlock: {
    marginBottom: 24,
  },
  sectionHeaderPad: {
    paddingHorizontal: 16,
    marginBottom: 12,
  },
  sectionHeaderRow: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    marginBottom: 10,
  },
  sectionHeaderTitles: {
    flex: 1,
    minWidth: 0,
  },
  sectionEyebrow: {
    fontSize: 11,
    fontWeight: '700',
    color: '#8E8E93',
    letterSpacing: 1.1,
    marginBottom: 4,
  },
  sectionTitle: {
    fontSize: 20,
    fontWeight: '700',
    color: '#FFFFFF',
    letterSpacing: -0.3,
  },
  genreChipsScroll: {
    marginTop: 12,
    marginHorizontal: -16,
  },
  genreChipsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 16,
    gap: 8,
  },
  genreChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 20,
    backgroundColor: 'rgba(255, 255, 255, 0.06)',
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.08)',
  },
  genreChipText: {
    fontSize: 13,
    fontWeight: '500',
    color: '#E5E5EA',
  },
  playlistCarouselContent: {
    paddingHorizontal: 16,
    gap: 10,
  },
  playlistSkeletonRow: {
    flexDirection: 'row',
    paddingHorizontal: 16,
    gap: 10,
  },
  playlistSkeletonTitle: {
    marginBottom: 5,
  },
  playlistCard: {
    flexShrink: 0,
  },
  playlistArtworkBox: {
    borderRadius: 10,
    overflow: 'hidden',
    backgroundColor: '#16161A',
    marginBottom: 7,
  },
  playlistFavoritesArtworkBox: {
    width: '100%',
    aspectRatio: 1,
    borderWidth: 0,
    alignItems: 'center',
    justifyContent: 'center',
  },
  playlistCardTitle: {
    fontSize: 13,
    fontWeight: '600',
    color: '#FFFFFF',
    letterSpacing: -0.1,
  },
  playlistCardMeta: {
    fontSize: 11.5,
    color: theme.colors.textSecondary,
    marginTop: 2,
  },
  emptyPlaylistsText: {
    fontSize: 13.5,
    color: '#8E8E93',
    lineHeight: 20,
  },
  trackListContainer: {
    paddingHorizontal: 0,
  },
  artistsCarouselContent: {
    paddingHorizontal: 16,
    gap: 14,
  },
  artistItem: {
    width: 82,
    alignItems: 'center',
  },
  avatarRing: {
    width: 74,
    height: 74,
    borderRadius: 37,
    overflow: 'hidden',
    backgroundColor: '#181818',
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.1)',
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
  artistName: {
    marginTop: 7,
    width: '100%',
    textAlign: 'center',
    fontSize: 12,
    fontWeight: theme.typography.fontWeight.semiBold,
    color: '#D4D4D8',
  },
  refreshButton: {
    width: 34,
    height: 34,
    borderRadius: 17,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'rgba(255, 255, 255, 0.06)',
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.08)',
  },
});

export default SearchDiscoveryHome;
