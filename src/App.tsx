import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  apply,
  color,
  files,
  inCheck,
  insufficient,
  kingPos,
  legalMoves,
  moveToUci,
  posKey,
  sanOf,
  startState,
  type,
  values,
  type ChessState,
  type Color,
  type Difficulty,
  type Move,
  type PieceCode,
  type PieceType,
  type PromoType,
} from './game/chessEngine';
import { StockfishClient } from './game/stockfishClient';
import {
  GRADE_META,
  computeAccuracy,
  emptyCounts,
  formatEvalLabel,
  gradeMove,
  toPositionReview,
  winPercentWhite,
  type MoveReview,
  type PositionReview,
  type ReviewReport,
} from './game/matchReview';
import { PieceDefs, PieceSvg } from './components/ChessPiece';
import { soundFX } from './game/soundEffects';

type Screen = 'menu' | 'lobby' | 'game';
type GameMode = 'ai' | 'local' | 'online';
type SideChoice = 'w' | 'b' | 'random';
type SearchStatus = 'idle' | 'searching' | 'no_players';

interface ClockSync {
  enabled: boolean;
  w: number;
  b: number;
  active: Color | null;
  syncedAt: number;
}

interface Snapshot {
  S: ChessState;
  lastMove: Move | null;
  reps: Record<string, number>;
  caps: { w: PieceType[]; b: PieceType[] };
}

interface ResultInfo {
  iconType: 'piece' | 'text';
  piece?: PieceCode;
  textIcon?: string;
  title: string;
  text: string;
}

interface GhostCapture {
  key: number;
  r: number;
  c: number;
  piece: PieceCode;
}

interface SlideAnim {
  key: number;
  moves: { fr: number; fc: number; r: number; c: number }[];
}

interface DragState {
  pointerId: number;
  pointerType: string;
  offsetY: number;
  r: number;
  c: number;
  startX: number;
  startY: number;
  x: number;
  y: number;
  moved: boolean;
  wasSelected: boolean;
  piece: PieceCode;
  size: number;
}

interface NetState {
  name: string;
  room: string | null;
  token: string | null;
  opp: string | null;
  ready: boolean;
  oppOnline: boolean;
  timed: boolean;
  conn: 'ok' | 'retry' | 'failed';
  retry: number;
  drawIn: boolean;
  drawOut: boolean;
  rematchOut: boolean;
  rematchIn: boolean;
}

interface WireMove {
  fr: number;
  fc: number;
  r: number;
  c: number;
  promo?: PromoType | null;
}

const PROMO_NAMES: Record<PromoType, string> = {
  q: 'Queen',
  r: 'Rook',
  b: 'Bishop',
  n: 'Knight',
};

const MAX_RETRY = 8;

function getSameOriginWsUrl(): string {
  if (typeof window === 'undefined') return 'ws://localhost:3000/ws';
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${window.location.host}/ws`;
}

const storage = {
  get(key: string): string | null {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  },
  set(key: string, val: string): void {
    try {
      localStorage.setItem(key, val);
    } catch {
      // Ignore storage errors in private browsing
    }
  },
};

function createInitialNet(savedName: string): NetState {
  return {
    name: savedName,
    room: null,
    token: null,
    opp: null,
    ready: false,
    oppOnline: true,
    timed: false,
    conn: 'ok',
    retry: 0,
    drawIn: false,
    drawOut: false,
    rematchOut: false,
    rematchIn: false,
  };
}

function createEmptyClock(): ClockSync {
  return { enabled: false, w: 0, b: 0, active: null, syncedAt: Date.now() };
}

function formatClock(ms: number): string {
  const clamped = Math.max(0, ms);
  if (clamped < 20000) {
    const secs = Math.floor(clamped / 1000);
    const tenths = Math.floor((clamped % 1000) / 100);
    return `0:${secs < 10 ? '0' : ''}${secs}.${tenths}`;
  }
  const totalSec = Math.ceil(clamped / 1000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}:${secs < 10 ? '0' : ''}${secs}`;
}

function createInitialReps(s: ChessState): Record<string, number> {
  return { [posKey(s)]: 1 };
}

