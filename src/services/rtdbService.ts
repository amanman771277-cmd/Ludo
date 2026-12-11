import {
  equalTo,
  get,
  limitToLast,
  onDisconnect,
  onValue,
  orderByChild,
  orderByKey,
  query,
  ref,
  remove,
  runTransaction,
  serverTimestamp as rtdbServerTimestamp,
  set,
  update,
  type Unsubscribe,
} from 'firebase/database';
import type { User as FirebaseUser } from 'firebase/auth';
import {
  handleFirestoreError,
  OperationType,
  rtdb,
} from '../firebase';
import type {
  AdminDashboardPayload,
  ChallengeInvite,
  DepositRecord,
  FavoritePlayerEntry,
  LedgerEntry,
  MatchMoveLogItem,
  MatchState,
  PayoutAccountSettings,
  PlayerSeatColor,
  SmsLogRecord,
  SystemConfig,
  UserMatchRecord,
  UserProfile,
  WithdrawalRequest,
} from '../shared/types';
import { normalizeFavoriteEntries } from '../shared/matchHistory';
import { getActiveSeatOrder, getNextActiveSeatColor } from '../shared/ludoEngine';
import {
  computeMatchStats,
  DEFAULT_SYSTEM_CONFIG,
  isDesignatedAdminAccount,
  makeDocId,
  mapDocToDeposit,
  mapDocToLedger,
  mapDocToSmsLog,
  mapDocToUserProfile,
  mapDocToWithdrawal,
  normalizeChallengeInvite,
  normalizeMatchState,
  normalizePhone,
  normalizeTxCode,
  toSafeArray,
  type LiveLobbyPlayer,
} from './dbMappers';
import {
  getMatchCommissionPercent,
  sanitizeCommissionRate,
} from '../shared/feeCalculator';
import {
  compactTransactionRef,
  doesSmsRecordMatchRef,
  extractSmsRecordFields,
  parseBankSmsPayload,
  verifyDepositMatch,
  type NormalizedStoredSmsRecord,
} from '../shared/smsParser';
import {
  applyClientForfeit,
  applyClientMove,
  applyClientPassTurn,
  applyClientRoll,
} from './localMatchEngine';

let rtdbServerTimeOffsetMs = 0;
let rtdbServerTimeListenerBound = false;

function ensureRtdbServerTimeSync(): void {
  if (!rtdb || rtdbServerTimeListenerBound) return;
  rtdbServerTimeListenerBound = true;
  try {
    onValue(
      ref(rtdb, '.info/serverTimeOffset'),
      (snap) => {
        const val = Number(snap.val() ?? 0);
        if (Number.isFinite(val)) {
          rtdbServerTimeOffsetMs = val;
        }
      },
      () => {
        // Ignore offset listener errors
      }
    );
  } catch {
    // Ignore listener setup failures
  }
}

export function getRtdbServerNow(): number {
  ensureRtdbServerTimeSync();
  return Date.now() + rtdbServerTimeOffsetMs;
}

function isRtdbPermissionOrTransportError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const msg = err.message.toLowerCase();
  return (
    msg.includes('permission') ||
    msg.includes('offline') ||
    msg.includes('disconnected') ||
    msg.includes('network')
  );
}

function entriesFromSnapshot(val: unknown): Array<[string, Record<string, unknown>]> {
  if (!val || typeof val !== 'object') return [];
  return Object.entries(val as Record<string, unknown>).filter(
    (entry): entry is [string, Record<string, unknown>] =>
      Boolean(entry[1] && typeof entry[1] === 'object')
  );
}

export async function fetchUserProfileByUidRtdb(uid: string): Promise<UserProfile | null> {
  if (!rtdb) return null;
  const path = `users/${uid}`;
  try {
    const snap = await get(ref(rtdb, path));
    if (!snap.exists()) return null;
    return mapDocToUserProfile(uid, snap.val() as Record<string, unknown>);
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, path);
  }
}

export async function ensureDefaultSystemSettingsIfAdminRtdb(isAdmin: boolean): Promise<void> {
  if (!rtdb || !isAdmin) return;
  const path = 'systemSettings/club';
  try {
    const clubRef = ref(rtdb, path);
    const snap = await get(clubRef);
    if (!snap.exists()) {
      await set(clubRef, {
        stakeTiers: DEFAULT_SYSTEM_CONFIG.stakeTiers,
        minDepositETB: DEFAULT_SYSTEM_CONFIG.minDepositETB,
        maxDepositETB: DEFAULT_SYSTEM_CONFIG.maxDepositETB,
        commissionRate: DEFAULT_SYSTEM_CONFIG.commissionRate,
        withdrawalCooldownMs: DEFAULT_SYSTEM_CONFIG.withdrawalCooldownMs,
        withdrawalRefundWindowMs: DEFAULT_SYSTEM_CONFIG.withdrawalRefundWindowMs,
        totalCommissionEarnedETB: 0,
        completedMatchesCount: 0,
        createdAt: rtdbServerTimestamp(),
        updatedAt: rtdbServerTimestamp(),
      });
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, path);
  }
}

export async function completeGoogleProfileOnboardingRtdb(input: {
  firebaseUser: FirebaseUser;
  fullName: string;
  phoneNumber: string;
}): Promise<UserProfile> {
  if (!rtdb) {
    throw new Error('Firebase Realtime Database is not initialized.');
  }

  const normalizedPhone = normalizePhone(input.phoneNumber);
  if (!normalizedPhone) {
    throw new Error('Please enter a valid Ethiopian phone number (e.g. 0911223344).');
  }

  const cleanName = input.fullName.trim().slice(0, 60);
  if (cleanName.length < 2) {
    throw new Error('Please enter your full name (at least 2 characters).');
  }

  const uid = input.firebaseUser.uid;
  const email = input.firebaseUser.email ?? `${uid}@google.user`;
  const handle = `@${cleanName.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 28) || 'player'}`;
  const nowMs = Date.now();

  try {
    const existingUserSnap = await get(ref(rtdb, `users/${uid}`));
    if (existingUserSnap.exists()) {
      return mapDocToUserProfile(uid, existingUserSnap.val() as Record<string, unknown>);
    }

    const phoneSnap = await get(ref(rtdb, `phoneIndex/${normalizedPhone}`));
    if (phoneSnap.exists()) {
      const phoneVal = phoneSnap.val() as Record<string, unknown>;
      if (phoneVal.userId !== uid) {
        throw new Error(
          'This phone number is already linked to another account. Only one account per phone number is allowed.'
        );
      }
    }

    const updates: Record<string, unknown> = {
      [`phoneIndex/${normalizedPhone}`]: {
        userId: uid,
        phoneNumber: normalizedPhone,
        createdAt: rtdbServerTimestamp(),
        updatedAt: rtdbServerTimestamp(),
      },
      [`users/${uid}`]: {
        id: uid,
        email,
        displayName: cleanName,
        handle,
        phoneNumber: normalizedPhone,
        isAdmin: false,
        balanceETB: 0,
        lockedStakeETB: 0,
        lockedWithdrawalETB: 0,
        lastDepositAtMs: null,
        online: true,
        currentTier: 100,
        status: 'active',
        wins: 0,
        losses: 0,
        matchesPlayed: 0,
        matchStats: computeMatchStats(0, 0, 0),
        matchHistory: [],
        rev: 1,
        payoutSettings: {
          preferredMethod: 'Telebirr',
          telebirr: {
            phoneNumber: normalizedPhone,
            accountHolderName: cleanName,
          },
        },
        createdAt: rtdbServerTimestamp(),
        updatedAt: rtdbServerTimestamp(),
      },
      [`lobbyPresence/${uid}`]: {
        userId: uid,
        displayName: cleanName,
        handle,
        currentTier: 100,
        balanceETB: 0,
        wins: 0,
        isOnline: true,
        isAdmin: false,
        status: 'active',
        lastActiveAtMs: nowMs,
        updatedAt: rtdbServerTimestamp(),
      },
    };

    await update(ref(rtdb), updates);

    const created = await fetchUserProfileByUidRtdb(uid);
    if (!created) {
      throw new Error('Failed to load newly created player profile.');
    }
    return created;
  } catch (err) {
    if (isRtdbPermissionOrTransportError(err)) {
      handleFirestoreError(err, OperationType.CREATE, `users/${uid}`);
    }
    throw err;
  }
}

export function subscribeSystemSettingsRtdb(
  onUpdate: (settings: {
    config: SystemConfig;
    totalCommissionEarnedETB: number;
    completedMatchesCount: number;
  }) => void
): Unsubscribe {
  if (!rtdb) return () => {};
  return onValue(
    ref(rtdb, 'systemSettings/club'),
    (snap) => {
      if (!snap.exists()) return;
      const d = snap.val() as Record<string, unknown>;
      const parsedTiers = toSafeArray<unknown>(d.stakeTiers)
        .map(Number)
        .filter((n) => Number.isFinite(n) && n >= 10);
      const stakeTiers = parsedTiers.length > 0 ? parsedTiers : DEFAULT_SYSTEM_CONFIG.stakeTiers;
      onUpdate({
        config: {
          stakeTiers,
          minDepositETB: Number(d.minDepositETB ?? DEFAULT_SYSTEM_CONFIG.minDepositETB),
          maxDepositETB: Number(d.maxDepositETB ?? DEFAULT_SYSTEM_CONFIG.maxDepositETB),
          commissionRate: sanitizeCommissionRate(
            d.commissionRate,
            DEFAULT_SYSTEM_CONFIG.commissionRate
          ),
          withdrawalCooldownMs: Number(
            d.withdrawalCooldownMs ?? DEFAULT_SYSTEM_CONFIG.withdrawalCooldownMs
          ),
          withdrawalRefundWindowMs: Number(
            d.withdrawalRefundWindowMs ?? DEFAULT_SYSTEM_CONFIG.withdrawalRefundWindowMs
          ),
        },
        totalCommissionEarnedETB: Number(d.totalCommissionEarnedETB ?? 0),
        completedMatchesCount: Number(d.completedMatchesCount ?? 0),
      });
    },
    (err) => {
      console.warn('RTDB system settings listener notice:', err.message);
    }
  );
}

export function subscribeUserProfileRtdb(
  uid: string,
  onUpdate: (user: UserProfile | null) => void,
  onError?: (err: unknown) => void
): Unsubscribe {
  if (!rtdb) return () => {};
  const path = `users/${uid}`;
  return onValue(
    ref(rtdb, path),
    (snap) => {
      if (!snap.exists()) {
        onUpdate(null);
        return;
      }
      onUpdate(mapDocToUserProfile(uid, snap.val() as Record<string, unknown>));
    },
    (err) => {
      onError?.(err);
      handleFirestoreError(err, OperationType.GET, path);
    }
  );
}

export function subscribeUserDepositsRtdb(
  uid: string,
  onUpdate: (deposits: DepositRecord[]) => void
): Unsubscribe {
  if (!rtdb) return () => {};
  const path = 'deposits';
  const q = query(ref(rtdb, path), orderByChild('userId'), equalTo(uid));
  return onValue(
    q,
    (snap) => {
      const items = entriesFromSnapshot(snap.val())
        .map(([id, data]) => mapDocToDeposit(id, data))
        .sort((a, b) => b.createdAt - a.createdAt);
      onUpdate(items);
    },
    (err) => {
      console.warn('RTDB user deposits listener notice:', err.message);
    }
  );
}

export function subscribeUserWithdrawalsRtdb(
  uid: string,
  onUpdate: (withdrawals: WithdrawalRequest[]) => void
): Unsubscribe {
  if (!rtdb) return () => {};
  const path = 'withdrawals';
  const q = query(ref(rtdb, path), orderByChild('userId'), equalTo(uid));
  return onValue(
    q,
    (snap) => {
      const items = entriesFromSnapshot(snap.val())
        .map(([id, data]) => mapDocToWithdrawal(id, data))
        .sort((a, b) => b.createdAt - a.createdAt);
      onUpdate(items);
    },
    (err) => {
      console.warn('RTDB user withdrawals listener notice:', err.message);
    }
  );
}

export function subscribeUserLedgerRtdb(
  uid: string,
  onUpdate: (ledger: LedgerEntry[]) => void
): Unsubscribe {
  if (!rtdb) return () => {};
  const path = 'ledger';
  const q = query(ref(rtdb, path), orderByChild('userId'), equalTo(uid));
  return onValue(
    q,
    (snap) => {
      const items = entriesFromSnapshot(snap.val())
        .map(([id, data]) => mapDocToLedger(id, data))
        .sort((a, b) => b.createdAt - a.createdAt)
        .slice(0, 40);
      onUpdate(items);
    },
    (err) => {
      console.warn('RTDB user ledger listener notice:', err.message);
    }
  );
}

export function subscribeLiveLobbyPresenceRtdb(
  onUpdate: (players: LiveLobbyPlayer[]) => void
): Unsubscribe {
  if (!rtdb) return () => {};
  ensureRtdbServerTimeSync();
  return onValue(
    ref(rtdb, 'lobbyPresence'),
    (snap) => {
      const players: LiveLobbyPlayer[] = [];
      for (const [id, data] of entriesFromSnapshot(snap.val())) {
        const uid = String(data.userId ?? id);
        const handleStr = String(data.handle ?? '@player');
        const isBot =
          Boolean(data.isBot) ||
          uid === 'bot_club' ||
          uid === 'addis_club_bot' ||
          id === 'bot_club' ||
          id === 'addis_club_bot' ||
          handleStr.toLowerCase() === '@club_sparring';
        const isAdmin = Boolean(data.isAdmin);
        const status = data.status === 'suspended' ? 'suspended' : 'active';
        const isOnline = Boolean(data.isOnline ?? data.online);
        if (isBot || isAdmin || status !== 'active' || !isOnline) continue;

        const telegramId =
          typeof data.telegramId === 'string' && data.telegramId.trim().length > 0
            ? data.telegramId.trim()
            : /^\d{4,20}$/.test(uid)
              ? uid
              : undefined;
        const telegramUsername =
          typeof data.telegramUsername === 'string' && data.telegramUsername.trim().length > 0
            ? data.telegramUsername.trim()
            : undefined;
        const inferredProvider: UserProfile['authProvider'] =
          data.authProvider === 'telegram' ||
          data.authProvider === 'local' ||
          data.authProvider === 'google'
            ? data.authProvider
            : telegramId
              ? 'telegram'
              : uid.startsWith('usr_')
                ? 'local'
                : 'google';

        const rawActive = Number(data.lastActiveAtMs ?? data.updatedAt ?? 0);
        const lastActiveAtMs = Number.isFinite(rawActive) && rawActive > 0 ? rawActive : 0;
        const wins = Number(data.wins ?? 0);
        players.push({
          lastActiveAtMs,
          profile: {
            id: uid,
            authProvider: inferredProvider,
            ...(telegramId ? { telegramId } : {}),
            ...(telegramUsername ? { telegramUsername } : {}),
            displayName: String(data.displayName ?? 'Player'),
            handle: handleStr,
            isAdmin: false,
            balanceETB: Number(data.balanceETB ?? 0),
            lockedStakeETB: 0,
            lockedWithdrawalETB: 0,
            lastDepositAt: null,
            online: true,
            currentTier: Number(data.currentTier ?? 100),
            status: 'active',
            wins,
            losses: 0,
            matchesPlayed: wins,
            matchStats: computeMatchStats(wins, wins, 0),
          },
        });
      }
      onUpdate(players);
    },
    (err) => {
      console.warn('RTDB live lobby presence listener notice:', err.message);
    }
  );
}

