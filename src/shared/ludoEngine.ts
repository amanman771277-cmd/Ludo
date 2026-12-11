import type { MatchTokensMap, PlayerCountOption, PlayerSeatColor } from './types.ts';

export interface GridCoord {
  row: number;
  col: number;
}

export const ALL_SEAT_COLORS: readonly PlayerSeatColor[] = ['red', 'green', 'yellow', 'blue'];

export function sanitizePlayerCount(val: unknown): PlayerCountOption {
  const n = Number(val);
  if (n === 3) return 3;
  if (n === 4) return 4;
  return 2;
}

export function getSeatOrderForPlayerCount(playerCount: number): PlayerSeatColor[] {
  const count = sanitizePlayerCount(playerCount);
  if (count === 3) return ['red', 'green', 'yellow'];
  if (count === 4) return ['red', 'green', 'yellow', 'blue'];
  return ['red', 'yellow'];
}

export function getActiveSeatOrder(match: {
  activeSeatOrder?: readonly PlayerSeatColor[];
  playerCount?: number;
  players?: Partial<Record<PlayerSeatColor, unknown>>;
}): PlayerSeatColor[] {
  if (Array.isArray(match.activeSeatOrder) && match.activeSeatOrder.length >= 2) {
    const valid = ALL_SEAT_COLORS.filter(
      (c) => match.activeSeatOrder!.includes(c) && (!match.players || Boolean(match.players[c]))
    );
    if (valid.length >= 2) return valid;
  }
  if (match.players) {
    const present = ALL_SEAT_COLORS.filter((c) => Boolean(match.players?.[c]));
    if (present.length >= 2) return present;
  }
  return getSeatOrderForPlayerCount(match.playerCount ?? 2);
}

export function getNextActiveSeatColor(
  activeSeatOrder: readonly PlayerSeatColor[],
  currentTurn: PlayerSeatColor,
  players?: Partial<Record<PlayerSeatColor, { eliminated?: boolean }>>
): PlayerSeatColor {
  const order = activeSeatOrder.length >= 2 ? activeSeatOrder : (['red', 'yellow'] as const);
  const idx = order.indexOf(currentTurn);
  const startIdx = idx >= 0 ? idx : 0;
  for (let step = 1; step <= order.length; step++) {
    const candidate = order[(startIdx + step) % order.length];
    if (!players?.[candidate]?.eliminated) {
      return candidate;
    }
  }
  return order[(startIdx + 1) % order.length];
}

/**
 * 52-square clockwise outer ring on a classic 15x15 Ludo board.
 * Index 0 is Red's start square (row 13, col 6).
 * Index 13 is Green's start square (row 6, col 1).
 * Index 26 is Yellow's start square (row 1, col 8).
 * Index 39 is Blue's start square (row 8, col 13).
 */
