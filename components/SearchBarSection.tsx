import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Image,
  Keyboard,
  ScrollView,
  StyleProp,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
  ViewStyle,
} from 'react-native';
import { ArrowUpLeft, Folder, History, Music2, Search, Smartphone, X } from 'lucide-react-native';
import { MaterialTextInput } from './MaterialTextInput';
import { BACK_PRIORITY, useBackHandler } from '../services/backNavigation';
import type { OfflineSearchTrackItem } from '../services/liveSearch';

export interface SearchPillInputProps {
  value: string;
  onChangeText: (text: string) => void;
  placeholder?: string;
  accessibilityLabel?: string;
  clearAccessibilityLabel?: string;
  onClear?: () => void;
  onFocus?: () => void;
  onBlur?: () => void;
  onSubmitEditing?: () => void;
  onSearchPress?: () => void;
  isSearching?: boolean;
  searchAccessibilityLabel?: string;
  returnKeyType?: 'search' | 'done' | 'go' | 'next' | 'send';
  style?: StyleProp<ViewStyle>;
  inputRef?: React.RefObject<TextInput | null>;
}

/** Barra de pesquisa minimalista estilo Material com sublinhado crimson animado. */
export const SearchPillInput: React.FC<SearchPillInputProps> = ({
  value,
  onChangeText,
  placeholder = 'Buscar...',
  accessibilityLabel = 'Campo de busca',
  clearAccessibilityLabel = 'Limpar busca',
  onClear,
  onFocus,
  onBlur,
  onSubmitEditing,
  onSearchPress,
  isSearching = false,
  searchAccessibilityLabel = 'Buscar músicas',
  returnKeyType = 'search',
  style,
  inputRef,
}) => {
  const leftAccessory = onSearchPress ? (
    <TouchableOpacity
      style={[
        styles.leadingIconButton,
        isSearching && styles.searchButtonDisabled,
      ]}
      onPress={onSearchPress}
      disabled={isSearching}
      hitSlop={{ top: 10, bottom: 10, left: 8, right: 8 }}
      accessibilityRole="button"
      accessibilityLabel={searchAccessibilityLabel}
      activeOpacity={0.7}
    >
      {isSearching ? (
        <ActivityIndicator color="#9E9EA4" size="small" />
      ) : (
        <Search color="#9E9EA4" size={18} />
      )}
    </TouchableOpacity>
  ) : (
    <Search color="#9E9EA4" size={18} />
  );

  return (
    <MaterialTextInput
      ref={inputRef as React.Ref<TextInput>}
      containerStyle={[styles.searchBar, style]}
      inputStyle={styles.searchInput}
      leftAccessory={leftAccessory}
      placeholder={placeholder}
      value={value}
      onChangeText={onChangeText}
      onFocus={onFocus}
      onBlur={onBlur}
      onSubmitEditing={onSubmitEditing}
      returnKeyType={returnKeyType}
      autoCapitalize="none"
      autoCorrect={false}
      accessibilityLabel={accessibilityLabel}
      clearAccessibilityLabel={clearAccessibilityLabel}
      onClear={onClear}
    />
  );
};

export interface SearchBarSectionProps {
  query: string;
  onChangeQuery: (text: string) => void;
  onSearch: (overrideQuery?: string) => void;
  isSearching: boolean;
  recentQueries?: string[];
  hasResults?: boolean;
  onClearSearch?: () => void;
  onFocusChange?: (focused: boolean) => void;
  onRemoveRecentQuery?: (item: string) => void;
  onClearHistory?: () => void;
  isActiveScreen?: boolean;
  /** Oculta o overlay de histórico enquanto a busca instantânea exibe skeleton/resultados abaixo da barra. */
  hideHistoryOverlay?: boolean;
  /** Incrementado pelo pai para fechar foco/teclado ao tocar em um resultado ou rolar a lista. */
  dismissFocusToken?: number;
  /** Faixas baixadas/locais exibidas silenciosamente em modo offline ou cooldown 429. */
  offlineTracks?: OfflineSearchTrackItem[];
  onSelectOfflineTrack?: (item: OfflineSearchTrackItem) => void;
}

