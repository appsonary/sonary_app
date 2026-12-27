import React, { memo, useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Animated,
  FlatList,
  Modal,
  Platform,
  StyleProp,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
  ViewStyle,
} from 'react-native';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronRight,
  FileDown,
  FileJson,
  Heart,
  ListMusic,
  Plus,
  X,
} from 'lucide-react-native';
import { LinearGradient } from 'expo-linear-gradient';
import { ExternalImportSource } from '../services/api';
import {
  ExternalImportJobState,
  formatExternalImportPending,
  getExternalImportJobSnapshot,
  getExternalImportPendingCounts,
  subscribeExternalImportJob,
} from '../services/externalImportQueue';
import {
  FAVORITES_PLAYLIST_ID,
  PlaylistSummary,
} from '../services/database';
import { MaterialTextInput } from './MaterialTextInput';
import { SearchPillInput } from './SearchBarSection';
import { PlaylistCover } from './PlaylistCover';
import { ImportSourceIcon } from './ImportSourceIcon';
import { useBottomSheetController } from './sheetMotion';
import { theme } from '../theme';
import { BACK_PRIORITY, useBackHandler, useBackModalLock } from '../services/backNavigation';

const QUICK_CREATE_MAX_LENGTH = 50;

export const FAVORITES_SURFACE_COLORS = ['#2E0B12', '#17090D', '#101012'] as const;
export const FAVORITES_BADGE_COLORS = ['#D91B2C', '#7A0B1B'] as const;

export const FavoritesRubyBadge: React.FC<{
  iconSize?: number;
  style?: StyleProp<ViewStyle>;
}> = ({ iconSize = 26, style }) => (
  <LinearGradient
    colors={[...FAVORITES_BADGE_COLORS]}
    start={{ x: 0, y: 0 }}
    end={{ x: 1, y: 1 }}
    style={style}
  >
    <Heart color="#FFFFFF" fill="#FFFFFF" size={iconSize} />
  </LinearGradient>
);

