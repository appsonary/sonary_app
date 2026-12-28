import type { Track } from './player';

/**
 * Ordem planejada da fila, conhecida já no toque.
 * O player nativo só recebe faixas com URL resolvida (uma a uma, pela rede). O plano guarda a ordem
 * completa para a tela mostrar e editar a fila inteira enquanto as demais ainda estão resolvendo.
 */
export interface QueuePlan<T> {
  /** IDs na ordem de reprodução, incluindo a faixa ativa e as já tocadas. */
  order: string[];
  /** Faixas exibíveis enquanto não entram na fila nativa. */
  tracks: Map<string, { source: T; display: Track }>;
  /** Removidas pelo usuário: nunca voltam à fila, mesmo que já estejam em resolução. */
  removed: Set<string>;
}

export interface UpcomingEntry {
  track: Track;
  /** Índice absoluto na fila nativa, ou -1 enquanto a faixa ainda está em resolução. */
  nativeIndex: number;
}

export function createQueuePlan<T extends { id: string }>(
  items: T[],
  toDisplay: (item: T) => Track
): QueuePlan<T> {
  const plan: QueuePlan<T> = { order: [], tracks: new Map(), removed: new Set() };
  for (const item of items) {
    if (!item?.id || plan.tracks.has(item.id)) continue;
    plan.order.push(item.id);
    plan.tracks.set(item.id, { source: item, display: toDisplay(item) });
  }
  return plan;
}

export function getPlanPositions(plan: QueuePlan<unknown> | null): Map<string, number> {
  return new Map((plan?.order ?? []).map((id, idx) => [id, idx]));
}

/**
 * Próximas faixas na ordem de reprodução: as nativas mantêm a ordem real do player e as pendentes
 * aparecem onde serão inseridas. Pendentes que a reprodução já ultrapassou vão para o fim.
 */
export function buildUpcomingEntries(
  queue: Track[],
  activeIndex: number,
  plan: QueuePlan<unknown> | null
): UpcomingEntry[] {
  const entries: UpcomingEntry[] = [];
  if (!plan) {
    for (let i = activeIndex + 1; i < queue.length; i += 1) {
      entries.push({ track: queue[i], nativeIndex: i });
    }
    return entries;
  }
  const positions = getPlanPositions(plan);
  const nativeIds = new Set(queue.map((t) => t.id));
  const activePos = positions.get(queue[activeIndex]?.id) ?? -1;
  const ahead: string[] = [];
  const passed: string[] = [];
  for (const id of plan.order) {
    if (!plan.tracks.has(id) || nativeIds.has(id)) continue;
    (positions.get(id)! > activePos ? ahead : passed).push(id);
  }
  const pushPending = (id: string) =>
    entries.push({ track: plan.tracks.get(id)!.display, nativeIndex: -1 });

  let next = 0;
  for (let i = activeIndex + 1; i < queue.length; i += 1) {
    const pos = positions.get(queue[i].id);
    while (pos !== undefined && next < ahead.length && positions.get(ahead[next])! < pos) {
      pushPending(ahead[next]);
      next += 1;
    }
    entries.push({ track: queue[i], nativeIndex: i });
  }
  ahead.slice(next).forEach(pushPending);
  passed.forEach(pushPending);
  return entries;
}

/**
 * Grava a nova ordem das próximas faixas logo após a ativa.
 * Faixas do plano fora da tela (aguardando reconexão) conservam o lugar delas.
 */
export function reorderPlanUpcoming(
  plan: QueuePlan<unknown>,
  activeId: string | undefined,
  upcomingIds: string[]
): void {
  const upcoming = Array.from(new Set(upcomingIds)).filter((id) => id !== activeId);
  const upcomingSet = new Set(upcoming);
  const activePos = activeId ? plan.order.indexOf(activeId) : -1;
  const head = plan.order
    .slice(0, Math.max(0, activePos))
    .filter((id) => !upcomingSet.has(id));
  if (activeId) head.push(activeId);
  const tail: string[] = [];
  let next = 0;
  for (const id of plan.order.slice(activePos + 1)) {
    if (upcomingSet.has(id)) {
      tail.push(upcoming[next]);
      next += 1;
    } else {
      tail.push(id);
    }
  }
  plan.order = [...head, ...tail, ...upcoming.slice(next)];
}

/** Índice nativo em que uma faixa deve entrar para respeitar o plano, ou -1 para o fim da fila. */
export function findPlannedInsertIndex(
  queue: Track[],
  activeIndex: number | undefined,
  plan: QueuePlan<unknown> | null,
  trackId: string
): number {
  const positions = getPlanPositions(plan);
  const pos = positions.get(trackId);
  if (pos === undefined || activeIndex === undefined || activeIndex < 0) return -1;
  // A reprodução já passou do lugar dela (ex.: entrou só na retentativa): toca no fim
  if ((positions.get(queue[activeIndex]?.id) ?? -1) >= pos) return -1;
  for (let i = activeIndex + 1; i < queue.length; i += 1) {
    if ((positions.get(queue[i].id) ?? -1) > pos) return i;
  }
  return -1;
}