export const SearchBarSection: React.FC<SearchBarSectionProps> = ({
  query,
  onChangeQuery,
  onSearch,
  isSearching,
  recentQueries = [],
  hasResults = false,
  onClearSearch,
  onFocusChange,
  onRemoveRecentQuery,
  onClearHistory,
  isActiveScreen = true,
  hideHistoryOverlay = false,
  dismissFocusToken = 0,
  offlineTracks = [],
  onSelectOfflineTrack,
}) => {
  const [isFocused, setIsFocused] = useState(false);
  const [keyboardHeight, setKeyboardHeight] = useState(0);
  const searchInputRef = useRef<TextInput | null>(null);
  const onFocusChangeRef = useRef(onFocusChange);
  onFocusChangeRef.current = onFocusChange;
  const lastDismissFocusTokenRef = useRef(dismissFocusToken);

  const updateFocus = (nextFocused: boolean) => {
    setIsFocused(nextFocused);
    onFocusChangeRef.current?.(nextFocused);
  };

  useEffect(() => {
    if (dismissFocusToken !== lastDismissFocusTokenRef.current) {
      lastDismissFocusTokenRef.current = dismissFocusToken;
      if (isFocused) {
        updateFocus(false);
      }
      searchInputRef.current?.blur?.();
      Keyboard?.dismiss?.();
    }
  }, [dismissFocusToken, isFocused]);

  useEffect(() => {
    if (!isActiveScreen && isFocused) {
      updateFocus(false);
      searchInputRef.current?.blur?.();
    }
  }, [isActiveScreen, isFocused]);

  useEffect(() => {
    const showSub = Keyboard?.addListener?.('keyboardDidShow', (event: any) => {
      const height = event?.endCoordinates?.height;
      setKeyboardHeight(typeof height === 'number' && height > 0 ? height : 0);
    });
    const hideSub = Keyboard?.addListener?.('keyboardDidHide', () => {
      setKeyboardHeight(0);
      updateFocus(false);
      // Desfoca o EditText nativo no Android para que o próximo toque dispare onFocus novamente
      searchInputRef.current?.blur?.();
    });
    return () => {
      showSub?.remove?.();
      hideSub?.remove?.();
    };
  }, []);

  useBackHandler(
    isActiveScreen && isFocused,
    () => {
      updateFocus(false);
      searchInputRef.current?.blur?.();
      Keyboard?.dismiss?.();
      return true;
    },
    BACK_PRIORITY.INLINE_OVERLAY
  );

  useBackHandler(
    Boolean(isActiveScreen && hasResults && !isFocused && onClearSearch),
    () => {
      onClearSearch?.();
      return true;
    },
    BACK_PRIORITY.SUBSCREEN_MODE
  );

  const filteredRecentQueries = useMemo(() => {
    if (!isFocused || recentQueries.length === 0) return [];
    const normalized = query.trim().toLowerCase();
    return normalized
      ? recentQueries.filter((item) => item.toLowerCase().includes(normalized))
      : recentQueries;
  }, [isFocused, query, recentQueries]);

  const handleSubmit = () => {
    updateFocus(false);
    searchInputRef.current?.blur?.();
    Keyboard?.dismiss?.();
    onSearch();
  };

  const handleSelectRecent = (item: string) => {
    onChangeQuery(item);
    updateFocus(false);
    searchInputRef.current?.blur?.();
    Keyboard?.dismiss?.();
    onSearch(item);
  };

  const handleSelectOffline = (item: OfflineSearchTrackItem) => {
    updateFocus(false);
    searchInputRef.current?.blur?.();
    Keyboard?.dismiss?.();
    onSelectOfflineTrack?.(item);
  };

  const showHistoryOverlay = isFocused && !hideHistoryOverlay;
  const showRecentHeader =
    recentQueries.length > 0 &&
    (filteredRecentQueries.length > 0 || offlineTracks.length === 0);

  return (
    <View style={[styles.wrapper, showHistoryOverlay && styles.wrapperFocused]}>
      <View style={styles.searchContainer}>
        <SearchPillInput
          inputRef={searchInputRef}
          value={query}
          onChangeText={onChangeQuery}
          placeholder="Buscar faixas, artistas ou álbuns..."
          accessibilityLabel="Campo de busca de músicas"
          clearAccessibilityLabel="Limpar busca"
          onClear={
            hasResults && onClearSearch
              ? () => {
                  if (!isFocused) {
                    updateFocus(false);
                    searchInputRef.current?.blur?.();
                    Keyboard?.dismiss?.();
                  }
                  onClearSearch();
                }
              : undefined
          }
          onFocus={() => updateFocus(true)}
          onBlur={() => updateFocus(false)}
          onSubmitEditing={handleSubmit}
          onSearchPress={handleSubmit}
          isSearching={isSearching}
          searchAccessibilityLabel="Buscar músicas"
        />
      </View>

      {showHistoryOverlay && (
        <ScrollView
          style={styles.recentList}
          contentContainerStyle={[
            styles.recentListContent,
            { paddingBottom: Math.max(140, keyboardHeight + 24) },
          ]}
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={true}
          testID="search-history-list"
        >
          {showRecentHeader && (
            <View style={styles.recentHeader}>
              <Text style={styles.recentHeaderTitle}>Buscas recentes</Text>
              {onClearHistory && (
                <TouchableOpacity
                  style={styles.clearAllButton}
                  onPress={onClearHistory}
                  activeOpacity={0.7}
                  accessibilityRole="button"
                  accessibilityLabel="Limpar histórico de buscas"
                >
                  <Text style={styles.clearAllText}>Limpar tudo</Text>
                </TouchableOpacity>
              )}
            </View>
          )}

          {filteredRecentQueries.length > 0 ? (
            filteredRecentQueries.map((item) => (
              <TouchableOpacity
                key={item}
                style={styles.recentRow}
                onPress={() => handleSelectRecent(item)}
                activeOpacity={0.65}
                accessibilityRole="button"
                accessibilityLabel={`Buscar novamente ${item}`}
              >
                <History color="#8E8E93" size={20} />
                <Text style={styles.recentQueryText} numberOfLines={1}>
                  {item}
                </Text>
                <TouchableOpacity
                  style={styles.rowActionButton}
                  onPress={(e) => {
                    e?.stopPropagation?.();
                    onChangeQuery(item);
                  }}
                  hitSlop={{ top: 10, bottom: 10, left: 8, right: 6 }}
                  accessibilityRole="button"
                  accessibilityLabel={`Preencher busca com ${item}`}
                >
                  <ArrowUpLeft color="#8E8E93" size={20} />
                </TouchableOpacity>
                {onRemoveRecentQuery && (
                  <TouchableOpacity
                    style={styles.rowActionButton}
                    onPress={(e) => {
                      e?.stopPropagation?.();
                      onRemoveRecentQuery(item);
                    }}
                    hitSlop={{ top: 10, bottom: 10, left: 6, right: 10 }}
                    accessibilityRole="button"
                    accessibilityLabel={`Remover busca ${item}`}
                  >
                    <X color="#8E8E93" size={18} />
                  </TouchableOpacity>
                )}
              </TouchableOpacity>
            ))
          ) : offlineTracks.length === 0 ? (
            <View style={styles.emptyHistoryBox} testID="search-history-empty">
              <Text style={styles.emptyHistoryText}>
                {recentQueries.length === 0
                  ? 'Suas buscas recentes aparecerão aqui'
                  : 'Nenhuma busca recente correspondente'}
              </Text>
            </View>
          ) : null}

          {offlineTracks.length > 0 && (
            <View style={styles.offlineSection} testID="search-offline-tracks-section">
              <View style={styles.recentHeader}>
                <Text style={styles.recentHeaderTitle}>Baixadas e locais</Text>
              </View>
              {offlineTracks.map((item) => (
                <TouchableOpacity
                  key={item.id}
                  style={styles.offlineTrackRow}
                  onPress={() => handleSelectOffline(item)}
                  activeOpacity={0.7}
                  accessibilityRole="button"
                  accessibilityLabel={`Tocar offline ${item.title} de ${item.artist}`}
                  testID={`search-offline-track-${item.id}`}
                >
                  {item.thumbnailUrl ? (
                    <Image source={{ uri: item.thumbnailUrl }} style={styles.offlineThumb} />
                  ) : (
                    <View style={[styles.offlineThumb, styles.offlineThumbFallback]}>
                      <Music2 color="#8E8E93" size={18} />
                    </View>
                  )}
                  <View style={styles.offlineTrackMeta}>
                    <Text style={styles.offlineTrackTitle} numberOfLines={1}>
                      {item.title}
                    </Text>
                    <View style={styles.offlineTrackSubRow}>
                      {item.isLocalDevice ? (
                        <Smartphone color="#8E8E93" size={12} />
                      ) : (
                        <Folder color="#2BA640" size={12} />
                      )}
                      <Text style={styles.offlineTrackArtist} numberOfLines={1}>
                        {item.formattedDuration
                          ? `${item.artist} • ${item.formattedDuration}`
                          : item.artist}
                      </Text>
                    </View>
                  </View>
                </TouchableOpacity>
              ))}
            </View>
          )}
        </ScrollView>
      )}
    </View>
  );
};

