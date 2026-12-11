import type {
  ChallengeInvite,
  DepositRecord,
  LedgerEntry,
  MatchMoveLogItem,
  MatchPhase,
  MatchPlayerSeat,
  MatchPlayersMap,
  MatchState,
  MatchTokensMap,
  PayoutAccountSettings,
  PlayerCountOption,
  PlayerSeatColor,
  SmsLogRecord,
  SystemConfig,
  UserMatchRecord,
  UserMatchStats,
  UserProfile,
  WithdrawalRequest,
} from '../shared/types';
import { getSeatOrderForPlayerCount } from '../shared/ludoEngine';
import {
  activeFirebaseConfigInfo,
  BOOTSTRAP_ADMIN_EMAIL,
  BOOTSTRAP_ADMIN_EMAILS,
  DESIGNATED_ADMIN_PHONE,
} from '../firebase';
import { extractSmsRecordFields } from '../shared/smsParser';
import { normalizeFavoriteEntries } from '../shared/matchHistory';

export const LOBBY_PRESENCE_TTL_MS = 90_000;

export interface LiveLobbyPlayer {
  profile: UserProfile;
  lastActiveAtMs: number;
}

export const DEFAULT_SYSTEM_CONFIG: SystemConfig = {
  stakeTiers: [100, 200, 500, 1000],
  minDepositETB: 100,
  maxDepositETB: 50000,
  commissionRate: 0.05,
  withdrawalCooldownMs: 2 * 60 * 60 * 1000,
  withdrawalRefundWindowMs: 24 * 60 * 60 * 1000,
};

export function toSafeArray<T>(val: unknown): T[] {
  if (Array.isArray(val)) {
    return val.filter((item): item is T => item !== undefined && item !== null);
  }
  if (val && typeof val === 'object') {
    const entries = Object.entries(val as Record<string, unknown>);
    entries.sort(([a], [b]) => {
      const na = Number(a);
      const nb = Number(b);
      if (Number.isFinite(na) && Number.isFinite(nb)) return na - nb;
      return a.localeCompare(b);
    });
    return entries
      .map(([, v]) => v)
      .filter((item): item is T => item !== undefined && item !== null);
  }
  return [];
}

export function normalizeTokenTuple(val: unknown): [number, number, number, number] {
  if (Array.isArray(val)) {
    return [0, 1, 2, 3].map((i) => {
      const n = Number(val[i]);
      return Number.isFinite(n) ? n : -1;
    }) as [number, number, number, number];
  }
  if (val && typeof val === 'object') {
    const rec = val as Record<string, unknown>;
    return [0, 1, 2, 3].map((i) => {
      const n = Number(rec[String(i)]);
      return Number.isFinite(n) ? n : -1;
    }) as [number, number, number, number];
  }
  return [-1, -1, -1, -1];
}

function normalizeSeatColor(val: unknown, fallback: PlayerSeatColor = 'red'): PlayerSeatColor {
  return val === 'red' || val === 'green' || val === 'yellow' || val === 'blue' ? val : fallback;
}

function normalizeMatchSeat(val: unknown, color: PlayerSeatColor): MatchPlayerSeat {
  const rec = val && typeof val === 'object' ? (val as Record<string, unknown>) : {};
  const defaultLabel =
    color === 'red'
      ? 'Player 1'
      : color === 'green'
        ? 'Player 2'
        : color === 'yellow'
          ? 'Player 3'
          : 'Player 4';
  return {
    userId: String(rec.userId ?? ''),
    displayName: String(rec.displayName ?? defaultLabel),
    color,
    connected: typeof rec.connected === 'boolean' ? rec.connected : true,
    disconnectedAt: typeof rec.disconnectedAt === 'number' ? rec.disconnectedAt : null,
    isBot: Boolean(rec.isBot),
    ...(rec.eliminated === true ? { eliminated: true } : {}),
  };
}

