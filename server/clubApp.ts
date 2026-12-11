import 'dotenv/config';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import type http from 'node:http';
import crypto from 'node:crypto';
import { WebSocketServer, WebSocket } from 'ws';
import { analyzePaymentScreenshot } from './geminiOcr.ts';
import { isSafeReceiptReference, uploadReceiptToCloudinary } from './cloudinary.ts';
import {
  checkTxRefUsedInRtdb,
  fetchAdminCollectionsFromRtdb,
  fetchAuthoritativeFirebaseProfileWithIdToken,
  fetchRtdbMatchRawServer,
  fetchRtdbUserAndLedger,
  fetchSystemConfigFromFirebase,
  findAndClaimSmsInRtdbForServerDeposit,
  getFirebaseWebApiKey,
  ingestAndMatchSmsInRtdb,
  isRtdbBridgeReady,
  isRtdbConfiguredInEnv,
  lockMatchStakeAtomicallyInRtdb,
  NOT_FOUND_SMS_REASON,
  patchUserFieldsInRtdb,
  persistDepositAndAuditInRtdb,
  persistWithdrawalAndLedgerInRtdb,
  reconcileDepositWithUnmatchedSmsInRtdb,
  reconcileDepositWithUserTokenInRtdb,
  registerAdminFirebaseIdToken,
  searchPlayersInRtdbServer,
  settleMatchAtomicallyInRtdb,
  syncServerUserStateToRtdb,
  syncSystemConfigToRtdb,
  toggleFavoritePlayerInRtdbServer,
  upsertAndLoadTelegramUserInRtdb,
  verifyFirebaseIdTokenWithLookup,
} from './rtdbBridge.ts';
import { verifyTelegramWebAppAuth, type TelegramWebAppRawUser } from './telegramAuth.ts';
import { store, WITHDRAWAL_REFUND_WINDOW_MS } from './store.ts';
import {
  ALL_SEAT_COLORS,
  applyTokenMove,
  chooseBotToken,
  getActiveSeatOrder,
  getLegalTokenIndices,
  getNextActiveSeatColor,
  getSeatOrderForPlayerCount,
  sanitizePlayerCount,
} from '../src/shared/ludoEngine.ts';
import {
  calculateMatchEconomics,
  sanitizeCommissionRate,
} from '../src/shared/feeCalculator.ts';
import {
  compactTransactionRef,
  doesSmsRecordMatchRef,
  normalizeTransactionRef,
  parseBankSmsPayload,
} from '../src/shared/smsParser.ts';
import { reconcileUserProfileProgress } from '../src/shared/matchHistory.ts';
import type {
  ChallengeInvite,
  DepositRecord,
  FavoritePlayerEntry,
  LedgerEntry,
  LudoTableRoom,
  MatchPlayersMap,
  MatchState,
  MatchTokensMap,
  PlayerCountOption,
  PlayerSeatColor,
  SmsLogRecord,
  TableInvite,
  TableRoomSeat,
  UserProfile,
  WithdrawalRequest,
} from '../src/shared/types.ts';

const TURN_DURATION_MS = 20_000;
const DISCONNECT_GRACE_MS = 30_000;

interface ClientSocketMeta {
  ws: WebSocket;
  userId?: string;
  publicTier?: number;
  isAdmin?: boolean;
  isAlive?: boolean;
}

export interface ClubServerInstance {
  app: Express;
  attachWebSocketServer: (server: http.Server) => WebSocketServer;
  startBackgroundTimers: () => () => void;
}

