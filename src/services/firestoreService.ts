import {
  collection,
  doc,
  getDoc,
  getDocs,
  limit,
  onSnapshot,
  orderBy,
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  type Unsubscribe,
} from 'firebase/firestore';
import {
  browserLocalPersistence,
  getRedirectResult,
  setPersistence,
  signInWithPopup,
  signInWithRedirect,
  signOut,
  type User as FirebaseUser,
} from 'firebase/auth';
import {
  activeFirebaseConfigInfo,
  auth,
  BOOTSTRAP_ADMIN_EMAIL,
  db,
  googleProvider,
  handleFirestoreError,
  isFirebaseConfigured,
  OperationType,
} from '../firebase';
import type {
  AdminDashboardPayload,
  DepositRecord,
  LedgerEntry,
  PayoutAccountSettings,
  PlayerSeatColor,
  SmsLogRecord,
  SystemConfig,
  UserMatchRecord,
  UserMatchStats,
  UserProfile,
  WithdrawalRequest,
} from '../shared/types';

export const LOBBY_PRESENCE_TTL_MS = 90_000;

export interface LiveLobbyPlayer {
  profile: UserProfile;
  lastActiveAtMs: number;
}

export const DEFAULT_SYSTEM_CONFIG: SystemConfig = {
  stakeTiers: [100, 200, 500, 1000],
  minDepositETB: 100,
  maxDepositETB: 50000,
  commissionRate: 0.1,
  withdrawalCooldownMs: 2 * 60 * 60 * 1000,
  withdrawalRefundWindowMs: 24 * 60 * 60 * 1000,
};

export function isBootstrapAdminEmail(email: string | null | undefined): boolean {
  return Boolean(email && email.toLowerCase() === BOOTSTRAP_ADMIN_EMAIL.toLowerCase());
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

function makeDocId(prefix: string): string {
  const rand =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().replace(/-/g, '').slice(0, 12)
      : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  return `${prefix}_${rand}`;
}

function computeMatchStats(totalGames: number, wins: number, losses: number): UserMatchStats {
  const winPercentage = totalGames > 0 ? Math.round((wins / totalGames) * 1000) / 10 : 0;
  return { totalGames, wins, losses, winPercentage };
}

function isFirestorePermissionOrTransportError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const msg = err.message.toLowerCase();
  return (
    msg.includes('permission') ||
    msg.includes('insufficient') ||
    msg.includes('offline') ||
    msg.includes('unavailable')
  );
}

function mapDocToUserProfile(id: string, data: Record<string, unknown>): UserProfile {
  const email = typeof data.email === 'string' ? data.email : undefined;
  const wins = Number(data.wins ?? 0);
  const losses = Number(data.losses ?? 0);
  const matchesPlayed = Number(data.matchesPlayed ?? wins + losses);
  const rawStats = data.matchStats as UserMatchStats | undefined;
  const matchStats =
    rawStats && typeof rawStats.totalGames === 'number'
      ? rawStats
      : computeMatchStats(matchesPlayed, wins, losses);

  return {
    id,
    email,
    authProvider: 'google',
    displayName: String(data.displayName ?? 'Player'),
    handle: String(data.handle ?? '@player'),
    phoneNumber: typeof data.phoneNumber === 'string' ? data.phoneNumber : undefined,
    isAdmin: Boolean(data.isAdmin) || isBootstrapAdminEmail(email),
    balanceETB: Number(data.balanceETB ?? 0),
    lockedStakeETB: Number(data.lockedStakeETB ?? 0),
    lockedWithdrawalETB: Number(data.lockedWithdrawalETB ?? 0),
    lastDepositAt: typeof data.lastDepositAtMs === 'number' ? data.lastDepositAtMs : null,
    online: Boolean(data.online ?? true),
    currentTier: Number(data.currentTier ?? 100),
    status: data.status === 'suspended' ? 'suspended' : 'active',
    wins,
    losses,
    matchesPlayed,
    matchStats,
    matchHistory: Array.isArray(data.matchHistory) ? (data.matchHistory as UserMatchRecord[]) : [],
    payoutSettings: (data.payoutSettings as PayoutAccountSettings | undefined) ?? undefined,
  };
}

function mapDocToDeposit(id: string, data: Record<string, unknown>): DepositRecord {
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

function mapDocToWithdrawal(id: string, data: Record<string, unknown>): WithdrawalRequest {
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

function mapDocToLedger(id: string, data: Record<string, unknown>): LedgerEntry {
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

function mapDocToSmsLog(id: string, data: Record<string, unknown>): SmsLogRecord {
  return {
    id,
    channel: String(data.channel ?? 'Telebirr'),
    referenceId: String(data.referenceId ?? ''),
    amount: Number(data.amount ?? 0),
    rawText: String(data.rawText ?? ''),
    matched: Boolean(data.matched),
    matchedDepositId: typeof data.matchedDepositId === 'string' ? data.matchedDepositId : null,
    receivedAt: Number(data.receivedAtMs ?? Date.now()),
  };
}

export function canUseRedirectAuth(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.self === window.top;
  } catch {
    return false;
  }
}

function extractFirebaseAuthCode(err: unknown): string {
  if (err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string') {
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
      return 'Your browser blocked the Google Sign-In popup. Allow popups for this site or use Redirect Sign-In below.';
    case 'auth/popup-closed-by-user':
      return 'The Google Sign-In window closed before completing sign-in. Please try again or use Redirect Sign-In below.';
    case 'auth/cancelled-popup-request':
      return 'A previous sign-in popup was cancelled. Click "Continue with Google" again.';
    case 'auth/invalid-api-key':
    case 'auth/api-key-not-valid.-please-pass-a-valid-api-key.':
      return `Invalid Firebase API key for project "${project}". Verify your VITE_FIREBASE_API_KEY configuration.`;
    case 'auth/configuration-not-found':
      return `Firebase Authentication is not configured for project "${project}". Enable Authentication & Google Sign-In in Firebase Console.`;
    case 'auth/network-request-failed':
      return 'Network error contacting Google / Firebase Authentication. Check your connection or disable strict popup/tracker blockers.';
    case 'auth/account-exists-with-different-credential':
      return 'An account already exists with this email using a different sign-in provider.';
    case 'auth/user-disabled':
      return 'This Google account has been disabled in Firebase Authentication.';
    case 'auth/operation-not-supported-in-this-environment':
    case 'auth/web-storage-unsupported':
      return 'Browser storage or popup isolation blocked Google Sign-In here. Please open in a standard browser tab or use Redirect Sign-In.';
    default: {
      const rawMsg = err instanceof Error ? err.message : String(err ?? 'Google sign-in failed.');
      return code && !rawMsg.includes(code) ? `${rawMsg} (${code})` : rawMsg;
    }
  }
}

export function formatFirestoreUserError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? 'Failed to access Firestore.');
  try {
    const parsed = JSON.parse(raw) as { error?: string; path?: string };
    if (parsed && typeof parsed.error === 'string') {
      const lower = parsed.error.toLowerCase();
      if (lower.includes('permission') || lower.includes('insufficient')) {
        return `Firestore permission denied (${parsed.path ?? 'database'}) on project "${activeFirebaseConfigInfo.projectId}" / DB "${activeFirebaseConfigInfo.firestoreDatabaseId}". Make sure Firestore Security Rules are deployed and your Google email is verified.`;
      }
      if (lower.includes('offline') || lower.includes('not found')) {
        return `Unable to reach Firestore database "${activeFirebaseConfigInfo.firestoreDatabaseId}" in project "${activeFirebaseConfigInfo.projectId}". Check your VITE_FIREBASE_DATABASE_ID and network connection.`;
      }
      return parsed.error;
    }
  } catch {
    // Plain error string
  }
  return raw;
}

