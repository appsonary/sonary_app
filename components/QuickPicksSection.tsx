import React, { memo, useState } from 'react';
import {
  Image,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import {
  MoreVertical,
  Music2,
  Play,
} from 'lucide-react-native';
import { theme } from '../theme';
import { DownloadedTrackBadge, MarqueeText, TrackMetaRow } from './MarqueeText';
import { PlayingEqualizer } from './PlayingEqualizer';
import { TrackContextSheet } from './TrackCard';
import {
  OFFLINE_UNAVAILABLE_OPACITY,
  useIsOffline,
  useIsOnlinePlaybackUnavailable,
} from '../services/networkStatus';
import { prefetchOnTouch } from '../services/headCache';

export interface QuickPickItem {
  id: string;
  title: string;
  artist: string;
  duration?: number;
  formattedDuration?: string;
  thumbnailUrl: string;
  trackNumber?: number;
}

export interface QuickPicksSectionProps {
  tracks: QuickPickItem[];
  activeTrackId?: string;
  isPlaying?: boolean;
  downloadedTrackIds?: Set<string>;
  downloadingTrackId?: string | null;
  queuedDownloadIds?: Set<string>;
  downloadProgress?: number;
  onSelectTrack: (track: QuickPickItem, index: number) => void;
  onAddToPlaylist?: (track: QuickPickItem) => void;
  onDownloadTrack?: (track: QuickPickItem) => void;
  onPlayNext?: (track: QuickPickItem) => void;
  onAddToQueue?: (track: QuickPickItem) => void;
}

interface QuickPickRowProps {
  track: QuickPickItem;
  isActive: boolean;
  isPlaying: boolean;
  isDownloaded: boolean;
  onSelect: () => void;
  onOpenMenu?: () => void;
}

const QuickPickRow: React.FC<QuickPickRowProps> = ({
  track,
  isActive,
  isPlaying,
  isDownloaded,
  onSelect,
  onOpenMenu,
}) => {
  const [isHovered, setIsHovered] = useState(false);
  const isOffline = useIsOffline();
  const isOnlinePlaybackUnavailable = useIsOnlinePlaybackUnavailable();
  const isUnavailableOffline = isOnlinePlaybackUnavailable && !isDownloaded;
  const offlineDimStyle = isUnavailableOffline ? { opacity: OFFLINE_UNAVAILABLE_OPACITY } : undefined;
  const isWeb = Platform.OS === 'web';
  const showAction = !isWeb || isHovered || isActive;

  return (
    <TouchableOpacity
      style={[
        styles.trackRow,
        isActive && styles.trackRowActive,
        isHovered && !isActive && styles.trackRowHover,
      ]}
      onPressIn={() => {
        if (!isDownloaded && !isOnlinePlaybackUnavailable) {
          prefetchOnTouch(track.id);
        }
      }}
      onPress={onSelect}
      {...({
        onMouseEnter: () => setIsHovered(true),
        onMouseLeave: () => setIsHovered(false),
      } as any)}
      activeOpacity={isUnavailableOffline ? 0.5 : 0.7}
      accessibilityRole="button"
      accessibilityLabel={
        isUnavailableOffline
          ? isOffline
            ? `${track.title} de ${track.artist} (indisponível offline)`
            : `${track.title} de ${track.artist} (conecte uma fonte para reproduzir)`
          : `Tocar ${track.title} de ${track.artist}`
      }
      accessibilityState={isUnavailableOffline ? { disabled: true } : undefined}
    >
      <View style={[styles.thumbnailContainer, offlineDimStyle]}>
        {track.thumbnailUrl ? (
          <Image
            source={{ uri: track.thumbnailUrl }}
            fadeDuration={0}
            style={styles.thumbnail}
            resizeMode="cover"
          />
        ) : (
          <View style={styles.thumbnailFallback}>
            <Music2 color={theme.colors.textMuted} size={20} />
          </View>
        )}

        {/* Indicador de reprodução ativa (Equalizador de 3 barras vermelhas) */}
        {isActive ? (
          <PlayingEqualizer isPlaying={isPlaying} />
        ) : isHovered ? (
          <View style={styles.hoverOverlay}>
            <Play color="#FFFFFF" fill="#FFFFFF" size={16} />
          </View>
        ) : null}
      </View>

      <View style={[styles.trackMeta, offlineDimStyle]}>
        <MarqueeText
          active={Boolean(isActive)}
          style={[styles.trackTitle, isActive && styles.trackTitleActive]}
        >
          {track.title}
        </MarqueeText>
        <TrackMetaRow
          style={styles.trackMetaRow}
          active={Boolean(isActive)}
          leading={isDownloaded ? <DownloadedTrackBadge /> : undefined}
          artistText={track.artist}
          textStyle={styles.trackArtist}
        />
      </View>

      {track.formattedDuration ? (
        <Text style={[styles.trackDuration, offlineDimStyle]} numberOfLines={1}>
          {track.formattedDuration}
        </Text>
      ) : null}

      {/* Botão Menu Contextual (Mais Opções) sem layout shift */}
      <View style={[styles.actionContainer, { opacity: showAction ? 1 : 0 }]}>
        {onOpenMenu && (
          <TouchableOpacity
            style={styles.menuBtn}
            onPress={(e) => {
              e.stopPropagation?.();
              onOpenMenu();
            }}
            hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
            accessibilityRole="button"
            accessibilityLabel={`Mais opções para ${track.title}`}
          >
            <MoreVertical color={theme.colors.textSecondary} size={20} />
          </TouchableOpacity>
        )}
      </View>
    </TouchableOpacity>
  );
};

const QuickPicksSectionInner: React.FC<QuickPicksSectionProps> = ({
  tracks,
  activeTrackId,
  isPlaying = false,
  downloadedTrackIds,
  downloadingTrackId,
  queuedDownloadIds,
  downloadProgress = 0,
  onSelectTrack,
  onAddToPlaylist,
  onDownloadTrack,
  onPlayNext,
  onAddToQueue,
}) => {
  const [menuSelection, setMenuSelection] = useState<{
    track: QuickPickItem;
    index: number;
  } | null>(null);

  if (!tracks || tracks.length === 0) return null;

  const hasMenu = Boolean(onAddToPlaylist || onDownloadTrack || onPlayNext || onAddToQueue);

  // Organiza em colunas de até 4 itens por coluna (grade horizontal de 4 linhas)
  const columns: QuickPickItem[][] = [];
  for (let i = 0; i < tracks.length; i += 4) {
    columns.push(tracks.slice(i, i + 4));
  }

  return (
    <View style={styles.container}>
      <View style={styles.header}>
        <View>
          <Text style={styles.eyebrow}>INICIAR RÁDIO COM UMA MÚSICA</Text>
          <Text style={styles.title}>Escolhas Rápidas</Text>
        </View>
      </View>

      <ScrollView
        horizontal
        keyboardShouldPersistTaps="handled"
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={styles.scrollContent}
      >
        {columns.map((column, colIdx) => (
          <View key={`col-${colIdx}`} style={styles.column}>
            {column.map((track, rowIdx) => {
              const globalIdx = colIdx * 4 + rowIdx;
              const isActive = activeTrackId === track.id;

              return (
                <QuickPickRow
                  key={track.id}
                  track={track}
                  isActive={isActive}
                  isPlaying={isPlaying}
                  isDownloaded={Boolean(downloadedTrackIds?.has(track.id))}
                  onSelect={() => onSelectTrack(track, globalIdx)}
                  onOpenMenu={
                    hasMenu ? () => setMenuSelection({ track, index: globalIdx }) : undefined
                  }
                />
              );
            })}
          </View>
        ))}
      </ScrollView>

      {hasMenu && menuSelection && (
        <TrackContextSheet
          title={menuSelection.track.title}
          artist={menuSelection.track.artist}
          durationText={menuSelection.track.formattedDuration}
          isOfflineList={false}
          isDownloaded={Boolean(downloadedTrackIds?.has(menuSelection.track.id))}
          isDownloading={downloadingTrackId === menuSelection.track.id}
          isQueued={Boolean(queuedDownloadIds?.has(menuSelection.track.id))}
          downloadProgress={downloadProgress}
          onClose={() => setMenuSelection(null)}
          onPress={() => onSelectTrack(menuSelection.track, menuSelection.index)}
          onPlayNext={onPlayNext ? () => onPlayNext(menuSelection.track) : undefined}
          onAddToQueue={onAddToQueue ? () => onAddToQueue(menuSelection.track) : undefined}
          onAddToPlaylist={
            onAddToPlaylist ? () => onAddToPlaylist(menuSelection.track) : undefined
          }
          onDownload={onDownloadTrack ? () => onDownloadTrack(menuSelection.track) : undefined}
        />
      )}
    </View>
  );
};

export const QuickPicksSection = memo(QuickPicksSectionInner);

const styles = StyleSheet.create({
  container: {
    marginVertical: 14,
  },
  header: {
    paddingHorizontal: 16,
    marginBottom: 10,
  },
  eyebrow: {
    fontSize: theme.typography.fontSize.badge,
    fontWeight: theme.typography.fontWeight.bold,
    color: theme.colors.textSecondary,
    letterSpacing: 0.5,
    textTransform: 'uppercase',
    marginBottom: 2,
  },
  title: {
    fontSize: theme.typography.fontSize.sectionTitle,
    fontWeight: theme.typography.fontWeight.extraBold,
    color: theme.colors.textPrimary,
    letterSpacing: -0.2,
  },
  scrollContent: {
    paddingHorizontal: 8,
    gap: 16,
  },
  column: {
    width: 312,
    gap: 6,
  },
  trackRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 6,
    paddingHorizontal: 8,
    borderRadius: 12,
    backgroundColor: 'transparent',
    gap: 12,
    minHeight: 56,
  },
  trackRowHover: {
    backgroundColor: theme.colors.chipHover,
  },
  trackRowActive: {
    backgroundColor: '#141414',
  },
  thumbnailContainer: {
    width: 48,
    height: 48,
    borderRadius: theme.radii.track,
    overflow: 'hidden',
    position: 'relative',
    backgroundColor: theme.colors.card,
  },
  thumbnail: {
    width: 48,
    height: 48,
    borderRadius: theme.radii.track,
  },
  thumbnailFallback: {
    width: 48,
    height: 48,
    borderRadius: theme.radii.track,
    backgroundColor: theme.colors.elevated,
    alignItems: 'center',
    justifyContent: 'center',
  },
  hoverOverlay: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: theme.colors.overlayDark,
    alignItems: 'center',
    justifyContent: 'center',
  },
  trackMeta: {
    flex: 1,
    minWidth: 0,
  },
  trackTitle: {
    fontSize: theme.typography.fontSize.trackTitle,
    fontWeight: theme.typography.fontWeight.semiBold,
    color: theme.colors.textPrimary,
  },
  trackTitleActive: {
    color: theme.colors.brandPrimary,
  },
  trackMetaRow: {
    marginTop: 2,
  },
  trackArtist: {
    fontSize: theme.typography.fontSize.caption,
    color: theme.colors.textSecondary,
  },
  trackDuration: {
    fontSize: theme.typography.fontSize.caption,
    color: theme.colors.textSecondary,
    fontVariant: ['tabular-nums'],
    flexShrink: 0,
  },
  actionContainer: {
    minWidth: 32,
    alignItems: 'center',
    justifyContent: 'center',
  },
  menuBtn: {
    padding: 6,
  },
});

export default QuickPicksSection;
