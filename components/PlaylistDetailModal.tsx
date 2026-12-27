import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Animated,
  Dimensions,
  Easing,
  FlatList,
  Image,
  Modal,
  Platform,
  SafeAreaView,
  StatusBar,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowUpDown,
  ChevronDown,
  ChevronUp,
  Clock,
  Download,
  Globe,
  Heart,
  ListMusic,
  MoreVertical,
  Music2,
  Pause,
  Play,
} from 'lucide-react-native';
import {
  deletePlaylist,
  getCachedPlaylistById,
  getPlaylistById,
  isLocalDeviceTrackId,
  PlaylistDetail,
  PlaylistSummary,
  PlaylistTrackItem,
  removeTrackFromPlaylist,
  reorderPlaylistTracks,
  updatePlaylist,
} from '../services/database';
import {
  deletePlaylistCover,
  enqueuePlaylistDownload,
  PickedCoverAsset,
  pickPlaylistCoverFromGallery,
  savePlaylistCover,
  subscribeDownloadQueue,
  DownloadQueueItem,
} from '../services/storage';
import { TrackSummary } from '../services/api';
import {
  exportPlaylistToFile,
  savePlaylistToDevice,
} from '../services/backup';
import { CircularDownloadProgress, TrackContextSheet } from './TrackCard';
import { PlayingEqualizer } from './PlayingEqualizer';
import { DownloadedTrackBadge, MarqueeText, TrackMetaRow } from './MarqueeText';
import { SearchPillInput } from './SearchBarSection';
import { AmbientGlowBackground } from './AmbientGlowBackground';
import { AtmosphericGradient } from './AtmosphericGradient';
import { FavoritesRubyBadge } from './LibrarySection';
import { hasLetterboxArtwork, PlaylistCover } from './PlaylistCover';
import { isArtworkAspectRatioKnown, recordArtworkDimensions } from '../services/api';
import { PlaylistOptionsSheet } from './PlaylistOptionsSheet';
import { EditPlaylistModal, EditPlaylistSavePayload } from './EditPlaylistModal';
import { CoverCropModal } from './CoverCropModal';
import { ConfirmModal } from './ConfirmModal';
import { ToastVariant } from './ToastBanner';
import { scheduleNextFrame } from './sheetMotion';
import { getEaseOutCubic, theme } from '../theme';
import { BACK_PRIORITY, useBackHandler } from '../services/backNavigation';
import {
  OFFLINE_UNAVAILABLE_OPACITY,
  useIsOffline,
  useIsOnlinePlaybackUnavailable,
} from '../services/networkStatus';
import { prefetchOnTouch, updatePrewarmPriorityQueue } from '../services/headCache';

const { width: SCREEN_WIDTH } = Dimensions.get('window');
const COVER_SIZE = Math.min(SCREEN_WIDTH * 0.48, 200);
const ANDROID_STATUS_BAR_HEIGHT =
  Platform.OS === 'android' ? StatusBar.currentHeight ?? 0 : 0;
const GLOW_BACKDROP_HEIGHT = ANDROID_STATUS_BAR_HEIGHT + 470;
const AnimatedFlatList =
  Animated.FlatList || Animated.createAnimatedComponent(FlatList);

export interface PlaylistDetailModalProps {
  visible: boolean;
  onClose: () => void;
  playlistId: string | null;
  initialPlaylist?: PlaylistSummary | null;
  offlineOnly?: boolean;
  currentActiveTrackId?: string;
  isPlaying?: boolean;
  downloadedTrackIds?: Set<string>;
  onPlayTrack: (
    track: PlaylistTrackItem,
    index: number,
    allTracks: PlaylistTrackItem[]
  ) => void;
  onPlayAll: (allTracks: PlaylistTrackItem[]) => void;
  onPlayNext?: (track: TrackSummary) => void;
  onAddToQueue?: (track: TrackSummary) => void;
  onAddToPlaylist?: (track: TrackSummary) => void;
  onDownloadTrack?: (track: TrackSummary) => void;
  onShowToast?: (message: string, variant?: ToastVariant) => void;
  onPlaylistUpdated?: () => void;
  onPlaylistDeleted?: (playlistId: string) => void;
}

function formatSeconds(seconds?: number): string {
  if (!seconds || seconds <= 0) return '0:00';
  const mins = Math.floor(seconds / 60);
  const secs = Math.floor(seconds % 60);
  return `${mins}:${secs < 10 ? '0' : ''}${secs}`;
}

function formatTotalDuration(seconds: number): string {
  if (!seconds || seconds <= 0) return '0 min';
  const hours = Math.floor(seconds / 3600);
  const mins = Math.floor((seconds % 3600) / 60);
  if (hours > 0) {
    return `${hours} h ${mins} min`;
  }
  return `${mins} min`;
}

interface PlaylistTrackRowProps {
  item: PlaylistTrackItem;
  index: number;
  totalTracks: number;
  isActive: boolean;
  isPlaying: boolean;
  isDownloaded: boolean;
  isDownloading: boolean;
  isQueued: boolean;
  downloadProgress: number;
  isReordering: boolean;
  onPressTrack: (item: PlaylistTrackItem, index: number) => void;
  onMoveTrack: (fromIndex: number, toIndex: number) => void;
  onOpenMenu: (item: PlaylistTrackItem, index: number) => void;
}

