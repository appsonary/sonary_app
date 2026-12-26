import type { ExternalPlaylistSummary, ExternalTrackCandidate } from './mediaProvider';

/**
 * Teto do texto copiado: a área de transferência do Android passa pelo Binder (~1 MB por transação,
 * 2 bytes por caractere) e o app cai se o limite for ultrapassado.
 */
export const MAX_IMPORT_DIAGNOSTIC_CHARS = 400_000;

export interface ImportDiagnosticPlaylist {
  playlist: ExternalPlaylistSummary;
  tracks: ExternalTrackCandidate[];
  /** Motivo de a leitura ter parado antes do fim; `tracks` traz o que foi lido até ali. */
  error?: string;
}

/** JSON (Modo Desenvolvedor) com as faixas exatamente como a importação as recebe da fonte. */
export function serializeImportDiagnostic(
  sourceId: string,
  items: ImportDiagnosticPlaylist[]
): string {
  return JSON.stringify({
    kind: 'sonary_import_diagnostic',
    version: 1,
    exportedAt: new Date().toISOString(),
    sourceId,
    playlists: items.map(({ playlist, tracks, error }) => ({
      ...playlist,
      readCount: tracks.length,
      ...(error ? { error } : {}),
      tracks,
    })),
  });
}
