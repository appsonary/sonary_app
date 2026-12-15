/**
 * Busca manual de uma faixa que a importação não encontrou.
 * Já abre pesquisando por título + artista; a escolha é delegada ao chamador via `renderResult`.
 */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { Search } from 'lucide-react-native';
import { searchTracks, TrackSummary } from '../services/api';
import { theme } from '../theme';
import { MaterialTextInput } from './MaterialTextInput';

const MAX_RESULTS = 8;

type SearchStatus = 'idle' | 'searching' | 'done' | 'error';

interface ManualTrackSearchProps {
  initialQuery: string;
  canSearch: boolean;
  renderResult: (track: TrackSummary) => React.ReactNode;
}

export const ManualTrackSearch: React.FC<ManualTrackSearchProps> = ({
  initialQuery,
  canSearch,
  renderResult,
}) => {
  const [query, setQuery] = useState(initialQuery);
  // Ao reconectar, refaz a busca do texto atual (não do inicial)
  const queryRef = useRef(query);
  queryRef.current = query;
  const [status, setStatus] = useState<SearchStatus>('idle');
  const [results, setResults] = useState<TrackSummary[]>([]);
  // Respostas de buscas antigas (ou após desmontar) são descartadas
  const searchSeqRef = useRef(0);

  const runSearch = useCallback(
    async (rawQuery: string) => {
      const trimmed = rawQuery.trim();
      if (!trimmed || !canSearch) return;
      const seq = ++searchSeqRef.current;
      setStatus('searching');
      setResults([]);
      try {
        const found = await searchTracks(trimmed);
        if (seq !== searchSeqRef.current) return;
        const unique = new Map<string, TrackSummary>();
        for (const track of found) {
          if (track.id && !unique.has(track.id)) unique.set(track.id, track);
        }
        setResults(Array.from(unique.values()).slice(0, MAX_RESULTS));
        setStatus('done');
      } catch {
        if (seq === searchSeqRef.current) setStatus('error');
      }
    },
    [canSearch]
  );

  useEffect(() => {
    void runSearch(queryRef.current);
    return () => {
      searchSeqRef.current += 1;
    };
  }, [runSearch]);

  const message = !canSearch
    ? 'Conecte-se à internet e ative uma fonte de músicas para buscar.'
    : status === 'error'
      ? 'Não foi possível buscar agora. Tente novamente.'
      : status === 'done' && results.length === 0
        ? 'Nenhum resultado. Tente só o nome da música ou outra grafia.'
        : null;

  return (
    <View style={styles.container} testID="manual-track-search">
      <MaterialTextInput
        value={query}
        onChangeText={setQuery}
        onSubmitEditing={() => void runSearch(query)}
        returnKeyType="search"
        autoCorrect={false}
        placeholder="Nome da música ou artista"
        accessibilityLabel="Buscar música"
        clearAccessibilityLabel="Limpar busca"
        testID="manual-track-search-input"
        rightAccessory={
          <TouchableOpacity
            style={styles.submitBtn}
            onPress={() => void runSearch(query)}
            disabled={!canSearch || !query.trim()}
            activeOpacity={0.75}
            accessibilityRole="button"
            accessibilityLabel="Pesquisar"
            testID="manual-track-search-submit"
          >
            <Search color={theme.colors.textPrimary} size={18} />
          </TouchableOpacity>
        }
      />
      {canSearch && status === 'searching' ? (
        <View style={styles.loadingRow}>
          <ActivityIndicator size="small" color={theme.colors.brandPrimary} />
          <Text style={styles.message}>Buscando...</Text>
        </View>
      ) : null}
      {message ? (
        <Text style={styles.message} accessibilityLiveRegion="polite">
          {message}
        </Text>
      ) : null}
      {results.map((track) => (
        <React.Fragment key={track.id}>{renderResult(track)}</React.Fragment>
      ))}
    </View>
  );
};

const styles = StyleSheet.create({
  container: {
    gap: 8,
    marginTop: 8,
  },
  submitBtn: {
    width: 44,
    height: 44,
    alignItems: 'center',
    justifyContent: 'center',
  },
  loadingRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    minHeight: 44,
  },
  message: {
    color: theme.colors.textSecondary,
    fontSize: 12.5,
    lineHeight: 18,
  },
});