const PlaylistTrackRow = React.memo<PlaylistTrackRowProps>(
  ({
    item,
    index,
    totalTracks,
    isActive,
    isPlaying,
    isDownloaded,
    isDownloading,
    isQueued,
    downloadProgress,
    isReordering,
    onPressTrack,
    onMoveTrack,
    onOpenMenu,
  }) => {
    const isLast = index === totalTracks - 1;
    const isOffline = useIsOffline();
    const isOnlinePlaybackUnavailable = useIsOnlinePlaybackUnavailable();
    const [artworkLoadState, setArtworkLoadState] = useState<{
      loaded: boolean;
      letterbox: boolean;
    }>(() => ({
      loaded: Boolean(
        item.isLocalDevice || !item.thumbnailUrl || isArtworkAspectRatioKnown(item.thumbnailUrl)
      ),
      letterbox: Boolean(
        !item.isLocalDevice && item.thumbnailUrl && hasLetterboxArtwork(item.thumbnailUrl)
      ),
    }));
    useEffect(() => {
      const nextLoaded = Boolean(
        item.isLocalDevice || !item.thumbnailUrl || isArtworkAspectRatioKnown(item.thumbnailUrl)
      );
      const nextLetterbox = Boolean(
        !item.isLocalDevice && item.thumbnailUrl && hasLetterboxArtwork(item.thumbnailUrl)
      );
      setArtworkLoadState((prev) =>
        prev.loaded === nextLoaded && prev.letterbox === nextLetterbox
          ? prev
          : { loaded: nextLoaded, letterbox: nextLetterbox }
      );
    }, [item.thumbnailUrl, item.isLocalDevice]);
    const shouldCropLetterbox =
      !item.isLocalDevice &&
      (hasLetterboxArtwork(item.thumbnailUrl) || artworkLoadState.letterbox);
    const isArtworkPendingReveal =
      !item.isLocalDevice &&
      !isArtworkAspectRatioKnown(item.thumbnailUrl) &&
      !artworkLoadState.loaded;
    const isUnavailableOffline = isOnlinePlaybackUnavailable && !isDownloaded && !item.isLocalDevice;
    const offlineDimStyle = isUnavailableOffline ? { opacity: OFFLINE_UNAVAILABLE_OPACITY } : undefined;

    return (
      <TouchableOpacity
        style={[styles.trackCard, isActive && styles.trackCardActive]}
        onPressIn={() => {
          if (!isDownloaded && !item.isLocalDevice && !isOnlinePlaybackUnavailable) {
            prefetchOnTouch(item.trackId || item.id);
          }
        }}
        onPress={() => onPressTrack(item, index)}
        activeOpacity={isUnavailableOffline ? 0.5 : 0.7}
        accessibilityRole="button"
        accessibilityLabel={
          isUnavailableOffline
            ? isOffline
              ? `${item.title} de ${item.artist} (indisponível offline)`
              : `${item.title} de ${item.artist} (conecte uma fonte para reproduzir)`
            : `Tocar ${item.title} de ${item.artist}`
        }
        accessibilityState={isUnavailableOffline ? { disabled: true } : undefined}
      >
        {/* Controles de Reordenação (visíveis apenas no modo Reordenar) */}
        {isReordering && (
          <View style={styles.reorderControls}>
            <TouchableOpacity
              style={[styles.reorderBtn, index === 0 && styles.reorderBtnDisabled]}
              onPress={() => onMoveTrack(index, index - 1)}
              disabled={index === 0}
              accessibilityRole="button"
              accessibilityLabel={`Mover ${item.title} para cima`}
            >
              <ChevronUp color={index === 0 ? '#444444' : '#FFFFFF'} size={18} />
            </TouchableOpacity>
            <TouchableOpacity
              style={[styles.reorderBtn, isLast && styles.reorderBtnDisabled]}
              onPress={() => onMoveTrack(index, index + 1)}
              disabled={isLast}
              accessibilityRole="button"
              accessibilityLabel={`Mover ${item.title} para baixo`}
            >
              <ChevronDown color={isLast ? '#444444' : '#FFFFFF'} size={18} />
            </TouchableOpacity>
          </View>
        )}

        {/* Capa da Música (Token track-card: 4px) */}
        <View style={[styles.trackThumbnailContainer, offlineDimStyle]}>
          {item.isCorrupted ? (
            <View style={styles.corruptedThumbFallback}>
              <AlertTriangle color="#FF4E45" size={18} />
            </View>
          ) : item.thumbnailUrl ? (
            <Image
              source={{ uri: item.thumbnailUrl }}
              fadeDuration={0}
              style={[
                styles.trackThumbnail,
                shouldCropLetterbox && styles.trackThumbnailLetterboxCrop,
                isArtworkPendingReveal && styles.trackThumbnailPendingReveal,
              ]}
              resizeMode="cover"
              onLoad={
                !item.isLocalDevice
                  ? (e) => {
                      const src = e?.nativeEvent?.source;
                      const wasKnown = isArtworkAspectRatioKnown(item.thumbnailUrl);
                      const wasAlreadyCropped = hasLetterboxArtwork(item.thumbnailUrl);
                      const detected =
                        src && src.width > 0 && src.height > 0
                          ? recordArtworkDimensions(item.thumbnailUrl, src.width, src.height)
                          : false;
                      if (!wasKnown || (detected && !wasAlreadyCropped)) {
                        setArtworkLoadState({ loaded: true, letterbox: detected });
                      }
                    }
                  : undefined
              }
            />
          ) : (
            <View style={styles.trackThumbPlaceholder}>
              <Music2 color="#717171" size={18} />
            </View>
          )}
          {isActive && !item.isCorrupted && <PlayingEqualizer isPlaying={isPlaying} />}
        </View>

        {/* Informações da Música */}
        <View style={[styles.trackInfo, offlineDimStyle]}>
          <MarqueeText
            active={isActive && !item.isCorrupted}
            style={[
              styles.trackTitle,
              isActive && !item.isCorrupted && styles.trackTitleActive,
              item.isCorrupted && styles.trackTitleCorrupted,
            ]}
          >
            {item.title}
          </MarqueeText>
          <TrackMetaRow
            style={styles.trackMetaRow}
            active={isActive && !item.isCorrupted}
            leading={
              item.isCorrupted ? (
                <View style={styles.statusBadge} accessibilityLabel="Arquivo corrompido">
                  <AlertTriangle color="#FF4E45" size={12} />
                </View>
              ) : isDownloaded ? (
                <DownloadedTrackBadge />
              ) : (
                <View style={styles.statusBadge} accessibilityLabel="Stream">
                  <Globe color="#AAAAAA" size={12} />
                </View>
              )
            }
            artistText={
              item.isCorrupted
                ? `Arquivo corrompido${item.corruptionReason ? ` • ${item.corruptionReason}` : ''}`
                : item.artist
            }
            textStyle={[styles.trackArtist, item.isCorrupted && styles.trackArtistCorrupted]}
          />
        </View>

        {/* Progresso de download ativo, status na fila ou duração da música */}
        {isDownloading ? (
          <View style={styles.downloadingIndicator} accessibilityLabel="Baixando música">
            <CircularDownloadProgress progress={downloadProgress} />
          </View>
        ) : isQueued && !isDownloaded ? (
          <View style={styles.queuedIndicator} accessibilityLabel="Na fila de downloads">
            <Clock color="#AAAAAA" size={13} />
            <Text style={styles.queuedIndicatorText} numberOfLines={1}>
              Na fila
            </Text>
          </View>
        ) : (
          <Text style={[styles.trackDuration, offlineDimStyle]} numberOfLines={1}>
            {formatSeconds(item.duration)}
          </Text>
        )}

        {/* Botão Menu Contextual 3-pontinhos (mesma experiência da aba Baixadas) */}
        <View collapsable={false}>
          <TouchableOpacity
            style={styles.removeTrackButton}
            onPress={(e) => {
              e?.stopPropagation?.();
              onOpenMenu(item, index);
            }}
            hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
            accessibilityRole="button"
            accessibilityLabel={`Mais opções para ${item.title}`}
          >
            <MoreVertical color="#AAAAAA" size={20} />
          </TouchableOpacity>
        </View>
      </TouchableOpacity>
    );
  }
);