export async function signInWithGooglePopup(): Promise<{
  user: FirebaseUser | null;
  redirected: boolean;
}> {
  if (!isFirebaseConfigured || !auth || !googleProvider) {
    throw new Error(
      'Firebase configuration is missing. Check your VITE_FIREBASE_* environment variables or firebase-applet-config.json.'
    );
  }

  await setPersistence(auth, browserLocalPersistence).catch(() => {});

  try {
    const cred = await signInWithPopup(auth, googleProvider);
    return { user: cred.user, redirected: false };
  } catch (err) {
    const code = extractFirebaseAuthCode(err);
    const shouldFallbackRedirect =
      canUseRedirectAuth() &&
      (code === 'auth/popup-blocked' ||
        code === 'auth/operation-not-supported-in-this-environment' ||
        code === 'auth/web-storage-unsupported');

    if (shouldFallbackRedirect) {
      await signInWithRedirect(auth, googleProvider);
      return { user: null, redirected: true };
    }

    const wrapped = new Error(formatFirebaseAuthError(err)) as Error & { code?: string };
    wrapped.code = code;
    throw wrapped;
  }
}

export async function signInWithGoogleRedirect(): Promise<void> {
  if (!isFirebaseConfigured || !auth || !googleProvider) {
    throw new Error(
      'Firebase configuration is missing. Check your VITE_FIREBASE_* environment variables or firebase-applet-config.json.'
    );
  }
  await setPersistence(auth, browserLocalPersistence).catch(() => {});
  try {
    await signInWithRedirect(auth, googleProvider);
  } catch (err) {
    const wrapped = new Error(formatFirebaseAuthError(err)) as Error & { code?: string };
    wrapped.code = extractFirebaseAuthCode(err);
    throw wrapped;
  }
}

export async function resolveGoogleRedirectResult(): Promise<{
  user: FirebaseUser | null;
  error: string | null;
}> {
  if (!isFirebaseConfigured || !auth) {
    return { user: null, error: null };
  }
  try {
    const result = await getRedirectResult(auth);
    return { user: result?.user ?? null, error: null };
  } catch (err) {
    return { user: null, error: formatFirebaseAuthError(err) };
  }
}

export async function signOutFirebase(): Promise<void> {
  if (!auth) return;
  await signOut(auth);
}

export async function fetchUserProfileByUid(uid: string): Promise<UserProfile | null> {
  if (!db) return null;
  const path = `users/${uid}`;
  try {
    const snap = await getDoc(doc(db, 'users', uid));
    if (!snap.exists()) return null;
    return mapDocToUserProfile(snap.id, snap.data() as Record<string, unknown>);
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, path);
  }
}

