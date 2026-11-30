import {
  chooseAI,
  inCheck,
  legalMoves,
  stateToFen,
  uciToMove,
  type ChessState,
  type Difficulty,
  type Move,
} from './chessEngine';

interface DifficultyProfile {
  skill: number;
  depth: number;
  movetime: number;
  contempt: number;
}

const PROFILES: Record<Difficulty, DifficultyProfile> = {
  // Beginner friendly (~950 Elo): quick replies, human-like mistakes
  easy: { skill: 1, depth: 5, movetime: 250, contempt: 0 },
  // Strong club player (~1700 Elo): solid tactics and positional play
  medium: { skill: 9, depth: 10, movetime: 650, contempt: 10 },
  // Expert / Candidate Master (~2450 Elo): very accurate tactical & strategic moves
  hard: { skill: 16, depth: 14, movetime: 1250, contempt: 15 },
  // Full-strength Stockfish (~3100+ Elo): maximum accuracy, deep search
  master: { skill: 20, depth: 18, movetime: 2200, contempt: 24 },
};

export interface EvalResult {
  /** Centipawn score from White's perspective (+ favors White, - favors Black) */
  cp: number;
  /** Mate in N moves from White's perspective (+ White mates, - Black mates, null if no mate) */
  mate: number | null;
  /** Best move in UCI notation (e.g. "e2e4") */
  bestUci: string | null;
}

interface MoveJob {
  kind: 'move';
  id: number;
  state: ChessState;
  uciMoves: string[];
  diff: Difficulty;
  newGame: boolean;
  phase: 'init' | 'ready' | 'searching';
  resolve: (move: Move | null) => void;
  timer: number | null;
}

interface EvalJob {
  kind: 'eval';
  id: number;
  state: ChessState;
  uciMoves: string[];
  depth: number;
  movetime: number;
  phase: 'init' | 'ready' | 'searching';
  lastCpSide: number;
  lastMateSide: number | null;
  lastBestUci: string | null;
  resolve: (res: EvalResult | null) => void;
  timer: number | null;
}

type ActiveJob = MoveJob | EvalJob;

function supportsWasm(): boolean {
  try {
    return (
      typeof WebAssembly === 'object' &&
      typeof WebAssembly.validate === 'function' &&
      WebAssembly.validate(Uint8Array.of(0x0, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00))
    );
  } catch {
    return false;
  }
}

function quickStaticEvalWhite(state: ChessState): EvalResult {
  const legal = legalMoves(state);
  if (!legal.length) {
    if (inCheck(state.b, state.turn)) {
      const cp = state.turn === 'w' ? -10000 : 10000;
      return { cp, mate: state.turn === 'w' ? -0 : 0, bestUci: null };
    }
    return { cp: 0, mate: null, bestUci: null };
  }
  const vals: Record<string, number> = { p: 100, n: 320, b: 330, r: 500, q: 900, k: 0 };
  let score = 0;
  for (let r = 0; r < 8; r++) {
    for (let c = 0; c < 8; c++) {
      const p = state.b[r][c];
      if (!p) continue;
      const v = vals[p[1]] || 0;
      score += p[0] === 'w' ? v : -v;
    }
  }
  return { cp: score, mate: null, bestUci: null };
}

/**
 * Race-free Stockfish UCI Web Worker manager.
 *
 * Powers both AI opponent play and Match Review position evaluation.
 */
export class StockfishClient {
  private worker: Worker | null = null;
  private fallbackWorker: Worker | null = null;
  private uciReady = false;
  private failed = false;
  private lastSkill: number | null = null;
  private lastContempt: number | null = null;
  private jobSeq = 0;
  private activeJob: ActiveJob | null = null;
  private fallbackCallbacks = new Map<number, (m: Move | null) => void>();

  public warmUp(): void {
    if (this.failed || this.worker) return;
    this.ensureWorker();
  }

  public cancel(): void {
    this.jobSeq++;
    const job = this.activeJob;
    this.activeJob = null;
    if (job) {
      if (job.timer !== null) window.clearTimeout(job.timer);
      if (this.worker && job.phase === 'searching') {
        try {
          this.worker.postMessage('stop');
        } catch {
          // Ignore worker post errors
        }
      }
      if (job.kind === 'move') job.resolve(null);
      else job.resolve(null);
    }
    this.fallbackCallbacks.clear();
  }

  public newGame(): void {
    if (this.worker && this.uciReady) {
      try {
        this.worker.postMessage('ucinewgame');
      } catch {
        // Ignore
      }
    }
  }

  public destroy(): void {
    this.cancel();
    if (this.worker) {
      try {
        this.worker.postMessage('quit');
        this.worker.terminate();
      } catch {
        // Ignore
      }
      this.worker = null;
    }
    if (this.fallbackWorker) {
      try {
        this.fallbackWorker.terminate();
      } catch {
        // Ignore
      }
      this.fallbackWorker = null;
    }
    this.uciReady = false;
  }