export const PlaylistDetailModal: React.FC<PlaylistDetailModalProps> = ({
  visible,
  onClose,
  playlistId,
  initialPlaylist,
  offlineOnly = false,
  currentActiveTrackId,
  isPlaying,
  downloadedTrackIds,
  onPlayTrack,
  onPlayAll,
  onPlayNext,
  onAddToQueue,
  onAddToPlaylist,
  onDownloadTrack,
  onShowToast,
  onPlaylistUpdated,
  onPlaylistDeleted,
}) => {
  const initialCached =
    visible && playlistId ? getCachedPlaylistById(playlistId) : null;
  const hasInitialPreview = Boolean(
    visible && playlistId && initialPlaylist && initialPlaylist.id === playlistId
  );

  const [playlist, setPlaylist] = useState<PlaylistDetail | null>(() => {
    if (initialCached) return initialCached;
    if (hasInitialPreview && initialPlaylist) {
      return {
        ...initialPlaylist,
        tracks: [],
        createdAt: 0,
        updatedAt: 0,
      };
    }
    return null;
  });
  const [isLoading, setIsLoading] = useState<boolean>(
    () => !initialCached && !hasInitialPreview
  );
  const [loadError, setLoadError] = useState<boolean>(false);
  const [showOptionsSheet, setShowOptionsSheet] = useState<boolean>(false);
  const [showEditModal, setShowEditModal] = useState<boolean>(false);
  const [isConfirmingDelete, setIsConfirmingDelete] = useState<boolean>(false);
  const [pendingCropAsset, setPendingCropAsset] = useState<PickedCoverAsset | null>(null);
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [isReordering, setIsReordering] = useState<boolean>(false);
  const [downloadQueue, setDownloadQueue] = useState<DownloadQueueItem[]>([]);
  const [menuItem, setMenuItem] = useState<{
    track: PlaylistTrackItem;
    index: number;
  } | null>(null);
  const scrollY = useRef(new Animated.Value(0)).current;
  const contentOpacity = useRef(new Animated.Value(0)).current;
  const contentTranslateY = useRef(new Animated.Value(14)).current;
  const contentFadeRef = useRef<Animated.CompositeAnimation | null>(null);
  const isClosingRef = useRef(false);
  const playlistRef = useRef<PlaylistDetail | null>(playlist);
  playlistRef.current = playlist;

  const completedDownloadIds = useMemo(
    () =>
      new Set(
        downloadQueue
          .filter((item) => item.status === 'completed')
          .map((item) => item.track.id)
      ),
    [downloadQueue]
  );

  const isTrackDownloaded = useCallback(
    (track: PlaylistTrackItem): boolean => {
      const id = track.trackId || track.id;
      return Boolean(
        track.isDownloaded ||
        downloadedTrackIds?.has(id) ||
        completedDownloadIds.has(id)
      );
    },
    [downloadedTrackIds, completedDownloadIds]
  );

  useEffect(() => {
    const unsubscribe = subscribeDownloadQueue((q) => {
      setDownloadQueue(q);
    });
    return () => unsubscribe();
  }, []);

  // Pré-aquece o Top 3 elegível da playlist aberta na fila de prioridade Genjutsu
  useEffect(() => {
    if (!visible || offlineOnly) {
      return;
    }
    const topIds = (playlist?.tracks ?? [])
      .filter((t) => {
        const trackId = t.trackId || t.id;
        return (
          Boolean(trackId) &&
          !t.isLocalDevice &&
          !isLocalDeviceTrackId(trackId) &&
          !t.isCorrupted &&
          !isTrackDownloaded(t)
        );
      })
      .slice(0, 3)
      .map((t) => t.trackId || t.id);
    updatePrewarmPriorityQueue({ contextTrackIds: topIds });
    return () => {
      updatePrewarmPriorityQueue({ contextTrackIds: [] });
    };
  }, [visible, offlineOnly, playlist, isTrackDownloaded]);

  const loadDetails = async (silent = false) => {
    if (!playlistId) return;
    try {
      setLoadError(false);
      if (!silent) {
        setIsLoading(true);
      }
      const data = await getPlaylistById(playlistId);
      setPlaylist(data);
    } catch (err) {
      setLoadError(true);
      console.error('[PlaylistDetailModal] Falha ao carregar detalhes:', err);
    } finally {
      setIsLoading(false);
    }
  };

  useEffect(() => {
    scrollY.setValue(0);
    contentFadeRef.current?.stop();
    isClosingRef.current = false;
    if (visible && playlistId) {
      setShowOptionsSheet(false);
      setShowEditModal(false);
      setPendingCropAsset(null);
      setIsReordering(false);
      setSearchQuery('');
      setMenuItem(null);
      setLoadError(false);
      contentOpacity.setValue(0);
      contentTranslateY.setValue(14);
      const cached = getCachedPlaylistById(playlistId);
      if (cached) {
        setPlaylist(cached);
        setIsLoading(false);
      } else {
        const hasPreview = initialPlaylist && initialPlaylist.id === playlistId;
        if (hasPreview) {
          setPlaylist({
            ...initialPlaylist,
            tracks: [],
            createdAt: 0,
            updatedAt: 0,
          });
          setIsLoading(false);
          loadDetails(true);
        } else {
          loadDetails(false);
        }
      }
    } else {
      contentOpacity.setValue(0);
      contentTranslateY.setValue(14);
      setMenuItem(null);
      setLoadError(false);
      setPlaylist(null);
    }
    return () => {
      contentFadeRef.current?.stop();
    };
  }, [visible, playlistId]);

  useEffect(() => {
    if (!isLoading && visible && !isClosingRef.current) {
      contentFadeRef.current?.stop();
      const cancel = scheduleNextFrame(() => {
        if (isClosingRef.current) return;
        const easing = getEaseOutCubic(Easing);
        const anim = Animated.parallel([
          Animated.timing(contentOpacity, {
            toValue: 1,
            duration: theme.transitions.screenInMs,
            easing,
            useNativeDriver: true,
          }),
          Animated.timing(contentTranslateY, {
            toValue: 0,
            duration: theme.transitions.sheetInMs,
            easing,
            useNativeDriver: true,
          }),
        ]);
        contentFadeRef.current = anim;
        anim.start();
      });
      return cancel;
    }
  }, [isLoading, playlist?.id, visible, contentOpacity, contentTranslateY]);

  const handleClose = () => {
    if (isClosingRef.current) return;
    isClosingRef.current = true;
    contentFadeRef.current?.stop();
    const anim = Animated.timing(contentOpacity, {
      toValue: 0,
      duration: theme.transitions.screenOutMs,
      easing: getEaseOutCubic(Easing),
      useNativeDriver: true,
    });
    contentFadeRef.current = anim;
    anim.start(({ finished }) => {
      if (finished) {
        onClose();
      } else {
        isClosingRef.current = false;
      }
    });
  };

  useBackHandler(
    Boolean(
      visible &&
      !showOptionsSheet &&
      !showEditModal &&
      !pendingCropAsset &&
      !isConfirmingDelete &&
      !menuItem
    ),
    () => {
      if (isReordering) {
        setIsReordering(false);
        return true;
      }
      if (searchQuery.trim().length > 0) {
        setSearchQuery('');
        return true;
      }
      handleClose();
      return true;
    },
    BACK_PRIORITY.SUBSCREEN
  );

  const handleMoveTrack = useCallback(
    async (fromIndex: number, toIndex: number) => {
      const current = playlistRef.current;
      if (
        !current ||
        fromIndex < 0 ||
        toIndex < 0 ||
        fromIndex >= current.tracks.length ||
        toIndex >= current.tracks.length
      ) {
        return;
      }
      const newTracks = [...current.tracks];
      const [moved] = newTracks.splice(fromIndex, 1);
      newTracks.splice(toIndex, 0, moved);
      setPlaylist({ ...current, tracks: newTracks });

      const orderedTrackIds = newTracks.map((t) => t.trackId);
      try {
        await reorderPlaylistTracks(current.id, orderedTrackIds);
        onPlaylistUpdated?.();
      } catch (err) {
        console.error('[PlaylistDetailModal] Falha ao reordenar faixas:', err);
        await loadDetails();
      }
    },
    [onPlaylistUpdated]
  );

  const handlePressTrack = useCallback(
    (item: PlaylistTrackItem, index: number) => {
      if (item.isCorrupted) {
        onShowToast?.(
          `Arquivo corrompido: ${item.corruptionReason || 'não é possível reproduzir esta faixa'}`,
          'error'
        );
        return;
      }
      const current = playlistRef.current;
      if (current) {
        const list = offlineOnly
          ? current.tracks.filter(
              (t) => !t.isCorrupted && isTrackDownloaded(t)
            )
          : current.tracks.filter((t) => !t.isCorrupted);
        const targetId = item.trackId || item.id;
        const resolvedIdx = list.findIndex((t) => (t.trackId || t.id) === targetId);
        onPlayTrack(item, resolvedIdx >= 0 ? resolvedIdx : index, list);
      }
    },
    [onPlayTrack, offlineOnly, isTrackDownloaded, onShowToast]
  );

  const handleOpenTrackMenu = useCallback(
    (track: PlaylistTrackItem, index: number) => {
      setMenuItem({ track, index });
    },
    []
  );

  const handleDownloadAll = () => {
    if (!playlist || playlist.tracks.length === 0) return;
    const missingTracks = playlist.tracks.filter(
      (t) => !isTrackDownloaded(t) && !t.isLocalDevice
    );
    if (missingTracks.length === 0) {
      onShowToast?.('Todas as músicas da playlist já estão salvas em Baixadas', 'success');
      return;
    }
    const summaries: TrackSummary[] = missingTracks.map((t) => ({
      id: t.trackId,
      title: t.title,
      artist: t.artist,
      duration: t.duration,
      formattedDuration: formatSeconds(t.duration),
      thumbnailUrl: t.thumbnailUrl,
    }));
    const result = enqueuePlaylistDownload(summaries);
    if (result.enqueuedCount === 0) {
      onShowToast?.('As músicas desta playlist já estão na fila de downloads', 'success');
    } else if (result.enqueuedCount === 1 && !result.hadActiveBefore) {
      onShowToast?.(`Baixando "${summaries[0].title}"...`, 'success');
    } else {
      onShowToast?.(
        `${result.enqueuedCount} ${result.enqueuedCount === 1 ? 'música adicionada' : 'músicas adicionadas'
        } à fila de downloads`,
        'success'
      );
    }
  };

  const handleSharePlaylistFile = async () => {
    if (!playlist) return;
    try {
      const result = await exportPlaylistToFile(playlist.id);
      if (!result.shared) {
        onShowToast?.(
          'Compartilhamento cancelado ou indisponível neste dispositivo.',
          'error'
        );
      }
    } catch (err) {
      onShowToast?.(
        err instanceof Error
          ? err.message
          : 'Não foi possível compartilhar a playlist.',
        'error'
      );
      throw err;
    }
  };

  const handleSavePlaylistToDevice = async () => {
    if (!playlist) return;
    try {
      const result = await savePlaylistToDevice(playlist.id);
      if (result.shared) {
        onShowToast?.(`Playlist salva em ${result.fileName}`, 'success');
      }
    } catch (err) {
      onShowToast?.(
        err instanceof Error
          ? err.message
          : 'Não foi possível salvar a playlist no dispositivo.',
        'error'
      );
      throw err;
    }
  };

  const handlePickCustomCover = async () => {
    if (!playlist || playlist.isSystem) return;
    try {
      const pickedAsset = await pickPlaylistCoverFromGallery();
      if (!pickedAsset) return;
      setPendingCropAsset(pickedAsset);
    } catch (err) {
      const message =
        err instanceof Error
          ? err.message
          : 'Não foi possível abrir a galeria para escolher uma capa.';
      Alert.alert('Capa da playlist', message);
    }
  };

  const handleConfirmCroppedCover = async (croppedUri: string) => {
    if (!playlist || playlist.isSystem) {
      setPendingCropAsset(null);
      return;
    }
    try {
      const savedUri = await savePlaylistCover(playlist.id, croppedUri);
      await updatePlaylist(
        playlist.id,
        playlist.name,
        playlist.description ?? undefined,
        savedUri
      );
      setPendingCropAsset(null);
      await loadDetails(true);
      onPlaylistUpdated?.();
    } catch (err) {
      setPendingCropAsset(null);
      const message =
        err instanceof Error
          ? err.message
          : 'Não foi possível atualizar a capa da playlist.';
      Alert.alert('Capa da playlist', message);
    }
  };

  const handleResetCustomCover = async () => {
    if (!playlist || playlist.isSystem) return;
    const prevCustomCover = playlist.hasCustomCover ? playlist.thumbnailUrl : null;
    try {
      await updatePlaylist(
        playlist.id,
        playlist.name,
        playlist.description ?? undefined,
        null
      );
      await deletePlaylistCover(prevCustomCover);
      await loadDetails(true);
      onPlaylistUpdated?.();
    } catch (err) {
      console.error('[PlaylistDetailModal] Falha ao restaurar capa automática:', err);
    }
  };

  const handleSaveDetails = async (payload: EditPlaylistSavePayload) => {
    if (!playlist) return;
    const prevCustomCover = playlist.hasCustomCover ? playlist.thumbnailUrl : null;
    let nextThumbnailUrl: string | null | undefined = undefined;

    if (payload.customCoverSourceUri) {
      nextThumbnailUrl = await savePlaylistCover(
        playlist.id,
        payload.customCoverSourceUri
      );
    } else if (payload.resetCustomCover) {
      nextThumbnailUrl = null;
    }

    await updatePlaylist(
      playlist.id,
      payload.name,
      payload.description,
      nextThumbnailUrl
    );
    if (payload.resetCustomCover && prevCustomCover) {
      await deletePlaylistCover(prevCustomCover);
    }
    await loadDetails(true);
    onPlaylistUpdated?.();
  };

  const handleDelete = () => {
    if (!playlist || playlist.isSystem) return;

    setIsConfirmingDelete(true);
  };

  const handleConfirmDelete = async () => {
    setIsConfirmingDelete(false);
    if (!playlist || playlist.isSystem) return;
    try {
      const prevCover = playlist.hasCustomCover ? playlist.thumbnailUrl : null;
      await deletePlaylist(playlist.id);
      await deletePlaylistCover(prevCover);
      onPlaylistDeleted?.(playlist.id);
      onClose();
    } catch (err) {
      console.error('[PlaylistDetailModal] Falha ao excluir playlist:', err);
    }
  };

  const handleRemoveTrack = async (trackId: string) => {
    if (!playlist) return;
    try {
      await removeTrackFromPlaylist(playlist.id, trackId);
      await loadDetails();
      onPlaylistUpdated?.();
    } catch (err) {
      console.error('[PlaylistDetailModal] Falha ao remover faixa da playlist:', err);
    }
  };

  const toTrackSummary = (track: PlaylistTrackItem): TrackSummary => ({
    id: track.trackId || track.id,
    title: track.title,
    artist: track.artist,
    duration: track.duration,
    formattedDuration: formatSeconds(track.duration),
    thumbnailUrl: track.thumbnailUrl,
  });

  const playlistTrackIds = useMemo(
    () => new Set(playlist?.tracks.map((t) => t.trackId) || []),
    [playlist?.tracks]
  );
  const activeDownloadsForPlaylist = downloadQueue.filter((item) =>
    playlistTrackIds.has(item.track.id)
  );
  const pendingOrDownloading = activeDownloadsForPlaylist.filter(
    (item) => item.status === 'pending' || item.status === 'downloading'
  );
  const completedDownloadsForPlaylist = activeDownloadsForPlaylist.filter(
    (item) => item.status === 'completed'
  );
  const pendingOrDownloadingIds = useMemo(
    () => new Set(pendingOrDownloading.map((item) => item.track.id)),
    [pendingOrDownloading]
  );
  const hasUnqueuedMissingTracks = useMemo(
    () =>
      (playlist?.tracks || []).some(
        (t) =>
          !t.isLocalDevice &&
          !isTrackDownloaded(t) &&
          !pendingOrDownloadingIds.has(t.trackId || t.id)
      ),
    [playlist?.tracks, isTrackDownloaded, pendingOrDownloadingIds]
  );

  const isDownloadingAll = pendingOrDownloading.length > 0;
  const isDownloadAllDisabled = isDownloadingAll && !hasUnqueuedMissingTracks;
  const downloadStatusText = isDownloadingAll
    ? `${completedDownloadsForPlaylist.length}/${activeDownloadsForPlaylist.length}`
    : 'Baixar';
  const glowTranslateY = scrollY.interpolate({
    inputRange: [0, GLOW_BACKDROP_HEIGHT],
    outputRange: [0, -GLOW_BACKDROP_HEIGHT],
    extrapolate: 'clamp',
  });
  const topBarScrimOpacity = scrollY.interpolate({
    inputRange: [0, 120],
    outputRange: [0, 0.92],
    extrapolate: 'clamp',
  });

  const scopedTracks = useMemo(() => {
    const all = playlist?.tracks || [];
    if (!offlineOnly) return all;
    return all.filter((t) => isTrackDownloaded(t) && !t.isCorrupted);
  }, [playlist?.tracks, offlineOnly, isTrackDownloaded]);

  const displayedTracks = useMemo(
    () =>
      scopedTracks.filter((t) => {
        if (!searchQuery.trim()) return true;
        const q = searchQuery.toLowerCase();
        return t.title.toLowerCase().includes(q) || t.artist.toLowerCase().includes(q);
      }),
    [scopedTracks, searchQuery]
  );

  const totalTracksCount = scopedTracks.length;
  const scopedTotalDuration = useMemo(
    () => scopedTracks.reduce((acc, t) => acc + (t.duration || 0), 0),
    [scopedTracks]
  );

  const activeDownloadingItem = useMemo(
    () => downloadQueue.find((item) => item.status === 'downloading') ?? null,
    [downloadQueue]
  );

  const queuedTrackIds = useMemo(
    () =>
      new Set(
        downloadQueue
          .filter((item) => item.status === 'pending')
          .map((item) => item.track.id)
      ),
    [downloadQueue]
  );

  const renderTrackItem = useCallback(
    ({ item, index }: { item: PlaylistTrackItem; index: number }) => {
      const isRowDownloading = activeDownloadingItem?.track.id === item.trackId;
      const isRowQueued = queuedTrackIds.has(item.trackId);
      return (
        <PlaylistTrackRow
          item={item}
          index={index}
          totalTracks={totalTracksCount}
          isActive={currentActiveTrackId === item.trackId}
          isPlaying={Boolean(isPlaying)}
          isDownloaded={isTrackDownloaded(item)}
          isDownloading={isRowDownloading}
          isQueued={isRowQueued}
          downloadProgress={
            isRowDownloading ? Math.round((activeDownloadingItem?.progress || 0) * 100) : 0
          }
          isReordering={isReordering}
          onPressTrack={handlePressTrack}
          onMoveTrack={handleMoveTrack}
          onOpenMenu={handleOpenTrackMenu}
        />
      );
    },
    [
      totalTracksCount,
      currentActiveTrackId,
      isPlaying,
      isTrackDownloaded,
      activeDownloadingItem,
      queuedTrackIds,
      isReordering,
      handlePressTrack,
      handleMoveTrack,
      handleOpenTrackMenu,
    ]
  );

  if (!visible) return null;

  return (
    <Animated.View
      style={[
        styles.safeContainer,
        {
          opacity: contentOpacity,
          transform: [{ translateY: contentTranslateY }],
        },
      ]}
      testID="playlist-detail-transition"
    >
      <StatusBar
        barStyle="light-content"
        backgroundColor="transparent"
        translucent={true}
      />

      {/* Glow atmosférico contínuo do topo da tela (StatusBar + TopBar + Capa) */}
      {!isLoading && playlist && (
        <Animated.View
          pointerEvents="none"
          style={[
            styles.glowBackdrop,
            { transform: [{ translateY: glowTranslateY }] },
          ]}
        >
          {!playlist.isSystem && playlist.thumbnailUrl ? (
            <AmbientGlowBackground
              artworkUri={playlist.thumbnailUrl}
              crossfadeDurationMs={theme.transitions.glowEntryMs}
            />
          ) : (
            <AtmosphericGradient height={GLOW_BACKDROP_HEIGHT} />
          )}
        </Animated.View>
      )}

      {/* Top Navigation Bar transparente sobre o glow */}
      <View style={styles.topBar}>
        <Animated.View
          pointerEvents="none"
          style={[styles.topBarScrim, { opacity: topBarScrimOpacity }]}
        />
        <TouchableOpacity
          style={styles.backButton}
          onPress={handleClose}
          hitSlop={{ top: 12, bottom: 12, left: 12, right: 12 }}
          accessibilityRole="button"
          accessibilityLabel="Voltar"
        >
          <ArrowLeft color="#FFFFFF" size={24} />
        </TouchableOpacity>

        <Text style={styles.topBarTitle} numberOfLines={1}>
          {playlist?.name || 'Playlist'}
        </Text>

        {playlist ? (
          <TouchableOpacity
            style={styles.menuButton}
            onPress={() => setShowOptionsSheet(true)}
            hitSlop={{ top: 12, bottom: 12, left: 12, right: 12 }}
            accessibilityRole="button"
            accessibilityLabel="Mais opções da playlist"
          >
            <MoreVertical color="#FFFFFF" size={22} />
          </TouchableOpacity>
        ) : (
          <View style={{ width: 24 }} />
        )}
      </View>

      {isLoading ? null : playlist ? (
        <View style={styles.listFadeWrap}>
          <AnimatedFlatList
            style={styles.list}
            data={displayedTracks}
            keyExtractor={(item) => item.trackId}
            showsVerticalScrollIndicator={false}
            initialNumToRender={12}
            maxToRenderPerBatch={10}
            windowSize={7}
            removeClippedSubviews={Platform.OS === 'android'}
            scrollEventThrottle={16}
            onScroll={Animated.event(
              [{ nativeEvent: { contentOffset: { y: scrollY } } }],
              { useNativeDriver: true }
            )}
            contentContainerStyle={styles.listContent}
            ListHeaderComponent={
              <View style={styles.headerContainer}>
                <View style={styles.headerForeground}>
                  {/* Capa da Playlist 1:1 (customizada, colagem 2x2 com 4+ faixas, ou 1ª faixa) */}
                  {playlist.isSystem ? (
                    <View style={styles.coverWrapper}>
                      <FavoritesRubyBadge
                        iconSize={68}
                        style={styles.favoritesCover}
                      />
                    </View>
                  ) : (
                    <PlaylistCover
                      thumbnailUrl={playlist.thumbnailUrl}
                      hasCustomCover={playlist.hasCustomCover}
                      coverThumbnails={playlist.coverThumbnails}
                      size={COVER_SIZE}
                      borderRadius={12}
                      iconSize={64}
                      placeholderColor="#AAAAAA"
                      style={styles.coverWrapper}
                    />
                  )}

                  {/* Exibição de Informações */}
                  <View style={styles.infoSection}>
                    <Text style={styles.playlistName}>{playlist.name}</Text>
                    {playlist.description ? (
                      <Text style={styles.playlistDesc}>{playlist.description}</Text>
                    ) : null}
                    <Text style={styles.playlistMeta}>
                      {offlineOnly
                        ? `Modo offline • ${scopedTracks.length} de ${playlist.trackCount} ${
                            playlist.trackCount === 1 ? 'música' : 'músicas'
                          } • ${formatTotalDuration(scopedTotalDuration)}`
                        : `${playlist.trackCount} ${
                            playlist.trackCount === 1 ? 'música' : 'músicas'
                          } • ${formatTotalDuration(playlist.totalDuration)}`}
                    </Text>
                  </View>

                  {/* Nova Barra de Ações em 1 Única Linha Centralizada */}
                  <View style={styles.actionsBar}>
                    {!offlineOnly && playlist.tracks.length > 0 && (
                      <TouchableOpacity
                        style={[
                          styles.circleActionItem,
                          isDownloadAllDisabled && styles.circleActionDisabled,
                        ]}
                        onPress={handleDownloadAll}
                        disabled={isDownloadAllDisabled}
                        activeOpacity={0.8}
                        accessibilityRole="button"
                        accessibilityLabel="Baixar todas as músicas da playlist"
                      >
                        <View style={styles.circleActionButton}>
                          <Download color="#FFFFFF" size={18} />
                        </View>
                        <Text style={styles.circleActionLabel} numberOfLines={1}>
                          {downloadStatusText}
                        </Text>
                      </TouchableOpacity>
                    )}

                    <TouchableOpacity
                      style={[
                        styles.playAllButton,
                        scopedTracks.length === 0 && styles.playAllButtonDisabled,
                      ]}
                      onPress={() => onPlayAll(scopedTracks)}
                      disabled={scopedTracks.length === 0}
                      activeOpacity={0.85}
                      accessibilityRole="button"
                      accessibilityLabel="Tocar todas as músicas da playlist"
                    >
                      <Play color="#000000" fill="#000000" size={18} />
                      <Text style={styles.playAllText}>Tocar</Text>
                    </TouchableOpacity>

                    {!offlineOnly && playlist.tracks.length > 1 && (
                      <TouchableOpacity
                        style={styles.circleActionItem}
                        onPress={() => setIsReordering((prev) => !prev)}
                        activeOpacity={0.8}
                        accessibilityRole="button"
                        accessibilityLabel="Modo reordenar faixas"
                      >
                        <View
                          style={[
                            styles.circleActionButton,
                            isReordering && styles.circleActionButtonActive,
                          ]}
                        >
                          <ArrowUpDown
                            color={isReordering ? '#000000' : '#FFFFFF'}
                            size={18}
                          />
                        </View>
                        <Text
                          style={[
                            styles.circleActionLabel,
                            isReordering && styles.circleActionLabelActive,
                          ]}
                          numberOfLines={1}
                        >
                          {isReordering ? 'Concluir' : 'Ordenar'}
                        </Text>
                      </TouchableOpacity>
                    )}
                  </View>

                  {/* Barra de Busca Interna da Playlist */}
                  {playlist.tracks.length > 0 && (
                    <SearchPillInput
                      value={searchQuery}
                      onChangeText={setSearchQuery}
                      placeholder="Buscar nesta playlist..."
                      accessibilityLabel="Buscar nesta playlist"
                      clearAccessibilityLabel="Limpar busca interna"
                    />
                  )}
                </View>
              </View>
            }
            ListEmptyComponent={
              loadError && playlist.tracks.length === 0 ? (
                <View style={styles.emptyContainer}>
                  <ListMusic color="#717171" size={48} />
                  <Text style={styles.emptyTitle}>Não foi possível carregar as faixas</Text>
                  <TouchableOpacity
                    style={styles.retryButton}
                    onPress={() => loadDetails(false)}
                    activeOpacity={0.8}
                    accessibilityRole="button"
                    accessibilityLabel="Tentar novamente"
                  >
                    <Text style={styles.retryButtonText}>Tentar novamente</Text>
                  </TouchableOpacity>
                </View>
              ) : (
                <View style={styles.emptyContainer}>
                  <ListMusic color="#717171" size={48} />
                  <Text style={styles.emptyTitle}>
                    {searchQuery
                      ? 'Nenhuma faixa encontrada'
                      : offlineOnly
                        ? 'Nenhuma música baixada nesta playlist'
                        : 'Sua playlist está vazia'}
                  </Text>
                  <Text style={styles.emptySubtitle}>
                    {searchQuery
                      ? `Não foram encontrados resultados para "${searchQuery}".`
                      : offlineOnly
                        ? 'Baixe músicas desta playlist para ouvi-las no modo offline.'
                        : 'Pesquise por músicas online ou navegue nas baixadas e adicione faixas aqui.'}
                  </Text>
                </View>
              )
            }
            renderItem={renderTrackItem}
          />
        </View>
      ) : (
        <View style={styles.emptyContainer}>
          <Text style={styles.emptyTitle}>
            {loadError ? 'Não foi possível carregar as faixas' : 'Playlist não encontrada'}
          </Text>
          {loadError && (
            <TouchableOpacity
              style={styles.retryButton}
              onPress={() => loadDetails(false)}
              activeOpacity={0.8}
              accessibilityRole="button"
              accessibilityLabel="Tentar novamente"
            >
              <Text style={styles.retryButtonText}>Tentar novamente</Text>
            </TouchableOpacity>
          )}
        </View>
      )}

      {/* Menu Bottom Sheet Contextual da Faixa (montado sob demanda) */}
      {playlist && menuItem && (
        <TrackContextSheet
          title={menuItem.track.title}
          artist={menuItem.track.artist}
          durationText={formatSeconds(menuItem.track.duration)}
          isOfflineList={offlineOnly}
          isDownloaded={isTrackDownloaded(menuItem.track)}
          isDownloading={activeDownloadingItem?.track.id === menuItem.track.trackId}
          isQueued={queuedTrackIds.has(menuItem.track.trackId)}
          downloadProgress={
            activeDownloadingItem?.track.id === menuItem.track.trackId
              ? Math.round((activeDownloadingItem?.progress || 0) * 100)
              : 0
          }
          isLocalDevice={Boolean(menuItem.track.isLocalDevice)}
          isCorrupted={Boolean(menuItem.track.isCorrupted)}
          onClose={() => setMenuItem(null)}
          onPress={() => handlePressTrack(menuItem.track, menuItem.index)}
          onPlayNext={
            !menuItem.track.isCorrupted && onPlayNext
              ? () => onPlayNext(toTrackSummary(menuItem.track))
              : undefined
          }
          onAddToQueue={
            !menuItem.track.isCorrupted && onAddToQueue
              ? () => onAddToQueue(toTrackSummary(menuItem.track))
              : undefined
          }
          onAddToPlaylist={
            !menuItem.track.isCorrupted && onAddToPlaylist
              ? () => onAddToPlaylist(toTrackSummary(menuItem.track))
              : undefined
          }
          onDownload={
            !offlineOnly &&
            !menuItem.track.isLocalDevice &&
            !menuItem.track.isCorrupted &&
            onDownloadTrack
              ? () => onDownloadTrack(toTrackSummary(menuItem.track))
              : undefined
          }
          onRemoveFromPlaylist={() =>
            handleRemoveTrack(menuItem.track.trackId)
          }
        />
      )}

      {/* Bottom Sheet de opções da playlist */}
      <PlaylistOptionsSheet
        visible={showOptionsSheet}
        playlist={playlist}
        isReordering={isReordering}
        isDownloadingAll={isDownloadingAll}
        hasUnqueuedMissingTracks={hasUnqueuedMissingTracks}
        offlineOnly={offlineOnly}
        onClose={() => setShowOptionsSheet(false)}
        onPickCustomCover={handlePickCustomCover}
        onResetCustomCover={handleResetCustomCover}
        onEditDetails={() => setShowEditModal(true)}
        onToggleReorder={() => setIsReordering((prev) => !prev)}
        onDownloadAll={handleDownloadAll}
        onSharePlaylistFile={handleSharePlaylistFile}
        onSavePlaylistToDevice={handleSavePlaylistToDevice}
        onDeletePlaylist={handleDelete}
      />

      <ConfirmModal
        visible={isConfirmingDelete}
        title="Excluir playlist"
        message={`Tem certeza que deseja excluir "${playlist?.name ?? ''}"? As músicas não serão apagadas do seu dispositivo.`}
        confirmLabel="Excluir"
        destructive
        onConfirm={handleConfirmDelete}
        onCancel={() => setIsConfirmingDelete(false)}
        testID="playlist-delete-confirm"
      />

      {/* Modal dedicado para editar nome, descrição e capa */}
      <EditPlaylistModal
        visible={showEditModal}
        playlist={playlist}
        onClose={() => setShowEditModal(false)}
        onSave={handleSaveDetails}
      />

      {/* Studio 1:1 integrado do Sonary para recortar capa da galeria */}
      <CoverCropModal
        visible={Boolean(pendingCropAsset)}
        asset={pendingCropAsset}
        onCancel={() => setPendingCropAsset(null)}
        onConfirm={handleConfirmCroppedCover}
      />
    </Animated.View>
  );
};

