/**
 * Ponto de retomada da leitura de uma playlist na WebView de importação (Fase 1).
 *
 * O script da fonte avisa cada página lida com os offsets dos itens brutos dela (`offset`..`nextOffset`)
 * e as faixas novas. Juntando as páginas em sequência, o app sabe de onde pedir a leitura de novo se ela
 * cair no meio (renderer morto, prazo esgotado, rede instável), sem reler as páginas que já tinha.
 *
 * Uma página que recomeça num offset já visto (a fonte trocou de caminho, de Pathfinder para REST, por
 * exemplo) descarta o que veio dali em diante. Uma página que deixaria um buraco é ignorada.
 */

import type { ExternalTrackCandidate } from './mediaProvider';

export interface ReadCheckpointChunk {
  offset: number;
  nextOffset: number;
  tracks: ExternalTrackCandidate[];
}

interface CheckpointSegment {
  offset: number;
  nextOffset: number;
  count: number;
}

export interface ReadCheckpoint {
  /** Offset onde a próxima leitura deve começar. */
  readonly nextOffset: number;
  /** Faixas lidas de 0 até `nextOffset`, em ordem. */
  readonly tracks: ExternalTrackCandidate[];
  readonly segments: CheckpointSegment[];
}

export function createReadCheckpoint(): ReadCheckpoint {
  return { nextOffset: 0, tracks: [], segments: [] };
}

/**
 * Junta uma página ao ponto de retomada. Devolve o novo ponto, ou o mesmo objeto se a página não encaixa.
 * `maxTracks` limita o total guardado (o mesmo teto da importação).
 */
export function applyReadCheckpointChunk(
  checkpoint: ReadCheckpoint,
  chunk: ReadCheckpointChunk,
  maxTracks: number
): ReadCheckpoint {
  if (
    !Number.isInteger(chunk.offset) ||
    !Number.isInteger(chunk.nextOffset) ||
    chunk.offset < 0 ||
    chunk.nextOffset < chunk.offset
  ) {
    return checkpoint;
  }

  // Corta no primeiro segmento que começa no offset da página ou depois dele
  let cut = checkpoint.segments.findIndex((seg) => seg.offset >= chunk.offset);
  if (cut === -1) cut = checkpoint.segments.length;
  const previous = cut > 0 ? checkpoint.segments[cut - 1] : null;
  const fits = previous ? previous.nextOffset === chunk.offset : chunk.offset === 0;
  if (!fits) return checkpoint;

  const keptSegments = checkpoint.segments.slice(0, cut);
  const keptCount = keptSegments.reduce((sum, seg) => sum + seg.count, 0);
  const room = Math.max(0, maxTracks - keptCount);
  const added = chunk.tracks.slice(0, room);
  return {
    nextOffset: chunk.nextOffset,
    tracks: [...checkpoint.tracks.slice(0, keptCount), ...added],
    segments: [
      ...keptSegments,
      { offset: chunk.offset, nextOffset: chunk.nextOffset, count: added.length },
    ],
  };
}

/**
 * Lista final da playlist a partir do resultado da fonte.
 * Sem `resumedFrom`, o resultado já é a lista completa. Com ele, o resultado continua o ponto de
 * retomada usado no pedido; um `resumedFrom` diferente do pedido devolve null (não dá para juntar).
 */
export function mergeResumedTracks(
  base: ReadCheckpoint | null,
  resultTracks: ExternalTrackCandidate[],
  resumedFrom: number | undefined,
  maxTracks: number
): ExternalTrackCandidate[] | null {
  if (!resumedFrom) return resultTracks.slice(0, maxTracks);
  if (!base || base.nextOffset !== resumedFrom) return null;
  return [...base.tracks, ...resultTracks].slice(0, maxTracks);
}
