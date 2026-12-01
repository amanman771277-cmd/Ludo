import {
  equalTo,
  get,
  onDisconnect,
  onValue,
  orderByChild,
  query,
  ref,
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
  compactTransactionRef,
  parseBankSmsPayload,
  verifyDepositMatch,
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
  const ledId = makeDocId('led');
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
        balanceETB: 600,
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
      [`ledger/${ledId}`]: {
        id: ledId,
        userId: uid,
        type: 'deposit',
        amountETB: 600,
        description: 'Welcome lounge starter balance',
        status: 'Credited',
        createdAtMs: nowMs,
        createdAt: rtdbServerTimestamp(),
        updatedAt: rtdbServerTimestamp(),
      },
      [`lobbyPresence/${uid}`]: {
        userId: uid,
        displayName: cleanName,
        handle,
        currentTier: 100,
        balanceETB: 600,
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
          commissionRate: Number(d.commissionRate ?? DEFAULT_SYSTEM_CONFIG.commissionRate),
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
        const isAdmin = Boolean(data.isAdmin);
        const status = data.status === 'suspended' ? 'suspended' : 'active';
        const isOnline = Boolean(data.isOnline ?? data.online);
        if (isAdmin || status !== 'active' || !isOnline) continue;
        const wins = Number(data.wins ?? 0);
        players.push({
          lastActiveAtMs: Number(data.lastActiveAtMs ?? 0),
          profile: {
            id: String(data.userId ?? id),
            authProvider: 'google',
            displayName: String(data.displayName ?? 'Player'),
            handle: String(data.handle ?? '@player'),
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

export async function upsertLobbyPresenceByUidRtdb(uid: string, isOnline: boolean): Promise<void> {
  if (!rtdb || !uid) return;
  ensureRtdbServerTimeSync();
  try {
    const [userSnap, presenceSnap] = await Promise.all([
      get(ref(rtdb, `users/${uid}`)),
      get(ref(rtdb, `lobbyPresence/${uid}`)),
    ]);
    if (!userSnap.exists()) return;
    const u = userSnap.val() as Record<string, unknown>;
    const docIsAdmin = Boolean(u.isAdmin);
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
          updatedAt: rtdbServerTimestamp(),
        })
        .catch(() => {});
    } else {
      await onDisconnect(presenceRef).cancel().catch(() => {});
    }

    await set(presenceRef, {
      userId: uid,
      displayName: String(u.displayName ?? 'Player'),
      handle: String(u.handle ?? '@player'),
      currentTier: Number(u.currentTier ?? 100),
      balanceETB: Number(u.balanceETB ?? 0),
      wins: Number(u.wins ?? 0),
      isOnline: nextOnline,
      isAdmin: docIsAdmin,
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
          isDesignatedAdminAccount({
            email: typeof u.email === 'string' ? u.email : undefined,
            phoneNumber: typeof u.phoneNumber === 'string' ? u.phoneNumber : undefined,
          });
        const userStatus = u.status === 'suspended' ? 'suspended' : 'active';
        if (!effectiveAdmin && userStatus === 'active') {
          updates[`lobbyPresence/${uid}/isOnline`] = true;
        }
      }
    } else if (userSnap.exists()) {
      const u = userSnap.val() as Record<string, unknown>;
      const docIsAdmin = Boolean(u.isAdmin);
      const effectiveAdmin =
        docIsAdmin ||
        isDesignatedAdminAccount({
          email: typeof u.email === 'string' ? u.email : undefined,
          phoneNumber: typeof u.phoneNumber === 'string' ? u.phoneNumber : undefined,
        });
      const userStatus = u.status === 'suspended' ? 'suspended' : 'active';
      if (!effectiveAdmin && userStatus === 'active') {
        updates[`lobbyPresence/${uid}`] = {
          userId: uid,
          displayName: String(u.displayName ?? 'Player'),
          handle: String(u.handle ?? '@player'),
          currentTier,
          balanceETB: Number(u.balanceETB ?? 0),
          wins: Number(u.wins ?? 0),
          isOnline: true,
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

export async function checkTxReferenceDuplicateRtdb(rawCode: string): Promise<boolean> {
  if (!rtdb) return false;
  const code = normalizeTxCode(rawCode);
  const compact = compactTransactionRef(rawCode);
  if (!compact || compact.length < 5 || code === 'UNREADABLE') return false;
  try {
    const checks: Promise<unknown>[] = [
      get(ref(rtdb, `txCodes/${compact}`)).then((s) => s.exists()),
      code !== compact
        ? get(ref(rtdb, `txCodes/${code}`)).then((s) => s.exists())
        : Promise.resolve(false),
      get(query(ref(rtdb, 'deposits'), orderByChild('transactionCode'), equalTo(code)))
        .then((s) =>
          entriesFromSnapshot(s.val()).some(([, d]) => d.status !== 'Rejected')
        )
        .catch(() => false),
      get(query(ref(rtdb, 'deposits'), orderByChild('compactCode'), equalTo(compact)))
        .then((s) =>
          entriesFromSnapshot(s.val()).some(([, d]) => d.status !== 'Rejected')
        )
        .catch(() => false),
    ];
    const results = await Promise.all(checks);
    return results.some(Boolean);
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
    const [existingCompactSnap, existingNormSnap] = await Promise.all([
      get(ref(rtdb, `txCodes/${compactCode}`)),
      normalizedCode !== compactCode
        ? get(ref(rtdb, `txCodes/${normalizedCode}`))
        : Promise.resolve(null),
    ]);
    if (existingCompactSnap.exists() || existingNormSnap?.exists()) {
      throw new Error('This CBE / Telebirr Transaction ID has already been used.');
    }

    const updates: Record<string, unknown> = {
      [`txCodes/${compactCode}`]: {
        depositId: depId,
        userId: input.user.id,
        referenceId: compactCode,
        createdAt: rtdbServerTimestamp(),
        updatedAt: rtdbServerTimestamp(),
      },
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
  opponentName: string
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
      const curBal = Number(d.balanceETB ?? 0);
      const curStake = Number(d.lockedStakeETB ?? 0);
      if (curBal < stakeETB) return;
      nextBal = Math.round((curBal - stakeETB) * 100) / 100;
      locked = true;
      return {
        ...d,
        balanceETB: nextBal,
        lockedStakeETB: Math.round((curStake + stakeETB) * 100) / 100,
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
  won: boolean;
  payoutETB: number;
  commissionETB: number;
  opponentName: string;
  winnerName: string;
  winnerColor: PlayerSeatColor;
}): Promise<void> {
  if (!rtdb) return;
  const nowMs = Date.now();
  const ledId = makeDocId('led');
  const rmId = makeDocId('rm');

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
      if (existingHistory.some((m) => m.id === input.matchId)) return;
      if (curStake <= 0) return;

      const nextStake = Math.max(0, Math.round((curStake - input.stakeETB) * 100) / 100);
      nextBal = input.won
        ? Math.round((curBal + input.payoutETB) * 100) / 100
        : curBal;
      nextWins = Number(d.wins ?? 0) + (input.won ? 1 : 0);
      const nextLosses = Number(d.losses ?? 0) + (input.won ? 0 : 1);
      const nextPlayed = Number(d.matchesPlayed ?? 0) + 1;
      const result: 'win' | 'loss' = input.won ? 'win' : 'loss';
      const nextHistory: UserMatchRecord[] = [
        {
          id: input.matchId,
          stakeETB: input.stakeETB,
          opponentName: input.opponentName,
          result,
          payoutETB: input.won ? input.payoutETB : 0,
          endedAt: nowMs,
        },
        ...existingHistory,
      ].slice(0, 100);

      settled = true;
      return {
        ...d,
        balanceETB: nextBal,
        lockedStakeETB: nextStake,
        wins: nextWins,
        losses: nextLosses,
        matchesPlayed: nextPlayed,
        matchStats: computeMatchStats(nextPlayed, nextWins, nextLosses),
        matchHistory: nextHistory,
        updatedAt: rtdbServerTimestamp(),
      };
    });

    if (!txRes.committed || !settled) return;

    const presenceSnap = await get(ref(rtdb, `lobbyPresence/${input.uid}`));
    const updates: Record<string, unknown> = {
      [`recentMatches/${rmId}`]: {
        id: rmId,
        stakeETB: input.stakeETB,
        poolETB: input.stakeETB * 2,
        commissionETB: input.commissionETB,
        winnerName: input.winnerName.slice(0, 60),
        winnerColor: input.winnerColor,
        endedAtMs: nowMs,
        createdAt: rtdbServerTimestamp(),
        updatedAt: rtdbServerTimestamp(),
      },
    };
    if (input.won) {
      updates[`ledger/${ledId}`] = {
        id: ledId,
        userId: input.uid,
        type: 'match_win',
        amountETB: input.payoutETB,
        description: `Won ${input.stakeETB} ETB match vs ${input.opponentName} (10% fee: ${input.commissionETB} ETB)`.slice(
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
    await update(ref(rtdb), updates);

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
        const list = entriesFromSnapshot(snap.val())
          .map(([id, data]) => mapDocToSmsLog(id, data))
          .sort((a, b) => b.receivedAt - a.receivedAt)
          .slice(0, 50);
        callbacks.onSmsLogs(list);
      },
      (err) => handleFirestoreError(err, OperationType.LIST, 'smsLogs')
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
            winnerColor: (data.winnerColor === 'yellow' ? 'yellow' : 'red') as PlayerSeatColor,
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
  note?: string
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
        reviewedAtMs: nowMs,
        ...(cleanNote ? { adminNote: cleanNote } : {}),
        updatedAt: rtdbServerTimestamp(),
      };
    });

    if (txError) throw new Error(txError);
    if (!depTx.committed || !depTx.snapshot.exists()) {
      throw new Error('Deposit record not found.');
    }

    if (action === 'approve' && targetUserId) {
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
    const [allSmsSnap, allDepositsSnap] = await Promise.all([
      get(ref(rtdb, 'smsLogs')),
      get(ref(rtdb, 'deposits')),
    ]);
    const allSmsEntries = entriesFromSnapshot(allSmsSnap.val());
    const allDepositEntries = entriesFromSnapshot(allDepositsSnap.val());

    // Prevent duplicate transaction reference credits
    const alreadyMatchedSms = allSmsEntries.find(
      ([, s]) =>
        Boolean(s.matched) &&
        compactTransactionRef(String(s.referenceId ?? '')) === compactRef
    );
    const alreadyVerifiedDep = allDepositEntries.find(
      ([, d]) =>
        d.status === 'Verified' &&
        compactTransactionRef(String(d.transactionCode ?? '')) === compactRef
    );

    if (alreadyMatchedSms || alreadyVerifiedDep) {
      const existingDepId =
        alreadyVerifiedDep?.[0] ??
        (typeof alreadyMatchedSms?.[1]?.matchedDepositId === 'string'
          ? alreadyMatchedSms[1].matchedDepositId
          : null);
      return {
        smsLog: {
          id: alreadyMatchedSms?.[0] ?? smsId,
          channel: parsed.channel,
          referenceId: normRef,
          amount: parsed.amount,
          rawText: parsed.rawText,
          matched: Boolean(existingDepId),
          matchedDepositId: existingDepId,
          receivedAt: receivedAtMs,
        },
        matchedDepositId: existingDepId,
        duplicate: true,
        mismatchReason: 'Transaction reference has already been matched and credited.',
      };
    }

    const smsRef = ref(rtdb, `smsLogs/${smsId}`);
    if (!allSmsEntries.some(([id]) => id === smsId)) {
      await set(smsRef, {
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
      });
    }

    const pendingMatch = allDepositEntries.find(
      ([, d]) =>
        d.status === 'Pending Review' &&
        compactTransactionRef(String(d.transactionCode ?? '')) === compactRef
    );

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
        await adminReviewDepositRtdb(
          depId,
          'approve',
          `Auto-approved via ${parsed.channel} SMS (${normRef})`
        );
        matchedDepositId = depId;
        await update(smsRef, {
          matched: true,
          matchedDepositId,
          updatedAt: rtdbServerTimestamp(),
        });
      } else {
        mismatchReason = check.message;
        await update(ref(rtdb, `deposits/${depId}`), {
          mismatchFlag: true,
          adminNote: (check.message ?? 'SMS mismatch').slice(0, 240),
          updatedAt: rtdbServerTimestamp(),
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
    await set(ref(rtdb, `userActiveMatches/${normalized.players.red.userId}`), normalized.id);
    if (!normalized.players.yellow.isBot) {
      await set(ref(rtdb, `userActiveMatches/${normalized.players.yellow.userId}`), normalized.id);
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

      let next: MatchState | null = null;
      if (match.phase === 'MOVE') {
        const firstLegal = match.legalTokenIndices[0];
        if (typeof firstLegal === 'number') {
          next = applyClientMove(match, match.currentTurn, firstLegal, serverNow);
        } else {
          next = applyClientPassTurn(match, serverNow);
        }
      } else if (match.phase === 'ROLL') {
        const rolled = applyClientRoll(match, match.currentTurn, serverNow);
        if (rolled) {
          next =
            rolled.legalTokenIndices.length > 0
              ? {
                  ...rolled,
                  // Keep post-timeout move brisk (1.5s) if player timed out on ROLL
                  turnDeadline: Math.min(rolled.turnDeadline, rolled.updatedAt + 1500),
                }
              : rolled;
        }
      }

      if (!next) return;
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

export async function claimDisconnectTimeoutWinRtdb(
  matchId: string,
  winnerColor: PlayerSeatColor
): Promise<MatchState | null> {
  if (!rtdb || !matchId) return null;
  ensureRtdbServerTimeSync();
  const oppColor: PlayerSeatColor = winnerColor === 'red' ? 'yellow' : 'red';
  let claimed = false;

  try {
    const txRes = await runTransaction(ref(rtdb, `matches/${matchId}`), (current) => {
      if (!current || typeof current !== 'object') return current;
      const d = current as Record<string, unknown>;
      if (d.phase === 'FINISHED') return;

      const players =
        d.players && typeof d.players === 'object'
          ? (d.players as Record<string, Record<string, unknown>>)
          : {};
      const oppSeat = players[oppColor];
      const winnerSeat = players[winnerColor];
      if (!oppSeat || !winnerSeat || Boolean(oppSeat.isBot)) return;
      if (oppSeat.connected !== false || typeof oppSeat.disconnectedAt !== 'number') return;

      const serverNow = getRtdbServerNow();
      if (serverNow - oppSeat.disconnectedAt < 29_500) return;

      const winnerName = String(winnerSeat.displayName ?? 'Winner');
      const existingLog = toSafeArray<MatchMoveLogItem>(d.moveLog);
      const nextLog: MatchMoveLogItem[] = [
        {
          id: makeDocId('log'),
          color: winnerColor,
          playerName: winnerName,
          text: 'Won by opponent disconnect timeout',
          timestamp: serverNow,
        },
        ...existingLog,
      ].slice(0, 30);

      claimed = true;
      return {
        ...d,
        phase: 'FINISHED',
        winner: winnerColor,
        finishReason: 'disconnect_timeout',
        legalTokenIndices: [],
        moveLog: nextLog,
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
