import { Animated } from 'react-native';

/**
 * Molas com amortecimento crítico (sem quique) para movimentos grandes: player, folhas e menu.
 *
 * Por que não `Animated.timing`: no Android, o driver nativo dele toca uma tabela fixa de 60 posições
 * por segundo, sem interpolar, e repete quadros em telas de 90/120 Hz. A mola é calculada a cada
 * quadro da tela, parte do repouso sem salto e aceita a velocidade do dedo.
 */
export const PLAYER_OPEN_STIFFNESS = 220;
export const PLAYER_CLOSE_STIFFNESS = 320;
export const PLAYER_GESTURE_STIFFNESS = 420;
export const SHEET_ENTER_STIFFNESS = 380;
export const SHEET_EXIT_STIFFNESS = 700;
export const DRAWER_OPEN_STIFFNESS = 420;
export const DRAWER_CLOSE_STIFFNESS = 560;

/** Folga além da altura da folha, para ela sair inteira da tela. */
const SHEET_EDGE_GAP = 24;
/** Na saída a folha já está fora da tela dentro desta folga: não espera o resto da desaceleração. */
const SHEET_EXIT_REST = 8;

export interface SettleOptions {
  toValue: number;
  /** Posição atual; com `toValue`, define quanta velocidade cabe sem ultrapassar o destino. */
  from: number;
  stiffness: number;
  /** Unidades do valor por segundo, no mesmo sentido dele. */
  velocity?: number;
  /** Distância do destino em que a animação termina. */
  rest?: number;
}

export function settleConfig({
  toValue,
  from,
  stiffness,
  velocity = 0,
  rest = 0.5,
}: SettleOptions): Animated.SpringAnimationConfig {
  const omega = Math.sqrt(stiffness);
  // Acima deste limite, uma mola crítica passaria do destino e pararia de repente nele
  const maxVelocity = omega * Math.abs(toValue - from);
  return {
    toValue,
    stiffness,
    damping: 2 * omega,
    mass: 1,
    velocity: Math.max(-maxVelocity, Math.min(maxVelocity, velocity)),
    overshootClamping: true,
    restDisplacementThreshold: rest,
    // Perto do destino a velocidade tende a omega × distância
    restSpeedThreshold: omega * rest,
    useNativeDriver: true,
  };
}

export function settle(value: Animated.Value, options: SettleOptions): Animated.CompositeAnimation {
  return Animated.spring(value, settleConfig(options));
}

/** Distância para a folha ficar toda fora da tela; usa o padrão enquanto ela não foi medida. */
export function getSheetTravel(measuredHeight: number, fallback: number): number {
  return measuredHeight > 0 ? measuredHeight + SHEET_EDGE_GAP : fallback;
}

export function animateSheetIn(
  translateY: Animated.Value,
  backdropOpacity: Animated.Value,
  from: number
): Animated.CompositeAnimation {
  translateY.setValue(from);
  return Animated.parallel([
    settle(translateY, { toValue: 0, from, stiffness: SHEET_ENTER_STIFFNESS }),
    settle(backdropOpacity, { toValue: 1, from: 0, stiffness: SHEET_ENTER_STIFFNESS, rest: 0.01 }),
  ]);
}

export interface SheetGesture {
  from: number;
  velocity: number;
}

export function animateSheetOut(
  translateY: Animated.Value,
  backdropOpacity: Animated.Value,
  toValue: number,
  gesture?: SheetGesture
): Animated.CompositeAnimation {
  return Animated.parallel([
    settle(translateY, {
      toValue,
      from: gesture?.from ?? 0,
      velocity: gesture?.velocity,
      stiffness: SHEET_EXIT_STIFFNESS,
      rest: SHEET_EXIT_REST,
    }),
    settle(backdropOpacity, { toValue: 0, from: 1, stiffness: SHEET_EXIT_STIFFNESS, rest: 0.01 }),
  ]);
}

/** Posição da folha sob o dedo: 1:1 para baixo, com resistência para cima. */
export function getSheetDragOffset(dy: number): number {
  return dy > 0 ? dy : Math.max(-56, dy * 0.15);
}

/** Estado do gesto ao soltar, a partir do PanResponder (que informa a velocidade por ms). */
export function getSheetGesture(gs: { dy: number; vy: number }): SheetGesture {
  return { from: getSheetDragOffset(gs.dy), velocity: gs.dy > 0 ? gs.vy * 1000 : 0 };
}

export function settleSheetBack(
  translateY: Animated.Value,
  gesture: SheetGesture
): Animated.CompositeAnimation {
  return settle(translateY, { toValue: 0, ...gesture, stiffness: SHEET_ENTER_STIFFNESS });
}