export default function App() {
  // Navigation & menu preferences
  const [screen, setScreen] = useState<Screen>('menu');
  const [difficulty, setDifficulty] = useState<Difficulty>('medium');
  const [sideChoice, setSideChoice] = useState<SideChoice>('w');
  const [playerNameInput, setPlayerNameInput] = useState<string>(() => storage.get('cm_name') || '');
  const [onlineTimed, setOnlineTimed] = useState<boolean>(true);
  const [searchStatus, setSearchStatus] = useState<SearchStatus>('idle');
  const [searchSecondsLeft, setSearchSecondsLeft] = useState<number>(30);
  const [lobbyMsg, setLobbyMsg] = useState<{ text: string; err: boolean }>({ text: '', err: false });
  const [soundOn, setSoundOn] = useState<boolean>(() => storage.get('cm_sound') !== '0');

  useEffect(() => {
    soundFX.setEnabled(soundOn);
    storage.set('cm_sound', soundOn ? '1' : '0');
  }, [soundOn]);

  useEffect(() => {
    const unlock = () => soundFX.unlock();
    window.addEventListener('pointerdown', unlock, { passive: true });
    window.addEventListener('keydown', unlock, { passive: true });
    return () => {
      window.removeEventListener('pointerdown', unlock);
      window.removeEventListener('keydown', unlock);
    };
  }, []);

  // Core game state
  const [mode, setMode] = useState<GameMode>('ai');
  const [human, setHuman] = useState<Color>('w');
  const [flipped, setFlipped] = useState<boolean>(false);
  const [S, setS] = useState<ChessState>(() => startState());
  const [states, setStates] = useState<Snapshot[]>([]);
  const [sans, setSans] = useState<string[]>([]);
  const [caps, setCaps] = useState<{ w: PieceType[]; b: PieceType[] }>({ w: [], b: [] });
  const [lastMove, setLastMove] = useState<Move | null>(null);
  const [selected, setSelected] = useState<{ r: number; c: number } | null>(null);
  const [legal, setLegal] = useState<Move[]>([]);
  const [reps, setReps] = useState<Record<string, number>>(() => createInitialReps(startState()));
  const [gameOver, setGameOver] = useState<boolean>(false);
  const [thinking, setThinking] = useState<boolean>(false);
  const [animating, setAnimating] = useState<boolean>(false);

  // Multiplayer clock state
  const [clock, setClock] = useState<ClockSync>(() => createEmptyClock());
  const [clockNow, setClockNow] = useState<number>(() => Date.now());

  // Match Review state
  const [reviewActive, setReviewActive] = useState<boolean>(false);
  const [reviewPly, setReviewPly] = useState<number>(0);
  const [reviewReport, setReviewReport] = useState<ReviewReport | null>(null);
  const [reviewAnalyzing, setReviewAnalyzing] = useState<boolean>(false);
  const [reviewProgress, setReviewProgress] = useState<{ done: number; total: number }>({
    done: 0,
    total: 0,
  });

  // Dialogs, banners & ephemeral UI
  const [pendingPromo, setPendingPromo] = useState<{ fr: number; fc: number; r: number; c: number } | null>(null);
  const [resultModal, setResultModal] = useState<ResultInfo | null>(null);
  const [resultOpen, setResultOpen] = useState<boolean>(false);
  const [resignArmed, setResignArmed] = useState<boolean>(false);
  const [toastMsg, setToastMsg] = useState<string>('');
  const [toastVisible, setToastVisible] = useState<boolean>(false);
  const [ghost, setGhost] = useState<GhostCapture | null>(null);
  const [slideAnim, setSlideAnim] = useState<SlideAnim | null>(null);
  const [drag, setDrag] = useState<DragState | null>(null);

  // Online multiplayer state
  const [net, setNet] = useState<NetState>(() => createInitialNet(storage.get('cm_name') || 'Player'));

  // Mutable refs to keep async callbacks (WebSocket, Web Worker, timers, drag) 100% consistent
  const modeRef = useRef<GameMode>(mode);
  const difficultyRef = useRef<Difficulty>(difficulty);
  const humanRef = useRef<Color>(human);
  const flippedRef = useRef<boolean>(flipped);
  const stateRef = useRef<ChessState>(S);
  const statesRef = useRef<Snapshot[]>(states);
  const sansRef = useRef<string[]>(sans);
  const capsRef = useRef<{ w: PieceType[]; b: PieceType[] }>(caps);
  const lastMoveRef = useRef<Move | null>(lastMove);
  const repsRef = useRef<Record<string, number>>(reps);
  const gameOverRef = useRef<boolean>(gameOver);
  const animatingRef = useRef<boolean>(animating);
  const thinkingRef = useRef<boolean>(thinking);
  const pendingPromoRef = useRef(pendingPromo);
  const netRef = useRef<NetState>(net);
  const dragRef = useRef<DragState | null>(drag);
  const selectedRef = useRef(selected);
  const legalRef = useRef(legal);
  const searchStatusRef = useRef<SearchStatus>(searchStatus);
  const reviewActiveRef = useRef<boolean>(reviewActive);

  modeRef.current = mode;
  difficultyRef.current = difficulty;
  humanRef.current = human;
  flippedRef.current = flipped;
  stateRef.current = S;
  statesRef.current = states;
  sansRef.current = sans;
  capsRef.current = caps;
  lastMoveRef.current = lastMove;
  repsRef.current = reps;
  gameOverRef.current = gameOver;
  animatingRef.current = animating;
  thinkingRef.current = thinking;
  pendingPromoRef.current = pendingPromo;
  netRef.current = net;
  selectedRef.current = selected;
  legalRef.current = legal;
  searchStatusRef.current = searchStatus;
  reviewActiveRef.current = reviewActive;

  const wsRef = useRef<WebSocket | null>(null);
  const pingTimerRef = useRef<number | null>(null);
  const retryTimerRef = useRef<number | null>(null);
  const drawOutTimerRef = useRef<number | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const resignTimerRef = useRef<number | null>(null);
  const aiTimerRef = useRef<number | null>(null);
  const animTimerRef = useRef<number | null>(null);
  const ghostTimerRef = useRef<number | null>(null);
  const searchCountdownRef = useRef<number | null>(null);
  const searchDeadlineRef = useRef<number>(0);
  const engineRef = useRef<StockfishClient | null>(null);
  const ucisRef = useRef<string[]>([]);
  const aiIdRef = useRef<number>(0);
  const genRef = useRef<number>(0);
  const reviewRunIdRef = useRef<number>(0);
  const reviewAnalyzedLenRef = useRef<number>(-1);

  const boardRef = useRef<HTMLDivElement | null>(null);
  const dragFloatRef = useRef<HTMLDivElement | null>(null);
  const historyRef = useRef<HTMLDivElement | null>(null);
  const moveStripRef = useRef<HTMLDivElement | null>(null);
  const promoFirstBtnRef = useRef<HTMLButtonElement | null>(null);
  const sqRefs = useRef<(HTMLDivElement | null)[][]>(
    Array.from({ length: 8 }, () => Array<HTMLDivElement | null>(8).fill(null))
  );

  const showToast = useCallback((msg: string) => {
    setToastMsg(msg);
    setToastVisible(true);
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToastVisible(false), 2800);
  }, []);

  const clearSearchCountdown = useCallback(() => {
    if (searchCountdownRef.current) {
      window.clearInterval(searchCountdownRef.current);
      searchCountdownRef.current = null;
    }
  }, []);

  const applyServerClock = useCallback((raw: unknown) => {
    if (!raw || typeof raw !== 'object') return;
    const c = raw as {
      enabled?: boolean;
      w?: number | null;
      b?: number | null;
      active?: Color | null;
    };
    const now = Date.now();
    if (!c.enabled) {
      setClock({ enabled: false, w: 0, b: 0, active: null, syncedAt: now });
      return;
    }
    setClock({
      enabled: true,
      w: typeof c.w === 'number' ? Math.max(0, c.w) : 0,
      b: typeof c.b === 'number' ? Math.max(0, c.b) : 0,
      active: c.active === 'w' || c.active === 'b' ? c.active : null,
      syncedAt: now,
    });
    setClockNow(now);
  }, []);

  const disarmResign = useCallback(() => {
    if (resignTimerRef.current) {
      window.clearTimeout(resignTimerRef.current);
      resignTimerRef.current = null;
    }
    setResignArmed(false);
  }, []);

  const netOpen = useCallback(() => {
    return !!wsRef.current && wsRef.current.readyState === WebSocket.OPEN;
  }, []);

  const netSend = useCallback(
    (obj: Record<string, unknown>) => {
      if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
        wsRef.current.send(
          JSON.stringify({
            room: netRef.current.room || undefined,
            ...obj,
          })
        );
      }
    },
    []
  );

  const cancelPending = useCallback(() => {
    genRef.current++;
    aiIdRef.current++;
    if (aiTimerRef.current) {
      window.clearTimeout(aiTimerRef.current);
      aiTimerRef.current = null;
    }
    if (animTimerRef.current) {
      window.clearTimeout(animTimerRef.current);
      animTimerRef.current = null;
    }
    if (ghostTimerRef.current) {
      window.clearTimeout(ghostTimerRef.current);
      ghostTimerRef.current = null;
    }
    if (thinkingRef.current) {
      engineRef.current?.cancel();
    }
    thinkingRef.current = false;
    animatingRef.current = false;
    pendingPromoRef.current = null;
    dragRef.current = null;
    setThinking(false);
    setAnimating(false);
    setPendingPromo(null);
    setDrag(null);
    setSlideAnim(null);
    setGhost(null);
    disarmResign();
  }, [disarmResign]);

  const stopReview = useCallback((clearReport = false) => {
    reviewRunIdRef.current++;
    reviewActiveRef.current = false;
    setReviewActive(false);
    setReviewAnalyzing(false);
    if (clearReport) {
      reviewAnalyzedLenRef.current = -1;
      setReviewReport(null);
      setReviewProgress({ done: 0, total: 0 });
      setReviewPly(0);
    }
  }, []);

  const resetBoardState = useCallback(() => {
    stopReview(true);
    const fresh = startState();
    const freshReps = createInitialReps(fresh);
    stateRef.current = fresh;
    statesRef.current = [];
    sansRef.current = [];
    ucisRef.current = [];
    capsRef.current = { w: [], b: [] };
    lastMoveRef.current = null;
    repsRef.current = freshReps;
    gameOverRef.current = false;
    selectedRef.current = null;
    legalRef.current = [];

    setS(fresh);
    setStates([]);
    setSans([]);
    setCaps({ w: [], b: [] });
    setLastMove(null);
    setSelected(null);
    setLegal([]);
    setReps(freshReps);
    setGameOver(false);
    setResultModal(null);
    setResultOpen(false);
  }, [stopReview]);

  const endGame = useCallback(
    (info: ResultInfo, opt?: { silent?: boolean; delaySec?: number }) => {
      gameOverRef.current = true;
      setGameOver(true);
      setResultModal(info);
      setResultOpen(true);
      setSelected(null);
      setLegal([]);
      setClock((prev) => (prev.enabled ? { ...prev, active: null, syncedAt: Date.now() } : prev));
      disarmResign();
      if (!opt?.silent) {
        soundFX.playGameEndBell(opt?.delaySec ?? 0);
      }
    },
    [disarmResign]
  );

  // Forward declarations via refs for mutual recursion (play -> afterMove -> requestAI -> play)
  const playRef = useRef<
    (m: Move, opt?: { animate?: boolean; remote?: boolean; silent?: boolean }) => boolean
  >(() => false);
  const afterMoveRef = useRef<(silent?: boolean) => void>(() => {});

  const getEngine = useCallback((): StockfishClient => {
    if (!engineRef.current) {
      engineRef.current = new StockfishClient();
    }
    return engineRef.current;
  }, []);

  const onAIResult = useCallback((id: number, m: Move | null) => {
    if (id !== aiIdRef.current || !thinkingRef.current) return;
    thinkingRef.current = false;
    setThinking(false);
    if (m && !gameOverRef.current) {
      playRef.current(m, { animate: true });
    }
  }, []);

  const requestAI = useCallback(() => {
    thinkingRef.current = true;
    setThinking(true);
    const id = ++aiIdRef.current;
    const engine = getEngine();
    const uciHistory = ucisRef.current.slice();
    engine
      .requestMove(stateRef.current, uciHistory, difficultyRef.current, uciHistory.length <= 1)
      .then((move) => {
        onAIResult(id, move);
      });
  }, [getEngine, onAIResult]);

  const checkEnd = useCallback((silent?: boolean): boolean => {
    const cur = stateRef.current;
    const ms = legalMoves(cur);
    const chk = inCheck(cur.b, cur.turn);
    const endOpt = silent ? { silent: true } : { delaySec: 0.08 };
    if (!ms.length) {
      if (chk) {
        const win: Color = cur.turn === 'w' ? 'b' : 'w';
        const m = modeRef.current;
        const who =
          m === 'local'
            ? `${win === 'w' ? 'White' : 'Black'} wins the game.`
            : win === humanRef.current
              ? 'You win!'
              : `${m === 'ai' ? 'Computer' : netRef.current.opp || 'Opponent'} wins.`;
        endGame(
          {
            iconType: 'piece',
            piece: `${win}q` as PieceCode,
            title: 'Checkmate',
            text: who,
          },
          endOpt
        );
      } else {
        endGame(
          {
            iconType: 'text',
            textIcon: '½',
            title: 'Draw',
            text: 'Stalemate — neither player can move.',
          },
          endOpt
        );
      }
      return true;
    }
    if (insufficient(cur.b)) {
      endGame(
        {
          iconType: 'text',
          textIcon: '½',
          title: 'Draw',
          text: 'Insufficient material to checkmate.',
        },
        endOpt
      );
      return true;
    }
    if (cur.half >= 100) {
      endGame(
        {
          iconType: 'text',
          textIcon: '½',
          title: 'Draw',
          text: 'The 50-move rule applies.',
        },
        endOpt
      );
      return true;
    }
    if ((repsRef.current[posKey(cur)] || 0) >= 3) {
      endGame(
        {
          iconType: 'text',
          textIcon: '½',
          title: 'Draw',
          text: 'Threefold repetition.',
        },
        endOpt
      );
      return true;
    }
    return false;
  }, [endGame]);

  const afterMove = useCallback((silent?: boolean) => {
    if (gameOverRef.current) return;
    const ended = checkEnd(silent);
    if (!ended && modeRef.current === 'ai' && stateRef.current.turn !== humanRef.current) {
      const g = genRef.current;
      aiTimerRef.current = window.setTimeout(() => {
        if (g === genRef.current) requestAI();
      }, 120);
    }
  }, [checkEnd, requestAI]);

  afterMoveRef.current = afterMove;

  const play = useCallback(
    (m: Move, opt: { animate?: boolean; remote?: boolean; silent?: boolean } = {}): boolean => {
      const cur = stateRef.current;
      const legalNow = legalMoves(cur);
      const real = legalNow.find(
        (x) =>
          x.fr === m.fr &&
          x.fc === m.fc &&
          x.r === m.r &&
          x.c === m.c &&
          (x.promo || '') === (m.promo || '')
      );
      if (!real) return false;

      const p = cur.b[real.fr][real.fc]!;
      const capP = real.enpassant ? cur.b[real.fr][real.c] : cur.b[real.r][real.c];

      if (!opt.silent) {
        if (capP) {
          soundFX.playCaptureThud();
        } else {
          soundFX.playMoveClick();
        }
      }

      const nextStates: Snapshot[] = [
        ...statesRef.current,
        {
          S: cur,
          lastMove: lastMoveRef.current,
          reps: { ...repsRef.current },
          caps: { w: capsRef.current.w.slice(), b: capsRef.current.b.slice() },
        },
      ];

      const san = sanOf(cur, real, legalNow);
      const nextSans = [...sansRef.current, san];
      const nextUcis = [...ucisRef.current, moveToUci(real)];
      const nextCaps = { w: capsRef.current.w.slice(), b: capsRef.current.b.slice() };
      if (capP) {
        nextCaps[color(p)!].push(type(capP)!);
      }

      const nextS = apply(cur, real);
      const k = posKey(nextS);
      const nextReps = { ...repsRef.current, [k]: (repsRef.current[k] || 0) + 1 };

      stateRef.current = nextS;
      statesRef.current = nextStates;
      sansRef.current = nextSans;
      ucisRef.current = nextUcis;
      capsRef.current = nextCaps;
      lastMoveRef.current = real;
      repsRef.current = nextReps;
      selectedRef.current = null;
      legalRef.current = [];

      setS(nextS);
      setStates(nextStates);
      setSans(nextSans);
      setCaps(nextCaps);
      setLastMove(real);
      setSelected(null);
      setLegal([]);
      setReps(nextReps);

      if (modeRef.current === 'online' && !opt.remote) {
        if (drawOutTimerRef.current) {
          window.clearTimeout(drawOutTimerRef.current);
          drawOutTimerRef.current = null;
        }
        setNet((prev) => ({ ...prev, drawOut: false, drawIn: false }));
        netSend({
          type: 'move',
          ply: nextSans.length,
          move: {
            fr: real.fr,
            fc: real.fc,
            r: real.r,
            c: real.c,
            promo: real.promo || null,
          },
          san,
        });
      }

      if (opt.animate !== false) {
        const slides: { fr: number; fc: number; r: number; c: number }[] = [
          { fr: real.fr, fc: real.fc, r: real.r, c: real.c },
        ];
        if (real.castle === 'K') slides.push({ fr: real.r, fc: 7, r: real.r, c: 5 });
        if (real.castle === 'Q') slides.push({ fr: real.r, fc: 0, r: real.r, c: 3 });

        const animKey = Date.now() + Math.random();
        animatingRef.current = true;
        setAnimating(true);
        setSlideAnim({ key: animKey, moves: slides });

        if (capP) {
          const cr = real.enpassant ? real.fr : real.r;
          setGhost({ key: animKey, r: cr, c: real.c, piece: capP });
          if (ghostTimerRef.current) window.clearTimeout(ghostTimerRef.current);
          ghostTimerRef.current = window.setTimeout(() => setGhost(null), 340);
        }

        const g = genRef.current;
        if (animTimerRef.current) window.clearTimeout(animTimerRef.current);
        animTimerRef.current = window.setTimeout(() => {
          if (g !== genRef.current) return;
          animatingRef.current = false;
          setAnimating(false);
          setSlideAnim(null);
          afterMoveRef.current(opt.silent);
        }, 235);
      } else {
        afterMoveRef.current(opt.silent);
      }
      return true;
    },
    [netSend]
  );

  playRef.current = play;

  // Apply GPU-accelerated slide transition right after DOM commits for animated moves
  useLayoutEffect(() => {
    if (!slideAnim) return;
    const boardEl = boardRef.current;
    const sz = boardEl ? boardEl.getBoundingClientRect().width / 8 : 0;
    if (sz <= 0) return;
    const sgn = flippedRef.current ? -1 : 1;

    const animatedEls: SVGSVGElement[] = [];
    for (const mv of slideAnim.moves) {
      const cell = sqRefs.current[mv.r]?.[mv.c];
      const pe = cell?.querySelector<SVGSVGElement>('.piece-main');
      if (!pe) continue;
      pe.style.transition = 'none';
      pe.style.transform = `translate3d(${(mv.fc - mv.c) * sz * sgn}px, ${(mv.fr - mv.r) * sz * sgn}px, 0)`;
      pe.classList.add('moving');
      pe.getBoundingClientRect();
      animatedEls.push(pe);
    }

    const rafId = window.requestAnimationFrame(() => {
      for (const pe of animatedEls) {
        pe.style.transition = '';
        pe.style.transform = 'translate3d(0, 0, 0)';
      }
    });

    return () => {
      window.cancelAnimationFrame(rafId);
      for (const pe of animatedEls) {
        pe.classList.remove('moving');
        pe.style.transform = '';
        pe.style.transition = '';
      }
    };
  }, [slideAnim]);

  // Auto-scroll move history & horizontal move strip when new moves or review ply change
  useEffect(() => {
    if (historyRef.current && !reviewActive) {
      historyRef.current.scrollTop = historyRef.current.scrollHeight;
    }
  }, [sans.length, reviewActive]);

  useEffect(() => {
    const strip = moveStripRef.current;
    if (!strip) return;
    if (reviewActive) {
      const target = strip.querySelector<HTMLElement>(`[data-ply="${reviewPly}"]`);
      if (target) {
        const targetLeft = target.offsetLeft;
        const targetRight = targetLeft + target.offsetWidth;
        if (targetLeft < strip.scrollLeft + 12) {
          strip.scrollLeft = Math.max(0, targetLeft - 16);
        } else if (targetRight > strip.scrollLeft + strip.clientWidth - 12) {
          strip.scrollLeft = targetRight - strip.clientWidth + 16;
        }
      }
    } else {
      strip.scrollLeft = strip.scrollWidth;
    }
  }, [sans.length, reviewActive, reviewPly]);

  // Smooth 100ms countdown tick for active online timed games
  useEffect(() => {
    if (mode !== 'online' || !clock.enabled || !clock.active || gameOver) return;
    const id = window.setInterval(() => {
      setClockNow(Date.now());
    }, 100);
    return () => window.clearInterval(id);
  }, [mode, clock.enabled, clock.active, gameOver]);

  // Keyboard navigation during Match Review
  useEffect(() => {
    if (!reviewActive) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        setReviewPly((p) => Math.max(0, p - 1));
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        setReviewPly((p) => Math.min(sansRef.current.length, p + 1));
      } else if (e.key === 'Home') {
        e.preventDefault();
        setReviewPly(0);
      } else if (e.key === 'End') {
        e.preventDefault();
        setReviewPly(sansRef.current.length);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        stopReview(false);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [reviewActive, stopReview]);

  const startReview = useCallback(
    (initialPly?: number) => {
      const totalMoves = sansRef.current.length;
      if (totalMoves === 0) {
        showToast('Play at least one move to review.');
        return;
      }
      cancelPending();
      setResultOpen(false);
      reviewActiveRef.current = true;
      setReviewActive(true);
      const targetPly =
        initialPly !== undefined ? Math.max(0, Math.min(totalMoves, initialPly)) : totalMoves;
      setReviewPly(targetPly);

      // Reuse completed Stockfish analysis if the game hasn't changed
      if (reviewAnalyzedLenRef.current === totalMoves && reviewReport) {
        return;
      }

      const runId = ++reviewRunIdRef.current;
      const timelineStates: ChessState[] = [
        ...statesRef.current.map((snap) => snap.S),
        stateRef.current,
      ];
      const sanList = sansRef.current.slice();
      const uciList = ucisRef.current.slice();
      const totalPositions = timelineStates.length;

      const positions: (PositionReview | null)[] = Array(totalPositions).fill(null);
      const moves: (MoveReview | null)[] = Array(totalPositions).fill(null);
      const counts = { w: emptyCounts(), b: emptyCounts() };

      setReviewAnalyzing(true);
      setReviewProgress({ done: 0, total: totalPositions });
      setReviewReport({
        positions: positions.slice(),
        moves: moves.slice(),
        whiteAccuracy: null,
        blackAccuracy: null,
        counts: { w: { ...counts.w }, b: { ...counts.b } },
      });

      const engine = getEngine();
      engine.warmUp();

      (async () => {
        for (let i = 0; i < totalPositions; i++) {
          if (runId !== reviewRunIdRef.current) return;
          const res = await engine.evaluatePosition(timelineStates[i], uciList.slice(0, i), {
            depth: 10,
            movetime: 140,
          });
          if (runId !== reviewRunIdRef.current) return;
          if (res) {
            positions[i] = toPositionReview(timelineStates[i], res);
            if (i >= 1 && positions[i - 1]) {
              const mover: Color = i % 2 === 1 ? 'w' : 'b';
              const mr = gradeMove(
                i,
                sanList[i - 1],
                uciList[i - 1],
                mover,
                positions[i - 1]!,
                positions[i]!
              );
              moves[i] = mr;
              counts[mover][mr.grade]++;
            }
          }
          setReviewProgress({ done: i + 1, total: totalPositions });
          setReviewReport({
            positions: positions.slice(),
            moves: moves.slice(),
            whiteAccuracy: computeAccuracy(positions, 'w'),
            blackAccuracy: computeAccuracy(positions, 'b'),
            counts: { w: { ...counts.w }, b: { ...counts.b } },
          });
        }
        if (runId === reviewRunIdRef.current) {
          reviewAnalyzedLenRef.current = totalMoves;
          setReviewAnalyzing(false);
        }
      })();
    },
    [cancelPending, getEngine, reviewReport, showToast]
  );

  const initialGame = useCallback(() => {
    cancelPending();
    engineRef.current?.newGame();
    resetBoardState();
    afterMoveRef.current();
  }, [cancelPending, resetBoardState]);

  const startLocalOrAI = useCallback(
    (m: 'ai' | 'local') => {
      const h: Color = sideChoice === 'random' ? (Math.random() < 0.5 ? 'w' : 'b') : sideChoice;
      modeRef.current = m;
      humanRef.current = h;
      const shouldFlip = m === 'ai' && h === 'b';
      flippedRef.current = shouldFlip;

      if (m === 'ai') {
        const eng = getEngine();
        eng.warmUp();
        eng.newGame();
      }

      setMode(m);
      setHuman(h);
      setFlipped(shouldFlip);
      setScreen('game');
      cancelPending();
      resetBoardState();
      // Trigger AI first move if playing as Black vs Computer
      window.setTimeout(() => afterMoveRef.current(), 0);
    },
    [cancelPending, getEngine, resetBoardState, sideChoice]
  );

  // ---- Online WebSocket lifecycle ----
  const closeWsOnly = useCallback(() => {
    if (retryTimerRef.current) {
      window.clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
    if (pingTimerRef.current) {
      window.clearInterval(pingTimerRef.current);
      pingTimerRef.current = null;
    }
    if (drawOutTimerRef.current) {
      window.clearTimeout(drawOutTimerRef.current);
      drawOutTimerRef.current = null;
    }
    const ws = wsRef.current;
    wsRef.current = null;
    if (ws) {
      try {
        ws.close();
      } catch {
        // Ignore close errors
      }
    }
  }, []);

  const leaveOnline = useCallback(() => {
    clearSearchCountdown();
    if (searchStatusRef.current === 'searching') {
      netSend({ type: 'cancel_match' });
    }
    searchStatusRef.current = 'idle';
    setSearchStatus('idle');
    netSend({ type: 'leave' });
    closeWsOnly();
    const freshNet = createInitialNet(storage.get('cm_name') || 'Player');
    netRef.current = freshNet;
    setNet(freshNet);
    setClock(createEmptyClock());
    modeRef.current = 'local';
    setMode('local');
  }, [clearSearchCountdown, closeWsOnly, netSend]);

  const toMenu = useCallback(() => {
    stopReview(true);
    if (modeRef.current === 'online' || searchStatusRef.current !== 'idle') {
      leaveOnline();
    }
    cancelPending();
    setResultOpen(false);
    setScreen('menu');
  }, [cancelPending, leaveOnline, stopReview]);

  const enterOnline = useCallback(
    (col: Color, keepFlip: boolean) => {
      modeRef.current = 'online';
      humanRef.current = col;
      setMode('online');
      setHuman(col);
      if (!keepFlip) {
        flippedRef.current = col === 'b';
        setFlipped(col === 'b');
      }
      setScreen('game');
      setNet((prev) => ({ ...prev, rematchOut: false, rematchIn: false }));
      cancelPending();
      resetBoardState();
    },
    [cancelPending, resetBoardState]
  );

  const loadMovesFromServer = useCallback(
    (
      list: WireMove[],
      meta?: { status?: string; outcome?: string | null; winner?: Color | null; draw_offer_by?: Color | null }
    ) => {
      cancelPending();
      resetBoardState();
      for (const mv of list) {
        playRef.current(
          { fr: mv.fr, fc: mv.fc, r: mv.r, c: mv.c, promo: mv.promo || undefined },
          { animate: false, remote: true, silent: true }
        );
        if (gameOverRef.current) break;
      }
      // Restore server-recorded resignation / agreed draw / timeout if reconnecting to a finished game
      if (!gameOverRef.current && meta?.status === 'finished') {
        if (meta.outcome === 'resign' && meta.winner) {
          const iWon = meta.winner === humanRef.current;
          endGame(
            {
              iconType: 'piece',
              piece: `${meta.winner}q` as PieceCode,
              title: iWon ? 'Opponent resigned' : 'Resigned',
              text: iWon
                ? 'You win by resignation.'
                : `${netRef.current.opp || 'Opponent'} wins by resignation.`,
            },
            { silent: true }
          );
        } else if (meta.outcome === 'timeout' && meta.winner) {
          const iWon = meta.winner === humanRef.current;
          endGame(
            {
              iconType: 'piece',
              piece: `${meta.winner}q` as PieceCode,
              title: 'Time out',
              text: iWon
                ? 'You win on time!'
                : `${netRef.current.opp || 'Opponent'} wins on time.`,
            },
            { silent: true }
          );
        } else if (meta.outcome === 'draw_agreed') {
          endGame(
            {
              iconType: 'text',
              textIcon: '½',
              title: 'Draw',
              text: 'Draw agreed.',
            },
            { silent: true }
          );
        }
      }
      // Restore pending draw offer state on reconnect
      if (meta && 'draw_offer_by' in meta) {
        const offerBy = meta.draw_offer_by;
        setNet((prev) => ({
          ...prev,
          drawIn: !!offerBy && offerBy !== humanRef.current,
          drawOut: !!offerBy && offerBy === humanRef.current,
        }));
      }
    },
    [cancelPending, endGame, resetBoardState]
  );

  const handleRemoteMove = useCallback(
    (mv: WireMove | undefined, expectedGen: number) => {
      if (!mv || gameOverRef.current || expectedGen !== genRef.current) return;
      if (animatingRef.current) {
        window.setTimeout(() => handleRemoteMove(mv, expectedGen), 120);
        return;
      }
      if (stateRef.current.turn === humanRef.current) {
        netSend({ type: 'sync' });
        return;
      }
      const before = sansRef.current.length;
      playRef.current(
        { fr: mv.fr, fc: mv.fc, r: mv.r, c: mv.c, promo: mv.promo || undefined },
        { animate: true, remote: true }
      );
      if (sansRef.current.length === before) {
        netSend({ type: 'sync' });
      }
    },
    [netSend]
  );

  const onNetMessage = useCallback(
    (m: Record<string, unknown>) => {
      switch (m.type) {
        case 'searching': {
          const secs = Number(m.timeoutSec) || 30;
          searchStatusRef.current = 'searching';
          setSearchStatus('searching');
          setSearchSecondsLeft(secs);
          searchDeadlineRef.current = Date.now() + secs * 1000;
          break;
        }
        case 'no_players': {
          clearSearchCountdown();
          searchStatusRef.current = 'no_players';
          setSearchStatus('no_players');
          setSearchSecondsLeft(0);
          closeWsOnly();
          break;
        }
        case 'search_cancelled': {
          clearSearchCountdown();
          searchStatusRef.current = 'idle';
          setSearchStatus('idle');
          break;
        }
        case 'matched': {
          clearSearchCountdown();
          searchStatusRef.current = 'idle';
          setSearchStatus('idle');
          const room = String(m.room || '');
          const token = String(m.token || '');
          const col = m.color as Color;
          const opp = String(m.opponent || 'Opponent');
          const timed = !!m.timed;
          const updated: NetState = {
            ...netRef.current,
            room,
            token,
            opp,
            ready: true,
            oppOnline: m.opponent_online !== false,
            timed,
            conn: 'ok',
            retry: 0,
            drawIn: false,
            drawOut: false,
            rematchOut: false,
            rematchIn: false,
          };
          netRef.current = updated;
          setNet(updated);
          enterOnline(col, false);
          if (m.clock) {
            applyServerClock(m.clock);
          } else {
            setClock(createEmptyClock());
          }
          showToast(`Matched with ${opp}!`);
          break;
        }
        case 'joined': {
          const wasOnline = modeRef.current === 'online' && !!netRef.current.room;
          const col = m.color as Color;
          const opp = (m.opponent as string) || null;
          const ready = !!opp;
          const updated: NetState = {
            ...netRef.current,
            room: String(m.room || netRef.current.room || ''),
            token: String(m.token || netRef.current.token || ''),
            opp,
            ready,
            oppOnline: m.opponent_online !== false,
            timed: !!m.timed,
            conn: 'ok',
            retry: 0,
          };
          netRef.current = updated;
          setNet(updated);
          enterOnline(col, wasOnline);
          loadMovesFromServer((m.moves as WireMove[]) || [], {
            status: m.status as string | undefined,
            outcome: (m.outcome as string | null | undefined) ?? null,
            winner: (m.winner as Color | null | undefined) ?? null,
            draw_offer_by: (m.draw_offer_by as Color | null | undefined) ?? null,
          });
          if (m.clock) applyServerClock(m.clock);
          if (wasOnline) showToast('Reconnected');
          break;
        }
        case 'sync': {
          loadMovesFromServer((m.moves as WireMove[]) || [], {
            status: m.status as string | undefined,
            outcome: (m.outcome as string | null | undefined) ?? null,
            winner: (m.winner as Color | null | undefined) ?? null,
            draw_offer_by: (m.draw_offer_by as Color | null | undefined) ?? null,
          });
          if (m.clock) applyServerClock(m.clock);
          break;
        }
        case 'clock': {
          if (m.clock) applyServerClock(m.clock);
          break;
        }
        case 'timeout': {
          if (m.clock) applyServerClock(m.clock);
          if (!gameOverRef.current) {
            const win = (m.winner as Color) || (humanRef.current === 'w' ? 'b' : 'w');
            const iWon = win === humanRef.current;
            endGame({
              iconType: 'piece',
              piece: `${win}q` as PieceCode,
              title: 'Time out',
              text: iWon
                ? 'You win on time!'
                : `${netRef.current.opp || 'Opponent'} wins on time.`,
            });
          }
          break;
        }
        case 'opponent_joined': {
          const oppName = String(m.name || 'Opponent');
          setNet((prev) => ({ ...prev, opp: oppName, ready: true, oppOnline: true }));
          if (m.clock) applyServerClock(m.clock);
          showToast(`${oppName} joined`);
          break;
        }
        case 'opponent_left': {
          setNet((prev) => ({ ...prev, oppOnline: false }));
          break;
        }
        case 'opponent_back': {
          setNet((prev) => ({ ...prev, oppOnline: true }));
          showToast(`${netRef.current.opp || 'Opponent'} is back`);
          break;
        }
        case 'move': {
          if (m.clock) applyServerClock(m.clock);
          handleRemoteMove(m.move as WireMove | undefined, genRef.current);
          break;
        }
        case 'resign': {
          if (!gameOverRef.current) {
            endGame({
              iconType: 'piece',
              piece: `${humanRef.current}q` as PieceCode,
              title: 'Opponent resigned',
              text: 'You win by resignation.',
            });
          }
          break;
        }
        case 'draw_offer': {
          if (!gameOverRef.current) {
            setNet((prev) => ({ ...prev, drawIn: true }));
            showToast('Draw offered');
          }
          break;
        }
        case 'draw_accept': {
          if (!gameOverRef.current) {
            setNet((prev) => ({ ...prev, drawIn: false, drawOut: false }));
            endGame({
              iconType: 'text',
              textIcon: '½',
              title: 'Draw',
              text: 'Draw agreed.',
            });
          }
          break;
        }
        case 'draw_decline': {
          setNet((prev) => ({ ...prev, drawOut: false }));
          showToast('Draw offer declined');
          break;
        }
        case 'rematch_request': {
          setNet((prev) => ({ ...prev, rematchIn: true }));
          showToast(`${netRef.current.opp || 'Opponent'} wants a rematch`);
          break;
        }
        case 'rematch': {
          const newCol = m.color as Color;
          humanRef.current = newCol;
          flippedRef.current = newCol === 'b';
          setHuman(newCol);
          setFlipped(newCol === 'b');
          setNet((prev) => ({
            ...prev,
            timed: !!m.timed,
            drawIn: false,
            drawOut: false,
            rematchOut: false,
            rematchIn: false,
          }));
          if (m.clock) applyServerClock(m.clock);
          initialGame();
          break;
        }
        case 'error': {
          const message = String(m.message || 'Server error');
          if (m.fatal) {
            toMenu();
            showToast(message || 'Room is no longer available');
          } else if (modeRef.current === 'online' && netRef.current.room) {
            showToast(message);
          } else {
            clearSearchCountdown();
            searchStatusRef.current = 'idle';
            setSearchStatus('idle');
            setLobbyMsg({ text: message, err: true });
          }
          break;
        }
      }
    },
    [
      applyServerClock,
      clearSearchCountdown,
      closeWsOnly,
      endGame,
      enterOnline,
      handleRemoteMove,
      initialGame,
      loadMovesFromServer,
      showToast,
      toMenu,
    ]
  );

  const connectOnline = useCallback(
    (firstMessage?: Record<string, unknown>) => {
      closeWsOnly();
      let ws: WebSocket;
      try {
        ws = new WebSocket(getSameOriginWsUrl());
      } catch {
        clearSearchCountdown();
        searchStatusRef.current = 'idle';
        setSearchStatus('idle');
        setLobbyMsg({ text: 'Could not open connection to server.', err: true });
        return;
      }
      wsRef.current = ws;

      ws.onopen = () => {
        setNet((prev) => ({ ...prev, conn: 'ok', retry: 0 }));
        if (firstMessage) {
          ws.send(JSON.stringify(firstMessage));
        } else if (netRef.current.room && netRef.current.token) {
          ws.send(
            JSON.stringify({
              type: 'rejoin',
              room: netRef.current.room,
              token: netRef.current.token,
              name: netRef.current.name,
            })
          );
        }
        if (pingTimerRef.current) window.clearInterval(pingTimerRef.current);
        pingTimerRef.current = window.setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'ping' }));
          }
        }, 25000);
      };

      ws.onmessage = (evt) => {
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(String(evt.data));
        } catch {
          return;
        }
        onNetMessage(parsed);
      };

      ws.onclose = () => {
        if (wsRef.current !== ws) return;
        wsRef.current = null;
        if (pingTimerRef.current) {
          window.clearInterval(pingTimerRef.current);
          pingTimerRef.current = null;
        }
        if (modeRef.current === 'online' && netRef.current.room) {
          const nextRetry = netRef.current.retry + 1;
          if (nextRetry <= MAX_RETRY) {
            setNet((prev) => ({ ...prev, conn: 'retry', retry: nextRetry }));
            retryTimerRef.current = window.setTimeout(
              () => connectOnline(),
              Math.min(1000 * nextRetry, 6000)
            );
          } else {
            setNet((prev) => ({ ...prev, conn: 'failed' }));
          }
        } else if (searchStatusRef.current === 'searching') {
          clearSearchCountdown();
          searchStatusRef.current = 'idle';
          setSearchStatus('idle');
          setLobbyMsg({
            text: 'Could not reach the game server. Please try again.',
            err: true,
          });
        }
      };
    },
    [clearSearchCountdown, closeWsOnly, onNetMessage]
  );

  // Cleanup everything on unmount
  useEffect(() => {
    return () => {
      clearSearchCountdown();
      cancelPending();
      closeWsOnly();
      if (engineRef.current) {
        engineRef.current.destroy();
        engineRef.current = null;
      }
      if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    };
  }, [cancelPending, clearSearchCountdown, closeWsOnly]);

  // ---- Interaction: click and drag-and-drop ----
  const canInteract = useCallback(() => {
    return (
      !reviewActiveRef.current &&
      !gameOverRef.current &&
      !animatingRef.current &&
      !pendingPromoRef.current &&
      !thinkingRef.current &&
      (modeRef.current === 'local' || stateRef.current.turn === humanRef.current) &&
      (modeRef.current !== 'online' || (netRef.current.ready && netOpen()))
    );
  }, [netOpen]);

  const tryMove = useCallback(
    (cand: Move[], viaDrag: boolean) => {
      if (cand[0].promo) {
        const p = { fr: cand[0].fr, fc: cand[0].fc, r: cand[0].r, c: cand[0].c };
        pendingPromoRef.current = p;
        setPendingPromo(p);
        return;
      }
      play(cand[0], { animate: !viaDrag });
    },
    [play]
  );

  const handleSquarePointerDown = (e: React.PointerEvent<HTMLDivElement>, r: number, c: number) => {
    if ((e.pointerType === 'mouse' && e.button > 0) || dragRef.current || !canInteract()) return;
    e.preventDefault();
    const p = stateRef.current.b[r][c];

    if (selectedRef.current) {
      const cand = legalRef.current.filter((x) => x.r === r && x.c === c);
      if (cand.length) {
        tryMove(cand, false);
        return;
      }
    }

    if (color(p) === stateRef.current.turn && p) {
      const wasSelected = !!selectedRef.current && selectedRef.current.r === r && selectedRef.current.c === c;
      const nextLegal = legalMoves(stateRef.current).filter((x) => x.fr === r && x.fc === c);
      selectedRef.current = { r, c };
      legalRef.current = nextLegal;
      setSelected({ r, c });
      setLegal(nextLegal);

      const sz = boardRef.current ? boardRef.current.getBoundingClientRect().width / 8 : 44;
      const offsetY = e.pointerType === 'touch' ? Math.round(sz * 0.35) : 0;
      const nextDrag: DragState = {
        pointerId: e.pointerId,
        pointerType: e.pointerType,
        offsetY,
        r,
        c,
        startX: e.clientX,
        startY: e.clientY,
        x: e.clientX,
        y: e.clientY - offsetY,
        moved: false,
        wasSelected,
        piece: p,
        size: sz,
      };
      dragRef.current = nextDrag;
    } else {
      selectedRef.current = null;
      legalRef.current = [];
      setSelected(null);
      setLegal([]);
    }
  };

  useEffect(() => {
    const onPointerMove = (e: PointerEvent) => {
      const d = dragRef.current;
      if (!d || e.pointerId !== d.pointerId) return;
      const threshold = d.pointerType === 'touch' ? 10 : 6;
      if (!d.moved) {
        if (Math.hypot(e.clientX - d.startX, e.clientY - d.startY) < threshold) return;
        const started: DragState = {
          ...d,
          moved: true,
          x: e.clientX,
          y: e.clientY - d.offsetY,
        };
        dragRef.current = started;
        setDrag(started);
        return;
      }
      d.x = e.clientX;
      d.y = e.clientY - d.offsetY;
      if (dragFloatRef.current) {
        dragFloatRef.current.style.left = `${d.x}px`;
        dragFloatRef.current.style.top = `${d.y}px`;
      }
    };

    const endDrag = (e: PointerEvent, cancelled: boolean) => {
      const d = dragRef.current;
      if (!d || e.pointerId !== d.pointerId) return;
      dragRef.current = null;
      if (d.moved) {
        setDrag(null);
        if (!cancelled && boardRef.current) {
          const rect = boardRef.current.getBoundingClientRect();
          const dropX = e.clientX;
          const dropY = e.clientY - d.offsetY;
          if (
            rect.width > 0 &&
            rect.height > 0 &&
            dropX >= rect.left &&
            dropX < rect.right &&
            dropY >= rect.top &&
            dropY < rect.bottom
          ) {
            const colIdx = Math.min(7, Math.max(0, Math.floor(((dropX - rect.left) / rect.width) * 8)));
            const rowIdx = Math.min(7, Math.max(0, Math.floor(((dropY - rect.top) / rect.height) * 8)));
            const tr = flippedRef.current ? 7 - rowIdx : rowIdx;
            const tc = flippedRef.current ? 7 - colIdx : colIdx;
            const cand = legalRef.current.filter((x) => x.r === tr && x.c === tc);
            if (cand.length) {
              tryMove(cand, true);
              return;
            }
          }
        }
      } else if (d.wasSelected && !cancelled) {
        selectedRef.current = null;
        legalRef.current = [];
        setSelected(null);
        setLegal([]);
      }
    };

    const onUp = (e: PointerEvent) => endDrag(e, false);
    const onCancel = (e: PointerEvent) => endDrag(e, true);
    const onBlur = () => {
      if (dragRef.current) {
        dragRef.current = null;
        setDrag(null);
      }
    };

    window.addEventListener('pointermove', onPointerMove, { passive: true });
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      window.removeEventListener('blur', onBlur);
    };
  }, [tryMove]);

  // Promotion keyboard shortcuts (Q / R / B / N / Escape) + auto-focus first button
  const choosePromo = useCallback(
    (t: PromoType) => {
      const pm = pendingPromoRef.current;
      if (!pm) return;
      pendingPromoRef.current = null;
      setPendingPromo(null);
      play({ ...pm, promo: t }, { animate: true });
    },
    [play]
  );

  const cancelPromo = useCallback(() => {
    pendingPromoRef.current = null;
    setPendingPromo(null);
  }, []);

  useEffect(() => {
    if (!pendingPromo) return;
    promoFirstBtnRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      const k = e.key.toLowerCase();
      if (k.length === 1 && 'qrbn'.includes(k) && !e.ctrlKey && !e.metaKey) {
        e.preventDefault();
        choosePromo(k as PromoType);
      } else if (e.key === 'Escape') {
        cancelPromo();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [pendingPromo, choosePromo, cancelPromo]);

  // ---- Topbar & lobby actions ----
  const handleFindMatch = () => {
    const cleanName = playerNameInput.trim().slice(0, 16) || 'Player';
    storage.set('cm_name', cleanName);
    setNet((prev) => ({ ...prev, name: cleanName, timed: onlineTimed }));
    netRef.current = { ...netRef.current, name: cleanName, timed: onlineTimed };
    setLobbyMsg({ text: '', err: false });
    searchStatusRef.current = 'searching';
    setSearchStatus('searching');
    setSearchSecondsLeft(30);
    searchDeadlineRef.current = Date.now() + 30000;
    clearSearchCountdown();
    searchCountdownRef.current = window.setInterval(() => {
      const rem = Math.max(0, Math.ceil((searchDeadlineRef.current - Date.now()) / 1000));
      setSearchSecondsLeft(rem);
    }, 250);
    connectOnline({ type: 'find_match', name: cleanName, timed: onlineTimed });
  };

  const handleCancelSearch = () => {
    clearSearchCountdown();
    if (searchStatusRef.current === 'searching') {
      netSend({ type: 'cancel_match' });
    }
    searchStatusRef.current = 'idle';
    setSearchStatus('idle');
    closeWsOnly();
  };

  const canUndo =
    !reviewActive &&
    (mode === 'local' ? states.length > 0 : mode === 'ai' ? states.some((x) => x.S.turn === human) : false);

  const handleUndo = () => {
    if (!canUndo) return;
    stopReview(true);
    cancelPending();
    let idx = -1;
    if (mode === 'local') {
      idx = statesRef.current.length - 1;
    } else {
      for (let i = statesRef.current.length - 1; i >= 0; i--) {
        if (statesRef.current[i].S.turn === humanRef.current) {
          idx = i;
          break;
        }
      }
    }
    if (idx < 0) return;

    const st = statesRef.current[idx];
    const nextStates = statesRef.current.slice(0, idx);
    const nextSans = sansRef.current.slice(0, idx);
    const nextUcis = ucisRef.current.slice(0, idx);

    stateRef.current = st.S;
    statesRef.current = nextStates;
    sansRef.current = nextSans;
    ucisRef.current = nextUcis;
    lastMoveRef.current = st.lastMove;
    repsRef.current = st.reps;
    capsRef.current = st.caps;
    gameOverRef.current = false;
    selectedRef.current = null;
    legalRef.current = [];

    setS(st.S);
    setStates(nextStates);
    setSans(nextSans);
    setLastMove(st.lastMove);
    setReps(st.reps);
    setCaps(st.caps);
    setSelected(null);
    setLegal([]);
    setGameOver(false);
    setResultOpen(false);
    setResultModal(null);

    if (mode === 'ai' && st.S.turn !== humanRef.current) {
      afterMoveRef.current();
    }
  };

  const handleResign = () => {
    if (gameOverRef.current) return;
    if (!resignArmed) {
      setResignArmed(true);
      resignTimerRef.current = window.setTimeout(disarmResign, 3000);
      return;
    }
    disarmResign();
    cancelPending();
    const loser: Color = modeRef.current !== 'local' ? humanRef.current : stateRef.current.turn;
    const win: Color = loser === 'w' ? 'b' : 'w';
    if (modeRef.current === 'online') {
      netSend({ type: 'resign' });
    }
    const who =
      modeRef.current === 'ai'
        ? 'Computer wins by resignation.'
        : modeRef.current === 'online'
          ? `${netRef.current.opp || 'Opponent'} wins by resignation.`
          : `${win === 'w' ? 'White' : 'Black'} wins by resignation.`;
    endGame({
      iconType: 'piece',
      piece: `${win}q` as PieceCode,
      title: 'Resigned',
      text: who,
    });
  };

  const handleOfferDraw = () => {
    if (gameOver || !net.ready || net.drawOut) return;
    setNet((prev) => ({ ...prev, drawOut: true }));
    netSend({ type: 'draw_offer' });
    showToast('Draw offer sent');
    if (drawOutTimerRef.current) window.clearTimeout(drawOutTimerRef.current);
    drawOutTimerRef.current = window.setTimeout(() => {
      setNet((prev) => ({ ...prev, drawOut: false }));
    }, 20000);
  };

  const handlePlayAgain = () => {
    if (mode === 'online') {
      netSend({ type: 'rematch' });
      setNet((prev) => ({ ...prev, rematchOut: true }));
    } else {
      initialGame();
    }
  };

  // ---- Derived display state (live game OR Match Review position) ----
  const displayState: ChessState = reviewActive
    ? reviewPly < states.length
      ? states[reviewPly].S
      : S
    : S;
  const displayLastMove: Move | null = reviewActive
    ? reviewPly === 0
      ? null
      : reviewPly < states.length
        ? states[reviewPly].lastMove
        : lastMove
    : lastMove;
  const displayCaps: { w: PieceType[]; b: PieceType[] } = reviewActive
    ? reviewPly < states.length
      ? states[reviewPly].caps
      : caps
    : caps;

  const reviewCurrentEval: PositionReview | null = reviewActive
    ? reviewReport?.positions[reviewPly] ?? null
    : null;
  const reviewCurrentMove: MoveReview | null =
    reviewActive && reviewPly > 0 ? reviewReport?.moves[reviewPly] ?? null : null;

  const reviewArrowMove: Move | null = reviewActive
    ? reviewPly === 0
      ? reviewCurrentEval?.bestMove ?? null
      : reviewCurrentMove && reviewCurrentMove.grade !== 'best'
        ? reviewCurrentMove.bestMove
        : null
    : null;

  const getDisplayClockMs = (col: Color): number => {
    if (!clock.enabled) return 0;
    const base = col === 'w' ? clock.w : clock.b;
    if (!gameOver && clock.active === col) {
      return Math.max(0, base - Math.max(0, clockNow - clock.syncedAt));
    }
    return Math.max(0, base);
  };

  const playerLabel = (col: Color) => {
    if (mode === 'local') return col === 'w' ? 'White' : 'Black';
    if (mode === 'online') {
      return `${col === human ? 'You' : net.opp || 'Opponent'} (${col === 'w' ? 'White' : 'Black'})`;
    }
    return col === human
      ? `You (${col === 'w' ? 'White' : 'Black'})`
      : `Computer · ${difficulty[0].toUpperCase() + difficulty.slice(1)}`;
  };

  const material = (col: Color, board = displayState.b) => {
    let t = 0;
    for (let r = 0; r < 8; r++) {
      for (let c = 0; c < 8; c++) {
        const p = board[r][c];
        if (p && color(p) === col && type(p) !== 'k') {
          t += values[type(p)!];
        }
      }
    }
    return t;
  };

  const renderPlayerBar = (col: Color) => {
    const opp: Color = col === 'w' ? 'b' : 'w';
    const sortedCaps = displayCaps[col].slice().sort((a, b) => values[b] - values[a]);
    const diff = Math.round((material(col) - material(opp)) / 100);
    const active = reviewActive ? displayState.turn === col : !gameOver && S.turn === col;
    const showClock = mode === 'online' && clock.enabled && !reviewActive;
    const remMs = showClock ? getDisplayClockMs(col) : 0;
    const isLow = showClock && remMs < 20000;

    return (
      <div className={`player${active ? ' active' : ''}`}>
        <span className="pdot" />
        <span className="pname">{playerLabel(col)}</span>
        <span className="caps">
          {sortedCaps.map((pt, idx) => (
            <PieceSvg key={`${col}-${pt}-${idx}`} code={`${opp}${pt}` as PieceCode} />
          ))}
        </span>
        <span className="adv">{diff > 0 ? `+${diff}` : ''}</span>
        {showClock && (
          <span className={`pclock${active ? ' active' : ''}${isLow ? ' low' : ''}`}>
            {formatClock(remMs)}
          </span>
        )}
      </div>
    );
  };

  let turnText: string;
  if (reviewActive) {
    turnText = `Match Review · Move ${reviewPly}/${sans.length}`;
  } else if (gameOver) {
    turnText = 'Game over';
  } else if (mode === 'online' && !net.ready) {
    turnText = 'Waiting for opponent…';
  } else if (thinking) {
    turnText = 'Computer is thinking…';
  } else {
    turnText = `${S.turn === 'w' ? 'White' : 'Black'} to move`;
    if (mode !== 'local' && S.turn === human) turnText += ' — your turn';
    if (inCheck(S.b, S.turn)) turnText += ' — check!';
  }

  const modeText =
    mode === 'local'
      ? 'Local 2 Player'
      : mode === 'online'
        ? `Online · ${net.timed ? 'Timer 5:00' : 'No Timer'}`
        : 'vs Computer';

  const chkPos =
    (reviewActive || !gameOver) && inCheck(displayState.b, displayState.turn)
      ? kingPos(displayState.b, displayState.turn)
      : null;
  const topCol: Color = flipped ? 'w' : 'b';
  const botCol: Color = flipped ? 'b' : 'w';

  // Netbar content
  let netBarText = '';
  let netBarActions: { label: string; onClick: () => void }[] = [];
  if (mode === 'online') {
    if (net.conn === 'retry') {
      netBarText = `Connection lost — reconnecting (${net.retry}/${MAX_RETRY})…`;
    } else if (net.conn === 'failed') {
      netBarText = 'Disconnected from the server.';
      netBarActions = [
        {
          label: 'Retry',
          onClick: () => {
            setNet((prev) => ({ ...prev, retry: 0, conn: 'retry' }));
            connectOnline();
          },
        },
      ];
    } else if (net.drawIn && !gameOver) {
      netBarText = `${net.opp || 'Opponent'} offers a draw.`;
      netBarActions = [
        {
          label: 'Accept',
          onClick: () => {
            setNet((prev) => ({ ...prev, drawIn: false }));
            netSend({ type: 'draw_accept' });
            endGame({ iconType: 'text', textIcon: '½', title: 'Draw', text: 'Draw agreed.' });
          },
        },
        {
          label: 'Decline',
          onClick: () => {
            setNet((prev) => ({ ...prev, drawIn: false }));
            netSend({ type: 'draw_decline' });
          },
        },
      ];
    } else if (!net.oppOnline && net.ready && !gameOver) {
      netBarText = `${net.opp || 'Opponent'} disconnected — waiting for them to come back…`;
    }
  }

  // Move history pairs with exact 1-based ply indices
  const moveRows: {
    num: number;
    w: string;
    b: string;
    wPly: number;
    bPly: number;
    lastW: boolean;
    lastB: boolean;
  }[] = [];
  for (let i = 0; i < sans.length; i += 2) {
    const wPly = i + 1;
    const bPly = i + 2;
    const activePly = reviewActive ? reviewPly : sans.length;
    moveRows.push({
      num: i / 2 + 1,
      w: sans[i],
      b: sans[i + 1] || '',
      wPly,
      bPly,
      lastW: activePly === wPly,
      lastB: !!sans[i + 1] && activePly === bPly,
    });
  }

  const handleMoveJump = (ply: number) => {
    if (reviewActive) {
      setReviewPly(ply);
    } else if (gameOver && sans.length > 0) {
      startReview(ply);
    }
  };

  const evalWhitePct = reviewCurrentEval
    ? winPercentWhite(reviewCurrentEval.cp, reviewCurrentEval.mate)
    : 50;

  return (
    <>
      <PieceDefs />

      {/* MAIN MENU */}
      {screen === 'menu' && (
        <main className="menu">
          <section className="menu-card">
            <div className="logo">
              <PieceSvg code="wn" />
              <span style={{ color: 'inherit' }}>
                Chess<span>Master</span>
              </span>
            </div>
            <p className="tag">Think ahead. Play beautifully.</p>
            <div className="menu-actions">
              <button type="button" className="action" onClick={() => startLocalOrAI('ai')}>
                <PieceSvg code="wp" />
                <span>
                  <strong>Play vs Computer</strong>
                  <small>Challenge the Stockfish engine</small>
                </span>
              </button>
              <button
                type="button"
                className="action"
                onClick={() => {
                  setLobbyMsg({ text: '', err: false });
                  searchStatusRef.current = 'idle';
                  setSearchStatus('idle');
                  setScreen('lobby');
                }}
              >
                <PieceSvg code="wq" />
                <span>
                  <strong>Online Multiplayer</strong>
                  <small>Auto-match with Timer or No Timer</small>
                </span>
              </button>
              <button type="button" className="action" onClick={() => startLocalOrAI('local')}>
                <PieceSvg code="bk" />
                <span>
                  <strong>Local 2 Player</strong>
                  <small>Pass and play on one device</small>
                </span>
              </button>
            </div>
            <div className="settings">
              <label>
                Difficulty
                <select
                  value={difficulty}
                  onChange={(e) => setDifficulty(e.target.value as Difficulty)}
                >
                  <option value="easy">Easy</option>
                  <option value="medium">Medium</option>
                  <option value="hard">Hard</option>
                  <option value="master">Master (Stockfish)</option>
                </select>
              </label>
              <label>
                Play as
                <select
                  value={sideChoice}
                  onChange={(e) => setSideChoice(e.target.value as SideChoice)}
                >
                  <option value="w">White</option>
                  <option value="b">Black</option>
                  <option value="random">Random</option>
                </select>
              </label>
            </div>
          </section>
        </main>
      )}

      {/* ONLINE MULTIPLAYER MATCHMAKING */}
      {screen === 'lobby' && (
        <main className="menu">
          <section className="menu-card">
            <div className="logo logo-sm">
              Online<span>Play</span>
            </div>

            {searchStatus === 'idle' && (
              <>
                <p className="tag">Choose Timer or No Timer and press Play to find an opponent.</p>
                <div className="settings">
                  <label>
                    Your name
                    <input
                      value={playerNameInput}
                      onChange={(e) => setPlayerNameInput(e.target.value)}
                      maxLength={16}
                      autoComplete="off"
                      placeholder="Player"
                    />
                  </label>
                </div>

                <div className="mode-picker" role="radiogroup" aria-label="Match timer option">
                  <button
                    type="button"
                    role="radio"
                    aria-checked={onlineTimed}
                    className={`mode-opt${onlineTimed ? ' selected' : ''}`}
                    onClick={() => setOnlineTimed(true)}
                  >
                    <span className="mode-icon">⏱</span>
                    <strong>Timer</strong>
                    <small>5:00 each</small>
                  </button>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={!onlineTimed}
                    className={`mode-opt${!onlineTimed ? ' selected' : ''}`}
                    onClick={() => setOnlineTimed(false)}
                  >
                    <span className="mode-icon">∞</span>
                    <strong>No Timer</strong>
                    <small>Unlimited time</small>
                  </button>
                </div>

                <button
                  type="button"
                  className="primary match-play-btn"
                  onClick={handleFindMatch}
                >
                  Play
                </button>

                <div className={`lobby-msg${lobbyMsg.err ? ' err' : ''}`}>{lobbyMsg.text}</div>
                <button
                  type="button"
                  className="btn back"
                  onClick={() => {
                    handleCancelSearch();
                    setScreen('menu');
                  }}
                >
                  ← Back
                </button>
              </>
            )}

            {searchStatus === 'searching' && (
              <div className="search-box">
                <div className="search-spinner" aria-hidden="true" />
                <h3>Searching for player…</h3>
                <p className="search-sub">
                  Mode: <strong>{onlineTimed ? 'Timer (5:00)' : 'No Timer'}</strong>
                </p>
                <div className="search-countdown">{searchSecondsLeft}s</div>
                <div className="search-bar">
                  <div
                    className="search-bar-fill"
                    style={{ width: `${Math.max(0, Math.min(100, (searchSecondsLeft / 30) * 100))}%` }}
                  />
                </div>
                <p className="search-hint">
                  When another player clicks Play in {onlineTimed ? 'Timer' : 'No Timer'} mode,
                  you&apos;ll join the same match automatically.
                </p>
                <button
                  type="button"
                  className="secondary match-play-btn"
                  onClick={handleCancelSearch}
                >
                  Cancel search
                </button>
              </div>
            )}

            {searchStatus === 'no_players' && (
              <div className="search-box">
                <div className="no-players-icon" aria-hidden="true">
                  ♟
                </div>
                <h3>No players</h3>
                <p className="search-hint">
                  No other player was found in {onlineTimed ? 'Timer' : 'No Timer'} mode after 30
                  seconds.
                </p>
                <button
                  type="button"
                  className="primary match-play-btn"
                  onClick={handleFindMatch}
                >
                  Search again
                </button>
                <button
                  type="button"
                  className="secondary match-play-btn"
                  onClick={() => {
                    searchStatusRef.current = 'idle';
                    setSearchStatus('idle');
                  }}
                >
                  Change mode
                </button>
                <button
                  type="button"
                  className="btn back"
                  onClick={() => {
                    handleCancelSearch();
                    setScreen('menu');
                  }}
                >
                  ← Main menu
                </button>
              </div>
            )}
          </section>
        </main>
      )}

      {/* GAME SCREEN */}
      {screen === 'game' && (
        <main className="shell">
          <header className="topbar">
            <div className="brand">
              <PieceSvg code="wn" />
              <span>
                Chess<b>Master</b>
              </span>
            </div>
            <div className="top-actions">
              {mode !== 'online' && !reviewActive && (
                <button type="button" className="btn" disabled={!canUndo} onClick={handleUndo}>
                  ↶ Undo
                </button>
              )}
              <button
                type="button"
                className="btn"
                onClick={() => setFlipped((f) => !f)}
              >
                ⇅ Flip
              </button>
              {mode === 'online' && !reviewActive && (
                <button
                  type="button"
                  className="btn"
                  disabled={gameOver || !net.ready || net.drawOut}
                  onClick={handleOfferDraw}
                >
                  ½ Draw
                </button>
              )}
              {!reviewActive && (
                <button
                  type="button"
                  className="btn"
                  disabled={gameOver}
                  onClick={handleResign}
                >
                  {resignArmed ? 'Sure?' : 'Resign'}
                </button>
              )}
              {mode !== 'online' && !reviewActive && (
                <button type="button" className="btn" onClick={initialGame}>
                  Restart
                </button>
              )}
              {gameOver && sans.length > 0 && !reviewActive && (
                <button
                  type="button"
                  className="btn"
                  onClick={() => startReview(sans.length)}
                >
                  ★ Review
                </button>
              )}
              {reviewActive && (
                <button
                  type="button"
                  className="primary"
                  onClick={() => stopReview(false)}
                >
                  Exit Review
                </button>
              )}
              {gameOver && !resultOpen && !reviewActive && (
                <button
                  type="button"
                  className="primary"
                  onClick={() => setResultOpen(true)}
                >
                  {mode === 'online' ? 'Rematch' : 'Result'}
                </button>
              )}
              <button
                type="button"
                className="btn"
                title={soundOn ? 'Mute sounds' : 'Unmute sounds'}
                aria-label={soundOn ? 'Mute sounds' : 'Unmute sounds'}
                aria-pressed={!soundOn}
                onClick={() => {
                  const next = !soundOn;
                  setSoundOn(next);
                  soundFX.setEnabled(next);
                  if (next) {
                    soundFX.unlock();
                    soundFX.playMoveClick();
                  }
                }}
              >
                {soundOn ? '🔊' : '🔇'}
              </button>
              <button type="button" className="btn" onClick={toMenu}>
                Menu
              </button>
            </div>
          </header>

          <div className="layout">
            <section className="board-col">
              <div className="status">
                <div className="turn">
                  <span
                    className={`dot${thinking ? ' thinking' : ''}`}
                    style={{ background: displayState.turn === 'w' ? '#f5f7fb' : '#65e6b0' }}
                  />
                  <span>{turnText}</span>
                </div>
                <span className="tip">{modeText}</span>
              </div>

              {netBarText && (
                <div className="netbar">
                  <span>{netBarText}</span>
                  {netBarActions.length > 0 && (
                    <span className="acts">
                      {netBarActions.map((act) => (
                        <button key={act.label} type="button" onClick={act.onClick}>
                          {act.label}
                        </button>
                      ))}
                    </span>
                  )}
                </div>
              )}

              {/* HORIZONTAL LINE-WISE MOVE STRIP ON TOP OF BOARD */}
              <div ref={moveStripRef} className="move-strip" aria-label="Played moves">
                {sans.length === 0 ? (
                  <span className="ms-empty">Moves appear here as you play…</span>
                ) : (
                  moveRows.map((row) => {
                    const wReview = reviewReport?.moves[row.wPly];
                    const bReview = row.b ? reviewReport?.moves[row.bPly] : null;
                    return (
                      <span key={row.num} className="ms-pair">
                        <span className="ms-num">{row.num}.</span>
                        <button
                          type="button"
                          data-ply={row.wPly}
                          className={`ms-ply${row.lastW ? ' active' : ''}${
                            gameOver || reviewActive ? ' clickable' : ''
                          }`}
                          onClick={() => handleMoveJump(row.wPly)}
                        >
                          {row.w}
                          {reviewActive && wReview && (
                            <span
                              className="ms-grade"
                              style={{ color: GRADE_META[wReview.grade].color }}
                            >
                              {GRADE_META[wReview.grade].symbol}
                            </span>
                          )}
                        </button>
                        {row.b && (
                          <button
                            type="button"
                            data-ply={row.bPly}
                            className={`ms-ply${row.lastB ? ' active' : ''}${
                              gameOver || reviewActive ? ' clickable' : ''
                            }`}
                            onClick={() => handleMoveJump(row.bPly)}
                          >
                            {row.b}
                            {reviewActive && bReview && (
                              <span
                                className="ms-grade"
                                style={{ color: GRADE_META[bReview.grade].color }}
                              >
                                {GRADE_META[bReview.grade].symbol}
                              </span>
                            )}
                          </button>
                        )}
                      </span>
                    );
                  })
                )}
              </div>

              {/* MATCH REVIEW EVALUATION BAR */}
              {reviewActive && (
                <div className="eval-bar-wrap" aria-label="Stockfish evaluation">
                  <div className="eval-bar">
                    <div
                      className="eval-bar-white"
                      style={{ width: `${Math.max(4, Math.min(96, evalWhitePct))}%` }}
                    />
                  </div>
                  <span className="eval-score">{formatEvalLabel(reviewCurrentEval)}</span>
                </div>
              )}

              {renderPlayerBar(topCol)}

              <div className="board-wrap">
                <div className="board-ratio">
                  <div
                    id="board"
                    ref={boardRef}
                    className="board"
                    role="application"
                    aria-label="Chess board"
                  >
                    {Array.from({ length: 64 }).map((_, idx) => {
                      const i = Math.floor(idx / 8);
                      const j = idx % 8;
                      const r = flipped ? 7 - i : i;
                      const c = flipped ? 7 - j : j;
                      const p = displayState.b[r][c];
                      const isLast =
                        displayLastMove &&
                        ((displayLastMove.fr === r && displayLastMove.fc === c) ||
                          (displayLastMove.r === r && displayLastMove.c === c));
                      const isSel = !reviewActive && selected && selected.r === r && selected.c === c;
                      const isChk = chkPos && chkPos[0] === r && chkPos[1] === c;
                      const lm = !reviewActive ? legal.find((x) => x.r === r && x.c === c) : undefined;
                      const isDragSource = !reviewActive && drag?.moved && drag.r === r && drag.c === c;

                      let cls = `sq ${(r + c) % 2 ? 'dark' : 'light'}`;
                      if (isLast) cls += ' last';
                      if (isSel) cls += ' selected';
                      if (isChk) cls += ' check';
                      if (lm) cls += p || lm.enpassant ? ' legal capture' : ' legal';

                      return (
                        <div
                          key={`${r}-${c}`}
                          ref={(el) => {
                            sqRefs.current[r][c] = el;
                          }}
                          className={cls}
                          data-r={r}
                          data-c={c}
                          onPointerDown={(e) => handleSquarePointerDown(e, r, c)}
                        >
                          {j === 0 && <span className="notation rank">{8 - r}</span>}
                          {i === 7 && <span className="notation file">{files[c]}</span>}
                          {!reviewActive && ghost && ghost.r === r && ghost.c === c && (
                            <span key={ghost.key} className="ghost-piece">
                              <PieceSvg code={ghost.piece} />
                            </span>
                          )}
                          {p && (
                            <PieceSvg
                              code={p}
                              className="piece-main"
                              style={isDragSource ? { opacity: 0.25 } : undefined}
                            />
                          )}
                        </div>
                      );
                    })}

                    {/* MATCH REVIEW BEST-MOVE ARROW OVERLAY */}
                    {reviewArrowMove && (
                      <svg
                        className="review-arrow-layer"
                        viewBox="0 0 800 800"
                        aria-hidden="true"
                      >
                        <defs>
                          <marker
                            id="reviewArrowHead"
                            markerWidth="4.5"
                            markerHeight="4.5"
                            refX="2.8"
                            refY="2.25"
                            orient="auto"
                          >
                            <polygon points="0 0, 4.5 2.25, 0 4.5" fill="rgba(101, 230, 176, 0.92)" />
                          </marker>
                        </defs>
                        {(() => {
                          const x1 = (flipped ? 7 - reviewArrowMove.fc : reviewArrowMove.fc) * 100 + 50;
                          const y1 = (flipped ? 7 - reviewArrowMove.fr : reviewArrowMove.fr) * 100 + 50;
                          const x2 = (flipped ? 7 - reviewArrowMove.c : reviewArrowMove.c) * 100 + 50;
                          const y2 = (flipped ? 7 - reviewArrowMove.r : reviewArrowMove.r) * 100 + 50;
                          const dx = x2 - x1;
                          const dy = y2 - y1;
                          const dist = Math.hypot(dx, dy) || 1;
                          const tx = x2 - (dx / dist) * 20;
                          const ty = y2 - (dy / dist) * 20;
                          return (
                            <line
                              x1={x1}
                              y1={y1}
                              x2={tx}
                              y2={ty}
                              stroke="rgba(101, 230, 176, 0.85)"
                              strokeWidth="18"
                              strokeLinecap="round"
                              markerEnd="url(#reviewArrowHead)"
                            />
                          );
                        })()}
                      </svg>
                    )}
                  </div>
                </div>
              </div>

              {renderPlayerBar(botCol)}

              {/* MATCH REVIEW CONTROLS & INSIGHT CARD */}
              {reviewActive && (
                <div className="review-bar">
                  <div className="review-head">
                    <div className="review-verdict">
                      {reviewPly === 0 ? (
                        <span>
                          <strong>Starting position</strong>
                          {reviewCurrentEval?.bestSan && (
                            <span className="rv-best"> · Best: {reviewCurrentEval.bestSan}</span>
                          )}
                        </span>
                      ) : reviewCurrentMove ? (
                        <span>
                          <strong>
                            {Math.ceil(reviewPly / 2)}.
                            {reviewPly % 2 === 1 ? ' ' : '… '}
                            {reviewCurrentMove.san}
                          </strong>{' '}
                          <span
                            className="rv-badge"
                            style={{
                              color: GRADE_META[reviewCurrentMove.grade].color,
                              borderColor: GRADE_META[reviewCurrentMove.grade].color,
                            }}
                          >
                            {GRADE_META[reviewCurrentMove.grade].symbol}{' '}
                            {GRADE_META[reviewCurrentMove.grade].label}
                          </span>
                          {reviewCurrentMove.grade !== 'best' && reviewCurrentMove.bestSan && (
                            <span className="rv-best"> · Best: {reviewCurrentMove.bestSan}</span>
                          )}
                        </span>
                      ) : (
                        <span>
                          <strong>
                            {Math.ceil(reviewPly / 2)}.
                            {reviewPly % 2 === 1 ? ' ' : '… '}
                            {sans[reviewPly - 1]}
                          </strong>{' '}
                          <span className="rv-best">· Analyzing…</span>
                        </span>
                      )}
                    </div>
                    {reviewAnalyzing && (
                      <span className="rv-prog">
                        Stockfish {reviewProgress.done}/{reviewProgress.total}
                      </span>
                    )}
                  </div>

                  {reviewReport &&
                    (reviewReport.whiteAccuracy !== null || reviewReport.blackAccuracy !== null) && (
                      <div className="review-acc-row">
                        <span className="rv-acc">
                          White:{' '}
                          <strong>
                            {reviewReport.whiteAccuracy !== null
                              ? `${reviewReport.whiteAccuracy}%`
                              : '—'}
                          </strong>
                        </span>
                        <span className="rv-acc">
                          Black:{' '}
                          <strong>
                            {reviewReport.blackAccuracy !== null
                              ? `${reviewReport.blackAccuracy}%`
                              : '—'}
                          </strong>
                        </span>
                        <span className="rv-counts">
                          <span style={{ color: GRADE_META.best.color }}>
                            ★{reviewReport.counts.w.best + reviewReport.counts.b.best}
                          </span>
                          <span style={{ color: GRADE_META.inaccuracy.color }}>
                            ?!{reviewReport.counts.w.inaccuracy + reviewReport.counts.b.inaccuracy}
                          </span>
                          <span style={{ color: GRADE_META.mistake.color }}>
                            ?{reviewReport.counts.w.mistake + reviewReport.counts.b.mistake}
                          </span>
                          <span style={{ color: GRADE_META.blunder.color }}>
                            ??{reviewReport.counts.w.blunder + reviewReport.counts.b.blunder}
                          </span>
                        </span>
                      </div>
                    )}

                  <div className="review-nav">
                    <button
                      type="button"
                      className="btn"
                      disabled={reviewPly <= 0}
                      onClick={() => setReviewPly(0)}
                      aria-label="Start of game"
                    >
                      ⏮
                    </button>
                    <button
                      type="button"
                      className="btn"
                      disabled={reviewPly <= 0}
                      onClick={() => setReviewPly((p) => Math.max(0, p - 1))}
                      aria-label="Previous move"
                    >
                      ◀ Prev
                    </button>
                    <button
                      type="button"
                      className="btn"
                      disabled={reviewPly >= sans.length}
                      onClick={() => setReviewPly((p) => Math.min(sans.length, p + 1))}
                      aria-label="Next move"
                    >
                      Next ▶
                    </button>
                    <button
                      type="button"
                      className="btn"
                      disabled={reviewPly >= sans.length}
                      onClick={() => setReviewPly(sans.length)}
                      aria-label="End of game"
                    >
                      ⏭
                    </button>
                  </div>
                </div>
              )}
            </section>

            <aside className="side">
              <section className="panel">
                <h2>Move history</h2>
                <div ref={historyRef} className="history">
                  {moveRows.map((row) => (
                    <div key={row.num} className="move">
                      <span className="num">{row.num}.</span>
                      <button
                        type="button"
                        className={`mh-cell${row.lastW ? ' cur' : ''}`}
                        onClick={() => handleMoveJump(row.wPly)}
                      >
                        {row.w}
                      </button>
                      {row.b ? (
                        <button
                          type="button"
                          className={`mh-cell${row.lastB ? ' cur' : ''}`}
                          onClick={() => handleMoveJump(row.bPly)}
                        >
                          {row.b}
                        </button>
                      ) : (
                        <span />
                      )}
                    </div>
                  ))}
                </div>
              </section>
              <section className="panel tip">
                <strong>How to play</strong>
                <p>
                  Click a piece, then a highlighted square — or drag and drop. Captures are ringed.
                  After any game, open <b>Review Match</b> for Stockfish move grading and best-move
                  arrows.
                </p>
              </section>
            </aside>
          </div>
        </main>
      )}

      {/* FLOATING DRAG PIECE */}
      {drag?.moved && (
        <div
          ref={dragFloatRef}
          className="drag-float"
          style={{
            width: drag.size,
            height: drag.size,
            left: drag.x,
            top: drag.y,
          }}
        >
          <PieceSvg code={drag.piece} />
        </div>
      )}

      {/* RESULT MODAL */}
      <div className={`modal${resultOpen && resultModal ? ' open' : ''}`}>
        {resultModal && (
          <div className="result">
            <div className="big">
              {resultModal.iconType === 'piece' && resultModal.piece ? (
                <PieceSvg code={resultModal.piece} />
              ) : (
                resultModal.textIcon
              )}
            </div>
            <h2>{resultModal.title}</h2>
            <p>{resultModal.text}</p>
            <button
              type="button"
              className="primary"
              disabled={mode === 'online' && net.rematchOut}
              onClick={handlePlayAgain}
            >
              {mode === 'online'
                ? net.rematchOut
                  ? 'Waiting for opponent…'
                  : net.rematchIn
                    ? 'Accept rematch'
                    : 'Play again'
                : 'Play again'}
            </button>
            {sans.length > 0 && (
              <button
                type="button"
                className="secondary"
                onClick={() => startReview(sans.length)}
              >
                ★ Review Match
              </button>
            )}
            <button
              type="button"
              className="secondary"
              onClick={() => setResultOpen(false)}
            >
              View board
            </button>
            <button type="button" className="secondary" onClick={toMenu}>
              Main menu
            </button>
          </div>
        )}
      </div>

      {/* PAWN PROMOTION DIALOG */}
      <div
        className={`promo${pendingPromo ? ' open' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby="promoTitle"
        onPointerDown={(e) => {
          if (e.target === e.currentTarget) cancelPromo();
        }}
      >
        <div className="promo-box">
          <h3 id="promoTitle">Promote your pawn</h3>
          <p className="sub">Choose a piece</p>
          <div className="promo-grid">
            {(['q', 'r', 'b', 'n'] as PromoType[]).map((pt, idx) => (
              <button
                key={pt}
                ref={idx === 0 ? promoFirstBtnRef : undefined}
                type="button"
                aria-label={PROMO_NAMES[pt]}
                onClick={() => choosePromo(pt)}
              >
                <PieceSvg code={`${S.turn}${pt}` as PieceCode} />
                <span>{PROMO_NAMES[pt]}</span>
                <kbd>{pt.toUpperCase()}</kbd>
              </button>
            ))}
          </div>
          <button type="button" className="promo-cancel" onClick={cancelPromo}>
            Cancel move
          </button>
        </div>
      </div>

      {/* TOAST */}
      <div className={`toast${toastVisible ? ' show' : ''}`} role="status">
        {toastMsg}
      </div>
    </>
  );
}