const LibraryExternalImportBanner: React.FC<{
  externalImportJob?: ExternalImportJobState | null;
  onOpenExternalImportStatus?: () => void;
  onDismissExternalImportBanner?: () => void;
}> = ({
  externalImportJob,
  onOpenExternalImportStatus,
  onDismissExternalImportBanner,
}) => {
  const [internalJob, setInternalJob] = useState<ExternalImportJobState | null>(() =>
    externalImportJob !== undefined ? null : getExternalImportJobSnapshot()
  );

  useEffect(() => {
    if (externalImportJob !== undefined) return;
    setInternalJob(getExternalImportJobSnapshot());
    return subscribeExternalImportJob(setInternalJob);
  }, [externalImportJob !== undefined]);

  const activeJob = externalImportJob !== undefined ? externalImportJob : internalJob;
  if (!activeJob || activeJob.status === 'idle') return null;

  const isRunning = activeJob.status === 'running';
  const isPaused = activeJob.status === 'paused_offline';
  const isCancelled = activeJob.status === 'cancelled';
  const isFinished = activeJob.status === 'completed' || isCancelled;
  const activePl =
    activeJob.playlists[activeJob.activePlaylistIndex] ??
    activeJob.playlists[0] ??
    null;
  const doneCount = activePl?.resolvedIndices.length ?? 0;
  const totalCount = activePl?.tracks.length ?? 0;
  const pct = totalCount > 0 ? Math.min(100, Math.round((doneCount / totalCount) * 100)) : 0;
  const pendingLabel = formatExternalImportPending(activeJob);
  const hasNotFound = isFinished && getExternalImportPendingCounts(activeJob).notFound > 0;

  const bannerTitle = isRunning
    ? `Sincronizando ${activePl?.name || 'playlist'}`
    : isPaused
      ? 'Sincronização pausada'
      : isCancelled
        ? 'Importação cancelada'
        : 'Importação concluída';

  const trackCountLabel = `${doneCount} de ${totalCount} ${
    totalCount === 1 ? 'música' : 'músicas'
  }`;
  const runningStatusSuffix =
    activeJob.retryState?.kind === 'waiting_provider'
      ? 'Aguardando fonte...'
      : activeJob.retryState?.kind === 'retrying'
        ? 'Tentando novamente...'
        : 'Em segundo plano';

  const bannerSubtitle = isRunning
    ? `${trackCountLabel} • ${runningStatusSuffix}`
    : isPaused
      ? activeJob.pauseReason === 'provider_unresponsive'
        ? 'Fonte sem resposta • Toque para ver'
        : 'Retoma automaticamente ao reconectar'
      : pendingLabel
        ? `${pendingLabel} • Toque para ver`
        : `${activeJob.playlistsImported} ${
            activeJob.playlistsImported === 1
              ? 'playlist importada'
              : 'playlists importadas'
          }`;

  return (
    <View style={styles.importBannerWrapper} testID="library-external-import-banner">
      <View
        style={[
          styles.importBannerCard,
          isPaused && styles.importBannerCardPaused,
        ]}
      >
        <View style={styles.importBannerRow}>
          <TouchableOpacity
            style={styles.importBannerMainPress}
            onPress={() => onOpenExternalImportStatus?.()}
            activeOpacity={0.78}
            accessibilityRole="button"
            accessibilityLabel={`${bannerTitle}. ${bannerSubtitle}`}
            testID="library-external-import-banner-press"
          >
            <View style={styles.importBannerIconWrap}>
              {isRunning ? (
                <ActivityIndicator size="small" color={theme.colors.brandPrimary} />
              ) : isPaused || isCancelled || hasNotFound ? (
                <AlertTriangle color={theme.colors.warning} size={18} />
              ) : (
                <CheckCircle2 color="#4ADE80" size={18} />
              )}
            </View>

            <View style={styles.importBannerInfo}>
              <Text style={styles.importBannerTitle} numberOfLines={1}>
                {bannerTitle}
              </Text>
              <Text style={styles.importBannerSubtitle} numberOfLines={1}>
                {bannerSubtitle}
              </Text>
            </View>

            {!(isFinished && onDismissExternalImportBanner) && (
              <ChevronRight color="#AAAAAA" size={18} />
            )}
          </TouchableOpacity>

          {isFinished && onDismissExternalImportBanner && (
            <TouchableOpacity
              style={styles.importBannerDismissBtn}
              onPress={() => onDismissExternalImportBanner()}
              hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
              accessibilityRole="button"
              accessibilityLabel="Dispensar aviso de importação"
              testID="library-external-import-banner-dismiss"
            >
              <X color="#AAAAAA" size={16} />
            </TouchableOpacity>
          )}
        </View>

        {(isRunning || isPaused) && (
          <View style={styles.importBannerProgressTrack}>
            <View
              style={[
                styles.importBannerProgressFill,
                isPaused && styles.importBannerProgressFillPaused,
                { width: `${pct}%` },
              ]}
            />
          </View>
        )}
      </View>
    </View>
  );
};

export interface LibrarySectionProps {
  playlists: PlaylistSummary[];
  isLoading: boolean;
  isQuickCreateVisible: boolean;
  quickCreateName: string;
  onChangeQuickCreateName: (text: string) => void;
  onToggleQuickCreate: () => void;
  onSubmitQuickCreate: () => void;
  onSelectPlaylist: (playlistId: string) => void;
  onPrefetchPlaylist?: (playlistId: string) => void;
  onImportPlaylist?: () => void;
  isImportingPlaylist?: boolean;
  externalImportSources?: ExternalImportSource[];
  onImportExternalService?: () => void;
  externalImportJob?: ExternalImportJobState | null;
  onOpenExternalImportStatus?: () => void;
  onDismissExternalImportBanner?: () => void;
}

