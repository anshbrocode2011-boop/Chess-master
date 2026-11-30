import {
  legalMoves,
  sanOf,
  uciToMove,
  type ChessState,
  type Color,
  type Move,
} from './chessEngine';
import type { EvalResult } from './stockfishClient';

export type MoveGrade = 'best' | 'good' | 'inaccuracy' | 'mistake' | 'blunder';

export interface PositionReview {
  cp: number;
  mate: number | null;
  bestUci: string | null;
  bestMove: Move | null;
  bestSan: string | null;
}

export interface MoveReview {
  ply: number; // 1-based ply index
  san: string;
  uci: string;
  mover: Color;
  cpLoss: number;
  grade: MoveGrade;
  bestMove: Move | null;
  bestSan: string | null;
}

export interface ReviewCounts {
  best: number;
  good: number;
  inaccuracy: number;
  mistake: number;
  blunder: number;
}

export interface ReviewReport {
  positions: (PositionReview | null)[];
  moves: (MoveReview | null)[];
  whiteAccuracy: number | null;
  blackAccuracy: number | null;
  counts: { w: ReviewCounts; b: ReviewCounts };
}

export const GRADE_META: Record<MoveGrade, { label: string; symbol: string; color: string }> = {
  best: { label: 'Best', symbol: '★', color: '#65e6b0' },
  good: { label: 'Good', symbol: '✓', color: '#93c5fd' },
  inaccuracy: { label: 'Inaccuracy', symbol: '?!', color: '#f3c969' },
  mistake: { label: 'Mistake', symbol: '?', color: '#fb923c' },
  blunder: { label: 'Blunder', symbol: '??', color: '#f87171' },
};

export function emptyCounts(): ReviewCounts {
  return { best: 0, good: 0, inaccuracy: 0, mistake: 0, blunder: 0 };
}

/**
 * Convert centipawns / mate (White perspective) into White's winning chance [0..100].
 * Uses standard Lichess win-probability curve so Accuracy % and Eval Bar feel natural.
 */
export function winPercentWhite(cp: number, mate: number | null): number {
  if (mate !== null) {
    if (mate === 0) return cp >= 0 ? 100 : 0;
    return mate > 0 ? 100 : 0;
  }
  const clamped = Math.max(-1500, Math.min(1500, cp));
  return 50 + 50 * (2 / (1 + Math.exp(-0.00368208 * clamped)) - 1);
}

export function formatEvalLabel(ev: PositionReview | null | undefined): string {
  if (!ev) return '0.0';
  if (ev.mate !== null) {
    if (ev.mate === 0) return ev.cp >= 0 ? '1-0' : '0-1';
    return `${ev.mate > 0 ? '+' : '-'}M${Math.abs(ev.mate)}`;
  }
  const pawns = ev.cp / 100;
  if (Math.abs(pawns) < 0.05) return '0.0';
  return `${pawns > 0 ? '+' : ''}${pawns.toFixed(1)}`;
}

export function toPositionReview(state: ChessState, raw: EvalResult): PositionReview {
  let bestMove: Move | null = null;
  let bestSan: string | null = null;
  if (raw.bestUci) {
    bestMove = uciToMove(state, raw.bestUci);
    if (bestMove) {
      try {
        bestSan = sanOf(state, bestMove, legalMoves(state));
      } catch {
        bestSan = raw.bestUci;
      }
    }
  }
  return {
    cp: raw.cp,
    mate: raw.mate,
    bestUci: raw.bestUci,
    bestMove,
    bestSan,
  };
}

export function gradeMove(
  ply: number,
  san: string,
  uci: string,
  mover: Color,
  before: PositionReview,
  after: PositionReview
): MoveReview {
  const sign = mover === 'w' ? 1 : -1;
  const beforeMoverCp = Math.max(-1200, Math.min(1200, before.cp * sign));
  const afterMoverCp = Math.max(-1200, Math.min(1200, after.cp * sign));
  const cpLoss = Math.max(0, beforeMoverCp - afterMoverCp);

  const wpBefore = mover === 'w' ? winPercentWhite(before.cp, before.mate) : 100 - winPercentWhite(before.cp, before.mate);
  const wpAfter = mover === 'w' ? winPercentWhite(after.cp, after.mate) : 100 - winPercentWhite(after.cp, after.mate);
  const wpDrop = Math.max(0, wpBefore - wpAfter);

  const matchedBest = !!before.bestUci && before.bestUci.toLowerCase() === uci.toLowerCase();

  let grade: MoveGrade;
  if (matchedBest || (cpLoss <= 18 && wpDrop <= 2.5)) {
    grade = 'best';
  } else if (cpLoss <= 55 && wpDrop <= 6) {
    grade = 'good';
  } else if (cpLoss <= 125 && wpDrop <= 12) {
    grade = 'inaccuracy';
  } else if (cpLoss <= 250 && wpDrop <= 22) {
    grade = 'mistake';
  } else {
    grade = 'blunder';
  }

  return {
    ply,
    san,
    uci,
    mover,
    cpLoss: Math.round(cpLoss),
    grade,
    bestMove: before.bestMove,
    bestSan: before.bestSan,
  };
}

export function computeAccuracy(positions: (PositionReview | null)[], mover: Color): number | null {
  const moveAccs: number[] = [];
  for (let ply = 1; ply < positions.length; ply++) {
    const isThisMover = (ply % 2 === 1 && mover === 'w') || (ply % 2 === 0 && mover === 'b');
    if (!isThisMover) continue;
    const before = positions[ply - 1];
    const after = positions[ply];
    if (!before || !after) continue;
    const wpBefore =
      mover === 'w' ? winPercentWhite(before.cp, before.mate) : 100 - winPercentWhite(before.cp, before.mate);
    const wpAfter =
      mover === 'w' ? winPercentWhite(after.cp, after.mate) : 100 - winPercentWhite(after.cp, after.mate);
    const drop = Math.max(0, wpBefore - wpAfter);
    const acc = Math.max(0, Math.min(100, 103.1668 * Math.exp(-0.04354 * drop) - 3.1669));
    moveAccs.push(acc);
  }
  if (!moveAccs.length) return null;
  const avg = moveAccs.reduce((sum, x) => sum + x, 0) / moveAccs.length;
  return Math.round(avg * 10) / 10;
}