  public requestMove(
    state: ChessState,
    uciMoves: string[],
    diff: Difficulty,
    newGame = false
  ): Promise<Move | null> {
    this.cancel();
    const id = ++this.jobSeq;

    if (this.failed || !this.ensureWorker()) {
      return this.runFallback(id, state, diff);
    }

    return new Promise<Move | null>((resolve) => {
      const profile = PROFILES[diff] || PROFILES.hard;
      const timeoutMs = profile.movetime + 5500;

      const job: MoveJob = {
        kind: 'move',
        id,
        state,
        uciMoves,
        diff,
        newGame,
        phase: this.uciReady ? 'ready' : 'init',
        resolve,
        timer: window.setTimeout(() => {
          if (this.activeJob?.id !== id) return;
          this.activeJob = null;
          if (!this.uciReady) {
            this.markFailed();
          } else {
            try {
              this.worker?.postMessage('stop');
            } catch {
              // Ignore
            }
          }
          this.runFallback(id, state, diff).then(resolve);
        }, timeoutMs),
      };

      this.activeJob = job;

      if (this.uciReady) {
        this.dispatchJob(job);
      }
    });
  }

  /**
   * Evaluate a chess position using Stockfish at full strength (Skill 20, Contempt 0)
   * for accurate Match Review grading and best-move arrows.
   */
  public evaluatePosition(
    state: ChessState,
    uciMoves: string[],
    options: { depth?: number; movetime?: number } = {}
  ): Promise<EvalResult | null> {
    // Handle terminal positions (checkmate / stalemate) instantly
    const legal = legalMoves(state);
    if (!legal.length) {
      if (inCheck(state.b, state.turn)) {
        const whiteWins = state.turn === 'b';
        return Promise.resolve({
          cp: whiteWins ? 10000 : -10000,
          mate: whiteWins ? 0 : -0,
          bestUci: null,
        });
      }
      return Promise.resolve({ cp: 0, mate: null, bestUci: null });
    }

    this.cancel();
    const id = ++this.jobSeq;

    if (this.failed || !this.ensureWorker()) {
      return Promise.resolve(quickStaticEvalWhite(state));
    }

    const depth = options.depth ?? 10;
    const movetime = options.movetime ?? 180;

    return new Promise<EvalResult | null>((resolve) => {
      const job: EvalJob = {
        kind: 'eval',
        id,
        state,
        uciMoves,
        depth,
        movetime,
        phase: this.uciReady ? 'ready' : 'init',
        lastCpSide: 0,
        lastMateSide: null,
        lastBestUci: null,
        resolve,
        timer: window.setTimeout(() => {
          if (this.activeJob?.id !== id) return;
          this.activeJob = null;
          if (!this.uciReady) {
            this.markFailed();
          } else {
            try {
              this.worker?.postMessage('stop');
            } catch {
              // Ignore
            }
          }
          resolve(quickStaticEvalWhite(state));
        }, movetime + 3500),
      };

      this.activeJob = job;

      if (this.uciReady) {
        this.dispatchJob(job);
      }
    });
  }

  private ensureWorker(): boolean {
    if (this.failed) return false;
    if (this.worker) return true;
    try {
      const scriptUrl = supportsWasm() ? '/engine/stockfish.wasm.js' : '/engine/stockfish.js';
      const w = new Worker(scriptUrl);
      w.onmessage = (e: MessageEvent<unknown>) => this.onEngineLine(String(e.data || ''));
      w.onerror = () => {
        if (this.worker === w) {
          this.markFailed();
        }
      };
      this.worker = w;
      this.uciReady = false;
      this.lastSkill = null;
      this.lastContempt = null;
      w.postMessage('uci');
      return true;
    } catch {
      this.markFailed();
      return false;
    }
  }

  private markFailed(): void {
    this.failed = true;
    this.uciReady = false;
    if (this.worker) {
      try {
        this.worker.terminate();
      } catch {
        // Ignore
      }
      this.worker = null;
    }
    const job = this.activeJob;
    if (job) {
      this.activeJob = null;
      if (job.timer !== null) window.clearTimeout(job.timer);
      if (job.kind === 'move') {
        this.runFallback(job.id, job.state, job.diff).then(job.resolve);
      } else {
        job.resolve(quickStaticEvalWhite(job.state));
      }
    }
  }