export function normalizeUserMatchRecord(raw: unknown, fallbackIndex = 0): UserMatchRecord | null {
  if (!raw || typeof raw !== 'object') return null;
  const d = raw as Record<string, unknown>;
  const endedAtRaw = Number(d.endedAt ?? d.endedAtMs ?? d.timestamp ?? Date.now());
  const endedAt = Number.isFinite(endedAtRaw) && endedAtRaw > 0 ? endedAtRaw : Date.now();
  const rawId =
    typeof d.id === 'string' && d.id.trim().length > 0
      ? d.id.trim()
      : typeof d.matchId === 'string' && d.matchId.trim().length > 0
        ? d.matchId.trim()
        : '';
  const id = rawId || `match_${endedAt}_${fallbackIndex}`;
  const stakeRaw = Number(d.stakeETB ?? d.stake ?? 0);
  const stakeETB = Number.isFinite(stakeRaw) ? stakeRaw : 0;
  const payoutRaw = Number(d.payoutETB ?? d.payout ?? 0);
  const payoutETB = Number.isFinite(payoutRaw) ? payoutRaw : 0;
  const feeRaw = Number(d.fee ?? d.commissionETB ?? 0);
  const fee = Number.isFinite(feeRaw) ? feeRaw : undefined;
  const opponentNameRaw =
    typeof d.opponentName === 'string' && d.opponentName.trim().length > 0
      ? d.opponentName
      : typeof d.opponent === 'string' && d.opponent.trim().length > 0
        ? d.opponent
        : 'Opponent';
  const result: 'win' | 'loss' = d.result === 'win' || d.outcome === 'win' ? 'win' : 'loss';
  const finishReason =
    d.finishReason === 'home' ||
    d.finishReason === 'forfeit' ||
    d.finishReason === 'disconnect_timeout'
      ? d.finishReason
      : undefined;

  const opponentUserId =
    typeof d.opponentUserId === 'string' && d.opponentUserId.trim().length > 0
      ? d.opponentUserId.trim()
      : undefined;

  const playerCountRaw = Number(d.playerCount);
  const playerCount: PlayerCountOption | undefined =
    playerCountRaw === 2 || playerCountRaw === 3 || playerCountRaw === 4 ? playerCountRaw : undefined;

  return {
    id,
    matchId: id,
    stakeETB,
    stake: stakeETB,
    ...(opponentUserId ? { opponentUserId } : {}),
    opponentName: opponentNameRaw,
    opponent: opponentNameRaw,
    ...(playerCount ? { playerCount } : {}),
    result,
    outcome: result,
    payoutETB,
    payout: payoutETB,
    ...(fee !== undefined ? { fee } : {}),
    endedAt,
    timestamp: endedAt,
    ...(finishReason ? { finishReason } : {}),
  };
}