const styles = StyleSheet.create({
  safeContainer: {
    flex: 1,
    backgroundColor: '#030303',
  },
  glowBackdrop: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    height: GLOW_BACKDROP_HEIGHT,
    overflow: 'hidden',
    zIndex: 0,
  },
  topBar: {
    position: 'relative',
    zIndex: 2,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingTop: Platform.OS === 'android' ? ANDROID_STATUS_BAR_HEIGHT + 8 : 10,
    paddingBottom: 10,
    backgroundColor: 'transparent',
  },
  topBarScrim: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: '#030303',
  },
  backButton: {
    padding: 6,
  },
  topBarTitle: {
    color: '#FFFFFF',
    fontSize: 16,
    fontWeight: '700',
    flex: 1,
    textAlign: 'center',
    marginHorizontal: 12,
  },
  menuButton: {
    padding: 6,
  },
  listFadeWrap: {
    flex: 1,
    zIndex: 1,
    backgroundColor: 'transparent',
  },
  list: {
    flex: 1,
    zIndex: 1,
    backgroundColor: 'transparent',
  },
  listContent: {
    paddingBottom: 156,
    backgroundColor: 'transparent',
  },
  headerContainer: {
    backgroundColor: 'transparent',
    paddingHorizontal: 20,
    paddingTop: 10,
    paddingBottom: 14,
  },
  headerForeground: {
    width: '100%',
    alignItems: 'center',
    zIndex: 1,
  },
  coverWrapper: {
    width: COVER_SIZE,
    height: COVER_SIZE,
    aspectRatio: 1,
    flexShrink: 0,
    borderRadius: 12,
    overflow: 'hidden',
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 8 },
    shadowOpacity: 0.45,
    shadowRadius: 16,
    elevation: 8,
    marginBottom: 16,
  },
  favoritesCover: {
    width: '100%',
    height: '100%',
    alignItems: 'center',
    justifyContent: 'center',
  },
  infoSection: {
    alignItems: 'center',
    width: '100%',
    marginBottom: 16,
  },
  playlistName: {
    color: '#FFFFFF',
    fontSize: 22,
    fontWeight: '800',
    textAlign: 'center',
    letterSpacing: -0.4,
  },
  playlistDesc: {
    color: '#AAAAAA',
    fontSize: 13,
    textAlign: 'center',
    marginTop: 4,
    paddingHorizontal: 16,
  },
  playlistMeta: {
    color: '#AAAAAA',
    fontSize: 12,
    marginTop: 6,
    fontWeight: '500',
  },
  actionsBar: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'center',
    gap: 20,
    marginBottom: 16,
  },
  circleActionItem: {
    alignItems: 'center',
    minWidth: 52,
  },
  circleActionDisabled: {
    opacity: 0.45,
  },
  circleActionButton: {
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: 'rgba(255, 255, 255, 0.08)',
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.14)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  circleActionButtonActive: {
    backgroundColor: '#FFFFFF',
    borderColor: '#FFFFFF',
  },
  circleActionLabel: {
    color: '#AAAAAA',
    fontSize: 11,
    fontWeight: '500',
    marginTop: 6,
    textAlign: 'center',
  },
  circleActionLabelActive: {
    color: '#FFFFFF',
    fontWeight: '600',
  },
  playAllButton: {
    height: 46,
    minWidth: 144,
    paddingHorizontal: 24,
    borderRadius: 23,
    backgroundColor: '#FFFFFF',
    marginTop: 0,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    shadowColor: '#000000',
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.35,
    shadowRadius: 10,
    elevation: 5,
  },
  playAllButtonDisabled: {
    backgroundColor: '#FFFFFF',
    opacity: 0.4,
  },
  playAllText: {
    color: '#000000',
    fontSize: 15,
    fontWeight: '700',
    letterSpacing: 0.2,
  },
  reorderControls: {
    flexDirection: 'row',
    alignItems: 'center',
    marginRight: 8,
    gap: 4,
  },
  reorderBtn: {
    padding: 4,
    borderRadius: 4,
    backgroundColor: 'rgba(255, 255, 255, 0.08)',
  },
  reorderBtnDisabled: {
    opacity: 0.3,
  },
  emptyContainer: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 48,
    paddingHorizontal: 32,
  },
  emptyTitle: {
    color: '#FFFFFF',
    fontSize: 17,
    fontWeight: '600',
    marginTop: 12,
  },
  emptySubtitle: {
    color: '#AAAAAA',
    fontSize: 13,
    textAlign: 'center',
    marginTop: 6,
    lineHeight: 18,
  },
  retryButton: {
    marginTop: 16,
    paddingHorizontal: 20,
    paddingVertical: 10,
    borderRadius: 20,
    backgroundColor: '#FFFFFF',
  },
  retryButtonText: {
    color: '#000000',
    fontSize: 14,
    fontWeight: '600',
  },
  trackCard: {
    flexDirection: 'row',
    alignItems: 'center',
    marginHorizontal: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 12,
  },
  trackCardActive: {
    backgroundColor: '#141414',
  },
  trackThumbnailContainer: {
    width: 44,
    height: 44,
    borderRadius: 4,
    overflow: 'hidden',
    backgroundColor: '#1E1E1E',
    marginRight: 12,
    position: 'relative',
  },
  trackThumbnail: {
    width: 44,
    height: 44,
    borderRadius: 4,
    backgroundColor: '#1E1E1E',
  },
  corruptedThumbFallback: {
    width: 44,
    height: 44,
    borderRadius: 4,
    backgroundColor: 'rgba(255, 78, 69, 0.16)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  trackThumbPlaceholder: {
    width: 44,
    height: 44,
    borderRadius: 4,
    backgroundColor: '#1E1E1E',
    alignItems: 'center',
    justifyContent: 'center',
  },
  trackThumbnailLetterboxCrop: {
    transform: [{ scale: 1.35 }],
  },
  trackThumbnailPendingReveal: {
    opacity: 0,
  },
  trackInfo: {
    flex: 1,
    minWidth: 0,
    justifyContent: 'center',
  },
  trackTitle: {
    color: '#FFFFFF',
    fontSize: 14,
    fontWeight: '600',
  },
  trackTitleActive: {
    color: theme.colors.brandPrimary,
    fontWeight: '700',
  },
  trackTitleCorrupted: {
    color: '#FFB4B0',
  },
  trackMetaRow: {
    marginTop: 3,
  },
  statusBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    flexShrink: 0,
  },
  trackArtist: {
    color: '#AAAAAA',
    fontSize: 11,
  },
  trackArtistCorrupted: {
    color: '#FF4E45',
  },
  trackDuration: {
    color: '#AAAAAA',
    fontSize: 12,
    fontVariant: ['tabular-nums'],
    flexShrink: 0,
    marginLeft: 8,
  },
  downloadingIndicator: {
    marginLeft: 8,
    marginRight: -4,
    alignItems: 'center',
    justifyContent: 'center',
  },
  queuedIndicator: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    marginLeft: 8,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 10,
    backgroundColor: 'rgba(255, 255, 255, 0.08)',
  },
  queuedIndicatorText: {
    color: '#AAAAAA',
    fontSize: 11,
    fontWeight: '600',
  },
  removeTrackButton: {
    padding: 8,
    marginLeft: 4,
    marginRight: -8,
  },
});