  private dispatchJob(job: ActiveJob): void {
    const w = this.worker;
    if (!w) return;

    const targetSkill = job.kind === 'move' ? (PROFILES[job.diff] || PROFILES.hard).skill : 20;
    const targetContempt = job.kind === 'move' ? (PROFILES[job.diff] || PROFILES.hard).contempt : 0;

    try {
      w.postMessage('stop');
      if (job.kind === 'move' && job.newGame) {
        w.postMessage('ucinewgame');
      }
      if (this.lastSkill !== targetSkill) {
        w.postMessage(`setoption name Skill Level value ${targetSkill}`);
        this.lastSkill = targetSkill;
      }
      if (this.lastContempt !== targetContempt) {
        w.postMessage(`setoption name Contempt value ${targetContempt}`);
        this.lastContempt = targetContempt;
      }

      if (job.uciMoves.length > 0) {
        w.postMessage(`position startpos moves ${job.uciMoves.join(' ')}`);
      } else {
        const fen = stateToFen(job.state, 1);
        if (fen.startsWith('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0')) {
          w.postMessage('position startpos');
        } else {
          w.postMessage(`position fen ${fen}`);
        }
      }

      job.phase = 'ready';
      w.postMessage('isready');
    } catch {
      this.markFailed();
    }
  }

  private onEngineLine(rawLine: string): void {
    const line = rawLine.trim();
    if (!line) return;

    if (line === 'uciok') {
      this.uciReady = true;
      try {
        this.worker?.postMessage('setoption name Hash value 16');
        this.worker?.postMessage('setoption name Ponder value false');
      } catch {
        // Ignore
      }
      if (this.activeJob && this.activeJob.phase === 'init') {
        this.dispatchJob(this.activeJob);
      }
      return;
    }

    const job = this.activeJob;
    if (!job) return;

    if (line === 'readyok' && job.phase === 'ready') {
      job.phase = 'searching';
      try {
        if (job.kind === 'move') {
          const profile = PROFILES[job.diff] || PROFILES.hard;
          this.worker?.postMessage(`go depth ${profile.depth} movetime ${profile.movetime}`);
        } else {
          this.worker?.postMessage(`go depth ${job.depth} movetime ${job.movetime}`);
        }
      } catch {
        this.markFailed();
      }
      return;
    }

    if (job.kind === 'eval' && job.phase === 'searching' && line.startsWith('info ')) {
      const cpMatch = line.match(/\bscore cp (-?\d+)/);
      const mateMatch = line.match(/\bscore mate (-?\d+)/);
      if (cpMatch) {
        job.lastCpSide = parseInt(cpMatch[1], 10);
        job.lastMateSide = null;
      } else if (mateMatch) {
        const m = parseInt(mateMatch[1], 10);
        job.lastMateSide = m;
        job.lastCpSide = m >= 0 ? 10000 - Math.min(99, m) * 10 : -10000 + Math.min(99, Math.abs(m)) * 10;
      }
      const pvMatch = line.match(/\bpv ([a-h][1-8][a-h][1-8][qrbn]?)/);
      if (pvMatch) {
        job.lastBestUci = pvMatch[1];
      }
      return;
    }

    if (line.startsWith('bestmove ') && job.phase === 'searching') {
      const token = line.split(/\s+/)[1] || '';
      this.activeJob = null;
      if (job.timer !== null) window.clearTimeout(job.timer);

      if (job.kind === 'move') {
        const move = uciToMove(job.state, token);
        if (move) {
          job.resolve(move);
        } else {
          this.runFallback(job.id, job.state, job.diff).then(job.resolve);
        }
      } else {
        const sign = job.state.turn === 'w' ? 1 : -1;
        const cpWhite = job.lastCpSide * sign;
        const mateWhite = job.lastMateSide !== null ? job.lastMateSide * sign : null;
        const bestUci = token && token !== '(none)' && token !== '0000' ? token : job.lastBestUci;
        job.resolve({ cp: cpWhite, mate: mateWhite, bestUci });
      }
    }
  }

  private runFallback(id: number, state: ChessState, diff: Difficulty): Promise<Move | null> {
    return new Promise<Move | null>((resolve) => {
      if (id !== this.jobSeq) {
        resolve(null);
        return;
      }
      if (!this.fallbackWorker) {
        try {
          const fw = new Worker(new URL('./ai.worker.ts', import.meta.url), { type: 'module' });
          fw.onmessage = (e: MessageEvent<{ id: number; m: Move | null }>) => {
            const cb = this.fallbackCallbacks.get(e.data.id);
            if (cb) {
              this.fallbackCallbacks.delete(e.data.id);
              cb(e.data.id === this.jobSeq ? e.data.m : null);
            }
          };
          fw.onerror = () => {
            if (this.fallbackWorker === fw) {
              this.fallbackWorker = null;
            }
          };
          this.fallbackWorker = fw;
        } catch {
          this.fallbackWorker = null;
        }
      }

      if (this.fallbackWorker) {
        this.fallbackCallbacks.set(id, resolve);
        this.fallbackWorker.postMessage({ id, s: state, diff });
      } else {
        window.setTimeout(() => {
          resolve(id === this.jobSeq ? chooseAI(state, diff) : null);
        }, 20);
      }
    });
  }
}