export function normalizeMatchState(raw: unknown): MatchState | null {
  if (!raw || typeof raw !== 'object') return null;
  const d = raw as Record<string, unknown>;
  const id = typeof d.id === 'string' ? d.id : '';
  if (!id) return null;

  const rawPlayers =
    d.players && typeof d.players === 'object' ? (d.players as Record<string, unknown>) : {};
  const rawTokens =
    d.tokens && typeof d.tokens === 'object' ? (d.tokens as Record<string, unknown>) : {};

  const players: MatchPlayersMap = {
    red: normalizeMatchSeat(rawPlayers.red, 'red'),
    yellow: normalizeMatchSeat(rawPlayers.yellow, 'yellow'),
  };
  if (rawPlayers.green && typeof rawPlayers.green === 'object') {
    players.green = normalizeMatchSeat(rawPlayers.green, 'green');
  }
  if (rawPlayers.blue && typeof rawPlayers.blue === 'object') {
    players.blue = normalizeMatchSeat(rawPlayers.blue, 'blue');
  }

  const tokens: MatchTokensMap = {
    red: normalizeTokenTuple(rawTokens.red),
    yellow: normalizeTokenTuple(rawTokens.yellow),
  };
  if (players.green || rawTokens.green) {
    tokens.green = normalizeTokenTuple(rawTokens.green);
  }
  if (players.blue || rawTokens.blue) {
    tokens.blue = normalizeTokenTuple(rawTokens.blue);
  }

  const derivedSeatOrder: PlayerSeatColor[] = (['red', 'green', 'yellow', 'blue'] as const).filter(
    (c) => Boolean(players[c])
  );
  const rawSeatOrder = toSafeArray<unknown>(d.activeSeatOrder)
    .map((c) => normalizeSeatColor(c, 'red'))
    .filter((c, i, arr) => Boolean(players[c]) && arr.indexOf(c) === i);
  const activeSeatOrder: PlayerSeatColor[] =
    rawSeatOrder.length >= 2
      ? rawSeatOrder
      : derivedSeatOrder.length >= 2
        ? derivedSeatOrder
        : getSeatOrderForPlayerCount(Number(d.playerCount ?? 2));
  const playerCount: PlayerCountOption =
    activeSeatOrder.length === 4 ? 4 : activeSeatOrder.length === 3 ? 3 : 2;

  const phase: MatchPhase =
    d.phase === 'MOVE' || d.phase === 'FINISHED' ? d.phase : 'ROLL';
  const currentTurnCandidate = normalizeSeatColor(d.currentTurn, activeSeatOrder[0] ?? 'red');
  const currentTurn: PlayerSeatColor = activeSeatOrder.includes(currentTurnCandidate)
    ? currentTurnCandidate
    : activeSeatOrder[0] ?? 'red';
  const winnerRaw = d.winner;
  const winner: PlayerSeatColor | null =
    winnerRaw === 'red' || winnerRaw === 'green' || winnerRaw === 'yellow' || winnerRaw === 'blue'
      ? winnerRaw
      : null;
  const finishReason =
    d.finishReason === 'home' ||
    d.finishReason === 'forfeit' ||
    d.finishReason === 'disconnect_timeout'
      ? d.finishReason
      : undefined;

  const legalTokenIndices = toSafeArray<unknown>(d.legalTokenIndices)
    .map(Number)
    .filter((n) => Number.isInteger(n) && n >= 0 && n < 4);

  const moveLog: MatchMoveLogItem[] = toSafeArray<unknown>(d.moveLog)
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
    .map((item, idx) => ({
      id: String(item.id ?? `log_${idx}`),
      color: normalizeSeatColor(item.color, 'red'),
      playerName: String(item.playerName ?? 'Player'),
      text: String(item.text ?? ''),
      timestamp: Number(item.timestamp ?? Date.now()),
    }));

  const stakeETB = Number(d.stakeETB ?? 0);
  const poolETB = Math.round(Number(d.poolETB ?? stakeETB * playerCount) * 100) / 100;
  const commissionETB = Math.round(Number(d.commissionETB ?? 0) * 100) / 100;
  const winnerPayoutETB =
    Math.round(Number(d.winnerPayoutETB ?? Math.max(0, poolETB - commissionETB)) * 100) / 100;
  const rawCommissionRate =
    typeof d.commissionRate === 'number' && Number.isFinite(d.commissionRate)
      ? d.commissionRate
      : poolETB > 0 && commissionETB >= 0
        ? Math.round((commissionETB / poolETB) * 10000) / 10000
        : undefined;

  const tableId = typeof d.tableId === 'string' && d.tableId.trim() ? d.tableId.trim() : undefined;
  const tableMode =
    d.tableMode === 'quick_join' || d.tableMode === 'private_table' || d.tableMode === 'direct'
      ? d.tableMode
      : undefined;

  return {
    id,
    playerCount,
    activeSeatOrder,
    ...(tableId ? { tableId } : {}),
    ...(tableMode ? { tableMode } : {}),
    stakeETB,
    poolETB,
    ...(rawCommissionRate !== undefined ? { commissionRate: rawCommissionRate } : {}),
    commissionETB,
    winnerPayoutETB,
    players,
    tokens,
    currentTurn,
    diceValue: typeof d.diceValue === 'number' && Number.isFinite(d.diceValue) ? d.diceValue : null,
    consecutiveSixes: Number(d.consecutiveSixes ?? 0),
    phase,
    legalTokenIndices,
    turnDeadline: Number(d.turnDeadline ?? Date.now() + 20_000),
    winner,
    ...(finishReason ? { finishReason } : {}),
    moveLog,
    createdAt: Number(d.createdAt ?? Date.now()),
    updatedAt: Number(d.updatedAt ?? Date.now()),
  };
}

export function normalizeChallengeInvite(
  fallbackId: string,
  raw: unknown
): ChallengeInvite | null {
  if (!raw || typeof raw !== 'object') return null;
  const d = raw as Record<string, unknown>;
  const fromUserId = String(d.fromUserId ?? '');
  const toUserId = String(d.toUserId ?? '');
  if (!fromUserId || !toUserId) return null;

  const statusRaw = d.status;
  const status: ChallengeInvite['status'] =
    statusRaw === 'accepted' || statusRaw === 'declined' || statusRaw === 'expired'
      ? statusRaw
      : 'pending';

  return {
    id: String(d.id ?? fallbackId),
    fromUserId,
    fromUserName: String(d.fromUserName ?? 'Player'),
    toUserId,
    toUserName: String(d.toUserName ?? 'Player'),
    stakeETB: Number(d.stakeETB ?? 100),
    status,
    createdAt: Number(d.createdAt ?? Date.now()),
  };
}