export const OUTER_TRACK: readonly GridCoord[] = [
  // Red vertical arm going up (col 6, rows 13 -> 9)
  { row: 13, col: 6 }, // 0: Red Start (Safe)
  { row: 12, col: 6 }, // 1
  { row: 11, col: 6 }, // 2
  { row: 10, col: 6 }, // 3
  { row: 9, col: 6 },  // 4
  // Left horizontal arm bottom row going left (row 8, cols 5 -> 0)
  { row: 8, col: 5 },  // 5
  { row: 8, col: 4 },  // 6
  { row: 8, col: 3 },  // 7
  { row: 8, col: 2 },  // 8: Star Safe
  { row: 8, col: 1 },  // 9
  { row: 8, col: 0 },  // 10
  // Left edge going up
  { row: 7, col: 0 },  // 11
  { row: 6, col: 0 },  // 12
  // Left horizontal arm top row going right (row 6, cols 1 -> 5)
  { row: 6, col: 1 },  // 13: Green Start (Safe)
  { row: 6, col: 2 },  // 14
  { row: 6, col: 3 },  // 15
  { row: 6, col: 4 },  // 16
  { row: 6, col: 5 },  // 17
  // Top vertical arm left col going up (col 6, rows 5 -> 0)
  { row: 5, col: 6 },  // 18
  { row: 4, col: 6 },  // 19
  { row: 3, col: 6 },  // 20
  { row: 2, col: 6 },  // 21: Star Safe
  { row: 1, col: 6 },  // 22
  { row: 0, col: 6 },  // 23
  // Top edge going right
  { row: 0, col: 7 },  // 24
  { row: 0, col: 8 },  // 25
  // Top vertical arm right col going down (col 8, rows 1 -> 5)
  { row: 1, col: 8 },  // 26: Yellow Start (Safe)
  { row: 2, col: 8 },  // 27
  { row: 3, col: 8 },  // 28
  { row: 4, col: 8 },  // 29
  { row: 5, col: 8 },  // 30
  // Right horizontal arm top row going right (row 6, cols 9 -> 14)
  { row: 6, col: 9 },  // 31
  { row: 6, col: 10 }, // 32
  { row: 6, col: 11 }, // 33
  { row: 6, col: 12 }, // 34: Star Safe
  { row: 6, col: 13 }, // 35
  { row: 6, col: 14 }, // 36
  // Right edge going down
  { row: 7, col: 14 }, // 37
  { row: 8, col: 14 }, // 38
  // Right horizontal arm bottom row going left (row 8, cols 13 -> 9)
  { row: 8, col: 13 }, // 39: Blue Start (Safe)
  { row: 8, col: 12 }, // 40
  { row: 8, col: 11 }, // 41
  { row: 8, col: 10 }, // 42
  { row: 8, col: 9 },  // 43
  // Bottom vertical arm right col going down (col 8, rows 9 -> 14)
  { row: 9, col: 8 },  // 44
  { row: 10, col: 8 }, // 45
  { row: 11, col: 8 }, // 46
  { row: 12, col: 8 }, // 47: Star Safe
  { row: 13, col: 8 }, // 48
  { row: 14, col: 8 }, // 49
  // Bottom edge going left
  { row: 14, col: 7 }, // 50
  { row: 14, col: 6 }, // 51
];

export const START_OFFSET: Record<PlayerSeatColor, number> = {
  red: 0,
  green: 13,
  yellow: 26,
  blue: 39,
};

/**
 * 8 Classic Safe Zones: 4 colored start squares + 4 star squares.
 */
export const SAFE_OUTER_INDICES = new Set<number>([0, 8, 13, 21, 26, 34, 39, 47]);
export const STAR_OUTER_INDICES = new Set<number>([8, 21, 34, 47]);

/**
 * 5-cell colored home stretch columns (progress 51..55), plus center home cell (progress 56).
 */
export const HOME_STRETCH_COORDS: Record<PlayerSeatColor, readonly GridCoord[]> = {
  red: [
    { row: 13, col: 7 }, // 51
    { row: 12, col: 7 }, // 52
    { row: 11, col: 7 }, // 53
    { row: 10, col: 7 }, // 54
    { row: 9, col: 7 },  // 55
    { row: 8, col: 7 },  // 56: Red finish triangle
  ],
  green: [
    { row: 7, col: 1 },  // 51
    { row: 7, col: 2 },  // 52
    { row: 7, col: 3 },  // 53
    { row: 7, col: 4 },  // 54
    { row: 7, col: 5 },  // 55
    { row: 7, col: 6 },  // 56: Green finish triangle
  ],
  yellow: [
    { row: 1, col: 7 },  // 51
    { row: 2, col: 7 },  // 52
    { row: 3, col: 7 },  // 53
    { row: 4, col: 7 },  // 54
    { row: 5, col: 7 },  // 55
    { row: 6, col: 7 },  // 56: Yellow finish triangle
  ],
  blue: [
    { row: 7, col: 13 }, // 51
    { row: 7, col: 12 }, // 52
    { row: 7, col: 11 }, // 53
    { row: 7, col: 10 }, // 54
    { row: 7, col: 9 },  // 55
    { row: 7, col: 8 },  // 56: Blue finish triangle
  ],
};

