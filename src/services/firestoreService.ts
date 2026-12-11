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
  GoogleAuthProvider,
  setPersistence,
  signInWithCredential,
  signInWithPopup,
  signOut,
  type User as FirebaseUser,
} from 'firebase/auth';
import {
  activeFirebaseConfigInfo,
  auth,
  databaseBackend,
  db,
  googleOAuthClientId,
  googleProvider,
  handleFirestoreError,
  isFirebaseConfigured,
  OperationType,
} from '../firebase';
import type {
  AdminDashboardPayload,
  ChallengeInvite,
  DepositRecord,
  FavoritePlayerEntry,
  LedgerEntry,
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
import {
  computeMatchStats,
  DEFAULT_SYSTEM_CONFIG,
  extractFirebaseAuthCode,
  formatFirebaseAuthError,
  isBootstrapAdminEmail,
  isDesignatedAdminAccount,
  isDesignatedAdminPhone,
  LOBBY_PRESENCE_TTL_MS,
  makeDocId,
  mapDocToDeposit,
  mapDocToLedger,
  mapDocToSmsLog,
  mapDocToUserProfile,
  mapDocToWithdrawal,
  normalizeMatchState,
  normalizePhone,
  normalizeTokenTuple,
  normalizeTxCode,
  toSafeArray,
  type LiveLobbyPlayer,
} from './dbMappers';
import {
  disableGoogleAutoSelect,
  isFedCmAllowedInDocument,
  loadGoogleIdentityScript,
  promptGoogleOneTapCredential,
  renderGoogleIdentityButton,
} from './googleOneTap';
import * as rtdbService from './rtdbService';
import {
  getMatchCommissionPercent,
  sanitizeCommissionRate,
} from '../shared/feeCalculator';
import {
  compactTransactionRef,
  parseBankSmsPayload,
  verifyDepositMatch,
} from '../shared/smsParser';

export {
  DEFAULT_SYSTEM_CONFIG,
  formatFirebaseAuthError,
  isBootstrapAdminEmail,
  isDesignatedAdminAccount,
  isDesignatedAdminPhone,
  LOBBY_PRESENCE_TTL_MS,
  normalizeMatchState,
  normalizePhone,
  normalizeTokenTuple,
  normalizeTxCode,
  toSafeArray,
  type LiveLobbyPlayer,
};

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

export function formatFirestoreUserError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? 'Failed to access database.');
  try {
    const parsed = JSON.parse(raw) as { error?: string; path?: string };
    if (parsed && typeof parsed.error === 'string') {
      const lower = parsed.error.toLowerCase();
      if (lower.includes('permission') || lower.includes('insufficient')) {
        if (databaseBackend === 'rtdb') {
          return `Realtime Database permission denied (${parsed.path ?? 'database'}) at "${activeFirebaseConfigInfo.databaseURL}". Update your Realtime Database Rules in Firebase Console -> Realtime Database -> Rules.`;
        }
        return `Firestore permission denied (${parsed.path ?? 'database'}) on project "${activeFirebaseConfigInfo.projectId}" / DB "${activeFirebaseConfigInfo.firestoreDatabaseId}". Make sure Firestore Security Rules are deployed and your Google email is verified.`;
      }
      if (lower.includes('offline') || lower.includes('not found')) {
        if (databaseBackend === 'rtdb') {
          return `Unable to reach Realtime Database "${activeFirebaseConfigInfo.databaseURL}" in project "${activeFirebaseConfigInfo.projectId}". Check your network connection.`;
        }
        return `Unable to reach Firestore database "${activeFirebaseConfigInfo.firestoreDatabaseId}" in project "${activeFirebaseConfigInfo.projectId}". Check your VITE_FIREBASE_DATABASE_ID and network connection.`;
      }
      return parsed.error;
    }
  } catch {
    // Plain error string
  }
  return raw;
}

export async function prewarmGoogleOneTap(): Promise<void> {
  if (!isFirebaseConfigured || !googleOAuthClientId) return;
  await loadGoogleIdentityScript().catch(() => {});
}

export async function signInWithGoogleCredentialToken(idToken: string): Promise<FirebaseUser> {
  if (!isFirebaseConfigured || !auth) {
    throw new Error(
      'Firebase configuration is missing. Check your VITE_FIREBASE_* environment variables or firebase-applet-config.json.'
    );
  }
  await setPersistence(auth, browserLocalPersistence).catch(() => {});
  const credential = GoogleAuthProvider.credential(idToken);
  const result = await signInWithCredential(auth, credential);
  return result.user;
}