export function isBootstrapAdminEmail(email: string | null | undefined): boolean {
  if (!email) return false;
  const normalized = email.trim().toLowerCase();
  if (!normalized) return false;
  return (
    normalized === BOOTSTRAP_ADMIN_EMAIL.toLowerCase() ||
    BOOTSTRAP_ADMIN_EMAILS.some((adminEmail) => adminEmail.toLowerCase() === normalized)
  );
}

export function isDesignatedAdminPhone(phoneNumber: string | null | undefined): boolean {
  if (!phoneNumber) return false;
  const normalized = normalizePhone(phoneNumber);
  return normalized === DESIGNATED_ADMIN_PHONE;
}

export function isDesignatedAdminAccount(
  account?: { email?: string | null; phoneNumber?: string | null } | null
): boolean {
  if (!account) return false;
  return isBootstrapAdminEmail(account.email) || isDesignatedAdminPhone(account.phoneNumber);
}

export function normalizePhone(raw: string): string | null {
  const stripped = raw.replace(/[\s\-().]/g, '');
  if (!stripped) return null;

  let digits = stripped;
  if (digits.startsWith('+251')) {
    digits = `0${digits.slice(4)}`;
  } else if (digits.startsWith('251') && digits.length === 12) {
    digits = `0${digits.slice(3)}`;
  } else if (digits.startsWith('+')) {
    digits = digits.slice(1);
  }

  if (/^[79]\d{8}$/.test(digits)) {
    digits = `0${digits}`;
  }

  if (!/^\d{9,15}$/.test(digits)) {
    return null;
  }
  return digits;
}

export function normalizeTxCode(raw: string): string {
  return raw
    .trim()
    .toUpperCase()
    .replace(/\s+/g, '')
    .replace(/[^A-Z0-9_-]/g, '');
}

export function makeDocId(prefix: string): string {
  const rand =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().replace(/-/g, '').slice(0, 12)
      : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  return `${prefix}_${rand}`;
}

export function computeMatchStats(
  totalGames: number,
  wins: number,
  losses: number
): UserMatchStats {
  const winPercentage = totalGames > 0 ? Math.round((wins / totalGames) * 1000) / 10 : 0;
  return { totalGames, wins, losses, winPercentage };
}

