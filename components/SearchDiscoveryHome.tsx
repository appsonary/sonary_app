import React, { memo, useCallback } from 'react';
import {
  ActivityIndicator,
  FlatList,
  Image,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  useWindowDimensions,
  View,
} from 'react-native';
import {
  Plug,
  RefreshCw,
  User,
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

interface DiscoveryTrackRowProps<T extends TrackSummary> {
  track: T;
  index: number;
  isActive: boolean;
  isPlaying: boolean;
  isLocalDevice?: boolean;
  isDownloaded: boolean;
  isDownloading: boolean;
  isQueued: boolean;
  downloadProgress: number;
  onPlay: (track: T, index: number) => void;
  onAddToPlaylist: (track: TrackSummary) => void;
  onDownload?: (track: TrackSummary) => void;
  onPlayNext: (track: TrackSummary) => void;
  onAddToQueue: (track: TrackSummary) => void;
}

const DiscoveryTrackRowInner = <T extends TrackSummary>({
  track,
  index,
  isActive,
  isPlaying,
  isLocalDevice = false,
  isDownloaded,
  isDownloading,
  isQueued,
  downloadProgress,
  onPlay,
  onAddToPlaylist,
  onDownload,
  onPlayNext,
  onAddToQueue,
}: DiscoveryTrackRowProps<T>) => {
  const handlePress = useCallback(() => onPlay(track, index), [onPlay, track, index]);
  const handleAdd = useCallback(() => onAddToPlaylist(track), [onAddToPlaylist, track]);
  const handleDl = useCallback(() => onDownload?.(track), [onDownload, track]);
  const handleNext = useCallback(() => onPlayNext(track), [onPlayNext, track]);
  const handleQueue = useCallback(() => onAddToQueue(track), [onAddToQueue, track]);

  return (
    <TrackCard
      id={track.id}
      title={track.title}
      artist={track.artist}
      durationText={track.formattedDuration}
      thumbnailUrl={track.thumbnailUrl}
      isActive={isActive}
      isPlaying={isPlaying}
      isLocalDevice={isLocalDevice}
      isDownloaded={isDownloaded}
      isDownloading={isDownloading}
      isQueued={isQueued}
      downloadProgress={isDownloading ? downloadProgress : 0}
      onPress={handlePress}
      onAddToPlaylist={handleAdd}
      onDownload={!isLocalDevice && onDownload ? handleDl : undefined}
      onPlayNext={handleNext}
      onAddToQueue={handleQueue}
    />
  );
};

const DiscoveryTrackRow = memo(DiscoveryTrackRowInner) as typeof DiscoveryTrackRowInner;

const SearchDiscoveryHomeInner: React.FC<SearchDiscoveryHomeProps> = ({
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

  const renderPlaylistCard = useCallback(
    ({ item: pl }: { item: PlaylistSummary }) => {
      const isSystemFavorites = pl.id === FAVORITES_PLAYLIST_ID;
      const trackLabel = `${pl.trackCount} ${pl.trackCount === 1 ? 'música' : 'músicas'}`;
      return (
        <TouchableOpacity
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
    },
    [playlistCardWidth, onPrefetchPlaylist, onSelectPlaylist]
  );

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

      {/* 1. Suas Playlists — carrossel horizontal estilo 3 colunas */}
      <View style={styles.sectionBlock} testID="search-playlists-catalog">
        <View style={styles.sectionHeaderPad}>
          <Text style={styles.sectionEyebrow}>SUAS COLEÇÕES</Text>
          <Text style={styles.sectionTitle}>Suas Playlists</Text>
        </View>

        {playlists.length > 0 ? (
          <FlatList
            horizontal
            data={playlists}
            keyExtractor={(pl) => pl.id}
            renderItem={renderPlaylistCard}
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={styles.playlistCarouselContent}
            initialNumToRender={5}
            maxToRenderPerBatch={5}
            windowSize={5}
            testID="search-playlists-carousel"
          />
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

      {/* 2. Artistas favoritos — avatares circulares */}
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

      {/* 3. Ouvidas recentemente — lista vertical curta (5 faixas) */}
      {recentTracks.length > 0 && (
        <View style={styles.sectionBlock} testID="search-recent-tracks">
          <View style={styles.sectionHeaderPad}>
            <Text style={styles.sectionEyebrow}>RETOMAR</Text>
            <Text style={styles.sectionTitle}>Ouvidas recentemente</Text>
          </View>
          <View style={styles.trackListContainer}>
            {recentTracks.slice(0, 5).map((track, index) => {
              const isRowDownloading = !track.isLocalDevice && downloadingId === track.id;
              return (
                <DiscoveryTrackRow
                  key={track.id}
                  track={track}
                  index={index}
                  isActive={activeTrackId === track.id}
                  isPlaying={isPlaying}
                  isLocalDevice={track.isLocalDevice}
                  isDownloaded={!track.isLocalDevice && downloadedIds.has(track.id)}
                  isDownloading={isRowDownloading}
                  isQueued={!track.isLocalDevice && queuedDownloadIds.has(track.id)}
                  downloadProgress={isRowDownloading ? downloadProgress : 0}
                  onPlay={onPlayRecentTrack}
                  onAddToPlaylist={onAddToPlaylist}
                  onDownload={!track.isLocalDevice ? onDownloadTrack : undefined}
                  onPlayNext={onPlayNext}
                  onAddToQueue={onAddToQueue}
                />
              );
            })}
          </View>
        </View>
      )}

      {/* 4. Para você — lista vertical (10 faixas recomendadas) */}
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
              {recommendedTracks.slice(0, 10).map((track, index) => {
                const isRowDownloading = downloadingId === track.id;
                return (
                  <DiscoveryTrackRow
                    key={track.id}
                    track={track}
                    index={index}
                    isActive={activeTrackId === track.id}
                    isPlaying={isPlaying}
                    isDownloaded={downloadedIds.has(track.id)}
                    isDownloading={isRowDownloading}
                    isQueued={queuedDownloadIds.has(track.id)}
                    downloadProgress={isRowDownloading ? downloadProgress : 0}
                    onPlay={onPlayRecommendedTrack}
                    onAddToPlaylist={onAddToPlaylist}
                    onDownload={onDownloadTrack}
                    onPlayNext={onPlayNext}
                    onAddToQueue={onAddToQueue}
                  />
                );
              })}
            </View>
          ) : (
            <TrackRowSkeleton count={4} fadeBottom />
          )}
        </View>
      )}
    </View>
  );
};

export const SearchDiscoveryHome = memo(SearchDiscoveryHomeInner);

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
