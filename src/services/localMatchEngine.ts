import {
  applyTokenMove,
  chooseBotToken,
  getLegalTokenIndices,
} from '../shared/ludoEngine';
import { calculateMatchEconomics } from '../shared/feeCalculator';
import type { MatchState, PlayerSeatColor, UserProfile } from '../shared/types';
import { makeDocId, normalizeMatchState } from './dbMappers';

const TURN_DURATION_MS = 20_000;

function randomDie(): number {
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const buf = new Uint32Array(1);
    crypto.getRandomValues(buf);
    return (buf[0] % 6) + 1;
  }
  return Math.floor(Math.random() * 6) + 1;
}

export function createClientMatchState(input: {
  redUser: { id: string; displayName: string };
  yellowUser: { id: string; displayName: string; isBot?: boolean };
  stakeETB: number;
  commissionRate: number;
  nowMs?: number;
}): MatchState {
  const isFreeBotMatch = Boolean(input.yellowUser.isBot || input.stakeETB <= 0);
  const economics = isFreeBotMatch
    ? { stakeETB: 0, poolETB: 0, commissionRate: 0, commissionETB: 0, winnerPayoutETB: 0 }
    : calculateMatchEconomics(input.stakeETB, input.commissionRate);
  const { poolETB, commissionRate, commissionETB, winnerPayoutETB } = economics;
  const now = input.nowMs ?? Date.now();

  return {
    id: makeDocId('match'),
    stakeETB: economics.stakeETB,
    poolETB,
    commissionRate,
    commissionETB,
    winnerPayoutETB,
    players: {
      red: {
        userId: input.redUser.id,
        displayName: input.redUser.displayName,
        color: 'red',
        connected: true,
        disconnectedAt: null,
        isBot: false,
      },
      yellow: {
        userId: input.yellowUser.id,
        displayName: input.yellowUser.displayName,
        color: 'yellow',
        connected: true,
        disconnectedAt: null,
        isBot: Boolean(input.yellowUser.isBot),
      },
    },
    tokens: {
      red: [-1, -1, -1, -1],
      yellow: [-1, -1, -1, -1],
    },
    currentTurn: 'red',
    diceValue: null,
    consecutiveSixes: 0,
    phase: 'ROLL',
    legalTokenIndices: [],
    turnDeadline: now + TURN_DURATION_MS,
    winner: null,
    moveLog: [
      {
        id: makeDocId('log'),
        color: 'red',
        playerName: input.redUser.displayName,
        text: isFreeBotMatch
          ? 'Free practice match started vs Addis Club Bot (0 ETB)'
          : `Match started · Pool ${poolETB} ETB (Winner takes ${winnerPayoutETB} ETB)`,
        timestamp: now,
      },
    ],
    createdAt: now,
    updatedAt: now,
  };
}

export function createClientBotMatch(
  user: UserProfile,
  _stakeETB = 0,
  _commissionRate = 0
): MatchState {
  return createClientMatchState({
    redUser: { id: user.id, displayName: user.displayName },
    yellowUser: { id: 'addis_club_bot', displayName: 'Addis Club Bot', isBot: true },
    stakeETB: 0,
    commissionRate: 0,
  });
}

export function applyClientRoll(
  rawMatch: MatchState,
  color: PlayerSeatColor,
  nowMs?: number
): MatchState | null {
  const match = normalizeMatchState(rawMatch) ?? rawMatch;
  if (match.phase !== 'ROLL' || match.currentTurn !== color) return null;
  const now = Math.max(nowMs ?? Date.now(), match.updatedAt + 1);
  const roll = randomDie();
  const seat = match.players[color];

  if (roll === 6 && match.consecutiveSixes >= 2) {
    const text = 'Rolled three 6s in a row — passing turn';
    return {
      ...match,
      diceValue: roll,
      phase: 'MOVE',
      legalTokenIndices: [],
      turnDeadline: now + 750,
      updatedAt: now,
      moveLog: [
        {
          id: makeDocId('log'),
          color,
          playerName: seat.displayName,
          text,
          timestamp: now,
        },
        ...match.moveLog,
      ].slice(0, 30),
    };
  }

  const legal = getLegalTokenIndices(match.tokens[color], roll);
  if (legal.length === 0) {
    const text = `Rolled ${roll} · No valid moves — passing turn`;
    return {
      ...match,
      diceValue: roll,
      phase: 'MOVE',
      legalTokenIndices: [],
      turnDeadline: now + 750,
      updatedAt: now,
      moveLog: [
        {
          id: makeDocId('log'),
          color,
          playerName: seat.displayName,
          text,
          timestamp: now,
        },
        ...match.moveLog,
      ].slice(0, 30),
    };
  }

  const rollText = `Rolled ${roll}`;
  return {
    ...match,
    diceValue: roll,
    phase: 'MOVE',
    legalTokenIndices: legal,
    consecutiveSixes: roll === 6 ? match.consecutiveSixes + 1 : 0,
    turnDeadline: now + TURN_DURATION_MS,
    updatedAt: now,
    moveLog: [
      {
        id: makeDocId('log'),
        color,
        playerName: seat.displayName,
        text: rollText,
        timestamp: now,
      },
      ...match.moveLog,
    ].slice(0, 30),
  };
}