function isTelegramAdminHandleOrUsername(username: unknown): boolean {
  if (typeof username !== 'string') return false;
  return username.trim().replace(/^@+/, '').toLowerCase() === 'amanman777';
}

export async function upsertLobbyPresenceByUidRtdb(uid: string, isOnline: boolean): Promise<void> {
  if (!rtdb || !uid || uid === 'bot_club' || uid === 'usr_admin') return;
  ensureRtdbServerTimeSync();
  try {
    const [userSnap, presenceSnap] = await Promise.all([
      get(ref(rtdb, `users/${uid}`)),
      get(ref(rtdb, `lobbyPresence/${uid}`)),
    ]);
    if (!userSnap.exists()) return;
    const u = userSnap.val() as Record<string, unknown>;
    if (Boolean(u.isBot)) return;

    const tgUsername =
      typeof u.telegramUsername === 'string' && u.telegramUsername.trim().length > 0
        ? u.telegramUsername.trim()
        : undefined;
    const tgId =
      typeof u.telegramId === 'string' && u.telegramId.trim().length > 0
        ? u.telegramId.trim()
        : /^\d{4,20}$/.test(uid)
          ? uid
          : undefined;
    const authProvider: UserProfile['authProvider'] =
      u.authProvider === 'telegram' || u.authProvider === 'local' || u.authProvider === 'google'
        ? u.authProvider
        : tgId
          ? 'telegram'
          : uid.startsWith('usr_')
            ? 'local'
            : 'google';

    const docIsAdmin = Boolean(u.isAdmin) || isTelegramAdminHandleOrUsername(tgUsername);
    const effectiveAdmin =
      docIsAdmin ||
      isDesignatedAdminAccount({
        email: typeof u.email === 'string' ? u.email : undefined,
        phoneNumber: typeof u.phoneNumber === 'string' ? u.phoneNumber : undefined,
      });
    const userStatus = u.status === 'suspended' ? 'suspended' : 'active';
    const nextOnline = Boolean(isOnline && !effectiveAdmin && userStatus === 'active');
    if (!presenceSnap.exists() && !nextOnline) return;

    const presenceRef = ref(rtdb, `lobbyPresence/${uid}`);
    if (nextOnline) {
      await onDisconnect(presenceRef)
        .update({
          isOnline: false,
          online: false,
          updatedAt: rtdbServerTimestamp(),
        })
        .catch(() => {});
    } else {
      await onDisconnect(presenceRef).cancel().catch(() => {});
    }

    await set(presenceRef, {
      userId: uid,
      id: uid,
      authProvider,
      ...(tgId ? { telegramId: tgId } : {}),
      ...(tgUsername ? { telegramUsername: tgUsername } : {}),
      displayName: String(u.displayName ?? 'Player'),
      handle: String(u.handle ?? '@player'),
      currentTier: Number(u.currentTier ?? 100),
      balanceETB: Number(u.balanceETB ?? 0),
      wins: Number(u.wins ?? 0),
      isOnline: nextOnline,
      online: nextOnline,
      isAdmin: effectiveAdmin,
      status: userStatus,
      lastActiveAtMs: getRtdbServerNow(),
      updatedAt: rtdbServerTimestamp(),
    });
  } catch {
    // Non-fatal on tab close or unauthenticated race
  }
}