/**
 * Yard token resting coordinates inside each 6x6 corner quadrant.
 */
export const YARD_COORDS: Record<PlayerSeatColor, readonly GridCoord[]> = {
  red: [
    { row: 10.75, col: 1.75 },
    { row: 10.75, col: 3.25 },
    { row: 12.25, col: 1.75 },
    { row: 12.25, col: 3.25 },
  ],
  green: [
    { row: 1.75, col: 1.75 },
    { row: 1.75, col: 3.25 },
    { row: 3.25, col: 1.75 },
    { row: 3.25, col: 3.25 },
  ],
  yellow: [
    { row: 1.75, col: 10.75 },
    { row: 1.75, col: 12.25 },
    { row: 3.25, col: 10.75 },
    { row: 3.25, col: 12.25 },
  ],
  blue: [
    { row: 10.75, col: 10.75 },
    { row: 10.75, col: 12.25 },
    { row: 12.25, col: 10.75 },
    { row: 12.25, col: 12.25 },
  ],
};

export function getGlobalOuterIndex(color: PlayerSeatColor, progress: number): number | null {
  if (progress < 0 || progress > 50) return null;
  return (START_OFFSET[color] + progress) % 52;
}

export function getTokenCoord(
  color: PlayerSeatColor,
  tokenIndex: number,
  progress: number
): GridCoord {
  if (progress < 0) {
    return YARD_COORDS[color][tokenIndex] ?? YARD_COORDS[color][0];
  }
  if (progress <= 50) {
    const outerIdx = (START_OFFSET[color] + progress) % 52;
    return OUTER_TRACK[outerIdx];
  }
  const stretchIdx = Math.min(progress - 51, 5);
  return HOME_STRETCH_COORDS[color][stretchIdx];
}

export function getLegalTokenIndices(
  tokens: readonly [number, number, number, number],
  diceValue: number
): number[] {
  const legal: number[] = [];
  for (let i = 0; i < 4; i++) {
    const prog = tokens[i];
    if (prog === -1) {
      if (diceValue === 6) legal.push(i);
    } else if (prog < 56) {
      if (prog + diceValue <= 56) legal.push(i);
    }
  }
  return legal;
}

export interface MoveOutcome {
  tokens: MatchTokensMap;
  fromProgress: number;
  toProgress: number;
  capturedTokens: number;
  capturedColors: PlayerSeatColor[];
  reachedHome: boolean;
  bonusRoll: boolean;
  won: boolean;
}

function cloneMatchTokensMap(
  currentTokens: MatchTokensMap,
  activeColors?: readonly PlayerSeatColor[]
): MatchTokensMap {
  const next: MatchTokensMap = {
    red: [...(currentTokens.red ?? [-1, -1, -1, -1])] as [number, number, number, number],
    yellow: [...(currentTokens.yellow ?? [-1, -1, -1, -1])] as [number, number, number, number],
  };
  if (currentTokens.green || activeColors?.includes('green')) {
    next.green = [...(currentTokens.green ?? [-1, -1, -1, -1])] as [number, number, number, number];
  }
  if (currentTokens.blue || activeColors?.includes('blue')) {
    next.blue = [...(currentTokens.blue ?? [-1, -1, -1, -1])] as [number, number, number, number];
  }
  return next;
}