const styles = StyleSheet.create({
  wrapper: {
    backgroundColor: 'transparent',
  },
  wrapperFocused: {
    flex: 1,
  },
  searchContainer: {
    paddingHorizontal: 16,
    paddingVertical: 10,
    backgroundColor: 'transparent',
  },
  searchBar: {
    width: '100%',
    backgroundColor: 'transparent',
  },
  leadingIconButton: {
    alignItems: 'center',
    justifyContent: 'center',
  },
  searchInput: {
    fontSize: 16,
    paddingVertical: 8,
  },
  searchButtonDisabled: {
    opacity: 0.7,
  },
  recentList: {
    flex: 1,
  },
  recentListContent: {
    paddingTop: 6,
  },
  recentHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 18,
    paddingTop: 6,
    paddingBottom: 10,
  },
  recentHeaderTitle: {
    color: '#FFFFFF',
    fontSize: 18,
    fontWeight: '700',
    letterSpacing: -0.2,
  },
  clearAllButton: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 16,
    backgroundColor: 'rgba(255, 255, 255, 0.08)',
  },
  clearAllText: {
    color: '#AAAAAA',
    fontSize: 12,
    fontWeight: '600',
  },
  recentRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 18,
    paddingVertical: 14,
    gap: 16,
  },
  recentQueryText: {
    flex: 1,
    color: '#FFFFFF',
    fontSize: 16,
    fontWeight: '400',
  },
  rowActionButton: {
    padding: 4,
    alignItems: 'center',
    justifyContent: 'center',
  },
  emptyHistoryBox: {
    paddingHorizontal: 18,
    paddingVertical: 28,
    alignItems: 'center',
  },
  emptyHistoryText: {
    color: '#717171',
    fontSize: 14,
  },
  offlineSection: {
    marginTop: 8,
  },
  offlineTrackRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 18,
    paddingVertical: 10,
    gap: 12,
  },
  offlineThumb: {
    width: 44,
    height: 44,
    borderRadius: 6,
  },
  offlineThumbFallback: {
    backgroundColor: 'rgba(255, 255, 255, 0.08)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  offlineTrackMeta: {
    flex: 1,
    minWidth: 0,
  },
  offlineTrackTitle: {
    color: '#FFFFFF',
    fontSize: 15,
    fontWeight: '600',
  },
  offlineTrackSubRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    marginTop: 2,
  },
  offlineTrackArtist: {
    flex: 1,
    color: '#A1A1AA',
    fontSize: 13,
  },
});

export default SearchBarSection;
