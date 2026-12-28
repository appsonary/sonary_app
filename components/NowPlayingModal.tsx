import React, { createContext, memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Animated,
  BackHandler,
  Dimensions,
  Easing,
  Image,
  Modal,
  PanResponder,
  Platform,
  SafeAreaView,
  ScrollView as RNScrollView,
  StatusBar,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import {
  Gesture,
  GestureDetector,
  GestureHandlerRootView,
  NativeViewGestureHandler,
  PanGestureHandler,
  ScrollView as GHScrollView,
  State as GestureState,
} from 'react-native-gesture-handler';
import Reanimated, {
  cancelAnimation,
  runOnJS,
  runOnUI,
  scrollTo as reanimatedScrollTo,
  useAnimatedRef,
  useAnimatedScrollHandler,
  useAnimatedStyle,
  useDerivedValue,
  useFrameCallback,
  useSharedValue,
  withSpring as reanimatedWithSpring,
  type FrameInfo,
  type SharedValue,
} from 'react-native-reanimated';
import { Track, useProgress } from 'react-native-track-player';
import { Image as ExpoImage } from 'expo-image';
import { LinearGradient } from 'expo-linear-gradient';
import {
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Clock,
  Heart,
  Info,
  ListMusic,
  Maximize2,
  Minimize2,
  MoreVertical,
  Pause,
  Play,
  Plus,
  SkipBack,
  SkipForward,
  Download,
  CheckCircle2,
  ListPlus,
  Repeat,
  Repeat1,
  Shuffle,
  Music2,
  Radio,
  Sparkles,
  User,
  X,
} from 'lucide-react-native';
import { RepeatMode, seekTo } from '../services/player';
import { setGenjutsuPlayerTransitionActive } from '../services/headCache';
import { isLocalDeviceTrackId } from '../services/database';
import { isGenericArtistName, splitArtistCollaborators } from '../services/trackMetadata';
import {
  ArtistProfile,
  extractTrackMetadata,
  getArtistProfile,
  getRelatedTracks,
  getTrackArtistCandidates,
  getTrackLyrics,
  hasLetterboxArtwork,
  isArtworkAspectRatioKnown,
  recordArtworkDimensions,
  LyricLine,
  normalizeArtistLabel,
  TrackArtistCredit,
  TrackLyricsPayload,
  TrackSummary,
} from '../services/api';
import {
  getCachedArtistAvatars,
  normalizeArtistKey,
  resolveFavoriteArtistAvatars,
} from '../services/searchDiscovery';
import { LyricsViewer } from './LyricsViewer';
import { ArtistProfileModal } from './ArtistProfileModal';
import { TrackRowSkeleton } from './TrackRowSkeleton';
import { PlayingEqualizer } from './PlayingEqualizer';
import { AmbientGlowBackground, useArtworkMiniPlayerColor } from './AmbientGlowBackground';
import { MarqueeText, TrackMetaRow } from './MarqueeText';
import { getDominantTrackColor, useGatedProgress } from './PersistentMiniPlayer';
import { ToastBanner, ToastVariant } from './ToastBanner';
import {
  scheduleNextFrame,
  useModalEnterAnimation,
  whenSheetMeasured,
} from './sheetMotion';
import {
  animateSheetIn,
  animateSheetOut,
  getSheetDragOffset,
  getSheetGesture,
  getSheetTravel,
  PLAYER_CLOSE_STIFFNESS,
  PLAYER_GESTURE_STIFFNESS,
  PLAYER_OPEN_STIFFNESS,
  settle,
  settleSheetBack,
  SheetGesture,
} from './springMotion';
import {
  getEaseOutCubic,
  PLAYER_OPEN_MS,
  theme,
} from '../theme';
import { useBackModalLock } from '../services/backNavigation';
import {
  OFFLINE_UNAVAILABLE_OPACITY,
  useIsOffline,
  useIsOnlinePlaybackUnavailable,
  useOnlineContentStatus,
} from '../services/networkStatus';
import { usePlayerButtonStyle } from '../services/playerButtonStyle';

const { width: SCREEN_WIDTH, height: SCREEN_HEIGHT } = Dimensions.get('window');
const ARTWORK_SIZE = Math.min(SCREEN_WIDTH - 64, 340);
const ARTWORK_BOX_SIZE = Math.min(Math.round(SCREEN_WIDTH * 0.76), 300);
/** Trecho final em que o corpo do player some e revela a folga entre a barra recolhida e o menu. */
const MORPH_SURFACE_FADE_DISTANCE = 12;
const QUEUE_ROW_HEIGHT = 60;
const QUEUE_VIRTUALIZATION_THRESHOLD = 32;
const QUEUE_WINDOW_CHUNK_ROWS = 5;
const QUEUE_POOL_WINDOW_SIZE = 28;
const QUEUE_POOL_SLOT_COUNT = QUEUE_POOL_WINDOW_SIZE + 1;
const QUEUE_POOL_OVERSCAN_ABOVE = 9;
const QUEUE_UNPIN_DELAY_MS = 380;
// Molas criticamente amortecidas (sem quique), estilo ItemTouchHelper nativo do Android
const QUEUE_NEIGHBOR_SPRING = { damping: 28, stiffness: 280, mass: 0.85, overshootClamping: true };
const QUEUE_LIFT_SPRING = { damping: 24, stiffness: 360, mass: 0.7, overshootClamping: true };
const QUEUE_SETTLE_SPRING = { damping: 28, stiffness: 320, mass: 0.75, overshootClamping: true };
const QUEUE_SWAP_HYSTERESIS = 0.55;
const AnimatedGHScrollView = Reanimated.createAnimatedComponent(GHScrollView);
const STICKY_HEADER_BAR_HEIGHT = 64;
const STICKY_THUMB_SIZE = 48;
const SMOOTH_CURVE_SAMPLES = [0, 0.12, 0.25, 0.38, 0.5, 0.62, 0.75, 0.88, 1];

/** Foto do artista no seletor; usa o ícone genérico enquanto carrega, sem foto ou se a imagem falhar. */
function ArtistPickerAvatar({ avatarUrl }: { avatarUrl?: string }) {
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  return (
    <View style={styles.artistPickerAvatar}>
      {avatarUrl && avatarUrl !== failedUrl ? (
        <Image
          source={{ uri: avatarUrl }}
          style={styles.artistPickerAvatarImg}
          resizeMode="cover"
          onError={() => setFailedUrl(avatarUrl)}
        />
      ) : (
        <User color="#FFFFFF" size={20} />
      )}
    </View>
  );
}

function hexToRgba(hex: string, alpha: number): string {
  const clean = typeof hex === 'string' ? hex.replace('#', '').trim() : '';
  if (clean.length === 6) {
    const r = parseInt(clean.slice(0, 2), 16);
    const g = parseInt(clean.slice(2, 4), 16);
    const b = parseInt(clean.slice(4, 6), 16);
    if (!Number.isNaN(r) && !Number.isNaN(g) && !Number.isNaN(b)) {
      return `rgba(${r}, ${g}, ${b}, ${alpha})`;
    }
  }
  return `rgba(8, 8, 8, ${alpha})`;
}

function darkenHexColor(hex: string, factor: number, floor: number = 6): string {
  const clean = typeof hex === 'string' ? hex.replace('#', '').trim() : '';
  if (clean.length === 6) {
    const r = parseInt(clean.slice(0, 2), 16);
    const g = parseInt(clean.slice(2, 4), 16);
    const b = parseInt(clean.slice(4, 6), 16);
    if (!Number.isNaN(r) && !Number.isNaN(g) && !Number.isNaN(b)) {
      const toHex = (v: number) =>
        Math.max(floor, Math.min(255, Math.round(v * factor)))
          .toString(16)
          .padStart(2, '0');
      return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
    }
  }
  return floor <= 4 ? '#050505' : '#0A0A0A';
}

/**
 * Gera tabela de interpolação C²-contínua (quintic smootherstep: 6u^5 - 15u^4 + 10u^3)
 * para execução 100% nativa (useNativeDriver: true) sem quinas lineares de aceleração.
 */
function buildSmoothInterpolateConfig(
  distance: number,
  fromVal: number,
  toVal: number,
  startFraction: number = 0,
  endFraction: number = 1
) {
  const startX = distance * startFraction;
  const spanX = Math.max(1, distance * (endFraction - startFraction));
  const inputRange: number[] = [];
  const outputRange: number[] = [];
  if (startFraction > 0) {
    inputRange.push(0);
    outputRange.push(fromVal);
  }
  for (const u of SMOOTH_CURVE_SAMPLES) {
    const eased = u * u * u * (u * (u * 6 - 15) + 10);
    inputRange.push(startX + spanX * u);
    outputRange.push(fromVal + (toVal - fromVal) * eased);
  }
  if (endFraction < 1) {
    inputRange.push(distance);
    outputRange.push(toVal);
  }
  return { inputRange, outputRange, extrapolate: 'clamp' as const };
}

export interface NowPlayingModalProps {
  visible: boolean;
  onClose: () => void;
  track: Track | null | undefined;
  trackArtists?: TrackArtistCredit[];
  isPlaying: boolean;
  isBuffering: boolean;
  onTogglePlay: () => void;
  onSkipNext: () => void;
  onSkipPrevious: (forcePreviousTrack?: boolean) => void;
  onSeekRelative?: (seconds: number) => void;
  fallbackPosition?: number;
  onSeek?: (positionSeconds: number) => Promise<void> | void;
  isFavorite?: boolean;
  onToggleFavorite?: () => void;
  isDownloaded?: boolean;
  isDownloading?: boolean;
  isQueued?: boolean;
  downloadProgress?: number;
  onDownload?: () => void;
  onAddToPlaylist?: () => void;
  onOpenQueue?: () => void;
  onPlayNext?: () => void;
  onAddToQueue?: () => void;
  previousTrack?: Track | null;
  queue?: Track[];
  downloadedTrackIds?: Set<string>;
  onSelectQueueTrack?: (track: Track, index: number) => void;
  repeatMode?: RepeatMode;
  onToggleRepeat?: () => void;
  isShuffleActive?: boolean;
  onToggleShuffle?: () => void;
  onRemoveQueueTrack?: (index: number) => void;
  onMoveQueueTrack?: (fromIndex: number, toIndex: number) => void | Promise<void>;
  syncedLyrics?: LyricLine[] | null;
  relatedTracks?: TrackSummary[];
  isLoadingRelated?: boolean;
  onPlayRelatedTrack?: (track: TrackSummary) => void;
  onAddRelatedToQueue?: (track: TrackSummary) => void;
  onStartTrackRadio?: () => void;
  onStartArtistRadio?: (artistName: string, channelId?: string) => void;
  onOpenArtistProfile?: (params: {
    artistName: string;
    channelId?: string;
    initialProfile?: ArtistProfile | null;
  }) => void;
  isLoadingRadio?: boolean;
  toastMessage?: string | null;
  toastVariant?: ToastVariant;
  onDismissToast?: () => void;
  morphTranslateY?: Animated.Value;
  collapseDistance?: number;
  navBarHeight?: number;
  /** Altura da barra de navegação Android (dp) para manter botões de folhas internas protegidos no modo edge-to-edge do player expandido. */
  bottomInset?: number;
  collapsedToastLiftY?: Animated.Value;
  morphAnimRef?: React.MutableRefObject<Animated.CompositeAnimation | null>;
  morphEpoch?: number;
  onModalWindowShow?: () => void;
  isMiniDragging?: boolean;
  isModalActive?: boolean;
  persistentMode?: boolean;
}

/**
 * Formata segundos em mm:ss
 */
function formatTime(seconds?: number): string {
  if (!seconds || isNaN(seconds) || seconds <= 0) return '00:00';
  const mins = Math.floor(seconds / 60);
  const secs = Math.floor(seconds % 60);
  return `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
}

interface PlayerProgressSectionProps {
  trackDuration?: number;
  fallbackPosition?: number;
  onSeek?: (positionSeconds: number) => Promise<void> | void;
  scrubberPanRef: React.RefObject<any>;
  onScrubbingChange: (scrubbing: boolean) => void;
  active?: boolean;
  pausedRef?: React.MutableRefObject<boolean>;
  seedRef?: React.MutableRefObject<{ position: number; duration: number }>;
  deferFirstPollMs?: number;
}

const PlayerProgressSection: React.FC<PlayerProgressSectionProps> = memo(
  ({
    trackDuration,
    fallbackPosition,
    onSeek,
    scrubberPanRef,
    onScrubbingChange,
    active = true,
    pausedRef,
    seedRef,
    deferFirstPollMs = 0,
  }) => {
    const progress = useGatedProgress(
      250,
      active,
      pausedRef,
      undefined,
      deferFirstPollMs,
      seedRef
    );
    const [isScrubbing, setIsScrubbing] = useState(false);
    const [scrubPosition, setScrubPosition] = useState<number | null>(null);
    const progressBarRef = useRef<View>(null);
    const barLayoutRef = useRef<{ width: number; pageX: number }>({
      width: SCREEN_WIDTH - 40,
      pageX: 20,
    });
    const [barWidth, setBarWidth] = useState<number>(SCREEN_WIDTH - 40);

    const effectiveDuration =
      progress.duration > 0
        ? progress.duration
        : trackDuration && trackDuration > 0
          ? trackDuration
          : 0;

    const currentPosition =
      isScrubbing && scrubPosition !== null
        ? scrubPosition
        : progress.duration > 0 || progress.position > 0
          ? progress.position
          : fallbackPosition ?? 0;

    const progressRatio =
      effectiveDuration > 0
        ? Math.min(1, Math.max(0, currentPosition / effectiveDuration))
        : 0;

    const calculateSecondsFromPageX = (pageX: number): number => {
      const { width, pageX: barX } = barLayoutRef.current;
      if (width <= 0) return 0;
      const relativeX = Math.min(Math.max(0, pageX - barX), width);
      return (relativeX / width) * effectiveDuration;
    };

    const calculateScrubPosition = (evt: any): number => {
      const { absoluteX, x, pageX } = evt?.nativeEvent ?? {};
      const windowX = typeof absoluteX === 'number' ? absoluteX : pageX;
      if (typeof windowX === 'number') {
        return calculateSecondsFromPageX(windowX);
      }
      const { width } = barLayoutRef.current;
      if (width > 0 && typeof x === 'number') {
        return (Math.min(Math.max(0, x), width) / width) * effectiveDuration;
      }
      return 0;
    };

    const handleMeasureBar = (syncWidth = true) => {
      progressBarRef.current?.measure((_x, _y, width, _height, pageX) => {
        if (width > 0) {
          barLayoutRef.current = { width, pageX };
          if (syncWidth) {
            setBarWidth((prev) => (Math.abs(prev - width) > 1 ? width : prev));
          }
        }
      });
    };

    return (
      <View
        style={styles.scrubberContainer}
        accessibilityRole="adjustable"
        accessibilityLabel="Barra de progresso da faixa"
      >
        <PanGestureHandler
          ref={scrubberPanRef}
          testID="player-scrubber-pan"
          minDist={0}
          activeOffsetX={[-1, 1]}
          activeOffsetY={[-1, 1]}
          shouldCancelWhenOutside={false}
          onGestureEvent={(evt: any) => {
            setScrubPosition(calculateScrubPosition(evt));
          }}
          onHandlerStateChange={async (evt: any) => {
            const { state, oldState } = evt?.nativeEvent ?? {};
            const pos = calculateScrubPosition(evt);
            if (state === GestureState.BEGAN) {
              handleMeasureBar();
              onScrubbingChange(true);
              setIsScrubbing(true);
              setScrubPosition(pos);
            } else if (state === GestureState.ACTIVE) {
              onScrubbingChange(true);
              setScrubPosition(pos);
            } else if (state === GestureState.END) {
              onScrubbingChange(false);
              setIsScrubbing(false);
              setScrubPosition(null);
              if (oldState === GestureState.BEGAN || oldState === GestureState.ACTIVE) {
                if (onSeek) {
                  await onSeek(pos);
                } else {
                  await seekTo(pos);
                }
              }
            } else if (
              state === GestureState.CANCELLED ||
              state === GestureState.FAILED
            ) {
              onScrubbingChange(false);
              setIsScrubbing(false);
              setScrubPosition(null);
            }
          }}
        >
          <View
            ref={progressBarRef}
            style={styles.touchableBarArea}
            onLayout={(e) => {
              const w = e?.nativeEvent?.layout?.width;
              if (typeof w === 'number' && w > 0) {
                barLayoutRef.current.width = w;
                setBarWidth((prev) => (Math.abs(prev - w) > 1 ? w : prev));
              }
              handleMeasureBar(false);
            }}
          >
            <View style={styles.trackBackground}>
              <View
                style={[
                  styles.trackFill,
                  {
                    width: '100%',
                    transform: [
                      { translateX: ((progressRatio - 1) * barWidth) / 2 },
                      { scaleX: progressRatio },
                    ],
                  },
                ]}
              />
            </View>
            <View
              style={[
                styles.scrubberThumb,
                {
                  left: 0,
                  transform: [
                    { translateX: progressRatio * barWidth },
                    { scale: isScrubbing ? 1.4 : 1 },
                  ],
                },
              ]}
            />
          </View>
        </PanGestureHandler>

        <View style={styles.timeRow}>
          <Text style={styles.timeText}>{formatTime(currentPosition)}</Text>
          <Text style={styles.timeText}>
            {effectiveDuration > 0 ? formatTime(effectiveDuration) : '00:00'}
          </Text>
        </View>
      </View>
    );
  }
);

const CompactMiniBarProgress: React.FC<{
  trackDuration?: number;
  fallbackPosition?: number;
  active?: boolean;
  pausedRef?: React.MutableRefObject<boolean>;
  onProgressSample?: (position: number, duration: number) => void;
}> = memo(({ trackDuration, fallbackPosition, active = true, pausedRef, onProgressSample }) => {
  const progress = useGatedProgress(500, active, pausedRef, onProgressSample);
  const [trackWidth, setTrackWidth] = useState<number>(SCREEN_WIDTH);
  const effectiveDuration =
    progress.duration > 0
      ? progress.duration
      : trackDuration && trackDuration > 0
        ? trackDuration
        : 0;
  const currentPosition =
    progress.duration > 0 || progress.position > 0
      ? progress.position
      : fallbackPosition ?? 0;
  const ratio =
    effectiveDuration > 0
      ? Math.min(1, Math.max(0, currentPosition / effectiveDuration))
      : 0;

  return (
    <View
      style={styles.compactMiniProgressTrack}
      onLayout={(e) => {
        const w = e?.nativeEvent?.layout?.width;
        if (typeof w === 'number' && w > 0 && Math.abs(w - trackWidth) > 1) {
          setTrackWidth(w);
        }
      }}
    >
      <View
        style={[
          styles.compactMiniProgressFill,
          {
            width: '100%',
            transform: [
              { translateX: ((ratio - 1) * trackWidth) / 2 },
              { scaleX: ratio },
            ],
          },
        ]}
      />
    </View>
  );
});

interface PlayerLyricsSectionProps {
  track: { id?: string; title?: string; artist?: string; duration?: number };
  fallbackPosition?: number;
  lyricsPayload: TrackLyricsPayload | null;
  syncedLyricsProp?: LyricLine[] | null;
  isLoading: boolean;
  isExpanded: boolean;
  onToggleExpand: () => void;
  onHeaderPress?: () => void;
  onRetry: () => void;
  ambientColor: string;
  artworkUri?: string | null;
  onCardLayout?: (y: number) => void;
  variant?: 'card' | 'fullscreen';
  isPlaying?: boolean;
  isBuffering?: boolean;
  onTogglePlay?: () => void;
  onClose?: () => void;
  scrubberSlot?: React.ReactNode;
  bottomInset?: number;
  active?: boolean;
  pausedRef?: React.MutableRefObject<boolean>;
  seedRef?: React.MutableRefObject<{ position: number; duration: number }>;
  deferFirstPollMs?: number;
}

const PlayerLyricsSection: React.FC<PlayerLyricsSectionProps> = memo(
  ({
    track,
    fallbackPosition,
    lyricsPayload,
    syncedLyricsProp,
    isLoading,
    isExpanded,
    onToggleExpand,
    onHeaderPress,
    onRetry,
    ambientColor,
    artworkUri,
    onCardLayout,
    variant = 'card',
    isPlaying,
    isBuffering,
    onTogglePlay,
    onClose,
    scrubberSlot,
    bottomInset = 0,
    active = true,
    pausedRef,
    seedRef,
    deferFirstPollMs = 0,
  }) => {
    const progress = useGatedProgress(
      variant === 'fullscreen' ? 250 : 350,
      active,
      pausedRef,
      undefined,
      deferFirstPollMs,
      seedRef
    );
    const effectiveDuration =
      progress.duration > 0
        ? progress.duration
        : track.duration && track.duration > 0
          ? track.duration
          : 0;
    const currentPosition =
      progress.duration > 0 || progress.position > 0
        ? progress.position
        : fallbackPosition ?? 0;

    return (
      <LyricsViewer
        track={{
          id: track.id,
          title: track.title,
          artist: track.artist,
          duration: effectiveDuration,
        }}
        lyricsPayload={lyricsPayload}
        syncedLyricsProp={syncedLyricsProp}
        isLoading={isLoading}
        currentPosition={currentPosition}
        isExpanded={isExpanded}
        onToggleExpand={onToggleExpand}
        onHeaderPress={onHeaderPress}
        onRetry={onRetry}
        ambientColor={ambientColor}
        artworkUri={artworkUri}
        onCardLayout={onCardLayout}
        variant={variant}
        isPlaying={isPlaying}
        isBuffering={isBuffering}
        onTogglePlay={onTogglePlay}
        onClose={onClose}
        scrubberSlot={scrubberSlot}
        bottomInset={bottomInset}
      />
    );
  }
);

interface QueueTrackRowProps {
  rowKey: string;
  rowEpoch: number;
  qTrack: Track | null;
  qIdx: number;
  isDownloaded: boolean;
  isOnlinePlaybackUnavailable: boolean;
  isEditingQueue: boolean;
  canReorder: boolean;
  isFirst: boolean;
  isLast: boolean;
  basePositionsEpochSV: SharedValue<number>;
  basePositionsSV: SharedValue<Record<string, number>>;
  positionsSV: SharedValue<Record<string, number>>;
  activeDragKeySV: SharedValue<string>;
  activeDragIdxSV: SharedValue<number>;
  dragTargetIdxSV: SharedValue<number>;
  dragOffsetYSV: SharedValue<number>;
  dragTranslationYSV: SharedValue<number>;
  settleKeySV: SharedValue<string>;
  settleOffsetYSV: SharedValue<number>;
  liftProgressSV: SharedValue<number>;
  lastDropCommittedSV: SharedValue<boolean>;
  listLengthSV: SharedValue<number>;
  scrollDeltaSV: SharedValue<number>;
  scrollViewportHeightSV: SharedValue<number>;
  scrollStartSV: SharedValue<number>;
  currentScrollYSV: SharedValue<number>;
  overlayReadyKeySV: SharedValue<string>;
  overlaySettleYSV: SharedValue<number>;
  onStartDrag: (idx: number, key: string) => void;
  onEndDrag: (commit: boolean, translationY: number, fromIdx?: number, toIdx?: number) => void;
  onSelectTrack: (track: Track, index: number) => void;
  onMoveTrack?: (fromIndex: number, toIndex: number) => void;
  onRemoveTrack?: (index: number) => void;
}

function computeDragTargetIndex(
  fromIdx: number,
  currentTargetIdx: number,
  offsetY: number,
  listLen: number
): number {
  'worklet';
  if (listLen <= 1) return 0;
  const rawIdx = fromIdx + offsetY / QUEUE_ROW_HEIGHT;
  let target = currentTargetIdx >= 0 ? currentTargetIdx : fromIdx;
  while (target < listLen - 1 && rawIdx >= target + QUEUE_SWAP_HYSTERESIS) {
    target += 1;
  }
  while (target > 0 && rawIdx <= target - QUEUE_SWAP_HYSTERESIS) {
    target -= 1;
  }
  return Math.max(0, Math.min(listLen - 1, target));
}

function computeReorderedPositions(
  base: Record<string, number>,
  draggedKey: string,
  fromIdx: number,
  toIdx: number
): Record<string, number> {
  'worklet';
  const next: Record<string, number> = {};
  const keys = Object.keys(base);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    const pos = base[k];
    if (k === draggedKey) {
      next[k] = toIdx;
    } else if (fromIdx < toIdx && pos > fromIdx && pos <= toIdx) {
      next[k] = pos - 1;
    } else if (fromIdx > toIdx && pos >= toIdx && pos < fromIdx) {
      next[k] = pos + 1;
    } else {
      next[k] = pos;
    }
  }
  return next;
}

function computeEdgeAutoScrollVelocity(
  fromIdx: number,
  startScrollY: number,
  currentScrollY: number,
  translationY: number,
  viewportH: number,
  maxScrollY: number
): number {
  'worklet';
  if (fromIdx < 0 || maxScrollY <= 0 || viewportH <= 0) return 0;
  const edgeZone = Math.min(QUEUE_ROW_HEIGHT * 1.1, viewportH * 0.28);
  const rowTop = fromIdx * QUEUE_ROW_HEIGHT - startScrollY + translationY;
  const rowBottom = rowTop + QUEUE_ROW_HEIGHT;

  if (
    rowTop < edgeZone &&
    currentScrollY > 0 &&
    (translationY < -4 || currentScrollY > startScrollY)
  ) {
    const intensity = Math.min(1, Math.max(0, (edgeZone - rowTop) / edgeZone));
    return -(130 + 500 * intensity * intensity);
  }
  if (
    rowBottom > viewportH - edgeZone &&
    currentScrollY < maxScrollY &&
    (translationY > 4 || currentScrollY < startScrollY)
  ) {
    const intensity = Math.min(
      1,
      Math.max(0, (rowBottom - (viewportH - edgeZone)) / edgeZone)
    );
    return 130 + 500 * intensity * intensity;
  }
  return 0;
}

const isQueueSwipe = (touch: { x: number; y: number; moved: boolean } | null, evt?: any) => {
  const { pageX, pageY } = evt?.nativeEvent ?? {};
  return Boolean(
    touch &&
    pageX !== undefined &&
    pageY !== undefined &&
    (Math.abs(pageX - touch.x) > 8 || Math.abs(pageY - touch.y) > 8)
  );
};

function computeClampedOverlayY(
  fromIdx: number,
  scrollStartY: number,
  translationY: number,
  listLen: number,
  viewportH: number
): number {
  'worklet';
  const maxListY = Math.max(0, (listLen - 1) * QUEUE_ROW_HEIGHT);
  const maxOverlayY =
    viewportH > 0 ? Math.min(maxListY, Math.max(0, viewportH - QUEUE_ROW_HEIGHT)) : maxListY;
  const rawY = fromIdx * QUEUE_ROW_HEIGHT - scrollStartY + translationY;
  return Math.max(0, Math.min(maxOverlayY, rawY));
}

// Chave estável por ocorrência: a mesma música pode aparecer mais de uma vez na fila
function buildQueueRowKeys(list: Track[]): string[] {
  const seen = new Map<string, number>();
  return list.map((t, idx) => {
    if (!t.id) return `track-${idx}`;
    const id = String(t.id);
    const occurrence = seen.get(id) ?? 0;
    seen.set(id, occurrence + 1);
    return `${id}-${occurrence}`;
  });
}

const QueueDragHandleIcon = memo(() => (
  <View style={styles.queueDragHandleBars} pointerEvents="none">
    <View style={styles.queueDragHandleBar} />
    <View style={styles.queueDragHandleBar} />
    <View style={styles.queueDragHandleBar} />
  </View>
));

interface QueueDragOverlayData {
  key: string;
  track: Track;
  isUnavailableOffline: boolean;
}

interface QueueDragOverlayProps {
  setterRef: React.MutableRefObject<((data: QueueDragOverlayData | null) => void) | null>;
  activeDragKeySV: SharedValue<string>;
  activeDragIdxSV: SharedValue<number>;
  settleKeySV: SharedValue<string>;
  overlayReadyKeySV: SharedValue<string>;
  overlaySettleYSV: SharedValue<number>;
  dragTranslationYSV: SharedValue<number>;
  liftProgressSV: SharedValue<number>;
  listLengthSV: SharedValue<number>;
  scrollViewportHeightSV: SharedValue<number>;
  scrollStartSV: SharedValue<number>;
}

// CRÍTICO (Reanimated 3): quando um Reanimated.View re-renderiza com props novas, ele relê os valores
// animados daquele instante e o React os envia à view nativa com atraso, por cima do que a UI thread já
// aplicou (linha invisível ou presa no slot antigo). Por isso as Views animadas da fila ficam em "cascas"
// que nunca re-renderizam, e tudo que muda (faixa, índice, modo de edição) vive em um filho separado.
const QueueDragOverlay: React.FC<QueueDragOverlayProps> = memo(
  ({
    setterRef,
    activeDragKeySV,
    activeDragIdxSV,
    settleKeySV,
    overlayReadyKeySV,
    overlaySettleYSV,
    dragTranslationYSV,
    liftProgressSV,
    listLengthSV,
    scrollViewportHeightSV,
    scrollStartSV,
  }) => {
    // CRÍTICO: não lê scrollDeltaSV nem currentScrollYSV para manter o card 100% cravado sob o dedo durante auto-scroll
    const overlayAnimatedStyle = useAnimatedStyle(() => {
      const activeKey = activeDragKeySV.value;
      const settleKey = settleKeySV.value;
      const readyKey = overlayReadyKeySV.value;
      const isDraggingOverlay = Boolean(activeKey && readyKey === activeKey);
      const isSettlingOverlay = Boolean(!activeKey && settleKey && readyKey === settleKey);

      if (!isDraggingOverlay && !isSettlingOverlay) {
        return {
          opacity: 0,
          transform: [{ translateY: -9999 }, { scale: 1 }],
        };
      }

      if (isDraggingOverlay) {
        const clampedOverlayY = computeClampedOverlayY(
          activeDragIdxSV.value,
          scrollStartSV.value,
          dragTranslationYSV.value,
          listLengthSV.value,
          scrollViewportHeightSV.value
        );
        return {
          opacity: 1,
          transform: [
            { translateY: clampedOverlayY },
            { scale: 1 + 0.02 * liftProgressSV.value },
          ],
        };
      }

      return {
        opacity: 1,
        transform: [
          { translateY: overlaySettleYSV.value },
          { scale: 1 + 0.02 * liftProgressSV.value },
        ],
      };
    });

    return (
      <Reanimated.View
        pointerEvents="none"
        testID="queue-drag-overlay"
        style={[styles.queueOverlayCard, overlayAnimatedStyle]}
      >
        <QueueDragOverlayContent
          setterRef={setterRef}
          activeDragKeySV={activeDragKeySV}
          overlayReadyKeySV={overlayReadyKeySV}
        />
      </Reanimated.View>
    );
  }
);

const QueueDragOverlayContent: React.FC<
  Pick<QueueDragOverlayProps, 'setterRef' | 'activeDragKeySV' | 'overlayReadyKeySV'>
> = ({ setterRef, activeDragKeySV, overlayReadyKeySV }) => {
  const [overlayData, setOverlayData] = useState<QueueDragOverlayData | null>(null);

  useLayoutEffect(() => {
    setterRef.current = setOverlayData;
    return () => {
      if (setterRef.current === setOverlayData) {
        setterRef.current = null;
      }
    };
  }, [setterRef]);

  const artworkSource = useMemo(
    () =>
      overlayData?.track.artwork
        ? typeof overlayData.track.artwork === 'string'
          ? { uri: overlayData.track.artwork }
          : overlayData.track.artwork
        : undefined,
    [overlayData?.track.artwork]
  );

  useLayoutEffect(() => {
    const key = overlayData?.key ?? '';
    // Compara e grava no mesmo passo da UI thread: o dedo pode soltar entre uma coisa e outra
    runOnUI(() => {
      'worklet';
      overlayReadyKeySV.value = key && activeDragKeySV.value === key ? key : '';
    })();
  }, [activeDragKeySV, overlayData, overlayReadyKeySV]);

  if (!overlayData) return null;
  const isUnavailableOffline = overlayData.isUnavailableOffline;

  return (
    <>
      <View style={styles.queueTrackSelectArea}>
        {artworkSource ? (
          <ExpoImage
            source={artworkSource}
            recyclingKey={String(overlayData.track.id || '')}
            transition={0}
            cachePolicy="memory-disk"
            contentFit="cover"
            style={[
              styles.queueThumbImg,
              isUnavailableOffline && { opacity: OFFLINE_UNAVAILABLE_OPACITY },
            ]}
          />
        ) : (
          <View
            style={[
              styles.queueThumbFallback,
              isUnavailableOffline && { opacity: OFFLINE_UNAVAILABLE_OPACITY },
            ]}
          >
            <Music2 color="#FFFFFF" size={18} />
          </View>
        )}
        <View
          style={[
            styles.queueItemMeta,
            isUnavailableOffline && { opacity: OFFLINE_UNAVAILABLE_OPACITY },
          ]}
        >
          <Text style={styles.queueItemTitle} numberOfLines={1}>
            {overlayData.track.title}
          </Text>
          <Text style={styles.queueItemArtist} numberOfLines={1}>
            {overlayData.track.artist}
          </Text>
        </View>
      </View>
      <View style={styles.queueDragHandle}>
        <QueueDragHandleIcon />
      </View>
    </>
  );
};

type QueueRowContentProps = Pick<
  QueueTrackRowProps,
  | 'qTrack'
  | 'qIdx'
  | 'isDownloaded'
  | 'isOnlinePlaybackUnavailable'
  | 'isEditingQueue'
  | 'isFirst'
  | 'isLast'
  | 'onSelectTrack'
  | 'onMoveTrack'
  | 'onRemoveTrack'
> & { dragGesture: ReturnType<typeof Gesture.Pan> };

const QueueRowContentContext = createContext<QueueRowContentProps | null>(null);

const QueueRowContent: React.FC = () => {
  const {
    qTrack,
    qIdx,
    isDownloaded,
    isOnlinePlaybackUnavailable,
    isEditingQueue,
    isFirst,
    isLast,
    dragGesture,
    onSelectTrack,
    onMoveTrack,
    onRemoveTrack,
  } = useContext(QueueRowContentContext)!;
  const touchRef = useRef<{ x: number; y: number; moved: boolean } | null>(null);
  const artworkSource = useMemo(
    () =>
      qTrack?.artwork
        ? typeof qTrack.artwork === 'string'
          ? { uri: qTrack.artwork }
          : qTrack.artwork
        : undefined,
    [qTrack?.artwork]
  );

  if (!qTrack) return null;

  const isLocalQueueTrack =
    isLocalDeviceTrackId(String(qTrack.id || '')) ||
    (typeof qTrack.url === 'string' &&
      qTrack.url.length > 0 &&
      !/^https?:\/\//i.test(qTrack.url));
  const isQueueItemUnavailableOffline =
    isOnlinePlaybackUnavailable && !isLocalQueueTrack && !isDownloaded;

  return (
    <>
      <View
        style={styles.queueTrackSelectWrap}
        onTouchStart={(evt: any) => {
          const { pageX, pageY } = evt?.nativeEvent ?? {};
          touchRef.current =
            pageX !== undefined && pageY !== undefined
              ? { x: pageX, y: pageY, moved: false }
              : null;
        }}
        onTouchMove={(evt: any) => {
          if (isQueueSwipe(touchRef.current, evt)) {
            touchRef.current!.moved = true;
          }
        }}
        onTouchCancel={() => {
          touchRef.current = null;
        }}
      >
      <TouchableOpacity
        style={styles.queueTrackSelectArea}
        onPressIn={(evt) => {
          if (touchRef.current) return;
          const { pageX, pageY } = evt?.nativeEvent ?? {};
          if (pageX !== undefined && pageY !== undefined) {
            touchRef.current = { x: pageX, y: pageY, moved: false };
          }
        }}
        onPress={(evt) => {
          const touch = touchRef.current;
          touchRef.current = null;
          if (touch?.moved || isQueueSwipe(touch, evt)) {
            return;
          }
          onSelectTrack(qTrack, qIdx);
        }}
        activeOpacity={isQueueItemUnavailableOffline ? 0.5 : 0.75}
        accessibilityRole="button"
        accessibilityLabel={
          isQueueItemUnavailableOffline
            ? `${qTrack.title} na fila (indisponível offline)`
            : `Tocar ${qTrack.title} na fila`
        }
        accessibilityState={isQueueItemUnavailableOffline ? { disabled: true } : undefined}
      >
        {artworkSource ? (
          <ExpoImage
            source={artworkSource}
            recyclingKey={String(qTrack.id || '')}
            transition={0}
            cachePolicy="memory-disk"
            contentFit="cover"
            style={[
              styles.queueThumbImg,
              isQueueItemUnavailableOffline && { opacity: OFFLINE_UNAVAILABLE_OPACITY },
            ]}
          />
        ) : (
          <View
            style={[
              styles.queueThumbFallback,
              isQueueItemUnavailableOffline && { opacity: OFFLINE_UNAVAILABLE_OPACITY },
            ]}
          >
            <Music2 color="#FFFFFF" size={18} />
          </View>
        )}

        <View
          style={[
            styles.queueItemMeta,
            isQueueItemUnavailableOffline && { opacity: OFFLINE_UNAVAILABLE_OPACITY },
          ]}
        >
          <Text style={styles.queueItemTitle} numberOfLines={1}>
            {qTrack.title}
          </Text>
          <Text style={styles.queueItemArtist} numberOfLines={1}>
            {qTrack.artist}
          </Text>
        </View>
      </TouchableOpacity>
      </View>

      {isEditingQueue ? (
        <View style={styles.queueActionsRow}>
          {onMoveTrack && (
            <View style={styles.queueMoveControls}>
              {!isFirst && (
                <TouchableOpacity
                  style={styles.queueSmallBtn}
                  onPress={(e) => {
                    e.stopPropagation?.();
                    onMoveTrack(qIdx, qIdx - 1);
                  }}
                  hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                  accessibilityRole="button"
                  accessibilityLabel={`Mover ${qTrack.title} para cima`}
                >
                  <ChevronUp color="#AAAAAA" size={16} />
                </TouchableOpacity>
              )}
              {!isLast && (
                <TouchableOpacity
                  style={styles.queueSmallBtn}
                  onPress={(e) => {
                    e.stopPropagation?.();
                    onMoveTrack(qIdx, qIdx + 1);
                  }}
                  hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                  accessibilityRole="button"
                  accessibilityLabel={`Mover ${qTrack.title} para baixo`}
                >
                  <ChevronDown color="#AAAAAA" size={16} />
                </TouchableOpacity>
              )}
            </View>
          )}
          {onRemoveTrack && (
            <TouchableOpacity
              style={styles.queueSmallBtn}
              onPress={(e) => {
                e.stopPropagation?.();
                onRemoveTrack(qIdx);
              }}
              hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
              accessibilityRole="button"
              accessibilityLabel={`Remover ${qTrack.title} da fila`}
            >
              <X color="#AAAAAA" size={16} />
            </TouchableOpacity>
          )}
        </View>
      ) : (
        <GestureDetector gesture={dragGesture}>
          <View
            style={styles.queueDragHandle}
            accessibilityRole="adjustable"
            accessibilityLabel={`Arrastar ${qTrack.title} para reordenar na fila`}
          >
            <QueueDragHandleIcon />
          </View>
        </GestureDetector>
      )}
    </>
  );
};

type QueueRowShellProps = Pick<
  QueueTrackRowProps,
  | 'basePositionsEpochSV'
  | 'basePositionsSV'
  | 'activeDragKeySV'
  | 'activeDragIdxSV'
  | 'dragTargetIdxSV'
  | 'dragOffsetYSV'
  | 'settleKeySV'
  | 'settleOffsetYSV'
  | 'liftProgressSV'
  | 'lastDropCommittedSV'
  | 'overlayReadyKeySV'
> & {
  rowKeySV: SharedValue<string>;
  rowIdxSV: SharedValue<number>;
  rowEpochSV: SharedValue<number>;
};

// Só recebe SharedValues (referências estáveis): renderiza uma única vez por montagem, mesmo ao reciclar
const QueueRowShell: React.FC<QueueRowShellProps> = memo(
  ({
    rowKeySV,
    rowIdxSV,
    rowEpochSV,
    basePositionsEpochSV,
    basePositionsSV,
    activeDragKeySV,
    activeDragIdxSV,
    dragTargetIdxSV,
    dragOffsetYSV,
    settleKeySV,
    settleOffsetYSV,
    liftProgressSV,
    lastDropCommittedSV,
    overlayReadyKeySV,
  }) => {
    // Isola leitura de basePositionsSV[key]: não roda durante drag/auto-scroll (O(1) escalar na UI thread)
    const effectiveSlotIdx = useDerivedValue(() => {
      const key = rowKeySV.value;
      if (!key) return -1;
      const epochMatches = basePositionsEpochSV.value === rowEpochSV.value;
      const basePos = epochMatches ? basePositionsSV.value[key] : undefined;
      return basePos !== undefined ? basePos : rowIdxSV.value;
    }, [rowKeySV]);

    // Zero-Reset na UI thread: basePositionsSV é comitado atomicamente no onEnd antes do React
    const slotAnimatedStyle = useAnimatedStyle(() => {
      const key = rowKeySV.value;
      if (!key) {
        return {
          transform: [{ translateY: -9999 }],
          zIndex: 0,
        };
      }
      const epochMatches = basePositionsEpochSV.value === rowEpochSV.value;
      const isElevated =
        epochMatches &&
        (activeDragKeySV.value === key || settleKeySV.value === key);
      return {
        transform: [{ translateY: effectiveSlotIdx.value * QUEUE_ROW_HEIGHT }],
        zIndex: isElevated ? 20 : 0,
      };
    }, [rowKeySV]);

    // Só notifica esta linha quando o deslocamento dela muda (evita reiniciar molas das outras linhas)
    const neighborTargetY = useDerivedValue(() => {
      const key = rowKeySV.value;
      const activeKey = activeDragKeySV.value;
      if (!key || !activeKey || activeKey === key) return 0;
      const fromIdx = activeDragIdxSV.value;
      const toIdx = dragTargetIdxSV.value;
      if (fromIdx < 0 || toIdx < 0 || fromIdx === toIdx) return 0;
      const pos = effectiveSlotIdx.value;
      if (fromIdx < toIdx && pos > fromIdx && pos <= toIdx) {
        return -QUEUE_ROW_HEIGHT;
      }
      if (fromIdx > toIdx && pos >= toIdx && pos < fromIdx) {
        return QUEUE_ROW_HEIGHT;
      }
      return 0;
    }, [rowKeySV]);

    // 100% composite-only (transform + opacity): sem elevation/backgroundColor por frame no Android RenderThread
    const animatedRowStyle = useAnimatedStyle(() => {
      const key = rowKeySV.value;
      if (!key) {
        return {
          opacity: 0,
          transform: [{ translateY: 0 }, { scale: 1 }],
        };
      }
      const activeKey = activeDragKeySV.value;
      // Linha remontada (epoch novo) nunca nasce escondida atrás do overlay de um drop anterior
      const epochMatches = basePositionsEpochSV.value === rowEpochSV.value;
      const isDraggingThis = epochMatches && activeKey === key;
      const isSettlingThis = epochMatches && !activeKey && settleKeySV.value === key;

      if (isDraggingThis || isSettlingThis) {
        if (overlayReadyKeySV.value === key) {
          return {
            opacity: 0,
            transform: [{ translateY: 0 }, { scale: 1 }],
          };
        }
        const lift = liftProgressSV.value;
        const translateY = isDraggingThis ? dragOffsetYSV.value : settleOffsetYSV.value;
        return {
          opacity: 1,
          transform: [{ translateY }, { scale: 1 + 0.02 * lift }],
        };
      }

      if (!activeKey) {
        return {
          opacity: 1,
          transform: [
            {
              translateY: lastDropCommittedSV.value
                ? 0
                : reanimatedWithSpring(0, QUEUE_NEIGHBOR_SPRING),
            },
            { scale: 1 },
          ],
        };
      }

      return {
        opacity: 1,
        transform: [
          { translateY: reanimatedWithSpring(neighborTargetY.value, QUEUE_NEIGHBOR_SPRING) },
          { scale: 1 },
        ],
      };
    }, [rowKeySV]);

    return (
      <Reanimated.View style={[styles.queueTrackSlot, slotAnimatedStyle]}>
        <Reanimated.View style={[styles.queueTrackRow, animatedRowStyle]}>
          <QueueRowContent />
        </Reanimated.View>
      </Reanimated.View>
    );
  }
);

const QueueTrackRow: React.FC<QueueTrackRowProps> = memo(
  ({
    rowKey,
    rowEpoch,
    qTrack,
    qIdx,
    isDownloaded,
    isOnlinePlaybackUnavailable,
    isEditingQueue,
    canReorder,
    isFirst,
    isLast,
    basePositionsEpochSV,
    basePositionsSV,
    positionsSV,
    activeDragKeySV,
    activeDragIdxSV,
    dragTargetIdxSV,
    dragOffsetYSV,
    dragTranslationYSV,
    settleKeySV,
    settleOffsetYSV,
    liftProgressSV,
    lastDropCommittedSV,
    listLengthSV,
    scrollDeltaSV,
    scrollViewportHeightSV,
    scrollStartSV,
    currentScrollYSV,
    overlayReadyKeySV,
    overlaySettleYSV,
    onStartDrag,
    onEndDrag,
    onSelectTrack,
    onMoveTrack,
    onRemoveTrack,
  }) => {
    const rowKeySV = useSharedValue(rowKey);
    const rowIdxSV = useSharedValue(qIdx);
    const rowEpochSV = useSharedValue(rowEpoch);
    useLayoutEffect(() => {
      rowKeySV.value = rowKey;
      rowIdxSV.value = qIdx;
      rowEpochSV.value = rowEpoch;
    }, [qIdx, rowEpoch, rowEpochSV, rowIdxSV, rowKey, rowKeySV]);

    const dragGesture = useMemo(() => {
      const settleDrag = (key: string, fromIdx: number, destIdx: number, didCommit: boolean) => {
        'worklet';
        const hasOverlay = overlayReadyKeySV.value === key;
        const overlayY = computeClampedOverlayY(
          fromIdx,
          scrollStartSV.value,
          dragTranslationYSV.value,
          listLengthSV.value,
          scrollViewportHeightSV.value
        );
        const residualY = dragOffsetYSV.value - (destIdx - fromIdx) * QUEUE_ROW_HEIGHT;

        // CRÍTICO: encerrar o arraste ANTES das molas. Se o card já está no destino (ex.: preso na borda),
        // o Reanimated chama o callback de forma síncrona e ele precisa ver activeDragKeySV já vazio;
        // senão o settle nunca é liberado e o card fica flutuando.
        lastDropCommittedSV.value = didCommit;
        settleKeySV.value = key;
        activeDragKeySV.value = '';
        activeDragIdxSV.value = -1;
        dragTargetIdxSV.value = -1;
        dragOffsetYSV.value = 0;
        dragTranslationYSV.value = 0;
        scrollDeltaSV.value = 0;

        const releaseSettle = (finished?: boolean) => {
          'worklet';
          if (finished && settleKeySV.value === key && !activeDragKeySV.value) {
            settleKeySV.value = '';
            overlayReadyKeySV.value = '';
          }
        };
        if (hasOverlay) {
          liftProgressSV.value = reanimatedWithSpring(0, QUEUE_SETTLE_SPRING);
          overlaySettleYSV.value = overlayY;
          overlaySettleYSV.value = reanimatedWithSpring(
            destIdx * QUEUE_ROW_HEIGHT - currentScrollYSV.value,
            QUEUE_SETTLE_SPRING,
            releaseSettle
          );
        } else {
          settleOffsetYSV.value = residualY;
          settleOffsetYSV.value = reanimatedWithSpring(0, QUEUE_SETTLE_SPRING);
          liftProgressSV.value = reanimatedWithSpring(0, QUEUE_SETTLE_SPRING, releaseSettle);
        }
      };

      return Gesture.Pan()
        .enabled(canReorder)
        .minDistance(0)
        .activeOffsetY([-2, 2])
        .failOffsetX([-35, 35])
        .onBegin(() => {
          'worklet';
          const key = rowKeySV.value;
          if (!key) return;
          cancelAnimation(settleOffsetYSV);
          cancelAnimation(overlaySettleYSV);
          cancelAnimation(liftProgressSV);
          const base = basePositionsSV.value;
          const idx = base[key] !== undefined ? base[key] : rowIdxSV.value;
          scrollStartSV.value = currentScrollYSV.value;
          scrollDeltaSV.value = 0;
          overlayReadyKeySV.value = '';
          settleKeySV.value = '';
          settleOffsetYSV.value = 0;
          lastDropCommittedSV.value = false;
          activeDragKeySV.value = key;
          activeDragIdxSV.value = idx;
          dragTargetIdxSV.value = idx;
          dragOffsetYSV.value = 0;
          dragTranslationYSV.value = 0;
          liftProgressSV.value = reanimatedWithSpring(1, QUEUE_LIFT_SPRING);
          runOnJS(onStartDrag)(idx, key);
        })
        .onUpdate((evt) => {
          'worklet';
          const key = rowKeySV.value;
          const fromIdx = activeDragIdxSV.value;
          const listLen = listLengthSV.value;
          if (!key || activeDragKeySV.value !== key || fromIdx < 0 || listLen <= 1) return;

          dragTranslationYSV.value = evt.translationY;
          const minY = -fromIdx * QUEUE_ROW_HEIGHT;
          const maxY = (listLen - 1 - fromIdx) * QUEUE_ROW_HEIGHT;
          const clampedY = Math.max(
            minY,
            Math.min(maxY, evt.translationY + scrollDeltaSV.value)
          );
          dragOffsetYSV.value = clampedY;
          const nextTarget = computeDragTargetIndex(
            fromIdx,
            dragTargetIdxSV.value,
            clampedY,
            listLen
          );
          if (nextTarget !== dragTargetIdxSV.value) {
            dragTargetIdxSV.value = nextTarget;
          }
        })
        .onEnd((evt) => {
          'worklet';
          const key = rowKeySV.value;
          if (!key || activeDragKeySV.value !== key) return;
          const from = activeDragIdxSV.value, to = dragTargetIdxSV.value;
          const didCommit = to >= 0 && from !== to;
          if (didCommit) {
            positionsSV.value = computeReorderedPositions(basePositionsSV.value, key, from, to);
            basePositionsSV.value = { ...positionsSV.value };
          }
          settleDrag(key, from, didCommit ? to : from, didCommit);
          runOnJS(onEndDrag)(true, evt.translationY, from, to);
        })
        .onFinalize((_evt, success) => {
          'worklet';
          const key = rowKeySV.value;
          // Após o onEnd (ou se outro dedo assumiu o arraste) não há mais nada desta linha para encerrar
          if (success || !key || activeDragKeySV.value !== key) return;
          const fromIdx = activeDragIdxSV.value;
          settleDrag(key, fromIdx, fromIdx, false);
          runOnJS(onEndDrag)(false, 0);
        });
    }, [
      canReorder,
      rowKeySV,
      rowIdxSV,
      basePositionsSV,
      positionsSV,
      activeDragKeySV,
      activeDragIdxSV,
      dragTargetIdxSV,
      dragOffsetYSV,
      dragTranslationYSV,
      settleKeySV,
      settleOffsetYSV,
      liftProgressSV,
      lastDropCommittedSV,
      listLengthSV,
      scrollDeltaSV,
      scrollViewportHeightSV,
      scrollStartSV,
      currentScrollYSV,
      overlayReadyKeySV,
      overlaySettleYSV,
      onStartDrag,
      onEndDrag,
    ]);

    return (
      <QueueRowContentContext.Provider
        value={{
          qTrack,
          qIdx,
          isDownloaded,
          isOnlinePlaybackUnavailable,
          isEditingQueue,
          isFirst,
          isLast,
          dragGesture,
          onSelectTrack,
          onMoveTrack,
          onRemoveTrack,
        }}
      >
        <QueueRowShell
          rowKeySV={rowKeySV}
          rowIdxSV={rowIdxSV}
          rowEpochSV={rowEpochSV}
          basePositionsEpochSV={basePositionsEpochSV}
          basePositionsSV={basePositionsSV}
          activeDragKeySV={activeDragKeySV}
          activeDragIdxSV={activeDragIdxSV}
          dragTargetIdxSV={dragTargetIdxSV}
          dragOffsetYSV={dragOffsetYSV}
          settleKeySV={settleKeySV}
          settleOffsetYSV={settleOffsetYSV}
          liftProgressSV={liftProgressSV}
          lastDropCommittedSV={lastDropCommittedSV}
          overlayReadyKeySV={overlayReadyKeySV}
        />
      </QueueRowContentContext.Provider>
    );
  },
  (prev, next) =>
    prev.rowKey === next.rowKey &&
    prev.qIdx === next.qIdx &&
    prev.isDownloaded === next.isDownloaded &&
    prev.isOnlinePlaybackUnavailable === next.isOnlinePlaybackUnavailable &&
    prev.isEditingQueue === next.isEditingQueue &&
    prev.canReorder === next.canReorder &&
    prev.isFirst === next.isFirst &&
    prev.isLast === next.isLast &&
    prev.qTrack?.id === next.qTrack?.id &&
    prev.qTrack?.title === next.qTrack?.title &&
    prev.qTrack?.artist === next.qTrack?.artist &&
    prev.qTrack?.artwork === next.qTrack?.artwork &&
    prev.onStartDrag === next.onStartDrag &&
    prev.onEndDrag === next.onEndDrag &&
    prev.onSelectTrack === next.onSelectTrack &&
    prev.onMoveTrack === next.onMoveTrack &&
    prev.onRemoveTrack === next.onRemoveTrack
);

interface QueueUpcomingEntry {
  qTrack: Track;
  qIdx: number;
  key: string;
}

function assignPoolSlots(
  wantedEntries: QueueUpcomingEntry[],
  prevSlotByKey: Map<string, number>,
  slotCount: number
): { slots: Array<QueueUpcomingEntry | null>; nextSlotByKey: Map<string, number> } {
  const slots: Array<QueueUpcomingEntry | null> = new Array(slotCount).fill(null);
  const assigned = new Set<string>();
  const nextSlotByKey = new Map<string, number>();

  // Passada 1 (Sticky): mantém o mesmo slot do pool para linhas na interseção e para a linha pinada
  for (let i = 0; i < wantedEntries.length; i++) {
    const entry = wantedEntries[i];
    const prevSlot = prevSlotByKey.get(entry.key);
    if (
      prevSlot !== undefined &&
      prevSlot >= 0 &&
      prevSlot < slotCount &&
      slots[prevSlot] === null
    ) {
      slots[prevSlot] = entry;
      assigned.add(entry.key);
      nextSlotByKey.set(entry.key, prevSlot);
    }
  }

  // Passada 2 (Reciclagem): reutiliza os slots livres para as faixas novas da janela
  let freeCursor = 0;
  for (let i = 0; i < wantedEntries.length; i++) {
    const entry = wantedEntries[i];
    if (assigned.has(entry.key)) continue;
    while (freeCursor < slotCount && slots[freeCursor] !== null) {
      freeCursor += 1;
    }
    if (freeCursor >= slotCount) break;
    slots[freeCursor] = entry;
    assigned.add(entry.key);
    nextSlotByKey.set(entry.key, freeCursor);
    freeCursor += 1;
  }

  return { slots, nextSlotByKey };
}

interface QueueUpcomingVirtualControl {
  setChunk: (chunk: number) => void;
  setPinnedKey: (key: string) => void;
  reset: () => void;
}

interface QueueUpcomingVirtualListProps {
  controlRef: React.MutableRefObject<QueueUpcomingVirtualControl | null>;
  entries: QueueUpcomingEntry[];
  totalCount: number;
  layoutEpoch: number;
  downloadedTrackIds?: Set<string>;
  isOnlinePlaybackUnavailable: boolean;
  isEditingQueue: boolean;
  canReorder: boolean;
  basePositionsEpochSV: SharedValue<number>;
  basePositionsSV: SharedValue<Record<string, number>>;
  positionsSV: SharedValue<Record<string, number>>;
  activeDragKeySV: SharedValue<string>;
  activeDragIdxSV: SharedValue<number>;
  dragTargetIdxSV: SharedValue<number>;
  dragOffsetYSV: SharedValue<number>;
  dragTranslationYSV: SharedValue<number>;
  settleKeySV: SharedValue<string>;
  settleOffsetYSV: SharedValue<number>;
  liftProgressSV: SharedValue<number>;
  lastDropCommittedSV: SharedValue<boolean>;
  listLengthSV: SharedValue<number>;
  scrollDeltaSV: SharedValue<number>;
  scrollViewportHeightSV: SharedValue<number>;
  scrollStartSV: SharedValue<number>;
  currentScrollYSV: SharedValue<number>;
  overlayReadyKeySV: SharedValue<string>;
  overlaySettleYSV: SharedValue<number>;
  onStartDrag: (idx: number, key: string) => void;
  onEndDrag: (commit: boolean, translationY: number, fromIdx?: number, toIdx?: number) => void;
  onSelectTrack: (track: Track, index: number) => void;
  onMoveTrack?: (fromIndex: number, toIndex: number) => void;
  onRemoveTrack?: (index: number) => void;
}

const QueueUpcomingVirtualList: React.FC<QueueUpcomingVirtualListProps> = memo(
  ({
    controlRef,
    entries,
    totalCount,
    layoutEpoch,
    downloadedTrackIds,
    isOnlinePlaybackUnavailable,
    isEditingQueue,
    canReorder,
    basePositionsEpochSV,
    basePositionsSV,
    positionsSV,
    activeDragKeySV,
    activeDragIdxSV,
    dragTargetIdxSV,
    dragOffsetYSV,
    dragTranslationYSV,
    settleKeySV,
    settleOffsetYSV,
    liftProgressSV,
    lastDropCommittedSV,
    listLengthSV,
    scrollDeltaSV,
    scrollViewportHeightSV,
    scrollStartSV,
    currentScrollYSV,
    overlayReadyKeySV,
    overlaySettleYSV,
    onStartDrag,
    onEndDrag,
    onSelectTrack,
    onMoveTrack,
    onRemoveTrack,
  }) => {
    const [windowChunk, setWindowChunk] = useState(0);
    const [pinnedKey, setPinnedKey] = useState<string>('');
    const prevSlotByKeyRef = useRef<Map<string, number>>(new Map());
    const prevLayoutEpochRef = useRef<number>(layoutEpoch);
    const pendingChunkRef = useRef<number | null>(null);
    const chunkRafIdRef = useRef<number | null>(null);

    const cancelPendingChunkFrame = useCallback(() => {
      if (chunkRafIdRef.current !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(chunkRafIdRef.current);
      }
      chunkRafIdRef.current = null;
      pendingChunkRef.current = null;
    }, []);

    useLayoutEffect(() => {
      const control: QueueUpcomingVirtualControl = {
        setChunk: (next) => {
          const clamped = Math.max(0, Math.floor(next));
          if (typeof requestAnimationFrame === 'function') {
            pendingChunkRef.current = clamped;
            if (chunkRafIdRef.current === null) {
              chunkRafIdRef.current = requestAnimationFrame(() => {
                chunkRafIdRef.current = null;
                const latest = pendingChunkRef.current;
                pendingChunkRef.current = null;
                if (latest !== null) {
                  setWindowChunk((prev) => (prev === latest ? prev : latest));
                }
              });
            }
          } else {
            pendingChunkRef.current = null;
            setWindowChunk((prev) => (prev === clamped ? prev : clamped));
          }
        },
        setPinnedKey: (key) => {
          setPinnedKey((prev) => (prev === key ? prev : key));
        },
        reset: () => {
          cancelPendingChunkFrame();
          prevSlotByKeyRef.current = new Map();
          setWindowChunk((prev) => (prev === 0 ? prev : 0));
          setPinnedKey((prev) => (prev === '' ? prev : ''));
        },
      };
      controlRef.current = control;
      return () => {
        cancelPendingChunkFrame();
        if (controlRef.current === control) {
          controlRef.current = null;
        }
      };
    }, [cancelPendingChunkFrame, controlRef]);

    const isVirtualized = totalCount > QUEUE_VIRTUALIZATION_THRESHOLD;

    const poolSlots = useMemo(() => {
      if (!isVirtualized) {
        prevSlotByKeyRef.current = new Map();
        prevLayoutEpochRef.current = layoutEpoch;
        return null;
      }
      const total = totalCount;
      const maxChunk = Math.max(
        0,
        Math.floor(
          ((total - 1) * QUEUE_ROW_HEIGHT) / (QUEUE_ROW_HEIGHT * QUEUE_WINDOW_CHUNK_ROWS)
        )
      );
      const effectiveChunk = Math.min(windowChunk, maxChunk);
      const anchorRow = effectiveChunk * QUEUE_WINDOW_CHUNK_ROWS;
      const windowStart = Math.max(
        0,
        Math.min(anchorRow - QUEUE_POOL_OVERSCAN_ABOVE, Math.max(0, total - QUEUE_POOL_WINDOW_SIZE))
      );
      const windowEnd = Math.min(total - 1, windowStart + QUEUE_POOL_WINDOW_SIZE - 1);

      const wantedEntries: QueueUpcomingEntry[] = [];
      let hasPinned = false;
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i];
        if (entry.qIdx >= windowStart && entry.qIdx <= windowEnd) {
          wantedEntries.push(entry);
          if (pinnedKey !== '' && entry.key === pinnedKey) {
            hasPinned = true;
          }
        }
      }
      if (pinnedKey !== '' && !hasPinned) {
        const pinnedEntry = entries.find((entry) => entry.key === pinnedKey);
        if (pinnedEntry) {
          wantedEntries.push(pinnedEntry);
        }
      }

      const prevSlotByKey =
        prevLayoutEpochRef.current === layoutEpoch
          ? prevSlotByKeyRef.current
          : new Map<string, number>();
      const { slots, nextSlotByKey } = assignPoolSlots(
        wantedEntries,
        prevSlotByKey,
        QUEUE_POOL_SLOT_COUNT
      );
      prevLayoutEpochRef.current = layoutEpoch;
      prevSlotByKeyRef.current = nextSlotByKey;
      return slots;
    }, [entries, isVirtualized, layoutEpoch, pinnedKey, totalCount, windowChunk]);

    return (
      <View
        key={`queue-slots-${layoutEpoch}`}
        style={[
          styles.queueSheetListSlots,
          { height: totalCount * QUEUE_ROW_HEIGHT },
        ]}
      >
        {poolSlots
          ? poolSlots.map((entry, slotIdx) => (
              <QueueTrackRow
                key={`pool-${slotIdx}`}
                rowKey={entry?.key ?? ''}
                rowEpoch={layoutEpoch}
                qTrack={entry?.qTrack ?? null}
                qIdx={entry?.qIdx ?? -1}
                isDownloaded={Boolean(
                  entry && downloadedTrackIds?.has(String(entry.qTrack.id || ''))
                )}
                isOnlinePlaybackUnavailable={isOnlinePlaybackUnavailable}
                isEditingQueue={isEditingQueue}
                canReorder={canReorder}
                isFirst={entry?.qIdx === 0}
                isLast={entry?.qIdx === totalCount - 1}
                basePositionsEpochSV={basePositionsEpochSV}
                basePositionsSV={basePositionsSV}
                positionsSV={positionsSV}
                activeDragKeySV={activeDragKeySV}
                activeDragIdxSV={activeDragIdxSV}
                dragTargetIdxSV={dragTargetIdxSV}
                dragOffsetYSV={dragOffsetYSV}
                dragTranslationYSV={dragTranslationYSV}
                settleKeySV={settleKeySV}
                settleOffsetYSV={settleOffsetYSV}
                liftProgressSV={liftProgressSV}
                lastDropCommittedSV={lastDropCommittedSV}
                listLengthSV={listLengthSV}
                scrollDeltaSV={scrollDeltaSV}
                scrollViewportHeightSV={scrollViewportHeightSV}
                scrollStartSV={scrollStartSV}
                currentScrollYSV={currentScrollYSV}
                overlayReadyKeySV={overlayReadyKeySV}
                overlaySettleYSV={overlaySettleYSV}
                onStartDrag={onStartDrag}
                onEndDrag={onEndDrag}
                onSelectTrack={onSelectTrack}
                onMoveTrack={onMoveTrack}
                onRemoveTrack={onRemoveTrack}
              />
            ))
          : entries.map(({ qTrack, qIdx, key }) => (
              <QueueTrackRow
                key={key}
                rowKey={key}
                rowEpoch={layoutEpoch}
                qTrack={qTrack}
                qIdx={qIdx}
                isDownloaded={Boolean(downloadedTrackIds?.has(String(qTrack.id || '')))}
                isOnlinePlaybackUnavailable={isOnlinePlaybackUnavailable}
                isEditingQueue={isEditingQueue}
                canReorder={canReorder}
                isFirst={qIdx === 0}
                isLast={qIdx === totalCount - 1}
                basePositionsEpochSV={basePositionsEpochSV}
                basePositionsSV={basePositionsSV}
                positionsSV={positionsSV}
                activeDragKeySV={activeDragKeySV}
                activeDragIdxSV={activeDragIdxSV}
                dragTargetIdxSV={dragTargetIdxSV}
                dragOffsetYSV={dragOffsetYSV}
                dragTranslationYSV={dragTranslationYSV}
                settleKeySV={settleKeySV}
                settleOffsetYSV={settleOffsetYSV}
                liftProgressSV={liftProgressSV}
                lastDropCommittedSV={lastDropCommittedSV}
                listLengthSV={listLengthSV}
                scrollDeltaSV={scrollDeltaSV}
                scrollViewportHeightSV={scrollViewportHeightSV}
                scrollStartSV={scrollStartSV}
                currentScrollYSV={currentScrollYSV}
                overlayReadyKeySV={overlayReadyKeySV}
                overlaySettleYSV={overlaySettleYSV}
                onStartDrag={onStartDrag}
                onEndDrag={onEndDrag}
                onSelectTrack={onSelectTrack}
                onMoveTrack={onMoveTrack}
                onRemoveTrack={onRemoveTrack}
              />
            ))}
      </View>
    );
  }
);

interface PlayerArtistSectionProps {
  artistProfile: ArtistProfile | null;
  effectiveArtistName: string;
  trackArtist?: string;
  canOpenArtistProfile: boolean;
  isArtistBioExpanded: boolean;
  onToggleBio: () => void;
  onOpenProfile: () => void;
  onSectionLayout: (localY: number) => void;
}

const PlayerArtistSection: React.FC<PlayerArtistSectionProps> = memo(
  ({
    artistProfile,
    effectiveArtistName,
    trackArtist,
    canOpenArtistProfile,
    isArtistBioExpanded,
    onToggleBio,
    onOpenProfile,
    onSectionLayout,
  }) => {
    const artistBioText =
      artistProfile?.bio ||
      'Ouça os maiores sucessos, novas faixas e mergulhe na rádio personalizada com base nas suas preferências musicais.';
    const isLongBio = artistBioText.length > 165;

    return (
      <View
        testID="player-artist-section"
        style={styles.cardDeckArtistSection}
        onLayout={(e) => onSectionLayout(e.nativeEvent.layout.y)}
      >
        <View style={styles.cardDeckArtistHeader}>
          <Text style={styles.cardDeckSectionTitle}>Sobre o artista</Text>
          {canOpenArtistProfile && (
            <TouchableOpacity
              style={styles.cardDeckArtistProfileLink}
              onPress={onOpenProfile}
              activeOpacity={0.7}
              accessibilityRole="button"
              accessibilityLabel="Ver perfil do artista"
            >
              <Text style={styles.cardDeckArtistProfileLinkText}>Ver perfil</Text>
              <ChevronRight color="rgba(255, 255, 255, 0.72)" size={15} />
            </TouchableOpacity>
          )}
        </View>

        <TouchableOpacity
          style={styles.cardDeckArtistHero}
          disabled={!canOpenArtistProfile}
          onPress={canOpenArtistProfile ? onOpenProfile : undefined}
          activeOpacity={canOpenArtistProfile ? 0.8 : 1}
          accessibilityRole="button"
          accessibilityLabel="Abrir perfil do artista"
          accessibilityState={{ disabled: !canOpenArtistProfile }}
        >
          <View style={styles.cardDeckArtistAvatar}>
            {artistProfile?.avatarUrl ? (
              <Image
                source={{ uri: artistProfile.avatarUrl }}
                fadeDuration={0}
                style={styles.cardDeckArtistAvatarImg}
                resizeMode="cover"
                accessibilityRole="image"
                accessibilityLabel={`Foto de ${trackArtist || 'Artista'}`}
              />
            ) : (
              <Sparkles color="#FFFFFF" size={20} />
            )}
          </View>
          <View style={styles.cardDeckArtistMeta}>
            <Text style={styles.cardDeckArtistName} numberOfLines={1}>
              {artistProfile?.name || effectiveArtistName}
            </Text>
            <Text style={styles.cardDeckArtistSub} numberOfLines={1}>
              {(artistProfile?.monthlyListenersText &&
              artistProfile.monthlyListenersText.toLowerCase() !== 'artista'
                ? artistProfile.monthlyListenersText
                : undefined) ||
                artistProfile?.subscriberCountText ||
                'Artista Verificado'}
            </Text>
          </View>
        </TouchableOpacity>

        <Text
          style={styles.cardDeckArtistBio}
          numberOfLines={isArtistBioExpanded ? undefined : 4}
        >
          {artistBioText}
        </Text>
        {isLongBio && (
          <TouchableOpacity
            style={styles.cardDeckBioToggleBtn}
            onPress={onToggleBio}
            activeOpacity={0.75}
            accessibilityRole="button"
            accessibilityLabel={
              isArtistBioExpanded ? 'Mostrar menos da biografia' : 'Ler mais da biografia'
            }
          >
            <Text style={styles.cardDeckBioToggleText}>
              {isArtistBioExpanded ? 'Mostrar menos' : 'Ler mais'}
            </Text>
          </TouchableOpacity>
        )}
      </View>
    );
  }
);

interface PlayerRelatedSectionProps {
  currentTrackId?: string;
  effectiveArtistName: string;
  isLoadingRadio: boolean;
  isLoadingRelated: boolean;
  effectiveRelatedTracks: TrackSummary[];
  downloadedTrackIds?: Set<string>;
  isOffline: boolean;
  isOnlinePlaybackUnavailable: boolean;
  onStartTrackRadio: () => void;
  onStartArtistRadio: () => void;
  onPlayRelatedTrack?: (relTrack: TrackSummary) => void;
  onAddRelatedToQueue?: (relTrack: TrackSummary) => void;
}

const PlayerRelatedSection: React.FC<PlayerRelatedSectionProps> = memo(
  ({
    currentTrackId,
    effectiveArtistName,
    isLoadingRadio,
    isLoadingRelated,
    effectiveRelatedTracks,
    downloadedTrackIds,
    isOffline,
    isOnlinePlaybackUnavailable,
    onStartTrackRadio,
    onStartArtistRadio,
    onPlayRelatedTrack,
    onAddRelatedToQueue,
  }) => (
    <View style={styles.cardDeckRelatedSection}>
      <Text style={styles.cardDeckRelatedSectionTitle}>Você também pode gostar</Text>

      <View style={styles.radioChipsRow}>
        <TouchableOpacity
          style={styles.radioChipButton}
          onPress={onStartTrackRadio}
          activeOpacity={0.75}
          accessibilityRole="button"
          accessibilityLabel="Tocar mix relacionado"
        >
          {isLoadingRadio ? (
            <ActivityIndicator color="#FFFFFF" size="small" />
          ) : (
            <Sparkles color="#FFFFFF" size={14} />
          )}
          <Text style={styles.radioChipText} numberOfLines={1}>
            Sonary Smart Radio
          </Text>
        </TouchableOpacity>

        <TouchableOpacity
          style={[styles.radioChipButton, { flexShrink: 1 }]}
          onPress={onStartArtistRadio}
          activeOpacity={0.75}
          accessibilityRole="button"
          accessibilityLabel="Iniciar rádio do artista"
        >
          <Radio color="#FFFFFF" size={14} />
          <Text style={styles.radioChipText} numberOfLines={1}>
            {`Rádio de ${effectiveArtistName}`}
          </Text>
        </TouchableOpacity>
      </View>

      {isLoadingRelated && effectiveRelatedTracks.length === 0 ? (
        <View style={styles.relatedSkeletonWrap}>
          <TrackRowSkeleton
            count={4}
            thumbnailSize={48}
            thumbnailRadius={6}
            horizontalPadding={0}
            showDuration={false}
          />
        </View>
      ) : (
        effectiveRelatedTracks.slice(0, 6).map((relTrack, rIdx) => {
          const isRelatedDownloaded = Boolean(downloadedTrackIds?.has(relTrack.id));
          const isRelatedUnavailableOffline =
            isOnlinePlaybackUnavailable && !isRelatedDownloaded;
          return (
            <TouchableOpacity
              key={`${relTrack.id}-${rIdx}`}
              style={styles.cardDeckRelatedRow}
              onPress={() => onPlayRelatedTrack?.(relTrack)}
              activeOpacity={isRelatedUnavailableOffline ? 0.5 : 0.75}
              accessibilityRole="button"
              accessibilityLabel={
                isRelatedUnavailableOffline
                  ? isOffline
                    ? `${relTrack.title} (indisponível offline)`
                    : `${relTrack.title} (conecte uma fonte para reproduzir)`
                  : `Tocar relacionada ${relTrack.title}`
              }
              accessibilityState={isRelatedUnavailableOffline ? { disabled: true } : undefined}
            >
              <View
                style={[
                  styles.cardDeckRelatedLeft,
                  isRelatedUnavailableOffline && {
                    opacity: OFFLINE_UNAVAILABLE_OPACITY,
                  },
                ]}
              >
                {relTrack.thumbnailUrl ? (
                  <Image
                    source={{ uri: relTrack.thumbnailUrl }}
                    fadeDuration={0}
                    style={styles.relatedThumbImg}
                    resizeMode="cover"
                  />
                ) : (
                  <View style={styles.relatedThumbFallback}>
                    <Music2 color="rgba(255, 255, 255, 0.55)" size={18} />
                  </View>
                )}
                <View style={styles.cardDeckRelatedInfo}>
                  <MarqueeText
                    active={currentTrackId === relTrack.id}
                    style={styles.cardDeckRelatedTrackTitle}
                  >
                    {relTrack.title}
                  </MarqueeText>
                  <TrackMetaRow
                    style={styles.cardDeckRelatedMetaRow}
                    active={currentTrackId === relTrack.id}
                    artistText={relTrack.artist}
                    textStyle={styles.cardDeckRelatedSubtitle}
                  />
                </View>
              </View>

              <Text
                style={[
                  styles.relatedDurationText,
                  isRelatedUnavailableOffline && {
                    opacity: OFFLINE_UNAVAILABLE_OPACITY,
                  },
                ]}
                numberOfLines={1}
              >
                {relTrack.formattedDuration || '3:30'}
              </Text>

              {onAddRelatedToQueue ? (
                <TouchableOpacity
                  style={styles.relatedQueueAddBtn}
                  onPress={(e) => {
                    e?.stopPropagation?.();
                    onAddRelatedToQueue(relTrack);
                  }}
                  hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                  accessibilityRole="button"
                  accessibilityLabel={`Adicionar ${relTrack.title} à fila`}
                >
                  <ListPlus color="rgba(255, 255, 255, 0.78)" size={19} />
                </TouchableOpacity>
              ) : (
                <Play
                  color="rgba(255, 255, 255, 0.85)"
                  size={16}
                  fill="rgba(255, 255, 255, 0.85)"
                />
              )}
            </TouchableOpacity>
          );
        })
      )}
    </View>
  )
);

export default function NowPlayingModal(props: NowPlayingModalProps) {
  const {
    visible,
    persistentMode = false,
    isMiniDragging = false,
    isModalActive,
    collapsedToastLiftY,
    track,
  } = props;
  if (!track || (!visible && !persistentMode)) return null;
  const effectiveModalActive = isModalActive !== undefined ? isModalActive : !isMiniDragging;
  const effectiveToastMessage = effectiveModalActive ? props.toastMessage : null;

  if (persistentMode) {
    return (
      <Animated.View
        pointerEvents={effectiveModalActive ? 'auto' : 'none'}
        style={[
          styles.inlineDragPreviewOverlay,
          !effectiveModalActive && !isMiniDragging && collapsedToastLiftY
            ? { transform: [{ translateY: collapsedToastLiftY }] }
            : null,
        ]}
      >
        <NowPlayingModalBody {...props} toastMessage={effectiveToastMessage} />
      </Animated.View>
    );
  }

  return <NowPlayingModalBody {...props} toastMessage={effectiveToastMessage} />;
}

const NowPlayingModalBody = memo(function NowPlayingModalBody({
  visible,
  onClose,
  track,
  trackArtists,
  isPlaying,
  isBuffering,
  onTogglePlay,
  onSkipNext,
  onSkipPrevious,
  onSeekRelative,
  fallbackPosition,
  onSeek,
  isFavorite = false,
  onToggleFavorite,
  isDownloaded = false,
  isDownloading = false,
  isQueued = false,
  downloadProgress = 0,
  onDownload,
  onAddToPlaylist,
  onOpenQueue,
  onPlayNext,
  onAddToQueue,
  previousTrack = null,
  queue = [],
  downloadedTrackIds,
  onSelectQueueTrack,
  repeatMode = RepeatMode.Off,
  onToggleRepeat,
  isShuffleActive = false,
  onToggleShuffle,
  onRemoveQueueTrack,
  onMoveQueueTrack,
  syncedLyrics,
  relatedTracks,
  isLoadingRelated = false,
  onPlayRelatedTrack,
  onAddRelatedToQueue,
  onStartTrackRadio,
  onStartArtistRadio,
  onOpenArtistProfile,
  isLoadingRadio = false,
  toastMessage = null,
  toastVariant = 'success',
  onDismissToast,
  morphTranslateY,
  collapseDistance,
  navBarHeight,
  bottomInset = 0,
  collapsedToastLiftY,
  morphAnimRef,
  morphEpoch = 0,
  onModalWindowShow,
  isMiniDragging = false,
  isModalActive,
  persistentMode = false,
}: NowPlayingModalProps) {
  const isOffline = useIsOffline();
  const isOnlinePlaybackUnavailable = useIsOnlinePlaybackUnavailable();
  const onlineContentStatus = useOnlineContentStatus();
  const isOutlineButtons = usePlayerButtonStyle() === 'outline';
  const [isScrubbing, setIsScrubbing] = useState(false);
  const [activePlayerTab, setActivePlayerTab] = useState<'cover' | 'upnext' | 'lyrics' | 'related'>('cover');
  const [isLyricsExpanded, setIsLyricsExpanded] = useState(false);
  const [artworkLoadState, setArtworkLoadState] = useState<
    Record<string, { loaded: boolean; letterbox: boolean }>
  >({});
  const handleArtworkLoad = useCallback(
    (
      uri: string | undefined,
      trackId: string | undefined,
      e: { nativeEvent?: { source?: { width?: number; height?: number } } }
    ) => {
      if (!uri || isLocalDeviceTrackId(trackId)) return;
      const src = e?.nativeEvent?.source;
      const wasKnown = isArtworkAspectRatioKnown(uri);
      const wasAlreadyCropped = hasLetterboxArtwork(uri);
      const detected =
        src && src.width && src.height
          ? recordArtworkDimensions(uri, src.width, src.height)
          : false;
      if (!wasKnown || (detected && !wasAlreadyCropped)) {
        setArtworkLoadState((prev) => {
          const current = prev[uri];
          if (current && current.loaded && current.letterbox === detected) return prev;
          return { ...prev, [uri]: { loaded: true, letterbox: detected } };
        });
      }
    },
    []
  );
  const [cardPositions, setCardPositions] = useState<{
    lyrics?: number;
    related?: number;
  }>({});
  const [isQueueSheetVisible, setIsQueueSheetVisible] = useState(false);
  const [isEditingQueue, setIsEditingQueue] = useState(false);
  const [optimisticQueueMove, setOptimisticQueueMove] = useState<{
    sourceQueue: Track[];
    reordered: Track[];
    isPending: boolean;
  } | null>(null);
  const [, bumpQueueRefresh] = useState(0);
  const [lyricsPayload, setLyricsPayload] = useState<TrackLyricsPayload | null>(null);
  const [isLoadingLyrics, setIsLoadingLyrics] = useState<boolean>(false);
  const [fetchedRelatedTracks, setFetchedRelatedTracks] = useState<TrackSummary[]>([]);
  const [isFetchingRelated, setIsFetchingRelated] = useState<boolean>(false);
  const [resolvedArtistState, setResolvedArtistState] = useState<{
    trackKey: string;
    artistName: string;
    profile: ArtistProfile | null;
  } | null>(null);
  const [isArtistModalVisible, setIsArtistModalVisible] = useState<boolean>(false);
  const [isArtistBioExpanded, setIsArtistBioExpanded] = useState<boolean>(false);
  const [isArtistPickerVisible, setIsArtistPickerVisible] = useState<boolean>(false);
  const [selectedPickerArtist, setSelectedPickerArtist] = useState<TrackArtistCredit | null>(null);
  const [showContextMenu, setShowContextMenu] = useState(false);
  const sheetTranslateY = useRef(new Animated.Value(360)).current;
  const menuSheetHeightRef = useRef(0);
  const sheetBackdropOpacity = useRef(new Animated.Value(0)).current;
  const queueSheetTranslateY = useRef(new Animated.Value(400)).current;
  const queueSheetHeightRef = useRef(0);
  const queueBackdropOpacity = useRef(new Animated.Value(0)).current;
  const artistPickerTranslateY = useRef(new Animated.Value(360)).current;
  const artistPickerHeightRef = useRef(0);
  const artistPickerBackdropOpacity = useRef(new Animated.Value(0)).current;
  const isDismissingArtistPickerRef = useRef(false);
  const lyricsOverlayAnim = useRef(new Animated.Value(0)).current;
  const lyricsScrubberPanRef = useRef<any>(null);
  const draggingQueueIdxRef = useRef<number | null>(null);
  const draggingQueueKeyRef = useRef<string>('');
  const queueScrollRef = useAnimatedRef<any>();
  const queueListHeightRef = useRef(0);
  const queueContentHeightRef = useRef(0);
  const queueBasePositionsEpochSV = useSharedValue<number>(0);
  const queueBasePositionsSV = useSharedValue<Record<string, number>>({});
  const queuePositionsSV = useSharedValue<Record<string, number>>({});
  const queueLayoutEpochRef = useRef<number>(0);
  const prevQueueKeysOrderRef = useRef<string[]>([]);
  const lastDragReorderedKeysRef = useRef<string[] | null>(null);
  const activeQueueDragKeySV = useSharedValue<string>('');
  const activeQueueDragIdxSV = useSharedValue(-1);
  const queueDragTargetIdxSV = useSharedValue(-1);
  const queueDragOffsetYSV = useSharedValue(0);
  const queueDragTranslationYSV = useSharedValue(0);
  const queueSettleKeySV = useSharedValue<string>('');
  const queueSettleOffsetYSV = useSharedValue(0);
  const queueLiftProgressSV = useSharedValue(0);
  const queueLastDropCommittedSV = useSharedValue(false);
  const queueListLengthSV = useSharedValue(0);
  const queueScrollDeltaSV = useSharedValue(0);
  const queueViewportHeightSV = useSharedValue(Math.min(SCREEN_HEIGHT * 0.42, 320));
  const queueMaxScrollYSV = useSharedValue(0);
  const queueScrollStartSV = useSharedValue(0);
  const queueCurrentScrollYSV = useSharedValue(0);
  const queueOverlayReadyKeySV = useSharedValue<string>('');
  const queueOverlaySettleYSV = useSharedValue(0);
  const queueWindowChunkSV = useSharedValue(0);
  const queueOverlaySetterRef = useRef<((data: QueueDragOverlayData | null) => void) | null>(null);
  const queueVirtualControlRef = useRef<QueueUpcomingVirtualControl | null>(null);
  const queueUnpinTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const downloadedTrackIdsRef = useRef(downloadedTrackIds);
  downloadedTrackIdsRef.current = downloadedTrackIds;
  const isOnlinePlaybackUnavailableRef = useRef(isOnlinePlaybackUnavailable);
  isOnlinePlaybackUnavailableRef.current = isOnlinePlaybackUnavailable;
  const mainScrollRef = useRef<RNScrollView>(null);
  const dismissPanRef = useRef<any>(null);
  const horizontalPanRef = useRef<any>(null);
  const scrubberPanRef = useRef<any>(null);
  const dummyScrubberPanRef = useRef<any>(null);
  const [viewportHeight, setViewportHeight] = useState<number>(
    Math.max(560, SCREEN_HEIGHT - (Platform.OS === 'ios' ? 120 : 96))
  );

  // Enquanto o player nativo não confirma o último drop, sincronizações intermediárias ainda trazem a ordem antiga
  const isOptimisticQueue = Boolean(
    optimisticQueueMove &&
    (optimisticQueueMove.isPending || optimisticQueueMove.sourceQueue === queue)
  );
  const liveQueue = isOptimisticQueue ? optimisticQueueMove!.reordered : queue;
  const liveQueueRef = useRef<Track[]>(liveQueue);
  liveQueueRef.current = liveQueue;
  const displayedQueueRef = useRef<Track[]>(liveQueue);
  // Durante o arraste a lista fica congelada: os índices do gesto valem para a ordem em que ele começou
  const displayedQueue =
    draggingQueueIdxRef.current !== null ? displayedQueueRef.current : liveQueue;
  displayedQueueRef.current = displayedQueue;
  const queueRef = useRef<Track[]>(queue);
  queueRef.current = queue;
  queueListLengthSV.value = displayedQueue.length;

  // Mantém a ordem de montagem dos filhos no React fixa ao arrastar, mas sincroniza em reordenações externas (ex.: Aleatório)
  // Memoizado e só calculado quando a folha da fila está visível (O(1) com folha fechada).
  const stableQueueKeysRef = useRef<string[]>([]);
  const stableQueueEntries = useMemo(() => {
    if (!isQueueSheetVisible) {
      return [];
    }
    const currentQueueKeys = buildQueueRowKeys(displayedQueue);
    const keyedQueueMap = new Map(
      displayedQueue.map((qTrack, qIdx) => [
        currentQueueKeys[qIdx],
        { qTrack, qIdx, key: currentQueueKeys[qIdx] },
      ])
    );
    const dragTargetKeys = lastDragReorderedKeysRef.current;
    const isDragSyncConfirmation = Boolean(
      !isOptimisticQueue &&
      dragTargetKeys &&
      dragTargetKeys.length === currentQueueKeys.length &&
      dragTargetKeys.every((k, i) => k === currentQueueKeys[i])
    );
    if (isDragSyncConfirmation) {
      lastDragReorderedKeysRef.current = null;
    }

    const prevKeys = prevQueueKeysOrderRef.current;
    const keysChanged =
      prevKeys.length !== currentQueueKeys.length ||
      prevKeys.some((k, i) => k !== currentQueueKeys[i]);

    let stableQueueOrder: string[];
    if (
      keysChanged &&
      !isOptimisticQueue &&
      !isDragSyncConfirmation &&
      draggingQueueIdxRef.current === null
    ) {
      // Só remonta quando as linhas que continuam na fila trocam de ordem entre si (ex.: Aleatório).
      // Inserir ou remover faixas apenas desloca os slots, sem remontar a lista inteira.
      const prevKeySet = new Set(prevKeys);
      const keptPrevKeys = prevKeys.filter((k) => keyedQueueMap.has(k));
      const keptCurrentKeys = currentQueueKeys.filter((k) => prevKeySet.has(k));
      const hasExternalReorder = keptPrevKeys.some((k, i) => k !== keptCurrentKeys[i]);
      if (hasExternalReorder) {
        queueLayoutEpochRef.current += 1;
        stableQueueOrder = currentQueueKeys;
      } else {
        const keptQueueKeys = stableQueueKeysRef.current.filter((key) => keyedQueueMap.has(key));
        const keptQueueSet = new Set(keptQueueKeys);
        stableQueueOrder = [
          ...keptQueueKeys,
          ...currentQueueKeys.filter((key) => !keptQueueSet.has(key)),
        ];
      }
    } else {
      const keptQueueKeys = stableQueueKeysRef.current.filter((key) => keyedQueueMap.has(key));
      const keptQueueSet = new Set(keptQueueKeys);
      stableQueueOrder = [
        ...keptQueueKeys,
        ...currentQueueKeys.filter((key) => !keptQueueSet.has(key)),
      ];
    }
    prevQueueKeysOrderRef.current = currentQueueKeys;
    stableQueueKeysRef.current = stableQueueOrder;
    return stableQueueOrder.map((key) => keyedQueueMap.get(key)!);
  }, [isQueueSheetVisible, displayedQueue, isOptimisticQueue]);

  const queueTotalDurationSeconds = useMemo(() => {
    if (!isQueueSheetVisible) return 0;
    return displayedQueue.reduce((acc, t) => acc + (t.duration || 0), 0);
  }, [isQueueSheetVisible, displayedQueue]);

  const clearQueueUnpinTimer = useCallback(() => {
    if (queueUnpinTimerRef.current) {
      clearTimeout(queueUnpinTimerRef.current);
      queueUnpinTimerRef.current = null;
    }
  }, []);

  const scheduleQueueUnpin = useCallback(() => {
    clearQueueUnpinTimer();
    const timer = setTimeout(() => {
      queueUnpinTimerRef.current = null;
      if (draggingQueueIdxRef.current === null && !activeQueueDragKeySV.value) {
        queueVirtualControlRef.current?.setPinnedKey('');
      }
    }, QUEUE_UNPIN_DELAY_MS);
    if (typeof (timer as any).unref === 'function') {
      (timer as any).unref();
    }
    queueUnpinTimerRef.current = timer;
  }, [activeQueueDragKeySV, clearQueueUnpinTimer]);

  const applyQueueWindowChunk = useCallback((nextChunk: number) => {
    queueVirtualControlRef.current?.setChunk(nextChunk);
  }, []);

  const syncQueueWindowChunk = useCallback(
    (scrollY: number) => {
      'worklet';
      const nextChunk = Math.max(
        0,
        Math.floor(scrollY / (QUEUE_ROW_HEIGHT * QUEUE_WINDOW_CHUNK_ROWS))
      );
      if (nextChunk !== queueWindowChunkSV.value) {
        queueWindowChunkSV.value = nextChunk;
        runOnJS(applyQueueWindowChunk)(nextChunk);
      }
    },
    [applyQueueWindowChunk, queueWindowChunkSV]
  );

  const getQueueScrollBounds = useCallback((listLen: number) => {
    const viewportH =
      queueListHeightRef.current > 0
        ? queueListHeightRef.current
        : Math.min(SCREEN_HEIGHT * 0.42, listLen * QUEUE_ROW_HEIGHT);
    const contentH =
      queueContentHeightRef.current > 0
        ? queueContentHeightRef.current
        : listLen * QUEUE_ROW_HEIGHT + 12;
    const maxScrollY = Math.max(0, contentH - viewportH);
    if (queueViewportHeightSV.value !== viewportH) {
      queueViewportHeightSV.value = viewportH;
    }
    if (queueMaxScrollYSV.value !== maxScrollY) {
      queueMaxScrollYSV.value = maxScrollY;
    }
    if (queueCurrentScrollYSV.value > maxScrollY) {
      queueCurrentScrollYSV.value = maxScrollY;
      const clampedChunk = Math.max(
        0,
        Math.floor(maxScrollY / (QUEUE_ROW_HEIGHT * QUEUE_WINDOW_CHUNK_ROWS))
      );
      if (queueWindowChunkSV.value !== clampedChunk) {
        queueWindowChunkSV.value = clampedChunk;
      }
      queueVirtualControlRef.current?.setChunk(clampedChunk);
    }
    return { viewportH, maxScrollY };
  }, [queueCurrentScrollYSV, queueMaxScrollYSV, queueViewportHeightSV, queueWindowChunkSV]);

  const queueScrollHandler = useAnimatedScrollHandler({
    onScroll: (event) => {
      if (!activeQueueDragKeySV.value) {
        const y = event.contentOffset.y;
        queueCurrentScrollYSV.value = y;
        syncQueueWindowChunk(y);
      }
    },
  });

  const queueAutoScrollStep = useCallback(
    (frameInfo: FrameInfo) => {
      'worklet';
      const fromIdx = activeQueueDragIdxSV.value;
      const listLen = queueListLengthSV.value;
      if (!activeQueueDragKeySV.value || fromIdx < 0 || listLen <= 1) {
        return;
      }
      const startScrollY = queueScrollStartSV.value;
      const currentScrollY = queueCurrentScrollYSV.value;
      const liveTranslationY = queueDragTranslationYSV.value;
      const viewportH = queueViewportHeightSV.value;
      const maxScrollY = queueMaxScrollYSV.value;
      const velocityPxPerSec = computeEdgeAutoScrollVelocity(
        fromIdx,
        startScrollY,
        currentScrollY,
        liveTranslationY,
        viewportH,
        maxScrollY
      );
      if (velocityPxPerSec === 0) return;

      const rawDt = frameInfo.timeSincePreviousFrame ?? 16.67;
      const dtSec = Math.min(32, Math.max(4, rawDt)) / 1000;
      const nextScrollY = Math.max(
        0,
        Math.min(maxScrollY, currentScrollY + velocityPxPerSec * dtSec)
      );
      if (Math.abs(nextScrollY - currentScrollY) < 0.01) return;

      queueCurrentScrollYSV.value = nextScrollY;
      const scrollDelta = nextScrollY - startScrollY;
      queueScrollDeltaSV.value = scrollDelta;
      reanimatedScrollTo(queueScrollRef, 0, nextScrollY, false);
      syncQueueWindowChunk(nextScrollY);

      const minY = -fromIdx * QUEUE_ROW_HEIGHT;
      const maxY = (listLen - 1 - fromIdx) * QUEUE_ROW_HEIGHT;
      const clampedY = Math.max(minY, Math.min(maxY, liveTranslationY + scrollDelta));
      queueDragOffsetYSV.value = clampedY;
      const nextTarget = computeDragTargetIndex(
        fromIdx,
        queueDragTargetIdxSV.value,
        clampedY,
        listLen
      );
      if (nextTarget !== queueDragTargetIdxSV.value) {
        queueDragTargetIdxSV.value = nextTarget;
      }
    },
    [
      activeQueueDragIdxSV,
      activeQueueDragKeySV,
      queueCurrentScrollYSV,
      queueDragOffsetYSV,
      queueDragTargetIdxSV,
      queueDragTranslationYSV,
      queueListLengthSV,
      queueMaxScrollYSV,
      queueScrollDeltaSV,
      queueScrollRef,
      queueScrollStartSV,
      queueViewportHeightSV,
      syncQueueWindowChunk,
    ]
  );

  const queueAutoScrollFrameCallback = useFrameCallback(queueAutoScrollStep, false);

  const resetQueueDrag = useCallback(() => {
    clearQueueUnpinTimer();
    queueAutoScrollFrameCallback.setActive(false);
    cancelAnimation(queueSettleOffsetYSV);
    cancelAnimation(queueOverlaySettleYSV);
    cancelAnimation(queueLiftProgressSV);
    draggingQueueIdxRef.current = null;
    draggingQueueKeyRef.current = '';
    lastDragReorderedKeysRef.current = null;
    activeQueueDragKeySV.value = '';
    activeQueueDragIdxSV.value = -1;
    queueDragTargetIdxSV.value = -1;
    queueDragOffsetYSV.value = 0;
    queueDragTranslationYSV.value = 0;
    queueSettleKeySV.value = '';
    queueSettleOffsetYSV.value = 0;
    queueOverlayReadyKeySV.value = '';
    queueOverlaySettleYSV.value = 0;
    queueLiftProgressSV.value = 0;
    queueLastDropCommittedSV.value = false;
    queueScrollDeltaSV.value = 0;
    queuePositionsSV.value = { ...queueBasePositionsSV.value };
    queueOverlaySetterRef.current?.(null);
    queueVirtualControlRef.current?.setPinnedKey('');
    queueScrollRef.current?.setNativeProps?.({ scrollEnabled: true });
  }, [
    activeQueueDragKeySV,
    activeQueueDragIdxSV,
    clearQueueUnpinTimer,
    queueAutoScrollFrameCallback,
    queueBasePositionsSV,
    queueDragOffsetYSV,
    queueDragTargetIdxSV,
    queueDragTranslationYSV,
    queueLastDropCommittedSV,
    queueLiftProgressSV,
    queueOverlayReadyKeySV,
    queueOverlaySettleYSV,
    queuePositionsSV,
    queueScrollDeltaSV,
    queueScrollRef,
    queueSettleKeySV,
    queueSettleOffsetYSV,
  ]);

  const startQueueDrag = useCallback(
    (idx: number, key: string) => {
      clearQueueUnpinTimer();
      draggingQueueIdxRef.current = idx;
      draggingQueueKeyRef.current = key;
      queueVirtualControlRef.current?.setPinnedKey(key);
      const activeList = displayedQueueRef.current;
      queueListLengthSV.value = activeList.length;
      getQueueScrollBounds(activeList.length);
      const draggedTrack = activeList[idx];
      if (draggedTrack) {
        const isLocal =
          isLocalDeviceTrackId(String(draggedTrack.id || '')) ||
          (typeof draggedTrack.url === 'string' &&
            draggedTrack.url.length > 0 &&
            !/^https?:\/\//i.test(draggedTrack.url));
        const isDownloaded = Boolean(
          downloadedTrackIdsRef.current?.has(String(draggedTrack.id || ''))
        );
        queueOverlaySetterRef.current?.({
          key,
          track: draggedTrack,
          isUnavailableOffline:
            isOnlinePlaybackUnavailableRef.current && !isLocal && !isDownloaded,
        });
      }
      queueScrollRef.current?.setNativeProps?.({ scrollEnabled: false });
      queueAutoScrollFrameCallback.setActive(true);
    },
    [
      clearQueueUnpinTimer,
      getQueueScrollBounds,
      queueAutoScrollFrameCallback,
      queueListLengthSV,
      queueScrollRef,
    ]
  );

  const syncQueuePositions = useCallback(() => {
    if (activeQueueDragKeySV.value) return;
    const keys = buildQueueRowKeys(displayedQueueRef.current);
    const currentEpoch = queueLayoutEpochRef.current;
    const currentBase = queueBasePositionsSV.value;
    const isSame =
      queueBasePositionsEpochSV.value === currentEpoch &&
      keys.length === Object.keys(currentBase).length &&
      keys.every((k, i) => currentBase[k] === i);
    if (isSame) return;
    const desired: Record<string, number> = {};
    keys.forEach((k, i) => {
      desired[k] = i;
    });
    queueBasePositionsEpochSV.value = currentEpoch;
    queueBasePositionsSV.value = desired;
    queuePositionsSV.value = desired;
  }, [
    activeQueueDragKeySV,
    queueBasePositionsEpochSV,
    queueBasePositionsSV,
    queuePositionsSV,
  ]);

  const endQueueDrag = useCallback(
    (commit: boolean, translationY = 0, explicitFromIdx?: number, explicitToIdx?: number) => {
      let fromIdx =
        explicitFromIdx !== undefined && explicitFromIdx >= 0
          ? explicitFromIdx
          : draggingQueueIdxRef.current;
      const activeList = displayedQueueRef.current;
      const scrollDelta = queueCurrentScrollYSV.value - queueScrollStartSV.value;
      let toIdx =
        explicitToIdx !== undefined && explicitToIdx >= 0 ? explicitToIdx : fromIdx;
      if (
        (explicitToIdx === undefined || explicitToIdx < 0) &&
        fromIdx !== null &&
        activeList.length > 1
      ) {
        const minY = -fromIdx * QUEUE_ROW_HEIGHT;
        const maxY = (activeList.length - 1 - fromIdx) * QUEUE_ROW_HEIGHT;
        const clampedY = Math.max(minY, Math.min(maxY, translationY + scrollDelta));
        toIdx = computeDragTargetIndex(fromIdx, fromIdx, clampedY, activeList.length);
      }
      let didMove = commit && fromIdx !== null && toIdx !== null && fromIdx !== toIdx;
      const latestList = liveQueueRef.current;
      if (didMove && latestList !== activeList) {
        // A fila mudou durante o arraste: traduz origem e destino para a lista atual pelas chaves das linhas
        const dragKeys = buildQueueRowKeys(activeList);
        const latestKeys = buildQueueRowKeys(latestList);
        const latestFromIdx = latestKeys.indexOf(dragKeys[fromIdx!]);
        const latestToIdx = latestKeys.indexOf(dragKeys[toIdx!]);
        didMove = latestFromIdx >= 0 && latestToIdx >= 0;
        fromIdx = latestFromIdx;
        toIdx = latestToIdx;
      }
      // Não chamar resetQueueDrag aqui para preservar o settle spring já iniciado na UI thread
      queueAutoScrollFrameCallback.setActive(false);
      draggingQueueIdxRef.current = null;
      draggingQueueKeyRef.current = '';
      queueScrollRef.current?.setNativeProps?.({ scrollEnabled: true });
      scheduleQueueUnpin();
      if (!didMove || fromIdx === null || toIdx === null) {
        if (latestList !== activeList) {
          // Aplica a mudança que ficou represada enquanto a lista estava congelada
          bumpQueueRefresh((n) => n + 1);
        } else if (commit) {
          syncQueuePositions();
        }
        return;
      }
      const reordered = [...latestList];
      const [moved] = reordered.splice(fromIdx, 1);
      reordered.splice(toIdx, 0, moved);
      // Posições já foram comitadas atomicamente no onEnd worklet na UI thread (zero reset aqui)
      lastDragReorderedKeysRef.current = buildQueueRowKeys(reordered);
      setOptimisticQueueMove({ sourceQueue: queueRef.current, reordered, isPending: true });
      const releasePendingMove = () =>
        setOptimisticQueueMove((prev) =>
          prev?.reordered === reordered ? { ...prev, isPending: false } : prev
        );
      Promise.resolve(onMoveQueueTrack?.(fromIdx, toIdx)).then(releasePendingMove, releasePendingMove);
    },
    [
      onMoveQueueTrack,
      queueAutoScrollFrameCallback,
      queueCurrentScrollYSV,
      queueScrollRef,
      queueScrollStartSV,
      scheduleQueueUnpin,
      syncQueuePositions,
    ]
  );

  useEffect(() => () => clearQueueUnpinTimer(), [clearQueueUnpinTimer]);

  useLayoutEffect(() => {
    if (isQueueSheetVisible) syncQueuePositions();
  }, [isQueueSheetVisible, displayedQueue, syncQueuePositions]);

  const selectQueueTrackStable = useCallback(
    (qTrack: Track, idx: number) => {
      if (draggingQueueIdxRef.current !== null) return;
      onSelectQueueTrack?.(qTrack, idx);
    },
    [onSelectQueueTrack]
  );

  const moveQueueTrackStable = useCallback(
    (fromIndex: number, toIndex: number) => {
      onMoveQueueTrack?.(fromIndex, toIndex);
    },
    [onMoveQueueTrack]
  );

  const removeQueueTrackStable = useCallback(
    (idx: number) => {
      onRemoveQueueTrack?.(idx);
    },
    [onRemoveQueueTrack]
  );

  const stickyTopInset = Platform.OS === 'android' ? (StatusBar.currentHeight ?? 0) : 0;
  const defaultTopHeaderH =
    (Platform.OS === 'android' ? (StatusBar.currentHeight ?? 24) + 8 : 8) + 52 + 12;
  const [headerLayoutHeight, setHeaderLayoutHeight] = useState<number>(defaultTopHeaderH);
  const [heroControlsHeight, setHeroControlsHeight] = useState<number>(265);
  const stickyHeaderTotalHeight = stickyTopInset + STICKY_HEADER_BAR_HEIGHT;
  const lyricsPeekHeight = Math.max(60, bottomInset + 36);
  const estimatedLyricsY = headerLayoutHeight + Math.max(460, viewportHeight - lyricsPeekHeight);
  const resolvedLyricsY =
    typeof cardPositions.lyrics === 'number' && cardPositions.lyrics > 200
      ? cardPositions.lyrics
      : estimatedLyricsY;
  // Distância exata para o card de Letras encostar 8px abaixo do Sticky Header (zero vão vazio)
  const collapseScrollDistance = Math.max(
    380,
    Math.round(resolvedLyricsY - (stickyHeaderTotalHeight + 8))
  );
  // Com pouco conteúdo (sem sugestões, offline), a rolagem pararia antes do fim do recolhimento e a
  // capa ficaria no meio do caminho: garante sempre espaço para chegar até o Sticky Header.
  // A folga cobre a tolerância de 10px com que viewportHeight é atualizado no onLayout.
  const minScrollContentHeight =
    headerLayoutHeight + viewportHeight + collapseScrollDistance + 10;
  const scrollYAnim = useRef(new Animated.Value(0)).current;
  // Deltas nativos para minimizar direto a partir do estágio do meio (ou S) sem teleporte da capa
  const dismissDeltaTx = useRef(new Animated.Value(0)).current;
  const dismissDeltaTy = useRef(new Animated.Value(0)).current;
  const dismissDeltaScale = useRef(new Animated.Value(0)).current;
  const isScrollGestureInFlightRef = useRef(false);
  const isFingerDraggingScrollRef = useRef(false);
  const dragStartedBelowCollapseRef = useRef(false);
  const isStickyHeaderActiveRef = useRef(false);
  const [isStickyHeaderActive, setIsStickyHeaderActive] = useState(false);
  const isStickyHeaderDraggingRef = useRef(false);
  const stickyDragStartYRef = useRef(0);
  const stickyDragLastYRef = useRef(0);
  const isProgrammaticScrollRef = useRef(false);
  const programmaticScrollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const syncScrollThresholdStatesRef = useRef<(rawY: number) => void>(() => {});

  const clearProgrammaticScrollTimer = useCallback(() => {
    if (programmaticScrollTimerRef.current) {
      clearTimeout(programmaticScrollTimerRef.current);
      programmaticScrollTimerRef.current = null;
    }
  }, []);

  const markProgrammaticScroll = useCallback(
    (fallbackSyncY?: number) => {
      clearProgrammaticScrollTimer();
      isProgrammaticScrollRef.current = true;
      programmaticScrollTimerRef.current = setTimeout(() => {
        isProgrammaticScrollRef.current = false;
        programmaticScrollTimerRef.current = null;
        if (fallbackSyncY !== undefined) {
          syncScrollThresholdStatesRef.current(scrollYRef.current);
        }
      }, 420);
      if (
        programmaticScrollTimerRef.current &&
        typeof (programmaticScrollTimerRef.current as any).unref === 'function'
      ) {
        (programmaticScrollTimerRef.current as any).unref();
      }
    },
    [clearProgrammaticScrollTimer]
  );

  const scrollToSection = useCallback(
    (section: 'lyrics' | 'related') => {
      setActivePlayerTab(section);
      const rawTarget =
        section === 'lyrics'
          ? collapseScrollDistance
          : (cardPositions.related ?? collapseScrollDistance + 420) - (stickyHeaderTotalHeight + 12);
      const targetY = Math.max(collapseScrollDistance, Math.round(rawTarget));
      if (isAtTopRef.current) {
        isAtTopRef.current = false;
        setIsAtTop(false);
      }
      markProgrammaticScroll(targetY);
      mainScrollRef.current?.scrollTo?.({ y: targetY, animated: true });
    },
    [cardPositions.related, collapseScrollDistance, markProgrammaticScroll, stickyHeaderTotalHeight]
  );

  const sheetEaseOut = useMemo(() => getEaseOutCubic(Easing), []);

  const openQueueSheet = () => {
    setActivePlayerTab('upnext');
    setIsEditingQueue(false);
    isDismissingQueueRef.current = false;
    queueCurrentScrollYSV.value = 0;
    queueScrollStartSV.value = 0;
    queueScrollDeltaSV.value = 0;
    queueWindowChunkSV.value = 0;
    queueVirtualControlRef.current?.reset();
    resetQueueDrag();
    queueSheetTranslateY.setValue(SCREEN_HEIGHT);
    queueBackdropOpacity.setValue(0);
    setIsQueueSheetVisible(true);
    onOpenQueue?.();
  };

  // useAnimatedRef mantém .current apontando para a view já destruída; um setNativeProps nela
  // (ex.: resetQueueDrag ao reabrir a fila) lança exceção nativa e fecha o app em release.
  useLayoutEffect(() => {
    if (!isQueueSheetVisible) return;
    return () => {
      queueScrollRef.current = null;
    };
  }, [isQueueSheetVisible, queueScrollRef]);

  useEffect(() => {
    if (!isQueueSheetVisible) {
      queueAutoScrollFrameCallback.setActive(false);
      queueOverlayReadyKeySV.value = '';
      queueOverlaySetterRef.current?.(null);
      queueWindowChunkSV.value = 0;
      clearQueueUnpinTimer();
      queueVirtualControlRef.current?.reset();
      return;
    }
    queueSheetTranslateY.setValue(SCREEN_HEIGHT);
    queueBackdropOpacity.setValue(0);
    let anim: Animated.CompositeAnimation | null = null;
    const cancel = whenSheetMeasured(queueSheetHeightRef, () => {
      anim = animateSheetIn(
        queueSheetTranslateY,
        queueBackdropOpacity,
        getSheetTravel(queueSheetHeightRef.current, 400)
      );
      anim.start();
    });
    return () => {
      cancel();
      anim?.stop();
    };
  }, [
    clearQueueUnpinTimer,
    isQueueSheetVisible,
    queueAutoScrollFrameCallback,
    queueBackdropOpacity,
    queueOverlayReadyKeySV,
    queueSheetTranslateY,
    queueWindowChunkSV,
  ]);

  const dismissQueueSheet = (gesture?: SheetGesture) => {
    if (isDismissingQueueRef.current) return;
    isDismissingQueueRef.current = true;
    resetQueueDrag();
    animateSheetOut(
      queueSheetTranslateY,
      queueBackdropOpacity,
      getSheetTravel(queueSheetHeightRef.current, 600),
      gesture
    ).start(({ finished }) => {
      isDismissingQueueRef.current = false;
      if (finished) {
        setIsQueueSheetVisible(false);
        setIsEditingQueue(false);
        setActivePlayerTab('cover');
        queueSheetTranslateY.setValue(0);
      }
    });
  };

  const openMenuSheet = () => {
    isDismissingMenuRef.current = false;
    sheetTranslateY.setValue(SCREEN_HEIGHT);
    sheetBackdropOpacity.setValue(0);
    setShowContextMenu(true);
  };

  useEffect(() => {
    if (!showContextMenu) return;
    sheetTranslateY.setValue(SCREEN_HEIGHT);
    sheetBackdropOpacity.setValue(0);
    let anim: Animated.CompositeAnimation | null = null;
    const cancel = whenSheetMeasured(menuSheetHeightRef, () => {
      anim = animateSheetIn(
        sheetTranslateY,
        sheetBackdropOpacity,
        getSheetTravel(menuSheetHeightRef.current, 360)
      );
      anim.start();
    });
    return () => {
      cancel();
      anim?.stop();
    };
  }, [showContextMenu, sheetTranslateY, sheetBackdropOpacity]);

  const dismissMenuSheet = (afterDismiss?: () => void, gesture?: SheetGesture) => {
    if (isDismissingMenuRef.current) return;
    isDismissingMenuRef.current = true;
    animateSheetOut(
      sheetTranslateY,
      sheetBackdropOpacity,
      getSheetTravel(menuSheetHeightRef.current, 600),
      gesture
    ).start(({ finished }) => {
      isDismissingMenuRef.current = false;
      if (finished) {
        setShowContextMenu(false);
        sheetTranslateY.setValue(0);
        if (typeof afterDismiss === 'function') {
          afterDismiss();
        }
      }
    });
  };

  const createSheetPanResponder = (
    translateY: Animated.Value,
    onDismiss: (gesture: SheetGesture) => void
  ) =>
    PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onMoveShouldSetPanResponder: (_, gestureState) => gestureState.dy > 2,
      onPanResponderMove: (_, gestureState) => {
        translateY.setValue(getSheetDragOffset(gestureState.dy));
      },
      onPanResponderRelease: (_, gestureState) => {
        const gesture = getSheetGesture(gestureState);
        if (gestureState.dy > 70 || gestureState.vy > 0.5) {
          onDismiss(gesture);
        } else {
          settleSheetBack(translateY, gesture).start();
        }
      },
      onPanResponderTerminate: (_, gestureState) => {
        settleSheetBack(translateY, {
          from: getSheetDragOffset(gestureState?.dy ?? 0),
          velocity: 0,
        }).start();
      },
    });

  const openArtistPickerSheet = () => {
    isDismissingArtistPickerRef.current = false;
    artistPickerTranslateY.setValue(SCREEN_HEIGHT);
    artistPickerBackdropOpacity.setValue(0);
    setIsArtistPickerVisible(true);
  };

  useEffect(() => {
    if (!isArtistPickerVisible) return;
    artistPickerTranslateY.setValue(SCREEN_HEIGHT);
    artistPickerBackdropOpacity.setValue(0);
    let anim: Animated.CompositeAnimation | null = null;
    const cancel = whenSheetMeasured(artistPickerHeightRef, () => {
      anim = animateSheetIn(
        artistPickerTranslateY,
        artistPickerBackdropOpacity,
        getSheetTravel(artistPickerHeightRef.current, 360)
      );
      anim.start();
    });
    return () => {
      cancel();
      anim?.stop();
    };
  }, [isArtistPickerVisible, artistPickerTranslateY, artistPickerBackdropOpacity]);

  const dismissArtistPickerSheet = (gesture?: SheetGesture) => {
    if (isDismissingArtistPickerRef.current) return;
    isDismissingArtistPickerRef.current = true;
    animateSheetOut(
      artistPickerTranslateY,
      artistPickerBackdropOpacity,
      getSheetTravel(artistPickerHeightRef.current, 600),
      gesture
    ).start(({ finished }) => {
      isDismissingArtistPickerRef.current = false;
      if (finished) {
        setIsArtistPickerVisible(false);
        artistPickerTranslateY.setValue(0);
      }
    });
  };

  const sheetPanResponder = useMemo(
    () => createSheetPanResponder(sheetTranslateY, (gesture) => dismissMenuSheet(undefined, gesture)),
    []
  );
  const queueSheetPanResponder = useMemo(
    () => createSheetPanResponder(queueSheetTranslateY, dismissQueueSheet),
    []
  );
  const artistPickerPanResponder = useMemo(
    () => createSheetPanResponder(artistPickerTranslateY, dismissArtistPickerSheet),
    []
  );

  const scrollYRef = useRef(0);
  const isAtTopRef = useRef(true);
  const [isAtTop, setIsAtTop] = useState(true);
  const isScrubbingRef = useRef(false);
  const isNativePanActiveRef = useRef(false);
  const isModalPanDraggingRef = useRef(false);
  const isClosingRef = useRef(false);
  const isDismissingMenuRef = useRef(false);
  const isDismissingQueueRef = useRef(false);
  const effectiveModalActive = isModalActive !== undefined ? isModalActive : !isMiniDragging;
  const isHeroMarqueeActive =
    (!persistentMode || (effectiveModalActive && !isStickyHeaderActive)) && !isQueueSheetVisible;
  const isStickyMarqueeActive = Boolean(
    effectiveModalActive && isStickyHeaderActive && !isQueueSheetVisible
  );
  const isMiniBarMarqueeActive = Boolean(persistentMode && !effectiveModalActive && !isMiniDragging);
  useBackModalLock(Boolean((persistentMode ? effectiveModalActive : visible) && track));
  const effectiveCollapseDistance = Math.max(
    200,
    collapseDistance ?? Math.max(200, SCREEN_HEIGHT - 128)
  );
  const effectiveNavBarHeight = Math.max(0, navBarHeight ?? 66);
  const internalTranslateY = useRef(new Animated.Value(effectiveCollapseDistance)).current;
  const modalTranslateY = morphTranslateY ?? internalTranslateY;
  const localModalAnimRef = useRef<Animated.CompositeAnimation | null>(null);
  const modalAnimTokenRef = useRef(0);
  const morphEpochRef = useRef(morphEpoch);
  morphEpochRef.current = morphEpoch;
  const lastHandledMorphEpochRef = useRef(0);
  const isMiniDraggingRef = useRef(isMiniDragging);
  isMiniDraggingRef.current = isMiniDragging;
  const wasMiniDraggingRef = useRef(false);
  if (isMiniDragging) {
    wasMiniDraggingRef.current = true;
  }
  const enterFrameCancelRef = useRef<(() => void) | null>(null);
  const hasModalShownRef = useRef(false);
  const isHeaderDraggingRef = useRef(false);
  const lastKnownProgressRef = useRef<{ position: number; duration: number }>({
    position: 0,
    duration: 0,
  });
  const handleCompactProgressSample = useCallback((position: number, duration: number) => {
    lastKnownProgressRef.current = { position, duration };
  }, []);
  const isMorphBusyRef = useMemo<React.MutableRefObject<boolean>>(
    () => ({
      get current() {
        return (
          isClosingRef.current ||
          isNativePanActiveRef.current ||
          isModalPanDraggingRef.current ||
          isHeaderDraggingRef.current ||
          isMiniDraggingRef.current ||
          Boolean(morphAnimRef?.current)
        );
      },
      set current(_: boolean) {},
    }),
    [morphAnimRef]
  );
  const defaultHeaderH =
    (Platform.OS === 'android' ? (StatusBar.currentHeight ?? 24) + 8 : 8) + 52 + 12;
  const defaultViewportH = Math.max(560, SCREEN_HEIGHT - defaultHeaderH);
  const defaultArtworkContainerH = Math.max(
    ARTWORK_BOX_SIZE + 24,
    defaultViewportH - 64 - 248
  );
  const defaultArtworkRelY = Math.max(
    12,
    Math.round((defaultArtworkContainerH - ARTWORK_BOX_SIZE) / 2)
  );
  const [measuredArtworkTop, setMeasuredArtworkTop] = useState<number | null>(null);
  const artworkLayoutMetricsRef = useRef<{
    scrollY: number | null;
    boxY: number | null;
  }>({ scrollY: null, boxY: null });
  const updateArtworkLayoutMetric = useCallback(
    (key: 'scrollY' | 'boxY', val: number) => {
      const m = artworkLayoutMetricsRef.current;
      if (m[key] === val) return;
      m[key] = val;
      if (m.scrollY !== null && m.boxY !== null) {
        const nextTop = Math.round(m.scrollY + m.boxY);
        if (nextTop > 0) {
          setMeasuredArtworkTop((prev) =>
            prev !== null && Math.abs(prev - nextTop) <= 1 ? prev : nextTop
          );
        }
      }
    },
    []
  );
  const morphArtworkTop = measuredArtworkTop ?? defaultHeaderH + defaultArtworkRelY;
  const swipeTranslateX = useRef(new Animated.Value(0)).current;
  const swipeFallbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const stopModalAnim = useCallback(() => {
    modalAnimTokenRef.current += 1;
    if (enterFrameCancelRef.current) {
      enterFrameCancelRef.current();
      enterFrameCancelRef.current = null;
    }
    const prevLocal = localModalAnimRef.current;
    localModalAnimRef.current = null;
    prevLocal?.stop();
    if (morphAnimRef) {
      const prevShared = morphAnimRef.current;
      morphAnimRef.current = null;
      if (prevShared && prevShared !== prevLocal) {
        prevShared.stop();
      }
    }
    setGenjutsuPlayerTransitionActive(false);
    return modalAnimTokenRef.current;
  }, [morphAnimRef]);

  const trackModalAnim = useCallback(
    (anim: Animated.CompositeAnimation) => {
      localModalAnimRef.current = anim;
      if (morphAnimRef) {
        morphAnimRef.current = anim;
      }
      setGenjutsuPlayerTransitionActive(true);
      return anim;
    },
    [morphAnimRef]
  );

  const clearSwipeFallbackTimer = React.useCallback(() => {
    if (swipeFallbackTimerRef.current) {
      clearTimeout(swipeFallbackTimerRef.current);
      swipeFallbackTimerRef.current = null;
    }
  }, []);

  const animateToExpanded = useCallback(() => {
    const token = stopModalAnim();
    const anim = settle(modalTranslateY, {
      toValue: 0,
      from: effectiveCollapseDistance,
      stiffness: PLAYER_OPEN_STIFFNESS,
    });
    trackModalAnim(anim);
    anim.start((result) => {
      if (modalAnimTokenRef.current !== token || localModalAnimRef.current !== anim) return;
      localModalAnimRef.current = null;
      if (morphAnimRef && morphAnimRef.current === anim) morphAnimRef.current = null;
      setGenjutsuPlayerTransitionActive(false);
      if (result?.finished !== false) {
        isClosingRef.current = false;
      }
    });
    return anim;
  }, [
    effectiveCollapseDistance,
    modalTranslateY,
    morphAnimRef,
    stopModalAnim,
    trackModalAnim,
  ]);

  const handleModalShow = useCallback(() => {
    hasModalShownRef.current = true;
    lastHandledMorphEpochRef.current = morphEpochRef.current;
    if (enterFrameCancelRef.current) {
      enterFrameCancelRef.current();
      enterFrameCancelRef.current = null;
    }
    if (isMiniDraggingRef.current) {
      modalTranslateY.setValue(0);
      enterFrameCancelRef.current = scheduleNextFrame(() => {
        enterFrameCancelRef.current = scheduleNextFrame(() => {
          enterFrameCancelRef.current = null;
          onModalWindowShow?.();
        });
      });
      return;
    }
    onModalWindowShow?.();
    enterFrameCancelRef.current = scheduleNextFrame(() => {
      enterFrameCancelRef.current = null;
      if (!isClosingRef.current && !isMiniDraggingRef.current) {
        animateToExpanded();
      }
    });
  }, [animateToExpanded, modalTranslateY, onModalWindowShow]);

  useEffect(() => {
    if (visible) {
      if (!morphTranslateY && !hasModalShownRef.current) {
        internalTranslateY.setValue(effectiveCollapseDistance);
      }
      clearSwipeFallbackTimer();
      clearProgrammaticScrollTimer();
      isProgrammaticScrollRef.current = false;
      isScrollGestureInFlightRef.current = false;
      isFingerDraggingScrollRef.current = false;
      swipeTranslateX.setValue(0);
      const hadScrollOffset = scrollYRef.current > 0;
      scrollYRef.current = 0;
      scrollYAnim.setValue(0);
      dismissDeltaTx.setValue(0);
      dismissDeltaTy.setValue(0);
      dismissDeltaScale.setValue(0);
      if (!isAtTopRef.current) {
        isAtTopRef.current = true;
        setIsAtTop(true);
      }
      if (isStickyHeaderActiveRef.current) {
        isStickyHeaderActiveRef.current = false;
        setIsStickyHeaderActive(false);
      }
      if (hadScrollOffset) {
        mainScrollRef.current?.scrollTo?.({ y: 0, animated: false });
      }
      isNativePanActiveRef.current = false;
      isModalPanDraggingRef.current = false;
      isHeaderDraggingRef.current = false;
      isClosingRef.current = false;
      isDismissingMenuRef.current = false;
      isDismissingQueueRef.current = false;
      setShowContextMenu(false);
      setIsLyricsExpanded(false);
      setIsArtistModalVisible(false);
      setActivePlayerTab('cover');
      setIsQueueSheetVisible(false);
      setIsEditingQueue(false);
      setOptimisticQueueMove((prev) => (prev ? null : prev));
      if (draggingQueueIdxRef.current !== null || activeQueueDragIdxSV.value !== -1) {
        resetQueueDrag();
      }
    } else {
      hasModalShownRef.current = false;
      wasMiniDraggingRef.current = false;
      lastHandledMorphEpochRef.current = 0;
      isNativePanActiveRef.current = false;
      isModalPanDraggingRef.current = false;
      isHeaderDraggingRef.current = false;
      isClosingRef.current = false;
      isScrollGestureInFlightRef.current = false;
      isFingerDraggingScrollRef.current = false;
      const hadScrollOffset = scrollYRef.current > 0;
      scrollYRef.current = 0;
      scrollYAnim.setValue(0);
      dismissDeltaTx.setValue(0);
      dismissDeltaTy.setValue(0);
      dismissDeltaScale.setValue(0);
      if (!isAtTopRef.current) {
        isAtTopRef.current = true;
        setIsAtTop(true);
      }
      if (isStickyHeaderActiveRef.current) {
        isStickyHeaderActiveRef.current = false;
        setIsStickyHeaderActive(false);
      }
      if (hadScrollOffset) {
        mainScrollRef.current?.scrollTo?.({ y: 0, animated: false });
      }
      stopModalAnim();
    }
  }, [
    clearSwipeFallbackTimer,
    effectiveCollapseDistance,
    internalTranslateY,
    morphTranslateY,
    stopModalAnim,
    visible,
  ]);

  useEffect(() => {
    if (
      visible &&
      !isMiniDragging &&
      morphEpoch > 0 &&
      morphEpoch !== lastHandledMorphEpochRef.current
    ) {
      isClosingRef.current = false;
      if (persistentMode) {
        lastHandledMorphEpochRef.current = morphEpoch;
        if (wasMiniDraggingRef.current) {
          wasMiniDraggingRef.current = false;
          modalTranslateY.setValue(0);
        } else if (!morphAnimRef?.current) {
          animateToExpanded();
        }
      } else if (hasModalShownRef.current) {
        lastHandledMorphEpochRef.current = morphEpoch;
        animateToExpanded();
      }
    }
  }, [animateToExpanded, isMiniDragging, modalTranslateY, morphEpoch, persistentMode, visible]);

  useEffect(
    () => () => {
      queueAutoScrollFrameCallback.setActive(false);
      clearSwipeFallbackTimer();
      clearProgrammaticScrollTimer();
      stopModalAnim();
    },
    [clearProgrammaticScrollTimer, clearSwipeFallbackTimer, queueAutoScrollFrameCallback, stopModalAnim]
  );

  const syncScrollThresholdStates = useCallback(
    (rawY: number) => {
      const y = Math.max(0, rawY || 0);
      scrollYRef.current = y;
      const nextAtTop = y <= 14;
      if (nextAtTop !== isAtTopRef.current) {
        isAtTopRef.current = nextAtTop;
        setIsAtTop(nextAtTop);
      }
      const nextStickyActive = y >= collapseScrollDistance * 0.85;
      if (nextStickyActive !== isStickyHeaderActiveRef.current) {
        isStickyHeaderActiveRef.current = nextStickyActive;
        setIsStickyHeaderActive(nextStickyActive);
      }
      if (isProgrammaticScrollRef.current && (y <= 2 || y >= collapseScrollDistance - 2)) {
        isProgrammaticScrollRef.current = false;
        clearProgrammaticScrollTimer();
      }
    },
    [clearProgrammaticScrollTimer, collapseScrollDistance]
  );
  syncScrollThresholdStatesRef.current = syncScrollThresholdStates;

  /**
   * Chamado a cada frame do scroll:
   * - Ao sair do topo (y > 8), desabilita isAtTop imediatamente (1 único flip) para que
   *   interromper uma subida com novo arraste para baixo NUNCA acione dismissPan.
   * - Ao voltar para o topo (y <= 1), só reabilita isAtTop depois que o dedo já foi levantado,
   *   garantindo parada limpa em scrollY=0 sem emendar em minimizar o modal.
   */
  const updateTopScrollState = useCallback(
    (rawY: number) => {
      const y = Math.max(0, rawY || 0);
      scrollYRef.current = y;
      if (y > 8 && isAtTopRef.current) {
        isAtTopRef.current = false;
        setIsAtTop(false);
      }
      // Fling vindo da lista de leitura (y > S) acopla no topo de Letras sem abrir o player inteiro sem querer
      if (
        dragStartedBelowCollapseRef.current &&
        !isFingerDraggingScrollRef.current &&
        !isStickyHeaderDraggingRef.current &&
        y <= collapseScrollDistance
      ) {
        dragStartedBelowCollapseRef.current = false;
        isScrollGestureInFlightRef.current = false;
        scrollYRef.current = collapseScrollDistance;
        mainScrollRef.current?.scrollTo?.({ y: collapseScrollDistance, animated: false });
        syncScrollThresholdStates(collapseScrollDistance);
        return;
      }
      if (!isScrollGestureInFlightRef.current) {
        syncScrollThresholdStates(y);
        return;
      }
      // Quando já passou completamente da zona de morph, liberar botões do sticky header é seguro (curva já está em clamp 1.0)
      if (y >= collapseScrollDistance + 16 && !isStickyHeaderActiveRef.current) {
        isStickyHeaderActiveRef.current = true;
        setIsStickyHeaderActive(true);
      } else if (y <= 1 && !isStickyHeaderDraggingRef.current) {
        if (isStickyHeaderActiveRef.current) {
          isStickyHeaderActiveRef.current = false;
          setIsStickyHeaderActive(false);
        }
        // Se o dedo já foi levantado (momentum bateu no teto y=0 no Android), restaura isAtTop com segurança
        if (!isFingerDraggingScrollRef.current && !isAtTopRef.current) {
          isScrollGestureInFlightRef.current = false;
          isAtTopRef.current = true;
          setIsAtTop(true);
        }
      }
    },
    [collapseScrollDistance, syncScrollThresholdStates]
  );

  const mainScrollOnEvent = useMemo(
    () =>
      Animated.event([{ nativeEvent: { contentOffset: { y: scrollYAnim } } }], {
        useNativeDriver: true,
        listener: (e: any) => {
          updateTopScrollState(e?.nativeEvent?.contentOffset?.y ?? 0);
        },
      }),
    [scrollYAnim, updateTopScrollState]
  );

  const handleScrubbingChange = useCallback((scrubbing: boolean) => {
    isScrubbingRef.current = scrubbing;
    setIsScrubbing(scrubbing);
  }, []);

  const expandedArtworkScale = isPlaying ? 1 : 0.95;

  const scrollCollapseInterpolations = useMemo(() => {
    const S = collapseScrollDistance;
    const startCenterX = SCREEN_WIDTH / 2;
    const startCenterY = morphArtworkTop + ARTWORK_BOX_SIZE / 2;

    // Escala full-bleed cobre 100% da largura sem recortar textos laterais da capa;
    // os cantos superiores ficam acima de y=0 e a base dissolve no véu ascendente (zero corte horizontal).
    const fullBleedScale = Math.max(
      expandedArtworkScale * 1.15,
      (SCREEN_WIDTH + 6) / Math.max(1, ARTWORK_BOX_SIZE)
    );
    const fullBleedSize = ARTWORK_BOX_SIZE * fullBleedScale;
    const fullBleedRadius = 16 * fullBleedScale;
    const fullBleedBottom = Math.min(
      SCREEN_WIDTH,
      Math.round(SCREEN_HEIGHT * 0.41),
      Math.floor(fullBleedSize - fullBleedRadius - 2)
    );
    const fullBleedCenterY = fullBleedBottom - fullBleedSize / 2;

    const stickyThumbScale = STICKY_THUMB_SIZE / ARTWORK_BOX_SIZE;
    const stickyThumbCenterX = 20 + STICKY_THUMB_SIZE / 2;
    const stickyThumbCenterY =
      stickyTopInset + (STICKY_HEADER_BAR_HEIGHT - STICKY_THUMB_SIZE) / 2 + STICKY_THUMB_SIZE / 2;

    // Ponto exato em que Título/Artista (~63px no topo de heroControlsArea) encosta na base da capa full-bleed
    const metadataTopRest = resolvedLyricsY - heroControlsHeight;
    const metadataBottomRest = metadataTopRest + 63;
    const tExpandEnd = Math.max(
      0.24,
      Math.min(0.36, (metadataBottomRest - fullBleedBottom) / Math.max(1, S))
    );
    const tShrinkStart = tExpandEnd + 0.05;
    const tControlsFadeStart = tExpandEnd + 0.11;
    const tControlsFadeEnd = tExpandEnd + 0.21;
    const tHeaderFadeStart = tExpandEnd + 0.06;
    const tMetaFadeStart = tExpandEnd + 0.09;
    // Handoff Layer A (zIndex 0) -> Layer B (zIndex 19) só ocorre quando Header, Título, Botões e Véu já estão 0% opacos
    const tHandoff = tExpandEnd + 0.22;
    const tScrimFadeEnd = Math.min(0.86, tExpandEnd + 0.30);

    // Curva C² contínua em 2 estágios (Expansão full-bleed 0..tExpandEnd -> breve ápice -> contração tShrinkStart..0.96)
    const buildExpandThenShrinkCurve = (vStart: number, vPeak: number, vEnd: number) => {
      const p1 = buildSmoothInterpolateConfig(S, vStart, vPeak, 0, tExpandEnd);
      const p2 = buildSmoothInterpolateConfig(S, vPeak, vEnd, tShrinkStart, 0.96);
      const p1EndIdx = p1.inputRange.findIndex((x) => x >= S * tExpandEnd - 0.001);
      const p2StartIdx = p2.inputRange.findIndex((x) => x >= S * tShrinkStart - 0.001);
      return {
        inputRange: [
          ...p1.inputRange.slice(0, p1EndIdx + 1),
          ...p2.inputRange.slice(p2StartIdx),
        ],
        outputRange: [
          ...p1.outputRange.slice(0, p1EndIdx + 1),
          ...p2.outputRange.slice(p2StartIdx),
        ],
        extrapolate: 'clamp' as const,
      };
    };

    const handoffFadeLead = Math.max(2, S * 0.008);
    const handoffY = S * tHandoff;
    const midDetentY = Math.round(S * tExpandEnd);

    const smootherstep = (u: number) => {
      const c = Math.max(0, Math.min(1, u));
      return c * c * c * (c * (c * 6 - 15) + 10);
    };
    const evaluateCoverPoseAtScroll = (rawY: number) => {
      const t = Math.max(0, Math.min(1, (rawY || 0) / Math.max(1, S)));
      if (t <= 0) {
        return { tx: 0, ty: 0, scale: expandedArtworkScale };
      }
      if (t <= tExpandEnd) {
        const u = smootherstep(t / Math.max(0.001, tExpandEnd));
        return {
          tx: 0,
          ty: (fullBleedCenterY - startCenterY) * u,
          scale: expandedArtworkScale + (fullBleedScale - expandedArtworkScale) * u,
        };
      }
      if (t <= tShrinkStart) {
        return {
          tx: 0,
          ty: fullBleedCenterY - startCenterY,
          scale: fullBleedScale,
        };
      }
      const u = smootherstep((t - tShrinkStart) / Math.max(0.001, 0.96 - tShrinkStart));
      return {
        tx: (stickyThumbCenterX - startCenterX) * u,
        ty:
          fullBleedCenterY -
          startCenterY +
          (stickyThumbCenterY - fullBleedCenterY) * u,
        scale: fullBleedScale + (stickyThumbScale - fullBleedScale) * u,
      };
    };

    return {
      collapseDistance: S,
      midDetentY,
      tExpandEnd,
      tShrinkStart,
      tHandoff,
      evaluateCoverPoseAtScroll,
      // Overlap opaco (1.0 garantido em ao menos 1 camada em todo y >= 0: zero flash/escurecimento)
      inScrollArtworkFade: scrollYAnim.interpolate({
        inputRange: [-100, 0, 0.5, 1, S],
        outputRange: [1, 1, 1, 0, 0],
        extrapolate: 'clamp',
      }),
      // Layer A (zIndex 0, atrás do Header e do Título/Artista): ativa do início até tHandoff
      backdropArtworkOpacity: scrollYAnim.interpolate({
        inputRange: [-100, 0, 0.5, handoffY, handoffY + handoffFadeLead],
        outputRange: [0, 0, 1, 1, 0],
        extrapolate: 'clamp',
      }),
      // Layer B (zIndex 19, acima do Sticky Header e dos cards): assume exatamente em tHandoff
      scrollArtworkOpacity: scrollYAnim.interpolate({
        inputRange: [-100, 0, handoffY - handoffFadeLead, handoffY, S],
        outputRange: [0, 0, 0, 1, 1],
        extrapolate: 'clamp',
      }),
      // Scrim superior leve compartilhado por Layer A e Layer B (contraste do header no full-bleed)
      artworkScrimOpacity: scrollYAnim.interpolate({
        inputRange: [0, S * 0.06, S * tExpandEnd, S * tShrinkStart, S * tScrimFadeEnd],
        outputRange: [0, 0, 1, 1, 0],
        extrapolate: 'clamp',
      }),
      // Superfície uniforme na cor dominante que nasce no Frame 1 e permanece ativa em toda a leitura (Frames 1->6)
      readingSurfaceOpacity: scrollYAnim.interpolate({
        inputRange: [0, S * 0.04, S * tExpandEnd],
        outputRange: [0, 0, 1],
        extrapolate: 'clamp',
      }),
      // Degradê inferior colado dentro da Layer A (funde 100% a base da capa em dominantBgColor sem cortar os botões)
      artworkBottomScrimOpacity: scrollYAnim.interpolate({
        inputRange: [0, S * 0.14, S * tExpandEnd, S * tMetaFadeStart, handoffY],
        outputRange: [0, 0, 1, 1, 0],
        extrapolate: 'clamp',
      }),
      scrollArtworkScale: scrollYAnim.interpolate(
        buildExpandThenShrinkCurve(expandedArtworkScale, fullBleedScale, stickyThumbScale)
      ),
      scrollArtworkTranslateX: scrollYAnim.interpolate(
        buildSmoothInterpolateConfig(S, 0, stickyThumbCenterX - startCenterX, tShrinkStart, 0.96)
      ),
      scrollArtworkTranslateY: scrollYAnim.interpolate(
        buildExpandThenShrinkCurve(0, fullBleedCenterY - startCenterY, stickyThumbCenterY - startCenterY)
      ),
      topHeaderScrollOpacity: scrollYAnim.interpolate({
        inputRange: [0, S * tHeaderFadeStart, handoffY],
        outputRange: [1, 1, 0],
        extrapolate: 'clamp',
      }),
      // Fundo circular translúcido nos botões superiores apenas quando a capa passa por trás (0 no repouso)
      headerBtnBackdropOpacity: scrollYAnim.interpolate({
        inputRange: [0, S * 0.12, S * 0.24],
        outputRange: [0, 0, 1],
        extrapolate: 'clamp',
      }),
      // Texto central "TOCANDO AGORA / Sonary" some quando a capa sobe em full-bleed (mantendo apenas os 2 botões laterais)
      headerCenterScrollOpacity: scrollYAnim.interpolate({
        inputRange: [0, S * 0.06, S * 0.2],
        outputRange: [1, 1, 0],
        extrapolate: 'clamp',
      }),
      // Scrubber + 5 botões + Info/Fila permanecem 100% opacos no estágio do meio e dissolvem juntos na entrada da retração
      transportControlsScrollOpacity: scrollYAnim.interpolate({
        inputRange: [0, S * tControlsFadeStart, S * tControlsFadeEnd],
        outputRange: [1, 1, 0],
        extrapolate: 'clamp',
      }),
      // Título/Artista sobe sobre o gradiente escuro da capa em 100% e dissolve antes de tHandoff
      heroMetadataScrollOpacity: scrollYAnim.interpolate({
        inputRange: [0, S * tMetaFadeStart, handoffY],
        outputRange: [1, 1, 0],
        extrapolate: 'clamp',
      }),
      stickyBarSurfaceOpacity: scrollYAnim.interpolate({
        inputRange: [S * 0.66, S * 0.88],
        outputRange: [0, 1],
        extrapolate: 'clamp',
      }),
      stickyBarContentOpacity: scrollYAnim.interpolate({
        inputRange: [S * 0.76, S * 0.96],
        outputRange: [0, 1],
        extrapolate: 'clamp',
      }),
      stickyBarMetaTranslateX: scrollYAnim.interpolate(
        buildSmoothInterpolateConfig(S, 16, 0, 0.74, 0.96)
      ),
      // Folha arredondada estilo bottom-sheet: acompanha 1:1 o bloco Letras/Artista ao descer (S - y) e estaciona em 0 ao acoplar no topo (y >= S)
      sheetTopTranslateY: scrollYAnim.interpolate({
        inputRange: [0, S],
        outputRange: [S, 0],
        extrapolate: 'clamp',
      }),
      sheetRiseOpacity: scrollYAnim.interpolate({
        inputRange: [0, S * (tExpandEnd + 0.08), S * Math.min(0.76, tExpandEnd + 0.24)],
        outputRange: [0, 0, 1],
        extrapolate: 'clamp',
      }),
      sheetDockedCornerOpacity: scrollYAnim.interpolate({
        inputRange: [S * 0.92, S],
        outputRange: [0, 1],
        extrapolate: 'clamp',
      }),
    };
  }, [
    collapseScrollDistance,
    expandedArtworkScale,
    heroControlsHeight,
    morphArtworkTop,
    resolvedLyricsY,
    scrollYAnim,
    stickyTopInset,
  ]);

  const midDetentY = scrollCollapseInterpolations.midDetentY;

  const snapHeroScrollIfStationary = useCallback(
    (rawY: number) => {
      const y = Math.max(0, rawY || 0);
      if (isProgrammaticScrollRef.current) return;
      if (y <= 4 || y >= collapseScrollDistance - 4) return;
      if (Math.abs(y - midDetentY) <= 4) return;
      const targetY =
        y < midDetentY * 0.5
          ? 0
          : y < (midDetentY + collapseScrollDistance) * 0.5
            ? midDetentY
            : collapseScrollDistance;
      markProgrammaticScroll();
      mainScrollRef.current?.scrollTo?.({ y: targetY, animated: true });
    },
    [collapseScrollDistance, markProgrammaticScroll, midDetentY]
  );

  const smoothScrollToY = useCallback(
    (targetY: number, fromYOverride?: number) => {
      const clampedTarget = Math.max(0, Math.round(targetY));
      const startY = Math.max(
        0,
        fromYOverride !== undefined ? fromYOverride : scrollYRef.current
      );
      const delta = clampedTarget - startY;
      if (Math.abs(delta) < 1) {
        scrollYRef.current = clampedTarget;
        mainScrollRef.current?.scrollTo?.({ y: clampedTarget, animated: false });
        syncScrollThresholdStates(clampedTarget);
        return;
      }
      // Usa o OverScroller nativo do Android (100% UI Thread em 120Hz) sem flipped prematuro no Frame 0
      markProgrammaticScroll(clampedTarget);
      mainScrollRef.current?.scrollTo?.({ y: clampedTarget, animated: true });
      if (typeof requestAnimationFrame !== 'function') {
        scrollYRef.current = clampedTarget;
        syncScrollThresholdStates(clampedTarget);
      }
    },
    [markProgrammaticScroll, syncScrollThresholdStates]
  );

  const scrollBackToHeroTop = useCallback(() => {
    setActivePlayerTab('cover');
    const startY = Math.min(scrollYRef.current, collapseScrollDistance);
    if (scrollYRef.current > collapseScrollDistance) {
      scrollYRef.current = startY;
      mainScrollRef.current?.scrollTo?.({ y: startY, animated: false });
    }
    smoothScrollToY(0, startY);
  }, [collapseScrollDistance, smoothScrollToY]);

  const handleStickyHeaderPanMove = useCallback(
    (evt: any) => {
      if (!isStickyHeaderDraggingRef.current) return;
      const dy = Math.max(0, evt?.nativeEvent?.translationY ?? 0);
      const nextY = Math.max(
        0,
        Math.min(collapseScrollDistance, stickyDragStartYRef.current - dy)
      );
      stickyDragLastYRef.current = nextY;
      scrollYRef.current = nextY;
      mainScrollRef.current?.scrollTo?.({ y: nextY, animated: false });
    },
    [collapseScrollDistance]
  );

  const handleStickyHeaderPanStateChange = useCallback(
    (evt: any) => {
      const state = evt?.nativeEvent?.state;
      if (state === GestureState.ACTIVE) {
        clearProgrammaticScrollTimer();
        isProgrammaticScrollRef.current = false;
        isStickyHeaderDraggingRef.current = true;
        isScrollGestureInFlightRef.current = true;
        isFingerDraggingScrollRef.current = true;
        const anchorY = Math.min(scrollYRef.current, collapseScrollDistance);
        stickyDragStartYRef.current = anchorY;
        const dy = Math.max(0, evt?.nativeEvent?.translationY ?? 0);
        const nextY = Math.max(0, Math.min(collapseScrollDistance, anchorY - dy));
        stickyDragLastYRef.current = nextY;
        scrollYRef.current = nextY;
        mainScrollRef.current?.scrollTo?.({ y: nextY, animated: false });
        return;
      }
      if (
        state === GestureState.END ||
        state === GestureState.CANCELLED ||
        state === GestureState.FAILED
      ) {
        if (!isStickyHeaderDraggingRef.current) return;
        isStickyHeaderDraggingRef.current = false;
        isFingerDraggingScrollRef.current = false;
        isScrollGestureInFlightRef.current = false;
        const dy = Math.max(0, evt?.nativeEvent?.translationY ?? 0);
        const vy = evt?.nativeEvent?.velocityY ?? 0;
        const currentY = Math.max(
          0,
          Math.min(collapseScrollDistance, stickyDragStartYRef.current - dy)
        );
        stickyDragLastYRef.current = currentY;

        let targetY: number;
        if (vy >= 750) {
          targetY = 0;
        } else if (vy >= 260) {
          targetY =
            currentY > midDetentY + 12 && currentY > collapseScrollDistance * 0.45
              ? midDetentY
              : 0;
        } else if (vy <= -260) {
          targetY = currentY < midDetentY - 12 ? midDetentY : collapseScrollDistance;
        } else {
          targetY =
            currentY < midDetentY * 0.5
              ? 0
              : currentY < (midDetentY + collapseScrollDistance) * 0.5
                ? midDetentY
                : collapseScrollDistance;
        }

        if (targetY === 0) {
          setActivePlayerTab('cover');
        }
        smoothScrollToY(targetY, currentY);
      }
    },
    [
      clearProgrammaticScrollTimer,
      collapseScrollDistance,
      midDetentY,
      smoothScrollToY,
    ]
  );

  const morphInterpolations = useMemo(() => {
    const D = effectiveCollapseDistance;
    const navH = effectiveNavBarHeight;
    const maxModalY = Math.max(D + 1, SCREEN_HEIGHT);
    const startCenterX = SCREEN_WIDTH / 2;
    const startCenterY = morphArtworkTop + ARTWORK_BOX_SIZE / 2;
    const targetCenterX = 28;
    const targetCenterY = 28;
    const targetScale = 40 / ARTWORK_BOX_SIZE;

    return {
      clipY: modalTranslateY.interpolate({
        inputRange: [0, D],
        outputRange: [0, -navH],
        extrapolate: 'clamp',
      }),
      innerTranslateY: modalTranslateY.interpolate({
        inputRange: [-500, 0, D, maxModalY],
        outputRange: [-75, 0, D + navH, maxModalY + navH],
        extrapolate: 'clamp',
      }),
      expandedControlsOpacity: modalTranslateY.interpolate({
        inputRange: [0, D * 0.35],
        outputRange: [1, 0],
        extrapolate: 'clamp',
      }),
      // Sempre há uma camada opaca atrás da barra: o corpo só some sob a superfície já opaca, e ela só
      // some nos últimos pontos, com o fundo da barra já opaco. Senão a lista aparece através do player
      sheetBodyOpacity: modalTranslateY.interpolate({
        inputRange: [0, D * 0.8, D * 0.9],
        outputRange: [1, 1, 0],
        extrapolate: 'clamp',
      }),
      morphSurfaceOpacity: modalTranslateY.interpolate({
        inputRange: [D * 0.15, D * 0.75, D - MORPH_SURFACE_FADE_DISTANCE, D],
        outputRange: [0, 1, 1, 0],
        extrapolate: 'clamp',
      }),
      miniBarSurfaceOpacity: modalTranslateY.interpolate({
        inputRange: [D * 0.8, D * 0.9],
        outputRange: [0, 1],
        extrapolate: 'clamp',
      }),
      miniBarOpacity: modalTranslateY.interpolate({
        inputRange: [D * 0.65, D],
        outputRange: [0, 1],
        extrapolate: 'clamp',
      }),
      miniMetaTranslateX: modalTranslateY.interpolate({
        inputRange: [D * 0.65, D],
        outputRange: [76, 0],
        extrapolate: 'clamp',
      }),
      miniProgressOpacity: modalTranslateY.interpolate({
        inputRange: [D * 0.94, D],
        outputRange: [0, 1],
        extrapolate: 'clamp',
      }),
      // Overlap opaco na chegada em y=0: inScroll sobe para 1.0 (2.5px -> 0.6px) oculto atrás de morph=1.0,
      // e só então morph desliga (< 0.12px) — elimina o vale Porter-Duff de 75% (0.5 + 0.5*0.5) e upload tardio de textura
      inScrollArtworkFade: modalTranslateY.interpolate({
        inputRange: [-500, 0, 0.6, 2.5, D],
        outputRange: [1, 1, 1, 0, 0],
        extrapolate: 'clamp',
      }),
      morphArtworkOpacity: modalTranslateY.interpolate({
        inputRange: [-500, 0, 0.04, 0.12, D],
        outputRange: [0, 0, 0, 1, 1],
        extrapolate: 'clamp',
      }),
      morphArtworkTranslateX: modalTranslateY.interpolate({
        inputRange: [0, D],
        outputRange: [0, targetCenterX - startCenterX],
        extrapolate: 'clamp',
      }),
      morphArtworkTranslateY: modalTranslateY.interpolate({
        inputRange: [0, D],
        outputRange: [0, targetCenterY - startCenterY],
        extrapolate: 'clamp',
      }),
      morphArtworkScale: modalTranslateY.interpolate({
        inputRange: [0, D],
        outputRange: [expandedArtworkScale, targetScale],
        extrapolate: 'clamp',
      }),
    };
  }, [effectiveCollapseDistance, effectiveNavBarHeight, expandedArtworkScale, modalTranslateY, morphArtworkTop]);

  const morphArtworkComposed = useMemo(
    () => ({
      translateX: Animated.add(morphInterpolations.morphArtworkTranslateX, dismissDeltaTx),
      translateY: Animated.add(morphInterpolations.morphArtworkTranslateY, dismissDeltaTy),
      scale: Animated.add(morphInterpolations.morphArtworkScale, dismissDeltaScale),
    }),
    [
      dismissDeltaScale,
      dismissDeltaTx,
      dismissDeltaTy,
      morphInterpolations.morphArtworkScale,
      morphInterpolations.morphArtworkTranslateX,
      morphInterpolations.morphArtworkTranslateY,
    ]
  );

  const dismissGestureEvent = useMemo(
    () =>
      Animated.event([{ nativeEvent: { translationY: modalTranslateY } }], {
        useNativeDriver: true,
      }),
    [modalTranslateY]
  );

  const horizontalGestureEvent = useMemo(
    () =>
      Animated.event([{ nativeEvent: { translationX: swipeTranslateX } }], {
        useNativeDriver: true,
      }),
    [swipeTranslateX]
  );

  const updateDragTranslate = React.useCallback(
    (dy: number) => {
      isClosingRef.current = false;
      stopModalAnim();
      if (dy > 0) {
        modalTranslateY.setValue(dy);
      } else {
        modalTranslateY.setValue(dy * 0.15);
      }
    },
    [modalTranslateY, stopModalAnim]
  );

  const resetDragTranslate = React.useCallback((gesture?: SheetGesture) => {
    isClosingRef.current = false;
    const token = stopModalAnim();
    dismissDeltaTx.setValue(0);
    dismissDeltaTy.setValue(0);
    dismissDeltaScale.setValue(0);
    const anim = settle(modalTranslateY, {
      toValue: 0,
      from: gesture?.from ?? 0,
      velocity: gesture?.velocity,
      stiffness: PLAYER_GESTURE_STIFFNESS,
    });
    trackModalAnim(anim);
    anim.start(() => {
      if (modalAnimTokenRef.current !== token || localModalAnimRef.current !== anim) return;
      localModalAnimRef.current = null;
      if (morphAnimRef && morphAnimRef.current === anim) morphAnimRef.current = null;
      setGenjutsuPlayerTransitionActive(false);
    });
  }, [modalTranslateY, morphAnimRef, stopModalAnim, trackModalAnim]);

  // O 1º argumento é ignorado: este callback também é passado direto a `onPress`
  const closeWithSlide = React.useCallback((_event?: unknown, gesture?: SheetGesture) => {
    if (isClosingRef.current) return;
    isClosingRef.current = true;
    const stiffness = gesture ? PLAYER_GESTURE_STIFFNESS : PLAYER_CLOSE_STIFFNESS;
    const token = stopModalAnim();
    const startEpoch = morphEpochRef.current;
    const targetY = morphTranslateY ? effectiveCollapseDistance : SCREEN_HEIGHT;
    const hasScrollOffset = scrollYRef.current > 2;
    const from = gesture?.from ?? 0;
    const velocity = gesture?.velocity ?? 0;
    // Os desvios da capa percorrem a própria distância na mesma proporção do player
    const settleDelta = (value: Animated.Value, delta: number, rest: number) =>
      settle(value, {
        toValue: 0,
        from: delta,
        velocity: -delta * (velocity / Math.max(1, targetY - from)),
        stiffness,
        rest,
      });
    const deltaAnims: Animated.CompositeAnimation[] = [];
    if (hasScrollOffset) {
      const pose = scrollCollapseInterpolations.evaluateCoverPoseAtScroll(scrollYRef.current);
      dismissDeltaTx.setValue(pose.tx);
      dismissDeltaTy.setValue(pose.ty);
      const deltaScale = pose.scale - expandedArtworkScale;
      dismissDeltaScale.setValue(deltaScale);
      deltaAnims.push(
        settleDelta(dismissDeltaTx, pose.tx, 0.5),
        settleDelta(dismissDeltaTy, pose.ty, 0.5),
        settleDelta(dismissDeltaScale, deltaScale, 0.002)
      );
    } else {
      dismissDeltaTx.setValue(0);
      dismissDeltaTy.setValue(0);
      dismissDeltaScale.setValue(0);
    }
    const baseAnim = settle(modalTranslateY, {
      toValue: targetY,
      from,
      velocity,
      stiffness,
      rest: 1,
    });
    const anim = hasScrollOffset ? Animated.parallel([baseAnim, ...deltaAnims]) : baseAnim;
    trackModalAnim(anim);
    anim.start((result) => {
      if (
        modalAnimTokenRef.current !== token ||
        localModalAnimRef.current !== anim ||
        morphEpochRef.current !== startEpoch
      ) {
        return;
      }
      localModalAnimRef.current = null;
      if (morphAnimRef && morphAnimRef.current === anim) morphAnimRef.current = null;
      setGenjutsuPlayerTransitionActive(false);
      isClosingRef.current = false;
      if (result?.finished !== false) {
        onClose();
        if (!morphTranslateY) {
          modalTranslateY.setValue(0);
        }
      }
    });
  }, [
    dismissDeltaScale,
    dismissDeltaTx,
    dismissDeltaTy,
    effectiveCollapseDistance,
    expandedArtworkScale,
    modalTranslateY,
    morphAnimRef,
    morphTranslateY,
    onClose,
    scrollCollapseInterpolations,
    stopModalAnim,
    trackModalAnim,
  ]);

  const openLyricsFullscreen = useCallback(() => {
    lyricsOverlayAnim.stopAnimation?.();
    lyricsOverlayAnim.setValue(0);
    setIsLyricsExpanded(true);
    Animated.timing(lyricsOverlayAnim, {
      toValue: 1,
      duration: 180,
      easing: getEaseOutCubic(Easing),
      useNativeDriver: true,
    }).start();
  }, [lyricsOverlayAnim]);

  const closeLyricsFullscreen = useCallback(() => {
    lyricsOverlayAnim.stopAnimation?.();
    Animated.timing(lyricsOverlayAnim, {
      toValue: 0,
      duration: 140,
      easing: getEaseOutCubic(Easing),
      useNativeDriver: true,
    }).start(() => {
      setIsLyricsExpanded(false);
    });
  }, [lyricsOverlayAnim]);

  const handleModalRequestClose = React.useCallback(() => {
    if (isArtistModalVisible) {
      setIsArtistModalVisible(false);
      return;
    }
    if (isArtistPickerVisible) {
      dismissArtistPickerSheet();
      return;
    }
    if (showContextMenu) {
      dismissMenuSheet();
      return;
    }
    if (isQueueSheetVisible) {
      if (isEditingQueue) {
        setIsEditingQueue(false);
      } else {
        dismissQueueSheet();
      }
      return;
    }
    if (isLyricsExpanded) {
      closeLyricsFullscreen();
      return;
    }
    closeWithSlide();
  }, [
    isArtistModalVisible,
    isArtistPickerVisible,
    showContextMenu,
    isQueueSheetVisible,
    isEditingQueue,
    isLyricsExpanded,
    closeLyricsFullscreen,
    closeWithSlide,
  ]);

  useEffect(() => {
    if (!persistentMode || !effectiveModalActive || !track) return;
    if (typeof BackHandler?.addEventListener !== 'function') return;
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      handleModalRequestClose();
      return true;
    });
    return () => {
      sub?.remove?.();
    };
  }, [effectiveModalActive, handleModalRequestClose, persistentMode, track]);

  const finishDragTranslate = React.useCallback(
    (dy: number, vyPerMs: number) => {
      if (dy > 64 || vyPerMs > 0.3 || (dy > 24 && vyPerMs > 0.15)) {
        closeWithSlide(undefined, { from: Math.max(0, dy), velocity: vyPerMs * 1000 });
      } else {
        resetDragTranslate({
          from: dy > 0 ? dy : dy * 0.15,
          velocity: dy > 0 ? vyPerMs * 1000 : 0,
        });
      }
    },
    [closeWithSlide, resetDragTranslate]
  );

  const resetHorizontalSwipe = React.useCallback(() => {
    clearSwipeFallbackTimer();
    Animated.spring(swipeTranslateX, {
      toValue: 0,
      bounciness: 6,
      useNativeDriver: true,
    }).start();
  }, [clearSwipeFallbackTimer, swipeTranslateX]);

  const finishHorizontalSwipe = React.useCallback(
    (dx: number, vxPerMs: number) => {
      const isSwipeNext = dx < -65 || (vxPerMs < -0.35 && dx < -20);
      const isSwipePrev = dx > 65 || (vxPerMs > 0.35 && dx > 20);
      const hasNextTarget = displayedQueueRef.current.length > 0;
      const hasPrevTarget = Boolean(previousTrack);

      if (isSwipeNext && !hasNextTarget) {
        resetHorizontalSwipe();
        return;
      }

      if (isSwipePrev && !hasPrevTarget) {
        onSkipPrevious(true);
        resetHorizontalSwipe();
        return;
      }

      if (isSwipeNext || isSwipePrev) {
        clearSwipeFallbackTimer();
        const exitX = isSwipeNext ? -SCREEN_WIDTH : SCREEN_WIDTH;
        Animated.timing(swipeTranslateX, {
          toValue: exitX,
          duration: theme.transitions.toastMs,
          easing: sheetEaseOut,
          useNativeDriver: true,
        }).start(({ finished }) => {
          if (!finished) return;
          // Hold swipeTranslateX at exitX so adjacent artwork stays centered until `track.id` updates
          swipeFallbackTimerRef.current = setTimeout(() => {
            swipeFallbackTimerRef.current = null;
            resetHorizontalSwipe();
          }, 450);
          if (typeof (swipeFallbackTimerRef.current as any)?.unref === 'function') {
            (swipeFallbackTimerRef.current as any).unref();
          }
          if (isSwipeNext) {
            onSkipNext();
          } else {
            onSkipPrevious(true);
          }
        });
      } else {
        resetHorizontalSwipe();
      }
    },
    [
      clearSwipeFallbackTimer,
      onSkipNext,
      onSkipPrevious,
      previousTrack,
      resetHorizontalSwipe,
      swipeTranslateX,
    ]
  );

  // PanResponder para gesto de arrastar para baixo e recolher o player quando no topo da tela
  // (Desativado no runtime real onde PanGestureHandler nativo do RNGH gerencia o gesto na UI thread sem competir)
  const isRngHandlerAttached = persistentMode && typeof requestAnimationFrame === 'function';
  const modalPanResponder = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => false,
        onStartShouldSetPanResponderCapture: () => false,
        onMoveShouldSetPanResponder: (_, gestureState) => {
          return (
            !isRngHandlerAttached &&
            !isNativePanActiveRef.current &&
            !isScrubbingRef.current &&
            !showContextMenu &&
            !isQueueSheetVisible &&
            !isArtistPickerVisible &&
            !isLyricsExpanded &&
            !isArtistModalVisible &&
            scrollYRef.current <= 14 &&
            gestureState.dy > 8 &&
            Math.abs(gestureState.dy) > Math.abs(gestureState.dx) * 1.15
          );
        },
        onPanResponderGrant: () => {
          isModalPanDraggingRef.current = true;
        },
        onPanResponderMove: (_, gestureState) => {
          if (!isNativePanActiveRef.current) {
            isModalPanDraggingRef.current = true;
            updateDragTranslate(gestureState.dy);
          }
        },
        onPanResponderRelease: (_, gestureState) => {
          isModalPanDraggingRef.current = false;
          if (!isNativePanActiveRef.current) {
            finishDragTranslate(gestureState.dy, gestureState.vy);
          }
        },
        onPanResponderTerminate: (_, gestureState) => {
          const wasDragging = isModalPanDraggingRef.current;
          isModalPanDraggingRef.current = false;
          if (!isNativePanActiveRef.current) {
            if (
              wasDragging &&
              gestureState &&
              (gestureState.dy > 64 ||
                gestureState.vy > 0.3 ||
                (gestureState.dy > 24 && gestureState.vy > 0.15))
            ) {
              closeWithSlide();
            } else {
              resetDragTranslate();
            }
          }
        },
      }),
    [
      isRngHandlerAttached,
      showContextMenu,
      isQueueSheetVisible,
      isArtistPickerVisible,
      isLyricsExpanded,
      isArtistModalVisible,
      updateDragTranslate,
      finishDragTranslate,
      closeWithSlide,
      resetDragTranslate,
    ]
  );

  // PanResponder dedicado para a barra superior (header), permitindo arrastar a partir de qualquer ponto
  const headerPanResponder = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => true,
        onStartShouldSetPanResponderCapture: () => false,
        onMoveShouldSetPanResponder: (_, gestureState) => {
          return (
            !isRngHandlerAttached &&
            !isNativePanActiveRef.current &&
            !showContextMenu &&
            !isQueueSheetVisible &&
            !isArtistPickerVisible &&
            !isLyricsExpanded &&
            !isArtistModalVisible &&
            scrollYRef.current <= 14 &&
            gestureState.dy > 4 &&
            Math.abs(gestureState.dy) > Math.abs(gestureState.dx)
          );
        },
        onMoveShouldSetPanResponderCapture: (_, gestureState) => {
          return (
            !isRngHandlerAttached &&
            !isNativePanActiveRef.current &&
            !showContextMenu &&
            !isQueueSheetVisible &&
            !isArtistPickerVisible &&
            !isLyricsExpanded &&
            !isArtistModalVisible &&
            gestureState.dy > 8 &&
            Math.abs(gestureState.dy) > Math.abs(gestureState.dx) * 1.2
          );
        },
        onPanResponderGrant: () => {
          isHeaderDraggingRef.current = false;
        },
        onPanResponderMove: (_, gestureState) => {
          if (
            !isNativePanActiveRef.current &&
            (isHeaderDraggingRef.current || Math.abs(gestureState.dy) > 4)
          ) {
            isHeaderDraggingRef.current = true;
            updateDragTranslate(gestureState.dy);
          }
        },
        onPanResponderRelease: (_, gestureState) => {
          const wasDragging = isHeaderDraggingRef.current;
          isHeaderDraggingRef.current = false;
          if (!isNativePanActiveRef.current && wasDragging) {
            finishDragTranslate(gestureState.dy, gestureState.vy);
          }
        },
        onPanResponderTerminate: (_, gestureState) => {
          const wasDragging = isHeaderDraggingRef.current;
          isHeaderDraggingRef.current = false;
          if (!isNativePanActiveRef.current && wasDragging) {
            if (
              gestureState &&
              (gestureState.dy > 64 ||
                gestureState.vy > 0.3 ||
                (gestureState.dy > 24 && gestureState.vy > 0.15))
            ) {
              closeWithSlide();
            } else {
              resetDragTranslate();
            }
          }
        },
        onPanResponderTerminationRequest: () => false,
      }),
    [
      isRngHandlerAttached,
      showContextMenu,
      isQueueSheetVisible,
      isArtistPickerVisible,
      isLyricsExpanded,
      isArtistModalVisible,
      updateDragTranslate,
      finishDragTranslate,
      closeWithSlide,
      resetDragTranslate,
    ]
  );

  const loadLyrics = React.useCallback(
    (forceRefresh: boolean = false) => {
      if (!track?.title || !track?.artist || isLocalDeviceTrackId(track?.id)) {
        setLyricsPayload(null);
        setIsLoadingLyrics(false);
        return () => { };
      }
      let isCancelled = false;
      setIsLoadingLyrics(true);
      getTrackLyrics(
        track.id || `${track.title}::${track.artist}`,
        track.title,
        track.artist,
        track.duration,
        forceRefresh
      )
        .then((result) => {
          if (!isCancelled) {
            setLyricsPayload(result);
            setIsLoadingLyrics(false);
          }
        })
        .catch(() => {
          if (!isCancelled) {
            setLyricsPayload(null);
            setIsLoadingLyrics(false);
          }
        });
      return () => {
        isCancelled = true;
      };
    },
    [track?.id, track?.title, track?.artist, track?.duration]
  );

  useEffect(() => {
    return loadLyrics(false);
  }, [loadLyrics]);

  const validTrackArtists = useMemo<TrackArtistCredit[]>(() => {
    if (!Array.isArray(trackArtists) || trackArtists.length === 0) return [];
    const seen = new Set<string>();
    const list: TrackArtistCredit[] = [];
    for (const credit of trackArtists) {
      const name = (credit?.name || '').trim();
      if (!name || isGenericArtistName(name)) continue;
      const key = `${name.toLowerCase()}::${credit.id || ''}`;
      if (seen.has(key)) continue;
      seen.add(key);
      list.push({ name, ...(credit.id ? { id: credit.id } : {}) });
    }
    return list;
  }, [trackArtists]);

  const primaryTrackArtistCredit = validTrackArtists[0];

  const resolvedTrackMeta = useMemo(
    () => extractTrackMetadata(track?.title, track?.artist),
    [track?.title, track?.artist]
  );

  const currentTrackArtistKey = `${track?.id || ''}::${track?.title || ''}::${track?.artist || ''}::${primaryTrackArtistCredit?.id || primaryTrackArtistCredit?.name || ''}`;

  const artistCandidates = useMemo(
    () => getTrackArtistCandidates(track?.title, track?.artist),
    [track?.title, track?.artist]
  );

  const currentArtistEntry =
    resolvedArtistState && resolvedArtistState.trackKey === currentTrackArtistKey
      ? resolvedArtistState
      : null;
  const artistProfile = currentArtistEntry?.profile ?? null;
  const effectiveArtistName =
    currentArtistEntry?.artistName ||
    primaryTrackArtistCredit?.name ||
    resolvedTrackMeta.primaryArtist ||
    track?.artist ||
    'Artista';
  const canOpenArtistProfile = Boolean(
    effectiveArtistName && !isGenericArtistName(effectiveArtistName)
  );

  const selectableArtists = useMemo<TrackArtistCredit[]>(() => {
    if (validTrackArtists.length >= 2) {
      return validTrackArtists;
    }
    if (validTrackArtists.length === 1) {
      return [];
    }
    // Fallback para faixas legadas/restauradas sem trackArtists estruturado:
    // só oferece seletor quando a resolução confirmou que o texto completo não é um único artista/dupla (ex: "Kehlani e COLORS" -> "Kehlani")
    const rawArtist = (track?.artist || '').trim();
    if (!rawArtist || !artistProfile?.channelId) return [];
    const parts = splitArtistCollaborators(rawArtist);
    if (parts.length < 2) return [];
    const resolvedNorm = (artistProfile.name || effectiveArtistName || '').trim().toLowerCase();
    if (!resolvedNorm || resolvedNorm === rawArtist.toLowerCase()) {
      return [];
    }
    return parts.map((name) => ({
      name,
      ...(name.toLowerCase() === resolvedNorm ? { id: artistProfile.channelId } : {}),
    }));
  }, [validTrackArtists, track?.artist, artistProfile?.channelId, artistProfile?.name, effectiveArtistName]);

  useEffect(() => {
    setIsArtistPickerVisible(false);
    setSelectedPickerArtist(null);
    setIsArtistBioExpanded(false);
  }, [track?.id, effectiveModalActive]);

  // Fotos do seletor: mesmo cache e resolvedor dos "Artistas favoritos" da tela Buscar
  const [pickerAvatars, setPickerAvatars] = useState<Record<string, string>>({});
  useEffect(() => {
    if (!isArtistPickerVisible || selectableArtists.length < 2) return;
    let isCancelled = false;
    const targets = selectableArtists.map((credit) => ({
      key: normalizeArtistKey(credit.name),
      name: credit.name,
      channelId: credit.id,
      avatarUrl: '',
      score: 0,
    }));
    const apply = (items: { key: string; avatarUrl?: string }[]) => {
      if (isCancelled) return;
      const found = items.filter((item) => item.avatarUrl);
      if (found.length === 0) return;
      setPickerAvatars((prev) => ({
        ...prev,
        ...Object.fromEntries(found.map((item) => [item.key, item.avatarUrl as string])),
      }));
    };
    (async () => {
      try {
        const cache = await getCachedArtistAvatars();
        if (isCancelled) return;
        apply(targets.map(({ key }) => ({ key, avatarUrl: cache[key]?.avatarUrl })));
        apply(await resolveFavoriteArtistAvatars(targets));
      } catch {
        // Sem foto: mantém o ícone genérico
      }
    })();
    return () => {
      isCancelled = true;
    };
  }, [isArtistPickerVisible, selectableArtists]);

  const openArtistCredit = useCallback(
    (credit: TrackArtistCredit) => {
      const targetName = (credit.name || '').trim();
      if (!targetName || isGenericArtistName(targetName)) return;
      const matchesPreloaded = Boolean(
        artistProfile &&
          ((credit.id && artistProfile.channelId && credit.id === artistProfile.channelId) ||
            targetName.toLowerCase() === (artistProfile.name || '').trim().toLowerCase() ||
            targetName.toLowerCase() === effectiveArtistName.trim().toLowerCase())
      );
      setIsArtistPickerVisible(false);
      if (onOpenArtistProfile) {
        onClose();
        onOpenArtistProfile({
          artistName: targetName,
          channelId: credit.id || (matchesPreloaded ? artistProfile?.channelId : undefined),
          initialProfile: matchesPreloaded ? artistProfile : null,
        });
      } else {
        setSelectedPickerArtist({
          name: targetName,
          id: credit.id || (matchesPreloaded ? artistProfile?.channelId : undefined),
        });
        setIsArtistModalVisible(true);
      }
    },
    [artistProfile, effectiveArtistName, onOpenArtistProfile, onClose]
  );

  // Busca automática de faixas relacionadas (isolada do perfil do artista para não cancelar fetches em voo)
  const lastFetchedRelatedTrackIdRef = useRef<string | null>(null);
  const lastFetchedArtistTrackKeyRef = useRef<string | null>(null);

  useEffect(() => {
    const trackId = track?.id;
    if (!trackId || relatedTracks || lastFetchedRelatedTrackIdRef.current === trackId) {
      return;
    }
    // Sem fonte pronta a busca falharia; o efeito roda de novo quando ela conectar
    if (onlineContentStatus !== 'ready') {
      setFetchedRelatedTracks([]);
      setIsFetchingRelated(onlineContentStatus === 'loading');
      return;
    }

    let isCancelled = false;
    let completed = false;
    lastFetchedRelatedTrackIdRef.current = trackId;
    setIsFetchingRelated(true);
    getRelatedTracks(trackId, track.title, track.artist)
      .then((res) => {
        if (!isCancelled) {
          completed = true;
          setFetchedRelatedTracks(res || []);
          setIsFetchingRelated(false);
        }
      })
      .catch(() => {
        if (!isCancelled) {
          lastFetchedRelatedTrackIdRef.current = null;
          setFetchedRelatedTracks([]);
          setIsFetchingRelated(false);
        }
      });

    return () => {
      isCancelled = true;
      if (!completed && lastFetchedRelatedTrackIdRef.current === trackId) {
        lastFetchedRelatedTrackIdRef.current = null;
      }
    };
  }, [track?.id, track?.title, track?.artist, relatedTracks, onlineContentStatus]);

  // Pré-carregamento e resolução estrita do perfil do artista (cacheado por trackKey)
  useEffect(() => {
    let isCancelled = false;
    if (!primaryTrackArtistCredit && artistCandidates.length === 0) {
      lastFetchedArtistTrackKeyRef.current = null;
      setResolvedArtistState(null);
      return;
    }

    if (lastFetchedArtistTrackKeyRef.current === currentTrackArtistKey) {
      return;
    }
    if (onlineContentStatus !== 'ready') {
      return;
    }

    lastFetchedArtistTrackKeyRef.current = currentTrackArtistKey;
    let completed = false;

    (async () => {
      try {
        if (primaryTrackArtistCredit) {
          const directProf = await getArtistProfile(
            primaryTrackArtistCredit.name,
            primaryTrackArtistCredit.id
          );
          if (isCancelled) return;
          if (directProf?.channelId || artistCandidates.length === 0) {
            completed = true;
            setResolvedArtistState({
              trackKey: currentTrackArtistKey,
              artistName: directProf?.name || primaryTrackArtistCredit.name,
              profile: directProf,
            });
            return;
          }
        }

        const firstName = artistCandidates[0];
        const firstProf = await getArtistProfile(firstName);
        if (isCancelled) return;

        if (firstProf?.channelId || artistCandidates.length === 1) {
          completed = true;
          setResolvedArtistState({
            trackKey: currentTrackArtistKey,
            artistName: firstProf?.channelId && firstProf.name ? firstProf.name : firstName,
            profile: firstProf,
          });
          return;
        }

        let fallbackNonVerified: { name: string; profile: ArtistProfile } | null = null;
        const rawCleaned = normalizeArtistLabel(track?.artist);

        for (let i = 1; i < artistCandidates.length; i += 1) {
          const candName = artistCandidates[i];
          try {
            const altProf = await getArtistProfile(candName);
            if (isCancelled) return;
            if (altProf?.channelId) {
              completed = true;
              setResolvedArtistState({
                trackKey: currentTrackArtistKey,
                artistName: candName,
                profile: altProf,
              });
              return;
            }
            if (
              rawCleaned &&
              candName.toLowerCase() === rawCleaned.toLowerCase() &&
              altProf
            ) {
              fallbackNonVerified = { name: candName, profile: altProf };
            }
          } catch {
            // tenta próximo candidato
          }
        }

        const fallbackArtistName = fallbackNonVerified?.name || rawCleaned || firstName;
        const fallbackProfile =
          fallbackNonVerified?.profile ||
          (fallbackArtistName.toLowerCase() === firstName.toLowerCase() ? firstProf : null);

        completed = true;
        setResolvedArtistState({
          trackKey: currentTrackArtistKey,
          artistName: fallbackArtistName,
          profile: fallbackProfile,
        });
      } catch {
        if (!isCancelled) {
          lastFetchedArtistTrackKeyRef.current = null;
          setResolvedArtistState(null);
        }
      }
    })();

    return () => {
      isCancelled = true;
      if (!completed && lastFetchedArtistTrackKeyRef.current === currentTrackArtistKey) {
        lastFetchedArtistTrackKeyRef.current = null;
      }
    };
  }, [
    currentTrackArtistKey,
    artistCandidates,
    primaryTrackArtistCredit,
    track?.artist,
    onlineContentStatus,
  ]);

  const effectiveRelatedTracks = useMemo(() => {
    if (relatedTracks && relatedTracks.length > 0) return relatedTracks;
    return fetchedRelatedTracks;
  }, [relatedTracks, fetchedRelatedTracks]);

  // Animação de escala com curva Spring física fluida
  const scaleAnim = useRef(new Animated.Value(isPlaying ? 1.0 : 0.95)).current;

  useEffect(() => {
    Animated.spring(scaleAnim, {
      toValue: isPlaying ? 1.0 : 0.95,
      useNativeDriver: true,
      damping: 16,
      mass: 1,
      stiffness: 130,
    }).start();
  }, [isPlaying]);

  const effectiveDuration =
    track?.duration && track.duration > 0 ? track.duration : 0;

  const handleLyricsToggleExpand = useCallback(() => {
    if (isLyricsExpanded) {
      closeLyricsFullscreen();
    } else {
      openLyricsFullscreen();
    }
  }, [isLyricsExpanded, openLyricsFullscreen, closeLyricsFullscreen]);

  const handleLyricsHeaderPress = useCallback(() => {
    scrollToSection('lyrics');
  }, [scrollToSection]);

  const handleLyricsRetry = useCallback(() => {
    loadLyrics(true);
  }, [loadLyrics]);

  const belowFoldOffsetYRef = useRef<number | null>(null);
  const artistLocalYRef = useRef<number | null>(null);

  const syncRelatedCardPosition = useCallback(() => {
    const parentY = belowFoldOffsetYRef.current;
    const localY = artistLocalYRef.current;
    if (parentY === null || localY === null || parentY <= 200) return;
    const absY = parentY + localY;
    setCardPositions((prev) => (prev.related === absY ? prev : { ...prev, related: absY }));
  }, []);

  const handleLyricsCardLayout = useCallback(
    (y: number) => {
      belowFoldOffsetYRef.current = y;
      setCardPositions((prev) => (prev.lyrics === y ? prev : { ...prev, lyrics: y }));
      syncRelatedCardPosition();
    },
    [syncRelatedCardPosition]
  );

  const handleArtistSectionLayout = useCallback(
    (localY: number) => {
      artistLocalYRef.current = localY;
      syncRelatedCardPosition();
    },
    [syncRelatedCardPosition]
  );

  const handleToggleArtistBio = useCallback(() => {
    setIsArtistBioExpanded((prev) => !prev);
  }, []);

  const handleOpenArtistFromSection = useCallback(() => {
    openArtistCredit({
      name: artistProfile?.name || effectiveArtistName,
      id: artistProfile?.channelId || primaryTrackArtistCredit?.id,
    });
  }, [artistProfile?.channelId, artistProfile?.name, effectiveArtistName, openArtistCredit, primaryTrackArtistCredit?.id]);

  const handleStartTrackRadioPress = useCallback(() => {
    if (onStartTrackRadio) {
      onStartTrackRadio();
    } else {
      onTogglePlay();
    }
  }, [onStartTrackRadio, onTogglePlay]);

  const handleStartArtistRadioPress = useCallback(() => {
    if (onStartArtistRadio) {
      onStartArtistRadio(effectiveArtistName, artistProfile?.channelId);
    } else {
      onTogglePlay();
    }
  }, [artistProfile?.channelId, effectiveArtistName, onStartArtistRadio, onTogglePlay]);

  const fallbackDominantBgColor = useMemo(
    () =>
      getDominantTrackColor(
        typeof track?.artwork === 'string' ? track.artwork : undefined,
        track?.id,
        track?.title
      ),
    [track?.artwork, track?.id, track?.title]
  );
  const dominantBgColor = useArtworkMiniPlayerColor(
    typeof track?.artwork === 'string' ? track.artwork : null,
    fallbackDominantBgColor
  );
  // Tom escuro da cor predominante para a folha de leitura e tom ainda mais profundo para a barra fixa do topo
  const readingBgColor = useMemo(() => darkenHexColor(dominantBgColor, 0.50, 8), [dominantBgColor]);
  const stickyHeaderBgColor = useMemo(() => darkenHexColor(dominantBgColor, 0.26, 4), [dominantBgColor]);

  useLayoutEffect(() => {
    clearSwipeFallbackTimer();
    swipeTranslateX.setValue(0);
  }, [clearSwipeFallbackTimer, swipeTranslateX, track?.id]);

  const trackArtworkUri = typeof track?.artwork === 'string' && track.artwork ? track.artwork : undefined;
  const trackArtworkSource = useMemo(
    () => (trackArtworkUri ? { uri: trackArtworkUri } : undefined),
    [trackArtworkUri]
  );

  if (!track || (!visible && !persistentMode)) return null;

  const ambientColor = 'rgba(255, 255, 255, 0.06)';
  const nextTrack = displayedQueue.length > 0 ? displayedQueue[0] : null;

  const renderArtworkVisual = (targetTrack: Track | null | undefined, isCurrent: boolean) => {
    const artworkUri = typeof targetTrack?.artwork === 'string' ? targetTrack.artwork : undefined;
    const isLocalTrack = isLocalDeviceTrackId(targetTrack?.id ? String(targetTrack.id) : undefined);
    const hasLetterboxBars =
      !isLocalTrack &&
      (hasLetterboxArtwork(artworkUri) ||
        Boolean(artworkUri && artworkLoadState[artworkUri]?.letterbox));
    const isPendingReveal =
      !isLocalTrack &&
      Boolean(artworkUri) &&
      !isArtworkAspectRatioKnown(artworkUri) &&
      !artworkLoadState[artworkUri!]?.loaded;
    const resolvedSource =
      isCurrent && trackArtworkSource ? trackArtworkSource : artworkUri ? { uri: artworkUri } : undefined;

    return resolvedSource ? (
      <Image
        key={targetTrack?.id}
        source={resolvedSource}
        fadeDuration={0}
        style={[
          styles.artwork,
          hasLetterboxBars && styles.artworkLetterboxCrop,
          isPendingReveal && styles.artworkPendingReveal,
        ]}
        resizeMode="cover"
        onLoad={(e) =>
          handleArtworkLoad(artworkUri, targetTrack?.id ? String(targetTrack.id) : undefined, e)
        }
        accessible={isCurrent}
        accessibilityRole={isCurrent ? 'image' : undefined}
        accessibilityLabel={
          isCurrent ? `Capa do álbum de ${targetTrack?.title || 'música'}` : undefined
        }
      />
    ) : (
      <View style={styles.artworkFallback}>
        <Music2 color="#555555" size={64} />
      </View>
    );
  };

  const renderModalInnerContent = (isInlinePreview: boolean) => {
    const RootWrapper = isInlinePreview || persistentMode ? View : GestureHandlerRootView;
    const attachRefs = !isInlinePreview;
    const allowPointers = persistentMode ? effectiveModalActive : !isInlinePreview;
    const renderScrollArtworkLayerContent = (keyPrefix: string, includeBottomBlend: boolean = false) => (
      <>
        {track.artwork ? (
          <Image
            key={`${keyPrefix}-${track.id}`}
            source={{
              uri: typeof track.artwork === 'string' ? track.artwork : undefined,
            }}
            fadeDuration={0}
            style={[
              styles.artwork,
              !isLocalDeviceTrackId(track?.id ? String(track.id) : undefined) &&
                (hasLetterboxArtwork(
                  typeof track.artwork === 'string' ? track.artwork : null
                ) ||
                  Boolean(
                    typeof track.artwork === 'string' &&
                      artworkLoadState[track.artwork]?.letterbox
                  )) &&
                styles.artworkLetterboxCrop,
              !isLocalDeviceTrackId(track?.id ? String(track.id) : undefined) &&
                typeof track.artwork === 'string' &&
                !isArtworkAspectRatioKnown(track.artwork) &&
                !artworkLoadState[track.artwork]?.loaded &&
                styles.artworkPendingReveal,
            ]}
            resizeMode="cover"
            onLoad={(e) =>
              handleArtworkLoad(
                typeof track.artwork === 'string' ? track.artwork : undefined,
                track?.id ? String(track.id) : undefined,
                e
              )
            }
            accessible={false}
          />
        ) : (
          <View style={styles.artworkFallback}>
            <Music2 color="#555555" size={64} />
          </View>
        )}
        <Animated.View
          pointerEvents="none"
          style={[
            StyleSheet.absoluteFillObject,
            { opacity: scrollCollapseInterpolations.artworkScrimOpacity },
          ]}
        >
          <LinearGradient
            colors={['rgba(0, 0, 0, 0.44)', 'rgba(0, 0, 0, 0.14)', 'rgba(0, 0, 0, 0)']}
            locations={[0, 0.55, 1]}
            style={styles.scrollArtworkTopScrim}
          />
        </Animated.View>
        {includeBottomBlend && (
          <Animated.View
            pointerEvents="none"
            testID="player-scroll-bottom-blend"
            style={[
              styles.scrollArtworkBottomBlend,
              { opacity: scrollCollapseInterpolations.artworkBottomScrimOpacity },
            ]}
          >
            <LinearGradient
              colors={[
                hexToRgba(readingBgColor, 0),
                hexToRgba(readingBgColor, 0.24),
                hexToRgba(readingBgColor, 0.60),
                hexToRgba(readingBgColor, 0.92),
                readingBgColor,
              ]}
              locations={[0, 0.28, 0.58, 0.82, 1]}
              style={StyleSheet.absoluteFillObject}
            />
          </Animated.View>
        )}
      </>
    );
    return (
      <RootWrapper pointerEvents={allowPointers ? 'auto' : 'none'} style={{ flex: 1 }}>
        <View style={styles.safeContainer}>
          <PanGestureHandler
            ref={attachRefs ? dismissPanRef : undefined}
            testID="player-dismiss-pan"
            enabled={
              attachRefs &&
              effectiveModalActive &&
              !isMiniDragging &&
              isAtTop &&
              !showContextMenu &&
              !isQueueSheetVisible &&
              !isArtistPickerVisible &&
              !isLyricsExpanded &&
              !isArtistModalVisible &&
              !isScrubbing
            }
            activeOffsetY={10}
            failOffsetY={-5}
            failOffsetX={[-28, 28]}
            shouldCancelWhenOutside={false}
            simultaneousHandlers={horizontalPanRef}
            waitFor={scrubberPanRef}
            onGestureEvent={dismissGestureEvent}
            onHandlerStateChange={(evt: any) => {
              const { state, oldState, translationY = 0, velocityY = 0 } = evt.nativeEvent;
              if (state === GestureState.ACTIVE) {
                if (scrollYRef.current > 14) {
                  isNativePanActiveRef.current = false;
                  resetDragTranslate();
                  return;
                }
                isClosingRef.current = false;
                stopModalAnim();
                isNativePanActiveRef.current = true;
                modalTranslateY.setValue(Math.max(0, translationY));
              } else if (
                state === GestureState.END &&
                oldState === GestureState.ACTIVE
              ) {
                isNativePanActiveRef.current = false;
                if (translationY > 0) {
                  modalTranslateY.setValue(translationY);
                }
                finishDragTranslate(translationY, velocityY / 1000);
              } else if (
                state === GestureState.CANCELLED ||
                state === GestureState.FAILED
              ) {
                const wasActive = oldState === GestureState.ACTIVE && isNativePanActiveRef.current;
                isNativePanActiveRef.current = false;
                if (wasActive) {
                  if (translationY > 0) {
                    modalTranslateY.setValue(translationY);
                  }
                  finishDragTranslate(translationY, velocityY / 1000);
                }
              }
            }}
          >
            <Animated.View
              style={[
                styles.clipWrapper,
                {
                  transform: [{ translateY: morphInterpolations.clipY }],
                },
              ]}
            >
              <Animated.View
                style={[
                  styles.modalContentWrapper,
                  {
                    transform: [{ translateY: morphInterpolations.innerTranslateY }],
                  },
                ]}
                {...modalPanResponder.panHandlers}
                testID="now-playing-modal-content"
                accessibilityLabel="Player em tela cheia - arraste para baixo para recolher"
              >
                <Animated.View
                  pointerEvents="none"
                  renderToHardwareTextureAndroid={true}
                  style={[
                    StyleSheet.absoluteFillObject,
                    {
                      backgroundColor: '#050505',
                      opacity: morphInterpolations.sheetBodyOpacity,
                    },
                  ]}
                >
                  <AmbientGlowBackground
                    artworkUri={typeof track.artwork === 'string' ? track.artwork : null}
                  />
                </Animated.View>
                {/* Superfície de leitura e folha estilo bottom-sheet (fora do FBO HW do Skia para não invalidar a textura no scroll) */}
                <Animated.View
                  pointerEvents="none"
                  accessible={false}
                  style={[
                    StyleSheet.absoluteFillObject,
                    { opacity: morphInterpolations.sheetBodyOpacity },
                  ]}
                >
                  {/* Fundo uniforme escurecido na cor dominante (mantém continuidade durante scroll e ao minimizar do meio) */}
                  <Animated.View
                    pointerEvents="none"
                    accessible={false}
                    testID="player-scroll-reading-surface"
                    style={[
                      StyleSheet.absoluteFillObject,
                      {
                        backgroundColor: readingBgColor,
                        opacity: scrollCollapseInterpolations.readingSurfaceOpacity,
                      },
                    ]}
                  />
                  <Animated.View
                    pointerEvents="none"
                    style={[
                      StyleSheet.absoluteFillObject,
                      {
                        backgroundColor: stickyHeaderBgColor,
                        opacity: scrollCollapseInterpolations.sheetRiseOpacity,
                      },
                    ]}
                  />
                  <Animated.View
                    pointerEvents="none"
                    testID="sheet-rising-surface"
                    style={{
                      position: 'absolute',
                      top: stickyHeaderTotalHeight,
                      left: 0,
                      right: 0,
                      bottom: 0,
                      borderTopLeftRadius: 20,
                      borderTopRightRadius: 20,
                      backgroundColor: readingBgColor,
                      opacity: scrollCollapseInterpolations.sheetRiseOpacity,
                      transform: [{ translateY: scrollCollapseInterpolations.sheetTopTranslateY }],
                    }}
                  />
                </Animated.View>
                <Animated.View
                  pointerEvents="none"
                  testID="player-morph-surface"
                  style={[
                    StyleSheet.absoluteFillObject,
                    {
                      backgroundColor: dominantBgColor,
                      opacity: morphInterpolations.morphSurfaceOpacity,
                    },
                  ]}
                />
                <Animated.View
                  pointerEvents="none"
                  accessible={false}
                  testID="player-morph-artwork"
                  style={[
                    styles.morphArtworkOverlay,
                    {
                      top: morphArtworkTop,
                      left: (SCREEN_WIDTH - ARTWORK_BOX_SIZE) / 2,
                      opacity: morphInterpolations.morphArtworkOpacity,
                      transform: [
                        { translateX: morphArtworkComposed.translateX },
                        { translateY: morphArtworkComposed.translateY },
                        { scale: morphArtworkComposed.scale },
                      ],
                    },
                  ]}
                >
                  {trackArtworkSource ? (
                    <Image
                      key={`morph-${track.id}`}
                      source={trackArtworkSource}
                      fadeDuration={0}
                      style={[
                        styles.artwork,
                        !isLocalDeviceTrackId(track?.id ? String(track.id) : undefined) &&
                          (hasLetterboxArtwork(
                            typeof track.artwork === 'string' ? track.artwork : null
                          ) ||
                            Boolean(
                              typeof track.artwork === 'string' &&
                                artworkLoadState[track.artwork]?.letterbox
                            )) &&
                          styles.artworkLetterboxCrop,
                        !isLocalDeviceTrackId(track?.id ? String(track.id) : undefined) &&
                          typeof track.artwork === 'string' &&
                          !isArtworkAspectRatioKnown(track.artwork) &&
                          !artworkLoadState[track.artwork]?.loaded &&
                          styles.artworkPendingReveal,
                      ]}
                      resizeMode="cover"
                      onLoad={(e) =>
                        handleArtworkLoad(
                          typeof track.artwork === 'string' ? track.artwork : undefined,
                          track?.id ? String(track.id) : undefined,
                          e
                        )
                      }
                      accessible={false}
                    />
                  ) : (
                    <View style={styles.artworkFallback}>
                      <Music2 color="#555555" size={64} />
                    </View>
                  )}
                </Animated.View>

                {/* Layer A (zIndex 0, atrás do Header e do Título/Artista): capa full-bleed (Frames 1->3) */}
                <Animated.View
                  pointerEvents="none"
                  accessible={false}
                  style={[
                    StyleSheet.absoluteFillObject,
                    { opacity: morphInterpolations.inScrollArtworkFade, zIndex: 0 },
                  ]}
                >
                  <Animated.View
                    pointerEvents="none"
                    accessible={false}
                    testID="player-scroll-backdrop-artwork"
                    style={[
                      styles.scrollArtworkOverlay,
                      {
                        top: morphArtworkTop,
                        left: (SCREEN_WIDTH - ARTWORK_BOX_SIZE) / 2,
                        opacity: scrollCollapseInterpolations.backdropArtworkOpacity,
                        transform: [
                          { translateX: scrollCollapseInterpolations.scrollArtworkTranslateX },
                          { translateY: scrollCollapseInterpolations.scrollArtworkTranslateY },
                          { scale: scrollCollapseInterpolations.scrollArtworkScale },
                        ],
                      },
                    ]}
                  >
                    {renderScrollArtworkLayerContent('scroll-backdrop', true)}
                  </Animated.View>
                </Animated.View>

          <SafeAreaView style={[styles.safeContainer, { zIndex: 1 }]}>
          <PanGestureHandler
            ref={attachRefs ? horizontalPanRef : undefined}
            testID="player-horizontal-pan"
            enabled={attachRefs && isAtTop && !showContextMenu && !isQueueSheetVisible && !isArtistPickerVisible && !isLyricsExpanded && !isArtistModalVisible && !isScrubbing}
            activeOffsetX={[-15, 15]}
            failOffsetY={[-12, 12]}
            simultaneousHandlers={dismissPanRef}
            waitFor={scrubberPanRef}
            onGestureEvent={horizontalGestureEvent}
            onHandlerStateChange={(evt: any) => {
              const { state, oldState, translationX = 0, velocityX = 0 } = evt?.nativeEvent ?? {};
              if (state === GestureState.ACTIVE) {
                swipeTranslateX.setValue(Math.max(-SCREEN_WIDTH * 0.85, Math.min(SCREEN_WIDTH * 0.85, translationX)));
              } else if (state === GestureState.END && oldState === GestureState.ACTIVE) {
                finishHorizontalSwipe(translationX, velocityX / 1000);
              } else if ((state === GestureState.CANCELLED || state === GestureState.FAILED) && oldState === GestureState.ACTIVE) {
                resetHorizontalSwipe();
              }
            }}
          >
          <Animated.View style={styles.container}>
                    <Animated.View
                      testID="hero-top-header"
                      pointerEvents={isStickyHeaderActive ? 'none' : 'box-none'}
                      style={[
                        styles.headerOverlayWrapper,
                        { opacity: scrollCollapseInterpolations.topHeaderScrollOpacity },
                      ]}
                      onLayout={(e) => {
                        const h = Math.round(e.nativeEvent.layout.height);
                        if (!isInlinePreview && h > 32) {
                          updateArtworkLayoutMetric('scrollY', h);
                          if (Math.abs(h - headerLayoutHeight) > 1) {
                            setHeaderLayoutHeight(h);
                          }
                        }
                      }}
                    >
                    <Animated.View
                      style={[
                        styles.header,
                        { opacity: morphInterpolations.expandedControlsOpacity },
                      ]}
                      {...headerPanResponder.panHandlers}
                      accessibilityRole="toolbar"
                      accessibilityLabel="Barra superior do player - arraste para baixo para recolher"
                    >
                      <TouchableOpacity
                        style={styles.minimizeButton}
                        onPress={closeWithSlide}
                        hitSlop={{ top: 12, bottom: 12, left: 12, right: 12 }}
                        accessibilityRole="button"
                        accessibilityLabel="Minimizar player"
                      >
                        <Animated.View
                          pointerEvents="none"
                          testID="hero-minimize-btn-backdrop"
                          style={[
                            styles.headerCornerBtnBackdrop,
                            { opacity: scrollCollapseInterpolations.headerBtnBackdropOpacity },
                          ]}
                        />
                        <ChevronDown color="#FFFFFF" size={28} />
                      </TouchableOpacity>

                      <Animated.View
                        testID="hero-header-center"
                        style={[
                          styles.headerCenter,
                          { opacity: scrollCollapseInterpolations.headerCenterScrollOpacity },
                        ]}
                        pointerEvents="none"
                      >
                        <Text style={styles.headerSubtitle}>TOCANDO AGORA</Text>
                        <Text style={styles.headerTitle} numberOfLines={1}>
                          {track.album || 'Sonary'}
                        </Text>
                      </Animated.View>

                      <TouchableOpacity
                        style={styles.headerAction}
                        onPress={openMenuSheet}
                        hitSlop={{ top: 12, bottom: 12, left: 12, right: 12 }}
                        accessibilityRole="button"
                        accessibilityLabel="Mais opções"
                      >
                        <Animated.View
                          pointerEvents="none"
                          testID="hero-more-btn-backdrop"
                          style={[
                            styles.headerCornerBtnBackdrop,
                            { opacity: scrollCollapseInterpolations.headerBtnBackdropOpacity },
                          ]}
                        />
                        <MoreVertical color={showContextMenu ? '#FFFFFF' : '#AAAAAA'} size={24} />
                      </TouchableOpacity>
                    </Animated.View>
                    </Animated.View>

                    {/* ScrollView Nativo de 60/120Hz (NativeViewGestureHandler + Animated.ScrollView direto no RCTScrollView) */}
                    <NativeViewGestureHandler
                      waitFor={attachRefs ? [dismissPanRef, horizontalPanRef] : undefined}
                    >
                    <Animated.ScrollView
                      ref={attachRefs ? mainScrollRef : undefined}
                      bounces={false}
                      overScrollMode="never"
                      decelerationRate="normal"
                      snapToOffsets={
                        isStickyHeaderActive
                          ? undefined
                          : [0, midDetentY, collapseScrollDistance]
                      }
                      snapToStart={!isStickyHeaderActive}
                      snapToEnd={false}
                      disableIntervalMomentum={!isStickyHeaderActive}
                      style={styles.mainScrollView}
                      contentContainerStyle={[
                        styles.mainScrollContent,
                        bottomInset > 0 && {
                          paddingBottom: (Platform.OS === 'ios' ? 50 : 36) + bottomInset,
                        },
                        { minHeight: minScrollContentHeight },
                      ]}
                      showsVerticalScrollIndicator={false}
                      scrollEventThrottle={16}
                      onScroll={mainScrollOnEvent}
                      onScrollBeginDrag={(e: any) => {
                        clearProgrammaticScrollTimer();
                        isProgrammaticScrollRef.current = false;
                        isScrollGestureInFlightRef.current = true;
                        isFingerDraggingScrollRef.current = true;
                        const y = Math.max(0, e?.nativeEvent?.contentOffset?.y ?? 0);
                        dragStartedBelowCollapseRef.current = y > collapseScrollDistance + 8;
                        scrollYRef.current = y;
                        if (y > 4 && isAtTopRef.current) {
                          isAtTopRef.current = false;
                          setIsAtTop(false);
                        }
                      }}
                      onScrollEndDrag={(e: any) => {
                        const y = Math.max(0, e?.nativeEvent?.contentOffset?.y ?? 0);
                        const vy = e?.nativeEvent?.velocity?.y ?? 0;
                        isFingerDraggingScrollRef.current = false;
                        if ((y > 4 || vy > 0.05) && isAtTopRef.current) {
                          isAtTopRef.current = false;
                          setIsAtTop(false);
                        }
                        if (Math.abs(vy) < 0.08 || (y <= 1 && vy <= 0)) {
                          dragStartedBelowCollapseRef.current = false;
                          isScrollGestureInFlightRef.current = false;
                          syncScrollThresholdStates(y);
                          snapHeroScrollIfStationary(y);
                        }
                      }}
                      onMomentumScrollEnd={(e: any) => {
                        const y = Math.max(0, e?.nativeEvent?.contentOffset?.y ?? 0);
                        dragStartedBelowCollapseRef.current = false;
                        isFingerDraggingScrollRef.current = false;
                        isScrollGestureInFlightRef.current = false;
                        syncScrollThresholdStates(y);
                        snapHeroScrollIfStationary(y);
                      }}
                      onLayout={(e) => {
                        const { height: h } = e.nativeEvent.layout;
                        const bodyH = h - headerLayoutHeight;
                        if (bodyH > 400 && Math.abs(bodyH - viewportHeight) > 10) {
                          setViewportHeight(bodyH);
                        }
                      }}
                    >
                      <View pointerEvents="none" style={{ height: headerLayoutHeight }} />
                      {/* 1. SEÇÃO HERO DO PLAYER (Layout ergonômico: thumb zone inferior) */}
                      <View style={[styles.heroSection, { minHeight: viewportHeight - lyricsPeekHeight }]}>
                        {/* Capa expansiva em carrossel: revela capa anterior/próxima ao arrastar */}
                        <View style={styles.artworkContainer}>
                          {(!persistentMode || effectiveModalActive || isMiniDragging) && previousTrack && (
                            <Animated.View
                              pointerEvents="none"
                              style={[
                                styles.artworkWrapper,
                                styles.adjacentArtworkWrapper,
                                {
                                  opacity: swipeTranslateX.interpolate({
                                    inputRange: [0, 1, SCREEN_WIDTH],
                                    outputRange: [0, 0.9, 1],
                                    extrapolate: 'clamp',
                                  }),
                                  transform: [
                                    {
                                      translateX: swipeTranslateX.interpolate({
                                        inputRange: [-SCREEN_WIDTH, 0, SCREEN_WIDTH],
                                        outputRange: [-SCREEN_WIDTH, -SCREEN_WIDTH, 0],
                                        extrapolate: 'clamp',
                                      }),
                                    },
                                  ],
                                },
                              ]}
                            >
                              {renderArtworkVisual(previousTrack, false)}
                            </Animated.View>
                          )}

                          {(!persistentMode || effectiveModalActive || isMiniDragging) && nextTrack && (
                            <Animated.View
                              pointerEvents="none"
                              style={[
                                styles.artworkWrapper,
                                styles.adjacentArtworkWrapper,
                                {
                                  opacity: swipeTranslateX.interpolate({
                                    inputRange: [-SCREEN_WIDTH, -1, 0],
                                    outputRange: [1, 0.9, 0],
                                    extrapolate: 'clamp',
                                  }),
                                  transform: [
                                    {
                                      translateX: swipeTranslateX.interpolate({
                                        inputRange: [-SCREEN_WIDTH, 0, SCREEN_WIDTH],
                                        outputRange: [0, SCREEN_WIDTH, SCREEN_WIDTH],
                                        extrapolate: 'clamp',
                                      }),
                                    },
                                  ],
                                },
                              ]}
                            >
                              {renderArtworkVisual(nextTrack, false)}
                            </Animated.View>
                          )}

                          <Animated.View
                            style={{ opacity: morphInterpolations.inScrollArtworkFade }}
                            onLayout={(e) => {
                              if (!isInlinePreview) {
                                updateArtworkLayoutMetric('boxY', e.nativeEvent.layout.y);
                              }
                            }}
                          >
                            <Animated.View
                              style={{ opacity: scrollCollapseInterpolations.inScrollArtworkFade }}
                            >
                              <Animated.View
                                style={[
                                  styles.artworkWrapper,
                                  {
                                    opacity: swipeTranslateX.interpolate({
                                      inputRange: [-SCREEN_WIDTH * 0.5, 0, SCREEN_WIDTH * 0.5],
                                      outputRange: [0.45, 1, 0.45],
                                      extrapolate: 'clamp',
                                    }),
                                    transform: [{ scale: scaleAnim }, { translateX: swipeTranslateX }],
                                  },
                                ]}
                              >
                                {renderArtworkVisual(track, true)}
                              </Animated.View>
                            </Animated.View>
                          </Animated.View>
                        </View>

                        {/* Bloco de Controles aproximado da parte inferior (Thumb Zone natural — 1:1 com scroll, sem invadir Letras) */}
                        <Animated.View
                          style={[
                            styles.heroControlsArea,
                            { opacity: morphInterpolations.expandedControlsOpacity },
                          ]}
                          onLayout={(e) => {
                            const h = Math.round(e.nativeEvent.layout.height);
                            if (!isInlinePreview && h > 160 && Math.abs(h - heroControlsHeight) > 2) {
                              setHeroControlsHeight(h);
                            }
                          }}
                        >
                          {/* Metadados da Faixa: Título com Chevron, Artista e Botão de Favoritar */}
                          <Animated.View
                            testID="hero-metadata-row"
                            pointerEvents={isStickyHeaderActive ? 'none' : 'auto'}
                            style={[
                              styles.metadataRow,
                              { opacity: scrollCollapseInterpolations.heroMetadataScrollOpacity },
                            ]}
                          >
                            <Animated.View
                              style={[
                                styles.titleCol,
                                {
                                  opacity: swipeTranslateX.interpolate({
                                    inputRange: [-SCREEN_WIDTH * 0.5, 0, SCREEN_WIDTH * 0.5],
                                    outputRange: [0.55, 1, 0.55],
                                    extrapolate: 'clamp',
                                  }),
                                  transform: [
                                    {
                                      translateX: swipeTranslateX.interpolate({
                                        inputRange: [-SCREEN_WIDTH, SCREEN_WIDTH],
                                        outputRange: [-SCREEN_WIDTH * 0.45, SCREEN_WIDTH * 0.45],
                                      }),
                                    },
                                  ],
                                },
                              ]}
                            >
                              <View style={styles.titleWithChevron} testID="hero-title-cluster">
                                <MarqueeText
                                  active={isHeroMarqueeActive}
                                  containerStyle={styles.titleMarqueeContainer}
                                  style={styles.trackTitle}
                                >
                                  {track.title || 'Faixa sem título'}
                                </MarqueeText>
                                <ChevronRight color="#AAAAAA" size={22} style={styles.titleChevron} />
                              </View>
                              <TouchableOpacity
                                disabled={!canOpenArtistProfile}
                                onPress={() => {
                                  if (!canOpenArtistProfile) return;
                                  if (selectableArtists.length >= 2) {
                                    openArtistPickerSheet();
                                    return;
                                  }
                                  openArtistCredit({
                                    name: effectiveArtistName,
                                    id: artistProfile?.channelId || primaryTrackArtistCredit?.id,
                                  });
                                }}
                                activeOpacity={canOpenArtistProfile ? 0.75 : 1}
                                accessibilityRole="button"
                                accessibilityState={{ disabled: !canOpenArtistProfile }}
                                accessibilityLabel={`Ver perfil de ${track.artist || 'Artista'}`}
                              >
                                <MarqueeText
                                  active={isHeroMarqueeActive}
                                  style={styles.trackArtist}
                                >
                                  {track.artist || 'Artista desconhecido'}
                                </MarqueeText>
                              </TouchableOpacity>
                            </Animated.View>

                            {onToggleFavorite && (
                              <TouchableOpacity
                                style={styles.favoriteButton}
                                onPress={onToggleFavorite}
                                hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
                                accessibilityRole="button"
                                accessibilityLabel={isFavorite ? 'Remover dos favoritos' : 'Adicionar aos favoritos'}
                              >
                                <Heart
                                  color={isFavorite ? '#FF0000' : '#AAAAAA'}
                                  fill={isFavorite ? '#FF0000' : 'transparent'}
                                  size={26}
                                />
                              </TouchableOpacity>
                            )}
                          </Animated.View>

                          {/* Controles inferiores que dissolvem durante a transição de scroll (após ~44% do scroll) */}
                          <Animated.View
                            testID="hero-transport-controls"
                            pointerEvents={isStickyHeaderActive ? 'none' : 'auto'}
                            style={{ opacity: scrollCollapseInterpolations.transportControlsScrollOpacity }}
                          >
                          {/* Scrubber de Progresso Interativo isolado com useGatedProgress */}
                          <PlayerProgressSection
                            trackDuration={track.duration}
                            fallbackPosition={fallbackPosition}
                            onSeek={onSeek}
                            scrubberPanRef={attachRefs ? scrubberPanRef : dummyScrubberPanRef}
                            onScrubbingChange={handleScrubbingChange}
                            active={(!persistentMode || effectiveModalActive) && !isQueueSheetVisible}
                            pausedRef={isMorphBusyRef}
                            seedRef={lastKnownProgressRef}
                            deferFirstPollMs={persistentMode ? PLAYER_OPEN_MS + 30 : 0}
                          />

                          {/* Controles Principais de Reprodução: Linha de 5 Botões no Thumb Zone */}
                          <View style={styles.controlsContainer}>
                            {/* 1. Shuffle na extrema esquerda */}
                            {onToggleShuffle ? (
                              <TouchableOpacity
                                style={styles.sideControlButton}
                                onPress={onToggleShuffle}
                                hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
                                accessibilityRole="button"
                                accessibilityLabel="Ordem aleatória"
                                accessibilityState={{ selected: isShuffleActive }}
                                activeOpacity={0.7}
                              >
                                <Shuffle
                                  color={isShuffleActive ? theme.colors.brandPrimary : '#FFFFFF'}
                                  size={24}
                                />
                                {isShuffleActive && (
                                  <View
                                    style={styles.sideControlActiveDot}
                                    testID="now-playing-shuffle-active-dot"
                                  />
                                )}
                              </TouchableOpacity>
                            ) : (
                              <View style={styles.sideControlButton} />
                            )}

                            {/* 2. Skip Previous */}
                            <TouchableOpacity
                              style={styles.skipButton}
                              onPress={() => onSkipPrevious(false)}
                              hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
                              accessibilityRole="button"
                              accessibilityLabel="Faixa anterior"
                            >
                              <SkipBack
                                color="#FFFFFF"
                                size={32}
                                fill={isOutlineButtons ? 'none' : '#FFFFFF'}
                                strokeWidth={isOutlineButtons ? 1.75 : 2}
                              />
                            </TouchableOpacity>

                            {/* 3. Play / Pause Principal (Círculo 72px: Contornado ou Maciço) */}
                            <TouchableOpacity
                              style={[
                                styles.mainPlayButton,
                                isOutlineButtons && styles.mainPlayButtonOutline,
                              ]}
                              onPress={onTogglePlay}
                              activeOpacity={0.85}
                              accessibilityRole="button"
                              accessibilityLabel={isPlaying ? 'Pausar' : 'Tocar'}
                            >
                              {isBuffering ? (
                                <ActivityIndicator
                                  color={isOutlineButtons ? '#FFFFFF' : '#030303'}
                                  size="large"
                                />
                              ) : isPlaying ? (
                                <Pause
                                  color={isOutlineButtons ? '#FFFFFF' : '#030303'}
                                  size={32}
                                  fill={isOutlineButtons ? 'none' : '#030303'}
                                  strokeWidth={isOutlineButtons ? 1.75 : 2}
                                />
                              ) : (
                                <Play
                                  color={isOutlineButtons ? '#FFFFFF' : '#030303'}
                                  size={32}
                                  fill={isOutlineButtons ? 'none' : '#030303'}
                                  strokeWidth={isOutlineButtons ? 1.75 : 2}
                                  style={{ marginLeft: 3 }}
                                />
                              )}
                            </TouchableOpacity>

                            {/* 4. Skip Next */}
                            <TouchableOpacity
                              style={styles.skipButton}
                              onPress={onSkipNext}
                              hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
                              accessibilityRole="button"
                              accessibilityLabel="Próxima faixa"
                            >
                              <SkipForward
                                color="#FFFFFF"
                                size={32}
                                fill={isOutlineButtons ? 'none' : '#FFFFFF'}
                                strokeWidth={isOutlineButtons ? 1.75 : 2}
                              />
                            </TouchableOpacity>

                            {/* 5. Repeat na extrema direita */}
                            {onToggleRepeat ? (
                              <TouchableOpacity
                                style={styles.sideControlButton}
                                onPress={onToggleRepeat}
                                hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
                                accessibilityRole="button"
                                accessibilityLabel="Repetir"
                                accessibilityState={{ selected: repeatMode !== RepeatMode.Off }}
                                activeOpacity={0.7}
                              >
                                {repeatMode === RepeatMode.Track ? (
                                  <Repeat1 color={theme.colors.brandPrimary} size={24} />
                                ) : (
                                  <Repeat
                                    color={repeatMode !== RepeatMode.Off ? theme.colors.brandPrimary : '#FFFFFF'}
                                    size={24}
                                  />
                                )}
                                {repeatMode !== RepeatMode.Off && (
                                  <View
                                    style={styles.sideControlActiveDot}
                                    testID="now-playing-repeat-active-dot"
                                  />
                                )}
                              </TouchableOpacity>
                            ) : (
                              <View style={styles.sideControlButton} />
                            )}
                          </View>

                          {/* Ícones de Navegação Rápida (Relacionados à esquerda, Fila à direita) */}
                          <View style={styles.sheetTabsRow}>
                            <TouchableOpacity
                              style={[
                                styles.sheetTabButton,
                                activePlayerTab === 'related' && styles.sheetTabButtonActive,
                              ]}
                              onPress={() => scrollToSection('related')}
                              hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                              activeOpacity={0.7}
                              accessibilityRole="button"
                              accessibilityLabel="Relacionados"
                            >
                              <Info
                                color={activePlayerTab === 'related' ? '#FFFFFF' : '#B3B3B3'}
                                size={21}
                                strokeWidth={2}
                              />
                            </TouchableOpacity>

                            <TouchableOpacity
                              style={[
                                styles.sheetTabButton,
                                (isQueueSheetVisible || activePlayerTab === 'upnext') &&
                                styles.sheetTabButtonActive,
                              ]}
                              onPress={openQueueSheet}
                              hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                              activeOpacity={0.7}
                              accessibilityRole="button"
                              accessibilityLabel="Fila"
                            >
                              <ListMusic
                                color={
                                  isQueueSheetVisible || activePlayerTab === 'upnext'
                                    ? '#FFFFFF'
                                    : '#B3B3B3'
                                }
                                size={22}
                                strokeWidth={2}
                              />
                            </TouchableOpacity>
                          </View>
                          </Animated.View>
                        </Animated.View>
                      </View>

                      {/* 2-4. SEÇÕES ABAIXO DA DOBRA (Letras + Sobre o artista + Relacionados) em um único wrapper sem saveLayerAlpha redundante */}
                      <View
                        testID="player-below-fold-container"
                        onLayout={(e) => {
                          const y = e.nativeEvent.layout.y;
                          if (y > 200) {
                            handleLyricsCardLayout(y);
                          }
                        }}
                      >
                        <Animated.View
                          style={{ opacity: morphInterpolations.expandedControlsOpacity }}
                        >
                          <PlayerLyricsSection
                            track={track}
                            fallbackPosition={fallbackPosition}
                            lyricsPayload={lyricsPayload}
                            syncedLyricsProp={syncedLyrics}
                            isLoading={isLoadingLyrics}
                            isExpanded={isLyricsExpanded}
                            onToggleExpand={handleLyricsToggleExpand}
                            onHeaderPress={handleLyricsHeaderPress}
                            onRetry={handleLyricsRetry}
                            ambientColor={ambientColor}
                            artworkUri={typeof track.artwork === 'string' ? track.artwork : null}
                            variant="card"
                            active={(!persistentMode || effectiveModalActive) && !isQueueSheetVisible}
                            pausedRef={isMorphBusyRef}
                            seedRef={lastKnownProgressRef}
                            deferFirstPollMs={persistentMode ? PLAYER_OPEN_MS + 50 : 0}
                          />

                          <PlayerArtistSection
                            artistProfile={artistProfile}
                            effectiveArtistName={effectiveArtistName}
                            trackArtist={track.artist}
                            canOpenArtistProfile={canOpenArtistProfile}
                            isArtistBioExpanded={isArtistBioExpanded}
                            onToggleBio={handleToggleArtistBio}
                            onOpenProfile={handleOpenArtistFromSection}
                            onSectionLayout={handleArtistSectionLayout}
                          />

                          <PlayerRelatedSection
                            currentTrackId={track?.id ? String(track.id) : undefined}
                            effectiveArtistName={effectiveArtistName}
                            isLoadingRadio={isLoadingRadio}
                            isLoadingRelated={isLoadingRelated || isFetchingRelated}
                            effectiveRelatedTracks={effectiveRelatedTracks}
                            downloadedTrackIds={downloadedTrackIds}
                            isOffline={isOffline}
                            isOnlinePlaybackUnavailable={isOnlinePlaybackUnavailable}
                            onStartTrackRadio={handleStartTrackRadioPress}
                            onStartArtistRadio={handleStartArtistRadioPress}
                            onPlayRelatedTrack={onPlayRelatedTrack}
                            onAddRelatedToQueue={onAddRelatedToQueue}
                          />
                        </Animated.View>
                      </View>
                    </Animated.ScrollView>
                    </NativeViewGestureHandler>
                  </Animated.View>
                </PanGestureHandler>
              </SafeAreaView>

              {/* Sticky Top Mini-Player Header (Frames 5 -> 6 quando o usuário desce para Letras/Artista) */}
              <Animated.View
                pointerEvents={isStickyHeaderActive ? 'box-none' : 'none'}
                style={[
                  styles.stickyCollapsedOuter,
                  { opacity: morphInterpolations.expandedControlsOpacity },
                ]}
              >
                <PanGestureHandler
                  testID="sticky-header-expand-pan"
                  enabled={attachRefs && isStickyHeaderActive}
                  activeOffsetY={6}
                  failOffsetY={-10}
                  failOffsetX={[-20, 20]}
                  onGestureEvent={handleStickyHeaderPanMove}
                  onHandlerStateChange={handleStickyHeaderPanStateChange}
                >
                <View
                  collapsable={false}
                  pointerEvents={isStickyHeaderActive ? 'box-none' : 'none'}
                >
                <View
                  pointerEvents={isStickyHeaderActive ? 'auto' : 'none'}
                  testID="player-sticky-collapsed-header"
                  style={[styles.stickyCollapsedHeader, { paddingTop: stickyTopInset }]}
                >
                  <Animated.View
                    pointerEvents="none"
                    style={[
                      StyleSheet.absoluteFillObject,
                      styles.stickyCollapsedSurface,
                      {
                        backgroundColor: stickyHeaderBgColor,
                        opacity: scrollCollapseInterpolations.stickyBarSurfaceOpacity,
                      },
                    ]}
                  />

                  <View style={styles.stickyCollapsedRow}>
                    <TouchableOpacity
                      style={styles.stickyCollapsedLeftTap}
                      onPress={scrollBackToHeroTop}
                      activeOpacity={0.8}
                      accessibilityRole="button"
                      accessibilityLabel="Voltar para o topo do player"
                      testID="sticky-header-expand-top"
                    >
                      <View style={styles.stickyCollapsedThumbSpacer} />

                      <Animated.View
                        style={[
                          styles.stickyCollapsedMetaCol,
                          {
                            opacity: scrollCollapseInterpolations.stickyBarContentOpacity,
                            transform: [
                              { translateX: scrollCollapseInterpolations.stickyBarMetaTranslateX },
                            ],
                          },
                        ]}
                      >
                        <MarqueeText active={isStickyMarqueeActive} style={styles.stickyCollapsedTitle}>
                          {track.title || 'Música'}
                        </MarqueeText>
                        <MarqueeText active={isStickyMarqueeActive} style={styles.stickyCollapsedArtist}>
                          {track.artist || 'Artista'}
                        </MarqueeText>
                      </Animated.View>
                    </TouchableOpacity>

                    <Animated.View
                      style={[
                        styles.stickyCollapsedActions,
                        { opacity: scrollCollapseInterpolations.stickyBarContentOpacity },
                      ]}
                    >
                      {onToggleFavorite && (
                        <TouchableOpacity
                          style={styles.stickyCollapsedActionBtn}
                          onPress={onToggleFavorite}
                          hitSlop={{ top: 8, bottom: 8, left: 6, right: 6 }}
                          accessibilityRole="button"
                          accessibilityLabel={
                            isFavorite ? 'Descurtir no mini topo' : 'Curtir no mini topo'
                          }
                          testID="sticky-header-favorite-btn"
                        >
                          <Heart
                            color={isFavorite ? '#FF0000' : '#FFFFFF'}
                            fill={isFavorite ? '#FF0000' : 'transparent'}
                            size={20}
                          />
                        </TouchableOpacity>
                      )}

                      <TouchableOpacity
                        style={styles.stickyCollapsedActionBtn}
                        onPress={onTogglePlay}
                        hitSlop={{ top: 8, bottom: 8, left: 6, right: 6 }}
                        accessibilityRole="button"
                        accessibilityLabel={
                          isPlaying ? 'Pausar no mini topo' : 'Reproduzir no mini topo'
                        }
                        testID="sticky-header-play-btn"
                      >
                        {isBuffering ? (
                          <ActivityIndicator color="#FFFFFF" size="small" />
                        ) : isPlaying ? (
                          <Pause
                            color="#FFFFFF"
                            size={22}
                            fill={isOutlineButtons ? 'none' : '#FFFFFF'}
                            strokeWidth={isOutlineButtons ? 1.85 : 2}
                          />
                        ) : (
                          <Play
                            color="#FFFFFF"
                            size={22}
                            fill={isOutlineButtons ? 'none' : '#FFFFFF'}
                            strokeWidth={isOutlineButtons ? 1.85 : 2}
                            style={{ marginLeft: 1.5 }}
                          />
                        )}
                      </TouchableOpacity>

                      <TouchableOpacity
                        style={styles.stickyCollapsedActionBtn}
                        onPress={openQueueSheet}
                        hitSlop={{ top: 8, bottom: 8, left: 6, right: 6 }}
                        accessibilityRole="button"
                        accessibilityLabel="Abrir fila pelo topo"
                        testID="sticky-header-queue-btn"
                      >
                        <ListMusic color="#FFFFFF" size={20} strokeWidth={2} />
                      </TouchableOpacity>
                    </Animated.View>
                  </View>
                </View>

                {/* Borda superior arredondada da folha de leitura (desce 1:1 com Letras e estaciona acoplada em y >= S) */}
                <Animated.View
                  pointerEvents={isStickyHeaderActive ? 'auto' : 'none'}
                  accessible={false}
                  testID="sticky-sheet-rounded-cap"
                  style={[
                    styles.stickySheetCapOuter,
                    {
                      opacity: scrollCollapseInterpolations.sheetRiseOpacity,
                      transform: [{ translateY: scrollCollapseInterpolations.sheetTopTranslateY }],
                    },
                  ]}
                >
                  <Animated.View
                    pointerEvents="none"
                    style={[
                      StyleSheet.absoluteFillObject,
                      {
                        backgroundColor: stickyHeaderBgColor,
                        opacity: scrollCollapseInterpolations.sheetDockedCornerOpacity,
                      },
                    ]}
                  />
                  <View
                    style={[
                      styles.stickySheetCapInner,
                      { backgroundColor: readingBgColor },
                    ]}
                  >
                    <View style={styles.stickySheetCapHandle} />
                  </View>
                </Animated.View>
                </View>
                </PanGestureHandler>
              </Animated.View>

              {/* Layer B (zIndex 19, acima do Sticky Header e dos cards): assume em tHandoff e acopla em 48x48 (Frames 4->6) */}
              <Animated.View
                pointerEvents="none"
                accessible={false}
                style={[
                  StyleSheet.absoluteFillObject,
                  { opacity: morphInterpolations.inScrollArtworkFade, zIndex: 19 },
                ]}
              >
                <Animated.View
                  pointerEvents="none"
                  accessible={false}
                  testID="player-scroll-morph-artwork"
                  style={[
                    styles.scrollArtworkOverlay,
                    {
                      top: morphArtworkTop,
                      left: (SCREEN_WIDTH - ARTWORK_BOX_SIZE) / 2,
                      opacity: scrollCollapseInterpolations.scrollArtworkOpacity,
                      transform: [
                        { translateX: scrollCollapseInterpolations.scrollArtworkTranslateX },
                        { translateY: scrollCollapseInterpolations.scrollArtworkTranslateY },
                        { scale: scrollCollapseInterpolations.scrollArtworkScale },
                      ],
                    },
                  ]}
                >
                  {renderScrollArtworkLayerContent('scroll-morph')}
                </Animated.View>
              </Animated.View>

              {/* Fora da barra: dentro dela herdaria a opacidade dos textos e deixaria a lista aparecer */}
              <Animated.View
                pointerEvents="none"
                accessible={false}
                testID="player-morph-mini-bar-surface"
                style={[
                  styles.compactMiniBar,
                  {
                    backgroundColor: dominantBgColor,
                    opacity: morphInterpolations.miniBarSurfaceOpacity,
                  },
                ]}
              />
              <Animated.View
                pointerEvents="none"
                accessible={false}
                testID="player-morph-mini-bar"
                style={[
                  styles.compactMiniBar,
                  {
                    opacity: morphInterpolations.miniBarOpacity,
                  },
                ]}
              >
                <View style={styles.compactMiniContentRow}>
                  <View style={styles.compactMiniLeftCluster}>
                    <View style={styles.compactMiniThumbSpacer} />
                    <Animated.View
                      style={{
                        flex: 1,
                        marginLeft: 10,
                        justifyContent: 'center',
                        minWidth: 0,
                        transform: [{ translateX: morphInterpolations.miniMetaTranslateX }],
                      }}
                    >
                      <MarqueeText active={isMiniBarMarqueeActive} style={styles.compactMiniTitle}>
                        {track.title || 'Música'}
                      </MarqueeText>
                      <MarqueeText active={isMiniBarMarqueeActive} style={styles.compactMiniArtist}>
                        {track.artist || 'Artista'}
                      </MarqueeText>
                    </Animated.View>
                  </View>
                  <View style={styles.compactMiniRightControls}>
                    {onToggleFavorite && (
                      <View style={styles.compactMiniIconBtn}>
                        <Heart
                          color={isFavorite ? '#FF0000' : '#B3B3B3'}
                          fill={isFavorite ? '#FF0000' : 'transparent'}
                          size={18}
                        />
                      </View>
                    )}
                    <View style={styles.compactMiniIconBtn}>
                      <SkipBack
                        color="#FFFFFF"
                        size={18}
                        fill={isOutlineButtons ? 'none' : '#FFFFFF'}
                        strokeWidth={isOutlineButtons ? 1.85 : 2}
                      />
                    </View>
                    <View style={styles.compactMiniPlayBtn}>
                      {isBuffering ? (
                        <ActivityIndicator color="#FFFFFF" size="small" />
                      ) : isPlaying ? (
                        <Pause
                          color="#FFFFFF"
                          size={22}
                          fill={isOutlineButtons ? 'none' : '#FFFFFF'}
                          strokeWidth={isOutlineButtons ? 1.85 : 2}
                        />
                      ) : (
                        <Play
                          color="#FFFFFF"
                          size={22}
                          fill={isOutlineButtons ? 'none' : '#FFFFFF'}
                          strokeWidth={isOutlineButtons ? 1.85 : 2}
                          style={{ marginLeft: 1.5 }}
                        />
                      )}
                    </View>
                    <View style={styles.compactMiniIconBtn}>
                      <SkipForward
                        color="#FFFFFF"
                        size={18}
                        fill={isOutlineButtons ? 'none' : '#FFFFFF'}
                        strokeWidth={isOutlineButtons ? 1.85 : 2}
                      />
                    </View>
                  </View>
                </View>
                <Animated.View style={{ opacity: morphInterpolations.miniProgressOpacity }}>
                  <CompactMiniBarProgress
                    trackDuration={track.duration}
                    fallbackPosition={fallbackPosition}
                    active={!persistentMode || !effectiveModalActive}
                    pausedRef={isMorphBusyRef}
                    onProgressSample={handleCompactProgressSample}
                  />
                </Animated.View>
              </Animated.View>

              {/* Menu Contextual Estilo Bottom Sheet */}
              {showContextMenu && (
                <Animated.View
                  style={[styles.modalSheetOverlay, { opacity: sheetBackdropOpacity }]}
                >
                  <TouchableOpacity
                    style={styles.sheetBackdrop}
                    activeOpacity={1}
                    onPress={() => dismissMenuSheet()}
                  >
                    <Animated.View
                      onLayout={(e) => {
                        menuSheetHeightRef.current = e.nativeEvent.layout.height;
                      }}
                      renderToHardwareTextureAndroid
                      style={[
                        styles.sheetContainer,
                        bottomInset > 0 && {
                          paddingBottom: (Platform.OS === 'ios' ? 36 : 24) + 72 + bottomInset,
                        },
                        {
                          transform: [{ translateY: sheetTranslateY }],
                        },
                      ]}
                      onStartShouldSetResponder={() => true}
                      onTouchEnd={(e) => e?.stopPropagation?.()}
                    >
                      {/* Área de arrasto superior com PanResponder para recolher */}
                      <View
                        style={styles.sheetDragArea}
                        {...sheetPanResponder.panHandlers}
                        accessibilityRole="adjustable"
                        accessibilityLabel="Arraste para baixo para recolher o menu"
                      >
                        <View style={styles.sheetDragHandle} />
                      </View>

                      {/* Cabeçalho com Título, Artista, Duração e Botão Fechar */}
                      <View style={styles.sheetHeader}>
                        <View
                          style={styles.sheetHeaderInfo}
                          {...sheetPanResponder.panHandlers}
                        >
                          <Text style={styles.sheetTitle} numberOfLines={1}>
                            {track.title || 'Faixa sem título'}
                          </Text>
                          <Text style={styles.sheetSubtitle} numberOfLines={1}>
                            {track.artist || 'Artista'}
                            {effectiveDuration > 0 ? ` • ${formatTime(effectiveDuration)}` : ''}
                          </Text>
                        </View>

                        <TouchableOpacity
                          style={styles.sheetCloseButton}
                          onPress={() => dismissMenuSheet()}
                          hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
                          accessibilityRole="button"
                          accessibilityLabel="Fechar menu"
                        >
                          <X color="#FFFFFF" size={22} />
                        </TouchableOpacity>
                      </View>

                      <View style={styles.sheetDivider} />

                      {/* 3 Blocos de Ação Rápida no Topo */}
                      <View style={styles.quickTilesRow}>
                        {onPlayNext ? (
                          <TouchableOpacity
                            style={styles.quickTile}
                            onPress={(e) => {
                              e?.stopPropagation?.();
                              dismissMenuSheet();
                              onPlayNext();
                            }}
                            accessibilityRole="button"
                            accessibilityLabel="Tocar a seguir"
                          >
                            <ListPlus color="#FFFFFF" size={22} />
                            <Text style={styles.quickTileText} numberOfLines={1}>
                              Tocar a seguir
                            </Text>
                          </TouchableOpacity>
                        ) : (
                          <TouchableOpacity
                            style={styles.quickTile}
                            onPress={(e) => {
                              e?.stopPropagation?.();
                              dismissMenuSheet(openQueueSheet);
                            }}
                            accessibilityRole="button"
                            accessibilityLabel="Ver fila"
                          >
                            <ListMusic color="#FFFFFF" size={22} />
                            <Text style={styles.quickTileText} numberOfLines={1}>
                              Ver fila
                            </Text>
                          </TouchableOpacity>
                        )}

                        <TouchableOpacity
                          style={styles.quickTile}
                          onPress={(e) => {
                            e?.stopPropagation?.();
                            dismissMenuSheet(openQueueSheet);
                          }}
                          accessibilityRole="button"
                          accessibilityLabel="Fila / Rádio"
                        >
                          <Radio color="#FFFFFF" size={22} />
                          <Text style={styles.quickTileText} numberOfLines={1}>
                            Fila / Rádio
                          </Text>
                        </TouchableOpacity>

                        {onAddToPlaylist && (
                          <TouchableOpacity
                            style={styles.quickTile}
                            onPress={(e) => {
                              e?.stopPropagation?.();
                              dismissMenuSheet();
                              onAddToPlaylist();
                            }}
                            accessibilityRole="button"
                            accessibilityLabel="Playlist"
                          >
                            <Plus color="#FFFFFF" size={22} />
                            <Text style={styles.quickTileText} numberOfLines={1}>
                              Playlist
                            </Text>
                          </TouchableOpacity>
                        )}
                      </View>

                      {/* Lista Vertical de Opções */}
                      <View style={styles.sheetActionsList}>
                        {onAddToQueue && (
                          <TouchableOpacity
                            style={styles.sheetActionRow}
                            onPress={(e) => {
                              e?.stopPropagation?.();
                              dismissMenuSheet();
                              onAddToQueue();
                            }}
                            accessibilityRole="button"
                            accessibilityLabel="Adicionar ao fim da fila"
                          >
                            <ListMusic color="#FFFFFF" size={22} />
                            <Text style={styles.sheetActionText}>Adicionar ao fim da fila</Text>
                          </TouchableOpacity>
                        )}

                        <TouchableOpacity
                          style={styles.sheetActionRow}
                          onPress={(e) => {
                            e?.stopPropagation?.();
                            dismissMenuSheet(openQueueSheet);
                          }}
                          accessibilityRole="button"
                          accessibilityLabel="Ver fila de reprodução"
                        >
                          <ListMusic color="#FFFFFF" size={22} />
                          <Text style={styles.sheetActionText}>Ver fila de reprodução</Text>
                        </TouchableOpacity>

                        {onDownload && (
                          <TouchableOpacity
                            style={styles.sheetActionRow}
                            onPress={(e) => {
                              e?.stopPropagation?.();
                              dismissMenuSheet();
                              if (!isDownloaded && !isDownloading && !isQueued) {
                                onDownload();
                              }
                            }}
                            accessibilityRole="button"
                            accessibilityLabel={
                              isDownloaded
                                ? 'Música salva offline'
                                : isDownloading
                                  ? 'Baixando música'
                                  : isQueued
                                    ? 'Na fila de downloads'
                                    : 'Salvar offline'
                            }
                          >
                            {isDownloaded ? (
                              <CheckCircle2 color="#2BA640" size={22} />
                            ) : isDownloading ? (
                              <ActivityIndicator color="#FFFFFF" size="small" />
                            ) : isQueued ? (
                              <Clock color="#AAAAAA" size={22} />
                            ) : (
                              <Download color="#FFFFFF" size={22} />
                            )}
                            <Text style={styles.sheetActionText}>
                              {isDownloaded
                                ? 'Música já baixada'
                                : isDownloading
                                  ? `Baixando${downloadProgress > 0 ? ` (${downloadProgress}%)` : '...'}`
                                  : isQueued
                                    ? 'Na fila de downloads'
                                    : 'Salvar offline'}
                            </Text>
                          </TouchableOpacity>
                        )}

                        {onAddToPlaylist && (
                          <TouchableOpacity
                            style={styles.sheetActionRow}
                            onPress={(e) => {
                              e?.stopPropagation?.();
                              dismissMenuSheet();
                              onAddToPlaylist();
                            }}
                            accessibilityRole="button"
                            accessibilityLabel="Adicionar à playlist"
                          >
                            <Plus color="#FFFFFF" size={22} />
                            <Text style={styles.sheetActionText}>Adicionar à playlist</Text>
                          </TouchableOpacity>
                        )}
                      </View>
                    </Animated.View>
                  </TouchableOpacity>
                </Animated.View>
              )}

              {/* Modal Bottom Sheet da Fila */}
              {isQueueSheetVisible && (
                <Animated.View
                  style={[styles.modalSheetOverlay, { opacity: queueBackdropOpacity }]}
                >
                  <TouchableOpacity
                    style={styles.sheetBackdrop}
                    activeOpacity={1}
                    onPress={() => dismissQueueSheet()}
                  >
                    <Animated.View
                      onLayout={(e) => {
                        queueSheetHeightRef.current = e.nativeEvent.layout.height;
                      }}
                      style={[
                        styles.queueSheetContainer,
                        bottomInset > 0 && {
                          paddingBottom: (Platform.OS === 'ios' ? 30 : 18) + 72 + bottomInset,
                        },
                        {
                          transform: [{ translateY: queueSheetTranslateY }],
                        },
                      ]}
                      onStartShouldSetResponder={() => true}
                      onTouchEnd={(e) => e?.stopPropagation?.()}
                    >
                      <View
                        style={styles.sheetDragArea}
                        {...queueSheetPanResponder.panHandlers}
                        accessibilityRole="adjustable"
                        accessibilityLabel="Arraste para baixo para fechar a fila"
                      >
                        <View style={styles.sheetDragHandle} />
                      </View>

                      <View style={styles.queueSheetHeaderRow} {...queueSheetPanResponder.panHandlers}>
                        <View style={styles.sheetHeaderInfo}>
                          <Text style={styles.queueSheetTitle}>Fila</Text>
                          <Text style={styles.queueSheetSubtitle} numberOfLines={1}>
                            {`Tocando agora • ${track.album || 'Sonary'}`}
                          </Text>
                        </View>

                        <TouchableOpacity
                          style={[styles.queueEditButton, isEditingQueue && styles.queueEditButtonActive]}
                          onPress={() => {
                            resetQueueDrag();
                            setIsEditingQueue((prev) => !prev);
                          }}
                          accessibilityRole="button"
                          accessibilityLabel={isEditingQueue ? 'Concluir edição da fila' : 'Editar fila'}
                        >
                          <Text
                            style={[
                              styles.queueEditButtonText,
                              isEditingQueue && styles.queueEditButtonTextActive,
                            ]}
                          >
                            {isEditingQueue ? 'Concluído' : 'Editar'}
                          </Text>
                        </TouchableOpacity>
                      </View>

                      {/* Faixa Atual */}
                      <View style={styles.queueNowPlayingRow}>
                        <View style={styles.queueNowPlayingThumbContainer}>
                          {track.artwork ? (
                            <Image
                              source={typeof track.artwork === 'string' ? { uri: track.artwork } : track.artwork}
                              style={styles.queueThumbImg}
                              resizeMode="cover"
                            />
                          ) : (
                            <View style={styles.queueThumbFallback}>
                              <Music2 color="#FFFFFF" size={18} />
                            </View>
                          )}
                          <PlayingEqualizer isPlaying={isPlaying} />
                        </View>

                        <View style={styles.queueItemMeta}>
                          <MarqueeText active={true} style={styles.queueNowPlayingTitle}>
                            {track.title || 'Faixa sem título'}
                          </MarqueeText>
                          <MarqueeText active={true} style={styles.queueItemArtist}>
                            {track.artist || 'Artista'}
                          </MarqueeText>
                        </View>

                        <TouchableOpacity
                          style={[
                            styles.queueNowPlayingPlayBtn,
                            isOutlineButtons && styles.queueNowPlayingPlayBtnOutline,
                          ]}
                          onPress={onTogglePlay}
                          accessibilityRole="button"
                          accessibilityLabel={isPlaying ? 'Pausar música atual' : 'Tocar música atual'}
                        >
                          {isPlaying ? (
                            <Pause
                              color={isOutlineButtons ? '#FFFFFF' : '#030303'}
                              size={18}
                              fill={isOutlineButtons ? 'none' : '#030303'}
                              strokeWidth={isOutlineButtons ? 1.85 : 2}
                            />
                          ) : (
                            <Play
                              color={isOutlineButtons ? '#FFFFFF' : '#030303'}
                              size={18}
                              fill={isOutlineButtons ? 'none' : '#030303'}
                              strokeWidth={isOutlineButtons ? 1.85 : 2}
                              style={{ marginLeft: 2 }}
                            />
                          )}
                        </TouchableOpacity>
                      </View>

                      <View style={styles.queueSheetDivider} />

                      {/* Próximas Faixas */}
                      <View style={styles.queueSectionHeader}>
                        <Text style={styles.queueSectionLabel}>A seguir</Text>
                        {displayedQueue.length > 0 && (
                          <Text style={styles.queueSectionMeta}>
                            {displayedQueue.length}{' '}
                            {displayedQueue.length === 1 ? 'música' : 'músicas'} •{' '}
                            {formatTime(queueTotalDurationSeconds)}
                          </Text>
                        )}
                      </View>

                      <View style={styles.queueSheetListWrap}>
                        <AnimatedGHScrollView
                          ref={queueScrollRef}
                          style={styles.queueSheetList}
                          contentContainerStyle={styles.queueSheetListContent}
                          showsVerticalScrollIndicator={false}
                          nestedScrollEnabled
                          scrollEnabled
                          scrollEventThrottle={16}
                          onLayout={(e: any) => {
                            queueListHeightRef.current = e.nativeEvent.layout.height;
                            getQueueScrollBounds(displayedQueueRef.current.length);
                          }}
                          onContentSizeChange={(_: number, h: number) => {
                            queueContentHeightRef.current = h;
                            getQueueScrollBounds(displayedQueueRef.current.length);
                          }}
                          onScroll={queueScrollHandler}
                        >
                          {displayedQueue.length > 0 ? (
                            <QueueUpcomingVirtualList
                              controlRef={queueVirtualControlRef}
                              entries={stableQueueEntries}
                              totalCount={displayedQueue.length}
                              layoutEpoch={queueLayoutEpochRef.current}
                              downloadedTrackIds={downloadedTrackIds}
                              isOnlinePlaybackUnavailable={isOnlinePlaybackUnavailable}
                              isEditingQueue={isEditingQueue}
                              canReorder={Boolean(onMoveQueueTrack) && displayedQueue.length > 1}
                              basePositionsEpochSV={queueBasePositionsEpochSV}
                              basePositionsSV={queueBasePositionsSV}
                              positionsSV={queuePositionsSV}
                              activeDragKeySV={activeQueueDragKeySV}
                              activeDragIdxSV={activeQueueDragIdxSV}
                              dragTargetIdxSV={queueDragTargetIdxSV}
                              dragOffsetYSV={queueDragOffsetYSV}
                              dragTranslationYSV={queueDragTranslationYSV}
                              settleKeySV={queueSettleKeySV}
                              settleOffsetYSV={queueSettleOffsetYSV}
                              liftProgressSV={queueLiftProgressSV}
                              lastDropCommittedSV={queueLastDropCommittedSV}
                              listLengthSV={queueListLengthSV}
                              scrollDeltaSV={queueScrollDeltaSV}
                              scrollViewportHeightSV={queueViewportHeightSV}
                              scrollStartSV={queueScrollStartSV}
                              currentScrollYSV={queueCurrentScrollYSV}
                              overlayReadyKeySV={queueOverlayReadyKeySV}
                              overlaySettleYSV={queueOverlaySettleYSV}
                              onStartDrag={startQueueDrag}
                              onEndDrag={endQueueDrag}
                              onSelectTrack={selectQueueTrackStable}
                              onMoveTrack={onMoveQueueTrack ? moveQueueTrackStable : undefined}
                              onRemoveTrack={onRemoveQueueTrack ? removeQueueTrackStable : undefined}
                            />
                          ) : (
                            <View style={styles.queuePlaceholderBox}>
                              <Radio color="#717171" size={32} />
                              <Text style={styles.queuePlaceholderTitle}>Fila Contínua Automática</Text>
                              <Text style={styles.queuePlaceholderSub}>
                                {`Reproduzindo rádio infinita baseada em ${track.artist || 'suas preferências'}.`}
                              </Text>
                            </View>
                          )}
                        </AnimatedGHScrollView>
                        <QueueDragOverlay
                          setterRef={queueOverlaySetterRef}
                          activeDragKeySV={activeQueueDragKeySV}
                          activeDragIdxSV={activeQueueDragIdxSV}
                          settleKeySV={queueSettleKeySV}
                          overlayReadyKeySV={queueOverlayReadyKeySV}
                          overlaySettleYSV={queueOverlaySettleYSV}
                          dragTranslationYSV={queueDragTranslationYSV}
                          liftProgressSV={queueLiftProgressSV}
                          listLengthSV={queueListLengthSV}
                          scrollViewportHeightSV={queueViewportHeightSV}
                          scrollStartSV={queueScrollStartSV}
                        />
                      </View>

                      {/* Barra Inferior: Aleatório, Repetir e Fechar */}
                      <View style={styles.queueBottomBar}>
                        <TouchableOpacity
                          style={styles.queueBottomAction}
                          onPress={() => onToggleShuffle?.()}
                          accessibilityRole="button"
                          accessibilityLabel="Aleatório"
                        >
                          <Shuffle color={isShuffleActive ? theme.colors.brandPrimary : '#FFFFFF'} size={20} />
                          <Text
                            style={[
                              styles.queueBottomActionText,
                              isShuffleActive && styles.queueBottomActionTextActive,
                            ]}
                          >
                            Aleatório
                          </Text>
                        </TouchableOpacity>

                        <TouchableOpacity
                          style={styles.queueBottomAction}
                          onPress={() => onToggleRepeat?.()}
                          accessibilityRole="button"
                          accessibilityLabel="Repetir"
                        >
                          {repeatMode === RepeatMode.Track ? (
                            <Repeat1 color={theme.colors.brandPrimary} size={20} />
                          ) : (
                            <Repeat
                              color={repeatMode !== RepeatMode.Off ? theme.colors.brandPrimary : '#FFFFFF'}
                              size={20}
                            />
                          )}
                          <Text
                            style={[
                              styles.queueBottomActionText,
                              repeatMode !== RepeatMode.Off && styles.queueBottomActionTextActive,
                            ]}
                          >
                            Repetir
                          </Text>
                        </TouchableOpacity>

                        <TouchableOpacity
                          style={styles.queueBottomAction}
                          onPress={() => dismissQueueSheet()}
                          accessibilityRole="button"
                          accessibilityLabel="Fechar fila"
                        >
                          <X color="#FFFFFF" size={20} />
                          <Text style={styles.queueBottomActionText}>Fechar</Text>
                        </TouchableOpacity>
                      </View>
                    </Animated.View>
                  </TouchableOpacity>
                </Animated.View>
              )}

              {/* Tela Cheia Dedicada de Letras (Overlay em tela cheia) */}
              {!isInlinePreview && isLyricsExpanded && (
                <Animated.View
                  testID="fullscreen-lyrics-overlay"
                  style={[
                    styles.modalSheetOverlay,
                    {
                      opacity: lyricsOverlayAnim,
                      transform: [
                        {
                          translateY: lyricsOverlayAnim.interpolate({
                            inputRange: [0, 1],
                            outputRange: [48, 0],
                            extrapolate: 'clamp',
                          }),
                        },
                      ],
                    },
                  ]}
                >
                  <PlayerLyricsSection
                    track={track}
                    fallbackPosition={fallbackPosition}
                    lyricsPayload={lyricsPayload}
                    syncedLyricsProp={syncedLyrics}
                    isLoading={isLoadingLyrics}
                    isExpanded={true}
                    onToggleExpand={closeLyricsFullscreen}
                    onClose={closeLyricsFullscreen}
                    onRetry={handleLyricsRetry}
                    ambientColor={dominantBgColor}
                    artworkUri={typeof track.artwork === 'string' ? track.artwork : null}
                    variant="fullscreen"
                    bottomInset={bottomInset}
                    isPlaying={isPlaying}
                    isBuffering={isBuffering}
                    onTogglePlay={onTogglePlay}
                    scrubberSlot={
                      <PlayerProgressSection
                        trackDuration={effectiveDuration}
                        fallbackPosition={fallbackPosition}
                        onSeek={onSeek}
                        onScrubbingChange={setIsScrubbing}
                        scrubberPanRef={lyricsScrubberPanRef}
                      />
                    }
                  />
                </Animated.View>
              )}

              {/* Bottom Sheet Seletor de Artistas (colaborações com 2+ artistas) */}
              {isArtistPickerVisible && selectableArtists.length >= 2 && (
                <Animated.View
                  style={[styles.modalSheetOverlay, { opacity: artistPickerBackdropOpacity }]}
                  testID="artist-picker-sheet"
                >
                  <TouchableOpacity
                    style={styles.sheetBackdrop}
                    activeOpacity={1}
                    onPress={() => dismissArtistPickerSheet()}
                    accessibilityRole="button"
                    accessibilityLabel="Fechar seletor de artistas"
                  >
                    <Animated.View
                      onLayout={(e) => {
                        artistPickerHeightRef.current = e.nativeEvent.layout.height;
                      }}
                      style={[
                        styles.sheetContainer,
                        bottomInset > 0 && {
                          paddingBottom: (Platform.OS === 'ios' ? 36 : 24) + 72 + bottomInset,
                        },
                        { transform: [{ translateY: artistPickerTranslateY }] },
                      ]}
                      onStartShouldSetResponder={() => true}
                      onTouchEnd={(e) => e?.stopPropagation?.()}
                    >
                      <View
                        style={styles.sheetDragArea}
                        {...artistPickerPanResponder.panHandlers}
                        accessibilityRole="adjustable"
                        accessibilityLabel="Arraste para baixo para fechar o seletor de artistas"
                      >
                        <View style={styles.sheetDragHandle} />
                      </View>
                      <View style={styles.sheetHeader} {...artistPickerPanResponder.panHandlers}>
                        <View style={styles.sheetHeaderInfo}>
                          <Text style={styles.queueSheetTitle}>Artistas</Text>
                          <Text style={styles.queueSheetSubtitle} numberOfLines={1}>
                            Escolha o perfil que deseja visitar
                          </Text>
                        </View>
                        <TouchableOpacity
                          style={styles.sheetCloseButton}
                          onPress={() => dismissArtistPickerSheet()}
                          accessibilityRole="button"
                          accessibilityLabel="Fechar seletor de artistas"
                        >
                          <X color="#AAAAAA" size={20} />
                        </TouchableOpacity>
                      </View>
                      <View style={styles.sheetDivider} />
                      <View style={styles.sheetActionsList}>
                        {selectableArtists.map((credit) => (
                          <TouchableOpacity
                            key={`${credit.id || credit.name}`}
                            style={styles.sheetActionRow}
                            onPress={(e) => {
                              e?.stopPropagation?.();
                              openArtistCredit(credit);
                            }}
                            accessibilityRole="button"
                            accessibilityLabel={`Abrir perfil de ${credit.name}`}
                          >
                            <ArtistPickerAvatar
                              avatarUrl={pickerAvatars[normalizeArtistKey(credit.name)]}
                            />
                            <Text style={[styles.sheetActionText, { flex: 1 }]} numberOfLines={1}>
                              {credit.name}
                            </Text>
                            <ChevronRight color="#AAAAAA" size={18} />
                          </TouchableOpacity>
                        ))}
                      </View>
                    </Animated.View>
                  </TouchableOpacity>
                </Animated.View>
              )}

              {/* Faixa inferior de feedback dentro do Modal fullscreen */}
              <ToastBanner
                message={effectiveModalActive && !isArtistModalVisible ? toastMessage : null}
                variant={toastVariant}
                onDismiss={onDismissToast}
                bottomInset={bottomInset > 0 ? bottomInset : undefined}
              />

              {/* Modal Dedicado de Perfil do Artista */}
              <ArtistProfileModal
                visible={isArtistModalVisible}
                onClose={() => {
                  setIsArtistModalVisible(false);
                  setSelectedPickerArtist(null);
                }}
                artistName={selectedPickerArtist?.name || effectiveArtistName}
                channelId={selectedPickerArtist?.id || artistProfile?.channelId}
                initialProfile={
                  selectedPickerArtist &&
                  selectedPickerArtist.name.toLowerCase() !==
                    (artistProfile?.name || effectiveArtistName).toLowerCase()
                    ? null
                    : artistProfile
                }
                onPlayTrack={(relTrack) => {
                  if (onPlayRelatedTrack) {
                    onPlayRelatedTrack(relTrack);
                  }
                }}
                onAddToQueue={(relTrack) => {
                  if (onAddRelatedToQueue) {
                    onAddRelatedToQueue(relTrack);
                  }
                }}
                onStartArtistRadio={(name, cid) => {
                  if (onStartArtistRadio) {
                    onStartArtistRadio(name, cid);
                  }
                }}
                toastMessage={toastMessage}
                toastVariant={toastVariant}
                onDismissToast={onDismissToast}
                downloadedTrackIds={downloadedTrackIds}
              />
            </Animated.View>
          </Animated.View>
        </PanGestureHandler>
      </View>
    </RootWrapper>
    );
  };

  if (persistentMode) {
    return renderModalInnerContent(false);
  }

  return (
    <>
      {isMiniDragging && (
        <View
          key="inline-drag-bridge"
          pointerEvents="none"
          style={styles.inlineDragPreviewOverlay}
        >
          {renderModalInnerContent(true)}
        </View>
      )}
      {effectiveModalActive && (
        <Modal
          key="now-playing-modal"
          visible={visible}
          animationType="none"
          transparent={true}
          statusBarTranslucent={true}
          hardwareAccelerated={true}
          onShow={handleModalShow}
          onRequestClose={handleModalRequestClose}
        >
          {renderModalInnerContent(false)}
        </Modal>
      )}
    </>
  );
});

const styles = StyleSheet.create({
  inlineDragPreviewOverlay: {
    ...StyleSheet.absoluteFillObject,
    zIndex: 999,
    elevation: 999,
    backgroundColor: 'transparent',
  },
  safeContainer: {
    flex: 1,
    backgroundColor: 'transparent',
  },
  clipWrapper: {
    flex: 1,
    overflow: 'hidden',
    backgroundColor: 'transparent',
  },
  modalContentWrapper: {
    flex: 1,
    backgroundColor: 'transparent',
    overflow: 'hidden',
  },
  morphArtworkOverlay: {
    position: 'absolute',
    width: ARTWORK_BOX_SIZE,
    height: ARTWORK_BOX_SIZE,
    borderRadius: 16,
    overflow: 'hidden',
    backgroundColor: '#161616',
    zIndex: 25,
  },
  scrollArtworkOverlay: {
    position: 'absolute',
    width: ARTWORK_BOX_SIZE,
    height: ARTWORK_BOX_SIZE,
    borderRadius: 16,
    overflow: 'hidden',
    backgroundColor: '#161616',
  },
  scrollArtworkTopScrim: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    height: '28%',
  },
  scrollArtworkBottomBlend: {
    position: 'absolute',
    bottom: 0,
    left: 0,
    right: 0,
    height: '52%',
  },
  headerOverlayWrapper: {
    position: 'absolute',
    top: 0,
    left: 20,
    right: 20,
    zIndex: 12,
  },
  stickyCollapsedOuter: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    zIndex: 18,
  },
  stickyCollapsedHeader: {
    width: '100%',
    position: 'relative',
    overflow: 'hidden',
  },
  stickyCollapsedSurface: {},
  stickySheetCapOuter: {
    width: '100%',
    height: 16,
    overflow: 'hidden',
  },
  stickySheetCapInner: {
    width: '100%',
    height: 28,
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    alignItems: 'center',
    paddingTop: 7,
  },
  stickySheetCapHandle: {
    width: 34,
    height: 3.5,
    borderRadius: 2,
    backgroundColor: 'rgba(255, 255, 255, 0.22)',
  },
  stickyCollapsedRow: {
    height: STICKY_HEADER_BAR_HEIGHT,
    paddingHorizontal: 20,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  stickyCollapsedLeftTap: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    minWidth: 0,
    marginRight: 8,
  },
  stickyCollapsedThumbSpacer: {
    width: STICKY_THUMB_SIZE,
    height: STICKY_THUMB_SIZE,
  },
  stickyCollapsedMetaCol: {
    flex: 1,
    marginLeft: 12,
    justifyContent: 'center',
    minWidth: 0,
  },
  stickyCollapsedTitle: {
    fontSize: 14.5,
    fontWeight: '700',
    color: '#FFFFFF',
    letterSpacing: -0.1,
  },
  stickyCollapsedArtist: {
    fontSize: 12.5,
    fontWeight: '400',
    color: '#B3B3B3',
    marginTop: 1,
  },
  stickyCollapsedActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  stickyCollapsedActionBtn: {
    width: 38,
    height: 38,
    alignItems: 'center',
    justifyContent: 'center',
  },
  compactMiniBar: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    height: 56,
    borderRadius: 8,
    overflow: 'hidden',
    justifyContent: 'center',
    backgroundColor: 'transparent',
    zIndex: 20,
  },
  compactMiniContentRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingLeft: 8,
    paddingRight: 8,
    height: 56,
  },
  compactMiniLeftCluster: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    minWidth: 0,
    marginRight: 6,
  },
  compactMiniThumbSpacer: {
    width: 40,
    height: 40,
  },
  compactMiniMetaCol: {
    flex: 1,
    marginLeft: 10,
    justifyContent: 'center',
    minWidth: 0,
  },
  compactMiniTitle: {
    fontSize: 13.5,
    fontWeight: '700',
    color: '#FFFFFF',
    letterSpacing: -0.1,
  },
  compactMiniArtist: {
    fontSize: 12,
    fontWeight: '400',
    color: '#B3B3B3',
    marginTop: 1,
  },
  compactMiniRightControls: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  compactMiniIconBtn: {
    padding: 6,
    alignItems: 'center',
    justifyContent: 'center',
  },
  compactMiniPlayBtn: {
    padding: 6,
    alignItems: 'center',
    justifyContent: 'center',
  },
  compactMiniProgressTrack: {
    position: 'absolute',
    bottom: 0,
    left: 0,
    right: 0,
    height: 1.5,
    backgroundColor: 'rgba(255, 255, 255, 0.15)',
  },
  compactMiniProgressFill: {
    height: '100%',
    backgroundColor: '#FFFFFF',
  },
  container: {
    flex: 1,
    paddingHorizontal: 20,
    backgroundColor: 'transparent',
  },
  mainScrollView: {
    flex: 1,
    backgroundColor: 'transparent',
  },
  mainScrollContent: {
    paddingBottom: Platform.OS === 'ios' ? 50 : 36,
  },
  heroSection: {
    width: '100%',
    justifyContent: 'space-between',
    paddingBottom: 0,
  },
  artworkContainer: {
    flex: 1,
    width: '100%',
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 12,
    minHeight: ARTWORK_BOX_SIZE + 24,
  },
  heroControlsArea: {
    width: '100%',
    paddingBottom: 0,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingTop: Platform.OS === 'android' ? (StatusBar.currentHeight ?? 0) + 8 : 8,
    paddingBottom: 12,
    backgroundColor: 'transparent',
    minHeight: 52,
  },
  minimizeButton: {
    padding: 6,
    alignItems: 'center',
    justifyContent: 'center',
  },
  headerCenter: {
    flex: 1,
    alignItems: 'center',
    paddingHorizontal: 12,
  },
  headerSubtitle: {
    fontSize: 11,
    fontWeight: '700',
    color: '#AAAAAA',
    letterSpacing: 1.2,
    marginBottom: 2,
  },
  headerTitle: {
    fontSize: 14,
    fontWeight: '600',
    color: '#FFFFFF',
    textAlign: 'center',
  },
  headerAction: {
    padding: 6,
    alignItems: 'center',
    justifyContent: 'center',
  },
  headerCornerBtnBackdrop: {
    position: 'absolute',
    width: 40,
    height: 40,
    borderRadius: 20,
    backgroundColor: 'rgba(0, 0, 0, 0.48)',
  },
  centerStageContainer: {
    alignItems: 'center',
    justifyContent: 'center',
    height: ARTWORK_SIZE,
    width: '100%',
    marginVertical: 4,
  },
  artworkWrapper: {
    width: ARTWORK_BOX_SIZE,
    height: ARTWORK_BOX_SIZE,
    aspectRatio: 1,
    flexShrink: 0,
    borderRadius: 16,
    overflow: 'hidden',
    backgroundColor: '#161616',
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 10 },
    shadowOpacity: 0.45,
    shadowRadius: 20,
    elevation: 12,
    position: 'relative',
  },
  artwork: {
    width: '100%',
    height: '100%',
  },
  artworkLetterboxCrop: {
    transform: [{ scale: 1.35 }],
  },
  artworkPendingReveal: {
    opacity: 0,
  },
  artworkFallback: {
    width: '100%',
    height: '100%',
    backgroundColor: '#161616',
    alignItems: 'center',
    justifyContent: 'center',
  },
  adjacentArtworkWrapper: {
    position: 'absolute',
  },
  artworkSeekOverlay: {
    position: 'absolute',
    bottom: 12,
    left: 12,
    right: 12,
    flexDirection: 'row',
    justifyContent: 'space-between',
    zIndex: 10,
  },
  artworkSeekButton: {
    backgroundColor: 'rgba(0, 0, 0, 0.6)',
    borderRadius: 16,
    paddingHorizontal: 10,
    paddingVertical: 6,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.12)',
  },
  artworkSeekLabel: {
    color: '#FFFFFF',
    fontSize: 10,
    fontWeight: '700',
  },
  cardDeckSwipePeek: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 12,
    paddingHorizontal: 16,
    marginTop: 4,
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.16)',
    borderBottomWidth: 0,
  },
  cardDeckSwipePeekLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  cardDeckSwipePeekTitles: {
    justifyContent: 'center',
  },
  cardDeckSwipePeekTitle: {
    color: '#FFFFFF',
    fontSize: 14,
    fontWeight: '700',
    letterSpacing: -0.2,
  },
  cardDeckSwipePeekText: {
    color: 'rgba(255, 255, 255, 0.8)',
    fontSize: 11,
    fontWeight: '500',
    marginTop: 1,
  },
  cardDeckSwipePeekRight: {
    padding: 6,
    backgroundColor: 'rgba(255, 255, 255, 0.18)',
    borderRadius: 14,
    alignItems: 'center',
    justifyContent: 'center',
  },
  cardDeckLyricsCard: {
    borderRadius: 24,
    padding: 16,
    marginTop: 8,
    marginBottom: 16,
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.14)',
  },
  cardDeckCardHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 2,
    marginBottom: 12,
  },
  cardDeckCardHeaderLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  cardDeckCardTitleBlock: {
    justifyContent: 'center',
  },
  cardDeckCardTitle: {
    fontSize: 16,
    fontWeight: '700',
    color: '#FFFFFF',
    letterSpacing: -0.2,
  },
  cardDeckCardSubtitle: {
    fontSize: 11,
    color: 'rgba(255, 255, 255, 0.75)',
    fontWeight: '500',
    marginTop: 1,
  },
  cardDeckLyricsExpandBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    backgroundColor: 'rgba(255, 255, 255, 0.18)',
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 14,
  },
  cardDeckLyricsExpandText: {
    color: '#FFFFFF',
    fontSize: 11,
    fontWeight: '700',
    letterSpacing: 0.5,
  },
  cardDeckLyricsScroll: {
    height: 250,
  },
  cardDeckLyricsScrollExpanded: {
    height: 480,
  },
  cardDeckLyricsContent: {
    paddingVertical: 10,
  },
  lyricLineButton: {
    paddingVertical: 8,
    alignItems: 'flex-start',
  },
  lyricLineText: {
    color: 'rgba(255, 255, 255, 0.45)',
    fontSize: 18,
    fontWeight: '600',
    lineHeight: 26,
    textAlign: 'left',
  },
  lyricLineTextActive: {
    color: '#FFFFFF',
    fontSize: 22,
    fontWeight: '800',
    lineHeight: 30,
    textShadowColor: 'rgba(255, 255, 255, 0.3)',
    textShadowOffset: { width: 0, height: 1 },
    textShadowRadius: 6,
  },
  cardDeckLyricsFooter: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    marginTop: 12,
    paddingTop: 10,
    borderTopWidth: 1,
    borderTopColor: 'rgba(255, 255, 255, 0.1)',
  },
  cardDeckLyricsFooterText: {
    color: 'rgba(255, 255, 255, 0.65)',
    fontSize: 11,
    fontWeight: '500',
  },
  cardDeckArtistSection: {
    paddingTop: 10,
    paddingBottom: 20,
    borderBottomWidth: 1,
    borderBottomColor: 'rgba(255, 255, 255, 0.08)',
  },
  cardDeckArtistHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 14,
  },
  cardDeckSectionTitle: {
    fontSize: 17,
    fontWeight: '700',
    color: '#FFFFFF',
    letterSpacing: -0.2,
  },
  cardDeckArtistProfileLink: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 2,
    paddingVertical: 4,
    paddingLeft: 8,
  },
  cardDeckArtistProfileLinkText: {
    color: 'rgba(255, 255, 255, 0.72)',
    fontSize: 13,
    fontWeight: '600',
  },
  cardDeckArtistHero: {
    flexDirection: 'row',
    alignItems: 'center',
    marginBottom: 12,
  },
  cardDeckArtistAvatar: {
    width: 48,
    height: 48,
    borderRadius: 24,
    backgroundColor: 'rgba(255, 255, 255, 0.10)',
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.12)',
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: 12,
    overflow: 'hidden',
  },
  cardDeckArtistAvatarImg: {
    width: '100%',
    height: '100%',
    borderRadius: 24,
  },
  cardDeckArtistMeta: {
    flex: 1,
  },
  cardDeckArtistName: {
    color: '#FFFFFF',
    fontSize: 16.5,
    fontWeight: '700',
    letterSpacing: -0.2,
  },
  cardDeckArtistSub: {
    color: 'rgba(255, 255, 255, 0.62)',
    fontSize: 12.5,
    fontWeight: '500',
    marginTop: 2,
  },
  cardDeckArtistBio: {
    color: 'rgba(255, 255, 255, 0.74)',
    fontSize: 13.5,
    lineHeight: 20,
  },
  cardDeckBioToggleBtn: {
    alignSelf: 'flex-start',
    marginTop: 8,
    paddingVertical: 2,
  },
  cardDeckBioToggleText: {
    color: '#FFFFFF',
    fontSize: 12.5,
    fontWeight: '700',
  },
  cardDeckRelatedSection: {
    paddingTop: 22,
    paddingBottom: 8,
  },
  cardDeckRelatedSectionTitle: {
    fontSize: 17,
    fontWeight: '700',
    color: '#FFFFFF',
    letterSpacing: -0.2,
    marginBottom: 14,
  },
  radioChipsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    marginBottom: 14,
  },
  radioChipButton: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
    backgroundColor: 'rgba(255, 255, 255, 0.10)',
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.10)',
    borderRadius: 999,
    paddingHorizontal: 14,
    paddingVertical: 9,
  },
  radioChipText: {
    color: '#FFFFFF',
    fontSize: 13,
    fontWeight: '600',
    flexShrink: 1,
  },
  cardDeckRelatedRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 9,
  },
  cardDeckRelatedLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    flex: 1,
    minWidth: 0,
    marginRight: 10,
  },
  cardDeckRelatedInfo: {
    flex: 1,
    minWidth: 0,
  },
  cardDeckRelatedTrackTitle: {
    color: '#FFFFFF',
    fontSize: 14.5,
    fontWeight: '600',
  },
  cardDeckRelatedMetaRow: {
    marginTop: 2,
  },
  cardDeckRelatedSubtitle: {
    color: 'rgba(255, 255, 255, 0.60)',
    fontSize: 12.5,
  },
  relatedDurationText: {
    color: 'rgba(255, 255, 255, 0.50)',
    fontSize: 12,
    fontVariant: ['tabular-nums'],
    flexShrink: 0,
    marginRight: 10,
  },
  relatedThumbImg: {
    width: 48,
    height: 48,
    borderRadius: 6,
    backgroundColor: 'rgba(255, 255, 255, 0.08)',
  },
  relatedThumbFallback: {
    width: 48,
    height: 48,
    borderRadius: 6,
    backgroundColor: 'rgba(255, 255, 255, 0.08)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  relatedQueueAddBtn: {
    padding: 6,
  },
  relatedSkeletonWrap: {
    marginTop: 4,
    gap: 8,
  },
  queueSheetContainer: {
    backgroundColor: '#181818',
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    maxWidth: 540,
    width: '100%',
    maxHeight: SCREEN_HEIGHT * 0.82 + 72,
    alignSelf: 'center',
    marginBottom: -72,
    paddingBottom: (Platform.OS === 'ios' ? 30 : 18) + 72,
  },
  queueSheetHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 20,
    paddingTop: 2,
    paddingBottom: 14,
  },
  queueSheetTitle: {
    color: '#FFFFFF',
    fontSize: 22,
    fontWeight: '700',
    letterSpacing: -0.3,
  },
  queueSheetSubtitle: {
    color: '#AAAAAA',
    fontSize: 12,
    fontWeight: '500',
    marginTop: 2,
  },
  queueEditButton: {
    backgroundColor: '#2A2A2A',
    paddingHorizontal: 14,
    paddingVertical: 7,
    borderRadius: 9999,
  },
  queueEditButtonActive: {
    backgroundColor: '#FFFFFF',
  },
  queueEditButtonText: {
    color: '#FFFFFF',
    fontSize: 12,
    fontWeight: '700',
  },
  queueEditButtonTextActive: {
    color: '#030303',
  },
  queueNowPlayingRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 20,
    paddingVertical: 8,
    gap: 12,
  },
  queueNowPlayingThumbContainer: {
    width: 44,
    height: 44,
    borderRadius: 6,
    overflow: 'hidden',
    backgroundColor: '#282828',
    position: 'relative',
  },
  queueThumbImg: {
    width: 44,
    height: 44,
    borderRadius: 6,
    backgroundColor: '#282828',
  },
  queueThumbFallback: {
    width: 44,
    height: 44,
    borderRadius: 6,
    backgroundColor: '#282828',
    alignItems: 'center',
    justifyContent: 'center',
  },
  queueNowPlayingTitle: {
    color: theme.colors.brandPrimary,
    fontSize: 15,
    fontWeight: '700',
  },
  queueNowPlayingPlayBtn: {
    width: 36,
    height: 36,
    borderRadius: 18,
    backgroundColor: '#FFFFFF',
    alignItems: 'center',
    justifyContent: 'center',
    marginLeft: 8,
  },
  queueNowPlayingPlayBtnOutline: {
    backgroundColor: 'transparent',
    borderWidth: 1.5,
    borderColor: '#FFFFFF',
  },
  queueSheetDivider: {
    height: 1,
    backgroundColor: 'rgba(255, 255, 255, 0.08)',
    marginHorizontal: 20,
    marginVertical: 12,
  },
  queueSectionHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 20,
    marginBottom: 8,
  },
  queueSectionLabel: {
    color: '#FFFFFF',
    fontSize: 14,
    fontWeight: '700',
  },
  queueSectionMeta: {
    color: '#888888',
    fontSize: 12,
    fontWeight: '500',
  },
  queueSheetListWrap: {
    position: 'relative',
    flexGrow: 0,
    maxHeight: SCREEN_HEIGHT * 0.42,
  },
  queueSheetList: {
    flexGrow: 0,
    maxHeight: SCREEN_HEIGHT * 0.42,
  },
  queueSheetListContent: {
    paddingHorizontal: 20,
    paddingBottom: 12,
  },
  queueSheetListSlots: {
    position: 'relative',
  },
  queueTrackSlot: {
    position: 'absolute',
    left: 0,
    right: 0,
    top: 0,
    height: QUEUE_ROW_HEIGHT,
  },
  queueTrackRow: {
    flexDirection: 'row',
    alignItems: 'center',
    height: QUEUE_ROW_HEIGHT,
    marginHorizontal: -8,
    paddingHorizontal: 8,
    borderRadius: 10,
  },
  queueOverlayCard: {
    position: 'absolute',
    left: 12,
    right: 12,
    top: 0,
    height: QUEUE_ROW_HEIGHT,
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 8,
    borderRadius: 10,
    backgroundColor: '#2A2A2A',
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: 'rgba(255, 255, 255, 0.10)',
    zIndex: 30,
  },
  queueTrackSelectWrap: {
    flex: 1,
    height: '100%',
  },
  queueTrackSelectArea: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    height: '100%',
  },
  queueDragHandle: {
    width: 44,
    height: QUEUE_ROW_HEIGHT,
    alignItems: 'center',
    justifyContent: 'center',
  },
  queueDragHandleBars: {
    gap: 3.5,
    alignItems: 'center',
    justifyContent: 'center',
  },
  queueDragHandleBar: {
    width: 16,
    height: 1.5,
    borderRadius: 1,
    backgroundColor: '#888888',
  },
  queueItemMeta: {
    flex: 1,
    minWidth: 0,
  },
  queueItemTitle: {
    color: '#FFFFFF',
    fontSize: 14,
    fontWeight: '600',
  },
  queueItemArtist: {
    color: '#AAAAAA',
    fontSize: 12,
    marginTop: 2,
  },
  queueBottomBar: {
    flexDirection: 'row',
    gap: 10,
    paddingHorizontal: 20,
    paddingTop: 12,
    borderTopWidth: 1,
    borderTopColor: 'rgba(255, 255, 255, 0.06)',
  },
  queueBottomAction: {
    flex: 1,
    backgroundColor: '#2A2A2A',
    borderRadius: 12,
    paddingVertical: 12,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 5,
  },
  queueBottomActionText: {
    color: '#FFFFFF',
    fontSize: 12,
    fontWeight: '600',
  },
  queueBottomActionTextActive: {
    color: theme.colors.brandPrimary,
  },
  queueActionsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    marginLeft: 8,
  },
  queueMoveControls: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 2,
  },
  queueSmallBtn: {
    padding: 6,
    alignItems: 'center',
    justifyContent: 'center',
  },
  queuePlaceholderBox: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 40,
    gap: 8,
  },
  queuePlaceholderTitle: {
    color: '#FFFFFF',
    fontSize: 14,
    fontWeight: '700',
  },
  queuePlaceholderSub: {
    color: '#AAAAAA',
    fontSize: 12,
    textAlign: 'center',
    paddingHorizontal: 16,
  },
  lyricsScrollView: {
    flex: 1,
  },
  lyricsContentContainer: {
    paddingVertical: 24,
  },
  relatedScrollView: {
    flex: 1,
  },
  relatedArtistHero: {
    flexDirection: 'row',
    alignItems: 'center',
    padding: 10,
    backgroundColor: 'rgba(255, 255, 255, 0.06)',
    borderRadius: 8,
    marginBottom: 12,
  },
  relatedAvatar: {
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: '#FF0000',
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: 12,
  },
  relatedArtistMeta: {
    flex: 1,
  },
  relatedArtistName: {
    color: '#FFFFFF',
    fontSize: 15,
    fontWeight: '700',
  },
  relatedArtistSub: {
    color: '#AAAAAA',
    fontSize: 11,
  },
  relatedSectionHeading: {
    color: '#FFFFFF',
    fontSize: 13,
    fontWeight: '700',
    marginBottom: 8,
    letterSpacing: 0.2,
  },
  relatedTrackCard: {
    flexDirection: 'row',
    alignItems: 'center',
    padding: 10,
    backgroundColor: '#181818',
    borderRadius: 6,
    gap: 12,
  },
  relatedTrackInfo: {
    flex: 1,
  },
  relatedTrackTitle: {
    color: '#FFFFFF',
    fontSize: 13,
    fontWeight: '600',
  },
  relatedTrackSubtitle: {
    color: '#AAAAAA',
    fontSize: 11,
    marginTop: 2,
  },
  metadataRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 6,
  },
  titleCol: {
    flex: 1,
    marginRight: 16,
  },
  titleWithChevron: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  titleMarqueeContainer: {
    flexShrink: 1,
    minWidth: 0,
  },
  titleChevron: {
    marginLeft: 6,
    opacity: 0.8,
  },
  trackTitle: {
    fontSize: 22,
    fontWeight: '700',
    color: '#FFFFFF',
    letterSpacing: -0.3,
  },
  trackArtist: {
    fontSize: 15,
    color: '#AAAAAA',
    fontWeight: '500',
    marginTop: 3,
  },
  favoriteButton: {
    padding: 6,
  },
  scrubberContainer: {
    marginVertical: 4,
  },
  touchableBarArea: {
    paddingVertical: 12,
    position: 'relative',
    justifyContent: 'center',
  },
  trackBackground: {
    height: 3,
    backgroundColor: 'rgba(255, 255, 255, 0.2)',
    borderRadius: 1.5,
    overflow: 'hidden',
  },
  trackFill: {
    height: '100%',
    backgroundColor: '#FFFFFF',
    borderRadius: 1.5,
  },
  scrubberThumb: {
    position: 'absolute',
    top: 8,
    width: 11,
    height: 11,
    borderRadius: 5.5,
    backgroundColor: '#FFFFFF',
    marginLeft: -5.5,
  },
  scrubberThumbActive: {
    transform: [{ scale: 1.4 }],
    backgroundColor: '#FFFFFF',
  },
  timeRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    marginTop: 4,
  },
  timeText: {
    color: '#AAAAAA',
    fontSize: 12,
    fontWeight: '500',
    fontVariant: ['tabular-nums'],
  },
  controlsContainer: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginVertical: 12,
    paddingHorizontal: 8,
  },
  sideControlButton: {
    width: 44,
    height: 44,
    alignItems: 'center',
    justifyContent: 'center',
    position: 'relative',
  },
  sideControlActiveDot: {
    position: 'absolute',
    bottom: 2,
    width: 4,
    height: 4,
    borderRadius: 2,
    backgroundColor: theme.colors.brandPrimary,
  },
  seekButton: {
    alignItems: 'center',
    justifyContent: 'center',
    width: 44,
    height: 44,
    position: 'relative',
  },
  seekLabel: {
    position: 'absolute',
    color: '#AAAAAA',
    fontSize: 9,
    fontWeight: '800',
    top: 14,
  },
  skipButton: {
    padding: 8,
    alignItems: 'center',
    justifyContent: 'center',
  },
  mainPlayButton: {
    width: 72,
    height: 72,
    borderRadius: 36,
    backgroundColor: '#FFFFFF',
    alignItems: 'center',
    justifyContent: 'center',
    shadowColor: '#000000',
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.4,
    shadowRadius: 10,
    // Evita artefato de sombra octogonal do HWUI do Android quando o botão preenchido entra em opacity < 1
    elevation: 0,
  },
  mainPlayButtonOutline: {
    backgroundColor: 'transparent',
    borderWidth: 1.5,
    borderColor: '#FFFFFF',
    shadowOpacity: 0,
  },
  sheetTabsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 4,
  },
  sheetTabButton: {
    width: 44,
    height: 44,
    borderRadius: 22,
    alignItems: 'center',
    justifyContent: 'center',
  },
  sheetTabButtonActive: {
    backgroundColor: 'rgba(255, 255, 255, 0.12)',
  },
  modalSheetOverlay: {
    ...StyleSheet.absoluteFillObject,
    zIndex: 9999,
    overflow: 'hidden',
  },
  sheetBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(0, 0, 0, 0.75)',
    justifyContent: 'flex-end',
  },
  sheetContainer: {
    backgroundColor: '#181818',
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    borderTopWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.08)',
    marginBottom: -72,
    paddingBottom: (Platform.OS === 'ios' ? 36 : 24) + 72,
    maxWidth: 540,
    width: '100%',
    alignSelf: 'center',
    shadowColor: '#000000',
    shadowOffset: { width: 0, height: -6 },
    shadowOpacity: 0.7,
    shadowRadius: 18,
    elevation: 24,
  },
  sheetDragArea: {
    width: '100%',
    paddingTop: 12,
    paddingBottom: 10,
    alignItems: 'center',
    justifyContent: 'center',
  },
  sheetDragHandle: {
    width: 40,
    height: 4,
    borderRadius: 2,
    backgroundColor: 'rgba(255, 255, 255, 0.35)',
    alignSelf: 'center',
  },
  sheetHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 20,
    paddingTop: 8,
  },
  sheetHeaderInfo: {
    flex: 1,
    marginRight: 16,
  },
  sheetTitle: {
    color: '#FFFFFF',
    fontSize: 17,
    fontWeight: '700',
    letterSpacing: -0.2,
    marginBottom: 4,
  },
  sheetSubtitle: {
    color: '#AAAAAA',
    fontSize: 13,
  },
  sheetCloseButton: {
    padding: 6,
    justifyContent: 'center',
    alignItems: 'center',
  },
  sheetDivider: {
    height: 1,
    backgroundColor: 'rgba(255, 255, 255, 0.08)',
    marginVertical: 14,
  },
  quickTilesRow: {
    flexDirection: 'row',
    gap: 10,
    paddingHorizontal: 20,
    marginBottom: 10,
  },
  quickTile: {
    flex: 1,
    backgroundColor: '#2A2A2A',
    borderRadius: 10,
    paddingVertical: 14,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
  },
  quickTileText: {
    color: '#FFFFFF',
    fontSize: 12,
    fontWeight: '600',
    textAlign: 'center',
  },
  sheetActionsList: {
    paddingTop: 6,
  },
  sheetActionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 16,
    paddingHorizontal: 20,
    paddingVertical: 14,
  },
  sheetActionText: {
    color: '#FFFFFF',
    fontSize: 15,
    fontWeight: '500',
  },
  artistPickerAvatar: {
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: 'rgba(255, 255, 255, 0.10)',
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'hidden',
  },
  artistPickerAvatarImg: {
    width: '100%',
    height: '100%',
    borderRadius: 22,
  },
});