export async function ensureDefaultSystemSettingsIfAdmin(isAdmin: boolean): Promise<void> {
  if (!db || !isAdmin) return;
  const path = 'systemSettings/club';
  try {
    const ref = doc(db, 'systemSettings', 'club');
    const snap = await getDoc(ref);
    if (!snap.exists()) {
      await setDoc(ref, {
        stakeTiers: DEFAULT_SYSTEM_CONFIG.stakeTiers,
        minDepositETB: DEFAULT_SYSTEM_CONFIG.minDepositETB,
        maxDepositETB: DEFAULT_SYSTEM_CONFIG.maxDepositETB,
        commissionRate: DEFAULT_SYSTEM_CONFIG.commissionRate,
        withdrawalCooldownMs: DEFAULT_SYSTEM_CONFIG.withdrawalCooldownMs,
        withdrawalRefundWindowMs: DEFAULT_SYSTEM_CONFIG.withdrawalRefundWindowMs,
        totalCommissionEarnedETB: 0,
        completedMatchesCount: 0,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, path);
  }
}

export async function completeGoogleProfileOnboarding(input: {
  firebaseUser: FirebaseUser;
  fullName: string;
  phoneNumber: string;
}): Promise<UserProfile> {
  if (!db) {
    throw new Error('Firestore is not initialized.');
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
    await runTransaction(db, async (tx) => {
      const userRef = doc(db!, 'users', uid);
      const phoneRef = doc(db!, 'phoneIndex', normalizedPhone);
      const ledgerRef = doc(db!, 'ledger', ledId);

      const [userSnap, phoneSnap] = await Promise.all([tx.get(userRef), tx.get(phoneRef)]);

      if (userSnap.exists()) {
        return;
      }

      if (phoneSnap.exists() && phoneSnap.data().userId !== uid) {
        throw new Error(
          'This phone number is already linked to another account. Only one account per phone number is allowed.'
        );
      }

      tx.set(phoneRef, {
        userId: uid,
        phoneNumber: normalizedPhone,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });

      tx.set(userRef, {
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
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });

      tx.set(ledgerRef, {
        id: ledId,
        userId: uid,
        type: 'deposit',
        amountETB: 600,
        description: 'Welcome lounge starter balance',
        status: 'Credited',
        createdAtMs: nowMs,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });

      tx.set(doc(db!, 'lobbyPresence', uid), {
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
        updatedAt: serverTimestamp(),
      });
    });

    const created = await fetchUserProfileByUid(uid);
    if (!created) {
      throw new Error('Failed to load newly created player profile.');
    }
    return created;
  } catch (err) {
    if (isFirestorePermissionOrTransportError(err)) {
      handleFirestoreError(err, OperationType.CREATE, `users/${uid}`);
    }
    throw err;
  }
}

export function subscribeSystemSettings(
  onUpdate: (settings: {
    config: SystemConfig;
    totalCommissionEarnedETB: number;
    completedMatchesCount: number;
  }) => void
): Unsubscribe {
  if (!db) return () => {};
  const path = 'systemSettings/club';
  return onSnapshot(
    doc(db, 'systemSettings', 'club'),
    (snap) => {
      if (!snap.exists()) return;
      const d = snap.data() as Record<string, unknown>;
      onUpdate({
        config: {
          stakeTiers: Array.isArray(d.stakeTiers)
            ? (d.stakeTiers as number[]).map(Number)
            : DEFAULT_SYSTEM_CONFIG.stakeTiers,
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
      // Allow graceful non-fatal ignore when systemSettings/club doesn't exist yet for guests
      if (err instanceof Error && !err.message.toLowerCase().includes('not-found')) {
        console.warn('System settings listener notice:', err.message);
      }
    }
  );
}

export function subscribeUserProfile(
  uid: string,
  onUpdate: (user: UserProfile | null) => void,
  onError?: (err: unknown) => void
): Unsubscribe {
  if (!db) return () => {};
  const path = `users/${uid}`;
  return onSnapshot(
    doc(db, 'users', uid),
    (snap) => {
      if (!snap.exists()) {
        onUpdate(null);
        return;
      }
      onUpdate(mapDocToUserProfile(snap.id, snap.data() as Record<string, unknown>));
    },
    (err) => {
      onError?.(err);
      handleFirestoreError(err, OperationType.GET, path);
    }
  );
}

export function subscribeUserDeposits(
  uid: string,
  onUpdate: (deposits: DepositRecord[]) => void
): Unsubscribe {
  if (!db) return () => {};
  const path = 'deposits';
  const q = query(collection(db, path), where('userId', '==', uid));
  return onSnapshot(
    q,
    (snap) => {
      const items = snap.docs
        .map((d) => mapDocToDeposit(d.id, d.data() as Record<string, unknown>))
        .sort((a, b) => b.createdAt - a.createdAt);
      onUpdate(items);
    },
    (err) => handleFirestoreError(err, OperationType.LIST, path)
  );
}

export function subscribeUserWithdrawals(
  uid: string,
  onUpdate: (withdrawals: WithdrawalRequest[]) => void
): Unsubscribe {
  if (!db) return () => {};
  const path = 'withdrawals';
  const q = query(collection(db, path), where('userId', '==', uid));
  return onSnapshot(
    q,
    (snap) => {
      const items = snap.docs
        .map((d) => mapDocToWithdrawal(d.id, d.data() as Record<string, unknown>))
        .sort((a, b) => b.createdAt - a.createdAt);
      onUpdate(items);
    },
    (err) => handleFirestoreError(err, OperationType.LIST, path)
  );
}

export function subscribeUserLedger(
  uid: string,
  onUpdate: (ledger: LedgerEntry[]) => void
): Unsubscribe {
  if (!db) return () => {};
  const path = 'ledger';
  const q = query(collection(db, path), where('userId', '==', uid));
  return onSnapshot(
    q,
    (snap) => {
      const items = snap.docs
        .map((d) => mapDocToLedger(d.id, d.data() as Record<string, unknown>))
        .sort((a, b) => b.createdAt - a.createdAt)
        .slice(0, 40);
      onUpdate(items);
    },
    (err) => handleFirestoreError(err, OperationType.LIST, path)
  );
}

export function subscribeLiveLobbyPresence(
  onUpdate: (players: LiveLobbyPlayer[]) => void
): Unsubscribe {
  if (!db) return () => {};
  const path = 'lobbyPresence';
  const q = query(collection(db, path), where('isOnline', '==', true));
  return onSnapshot(
    q,
    (snap) => {
      const players: LiveLobbyPlayer[] = [];
      for (const d of snap.docs) {
        const data = d.data() as Record<string, unknown>;
        const isAdmin = Boolean(data.isAdmin);
        const status = data.status === 'suspended' ? 'suspended' : 'active';
        if (isAdmin || status !== 'active') continue;
        const wins = Number(data.wins ?? 0);
        players.push({
          lastActiveAtMs: Number(data.lastActiveAtMs ?? 0),
          profile: {
            id: String(data.userId ?? d.id),
            authProvider: 'google',
            displayName: String(data.displayName ?? 'Player'),
            handle: String(data.handle ?? '@player'),
            isAdmin: false,
            balanceETB: Number(data.balanceETB ?? 0),
            lockedStakeETB: 0,
            lockedWithdrawalETB: 0,
            lastDepositAt: null,
            online: Boolean(data.isOnline),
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
      if (isFirestorePermissionOrTransportError(err)) {
        console.warn('Live lobby presence listener notice:', err.message);
      }
    }
  );
}

export async function upsertLobbyPresenceByUid(uid: string, isOnline: boolean): Promise<void> {
  if (!db || !uid) return;
  try {
    await runTransaction(db, async (tx) => {
      const userRef = doc(db!, 'users', uid);
      const presenceRef = doc(db!, 'lobbyPresence', uid);
      const [userSnap, presenceSnap] = await Promise.all([tx.get(userRef), tx.get(presenceRef)]);
      if (!userSnap.exists()) return;
      const u = userSnap.data() as Record<string, unknown>;
      const userIsAdmin = Boolean(u.isAdmin);
      const userStatus = u.status === 'suspended' ? 'suspended' : 'active';
      const nextOnline = Boolean(isOnline && !userIsAdmin && userStatus === 'active');
      if (!presenceSnap.exists() && !nextOnline) return;

      tx.set(presenceRef, {
        userId: uid,
        displayName: String(u.displayName ?? 'Player'),
        handle: String(u.handle ?? '@player'),
        currentTier: Number(u.currentTier ?? 100),
        balanceETB: Number(u.balanceETB ?? 0),
        wins: Number(u.wins ?? 0),
        isOnline: nextOnline,
        isAdmin: userIsAdmin,
        status: userStatus,
        lastActiveAtMs: Date.now(),
        updatedAt: serverTimestamp(),
      });
    });
  } catch {
    // Non-fatal: transient network/auth race on tab close or sign-out
  }
}

export async function markLobbyPresenceOffline(uid: string): Promise<void> {
  await upsertLobbyPresenceByUid(uid, false);
}

export async function updateUserProfileNameInFirestore(
  uid: string,
  cleanName: string
): Promise<void> {
  if (!db) return;
  const path = `users/${uid}`;
  const handle = `@${cleanName.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 28) || 'player'}`;
  try {
    await runTransaction(db, async (tx) => {
      const userRef = doc(db!, 'users', uid);
      const presenceRef = doc(db!, 'lobbyPresence', uid);
      const [userSnap, presenceSnap] = await Promise.all([tx.get(userRef), tx.get(presenceRef)]);
      if (!userSnap.exists()) return;

      tx.update(userRef, {
        displayName: cleanName,
        handle,
        updatedAt: serverTimestamp(),
      });

      if (presenceSnap.exists()) {
        tx.update(presenceRef, {
          displayName: cleanName,
          handle,
          lastActiveAtMs: Date.now(),
          updatedAt: serverTimestamp(),
        });
      }
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}

export async function updateUserPayoutSettingsInFirestore(
  uid: string,
  payoutSettings: PayoutAccountSettings
): Promise<void> {
  if (!db) return;
  const path = `users/${uid}`;
  const cleanSettings: PayoutAccountSettings = {
    preferredMethod: payoutSettings.preferredMethod,
    ...(payoutSettings.telebirr ? { telebirr: payoutSettings.telebirr } : {}),
    ...(payoutSettings.cbe ? { cbe: payoutSettings.cbe } : {}),
  };
  try {
    await updateDoc(doc(db, 'users', uid), {
      payoutSettings: cleanSettings,
      updatedAt: serverTimestamp(),
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}

export async function updateUserTierInFirestore(uid: string, currentTier: number): Promise<void> {
  if (!db) return;
  const path = `users/${uid}`;
  try {
    await runTransaction(db, async (tx) => {
      const userRef = doc(db!, 'users', uid);
      const presenceRef = doc(db!, 'lobbyPresence', uid);
      const [userSnap, presenceSnap] = await Promise.all([tx.get(userRef), tx.get(presenceRef)]);
      if (!userSnap.exists()) return;

      tx.update(userRef, {
        currentTier,
        updatedAt: serverTimestamp(),
      });

      if (presenceSnap.exists()) {
        tx.update(presenceRef, {
          currentTier,
          lastActiveAtMs: Date.now(),
          updatedAt: serverTimestamp(),
        });
      }
    });
  } catch (err) {
    if (isFirestorePermissionOrTransportError(err)) {
      handleFirestoreError(err, OperationType.UPDATE, path);
    }
  }
}

export async function checkTxReferenceDuplicateInFirestore(rawCode: string): Promise<boolean> {
  if (!db) return false;
  const code = normalizeTxCode(rawCode);
  if (!code || code.length < 5 || code === 'UNREADABLE') return false;
  const path = `txCodes/${code}`;
  try {
    const snap = await getDoc(doc(db, 'txCodes', code));
    return snap.exists();
  } catch (err) {
    // If permission denied, that indicates another user already claimed this code
    if (err instanceof Error && err.message.toLowerCase().includes('permission')) {
      return true;
    }
    return false;
  }
}

export async function submitDepositInFirestore(input: {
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
  if (!db) {
    throw new Error('Firestore is not initialized.');
  }

  const normalizedCode = normalizeTxCode(input.transactionCode);
  if (!normalizedCode || normalizedCode.length < 5 || normalizedCode === 'UNREADABLE') {
    throw new Error('Please enter a valid CBE FT Number or Telebirr Transaction Reference ID.');
  }

  const depId = makeDocId('dep');
  const ledId = makeDocId('led');
  const nowMs = Date.now();
  const cleanUrl = input.screenshotDataUrl.slice(0, 2000);
  const providerVal = input.screenshotProvider ?? 'none';

  try {
    await runTransaction(db, async (tx) => {
      const txCodeRef = doc(db!, 'txCodes', normalizedCode);
      const txCodeSnap = await tx.get(txCodeRef);
      if (txCodeSnap.exists()) {
        throw new Error('This CBE / Telebirr Transaction ID has already been used.');
      }

      const depRef = doc(db!, 'deposits', depId);
      const ledRef = doc(db!, 'ledger', ledId);

      tx.set(txCodeRef, {
        depositId: depId,
        userId: input.user.id,
        referenceId: normalizedCode,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });

      tx.set(depRef, {
        id: depId,
        userId: input.user.id,
        userName: input.user.displayName.slice(0, 60),
        userPhone: (input.user.phoneNumber ?? input.user.handle).slice(0, 24),
        requestedAmountETB: input.requestedAmountETB,
        extractedAmountETB: input.extractedAmountETB,
        transactionCode: normalizedCode,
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
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });

      tx.set(ledRef, {
        id: ledId,
        userId: input.user.id,
        type: 'deposit',
        amountETB: input.requestedAmountETB,
        description: `Deposit queued for review (${normalizedCode})`.slice(0, 240),
        status: 'Pending Review',
        createdAtMs: nowMs,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    });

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
    if (
      err instanceof Error &&
      err.message.includes('already been used')
    ) {
      throw err;
    }
    if (isFirestorePermissionOrTransportError(err)) {
      handleFirestoreError(err, OperationType.WRITE, `deposits/${depId}`);
    }
    throw err;
  }
}

export async function createWithdrawalInFirestore(input: {
  user: UserProfile;
  amountETB: number;
  payoutMethod: string;
  payoutAccount: string;
  accountHolder: string;
  config: SystemConfig;
}): Promise<{ withdrawal: WithdrawalRequest; nextBalanceETB: number; nextLockedWithdrawalETB: number }> {
  if (!db) {
    throw new Error('Firestore is not initialized.');
  }

  const wdId = makeDocId('wd');
  const ledId = makeDocId('led');
  const nowMs = Date.now();
  const refundWindowMs = input.config.withdrawalRefundWindowMs || 24 * 60 * 60 * 1000;
  const refundDeadlineMs = nowMs + refundWindowMs;

  let nextBalanceETB = input.user.balanceETB;
  let nextLockedWithdrawalETB = input.user.lockedWithdrawalETB ?? 0;

  try {
    await runTransaction(db, async (tx) => {
      const userRef = doc(db!, 'users', input.user.id);
      const presenceRef = doc(db!, 'lobbyPresence', input.user.id);
      const [userSnap, presenceSnap] = await Promise.all([tx.get(userRef), tx.get(presenceRef)]);
      if (!userSnap.exists()) {
        throw new Error('User profile not found in Firestore.');
      }

      const userData = userSnap.data() as Record<string, unknown>;
      const currentBalance = Number(userData.balanceETB ?? 0);
      const currentLockedWd = Number(userData.lockedWithdrawalETB ?? 0);
      const lastDepositAtMs =
        typeof userData.lastDepositAtMs === 'number' ? userData.lastDepositAtMs : null;

      if (lastDepositAtMs !== null) {
        const unlockAt = lastDepositAtMs + input.config.withdrawalCooldownMs;
        if (nowMs < unlockAt) {
          throw new Error('2-hour withdrawal cooldown is still active after your latest deposit.');
        }
      }

      if (input.amountETB > currentBalance) {
        throw new Error('Insufficient available balance.');
      }

      nextBalanceETB = Math.round((currentBalance - input.amountETB) * 100) / 100;
      nextLockedWithdrawalETB = Math.round((currentLockedWd + input.amountETB) * 100) / 100;

      const wdRef = doc(db!, 'withdrawals', wdId);
      const ledRef = doc(db!, 'ledger', ledId);

      tx.update(userRef, {
        balanceETB: nextBalanceETB,
        lockedWithdrawalETB: nextLockedWithdrawalETB,
        updatedAt: serverTimestamp(),
      });

      if (presenceSnap.exists()) {
        tx.update(presenceRef, {
          balanceETB: nextBalanceETB,
          lastActiveAtMs: nowMs,
          updatedAt: serverTimestamp(),
        });
      }

      tx.set(wdRef, {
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
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });

      tx.set(ledRef, {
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
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    });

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
    if (isFirestorePermissionOrTransportError(err)) {
      handleFirestoreError(err, OperationType.WRITE, `withdrawals/${wdId}`);
    }
    throw err;
  }
}

export async function reconcileExpiredWithdrawalsInFirestore(
  userId: string,
  withdrawals: WithdrawalRequest[]
): Promise<string[]> {
  if (!db) return [];
  const nowMs = Date.now();
  const expired = withdrawals.filter(
    (w) => w.userId === userId && w.status === 'Pending' && nowMs >= w.refundDeadline
  );
  if (expired.length === 0) return [];

  const notices: string[] = [];

  for (const wd of expired) {
    const ledId = makeDocId('led');
    try {
      let refunded = false;
      await runTransaction(db, async (tx) => {
        const wdRef = doc(db!, 'withdrawals', wd.id);
        const userRef = doc(db!, 'users', userId);
        const presenceRef = doc(db!, 'lobbyPresence', userId);
        const [wdSnap, userSnap, presenceSnap] = await Promise.all([
          tx.get(wdRef),
          tx.get(userRef),
          tx.get(presenceRef),
        ]);
        if (!wdSnap.exists() || !userSnap.exists()) return;
        const wdData = wdSnap.data() as Record<string, unknown>;
        if (wdData.status !== 'Pending') return;
        const deadlineMs = Number(wdData.refundDeadlineMs ?? 0);
        if (Date.now() < deadlineMs) return;

        const userData = userSnap.data() as Record<string, unknown>;
        const curBal = Number(userData.balanceETB ?? 0);
        const curLocked = Number(userData.lockedWithdrawalETB ?? 0);
        const amount = Number(wdData.amountETB ?? wd.amountETB);

        const nextBal = Math.round((curBal + amount) * 100) / 100;
        const nextLocked = Math.max(0, Math.round((curLocked - amount) * 100) / 100);

        tx.update(wdRef, {
          status: 'Expired / Refunded',
          processedAtMs: Date.now(),
          adminNote: '24-hour processing window expired — automatically refunded',
          updatedAt: serverTimestamp(),
        });

        tx.update(userRef, {
          balanceETB: nextBal,
          lockedWithdrawalETB: nextLocked,
          updatedAt: serverTimestamp(),
        });

        if (presenceSnap.exists()) {
          tx.update(presenceRef, {
            balanceETB: nextBal,
            lastActiveAtMs: Date.now(),
            updatedAt: serverTimestamp(),
          });
        }

        tx.set(doc(db!, 'ledger', ledId), {
          id: ledId,
          userId,
          type: 'refund',
          amountETB: amount,
          description: `Withdrawal auto-refunded (${amount.toLocaleString()} ETB · 24h timeout)`,
          status: 'Expired / Refunded',
          createdAtMs: Date.now(),
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });

        refunded = true;
      });

      if (refunded) {
        notices.push(
          `Your ${wd.amountETB.toLocaleString()} ETB withdrawal request expired after 24 hours without processing and was automatically returned to your Available Balance.`
        );
      }
    } catch (err) {
      // If request.time on Firestore is slightly earlier than local clock, skip until server catches up
      if (err instanceof Error && !err.message.toLowerCase().includes('permission')) {
        console.warn('Withdrawal auto-refund retry scheduled:', err.message);
      }
    }
  }

  return notices;
}

export async function syncMatchStakeLockInFirestore(
  uid: string,
  stakeETB: number,
  opponentName: string
): Promise<void> {
  if (!db) return;
  const ledId = makeDocId('led');
  const nowMs = Date.now();
  try {
    await runTransaction(db, async (tx) => {
      const userRef = doc(db!, 'users', uid);
      const presenceRef = doc(db!, 'lobbyPresence', uid);
      const [userSnap, presenceSnap] = await Promise.all([tx.get(userRef), tx.get(presenceRef)]);
      if (!userSnap.exists()) return;
      const d = userSnap.data() as Record<string, unknown>;
      const curBal = Number(d.balanceETB ?? 0);
      const curStake = Number(d.lockedStakeETB ?? 0);
      if (curBal < stakeETB) return;

      const nextBal = Math.round((curBal - stakeETB) * 100) / 100;
      tx.update(userRef, {
        balanceETB: nextBal,
        lockedStakeETB: Math.round((curStake + stakeETB) * 100) / 100,
        updatedAt: serverTimestamp(),
      });

      if (presenceSnap.exists()) {
        tx.update(presenceRef, {
          balanceETB: nextBal,
          lastActiveAtMs: nowMs,
          updatedAt: serverTimestamp(),
        });
      }

      tx.set(doc(db!, 'ledger', ledId), {
        id: ledId,
        userId: uid,
        type: 'stake_lock',
        amountETB: -stakeETB,
        description: `Escrowed stake for ${stakeETB} ETB match vs ${opponentName}`.slice(0, 240),
        status: 'Locked',
        createdAtMs: nowMs,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    });
  } catch (err) {
    if (isFirestorePermissionOrTransportError(err)) {
      handleFirestoreError(err, OperationType.UPDATE, `users/${uid}`);
    }
  }
}

export async function syncMatchSettlementInFirestore(input: {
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
  if (!db) return;
  const nowMs = Date.now();
  const ledId = makeDocId('led');
  const rmId = makeDocId('rm');

  try {
    await runTransaction(db, async (tx) => {
      const userRef = doc(db!, 'users', input.uid);
      const settingsRef = doc(db!, 'systemSettings', 'club');
      const presenceRef = doc(db!, 'lobbyPresence', input.uid);
      const [userSnap, settingsSnap, presenceSnap] = await Promise.all([
        tx.get(userRef),
        tx.get(settingsRef),
        tx.get(presenceRef),
      ]);

      if (!userSnap.exists()) return;
      const d = userSnap.data() as Record<string, unknown>;
      const curBal = Number(d.balanceETB ?? 0);
      const curStake = Number(d.lockedStakeETB ?? 0);
      if (curStake <= 0) return;

      const nextStake = Math.max(0, Math.round((curStake - input.stakeETB) * 100) / 100);
      const nextBal = input.won
        ? Math.round((curBal + input.payoutETB) * 100) / 100
        : curBal;
      const nextWins = Number(d.wins ?? 0) + (input.won ? 1 : 0);
      const nextLosses = Number(d.losses ?? 0) + (input.won ? 0 : 1);
      const nextPlayed = Number(d.matchesPlayed ?? 0) + 1;
      const existingHistory = Array.isArray(d.matchHistory)
        ? (d.matchHistory as UserMatchRecord[])
        : [];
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

      tx.update(userRef, {
        balanceETB: nextBal,
        lockedStakeETB: nextStake,
        wins: nextWins,
        losses: nextLosses,
        matchesPlayed: nextPlayed,
        matchStats: computeMatchStats(nextPlayed, nextWins, nextLosses),
        matchHistory: nextHistory,
        updatedAt: serverTimestamp(),
      });

      if (presenceSnap.exists()) {
        tx.update(presenceRef, {
          balanceETB: nextBal,
          wins: nextWins,
          lastActiveAtMs: nowMs,
          updatedAt: serverTimestamp(),
        });
      }

      if (input.won) {
        tx.set(doc(db!, 'ledger', ledId), {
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
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      }

      tx.set(doc(db!, 'recentMatches', rmId), {
        id: rmId,
        stakeETB: input.stakeETB,
        poolETB: input.stakeETB * 2,
        commissionETB: input.commissionETB,
        winnerName: input.winnerName.slice(0, 60),
        winnerColor: input.winnerColor,
        endedAtMs: nowMs,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });

      if (settingsSnap.exists()) {
        const s = settingsSnap.data() as Record<string, unknown>;
        tx.update(settingsRef, {
          totalCommissionEarnedETB:
            Math.round((Number(s.totalCommissionEarnedETB ?? 0) + input.commissionETB) * 100) /
            100,
          completedMatchesCount: Number(s.completedMatchesCount ?? 0) + 1,
          updatedAt: serverTimestamp(),
        });
      }
    });
  } catch (err) {
    if (isFirestorePermissionOrTransportError(err)) {
      handleFirestoreError(err, OperationType.UPDATE, `users/${input.uid}`);
    }
  }
}

// --- Admin Firestore Listeners & Operations ---

export function subscribeAdminDashboardCollections(callbacks: {
  onDeposits: (deposits: DepositRecord[]) => void;
  onWithdrawals: (withdrawals: WithdrawalRequest[]) => void;
  onUsers: (users: UserProfile[]) => void;
  onSmsLogs: (logs: SmsLogRecord[]) => void;
  onRecentMatches: (matches: AdminDashboardPayload['recentMatches']) => void;
}): () => void {
  if (!db) return () => {};

  const unsubs: Unsubscribe[] = [
    onSnapshot(
      collection(db, 'deposits'),
      (snap) => {
        const list = snap.docs
          .map((d) => mapDocToDeposit(d.id, d.data() as Record<string, unknown>))
          .sort((a, b) => b.createdAt - a.createdAt);
        callbacks.onDeposits(list);
      },
      (err) => handleFirestoreError(err, OperationType.LIST, 'deposits')
    ),
    onSnapshot(
      collection(db, 'withdrawals'),
      (snap) => {
        const list = snap.docs
          .map((d) => mapDocToWithdrawal(d.id, d.data() as Record<string, unknown>))
          .sort((a, b) => b.createdAt - a.createdAt);
        callbacks.onWithdrawals(list);
      },
      (err) => handleFirestoreError(err, OperationType.LIST, 'withdrawals')
    ),
    onSnapshot(
      collection(db, 'users'),
      (snap) => {
        const list = snap.docs.map((d) =>
          mapDocToUserProfile(d.id, d.data() as Record<string, unknown>)
        );
        callbacks.onUsers(list);
      },
      (err) => handleFirestoreError(err, OperationType.LIST, 'users')
    ),
    onSnapshot(
      query(collection(db, 'smsLogs'), orderBy('receivedAtMs', 'desc'), limit(50)),
      (snap) => {
        const list = snap.docs.map((d) =>
          mapDocToSmsLog(d.id, d.data() as Record<string, unknown>)
        );
        callbacks.onSmsLogs(list);
      },
      (err) => handleFirestoreError(err, OperationType.LIST, 'smsLogs')
    ),
    onSnapshot(
      query(collection(db, 'recentMatches'), orderBy('endedAtMs', 'desc'), limit(20)),
      (snap) => {
        const list = snap.docs.map((d) => {
          const data = d.data() as Record<string, unknown>;
          return {
            id: d.id,
            stakeETB: Number(data.stakeETB ?? 0),
            poolETB: Number(data.poolETB ?? 0),
            commissionETB: Number(data.commissionETB ?? 0),
            winnerName: String(data.winnerName ?? 'Winner'),
            winnerColor: (data.winnerColor === 'yellow' ? 'yellow' : 'red') as PlayerSeatColor,
            endedAt: Number(data.endedAtMs ?? Date.now()),
          };
        });
        callbacks.onRecentMatches(list);
      },
      (err) => handleFirestoreError(err, OperationType.LIST, 'recentMatches')
    ),
  ];

  return () => {
    for (const unsub of unsubs) unsub();
  };
}

export async function adminReviewDepositInFirestore(
  depositId: string,
  action: 'approve' | 'reject',
  note?: string
): Promise<void> {
  if (!db) throw new Error('Firestore is not initialized.');
  const nowMs = Date.now();
  const ledId = makeDocId('led');

  try {
    await runTransaction(db, async (tx) => {
      const depRef = doc(db!, 'deposits', depositId);
      const depSnap = await tx.get(depRef);
      if (!depSnap.exists()) {
        throw new Error('Deposit record not found.');
      }
      const depData = depSnap.data() as Record<string, unknown>;
      if (depData.status !== 'Pending Review') {
        throw new Error('Deposit has already been reviewed.');
      }

      const targetUserId = String(depData.userId ?? '');
      const requestedAmount = Number(depData.requestedAmountETB ?? 0);
      const txCode = String(depData.transactionCode ?? '');
      const userRef = doc(db!, 'users', targetUserId);
      const presenceRef = doc(db!, 'lobbyPresence', targetUserId);
      const [userSnap, presenceSnap] = await Promise.all([tx.get(userRef), tx.get(presenceRef)]);

      const cleanNote = note?.trim() ? note.trim().slice(0, 240) : null;

      tx.update(depRef, {
        status: action === 'approve' ? 'Verified' : 'Rejected',
        reviewedAtMs: nowMs,
        ...(cleanNote ? { adminNote: cleanNote } : {}),
        updatedAt: serverTimestamp(),
      });

      if (action === 'approve' && userSnap.exists()) {
        const uData = userSnap.data() as Record<string, unknown>;
        const curBal = Number(uData.balanceETB ?? 0);
        const nextBal = Math.round((curBal + requestedAmount) * 100) / 100;
        tx.update(userRef, {
          balanceETB: nextBal,
          lastDepositAtMs: nowMs,
          updatedAt: serverTimestamp(),
        });

        if (presenceSnap.exists()) {
          tx.update(presenceRef, {
            balanceETB: nextBal,
            updatedAt: serverTimestamp(),
          });
        }

        tx.set(doc(db!, 'ledger', ledId), {
          id: ledId,
          userId: targetUserId,
          type: 'deposit',
          amountETB: requestedAmount,
          description: `Verified deposit (${txCode}) · 2h cooldown started`.slice(0, 240),
          status: 'Verified',
          createdAtMs: nowMs,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      } else if (action === 'reject' && userSnap.exists()) {
        tx.set(doc(db!, 'ledger', ledId), {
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
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      }
    });
  } catch (err) {
    if (isFirestorePermissionOrTransportError(err)) {
      handleFirestoreError(err, OperationType.UPDATE, `deposits/${depositId}`);
    }
    throw err;
  }
}

export async function adminReviewWithdrawalInFirestore(
  withdrawalId: string,
  action: 'approve' | 'reject',
  note?: string
): Promise<void> {
  if (!db) throw new Error('Firestore is not initialized.');
  const nowMs = Date.now();
  const ledId = makeDocId('led');

  try {
    await runTransaction(db, async (tx) => {
      const wdRef = doc(db!, 'withdrawals', withdrawalId);
      const wdSnap = await tx.get(wdRef);
      if (!wdSnap.exists()) {
        throw new Error('Withdrawal request not found.');
      }
      const wdData = wdSnap.data() as Record<string, unknown>;
      if (wdData.status !== 'Pending') {
        throw new Error('Withdrawal request has already been processed.');
      }

      const targetUserId = String(wdData.userId ?? '');
      const amount = Number(wdData.amountETB ?? 0);
      const method = String(wdData.payoutMethod ?? 'Telebirr');
      const userRef = doc(db!, 'users', targetUserId);
      const presenceRef = doc(db!, 'lobbyPresence', targetUserId);
      const [userSnap, presenceSnap] = await Promise.all([tx.get(userRef), tx.get(presenceRef)]);

      const cleanNote = note?.trim() ? note.trim().slice(0, 240) : null;

      tx.update(wdRef, {
        status: action === 'approve' ? 'Approved' : 'Rejected',
        processedAtMs: nowMs,
        ...(cleanNote ? { adminNote: cleanNote } : {}),
        updatedAt: serverTimestamp(),
      });

      if (userSnap.exists()) {
        const uData = userSnap.data() as Record<string, unknown>;
        const curBal = Number(uData.balanceETB ?? 0);
        const curLockedWd = Number(uData.lockedWithdrawalETB ?? 0);
        const nextLocked = Math.max(0, Math.round((curLockedWd - amount) * 100) / 100);

        if (action === 'approve') {
          tx.update(userRef, {
            lockedWithdrawalETB: nextLocked,
            updatedAt: serverTimestamp(),
          });
          tx.set(doc(db!, 'ledger', ledId), {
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
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        } else {
          const nextBal = Math.round((curBal + amount) * 100) / 100;
          tx.update(userRef, {
            balanceETB: nextBal,
            lockedWithdrawalETB: nextLocked,
            updatedAt: serverTimestamp(),
          });
          if (presenceSnap.exists()) {
            tx.update(presenceRef, {
              balanceETB: nextBal,
              updatedAt: serverTimestamp(),
            });
          }
          tx.set(doc(db!, 'ledger', ledId), {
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
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        }
      }
    });
  } catch (err) {
    if (isFirestorePermissionOrTransportError(err)) {
      handleFirestoreError(err, OperationType.UPDATE, `withdrawals/${withdrawalId}`);
    }
    throw err;
  }
}

export async function adminUpdateSystemConfigInFirestore(updates: {
  stakeTiers: number[];
  minDepositETB: number;
  maxDepositETB: number;
  commissionRate: number;
}): Promise<void> {
  if (!db) return;
  const path = 'systemSettings/club';
  try {
    const ref = doc(db, 'systemSettings', 'club');
    const snap = await getDoc(ref);
    if (!snap.exists()) {
      await setDoc(ref, {
        stakeTiers: updates.stakeTiers,
        minDepositETB: updates.minDepositETB,
        maxDepositETB: updates.maxDepositETB,
        commissionRate: updates.commissionRate,
        withdrawalCooldownMs: DEFAULT_SYSTEM_CONFIG.withdrawalCooldownMs,
        withdrawalRefundWindowMs: DEFAULT_SYSTEM_CONFIG.withdrawalRefundWindowMs,
        totalCommissionEarnedETB: 0,
        completedMatchesCount: 0,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(ref, {
        stakeTiers: updates.stakeTiers,
        minDepositETB: updates.minDepositETB,
        maxDepositETB: updates.maxDepositETB,
        commissionRate: updates.commissionRate,
        updatedAt: serverTimestamp(),
      });
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}

export async function adminUpdateUserInFirestore(
  userId: string,
  payload: { balanceDelta?: number; status?: 'active' | 'suspended'; clearCooldown?: boolean }
): Promise<void> {
  if (!db) return;
  const nowMs = Date.now();
  const ledId = makeDocId('led');

  try {
    await runTransaction(db, async (tx) => {
      const userRef = doc(db!, 'users', userId);
      const presenceRef = doc(db!, 'lobbyPresence', userId);
      const [userSnap, presenceSnap] = await Promise.all([tx.get(userRef), tx.get(presenceRef)]);
      if (!userSnap.exists()) return;
      const d = userSnap.data() as Record<string, unknown>;
      const curBal = Number(d.balanceETB ?? 0);

      const updates: Record<string, unknown> = {
        updatedAt: serverTimestamp(),
      };
      const presenceUpdates: Record<string, unknown> = {};

      if (
        typeof payload.balanceDelta === 'number' &&
        Number.isFinite(payload.balanceDelta) &&
        payload.balanceDelta !== 0
      ) {
        const nextBal = Math.max(0, Math.round((curBal + payload.balanceDelta) * 100) / 100);
        updates.balanceETB = nextBal;
        presenceUpdates.balanceETB = nextBal;
        tx.set(doc(db!, 'ledger', ledId), {
          id: ledId,
          userId,
          type: payload.balanceDelta > 0 ? 'deposit' : 'withdrawal',
          amountETB: payload.balanceDelta,
          description: `Admin balance adjustment (${payload.balanceDelta > 0 ? '+' : ''}${payload.balanceDelta} ETB)`,
          status: 'Completed',
          createdAtMs: nowMs,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      }

      if (payload.status === 'active' || payload.status === 'suspended') {
        updates.status = payload.status;
        presenceUpdates.status = payload.status;
        if (payload.status === 'suspended') {
          presenceUpdates.isOnline = false;
        }
      }

      if (payload.clearCooldown) {
        updates.lastDepositAtMs = nowMs - DEFAULT_SYSTEM_CONFIG.withdrawalCooldownMs - 1000;
      }

      tx.update(userRef, updates);

      if (presenceSnap.exists() && Object.keys(presenceUpdates).length > 0) {
        tx.update(presenceRef, {
          ...presenceUpdates,
          updatedAt: serverTimestamp(),
        });
      }
    });
  } catch (err) {
    if (isFirestorePermissionOrTransportError(err)) {
      handleFirestoreError(err, OperationType.UPDATE, `users/${userId}`);
    }
    throw err;
  }
}

export async function ingestAndMatchSmsLogInFirestore(input: {
  id?: string;
  channel: string;
  referenceId: string;
  amount: number;
  rawText: string;
  receivedAt?: number;
}): Promise<{ smsLog: SmsLogRecord; matchedDepositId: string | null }> {
  if (!db) throw new Error('Firestore is not initialized.');
  const smsId = input.id && /^[a-zA-Z0-9_-]+$/.test(input.id) ? input.id : makeDocId('sms');
  const normRef = normalizeTxCode(input.referenceId);
  const receivedAtMs = input.receivedAt ?? Date.now();

  if (!normRef || normRef.length < 4) {
    throw new Error('SMS payload must contain a valid Transaction Reference ID.');
  }

  try {
    const smsRef = doc(db, 'smsLogs', smsId);
    const existingSms = await getDoc(smsRef);
    if (!existingSms.exists()) {
      await setDoc(smsRef, {
        id: smsId,
        channel: input.channel.slice(0, 40),
        referenceId: normRef.slice(0, 64),
        amount: Number(input.amount) || 0,
        rawText: input.rawText.slice(0, 1000),
        matched: false,
        matchedDepositId: null,
        receivedAtMs,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }

    // Attempt auto-approval match against pending deposits (single-field query avoids composite index requirement)
    const pendingQuery = query(
      collection(db, 'deposits'),
      where('transactionCode', '==', normRef)
    );
    const pendingSnap = await getDocs(pendingQuery);

    let matchedDepositId: string | null = null;
    const pendingDoc = pendingSnap.docs.find((d) => d.data().status === 'Pending Review');
    if (pendingDoc) {
      const depDoc = pendingDoc;
      const depData = depDoc.data() as Record<string, unknown>;
      const reqAmount = Number(depData.requestedAmountETB ?? 0);
      const amountMatches =
        input.amount <= 0 || Math.abs(reqAmount - Number(input.amount)) <= 1;

      if (amountMatches) {
        await adminReviewDepositInFirestore(
          depDoc.id,
          'approve',
          `Auto-approved via ${input.channel} SMS (${normRef})`
        );
        matchedDepositId = depDoc.id;
        await updateDoc(smsRef, {
          matched: true,
          matchedDepositId,
          updatedAt: serverTimestamp(),
        });
      }
    }

    return {
      smsLog: {
        id: smsId,
        channel: input.channel,
        referenceId: normRef,
        amount: Number(input.amount) || 0,
        rawText: input.rawText,
        matched: Boolean(matchedDepositId),
        matchedDepositId,
        receivedAt: receivedAtMs,
      },
      matchedDepositId,
    };
  } catch (err) {
    if (isFirestorePermissionOrTransportError(err)) {
      handleFirestoreError(err, OperationType.WRITE, `smsLogs/${smsId}`);
    }
    throw err;
  }
}