export async function updateUserProfileNameRtdb(uid: string, cleanName: string): Promise<void> {
  if (!rtdb) return;
  const path = `users/${uid}`;
  const handle = `@${cleanName.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 28) || 'player'}`;
  try {
    const presenceSnap = await get(ref(rtdb, `lobbyPresence/${uid}`));
    const updates: Record<string, unknown> = {
      [`users/${uid}/displayName`]: cleanName,
      [`users/${uid}/handle`]: handle,
      [`users/${uid}/updatedAt`]: rtdbServerTimestamp(),
    };
    if (presenceSnap.exists()) {
      updates[`lobbyPresence/${uid}/displayName`] = cleanName;
      updates[`lobbyPresence/${uid}/handle`] = handle;
      updates[`lobbyPresence/${uid}/lastActiveAtMs`] = getRtdbServerNow();
      updates[`lobbyPresence/${uid}/updatedAt`] = rtdbServerTimestamp();
    }
    await update(ref(rtdb), updates);
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}

export async function updateUserPayoutSettingsRtdb(
  uid: string,
  payoutSettings: PayoutAccountSettings
): Promise<void> {
  if (!rtdb) return;
  const path = `users/${uid}`;
  const cleanSettings: PayoutAccountSettings = {
    preferredMethod: payoutSettings.preferredMethod,
    ...(payoutSettings.telebirr ? { telebirr: payoutSettings.telebirr } : {}),
    ...(payoutSettings.cbe ? { cbe: payoutSettings.cbe } : {}),
  };
  try {
    await update(ref(rtdb, path), {
      payoutSettings: cleanSettings,
      updatedAt: rtdbServerTimestamp(),
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}

export async function updateUserTierRtdb(uid: string, currentTier: number): Promise<void> {
  if (!rtdb) return;
  ensureRtdbServerTimeSync();
  const path = `users/${uid}`;
  try {
    const [userSnap, presenceSnap] = await Promise.all([
      get(ref(rtdb, `users/${uid}`)),
      get(ref(rtdb, `lobbyPresence/${uid}`)),
    ]);
    const updates: Record<string, unknown> = {
      [`users/${uid}/currentTier`]: currentTier,
      [`users/${uid}/updatedAt`]: rtdbServerTimestamp(),
    };
    const nowServerMs = getRtdbServerNow();
    if (presenceSnap.exists()) {
      updates[`lobbyPresence/${uid}/currentTier`] = currentTier;
      updates[`lobbyPresence/${uid}/lastActiveAtMs`] = nowServerMs;
      updates[`lobbyPresence/${uid}/updatedAt`] = rtdbServerTimestamp();
      if (userSnap.exists()) {
        const u = userSnap.val() as Record<string, unknown>;
        const effectiveAdmin =
          Boolean(u.isAdmin) ||
          isTelegramAdminHandleOrUsername(u.telegramUsername) ||
          isDesignatedAdminAccount({
            email: typeof u.email === 'string' ? u.email : undefined,
            phoneNumber: typeof u.phoneNumber === 'string' ? u.phoneNumber : undefined,
          });
        const userStatus = u.status === 'suspended' ? 'suspended' : 'active';
        if (!effectiveAdmin && userStatus === 'active') {
          updates[`lobbyPresence/${uid}/isOnline`] = true;
          updates[`lobbyPresence/${uid}/online`] = true;
        }
      }
    } else if (userSnap.exists()) {
      const u = userSnap.val() as Record<string, unknown>;
      const docIsAdmin = Boolean(u.isAdmin) || isTelegramAdminHandleOrUsername(u.telegramUsername);
      const effectiveAdmin =
        docIsAdmin ||
        isDesignatedAdminAccount({
          email: typeof u.email === 'string' ? u.email : undefined,
          phoneNumber: typeof u.phoneNumber === 'string' ? u.phoneNumber : undefined,
        });
      const userStatus = u.status === 'suspended' ? 'suspended' : 'active';
      if (!effectiveAdmin && userStatus === 'active' && !Boolean(u.isBot)) {
        const tgUsername =
          typeof u.telegramUsername === 'string' && u.telegramUsername.trim().length > 0
            ? u.telegramUsername.trim()
            : undefined;
        const tgId =
          typeof u.telegramId === 'string' && u.telegramId.trim().length > 0
            ? u.telegramId.trim()
            : /^\d{4,20}$/.test(uid)
              ? uid
              : undefined;
        const authProvider: UserProfile['authProvider'] =
          u.authProvider === 'telegram' || u.authProvider === 'local' || u.authProvider === 'google'
            ? u.authProvider
            : tgId
              ? 'telegram'
              : uid.startsWith('usr_')
                ? 'local'
                : 'google';
        updates[`lobbyPresence/${uid}`] = {
          userId: uid,
          id: uid,
          authProvider,
          ...(tgId ? { telegramId: tgId } : {}),
          ...(tgUsername ? { telegramUsername: tgUsername } : {}),
          displayName: String(u.displayName ?? 'Player'),
          handle: String(u.handle ?? '@player'),
          currentTier,
          balanceETB: Number(u.balanceETB ?? 0),
          wins: Number(u.wins ?? 0),
          isOnline: true,
          online: true,
          isAdmin: false,
          status: userStatus,
          lastActiveAtMs: nowServerMs,
          updatedAt: rtdbServerTimestamp(),
        };
      }
    }
    await update(ref(rtdb), updates);
  } catch (err) {
    if (isRtdbPermissionOrTransportError(err)) {
      handleFirestoreError(err, OperationType.UPDATE, path);
    }
  }
}

interface ClientSmsCandidate extends NormalizedStoredSmsRecord {
  source: 'smsLogs' | 'sms_webhooks';
}

async function isTxCodeEntryActiveRtdb(
  txVal: unknown,
  excludeDepositId?: string
): Promise<boolean> {
  if (!rtdb || !txVal || typeof txVal !== 'object') return false;
  const rec = txVal as Record<string, unknown>;
  if (rec.status === 'Verified') return true;
  const linkedDepId = typeof rec.depositId === 'string' ? rec.depositId : '';
  if (!linkedDepId) return true;
  if (excludeDepositId && linkedDepId === excludeDepositId) return false;
  try {
    const depSnap = await get(ref(rtdb, `deposits/${linkedDepId}`));
    if (!depSnap.exists()) return true;
    const depData = depSnap.val() as Record<string, unknown>;
    return depData.status !== 'Rejected';
  } catch {
    return true;
  }
}

async function querySmsCandidatesForRefRtdb(rawCode: string): Promise<ClientSmsCandidate[]> {
  if (!rtdb) return [];
  const trimmed = String(rawCode ?? '').trim();
  const rawLower = trimmed.toLowerCase();
  const norm = normalizeTxCode(rawCode);
  const compact = compactTransactionRef(rawCode);
  if (!compact || compact.length < 4 || norm === 'UNREADABLE') return [];

  const queries: Array<Promise<{ source: 'smsLogs' | 'sms_webhooks'; val: unknown }>> = [
    get(query(ref(rtdb, 'sms_webhooks'), orderByChild('compactRef'), equalTo(compact)))
      .then((s) => ({ source: 'sms_webhooks' as const, val: s.val() }))
      .catch(() => ({ source: 'sms_webhooks' as const, val: null })),
    get(query(ref(rtdb, 'sms_webhooks'), orderByChild('referenceId'), equalTo(norm)))
      .then((s) => ({ source: 'sms_webhooks' as const, val: s.val() }))
      .catch(() => ({ source: 'sms_webhooks' as const, val: null })),
    get(query(ref(rtdb, 'sms_webhooks'), orderByKey(), limitToLast(300)))
      .then((s) => ({ source: 'sms_webhooks' as const, val: s.val() }))
      .catch(() => ({ source: 'sms_webhooks' as const, val: null })),
    get(query(ref(rtdb, 'smsLogs'), orderByChild('compactRef'), equalTo(compact)))
      .then((s) => ({ source: 'smsLogs' as const, val: s.val() }))
      .catch(() => ({ source: 'smsLogs' as const, val: null })),
    get(query(ref(rtdb, 'smsLogs'), orderByChild('referenceId'), equalTo(norm)))
      .then((s) => ({ source: 'smsLogs' as const, val: s.val() }))
      .catch(() => ({ source: 'smsLogs' as const, val: null })),
    get(query(ref(rtdb, 'smsLogs'), orderByKey(), limitToLast(200)))
      .then((s) => ({ source: 'smsLogs' as const, val: s.val() }))
      .catch(() => ({ source: 'smsLogs' as const, val: null })),
  ];

  if (rawLower && rawLower !== norm) {
    queries.push(
      get(query(ref(rtdb, 'sms_webhooks'), orderByChild('referenceId'), equalTo(rawLower)))
        .then((s) => ({ source: 'sms_webhooks' as const, val: s.val() }))
        .catch(() => ({ source: 'sms_webhooks' as const, val: null })),
      get(query(ref(rtdb, 'smsLogs'), orderByChild('referenceId'), equalTo(rawLower)))
        .then((s) => ({ source: 'smsLogs' as const, val: s.val() }))
        .catch(() => ({ source: 'smsLogs' as const, val: null }))
    );
  }
  if (trimmed && trimmed !== norm && trimmed !== rawLower) {
    queries.push(
      get(query(ref(rtdb, 'sms_webhooks'), orderByChild('referenceId'), equalTo(trimmed)))
        .then((s) => ({ source: 'sms_webhooks' as const, val: s.val() }))
        .catch(() => ({ source: 'sms_webhooks' as const, val: null }))
    );
  }

  const results = await Promise.all(queries);
  const dedup = new Map<string, ClientSmsCandidate>();
  for (const res of results) {
    for (const [id, data] of entriesFromSnapshot(res.val)) {
      const normalized = extractSmsRecordFields(id, data);
      if (!doesSmsRecordMatchRef(normalized, rawCode)) continue;
      dedup.set(`${res.source}:${id}`, {
        ...normalized,
        source: res.source,
      });
    }
  }
  return Array.from(dedup.values());
}

export async function checkTxReferenceDuplicateRtdb(rawCode: string): Promise<boolean> {
  if (!rtdb) return false;
  const code = normalizeTxCode(rawCode);
  const compact = compactTransactionRef(rawCode);
  if (!compact || compact.length < 5 || code === 'UNREADABLE') return false;
  try {
    const [txCompactSnap, txNormSnap, depByCodeSnap, depByCompactSnap, smsCandidates] =
      await Promise.all([
        get(ref(rtdb, `txCodes/${compact}`)),
        code !== compact ? get(ref(rtdb, `txCodes/${code}`)) : Promise.resolve(null),
        get(query(ref(rtdb, 'deposits'), orderByChild('transactionCode'), equalTo(code))).catch(
          () => null
        ),
        get(query(ref(rtdb, 'deposits'), orderByChild('compactCode'), equalTo(compact))).catch(
          () => null
        ),
        querySmsCandidatesForRefRtdb(rawCode),
      ]);

    if (txCompactSnap.exists() && (await isTxCodeEntryActiveRtdb(txCompactSnap.val()))) {
      return true;
    }
    if (txNormSnap?.exists() && (await isTxCodeEntryActiveRtdb(txNormSnap.val()))) {
      return true;
    }
    if (
      entriesFromSnapshot(depByCodeSnap?.val()).some(([, d]) => d.status !== 'Rejected') ||
      entriesFromSnapshot(depByCompactSnap?.val()).some(([, d]) => d.status !== 'Rejected')
    ) {
      return true;
    }
    if (smsCandidates.some((s) => s.matched && doesSmsRecordMatchRef(s, rawCode))) {
      return true;
    }
    return false;
  } catch (err) {
    if (err instanceof Error && err.message.toLowerCase().includes('permission')) {
      return true;
    }
    return false;
  }
}

export async function submitDepositRtdb(input: {
  user: UserProfile;
  requestedAmountETB: number;
  extractedAmountETB: number | null;
  transactionCode: string;
  paymentMethod: string;
  paymentDetails: string;
  confidence: 'High' | 'Medium' | 'Low';
  mismatchFlag: boolean;
  screenshotDataUrl: string;
  screenshotProvider?: 'cloudinary' | 'inline';
}): Promise<DepositRecord> {
  if (!rtdb) {
    throw new Error('Firebase Realtime Database is not initialized.');
  }

  const normalizedCode = normalizeTxCode(input.transactionCode);
  const compactCode = compactTransactionRef(normalizedCode);
  if (!normalizedCode || compactCode.length < 5 || normalizedCode === 'UNREADABLE') {
    throw new Error('Please enter a valid CBE FT Number or Telebirr Transaction Reference ID.');
  }

  const depId = makeDocId('dep');
  const ledId = makeDocId('led');
  const nowMs = Date.now();
  const cleanUrl = input.screenshotDataUrl.slice(0, 2000);
  const providerVal = input.screenshotProvider ?? 'none';

  try {
    const [existingCompactSnap, existingNormSnap, depByCodeSnap, depByCompactSnap, smsCandidates] =
      await Promise.all([
        get(ref(rtdb, `txCodes/${compactCode}`)),
        normalizedCode !== compactCode
          ? get(ref(rtdb, `txCodes/${normalizedCode}`))
          : Promise.resolve(null),
        get(
          query(ref(rtdb, 'deposits'), orderByChild('transactionCode'), equalTo(normalizedCode))
        ).catch(() => null),
        get(query(ref(rtdb, 'deposits'), orderByChild('compactCode'), equalTo(compactCode))).catch(
          () => null
        ),
        querySmsCandidatesForRefRtdb(normalizedCode),
      ]);

    const txUsed =
      (existingCompactSnap.exists() && (await isTxCodeEntryActiveRtdb(existingCompactSnap.val()))) ||
      (existingNormSnap?.exists() && (await isTxCodeEntryActiveRtdb(existingNormSnap.val()))) ||
      entriesFromSnapshot(depByCodeSnap?.val()).some(([, d]) => d.status !== 'Rejected') ||
      entriesFromSnapshot(depByCompactSnap?.val()).some(([, d]) => d.status !== 'Rejected') ||
      smsCandidates.some((s) => s.matched && doesSmsRecordMatchRef(s, normalizedCode));

    if (txUsed) {
      throw new Error('This CBE / Telebirr Transaction ID has already been used.');
    }

    // Check if matching SMS already exists in sms_webhooks or smsLogs
    let matchedSms: ClientSmsCandidate | null = null;
    let firstMismatchReason: string | undefined;

    for (const candidate of smsCandidates) {
      if (candidate.matched) continue;
      const check = verifyDepositMatch({
        smsChannel: candidate.channel,
        smsRef: candidate.referenceId,
        smsAmount: candidate.amount,
        smsCandidateRefs: candidate.candidateCompactRefs,
        smsRawText: candidate.rawText,
        deposit: {
          status: 'Pending Review',
          transactionCode: normalizedCode,
          requestedAmountETB: input.requestedAmountETB,
          paymentMethod: input.paymentMethod,
        },
      });
      if (check.ok) {
        matchedSms = candidate;
        break;
      } else if (
        check.reason === 'amount_mismatch' ||
        check.reason === 'channel_mismatch' ||
        check.reason === 'invalid_amount'
      ) {
        firstMismatchReason = check.message;
      }
    }

    if (matchedSms) {
      // Atomic unique lock BEFORE crediting balance so concurrent/cross-account requests can NEVER double-credit
      let lockTaken = false;
      const lockTx = await runTransaction(ref(rtdb, `txCodes/${compactCode}`), (current) => {
        if (current !== null) return;
        lockTaken = true;
        return {
          depositId: depId,
          userId: input.user.id,
          referenceId: compactCode,
          status: 'Pending Review',
          createdAt: rtdbServerTimestamp(),
          updatedAt: rtdbServerTimestamp(),
        };
      });
      if (!lockTx.committed || !lockTaken) {
        throw new Error('This CBE / Telebirr Transaction ID has already been used.');
      }

      const displayChannel = matchedSms.channel === 'Unknown' ? 'Bank' : matchedSms.channel;
      const autoNote = `Auto-approved via ${displayChannel} SMS (${matchedSms.referenceId || normalizedCode})`;

      let nextBal = 0;
      const userTx = await runTransaction(ref(rtdb, `users/${input.user.id}`), (current) => {
        if (!current || typeof current !== 'object') return current;
        const uData = current as Record<string, unknown>;
        const curBal = Number(uData.balanceETB ?? 0);
        nextBal = Math.round((curBal + input.requestedAmountETB) * 100) / 100;
        return {
          ...uData,
          balanceETB: nextBal,
          lastDepositAtMs: nowMs,
          rev: (Number(uData.rev ?? 0) || 0) + 1,
          updatedAt: rtdbServerTimestamp(),
        };
      });

      if (!userTx.committed || !userTx.snapshot.exists()) {
        await set(ref(rtdb, `deposits/${depId}`), {
          id: depId,
          userId: input.user.id,
          userName: input.user.displayName.slice(0, 60),
          userPhone: (input.user.phoneNumber ?? input.user.handle).slice(0, 24),
          requestedAmountETB: input.requestedAmountETB,
          extractedAmountETB: input.extractedAmountETB,
          transactionCode: normalizedCode,
          compactCode,
          paymentMethod: input.paymentMethod.slice(0, 40),
          paymentDetails: input.paymentDetails.slice(0, 240),
          confidence: input.confidence,
          duplicateDetected: false,
          mismatchFlag: true,
          screenshotDataUrl: cleanUrl,
          screenshotProvider: providerVal,
          status: 'Rejected',
          adminNote: 'Unable to credit balance in Realtime Database.',
          createdAtMs: nowMs,
          reviewedAtMs: nowMs,
          createdAt: rtdbServerTimestamp(),
          updatedAt: rtdbServerTimestamp(),
        }).catch(() => {});
        await remove(ref(rtdb, `txCodes/${compactCode}`)).catch(() => {});
        throw new Error('Unable to credit deposit balance in Realtime Database.');
      }

      const presenceSnap = await get(ref(rtdb, `lobbyPresence/${input.user.id}`));
      const updates: Record<string, unknown> = {
        [`txCodes/${compactCode}/status`]: 'Verified',
        [`txCodes/${compactCode}/updatedAt`]: rtdbServerTimestamp(),
        [`deposits/${depId}`]: {
          id: depId,
          userId: input.user.id,
          userName: input.user.displayName.slice(0, 60),
          userPhone: (input.user.phoneNumber ?? input.user.handle).slice(0, 24),
          requestedAmountETB: input.requestedAmountETB,
          extractedAmountETB: input.extractedAmountETB,
          transactionCode: normalizedCode,
          compactCode,
          paymentMethod: input.paymentMethod.slice(0, 40),
          paymentDetails: input.paymentDetails.slice(0, 240),
          confidence: input.confidence,
          duplicateDetected: false,
          mismatchFlag: false,
          screenshotDataUrl: cleanUrl,
          screenshotProvider: providerVal,
          status: 'Verified',
          adminNote: autoNote.slice(0, 240),
          createdAtMs: nowMs,
          reviewedAtMs: nowMs,
          createdAt: rtdbServerTimestamp(),
          updatedAt: rtdbServerTimestamp(),
        },
        [`ledger/${ledId}`]: {
          id: ledId,
          userId: input.user.id,
          type: 'deposit',
          amountETB: input.requestedAmountETB,
          description: `Auto-verified deposit via ${displayChannel} SMS (${normalizedCode}) · 2h cooldown started`.slice(
            0,
            240
          ),
          status: 'Verified',
          createdAtMs: nowMs,
          createdAt: rtdbServerTimestamp(),
          updatedAt: rtdbServerTimestamp(),
        },
      };

      for (const s of smsCandidates) {
        if (doesSmsRecordMatchRef(s, normalizedCode)) {
          updates[`${s.source}/${s.id}/matched`] = true;
          updates[`${s.source}/${s.id}/matchedDepositId`] = depId;
          updates[`${s.source}/${s.id}/updatedAt`] = rtdbServerTimestamp();
        }
      }
      if (presenceSnap.exists()) {
        updates[`lobbyPresence/${input.user.id}/balanceETB`] = nextBal;
        updates[`lobbyPresence/${input.user.id}/updatedAt`] = rtdbServerTimestamp();
      }

      await update(ref(rtdb), updates);

      return {
        id: depId,
        userId: input.user.id,
        userName: input.user.displayName,
        userPhone: input.user.phoneNumber ?? input.user.handle,
        requestedAmountETB: input.requestedAmountETB,
        extractedAmountETB: input.extractedAmountETB,
        transactionCode: normalizedCode,
        paymentMethod: input.paymentMethod,
        paymentDetails: input.paymentDetails,
        confidence: input.confidence,
        duplicateDetected: false,
        mismatchFlag: false,
        screenshotDataUrl: cleanUrl,
        screenshotProvider: input.screenshotProvider,
        status: 'Verified',
        adminNote: autoNote,
        createdAt: nowMs,
        reviewedAt: nowMs,
      };
    }

    if (firstMismatchReason) {
      const rejectNote = firstMismatchReason.slice(0, 240);
      const updates: Record<string, unknown> = {
        [`deposits/${depId}`]: {
          id: depId,
          userId: input.user.id,
          userName: input.user.displayName.slice(0, 60),
          userPhone: (input.user.phoneNumber ?? input.user.handle).slice(0, 24),
          requestedAmountETB: input.requestedAmountETB,
          extractedAmountETB: input.extractedAmountETB,
          transactionCode: normalizedCode,
          compactCode,
          paymentMethod: input.paymentMethod.slice(0, 40),
          paymentDetails: input.paymentDetails.slice(0, 240),
          confidence: input.confidence,
          duplicateDetected: false,
          mismatchFlag: true,
          screenshotDataUrl: cleanUrl,
          screenshotProvider: providerVal,
          status: 'Rejected',
          adminNote: rejectNote,
          createdAtMs: nowMs,
          reviewedAtMs: nowMs,
          createdAt: rtdbServerTimestamp(),
          updatedAt: rtdbServerTimestamp(),
        },
        [`ledger/${ledId}`]: {
          id: ledId,
          userId: input.user.id,
          type: 'deposit',
          amountETB: 0,
          description: `Deposit rejected (${normalizedCode}): ${rejectNote}`.slice(0, 240),
          status: 'Rejected',
          createdAtMs: nowMs,
          createdAt: rtdbServerTimestamp(),
          updatedAt: rtdbServerTimestamp(),
        },
      };

      await update(ref(rtdb), updates);

      return {
        id: depId,
        userId: input.user.id,
        userName: input.user.displayName,
        userPhone: input.user.phoneNumber ?? input.user.handle,
        requestedAmountETB: input.requestedAmountETB,
        extractedAmountETB: input.extractedAmountETB,
        transactionCode: normalizedCode,
        paymentMethod: input.paymentMethod,
        paymentDetails: input.paymentDetails,
        confidence: input.confidence,
        duplicateDetected: false,
        mismatchFlag: true,
        screenshotDataUrl: cleanUrl,
        screenshotProvider: input.screenshotProvider,
        status: 'Rejected',
        adminNote: rejectNote,
        createdAt: nowMs,
        reviewedAt: nowMs,
      };
    }

    // Atomically reserve pending lock while server /api/deposits/firebase-notify verifies any unindexed/pending SMS records
    let pendingLockTaken = false;
    const pendingLockTx = await runTransaction(ref(rtdb, `txCodes/${compactCode}`), (current) => {
      if (current !== null) return;
      pendingLockTaken = true;
      return {
        depositId: depId,
        userId: input.user.id,
        referenceId: compactCode,
        status: 'Pending Review',
        createdAt: rtdbServerTimestamp(),
        updatedAt: rtdbServerTimestamp(),
      };
    });
    if (!pendingLockTx.committed || !pendingLockTaken) {
      throw new Error('This CBE / Telebirr Transaction ID has already been used.');
    }

    const updates: Record<string, unknown> = {
      [`deposits/${depId}`]: {
        id: depId,
        userId: input.user.id,
        userName: input.user.displayName.slice(0, 60),
        userPhone: (input.user.phoneNumber ?? input.user.handle).slice(0, 24),
        requestedAmountETB: input.requestedAmountETB,
        extractedAmountETB: input.extractedAmountETB,
        transactionCode: normalizedCode,
        compactCode,
        paymentMethod: input.paymentMethod.slice(0, 40),
        paymentDetails: input.paymentDetails.slice(0, 240),
        confidence: input.confidence,
        duplicateDetected: false,
        mismatchFlag: input.mismatchFlag,
        screenshotDataUrl: cleanUrl,
        screenshotProvider: providerVal,
        status: 'Pending Review',
        createdAtMs: nowMs,
        reviewedAtMs: null,
        createdAt: rtdbServerTimestamp(),
        updatedAt: rtdbServerTimestamp(),
      },
      [`ledger/${ledId}`]: {
        id: ledId,
        userId: input.user.id,
        type: 'deposit',
        amountETB: input.requestedAmountETB,
        description: `Deposit queued for review (${normalizedCode})`.slice(0, 240),
        status: 'Pending Review',
        createdAtMs: nowMs,
        createdAt: rtdbServerTimestamp(),
        updatedAt: rtdbServerTimestamp(),
      },
    };

    await update(ref(rtdb), updates);

    return {
      id: depId,
      userId: input.user.id,
      userName: input.user.displayName,
      userPhone: input.user.phoneNumber ?? input.user.handle,
      requestedAmountETB: input.requestedAmountETB,
      extractedAmountETB: input.extractedAmountETB,
      transactionCode: normalizedCode,
      paymentMethod: input.paymentMethod,
      paymentDetails: input.paymentDetails,
      confidence: input.confidence,
      duplicateDetected: false,
      mismatchFlag: input.mismatchFlag,
      screenshotDataUrl: cleanUrl,
      screenshotProvider: input.screenshotProvider,
      status: 'Pending Review',
      createdAt: nowMs,
      reviewedAt: null,
    };
  } catch (err) {
    if (err instanceof Error && err.message.includes('already been used')) {
      throw err;
    }
    if (isRtdbPermissionOrTransportError(err)) {
      handleFirestoreError(err, OperationType.WRITE, `deposits/${depId}`);
    }
    throw err;
  }
}

export async function reconcilePendingDepositRtdb(deposit: DepositRecord): Promise<{
  matched: boolean;
  rejected?: boolean;
  duplicate?: boolean;
  mismatchReason?: string;
}> {
  if (!rtdb || deposit.status !== 'Pending Review') return { matched: false };
  const compactCode = compactTransactionRef(deposit.transactionCode);
  if (!compactCode || compactCode.length < 4) return { matched: false };

  try {
    const [depByCompactSnap, txCodeSnap, smsCandidates] = await Promise.all([
      get(query(ref(rtdb, 'deposits'), orderByChild('compactCode'), equalTo(compactCode))).catch(
        () => null
      ),
      get(ref(rtdb, `txCodes/${compactCode}`)).catch(() => null),
      querySmsCandidatesForRefRtdb(deposit.transactionCode),
    ]);

    const otherVerified = entriesFromSnapshot(depByCompactSnap?.val()).some(
      ([id, d]) => id !== deposit.id && d.status === 'Verified'
    );
    const txUsedByOther =
      txCodeSnap?.exists() && (await isTxCodeEntryActiveRtdb(txCodeSnap.val(), deposit.id));
    const alreadyMatchedSms = smsCandidates.some(
      (s) => s.matched && doesSmsRecordMatchRef(s, deposit.transactionCode)
    );

    if (otherVerified || txUsedByOther || alreadyMatchedSms) {
      const dupReason = 'This CBE / Telebirr Transaction ID has already been used.';
      const nowMs = Date.now();
      let rejected = false;
      const depTx = await runTransaction(ref(rtdb, `deposits/${deposit.id}`), (current) => {
        if (!current || typeof current !== 'object') return current;
        const d = current as Record<string, unknown>;
        if (d.status !== 'Pending Review') return;
        rejected = true;
        return {
          ...d,
          status: 'Rejected',
          duplicateDetected: true,
          mismatchFlag: true,
          reviewedAtMs: nowMs,
          adminNote: dupReason,
          updatedAt: rtdbServerTimestamp(),
        };
      });
      if (depTx.committed && rejected) {
        const ledId = makeDocId('led');
        await set(ref(rtdb, `ledger/${ledId}`), {
          id: ledId,
          userId: deposit.userId,
          type: 'deposit',
          amountETB: 0,
          description: `Deposit rejected (${deposit.transactionCode}): ${dupReason}`.slice(0, 240),
          status: 'Rejected',
          createdAtMs: nowMs,
          createdAt: rtdbServerTimestamp(),
          updatedAt: rtdbServerTimestamp(),
        });
        return { matched: false, rejected: true, duplicate: true, mismatchReason: dupReason };
      }
      return { matched: false };
    }

    let firstMismatchReason: string | undefined;
    for (const candidate of smsCandidates) {
      if (candidate.matched) continue;
      const check = verifyDepositMatch({
        smsChannel: candidate.channel,
        smsRef: candidate.referenceId,
        smsAmount: candidate.amount,
        smsCandidateRefs: candidate.candidateCompactRefs,
        smsRawText: candidate.rawText,
        deposit,
      });
      if (!check.ok) {
        if (
          check.reason === 'amount_mismatch' ||
          check.reason === 'channel_mismatch' ||
          check.reason === 'invalid_amount'
        ) {
          firstMismatchReason = check.message;
        }
        continue;
      }

      const nowMs = Date.now();
      const displayChannel = candidate.channel === 'Unknown' ? 'Bank' : candidate.channel;
      const autoNote = `Auto-approved via ${displayChannel} SMS (${candidate.referenceId || deposit.transactionCode})`;

      // Atomic txCodes claim BEFORE crediting balance
      let txLockClaimed = false;
      const lockTx = await runTransaction(ref(rtdb, `txCodes/${compactCode}`), (current) => {
        if (current && typeof current === 'object') {
          const rec = current as Record<string, unknown>;
          if (rec.status === 'Verified' || rec.depositId !== deposit.id) {
            return;
          }
        }
        txLockClaimed = true;
        return {
          depositId: deposit.id,
          userId: deposit.userId,
          referenceId: compactCode,
          status: 'Verified',
          createdAt: (current as Record<string, unknown> | null)?.createdAt ?? nowMs,
          updatedAt: rtdbServerTimestamp(),
        };
      });

      if (!lockTx.committed || !txLockClaimed) {
        const dupReason = 'This CBE / Telebirr Transaction ID has already been used.';
        return { matched: false, rejected: true, duplicate: true, mismatchReason: dupReason };
      }

      let claimed = false;
      const depTx = await runTransaction(ref(rtdb, `deposits/${deposit.id}`), (current) => {
        if (!current || typeof current !== 'object') return current;
        const d = current as Record<string, unknown>;
        if (d.status !== 'Pending Review') return;
        claimed = true;
        return {
          ...d,
          status: 'Verified',
          mismatchFlag: false,
          reviewedAtMs: nowMs,
          adminNote: autoNote.slice(0, 240),
          updatedAt: rtdbServerTimestamp(),
        };
      });

      if (!depTx.committed || !claimed) {
        const freshSnap = await get(ref(rtdb, `deposits/${deposit.id}`));
        const freshStatus = freshSnap.exists()
          ? (freshSnap.val() as Record<string, unknown>).status
          : null;
        return { matched: freshStatus === 'Verified' };
      }

      let nextBal = 0;
      const userTx = await runTransaction(ref(rtdb, `users/${deposit.userId}`), (current) => {
        if (!current || typeof current !== 'object') return current;
        const uData = current as Record<string, unknown>;
        const curBal = Number(uData.balanceETB ?? 0);
        nextBal = Math.round((curBal + deposit.requestedAmountETB) * 100) / 100;
        return {
          ...uData,
          balanceETB: nextBal,
          lastDepositAtMs: nowMs,
          rev: (Number(uData.rev ?? 0) || 0) + 1,
          updatedAt: rtdbServerTimestamp(),
        };
      });

      const ledId = makeDocId('led');
      const updates: Record<string, unknown> = {
        [`ledger/${ledId}`]: {
          id: ledId,
          userId: deposit.userId,
          type: 'deposit',
          amountETB: deposit.requestedAmountETB,
          description: `Auto-verified deposit via ${displayChannel} SMS (${deposit.transactionCode}) · 2h cooldown started`.slice(
            0,
            240
          ),
          status: 'Verified',
          createdAtMs: nowMs,
          createdAt: rtdbServerTimestamp(),
          updatedAt: rtdbServerTimestamp(),
        },
      };

      for (const s of smsCandidates) {
        if (doesSmsRecordMatchRef(s, deposit.transactionCode)) {
          updates[`${s.source}/${s.id}/matched`] = true;
          updates[`${s.source}/${s.id}/matchedDepositId`] = deposit.id;
          updates[`${s.source}/${s.id}/updatedAt`] = rtdbServerTimestamp();
        }
      }
      if (userTx.snapshot.exists()) {
        const presenceSnap = await get(ref(rtdb, `lobbyPresence/${deposit.userId}`));
        if (presenceSnap.exists()) {
          updates[`lobbyPresence/${deposit.userId}/balanceETB`] = nextBal;
          updates[`lobbyPresence/${deposit.userId}/updatedAt`] = rtdbServerTimestamp();
        }
      }
      await update(ref(rtdb), updates);
      return { matched: true };
    }

    if (firstMismatchReason) {
      const nowMs = Date.now();
      const rejectNote = firstMismatchReason.slice(0, 240);
      let rejected = false;
      const depTx = await runTransaction(ref(rtdb, `deposits/${deposit.id}`), (current) => {
        if (!current || typeof current !== 'object') return current;
        const d = current as Record<string, unknown>;
        if (d.status !== 'Pending Review') return;
        rejected = true;
        return {
          ...d,
          status: 'Rejected',
          mismatchFlag: true,
          reviewedAtMs: nowMs,
          adminNote: rejectNote,
          updatedAt: rtdbServerTimestamp(),
        };
      });

      if (depTx.committed && rejected) {
        const ledId = makeDocId('led');
        await set(ref(rtdb, `ledger/${ledId}`), {
          id: ledId,
          userId: deposit.userId,
          type: 'deposit',
          amountETB: 0,
          description: `Deposit rejected (${deposit.transactionCode}): ${rejectNote}`.slice(0, 240),
          status: 'Rejected',
          createdAtMs: nowMs,
          createdAt: rtdbServerTimestamp(),
          updatedAt: rtdbServerTimestamp(),
        });
        if (
          txCodeSnap?.exists() &&
          (txCodeSnap.val() as Record<string, unknown>).depositId === deposit.id &&
          (txCodeSnap.val() as Record<string, unknown>).status !== 'Verified'
        ) {
          await remove(ref(rtdb, `txCodes/${compactCode}`)).catch(() => {});
        }
        return { matched: false, rejected: true, mismatchReason: firstMismatchReason };
      }
    }

    return { matched: false };
  } catch (err) {
    console.warn('RTDB deposit reconciliation notice:', err instanceof Error ? err.message : String(err));
    return { matched: false };
  }
}

export async function rejectUnmatchedDepositRtdb(
  deposit: DepositRecord,
  reason = 'Transaction ID not found in received bank SMS records.'
): Promise<{ rejected: boolean; reason: string }> {
  if (!rtdb || deposit.status !== 'Pending Review') {
    return { rejected: false, reason };
  }
  const compactCode = compactTransactionRef(deposit.transactionCode);
  const nowMs = Date.now();
  const rejectNote = reason.slice(0, 240);

  try {
    let rejected = false;
    const depTx = await runTransaction(ref(rtdb, `deposits/${deposit.id}`), (current) => {
      if (!current || typeof current !== 'object') return current;
      const d = current as Record<string, unknown>;
      if (d.status !== 'Pending Review') return;
      rejected = true;
      return {
        ...d,
        status: 'Rejected',
        mismatchFlag: true,
        reviewedAtMs: nowMs,
        adminNote: rejectNote,
        updatedAt: rtdbServerTimestamp(),
      };
    });

    if (!depTx.committed || !rejected) {
      return { rejected: false, reason: rejectNote };
    }

    const ledId = makeDocId('led');
    await set(ref(rtdb, `ledger/${ledId}`), {
      id: ledId,
      userId: deposit.userId,
      type: 'deposit',
      amountETB: 0,
      description: `Deposit rejected (${deposit.transactionCode}): ${rejectNote}`.slice(0, 240),
      status: 'Rejected',
      createdAtMs: nowMs,
      createdAt: rtdbServerTimestamp(),
      updatedAt: rtdbServerTimestamp(),
    });

    if (compactCode.length >= 4) {
      const txSnap = await get(ref(rtdb, `txCodes/${compactCode}`)).catch(() => null);
      if (
        txSnap?.exists() &&
        (txSnap.val() as Record<string, unknown>).depositId === deposit.id &&
        (txSnap.val() as Record<string, unknown>).status !== 'Verified'
      ) {
        await remove(ref(rtdb, `txCodes/${compactCode}`)).catch(() => {});
      }
    }

    return { rejected: true, reason: rejectNote };
  } catch (err) {
    console.warn('RTDB rejectUnmatchedDepositRtdb notice:', err instanceof Error ? err.message : String(err));
    return { rejected: false, reason: rejectNote };
  }
}

export async function createWithdrawalRtdb(input: {
  user: UserProfile;
  amountETB: number;
  payoutMethod: string;
  payoutAccount: string;
  accountHolder: string;
  config: SystemConfig;
}): Promise<{ withdrawal: WithdrawalRequest; nextBalanceETB: number; nextLockedWithdrawalETB: number }> {
  if (!rtdb) {
    throw new Error('Firebase Realtime Database is not initialized.');
  }

  const wdId = makeDocId('wd');
  const ledId = makeDocId('led');
  const nowMs = Date.now();
  const refundWindowMs = input.config.withdrawalRefundWindowMs || 24 * 60 * 60 * 1000;
  const refundDeadlineMs = nowMs + refundWindowMs;

  let nextBalanceETB = input.user.balanceETB;
  let nextLockedWithdrawalETB = input.user.lockedWithdrawalETB ?? 0;

  try {
    let validationError: string | null = null;
    const txRes = await runTransaction(ref(rtdb, `users/${input.user.id}`), (current) => {
      if (!current || typeof current !== 'object') return current;
      const userData = current as Record<string, unknown>;
      const currentBalance = Number(userData.balanceETB ?? 0);
      const currentLockedWd = Number(userData.lockedWithdrawalETB ?? 0);
      const lastDepositAtMs =
        typeof userData.lastDepositAtMs === 'number' ? userData.lastDepositAtMs : null;

      if (lastDepositAtMs !== null) {
        const unlockAt = lastDepositAtMs + input.config.withdrawalCooldownMs;
        if (nowMs < unlockAt) {
          validationError = '2-hour withdrawal cooldown is still active after your latest deposit.';
          return;
        }
      }

      if (input.amountETB > currentBalance) {
        validationError = 'Insufficient available balance.';
        return;
      }

      nextBalanceETB = Math.round((currentBalance - input.amountETB) * 100) / 100;
      nextLockedWithdrawalETB = Math.round((currentLockedWd + input.amountETB) * 100) / 100;

      return {
        ...userData,
        balanceETB: nextBalanceETB,
        lockedWithdrawalETB: nextLockedWithdrawalETB,
        rev: (Number(userData.rev ?? 0) || 0) + 1,
        updatedAt: rtdbServerTimestamp(),
      };
    });

    if (validationError) {
      throw new Error(validationError);
    }
    if (!txRes.committed || !txRes.snapshot.exists()) {
      throw new Error('User profile not found in Realtime Database.');
    }

    const presenceSnap = await get(ref(rtdb, `lobbyPresence/${input.user.id}`));
    const updates: Record<string, unknown> = {
      [`withdrawals/${wdId}`]: {
        id: wdId,
        userId: input.user.id,
        userName: input.user.displayName.slice(0, 60),
        amountETB: input.amountETB,
        payoutMethod: input.payoutMethod.trim().slice(0, 40),
        payoutAccount: input.payoutAccount.trim().slice(0, 40),
        accountHolder: input.accountHolder.trim().slice(0, 60),
        status: 'Pending',
        createdAtMs: nowMs,
        refundDeadlineMs,
        processedAtMs: null,
        createdAt: rtdbServerTimestamp(),
        updatedAt: rtdbServerTimestamp(),
      },
      [`ledger/${ledId}`]: {
        id: ledId,
        userId: input.user.id,
        type: 'withdrawal',
        amountETB: -input.amountETB,
        description: `Withdrawal held in escrow for ${input.payoutMethod} (${input.payoutAccount}) · 24h auto-refund protection`.slice(
          0,
          240
        ),
        status: 'Pending',
        createdAtMs: nowMs,
        createdAt: rtdbServerTimestamp(),
        updatedAt: rtdbServerTimestamp(),
      },
    };
    if (presenceSnap.exists()) {
      updates[`lobbyPresence/${input.user.id}/balanceETB`] = nextBalanceETB;
      updates[`lobbyPresence/${input.user.id}/lastActiveAtMs`] = nowMs;
      updates[`lobbyPresence/${input.user.id}/updatedAt`] = rtdbServerTimestamp();
    }

    await update(ref(rtdb), updates);

    return {
      withdrawal: {
        id: wdId,
        userId: input.user.id,
        userName: input.user.displayName,
        amountETB: input.amountETB,
        payoutMethod: input.payoutMethod.trim(),
        payoutAccount: input.payoutAccount.trim(),
        accountHolder: input.accountHolder.trim(),
        status: 'Pending',
        createdAt: nowMs,
        refundDeadline: refundDeadlineMs,
        processedAt: null,
      },
      nextBalanceETB,
      nextLockedWithdrawalETB,
    };
  } catch (err) {
    if (isRtdbPermissionOrTransportError(err)) {
      handleFirestoreError(err, OperationType.WRITE, `withdrawals/${wdId}`);
    }
    throw err;
  }
}

export async function reconcileExpiredWithdrawalsRtdb(
  userId: string,
  withdrawals: WithdrawalRequest[]
): Promise<string[]> {
  if (!rtdb) return [];
  const nowMs = Date.now();
  const expired = withdrawals.filter(
    (w) => w.userId === userId && w.status === 'Pending' && nowMs >= w.refundDeadline
  );
  if (expired.length === 0) return [];

  const notices: string[] = [];

  for (const wd of expired) {
    const ledId = makeDocId('led');
    try {
      let claimedRefund = false;
      let refundAmount = wd.amountETB;

      const wdTx = await runTransaction(ref(rtdb, `withdrawals/${wd.id}`), (current) => {
        if (!current || typeof current !== 'object') return current;
        const wdData = current as Record<string, unknown>;
        if (wdData.status !== 'Pending') return;
        const deadlineMs = Number(wdData.refundDeadlineMs ?? 0);
        if (Date.now() < deadlineMs) return;
        refundAmount = Number(wdData.amountETB ?? wd.amountETB);
        claimedRefund = true;
        return {
          ...wdData,
          status: 'Expired / Refunded',
          processedAtMs: Date.now(),
          adminNote: '24-hour processing window expired — automatically refunded',
          updatedAt: rtdbServerTimestamp(),
        };
      });

      if (!wdTx.committed || !claimedRefund) continue;

      let nextBal = 0;
      await runTransaction(ref(rtdb, `users/${userId}`), (current) => {
        if (!current || typeof current !== 'object') return current;
        const u = current as Record<string, unknown>;
        const curBal = Number(u.balanceETB ?? 0);
        const curLocked = Number(u.lockedWithdrawalETB ?? 0);
        nextBal = Math.round((curBal + refundAmount) * 100) / 100;
        const nextLocked = Math.max(0, Math.round((curLocked - refundAmount) * 100) / 100);
        return {
          ...u,
          balanceETB: nextBal,
          lockedWithdrawalETB: nextLocked,
          rev: (Number(u.rev ?? 0) || 0) + 1,
          updatedAt: rtdbServerTimestamp(),
        };
      });

      const presenceSnap = await get(ref(rtdb, `lobbyPresence/${userId}`));
      const updates: Record<string, unknown> = {
        [`ledger/${ledId}`]: {
          id: ledId,
          userId,
          type: 'refund',
          amountETB: refundAmount,
          description: `Withdrawal auto-refunded (${refundAmount.toLocaleString()} ETB · 24h timeout)`,
          status: 'Expired / Refunded',
          createdAtMs: Date.now(),
          createdAt: rtdbServerTimestamp(),
          updatedAt: rtdbServerTimestamp(),
        },
      };
      if (presenceSnap.exists()) {
        updates[`lobbyPresence/${userId}/balanceETB`] = nextBal;
        updates[`lobbyPresence/${userId}/lastActiveAtMs`] = Date.now();
        updates[`lobbyPresence/${userId}/updatedAt`] = rtdbServerTimestamp();
      }
      await update(ref(rtdb), updates);

      notices.push(
        `Your ${refundAmount.toLocaleString()} ETB withdrawal request expired after 24 hours without processing and was automatically returned to your Available Balance.`
      );
    } catch (err) {
      if (err instanceof Error && !err.message.toLowerCase().includes('permission')) {
        console.warn('RTDB withdrawal auto-refund retry scheduled:', err.message);
      }
    }
  }

  return notices;
}

export async function syncMatchStakeLockRtdb(
  uid: string,
  stakeETB: number,
  opponentName: string,
  matchId?: string
): Promise<void> {
  if (!rtdb) return;
  const ledId = makeDocId('led');
  const nowMs = Date.now();
  try {
    let locked = false;
    let nextBal = 0;
    const txRes = await runTransaction(ref(rtdb, `users/${uid}`), (current) => {
      if (!current || typeof current !== 'object') return current;
      const d = current as Record<string, unknown>;
      const existingHistory = toSafeArray<UserMatchRecord>(d.matchHistory);
      const settledMap =
        d.settledMatchIds && typeof d.settledMatchIds === 'object'
          ? (d.settledMatchIds as Record<string, unknown>)
          : {};
      const lockedMap =
        d.lockedMatchIds && typeof d.lockedMatchIds === 'object'
          ? { ...(d.lockedMatchIds as Record<string, unknown>) }
          : {};

      if (matchId) {
        if (
          settledMap[matchId] ||
          lockedMap[matchId] ||
          existingHistory.some((m) => m.id === matchId || m.matchId === matchId)
        ) {
          return;
        }
      }

      const curBal = Number(d.balanceETB ?? 0);
      const curStake = Number(d.lockedStakeETB ?? 0);
      if (curBal < stakeETB) return;
      nextBal = Math.round((curBal - stakeETB) * 100) / 100;
      locked = true;
      if (matchId) {
        lockedMap[matchId] = { stakeETB, lockedAtMs: nowMs };
      }
      return {
        ...d,
        balanceETB: nextBal,
        lockedStakeETB: Math.round((curStake + stakeETB) * 100) / 100,
        ...(matchId ? { lockedMatchIds: lockedMap } : {}),
        rev: (Number(d.rev ?? 0) || 0) + 1,
        updatedAt: rtdbServerTimestamp(),
      };
    });

    if (!txRes.committed || !locked) return;

    const presenceSnap = await get(ref(rtdb, `lobbyPresence/${uid}`));
    const updates: Record<string, unknown> = {
      [`ledger/${ledId}`]: {
        id: ledId,
        userId: uid,
        type: 'stake_lock',
        amountETB: -stakeETB,
        description: `Escrowed stake for ${stakeETB} ETB match vs ${opponentName}`.slice(0, 240),
        status: 'Locked',
        createdAtMs: nowMs,
        createdAt: rtdbServerTimestamp(),
        updatedAt: rtdbServerTimestamp(),
      },
    };
    if (presenceSnap.exists()) {
      updates[`lobbyPresence/${uid}/balanceETB`] = nextBal;
      updates[`lobbyPresence/${uid}/lastActiveAtMs`] = nowMs;
      updates[`lobbyPresence/${uid}/updatedAt`] = rtdbServerTimestamp();
    }
    await update(ref(rtdb), updates);
  } catch (err) {
    if (isRtdbPermissionOrTransportError(err)) {
      handleFirestoreError(err, OperationType.UPDATE, `users/${uid}`);
    }
  }
}

export async function syncMatchSettlementRtdb(input: {
  uid: string;
  matchId: string;
  stakeETB: number;
  playerCount?: 2 | 3 | 4;
  poolETB?: number;
  won: boolean;
  payoutETB: number;
  commissionETB: number;
  commissionRate?: number;
  opponentUserId?: string;
  opponentName: string;
  winnerName: string;
  winnerColor: PlayerSeatColor;
  finishReason?: 'home' | 'forfeit' | 'disconnect_timeout';
}): Promise<void> {
  if (!rtdb) return;
  const nowMs = Date.now();
  const ledId = makeDocId('led');
  const rmId = `rm_${input.matchId}`;
  const playerCount = input.playerCount === 3 || input.playerCount === 4 ? input.playerCount : 2;
  const resolvedPoolETB =
    typeof input.poolETB === 'number' && Number.isFinite(input.poolETB) && input.poolETB > 0
      ? input.poolETB
      : Math.round(input.stakeETB * playerCount * 100) / 100;
  const feePct = getMatchCommissionPercent({
    poolETB: resolvedPoolETB,
    commissionETB: input.commissionETB,
    commissionRate: input.commissionRate,
  });

  try {
    let settled = false;
    let nextBal = 0;
    let nextWins = 0;

    const txRes = await runTransaction(ref(rtdb, `users/${input.uid}`), (current) => {
      if (!current || typeof current !== 'object') return current;
      const d = current as Record<string, unknown>;
      const curBal = Number(d.balanceETB ?? 0);
      const curStake = Number(d.lockedStakeETB ?? 0);
      const existingHistory = toSafeArray<UserMatchRecord>(d.matchHistory);
      const settledMap =
        d.settledMatchIds && typeof d.settledMatchIds === 'object'
          ? { ...(d.settledMatchIds as Record<string, unknown>) }
          : {};
      const lockedMap =
        d.lockedMatchIds && typeof d.lockedMatchIds === 'object'
          ? { ...(d.lockedMatchIds as Record<string, unknown>) }
          : {};

      if (
        settledMap[input.matchId] ||
        existingHistory.some((m) => m.id === input.matchId || m.matchId === input.matchId)
      ) {
        return;
      }

      const wasMatchLocked = curStake >= input.stakeETB;
      if (!wasMatchLocked && curBal < input.stakeETB && input.won) {
        return;
      }

      let baseBal = curBal;
      let nextStake = curStake;
      if (wasMatchLocked) {
        nextStake = Math.max(0, Math.round((curStake - input.stakeETB) * 100) / 100);
      } else {
        const stakeToDeduct = Math.min(curBal, input.stakeETB);
        baseBal = Math.max(0, Math.round((curBal - stakeToDeduct) * 100) / 100);
      }

      const payoutAmount = input.won ? input.payoutETB : 0;
      nextBal = input.won
        ? Math.round((baseBal + payoutAmount) * 100) / 100
        : baseBal;
      nextWins = Number(d.wins ?? 0) + (input.won ? 1 : 0);
      const nextLosses = Number(d.losses ?? 0) + (input.won ? 0 : 1);
      const nextPlayed = Number(d.matchesPlayed ?? 0) + 1;
      const result: 'win' | 'loss' = input.won ? 'win' : 'loss';
      const nextHistory: UserMatchRecord[] = [
        {
          id: input.matchId,
          matchId: input.matchId,
          stakeETB: input.stakeETB,
          stake: input.stakeETB,
          ...(input.opponentUserId ? { opponentUserId: input.opponentUserId } : {}),
          opponentName: input.opponentName,
          opponent: input.opponentName,
          result,
          outcome: result,
          payoutETB: payoutAmount,
          payout: payoutAmount,
          fee: input.commissionETB,
          endedAt: nowMs,
          timestamp: nowMs,
          ...(input.finishReason ? { finishReason: input.finishReason } : {}),
        },
        ...existingHistory,
      ].slice(0, 100);

      delete lockedMap[input.matchId];
      settledMap[input.matchId] = nowMs;
      const settledEntries = Object.entries(settledMap).slice(-60);
      const prunedSettledMap = Object.fromEntries(settledEntries);

      settled = true;
      return {
        ...d,
        balanceETB: nextBal,
        lockedStakeETB: nextStake,
        lockedMatchIds: lockedMap,
        settledMatchIds: prunedSettledMap,
        wins: nextWins,
        losses: nextLosses,
        matchesPlayed: nextPlayed,
        matchStats: computeMatchStats(nextPlayed, nextWins, nextLosses),
        matchHistory: nextHistory,
        rev: (Number(d.rev ?? 0) || 0) + 1,
        updatedAt: rtdbServerTimestamp(),
      };
    });

    if (!txRes.committed || !settled) return;

    const [presenceSnap, recentMatchSnap] = await Promise.all([
      get(ref(rtdb, `lobbyPresence/${input.uid}`)),
      get(ref(rtdb, `recentMatches/${rmId}`)).catch(() => null),
    ]);
    const updates: Record<string, unknown> = {};
    if (!recentMatchSnap || !recentMatchSnap.exists()) {
      updates[`recentMatches/${rmId}`] = {
        id: rmId,
        matchId: input.matchId,
        playerCount,
        stakeETB: input.stakeETB,
        poolETB: resolvedPoolETB,
        commissionETB: input.commissionETB,
        winnerName: input.winnerName.slice(0, 60),
        winnerColor: input.winnerColor,
        endedAtMs: nowMs,
        createdAt: rtdbServerTimestamp(),
        updatedAt: rtdbServerTimestamp(),
      };
    }
    if (input.won) {
      updates[`ledger/${ledId}`] = {
        id: ledId,
        userId: input.uid,
        type: 'match_win',
        amountETB: input.payoutETB,
        description: `Won ${input.stakeETB} ETB match vs ${input.opponentName} (${feePct}% fee: ${input.commissionETB} ETB)`.slice(
          0,
          240
        ),
        status: 'Credited',
        createdAtMs: nowMs,
        createdAt: rtdbServerTimestamp(),
        updatedAt: rtdbServerTimestamp(),
      };
    }
    if (presenceSnap.exists()) {
      updates[`lobbyPresence/${input.uid}/balanceETB`] = nextBal;
      updates[`lobbyPresence/${input.uid}/wins`] = nextWins;
      updates[`lobbyPresence/${input.uid}/lastActiveAtMs`] = nowMs;
      updates[`lobbyPresence/${input.uid}/updatedAt`] = rtdbServerTimestamp();
    }
    if (Object.keys(updates).length > 0) {
      await update(ref(rtdb), updates);
    }

    if (input.won) {
      await runTransaction(ref(rtdb, 'systemSettings/club'), (current) => {
        if (!current || typeof current !== 'object') return current;
        const s = current as Record<string, unknown>;
        return {
          ...s,
          totalCommissionEarnedETB:
            Math.round((Number(s.totalCommissionEarnedETB ?? 0) + input.commissionETB) * 100) / 100,
          completedMatchesCount: Number(s.completedMatchesCount ?? 0) + 1,
          updatedAt: rtdbServerTimestamp(),
        };
      }).catch(() => {});
    }
  } catch (err) {
    if (isRtdbPermissionOrTransportError(err)) {
      handleFirestoreError(err, OperationType.UPDATE, `users/${input.uid}`);
    }
  }
}

export function subscribeAdminDashboardCollectionsRtdb(callbacks: {
  onDeposits: (deposits: DepositRecord[]) => void;
  onWithdrawals: (withdrawals: WithdrawalRequest[]) => void;
  onUsers: (users: UserProfile[]) => void;
  onSmsLogs: (logs: SmsLogRecord[]) => void;
  onRecentMatches: (matches: AdminDashboardPayload['recentMatches']) => void;
}): () => void {
  if (!rtdb) return () => {};

  let latestSmsLogs: SmsLogRecord[] = [];
  let latestSmsWebhooks: SmsLogRecord[] = [];

  const emitMergedSmsLogs = () => {
    const merged = new Map<string, SmsLogRecord>();
    for (const s of latestSmsWebhooks) {
      merged.set(s.id, s);
    }
    for (const s of latestSmsLogs) {
      const existing = merged.get(s.id);
      if (!existing || (!existing.matched && s.matched)) {
        merged.set(s.id, s);
      } else {
        merged.set(s.id, {
          ...s,
          matched: existing.matched || s.matched,
          matchedDepositId: s.matchedDepositId ?? existing.matchedDepositId,
        });
      }
    }
    const list = Array.from(merged.values())
      .sort((a, b) => b.receivedAt - a.receivedAt)
      .slice(0, 80);
    callbacks.onSmsLogs(list);
  };

  const unsubs: Unsubscribe[] = [
    onValue(
      ref(rtdb, 'deposits'),
      (snap) => {
        const list = entriesFromSnapshot(snap.val())
          .map(([id, data]) => mapDocToDeposit(id, data))
          .sort((a, b) => b.createdAt - a.createdAt);
        callbacks.onDeposits(list);
      },
      (err) => handleFirestoreError(err, OperationType.LIST, 'deposits')
    ),
    onValue(
      ref(rtdb, 'withdrawals'),
      (snap) => {
        const list = entriesFromSnapshot(snap.val())
          .map(([id, data]) => mapDocToWithdrawal(id, data))
          .sort((a, b) => b.createdAt - a.createdAt);
        callbacks.onWithdrawals(list);
      },
      (err) => handleFirestoreError(err, OperationType.LIST, 'withdrawals')
    ),
    onValue(
      ref(rtdb, 'users'),
      (snap) => {
        const list = entriesFromSnapshot(snap.val()).map(([id, data]) =>
          mapDocToUserProfile(id, data)
        );
        callbacks.onUsers(list);
      },
      (err) => handleFirestoreError(err, OperationType.LIST, 'users')
    ),
    onValue(
      ref(rtdb, 'smsLogs'),
      (snap) => {
        latestSmsLogs = entriesFromSnapshot(snap.val()).map(([id, data]) =>
          mapDocToSmsLog(id, data)
        );
        emitMergedSmsLogs();
      },
      (err) => handleFirestoreError(err, OperationType.LIST, 'smsLogs')
    ),
    onValue(
      ref(rtdb, 'sms_webhooks'),
      (snap) => {
        latestSmsWebhooks = entriesFromSnapshot(snap.val()).map(([id, data]) =>
          mapDocToSmsLog(id, data)
        );
        emitMergedSmsLogs();
      },
      () => {
        // Non-fatal if sms_webhooks does not exist yet
      }
    ),
    onValue(
      ref(rtdb, 'recentMatches'),
      (snap) => {
        const list = entriesFromSnapshot(snap.val())
          .map(([id, data]) => ({
            id,
            stakeETB: Number(data.stakeETB ?? 0),
            poolETB: Number(data.poolETB ?? 0),
            commissionETB: Number(data.commissionETB ?? 0),
            winnerName: String(data.winnerName ?? 'Winner'),
            winnerColor: (data.winnerColor === 'yellow' ||
            data.winnerColor === 'green' ||
            data.winnerColor === 'blue'
              ? data.winnerColor
              : 'red') as PlayerSeatColor,
            playerCount:
              data.playerCount === 3 || data.playerCount === 4
                ? (data.playerCount as 3 | 4)
                : (2 as const),
            endedAt: Number(data.endedAtMs ?? Date.now()),
          }))
          .sort((a, b) => b.endedAt - a.endedAt)
          .slice(0, 20);
        callbacks.onRecentMatches(list);
      },
      (err) => handleFirestoreError(err, OperationType.LIST, 'recentMatches')
    ),
  ];

  return () => {
    for (const unsub of unsubs) unsub();
  };
}

export async function adminReviewDepositRtdb(
  depositId: string,
  action: 'approve' | 'reject',
  note?: string,
  options?: { mismatchFlag?: boolean; duplicateDetected?: boolean }
): Promise<void> {
  if (!rtdb) throw new Error('Firebase Realtime Database is not initialized.');
  const nowMs = Date.now();
  const ledId = makeDocId('led');
  const cleanNote = note?.trim() ? note.trim().slice(0, 240) : null;

  try {
    if (action === 'approve') {
      const targetDepSnap = await get(ref(rtdb, `deposits/${depositId}`));
      if (!targetDepSnap.exists()) {
        throw new Error('Deposit record not found.');
      }
      const targetData = targetDepSnap.val() as Record<string, unknown>;
      const targetCompact = compactTransactionRef(String(targetData.transactionCode ?? ''));
      if (targetCompact.length >= 4) {
        const allDepositsSnap = await get(ref(rtdb, 'deposits'));
        const duplicateVerified = entriesFromSnapshot(allDepositsSnap.val()).some(
          ([id, d]) =>
            id !== depositId &&
            d.status === 'Verified' &&
            compactTransactionRef(String(d.transactionCode ?? '')) === targetCompact
        );
        if (duplicateVerified) {
          throw new Error('This CBE / Telebirr Transaction ID has already been used.');
        }
      }
    }

    let targetUserId = '';
    let requestedAmount = 0;
    let txCode = '';
    let txError: string | null = null;

    const depTx = await runTransaction(ref(rtdb, `deposits/${depositId}`), (current) => {
      if (!current || typeof current !== 'object') return current;
      const depData = current as Record<string, unknown>;
      if (depData.status !== 'Pending Review') {
        txError = 'Deposit has already been reviewed.';
        return;
      }
      targetUserId = String(depData.userId ?? '');
      requestedAmount = Number(depData.requestedAmountETB ?? 0);
      txCode = String(depData.transactionCode ?? '');
      return {
        ...depData,
        status: action === 'approve' ? 'Verified' : 'Rejected',
        ...(action === 'approve'
          ? { mismatchFlag: false }
          : options?.mismatchFlag
            ? { mismatchFlag: true }
            : {}),
        ...(options?.duplicateDetected ? { duplicateDetected: true } : {}),
        reviewedAtMs: nowMs,
        ...(cleanNote ? { adminNote: cleanNote } : {}),
        updatedAt: rtdbServerTimestamp(),
      };
    });

    if (txError) throw new Error(txError);
    if (!depTx.committed || !depTx.snapshot.exists()) {
      throw new Error('Deposit record not found.');
    }

    const compactCode = compactTransactionRef(txCode);

    if (action === 'approve' && targetUserId) {
      if (compactCode.length >= 4) {
        let txClaimed = false;
        const lockTx = await runTransaction(ref(rtdb, `txCodes/${compactCode}`), (current) => {
          if (current && typeof current === 'object') {
            const rec = current as Record<string, unknown>;
            if (rec.status === 'Verified' || rec.depositId !== depositId) {
              return;
            }
          }
          txClaimed = true;
          return {
            depositId,
            userId: targetUserId,
            referenceId: compactCode,
            status: 'Verified',
            createdAt: (current as Record<string, unknown> | null)?.createdAt ?? nowMs,
            updatedAt: rtdbServerTimestamp(),
          };
        });
        if (!lockTx.committed || !txClaimed) {
          throw new Error('This CBE / Telebirr Transaction ID has already been used.');
        }
      }

      let nextBal = 0;
      const userTx = await runTransaction(ref(rtdb, `users/${targetUserId}`), (current) => {
        if (!current || typeof current !== 'object') return current;
        const uData = current as Record<string, unknown>;
        const curBal = Number(uData.balanceETB ?? 0);
        nextBal = Math.round((curBal + requestedAmount) * 100) / 100;
        return {
          ...uData,
          balanceETB: nextBal,
          lastDepositAtMs: nowMs,
          rev: (Number(uData.rev ?? 0) || 0) + 1,
          updatedAt: rtdbServerTimestamp(),
        };
      });

      if (userTx.snapshot.exists()) {
        const presenceSnap = await get(ref(rtdb, `lobbyPresence/${targetUserId}`));
        const updates: Record<string, unknown> = {
          [`ledger/${ledId}`]: {
            id: ledId,
            userId: targetUserId,
            type: 'deposit',
            amountETB: requestedAmount,
            description: `Verified deposit (${txCode}) · 2h cooldown started`.slice(0, 240),
            status: 'Verified',
            createdAtMs: nowMs,
            createdAt: rtdbServerTimestamp(),
            updatedAt: rtdbServerTimestamp(),
          },
        };
        if (presenceSnap.exists()) {
          updates[`lobbyPresence/${targetUserId}/balanceETB`] = nextBal;
          updates[`lobbyPresence/${targetUserId}/updatedAt`] = rtdbServerTimestamp();
        }
        await update(ref(rtdb), updates);
      }
    } else if (action === 'reject' && targetUserId) {
      await set(ref(rtdb, `ledger/${ledId}`), {
        id: ledId,
        userId: targetUserId,
        type: 'deposit',
        amountETB: 0,
        description: `Deposit rejected (${txCode})${cleanNote ? `: ${cleanNote}` : ''}`.slice(
          0,
          240
        ),
        status: 'Rejected',
        createdAtMs: nowMs,
        createdAt: rtdbServerTimestamp(),
        updatedAt: rtdbServerTimestamp(),
      });
      if (compactCode.length >= 4 && !options?.duplicateDetected) {
        const txSnap = await get(ref(rtdb, `txCodes/${compactCode}`));
        if (
          txSnap.exists() &&
          (txSnap.val() as Record<string, unknown>).depositId === depositId &&
          (txSnap.val() as Record<string, unknown>).status !== 'Verified'
        ) {
          await remove(ref(rtdb, `txCodes/${compactCode}`)).catch(() => {});
        }
      }
    }
  } catch (err) {
    if (isRtdbPermissionOrTransportError(err)) {
      handleFirestoreError(err, OperationType.UPDATE, `deposits/${depositId}`);
    }
    throw err;
  }
}

export async function adminReviewWithdrawalRtdb(
  withdrawalId: string,
  action: 'approve' | 'reject',
  note?: string
): Promise<void> {
  if (!rtdb) throw new Error('Firebase Realtime Database is not initialized.');
  const nowMs = Date.now();
  const ledId = makeDocId('led');
  const cleanNote = note?.trim() ? note.trim().slice(0, 240) : null;

  try {
    let targetUserId = '';
    let amount = 0;
    let method = 'Telebirr';
    let txError: string | null = null;

    const wdTx = await runTransaction(ref(rtdb, `withdrawals/${withdrawalId}`), (current) => {
      if (!current || typeof current !== 'object') return current;
      const wdData = current as Record<string, unknown>;
      if (wdData.status !== 'Pending') {
        txError = 'Withdrawal request has already been processed.';
        return;
      }
      targetUserId = String(wdData.userId ?? '');
      amount = Number(wdData.amountETB ?? 0);
      method = String(wdData.payoutMethod ?? 'Telebirr');
      return {
        ...wdData,
        status: action === 'approve' ? 'Approved' : 'Rejected',
        processedAtMs: nowMs,
        ...(cleanNote ? { adminNote: cleanNote } : {}),
        updatedAt: rtdbServerTimestamp(),
      };
    });

    if (txError) throw new Error(txError);
    if (!wdTx.committed || !wdTx.snapshot.exists()) {
      throw new Error('Withdrawal request not found.');
    }

    if (targetUserId) {
      let nextBal = 0;
      const userTx = await runTransaction(ref(rtdb, `users/${targetUserId}`), (current) => {
        if (!current || typeof current !== 'object') return current;
        const uData = current as Record<string, unknown>;
        const curBal = Number(uData.balanceETB ?? 0);
        const curLockedWd = Number(uData.lockedWithdrawalETB ?? 0);
        const nextLocked = Math.max(0, Math.round((curLockedWd - amount) * 100) / 100);
        nextBal =
          action === 'approve' ? curBal : Math.round((curBal + amount) * 100) / 100;

        return {
          ...uData,
          balanceETB: nextBal,
          lockedWithdrawalETB: nextLocked,
          rev: (Number(uData.rev ?? 0) || 0) + 1,
          updatedAt: rtdbServerTimestamp(),
        };
      });

      if (userTx.snapshot.exists()) {
        const updates: Record<string, unknown> = {};
        if (action === 'approve') {
          updates[`ledger/${ledId}`] = {
            id: ledId,
            userId: targetUserId,
            type: 'withdrawal',
            amountETB: 0,
            description: `Withdrawal sent (${amount.toLocaleString()} ETB via ${method})`.slice(
              0,
              240
            ),
            status: 'Sent',
            createdAtMs: nowMs,
            createdAt: rtdbServerTimestamp(),
            updatedAt: rtdbServerTimestamp(),
          };
        } else {
          const presenceSnap = await get(ref(rtdb, `lobbyPresence/${targetUserId}`));
          if (presenceSnap.exists()) {
            updates[`lobbyPresence/${targetUserId}/balanceETB`] = nextBal;
            updates[`lobbyPresence/${targetUserId}/updatedAt`] = rtdbServerTimestamp();
          }
          updates[`ledger/${ledId}`] = {
            id: ledId,
            userId: targetUserId,
            type: 'refund',
            amountETB: amount,
            description: `Withdrawal rejected & refunded (${amount.toLocaleString()} ETB)`.slice(
              0,
              240
            ),
            status: 'Refunded',
            createdAtMs: nowMs,
            createdAt: rtdbServerTimestamp(),
            updatedAt: rtdbServerTimestamp(),
          };
        }
        await update(ref(rtdb), updates);
      }
    }
  } catch (err) {
    if (isRtdbPermissionOrTransportError(err)) {
      handleFirestoreError(err, OperationType.UPDATE, `withdrawals/${withdrawalId}`);
    }
    throw err;
  }
}

export async function adminUpdateSystemConfigRtdb(updates: {
  stakeTiers: number[];
  minDepositETB: number;
  maxDepositETB: number;
  commissionRate: number;
}): Promise<void> {
  if (!rtdb) return;
  const path = 'systemSettings/club';
  try {
    const clubRef = ref(rtdb, path);
    const snap = await get(clubRef);
    if (!snap.exists()) {
      await set(clubRef, {
        stakeTiers: updates.stakeTiers,
        minDepositETB: updates.minDepositETB,
        maxDepositETB: updates.maxDepositETB,
        commissionRate: updates.commissionRate,
        withdrawalCooldownMs: DEFAULT_SYSTEM_CONFIG.withdrawalCooldownMs,
        withdrawalRefundWindowMs: DEFAULT_SYSTEM_CONFIG.withdrawalRefundWindowMs,
        totalCommissionEarnedETB: 0,
        completedMatchesCount: 0,
        createdAt: rtdbServerTimestamp(),
        updatedAt: rtdbServerTimestamp(),
      });
    } else {
      await update(clubRef, {
        stakeTiers: updates.stakeTiers,
        minDepositETB: updates.minDepositETB,
        maxDepositETB: updates.maxDepositETB,
        commissionRate: updates.commissionRate,
        updatedAt: rtdbServerTimestamp(),
      });
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}

export async function adminUpdateUserRtdb(
  userId: string,
  payload: { balanceDelta?: number; status?: 'active' | 'suspended'; clearCooldown?: boolean }
): Promise<void> {
  if (!rtdb) return;
  const nowMs = Date.now();
  const ledId = makeDocId('led');

  try {
    let nextBal: number | null = null;
    const userTx = await runTransaction(ref(rtdb, `users/${userId}`), (current) => {
      if (!current || typeof current !== 'object') return current;
      const d = current as Record<string, unknown>;
      const curBal = Number(d.balanceETB ?? 0);
      const next: Record<string, unknown> = {
        ...d,
        rev: (Number(d.rev ?? 0) || 0) + 1,
        updatedAt: rtdbServerTimestamp(),
      };

      if (
        typeof payload.balanceDelta === 'number' &&
        Number.isFinite(payload.balanceDelta) &&
        payload.balanceDelta !== 0
      ) {
        nextBal = Math.max(0, Math.round((curBal + payload.balanceDelta) * 100) / 100);
        next.balanceETB = nextBal;
      }

      if (payload.status === 'active' || payload.status === 'suspended') {
        next.status = payload.status;
      }

      if (payload.clearCooldown) {
        next.lastDepositAtMs = nowMs - DEFAULT_SYSTEM_CONFIG.withdrawalCooldownMs - 1000;
      }

      return next;
    });

    if (!userTx.committed || !userTx.snapshot.exists()) return;

    const updates: Record<string, unknown> = {};
    if (
      typeof payload.balanceDelta === 'number' &&
      Number.isFinite(payload.balanceDelta) &&
      payload.balanceDelta !== 0
    ) {
      updates[`ledger/${ledId}`] = {
        id: ledId,
        userId,
        type: payload.balanceDelta > 0 ? 'deposit' : 'withdrawal',
        amountETB: payload.balanceDelta,
        description: `Admin balance adjustment (${payload.balanceDelta > 0 ? '+' : ''}${payload.balanceDelta} ETB)`,
        status: 'Completed',
        createdAtMs: nowMs,
        createdAt: rtdbServerTimestamp(),
        updatedAt: rtdbServerTimestamp(),
      };
    }

    const presenceSnap = await get(ref(rtdb, `lobbyPresence/${userId}`));
    if (presenceSnap.exists()) {
      if (nextBal !== null) {
        updates[`lobbyPresence/${userId}/balanceETB`] = nextBal;
      }
      if (payload.status === 'active' || payload.status === 'suspended') {
        updates[`lobbyPresence/${userId}/status`] = payload.status;
        if (payload.status === 'suspended') {
          updates[`lobbyPresence/${userId}/isOnline`] = false;
        }
      }
      if (Object.keys(updates).length > 0) {
        updates[`lobbyPresence/${userId}/updatedAt`] = rtdbServerTimestamp();
      }
    }

    if (Object.keys(updates).length > 0) {
      await update(ref(rtdb), updates);
    }
  } catch (err) {
    if (isRtdbPermissionOrTransportError(err)) {
      handleFirestoreError(err, OperationType.UPDATE, `users/${userId}`);
    }
    throw err;
  }
}

export async function ingestAndMatchSmsLogRtdb(input: {
  id?: string;
  channel: string;
  referenceId: string;
  amount: number;
  rawText: string;
  receivedAt?: number;
}): Promise<{
  smsLog: SmsLogRecord;
  matchedDepositId: string | null;
  duplicate?: boolean;
  mismatchReason?: string;
}> {
  if (!rtdb) throw new Error('Firebase Realtime Database is not initialized.');
  const smsId = input.id && /^[a-zA-Z0-9_-]+$/.test(input.id) ? input.id : makeDocId('sms');
  const parsed = parseBankSmsPayload(input);
  const normRef = parsed.referenceId;
  const compactRef = parsed.compactRef;
  const receivedAtMs = input.receivedAt ?? Date.now();

  if (!compactRef || compactRef.length < 4 || normRef === 'UNREADABLE') {
    throw new Error('SMS payload must contain a valid Transaction Reference ID.');
  }

  try {
    const [allSmsSnap, allWebhooksSnap, allDepositsSnap, txCodeSnap] = await Promise.all([
      get(ref(rtdb, 'smsLogs')),
      get(ref(rtdb, 'sms_webhooks')).catch(() => null),
      get(ref(rtdb, 'deposits')),
      get(ref(rtdb, `txCodes/${compactRef}`)).catch(() => null),
    ]);

    const rawSmsEntries = entriesFromSnapshot(allSmsSnap.val());
    const rawWebhookEntries = entriesFromSnapshot(allWebhooksSnap?.val());
    const allSmsEntries = rawSmsEntries.map(([id, data]) => extractSmsRecordFields(id, data));
    const allWebhookEntries = rawWebhookEntries.map(([id, data]) =>
      extractSmsRecordFields(id, data)
    );
    const combinedSms = [...allSmsEntries, ...allWebhookEntries];
    const allDepositEntries = entriesFromSnapshot(allDepositsSnap.val());

    // Backfill unparsed raw sms_webhooks records so non-admin clients can query them by index
    const backfillUpdates: Record<string, unknown> = {};
    for (const wh of allWebhookEntries) {
      if (wh.needsNormalization && wh.compactRef.length >= 4) {
        backfillUpdates[`sms_webhooks/${wh.id}/channel`] = wh.channel;
        backfillUpdates[`sms_webhooks/${wh.id}/referenceId`] = wh.referenceId;
        backfillUpdates[`sms_webhooks/${wh.id}/compactRef`] = wh.compactRef;
        backfillUpdates[`sms_webhooks/${wh.id}/amount`] = wh.amount;
        backfillUpdates[`sms_webhooks/${wh.id}/rawText`] = wh.rawText;
        backfillUpdates[`sms_webhooks/${wh.id}/receivedAtMs`] = wh.receivedAtMs;
        backfillUpdates[`sms_webhooks/${wh.id}/matched`] = wh.matched;
      }
    }
    if (Object.keys(backfillUpdates).length > 0) {
      await update(ref(rtdb), backfillUpdates).catch(() => {});
    }

    const pendingMatch = allDepositEntries.find(
      ([, d]) =>
        d.status === 'Pending Review' &&
        compactTransactionRef(String(d.transactionCode ?? '')) === compactRef
    );

    // Prevent duplicate transaction reference credits
    const alreadyMatchedSms = combinedSms.find(
      (s) => s.matched && doesSmsRecordMatchRef(s, normRef)
    );
    const alreadyVerifiedDep = allDepositEntries.find(
      ([, d]) =>
        d.status === 'Verified' &&
        compactTransactionRef(String(d.transactionCode ?? '')) === compactRef
    );
    const txLockUsed =
      txCodeSnap?.exists() &&
      (await isTxCodeEntryActiveRtdb(txCodeSnap.val(), pendingMatch?.[0]));

    if (alreadyMatchedSms || alreadyVerifiedDep || txLockUsed) {
      const existingDepId =
        alreadyVerifiedDep?.[0] ?? alreadyMatchedSms?.matchedDepositId ?? null;
      if (pendingMatch) {
        await adminReviewDepositRtdb(
          pendingMatch[0],
          'reject',
          'This CBE / Telebirr Transaction ID has already been used.',
          { mismatchFlag: true, duplicateDetected: true }
        ).catch(() => {});
      }
      return {
        smsLog: {
          id: alreadyMatchedSms?.id ?? smsId,
          channel: parsed.channel,
          referenceId: normRef,
          amount: parsed.amount,
          rawText: parsed.rawText,
          matched: Boolean(existingDepId || txLockUsed),
          matchedDepositId: existingDepId,
          receivedAt: receivedAtMs,
        },
        matchedDepositId: existingDepId,
        duplicate: true,
        mismatchReason: 'Transaction reference has already been matched and credited.',
      };
    }

    const smsPayload = {
      id: smsId,
      channel: parsed.channel.slice(0, 40),
      referenceId: normRef.slice(0, 64),
      compactRef,
      amount: parsed.amount,
      rawText: parsed.rawText.slice(0, 1000),
      matched: false,
      matchedDepositId: null,
      receivedAtMs,
      createdAt: rtdbServerTimestamp(),
      updatedAt: rtdbServerTimestamp(),
    };

    const persistUpdates: Record<string, unknown> = {};
    if (!rawSmsEntries.some(([id]) => id === smsId)) {
      persistUpdates[`smsLogs/${smsId}`] = smsPayload;
    }
    if (!rawWebhookEntries.some(([id]) => id === smsId)) {
      persistUpdates[`sms_webhooks/${smsId}`] = smsPayload;
    }
    if (Object.keys(persistUpdates).length > 0) {
      await update(ref(rtdb), persistUpdates);
    }

    let matchedDepositId: string | null = null;
    let mismatchReason: string | undefined;

    if (pendingMatch) {
      const [depId, depData] = pendingMatch;
      const check = verifyDepositMatch({
        smsChannel: parsed.channel,
        smsRef: normRef,
        smsAmount: parsed.amount,
        deposit: {
          status: String(depData.status ?? ''),
          transactionCode: String(depData.transactionCode ?? ''),
          requestedAmountETB: Number(depData.requestedAmountETB ?? 0),
          paymentMethod: String(depData.paymentMethod ?? ''),
        },
      });

      if (check.ok) {
        const displayChannel = parsed.channel === 'Unknown' ? 'Bank' : parsed.channel;
        await adminReviewDepositRtdb(
          depId,
          'approve',
          `Auto-approved via ${displayChannel} SMS (${normRef})`
        );
        matchedDepositId = depId;
        const matchUpdates: Record<string, unknown> = {};
        for (const s of allSmsEntries) {
          if (s.id === smsId || s.compactRef === compactRef) {
            matchUpdates[`smsLogs/${s.id}/matched`] = true;
            matchUpdates[`smsLogs/${s.id}/matchedDepositId`] = matchedDepositId;
            matchUpdates[`smsLogs/${s.id}/updatedAt`] = rtdbServerTimestamp();
          }
        }
        for (const s of allWebhookEntries) {
          if (s.id === smsId || s.compactRef === compactRef) {
            matchUpdates[`sms_webhooks/${s.id}/matched`] = true;
            matchUpdates[`sms_webhooks/${s.id}/matchedDepositId`] = matchedDepositId;
            matchUpdates[`sms_webhooks/${s.id}/updatedAt`] = rtdbServerTimestamp();
          }
        }
        matchUpdates[`smsLogs/${smsId}/matched`] = true;
        matchUpdates[`smsLogs/${smsId}/matchedDepositId`] = matchedDepositId;
        matchUpdates[`sms_webhooks/${smsId}/matched`] = true;
        matchUpdates[`sms_webhooks/${smsId}/matchedDepositId`] = matchedDepositId;
        await update(ref(rtdb), matchUpdates);
      } else {
        mismatchReason = check.message;
        await adminReviewDepositRtdb(depId, 'reject', check.message ?? 'SMS mismatch', {
          mismatchFlag: true,
        });
      }
    }

    return {
      smsLog: {
        id: smsId,
        channel: parsed.channel,
        referenceId: normRef,
        amount: parsed.amount,
        rawText: parsed.rawText,
        matched: Boolean(matchedDepositId),
        matchedDepositId,
        receivedAt: receivedAtMs,
      },
      matchedDepositId,
      duplicate: false,
      mismatchReason,
    };
  } catch (err) {
    if (isRtdbPermissionOrTransportError(err)) {
      handleFirestoreError(err, OperationType.WRITE, `smsLogs/${smsId}`);
    }
    throw err;
  }
}

// --- Direct Realtime Database Challenges & Live Match Sync (serverless fallback for Vercel) ---

export async function sendChallengeRtdb(invite: ChallengeInvite): Promise<void> {
  if (!rtdb) {
    throw new Error('Firebase Realtime Database is not initialized.');
  }
  const path = `challenges/${invite.toUserId}/${invite.id}`;
  try {
    await set(ref(rtdb, path), invite);
  } catch (err) {
    if (isRtdbPermissionOrTransportError(err)) {
      handleFirestoreError(err, OperationType.WRITE, path);
    }
    throw err;
  }
}

export function subscribeIncomingChallengesRtdb(
  userId: string,
  onUpdate: (invites: ChallengeInvite[]) => void
): Unsubscribe {
  if (!rtdb || !userId) return () => {};
  return onValue(
    ref(rtdb, `challenges/${userId}`),
    (snap) => {
      const now = Date.now();
      const invites = entriesFromSnapshot(snap.val())
        .map(([id, d]) => normalizeChallengeInvite(id, d))
        .filter((c): c is ChallengeInvite => Boolean(c))
        .filter((c) => c.status === 'pending' && now - c.createdAt <= 120_000)
        .sort((a, b) => b.createdAt - a.createdAt);
      onUpdate(invites);
    },
    (err) => {
      console.warn('RTDB incoming challenges listener notice:', err.message);
    }
  );
}

export async function updateChallengeStatusRtdb(
  toUserId: string,
  challengeId: string,
  status: 'accepted' | 'declined',
  matchId?: string
): Promise<void> {
  if (!rtdb) return;
  const path = `challenges/${toUserId}/${challengeId}`;
  try {
    await update(ref(rtdb, path), {
      status,
      ...(matchId ? { matchId } : {}),
    });
  } catch (err) {
    if (isRtdbPermissionOrTransportError(err)) {
      handleFirestoreError(err, OperationType.UPDATE, path);
    }
    throw err;
  }
}

export function subscribeSentChallengeRtdb(
  toUserId: string,
  challengeId: string,
  onUpdate: (data: { status?: string; matchId?: string } | null) => void
): Unsubscribe {
  if (!rtdb) return () => {};
  return onValue(
    ref(rtdb, `challenges/${toUserId}/${challengeId}`),
    (snap) => {
      if (!snap.exists()) {
        onUpdate(null);
        return;
      }
      const val = snap.val();
      if (!val || typeof val !== 'object') {
        onUpdate(null);
        return;
      }
      const rec = val as Record<string, unknown>;
      onUpdate({
        status: typeof rec.status === 'string' ? rec.status : undefined,
        matchId: typeof rec.matchId === 'string' ? rec.matchId : undefined,
      });
    },
    (err) => {
      console.warn('RTDB sent challenge listener notice:', err.message);
    }
  );
}

export async function saveRealtimeMatchStateRtdb(match: MatchState): Promise<void> {
  if (!rtdb) return;
  ensureRtdbServerTimeSync();
  const normalized = normalizeMatchState(match) ?? match;
  const path = `matches/${normalized.id}`;
  try {
    await set(ref(rtdb, path), normalized);
    for (const color of getActiveSeatOrder(normalized)) {
      const seat = normalized.players[color];
      if (seat && !seat.isBot && seat.userId) {
        await set(ref(rtdb, `userActiveMatches/${seat.userId}`), normalized.id);
      }
    }
  } catch (err) {
    if (isRtdbPermissionOrTransportError(err)) {
      handleFirestoreError(err, OperationType.WRITE, path);
    }
    throw err;
  }
}

export async function fetchRealtimeMatchStateRtdb(matchId: string): Promise<MatchState | null> {
  if (!rtdb || !matchId) return null;
  try {
    const snap = await get(ref(rtdb, `matches/${matchId}`));
    if (!snap.exists()) return null;
    return normalizeMatchState(snap.val());
  } catch {
    return null;
  }
}

export async function performRealtimeMatchRollRtdb(
  matchId: string,
  actorColor: PlayerSeatColor
): Promise<MatchState | null> {
  if (!rtdb || !matchId) return null;
  ensureRtdbServerTimeSync();
  let committedMatch: MatchState | null = null;
  const path = `matches/${matchId}`;

  try {
    const txRes = await runTransaction(ref(rtdb, path), (current) => {
      if (!current || typeof current !== 'object') return current;
      const match = normalizeMatchState(current);
      if (!match || match.phase !== 'ROLL' || match.currentTurn !== actorColor) return;

      const next = applyClientRoll(match, actorColor, getRtdbServerNow());
      if (!next) return;
      committedMatch = next;
      return next;
    });

    if (!txRes.committed || !txRes.snapshot.exists()) {
      return committedMatch;
    }
    return normalizeMatchState(txRes.snapshot.val()) ?? committedMatch;
  } catch (err) {
    if (isRtdbPermissionOrTransportError(err)) {
      handleFirestoreError(err, OperationType.WRITE, path);
    }
    throw err;
  }
}

export async function performRealtimeMatchMoveRtdb(
  matchId: string,
  actorColor: PlayerSeatColor,
  tokenIndex: number
): Promise<MatchState | null> {
  if (!rtdb || !matchId) return null;
  ensureRtdbServerTimeSync();
  let committedMatch: MatchState | null = null;
  const path = `matches/${matchId}`;

  try {
    const txRes = await runTransaction(ref(rtdb, path), (current) => {
      if (!current || typeof current !== 'object') return current;
      const match = normalizeMatchState(current);
      if (!match || match.phase !== 'MOVE' || match.currentTurn !== actorColor) return;

      const next = applyClientMove(match, actorColor, tokenIndex, getRtdbServerNow());
      if (!next) return;
      committedMatch = next;
      return next;
    });

    if (!txRes.committed || !txRes.snapshot.exists()) {
      return committedMatch;
    }
    return normalizeMatchState(txRes.snapshot.val()) ?? committedMatch;
  } catch (err) {
    if (isRtdbPermissionOrTransportError(err)) {
      handleFirestoreError(err, OperationType.WRITE, path);
    }
    throw err;
  }
}

export async function passRealtimeMatchTurnRtdb(
  matchId: string,
  expectedUpdatedAt?: number
): Promise<MatchState | null> {
  if (!rtdb || !matchId) return null;
  ensureRtdbServerTimeSync();
  let committedMatch: MatchState | null = null;
  const path = `matches/${matchId}`;

  try {
    const txRes = await runTransaction(ref(rtdb, path), (current) => {
      if (!current || typeof current !== 'object') return current;
      const match = normalizeMatchState(current);
      if (!match || match.phase !== 'MOVE' || match.legalTokenIndices.length > 0) return;
      if (expectedUpdatedAt !== undefined && match.updatedAt !== expectedUpdatedAt) return;

      const next = applyClientPassTurn(match, getRtdbServerNow());
      committedMatch = next;
      return next;
    });

    if (!txRes.committed || !txRes.snapshot.exists()) {
      return committedMatch;
    }
    return normalizeMatchState(txRes.snapshot.val()) ?? committedMatch;
  } catch {
    return null;
  }
}

export async function forfeitRealtimeMatchRtdb(
  matchId: string,
  forfeitingColor: PlayerSeatColor
): Promise<MatchState | null> {
  if (!rtdb || !matchId) return null;
  ensureRtdbServerTimeSync();
  let committedMatch: MatchState | null = null;
  const path = `matches/${matchId}`;

  try {
    const txRes = await runTransaction(ref(rtdb, path), (current) => {
      if (!current || typeof current !== 'object') return current;
      const match = normalizeMatchState(current);
      if (!match || match.phase === 'FINISHED') return;

      const next = applyClientForfeit(match, forfeitingColor, getRtdbServerNow());
      committedMatch = next;
      return next;
    });

    if (!txRes.committed || !txRes.snapshot.exists()) {
      return committedMatch;
    }
    return normalizeMatchState(txRes.snapshot.val()) ?? committedMatch;
  } catch (err) {
    if (isRtdbPermissionOrTransportError(err)) {
      handleFirestoreError(err, OperationType.WRITE, path);
    }
    throw err;
  }
}

export async function advanceExpiredRealtimeMatchTurnRtdb(
  matchId: string
): Promise<MatchState | null> {
  if (!rtdb || !matchId) return null;
  ensureRtdbServerTimeSync();
  let committedMatch: MatchState | null = null;
  const path = `matches/${matchId}`;

  try {
    const txRes = await runTransaction(ref(rtdb, path), (current) => {
      if (!current || typeof current !== 'object') return current;
      const match = normalizeMatchState(current);
      if (!match || match.phase === 'FINISHED') return;

      const activeSeat = match.players[match.currentTurn];
      // Preserve 30-second disconnect grace window: do not auto-play while active player is disconnected
      if (activeSeat && !activeSeat.isBot && !activeSeat.connected) return;

      const serverNow = getRtdbServerNow();
      if (serverNow < match.turnDeadline) return;

      const next = applyClientPassTurn(match, serverNow, 'Turn timed out (20s) — passing turn');
      committedMatch = next;
      return next;
    });

    if (!txRes.committed || !txRes.snapshot.exists()) {
      return committedMatch;
    }
    return normalizeMatchState(txRes.snapshot.val()) ?? committedMatch;
  } catch {
    return null;
  }
}

export function subscribeRealtimeMatchRtdb(
  matchId: string,
  onUpdate: (match: MatchState) => void
): Unsubscribe {
  if (!rtdb || !matchId) return () => {};
  return onValue(
    ref(rtdb, `matches/${matchId}`),
    (snap) => {
      if (!snap.exists()) return;
      const normalized = normalizeMatchState(snap.val());
      if (normalized) {
        onUpdate(normalized);
      }
    },
    (err) => {
      console.warn('RTDB match listener notice:', err.message);
    }
  );
}

export function subscribeUserActiveMatchIdRtdb(
  userId: string,
  onUpdate: (matchId: string | null) => void
): Unsubscribe {
  if (!rtdb || !userId) return () => {};
  return onValue(
    ref(rtdb, `userActiveMatches/${userId}`),
    (snap) => {
      onUpdate(snap.exists() && snap.val() ? String(snap.val()) : null);
    },
    (err) => {
      console.warn('RTDB user active match listener notice:', err.message);
    }
  );
}

export async function clearUserActiveMatchRtdb(userId: string): Promise<void> {
  if (!rtdb || !userId) return;
  await set(ref(rtdb, `userActiveMatches/${userId}`), null).catch(() => {});
}

export function bindRtdbMatchSeatPresenceRtdb(
  matchId: string,
  myColor: PlayerSeatColor
): () => void {
  if (!rtdb || !matchId) return () => {};
  ensureRtdbServerTimeSync();
  const seatRef = ref(rtdb, `matches/${matchId}/players/${myColor}`);
  const matchPhaseRef = ref(rtdb, `matches/${matchId}/phase`);
  const connectedRef = ref(rtdb, '.info/connected');
  let active = true;

  const unsub = onValue(connectedRef, (snap) => {
    if (!active || snap.val() !== true) return;
    void (async () => {
      try {
        const phaseSnap = await get(matchPhaseRef);
        if (!active || phaseSnap.val() === 'FINISHED') return;
        await onDisconnect(seatRef).update({
          connected: false,
          disconnectedAt: rtdbServerTimestamp(),
        });
        await update(seatRef, {
          connected: true,
          disconnectedAt: null,
        });
      } catch {
        // Non-fatal: match may have just finished or permissions lapsed
      }
    })();
  });

  return () => {
    active = false;
    unsub();
    void onDisconnect(seatRef).cancel().catch(() => {});
  };
}

export async function markRtdbMatchSeatOfflineRtdb(
  matchId: string,
  myColor: PlayerSeatColor
): Promise<void> {
  if (!rtdb || !matchId) return;
  try {
    const phaseSnap = await get(ref(rtdb, `matches/${matchId}/phase`));
    if (phaseSnap.val() === 'FINISHED') return;
    await update(ref(rtdb, `matches/${matchId}/players/${myColor}`), {
      connected: false,
      disconnectedAt: rtdbServerTimestamp(),
    });
  } catch {
    // Expected when browser is already offline; RTDB onDisconnect handles server side
  }
}

export async function validateChallengeParticipantRtdb(
  uid: string,
  stakeETB: number
): Promise<{ ok: boolean; reason?: string; profile?: UserProfile }> {
  if (!rtdb || !uid) return { ok: true };
  try {
    const snap = await get(ref(rtdb, `users/${uid}`));
    if (!snap.exists()) {
      return { ok: false, reason: 'Selected player profile is unavailable.' };
    }
    const profile = mapDocToUserProfile(uid, snap.val() as Record<string, unknown>);
    if (profile.status === 'suspended') {
      return { ok: false, reason: `${profile.displayName} account is suspended.`, profile };
    }
    if (profile.balanceETB < stakeETB) {
      return {
        ok: false,
        reason: `${profile.displayName} does not have sufficient balance for ${stakeETB} ETB.`,
        profile,
      };
    }
    return { ok: true, profile };
  } catch {
    return { ok: true };
  }
}

export async function claimDisconnectTimeoutWinRtdb(
  matchId: string,
  winnerColor: PlayerSeatColor
): Promise<MatchState | null> {
  if (!rtdb || !matchId) return null;
  ensureRtdbServerTimeSync();
  let claimed = false;

  try {
    const txRes = await runTransaction(ref(rtdb, `matches/${matchId}`), (current) => {
      if (!current || typeof current !== 'object') return current;
      const match = normalizeMatchState(current);
      if (!match || match.phase === 'FINISHED') return;

      const serverNow = getRtdbServerNow();
      const activeSeatOrder = getActiveSeatOrder(match);
      const timedOutOppColor = activeSeatOrder.find((c) => {
        if (c === winnerColor) return false;
        const seat = match.players[c];
        return Boolean(
          seat &&
            !seat.eliminated &&
            !seat.isBot &&
            seat.connected === false &&
            typeof seat.disconnectedAt === 'number' &&
            serverNow - seat.disconnectedAt >= 29_500
        );
      });
      if (!timedOutOppColor) return;

      const oppSeat = match.players[timedOutOppColor];
      const winnerSeat = match.players[winnerColor];
      if (!oppSeat || !winnerSeat) return;

      const updatedPlayers = {
        ...match.players,
        [timedOutOppColor]: {
          ...oppSeat,
          eliminated: true,
        },
      };

      const survivors = activeSeatOrder.filter((c) => !updatedPlayers[c]?.eliminated);
      claimed = true;

      if (survivors.length <= 1) {
        const finalWinnerColor = survivors[0] ?? winnerColor;
        const finalWinnerName = updatedPlayers[finalWinnerColor]?.displayName ?? 'Winner';
        return {
          ...match,
          players: updatedPlayers,
          phase: 'FINISHED',
          winner: finalWinnerColor,
          finishReason: 'disconnect_timeout',
          legalTokenIndices: [],
          moveLog: [
            {
              id: makeDocId('log'),
              color: finalWinnerColor,
              playerName: finalWinnerName,
              text: 'Won by opponent disconnect timeout',
              timestamp: serverNow,
            },
            ...match.moveLog,
          ].slice(0, 30),
          updatedAt: serverNow,
        };
      }

      const nextTurn =
        match.currentTurn === timedOutOppColor
          ? getNextActiveSeatColor(activeSeatOrder, timedOutOppColor, updatedPlayers)
          : match.currentTurn;

      return {
        ...match,
        players: updatedPlayers,
        currentTurn: nextTurn,
        ...(match.currentTurn === timedOutOppColor
          ? {
              diceValue: null,
              consecutiveSixes: 0,
              phase: 'ROLL',
              legalTokenIndices: [],
              turnDeadline: serverNow + 20_000,
            }
          : {}),
        moveLog: [
          {
            id: makeDocId('log'),
            color: timedOutOppColor,
            playerName: oppSeat.displayName,
            text: `${oppSeat.displayName} timed out and left the table`,
            timestamp: serverNow,
          },
          ...match.moveLog,
        ].slice(0, 30),
        updatedAt: serverNow,
      };
    });

    if (!txRes.committed || !claimed || !txRes.snapshot.exists()) {
      return null;
    }
    return normalizeMatchState(txRes.snapshot.val());
  } catch {
    return null;
  }
}

export async function toggleFavoritePlayerRtdb(
  uid: string,
  target: FavoritePlayerEntry
): Promise<FavoritePlayerEntry[] | null> {
  if (!rtdb || !uid || !target.userId || uid === target.userId) return null;
  try {
    let nextFavorites: FavoritePlayerEntry[] | null = null;
    const txRes = await runTransaction(ref(rtdb, `users/${uid}`), (current) => {
      if (!current || typeof current !== 'object') return current;
      const d = current as Record<string, unknown>;
      const existing = normalizeFavoriteEntries(d.favorites);
      const alreadyExists = existing.some((f) => f.userId === target.userId);
      nextFavorites = alreadyExists
        ? existing.filter((f) => f.userId !== target.userId)
        : normalizeFavoriteEntries([{ ...target, addedAt: Date.now() }, ...existing]);
      return {
        ...d,
        favorites: nextFavorites,
        rev: (Number(d.rev ?? 0) || 0) + 1,
        updatedAt: rtdbServerTimestamp(),
      };
    });
    return txRes.committed ? nextFavorites : null;
  } catch {
    return null;
  }
}

export async function searchRegisteredPlayersRtdb(
  queryText: string,
  excludeUserId?: string
): Promise<UserProfile[]> {
  if (!rtdb) return [];
  const normalized = queryText.trim().replace(/^@+/, '').toLowerCase();
  if (!normalized) return [];

  try {
    ensureRtdbServerTimeSync();
    const [usersSnap, presenceSnap] = await Promise.all([
      get(ref(rtdb, 'users')),
      get(ref(rtdb, 'lobbyPresence')),
    ]);
    if (!usersSnap.exists()) return [];

    const nowMs = getRtdbServerNow();
    const freshOnlineIds = new Set<string>();
    if (presenceSnap.exists()) {
      for (const [pKey, pVal] of entriesFromSnapshot(presenceSnap.val())) {
        const uid = String(pVal.userId ?? pKey);
        const isOnline = Boolean(pVal.isOnline ?? pVal.online);
        const isAdmin = Boolean(pVal.isAdmin);
        const isBot = Boolean(pVal.isBot) || uid === 'bot_club' || uid === 'addis_club_bot';
        const status = pVal.status === 'suspended' ? 'suspended' : 'active';
        const lastActive = Number(pVal.lastActiveAtMs ?? pVal.updatedAt ?? 0);
        if (
          isOnline &&
          !isAdmin &&
          !isBot &&
          status === 'active' &&
          Number.isFinite(lastActive) &&
          lastActive > 0 &&
          nowMs - lastActive <= 90_000
        ) {
          freshOnlineIds.add(uid);
        }
      }
    }

    const results: UserProfile[] = [];
    for (const [uid, raw] of entriesFromSnapshot(usersSnap.val())) {
      if (uid === excludeUserId || uid === 'bot_club' || uid === 'addis_club_bot' || uid === 'usr_admin') {
        continue;
      }
      if (Boolean(raw.isBot) || Boolean(raw.isAdmin)) continue;
      const status = raw.status === 'suspended' ? 'suspended' : 'active';
      if (status !== 'active') continue;

      const displayName = String(raw.displayName ?? 'Player');
      const handle = String(raw.handle ?? '@player');
      const telegramId =
        typeof raw.telegramId === 'string' && raw.telegramId.trim().length > 0
          ? raw.telegramId.trim()
          : /^\d{4,20}$/.test(uid)
            ? uid
            : '';
      const telegramUsername =
        typeof raw.telegramUsername === 'string' && raw.telegramUsername.trim().length > 0
          ? raw.telegramUsername.trim().replace(/^@+/, '')
          : undefined;
      const matches =
        displayName.toLowerCase().includes(normalized) ||
        handle.replace(/^@+/, '').toLowerCase().includes(normalized) ||
        (telegramUsername ? telegramUsername.toLowerCase().includes(normalized) : false) ||
        (telegramId ? telegramId.toLowerCase().includes(normalized) : false);
      if (!matches) continue;

      results.push({
        id: uid,
        ...(raw.authProvider === 'telegram' || raw.authProvider === 'local' || raw.authProvider === 'google'
          ? { authProvider: raw.authProvider }
          : {}),
        ...(typeof raw.telegramId === 'string' && raw.telegramId.trim()
          ? { telegramId: raw.telegramId.trim() }
          : {}),
        ...(telegramUsername ? { telegramUsername } : {}),
        displayName,
        handle,
        isAdmin: false,
        balanceETB: Number(raw.balanceETB ?? 0),
        lockedStakeETB: 0,
        lockedWithdrawalETB: 0,
        lastDepositAt: null,
        online: freshOnlineIds.has(uid),
        currentTier: Number(raw.currentTier ?? 100) || 100,
        status: 'active',
        wins: 0,
        losses: 0,
        matchesPlayed: 0,
        matchStats: {
          totalGames: 0,
          wins: 0,
          losses: 0,
          winPercentage: 0,
        },
      });
    }

    return results
      .sort((a, b) => {
        if (a.online !== b.online) return a.online ? -1 : 1;
        return a.displayName.localeCompare(b.displayName);
      })
      .slice(0, 25);
  } catch {
    return [];
  }
}