export function applyClientPassTurn(
  rawMatch: MatchState,
  nowMs?: number,
  reasonText?: string
): MatchState {
  const match = normalizeMatchState(rawMatch) ?? rawMatch;
  const now = Math.max(nowMs ?? Date.now(), match.updatedAt + 1);
  const nextColor: PlayerSeatColor = match.currentTurn === 'red' ? 'yellow' : 'red';
  const currentSeat = match.players[match.currentTurn];
  return {
    ...match,
    currentTurn: nextColor,
    diceValue: null,
    consecutiveSixes: 0,
    phase: 'ROLL',
    legalTokenIndices: [],
    turnDeadline: now + TURN_DURATION_MS,
    ...(reasonText && currentSeat
      ? {
          moveLog: [
            {
              id: makeDocId('log'),
              color: match.currentTurn,
              playerName: currentSeat.displayName,
              text: reasonText,
              timestamp: now,
            },
            ...match.moveLog,
          ].slice(0, 30),
        }
      : {}),
    updatedAt: now,
  };
}

export function applyClientMove(
  rawMatch: MatchState,
  color: PlayerSeatColor,
  tokenIndex: number,
  nowMs?: number
): MatchState | null {
  const match = normalizeMatchState(rawMatch) ?? rawMatch;
  if (match.phase !== 'MOVE' || match.currentTurn !== color || match.diceValue === null) {
    return null;
  }
  if (!Number.isInteger(tokenIndex) || !match.legalTokenIndices.includes(tokenIndex)) {
    return null;
  }

  const now = Math.max(nowMs ?? Date.now(), match.updatedAt + 1);
  const dice = match.diceValue;
  const seat = match.players[color];
  const outcome = applyTokenMove(match.tokens, color, tokenIndex, dice);

  let summary = '';
  if (outcome.fromProgress === -1) {
    summary = `Deployed Token #${tokenIndex + 1} onto start square`;
  } else if (outcome.reachedHome) {
    summary = `Token #${tokenIndex + 1} reached Home!`;
  } else {
    summary = `Moved Token #${tokenIndex + 1} (+${dice})`;
  }
  if (outcome.capturedTokens > 0) {
    summary += ' · Captured opponent token!';
  }

  const nextLog = [
    {
      id: makeDocId('log'),
      color,
      playerName: seat.displayName,
      text: summary,
      timestamp: now,
    },
    ...match.moveLog,
  ].slice(0, 30);

  if (outcome.won) {
    return {
      ...match,
      tokens: outcome.tokens,
      phase: 'FINISHED',
      winner: color,
      finishReason: 'home',
      legalTokenIndices: [],
      moveLog: nextLog,
      updatedAt: now,
    };
  }

  const nextColor: PlayerSeatColor = outcome.bonusRoll
    ? color
    : color === 'red'
      ? 'yellow'
      : 'red';

  return {
    ...match,
    tokens: outcome.tokens,
    currentTurn: nextColor,
    diceValue: null,
    consecutiveSixes: outcome.bonusRoll ? match.consecutiveSixes : 0,
    phase: 'ROLL',
    legalTokenIndices: [],
    turnDeadline: now + TURN_DURATION_MS,
    moveLog: nextLog,
    updatedAt: now,
  };
}

export function applyClientForfeit(
  rawMatch: MatchState,
  forfeitingColor: PlayerSeatColor,
  nowMs?: number
): MatchState {
  const match = normalizeMatchState(rawMatch) ?? rawMatch;
  if (match.phase === 'FINISHED') return match;
  const now = Math.max(nowMs ?? Date.now(), match.updatedAt + 1);
  const winnerColor: PlayerSeatColor = forfeitingColor === 'red' ? 'yellow' : 'red';
  const winnerName = match.players[winnerColor].displayName;
  return {
    ...match,
    phase: 'FINISHED',
    winner: winnerColor,
    finishReason: 'forfeit',
    legalTokenIndices: [],
    moveLog: [
      {
        id: makeDocId('log'),
        color: winnerColor,
        playerName: winnerName,
        text: 'Won by opponent forfeit',
        timestamp: now,
      },
      ...match.moveLog,
    ].slice(0, 30),
    updatedAt: now,
  };
}

export function pickClientBotToken(rawMatch: MatchState, botColor: PlayerSeatColor): number {
  const match = normalizeMatchState(rawMatch) ?? rawMatch;
  if (match.diceValue === null) return -1;
  return chooseBotToken(match.tokens, botColor, match.diceValue);
}