const LibrarySectionInner: React.FC<LibrarySectionProps> = ({
  playlists,
  isLoading,
  isQuickCreateVisible,
  quickCreateName,
  onChangeQuickCreateName,
  onToggleQuickCreate,
  onSubmitQuickCreate,
  onSelectPlaylist,
  onPrefetchPlaylist,
  onImportPlaylist,
  isImportingPlaylist = false,
  externalImportSources = [],
  onImportExternalService,
  externalImportJob,
  onOpenExternalImportStatus,
  onDismissExternalImportBanner,
}) => {
  const [searchQuery, setSearchQuery] = useState('');
  const [isImportSheetVisible, setIsImportSheetVisible] = useState(false);

  const hasExternalSources = Boolean(
    externalImportSources.length > 0 && onImportExternalService
  );

  useEffect(() => {
    if (!hasExternalSources && isImportSheetVisible) {
      setIsImportSheetVisible(false);
    }
  }, [hasExternalSources, isImportSheetVisible]);

  useBackModalLock(isImportSheetVisible);

  const {
    translateY: importSheetTranslateY,
    backdropOpacity: importSheetBackdropOpacity,
    onModalShow: onImportSheetShow,
    onSheetLayout: onImportSheetLayout,
    dismissSheet: dismissImportSheet,
    panResponder: importSheetPanResponder,
  } = useBottomSheetController({
    visible: isImportSheetVisible,
    onClose: () => setIsImportSheetVisible(false),
    initialOffset: 280,
    dismissOffset: 340,
  });

  const handlePressImportButton = () => {
    if (hasExternalSources) {
      setIsImportSheetVisible(true);
      return;
    }
    onImportPlaylist?.();
  };

  useBackHandler(
    searchQuery.trim().length > 0,
    () => {
      setSearchQuery('');
      return true;
    },
    BACK_PRIORITY.SUBSCREEN_MODE
  );

  const filteredPlaylists = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return playlists;
    return playlists.filter(
      (pl) =>
        pl.name.toLowerCase().includes(q) ||
        (pl.description ? pl.description.toLowerCase().includes(q) : false)
    );
  }, [playlists, searchQuery]);

  const firstUserPlaylistId = useMemo(
    () => filteredPlaylists.find((pl) => pl.id !== FAVORITES_PLAYLIST_ID)?.id ?? null,
    [filteredPlaylists]
  );

  return (
    <View style={styles.container}>
      {/* Header com botão de Criar Playlist */}
      <View style={styles.playlistTabHeader}>
        <Text style={styles.sectionHeaderTitle}>Sua Biblioteca</Text>
        <View style={styles.headerActions}>
          {(onImportPlaylist || hasExternalSources) && (
            <TouchableOpacity
              style={[
                styles.importPlaylistButton,
                isImportingPlaylist && styles.importPlaylistButtonDisabled,
              ]}
              onPress={handlePressImportButton}
              disabled={isImportingPlaylist}
              activeOpacity={0.7}
              accessibilityRole="button"
              accessibilityLabel="Importar playlist"
              testID="library-import-playlist-button"
            >
              {isImportingPlaylist ? (
                <ActivityIndicator size="small" color="#FFFFFF" />
              ) : (
                <FileDown color="#FFFFFF" size={14} />
              )}
              <Text style={styles.createPlaylistButtonText}>Importar</Text>
            </TouchableOpacity>
          )}
          <TouchableOpacity
            style={[
              styles.createPlaylistButton,
              isQuickCreateVisible && styles.createPlaylistButtonOpen,
            ]}
            onPress={onToggleQuickCreate}
            activeOpacity={0.7}
            accessibilityRole="button"
            accessibilityLabel="Criar nova playlist"
          >
            {isQuickCreateVisible ? (
              <X color="#FFFFFF" size={15} />
            ) : (
              <Plus color="#FFFFFF" size={15} />
            )}
            <Text style={styles.createPlaylistButtonText}>
              {isQuickCreateVisible ? 'Fechar' : 'Nova'}
            </Text>
          </TouchableOpacity>
        </View>
      </View>

      {/* Input de Criação Rápida Inline (Material-inspired, sem caixa de fundo) */}
      {isQuickCreateVisible && (
        <View style={styles.quickCreateBox}>
          <MaterialTextInput
            label="NOVA PLAYLIST"
            placeholder="Dê um nome à playlist..."
            accessibilityLabel="Nome da nova playlist"
            clearAccessibilityLabel="Limpar nome da playlist"
            value={quickCreateName}
            onChangeText={onChangeQuickCreateName}
            maxLength={QUICK_CREATE_MAX_LENGTH}
            autoFocus={true}
            onSubmitEditing={onSubmitQuickCreate}
            returnKeyType="done"
          />
          <View style={styles.quickCreateFooter}>
            <View style={styles.quickCreateMeta}>
              <ListMusic color="#71717A" size={14} />
              <Text style={styles.quickCreateCounter}>
                {`${quickCreateName.length}/${QUICK_CREATE_MAX_LENGTH}`}
              </Text>
            </View>
            <View style={styles.quickCreateActions}>
              <TouchableOpacity
                style={styles.quickCreateCancelBtn}
                onPress={onToggleQuickCreate}
                accessibilityRole="button"
                accessibilityLabel="Cancelar"
              >
                <Text style={styles.quickCreateCancelText}>Cancelar</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={[
                  styles.quickCreateConfirmBtn,
                  !quickCreateName.trim() && styles.quickCreateConfirmBtnDisabled,
                ]}
                onPress={onSubmitQuickCreate}
                disabled={!quickCreateName.trim()}
                accessibilityRole="button"
                accessibilityLabel="Criar"
              >
                <Text style={styles.quickCreateConfirmText}>Criar</Text>
              </TouchableOpacity>
            </View>
          </View>
        </View>
      )}

      {/* Banner compacto de importação externa em segundo plano / conclusão */}
      <LibraryExternalImportBanner
        externalImportJob={externalImportJob}
        onOpenExternalImportStatus={onOpenExternalImportStatus}
        onDismissExternalImportBanner={onDismissExternalImportBanner}
      />

      {/* Barra de Pesquisa de Playlists */}
      {playlists.length > 0 && (
        <View style={styles.searchPillWrapper}>
          <SearchPillInput
            value={searchQuery}
            onChangeText={setSearchQuery}
            placeholder="Buscar playlists..."
            accessibilityLabel="Buscar playlists"
            clearAccessibilityLabel="Limpar busca de playlists"
          />
        </View>
      )}

      {/* Lista de Playlists (sem skeleton; transição fade no App controla a troca de aba) */}
      {isLoading && playlists.length === 0 ? null : (
        <FlatList
          data={filteredPlaylists}
          keyExtractor={(item) => item.id}
          contentContainerStyle={styles.listContent}
          showsVerticalScrollIndicator={false}
          initialNumToRender={12}
          maxToRenderPerBatch={10}
          windowSize={7}
          removeClippedSubviews={Platform.OS === 'android'}
          renderItem={({ item }) => {
            const isSystemFavorites = item.id === FAVORITES_PLAYLIST_ID;

            if (isSystemFavorites) {
              return (
                <TouchableOpacity
                  style={styles.favoritesHeroWrapper}
                  onPressIn={() => onPrefetchPlaylist?.(item.id)}
                  onPress={() => onSelectPlaylist(item.id)}
                  activeOpacity={0.8}
                  accessibilityRole="button"
                  accessibilityLabel="Abrir playlist Músicas Curtidas"
                >
                  <LinearGradient
                    colors={[...FAVORITES_SURFACE_COLORS]}
                    start={{ x: 0, y: 0 }}
                    end={{ x: 1, y: 1 }}
                    style={styles.favoritesHeroCard}
                  >
                    <FavoritesRubyBadge
                      iconSize={26}
                      style={styles.favoritesHeroIconWrapper}
                    />
                    <View style={styles.favoritesHeroInfo}>
                      <Text style={styles.favoritesHeroTitle}>{item.name}</Text>
                      <Text style={styles.favoritesHeroMeta}>
                        {`${item.trackCount} ${item.trackCount === 1 ? 'música curtida' : 'músicas curtidas'}`}
                      </Text>
                    </View>
                    <ChevronRight color="#AAAAAA" size={18} />
                  </LinearGradient>
                </TouchableOpacity>
              );
            }

            const showSectionHeader = item.id === firstUserPlaylistId;

            return (
              <View>
                {showSectionHeader && (
                  <Text style={styles.userPlaylistsHeader}>SUAS PLAYLISTS</Text>
                )}
                <TouchableOpacity
                  style={styles.playlistRowCard}
                  onPressIn={() => onPrefetchPlaylist?.(item.id)}
                  onPress={() => onSelectPlaylist(item.id)}
                  activeOpacity={0.7}
                  accessibilityRole="button"
                  accessibilityLabel={`Abrir playlist ${item.name}`}
                >
                  <PlaylistCover
                    thumbnailUrl={item.thumbnailUrl}
                    hasCustomCover={item.hasCustomCover}
                    coverThumbnails={item.coverThumbnails}
                    size={58}
                    borderRadius={10}
                    iconSize={24}
                    placeholderBackgroundColor={theme.colors.elevated}
                    style={styles.playlistRowThumbnail}
                  />
                  <View style={styles.playlistRowInfo}>
                    <Text style={styles.playlistRowName} numberOfLines={1}>
                      {item.name}
                    </Text>
                    <Text style={styles.playlistRowMeta}>
                      {`Playlist • ${item.trackCount} ${item.trackCount === 1 ? 'música' : 'músicas'}`}
                    </Text>
                  </View>
                  <ChevronRight color="#717171" size={18} />
                </TouchableOpacity>
              </View>
            );
          }}
          ListEmptyComponent={
            <View style={styles.emptyContainer}>
              <ListMusic color={theme.colors.textMuted} size={56} />
              <Text style={styles.emptyTitle}>
                {searchQuery.trim()
                  ? 'Nenhuma playlist encontrada'
                  : 'Nenhuma playlist criada'}
              </Text>
              <Text style={styles.emptySubtitle}>
                {searchQuery.trim()
                  ? `Não foram encontrados resultados para "${searchQuery}".`
                  : 'Toque em "Nova" acima para criar sua primeira playlist personalizada.'}
              </Text>
            </View>
          }
        />
      )}

      {/* Menu de folha (bottom sheet) para escolher origem da importação */}
      <Modal
        visible={isImportSheetVisible}
        transparent
        animationType="none"
        statusBarTranslucent
        onShow={onImportSheetShow}
        onRequestClose={() => dismissImportSheet()}
      >
        <Animated.View
          style={[styles.importSheetBackdrop, { opacity: importSheetBackdropOpacity }]}
        >
          <TouchableOpacity
            style={StyleSheet.absoluteFillObject}
            activeOpacity={1}
            onPress={() => dismissImportSheet()}
            accessibilityRole="button"
            accessibilityLabel="Fechar opções de importação"
          />
          <Animated.View
            onLayout={onImportSheetLayout}
            style={[
              styles.importSheetContainer,
              { transform: [{ translateY: importSheetTranslateY }] },
            ]}
            testID="library-import-options-sheet"
          >
            <View
              style={styles.importSheetDragArea}
              {...importSheetPanResponder.panHandlers}
            >
              <View style={styles.importSheetDragHandle} />
            </View>

            <View
              style={styles.importSheetHeader}
              {...importSheetPanResponder.panHandlers}
            >
              <View style={styles.importSheetHeaderInfo}>
                <Text style={styles.importSheetHeaderTitle}>Importar playlist</Text>
              </View>
              <TouchableOpacity
                style={styles.importSheetCloseBtn}
                onPress={() => dismissImportSheet()}
                accessibilityRole="button"
                accessibilityLabel="Fechar"
              >
                <X color="#AAAAAA" size={20} />
              </TouchableOpacity>
            </View>

            <View style={styles.importSheetDivider} />

            <View style={styles.importSheetOptionsList}>
              {onImportPlaylist && (
                <TouchableOpacity
                  style={styles.importSheetOptionRow}
                  onPress={() => dismissImportSheet(() => onImportPlaylist())}
                  activeOpacity={0.65}
                  accessibilityRole="button"
                  accessibilityLabel="Importar de arquivo"
                  testID="library-import-option-file"
                >
                  <FileJson color="#E4E4E7" size={20} />
                  <View style={styles.importSheetOptionTextCol}>
                    <Text style={styles.importSheetOptionTitle}>Importar de arquivo</Text>
                    <Text style={styles.importSheetOptionSubtitle} numberOfLines={1}>
                      Arquivo .json exportado pelo Sonary
                    </Text>
                  </View>
                </TouchableOpacity>
              )}

              {hasExternalSources && (
                <TouchableOpacity
                  style={styles.importSheetOptionRow}
                  onPress={() => dismissImportSheet(() => onImportExternalService?.())}
                  activeOpacity={0.65}
                  accessibilityRole="button"
                  accessibilityLabel="Importar de serviço"
                  testID="library-import-option-service"
                >
                  {/* Com várias fontes, o ícone de uma só seria enganoso: mantém o genérico */}
                  <ImportSourceIcon
                    iconBase64={
                      externalImportSources.length === 1
                        ? externalImportSources[0].iconBase64
                        : undefined
                    }
                    fallbackColor="#E4E4E7"
                  />
                  <View style={styles.importSheetOptionTextCol}>
                    <Text style={styles.importSheetOptionTitle}>Importar de serviço</Text>
                    <Text style={styles.importSheetOptionSubtitle} numberOfLines={1}>
                      {externalImportSources.map((s) => s.name).join(' • ')}
                    </Text>
                  </View>
                </TouchableOpacity>
              )}
            </View>
          </Animated.View>
        </Animated.View>
      </Modal>
    </View>
  );
};