export function mapDocToUserProfile(id: string, data: Record<string, unknown>): UserProfile {
  const email = typeof data.email === 'string' ? data.email : undefined;
  const phoneNumber = typeof data.phoneNumber === 'string' ? data.phoneNumber : undefined;
  const rawHistory = toSafeArray<unknown>(data.matchHistory)
    .map((item, idx) => normalizeUserMatchRecord(item, idx))
    .filter((item): item is UserMatchRecord => item !== null);
  const historyWins = rawHistory.filter((m) => m.result === 'win').length;
  const historyLosses = rawHistory.filter((m) => m.result === 'loss').length;
  const rawWins = Number(data.wins ?? 0);
  const rawLosses = Number(data.losses ?? 0);
  const rawMatchesPlayed = Number(data.matchesPlayed ?? rawWins + rawLosses);
  const wins = rawMatchesPlayed === 0 && rawHistory.length > 0 ? historyWins : rawWins;
  const losses = rawMatchesPlayed === 0 && rawHistory.length > 0 ? historyLosses : rawLosses;
  const matchesPlayed =
    rawMatchesPlayed === 0 && rawHistory.length > 0 ? rawHistory.length : rawMatchesPlayed;
  const rawStats = data.matchStats as UserMatchStats | undefined;
  const matchStats =
    rawStats && typeof rawStats.totalGames === 'number' && rawStats.totalGames >= matchesPlayed
      ? {
          totalGames: Number(rawStats.totalGames ?? matchesPlayed),
          wins: Number(rawStats.wins ?? wins),
          losses: Number(rawStats.losses ?? losses),
          winPercentage: Number(
            rawStats.winPercentage ??
              (matchesPlayed > 0 ? Math.round((wins / matchesPlayed) * 1000) / 10 : 0)
          ),
        }
      : computeMatchStats(matchesPlayed, wins, losses);

  const rawAuthProvider =
    data.authProvider === 'telegram' || data.authProvider === 'local' || data.authProvider === 'google'
      ? data.authProvider
      : /^\d{5,20}$/.test(id)
        ? 'telegram'
        : 'google';
  const telegramId =
    typeof data.telegramId === 'string' && data.telegramId.trim().length > 0
      ? data.telegramId.trim()
      : rawAuthProvider === 'telegram'
        ? id
        : undefined;
  const telegramUsername =
    typeof data.telegramUsername === 'string' && data.telegramUsername.trim().length > 0
      ? data.telegramUsername.trim()
      : undefined;
  const revRaw = Number(data.rev ?? 0);

  const favorites = normalizeFavoriteEntries(data.favorites);

  return {
    id,
    email,
    authProvider: rawAuthProvider,
    ...(telegramId ? { telegramId } : {}),
    ...(telegramUsername ? { telegramUsername } : {}),
    displayName: String(data.displayName ?? 'Player'),
    handle: String(data.handle ?? '@player'),
    phoneNumber,
    isAdmin: Boolean(data.isAdmin) || isDesignatedAdminAccount({ email, phoneNumber }),
    balanceETB: Number(data.balanceETB ?? 0),
    lockedStakeETB: Number(data.lockedStakeETB ?? 0),
    lockedWithdrawalETB: Number(data.lockedWithdrawalETB ?? 0),
    lastDepositAt: typeof data.lastDepositAtMs === 'number' ? data.lastDepositAtMs : null,
    online: data.online === true,
    currentTier: Number(data.currentTier ?? 100),
    status: data.status === 'suspended' ? 'suspended' : 'active',
    wins,
    losses,
    matchesPlayed,
    matchStats,
    matchHistory: rawHistory,
    favorites,
    payoutSettings: (data.payoutSettings as PayoutAccountSettings | undefined) ?? undefined,
    ...(Number.isFinite(revRaw) && revRaw > 0 ? { rev: revRaw } : {}),
  };
}

export function mapDocToDeposit(id: string, data: Record<string, unknown>): DepositRecord {
  const providerRaw = data.screenshotProvider;
  const screenshotProvider =
    providerRaw === 'cloudinary' || providerRaw === 'inline' ? providerRaw : undefined;

  return {
    id,
    userId: String(data.userId ?? ''),
    userName: String(data.userName ?? 'Player'),
    userPhone: typeof data.userPhone === 'string' ? data.userPhone : undefined,
    requestedAmountETB: Number(data.requestedAmountETB ?? 0),
    extractedAmountETB:
      typeof data.extractedAmountETB === 'number' ? data.extractedAmountETB : null,
    transactionCode: String(data.transactionCode ?? ''),
    paymentMethod: String(data.paymentMethod ?? 'Telebirr'),
    paymentDetails: String(data.paymentDetails ?? ''),
    confidence:
      data.confidence === 'High' || data.confidence === 'Medium' || data.confidence === 'Low'
        ? data.confidence
        : 'High',
    duplicateDetected: Boolean(data.duplicateDetected),
    mismatchFlag: Boolean(data.mismatchFlag),
    screenshotDataUrl: String(data.screenshotDataUrl ?? ''),
    screenshotProvider,
    status:
      data.status === 'Verified' || data.status === 'Rejected' ? data.status : 'Pending Review',
    createdAt: Number(data.createdAtMs ?? Date.now()),
    reviewedAt: typeof data.reviewedAtMs === 'number' ? data.reviewedAtMs : null,
    adminNote: typeof data.adminNote === 'string' ? data.adminNote : undefined,
  };
}

export function mapDocToWithdrawal(id: string, data: Record<string, unknown>): WithdrawalRequest {
  const statusRaw = data.status;
  const status =
    statusRaw === 'Approved' ||
    statusRaw === 'Rejected' ||
    statusRaw === 'Expired / Refunded'
      ? statusRaw
      : 'Pending';

  return {
    id,
    userId: String(data.userId ?? ''),
    userName: String(data.userName ?? 'Player'),
    amountETB: Number(data.amountETB ?? 0),
    payoutMethod: String(data.payoutMethod ?? 'Telebirr'),
    payoutAccount: String(data.payoutAccount ?? ''),
    accountHolder: String(data.accountHolder ?? ''),
    status,
    createdAt: Number(data.createdAtMs ?? Date.now()),
    refundDeadline: Number(
      data.refundDeadlineMs ?? Number(data.createdAtMs ?? Date.now()) + 24 * 60 * 60 * 1000
    ),
    processedAt: typeof data.processedAtMs === 'number' ? data.processedAtMs : null,
    adminNote: typeof data.adminNote === 'string' ? data.adminNote : undefined,
  };
}