export async function renderGoogleOneTapButton(
  container: HTMLElement,
  onSignedIn?: (user: FirebaseUser) => void,
  onError?: (message: string) => void
): Promise<boolean> {
  if (!isFirebaseConfigured || !googleOAuthClientId) return false;
  return renderGoogleIdentityButton(container, googleOAuthClientId, async (idToken) => {
    try {
      const user = await signInWithGoogleCredentialToken(idToken);
      onSignedIn?.(user);
    } catch (err) {
      onError?.(formatFirebaseAuthError(err));
    }
  });
}

export async function signInWithGoogleOneTap(): Promise<{
  user: FirebaseUser | null;
  cancelled: boolean;
}> {
  if (!isFirebaseConfigured || !auth || !googleProvider) {
    throw new Error(
      'Firebase configuration is missing. Check your VITE_FIREBASE_* environment variables or firebase-applet-config.json.'
    );
  }

  void setPersistence(auth, browserLocalPersistence).catch(() => {});

  if (googleOAuthClientId && isFedCmAllowedInDocument()) {
    try {
      const promptRes = await promptGoogleOneTapCredential(googleOAuthClientId);
      if (promptRes.credential) {
        const user = await signInWithGoogleCredentialToken(promptRes.credential);
        return { user, cancelled: false };
      }
      if (promptRes.cancelled) {
        return { user: null, cancelled: true };
      }
    } catch (err) {
      const code = extractFirebaseAuthCode(err);
      if (code) {
        const wrapped = new Error(formatFirebaseAuthError(err)) as Error & { code?: string };
        wrapped.code = code;
        throw wrapped;
      }
    }
  }

  // Fallback to popup only when One Tap cannot display in this document (no signInWithRedirect anywhere)
  try {
    const cred = await signInWithPopup(auth, googleProvider);
    return { user: cred.user, cancelled: false };
  } catch (err) {
    const code = extractFirebaseAuthCode(err);
    if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') {
      return { user: null, cancelled: true };
    }
    const wrapped = new Error(formatFirebaseAuthError(err)) as Error & { code?: string };
    wrapped.code = code;
    throw wrapped;
  }
}

export async function signOutFirebase(): Promise<void> {
  disableGoogleAutoSelect();
  if (!auth) return;
  await signOut(auth);
}