function safeSecretEqual(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function resolvePublicAppUrl(req?: Request): string {
  const envUrl = (process.env.APP_URL ?? '').trim().replace(/^["']|["']$/g, '');
  if (envUrl && /^https?:\/\//i.test(envUrl) && !envUrl.includes('MY_APP_URL')) {
    return envUrl.replace(/\/+$/, '');
  }
  if (req) {
    const rawHost = (req.headers['x-forwarded-host'] || req.headers.host || '')
      .toString()
      .split(',')[0]
      .trim();
    const rawProto = (req.headers['x-forwarded-proto'] || 'https')
      .toString()
      .split(',')[0]
      .trim();
    if (rawHost) {
      return `${rawProto === 'http' ? 'http' : 'https'}://${rawHost}`;
    }
  }
  return 'https://addis-ludo-club.vercel.app';
}

export function createClubServer(): ClubServerInstance {
  const clients = new Set<ClientSocketMeta>();
  const userSockets = new Map<string, Set<WebSocket>>();
  const matchAutoPassTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const pendingFirebaseSmsLogs = new Map<string, SmsLogRecord>();

  const enqueuePendingFirebaseSms = (smsLog: SmsLogRecord) => {
    pendingFirebaseSmsLogs.set(smsLog.id, smsLog);
    if (pendingFirebaseSmsLogs.size > 100) {
      const oldestKey = pendingFirebaseSmsLogs.keys().next().value;
      if (oldestKey) pendingFirebaseSmsLogs.delete(oldestKey);
    }
  };

  const clearMatchAutoPassTimer = (matchId: string) => {
    const existing = matchAutoPassTimers.get(matchId);
    if (existing) {
      clearTimeout(existing);
      matchAutoPassTimers.delete(matchId);
    }
  };

  const getSeatColorForUser = (match: MatchState, userId: string): PlayerSeatColor | null => {
    for (const color of ALL_SEAT_COLORS) {
      const seat = match.players[color];
      if (seat && seat.userId === userId) return color;
    }
    return null;
  };

  const sendWs = (ws: WebSocket, type: string, payload: unknown) => {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type, payload }));
    }
  };

  const hasActiveUserSocket = (userId: string): boolean => {
    const set = userSockets.get(userId);
    if (!set || set.size === 0) return false;
    for (const ws of set) {
      if (ws.readyState === WebSocket.OPEN) return true;
    }
    return false;
  };

  const sendToUser = (userId: string, type: string, payload: unknown) => {
    const set = userSockets.get(userId);
    if (!set) return;
    for (const ws of set) {
      sendWs(ws, type, payload);
    }
  };

  const notifyOrQueueWalletUpdate = (
    user: UserProfile,
    notice: string,
    extra?: { deposits?: DepositRecord[]; withdrawals?: WithdrawalRequest[]; ledger?: LedgerEntry[] }
  ) => {
    if (hasActiveUserSocket(user.id)) {
      sendToUser(user.id, 'wallet:updated', {
        user,
        ...(extra?.deposits ? { deposits: extra.deposits } : {}),
        ...(extra?.withdrawals ? { withdrawals: extra.withdrawals } : {}),
        ...(extra?.ledger ? { ledger: extra.ledger } : {}),
        notice,
      });
    } else {
      store.queueUserNotice(user.id, notice);
    }
  };

  const getTierOnlineCounts = (): Record<number, number> => {
    const counts: Record<number, number> = {};
    for (const tier of store.config.stakeTiers) {
      counts[tier] = Array.from(store.users.values()).filter(
        (u) =>
          store.isUserActivelyOnline(u, hasActiveUserSocket) &&
          u.currentTier === tier
      ).length;
    }
    return counts;
  };

  const broadcastLobbyState = () => {
    const tierCounts = getTierOnlineCounts();
    for (const client of clients) {
      if (client.userId) {
        const user = store.users.get(client.userId);
        if (!user) continue;
        const onlineInTier = store.getOnlinePlayersForTier(
          user.currentTier,
          user.id,
          hasActiveUserSocket
        );
        sendWs(client.ws, 'lobby:state', {
          user,
          config: store.config,
          onlineInTier,
          tierCounts,
        });
      } else {
        const tier = client.publicTier ?? store.config.stakeTiers[0] ?? 100;
        const onlineInTier = store.getOnlinePlayersForTier(tier, undefined, hasActiveUserSocket);
        sendWs(client.ws, 'lobby:public', {
          config: store.config,
          onlineInTier,
          tierCounts,
        });
      }
    }
  };

  const broadcastAdminDashboard = () => {
    const dashboard = store.getAdminDashboard(hasActiveUserSocket);
    for (const client of clients) {
      if (client.isAdmin) {
        sendWs(client.ws, 'admin:dashboard', dashboard);
      }
    }
  };

  const shouldRequireRtdbForTelegram = (): boolean => isRtdbBridgeReady();
  const isRtdbTrackedUser = (u: UserProfile | null | undefined): u is UserProfile =>
    Boolean(u && !u.isBot && u.id !== 'usr_admin' && u.authProvider !== 'google');

  const reconcileExpiredWithdrawals = async (now = Date.now()): Promise<boolean> => {
    const events = store.processExpiredWithdrawals(now);
    if (events.length === 0) return false;

    const rtdbSyncTasks: Promise<unknown>[] = [];
    for (const event of events) {
      if (event.user) {
        if (isRtdbTrackedUser(event.user) && isRtdbBridgeReady()) {
          const refundLedger =
            store.ledger.find(
              (l) => l.userId === event.user!.id && l.type === 'refund' && l.createdAt === now
            ) ?? null;
          rtdbSyncTasks.push(
            persistWithdrawalAndLedgerInRtdb({
              withdrawal: event.withdrawal,
              user: event.user,
              ledgerEntry: refundLedger,
            }).catch(() => false)
          );
        }
        notifyOrQueueWalletUpdate(event.user, event.notice, {
          withdrawals: store.getUserWithdrawals(event.user.id),
          ledger: store.getUserLedger(event.user.id),
        });
      }
    }

    if (rtdbSyncTasks.length > 0) {
      await Promise.all(rtdbSyncTasks);
    }

    broadcastLobbyState();
    broadcastAdminDashboard();
    return true;
  };

  const broadcastTablesState = () => {
    const now = Date.now();
    // Prune expired waiting tables (> 20 minutes)
    for (const [tId, table] of store.tables.entries()) {
      if (table.status === 'waiting' && now - table.updatedAt > 20 * 60_000) {
        table.status = 'cancelled';
        for (const inv of store.tableInvites.values()) {
          if (inv.tableId === tId && inv.status === 'pending') {
            inv.status = 'expired';
          }
        }
      }
    }

    const allPublicWaiting = store.getPublicWaitingTables();
    for (const client of clients) {
      if (client.userId) {
        const user = store.users.get(client.userId);
        if (!user) continue;
        const activeTable = store.getActiveTableForUser(user.id);
        const publicTables = allPublicWaiting.filter((t) => t.stakeETB === user.currentTier);
        const invites = store.getPendingTableInvitesForUser(user.id);
        sendWs(client.ws, 'table:state', {
          activeTable,
          publicTables,
          allPublicTables: allPublicWaiting,
          invites,
        });
      } else {
        const tier = client.publicTier ?? store.config.stakeTiers[0] ?? 100;
        const publicTables = allPublicWaiting.filter((t) => t.stakeETB === tier);
        sendWs(client.ws, 'table:state', {
          activeTable: null,
          publicTables,
          allPublicTables: allPublicWaiting,
          invites: [],
        });
      }
    }
  };

  const broadcastMatchState = (match: MatchState) => {
    const sent = new Set<string>();
    for (const color of getActiveSeatOrder(match)) {
      const seat = match.players[color];
      if (!seat || seat.isBot || !seat.userId || sent.has(seat.userId)) continue;
      sent.add(seat.userId);
      sendToUser(seat.userId, 'match:state', match);
    }
  };

  const userRtdbChains = new Map<string, Promise<unknown>>();

  const awaitPendingUserRtdbOps = async (uid: string): Promise<void> => {
    const pending = userRtdbChains.get(uid);
    if (pending) {
      await pending.catch(() => undefined);
    }
  };

  const serializeMatchRtdbOp = <T>(
    key: string,
    fn: () => Promise<T>,
    uid?: string
  ): Promise<T> => {
    const chainKey = uid || key;
    const prev = userRtdbChains.get(chainKey) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(fn);
    const wrapped = next.finally(() => {
      if (userRtdbChains.get(chainKey) === wrapped) {
        userRtdbChains.delete(chainKey);
      }
    });
    userRtdbChains.set(chainKey, wrapped);
    return next;
  };

  const txRefChains = new Map<string, Promise<unknown>>();
  const serializeTxRefOp = <T>(refKey: string, fn: () => Promise<T>): Promise<T> => {
    const cleanKey = (refKey || '').trim().toUpperCase() || '__tx_global__';
    const prev = txRefChains.get(cleanKey) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(fn);
    const wrapped = next.finally(() => {
      if (txRefChains.get(cleanKey) === wrapped) {
        txRefChains.delete(cleanKey);
      }
    });
    txRefChains.set(cleanKey, wrapped);
    return next;
  };

  const reconcileUserInStore = (
    rtdbUser: UserProfile | null,
    ledgerEntry: LedgerEntry | null
  ): UserProfile | null => {
    if (ledgerEntry && !store.ledger.some((l) => l.id === ledgerEntry.id)) {
      store.ledger.unshift(ledgerEntry);
    }
    if (!rtdbUser) return null;
    const existing = store.users.get(rtdbUser.id);
    const isTelegram =
      existing?.authProvider === 'telegram' || rtdbUser.authProvider === 'telegram';
    const tgUsername = existing?.telegramUsername ?? rtdbUser.telegramUsername;
    const tgId = existing?.telegramId ?? rtdbUser.telegramId ?? (isTelegram ? rtdbUser.id : undefined);
    const reconciled = reconcileUserProfileProgress(existing, {
      ...rtdbUser,
      ...(isTelegram
        ? {
            authProvider: 'telegram' as const,
            ...(tgId ? { telegramId: tgId } : {}),
            ...(tgUsername ? { telegramUsername: tgUsername } : {}),
            isAdmin: store.isAdminTelegramUsername(tgUsername),
          }
        : {}),
    });
    store.users.set(rtdbUser.id, reconciled);
    if (
      existing &&
      (existing.matchesPlayed ?? 0) > (rtdbUser.matchesPlayed ?? 0) &&
      isRtdbTrackedUser(reconciled) &&
      isRtdbBridgeReady()
    ) {
      void syncServerUserStateToRtdb(reconciled).catch(() => false);
    }
    store.scheduleSnapshotSave();
    return reconciled;
  };

  let lastAdminRtdbHydrateAt = 0;
  const hydrateAdminCollectionsFromRtdb = async (force = false): Promise<void> => {
    if (!isRtdbBridgeReady()) return;
    const now = Date.now();
    if (!force && now - lastAdminRtdbHydrateAt < 4000) return;
    lastAdminRtdbHydrateAt = now;

    const remote = await fetchAdminCollectionsFromRtdb().catch(() => null);
    if (!remote) return;

    for (const remoteUser of remote.users) {
      if (!remoteUser?.id || remoteUser.isBot || remoteUser.id === 'usr_admin') continue;
      const existing = store.users.get(remoteUser.id);
      const isTg = remoteUser.authProvider === 'telegram' || existing?.authProvider === 'telegram';
      const tgUsername = existing?.telegramUsername ?? remoteUser.telegramUsername;
      const merged = reconcileUserProfileProgress(existing, {
        ...remoteUser,
        ...(isTg
          ? {
              authProvider: 'telegram' as const,
              ...(tgUsername ? { telegramUsername: tgUsername } : {}),
              isAdmin: store.isAdminTelegramUsername(tgUsername),
            }
          : {}),
      });
      const isFreshOnline = Boolean(remoteUser.online || hasActiveUserSocket(remoteUser.id));
      merged.online = isFreshOnline;
      store.users.set(merged.id, merged);
      store.markUserOnline(merged.id, isFreshOnline);
    }

    for (const dep of remote.deposits) {
      const idx = store.deposits.findIndex((d) => d.id === dep.id);
      if (idx === -1) {
        store.deposits.push(dep);
      } else if (store.deposits[idx].status === 'Pending Review' && dep.status !== 'Pending Review') {
        store.deposits[idx] = dep;
      }
      if (dep.status === 'Verified' && dep.transactionCode) {
        store.usedTransactionCodes.add(dep.transactionCode);
        store.usedTransactionCodes.add(compactTransactionRef(dep.transactionCode));
      }
    }

    for (const wd of remote.withdrawals) {
      const idx = store.withdrawals.findIndex((w) => w.id === wd.id);
      if (idx === -1) {
        store.withdrawals.push(wd);
      } else if (store.withdrawals[idx].status === 'Pending' && wd.status !== 'Pending') {
        store.withdrawals[idx] = wd;
      }
    }

    for (const sms of remote.smsLogs) {
      if (!store.smsLogs.some((s) => s.id === sms.id)) {
        store.smsLogs.push(sms);
      }
    }

    store.deposits.sort((a, b) => b.createdAt - a.createdAt);
    store.withdrawals.sort((a, b) => b.createdAt - a.createdAt);
    store.smsLogs.sort((a, b) => b.receivedAt - a.receivedAt);
    store.smsLogs = store.smsLogs.slice(0, 100);
  };

  const persistServerMatchLockToRtdb = (
    user: UserProfile,
    matchId: string,
    stakeETB: number,
    opponentName: string
  ) => {
    if (!isRtdbTrackedUser(user) || !isRtdbBridgeReady()) return;
    void serializeMatchRtdbOp(
      `${matchId}:${user.id}`,
      async () => {
        const outcome = await lockMatchStakeAtomicallyInRtdb({
          uid: user.id,
          matchId,
          stakeETB,
          opponentName,
        }).catch(() => null);
        if (outcome?.ok && outcome.user) {
          const updated = reconcileUserInStore(outcome.user, outcome.ledgerEntry) ?? outcome.user;
          sendToUser(user.id, 'wallet:updated', {
            user: updated,
            ledger: store.getUserLedger(user.id),
          });
        }
      },
      user.id
    );
  };

  const persistServerMatchSettlementToRtdb = (
    match: MatchState,
    winnerColor: PlayerSeatColor
  ) => {
    const activeSeatOrder = getActiveSeatOrder(match);
    const hasBot = activeSeatOrder.some((c) => Boolean(match.players[c]?.isBot));
    if (match.stakeETB <= 0 || hasBot) {
      return;
    }
    const winnerSeat = match.players[winnerColor];
    if (!winnerSeat) return;

    const playerCount: PlayerCountOption =
      activeSeatOrder.length === 4 ? 4 : activeSeatOrder.length === 3 ? 3 : 2;
    const loserSeats = activeSeatOrder
      .filter((c) => c !== winnerColor)
      .map((c) => match.players[c])
      .filter((s): s is NonNullable<typeof s> => Boolean(s));
    const winnerOppNames = loserSeats.map((s) => s.displayName).join(', ') || 'Opponents';
    const primaryOppSeat = loserSeats[0];

    const participants: Array<{
      seat: NonNullable<typeof winnerSeat>;
      oppUserId?: string;
      oppName: string;
      won: boolean;
    }> = [
      {
        seat: winnerSeat,
        oppUserId:
          loserSeats.length === 1 && primaryOppSeat?.userId && !primaryOppSeat.isBot
            ? primaryOppSeat.userId
            : undefined,
        oppName: winnerOppNames,
        won: true,
      },
      ...loserSeats.map((loserSeat) => ({
        seat: loserSeat,
        oppUserId: winnerSeat.userId && !winnerSeat.isBot ? winnerSeat.userId : undefined,
        oppName:
          playerCount > 2 ? `${winnerSeat.displayName} (${playerCount}P)` : winnerSeat.displayName,
        won: false,
      })),
    ];

    for (const p of participants) {
      const u = store.users.get(p.seat.userId);
      if (!u || u.isBot) continue;
      if (isRtdbTrackedUser(u) && isRtdbBridgeReady()) {
        void serializeMatchRtdbOp(
          `${match.id}:${u.id}`,
          async () => {
            const outcome = await settleMatchAtomicallyInRtdb({
              uid: u.id,
              matchId: match.id,
              stakeETB: match.stakeETB,
              playerCount,
              poolETB: match.poolETB,
              won: p.won,
              payoutETB: p.won ? match.winnerPayoutETB : 0,
              commissionETB: match.commissionETB,
              commissionRate: match.commissionRate ?? store.config.commissionRate,
              ...(p.oppUserId ? { opponentUserId: p.oppUserId } : {}),
              opponentName: p.oppName,
              winnerName: winnerSeat.displayName,
              winnerColor,
              finishReason: match.finishReason,
            }).catch(() => null);
            if (outcome?.ok && outcome.user) {
              const updated = reconcileUserInStore(outcome.user, outcome.ledgerEntry) ?? outcome.user;
              sendToUser(u.id, 'wallet:updated', {
                user: updated,
                ledger: store.getUserLedger(u.id),
              });
              broadcastLobbyState();
              broadcastAdminDashboard();
            } else {
              const current = store.users.get(u.id) ?? u;
              sendToUser(u.id, 'wallet:updated', {
                user: current,
                ledger: store.getUserLedger(u.id),
              });
            }
          },
          u.id
        );
      } else {
        sendToUser(u.id, 'wallet:updated', {
          user: u,
          ledger: store.getUserLedger(u.id),
        });
      }
    }
  };

  const maybeScheduleBotAction = (match: MatchState) => {
    if (match.phase !== 'ROLL') return;
    const activeSeat = match.players[match.currentTurn];
    if (!activeSeat || !activeSeat.isBot || activeSeat.eliminated) return;

    setTimeout(() => {
      if (match.phase === 'ROLL' && match.currentTurn === activeSeat.color) {
        performServerRoll(match, activeSeat.color);
      }
    }, 380);
  };

  const advanceTurn = (match: MatchState, nextColor: PlayerSeatColor) => {
    clearMatchAutoPassTimer(match.id);
    const now = Date.now();
    match.currentTurn = nextColor;
    match.diceValue = null;
    match.consecutiveSixes = 0;
    match.phase = 'ROLL';
    match.legalTokenIndices = [];
    match.turnDeadline = now + TURN_DURATION_MS;
    match.updatedAt = now;
    broadcastMatchState(match);
    maybeScheduleBotAction(match);
  };

  const scheduleNoMoveAutoPass = (match: MatchState, color: PlayerSeatColor) => {
    clearMatchAutoPassTimer(match.id);
    const activeSeatOrder = getActiveSeatOrder(match);
    const nextColor = getNextActiveSeatColor(activeSeatOrder, color, match.players);
    const timer = setTimeout(() => {
      matchAutoPassTimers.delete(match.id);
      if (
        match.phase === 'MOVE' &&
        match.currentTurn === color &&
        match.legalTokenIndices.length === 0
      ) {
        advanceTurn(match, nextColor);
      }
    }, 750);
    matchAutoPassTimers.set(match.id, timer);
  };

  const performServerMove = (
    match: MatchState,
    color: PlayerSeatColor,
    tokenIndex: number
  ): boolean => {
    if (match.phase !== 'MOVE' || match.currentTurn !== color || match.diceValue === null) {
      return false;
    }
    if (!Number.isInteger(tokenIndex) || !match.legalTokenIndices.includes(tokenIndex)) {
      return false;
    }
    const seat = match.players[color];
    if (!seat || seat.eliminated) return false;
    clearMatchAutoPassTimer(match.id);

    const activeSeatOrder = getActiveSeatOrder(match);
    const nonEliminatedColors = activeSeatOrder.filter((c) => !match.players[c]?.eliminated);
    const dice = match.diceValue;
    const outcome = applyTokenMove(match.tokens, color, tokenIndex, dice, nonEliminatedColors);
    match.tokens = outcome.tokens;

    let summary = '';
    if (outcome.fromProgress === -1) {
      summary = `Deployed Token #${tokenIndex + 1} onto start square`;
    } else if (outcome.reachedHome) {
      summary = `Token #${tokenIndex + 1} reached Home!`;
    } else {
      summary = `Moved Token #${tokenIndex + 1} (+${dice})`;
    }
    if (outcome.capturedTokens > 0) {
      summary += ` · Captured opponent token!`;
    }

    match.moveLog.unshift({
      id: `log_${crypto.randomBytes(3).toString('hex')}`,
      color,
      playerName: seat.displayName,
      text: summary,
      timestamp: Date.now(),
    });
    match.moveLog = match.moveLog.slice(0, 30);

    if (outcome.won) {
      const now = Date.now();
      match.phase = 'FINISHED';
      match.winner = color;
      match.finishReason = 'home';
      match.legalTokenIndices = [];
      match.updatedAt = now;
      store.recordMatchSettlement(match, color);
      persistServerMatchSettlementToRtdb(match, color);
      broadcastMatchState(match);
      broadcastLobbyState();
      broadcastAdminDashboard();
      return true;
    }

    const now = Date.now();
    const nextColor = outcome.bonusRoll
      ? color
      : getNextActiveSeatColor(activeSeatOrder, color, match.players);

    match.currentTurn = nextColor;
    match.diceValue = null;
    if (!outcome.bonusRoll) {
      match.consecutiveSixes = 0;
    }
    match.phase = 'ROLL';
    match.legalTokenIndices = [];
    match.turnDeadline = now + TURN_DURATION_MS;
    match.updatedAt = now;

    broadcastMatchState(match);
    maybeScheduleBotAction(match);
    return true;
  };

  const performServerRoll = (match: MatchState, color: PlayerSeatColor): boolean => {
    if (match.phase !== 'ROLL' || match.currentTurn !== color) return false;
    const seat = match.players[color];
    const colorTokens = match.tokens[color];
    if (!seat || seat.eliminated || !colorTokens) return false;
    clearMatchAutoPassTimer(match.id);

    const roll = crypto.randomInt(1, 7);
    match.diceValue = roll;
    match.updatedAt = Date.now();

    if (roll === 6 && match.consecutiveSixes >= 2) {
      const text = 'Rolled three 6s in a row — passing turn';
      const now = Date.now();
      match.phase = 'MOVE';
      match.legalTokenIndices = [];
      match.turnDeadline = now + 750;
      match.moveLog.unshift({
        id: `log_${crypto.randomBytes(3).toString('hex')}`,
        color,
        playerName: seat.displayName,
        text,
        timestamp: now,
      });
      match.moveLog = match.moveLog.slice(0, 30);
      broadcastMatchState(match);
      scheduleNoMoveAutoPass(match, color);
      return true;
    }

    const legal = getLegalTokenIndices(colorTokens, roll);
    match.legalTokenIndices = legal;

    if (legal.length === 0) {
      const text = `Rolled ${roll} · No valid moves — passing turn`;
      const now = Date.now();
      match.moveLog.unshift({
        id: `log_${crypto.randomBytes(3).toString('hex')}`,
        color,
        playerName: seat.displayName,
        text,
        timestamp: now,
      });
      match.moveLog = match.moveLog.slice(0, 30);
      match.phase = 'MOVE';
      match.turnDeadline = now + 750;
      broadcastMatchState(match);
      scheduleNoMoveAutoPass(match, color);
      return true;
    }

    const now = Date.now();
    const rollText = `Rolled ${roll}`;
    match.phase = 'MOVE';
    match.consecutiveSixes = roll === 6 ? match.consecutiveSixes + 1 : 0;
    match.turnDeadline = now + TURN_DURATION_MS;
    match.moveLog.unshift({
      id: `log_${crypto.randomBytes(3).toString('hex')}`,
      color,
      playerName: seat.displayName,
      text: rollText,
      timestamp: now,
    });
    match.moveLog = match.moveLog.slice(0, 30);

    broadcastMatchState(match);

    if (legal.length === 1) {
      const onlyToken = legal[0];
      const timer = setTimeout(() => {
        matchAutoPassTimers.delete(match.id);
        if (
          match.phase === 'MOVE' &&
          match.currentTurn === color &&
          match.legalTokenIndices.includes(onlyToken)
        ) {
          performServerMove(match, color, onlyToken);
        }
      }, seat.isBot ? 320 : 280);
      matchAutoPassTimers.set(match.id, timer);
    } else if (seat.isBot) {
      const activeSeatOrder = getActiveSeatOrder(match);
      const nonEliminatedColors = activeSeatOrder.filter((c) => !match.players[c]?.eliminated);
      const timer = setTimeout(() => {
        matchAutoPassTimers.delete(match.id);
        if (match.phase === 'MOVE' && match.currentTurn === color) {
          const botToken = chooseBotToken(match.tokens, color, roll, nonEliminatedColors);
          if (botToken >= 0) {
            performServerMove(match, color, botToken);
          }
        }
      }, 380);
      matchAutoPassTimers.set(match.id, timer);
    }
    return true;
  };

  const finishMatchByForfeit = (
    match: MatchState,
    winnerColor: PlayerSeatColor,
    reason: 'forfeit' | 'disconnect_timeout'
  ) => {
    if (match.phase === 'FINISHED') return;
    clearMatchAutoPassTimer(match.id);
    const now = Date.now();
    const winnerSeat = match.players[winnerColor];
    const winnerName = winnerSeat?.displayName ?? 'Winner';
    const forfeitText =
      reason === 'disconnect_timeout'
        ? 'Won by opponent disconnect timeout'
        : 'Won by opponent forfeit';
    match.phase = 'FINISHED';
    match.winner = winnerColor;
    match.finishReason = reason;
    match.legalTokenIndices = [];
    match.moveLog.unshift({
      id: `log_${crypto.randomBytes(3).toString('hex')}`,
      color: winnerColor,
      playerName: winnerName,
      text: forfeitText,
      timestamp: now,
    });
    match.updatedAt = now;
    store.recordMatchSettlement(match, winnerColor);
    persistServerMatchSettlementToRtdb(match, winnerColor);
    broadcastMatchState(match);
    broadcastLobbyState();
    broadcastAdminDashboard();
  };

  const handleSeatEliminationOrForfeit = (
    match: MatchState,
    forfeitingColor: PlayerSeatColor,
    reason: 'forfeit' | 'disconnect_timeout'
  ) => {
    if (match.phase === 'FINISHED') return;
    const seat = match.players[forfeitingColor];
    if (!seat || seat.eliminated) return;

    const activeSeatOrder = getActiveSeatOrder(match);
    seat.eliminated = true;
    seat.connected = false;

    const survivors = activeSeatOrder.filter(
      (c) => c !== forfeitingColor && !match.players[c]?.eliminated
    );

    if (survivors.length <= 1) {
      const winnerColor = survivors[0] ?? (forfeitingColor === 'red' ? 'yellow' : 'red');
      finishMatchByForfeit(match, winnerColor, reason);
      return;
    }

    const now = Date.now();
    match.moveLog.unshift({
      id: `log_${crypto.randomBytes(3).toString('hex')}`,
      color: forfeitingColor,
      playerName: seat.displayName,
      text:
        reason === 'disconnect_timeout'
          ? `${seat.displayName} timed out and was eliminated`
          : `${seat.displayName} forfeited and left the table`,
      timestamp: now,
    });
    match.moveLog = match.moveLog.slice(0, 30);

    // Notify the leaving player once with the snapshot where they are marked eliminated
    if (!seat.isBot && seat.userId) {
      sendToUser(seat.userId, 'match:state', match);
    }

    if (match.currentTurn === forfeitingColor) {
      const nextColor = getNextActiveSeatColor(activeSeatOrder, forfeitingColor, match.players);
      advanceTurn(match, nextColor);
    } else {
      match.updatedAt = now;
      broadcastMatchState(match);
    }
    broadcastLobbyState();
  };

  const createVirtualBotProfile = (id: string, displayName: string): UserProfile => {
    const baseBot = store.users.get('bot_club');
    return {
      ...(baseBot ?? {
        id,
        displayName,
        handle: `@${id}`,
        balanceETB: 0,
        lockedStakeETB: 0,
        lockedWithdrawalETB: 0,
        lastDepositAt: null,
        online: false,
        currentTier: 100,
        status: 'active' as const,
        wins: 0,
        losses: 0,
        matchesPlayed: 0,
        matchStats: { totalGames: 0, wins: 0, losses: 0, winPercentage: 0 },
      }),
      id,
      displayName,
      handle: `@${id}`,
      isBot: true,
    };
  };

  const createAndStartMultiMatch = (
    seatsInput: Array<{ color: PlayerSeatColor; user: UserProfile }>,
    stakeETB: number,
    options?: {
      tableId?: string;
      tableMode?: 'direct' | 'quick_join' | 'private_table';
    }
  ): MatchState => {
    const orderedSeats = ALL_SEAT_COLORS.map((color) =>
      seatsInput.find((s) => s.color === color)
    ).filter((s): s is { color: PlayerSeatColor; user: UserProfile } => Boolean(s));

    const playerCount = sanitizePlayerCount(orderedSeats.length);
    const activeSeatOrder = orderedSeats.map((s) => s.color);
    const hasBot = orderedSeats.some((s) => Boolean(s.user.isBot));
    const isFreeBotMatch = Boolean(hasBot || stakeETB <= 0);
    const effectiveStakeETB = isFreeBotMatch ? 0 : stakeETB;
    const matchId = `match_${crypto.randomBytes(5).toString('hex')}`;
    const now = Date.now();

    if (effectiveStakeETB > 0) {
      for (const s of orderedSeats) {
        if (s.user.isBot) continue;
        const othersLabel = orderedSeats
          .filter((o) => o.color !== s.color)
          .map((o) => o.user.displayName)
          .join(', ');
        s.user.balanceETB = Math.round((s.user.balanceETB - effectiveStakeETB) * 100) / 100;
        s.user.lockedStakeETB =
          Math.round((s.user.lockedStakeETB + effectiveStakeETB) * 100) / 100;
        store.bumpUserRev(s.user);
        store.ledger.unshift({
          id: `led_${crypto.randomBytes(4).toString('hex')}`,
          userId: s.user.id,
          type: 'stake_lock',
          amountETB: -effectiveStakeETB,
          description: `Escrowed stake for ${effectiveStakeETB} ETB${playerCount > 2 ? ` (${playerCount}P)` : ''} match vs ${othersLabel}`.slice(
            0,
            240
          ),
          status: 'Locked',
          createdAt: now,
        });
      }
      store.scheduleSnapshotSave();
    }

    const economics =
      effectiveStakeETB > 0
        ? calculateMatchEconomics(effectiveStakeETB, store.config.commissionRate, playerCount)
        : {
            stakeETB: 0,
            poolETB: 0,
            commissionRate: 0,
            commissionETB: 0,
            winnerPayoutETB: 0,
          };
    const { poolETB, commissionRate, commissionETB, winnerPayoutETB } = economics;

    const redSeatInput = orderedSeats.find((s) => s.color === 'red') ?? orderedSeats[0];
    const yellowSeatInput = orderedSeats.find((s) => s.color === 'yellow') ?? orderedSeats[1];

    const players: MatchPlayersMap = {
      red: {
        userId: redSeatInput.user.id,
        displayName: redSeatInput.user.displayName,
        color: 'red',
        connected: true,
        disconnectedAt: null,
        isBot: Boolean(redSeatInput.user.isBot),
      },
      yellow: {
        userId: yellowSeatInput.user.id,
        displayName: yellowSeatInput.user.displayName,
        color: 'yellow',
        connected: true,
        disconnectedAt: null,
        isBot: Boolean(yellowSeatInput.user.isBot),
      },
    };
    const tokens: MatchTokensMap = {
      red: [-1, -1, -1, -1],
      yellow: [-1, -1, -1, -1],
    };

    for (const extraColor of ['green', 'blue'] as const) {
      const found = orderedSeats.find((s) => s.color === extraColor);
      if (found) {
        players[extraColor] = {
          userId: found.user.id,
          displayName: found.user.displayName,
          color: extraColor,
          connected: true,
          disconnectedAt: null,
          isBot: Boolean(found.user.isBot),
        };
        tokens[extraColor] = [-1, -1, -1, -1];
      }
    }

    const match: MatchState = {
      id: matchId,
      playerCount,
      activeSeatOrder,
      ...(options?.tableId ? { tableId: options.tableId } : {}),
      ...(options?.tableMode ? { tableMode: options.tableMode } : {}),
      stakeETB: economics.stakeETB,
      poolETB,
      commissionRate,
      commissionETB,
      winnerPayoutETB,
      players,
      tokens,
      currentTurn: activeSeatOrder[0] ?? 'red',
      diceValue: null,
      consecutiveSixes: 0,
      phase: 'ROLL',
      legalTokenIndices: [],
      turnDeadline: now + TURN_DURATION_MS,
      winner: null,
      moveLog: [
        {
          id: `log_${crypto.randomBytes(3).toString('hex')}`,
          color: activeSeatOrder[0] ?? 'red',
          playerName: redSeatInput.user.displayName,
          text: isFreeBotMatch
            ? `Free ${playerCount}-player practice match started vs Addis Club Bots (0 ETB)`
            : `${playerCount}-player match started · Pool ${poolETB} ETB (Winner takes ${winnerPayoutETB} ETB)`,
          timestamp: now,
        },
      ],
      createdAt: now,
      updatedAt: now,
    };

    store.matches.set(match.id, match);
    if (effectiveStakeETB > 0) {
      for (const s of orderedSeats) {
        if (s.user.isBot) continue;
        const othersLabel = orderedSeats
          .filter((o) => o.color !== s.color)
          .map((o) => o.user.displayName)
          .join(', ');
        store.markMatchStakeLocked(match.id, s.user.id);
        if (isRtdbTrackedUser(s.user)) {
          persistServerMatchLockToRtdb(s.user, match.id, effectiveStakeETB, othersLabel);
        }
      }
    }

    broadcastMatchState(match);
    broadcastLobbyState();
    broadcastAdminDashboard();
    maybeScheduleBotAction(match);
    return match;
  };

  const createAndStartMatch = (
    redUser: UserProfile,
    yellowUser: UserProfile,
    stakeETB: number
  ): MatchState => {
    return createAndStartMultiMatch(
      [
        { color: 'red', user: redUser },
        { color: 'yellow', user: yellowUser },
      ],
      stakeETB,
      { tableMode: 'direct' }
    );
  };

  const leaveWaitingTableForUser = (user: UserProfile, explicitTableId?: string): boolean => {
    const table = explicitTableId
      ? store.tables.get(explicitTableId) ?? null
      : store.getActiveTableForUser(user.id);
    if (!table || table.status !== 'waiting') return false;
    const seatedIdx = table.seats.findIndex((s) => s.userId === user.id);
    if (seatedIdx === -1) return false;

    const now = Date.now();
    if (table.hostUserId === user.id) {
      table.status = 'cancelled';
      table.updatedAt = now;
      for (const inv of store.tableInvites.values()) {
        if (inv.tableId === table.id && inv.status === 'pending') {
          inv.status = 'expired';
        }
      }
      for (const s of table.seats) {
        if (s.userId && s.userId !== user.id) {
          sendToUser(s.userId, 'table:cancelled', {
            tableId: table.id,
            message: `${user.displayName} closed the table.`,
          });
        }
      }
    } else {
      table.seats[seatedIdx] = {
        color: table.seats[seatedIdx].color,
        userId: null,
        displayName: null,
        handle: null,
        telegramId: null,
        joinedAt: null,
      };
      table.updatedAt = now;
    }
    return true;
  };

  const tryStartFilledTable = (
    table: LudoTableRoom
  ): { started: boolean; match?: MatchState; reason?: string } => {
    if (table.status !== 'waiting') return { started: false };
    const filledSeats = table.seats.filter((s) => Boolean(s.userId));
    if (filledSeats.length < table.playerCount) {
      return { started: false };
    }

    const resolvedSeats: Array<{ color: PlayerSeatColor; user: UserProfile }> = [];
    for (const s of table.seats) {
      if (!s.userId) continue;
      const u = store.users.get(s.userId);
      if (
        !u ||
        u.status !== 'active' ||
        u.balanceETB < table.stakeETB ||
        store.getActiveMatchForUser(u.id)
      ) {
        // Evict invalid/insufficient seat and keep table waiting
        sendToUser(s.userId, 'toast:error', {
          message:
            !u || u.balanceETB < table.stakeETB
              ? `Insufficient balance for ${table.stakeETB} ETB table.`
              : 'Cannot join table while already in another active match.',
        });
        s.userId = null;
        s.displayName = null;
        s.handle = null;
        s.telegramId = null;
        s.joinedAt = null;
        table.updatedAt = Date.now();
        return { started: false, reason: 'A player lacked balance or was busy.' };
      }
      resolvedSeats.push({ color: s.color, user: u });
    }

    if (resolvedSeats.length < table.playerCount) {
      return { started: false };
    }

    table.status = 'started';
    table.updatedAt = Date.now();
    for (const inv of store.tableInvites.values()) {
      if (inv.tableId === table.id && inv.status === 'pending') {
        inv.status = 'expired';
      }
    }

    const match = createAndStartMultiMatch(resolvedSeats, table.stakeETB, {
      tableId: table.id,
      tableMode: table.mode,
    });
    table.matchId = match.id;
    return { started: true, match };
  };

  const buildTableRoom = (
    hostUser: UserProfile,
    mode: 'quick_join' | 'private_table',
    playerCount: PlayerCountOption,
    stakeETB: number
  ): LudoTableRoom => {
    const now = Date.now();
    const seatOrder = getSeatOrderForPlayerCount(playerCount);
    const seats: TableRoomSeat[] = seatOrder.map((color, idx) =>
      idx === 0
        ? {
            color,
            userId: hostUser.id,
            displayName: hostUser.displayName,
            handle: hostUser.handle,
            telegramId: hostUser.telegramId ?? null,
            joinedAt: now,
          }
        : {
            color,
            userId: null,
            displayName: null,
            handle: null,
            telegramId: null,
            joinedAt: null,
          }
    );
    const table: LudoTableRoom = {
      id: `tbl_${crypto.randomBytes(5).toString('hex')}`,
      mode,
      playerCount,
      stakeETB,
      hostUserId: hostUser.id,
      hostUserName: hostUser.displayName,
      status: 'waiting',
      seatOrder,
      seats,
      invitedUserIds: [],
      matchId: null,
      createdAt: now,
      updatedAt: now,
    };
    store.tables.set(table.id, table);
    return table;
  };

  const handleQuickJoinTable = (
    user: UserProfile,
    playerCountRaw: unknown,
    stakeRaw: unknown
  ): { ok: boolean; error?: string; table?: LudoTableRoom | null; match?: MatchState } => {
    const playerCount = sanitizePlayerCount(playerCountRaw);
    const stakeETB = Number(stakeRaw);
    if (!store.config.stakeTiers.includes(stakeETB)) {
      return { ok: false, error: 'Invalid stake tier.' };
    }
    if (store.getActiveMatchForUser(user.id)) {
      return { ok: false, error: 'Finish or forfeit your current match first.' };
    }
    if (user.balanceETB < stakeETB) {
      return {
        ok: false,
        error: `You need at least ${stakeETB.toLocaleString()} ETB available balance to join this table.`,
      };
    }

    const existingOwn = store.getActiveTableForUser(user.id);
    if (existingOwn) {
      if (
        existingOwn.mode === 'quick_join' &&
        existingOwn.playerCount === playerCount &&
        existingOwn.stakeETB === stakeETB
      ) {
        return { ok: true, table: existingOwn };
      }
      leaveWaitingTableForUser(user, existingOwn.id);
    }

    const candidates = store
      .getPublicWaitingTables(stakeETB)
      .filter(
        (t) =>
          t.playerCount === playerCount &&
          t.seats.some((s) => s.userId === null) &&
          !t.seats.some((s) => s.userId === user.id)
      )
      .sort((a, b) => {
        const filledA = a.seats.filter((s) => Boolean(s.userId)).length;
        const filledB = b.seats.filter((s) => Boolean(s.userId)).length;
        return filledB - filledA || a.createdAt - b.createdAt;
      });

    const targetTable = candidates[0];
    if (targetTable) {
      const openSeat = targetTable.seats.find((s) => s.userId === null);
      if (openSeat) {
        const now = Date.now();
        openSeat.userId = user.id;
        openSeat.displayName = user.displayName;
        openSeat.handle = user.handle;
        openSeat.telegramId = user.telegramId ?? null;
        openSeat.joinedAt = now;
        targetTable.updatedAt = now;

        const startAttempt = tryStartFilledTable(targetTable);
        broadcastTablesState();
        if (startAttempt.started && startAttempt.match) {
          return { ok: true, table: null, match: startAttempt.match };
        }
        return { ok: true, table: targetTable };
      }
    }

    const newTable = buildTableRoom(user, 'quick_join', playerCount, stakeETB);
    broadcastTablesState();
    return { ok: true, table: newTable };
  };

  const handleCreatePrivateTable = (
    user: UserProfile,
    playerCountRaw: unknown,
    stakeRaw: unknown
  ): { ok: boolean; error?: string; table?: LudoTableRoom } => {
    const playerCount = sanitizePlayerCount(playerCountRaw);
    const stakeETB = Number(stakeRaw);
    if (!store.config.stakeTiers.includes(stakeETB)) {
      return { ok: false, error: 'Invalid stake tier.' };
    }
    if (store.getActiveMatchForUser(user.id)) {
      return { ok: false, error: 'Finish or forfeit your current match first.' };
    }
    if (user.balanceETB < stakeETB) {
      return {
        ok: false,
        error: `You need at least ${stakeETB.toLocaleString()} ETB available balance to host this table.`,
      };
    }

    leaveWaitingTableForUser(user);
    const newTable = buildTableRoom(user, 'private_table', playerCount, stakeETB);
    broadcastTablesState();
    return { ok: true, table: newTable };
  };

  const handleInvitePlayerToTable = (
    hostUser: UserProfile,
    tableId: string,
    targetUserId: string
  ): { ok: boolean; error?: string; invite?: TableInvite; table?: LudoTableRoom } => {
    const table = store.tables.get(tableId);
    if (!table || table.status !== 'waiting') {
      return { ok: false, error: 'Table is no longer open.' };
    }
    if (table.hostUserId !== hostUser.id) {
      return { ok: false, error: 'Only the table host can invite players.' };
    }
    if (!table.seats.some((s) => s.userId === null)) {
      return { ok: false, error: 'All seats on this table are already filled.' };
    }
    const target = store.users.get(targetUserId);
    if (!target || target.isBot || target.isAdmin || target.status !== 'active') {
      return { ok: false, error: 'Selected player was not found or is unavailable.' };
    }
    if (target.id === hostUser.id || table.seats.some((s) => s.userId === target.id)) {
      return { ok: false, error: `${target.displayName} is already seated at this table.` };
    }
    if (store.getActiveMatchForUser(target.id)) {
      return { ok: false, error: `${target.displayName} is currently in another active match.` };
    }
    if (!store.isUserActivelyOnline(target, hasActiveUserSocket) && !hasActiveUserSocket(target.id)) {
      return { ok: false, error: `${target.displayName} is currently offline.` };
    }
    if (target.balanceETB < table.stakeETB) {
      return {
        ok: false,
        error: `${target.displayName} needs at least ${table.stakeETB.toLocaleString()} ETB to join.`,
      };
    }

    const existingPending = Array.from(store.tableInvites.values()).find(
      (inv) =>
        inv.tableId === table.id &&
        inv.toUserId === target.id &&
        inv.status === 'pending'
    );
    if (existingPending) {
      sendToUser(target.id, 'table:invite_incoming', existingPending);
      return { ok: true, invite: existingPending, table };
    }

    const invite: TableInvite = {
      id: `tinv_${crypto.randomBytes(4).toString('hex')}`,
      tableId: table.id,
      fromUserId: hostUser.id,
      fromUserName: hostUser.displayName,
      toUserId: target.id,
      toUserName: target.displayName,
      stakeETB: table.stakeETB,
      playerCount: table.playerCount,
      mode: table.mode,
      status: 'pending',
      createdAt: Date.now(),
    };
    store.tableInvites.set(invite.id, invite);
    if (!table.invitedUserIds.includes(target.id)) {
      table.invitedUserIds.push(target.id);
    }
    table.updatedAt = Date.now();

    sendToUser(target.id, 'table:invite_incoming', invite);
    broadcastTablesState();
    return { ok: true, invite, table };
  };

  const handleRespondToTableInvite = (
    user: UserProfile,
    inviteId: string,
    accept: boolean
  ): { ok: boolean; error?: string; table?: LudoTableRoom | null; match?: MatchState } => {
    const invite = store.tableInvites.get(inviteId);
    if (!invite || invite.toUserId !== user.id || invite.status !== 'pending') {
      return { ok: false, error: 'Table invitation has expired.' };
    }
    const table = store.tables.get(invite.tableId);
    if (!table || table.status !== 'waiting') {
      invite.status = 'expired';
      broadcastTablesState();
      return { ok: false, error: 'This table is no longer waiting for players.' };
    }

    if (!accept) {
      invite.status = 'declined';
      table.invitedUserIds = table.invitedUserIds.filter((id) => id !== user.id);
      table.updatedAt = Date.now();
      sendToUser(invite.fromUserId, 'table:invite_declined', invite);
      broadcastTablesState();
      return { ok: true, table: null };
    }

    if (store.getActiveMatchForUser(user.id)) {
      return { ok: false, error: 'Finish or forfeit your current match first.' };
    }
    if (user.balanceETB < table.stakeETB) {
      return {
        ok: false,
        error: `You need at least ${table.stakeETB.toLocaleString()} ETB to join this table.`,
      };
    }

    const openSeat = table.seats.find((s) => s.userId === null);
    if (!openSeat) {
      invite.status = 'expired';
      broadcastTablesState();
      return { ok: false, error: 'All seats on this table are already filled.' };
    }

    leaveWaitingTableForUser(user);

    const now = Date.now();
    invite.status = 'accepted';
    table.invitedUserIds = table.invitedUserIds.filter((id) => id !== user.id);
    openSeat.userId = user.id;
    openSeat.displayName = user.displayName;
    openSeat.handle = user.handle;
    openSeat.telegramId = user.telegramId ?? null;
    openSeat.joinedAt = now;
    table.updatedAt = now;

    const startAttempt = tryStartFilledTable(table);
    broadcastTablesState();
    if (startAttempt.started && startAttempt.match) {
      return { ok: true, table: null, match: startAttempt.match };
    }
    return { ok: true, table };
  };

  const extractBearerToken = (req: Request): string | undefined => {
    const header = req.headers.authorization;
    return header?.startsWith('Bearer ') ? header.slice(7).trim() : undefined;
  };

  const getRequestCheckpoint = (req: Request): string | undefined => {
    const raw = req.headers['x-club-checkpoint'];
    const val = Array.isArray(raw) ? raw[0] : raw;
    return typeof val === 'string' && val.trim().length > 0 ? val.trim() : undefined;
  };

  const attachCheckpointHeader = (res: Response, userId: string): string | undefined => {
    const cp = store.issueWalletCheckpoint(userId);
    if (cp) {
      res.setHeader('X-Club-Checkpoint', cp);
    }
    return cp;
  };

  const resolveUserByToken = async (
    token: string | undefined,
    checkpointToken?: string
  ): Promise<UserProfile | null> => {
    const claims = store.verifySessionTokenClaims(token);
    if (!claims) return null;

    await awaitPendingUserRtdbOps(claims.uid);

    let user = store.users.get(claims.uid) ?? null;
    const isTelegram = claims.prv === 'telegram' || /^\d{4,20}$/.test(claims.uid);

    if (isTelegram) {
      if (!user) {
        const requireRtdb = shouldRequireRtdbForTelegram();
        if (requireRtdb || isRtdbBridgeReady()) {
          const displayName = (claims.tgName ?? '').trim() || `Player ${claims.uid.slice(-4)}`;
          const handle = (claims.tgHandle ?? '').trim() || `@tg_${claims.uid.slice(-6)}`;
          const rtdbHydration = await upsertAndLoadTelegramUserInRtdb({
            telegramId: claims.uid,
            firstName: displayName,
            displayName,
            handle,
            username: claims.tgUsername,
          });
          user = store.authenticateTelegramUser({
            telegramId: claims.uid,
            displayName,
            handle,
            username: claims.tgUsername,
            rtdbHydration,
            requireRtdb,
          }).user;
          return user;
        }

        if (checkpointToken) {
          const hydrated = store.hydrateFromWalletCheckpoint(checkpointToken, claims.uid);
          if (hydrated) {
            user = hydrated;
          }
        }
        if (!user) {
          const displayName = (claims.tgName ?? '').trim() || `Player ${claims.uid.slice(-4)}`;
          const handle = (claims.tgHandle ?? '').trim() || `@tg_${claims.uid.slice(-6)}`;
          user = store.authenticateTelegramUser({
            telegramId: claims.uid,
            displayName,
            handle,
            username: claims.tgUsername,
            rtdbHydration: null,
            requireRtdb: false,
          }).user;
        }
      } else if (!isRtdbBridgeReady() && checkpointToken) {
        user = store.hydrateFromWalletCheckpoint(checkpointToken, claims.uid) ?? user;
      }
      return user;
    }

    if (!user && checkpointToken) {
      const hydrated = store.hydrateFromWalletCheckpoint(checkpointToken, claims.uid);
      if (hydrated) {
        user = hydrated;
      }
    }

    return user;
  };

  const resolveSessionUser = async (
    req: Request,
    res: Response
  ): Promise<UserProfile | null> => {
    try {
      const token = extractBearerToken(req);
      const checkpointToken = getRequestCheckpoint(req);
      const user = await resolveUserByToken(token, checkpointToken);
      if (!user) {
        res.status(401).json({ error: 'Your session expired. Please sign in again.' });
        return null;
      }
      if (user.status === 'suspended') {
        res.status(403).json({ error: 'Account is suspended.' });
        return null;
      }
      return user;
    } catch (error) {
      const err = error as Error & { statusCode?: number };
      res.status(err.statusCode ?? 503).json({
        error: err.message || 'Unable to load player session from Firebase Realtime Database.',
      });
      return null;
    }
  };

  const requireAdminAuth = (req: Request, res: Response, next: NextFunction) => {
    const token = extractBearerToken(req);
    if (!store.isValidAdminToken(token)) {
      res.status(401).json({ error: 'Admin authentication required.' });
      return;
    }
    next();
  };

  const app = express();
  app.use(express.json({ limit: '10mb' }));
  app.use(express.urlencoded({ extended: true, limit: '2mb' }));
  app.use(express.text({ type: ['text/plain', 'text/*'], limit: '2mb' }));

  // --- Auth & Bootstrap REST Routes ---
  let lastFirebaseConfigSyncAt = 0;
  let lastLocalAdminConfigAt = 0;
  let activeConfigSyncPromise: Promise<boolean> | null = null;

  const syncServerConfigFromFirebase = async (force = false): Promise<boolean> => {
    if (activeConfigSyncPromise) {
      if (!force) {
        return activeConfigSyncPromise;
      }
      await activeConfigSyncPromise.catch(() => false);
    }
    const now = Date.now();
    if (!force && lastFirebaseConfigSyncAt > 0 && now - lastFirebaseConfigSyncAt < 3000) {
      return false;
    }

    const run = (async (): Promise<boolean> => {
      const remote = await fetchSystemConfigFromFirebase().catch(() => null);
      if (!remote) return false;
      lastFirebaseConfigSyncAt = Date.now();
      if (
        lastLocalAdminConfigAt > 0 &&
        (!remote.updatedAtMs || remote.updatedAtMs <= lastLocalAdminConfigAt)
      ) {
        return false;
      }

      let changed = false;
      if (remote.stakeTiers && remote.stakeTiers.length > 0) {
        const sameTiers =
          remote.stakeTiers.length === store.config.stakeTiers.length &&
          remote.stakeTiers.every((t, idx) => t === store.config.stakeTiers[idx]);
        if (!sameTiers) {
          store.config.stakeTiers = remote.stakeTiers;
          changed = true;
        }
      }
      if (typeof remote.minDepositETB === 'number' && remote.minDepositETB !== store.config.minDepositETB) {
        store.config.minDepositETB = remote.minDepositETB;
        changed = true;
      }
      if (typeof remote.maxDepositETB === 'number' && remote.maxDepositETB !== store.config.maxDepositETB) {
        store.config.maxDepositETB = remote.maxDepositETB;
        changed = true;
      }
      if (typeof remote.commissionRate === 'number') {
        const nextRate = sanitizeCommissionRate(remote.commissionRate, store.config.commissionRate);
        if (nextRate !== store.config.commissionRate) {
          store.config.commissionRate = nextRate;
          changed = true;
        }
      }
      return changed;
    })();

    activeConfigSyncPromise = run;
    try {
      return await run;
    } finally {
      if (activeConfigSyncPromise === run) {
        activeConfigSyncPromise = null;
      }
    }
  };

  void syncServerConfigFromFirebase(true).then((changed) => {
    if (changed) {
      broadcastLobbyState();
      broadcastAdminDashboard();
    }
  });

  app.get('/api/health', (req, res) => {
    res.json({
      ok: true,
      telegramBotConfigured: Boolean((process.env.TELEGRAM_BOT_TOKEN ?? '').trim()),
      rtdbBridgeReady: isRtdbBridgeReady(),
      appUrl: resolvePublicAppUrl(req),
      timestamp: Date.now(),
    });
  });

  app.post('/api/telegram/webhook', async (req, res) => {
    try {
      const webhookSecret = (process.env.TELEGRAM_WEBHOOK_SECRET ?? '').trim();
      if (webhookSecret) {
        const provided = String(req.headers['x-telegram-bot-api-secret-token'] ?? '').trim();
        if (!provided || !safeSecretEqual(provided, webhookSecret)) {
          res.status(401).json({ ok: false, error: 'Invalid Telegram webhook secret token.' });
          return;
        }
      }

      const botToken = (process.env.TELEGRAM_BOT_TOKEN ?? '').trim();
      const update = (req.body ?? {}) as {
        message?: {
          chat?: { id?: number | string; type?: string };
          from?: { first_name?: string };
          text?: string;
        };
      };

      const chatId = update.message?.chat?.id;
      const text = (update.message?.text ?? '').trim();
      if (botToken && chatId && (text.startsWith('/start') || update.message?.chat?.type === 'private')) {
        const firstName = (update.message?.from?.first_name ?? 'Player').trim() || 'Player';
        const miniAppUrl = resolvePublicAppUrl(req);
        const welcomeText =
          `ሰላም ${firstName}! ወደ Addis Ludo Club እንኳን በደህና መጡ።\n\n` +
          `ከታች ያለውን "Play Addis Ludo Club" ቁልፍ ተጭነው ጨዋታውን ይጀምሩ!`;

        await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            chat_id: chatId,
            text: welcomeText,
            reply_markup: {
              inline_keyboard: [
                [
                  {
                    text: '🎲 Play Addis Ludo Club',
                    web_app: { url: miniAppUrl },
                  },
                ],
              ],
            },
          }),
        }).catch(() => {});
      }

      res.status(200).json({ ok: true });
    } catch {
      res.status(200).json({ ok: true });
    }
  });

  app.get('/api/bootstrap', async (req, res) => {
    await syncServerConfigFromFirebase();
    await reconcileExpiredWithdrawals();
    const token = extractBearerToken(req);
    const checkpointToken = getRequestCheckpoint(req);
    let user: UserProfile | null = null;
    try {
      user = await resolveUserByToken(token, checkpointToken);
    } catch (error) {
      const err = error as Error & { statusCode?: number };
      res.status(err.statusCode ?? 503).json({
        error: err.message || 'Unable to sync Telegram profile with Firebase Realtime Database.',
      });
      return;
    }
    const requestedTier = Number(req.query.tier);
    const tier = store.config.stakeTiers.includes(requestedTier)
      ? requestedTier
      : user?.currentTier ?? store.config.stakeTiers[0] ?? 100;

    if (!user || user.status === 'suspended') {
      res.json({
        user: null,
        config: store.config,
        onlineInTier: store.getOnlinePlayersForTier(tier, undefined, hasActiveUserSocket),
        tierCounts: getTierOnlineCounts(),
        ledger: [],
        deposits: [],
        withdrawals: [],
        activeMatch: null,
        notifications: [],
      });
      return;
    }

    let responseUser = store.users.get(user.id) ?? user;
    const activeMatch = store.getActiveMatchForUser(responseUser.id);

    if (isRtdbTrackedUser(responseUser) && !activeMatch) {
      const isTgUser = responseUser.authProvider === 'telegram';
      if (isTgUser && shouldRequireRtdbForTelegram() && !isRtdbBridgeReady()) {
        res.status(503).json({
          error: 'Firebase Realtime Database credentials are not configured on the server.',
        });
        return;
      }
      if (isRtdbBridgeReady()) {
        await awaitPendingUserRtdbOps(responseUser.id);
        const fresh = await fetchRtdbUserAndLedger(responseUser.id).catch(() => null);
        if (!fresh) {
          if (isTgUser && shouldRequireRtdbForTelegram()) {
            res.status(503).json({
              error: 'Unable to sync Telegram balance and match records from Firebase Realtime Database.',
            });
            return;
          }
        } else if (fresh.user) {
          const currentInStore = store.users.get(responseUser.id) ?? responseUser;
          const effectiveTgUsername = currentInStore.telegramUsername ?? fresh.user.telegramUsername;
          const isTelegramAdmin = isTgUser && store.isAdminTelegramUsername(effectiveTgUsername);
          const refreshed: UserProfile = {
            ...fresh.user,
            ...(isTgUser
              ? {
                  authProvider: 'telegram' as const,
                  telegramId: currentInStore.telegramId ?? fresh.user.id,
                  ...(effectiveTgUsername ? { telegramUsername: effectiveTgUsername } : {}),
                  isAdmin: isTelegramAdmin,
                }
              : {}),
            online: !isTelegramAdmin && !currentInStore.isAdmin && currentInStore.status === 'active',
          };
          const reconciled = reconcileUserProfileProgress(currentInStore, refreshed);
          store.users.set(reconciled.id, reconciled);
          if ((currentInStore.matchesPlayed ?? 0) > (refreshed.matchesPlayed ?? 0)) {
            await syncServerUserStateToRtdb(reconciled);
          }
          for (const led of fresh.ledger) {
            if (!store.ledger.some((l) => l.id === led.id)) {
              store.ledger.push(led);
            }
          }
          for (const dep of fresh.deposits) {
            if (!store.deposits.some((d) => d.id === dep.id)) {
              store.deposits.push(dep);
            }
          }
          for (const wd of fresh.withdrawals) {
            if (!store.withdrawals.some((w) => w.id === wd.id)) {
              store.withdrawals.push(wd);
            }
          }
          store.ledger.sort((a, b) => b.createdAt - a.createdAt);
          store.deposits.sort((a, b) => b.createdAt - a.createdAt);
          store.withdrawals.sort((a, b) => b.createdAt - a.createdAt);
          await reconcileExpiredWithdrawals();
          store.flushSnapshotSync();
          responseUser = store.users.get(reconciled.id) ?? reconciled;
          if (responseUser.status === 'suspended') {
            res.json({
              user: null,
              config: store.config,
              onlineInTier: store.getOnlinePlayersForTier(tier, undefined, hasActiveUserSocket),
              tierCounts: getTierOnlineCounts(),
              ledger: [],
              deposits: [],
              withdrawals: [],
              activeMatch: null,
              notifications: [],
            });
            return;
          }
        }
      }
    }

    const buildBootstrapPresencePatch = (u: UserProfile) => {
      const isOnlineHuman = Boolean(u.online && u.status === 'active' && !u.isAdmin);
      return {
        userId: u.id,
        id: u.id,
        ...(u.authProvider ? { authProvider: u.authProvider } : {}),
        ...(u.telegramId ? { telegramId: u.telegramId } : {}),
        ...(u.telegramUsername ? { telegramUsername: u.telegramUsername } : {}),
        displayName: u.displayName,
        handle: u.handle,
        currentTier: u.currentTier,
        balanceETB: u.balanceETB,
        wins: u.wins,
        isOnline: isOnlineHuman,
        online: isOnlineHuman,
        isAdmin: Boolean(u.isAdmin),
        status: u.status,
      };
    };

    const canBeOnline = responseUser.status === 'active' && !responseUser.isAdmin;
    if (Number.isFinite(requestedTier) && store.config.stakeTiers.includes(requestedTier)) {
      if (responseUser.currentTier !== requestedTier) {
        responseUser.currentTier = requestedTier;
        store.markUserOnline(responseUser.id, canBeOnline);
        store.scheduleSnapshotSave();
        if (isRtdbTrackedUser(responseUser)) {
          await patchUserFieldsInRtdb(
            responseUser.id,
            { currentTier: requestedTier, online: canBeOnline },
            buildBootstrapPresencePatch(responseUser)
          );
        }
        broadcastLobbyState();
      } else {
        store.markUserOnline(responseUser.id, canBeOnline);
      }
    } else {
      store.markUserOnline(responseUser.id, canBeOnline);
      if (isRtdbTrackedUser(responseUser)) {
        await patchUserFieldsInRtdb(
          responseUser.id,
          { online: canBeOnline },
          buildBootstrapPresencePatch(responseUser)
        );
      }
    }

    const notifications = store.consumeUserNotices(responseUser.id);
    const walletCheckpoint = attachCheckpointHeader(res, responseUser.id);
    const tgAdminToken = store.issueAdminTokenForVerifiedTelegramAdmin(responseUser);
    if (tgAdminToken) {
      await hydrateAdminCollectionsFromRtdb();
    }
    res.json({
      user: responseUser,
      ...(walletCheckpoint ? { walletCheckpoint } : {}),
      ...(tgAdminToken
        ? {
            isAdmin: true,
            adminToken: tgAdminToken,
            adminDashboard: store.getAdminDashboard(hasActiveUserSocket),
          }
        : {}),
      config: store.config,
      onlineInTier: store.getOnlinePlayersForTier(tier, responseUser.id, hasActiveUserSocket),
      tierCounts: getTierOnlineCounts(),
      ledger: store.getUserLedger(responseUser.id),
      deposits: store.getUserDeposits(responseUser.id),
      withdrawals: store.getUserWithdrawals(responseUser.id),
      activeMatch,
      notifications,
    });
  });

  app.post('/api/auth/register', async (req, res) => {
    try {
      const { phoneNumber, username, password } = req.body as {
        phoneNumber?: string;
        username?: string;
        password?: string;
      };
      const { user, authToken } = store.registerAccount({
        phoneNumber: phoneNumber ?? '',
        username: username ?? '',
        password: password ?? '',
      });
      if (isRtdbBridgeReady()) {
        await syncServerUserStateToRtdb(user, store.getUserLedger(user.id)[0] ?? null).catch(() => false);
      }
      store.flushSnapshotSync();
      broadcastLobbyState();
      broadcastAdminDashboard();
      const walletCheckpoint = attachCheckpointHeader(res, user.id);
      res.status(201).json({
        authToken,
        user,
        ...(walletCheckpoint ? { walletCheckpoint } : {}),
        isAdmin: false,
        ledger: store.getUserLedger(user.id),
        deposits: store.getUserDeposits(user.id),
        withdrawals: store.getUserWithdrawals(user.id),
        activeMatch: null,
      });
    } catch (error) {
      const err = error as Error & { statusCode?: number };
      res.status(err.statusCode ?? 400).json({ error: err.message });
    }
  });

  app.post('/api/auth/login', async (req, res) => {
    try {
      await reconcileExpiredWithdrawals();
      const { phoneNumber, password } = req.body as {
        phoneNumber?: string;
        password?: string;
      };
      const { user: initialUser, authToken, adminToken } = store.loginAccount({
        phoneNumber: phoneNumber ?? '',
        password: password ?? '',
      });

      let user = store.users.get(initialUser.id) ?? initialUser;
      if (isRtdbBridgeReady() && isRtdbTrackedUser(user)) {
        const fresh = await fetchRtdbUserAndLedger(user.id).catch(() => null);
        if (fresh?.user) {
          user = reconcileUserInStore(fresh.user, null) ?? user;
          for (const led of fresh.ledger) {
            if (!store.ledger.some((l) => l.id === led.id)) store.ledger.push(led);
          }
          for (const dep of fresh.deposits) {
            if (!store.deposits.some((d) => d.id === dep.id)) store.deposits.push(dep);
          }
          for (const wd of fresh.withdrawals) {
            if (!store.withdrawals.some((w) => w.id === wd.id)) store.withdrawals.push(wd);
          }
          if (user.status === 'suspended') {
            res.status(403).json({ error: 'This account has been suspended.' });
            return;
          }
        } else {
          await syncServerUserStateToRtdb(user).catch(() => false);
        }
      }

      const activeMatch = store.getActiveMatchForUser(user.id);
      if (activeMatch) {
        const seatColor: PlayerSeatColor =
          activeMatch.players.red.userId === user.id ? 'red' : 'yellow';
        activeMatch.players[seatColor].connected = true;
        activeMatch.players[seatColor].disconnectedAt = null;
        const nowMs = Date.now();
        if (activeMatch.turnDeadline <= nowMs + 2000) {
          activeMatch.turnDeadline = nowMs + TURN_DURATION_MS;
        }
        activeMatch.updatedAt = nowMs;
        broadcastMatchState(activeMatch);
      }

      broadcastLobbyState();
      broadcastAdminDashboard();

      const notifications = store.consumeUserNotices(user.id);
      const walletCheckpoint = attachCheckpointHeader(res, user.id);
      res.json({
        authToken,
        user,
        ...(walletCheckpoint ? { walletCheckpoint } : {}),
        isAdmin: Boolean(adminToken),
        adminToken,
        adminDashboard: adminToken ? store.getAdminDashboard() : undefined,
        ledger: store.getUserLedger(user.id),
        deposits: store.getUserDeposits(user.id),
        withdrawals: store.getUserWithdrawals(user.id),
        activeMatch,
        notifications,
      });
    } catch (error) {
      const err = error as Error & { statusCode?: number };
      res.status(err.statusCode ?? 401).json({ error: err.message });
    }
  });

  app.post('/api/auth/telegram', async (req, res) => {
    try {
      await syncServerConfigFromFirebase();
      const body = (req.body ?? {}) as {
        initData?: string;
        user?: TelegramWebAppRawUser | null;
      };
      const verified = verifyTelegramWebAppAuth({
        initData: body.initData,
        user: body.user,
      });

      await awaitPendingUserRtdbOps(verified.telegramId);

      const requireRtdb = shouldRequireRtdbForTelegram();
      const checkpointToken = getRequestCheckpoint(req);
      if (checkpointToken && !requireRtdb && !isRtdbBridgeReady()) {
        store.hydrateFromWalletCheckpoint(checkpointToken, verified.telegramId);
      }

      const rtdbHydration = await upsertAndLoadTelegramUserInRtdb({
        telegramId: verified.telegramId,
        firstName: verified.firstName,
        displayName: verified.displayName,
        handle: verified.handle,
        username: verified.username,
      });

      const { user: authUser, authToken, adminToken, isNewUser } =
        store.authenticateTelegramUser({
          telegramId: verified.telegramId,
          displayName: verified.displayName,
          handle: verified.handle,
          username: verified.username,
          authoritativeUsername: true,
          rtdbHydration,
          requireRtdb,
        });

      await reconcileExpiredWithdrawals();
      let user = store.users.get(authUser.id) ?? authUser;
      if (checkpointToken && !requireRtdb && !isRtdbBridgeReady()) {
        const hydrated = store.hydrateFromWalletCheckpoint(checkpointToken, verified.telegramId);
        if (hydrated) {
          hydrated.isAdmin = Boolean(adminToken);
          store.users.set(hydrated.id, hydrated);
          user = hydrated;
        }
      }

      const activeMatch = store.getActiveMatchForUser(user.id);
      if (activeMatch) {
        const seatColor: PlayerSeatColor =
          activeMatch.players.red.userId === user.id ? 'red' : 'yellow';
        activeMatch.players[seatColor].connected = true;
        activeMatch.players[seatColor].disconnectedAt = null;
        const nowMs = Date.now();
        if (activeMatch.turnDeadline <= nowMs + 2000) {
          activeMatch.turnDeadline = nowMs + TURN_DURATION_MS;
        }
        activeMatch.updatedAt = nowMs;
        broadcastMatchState(activeMatch);
      }

      if (adminToken) {
        await hydrateAdminCollectionsFromRtdb();
      }

      broadcastLobbyState();
      broadcastAdminDashboard();

      const notifications = store.consumeUserNotices(user.id);
      const walletCheckpoint = attachCheckpointHeader(res, user.id);
      res.status(isNewUser ? 201 : 200).json({
        authToken,
        user,
        ...(walletCheckpoint ? { walletCheckpoint } : {}),
        isAdmin: Boolean(adminToken),
        ...(adminToken
          ? { adminToken, adminDashboard: store.getAdminDashboard() }
          : {}),
        ledger: store.getUserLedger(user.id),
        deposits: store.getUserDeposits(user.id),
        withdrawals: store.getUserWithdrawals(user.id),
        activeMatch,
        notifications,
        telegramVerifiedViaHmac: verified.verifiedViaHmac,
      });
    } catch (error) {
      const err = error as Error & { statusCode?: number };
      res.status(err.statusCode ?? 400).json({ error: err.message });
    }
  });

  app.post('/api/auth/logout', (req, res) => {
    const authToken = extractBearerToken(req);
    const { adminToken } = (req.body ?? {}) as { adminToken?: string };
    const user = store.getUserForSessionToken(authToken);
    store.revokeSessionToken(authToken, adminToken);

    if (user) {
      const sockets = userSockets.get(user.id);
      if (!sockets || sockets.size === 0) {
        store.markUserOnline(user.id, false);
        if (isRtdbTrackedUser(user)) {
          void patchUserFieldsInRtdb(user.id, { online: false }, { isOnline: false, online: false });
        }
      }
      broadcastLobbyState();
      broadcastAdminDashboard();
    }
    res.json({ ok: true });
  });

  app.post('/api/auth/firebase-sync', async (req, res) => {
    const { user, firebaseIdToken } = req.body as {
      user?: UserProfile;
      isAdminSession?: boolean;
      firebaseIdToken?: string;
    };
    if (!user || !user.id || !user.displayName) {
      res.status(400).json({ error: 'Valid Firebase user profile is required.' });
      return;
    }

    const cleanIdToken = typeof firebaseIdToken === 'string' ? firebaseIdToken.trim() : '';
    const firebaseApiKey = getFirebaseWebApiKey();

    let verifiedAdmin = false;
    let authoritativeFields: Partial<UserProfile> | null = null;

    if (firebaseApiKey) {
      if (!cleanIdToken) {
        res.status(401).json({ error: 'Valid Firebase authentication token is required.' });
        return;
      }
      const verified = await verifyFirebaseIdTokenWithLookup(cleanIdToken);
      if (!verified || verified.localId !== user.id) {
        res.status(401).json({ error: 'Invalid or expired Firebase authentication token.' });
        return;
      }
      const authProfile = await fetchAuthoritativeFirebaseProfileWithIdToken({
        uid: verified.localId,
        idToken: cleanIdToken,
        email: verified.email,
        emailVerified: verified.emailVerified,
      });
      authoritativeFields = authProfile.profileFields;
      verifiedAdmin = authProfile.isVerifiedAdmin;
    } else {
      res.status(503).json({ error: 'Firebase verification is not configured on the server.' });
      return;
    }

    const synced = store.syncFirebaseUserSession({
      user,
      verifiedAdmin,
      authoritativeFields,
    });

    if (synced.user.status === 'suspended') {
      res.status(403).json({ error: 'This account has been suspended.' });
      return;
    }

    if (synced.adminToken && cleanIdToken) {
      const registered = await registerAdminFirebaseIdToken(cleanIdToken, user.id);
      if (registered && pendingFirebaseSmsLogs.size > 0) {
        const queued = Array.from(pendingFirebaseSmsLogs.values());
        void (async () => {
          for (const queuedSms of queued) {
            const outcome = await ingestAndMatchSmsInRtdb({
              id: queuedSms.id,
              channel: queuedSms.channel,
              referenceId: queuedSms.referenceId,
              amount: queuedSms.amount,
              rawText: queuedSms.rawText,
              receivedAt: queuedSms.receivedAt,
            }).catch(() => null);
            if (outcome?.synced) {
              pendingFirebaseSmsLogs.delete(queuedSms.id);
              if (outcome.matchedDepositId && outcome.creditedUserId) {
                sendToUser(outcome.creditedUserId, 'wallet:updated', {
                  notice: `Deposit of ${outcome.creditedAmountETB.toLocaleString()} ETB auto-approved via ${outcome.smsLog.channel} SMS (${outcome.smsLog.referenceId}).`,
                });
              }
            }
          }
        })();
      }
    }

    broadcastLobbyState();
    broadcastAdminDashboard();

    const walletCheckpoint = attachCheckpointHeader(res, synced.user.id);
    res.json({
      authToken: synced.authToken,
      adminToken: synced.adminToken,
      user: synced.user,
      ...(walletCheckpoint ? { walletCheckpoint } : {}),
      activeMatch: store.getActiveMatchForUser(synced.user.id),
      pendingSmsLogs: synced.adminToken ? Array.from(pendingFirebaseSmsLogs.values()) : undefined,
    });
  });

  app.post('/api/users/profile', async (req, res) => {
    const user = await resolveSessionUser(req, res);
    if (!user) return;
    const { username } = req.body as { username?: string };
    const cleanName = (username ?? '').trim().slice(0, 28);
    if (cleanName.length < 2) {
      res.status(400).json({ error: 'Username must be at least 2 characters.' });
      return;
    }
    user.displayName = cleanName;
    user.handle = `@${cleanName.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '') || 'player'}`;
    store.bumpUserRev(user);
    store.scheduleSnapshotSave();
    if (isRtdbTrackedUser(user)) {
      await patchUserFieldsInRtdb(
        user.id,
        { displayName: user.displayName, handle: user.handle, rev: user.rev },
        { displayName: user.displayName, handle: user.handle }
      );
    }
    broadcastLobbyState();
    broadcastAdminDashboard();
    const walletCheckpoint = attachCheckpointHeader(res, user.id);
    res.json({ user, ...(walletCheckpoint ? { walletCheckpoint } : {}) });
  });

  app.get('/api/users/me/match-stats', async (req, res) => {
    const user = await resolveSessionUser(req, res);
    if (!user) return;
    await awaitPendingUserRtdbOps(user.id);
    if (isRtdbTrackedUser(user)) {
      const isTgUser = user.authProvider === 'telegram';
      if (isTgUser && shouldRequireRtdbForTelegram() && !isRtdbBridgeReady()) {
        res.status(503).json({
          error: 'Firebase Realtime Database credentials are not configured on the server.',
        });
        return;
      }
      if (isRtdbBridgeReady()) {
        const fresh = await fetchRtdbUserAndLedger(user.id).catch(() => null);
        if (!fresh) {
          if (isTgUser && shouldRequireRtdbForTelegram()) {
            res.status(503).json({
              error: 'Unable to load match statistics from Firebase Realtime Database.',
            });
            return;
          }
        } else if (fresh.user) {
          const current = store.users.get(user.id) ?? user;
          const effectiveTgUsername = current.telegramUsername ?? fresh.user.telegramUsername;
          const merged = reconcileUserProfileProgress(current, {
            ...fresh.user,
            ...(isTgUser
              ? {
                  authProvider: 'telegram' as const,
                  telegramId: current.telegramId ?? fresh.user.id,
                  ...(effectiveTgUsername ? { telegramUsername: effectiveTgUsername } : {}),
                  isAdmin: store.isAdminTelegramUsername(effectiveTgUsername),
                }
              : {}),
          });
          store.users.set(user.id, merged);
          if ((current.matchesPlayed ?? 0) > (fresh.user.matchesPlayed ?? 0)) {
            await syncServerUserStateToRtdb(merged);
          }
          store.flushSnapshotSync();
        }
      }
    }
    const stats = store.getUserMatchStatistics(user.id);
    const walletCheckpoint = attachCheckpointHeader(res, user.id);
    res.json({
      userId: user.id,
      ...(walletCheckpoint ? { walletCheckpoint } : {}),
      matchStats: stats.matchStats,
      matchHistory: stats.matchHistory,
    });
  });

  app.post('/api/users/payout-accounts', async (req, res) => {
    const user = await resolveSessionUser(req, res);
    if (!user) return;

    const { preferredMethod, telebirr, cbe } = req.body as {
      preferredMethod?: 'Telebirr' | 'CBE';
      telebirr?: { phoneNumber?: string; accountHolderName?: string };
      cbe?: { accountNumber?: string; accountHolderName?: string };
    };

    const method: 'Telebirr' | 'CBE' = preferredMethod === 'CBE' ? 'CBE' : 'Telebirr';

    let nextTelebirr = user.payoutSettings?.telebirr;
    if (telebirr && (telebirr.phoneNumber?.trim() || telebirr.accountHolderName?.trim())) {
      const normalizedPhone = store.normalizePhone(telebirr.phoneNumber ?? '');
      if (!normalizedPhone) {
        res.status(400).json({ error: 'Please enter a valid Telebirr phone number.' });
        return;
      }
      if (user.phoneNumber && normalizedPhone !== user.phoneNumber) {
        res.status(400).json({
          error: `Telebirr phone number must match your registered account phone number (${user.phoneNumber}).`,
        });
        return;
      }
      const holder = (telebirr.accountHolderName ?? '').trim().slice(0, 60);
      if (holder.length < 3) {
        res.status(400).json({
          error: 'Please enter your full name matching your Telebirr account (at least 3 characters).',
        });
        return;
      }
      nextTelebirr = {
        phoneNumber: normalizedPhone,
        accountHolderName: holder,
      };
    }

    let nextCbe = user.payoutSettings?.cbe;
    if (cbe && (cbe.accountNumber?.trim() || cbe.accountHolderName?.trim())) {
      const cleanAccount = (cbe.accountNumber ?? '').replace(/[\s-]+/g, '').trim();
      if (!/^\d{8,20}$/.test(cleanAccount)) {
        res.status(400).json({
          error: 'Please enter a valid CBE account number (8 to 20 digits).',
        });
        return;
      }
      const holder = (cbe.accountHolderName ?? '').trim().slice(0, 60);
      if (holder.length < 3) {
        res.status(400).json({
          error: 'Please enter your full name matching your CBE bank account (at least 3 characters).',
        });
        return;
      }
      nextCbe = {
        accountNumber: cleanAccount,
        accountHolderName: holder,
      };
    }

    if (method === 'Telebirr' && !nextTelebirr) {
      res.status(400).json({
        error: 'Please fill in your Telebirr phone number and matching account holder name.',
      });
      return;
    }
    if (method === 'CBE' && !nextCbe) {
      res.status(400).json({
        error: 'Please fill in your CBE account number and matching account holder full name.',
      });
      return;
    }

    user.payoutSettings = {
      preferredMethod: method,
      ...(nextTelebirr ? { telebirr: nextTelebirr } : {}),
      ...(nextCbe ? { cbe: nextCbe } : {}),
    };
    store.bumpUserRev(user);
    store.scheduleSnapshotSave();

    if (isRtdbTrackedUser(user)) {
      await patchUserFieldsInRtdb(user.id, {
        payoutSettings: user.payoutSettings,
        rev: user.rev,
      });
    }

    broadcastLobbyState();
    broadcastAdminDashboard();
    const walletCheckpoint = attachCheckpointHeader(res, user.id);
    res.json({ user, ...(walletCheckpoint ? { walletCheckpoint } : {}) });
  });

  app.post('/api/users/favorites/toggle', async (req, res) => {
    const user = await resolveSessionUser(req, res);
    if (!user) return;
    const body = (req.body ?? {}) as {
      targetUserId?: string;
      displayName?: string;
      handle?: string;
      telegramUsername?: string;
    };
    const targetUserId = typeof body.targetUserId === 'string' ? body.targetUserId.trim().slice(0, 128) : '';
    if (
      !targetUserId ||
      targetUserId === user.id ||
      targetUserId === 'bot_club' ||
      targetUserId === 'addis_club_bot' ||
      targetUserId === 'usr_admin'
    ) {
      res.status(400).json({ error: 'Valid target player ID is required.' });
      return;
    }

    const knownTarget = store.users.get(targetUserId);
    const displayName =
      (typeof body.displayName === 'string' && body.displayName.trim().slice(0, 60)) ||
      knownTarget?.displayName ||
      'Player';
    const rawHandle =
      (typeof body.handle === 'string' && body.handle.trim().slice(0, 40)) ||
      knownTarget?.handle ||
      '@player';
    const handle = rawHandle.startsWith('@') ? rawHandle : `@${rawHandle}`;
    const rawTgUsername =
      (typeof body.telegramUsername === 'string' && body.telegramUsername.trim().replace(/^@+/, '').slice(0, 32)) ||
      knownTarget?.telegramUsername;

    const entry: FavoritePlayerEntry = {
      userId: targetUserId,
      displayName,
      handle,
      ...(rawTgUsername ? { telegramUsername: rawTgUsername } : {}),
      addedAt: Date.now(),
    };

    let favorites = store.toggleFavoritePlayer(user.id, entry);
    if (isRtdbTrackedUser(user) && isRtdbBridgeReady()) {
      const rtdbFavs = await toggleFavoritePlayerInRtdbServer(user.id, entry).catch(() => null);
      if (rtdbFavs) {
        user.favorites = rtdbFavs;
        favorites = rtdbFavs;
        store.scheduleSnapshotSave();
      }
    }

    const walletCheckpoint = attachCheckpointHeader(res, user.id);
    res.json({
      user,
      favorites,
      ...(walletCheckpoint ? { walletCheckpoint } : {}),
    });
  });

  app.get('/api/players/search', async (req, res) => {
    const qRaw = typeof req.query.q === 'string' ? req.query.q : '';
    const normalized = qRaw.trim().replace(/^@+/, '').toLowerCase();
    if (!normalized) {
      res.json({ players: [] });
      return;
    }

    const token = extractBearerToken(req);
    const checkpointToken = getRequestCheckpoint(req);
    const caller = await resolveUserByToken(token, checkpointToken).catch(() => null);
    const excludeUserId = caller?.id;

    const merged = new Map<
      string,
      Pick<
        UserProfile,
        'id' | 'displayName' | 'handle' | 'telegramUsername' | 'currentTier' | 'balanceETB' | 'online' | 'status'
      >
    >();

    if (isRtdbBridgeReady()) {
      const rtdbPlayers = await searchPlayersInRtdbServer(qRaw, excludeUserId).catch(() => []);
      for (const p of rtdbPlayers) {
        const localUser = store.users.get(p.id);
        merged.set(p.id, {
          ...p,
          online: Boolean(
            p.online ||
              hasActiveUserSocket(p.id) ||
              (localUser && store.isUserActivelyOnline(localUser, hasActiveUserSocket))
          ),
        });
      }
    }

    for (const u of store.users.values()) {
      if (u.id === excludeUserId || u.isBot || u.isAdmin || u.status !== 'active') continue;
      const matches =
        u.displayName.toLowerCase().includes(normalized) ||
        u.handle.replace(/^@+/, '').toLowerCase().includes(normalized) ||
        (u.telegramUsername ? u.telegramUsername.toLowerCase().includes(normalized) : false) ||
        (u.telegramId ? u.telegramId.toLowerCase().includes(normalized) : false);
      if (!matches) continue;
      const prev = merged.get(u.id);
      merged.set(u.id, {
        id: u.id,
        displayName: prev?.displayName ?? u.displayName,
        handle: prev?.handle ?? u.handle,
        ...((prev?.telegramUsername ?? u.telegramUsername)
          ? { telegramUsername: prev?.telegramUsername ?? u.telegramUsername }
          : {}),
        currentTier: prev?.currentTier ?? u.currentTier,
        balanceETB: prev?.balanceETB ?? u.balanceETB,
        online: Boolean(prev?.online || store.isUserActivelyOnline(u, hasActiveUserSocket)),
        status: 'active',
      });
    }

    const players = Array.from(merged.values())
      .sort((a, b) => {
        if (a.online !== b.online) return a.online ? -1 : 1;
        return a.displayName.localeCompare(b.displayName);
      })
      .slice(0, 25);

    res.json({ players });
  });

  // --- Atomic Stake Lock & Match Settlement (Authenticated, Idempotent) ---
  app.post('/api/matches/stake-lock', async (req, res) => {
    const user = await resolveSessionUser(req, res);
    if (!user) return;
    await syncServerConfigFromFirebase();

    const body = (req.body ?? {}) as {
      matchId?: string;
      stakeETB?: number;
      opponentName?: string;
    };
    const matchId = typeof body.matchId === 'string' ? body.matchId.trim().slice(0, 80) : '';
    const stakeETB = Number(body.stakeETB);
    const opponentName =
      typeof body.opponentName === 'string' && body.opponentName.trim().length > 0
        ? body.opponentName.trim().slice(0, 60)
        : 'Addis Club Bot';

    if (!matchId || !/^[a-zA-Z0-9_-]{4,80}$/.test(matchId)) {
      res.status(400).json({ error: 'Valid matchId is required.' });
      return;
    }

    const serverMatch = store.matches.get(matchId);
    if (serverMatch) {
      if (!getSeatColorForUser(serverMatch, user.id)) {
        res.status(403).json({ error: 'Not a participant in this match.' });
        return;
      }
      const serverSeatOrder = getActiveSeatOrder(serverMatch);
      const serverHasBot = serverSeatOrder.some((c) => Boolean(serverMatch.players[c]?.isBot));
      if (serverMatch.stakeETB <= 0 || serverHasBot) {
        const finalUser = store.users.get(user.id) ?? user;
        const walletCheckpoint = attachCheckpointHeader(res, finalUser.id);
        res.json({
          user: finalUser,
          ...(walletCheckpoint ? { walletCheckpoint } : {}),
          ledger: store.getUserLedger(user.id),
          locked: false,
          duplicate: true,
        });
        return;
      }
      if (user.authProvider === 'telegram' && shouldRequireRtdbForTelegram() && !isRtdbBridgeReady()) {
        res.status(503).json({
          error: 'Firebase Realtime Database credentials are not configured on the server.',
        });
        return;
      }
      if (isRtdbTrackedUser(user) && isRtdbBridgeReady()) {
        const result = await serializeMatchRtdbOp(
          `${matchId}:${user.id}`,
          async () =>
            lockMatchStakeAtomicallyInRtdb({
              uid: user.id,
              matchId,
              stakeETB: serverMatch.stakeETB,
              opponentName,
            }),
          user.id
        );
        const finalUser =
          (result.user ? reconcileUserInStore(result.user, result.ledgerEntry) : null) ??
          store.users.get(user.id) ??
          user;
        if (!result.ok && !result.duplicate && user.authProvider === 'telegram') {
          const isBalanceErr = result.errorReason === 'insufficient_balance';
          res.status(isBalanceErr ? 400 : 503).json({
            error: isBalanceErr
              ? 'Insufficient available balance to lock match stake.'
              : 'Unable to persist match stake lock in Firebase Realtime Database.',
            user: finalUser,
            ledger: store.getUserLedger(user.id),
          });
          return;
        }
        if (result.ok || result.duplicate) {
          store.markMatchStakeLocked(matchId, user.id);
          store.flushSnapshotSync();
          const walletCheckpoint = attachCheckpointHeader(res, finalUser.id);
          res.json({
            user: finalUser,
            ...(walletCheckpoint ? { walletCheckpoint } : {}),
            ledger: store.getUserLedger(user.id),
            locked: result.locked,
            duplicate: result.duplicate,
          });
          return;
        }
      }
      const finalUser = store.users.get(user.id) ?? user;
      const walletCheckpoint = attachCheckpointHeader(res, finalUser.id);
      res.json({
        user: finalUser,
        ...(walletCheckpoint ? { walletCheckpoint } : {}),
        ledger: store.getUserLedger(user.id),
        locked: false,
        duplicate: true,
      });
      return;
    }

    let effectiveStakeETB = stakeETB;
    if (isRtdbBridgeReady()) {
      const rtdbMatch = await fetchRtdbMatchRawServer(matchId);
      if (rtdbMatch) {
        const players = (rtdbMatch.players ?? {}) as Record<
          string,
          { userId?: string } | undefined
        >;
        const isParticipant = ALL_SEAT_COLORS.some(
          (c) => String(players[c]?.userId ?? '') === user.id
        );
        if (!isParticipant) {
          res.status(403).json({ error: 'Not a participant in this match.' });
          return;
        }
        if (rtdbMatch.phase === 'FINISHED') {
          res.status(400).json({ error: 'Match is already finished.' });
          return;
        }
        const rtdbStake = Number(rtdbMatch.stakeETB);
        if (Number.isFinite(rtdbStake) && rtdbStake > 0) {
          effectiveStakeETB = rtdbStake;
        }
      } else if (!Number.isFinite(effectiveStakeETB) || effectiveStakeETB <= 0 || !store.config.stakeTiers.includes(effectiveStakeETB)) {
        res.status(400).json({ error: 'Invalid match stake tier.' });
        return;
      }
    } else if (!Number.isFinite(effectiveStakeETB) || effectiveStakeETB <= 0 || !store.config.stakeTiers.includes(effectiveStakeETB)) {
      res.status(400).json({ error: 'Invalid match stake tier.' });
      return;
    }

    if (user.authProvider === 'telegram' && shouldRequireRtdbForTelegram() && !isRtdbBridgeReady()) {
      res.status(503).json({
        error: 'Firebase Realtime Database credentials are not configured on the server.',
      });
      return;
    }

    if (isRtdbTrackedUser(user) && isRtdbBridgeReady()) {
      if (user.authProvider !== 'telegram') {
        await syncServerUserStateToRtdb(user).catch(() => false);
      }
      const result = await serializeMatchRtdbOp(
        `${matchId}:${user.id}`,
        async () =>
          lockMatchStakeAtomicallyInRtdb({
            uid: user.id,
            matchId,
            stakeETB: effectiveStakeETB,
            opponentName,
          }),
        user.id
      );
      const finalUser =
        (result.user ? reconcileUserInStore(result.user, result.ledgerEntry) : null) ??
        store.users.get(user.id) ??
        user;
      if (!result.ok && !result.duplicate) {
        if (user.authProvider === 'telegram' || result.errorReason === 'insufficient_balance') {
          const isBalanceErr = result.errorReason === 'insufficient_balance';
          res.status(isBalanceErr ? 400 : 503).json({
            error: isBalanceErr
              ? 'Insufficient available balance to lock match stake.'
              : 'Unable to persist match stake lock in Firebase Realtime Database.',
            user: finalUser,
            ledger: store.getUserLedger(user.id),
          });
          return;
        }
      } else {
        store.markMatchStakeLocked(matchId, user.id);
        store.flushSnapshotSync();
        broadcastLobbyState();
        const walletCheckpoint = attachCheckpointHeader(res, finalUser.id);
        res.json({
          user: finalUser,
          ...(walletCheckpoint ? { walletCheckpoint } : {}),
          ledger: store.getUserLedger(user.id),
          locked: result.locked,
          duplicate: result.duplicate,
        });
        return;
      }
    }

    const memResult = store.lockMatchStakeForUser({
      userId: user.id,
      matchId,
      stakeETB: effectiveStakeETB,
      opponentName,
    });
    if (!memResult.locked && !memResult.duplicate) {
      res.status(400).json({ error: 'Insufficient available balance to lock match stake.' });
      return;
    }
    broadcastLobbyState();
    const finalUser = store.users.get(user.id) ?? user;
    const walletCheckpoint = attachCheckpointHeader(res, finalUser.id);
    res.json({
      user: finalUser,
      ...(walletCheckpoint ? { walletCheckpoint } : {}),
      ledger: store.getUserLedger(user.id),
      locked: memResult.locked,
      duplicate: memResult.duplicate,
    });
  });

  app.post('/api/matches/settle', async (req, res) => {
    const user = await resolveSessionUser(req, res);
    if (!user) return;
    await syncServerConfigFromFirebase();

    const body = (req.body ?? {}) as {
      matchId?: string;
      stakeETB?: number;
      won?: boolean;
      opponentName?: string;
      winnerColor?: PlayerSeatColor;
      finishReason?: 'home' | 'forfeit' | 'disconnect_timeout';
    };
    const matchId = typeof body.matchId === 'string' ? body.matchId.trim().slice(0, 80) : '';
    if (!matchId || !/^[a-zA-Z0-9_-]{4,80}$/.test(matchId)) {
      res.status(400).json({ error: 'Valid matchId is required.' });
      return;
    }

    let stakeETB = Number(body.stakeETB);
    let won = Boolean(body.won);
    let playerCount: PlayerCountOption = 2;
    let opponentName =
      typeof body.opponentName === 'string' && body.opponentName.trim().length > 0
        ? body.opponentName.trim().slice(0, 60)
        : 'Addis Club Bot';
    let winnerColor: PlayerSeatColor =
      body.winnerColor === 'red' ||
      body.winnerColor === 'green' ||
      body.winnerColor === 'yellow' ||
      body.winnerColor === 'blue'
        ? body.winnerColor
        : 'red';
    let finishReason: 'home' | 'forfeit' | 'disconnect_timeout' | undefined =
      body.finishReason === 'home' ||
      body.finishReason === 'forfeit' ||
      body.finishReason === 'disconnect_timeout'
        ? body.finishReason
        : undefined;
    let winnerName = won ? user.displayName : opponentName;

    let opponentUserId: string | undefined;

    const serverMatch = store.matches.get(matchId);
    if (serverMatch) {
      const seatColor = getSeatColorForUser(serverMatch, user.id);
      if (!seatColor) {
        res.status(403).json({ error: 'Not a participant in this match.' });
        return;
      }
      if (serverMatch.phase !== 'FINISHED' || !serverMatch.winner) {
        res.status(400).json({ error: 'Match is not finished yet.' });
        return;
      }
      const seatOrder = getActiveSeatOrder(serverMatch);
      const hasBot = seatOrder.some((c) => Boolean(serverMatch.players[c]?.isBot));
      if (serverMatch.stakeETB <= 0 || hasBot) {
        const finalUser = store.users.get(user.id) ?? user;
        const walletCheckpoint = attachCheckpointHeader(res, finalUser.id);
        res.json({
          user: finalUser,
          ...(walletCheckpoint ? { walletCheckpoint } : {}),
          ledger: store.getUserLedger(user.id),
          settled: false,
          duplicate: true,
        });
        return;
      }
      playerCount = seatOrder.length === 4 ? 4 : seatOrder.length === 3 ? 3 : 2;
      const otherSeats = seatOrder
        .filter((c) => c !== seatColor)
        .map((c) => serverMatch.players[c])
        .filter((s): s is NonNullable<typeof s> => Boolean(s));
      stakeETB = serverMatch.stakeETB;
      winnerColor = serverMatch.winner;
      won = serverMatch.winner === seatColor;
      const oppSeat = otherSeats[0];
      opponentUserId =
        otherSeats.length === 1 && oppSeat?.userId && !oppSeat.isBot ? oppSeat.userId : undefined;
      opponentName =
        otherSeats.map((s) => s.displayName).join(', ') || opponentName;
      winnerName = serverMatch.players[serverMatch.winner]?.displayName ?? winnerName;
      finishReason = serverMatch.finishReason;
    } else if (isRtdbBridgeReady()) {
      const rtdbMatch = await fetchRtdbMatchRawServer(matchId);
      if (rtdbMatch) {
        const players = (rtdbMatch.players ?? {}) as Record<
          string,
          { userId?: string; displayName?: string; isBot?: boolean } | undefined
        >;
        const presentColors = ALL_SEAT_COLORS.filter((c) => Boolean(players[c]?.userId));
        const seatColor =
          presentColors.find((c) => String(players[c]?.userId ?? '') === user.id) ?? null;
        if (!seatColor) {
          res.status(403).json({ error: 'Not a participant in this match.' });
          return;
        }
        const rawRtdbWinner = rtdbMatch.winner;
        const rtdbWinner: PlayerSeatColor | null =
          rawRtdbWinner === 'red' ||
          rawRtdbWinner === 'green' ||
          rawRtdbWinner === 'yellow' ||
          rawRtdbWinner === 'blue'
            ? rawRtdbWinner
            : null;
        if (rtdbMatch.phase !== 'FINISHED' || !rtdbWinner) {
          res.status(400).json({ error: 'Match is not finished yet.' });
          return;
        }
        playerCount = presentColors.length === 4 ? 4 : presentColors.length === 3 ? 3 : 2;
        const otherColors = presentColors.filter((c) => c !== seatColor);
        const primaryOppColor = otherColors[0] ?? (seatColor === 'red' ? 'yellow' : 'red');
        stakeETB = Number(rtdbMatch.stakeETB ?? stakeETB);
        winnerColor = rtdbWinner;
        won = rtdbWinner === seatColor;
        const oppUidRaw = String(players[primaryOppColor]?.userId ?? '');
        if (otherColors.length === 1 && oppUidRaw && !players[primaryOppColor]?.isBot && oppUidRaw !== 'bot_club') {
          opponentUserId = oppUidRaw;
        }
        opponentName =
          otherColors
            .map((c) => String(players[c]?.displayName ?? '').trim())
            .filter(Boolean)
            .join(', ')
            .slice(0, 60) || opponentName;
        winnerName = String(players[rtdbWinner]?.displayName ?? winnerName).slice(0, 60);
        finishReason =
          rtdbMatch.finishReason === 'home' ||
          rtdbMatch.finishReason === 'forfeit' ||
          rtdbMatch.finishReason === 'disconnect_timeout'
            ? rtdbMatch.finishReason
            : finishReason;
      } else if (!Number.isFinite(stakeETB) || !store.config.stakeTiers.includes(stakeETB)) {
        res.status(400).json({ error: 'Invalid match stake tier.' });
        return;
      }
    } else if (!Number.isFinite(stakeETB) || !store.config.stakeTiers.includes(stakeETB)) {
      res.status(400).json({ error: 'Invalid match stake tier.' });
      return;
    }

    const economics = calculateMatchEconomics(stakeETB, store.config.commissionRate, playerCount);

    if (user.authProvider === 'telegram' && shouldRequireRtdbForTelegram() && !isRtdbBridgeReady()) {
      res.status(503).json({
        error: 'Firebase Realtime Database persistence is required to settle matches.',
        settled: false,
        duplicate: false,
      });
      return;
    }

    if (isRtdbTrackedUser(user) && isRtdbBridgeReady()) {
      const result = await serializeMatchRtdbOp(
        `${matchId}:${user.id}`,
        async () =>
          settleMatchAtomicallyInRtdb({
            uid: user.id,
            matchId,
            stakeETB: economics.stakeETB,
            playerCount,
            poolETB: economics.poolETB,
            won,
            payoutETB: won ? economics.winnerPayoutETB : 0,
            commissionETB: economics.commissionETB,
            commissionRate: economics.commissionRate,
            ...(opponentUserId ? { opponentUserId } : {}),
            opponentName,
            winnerName,
            winnerColor,
            finishReason,
          }),
        user.id
      );

      const finalUser =
        (result.user ? reconcileUserInStore(result.user, result.ledgerEntry) : null) ??
        store.users.get(user.id) ??
        user;

      if (!result.ok && !result.duplicate) {
        if (user.authProvider === 'telegram' || result.errorReason === 'insufficient_balance') {
          const isBalanceErr = result.errorReason === 'insufficient_balance';
          res.status(isBalanceErr ? 400 : 503).json({
            error: isBalanceErr
              ? 'Insufficient balance to settle match stake.'
              : 'Unable to save match result to Firebase Realtime Database. Retrying...',
            user: finalUser,
            ledger: store.getUserLedger(user.id),
            settled: false,
            duplicate: false,
          });
          return;
        }
      } else {
        store.markMatchSettled(matchId, user.id);

        if (!serverMatch && result.settled) {
          store.totalCommissionEarnedETB =
            Math.round((store.totalCommissionEarnedETB + economics.commissionETB) * 100) / 100;
          store.completedMatchesCount += 1;
          if (!store.recentMatches.some((rm) => rm.id === matchId)) {
            store.recentMatches.unshift({
              id: matchId,
              playerCount,
              stakeETB: economics.stakeETB,
              poolETB: economics.poolETB,
              commissionETB: economics.commissionETB,
              winnerName,
              winnerColor,
              endedAt: Date.now(),
            });
          }
        }
        store.flushSnapshotSync();

        broadcastLobbyState();
        broadcastAdminDashboard();
        const walletCheckpoint = attachCheckpointHeader(res, finalUser.id);
        res.json({
          user: finalUser,
          ...(walletCheckpoint ? { walletCheckpoint } : {}),
          ledger: store.getUserLedger(user.id),
          settled: result.settled,
          duplicate: result.duplicate,
        });
        return;
      }
    }

    const memOutcome = serverMatch
      ? {
          settled: false,
          duplicate: true,
        }
      : store.settleSinglePlayerMatch({
          userId: user.id,
          matchId,
          stakeETB: economics.stakeETB,
          playerCount,
          won,
          opponentName,
          winnerName,
          winnerColor,
          finishReason,
        });

    store.flushSnapshotSync();
    broadcastLobbyState();
    broadcastAdminDashboard();
    const finalUser = store.users.get(user.id) ?? user;
    const walletCheckpoint = attachCheckpointHeader(res, finalUser.id);
    res.json({
      user: finalUser,
      ...(walletCheckpoint ? { walletCheckpoint } : {}),
      ledger: store.getUserLedger(user.id),
      settled: memOutcome.settled,
      duplicate: memOutcome.duplicate,
    });
  });

  // --- Match State & Action REST Fallbacks (Authenticated) ---
  app.get('/api/matches/active', async (req, res) => {
    const user = await resolveSessionUser(req, res);
    if (!user) return;
    const activeMatch = store.getActiveMatchForUser(user.id);
    res.json({ match: activeMatch });
  });

  app.get('/api/matches/:matchId', async (req, res) => {
    const user = await resolveSessionUser(req, res);
    if (!user) return;
    const match = store.matches.get(req.params.matchId);
    if (!match) {
      res.status(404).json({ error: 'Match not found.' });
      return;
    }
    if (!getSeatColorForUser(match, user.id)) {
      res.status(403).json({ error: 'Not a participant in this match.' });
      return;
    }
    res.json({ match });
  });

  app.post('/api/matches/:matchId/roll', async (req, res) => {
    const user = await resolveSessionUser(req, res);
    if (!user) return;
    const match = store.matches.get(req.params.matchId);
    if (!match) {
      res.status(404).json({ error: 'Match not found.' });
      return;
    }
    const color = getSeatColorForUser(match, user.id);
    if (!color) {
      res.status(403).json({ error: 'Not a participant in this match.' });
      return;
    }
    if (match.phase !== 'ROLL' || match.currentTurn !== color) {
      res.json({ match, applied: false });
      return;
    }
    const applied = performServerRoll(match, color);
    res.json({ match, applied });
  });

  app.post('/api/matches/:matchId/move', async (req, res) => {
    const user = await resolveSessionUser(req, res);
    if (!user) return;
    const match = store.matches.get(req.params.matchId);
    const { tokenIndex } = req.body as { tokenIndex?: number };
    if (!match) {
      res.status(404).json({ error: 'Match not found.' });
      return;
    }
    const color = getSeatColorForUser(match, user.id);
    if (!color) {
      res.status(403).json({ error: 'Not a participant in this match.' });
      return;
    }
    const idx = Number(tokenIndex);
    if (match.phase !== 'MOVE' || match.currentTurn !== color || !match.legalTokenIndices.includes(idx)) {
      res.json({ match, applied: false });
      return;
    }
    const applied = performServerMove(match, color, idx);
    res.json({ match, applied });
  });

  app.post('/api/matches/:matchId/forfeit', async (req, res) => {
    const user = await resolveSessionUser(req, res);
    if (!user) return;
    const match = store.matches.get(req.params.matchId);
    if (!match) {
      res.status(404).json({ error: 'Match not found.' });
      return;
    }
    const color = getSeatColorForUser(match, user.id);
    if (!color) {
      res.status(403).json({ error: 'Not a participant in this match.' });
      return;
    }
    if (match.phase !== 'FINISHED') {
      handleSeatEliminationOrForfeit(match, color, 'forfeit');
    }
    await awaitPendingUserRtdbOps(user.id);
    const finalUser = store.users.get(user.id) ?? user;
    const walletCheckpoint = attachCheckpointHeader(res, finalUser.id);
    res.json({
      match,
      user: finalUser,
      ...(walletCheckpoint ? { walletCheckpoint } : {}),
      ledger: store.getUserLedger(user.id),
    });
  });

  // --- 3-Player & 4-Player Tables (Quick Join & Private Search/Invite) ---
  app.get('/api/tables/state', async (req, res) => {
    const user = await resolveSessionUser(req, res);
    if (!user) return;
    const activeTable = store.getActiveTableForUser(user.id);
    const allPublic = store.getPublicWaitingTables();
    const publicTables = allPublic.filter((t) => t.stakeETB === user.currentTier);
    const invites = store.getPendingTableInvitesForUser(user.id);
    res.json({
      activeTable,
      publicTables,
      allPublicTables: allPublic,
      invites,
    });
  });

  app.post('/api/tables/quick-join', async (req, res) => {
    const user = await resolveSessionUser(req, res);
    if (!user) return;
    await syncServerConfigFromFirebase(true);
    const body = (req.body ?? {}) as { playerCount?: number; stakeETB?: number };
    const outcome = handleQuickJoinTable(user, body.playerCount, body.stakeETB);
    if (!outcome.ok) {
      res.status(400).json({ error: outcome.error || 'Could not join table.' });
      return;
    }
    res.json({
      activeTable: outcome.table ?? null,
      match: outcome.match ?? null,
      publicTables: store.getPublicWaitingTables(user.currentTier),
      allPublicTables: store.getPublicWaitingTables(),
    });
  });

  app.post('/api/tables/private', async (req, res) => {
    const user = await resolveSessionUser(req, res);
    if (!user) return;
    await syncServerConfigFromFirebase(true);
    const body = (req.body ?? {}) as { playerCount?: number; stakeETB?: number };
    const outcome = handleCreatePrivateTable(user, body.playerCount, body.stakeETB);
    if (!outcome.ok) {
      res.status(400).json({ error: outcome.error || 'Could not create private table.' });
      return;
    }
    res.json({
      activeTable: outcome.table ?? null,
    });
  });

  app.post('/api/tables/:tableId/invite', async (req, res) => {
    const user = await resolveSessionUser(req, res);
    if (!user) return;
    const body = (req.body ?? {}) as { targetUserId?: string };
    const targetUserId = typeof body.targetUserId === 'string' ? body.targetUserId.trim() : '';
    if (!targetUserId) {
      res.status(400).json({ error: 'targetUserId is required.' });
      return;
    }
    const outcome = handleInvitePlayerToTable(user, req.params.tableId, targetUserId);
    if (!outcome.ok) {
      res.status(400).json({ error: outcome.error || 'Could not invite player.' });
      return;
    }
    res.json({
      invite: outcome.invite,
      activeTable: outcome.table ?? store.getActiveTableForUser(user.id),
    });
  });

  app.post('/api/tables/invites/:inviteId/respond', async (req, res) => {
    const user = await resolveSessionUser(req, res);
    if (!user) return;
    const body = (req.body ?? {}) as { accept?: boolean };
    const outcome = handleRespondToTableInvite(user, req.params.inviteId, Boolean(body.accept));
    if (!outcome.ok) {
      res.status(400).json({ error: outcome.error || 'Could not respond to table invitation.' });
      return;
    }
    res.json({
      activeTable: outcome.table ?? null,
      match: outcome.match ?? null,
      invites: store.getPendingTableInvitesForUser(user.id),
    });
  });

  app.post('/api/tables/:tableId/leave', async (req, res) => {
    const user = await resolveSessionUser(req, res);
    if (!user) return;
    const left = leaveWaitingTableForUser(user, req.params.tableId);
    if (left) {
      broadcastTablesState();
    }
    res.json({
      left,
      activeTable: store.getActiveTableForUser(user.id),
      publicTables: store.getPublicWaitingTables(user.currentTier),
    });
  });

  const isTransactionRefUsed = (rawCode: string, excludeDepositId?: string): boolean => {
    const normalized = normalizeTransactionRef(rawCode);
    const compact = compactTransactionRef(rawCode);
    if (!compact || normalized === 'UNREADABLE') return false;

    if (!excludeDepositId) {
      for (const used of store.usedTransactionCodes) {
        if (
          normalizeTransactionRef(used) === normalized ||
          compactTransactionRef(used) === compact
        ) {
          return true;
        }
      }
    }

    if (
      store.smsLogs.some(
        (s) =>
          s.matched &&
          (!excludeDepositId || s.matchedDepositId !== excludeDepositId) &&
          doesSmsRecordMatchRef(s, rawCode)
      )
    ) {
      return true;
    }

    return store.deposits.some(
      (d) =>
        d.id !== excludeDepositId &&
        d.status !== 'Rejected' &&
        (normalizeTransactionRef(d.transactionCode) === normalized ||
          compactTransactionRef(d.transactionCode) === compact)
    );
  };

  const DUPLICATE_TX_ERROR = 'This CBE / Telebirr Transaction ID has already been used.';

  // --- Deposit Cloudinary Upload, OCR & Admin Queue Submission ---
  app.get('/api/deposits/check-ref', async (req, res) => {
    const user = await resolveSessionUser(req, res);
    if (!user) return;
    const rawCode = typeof req.query.code === 'string' ? req.query.code : '';
    const normalizedCode = normalizeTransactionRef(rawCode);
    if (!normalizedCode || normalizedCode.length < 5) {
      res.json({ duplicate: false, normalizedCode });
      return;
    }
    const localDuplicate = isTransactionRefUsed(normalizedCode);
    const rtdbDuplicate = localDuplicate
      ? false
      : await checkTxRefUsedInRtdb(normalizedCode).catch(() => false);
    const duplicate = localDuplicate || rtdbDuplicate;
    res.json({
      duplicate,
      normalizedCode,
      message: duplicate ? DUPLICATE_TX_ERROR : undefined,
    });
  });

  app.post('/api/deposits/upload', async (req, res) => {
    const user = await resolveSessionUser(req, res);
    if (!user) return;
    try {
      const { screenshotDataUrl } = req.body as { screenshotDataUrl?: string };
      if (!screenshotDataUrl || typeof screenshotDataUrl !== 'string') {
        res.status(400).json({ error: 'Payment screenshot image is required.' });
        return;
      }
      const upload = await uploadReceiptToCloudinary(screenshotDataUrl);
      res.json({
        url: upload.url,
        provider: upload.provider,
      });
    } catch (error) {
      const err = error as Error & { statusCode?: number };
      res.status(err.statusCode ?? 500).json({
        error: err.message || 'Failed to upload receipt screenshot.',
      });
    }
  });

  app.post('/api/deposits/analyze', async (req, res) => {
    const user = await resolveSessionUser(req, res);
    if (!user) return;
    try {
      const { screenshotDataUrl } = req.body as { screenshotDataUrl?: string };
      if (!screenshotDataUrl || typeof screenshotDataUrl !== 'string') {
        res.status(400).json({ error: 'Payment screenshot image is required.' });
        return;
      }

      const extraction = await analyzePaymentScreenshot(screenshotDataUrl);
      const duplicateDetected =
        extraction.transactionCode !== 'UNREADABLE' &&
        isTransactionRefUsed(extraction.transactionCode);

      res.json({
        extraction,
        duplicateDetected,
        duplicateMessage: duplicateDetected ? DUPLICATE_TX_ERROR : undefined,
      });
    } catch (error) {
      const err = error as Error & { statusCode?: number };
      res.status(err.statusCode ?? 500).json({
        error: err.message || 'Failed to analyze payment screenshot.',
      });
    }
  });

  app.post('/api/deposits/submit', async (req, res) => {
    const user = await resolveSessionUser(req, res);
    if (!user) return;

    const {
      requestedAmountETB,
      extractedAmountETB,
      transactionCode,
      paymentMethod,
      paymentDetails,
      confidence,
      screenshotDataUrl,
    } = req.body as {
      requestedAmountETB?: number;
      extractedAmountETB?: number | null;
      transactionCode?: string;
      paymentMethod?: string;
      paymentDetails?: string;
      confidence?: 'High' | 'Medium' | 'Low';
      screenshotDataUrl?: string;
    };

    const amount = Math.round(Number(requestedAmountETB) * 100) / 100;
    if (!Number.isFinite(amount) || amount < store.config.minDepositETB) {
      res.status(400).json({
        error: `Minimum deposit is ${store.config.minDepositETB} ETB.`,
      });
      return;
    }
    if (amount > store.config.maxDepositETB) {
      res.status(400).json({
        error: `Maximum deposit is ${store.config.maxDepositETB.toLocaleString()} ETB.`,
      });
      return;
    }

    const normalizedCode = normalizeTransactionRef(transactionCode ?? '');
    if (!normalizedCode || normalizedCode === 'UNREADABLE' || normalizedCode.length < 5) {
      res.status(400).json({
        error: 'Please enter a valid CBE FT Number or Telebirr Transaction Reference ID.',
      });
      return;
    }

    const compactTxKey = compactTransactionRef(normalizedCode) || normalizedCode;
    await serializeTxRefOp(compactTxKey, () =>
      serializeMatchRtdbOp(
        `dep:${user.id}`,
        async () => {
          if (isTransactionRefUsed(normalizedCode)) {
            res.status(409).json({
              error: DUPLICATE_TX_ERROR,
            });
            return;
          }
          if (await checkTxRefUsedInRtdb(normalizedCode).catch(() => false)) {
            res.status(409).json({
              error: DUPLICATE_TX_ERROR,
            });
            return;
          }

          const trimmedScreenshot =
            typeof screenshotDataUrl === 'string' ? screenshotDataUrl.trim() : '';
          let finalScreenshotUrl = '';
          let screenshotProvider: 'cloudinary' | 'inline' | undefined = undefined;

          if (trimmedScreenshot.length > 0) {
            if (!isSafeReceiptReference(trimmedScreenshot)) {
              res.status(400).json({
                error: 'Invalid payment receipt screenshot format (use PNG, JPEG, or WebP).',
              });
              return;
            }

            try {
              const upload = await uploadReceiptToCloudinary(trimmedScreenshot);
              finalScreenshotUrl = upload.url;
              screenshotProvider = upload.provider;
            } catch (error) {
              const err = error as Error & { statusCode?: number };
              res.status(err.statusCode ?? 502).json({
                error: err.message || 'Failed to upload receipt screenshot.',
              });
              return;
            }
          }

          const mismatchFlag =
            typeof extractedAmountETB === 'number' &&
            extractedAmountETB > 0 &&
            Math.abs(extractedAmountETB - amount) > 1;

          if (isRtdbTrackedUser(user)) {
            const isTgUser = user.authProvider === 'telegram';
            if (isTgUser && shouldRequireRtdbForTelegram() && !isRtdbBridgeReady()) {
              res.status(503).json({
                error: 'Firebase Realtime Database credentials are not configured on the server.',
              });
              return;
            }
            if (isRtdbBridgeReady()) {
              const fresh = await fetchRtdbUserAndLedger(user.id).catch(() => null);
              if (!fresh) {
                if (isTgUser && shouldRequireRtdbForTelegram()) {
                  res.status(503).json({
                    error: 'Unable to verify balance with Firebase Realtime Database.',
                  });
                  return;
                }
              } else if (fresh.user) {
                reconcileUserInStore(fresh.user, null);
              }
            }
          }
          const activeUser = store.users.get(user.id) ?? user;
          const prevBalance = activeUser.balanceETB;
          const prevLastDepositAt = activeUser.lastDepositAt;
          const prevRev = activeUser.rev;

          const deposit: DepositRecord = {
            id: `dep_${crypto.randomBytes(5).toString('hex')}`,
            userId: activeUser.id,
            userName: activeUser.displayName,
            userPhone:
              activeUser.phoneNumber ??
              (activeUser.telegramUsername
                ? `@${activeUser.telegramUsername}`
                : activeUser.telegramId
                  ? `tg:${activeUser.telegramId}`
                  : activeUser.handle),
            requestedAmountETB: amount,
            extractedAmountETB: extractedAmountETB ?? null,
            transactionCode: normalizedCode,
            paymentMethod: (paymentMethod ?? 'Telebirr').trim(),
            paymentDetails:
              (paymentDetails ?? '').trim() ||
              (finalScreenshotUrl
                ? 'Uploaded payment receipt screenshot'
                : 'Manual CBE / Telebirr Transaction ID submission'),
            confidence: confidence ?? (finalScreenshotUrl ? 'Medium' : 'High'),
            duplicateDetected: false,
            mismatchFlag,
            screenshotDataUrl: finalScreenshotUrl,
            screenshotProvider,
            status: 'Pending Review',
            createdAt: Date.now(),
            reviewedAt: null,
          };

          const queuedLedgerEntry: LedgerEntry = {
            id: `led_${crypto.randomBytes(4).toString('hex')}`,
            userId: activeUser.id,
            type: 'deposit',
            amountETB: amount,
            description: `Deposit queued for review (${normalizedCode})`,
            status: 'Pending Review',
            createdAt: Date.now(),
          };

          store.deposits.unshift(deposit);
          store.ledger.unshift(queuedLedgerEntry);

          let reverseMatch = store.tryMatchNewDepositWithUnmatchedSms(deposit, {
            rejectIfNotFound: false,
          });

          if (!reverseMatch.matchedSms && !reverseMatch.rejected && isRtdbBridgeReady()) {
            const rtdbMatch = await findAndClaimSmsInRtdbForServerDeposit({
              depositId: deposit.id,
              userId: activeUser.id,
              transactionCode: deposit.transactionCode,
              requestedAmountETB: deposit.requestedAmountETB,
              paymentMethod: deposit.paymentMethod,
            }).catch(() => null);

            if (rtdbMatch?.duplicate) {
              const reason = rtdbMatch.mismatchReason ?? DUPLICATE_TX_ERROR;
              deposit.status = 'Rejected';
              deposit.duplicateDetected = true;
              deposit.mismatchFlag = true;
              deposit.reviewedAt = Date.now();
              deposit.adminNote = reason.slice(0, 240);
              store.ledger.unshift({
                id: `led_${crypto.randomBytes(4).toString('hex')}`,
                userId: activeUser.id,
                type: 'deposit',
                amountETB: 0,
                description: `Deposit rejected (${deposit.transactionCode}): ${reason}`.slice(0, 240),
                status: 'Rejected',
                createdAt: Date.now(),
              });
              reverseMatch = {
                matchedSms: null,
                creditedUser: null,
                rejected: true,
                duplicate: true,
                mismatchReason: reason,
              };
            } else if (rtdbMatch?.rejected) {
              const reason = rtdbMatch.mismatchReason ?? 'SMS details mismatch.';
              deposit.status = 'Rejected';
              deposit.mismatchFlag = true;
              deposit.reviewedAt = Date.now();
              deposit.adminNote = reason.slice(0, 240);
              store.usedTransactionCodes.delete(normalizedCode);
              store.usedTransactionCodes.delete(compactTransactionRef(normalizedCode));
              store.ledger.unshift({
                id: `led_${crypto.randomBytes(4).toString('hex')}`,
                userId: activeUser.id,
                type: 'deposit',
                amountETB: 0,
                description: `Deposit rejected (${deposit.transactionCode}): ${reason}`.slice(0, 240),
                status: 'Rejected',
                createdAt: Date.now(),
              });
              reverseMatch = {
                matchedSms: null,
                creditedUser: null,
                rejected: true,
                mismatchReason: reason,
              };
            } else if (rtdbMatch?.matched && rtdbMatch.matchedSms) {
              const matchedSms = rtdbMatch.matchedSms;
              const displayChannel = matchedSms.channel === 'Unknown' ? 'Bank' : matchedSms.channel;
              deposit.status = 'Verified';
              deposit.mismatchFlag = false;
              deposit.reviewedAt = Date.now();
              deposit.adminNote = `Auto-approved via ${displayChannel} SMS (${matchedSms.referenceId || deposit.transactionCode})`;
              store.usedTransactionCodes.add(normalizedCode);
              store.usedTransactionCodes.add(compactTransactionRef(normalizedCode));

              activeUser.balanceETB =
                Math.round((activeUser.balanceETB + deposit.requestedAmountETB) * 100) / 100;
              activeUser.lastDepositAt = Date.now();
              store.bumpUserRev(activeUser);
              store.ledger.unshift({
                id: `led_${crypto.randomBytes(4).toString('hex')}`,
                userId: activeUser.id,
                type: 'deposit',
                amountETB: deposit.requestedAmountETB,
                description: `Auto-verified deposit via ${displayChannel} SMS (${matchedSms.referenceId || deposit.transactionCode}) · 2h cooldown started`,
                status: 'Verified',
                createdAt: Date.now(),
              });
              for (const s of store.smsLogs) {
                if (doesSmsRecordMatchRef(s, deposit.transactionCode)) {
                  s.matched = true;
                  s.matchedDepositId = deposit.id;
                }
              }
              reverseMatch = {
                matchedSms,
                creditedUser: activeUser,
              };
            }
          }

          if (!reverseMatch.matchedSms && !reverseMatch.rejected) {
            deposit.status = 'Rejected';
            deposit.mismatchFlag = true;
            deposit.reviewedAt = Date.now();
            deposit.adminNote = NOT_FOUND_SMS_REASON;
            store.usedTransactionCodes.delete(normalizedCode);
            store.usedTransactionCodes.delete(compactTransactionRef(normalizedCode));
            store.ledger.unshift({
              id: `led_${crypto.randomBytes(4).toString('hex')}`,
              userId: activeUser.id,
              type: 'deposit',
              amountETB: 0,
              description: `Deposit rejected (${deposit.transactionCode}): ${NOT_FOUND_SMS_REASON}`.slice(
                0,
                240
              ),
              status: 'Rejected',
              createdAt: Date.now(),
            });
            reverseMatch = {
              matchedSms: null,
              creditedUser: null,
              rejected: true,
              notFound: true,
              mismatchReason: NOT_FOUND_SMS_REASON,
            };
          }

          let auditLogEntry = null;
          if (deposit.status === 'Verified') {
            store.usedTransactionCodes.add(normalizedCode);
            store.usedTransactionCodes.add(compactTransactionRef(normalizedCode));
            auditLogEntry = store.recordDepositAuditLog({
              telegramId:
                activeUser.telegramId ?? (activeUser.authProvider === 'telegram' ? activeUser.id : null),
              userId: activeUser.id,
              depositId: deposit.id,
              name: activeUser.displayName,
              amount: deposit.requestedAmountETB,
              transactionId: deposit.transactionCode,
              channel:
                reverseMatch.matchedSms?.channel && reverseMatch.matchedSms.channel !== 'Unknown'
                  ? reverseMatch.matchedSms.channel
                  : deposit.paymentMethod,
              status: 'Verified',
              createdAt: Date.now(),
            });
          } else if (deposit.status === 'Rejected') {
            auditLogEntry = store.recordDepositAuditLog({
              telegramId:
                activeUser.telegramId ?? (activeUser.authProvider === 'telegram' ? activeUser.id : null),
              userId: activeUser.id,
              depositId: deposit.id,
              name: activeUser.displayName,
              amount: deposit.requestedAmountETB,
              transactionId: deposit.transactionCode,
              channel: deposit.paymentMethod,
              status: 'Rejected',
              createdAt: Date.now(),
            });
          }

          if (
            isRtdbBridgeReady() &&
            (!activeUser.isBot && activeUser.id !== 'usr_admin')
          ) {
            const latestLedgerEntry = store.ledger.find((l) => l.userId === activeUser.id) ?? null;
            const persisted = await persistDepositAndAuditInRtdb({
              deposit,
              auditLog: auditLogEntry,
              user: activeUser,
              ledgerEntry: latestLedgerEntry,
            });
            if (!persisted && activeUser.authProvider === 'telegram' && shouldRequireRtdbForTelegram()) {
              activeUser.balanceETB = prevBalance;
              activeUser.lastDepositAt = prevLastDepositAt;
              activeUser.rev = prevRev;
              store.deposits = store.deposits.filter((d) => d.id !== deposit.id);
              store.usedTransactionCodes.delete(normalizedCode);
              store.usedTransactionCodes.delete(compactTransactionRef(normalizedCode));
              res.status(503).json({
                error: 'Unable to save deposit to Firebase Realtime Database. Please retry.',
              });
              return;
            }
          }

          if (reverseMatch.matchedSms && reverseMatch.creditedUser) {
            notifyOrQueueWalletUpdate(
              reverseMatch.creditedUser,
              `Deposit of ${deposit.requestedAmountETB.toLocaleString()} ETB auto-approved via ${reverseMatch.matchedSms.channel} SMS (${deposit.transactionCode}).`,
              {
                deposits: store.getUserDeposits(reverseMatch.creditedUser.id),
                ledger: store.getUserLedger(reverseMatch.creditedUser.id),
              }
            );
            broadcastLobbyState();
          } else if (reverseMatch.rejected) {
            notifyOrQueueWalletUpdate(
              activeUser,
              `Deposit ${deposit.transactionCode} was rejected${reverseMatch.mismatchReason ? `: ${reverseMatch.mismatchReason}` : '.'}`,
              {
                deposits: store.getUserDeposits(activeUser.id),
                ledger: store.getUserLedger(activeUser.id),
              }
            );
          }

          store.flushSnapshotSync();
          broadcastAdminDashboard();
          const walletCheckpoint = attachCheckpointHeader(res, activeUser.id);
          res.status(201).json({
            deposit,
            user: activeUser,
            ...(walletCheckpoint ? { walletCheckpoint } : {}),
            deposits: store.getUserDeposits(activeUser.id),
            ledger: store.getUserLedger(activeUser.id),
            autoMatched: Boolean(reverseMatch.matchedSms),
            rejected: Boolean(reverseMatch.rejected),
            duplicate: Boolean(reverseMatch.duplicate),
            notFound: Boolean(reverseMatch.notFound),
            mismatchReason: reverseMatch.mismatchReason,
          });
        },
        user.id
      )
    );
  });

  app.post('/api/deposits/firebase-notify', async (req, res) => {
    const user = await resolveSessionUser(req, res);
    if (!user) return;
    const body = (req.body ?? {}) as {
      depositId?: string;
      transactionCode?: string;
      firebaseIdToken?: string;
      rejectIfNotFound?: boolean;
    };
    const { depositId, transactionCode, firebaseIdToken } = body;
    const rejectIfNotFound = body.rejectIfNotFound !== false;
    const cleanDepId = String(depositId ?? '').trim();
    if (!cleanDepId || !/^[a-zA-Z0-9_-]+$/.test(cleanDepId)) {
      res.status(400).json({ error: 'Valid depositId is required.' });
      return;
    }

    const localDep = store.deposits.find((d) => d.id === cleanDepId);
    const callerAdminToken =
      (req.headers['x-admin-token'] as string | undefined) ?? extractBearerToken(req);
    const isAdminCaller = Boolean(callerAdminToken && store.isValidAdminToken(callerAdminToken));
    if (localDep && localDep.userId !== user.id && !isAdminCaller) {
      res.status(403).json({ error: 'Forbidden: deposit belongs to another account.' });
      return;
    }

    const rawTxCode = String(transactionCode ?? '').trim();
    const depCompact = rawTxCode ? compactTransactionRef(rawTxCode) : '';
    const extraSmsCandidates: SmsLogRecord[] = [];
    const seenCandidateIds = new Set<string>();
    for (const s of [...pendingFirebaseSmsLogs.values(), ...store.smsLogs]) {
      if (seenCandidateIds.has(s.id)) continue;
      if (!rawTxCode || doesSmsRecordMatchRef(s, rawTxCode)) {
        seenCandidateIds.add(s.id);
        extraSmsCandidates.push(s);
      }
    }

    type NotifyOutcome = {
      matched: boolean;
      rejected?: boolean;
      duplicate?: boolean;
      notFound?: boolean;
      forbidden?: boolean;
      creditedUserId?: string;
      amountETB?: number;
      mismatchReason?: string;
      matchedSms?: SmsLogRecord;
    };

    const outcome: NotifyOutcome | null = await serializeTxRefOp(
      depCompact || cleanDepId,
      async (): Promise<NotifyOutcome | null> => {
        let resOutcome: NotifyOutcome | null = null;
        if (isRtdbBridgeReady()) {
          resOutcome = await reconcileDepositWithUnmatchedSmsInRtdb(cleanDepId, extraSmsCandidates, {
            rejectIfNotFound,
            ...(isAdminCaller ? {} : { expectedUserId: user.id }),
          }).catch(() => null);
        }

        if (!resOutcome && typeof firebaseIdToken === 'string' && firebaseIdToken.trim()) {
          resOutcome = await reconcileDepositWithUserTokenInRtdb({
            depositId: cleanDepId,
            transactionCode: rawTxCode,
            firebaseIdToken: firebaseIdToken.trim(),
            extraSmsCandidates,
            rejectIfNotFound,
          }).catch(() => null);
        }
        return resOutcome;
      }
    );

    if (outcome?.forbidden) {
      res.status(403).json({ error: 'Forbidden: deposit belongs to another account.' });
      return;
    }

    const matched = Boolean(outcome?.matched);
    const rejected = Boolean(outcome?.rejected);
    const duplicate = Boolean(outcome?.duplicate);
    const notFound = Boolean(outcome?.notFound);
    const mismatchReason = outcome?.mismatchReason;

    if (matched) {
      if (depCompact) {
        store.usedTransactionCodes.add(normalizeTransactionRef(rawTxCode));
        store.usedTransactionCodes.add(depCompact);
        for (const s of pendingFirebaseSmsLogs.values()) {
          if (doesSmsRecordMatchRef(s, rawTxCode)) {
            pendingFirebaseSmsLogs.delete(s.id);
          }
        }
        for (const s of store.smsLogs) {
          if (doesSmsRecordMatchRef(s, rawTxCode)) {
            s.matched = true;
            s.matchedDepositId = cleanDepId;
          }
        }
      }
      if (outcome?.creditedUserId) {
        sendToUser(outcome.creditedUserId, 'wallet:updated', {
          notice: `Deposit of ${(outcome.amountETB ?? 0).toLocaleString()} ETB auto-approved via SMS (${rawTxCode}).`,
        });
      }
      broadcastAdminDashboard();
    } else if (rejected) {
      broadcastAdminDashboard();
    } else if (rawTxCode) {
      const candidate = extraSmsCandidates.find(
        (s) => !s.matched && doesSmsRecordMatchRef(s, rawTxCode)
      );
      if (candidate) {
        for (const client of clients) {
          if (client.isAdmin) {
            sendWs(client.ws, 'sms:received', candidate);
          }
        }
      }
    }

    res.json({
      ok: true,
      matched,
      rejected,
      duplicate,
      notFound,
      mismatchReason,
    });
  });

  // --- Withdrawal Request with Server-Enforced 2-Hour Cooldown & Immediate Escrow Hold ---
  app.post('/api/withdrawals', async (req, res) => {
    const sessionUser = await resolveSessionUser(req, res);
    if (!sessionUser) return;

    await serializeMatchRtdbOp(
      `wd:${sessionUser.id}`,
      async () => {
        await reconcileExpiredWithdrawals();

        if (isRtdbTrackedUser(sessionUser)) {
          const isTgUser = sessionUser.authProvider === 'telegram';
          if (isTgUser && shouldRequireRtdbForTelegram() && !isRtdbBridgeReady()) {
            res.status(503).json({
              error: 'Firebase Realtime Database credentials are not configured on the server.',
            });
            return;
          }
          if (isRtdbBridgeReady()) {
            const fresh = await fetchRtdbUserAndLedger(sessionUser.id).catch(() => null);
            if (!fresh) {
              if (isTgUser && shouldRequireRtdbForTelegram()) {
                res.status(503).json({
                  error: 'Unable to load wallet balance from Firebase Realtime Database.',
                });
                return;
              }
            } else if (fresh.user) {
              reconcileUserInStore(fresh.user, null);
              for (const wd of fresh.withdrawals) {
                if (!store.withdrawals.some((w) => w.id === wd.id)) {
                  store.withdrawals.push(wd);
                }
              }
              await reconcileExpiredWithdrawals();
            }
          }
        }

        const user = store.users.get(sessionUser.id) ?? sessionUser;
        const { amountETB, payoutMethod, payoutAccount, accountHolder } = req.body as {
          amountETB?: number;
          payoutMethod?: string;
          payoutAccount?: string;
          accountHolder?: string;
        };

        if (user.lastDepositAt !== null) {
          const unlockAt = user.lastDepositAt + store.config.withdrawalCooldownMs;
          const remainingMs = unlockAt - Date.now();
          if (remainingMs > 0) {
            res.status(403).json({
              error: '2-hour withdrawal cooldown is still active after your latest deposit.',
              remainingMs,
              unlockAt,
            });
            return;
          }
        }

        const amount = Math.round(Number(amountETB) * 100) / 100;
        if (!Number.isFinite(amount) || amount < store.config.minDepositETB) {
          res.status(400).json({
            error: `Minimum withdrawal is ${store.config.minDepositETB} ETB.`,
          });
          return;
        }
        if (amount > user.balanceETB) {
          res.status(400).json({ error: 'Insufficient available balance.' });
          return;
        }

        const cleanAccount = (payoutAccount ?? '').trim().slice(0, 40);
        const cleanHolder = ((accountHolder ?? '').trim() || user.displayName).slice(0, 60);
        if (!cleanAccount || cleanAccount.length < 5) {
          res.status(400).json({ error: 'Please enter a valid payout phone number or bank account.' });
          return;
        }
        if (cleanHolder.length < 2) {
          res.status(400).json({ error: 'Please enter a valid account holder full name.' });
          return;
        }

        const now = Date.now();
        const refundWindowMs = store.config.withdrawalRefundWindowMs ?? WITHDRAWAL_REFUND_WINDOW_MS;

        const prevBalance = user.balanceETB;
        const prevLockedWithdrawal = user.lockedWithdrawalETB ?? 0;
        const prevRev = user.rev;

        user.balanceETB = Math.round((user.balanceETB - amount) * 100) / 100;
        user.lockedWithdrawalETB = Math.round(((user.lockedWithdrawalETB ?? 0) + amount) * 100) / 100;
        store.bumpUserRev(user);

        const withdrawal: WithdrawalRequest = {
          id: `wd_${crypto.randomBytes(5).toString('hex')}`,
          userId: user.id,
          userName: user.displayName,
          amountETB: amount,
          payoutMethod: (payoutMethod ?? 'Telebirr').trim().slice(0, 40),
          payoutAccount: cleanAccount,
          accountHolder: cleanHolder,
          status: 'Pending',
          createdAt: now,
          refundDeadline: now + refundWindowMs,
          processedAt: null,
        };

        const withdrawalLedger: LedgerEntry = {
          id: `led_${crypto.randomBytes(4).toString('hex')}`,
          userId: user.id,
          type: 'withdrawal',
          amountETB: -amount,
          description: `Withdrawal held in escrow for ${withdrawal.payoutMethod} (${withdrawal.payoutAccount}) · 24h auto-refund protection`,
          status: 'Pending',
          createdAt: now,
        };

        store.withdrawals.unshift(withdrawal);
        store.ledger.unshift(withdrawalLedger);

        if (!user.isBot && user.id !== 'usr_admin' && isRtdbBridgeReady()) {
          const persisted = await persistWithdrawalAndLedgerInRtdb({
            withdrawal,
            user,
            ledgerEntry: withdrawalLedger,
          });
          if (!persisted && user.authProvider === 'telegram' && shouldRequireRtdbForTelegram()) {
            user.balanceETB = prevBalance;
            user.lockedWithdrawalETB = prevLockedWithdrawal;
            user.rev = prevRev;
            store.withdrawals = store.withdrawals.filter((w) => w.id !== withdrawal.id);
            store.ledger = store.ledger.filter((l) => l.id !== withdrawalLedger.id);
            res.status(503).json({
              error: 'Unable to save withdrawal request to Firebase Realtime Database. Please retry.',
            });
            return;
          }
        }

        store.flushSnapshotSync();
        broadcastLobbyState();
        broadcastAdminDashboard();

        const walletCheckpoint = attachCheckpointHeader(res, user.id);
        res.status(201).json({
          withdrawal,
          user,
          ...(walletCheckpoint ? { walletCheckpoint } : {}),
          withdrawals: store.getUserWithdrawals(user.id),
          ledger: store.getUserLedger(user.id),
        });
      },
      sessionUser.id
    );
  });

  // --- Admin Auth & Operations Routes ---
  app.get('/api/admin/status', (_req, res) => {
    res.json(store.getAdminAuthStatus());
  });

  app.post('/api/admin/login', (req, res) => {
    try {
      const { phoneNumber, password } = req.body as {
        phoneNumber?: string;
        password?: string;
      };
      const result = store.verifyAdminCredentials(phoneNumber ?? '', password ?? '');
      broadcastLobbyState();
      broadcastAdminDashboard();
      res.json({
        authToken: result.authToken,
        adminToken: result.adminToken,
        user: result.user,
        dashboard: store.getAdminDashboard(),
        ledger: store.getUserLedger(result.user.id),
        deposits: store.getUserDeposits(result.user.id),
        withdrawals: store.getUserWithdrawals(result.user.id),
        activeMatch: store.getActiveMatchForUser(result.user.id),
      });
    } catch (error) {
      const err = error as Error & { statusCode?: number };
      res.status(err.statusCode ?? 401).json({ error: err.message });
    }
  });

  app.get('/api/admin/dashboard', requireAdminAuth, async (_req, res) => {
    await syncServerConfigFromFirebase();
    await hydrateAdminCollectionsFromRtdb();
    await reconcileExpiredWithdrawals();
    res.json(store.getAdminDashboard(hasActiveUserSocket));
  });

  app.post('/api/admin/deposits/:id/review', requireAdminAuth, async (req, res) => {
    const { id } = req.params;
    const { action, note } = req.body as { action?: 'approve' | 'reject'; note?: string };
    const deposit = store.deposits.find((d) => d.id === id);

    if (!deposit) {
      res.status(404).json({ error: 'Deposit record not found.' });
      return;
    }
    if (deposit.status !== 'Pending Review') {
      res.status(400).json({ error: 'Deposit has already been reviewed.' });
      return;
    }

    let user = store.users.get(deposit.userId);
    if (!user && isRtdbBridgeReady()) {
      const fresh = await fetchRtdbUserAndLedger(deposit.userId).catch(() => null);
      if (fresh?.user) {
        user = reconcileUserInStore(fresh.user, null) ?? undefined;
      }
    }
    if (action === 'approve') {
      if (isTransactionRefUsed(deposit.transactionCode, deposit.id)) {
        res.status(409).json({ error: DUPLICATE_TX_ERROR });
        return;
      }
      store.usedTransactionCodes.add(normalizeTransactionRef(deposit.transactionCode));
      deposit.reviewedAt = Date.now();
      deposit.adminNote = (note ?? '').trim() || undefined;
      deposit.status = 'Verified';
      if (user) {
        user.balanceETB = Math.round((user.balanceETB + deposit.requestedAmountETB) * 100) / 100;
        user.lastDepositAt = Date.now();
        store.bumpUserRev(user);
        const ledgerEntry: LedgerEntry = {
          id: `led_${crypto.randomBytes(4).toString('hex')}`,
          userId: user.id,
          type: 'deposit',
          amountETB: deposit.requestedAmountETB,
          description: `Verified deposit (${deposit.transactionCode}) · 2h cooldown started`,
          status: 'Verified',
          createdAt: Date.now(),
        };
        store.ledger.unshift(ledgerEntry);
        const auditLog = store.recordDepositAuditLog({
          telegramId: user.telegramId ?? (user.authProvider === 'telegram' ? user.id : null),
          userId: user.id,
          depositId: deposit.id,
          name: user.displayName,
          amount: deposit.requestedAmountETB,
          transactionId: deposit.transactionCode,
          channel: deposit.paymentMethod,
          status: 'Verified',
          createdAt: Date.now(),
        });
        if (isRtdbBridgeReady() && !user.isBot && user.id !== 'usr_admin') {
          await persistDepositAndAuditInRtdb({ deposit, auditLog, user, ledgerEntry });
        }
        notifyOrQueueWalletUpdate(
          user,
          `Deposit of ${deposit.requestedAmountETB.toLocaleString()} ETB verified and credited to your Available Balance.`,
          {
            deposits: store.getUserDeposits(user.id),
            ledger: store.getUserLedger(user.id),
          }
        );
      }
    } else if (action === 'reject') {
      deposit.reviewedAt = Date.now();
      deposit.adminNote = (note ?? '').trim() || undefined;
      deposit.status = 'Rejected';
      if (user) {
        const ledgerEntry: LedgerEntry = {
          id: `led_${crypto.randomBytes(4).toString('hex')}`,
          userId: user.id,
          type: 'deposit',
          amountETB: 0,
          description: `Deposit rejected (${deposit.transactionCode})${deposit.adminNote ? `: ${deposit.adminNote}` : ''}`,
          status: 'Rejected',
          createdAt: Date.now(),
        };
        store.ledger.unshift(ledgerEntry);
        const auditLog = store.recordDepositAuditLog({
          telegramId: user.telegramId ?? (user.authProvider === 'telegram' ? user.id : null),
          userId: user.id,
          depositId: deposit.id,
          name: user.displayName,
          amount: deposit.requestedAmountETB,
          transactionId: deposit.transactionCode,
          channel: deposit.paymentMethod,
          status: 'Rejected',
          createdAt: Date.now(),
        });
        if (isRtdbBridgeReady() && !user.isBot && user.id !== 'usr_admin') {
          await persistDepositAndAuditInRtdb({ deposit, auditLog, user, ledgerEntry });
        }
        notifyOrQueueWalletUpdate(
          user,
          `Deposit ${deposit.transactionCode} was rejected${deposit.adminNote ? `: ${deposit.adminNote}` : ' by admin.'}`,
          {
            deposits: store.getUserDeposits(user.id),
            ledger: store.getUserLedger(user.id),
          }
        );
      }
    } else {
      res.status(400).json({ error: 'Invalid review action.' });
      return;
    }

    store.flushSnapshotSync();
    broadcastLobbyState();
    broadcastAdminDashboard();
    res.json({ deposit, dashboard: store.getAdminDashboard() });
  });

  app.post('/api/admin/withdrawals/:id/review', requireAdminAuth, async (req, res) => {
    await reconcileExpiredWithdrawals();
    const { id } = req.params;
    const { action, note } = req.body as { action?: 'approve' | 'reject'; note?: string };
    const wd = store.withdrawals.find((w) => w.id === id);

    if (!wd) {
      res.status(404).json({ error: 'Withdrawal request not found.' });
      return;
    }
    if (wd.status === 'Expired / Refunded') {
      res.status(400).json({
        error: 'Withdrawal expired after 24 hours and was automatically refunded to the user.',
      });
      return;
    }
    if (wd.status !== 'Pending') {
      res.status(400).json({ error: 'Withdrawal request already processed.' });
      return;
    }

    const now = Date.now();
    wd.processedAt = now;
    wd.adminNote = (note ?? '').trim() || undefined;
    let user = store.users.get(wd.userId);
    if (!user && isRtdbBridgeReady()) {
      const fresh = await fetchRtdbUserAndLedger(wd.userId).catch(() => null);
      if (fresh?.user) {
        user = reconcileUserInStore(fresh.user, null) ?? undefined;
      }
    }

    if (action === 'approve') {
      wd.status = 'Approved';
      if (user) {
        user.lockedWithdrawalETB = Math.max(
          0,
          Math.round(((user.lockedWithdrawalETB ?? 0) - wd.amountETB) * 100) / 100
        );
        store.bumpUserRev(user);
        store.ledger.unshift({
          id: `led_${crypto.randomBytes(4).toString('hex')}`,
          userId: user.id,
          type: 'withdrawal',
          amountETB: 0,
          description: `Withdrawal sent (${wd.amountETB.toLocaleString()} ETB via ${wd.payoutMethod})`,
          status: 'Sent',
          createdAt: now,
        });
        notifyOrQueueWalletUpdate(
          user,
          `Withdrawal of ${wd.amountETB.toLocaleString()} ETB marked as sent.`,
          {
            withdrawals: store.getUserWithdrawals(user.id),
            ledger: store.getUserLedger(user.id),
          }
        );
      }
    } else if (action === 'reject') {
      wd.status = 'Rejected';
      if (user) {
        user.lockedWithdrawalETB = Math.max(
          0,
          Math.round(((user.lockedWithdrawalETB ?? 0) - wd.amountETB) * 100) / 100
        );
        user.balanceETB = Math.round((user.balanceETB + wd.amountETB) * 100) / 100;
        store.bumpUserRev(user);
        store.ledger.unshift({
          id: `led_${crypto.randomBytes(4).toString('hex')}`,
          userId: user.id,
          type: 'refund',
          amountETB: wd.amountETB,
          description: `Withdrawal rejected & refunded (${wd.amountETB.toLocaleString()} ETB)`,
          status: 'Refunded',
          createdAt: now,
        });
        notifyOrQueueWalletUpdate(
          user,
          `Withdrawal of ${wd.amountETB.toLocaleString()} ETB was rejected and refunded to your Available Balance.`,
          {
            withdrawals: store.getUserWithdrawals(user.id),
            ledger: store.getUserLedger(user.id),
          }
        );
      }
    } else {
      res.status(400).json({ error: 'Invalid withdrawal action.' });
      return;
    }

    store.scheduleSnapshotSave();
    if (user && !user.isBot && user.id !== 'usr_admin' && isRtdbBridgeReady()) {
      const latestLedgerEntry = store.ledger.find((l) => l.userId === user.id) ?? null;
      await persistWithdrawalAndLedgerInRtdb({
        withdrawal: wd,
        user,
        ledgerEntry: latestLedgerEntry,
      }).catch(() => {});
    }

    broadcastLobbyState();
    broadcastAdminDashboard();
    res.json({ withdrawal: wd, dashboard: store.getAdminDashboard() });
  });

  app.post('/api/admin/config', requireAdminAuth, async (req, res) => {
    const { stakeTiers, minDepositETB, maxDepositETB, commissionRate } = req.body as {
      stakeTiers?: number[];
      minDepositETB?: number;
      maxDepositETB?: number;
      commissionRate?: number;
    };

    if (Array.isArray(stakeTiers)) {
      const cleaned = Array.from(
        new Set(
          stakeTiers
            .map((n) => Math.round(Number(n)))
            .filter((n) => Number.isFinite(n) && n >= 100 && n <= 100000)
        )
      ).sort((a, b) => a - b);
      if (cleaned.length > 0) {
        store.config.stakeTiers = cleaned;
      }
    }
    if (typeof minDepositETB === 'number' && minDepositETB >= 10) {
      store.config.minDepositETB = Math.round(minDepositETB);
    }
    if (
      typeof maxDepositETB === 'number' &&
      maxDepositETB >= store.config.minDepositETB
    ) {
      store.config.maxDepositETB = Math.round(maxDepositETB);
    }
    if (
      typeof commissionRate === 'number' &&
      Number.isFinite(commissionRate) &&
      commissionRate >= 0 &&
      commissionRate <= 0.3
    ) {
      store.config.commissionRate = sanitizeCommissionRate(commissionRate, store.config.commissionRate);
    }

    if (isRtdbBridgeReady()) {
      const saved = await syncSystemConfigToRtdb(store.config).catch(() => false);
      if (!saved) {
        res.status(503).json({ error: 'Unable to save system settings to Firebase Realtime Database.' });
        return;
      }
    }
    lastLocalAdminConfigAt = Date.now();
    store.flushSnapshotSync();

    broadcastLobbyState();
    broadcastAdminDashboard();
    res.json({ config: store.config, dashboard: store.getAdminDashboard() });
  });

  app.post('/api/admin/users/:id/update', requireAdminAuth, async (req, res) => {
    const { id } = req.params;
    const { balanceDelta, status, clearCooldown } = req.body as {
      balanceDelta?: number;
      status?: 'active' | 'suspended';
      clearCooldown?: boolean;
    };

    let user = store.users.get(id);
    if (!user && isRtdbBridgeReady()) {
      const fresh = await fetchRtdbUserAndLedger(id).catch(() => null);
      if (fresh?.user) {
        user = reconcileUserInStore(fresh.user, null) ?? undefined;
      }
    }
    if (!user || user.isBot) {
      res.status(404).json({ error: 'User not found.' });
      return;
    }

    const prevBalance = user.balanceETB;
    const prevStatus = user.status;
    const prevLastDepositAt = user.lastDepositAt;
    const prevRev = user.rev;

    let createdLedgerEntry: LedgerEntry | null = null;
    if (typeof balanceDelta === 'number' && Number.isFinite(balanceDelta) && balanceDelta !== 0) {
      const nextBalance = Math.max(0, Math.round((user.balanceETB + balanceDelta) * 100) / 100);
      const actualDelta = Math.round((nextBalance - user.balanceETB) * 100) / 100;
      user.balanceETB = nextBalance;
      if (actualDelta !== 0) {
        createdLedgerEntry = {
          id: `led_${crypto.randomBytes(4).toString('hex')}`,
          userId: user.id,
          type: actualDelta > 0 ? 'deposit' : 'withdrawal',
          amountETB: actualDelta,
          description: `Admin balance adjustment (${actualDelta > 0 ? '+' : ''}${actualDelta} ETB)`,
          status: 'Completed',
          createdAt: Date.now(),
        };
        store.ledger.unshift(createdLedgerEntry);
      }
    }

    if (status === 'active' || status === 'suspended') {
      user.status = status;
    }

    if (clearCooldown === true) {
      user.lastDepositAt = Date.now() - store.config.withdrawalCooldownMs - 1000;
    }

    store.bumpUserRev(user);
    if (!user.isBot && user.id !== 'usr_admin' && isRtdbBridgeReady()) {
      const synced = await syncServerUserStateToRtdb(user, createdLedgerEntry).catch(() => false);
      if (!synced) {
        user.balanceETB = prevBalance;
        user.status = prevStatus;
        user.lastDepositAt = prevLastDepositAt;
        user.rev = prevRev;
        if (createdLedgerEntry) {
          store.ledger = store.ledger.filter((l) => l.id !== createdLedgerEntry!.id);
        }
        res.status(503).json({
          error: 'Unable to save player update to Firebase Realtime Database. Please retry.',
        });
        return;
      }
    }
    store.flushSnapshotSync();

    sendToUser(user.id, 'wallet:updated', {
      user,
      ledger: store.getUserLedger(user.id),
      notice: 'Your account state was updated by platform operations.',
    });
    broadcastLobbyState();
    broadcastAdminDashboard();
    res.json({ user, dashboard: store.getAdminDashboard() });
  });

  // --- Incoming Bank / Telebirr SMS Webhook & Auto-Approval Matcher ---
  const pickFirstString = (...values: unknown[]): string => {
    for (const val of values) {
      if (typeof val === 'string' && val.trim().length > 0) {
        return val.trim();
      }
      if (typeof val === 'number' && Number.isFinite(val)) {
        return String(val);
      }
    }
    return '';
  };

  const parseFlexibleBody = (req: Request): Record<string, unknown> => {
    const raw = req.body;
    let parsed: Record<string, unknown> = {};
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      parsed = { ...(raw as Record<string, unknown>) };
    } else if (typeof raw === 'string') {
      const trimmed = raw.trim();
      if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
        try {
          const jsonObj = JSON.parse(trimmed) as unknown;
          if (jsonObj && typeof jsonObj === 'object' && !Array.isArray(jsonObj)) {
            parsed = jsonObj as Record<string, unknown>;
          }
        } catch {
          parsed = { rawText: trimmed };
        }
      } else if (trimmed.includes('=') && (trimmed.includes('&') || /^[a-zA-Z0-9_.-]+=/.test(trimmed))) {
        const params = new URLSearchParams(trimmed);
        parsed = Object.fromEntries(params.entries());
      } else if (trimmed) {
        parsed = { rawText: trimmed };
      }
    }
    const query = (req.query ?? {}) as Record<string, unknown>;
    return { ...query, ...parsed };
  };

  const parseTimestampMs = (...values: unknown[]): number => {
    for (const val of values) {
      if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
        return val < 1e12 ? Math.trunc(val * 1000) : Math.trunc(val);
      }
      if (typeof val === 'string' && val.trim()) {
        const trimmed = val.trim();
        if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
          const num = Number(trimmed);
          if (Number.isFinite(num) && num > 0) {
            return num < 1e12 ? Math.trunc(num * 1000) : Math.trunc(num);
          }
        }
        const parsedMs = Date.parse(trimmed);
        if (Number.isFinite(parsedMs) && parsedMs > 0) {
          return Math.trunc(parsedMs);
        }
      }
    }
    return Date.now();
  };

  const handleIncomingSmsWebhook = async (req: Request, res: Response) => {
    try {
      const body = parseFlexibleBody(req);
      const nested =
        body.data && typeof body.data === 'object' && !Array.isArray(body.data)
          ? (body.data as Record<string, unknown>)
          : undefined;

      const expectedSecret = process.env.SMS_WEBHOOK_SECRET?.trim();
      if (expectedSecret) {
        const provided = pickFirstString(
          extractBearerToken(req),
          req.headers['x-webhook-secret'],
          req.headers['x-api-key'],
          body.key,
          body.secret,
          body.webhookSecret,
          body.token,
          nested?.key,
          nested?.secret
        );
        if (!provided || !safeSecretEqual(provided, expectedSecret)) {
          res.status(401).json({ error: 'Invalid SMS webhook secret.' });
          return;
        }
      }

      const rawText = pickFirstString(
        body.rawText,
        body.text,
        body.message,
        body.body,
        body.sms,
        body.content,
        body.msg,
        body.smsText,
        body.fullText,
        body.payload,
        nested?.rawText,
        nested?.text,
        nested?.message,
        nested?.body
      );
      const channel = pickFirstString(
        body.channel,
        body.from,
        body.sender,
        body.senderName,
        body.address,
        body.source,
        body.provider,
        body.phone,
        nested?.channel,
        nested?.from,
        nested?.sender
      );
      const referenceId = pickFirstString(
        body.referenceId,
        body.transactionCode,
        body.ref,
        body.txRef,
        body.txnId,
        body.transactionId,
        nested?.referenceId,
        nested?.transactionCode
      );

      const rawAmount = body.amount ?? body.amountETB ?? body.amt ?? nested?.amount;
      let numericAmount: number | undefined;
      if (typeof rawAmount === 'number' && Number.isFinite(rawAmount) && rawAmount > 0) {
        numericAmount = rawAmount;
      } else if (typeof rawAmount === 'string' && rawAmount.trim()) {
        const cleanedAmt = rawAmount.replace(/,/g, '').replace(/(?:ETB|Birr)/gi, '').trim();
        const parsedAmt = Number(cleanedAmt);
        if (Number.isFinite(parsedAmt) && parsedAmt > 0) {
          numericAmount = parsedAmt;
        }
      }

      const receivedAtMs = parseTimestampMs(
        body.receivedAt,
        body.receivedAtMs,
        body.time,
        body.timestamp,
        body.sentAt,
        body.date,
        nested?.time,
        nested?.timestamp
      );

      if (!rawText && !referenceId) {
        const isTestOrPing =
          Boolean(body.test || body.ping || body.key || body.sender || body.from || body.time) ||
          String(body.event ?? '').toLowerCase() === 'test';
        if (isTestOrPing) {
          res.status(200).json({
            ok: true,
            test: true,
            ignored: true,
            message: 'SMS webhook test received.',
          });
          return;
        }
        res.status(400).json({ error: 'SMS rawText or referenceId is required.' });
        return;
      }

      const combinedRawText =
        rawText ||
        `${channel || 'Telebirr'} deposit ${numericAmount || ''} Ref ${referenceId}`.trim();

      const preParsedSms = parseBankSmsPayload({
        channel: channel || undefined,
        referenceId: referenceId || undefined,
        amount: numericAmount,
        rawText: combinedRawText,
      });
      const smsRefLockKey = preParsedSms.compactRef || preParsedSms.referenceId || 'UNREADABLE';

      await serializeTxRefOp(smsRefLockKey, async () => {
        const result = store.parseAndIngestSms({
          channel: channel || undefined,
          referenceId: referenceId || undefined,
          amount: numericAmount,
          rawText: combinedRawText,
          receivedAt: receivedAtMs,
        });

        if (result.creditedUser && result.matchedDeposit) {
          notifyOrQueueWalletUpdate(
            result.creditedUser,
            `Deposit of ${result.matchedDeposit.requestedAmountETB.toLocaleString()} ETB auto-approved via ${result.smsLog.channel} SMS (${result.matchedDeposit.transactionCode}).`,
            {
              deposits: store.getUserDeposits(result.creditedUser.id),
              ledger: store.getUserLedger(result.creditedUser.id),
            }
          );
        } else if (result.rejectedUser && result.rejectedDeposit) {
          notifyOrQueueWalletUpdate(
            result.rejectedUser,
            `Deposit ${result.rejectedDeposit.transactionCode} was rejected${result.mismatchReason ? `: ${result.mismatchReason}` : '.'}`,
            {
              deposits: store.getUserDeposits(result.rejectedUser.id),
              ledger: store.getUserLedger(result.rejectedUser.id),
            }
          );
        }

        const rtdbOutcome = await ingestAndMatchSmsInRtdb({
          id: result.smsLog.id,
          channel: result.smsLog.channel,
          referenceId: result.smsLog.referenceId,
          amount: result.smsLog.amount,
          rawText: result.smsLog.rawText,
          receivedAt: receivedAtMs,
        }).catch(() => null);

        if (rtdbOutcome?.synced) {
          pendingFirebaseSmsLogs.delete(result.smsLog.id);
          if (rtdbOutcome.matchedDepositId && rtdbOutcome.creditedUserId) {
            sendToUser(rtdbOutcome.creditedUserId, 'wallet:updated', {
              notice: `Deposit of ${rtdbOutcome.creditedAmountETB.toLocaleString()} ETB auto-approved via ${rtdbOutcome.smsLog.channel} SMS (${rtdbOutcome.smsLog.referenceId}).`,
            });
          } else if (rtdbOutcome.rejectedDepositId && rtdbOutcome.rejectedUserId) {
            sendToUser(rtdbOutcome.rejectedUserId, 'wallet:updated', {
              notice: `Deposit verification failed${rtdbOutcome.mismatchReason ? `: ${rtdbOutcome.mismatchReason}` : '.'}`,
            });
          }
        } else {
          enqueuePendingFirebaseSms(result.smsLog);
          for (const client of clients) {
            if (client.userId && !client.isAdmin) {
              sendWs(client.ws, 'sms:check_pending', { receivedAt: receivedAtMs });
            }
          }
        }

        for (const client of clients) {
          if (client.isAdmin) {
            sendWs(client.ws, 'sms:received', rtdbOutcome?.smsLog ?? result.smsLog);
          }
        }
        broadcastLobbyState();
        broadcastAdminDashboard();

        const finalSmsLog = rtdbOutcome?.smsLog ?? result.smsLog;
        const finalMatchedDepositId =
          rtdbOutcome?.matchedDepositId ?? result.matchedDeposit?.id ?? null;
        const finalRejectedDepositId =
          rtdbOutcome?.rejectedDepositId ?? result.rejectedDeposit?.id ?? null;
        const isDuplicate = Boolean(rtdbOutcome?.duplicate || result.duplicate);

        res.status(200).json({
          ok: true,
          smsLog: finalSmsLog,
          matchedDepositId: finalMatchedDepositId,
          rejectedDepositId: finalRejectedDepositId,
          duplicate: isDuplicate,
          mismatchReason: rtdbOutcome?.mismatchReason ?? result.mismatchReason,
          rtdbSynced: Boolean(rtdbOutcome?.synced),
        });
      });
    } catch (error) {
      console.error('SMS webhook processing error:', error);
      res.status(500).json({ error: 'Unable to process SMS webhook payload.' });
    }
  };

  const smsWebhookPaths = ['/api/webhooks/sms', '/api/webhook/sms', '/webhooks/sms'];
  app.options(smsWebhookPaths, (_req, res) => {
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, HEAD, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Webhook-Secret, X-Api-Key');
    res.status(204).end();
  });
  app.head(smsWebhookPaths, (_req, res) => {
    res.status(200).end();
  });
  app.get(smsWebhookPaths, (req, res) => {
    const q = (req.query ?? {}) as Record<string, unknown>;
    const hasSmsPayload = Boolean(
      pickFirstString(
        q.rawText,
        q.text,
        q.message,
        q.body,
        q.sms,
        q.content,
        q.msg,
        q.referenceId,
        q.transactionCode,
        q.ref
      )
    );
    if (hasSmsPayload) {
      void handleIncomingSmsWebhook(req, res);
      return;
    }
    res.status(200).json({
      ok: true,
      status: 'ready',
      endpoint: '/api/webhooks/sms',
      acceptedMethods: ['POST', 'PUT', 'PATCH', 'GET'],
    });
  });
  app.post(smsWebhookPaths, (req, res) => {
    void handleIncomingSmsWebhook(req, res);
  });
  app.put(smsWebhookPaths, (req, res) => {
    void handleIncomingSmsWebhook(req, res);
  });
  app.patch(smsWebhookPaths, (req, res) => {
    void handleIncomingSmsWebhook(req, res);
  });

  app.post('/api/admin/sms/simulate', requireAdminAuth, async (req, res) => {
    const body = (req.body ?? {}) as {
      channel?: string;
      referenceId?: string;
      amount?: number;
      rawText?: string;
    };
    const rawText = (body.rawText || '').trim();
    if (!rawText && !body.referenceId) {
      res.status(400).json({ error: 'Provide SMS message text or Transaction Reference ID.' });
      return;
    }

    const combinedRawText =
      rawText || `${body.channel || 'Telebirr'} credit ${body.amount || ''} ETB Ref ${body.referenceId}`;
    const preParsedSim = parseBankSmsPayload({
      channel: body.channel,
      referenceId: body.referenceId,
      amount: body.amount,
      rawText: combinedRawText,
    });
    const simLockKey = preParsedSim.compactRef || preParsedSim.referenceId || 'UNREADABLE';

    await serializeTxRefOp(simLockKey, async () => {
      const result = store.parseAndIngestSms({
        channel: body.channel,
        referenceId: body.referenceId,
        amount: body.amount,
        rawText: combinedRawText,
      });

      if (result.creditedUser && result.matchedDeposit) {
        notifyOrQueueWalletUpdate(
          result.creditedUser,
          `Deposit of ${result.matchedDeposit.requestedAmountETB.toLocaleString()} ETB auto-approved via ${result.smsLog.channel} SMS (${result.matchedDeposit.transactionCode}).`,
          {
            deposits: store.getUserDeposits(result.creditedUser.id),
            ledger: store.getUserLedger(result.creditedUser.id),
          }
        );
      } else if (result.rejectedUser && result.rejectedDeposit) {
        notifyOrQueueWalletUpdate(
          result.rejectedUser,
          `Deposit ${result.rejectedDeposit.transactionCode} was rejected${result.mismatchReason ? `: ${result.mismatchReason}` : '.'}`,
          {
            deposits: store.getUserDeposits(result.rejectedUser.id),
            ledger: store.getUserLedger(result.rejectedUser.id),
          }
        );
      }

      const rtdbOutcome = await ingestAndMatchSmsInRtdb({
        id: result.smsLog.id,
        channel: result.smsLog.channel,
        referenceId: result.smsLog.referenceId,
        amount: result.smsLog.amount,
        rawText: result.smsLog.rawText,
        receivedAt: result.smsLog.receivedAt,
      }).catch(() => null);

      if (rtdbOutcome?.synced) {
        pendingFirebaseSmsLogs.delete(result.smsLog.id);
        if (rtdbOutcome.matchedDepositId && rtdbOutcome.creditedUserId) {
          sendToUser(rtdbOutcome.creditedUserId, 'wallet:updated', {
            notice: `Deposit of ${rtdbOutcome.creditedAmountETB.toLocaleString()} ETB auto-approved via ${rtdbOutcome.smsLog.channel} SMS (${rtdbOutcome.smsLog.referenceId}).`,
          });
        } else if (rtdbOutcome.rejectedDepositId && rtdbOutcome.rejectedUserId) {
          sendToUser(rtdbOutcome.rejectedUserId, 'wallet:updated', {
            notice: `Deposit verification failed${rtdbOutcome.mismatchReason ? `: ${rtdbOutcome.mismatchReason}` : '.'}`,
          });
        }
      } else {
        enqueuePendingFirebaseSms(result.smsLog);
        for (const client of clients) {
          if (client.userId && !client.isAdmin) {
            sendWs(client.ws, 'sms:check_pending', { receivedAt: result.smsLog.receivedAt });
          }
        }
      }

      broadcastLobbyState();
      broadcastAdminDashboard();

      res.status(201).json({
        smsLog: rtdbOutcome?.smsLog ?? result.smsLog,
        matchedDepositId: rtdbOutcome?.matchedDepositId ?? result.matchedDeposit?.id ?? null,
        rejectedDepositId: rtdbOutcome?.rejectedDepositId ?? result.rejectedDeposit?.id ?? null,
        duplicate: Boolean(rtdbOutcome?.duplicate || result.duplicate),
        mismatchReason: rtdbOutcome?.mismatchReason ?? result.mismatchReason,
        dashboard: store.getAdminDashboard(),
      });
    });
  });

  const attachWebSocketServer = (server: http.Server): WebSocketServer => {
    const wss = new WebSocketServer({ server, path: '/ws' });

    wss.on('connection', (ws) => {
      const meta: ClientSocketMeta = { ws, isAlive: true };
      clients.add(meta);

      ws.on('pong', () => {
        meta.isAlive = true;
      });

      ws.on('message', (raw) => {
        meta.isAlive = true;
        try {
          const msg = JSON.parse(raw.toString()) as { type: string; payload?: Record<string, unknown> };
          const payload = msg.payload ?? {};

          if (msg.type === 'session:hello') {
            void reconcileExpiredWithdrawals().catch(() => false);
            void syncServerConfigFromFirebase().then((changed) => {
              if (changed) {
                broadcastLobbyState();
              }
            });
            const token = typeof payload.token === 'string' ? payload.token : undefined;
            void resolveUserByToken(token)
              .catch(() => null)
              .then((user) => {
              if (ws.readyState !== WebSocket.OPEN) return;
              if (!user || user.status === 'suspended') {
                if (meta.userId) {
                  userSockets.get(meta.userId)?.delete(ws);
                  meta.userId = undefined;
                }
                const tier = meta.publicTier ?? store.config.stakeTiers[0] ?? 100;
                sendWs(ws, 'lobby:public', {
                  config: store.config,
                  onlineInTier: store.getOnlinePlayersForTier(tier, undefined, hasActiveUserSocket),
                  tierCounts: getTierOnlineCounts(),
                });
                return;
              }

              const canBeOnline = !user.isAdmin && user.status === 'active';
              store.markUserOnline(user.id, canBeOnline);

              if (meta.userId && meta.userId !== user.id) {
                userSockets.get(meta.userId)?.delete(ws);
              }

              meta.userId = user.id;
              if (!userSockets.has(user.id)) userSockets.set(user.id, new Set());
              userSockets.get(user.id)!.add(ws);

              const pendingNotices = store.consumeUserNotices(user.id);
              if (pendingNotices.length > 0) {
                sendWs(ws, 'wallet:updated', {
                  user,
                  deposits: store.getUserDeposits(user.id),
                  withdrawals: store.getUserWithdrawals(user.id),
                  ledger: store.getUserLedger(user.id),
                  notice: pendingNotices[pendingNotices.length - 1],
                });
              }

              const activeMatch = store.getActiveMatchForUser(user.id);
              if (activeMatch) {
                const seatColor = getSeatColorForUser(activeMatch, user.id);
                if (seatColor && activeMatch.players[seatColor]) {
                  activeMatch.players[seatColor]!.connected = true;
                  activeMatch.players[seatColor]!.disconnectedAt = null;
                }
                const nowMs = Date.now();
                if (activeMatch.turnDeadline <= nowMs + 2000) {
                  activeMatch.turnDeadline = nowMs + TURN_DURATION_MS;
                }
                activeMatch.updatedAt = nowMs;
                broadcastMatchState(activeMatch);
              }

              sendWs(ws, 'table:state', {
                activeTable: store.getActiveTableForUser(user.id),
                publicTables: store.getPublicWaitingTables(user.currentTier),
                allPublicTables: store.getPublicWaitingTables(),
                invites: store.getPendingTableInvitesForUser(user.id),
              });

              broadcastLobbyState();
              broadcastAdminDashboard();
            });
            return;
          }

          if (msg.type === 'session:logout') {
            if (meta.userId) {
              const oldId = meta.userId;
              userSockets.get(oldId)?.delete(ws);
              const remaining = userSockets.get(oldId);
              if (!remaining || remaining.size === 0) {
                userSockets.delete(oldId);
                const u = store.users.get(oldId);
                if (u && !u.isBot) {
                  store.markUserOnline(u.id, false);
                  if (isRtdbTrackedUser(u)) {
                    void patchUserFieldsInRtdb(u.id, { online: false }, { isOnline: false, online: false });
                  }
                }
              }
              meta.userId = undefined;
            }
            meta.isAdmin = false;
            broadcastLobbyState();
            broadcastAdminDashboard();
            return;
          }

          if (msg.type === 'admin:subscribe') {
            const token = typeof payload.token === 'string' ? payload.token : undefined;
            if (store.isValidAdminToken(token)) {
              meta.isAdmin = true;
              sendWs(ws, 'admin:dashboard', store.getAdminDashboard(hasActiveUserSocket));
              for (const queuedSms of pendingFirebaseSmsLogs.values()) {
                sendWs(ws, 'sms:received', queuedSms);
              }
            }
            return;
          }

          if (msg.type === 'lobby:set_tier') {
            const tier = Number(payload.tier);
            if (store.config.stakeTiers.includes(tier)) {
              if (meta.userId) {
                const sender = store.users.get(meta.userId);
                if (sender) {
                  sender.currentTier = tier;
                  store.markUserOnline(sender.id, !sender.isAdmin && sender.status === 'active');
                  store.scheduleSnapshotSave();
                  if (isRtdbTrackedUser(sender)) {
                    void patchUserFieldsInRtdb(
                      sender.id,
                      { currentTier: tier },
                      { currentTier: tier }
                    );
                  }
                  broadcastLobbyState();
                  broadcastTablesState();
                }
              } else {
                meta.publicTier = tier;
                sendWs(ws, 'lobby:public', {
                  config: store.config,
                  onlineInTier: store.getOnlinePlayersForTier(tier, undefined, hasActiveUserSocket),
                  tierCounts: getTierOnlineCounts(),
                });
              }
            }
            return;
          }

          if (!meta.userId) {
            sendWs(ws, 'toast:error', { message: 'Please log in with your phone number to play.' });
            return;
          }
          const sender = store.users.get(meta.userId);
          if (!sender) return;

          if (msg.type === 'match:start_bot') {
            const botPlayerCount = sanitizePlayerCount(payload.playerCount);
            void (async () => {
              await syncServerConfigFromFirebase(true);
              if (!meta.userId || meta.userId !== sender.id) return;
              if (store.getActiveMatchForUser(sender.id)) {
                sendWs(ws, 'toast:error', { message: 'Finish or forfeit your current match first.' });
                return;
              }
              const yellowBot =
                botPlayerCount === 2
                  ? store.users.get('bot_club') ?? createVirtualBotProfile('bot_club', 'Addis Club Bot')
                  : createVirtualBotProfile('bot_club', 'Bot Yellow');
              const seats: Array<{ color: PlayerSeatColor; user: UserProfile }> = [
                { color: 'red', user: sender },
                ...(botPlayerCount >= 3
                  ? [
                      {
                        color: 'green' as const,
                        user: createVirtualBotProfile('addis_club_bot_green', 'Bot Green'),
                      },
                    ]
                  : []),
                { color: 'yellow', user: yellowBot },
                ...(botPlayerCount >= 4
                  ? [
                      {
                        color: 'blue' as const,
                        user: createVirtualBotProfile('addis_club_bot_blue', 'Bot Blue'),
                      },
                    ]
                  : []),
              ];
              createAndStartMultiMatch(seats, 0, { tableMode: 'direct' });
            })();
            return;
          }

          if (msg.type === 'table:quick_join') {
            const playerCount = payload.playerCount;
            const stakeETB = payload.stakeETB;
            void (async () => {
              await syncServerConfigFromFirebase(true);
              if (!meta.userId || meta.userId !== sender.id) return;
              const outcome = handleQuickJoinTable(sender, playerCount, stakeETB);
              if (!outcome.ok && outcome.error) {
                sendWs(ws, 'toast:error', { message: outcome.error });
              }
            })();
            return;
          }

          if (msg.type === 'table:create_private') {
            const playerCount = payload.playerCount;
            const stakeETB = payload.stakeETB;
            void (async () => {
              await syncServerConfigFromFirebase(true);
              if (!meta.userId || meta.userId !== sender.id) return;
              const outcome = handleCreatePrivateTable(sender, playerCount, stakeETB);
              if (!outcome.ok && outcome.error) {
                sendWs(ws, 'toast:error', { message: outcome.error });
              }
            })();
            return;
          }

          if (msg.type === 'table:invite') {
            const tableId = typeof payload.tableId === 'string' ? payload.tableId : '';
            const targetUserId = typeof payload.targetUserId === 'string' ? payload.targetUserId : '';
            const outcome = handleInvitePlayerToTable(sender, tableId, targetUserId);
            if (!outcome.ok && outcome.error) {
              sendWs(ws, 'toast:error', { message: outcome.error });
            }
            return;
          }

          if (msg.type === 'table:invite_respond') {
            const inviteId = typeof payload.inviteId === 'string' ? payload.inviteId : '';
            const accept = Boolean(payload.accept);
            void (async () => {
              await syncServerConfigFromFirebase(true);
              if (!meta.userId || meta.userId !== sender.id) return;
              const outcome = handleRespondToTableInvite(sender, inviteId, accept);
              if (!outcome.ok && outcome.error) {
                sendWs(ws, 'toast:error', { message: outcome.error });
              }
            })();
            return;
          }

          if (msg.type === 'table:leave') {
            const tableId = typeof payload.tableId === 'string' ? payload.tableId : undefined;
            if (leaveWaitingTableForUser(sender, tableId)) {
              broadcastTablesState();
            }
            return;
          }

          if (msg.type === 'challenge:send') {
            const toUserId = typeof payload.toUserId === 'string' ? payload.toUserId : '';
            const stakeETB = Number(payload.stakeETB);
            void (async () => {
              await syncServerConfigFromFirebase(true);
              if (!meta.userId || meta.userId !== sender.id) return;
              const target = store.users.get(toUserId);

              if (!target || !target.online || target.status !== 'active') {
                sendWs(ws, 'toast:error', { message: 'Selected player is no longer online.' });
                return;
              }
              if (target.isBot) {
                if (store.getActiveMatchForUser(sender.id)) {
                  sendWs(ws, 'toast:error', { message: 'You are already in an active match.' });
                  return;
                }
                createAndStartMatch(sender, target, 0);
                return;
              }
              if (!store.config.stakeTiers.includes(stakeETB)) {
                sendWs(ws, 'toast:error', { message: 'Invalid stake tier.' });
                return;
              }
              if (sender.balanceETB < stakeETB) {
                sendWs(ws, 'toast:error', {
                  message: `You need at least ${stakeETB} ETB to send this challenge.`,
                });
                return;
              }
              if (target.balanceETB < stakeETB) {
                sendWs(ws, 'toast:error', {
                  message: `${target.displayName} does not have sufficient balance for ${stakeETB} ETB.`,
                });
                return;
              }
              if (store.getActiveMatchForUser(sender.id)) {
                sendWs(ws, 'toast:error', { message: 'You are already in an active match.' });
                return;
              }

              if (!hasActiveUserSocket(target.id)) {
                sendWs(ws, 'toast:error', {
                  message: `${target.displayName} is not currently connected to the match table.`,
                });
                return;
              }

              const invite: ChallengeInvite = {
                id: `chg_${crypto.randomBytes(4).toString('hex')}`,
                fromUserId: sender.id,
                fromUserName: sender.displayName,
                toUserId: target.id,
                toUserName: target.displayName,
                stakeETB,
                status: 'pending',
                createdAt: Date.now(),
              };
              store.challenges.set(invite.id, invite);

              sendWs(ws, 'challenge:sent', invite);
              sendToUser(target.id, 'challenge:incoming', invite);
            })();
            return;
          }

          if (msg.type === 'challenge:respond') {
            const challengeId = typeof payload.challengeId === 'string' ? payload.challengeId : '';
            const accept = Boolean(payload.accept);
            const invite = store.challenges.get(challengeId);

            if (!invite || invite.toUserId !== sender.id || invite.status !== 'pending') {
              return;
            }

            if (!accept) {
              invite.status = 'declined';
              sendToUser(invite.fromUserId, 'challenge:declined', invite);
              return;
            }

            void (async () => {
              await syncServerConfigFromFirebase(true);
              if (!meta.userId || meta.userId !== sender.id || invite.status !== 'pending') {
                return;
              }
              const challenger = store.users.get(invite.fromUserId);
              if (!challenger || challenger.balanceETB < invite.stakeETB || sender.balanceETB < invite.stakeETB) {
                invite.status = 'expired';
                sendWs(ws, 'toast:error', {
                  message: 'Insufficient balance from one of the players to lock stakes.',
                });
                return;
              }

              invite.status = 'accepted';
              sendToUser(invite.fromUserId, 'challenge:accepted', invite);
              createAndStartMatch(challenger, sender, invite.stakeETB);
            })();
            return;
          }

          if (msg.type === 'match:roll') {
            const matchId = typeof payload.matchId === 'string' ? payload.matchId : '';
            const match = store.matches.get(matchId);
            if (!match) return;
            const color = getSeatColorForUser(match, sender.id);
            if (!color) return;
            performServerRoll(match, color);
            return;
          }

          if (msg.type === 'match:move') {
            const matchId = typeof payload.matchId === 'string' ? payload.matchId : '';
            const tokenIndex = Number(payload.tokenIndex);
            const match = store.matches.get(matchId);
            if (!match) return;
            const color = getSeatColorForUser(match, sender.id);
            if (!color) return;
            performServerMove(match, color, tokenIndex);
            return;
          }

          if (msg.type === 'match:forfeit') {
            const matchId = typeof payload.matchId === 'string' ? payload.matchId : '';
            const match = store.matches.get(matchId);
            if (!match || match.phase === 'FINISHED') return;
            const color = getSeatColorForUser(match, sender.id);
            if (!color) return;
            handleSeatEliminationOrForfeit(match, color, 'forfeit');
          }
        } catch (err) {
          console.error('WebSocket message error:', err);
        }
      });

      ws.on('close', () => {
        clients.delete(meta);
        if (meta.userId) {
          const set = userSockets.get(meta.userId);
          set?.delete(ws);
          if (!set || set.size === 0) {
            userSockets.delete(meta.userId);
            const user = store.users.get(meta.userId);
            if (user && !user.isBot) {
              store.markUserOnline(user.id, false);
              if (isRtdbTrackedUser(user)) {
                void patchUserFieldsInRtdb(user.id, { online: false }, { isOnline: false, online: false });
              }
            }
            const activeMatch = store.getActiveMatchForUser(meta.userId);
            if (activeMatch) {
              const seatColor = getSeatColorForUser(activeMatch, meta.userId);
              if (seatColor && activeMatch.players[seatColor]) {
                activeMatch.players[seatColor]!.connected = false;
                activeMatch.players[seatColor]!.disconnectedAt = Date.now();
                broadcastMatchState(activeMatch);
              }
            }
            broadcastLobbyState();
            broadcastAdminDashboard();
          }
        }
      });
    });

    return wss;
  };

  const startBackgroundTimers = (): (() => void) => {
    const heartbeatTimer = setInterval(() => {
      for (const client of clients) {
        if (client.ws.readyState !== WebSocket.OPEN) continue;
        if (client.isAlive === false) {
          client.ws.terminate();
          continue;
        }
        client.isAlive = false;
        try {
          client.ws.ping();
        } catch {
          client.ws.terminate();
        }
      }
    }, 5_000);

    const withdrawalTimer = setInterval(() => {
      void reconcileExpiredWithdrawals().catch(() => false);
    }, 60_000);

    const matchLoopTimer = setInterval(() => {
      const now = Date.now();
      for (const match of store.matches.values()) {
        if (match.phase === 'FINISHED') continue;

        const activeSeatOrder = getActiveSeatOrder(match);
        for (const color of activeSeatOrder) {
          const seat = match.players[color];
          if (seat && !seat.eliminated && !seat.isBot && !seat.connected && seat.disconnectedAt) {
            if (now - seat.disconnectedAt >= DISCONNECT_GRACE_MS) {
              handleSeatEliminationOrForfeit(match, color, 'disconnect_timeout');
              if ((match.phase as string) === 'FINISHED') break;
            }
          }
        }

        if ((match.phase as string) === 'FINISHED') continue;

        const activeTurnSeat = match.players[match.currentTurn];
        if (activeTurnSeat && !activeTurnSeat.eliminated && !activeTurnSeat.isBot && !activeTurnSeat.connected) {
          match.turnDeadline = Math.max(match.turnDeadline, now + 2_000);
          continue;
        }

        if (now >= match.turnDeadline) {
          const timedOutColor = match.currentTurn;
          const nextColor = getNextActiveSeatColor(activeSeatOrder, timedOutColor, match.players);
          const timedOutSeat = match.players[timedOutColor];
          if (timedOutSeat) {
            match.moveLog.unshift({
              id: `log_${crypto.randomBytes(4).toString('hex')}`,
              color: timedOutColor,
              playerName: timedOutSeat.displayName,
              text: 'Turn timed out (20s) — passing turn',
              timestamp: now,
            });
            match.moveLog = match.moveLog.slice(0, 30);
          }
          advanceTurn(match, nextColor);
        }
      }
    }, 1000);

    return () => {
      clearInterval(heartbeatTimer);
      clearInterval(withdrawalTimer);
      clearInterval(matchLoopTimer);
    };
  };

  return {
    app,
    attachWebSocketServer,
    startBackgroundTimers,
  };
}