export function mapDocToLedger(id: string, data: Record<string, unknown>): LedgerEntry {
  const typeRaw = data.type;
  const type =
    typeRaw === 'deposit' ||
    typeRaw === 'withdrawal' ||
    typeRaw === 'stake_lock' ||
    typeRaw === 'match_win' ||
    typeRaw === 'refund'
      ? typeRaw
      : 'deposit';

  return {
    id,
    userId: String(data.userId ?? ''),
    type,
    amountETB: Number(data.amountETB ?? 0),
    description: String(data.description ?? ''),
    status: String(data.status ?? ''),
    createdAt: Number(data.createdAtMs ?? Date.now()),
  };
}

export function mapDocToSmsLog(id: string, data: Record<string, unknown>): SmsLogRecord {
  const parsed = extractSmsRecordFields(id, data);
  return {
    id,
    channel: parsed.channel,
    referenceId: parsed.referenceId,
    amount: parsed.amount,
    rawText: parsed.rawText,
    matched: parsed.matched,
    matchedDepositId: parsed.matchedDepositId,
    receivedAt: parsed.receivedAtMs,
  };
}

export function extractFirebaseAuthCode(err: unknown): string {
  if (
    err &&
    typeof err === 'object' &&
    'code' in err &&
    typeof (err as { code?: unknown }).code === 'string'
  ) {
    return (err as { code: string }).code;
  }
  if (err instanceof Error) {
    const match = err.message.match(/auth\/[a-z0-9-]+/i);
    if (match) return match[0].toLowerCase();
  }
  return '';
}

export function formatFirebaseAuthError(err: unknown): string {
  const code = extractFirebaseAuthCode(err);
  const host = typeof window !== 'undefined' ? window.location.hostname : 'this domain';
  const project = activeFirebaseConfigInfo.projectId || 'unknown-project';

  switch (code) {
    case 'auth/unauthorized-domain':
      return `Domain "${host}" is not authorized for Google Sign-In in Firebase project "${project}". Add "${host}" under Firebase Console -> Authentication -> Settings -> Authorized domains.`;
    case 'auth/operation-not-allowed':
      return `Google Sign-In is disabled in Firebase Console for project "${project}". Enable Google under Authentication -> Sign-in method.`;
    case 'auth/popup-blocked':
      return 'Your browser blocked the sign-in window. Use the Google button below or allow popups for this site.';
    case 'auth/popup-closed-by-user':
      return 'Google Sign-In was closed before completing sign-in. Please try again.';
    case 'auth/cancelled-popup-request':
      return 'A previous sign-in request was cancelled. Click "Continue with Google" again.';
    case 'auth/invalid-api-key':
    case 'auth/api-key-not-valid.-please-pass-a-valid-api-key.':
      return `Invalid Firebase API key for project "${project}". Verify your VITE_FIREBASE_API_KEY configuration.`;
    case 'auth/configuration-not-found':
      return `Firebase Authentication is not configured for project "${project}". Enable Authentication & Google Sign-In in Firebase Console.`;
    case 'auth/network-request-failed':
      return 'Network error contacting Google / Firebase Authentication. Check your connection or disable strict tracker blockers.';
    case 'auth/account-exists-with-different-credential':
      return 'An account already exists with this email using a different sign-in provider.';
    case 'auth/user-disabled':
      return 'This Google account has been disabled in Firebase Authentication.';
    case 'auth/operation-not-supported-in-this-environment':
    case 'auth/web-storage-unsupported':
      return 'Browser storage isolation restricted popup sign-in. Use the Google Sign-In button below to sign in directly.';
    default: {
      const rawMsg = err instanceof Error ? err.message : String(err ?? 'Google sign-in failed.');
      return code && !rawMsg.includes(code) ? `${rawMsg} (${code})` : rawMsg;
    }
  }
}