export function applyTokenMove(
  currentTokens: MatchTokensMap,
  color: PlayerSeatColor,
  tokenIndex: number,
  diceValue: number,
  activeColors?: readonly PlayerSeatColor[]
): MoveOutcome {
  const nextTokens = cloneMatchTokensMap(currentTokens, activeColors);
  const myTuple = nextTokens[color] ?? ([-1, -1, -1, -1] as [number, number, number, number]);
  nextTokens[color] = myTuple;

  const fromProgress = myTuple[tokenIndex];
  const toProgress = fromProgress === -1 ? 0 : fromProgress + diceValue;
  myTuple[tokenIndex] = toProgress;

  let capturedTokens = 0;
  const capturedColors: PlayerSeatColor[] = [];
  const opponentColors = (activeColors && activeColors.length >= 2
    ? activeColors
    : ALL_SEAT_COLORS.filter((c) => Boolean(nextTokens[c]))
  ).filter((c) => c !== color);

  const landedGlobal = getGlobalOuterIndex(color, toProgress);

  if (landedGlobal !== null && !SAFE_OUTER_INDICES.has(landedGlobal)) {
    for (const oppColor of opponentColors) {
      const oppTuple = nextTokens[oppColor];
      if (!oppTuple) continue;
      for (let i = 0; i < 4; i++) {
        const oppProg = oppTuple[i];
        const oppGlobal = getGlobalOuterIndex(oppColor, oppProg);
        if (oppGlobal !== null && oppGlobal === landedGlobal) {
          oppTuple[i] = -1;
          capturedTokens++;
          if (!capturedColors.includes(oppColor)) {
            capturedColors.push(oppColor);
          }
        }
      }
    }
  }

  const reachedHome = toProgress === 56;
  const won = myTuple.every((p) => p === 56);
  const bonusRoll = !won && (diceValue === 6 || capturedTokens > 0 || reachedHome);

  return {
    tokens: nextTokens,
    fromProgress,
    toProgress,
    capturedTokens,
    capturedColors,
    reachedHome,
    bonusRoll,
    won,
  };
}

/**
 * Smart tactical heuristic for sparring bot opponents across 2, 3, or 4 player seats.
 */
export function chooseBotToken(
  tokens: MatchTokensMap,
  botColor: PlayerSeatColor,
  diceValue: number,
  activeColors?: readonly PlayerSeatColor[]
): number {
  const botTuple = tokens[botColor];
  if (!botTuple) return -1;
  const legal = getLegalTokenIndices(botTuple, diceValue);
  if (legal.length === 0) return -1;
  if (legal.length === 1) return legal[0];

  const opponentColors = (activeColors && activeColors.length >= 2
    ? activeColors
    : ALL_SEAT_COLORS.filter((c) => Boolean(tokens[c]))
  ).filter((c) => c !== botColor);

  let bestIndex = legal[0];
  let bestScore = -Infinity;

  for (const idx of legal) {
    const prog = botTuple[idx];
    const nextProg = prog === -1 ? 0 : prog + diceValue;
    let score = nextProg;

    const landedGlobal = getGlobalOuterIndex(botColor, nextProg);
    if (landedGlobal !== null && !SAFE_OUTER_INDICES.has(landedGlobal)) {
      const hitsOpponent = opponentColors.some((oppColor) => {
        const oppTuple = tokens[oppColor];
        if (!oppTuple) return false;
        return oppTuple.some((oppProg) => {
          const oppGlobal = getGlobalOuterIndex(oppColor, oppProg);
          return oppGlobal !== null && oppGlobal === landedGlobal;
        });
      });
      if (hitsOpponent) score += 200;
    }

    if (nextProg === 56) score += 160;
    else if (nextProg >= 51) score += 90;
    else if (prog === -1) score += 75;
    else if (landedGlobal !== null && SAFE_OUTER_INDICES.has(landedGlobal)) score += 60;

    // Slight caution if leaving a safe square
    const currentGlobal = getGlobalOuterIndex(botColor, prog);
    if (currentGlobal !== null && SAFE_OUTER_INDICES.has(currentGlobal)) {
      score -= 12;
    }

    if (score > bestScore) {
      bestScore = score;
      bestIndex = idx;
    }
  }

  return bestIndex;
}