export async function fetchUserProfileByUid(uid: string): Promise<UserProfile | null> {
  if (databaseBackend === 'rtdb') return rtdbService.fetchUserProfileByUidRtdb(uid);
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
  if (databaseBackend === 'rtdb') return rtdbService.ensureDefaultSystemSettingsIfAdminRtdb(isAdmin);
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
  if (databaseBackend === 'rtdb') return rtdbService.completeGoogleProfileOnboardingRtdb(input);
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
  const nowMs = Date.now();

  try {
    await runTransaction(db, async (tx) => {
      const userRef = doc(db!, 'users', uid);
      const phoneRef = doc(db!, 'phoneIndex', normalizedPhone);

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

      tx.set(doc(db!, 'lobbyPresence', uid), {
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
  if (databaseBackend === 'rtdb') return rtdbService.subscribeSystemSettingsRtdb(onUpdate);
  if (!db) return () => {};
  const path = 'systemSettings/club';
  return onSnapshot(
    doc(db, 'systemSettings', 'club'),
    (snap) => {
      if (!snap.exists()) return;
      const d = snap.data() as Record<string, unknown>;
      const parsedTiers = toSafeArray<unknown>(d.stakeTiers)
        .map(Number)
        .filter((n) => Number.isFinite(n) && n >= 10);
      onUpdate({
        config: {
          stakeTiers: parsedTiers.length > 0 ? parsedTiers : DEFAULT_SYSTEM_CONFIG.stakeTiers,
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
  if (databaseBackend === 'rtdb') return rtdbService.subscribeUserProfileRtdb(uid, onUpdate, onError);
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
  if (databaseBackend === 'rtdb') return rtdbService.subscribeUserDepositsRtdb(uid, onUpdate);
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
  if (databaseBackend === 'rtdb') return rtdbService.subscribeUserWithdrawalsRtdb(uid, onUpdate);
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
  if (databaseBackend === 'rtdb') return rtdbService.subscribeUserLedgerRtdb(uid, onUpdate);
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
  if (databaseBackend === 'rtdb') return rtdbService.subscribeLiveLobbyPresenceRtdb(onUpdate);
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
  if (databaseBackend === 'rtdb') return rtdbService.upsertLobbyPresenceByUidRtdb(uid, isOnline);
  if (!db || !uid) return;
  try {
    await runTransaction(db, async (tx) => {
      const userRef = doc(db!, 'users', uid);
      const presenceRef = doc(db!, 'lobbyPresence', uid);
      const [userSnap, presenceSnap] = await Promise.all([tx.get(userRef), tx.get(presenceRef)]);
      if (!userSnap.exists()) return;
      const u = userSnap.data() as Record<string, unknown>;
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

      tx.set(presenceRef, {
        userId: uid,
        displayName: String(u.displayName ?? 'Player'),
        handle: String(u.handle ?? '@player'),
        currentTier: Number(u.currentTier ?? 100),
        balanceETB: Number(u.balanceETB ?? 0),
        wins: Number(u.wins ?? 0),
        isOnline: nextOnline,
        isAdmin: docIsAdmin,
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

function buildLobbyPresenceUpdate(
  userData: Record<string, unknown>,
  overrides: {
    displayName?: string;
    handle?: string;
    currentTier?: number;
    balanceETB?: number;
    wins?: number;
    isOnline?: boolean;
    status?: 'active' | 'suspended';
    lastActiveAtMs?: number;
  } = {}
): Record<string, unknown> {
  return {
    displayName: overrides.displayName ?? String(userData.displayName ?? 'Player'),
    handle: overrides.handle ?? String(userData.handle ?? '@player'),
    currentTier: overrides.currentTier ?? Number(userData.currentTier ?? 100),
    balanceETB: overrides.balanceETB ?? Number(userData.balanceETB ?? 0),
    wins: overrides.wins ?? Number(userData.wins ?? 0),
    isAdmin: Boolean(userData.isAdmin),
    status: overrides.status ?? (userData.status === 'suspended' ? 'suspended' : 'active'),
    ...(overrides.isOnline !== undefined ? { isOnline: overrides.isOnline } : {}),
    lastActiveAtMs: overrides.lastActiveAtMs ?? Date.now(),
    updatedAt: serverTimestamp(),
  };
}

export async function updateUserProfileNameInFirestore(
  uid: string,
  cleanName: string
): Promise<void> {
  if (databaseBackend === 'rtdb') return rtdbService.updateUserProfileNameRtdb(uid, cleanName);
  if (!db) return;
  const path = `users/${uid}`;
  const handle = `@${cleanName.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 28) || 'player'}`;
  try {
    await runTransaction(db, async (tx) => {
      const userRef = doc(db!, 'users', uid);
      const presenceRef = doc(db!, 'lobbyPresence', uid);
      const [userSnap, presenceSnap] = await Promise.all([tx.get(userRef), tx.get(presenceRef)]);
      if (!userSnap.exists()) return;
      const u = userSnap.data() as Record<string, unknown>;

      tx.update(userRef, {
        displayName: cleanName,
        handle,
        updatedAt: serverTimestamp(),
      });

      if (presenceSnap.exists()) {
        tx.update(
          presenceRef,
          buildLobbyPresenceUpdate(u, {
            displayName: cleanName,
            handle,
          })
        );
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
  if (databaseBackend === 'rtdb') return rtdbService.updateUserPayoutSettingsRtdb(uid, payoutSettings);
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
  if (databaseBackend === 'rtdb') return rtdbService.updateUserTierRtdb(uid, currentTier);
  if (!db) return;
  const path = `users/${uid}`;
  try {
    await runTransaction(db, async (tx) => {
      const userRef = doc(db!, 'users', uid);
      const presenceRef = doc(db!, 'lobbyPresence', uid);
      const [userSnap, presenceSnap] = await Promise.all([tx.get(userRef), tx.get(presenceRef)]);
      if (!userSnap.exists()) return;
      const u = userSnap.data() as Record<string, unknown>;
      const docIsAdmin = Boolean(u.isAdmin);
      const effectiveAdmin =
        docIsAdmin ||
        isDesignatedAdminAccount({
          email: typeof u.email === 'string' ? u.email : undefined,
          phoneNumber: typeof u.phoneNumber === 'string' ? u.phoneNumber : undefined,
        });
      const userStatus = u.status === 'suspended' ? 'suspended' : 'active';

      tx.update(userRef, {
        currentTier,
        updatedAt: serverTimestamp(),
      });

      if (presenceSnap.exists()) {
        tx.update(
          presenceRef,
          buildLobbyPresenceUpdate(u, {
            currentTier,
            ...(!effectiveAdmin && userStatus === 'active' ? { isOnline: true } : {}),
          })
        );
      } else if (!effectiveAdmin && userStatus === 'active') {
        tx.set(presenceRef, {
          userId: uid,
          displayName: String(u.displayName ?? 'Player'),
          handle: String(u.handle ?? '@player'),
          currentTier,
          balanceETB: Number(u.balanceETB ?? 0),
          wins: Number(u.wins ?? 0),
          isOnline: true,
          isAdmin: false,
          status: userStatus,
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
  if (databaseBackend === 'rtdb') return rtdbService.checkTxReferenceDuplicateRtdb(rawCode);
  if (!db) return false;
  const code = normalizeTxCode(rawCode);
  const compact = compactTransactionRef(rawCode);
  if (!compact || compact.length < 5 || code === 'UNREADABLE') return false;
  try {
    const [compactSnap, normSnap] = await Promise.all([
      getDoc(doc(db, 'txCodes', compact)),
      code !== compact ? getDoc(doc(db, 'txCodes', code)) : Promise.resolve(null),
    ]);
    return compactSnap.exists() || Boolean(normSnap?.exists());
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
  if (databaseBackend === 'rtdb') return rtdbService.submitDepositRtdb(input);
  if (!db) {
    throw new Error('Firestore is not initialized.');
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
    await runTransaction(db, async (tx) => {
      const txCodeRef = doc(db!, 'txCodes', compactCode);
      const txCodeNormRef =
        normalizedCode !== compactCode ? doc(db!, 'txCodes', normalizedCode) : null;
      const [txCodeSnap, txCodeNormSnap] = await Promise.all([
        tx.get(txCodeRef),
        txCodeNormRef ? tx.get(txCodeNormRef) : Promise.resolve(null),
      ]);
      if (txCodeSnap.exists() || txCodeNormSnap?.exists()) {
        throw new Error('This CBE / Telebirr Transaction ID has already been used.');
      }

      const depRef = doc(db!, 'deposits', depId);
      const ledRef = doc(db!, 'ledger', ledId);

      tx.set(txCodeRef, {
        depositId: depId,
        userId: input.user.id,
        referenceId: compactCode,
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
  if (databaseBackend === 'rtdb') return rtdbService.createWithdrawalRtdb(input);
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
        tx.update(
          presenceRef,
          buildLobbyPresenceUpdate(userData, {
            balanceETB: nextBalanceETB,
            lastActiveAtMs: nowMs,
          })
        );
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
  if (databaseBackend === 'rtdb') {
    return rtdbService.reconcileExpiredWithdrawalsRtdb(userId, withdrawals);
  }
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
          tx.update(
            presenceRef,
            buildLobbyPresenceUpdate(userData, {
              balanceETB: nextBal,
            })
          );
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
  opponentName: string,
  matchId?: string
): Promise<void> {
  if (databaseBackend === 'rtdb') {
    return rtdbService.syncMatchStakeLockRtdb(uid, stakeETB, opponentName, matchId);
  }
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

      const nextBal = Math.round((curBal - stakeETB) * 100) / 100;
      if (matchId) {
        lockedMap[matchId] = { stakeETB, lockedAtMs: nowMs };
      }
      tx.update(userRef, {
        balanceETB: nextBal,
        lockedStakeETB: Math.round((curStake + stakeETB) * 100) / 100,
        ...(matchId ? { lockedMatchIds: lockedMap } : {}),
        updatedAt: serverTimestamp(),
      });

      if (presenceSnap.exists()) {
        tx.update(
          presenceRef,
          buildLobbyPresenceUpdate(d, {
            balanceETB: nextBal,
            lastActiveAtMs: nowMs,
          })
        );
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
  if (databaseBackend === 'rtdb') return rtdbService.syncMatchSettlementRtdb(input);
  if (!db) return;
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
    await runTransaction(db, async (tx) => {
      const userRef = doc(db!, 'users', input.uid);
      const settingsRef = doc(db!, 'systemSettings', 'club');
      const presenceRef = doc(db!, 'lobbyPresence', input.uid);
      const recentRef = doc(db!, 'recentMatches', rmId);
      const [userSnap, settingsSnap, presenceSnap, recentSnap] = await Promise.all([
        tx.get(userRef),
        tx.get(settingsRef),
        tx.get(presenceRef),
        tx.get(recentRef),
      ]);

      if (!userSnap.exists()) return;
      const d = userSnap.data() as Record<string, unknown>;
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
      if (!wasMatchLocked && curBal < input.stakeETB && input.won) return;

      let baseBal = curBal;
      let nextStake = curStake;
      if (wasMatchLocked) {
        nextStake = Math.max(0, Math.round((curStake - input.stakeETB) * 100) / 100);
      } else {
        const stakeToDeduct = Math.min(curBal, input.stakeETB);
        baseBal = Math.max(0, Math.round((curBal - stakeToDeduct) * 100) / 100);
      }

      const payoutAmount = input.won ? input.payoutETB : 0;
      const nextBal = input.won
        ? Math.round((baseBal + payoutAmount) * 100) / 100
        : baseBal;
      const nextWins = Number(d.wins ?? 0) + (input.won ? 1 : 0);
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
      const prunedSettledMap = Object.fromEntries(Object.entries(settledMap).slice(-60));

      tx.update(userRef, {
        balanceETB: nextBal,
        lockedStakeETB: nextStake,
        lockedMatchIds: lockedMap,
        settledMatchIds: prunedSettledMap,
        wins: nextWins,
        losses: nextLosses,
        matchesPlayed: nextPlayed,
        matchStats: computeMatchStats(nextPlayed, nextWins, nextLosses),
        matchHistory: nextHistory,
        updatedAt: serverTimestamp(),
      });

      if (presenceSnap.exists()) {
        tx.update(
          presenceRef,
          buildLobbyPresenceUpdate(d, {
            balanceETB: nextBal,
            wins: nextWins,
            lastActiveAtMs: nowMs,
          })
        );
      }

      if (input.won) {
        tx.set(doc(db!, 'ledger', ledId), {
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
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      }

      if (!recentSnap.exists()) {
        tx.set(recentRef, {
          id: rmId,
          playerCount,
          stakeETB: input.stakeETB,
          poolETB: resolvedPoolETB,
          commissionETB: input.commissionETB,
          winnerName: input.winnerName.slice(0, 60),
          winnerColor: input.winnerColor,
          endedAtMs: nowMs,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      }

      if (settingsSnap.exists() && input.won) {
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
  if (databaseBackend === 'rtdb') {
    return rtdbService.subscribeAdminDashboardCollectionsRtdb(callbacks);
  }
  if (!db) return () => {};

  const logNonFatalAdminErr = (path: string, err: unknown) => {
    console.warn(`Admin listener notice (${path}):`, err instanceof Error ? err.message : String(err));
  };

  const unsubs: Unsubscribe[] = [
    onSnapshot(
      collection(db, 'deposits'),
      (snap) => {
        const list = snap.docs
          .map((d) => mapDocToDeposit(d.id, d.data() as Record<string, unknown>))
          .sort((a, b) => b.createdAt - a.createdAt);
        callbacks.onDeposits(list);
      },
      (err) => logNonFatalAdminErr('deposits', err)
    ),
    onSnapshot(
      collection(db, 'withdrawals'),
      (snap) => {
        const list = snap.docs
          .map((d) => mapDocToWithdrawal(d.id, d.data() as Record<string, unknown>))
          .sort((a, b) => b.createdAt - a.createdAt);
        callbacks.onWithdrawals(list);
      },
      (err) => logNonFatalAdminErr('withdrawals', err)
    ),
    onSnapshot(
      collection(db, 'users'),
      (snap) => {
        const list = snap.docs.map((d) =>
          mapDocToUserProfile(d.id, d.data() as Record<string, unknown>)
        );
        callbacks.onUsers(list);
      },
      (err) => logNonFatalAdminErr('users', err)
    ),
    onSnapshot(
      query(collection(db, 'smsLogs'), orderBy('receivedAtMs', 'desc'), limit(50)),
      (snap) => {
        const list = snap.docs.map((d) =>
          mapDocToSmsLog(d.id, d.data() as Record<string, unknown>)
        );
        callbacks.onSmsLogs(list);
      },
      (err) => logNonFatalAdminErr('smsLogs', err)
    ),
    onSnapshot(
      query(collection(db, 'recentMatches'), orderBy('endedAtMs', 'desc'), limit(20)),
      (snap) => {
        const list = snap.docs.map((d) => {
          const data = d.data() as Record<string, unknown>;
          const wc = data.winnerColor;
          const winnerColor: PlayerSeatColor =
            wc === 'red' || wc === 'green' || wc === 'yellow' || wc === 'blue' ? wc : 'red';
          const pc = Number(data.playerCount);
          return {
            id: d.id,
            ...(pc === 2 || pc === 3 || pc === 4 ? { playerCount: pc as 2 | 3 | 4 } : {}),
            stakeETB: Number(data.stakeETB ?? 0),
            poolETB: Number(data.poolETB ?? 0),
            commissionETB: Number(data.commissionETB ?? 0),
            winnerName: String(data.winnerName ?? 'Winner'),
            winnerColor,
            endedAt: Number(data.endedAtMs ?? Date.now()),
          };
        });
        callbacks.onRecentMatches(list);
      },
      (err) => logNonFatalAdminErr('recentMatches', err)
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
  if (databaseBackend === 'rtdb') {
    return rtdbService.adminReviewDepositRtdb(depositId, action, note);
  }
  if (!db) throw new Error('Firestore is not initialized.');
  const nowMs = Date.now();
  const ledId = makeDocId('led');

  try {
    if (action === 'approve') {
      const targetSnap = await getDoc(doc(db, 'deposits', depositId));
      if (!targetSnap.exists()) {
        throw new Error('Deposit record not found.');
      }
      const targetData = targetSnap.data() as Record<string, unknown>;
      const targetCompact = compactTransactionRef(String(targetData.transactionCode ?? ''));
      if (targetCompact.length >= 4) {
        const allDepositsSnap = await getDocs(collection(db, 'deposits'));
        const duplicateVerified = allDepositsSnap.docs.some((d) => {
          const data = d.data() as Record<string, unknown>;
          return (
            d.id !== depositId &&
            data.status === 'Verified' &&
            compactTransactionRef(String(data.transactionCode ?? '')) === targetCompact
          );
        });
        if (duplicateVerified) {
          throw new Error('This CBE / Telebirr Transaction ID has already been used.');
        }
      }
    }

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
          tx.update(
            presenceRef,
            buildLobbyPresenceUpdate(uData, {
              balanceETB: nextBal,
              lastActiveAtMs: nowMs,
            })
          );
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
  if (databaseBackend === 'rtdb') {
    return rtdbService.adminReviewWithdrawalRtdb(withdrawalId, action, note);
  }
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
            tx.update(
              presenceRef,
              buildLobbyPresenceUpdate(uData, {
                balanceETB: nextBal,
                lastActiveAtMs: nowMs,
              })
            );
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
  if (databaseBackend === 'rtdb') return rtdbService.adminUpdateSystemConfigRtdb(updates);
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
  if (databaseBackend === 'rtdb') return rtdbService.adminUpdateUserRtdb(userId, payload);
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
        tx.update(
          presenceRef,
          buildLobbyPresenceUpdate(d, {
            ...(typeof presenceUpdates.balanceETB === 'number'
              ? { balanceETB: presenceUpdates.balanceETB }
              : {}),
            ...(presenceUpdates.status === 'active' || presenceUpdates.status === 'suspended'
              ? { status: presenceUpdates.status }
              : {}),
            ...(typeof presenceUpdates.isOnline === 'boolean'
              ? { isOnline: presenceUpdates.isOnline }
              : {}),
            lastActiveAtMs: nowMs,
          })
        );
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
}): Promise<{
  smsLog: SmsLogRecord;
  matchedDepositId: string | null;
  duplicate?: boolean;
  mismatchReason?: string;
}> {
  if (databaseBackend === 'rtdb') return rtdbService.ingestAndMatchSmsLogRtdb(input);
  if (!db) throw new Error('Firestore is not initialized.');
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
      getDocs(collection(db, 'smsLogs')),
      getDocs(collection(db, 'deposits')),
    ]);

    const alreadyMatchedSms = allSmsSnap.docs.find((d) => {
      const data = d.data() as Record<string, unknown>;
      return (
        Boolean(data.matched) &&
        compactTransactionRef(String(data.referenceId ?? '')) === compactRef
      );
    });
    const alreadyVerifiedDep = allDepositsSnap.docs.find((d) => {
      const data = d.data() as Record<string, unknown>;
      return (
        data.status === 'Verified' &&
        compactTransactionRef(String(data.transactionCode ?? '')) === compactRef
      );
    });

    if (alreadyMatchedSms || alreadyVerifiedDep) {
      const existingDepId =
        alreadyVerifiedDep?.id ??
        (typeof alreadyMatchedSms?.data()?.matchedDepositId === 'string'
          ? (alreadyMatchedSms.data().matchedDepositId as string)
          : null);
      return {
        smsLog: {
          id: alreadyMatchedSms?.id ?? smsId,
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

    const smsRef = doc(db, 'smsLogs', smsId);
    const existingSms = await getDoc(smsRef);
    if (!existingSms.exists()) {
      await setDoc(smsRef, {
        id: smsId,
        channel: parsed.channel.slice(0, 40),
        referenceId: normRef.slice(0, 64),
        amount: parsed.amount,
        rawText: parsed.rawText.slice(0, 1000),
        matched: false,
        matchedDepositId: null,
        receivedAtMs,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }

    let matchedDepositId: string | null = null;
    let mismatchReason: string | undefined;

    const pendingDoc = allDepositsSnap.docs.find((d) => {
      const data = d.data() as Record<string, unknown>;
      return (
        data.status === 'Pending Review' &&
        compactTransactionRef(String(data.transactionCode ?? '')) === compactRef
      );
    });

    if (pendingDoc) {
      const depData = pendingDoc.data() as Record<string, unknown>;
      const check = verifyDepositMatch({
        smsChannel: parsed.channel,
        smsRef: normRef,
        smsAmount: parsed.amount,
        smsRawText: parsed.rawText,
        deposit: {
          status: String(depData.status ?? ''),
          transactionCode: String(depData.transactionCode ?? ''),
          requestedAmountETB: Number(depData.requestedAmountETB ?? 0),
          paymentMethod: String(depData.paymentMethod ?? ''),
        },
      });

      if (check.ok) {
        await adminReviewDepositInFirestore(
          pendingDoc.id,
          'approve',
          `Auto-approved via ${parsed.channel} SMS (${normRef})`
        );
        matchedDepositId = pendingDoc.id;
        await updateDoc(smsRef, {
          matched: true,
          matchedDepositId,
          updatedAt: serverTimestamp(),
        });
      } else {
        mismatchReason = check.message ?? 'SMS mismatch';
        await adminReviewDepositInFirestore(pendingDoc.id, 'reject', mismatchReason);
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
    if (isFirestorePermissionOrTransportError(err)) {
      handleFirestoreError(err, OperationType.WRITE, `smsLogs/${smsId}`);
    }
    throw err;
  }
}

export async function reconcilePendingDepositWithSmsInFirestore(
  deposit: DepositRecord,
  smsLogs: SmsLogRecord[]
): Promise<{ matched: boolean; smsId?: string; mismatchReason?: string }> {
  if (deposit.status !== 'Pending Review') return { matched: false };
  const compactRef = compactTransactionRef(deposit.transactionCode);
  if (!compactRef || compactRef.length < 4) return { matched: false };

  let firstMismatchReason: string | undefined;
  for (const sms of smsLogs) {
    if (sms.matched) continue;
    const check = verifyDepositMatch({
      smsChannel: sms.channel,
      smsRef: sms.referenceId,
      smsAmount: sms.amount,
      smsRawText: sms.rawText,
      deposit,
    });
    if (!check.ok) {
      if (check.reason === 'amount_mismatch' || check.reason === 'channel_mismatch') {
        firstMismatchReason = check.message;
      }
      continue;
    }

    const res = await ingestAndMatchSmsLogInFirestore({
      id: sms.id,
      channel: sms.channel,
      referenceId: sms.referenceId,
      amount: sms.amount,
      rawText: sms.rawText,
      receivedAt: sms.receivedAt,
    });
    if (res.matchedDepositId === deposit.id) {
      return { matched: true, smsId: sms.id };
    }
  }

  return { matched: false, mismatchReason: firstMismatchReason };
}

export async function reconcilePendingDepositInBackend(deposit: DepositRecord): Promise<{
  matched: boolean;
  rejected?: boolean;
  duplicate?: boolean;
  mismatchReason?: string;
}> {
  if (databaseBackend === 'rtdb') {
    return rtdbService.reconcilePendingDepositRtdb(deposit);
  }
  return { matched: false };
}

export async function rejectUnmatchedDepositInBackend(
  deposit: DepositRecord,
  reason?: string
): Promise<{ rejected: boolean; reason: string }> {
  if (databaseBackend === 'rtdb') {
    return rtdbService.rejectUnmatchedDepositRtdb(deposit, reason);
  }
  return {
    rejected: false,
    reason: reason ?? 'Transaction ID not found in received bank SMS records.',
  };
}

// --- Serverless Realtime Match & Challenge Fallback Helpers (for RTDB deployments without WS server) ---

export async function sendChallengeRealtime(invite: ChallengeInvite): Promise<void> {
  if (databaseBackend === 'rtdb') {
    await rtdbService.sendChallengeRtdb(invite);
  }
}

export function subscribeIncomingChallengesRealtime(
  userId: string,
  onUpdate: (invites: ChallengeInvite[]) => void
): Unsubscribe {
  if (databaseBackend === 'rtdb') {
    return rtdbService.subscribeIncomingChallengesRtdb(userId, onUpdate);
  }
  return () => {};
}

export async function updateChallengeStatusRealtime(
  toUserId: string,
  challengeId: string,
  status: 'accepted' | 'declined',
  matchId?: string
): Promise<void> {
  if (databaseBackend === 'rtdb') {
    await rtdbService.updateChallengeStatusRtdb(toUserId, challengeId, status, matchId);
  }
}

export function subscribeSentChallengeRealtime(
  toUserId: string,
  challengeId: string,
  onUpdate: (data: { status?: string; matchId?: string } | null) => void
): Unsubscribe {
  if (databaseBackend === 'rtdb') {
    return rtdbService.subscribeSentChallengeRtdb(toUserId, challengeId, onUpdate);
  }
  return () => {};
}

export async function saveRealtimeMatchState(match: MatchState): Promise<void> {
  if (databaseBackend === 'rtdb') {
    await rtdbService.saveRealtimeMatchStateRtdb(match);
  }
}

export async function fetchRealtimeMatchState(matchId: string): Promise<MatchState | null> {
  if (databaseBackend === 'rtdb') {
    return rtdbService.fetchRealtimeMatchStateRtdb(matchId);
  }
  return null;
}

export async function performRealtimeMatchRoll(
  matchId: string,
  actorColor: PlayerSeatColor
): Promise<MatchState | null> {
  if (databaseBackend === 'rtdb') {
    return rtdbService.performRealtimeMatchRollRtdb(matchId, actorColor);
  }
  return null;
}

export async function performRealtimeMatchMove(
  matchId: string,
  actorColor: PlayerSeatColor,
  tokenIndex: number
): Promise<MatchState | null> {
  if (databaseBackend === 'rtdb') {
    return rtdbService.performRealtimeMatchMoveRtdb(matchId, actorColor, tokenIndex);
  }
  return null;
}

export async function passRealtimeMatchTurn(
  matchId: string,
  expectedUpdatedAt?: number
): Promise<MatchState | null> {
  if (databaseBackend === 'rtdb') {
    return rtdbService.passRealtimeMatchTurnRtdb(matchId, expectedUpdatedAt);
  }
  return null;
}

export async function forfeitRealtimeMatch(
  matchId: string,
  forfeitingColor: PlayerSeatColor
): Promise<MatchState | null> {
  if (databaseBackend === 'rtdb') {
    return rtdbService.forfeitRealtimeMatchRtdb(matchId, forfeitingColor);
  }
  return null;
}

export async function advanceExpiredRealtimeMatchTurn(
  matchId: string
): Promise<MatchState | null> {
  if (databaseBackend === 'rtdb') {
    return rtdbService.advanceExpiredRealtimeMatchTurnRtdb(matchId);
  }
  return null;
}

export function subscribeRealtimeMatchState(
  matchId: string,
  onUpdate: (match: MatchState) => void
): Unsubscribe {
  if (databaseBackend === 'rtdb') {
    return rtdbService.subscribeRealtimeMatchRtdb(matchId, onUpdate);
  }
  return () => {};
}

export function subscribeUserActiveMatchId(
  userId: string,
  onUpdate: (matchId: string | null) => void
): Unsubscribe {
  if (databaseBackend === 'rtdb') {
    return rtdbService.subscribeUserActiveMatchIdRtdb(userId, onUpdate);
  }
  return () => {};
}

export async function clearUserActiveMatch(userId: string): Promise<void> {
  if (databaseBackend === 'rtdb') {
    await rtdbService.clearUserActiveMatchRtdb(userId);
  }
}

export function getRealtimeServerNow(): number {
  if (databaseBackend === 'rtdb') {
    return rtdbService.getRtdbServerNow();
  }
  return Date.now();
}

export function bindRealtimeMatchSeatPresence(
  matchId: string,
  myColor: PlayerSeatColor
): () => void {
  if (databaseBackend === 'rtdb') {
    return rtdbService.bindRtdbMatchSeatPresenceRtdb(matchId, myColor);
  }
  return () => {};
}

export async function markRealtimeMatchSeatOffline(
  matchId: string,
  myColor: PlayerSeatColor
): Promise<void> {
  if (databaseBackend === 'rtdb') {
    await rtdbService.markRtdbMatchSeatOfflineRtdb(matchId, myColor);
  }
}

export async function claimRealtimeDisconnectTimeoutWin(
  matchId: string,
  winnerColor: PlayerSeatColor
): Promise<MatchState | null> {
  if (databaseBackend === 'rtdb') {
    return rtdbService.claimDisconnectTimeoutWinRtdb(matchId, winnerColor);
  }
  return null;
}

export async function validateChallengeParticipantRealtime(
  uid: string,
  stakeETB: number
): Promise<{ ok: boolean; reason?: string; profile?: UserProfile }> {
  if (databaseBackend === 'rtdb') {
    return rtdbService.validateChallengeParticipantRtdb(uid, stakeETB);
  }
  return { ok: true };
}

export async function toggleFavoritePlayerRealtime(
  uid: string,
  target: FavoritePlayerEntry
): Promise<FavoritePlayerEntry[] | null> {
  if (databaseBackend === 'rtdb') {
    return rtdbService.toggleFavoritePlayerRtdb(uid, target);
  }
  if (!db || !uid || !target.userId || uid === target.userId) return null;
  try {
    let nextFavorites: FavoritePlayerEntry[] | null = null;
    await runTransaction(db, async (tx) => {
      const userRef = doc(db!, 'users', uid);
      const snap = await tx.get(userRef);
      if (!snap.exists()) return;
      const d = snap.data() as Record<string, unknown>;
      const existing = normalizeFavoriteEntries(d.favorites);
      const exists = existing.some((f) => f.userId === target.userId);
      nextFavorites = exists
        ? existing.filter((f) => f.userId !== target.userId)
        : normalizeFavoriteEntries([{ ...target, addedAt: Date.now() }, ...existing]);
      tx.update(userRef, {
        favorites: nextFavorites,
        updatedAt: serverTimestamp(),
      });
    });
    return nextFavorites;
  } catch {
    return null;
  }
}

export async function searchRegisteredPlayersRealtime(
  queryText: string,
  excludeUserId?: string
): Promise<UserProfile[]> {
  if (databaseBackend === 'rtdb') {
    return rtdbService.searchRegisteredPlayersRtdb(queryText, excludeUserId);
  }
  return [];
}
