import {
  applyTokenMove,
  chooseBotToken,
  getActiveSeatOrder,
  getLegalTokenIndices,
  getNextActiveSeatColor,
  getSeatOrderForPlayerCount,
  sanitizePlayerCount,
} from '../shared/ludoEngine';
import { calculateMatchEconomics } from '../shared/feeCalculator';
import type {
  MatchPlayersMap,
  MatchState,
  MatchTokensMap,
  PlayerCountOption,
  PlayerSeatColor,
  UserProfile,
} from '../shared/types';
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

export interface ClientMatchSeatInput {
  id: string;
  displayName: string;
  isBot?: boolean;
}

export function createClientMatchState(input: {
  redUser: ClientMatchSeatInput;
  yellowUser: ClientMatchSeatInput;
  greenUser?: ClientMatchSeatInput;
  blueUser?: ClientMatchSeatInput;
  playerCount?: PlayerCountOption;
  stakeETB: number;
  commissionRate: number;
  nowMs?: number;
}): MatchState {
  const inferredCount =
    input.blueUser && input.greenUser ? 4 : input.greenUser ? 3 : input.playerCount ?? 2;
  const playerCount = sanitizePlayerCount(inferredCount);
  const activeSeatOrder = getSeatOrderForPlayerCount(playerCount);

  const players: MatchPlayersMap = {
    red: {
      userId: input.redUser.id,
      displayName: input.redUser.displayName,
      color: 'red',
      connected: true,
      disconnectedAt: null,
      isBot: Boolean(input.redUser.isBot),
    },
    yellow: {
      userId: input.yellowUser.id,
      displayName: input.yellowUser.displayName,
      color: 'yellow',
      connected: true,
      disconnectedAt: null,
      isBot: Boolean(input.yellowUser.isBot),
    },
  };
  const tokens: MatchTokensMap = {
    red: [-1, -1, -1, -1],
    yellow: [-1, -1, -1, -1],
  };

  if (activeSeatOrder.includes('green')) {
    const greenSeat = input.greenUser ?? {
      id: 'addis_club_bot_green',
      displayName: 'Addis Club Bot 2',
      isBot: true,
    };
    players.green = {
      userId: greenSeat.id,
      displayName: greenSeat.displayName,
      color: 'green',
      connected: true,
      disconnectedAt: null,
      isBot: Boolean(greenSeat.isBot),
    };
    tokens.green = [-1, -1, -1, -1];
  }

  if (activeSeatOrder.includes('blue')) {
    const blueSeat = input.blueUser ?? {
      id: 'addis_club_bot_blue',
      displayName: 'Addis Club Bot 3',
      isBot: true,
    };
    players.blue = {
      userId: blueSeat.id,
      displayName: blueSeat.displayName,
      color: 'blue',
      connected: true,
      disconnectedAt: null,
      isBot: Boolean(blueSeat.isBot),
    };
    tokens.blue = [-1, -1, -1, -1];
  }

  const allNonRedBots = activeSeatOrder.some((c) => Boolean(players[c]?.isBot));
  const isFreeBotMatch = Boolean(allNonRedBots || input.stakeETB <= 0);
  const economics = isFreeBotMatch
    ? { stakeETB: 0, poolETB: 0, commissionRate: 0, commissionETB: 0, winnerPayoutETB: 0 }
    : calculateMatchEconomics(input.stakeETB, input.commissionRate, playerCount);
  const { poolETB, commissionRate, commissionETB, winnerPayoutETB } = economics;
  const now = input.nowMs ?? Date.now();

  return {
    id: makeDocId('match'),
    playerCount,
    activeSeatOrder,
    stakeETB: economics.stakeETB,
    poolETB,
    commissionRate,
    commissionETB,
    winnerPayoutETB,
    players,
    tokens,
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
          ? `Free ${playerCount}-player practice match started vs Addis Club Bots (0 ETB)`
          : `${playerCount}-player match started · Pool ${poolETB} ETB (Winner takes ${winnerPayoutETB} ETB)`,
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
  _commissionRate = 0,
  playerCount: PlayerCountOption = 2
): MatchState {
  const count = sanitizePlayerCount(playerCount);
  return createClientMatchState({
    redUser: { id: user.id, displayName: user.displayName },
    yellowUser: {
      id: 'addis_club_bot',
      displayName: count === 2 ? 'Addis Club Bot' : 'Bot Yellow',
      isBot: true,
    },
    ...(count >= 3
      ? {
          greenUser: {
            id: 'addis_club_bot_green',
            displayName: 'Bot Green',
            isBot: true,
          },
        }
      : {}),
    ...(count >= 4
      ? {
          blueUser: {
            id: 'addis_club_bot_blue',
            displayName: 'Bot Blue',
            isBot: true,
          },
        }
      : {}),
    playerCount: count,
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
  const seat = match.players[color];
  const colorTokens = match.tokens[color];
  if (!seat || seat.eliminated || !colorTokens) return null;

  const now = Math.max(nowMs ?? Date.now(), match.updatedAt + 1);
  const roll = randomDie();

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

  const legal = getLegalTokenIndices(colorTokens, roll);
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
  const activeSeatOrder = getActiveSeatOrder(match);
  const nextColor = getNextActiveSeatColor(activeSeatOrder, match.currentTurn, match.players);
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

  const seat = match.players[color];
  if (!seat || seat.eliminated) return null;

  const activeSeatOrder = getActiveSeatOrder(match);
  const nonEliminatedColors = activeSeatOrder.filter((c) => !match.players[c]?.eliminated);
  const now = Math.max(nowMs ?? Date.now(), match.updatedAt + 1);
  const dice = match.diceValue;
  const outcome = applyTokenMove(match.tokens, color, tokenIndex, dice, nonEliminatedColors);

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

  const nextColor = outcome.bonusRoll
    ? color
    : getNextActiveSeatColor(activeSeatOrder, color, match.players);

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
  const activeSeatOrder = getActiveSeatOrder(match);
  const forfeitingSeat = match.players[forfeitingColor];
  if (!forfeitingSeat) return match;

  const updatedPlayers: MatchPlayersMap = {
    ...match.players,
    [forfeitingColor]: {
      ...forfeitingSeat,
      eliminated: true,
      connected: false,
    },
  };

  const remainingSurvivors = activeSeatOrder.filter(
    (c) => c !== forfeitingColor && !updatedPlayers[c]?.eliminated
  );

  if (remainingSurvivors.length <= 1) {
    const winnerColor: PlayerSeatColor =
      remainingSurvivors[0] ?? (forfeitingColor === 'red' ? 'yellow' : 'red');
    const winnerName = updatedPlayers[winnerColor]?.displayName ?? 'Winner';
    return {
      ...match,
      players: updatedPlayers,
      phase: 'FINISHED',
      winner: winnerColor,
      finishReason: 'forfeit',
      legalTokenIndices: [],
      moveLog: [
        {
          id: makeDocId('log'),
          color: winnerColor,
          playerName: winnerName,
          text:
            activeSeatOrder.length > 2
              ? `${forfeitingSeat.displayName} forfeited — ${winnerName} wins the table!`
              : 'Won by opponent forfeit',
          timestamp: now,
        },
        ...match.moveLog,
      ].slice(0, 30),
      updatedAt: now,
    };
  }

  const nextTurn =
    match.currentTurn === forfeitingColor
      ? getNextActiveSeatColor(activeSeatOrder, forfeitingColor, updatedPlayers)
      : match.currentTurn;

  return {
    ...match,
    players: updatedPlayers,
    currentTurn: nextTurn,
    ...(match.currentTurn === forfeitingColor
      ? {
          diceValue: null,
          consecutiveSixes: 0,
          phase: 'ROLL' as const,
          legalTokenIndices: [],
          turnDeadline: now + TURN_DURATION_MS,
        }
      : {}),
    moveLog: [
      {
        id: makeDocId('log'),
        color: forfeitingColor,
        playerName: forfeitingSeat.displayName,
        text: `${forfeitingSeat.displayName} left the match`,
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
  const activeColors = getActiveSeatOrder(match).filter((c) => !match.players[c]?.eliminated);
  return chooseBotToken(match.tokens, botColor, match.diceValue, activeColors);
}