const LibrarySectionBody = memo(LibrarySectionInner);

export function LibrarySection(props: LibrarySectionProps) {
  return <LibrarySectionBody {...props} />;
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: 'transparent',
  },
  playlistTabHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingTop: 12,
    paddingBottom: 8,
  },
  sectionHeaderTitle: {
    fontSize: theme.typography.fontSize.sectionTitle,
    fontWeight: theme.typography.fontWeight.bold,
    color: theme.colors.textPrimary,
    letterSpacing: -0.2,
  },
  searchPillWrapper: {
    paddingHorizontal: 16,
    paddingTop: 2,
    paddingBottom: 12,
  },
  importBannerWrapper: {
    paddingHorizontal: 16,
    paddingTop: 2,
    paddingBottom: 10,
  },
  importBannerCard: {
    backgroundColor: theme.colors.card,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.1)',
    overflow: 'hidden',
  },
  importBannerCardPaused: {
    borderColor: 'rgba(255, 193, 7, 0.35)',
  },
  importBannerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingRight: 8,
  },
  importBannerMainPress: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    paddingLeft: 12,
    paddingRight: 6,
    paddingVertical: 11,
    gap: 10,
  },
  importBannerIconWrap: {
    width: 28,
    height: 28,
    borderRadius: 14,
    backgroundColor: 'rgba(255, 255, 255, 0.06)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  importBannerInfo: {
    flex: 1,
  },
  importBannerTitle: {
    color: theme.colors.textPrimary,
    fontSize: 13.5,
    fontWeight: '700',
  },
  importBannerSubtitle: {
    color: theme.colors.textSecondary,
    fontSize: 12,
    marginTop: 2,
  },
  importBannerDismissBtn: {
    width: 32,
    height: 32,
    borderRadius: 16,
    alignItems: 'center',
    justifyContent: 'center',
  },
  importBannerProgressTrack: {
    height: 2.5,
    width: '100%',
    backgroundColor: 'rgba(255, 255, 255, 0.08)',
  },
  importBannerProgressFill: {
    height: '100%',
    backgroundColor: theme.colors.brandPrimary,
  },
  importBannerProgressFillPaused: {
    backgroundColor: theme.colors.warning,
  },
  importSheetBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(0, 0, 0, 0.72)',
    justifyContent: 'flex-end',
    overflow: 'hidden',
  },
  importSheetContainer: {
    backgroundColor: theme.colors.card,
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    marginBottom: -72,
    paddingBottom: 92,
    borderTopWidth: 1,
    borderColor: theme.colors.borderSubtle,
  },
  importSheetDragArea: {
    alignItems: 'center',
    paddingVertical: 10,
  },
  importSheetDragHandle: {
    width: 36,
    height: 4,
    borderRadius: 2,
    backgroundColor: 'rgba(255, 255, 255, 0.22)',
  },
  importSheetHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 20,
    paddingTop: 2,
    paddingBottom: 10,
    gap: 10,
  },
  importSheetHeaderInfo: {
    flex: 1,
  },
  importSheetHeaderTitle: {
    color: '#FFFFFF',
    fontSize: 18,
    fontWeight: '700',
  },
  importSheetCloseBtn: {
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
  },
  importSheetDivider: {
    height: 1,
    backgroundColor: theme.colors.borderSubtle,
    marginHorizontal: 20,
    marginBottom: 4,
  },
  importSheetOptionsList: {
    paddingHorizontal: 20,
    paddingTop: 2,
    paddingBottom: 6,
    gap: 2,
  },
  importSheetOptionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: 54,
    paddingVertical: 13,
    gap: 16,
  },
  importSheetOptionTextCol: {
    flex: 1,
  },
  importSheetOptionTitle: {
    color: '#FFFFFF',
    fontSize: 15,
    fontWeight: '500',
  },
  importSheetOptionSubtitle: {
    color: theme.colors.textSecondary,
    fontSize: 12.5,
    marginTop: 2,
  },
  headerActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  importPlaylistButton: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: 'rgba(255, 255, 255, 0.06)',
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.14)',
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: theme.radii.circular,
    gap: 6,
  },
  importPlaylistButtonDisabled: {
    opacity: 0.5,
  },
  createPlaylistButton: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: 'rgba(255, 255, 255, 0.06)',
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.14)',
    paddingHorizontal: 14,
    paddingVertical: 7,
    borderRadius: theme.radii.circular,
    gap: 6,
  },
  createPlaylistButtonOpen: {
    backgroundColor: 'rgba(217, 27, 44, 0.14)',
    borderColor: 'rgba(255, 78, 69, 0.35)',
  },
  createPlaylistButtonText: {
    color: '#FFFFFF',
    fontSize: 13,
    fontWeight: '600',
  },
  quickCreateBox: {
    marginHorizontal: 16,
    marginTop: 6,
    marginBottom: 12,
    paddingTop: 4,
    paddingBottom: 4,
    backgroundColor: 'transparent',
  },
  quickCreateFooter: {
    marginTop: 12,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  quickCreateMeta: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  quickCreateCounter: {
    fontSize: 12,
    color: '#71717A',
  },
  quickCreateActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  quickCreateCancelBtn: {
    paddingHorizontal: 10,
    paddingVertical: 7,
  },
  quickCreateCancelText: {
    color: '#9A9AA0',
    fontSize: 13.5,
    fontWeight: '600',
  },
  quickCreateConfirmBtn: {
    height: 34,
    paddingHorizontal: 18,
    borderRadius: 9999,
    backgroundColor: '#FFFFFF',
    alignItems: 'center',
    justifyContent: 'center',
  },
  quickCreateConfirmBtnDisabled: {
    opacity: 0.35,
  },
  quickCreateConfirmText: {
    color: '#09090B',
    fontSize: 13.5,
    fontWeight: '700',
  },
  listContent: {
    paddingHorizontal: 16,
    paddingBottom: 156,
    gap: 4,
  },
  favoritesHeroWrapper: {
    borderRadius: 14,
    marginBottom: 4,
    shadowColor: '#000000',
    shadowOffset: { width: 0, height: 6 },
    shadowOpacity: 0.4,
    shadowRadius: 12,
    elevation: 5,
  },
  favoritesHeroCard: {
    flexDirection: 'row',
    alignItems: 'center',
    padding: 14,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: 'rgba(255, 78, 69, 0.28)',
  },
  favoritesHeroIconWrapper: {
    width: 58,
    height: 58,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: 14,
  },
  favoritesHeroInfo: {
    flex: 1,
  },
  favoritesHeroTitle: {
    color: '#FFFFFF',
    fontSize: 17,
    fontWeight: '700',
  },
  favoritesHeroMeta: {
    color: '#B3B3B3',
    fontSize: 13,
    marginTop: 2,
  },
  userPlaylistsHeader: {
    fontSize: 11,
    fontWeight: '700',
    letterSpacing: 0.9,
    color: '#717171',
    marginTop: 10,
    marginBottom: 4,
  },
  playlistRowCard: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 10,
    paddingHorizontal: 2,
    backgroundColor: 'transparent',
  },
  playlistRowThumbnail: {
    width: 58,
    height: 58,
    borderRadius: 10,
    overflow: 'hidden',
    backgroundColor: theme.colors.elevated,
    marginRight: 14,
  },
  playlistRowInfo: {
    flex: 1,
  },
  playlistRowName: {
    color: theme.colors.textPrimary,
    fontSize: 16,
    fontWeight: '600',
  },
  playlistRowMeta: {
    color: theme.colors.textSecondary,
    fontSize: 13,
    marginTop: 2,
  },
  emptyContainer: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 48,
    paddingHorizontal: 24,
  },
  emptyTitle: {
    color: theme.colors.textPrimary,
    fontSize: 18,
    fontWeight: '700',
    marginTop: 16,
    textAlign: 'center',
  },
  emptySubtitle: {
    color: theme.colors.textSecondary,
    fontSize: 13,
    marginTop: 6,
    textAlign: 'center',
    lineHeight: 18,
  },
});

export default LibrarySection;
