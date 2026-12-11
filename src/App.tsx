import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { onAuthStateChanged, type User as FirebaseUser } from 'firebase/auth';
import { Check, Swords, Users, X } from 'lucide-react';
import { Header, type AppView } from './components/Header';
import { LobbyView, type FavoritePlayerTarget } from './components/LobbyView';
import { MatchArena } from './components/MatchArena';
import { WalletView } from './components/WalletView';
import { RulesView } from './components/RulesView';
import { ProfileView } from './components/ProfileView';
import { AdminView, type AdminLoginPayload } from './components/AdminView';
import { AuthModal, type AuthModalMode } from './components/AuthModal';
import { auth, databaseBackend, isFirebaseConfigured } from './firebase';
import { useI18n } from './i18n/LanguageContext';
import { calculateMatchEconomics } from './shared/feeCalculator';
import {
  advanceExpiredRealtimeMatchTurn,
  bindRealtimeMatchSeatPresence,
  claimRealtimeDisconnectTimeoutWin,
  clearUserActiveMatch,
  ensureDefaultSystemSettingsIfAdmin,
  fetchRealtimeMatchState,
  forfeitRealtimeMatch,
  formatFirestoreUserError,
  getRealtimeServerNow,
  ingestAndMatchSmsLogInFirestore,
  isBootstrapAdminEmail,
  isDesignatedAdminAccount,
  LOBBY_PRESENCE_TTL_MS,
  markLobbyPresenceOffline,
  markRealtimeMatchSeatOffline,
  normalizeMatchState,
  passRealtimeMatchTurn,
  performRealtimeMatchMove,
  performRealtimeMatchRoll,
  reconcileExpiredWithdrawalsInFirestore,
  reconcilePendingDepositInBackend,
  reconcilePendingDepositWithSmsInFirestore,
  saveRealtimeMatchState,
  searchRegisteredPlayersRealtime,
  sendChallengeRealtime,
  signOutFirebase,
  subscribeAdminDashboardCollections,
  subscribeIncomingChallengesRealtime,
  subscribeLiveLobbyPresence,
  subscribeRealtimeMatchState,
  subscribeSentChallengeRealtime,
  subscribeSystemSettings,
  subscribeUserActiveMatchId,
  subscribeUserDeposits,
  subscribeUserLedger,
  subscribeUserProfile,
  subscribeUserWithdrawals,
  syncMatchSettlementInFirestore,
  syncMatchStakeLockInFirestore,
  toSafeArray,
  toggleFavoritePlayerRealtime,
  updateChallengeStatusRealtime,
  updateUserProfileNameInFirestore,
  updateUserTierInFirestore,
  upsertLobbyPresenceByUid,
  validateChallengeParticipantRealtime,
  type LiveLobbyPlayer,
} from './services/firestoreService';
import {
  applyClientForfeit,
  applyClientMove,
  applyClientPassTurn,
  applyClientRoll,
  createClientBotMatch,
  createClientMatchState,
  pickClientBotToken,
} from './services/localMatchEngine';
import {
  getTelegramLaunchContext,
  initTelegramWebAppSdk,
  isTelegramMiniApp,
  isTelegramWebView,
} from './services/telegramWebApp';
import {
  normalizeFavoriteEntries,
  reconcileUserProfileProgress,
} from './shared/matchHistory';
import { getClubAuthHeaders, safeJson, setClubWalletCheckpoint } from './utils/safeFetch';
import {
  ALL_SEAT_COLORS,
  getActiveSeatOrder,
} from './shared/ludoEngine';
import type {
  AdminDashboardPayload,
  AuthResponse,
  ChallengeInvite,
  DepositRecord,
  LedgerEntry,
  LudoTableRoom,
  MatchState,
  PlayerCountOption,
  PlayerSeatColor,
  SmsLogRecord,
  SystemConfig,
  TableInvite,
  UserProfile,
  WithdrawalRequest,
} from './shared/types';
import { compactTransactionRef } from './shared/smsParser';

function findMySeatColor(
  match: MatchState | null | undefined,
  userId?: string | null
): PlayerSeatColor | null {
  if (!match || !userId) return null;
  for (const color of ALL_SEAT_COLORS) {
    if (match.players[color]?.userId === userId) {
      return color;
    }
  }
  return null;
}

function isMatchFreeOrBot(match: MatchState | null | undefined): boolean {
  if (!match) return false;
  if (match.stakeETB <= 0) return true;
  return getActiveSeatOrder(match).some((c) => Boolean(match.players[c]?.isBot));
}

function getOpponentSummary(
  match: MatchState,
  myColor: PlayerSeatColor
): { opponentName: string; opponentUserId?: string } {
  const otherSeats = getActiveSeatOrder(match)
    .filter((c) => c !== myColor)
    .map((c) => match.players[c])
    .filter((s): s is NonNullable<typeof s> => Boolean(s));
  const firstOpp = otherSeats[0];
  const opponentName =
    otherSeats.map((s) => s.displayName).filter(Boolean).join(', ') || 'Opponent';
  const opponentUserId =
    otherSeats.length === 1 &&
    firstOpp?.userId &&
    !firstOpp.isBot &&
    firstOpp.userId !== 'bot_club' &&
    firstOpp.userId !== 'addis_club_bot'
      ? firstOpp.userId
      : undefined;
  return { opponentName, opponentUserId };
}

function safePushPath(targetPath: string): void {
  try {
    if (window.location.pathname !== targetPath) {
      window.history.pushState({}, '', targetPath);
    }
  } catch {
    // Ignore history restrictions in embedded WebViews
  }
}

function hasSessionMatchFlag(prefix: string, matchId: string): boolean {
  try {
    return window.sessionStorage.getItem(`${prefix}:${matchId}`) === '1';
  } catch {
    return false;
  }
}

function markSessionMatchFlag(prefix: string, matchId: string): void {
  try {
    window.sessionStorage.setItem(`${prefix}:${matchId}`, '1');
  } catch {
    // Ignore storage failures
  }
}

export default function App() {
  const { copy, tDynamic } = useI18n();
  const copyRef = useRef(copy);
  copyRef.current = copy;
  const tDynamicRef = useRef(tDynamic);
  tDynamicRef.current = tDynamic;

  const [activeView, setActiveView] = useState<AppView>(() =>
    window.location.pathname.startsWith('/admin') ? 'admin' : 'lobby'
  );

  // Tokens held strictly in React JS memory (never localStorage or sessionStorage)
  const [authToken, setAuthToken] = useState<string | null>(null);
  const [adminToken, setAdminToken] = useState<string | null>(null);
  const [adminDashboard, setAdminDashboard] = useState<AdminDashboardPayload | null>(null);

  const [user, setUser] = useState<UserProfile | null>(null);
  const [publicTier, setPublicTier] = useState<number>(100);
  const [bootstrapReady, setBootstrapReady] = useState(false);

  const [firebaseUser, setFirebaseUser] = useState<FirebaseUser | null>(null);
  const [pendingGoogleUser, setPendingGoogleUser] = useState<FirebaseUser | null>(null);
  const [isFirebaseAdmin, setIsFirebaseAdmin] = useState(false);

  const [adminDeposits, setAdminDeposits] = useState<DepositRecord[]>([]);
  const [adminWithdrawals, setAdminWithdrawals] = useState<WithdrawalRequest[]>([]);
  const [adminAllUsers, setAdminAllUsers] = useState<UserProfile[]>([]);
  const [adminSmsLogs, setAdminSmsLogs] = useState<SmsLogRecord[]>([]);
  const [adminRecentMatches, setAdminRecentMatches] = useState<
    AdminDashboardPayload['recentMatches']
  >([]);
  const [systemCommissionTotal, setSystemCommissionTotal] = useState(0);
  const [systemMatchesCount, setSystemMatchesCount] = useState(0);
  const [liveActiveMatchesCount, setLiveActiveMatchesCount] = useState(0);

  const [authModalOpen, setAuthModalOpen] = useState(false);
  const [authModalMode, setAuthModalMode] = useState<AuthModalMode>('login');
  const [authFlowError, setAuthFlowError] = useState<string | null>(null);

  const [config, setConfig] = useState<SystemConfig>({
    stakeTiers: [100, 200, 500, 1000],
    minDepositETB: 100,
    maxDepositETB: 50000,
    commissionRate: 0.05,
    withdrawalCooldownMs: 7_200_000,
    withdrawalRefundWindowMs: 86_400_000,
  });
  const [onlineInTier, setOnlineInTier] = useState<UserProfile[]>([]);
  const [tierCounts, setTierCounts] = useState<Record<number, number>>({});
  const [livePresencePlayers, setLivePresencePlayers] = useState<LiveLobbyPlayer[]>([]);
  const [presenceNowMs, setPresenceNowMs] = useState(() => Date.now());
  const [deposits, setDeposits] = useState<DepositRecord[]>([]);
  const [withdrawals, setWithdrawals] = useState<WithdrawalRequest[]>([]);
  const [ledger, setLedger] = useState<LedgerEntry[]>([]);

  const [activeMatch, setActiveMatch] = useState<MatchState | null>(null);
  const [rtdbActiveMatchId, setRtdbActiveMatchId] = useState<string | null>(null);
  const [selectedPlayerCount, setSelectedPlayerCount] = useState<PlayerCountOption>(2);
  const [activeTable, setActiveTable] = useState<LudoTableRoom | null>(null);
  const [publicTables, setPublicTables] = useState<LudoTableRoom[]>([]);
  const [tableInvites, setTableInvites] = useState<TableInvite[]>([]);
  const [incomingChallenges, setIncomingChallenges] = useState<ChallengeInvite[]>([]);
  const [sentChallengeIds, setSentChallengeIds] = useState<Set<string>>(() => new Set());
  const [toast, setToast] = useState<{ text: string; tone: 'info' | 'error' } | null>(null);

  const wsRef = useRef<WebSocket | null>(null);
  const authTokenRef = useRef<string | null>(null);
  authTokenRef.current = authToken;
  const adminTokenRef = useRef<string | null>(null);
  adminTokenRef.current = adminToken;
  const userRef = useRef<UserProfile | null>(null);
  userRef.current = user;
  const depositsRef = useRef<DepositRecord[]>(deposits);
  depositsRef.current = deposits;
  const activeViewRef = useRef<AppView>(activeView);
  activeViewRef.current = activeView;
  const authModalOpenRef = useRef(authModalOpen);
  authModalOpenRef.current = authModalOpen;
  const authModalModeRef = useRef(authModalMode);
  authModalModeRef.current = authModalMode;
  const isFirebaseAdminRef = useRef(isFirebaseAdmin);
  isFirebaseAdminRef.current = isFirebaseAdmin;
  const hasFirestoreConfigRef = useRef(false);
  const lastSyncedFirebaseKeyRef = useRef<string | null>(null);
  const lastServerResyncAtRef = useRef<number>(0);
  const telegramSignInInFlightRef = useRef<Promise<boolean> | null>(null);
  const telegramWelcomeShownRef = useRef(false);
  const adminAutoRedirectedUidRef = useRef<string | null>(null);
  const lockPromisesRef = useRef<Map<string, Promise<void>>>(new Map());
  const lockedMatchIdsRef = useRef<Set<string>>(new Set());
  const settledMatchIdsRef = useRef<Set<string>>(new Set());
  const settleRetryTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const autoOpenedMatchIdRef = useRef<string | null>(null);
  const sentChallengeUnsubsRef = useRef<Map<string, () => void>>(new Map());
  const globalSeenDepositsRef = useRef<Map<string, DepositRecord['status']>>(new Map());
  const globalSeenDepsInitUserRef = useRef<string | null>(null);
  const reconciledPairsAttemptedRef = useRef<Set<string>>(new Set());
  const explicitGoogleFlowRef = useRef(false);
  const rtdbMatchIdsRef = useRef<Set<string>>(new Set());
  const rtdbActiveMatchIdRef = useRef<string | null>(null);
  rtdbActiveMatchIdRef.current = rtdbActiveMatchId;
  const seenRtdbChallengeIdsRef = useRef<Set<string>>(new Set());

  const commitServerUserProfile = useCallback((incoming: UserProfile | null) => {
    if (!incoming) {
      userRef.current = null;
      setUser(null);
      return;
    }
    const next = reconcileUserProfileProgress(userRef.current, incoming);
    userRef.current = next;
    setUser(next);
  }, []);

  const isRtdbMatchId = useCallback((matchId?: string | null) => {
    if (!matchId || databaseBackend !== 'rtdb') return false;
    return rtdbMatchIdsRef.current.has(matchId) || rtdbActiveMatchIdRef.current === matchId;
  }, []);

  const clearAllSentChallengeWatchers = useCallback(() => {
    for (const unsub of sentChallengeUnsubsRef.current.values()) {
      try {
        unsub();
      } catch {
        // Ignore cleanup errors
      }
    }
    sentChallengeUnsubsRef.current.clear();
  }, []);

  useEffect(() => clearAllSentChallengeWatchers, [clearAllSentChallengeWatchers]);

  const isAdminSession = Boolean((user?.isAdmin && adminToken) || isFirebaseAdmin);

  const showToast = useCallback((text: string, tone: 'info' | 'error' = 'info') => {
    setToast({ text: tDynamicRef.current(text), tone });
  }, []);

  const applyIncomingMatchState = useCallback((incoming: MatchState) => {
    const normalized = normalizeMatchState(incoming);
    if (!normalized) return;
    if (normalized.tableId) {
      setActiveTable((prev) => (prev && prev.id === normalized.tableId ? null : prev));
      setTableInvites((prev) =>
        toSafeArray<TableInvite>(prev).filter((inv) => inv.tableId !== normalized.tableId)
      );
    }
    setActiveMatch((prev) => {
      if (!prev || prev.id !== normalized.id) {
        return normalized;
      }
      if (prev.phase === 'FINISHED' && normalized.phase !== 'FINISHED') {
        return prev;
      }
      if (normalized.updatedAt < prev.updatedAt) {
        return prev;
      }
      return normalized;
    });
  }, []);

  const performTelegramSignIn = useCallback(
    async (showFeedbackOnError = false): Promise<boolean> => {
      const tgCtx = getTelegramLaunchContext();
      if (!tgCtx) return false;

      if (telegramSignInInFlightRef.current) {
        return telegramSignInInFlightRef.current;
      }

      let task: Promise<boolean> | null = null;
      task = (async () => {
        for (let attempt = 0; attempt < 3; attempt++) {
          if (!mountedRef.current) return false;
          const controller = new AbortController();
          const timeoutId = setTimeout(() => controller.abort(), 7000);
          try {
            const res = await fetch('/api/auth/telegram', {
              method: 'POST',
              headers: getClubAuthHeaders(
                null,
                { 'Content-Type': 'application/json' },
                tgCtx.user?.id ? String(tgCtx.user.id) : null
              ),
              body: JSON.stringify({
                initData: tgCtx.initData,
                user: tgCtx.user,
              }),
              signal: controller.signal,
            });
            clearTimeout(timeoutId);
            if (!res.ok) {
              const errData = await safeJson<{ error?: string }>(res);
              if (res.status === 403) {
                if (showFeedbackOnError && mountedRef.current && errData?.error) {
                  showToast(errData.error, 'error');
                }
                return false;
              }
              if ((res.status >= 500 || res.status === 408 || res.status === 429) && attempt < 2) {
                await new Promise((r) => setTimeout(r, 700 * (attempt + 1)));
                continue;
              }
              return false;
            }

            const data = await safeJson<AuthResponse>(res);
            if (!mountedRef.current || !data?.authToken || !data?.user) {
              return false;
            }

            const isTelegramAdmin = Boolean(
              data.isAdmin && data.adminToken && data.user.isAdmin
            );
            if (data.walletCheckpoint) {
              setClubWalletCheckpoint(data.walletCheckpoint, data.user.id);
            }
            setAuthToken(data.authToken);
            authTokenRef.current = data.authToken;
            setAdminToken(isTelegramAdmin ? data.adminToken! : null);
            adminTokenRef.current = isTelegramAdmin ? data.adminToken! : null;
            setAdminDashboard(isTelegramAdmin ? (data.adminDashboard ?? null) : null);
            setIsFirebaseAdmin(false);
            setPendingGoogleUser(null);
            setAuthFlowError(null);
            setAuthModalOpen(false);
            commitServerUserProfile(data.user);
            setPublicTier(data.user.currentTier);
            const isIncomingStaleForSameUser = Boolean(
              userRef.current &&
                userRef.current.id === data.user.id &&
                ((data.user.matchesPlayed ?? 0) < (userRef.current.matchesPlayed ?? 0) ||
                  ((userRef.current.rev ?? 0) > 0 &&
                    (data.user.rev ?? 0) > 0 &&
                    (data.user.rev ?? 0) < (userRef.current.rev ?? 0)))
            );
            if (!isIncomingStaleForSameUser) {
              setLedger(toSafeArray<LedgerEntry>(data.ledger));
              setDeposits(toSafeArray<DepositRecord>(data.deposits));
              setWithdrawals(toSafeArray<WithdrawalRequest>(data.withdrawals));
            }
            if (data.activeMatch) {
              applyIncomingMatchState(data.activeMatch);
            }

            if (wsRef.current?.readyState === WebSocket.OPEN) {
              wsRef.current.send(
                JSON.stringify({
                  type: 'session:hello',
                  payload: { token: data.authToken },
                })
              );
              if (isTelegramAdmin && data.adminToken) {
                wsRef.current.send(
                  JSON.stringify({
                    type: 'admin:subscribe',
                    payload: { token: data.adminToken },
                  })
                );
              }
            }

            const hasLiveUnfinishedMatch = Boolean(
              data.activeMatch && data.activeMatch.phase !== 'FINISHED'
            );
            if (isTelegramAdmin && adminAutoRedirectedUidRef.current !== data.user.id) {
              adminAutoRedirectedUidRef.current = data.user.id;
              if (!hasLiveUnfinishedMatch) {
                setActiveView('admin');
                safePushPath('/admin');
              }
            }

            const safeNotices = toSafeArray<string>(data.notifications);
            if (safeNotices.length > 0) {
              showToast(safeNotices[safeNotices.length - 1]);
            } else if (!telegramWelcomeShownRef.current) {
              telegramWelcomeShownRef.current = true;
              showToast(
                isTelegramAdmin
                  ? copyRef.current.app.signedInAdmin
                  : `${copyRef.current.app.welcomePrefix} ${data.user.displayName}!`
              );
            }

            return true;
          } catch {
            clearTimeout(timeoutId);
            if (attempt < 2) {
              await new Promise((r) => setTimeout(r, 700 * (attempt + 1)));
              continue;
            }
            return false;
          } finally {
            clearTimeout(timeoutId);
          }
        }
        return false;
      })().finally(() => {
        if (telegramSignInInFlightRef.current === task) {
          telegramSignInInFlightRef.current = null;
        }
      });

      telegramSignInInFlightRef.current = task;
      return task;
    },
    [applyIncomingMatchState, commitServerUserProfile, showToast]
  );
  const performTelegramSignInRef = useRef(performTelegramSignIn);
  performTelegramSignInRef.current = performTelegramSignIn;

  const openAuthModal = useCallback(
    (mode: AuthModalMode = 'login') => {
      const tgCtx = getTelegramLaunchContext();
      if (tgCtx || isTelegramWebView()) {
        if (userRef.current?.authProvider !== 'telegram') {
          void performTelegramSignIn(true);
        }
        return;
      }
      explicitGoogleFlowRef.current = true;
      setAuthFlowError(null);
      setAuthModalMode(mode);
      setAuthModalOpen(true);
    },
    [performTelegramSignIn]
  );

  useEffect(() => {
    if (!toast) return;
    const id = setTimeout(() => setToast(null), 4500);
    return () => clearTimeout(id);
  }, [toast]);

  const navigate = useCallback(
    (view: AppView) => {
      if (view === 'admin' && !isAdminSession && user) {
        setActiveView('lobby');
        safePushPath('/');
        return;
      }
      setActiveView(view);
      safePushPath(view === 'admin' ? '/admin' : '/');
    },
    [isAdminSession, user]
  );

  useEffect(() => {
    if (activeView === 'admin' && user && !isAdminSession) {
      setActiveView('lobby');
      safePushPath('/');
      return;
    }
    if (activeView === 'admin' && adminToken && !isFirebaseAdmin) {
      void fetch('/api/admin/dashboard', {
        headers: { Authorization: `Bearer ${adminToken}` },
      })
        .then((r) => (r.ok ? safeJson<AdminDashboardPayload>(r) : null))
        .then((dash: AdminDashboardPayload | null) => {
          if (dash) setAdminDashboard(dash);
        })
        .catch(() => {});
    }
  }, [activeView, user, isAdminSession, adminToken, isFirebaseAdmin]);

  const syncInFlightRef = useRef<Set<string>>(new Set());
  const lastSyncAtRef = useRef<Map<string, number>>(new Map());
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    const retryTimers = settleRetryTimersRef.current;
    return () => {
      mountedRef.current = false;
      for (const timer of retryTimers.values()) {
        clearTimeout(timer);
      }
      retryTimers.clear();
    };
  }, []);

  const fetchBootstrap = useCallback(
    async (tokenOverride?: string | null, tierOverride?: number) => {
      const token = tokenOverride !== undefined ? tokenOverride : authTokenRef.current;
      const params = new URLSearchParams();
      if (tierOverride) params.set('tier', String(tierOverride));
      const qs = params.toString();
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 7000);
      try {
        const expectedUid =
          userRef.current?.id ??
          (getTelegramLaunchContext()?.user?.id ? String(getTelegramLaunchContext()!.user.id) : null);
        const res = await fetch(`/api/bootstrap${qs ? `?${qs}` : ''}`, {
          headers: token ? getClubAuthHeaders(token, undefined, expectedUid) : undefined,
          signal: controller.signal,
        });
        clearTimeout(timeoutId);
        if (!res.ok) {
          if (res.status === 401 && userRef.current?.authProvider === 'telegram') {
            void performTelegramSignInRef.current(false);
          }
          if (mountedRef.current) setBootstrapReady(true);
          return;
        }
        const data = await safeJson<{
          user: UserProfile | null;
          isAdmin?: boolean;
          adminToken?: string;
          adminDashboard?: AdminDashboardPayload;
          config: SystemConfig;
          onlineInTier: UserProfile[];
          tierCounts: Record<number, number>;
          ledger: LedgerEntry[];
          deposits: DepositRecord[];
          withdrawals: WithdrawalRequest[];
          activeMatch: MatchState | null;
          notifications?: string[];
          walletCheckpoint?: string;
        }>(res);
        if (!mountedRef.current || !data) return;
        const isGoogleUser = userRef.current?.authProvider === 'google';
        const isTelegramWithoutToken =
          userRef.current?.authProvider === 'telegram' && !token;
        if (!isGoogleUser && !isTelegramWithoutToken) {
          if (userRef.current?.authProvider === 'telegram' && !data.user) {
            void performTelegramSignInRef.current(false);
            if (!hasFirestoreConfigRef.current && data.config) {
              setConfig({
                ...data.config,
                stakeTiers: toSafeArray<number>(data.config.stakeTiers),
              });
            }
          } else {
            const prevUser = userRef.current;
            const isIncomingStale = Boolean(
              prevUser &&
                data.user &&
                prevUser.id === data.user.id &&
                ((data.user.matchesPlayed ?? 0) < (prevUser.matchesPlayed ?? 0) ||
                  ((prevUser.rev ?? 0) > 0 &&
                    (data.user.rev ?? 0) > 0 &&
                    (data.user.rev ?? 0) < (prevUser.rev ?? 0)))
            );
            if (data.walletCheckpoint && data.user && !isIncomingStale) {
              setClubWalletCheckpoint(data.walletCheckpoint, data.user.id);
            }
            commitServerUserProfile(data.user ?? null);
            if (data.user?.authProvider === 'telegram') {
              const isTelegramAdmin = Boolean(
                data.isAdmin && data.adminToken && data.user.isAdmin
              );
              if (isTelegramAdmin && data.adminToken) {
                setAdminToken(data.adminToken);
                adminTokenRef.current = data.adminToken;
                if (data.adminDashboard) {
                  setAdminDashboard(data.adminDashboard);
                }
                if (wsRef.current?.readyState === WebSocket.OPEN) {
                  wsRef.current.send(
                    JSON.stringify({
                      type: 'admin:subscribe',
                      payload: { token: data.adminToken },
                    })
                  );
                }
                if (adminAutoRedirectedUidRef.current !== data.user.id) {
                  adminAutoRedirectedUidRef.current = data.user.id;
                  if (!data.activeMatch || data.activeMatch.phase === 'FINISHED') {
                    setActiveView('admin');
                    safePushPath('/admin');
                  }
                }
              } else if (!data.user.isAdmin && !isFirebaseAdminRef.current) {
                setAdminToken(null);
                adminTokenRef.current = null;
                setAdminDashboard(null);
              }
            }
            if (!hasFirestoreConfigRef.current && data.config) {
              setConfig({
                ...data.config,
                stakeTiers: toSafeArray<number>(data.config.stakeTiers),
              });
            }
            if (!isIncomingStale) {
              setLedger(toSafeArray<LedgerEntry>(data.ledger));
              setDeposits(toSafeArray<DepositRecord>(data.deposits));
              setWithdrawals(toSafeArray<WithdrawalRequest>(data.withdrawals));
            }
          }
        }
        setOnlineInTier(toSafeArray<UserProfile>(data.onlineInTier));
        setTierCounts(data.tierCounts && typeof data.tierCounts === 'object' ? data.tierCounts : {});
        if (data.activeMatch) {
          applyIncomingMatchState(data.activeMatch);
        }
        const safeNotifications = toSafeArray<string>(data.notifications);
        if (safeNotifications.length > 0) {
          showToast(safeNotifications[safeNotifications.length - 1]);
        }
      } catch {
        // Transient network/restart interruption; WebSocket reconnect will resync state
      } finally {
        clearTimeout(timeoutId);
        if (mountedRef.current) {
          setBootstrapReady(true);
        }
      }
    },
    [applyIncomingMatchState, commitServerUserProfile, showToast]
  );

  useEffect(() => {
    let active = true;
    initTelegramWebAppSdk();

    const tryDelayedTelegramAuth = () => {
      if (!active || userRef.current?.authProvider === 'telegram') return;
      initTelegramWebAppSdk();
      if (getTelegramLaunchContext()) {
        void performTelegramSignIn(false);
      }
    };

    const tgScript = document.querySelector<HTMLScriptElement>(
      'script[src*="telegram-web-app.js"]'
    );
    tgScript?.addEventListener('load', tryDelayedTelegramAuth);
    window.addEventListener('load', tryDelayedTelegramAuth);

    const lateCheckTimers: Array<ReturnType<typeof setTimeout>> = [];
    for (const delay of [200, 600, 1400, 2800]) {
      lateCheckTimers.push(setTimeout(tryDelayedTelegramAuth, delay));
    }

    const initStartup = async () => {
      const tgCtx = getTelegramLaunchContext();
      if (tgCtx) {
        const signedIn = await performTelegramSignIn(false);
        if (!active) return;
        await fetchBootstrap(
          signedIn ? authTokenRef.current : null,
          userRef.current?.currentTier ?? publicTier
        );
        if (!signedIn && active && userRef.current?.authProvider !== 'telegram') {
          lateCheckTimers.push(
            setTimeout(() => {
              if (active && userRef.current?.authProvider !== 'telegram') {
                void performTelegramSignIn(false);
              }
            }, 1300)
          );
        }
        return;
      }
      await fetchBootstrap(null, publicTier);
    };
    void initStartup();
    return () => {
      active = false;
      for (const t of lateCheckTimers) clearTimeout(t);
      tgScript?.removeEventListener('load', tryDelayedTelegramAuth);
      window.removeEventListener('load', tryDelayedTelegramAuth);
    };
  }, [fetchBootstrap, performTelegramSignIn]);

  // Periodic serverless HTTP sync for Telegram Mini App users when WebSocket is unavailable
  useEffect(() => {
    if (user?.authProvider !== 'telegram') return;
    const timer = setInterval(() => {
      if (!mountedRef.current) return;
      if (wsRef.current?.readyState === WebSocket.OPEN) return;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      if (authTokenRef.current) {
        void fetchBootstrap(authTokenRef.current, userRef.current?.currentTier ?? publicTier);
      }
    }, 40_000);
    return () => clearInterval(timer);
  }, [user?.authProvider, fetchBootstrap, publicTier]);

  useEffect(() => {
    if (!activeMatch || activeMatch.phase === 'FINISHED') return;
    if (autoOpenedMatchIdRef.current !== activeMatch.id) {
      autoOpenedMatchIdRef.current = activeMatch.id;
      setActiveView('arena');
    }
  }, [activeMatch?.id, activeMatch?.phase]);

  // Global Firebase systemSettings/club listener (re-attaches after sign-in if auth-gated)
  useEffect(() => {
    if (!isFirebaseConfigured) return;
    return subscribeSystemSettings(
      ({ config: fsConfig, totalCommissionEarnedETB, completedMatchesCount }) => {
        hasFirestoreConfigRef.current = true;
        setConfig(fsConfig);
        setSystemCommissionTotal(totalCommissionEarnedETB);
        setSystemMatchesCount(completedMatchesCount);
      }
    );
  }, [firebaseUser?.uid]);

  // Global Firebase live lobbyPresence listener & freshness clock
  useEffect(() => {
    if (!isFirebaseConfigured) return;
    const unsub = subscribeLiveLobbyPresence((players) => {
      setPresenceNowMs(Date.now());
      setLivePresencePlayers(players);
    });
    const timer = setInterval(() => {
      setPresenceNowMs(Date.now());
    }, 15_000);
    return () => {
      unsub();
      clearInterval(timer);
    };
  }, [firebaseUser?.uid]);

  // Live online presence heartbeat & tab-close offline cleanup for active Firebase / RTDB players
  useEffect(() => {
    if (!isFirebaseConfigured || !user || user.isBot || user.id === 'usr_admin') return;
    if (databaseBackend !== 'rtdb' && (!firebaseUser || user.authProvider !== 'google')) return;
    if (user.isAdmin || isFirebaseAdmin || user.status !== 'active') return;

    const uid = databaseBackend === 'rtdb' ? user.id : firebaseUser?.uid;
    if (!uid) return;
    void upsertLobbyPresenceByUid(uid, true);

    const heartbeat = setInterval(() => {
      void upsertLobbyPresenceByUid(uid, true);
    }, 25_000);

    const handleVisibilityOrFocus = () => {
      if (document.visibilityState === 'visible') {
        void upsertLobbyPresenceByUid(uid, true);
      }
    };

    const handlePageHide = () => {
      void markLobbyPresenceOffline(uid);
    };
    window.addEventListener('focus', handleVisibilityOrFocus);
    document.addEventListener('visibilitychange', handleVisibilityOrFocus);
    window.addEventListener('pagehide', handlePageHide);
    window.addEventListener('beforeunload', handlePageHide);

    return () => {
      clearInterval(heartbeat);
      window.removeEventListener('focus', handleVisibilityOrFocus);
      document.removeEventListener('visibilitychange', handleVisibilityOrFocus);
      window.removeEventListener('pagehide', handlePageHide);
      window.removeEventListener('beforeunload', handlePageHide);
    };
  }, [firebaseUser, user?.id, user?.authProvider, user?.isAdmin, user?.isBot, user?.status, isFirebaseAdmin]);

  // Firebase Auth & real-time user/admin subscriptions
  useEffect(() => {
    if (!isFirebaseConfigured || !auth) return;

    let unsubUserListeners: Array<() => void> = [];

    const cleanupDataListeners = () => {
      for (const unsub of unsubUserListeners) unsub();
      unsubUserListeners = [];
    };

    const syncFirebaseProfileToServer = async (profile: UserProfile, adminFlag: boolean) => {
      const isAdminSessionFlag = Boolean(profile.isAdmin || adminFlag);
      const syncKey = [
        profile.id,
        profile.displayName,
        profile.balanceETB,
        profile.lockedStakeETB,
        profile.lockedWithdrawalETB ?? 0,
        profile.currentTier,
        profile.status,
        isAdminSessionFlag,
      ].join('|');

      if (lastSyncedFirebaseKeyRef.current === syncKey && authTokenRef.current) {
        return;
      }
      lastSyncedFirebaseKeyRef.current = syncKey;

      try {
        const firebaseIdToken = auth?.currentUser
          ? await auth.currentUser.getIdToken().catch(() => undefined)
          : undefined;
        const res = await fetch('/api/auth/firebase-sync', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            user: profile,
            isAdminSession: isAdminSessionFlag,
            ...(firebaseIdToken ? { firebaseIdToken } : {}),
          }),
        });
        if (!res.ok || !mountedRef.current) return;
        const syncData = await safeJson<{
          authToken: string;
          adminToken?: string;
          activeMatch?: MatchState | null;
          pendingSmsLogs?: SmsLogRecord[];
        }>(res);
        if (!mountedRef.current || !syncData?.authToken) return;

        setAuthToken(syncData.authToken);
        authTokenRef.current = syncData.authToken;
        if (syncData.adminToken) {
          setAdminToken(syncData.adminToken);
          adminTokenRef.current = syncData.adminToken;
        }
        if (syncData.activeMatch) {
          applyIncomingMatchState(syncData.activeMatch);
        }
        if (isAdminSessionFlag && Array.isArray(syncData.pendingSmsLogs)) {
          for (const sms of syncData.pendingSmsLogs) {
            void ingestAndMatchSmsLogInFirestore({
              id: sms.id,
              channel: sms.channel,
              referenceId: sms.referenceId,
              amount: sms.amount,
              rawText: sms.rawText,
              receivedAt: sms.receivedAt,
            }).catch(() => {});
          }
        }
        if (wsRef.current?.readyState === WebSocket.OPEN) {
          wsRef.current.send(
            JSON.stringify({ type: 'session:hello', payload: { token: syncData.authToken } })
          );
          if (syncData.adminToken) {
            wsRef.current.send(
              JSON.stringify({ type: 'admin:subscribe', payload: { token: syncData.adminToken } })
            );
          }
        }
      } catch {
        // Reset key so next snapshot or reconnect retries syncing
        lastSyncedFirebaseKeyRef.current = null;
      }
    };

    const unsubAuth = onAuthStateChanged(auth, (fbUser) => {
      cleanupDataListeners();

      if (!fbUser) {
        adminAutoRedirectedUidRef.current = null;
        setFirebaseUser(null);
        setPendingGoogleUser(null);
        setIsFirebaseAdmin(false);
        lastSyncedFirebaseKeyRef.current = null;

        if (userRef.current?.authProvider === 'google') {
          setAuthToken(null);
          authTokenRef.current = null;
          setAdminToken(null);
          adminTokenRef.current = null;
          setAdminDashboard(null);
          setUser(null);
          setDeposits([]);
          setWithdrawals([]);
          setLedger([]);
          setActiveMatch(null);
          if (wsRef.current?.readyState === WebSocket.OPEN) {
            wsRef.current.send(JSON.stringify({ type: 'session:logout', payload: {} }));
          }
        }
        return;
      }

      const emailAdminFlag = isBootstrapAdminEmail(fbUser.email);
      const telegramSessionActive =
        isTelegramMiniApp() || userRef.current?.authProvider === 'telegram';
      const allowGoogleOverTelegram =
        activeViewRef.current === 'admin' ||
        explicitGoogleFlowRef.current ||
        emailAdminFlag;
      if (telegramSessionActive && !allowGoogleOverTelegram) {
        return;
      }

      setFirebaseUser(fbUser);
      setAuthFlowError(null);
      setIsFirebaseAdmin(emailAdminFlag);

      const unsubProfile = subscribeUserProfile(
        fbUser.uid,
        (fsProfile) => {
          if (!mountedRef.current) return;
          if (!fsProfile) {
            setPendingGoogleUser(fbUser);
            if (
              activeViewRef.current !== 'admin' &&
              !isTelegramMiniApp() &&
              userRef.current?.authProvider !== 'telegram'
            ) {
              setAuthModalMode('complete-google');
              setAuthModalOpen(true);
            } else if (authModalOpenRef.current) {
              setAuthModalMode('complete-google');
            }
            return;
          }

          const effectiveAdmin = Boolean(
            emailAdminFlag || isDesignatedAdminAccount(fsProfile) || fsProfile.isAdmin
          );
          if (
            (isTelegramMiniApp() || userRef.current?.authProvider === 'telegram') &&
            activeViewRef.current !== 'admin' &&
            !explicitGoogleFlowRef.current &&
            !effectiveAdmin
          ) {
            return;
          }
          setIsFirebaseAdmin(effectiveAdmin);

          const effectiveProfile: UserProfile =
            effectiveAdmin && !fsProfile.isAdmin ? { ...fsProfile, isAdmin: true } : fsProfile;

          setPendingGoogleUser(null);
          setAuthFlowError(null);
          commitServerUserProfile(effectiveProfile);
          if (authModalOpenRef.current) {
            setAuthModalOpen(false);
            if (authModalModeRef.current !== 'complete-google') {
              showToast(
                effectiveAdmin
                  ? copyRef.current.app.signedInAdmin
                  : `${copyRef.current.app.welcomePrefix} ${effectiveProfile.displayName}!`
              );
            }
          }

          if (effectiveAdmin && adminAutoRedirectedUidRef.current !== fbUser.uid) {
            adminAutoRedirectedUidRef.current = fbUser.uid;
            setActiveView('admin');
            safePushPath('/admin');
          }

          void syncFirebaseProfileToServer(effectiveProfile, effectiveAdmin);
        },
        (err) => {
          if (!mountedRef.current) return;
          if (
            (isTelegramMiniApp() || userRef.current?.authProvider === 'telegram') &&
            activeViewRef.current !== 'admin'
          ) {
            return;
          }
          const msg = formatFirestoreUserError(err);
          setAuthFlowError(msg);
          showToast(msg, 'error');
          if (activeViewRef.current !== 'admin') {
            setAuthModalOpen(true);
          }
        }
      );

      const unsubDeps = subscribeUserDeposits(fbUser.uid, (items) => {
        if (mountedRef.current && userRef.current?.authProvider !== 'telegram') setDeposits(items);
      });
      const unsubWds = subscribeUserWithdrawals(fbUser.uid, (items) => {
        if (mountedRef.current && userRef.current?.authProvider !== 'telegram') setWithdrawals(items);
      });
      const unsubLed = subscribeUserLedger(fbUser.uid, (items) => {
        if (mountedRef.current && userRef.current?.authProvider !== 'telegram') setLedger(items);
      });

      unsubUserListeners = [unsubProfile, unsubDeps, unsubWds, unsubLed];
    });

    return () => {
      unsubAuth();
      cleanupDataListeners();
    };
  }, [applyIncomingMatchState, commitServerUserProfile, showToast]);

  // Live Admin dashboard collections subscription (supports both designated email & designated phone admins)
  useEffect(() => {
    if (!isFirebaseConfigured || !firebaseUser || !isFirebaseAdmin) return;
    void ensureDefaultSystemSettingsIfAdmin(true);
    return subscribeAdminDashboardCollections({
      onDeposits: setAdminDeposits,
      onWithdrawals: setAdminWithdrawals,
      onUsers: setAdminAllUsers,
      onSmsLogs: setAdminSmsLogs,
      onRecentMatches: setAdminRecentMatches,
    });
  }, [firebaseUser?.uid, isFirebaseAdmin]);

  const freshLivePlayers = useMemo(() => {
    const serverNowMs =
      databaseBackend === 'rtdb' ? getRealtimeServerNow() : presenceNowMs;
    return toSafeArray<LiveLobbyPlayer>(livePresencePlayers).filter((p) => {
      if (
        p.profile.isBot ||
        p.profile.id === 'bot_club' ||
        p.profile.id === 'addis_club_bot' ||
        p.profile.isAdmin ||
        p.profile.status !== 'active' ||
        !p.profile.online
      ) {
        return false;
      }
      if (!p.lastActiveAtMs || p.lastActiveAtMs <= 0) {
        return false;
      }
      return serverNowMs - p.lastActiveAtMs <= LOBBY_PRESENCE_TTL_MS;
    });
  }, [livePresencePlayers, presenceNowMs]);

  const activeLobbyTier = user ? user.currentTier : publicTier;

  const effectiveOnlineInTier = useMemo(() => {
    const serverPlayers = toSafeArray<UserProfile>(onlineInTier).filter(
      (p) =>
        !p.isBot &&
        !p.isAdmin &&
        p.status === 'active' &&
        p.online !== false &&
        p.id !== user?.id &&
        p.currentTier === activeLobbyTier
    );

    if (!isFirebaseConfigured) {
      return serverPlayers;
    }

    const firebaseById = new Map<string, UserProfile>();
    for (const entry of freshLivePlayers) {
      firebaseById.set(entry.profile.id, entry.profile);
    }

    const merged: UserProfile[] = [];
    const seenIds = new Set<string>();

    for (const profile of firebaseById.values()) {
      if (profile.id === user?.id || profile.currentTier !== activeLobbyTier) continue;
      seenIds.add(profile.id);
      merged.push(profile);
    }

    for (const serverPlayer of serverPlayers) {
      if (seenIds.has(serverPlayer.id) || firebaseById.has(serverPlayer.id)) continue;
      seenIds.add(serverPlayer.id);
      merged.push(serverPlayer);
    }

    return merged;
  }, [activeLobbyTier, freshLivePlayers, onlineInTier, user?.id]);

  const allOnlinePlayers = useMemo(() => {
    const byId = new Map<string, UserProfile>();
    for (const entry of freshLivePlayers) {
      const p = entry.profile;
      if (p.id === user?.id || p.isBot || p.isAdmin || p.status !== 'active') continue;
      byId.set(p.id, { ...p, online: true });
    }
    for (const p of effectiveOnlineInTier) {
      if (p.id === user?.id || p.isBot || p.isAdmin || p.status !== 'active' || p.online === false) {
        continue;
      }
      if (!byId.has(p.id)) {
        byId.set(p.id, { ...p, online: true });
      }
    }
    return Array.from(byId.values());
  }, [effectiveOnlineInTier, freshLivePlayers, user?.id]);

  const favoriteIds = useMemo(() => {
    return new Set(normalizeFavoriteEntries(user?.favorites).map((f) => f.userId));
  }, [user?.favorites]);

  const effectiveTierCounts = useMemo(() => {
    if (!isFirebaseConfigured) return tierCounts;

    const firebaseIds = new Set(freshLivePlayers.map((p) => p.profile.id));
    const extraServerInActiveTier = toSafeArray<UserProfile>(onlineInTier).filter(
      (p) =>
        !p.isBot &&
        !p.isAdmin &&
        p.status === 'active' &&
        p.online !== false &&
        p.id !== user?.id &&
        p.currentTier === activeLobbyTier &&
        !firebaseIds.has(p.id)
    ).length;

    const counts: Record<number, number> = {};
    for (const tier of toSafeArray<number>(config.stakeTiers)) {
      const fbCount = freshLivePlayers.filter(
        (p) => p.profile.id !== user?.id && p.profile.currentTier === tier
      ).length;
      counts[tier] = fbCount + (tier === activeLobbyTier ? extraServerInActiveTier : 0);
    }
    return counts;
  }, [activeLobbyTier, config.stakeTiers, freshLivePlayers, onlineInTier, tierCounts, user?.id]);

  // Assemble live AdminDashboardPayload from Firestore when signed in as Firebase Admin
  useEffect(() => {
    if (!isFirebaseAdmin) return;
    const safeDeps = toSafeArray<DepositRecord>(adminDeposits);
    const safeWds = toSafeArray<WithdrawalRequest>(adminWithdrawals);
    const safeUsers = toSafeArray<UserProfile>(adminAllUsers);
    const safeSms = toSafeArray<SmsLogRecord>(adminSmsLogs);
    const safeRecent = toSafeArray<AdminDashboardPayload['recentMatches'][number]>(adminRecentMatches);

    const totalApprovedDepositsETB = safeDeps
      .filter((d) => d.status === 'Verified')
      .reduce((sum, d) => sum + d.requestedAmountETB, 0);
    const pendingDepositsCount = safeDeps.filter((d) => d.status === 'Pending Review').length;
    const pendingWithdrawals = safeWds.filter((w) => w.status === 'Pending');
    const pendingWithdrawalsETB = pendingWithdrawals.reduce((sum, w) => sum + w.amountETB, 0);
    const liveIds = new Set(freshLivePlayers.map((p) => p.profile.id));

    const humanUsers = safeUsers.filter(
      (u) => !u.isBot && !u.isAdmin && u.id !== 'bot_club' && u.id !== 'usr_admin'
    );

    setAdminDashboard({
      metrics: {
        totalUsers: humanUsers.length,
        onlinePlayers: liveIds.size,
        totalApprovedDepositsETB,
        pendingDepositsCount,
        pendingWithdrawalsCount: pendingWithdrawals.length,
        pendingWithdrawalsETB,
        totalCommissionEarnedETB: systemCommissionTotal,
        activeMatchesCount: liveActiveMatchesCount,
        completedMatchesCount: systemMatchesCount,
      },
      deposits: safeDeps,
      withdrawals: safeWds,
      users: humanUsers.map((u) => ({
        ...u,
        online: liveIds.has(u.id),
      })),
      config,
      smsLogs: safeSms,
      recentMatches: safeRecent,
    });
  }, [
    isFirebaseAdmin,
    adminDeposits,
    adminWithdrawals,
    adminAllUsers,
    adminSmsLogs,
    adminRecentMatches,
    config,
    systemCommissionTotal,
    systemMatchesCount,
    liveActiveMatchesCount,
    freshLivePlayers,
  ]);

  // Global notification toast when a Google or Telegram user's pending deposit becomes Verified/Rejected
  useEffect(() => {
    if (!user || (user.authProvider !== 'google' && user.authProvider !== 'telegram')) {
      globalSeenDepositsRef.current.clear();
      globalSeenDepsInitUserRef.current = null;
      return;
    }

    const safeDeps = toSafeArray<DepositRecord>(deposits);
    if (globalSeenDepsInitUserRef.current !== user.id) {
      globalSeenDepositsRef.current.clear();
      for (const dep of safeDeps) {
        globalSeenDepositsRef.current.set(dep.id, dep.status);
      }
      globalSeenDepsInitUserRef.current = user.id;
      return;
    }

    for (const dep of safeDeps) {
      const prevStatus = globalSeenDepositsRef.current.get(dep.id);
      if (prevStatus === 'Pending Review' && dep.status === 'Verified') {
        showToast(
          `${copyRef.current.app.depositConfirmedToastPrefix} ${dep.requestedAmountETB.toLocaleString()} ${copyRef.current.app.depositConfirmedToastSuffix}`
        );
      } else if (prevStatus === 'Pending Review' && dep.status === 'Rejected') {
        showToast(
          `${copyRef.current.wallet.depositRejectedBannerPrefix} ${dep.transactionCode} ${copyRef.current.wallet.depositRejectedBannerSuffix}${dep.adminNote ? ` (${tDynamicRef.current(dep.adminNote)})` : ''}`,
          'error'
        );
      }
      globalSeenDepositsRef.current.set(dep.id, dep.status);
    }
  }, [user?.id, user?.authProvider, deposits, showToast]);

  // Automatic self-reconciliation for Google/RTDB user's pending deposits against incoming SMS / sms_webhooks
  const runPendingDepositReconciliation = useCallback(async () => {
    const activeUser = userRef.current;
    if (!activeUser || activeUser.authProvider !== 'google') return;
    const pendingDeps = toSafeArray<DepositRecord>(depositsRef.current).filter(
      (d) => d.status === 'Pending Review'
    );
    if (pendingDeps.length === 0) return;

    const fbIdToken = auth?.currentUser
      ? await auth.currentUser.getIdToken().catch(() => undefined)
      : undefined;
    const token = authTokenRef.current;

    for (const dep of pendingDeps) {
      try {
        if (token) {
          const notifyRes = await fetch('/api/deposits/firebase-notify', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({
              depositId: dep.id,
              transactionCode: dep.transactionCode,
              rejectIfNotFound: false,
              ...(fbIdToken ? { firebaseIdToken: fbIdToken } : {}),
            }),
          });
          if (notifyRes.ok) {
            const notifyData = await safeJson<{
              matched?: boolean;
              rejected?: boolean;
            }>(notifyRes);
            if (notifyData?.matched || notifyData?.rejected) continue;
          }
        }
        await reconcilePendingDepositInBackend(dep);
      } catch {
        // Non-fatal; retried on next tick or WS sms:check_pending trigger
      }
    }
  }, []);

  const hasPendingDeposits = useMemo(
    () =>
      Boolean(
        user?.authProvider === 'google' &&
          toSafeArray<DepositRecord>(deposits).some((d) => d.status === 'Pending Review')
      ),
    [user?.authProvider, deposits]
  );

  useEffect(() => {
    if (!hasPendingDeposits) return;
    void runPendingDepositReconciliation();
    const timer = setInterval(() => {
      void runPendingDepositReconciliation();
    }, 4500);
    return () => clearInterval(timer);
  }, [hasPendingDeposits, runPendingDepositReconciliation]);

  // Admin live auto-reconciler for reverse-order SMS + pending deposit matching in Firebase/RTDB
  useEffect(() => {
    if (!isFirebaseAdmin) return;
    const safeDeps = toSafeArray<DepositRecord>(adminDeposits);
    const safeSms = toSafeArray<SmsLogRecord>(adminSmsLogs);
    if (safeDeps.length === 0 || safeSms.length === 0) return;

    const unmatchedSmsByCompactRef = new Map<string, SmsLogRecord>();
    for (const sms of safeSms) {
      if (sms.matched) continue;
      const compact = compactTransactionRef(sms.referenceId);
      if (compact.length >= 4 && !unmatchedSmsByCompactRef.has(compact)) {
        unmatchedSmsByCompactRef.set(compact, sms);
      }
    }
    if (unmatchedSmsByCompactRef.size === 0) return;

    for (const dep of safeDeps) {
      if (dep.status !== 'Pending Review') continue;
      const depCompact = compactTransactionRef(dep.transactionCode);
      const matchingSms = unmatchedSmsByCompactRef.get(depCompact);
      if (!matchingSms) continue;

      const pairKey = `${dep.id}|${matchingSms.id}`;
      if (reconciledPairsAttemptedRef.current.has(pairKey)) continue;
      reconciledPairsAttemptedRef.current.add(pairKey);

      void reconcilePendingDepositWithSmsInFirestore(dep, [matchingSms]).catch(() => {});
    }
  }, [isFirebaseAdmin, adminDeposits, adminSmsLogs]);

  // Client-side 24h withdrawal auto-refund reconciliation in Firestore (on change + every 60s)
  useEffect(() => {
    if (!user || user.authProvider !== 'google') return;

    let cancelled = false;
    const runCheck = async () => {
      try {
        const notices = await reconcileExpiredWithdrawalsInFirestore(user.id, withdrawals);
        if (!cancelled && notices.length > 0) {
          showToast(notices[notices.length - 1]);
        }
      } catch {
        // Non-fatal; retried on next 60s tick
      }
    };

    void runCheck();
    const timer = setInterval(() => {
      void runCheck();
    }, 60_000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [user?.id, user?.authProvider, withdrawals, showToast]);

  // Persist match stake locks and match settlements into Firebase (Google) or server/RTDB (Telegram/Local)
  useEffect(() => {
    const u = userRef.current;
    if (!activeMatch || !u) return;

    const myColor = findMySeatColor(activeMatch, u.id);
    if (!myColor) return;

    if (isMatchFreeOrBot(activeMatch)) return;

    const { opponentName, opponentUserId } = getOpponentSummary(activeMatch, myColor);
    const matchPlayerCount: PlayerCountOption =
      activeMatch.playerCount ??
      (getActiveSeatOrder(activeMatch).length === 4
        ? 4
        : getActiveSeatOrder(activeMatch).length === 3
          ? 3
          : 2);

    if (
      activeMatch.phase !== 'FINISHED' &&
      !lockedMatchIdsRef.current.has(activeMatch.id) &&
      !hasSessionMatchFlag('addis_ludo_locked', activeMatch.id)
    ) {
      lockedMatchIdsRef.current.add(activeMatch.id);
      if (u.authProvider === 'google') {
        const lockPromise = syncMatchStakeLockInFirestore(
          u.id,
          activeMatch.stakeETB,
          opponentName,
          activeMatch.id
        )
          .then(() => {
            markSessionMatchFlag('addis_ludo_locked', activeMatch.id);
          })
          .catch((err) => {
            lockedMatchIdsRef.current.delete(activeMatch.id);
            if (mountedRef.current) {
              showToast(formatFirestoreUserError(err), 'error');
            }
          });
        lockPromisesRef.current.set(activeMatch.id, lockPromise);
      } else if (authTokenRef.current || u.authProvider === 'telegram') {
        const matchId = activeMatch.id;
        const stakeETB = activeMatch.stakeETB;
        const targetUserId = u.id;
        const lockPromise = (async () => {
          let token = authTokenRef.current;
          if (!token && userRef.current?.authProvider === 'telegram') {
            await performTelegramSignInRef.current(false);
            token = authTokenRef.current;
          }
          if (!token) {
            lockedMatchIdsRef.current.delete(matchId);
            return;
          }
          try {
            const res = await fetch('/api/matches/stake-lock', {
              method: 'POST',
              headers: getClubAuthHeaders(
                token,
                { 'Content-Type': 'application/json' },
                targetUserId
              ),
              body: JSON.stringify({
                matchId,
                stakeETB,
                opponentName,
              }),
            });
            const data = await safeJson<{
              user?: UserProfile;
              ledger?: LedgerEntry[];
              walletCheckpoint?: string;
              locked?: boolean;
              duplicate?: boolean;
              error?: string;
            }>(res);
            if (!res.ok || !data || (!data.locked && !data.duplicate)) {
              lockedMatchIdsRef.current.delete(matchId);
              if (mountedRef.current && data?.error && res.status !== 503) {
                showToast(data.error, 'error');
              }
              return;
            }
            markSessionMatchFlag('addis_ludo_locked', matchId);
            if (!mountedRef.current) return;
            if (data.walletCheckpoint && data.user) {
              setClubWalletCheckpoint(data.walletCheckpoint, data.user.id);
            }
            if (data.user && userRef.current?.id === data.user.id) {
              commitServerUserProfile(data.user);
            }
            if (Array.isArray(data.ledger)) {
              setLedger(toSafeArray<LedgerEntry>(data.ledger));
            }
          } catch {
            lockedMatchIdsRef.current.delete(matchId);
          }
        })();
        lockPromisesRef.current.set(matchId, lockPromise);
      } else {
        lockedMatchIdsRef.current.delete(activeMatch.id);
      }
    }

    if (
      activeMatch.phase === 'FINISHED' &&
      activeMatch.winner &&
      !settledMatchIdsRef.current.has(activeMatch.id) &&
      !hasSessionMatchFlag('addis_ludo_settled', activeMatch.id)
    ) {
      settledMatchIdsRef.current.add(activeMatch.id);
      const matchId = activeMatch.id;
      const stakeETB = activeMatch.stakeETB;
      const winnerColor = activeMatch.winner;
      const finishReason = activeMatch.finishReason;
      const won = winnerColor === myColor;
      const winnerSeat = activeMatch.players[winnerColor];
      const payoutETB = won ? activeMatch.winnerPayoutETB : 0;
      const commissionETB = activeMatch.commissionETB;
      const poolETB = activeMatch.poolETB;
      const commissionRate = activeMatch.commissionRate ?? config.commissionRate;
      const targetUserId = u.id;
      const targetAuthProvider = u.authProvider;

      void (async () => {
        const pendingLock = lockPromisesRef.current.get(matchId);
        if (pendingLock) {
          await pendingLock;
          lockPromisesRef.current.delete(matchId);
        }

        if (targetAuthProvider === 'google') {
          try {
            await syncMatchSettlementInFirestore({
              uid: targetUserId,
              matchId,
              stakeETB,
              playerCount: matchPlayerCount,
              poolETB,
              won,
              payoutETB,
              commissionETB,
              commissionRate,
              opponentName,
              ...(opponentUserId ? { opponentUserId } : {}),
              winnerName: winnerSeat?.displayName ?? 'Winner',
              winnerColor,
              finishReason,
            });
            markSessionMatchFlag('addis_ludo_settled', matchId);
          } catch (err) {
            settledMatchIdsRef.current.delete(matchId);
            if (mountedRef.current) {
              showToast(formatFirestoreUserError(err), 'error');
            }
          }
          return;
        }

        const attemptSettle = async (attempt: number): Promise<void> => {
          if (!mountedRef.current || hasSessionMatchFlag('addis_ludo_settled', matchId)) {
            return;
          }

          let token = authTokenRef.current;
          if (!token && userRef.current?.authProvider === 'telegram') {
            await performTelegramSignInRef.current(false);
            token = authTokenRef.current;
          }
          if (!token) {
            if (attempt < 3 && mountedRef.current) {
              const delayMs = 1500 * Math.pow(2, attempt);
              const existingTimer = settleRetryTimersRef.current.get(matchId);
              if (existingTimer) clearTimeout(existingTimer);
              settleRetryTimersRef.current.set(
                matchId,
                setTimeout(() => {
                  settleRetryTimersRef.current.delete(matchId);
                  void attemptSettle(attempt + 1);
                }, delayMs)
              );
              return;
            }
            settledMatchIdsRef.current.delete(matchId);
            return;
          }

          try {
            const res = await fetch('/api/matches/settle', {
              method: 'POST',
              headers: getClubAuthHeaders(
                token,
                { 'Content-Type': 'application/json' },
                targetUserId
              ),
              body: JSON.stringify({
                matchId,
                stakeETB,
                won,
                opponentName,
                ...(opponentUserId ? { opponentUserId } : {}),
                winnerColor,
                finishReason,
              }),
            });
            if (res.status === 401 && userRef.current?.authProvider === 'telegram') {
              await performTelegramSignInRef.current(false);
            }
            const data = await safeJson<{
              user?: UserProfile;
              ledger?: LedgerEntry[];
              walletCheckpoint?: string;
              settled?: boolean;
              duplicate?: boolean;
              error?: string;
            }>(res);

            if (!res.ok || !data || (!data.settled && !data.duplicate)) {
              const shouldRetry =
                attempt < 3 &&
                mountedRef.current &&
                (res.status >= 500 || res.status === 429 || res.status === 401 || res.status === 408);
              if (shouldRetry) {
                const delayMs = 1500 * Math.pow(2, attempt);
                const existingTimer = settleRetryTimersRef.current.get(matchId);
                if (existingTimer) clearTimeout(existingTimer);
                settleRetryTimersRef.current.set(
                  matchId,
                  setTimeout(() => {
                    settleRetryTimersRef.current.delete(matchId);
                    void attemptSettle(attempt + 1);
                  }, delayMs)
                );
                return;
              }
              settledMatchIdsRef.current.delete(matchId);
              if (mountedRef.current && data?.error) {
                showToast(data.error, 'error');
              }
              return;
            }

            const existingTimer = settleRetryTimersRef.current.get(matchId);
            if (existingTimer) {
              clearTimeout(existingTimer);
              settleRetryTimersRef.current.delete(matchId);
            }
            markSessionMatchFlag('addis_ludo_settled', matchId);
            if (!mountedRef.current) return;
            if (data.walletCheckpoint && data.user) {
              setClubWalletCheckpoint(data.walletCheckpoint, data.user.id);
            }
            if (data.user && userRef.current?.id === data.user.id) {
              commitServerUserProfile(data.user);
            }
            if (Array.isArray(data.ledger)) {
              setLedger(toSafeArray<LedgerEntry>(data.ledger));
            }
          } catch {
            if (attempt < 3 && mountedRef.current) {
              const delayMs = 1500 * Math.pow(2, attempt);
              const existingTimer = settleRetryTimersRef.current.get(matchId);
              if (existingTimer) clearTimeout(existingTimer);
              settleRetryTimersRef.current.set(
                matchId,
                setTimeout(() => {
                  settleRetryTimersRef.current.delete(matchId);
                  void attemptSettle(attempt + 1);
                }, delayMs)
              );
              return;
            }
            settledMatchIdsRef.current.delete(matchId);
          }
        };

        await attemptSettle(0);
      })();
    }
  }, [activeMatch, commitServerUserProfile, config.commissionRate, user?.id, user?.authProvider, authToken, showToast]);

  // Live RTDB challenges & active match listeners (works across devices & countries for all providers)
  useEffect(() => {
    if (databaseBackend !== 'rtdb' || !user?.id || user.isBot || user.id === 'usr_admin') return;
    seenRtdbChallengeIdsRef.current.clear();

    const unsubChallenges = subscribeIncomingChallengesRealtime(user.id, (invites) => {
      for (const inv of invites) {
        if (!seenRtdbChallengeIdsRef.current.has(inv.id)) {
          seenRtdbChallengeIdsRef.current.add(inv.id);
          if (mountedRef.current) {
            showToast(
              `${inv.fromUserName} ${copyRef.current.app.challengedYouMid} ${inv.stakeETB} ETB!`
            );
          }
        }
      }
      setIncomingChallenges((prev) => {
        const wsOnly = toSafeArray<ChallengeInvite>(prev).filter((c) => !c.id.startsWith('chal_'));
        const merged = [...invites];
        for (const wsInv of wsOnly) {
          if (!merged.some((m) => m.id === wsInv.id)) {
            merged.push(wsInv);
          }
        }
        return merged.sort((a, b) => b.createdAt - a.createdAt);
      });
    });

    const unsubActiveId = subscribeUserActiveMatchId(user.id, (matchId) => {
      if (matchId) {
        rtdbMatchIdsRef.current.add(matchId);
      }
      setRtdbActiveMatchId(matchId);
    });

    return () => {
      unsubChallenges();
      unsubActiveId();
    };
  }, [user?.id, user?.isBot, showToast]);

  useEffect(() => {
    if (databaseBackend !== 'rtdb' || !rtdbActiveMatchId) return;
    rtdbMatchIdsRef.current.add(rtdbActiveMatchId);
    return subscribeRealtimeMatchState(rtdbActiveMatchId, (match) => {
      rtdbMatchIdsRef.current.add(match.id);
      applyIncomingMatchState(match);
    });
  }, [rtdbActiveMatchId, applyIncomingMatchState]);

  // RTDB live seat presence & onDisconnect tracking for 30s auto-win on RTDB matches
  useEffect(() => {
    if (databaseBackend !== 'rtdb' || !activeMatch || activeMatch.phase === 'FINISHED') return;
    if (isMatchFreeOrBot(activeMatch) || !user?.id) return;
    const isRtdbMatch =
      rtdbActiveMatchId === activeMatch.id || rtdbMatchIdsRef.current.has(activeMatch.id);
    if (!isRtdbMatch && wsRef.current?.readyState === WebSocket.OPEN) return;

    const myColor = findMySeatColor(activeMatch, user.id);
    if (!myColor) return;

    const unbind = bindRealtimeMatchSeatPresence(activeMatch.id, myColor);
    const handleBrowserOffline = () => {
      void markRealtimeMatchSeatOffline(activeMatch.id, myColor);
    };
    window.addEventListener('offline', handleBrowserOffline);
    return () => {
      window.removeEventListener('offline', handleBrowserOffline);
      unbind();
    };
  }, [
    activeMatch?.id,
    activeMatch?.phase,
    activeMatch?.stakeETB,
    user?.id,
    rtdbActiveMatchId,
  ]);

  // RTDB 30-second disconnect timeout claim for waiting online player on RTDB matches
  useEffect(() => {
    if (databaseBackend !== 'rtdb' || !activeMatch || activeMatch.phase === 'FINISHED') return;
    if (isMatchFreeOrBot(activeMatch) || !user?.id) return;
    const isRtdbMatch =
      rtdbActiveMatchId === activeMatch.id || rtdbMatchIdsRef.current.has(activeMatch.id);
    if (!isRtdbMatch && wsRef.current?.readyState === WebSocket.OPEN) return;

    const myColor = findMySeatColor(activeMatch, user.id);
    if (!myColor) return;

    const seatOrder = getActiveSeatOrder(activeMatch);
    const disconnectedSeat = seatOrder
      .filter((c) => c !== myColor)
      .map((c) => activeMatch.players[c])
      .find(
        (seat) =>
          seat &&
          !seat.isBot &&
          !seat.eliminated &&
          !seat.connected &&
          Boolean(seat.disconnectedAt)
      );
    if (!disconnectedSeat?.disconnectedAt) return;

    let claiming = false;
    const checkAndClaim = async () => {
      if (claiming || !disconnectedSeat.disconnectedAt) return;
      if (getRealtimeServerNow() - disconnectedSeat.disconnectedAt < 30_000) return;
      claiming = true;
      try {
        const settled = await claimRealtimeDisconnectTimeoutWin(activeMatch.id, myColor);
        if (settled && mountedRef.current) {
          applyIncomingMatchState(settled);
          showToast(copyRef.current.app.autoWinTimeoutToast);
        }
      } catch {
        // Retry on next tick if transient error
      } finally {
        claiming = false;
      }
    };

    void checkAndClaim();
    const timer = setInterval(() => {
      void checkAndClaim();
    }, 1000);
    return () => clearInterval(timer);
  }, [
    activeMatch?.id,
    activeMatch?.phase,
    activeMatch?.updatedAt,
    user?.id,
    rtdbActiveMatchId,
    applyIncomingMatchState,
    showToast,
  ]);

  // Atomic RTDB & local bot automation: forced single-pawn auto-move, no-move auto-pass, & 0s turn-deadline fallback
  useEffect(() => {
    if (!activeMatch || activeMatch.phase === 'FINISHED') return;

    const hasBotSeat = getActiveSeatOrder(activeMatch).some((c) =>
      Boolean(activeMatch.players[c]?.isBot)
    );
    const isRtdbMatch =
      databaseBackend === 'rtdb' &&
      !hasBotSeat &&
      (rtdbActiveMatchId === activeMatch.id || rtdbMatchIdsRef.current.has(activeMatch.id));
    const isLocalBotMatch =
      hasBotSeat &&
      !isRtdbMatch &&
      wsRef.current?.readyState !== WebSocket.OPEN;

    if (!isRtdbMatch && !isLocalBotMatch) return;

    const currentSeat = activeMatch.players[activeMatch.currentTurn];
    const legalIndices = toSafeArray<number>(activeMatch.legalTokenIndices);
    const currentUid = user?.id ?? '';
    const myColor = findMySeatColor(activeMatch, currentUid);
    const isMyTurn = myColor !== null && activeMatch.currentTurn === myColor;

    if (isRtdbMatch) {
      const cleanups: Array<() => void> = [];

      // 1. No valid moves -> auto-pass turn atomically
      if (activeMatch.phase === 'MOVE' && legalIndices.length === 0) {
        const delay = isMyTurn ? 650 : 1250;
        const passTimer = setTimeout(() => {
          void passRealtimeMatchTurn(activeMatch.id, activeMatch.updatedAt)
            .then((next) => {
              if (next && mountedRef.current) applyIncomingMatchState(next);
            })
            .catch(() => {});
        }, delay);
        cleanups.push(() => clearTimeout(passTimer));
      }

      // 2. Forced single legal token -> automatically move without requiring tap
      if (
        activeMatch.phase === 'MOVE' &&
        legalIndices.length === 1 &&
        isMyTurn &&
        myColor
      ) {
        const onlyToken = legalIndices[0];
        const autoMoveTimer = setTimeout(() => {
          void performRealtimeMatchMove(activeMatch.id, myColor, onlyToken)
            .then((next) => {
              if (next && mountedRef.current) applyIncomingMatchState(next);
            })
            .catch(() => {});
        }, 280);
        cleanups.push(() => clearTimeout(autoMoveTimer));
      }

      // 3. Turn-deadline 0s fallback (paused if active seat is disconnected in 30s reconnect window)
      const activeSeatDisconnected = Boolean(
        currentSeat && !currentSeat.isBot && !currentSeat.connected
      );
      if (!activeSeatDisconnected) {
        const serverNow = getRealtimeServerNow();
        const staggerMs = isMyTurn ? 300 : 950;
        const waitMs = Math.max(250, activeMatch.turnDeadline - serverNow + staggerMs);
        let retryInterval: ReturnType<typeof setInterval> | null = null;
        const deadlineTimer = setTimeout(() => {
          const runDeadlineAdvance = () => {
            void advanceExpiredRealtimeMatchTurn(activeMatch.id)
              .then((next) => {
                if (next && mountedRef.current) applyIncomingMatchState(next);
              })
              .catch(() => {});
          };
          runDeadlineAdvance();
          retryInterval = setInterval(runDeadlineAdvance, 1500);
        }, waitMs);
        cleanups.push(() => {
          clearTimeout(deadlineTimer);
          if (retryInterval) clearInterval(retryInterval);
        });
      }

      return () => {
        for (const fn of cleanups) fn();
      };
    }

    // Local Bot Match automation
    const cleanups: Array<() => void> = [];
    if (activeMatch.phase === 'MOVE' && legalIndices.length === 0) {
      const t = setTimeout(() => {
        setActiveMatch(applyClientPassTurn(activeMatch));
      }, 750);
      cleanups.push(() => clearTimeout(t));
    } else if (
      activeMatch.phase === 'MOVE' &&
      legalIndices.length === 1 &&
      !currentSeat?.isBot
    ) {
      const onlyToken = legalIndices[0];
      const t = setTimeout(() => {
        const next = applyClientMove(activeMatch, activeMatch.currentTurn, onlyToken);
        if (next) setActiveMatch(next);
      }, 280);
      cleanups.push(() => clearTimeout(t));
    } else if (currentSeat?.isBot) {
      if (activeMatch.phase === 'ROLL') {
        const t = setTimeout(() => {
          const next = applyClientRoll(activeMatch, activeMatch.currentTurn);
          if (next) setActiveMatch(next);
        }, 380);
        cleanups.push(() => clearTimeout(t));
      } else if (activeMatch.phase === 'MOVE' && legalIndices.length > 0) {
        const t = setTimeout(() => {
          const tokenIdx = pickClientBotToken(activeMatch, activeMatch.currentTurn);
          if (tokenIdx >= 0) {
            const next = applyClientMove(activeMatch, activeMatch.currentTurn, tokenIdx);
            if (next) setActiveMatch(next);
          }
        }, 380);
        cleanups.push(() => clearTimeout(t));
      }
    } else {
      // Human turn deadline fallback in local bot match: pass turn after 20s timeout
      const waitMs = Math.max(250, activeMatch.turnDeadline - Date.now() + 250);
      const t = setTimeout(() => {
        setActiveMatch(
          applyClientPassTurn(activeMatch, Date.now(), 'Turn timed out (20s) — passing turn')
        );
      }, waitMs);
      cleanups.push(() => clearTimeout(t));
    }

    return () => {
      for (const fn of cleanups) fn();
    };
  }, [activeMatch, rtdbActiveMatchId, user?.id, applyIncomingMatchState]);

  const syncMatchState = useCallback(
    async (matchId: string, isRetry = false) => {
      if (!matchId || matchId.startsWith('match_local_')) return;

      if (isRtdbMatchId(matchId)) {
        const now = Date.now();
        const lastSync = lastSyncAtRef.current.get(matchId) ?? 0;
        if (!isRetry && (syncInFlightRef.current.has(matchId) || now - lastSync < 250)) {
          return;
        }
        syncInFlightRef.current.add(matchId);
        lastSyncAtRef.current.set(matchId, now);
        try {
          const fetched = await fetchRealtimeMatchState(matchId);
          if (fetched && mountedRef.current) {
            applyIncomingMatchState(fetched);
            if (
              fetched.phase !== 'FINISHED' &&
              getRealtimeServerNow() >= fetched.turnDeadline
            ) {
              const advanced = await advanceExpiredRealtimeMatchTurn(matchId).catch(() => null);
              if (advanced && mountedRef.current) {
                applyIncomingMatchState(advanced);
              }
            }
          }
        } finally {
          syncInFlightRef.current.delete(matchId);
        }
        return;
      }

      const token = authTokenRef.current;
      if (!token) return;

      const now = Date.now();
      const lastSync = lastSyncAtRef.current.get(matchId) ?? 0;
      if (!isRetry && (syncInFlightRef.current.has(matchId) || now - lastSync < 250)) {
        return;
      }

      syncInFlightRef.current.add(matchId);
      lastSyncAtRef.current.set(matchId, now);

      try {
        const res = await fetch(`/api/matches/${encodeURIComponent(matchId)}`, {
          headers: getClubAuthHeaders(token, undefined, userRef.current?.id),
        });
        if (res.status === 404 && databaseBackend === 'rtdb') {
          const rtdbMatch = await fetchRealtimeMatchState(matchId);
          if (rtdbMatch && mountedRef.current) {
            rtdbMatchIdsRef.current.add(matchId);
            setRtdbActiveMatchId(matchId);
            applyIncomingMatchState(rtdbMatch);
          }
          return;
        }
        if (!res.ok || !mountedRef.current) return;
        const data = await safeJson<{ match?: MatchState }>(res);
        if (data?.match && mountedRef.current) {
          applyIncomingMatchState(data.match);
          if (data.match.phase === 'FINISHED') {
            void fetchBootstrap(token);
          }
        }
      } catch {
        // Retry once quietly if a transient fetch interruption occurred (e.g. brief dev server reload)
        if (!isRetry && mountedRef.current && authTokenRef.current === token) {
          setTimeout(() => {
            if (mountedRef.current && authTokenRef.current === token) {
              void syncMatchState(matchId, true);
            }
          }, 800);
        }
      } finally {
        syncInFlightRef.current.delete(matchId);
      }
    },
    [applyIncomingMatchState, fetchBootstrap, isRtdbMatchId]
  );

  useEffect(() => {
    const handleOnline = () => {
      if (wsRef.current?.readyState === WebSocket.OPEN && authTokenRef.current) {
        wsRef.current.send(
          JSON.stringify({ type: 'session:hello', payload: { token: authTokenRef.current } })
        );
      }
      if (activeMatch?.id && activeMatch.phase !== 'FINISHED') {
        void syncMatchState(activeMatch.id);
      }
    };
    window.addEventListener('online', handleOnline);
    return () => window.removeEventListener('online', handleOnline);
  }, [activeMatch?.id, activeMatch?.phase, syncMatchState]);

  useEffect(() => {
    if (activeView !== 'arena' || !authTokenRef.current) return;
    if (activeMatch?.id) {
      void syncMatchState(activeMatch.id);
      return;
    }
    const token = authTokenRef.current;
    const controller = new AbortController();
    void (async () => {
      try {
        const res = await fetch('/api/matches/active', {
          headers: getClubAuthHeaders(token, undefined, userRef.current?.id),
          signal: controller.signal,
        });
        if (!res.ok || !mountedRef.current) return;
        const data = await safeJson<{ match?: MatchState | null }>(res);
        if (data?.match && mountedRef.current) {
          applyIncomingMatchState(data.match);
        }
      } catch {
        // Ignore transient network errors or aborted checks when leaving Arena
      }
    })();
    return () => controller.abort();
  }, [activeView, activeMatch?.id, syncMatchState, applyIncomingMatchState]);

  useEffect(() => {
    let closed = false;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let hadConnected = false;
    let failedInitialAttempts = 0;

    const connect = () => {
      if (closed) return;
      let ws: WebSocket;
      try {
        const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
        ws = new WebSocket(`${protocol}//${window.location.host}/ws`);
      } catch {
        return;
      }
      wsRef.current = ws;

      ws.onopen = () => {
        hadConnected = true;
        failedInitialAttempts = 0;
        ws.send(
          JSON.stringify({
            type: 'session:hello',
            payload: authTokenRef.current ? { token: authTokenRef.current } : {},
          })
        );
        if (adminTokenRef.current) {
          ws.send(
            JSON.stringify({
              type: 'admin:subscribe',
              payload: { token: adminTokenRef.current },
            })
          );
        }
      };

      ws.onmessage = (event) => {
        try {
          const msg = JSON.parse(event.data as string) as { type: string; payload: unknown };
          if (msg.type === 'lobby:state') {
            const p = msg.payload as {
              user: UserProfile;
              config: SystemConfig;
              onlineInTier: UserProfile[];
              tierCounts: Record<number, number>;
            };
            if (userRef.current?.authProvider !== 'google') {
              commitServerUserProfile(p.user);
              if (!hasFirestoreConfigRef.current && p.config) {
                setConfig({
                  ...p.config,
                  stakeTiers: toSafeArray<number>(p.config.stakeTiers),
                });
              }
            }
            setOnlineInTier(toSafeArray<UserProfile>(p.onlineInTier));
            setTierCounts(p.tierCounts && typeof p.tierCounts === 'object' ? p.tierCounts : {});
          } else if (msg.type === 'lobby:public') {
            const p = msg.payload as {
              config: SystemConfig;
              onlineInTier: UserProfile[];
              tierCounts: Record<number, number>;
            };
            if (!hasFirestoreConfigRef.current && p.config) {
              setConfig({
                ...p.config,
                stakeTiers: toSafeArray<number>(p.config.stakeTiers),
              });
            }
            setOnlineInTier(toSafeArray<UserProfile>(p.onlineInTier));
            setTierCounts(p.tierCounts && typeof p.tierCounts === 'object' ? p.tierCounts : {});

            // If Node restarted while Google user is active, re-register WS session seamlessly
            const activeFbProfile = userRef.current;
            if (activeFbProfile?.authProvider === 'google') {
              const now = Date.now();
              if (now - lastServerResyncAtRef.current > 2000) {
                lastServerResyncAtRef.current = now;
                const isAdminSessionFlag = Boolean(
                  activeFbProfile.isAdmin || isFirebaseAdminRef.current
                );
                void (async () => {
                  const firebaseIdToken = auth?.currentUser
                    ? await auth.currentUser.getIdToken().catch(() => undefined)
                    : undefined;
                  const r = await fetch('/api/auth/firebase-sync', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                      user: activeFbProfile,
                      isAdminSession: isAdminSessionFlag,
                      ...(firebaseIdToken ? { firebaseIdToken } : {}),
                    }),
                  });
                  if (!r.ok) return;
                  const syncData = await safeJson<{
                    authToken?: string;
                    adminToken?: string;
                    pendingSmsLogs?: SmsLogRecord[];
                  }>(r);
                  if (!syncData?.authToken || !mountedRef.current) return;
                  setAuthToken(syncData.authToken);
                  authTokenRef.current = syncData.authToken;
                  if (syncData.adminToken) {
                    setAdminToken(syncData.adminToken);
                    adminTokenRef.current = syncData.adminToken;
                  }
                  if (isAdminSessionFlag && Array.isArray(syncData.pendingSmsLogs)) {
                    for (const sms of syncData.pendingSmsLogs) {
                      void ingestAndMatchSmsLogInFirestore({
                        id: sms.id,
                        channel: sms.channel,
                        referenceId: sms.referenceId,
                        amount: sms.amount,
                        rawText: sms.rawText,
                        receivedAt: sms.receivedAt,
                      }).catch(() => {});
                    }
                  }
                  if (wsRef.current?.readyState === WebSocket.OPEN) {
                    wsRef.current.send(
                      JSON.stringify({
                        type: 'session:hello',
                        payload: { token: syncData.authToken },
                      })
                    );
                    if (syncData.adminToken) {
                      wsRef.current.send(
                        JSON.stringify({
                          type: 'admin:subscribe',
                          payload: { token: syncData.adminToken },
                        })
                      );
                    }
                  }
                })().catch(() => {});
              }
            } else if (
              userRef.current?.authProvider === 'telegram' ||
              getTelegramLaunchContext() !== null
            ) {
              const now = Date.now();
              if (now - lastServerResyncAtRef.current > 2000) {
                lastServerResyncAtRef.current = now;
                void performTelegramSignIn(false);
              }
            }
          } else if (msg.type === 'challenge:incoming') {
            const invite = msg.payload as ChallengeInvite;
            setIncomingChallenges((prev) =>
              prev.some((c) => c.id === invite.id) ? prev : [invite, ...prev]
            );
            showToast(
              `${invite.fromUserName} ${copyRef.current.app.challengedYouMid} ${invite.stakeETB} ETB!`
            );
          } else if (msg.type === 'challenge:sent') {
            const invite = msg.payload as ChallengeInvite;
            setSentChallengeIds((prev) => new Set(prev).add(invite.toUserId));
          } else if (msg.type === 'challenge:declined') {
            const invite = msg.payload as ChallengeInvite;
            setSentChallengeIds((prev) => {
              const next = new Set(prev);
              next.delete(invite.toUserId);
              return next;
            });
            showToast(
              `${invite.toUserName} ${copyRef.current.app.declinedPlayRequestSuffix}`,
              'error'
            );
          } else if (msg.type === 'challenge:accepted') {
            const invite = msg.payload as ChallengeInvite;
            setSentChallengeIds((prev) => {
              const next = new Set(prev);
              next.delete(invite.toUserId);
              return next;
            });
          } else if (msg.type === 'table:state') {
            const p = msg.payload as {
              activeTable?: LudoTableRoom | null;
              publicTables?: LudoTableRoom[];
              allPublicTables?: LudoTableRoom[];
              invites?: TableInvite[];
            };
            if ('activeTable' in p) {
              setActiveTable(p.activeTable ?? null);
            }
            const nextTier = userRef.current?.currentTier ?? publicTier;
            if (Array.isArray(p.allPublicTables)) {
              setPublicTables(
                toSafeArray<LudoTableRoom>(p.allPublicTables).filter(
                  (t) => t.stakeETB === nextTier
                )
              );
            } else if (Array.isArray(p.publicTables)) {
              setPublicTables(toSafeArray<LudoTableRoom>(p.publicTables));
            }
            if (Array.isArray(p.invites)) {
              setTableInvites(toSafeArray<TableInvite>(p.invites));
            }
          } else if (msg.type === 'table:invite_incoming') {
            const inv = msg.payload as TableInvite;
            setTableInvites((prev) =>
              prev.some((x) => x.id === inv.id) ? prev : [inv, ...prev]
            );
            showToast(
              `${inv.fromUserName} ${copyRef.current.app.tableInviteIncomingToast} ${inv.playerCount}-${copyRef.current.lobby.playersWord} (${inv.stakeETB} ETB)`
            );
          } else if (msg.type === 'table:invite_declined') {
            const inv = msg.payload as TableInvite;
            showToast(
              `${inv.toUserName} ${copyRef.current.app.tableInviteDeclinedToast}`,
              'error'
            );
          } else if (msg.type === 'table:cancelled') {
            const p = msg.payload as { tableId?: string; reason?: string };
            setActiveTable((prev) => (prev && prev.id === p.tableId ? null : prev));
            showToast(p.reason || copyRef.current.app.tableCancelledToast, 'error');
          } else if (msg.type === 'match:state') {
            const match = msg.payload as MatchState;
            applyIncomingMatchState(match);
            if (match.phase === 'FINISHED' && authTokenRef.current) {
              void fetchBootstrap(authTokenRef.current);
            }
          } else if (msg.type === 'wallet:updated') {
            const p = msg.payload as {
              user?: UserProfile;
              deposits?: DepositRecord[];
              withdrawals?: WithdrawalRequest[];
              ledger?: LedgerEntry[];
              notice?: string;
            };
            if (userRef.current?.authProvider !== 'google') {
              if (p.user) commitServerUserProfile(p.user);
              if (p.deposits) setDeposits(toSafeArray<DepositRecord>(p.deposits));
              if (p.withdrawals) setWithdrawals(toSafeArray<WithdrawalRequest>(p.withdrawals));
              if (p.ledger) setLedger(toSafeArray<LedgerEntry>(p.ledger));
              if (p.notice) showToast(p.notice);
            } else if (p.notice && !p.notice.startsWith('Deposit of ')) {
              showToast(p.notice);
            }
          } else if (msg.type === 'admin:dashboard') {
            const dash = msg.payload as AdminDashboardPayload;
            setLiveActiveMatchesCount(dash.metrics?.activeMatchesCount ?? 0);
            if (!isFirebaseAdminRef.current) {
              setAdminDashboard(dash);
            }
          } else if (msg.type === 'sms:received') {
            const sms = msg.payload as SmsLogRecord;
            if (isFirebaseAdminRef.current) {
              void ingestAndMatchSmsLogInFirestore({
                id: sms.id,
                channel: sms.channel,
                referenceId: sms.referenceId,
                amount: sms.amount,
                rawText: sms.rawText,
                receivedAt: sms.receivedAt,
              }).catch(() => {});
            }
          } else if (msg.type === 'sms:check_pending') {
            void runPendingDepositReconciliation();
          } else if (msg.type === 'toast:error') {
            const p = msg.payload as { message: string };
            showToast(p.message, 'error');
          }
        } catch (err) {
          console.error('WS parse error:', err);
        }
      };

      ws.onclose = () => {
        if (closed) return;
        if (hadConnected) {
          reconnectTimer = setTimeout(connect, 1500);
          return;
        }
        failedInitialAttempts += 1;
        if (failedInitialAttempts <= 3) {
          const backoffMs =
            failedInitialAttempts === 1
              ? 2000
              : failedInitialAttempts === 2
                ? 5000
                : 12000;
          reconnectTimer = setTimeout(connect, backoffMs);
        }
      };
    };

    connect();
    return () => {
      closed = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      wsRef.current?.close();
    };
  }, [fetchBootstrap, performTelegramSignIn, showToast, applyIncomingMatchState]);

  const sendWs = useCallback((type: string, payload: Record<string, unknown>) => {
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type, payload }));
      return true;
    }
    return false;
  }, []);

  const handleAuthenticated = useCallback(
    (auth: AuthResponse) => {
      if (auth.walletCheckpoint) {
        setClubWalletCheckpoint(auth.walletCheckpoint, auth.user.id);
      }
      setAuthToken(auth.authToken);
      authTokenRef.current = auth.authToken;
      commitServerUserProfile(auth.user);
      setLedger(auth.ledger);
      setDeposits(auth.deposits);
      setWithdrawals(auth.withdrawals);
      setActiveMatch(auth.activeMatch ?? null);
      autoOpenedMatchIdRef.current = null;
      setIncomingChallenges([]);
      setSentChallengeIds(new Set());
      setAuthModalOpen(false);

      sendWs('session:hello', { token: auth.authToken });

      if (auth.isAdmin && auth.adminToken && auth.adminDashboard) {
        setAdminToken(auth.adminToken);
        adminTokenRef.current = auth.adminToken;
        setAdminDashboard(auth.adminDashboard);
        sendWs('admin:subscribe', { token: auth.adminToken });
        setActiveView('admin');
        safePushPath('/admin');
        showToast(copyRef.current.app.signedInAdmin);
      } else {
        setAdminToken(null);
        adminTokenRef.current = null;
        setAdminDashboard(null);
        if (activeView === 'admin') {
          setActiveView('lobby');
          safePushPath('/');
        }
        const safeAuthNotifications = toSafeArray<string>(auth.notifications);
        if (safeAuthNotifications.length > 0) {
          showToast(safeAuthNotifications[safeAuthNotifications.length - 1]);
        } else {
          showToast(`${copyRef.current.app.welcomePrefix} ${auth.user.displayName}!`);
        }
      }

      void fetchBootstrap(auth.authToken);
    },
    [activeView, fetchBootstrap, sendWs, showToast]
  );

  const handleAdminAuthenticated = useCallback(
    (payload: AdminLoginPayload) => {
      setAuthToken(payload.authToken);
      authTokenRef.current = payload.authToken;
      setAdminToken(payload.adminToken);
      adminTokenRef.current = payload.adminToken;
      setUser(payload.user);
      setAdminDashboard(payload.dashboard);
      setLedger(payload.ledger);
      setDeposits(payload.deposits);
      setWithdrawals(payload.withdrawals);
      setActiveMatch(payload.activeMatch ?? null);
      sendWs('session:hello', { token: payload.authToken });
      sendWs('admin:subscribe', { token: payload.adminToken });
      showToast(copyRef.current.app.adminVerified);
    },
    [sendWs, showToast]
  );

  const handleLogout = useCallback(async () => {
    const token = authTokenRef.current;
    const admToken = adminTokenRef.current;
    const fbUid =
      firebaseUser?.uid ??
      (databaseBackend === 'rtdb' || userRef.current?.authProvider === 'google'
        ? userRef.current?.id ?? null
        : null);
    if (fbUid && !fbUid.startsWith('usr_admin')) {
      await markLobbyPresenceOffline(fbUid);
    }
    if (firebaseUser) {
      try {
        await signOutFirebase();
      } catch {
        // Ignore sign-out errors
      }
    }
    if (token) {
      try {
        await fetch('/api/auth/logout', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ adminToken: admToken }),
        });
      } catch {
        // Ignore network errors during logout cleanup
      }
    }
    sendWs('session:logout', {});
    explicitGoogleFlowRef.current = false;
    setClubWalletCheckpoint(null);
    adminAutoRedirectedUidRef.current = null;
    setAuthToken(null);
    authTokenRef.current = null;
    setAdminToken(null);
    adminTokenRef.current = null;
    setAdminDashboard(null);
    setPendingGoogleUser(null);
    setIsFirebaseAdmin(false);
    lastSyncedFirebaseKeyRef.current = null;
    commitServerUserProfile(null);
    setActiveMatch(null);
    autoOpenedMatchIdRef.current = null;
    setActiveTable(null);
    setPublicTables([]);
    setTableInvites([]);
    setLedger([]);
    setDeposits([]);
    setWithdrawals([]);
    setIncomingChallenges([]);
    setSentChallengeIds(new Set());
    clearAllSentChallengeWatchers();
    setRtdbActiveMatchId(null);
    if (activeView === 'admin' || activeView === 'arena') {
      setActiveView('lobby');
      safePushPath('/');
    }
    showToast(copyRef.current.app.signedOut);
    void fetchBootstrap(null, publicTier);
  }, [
    activeView,
    clearAllSentChallengeWatchers,
    fetchBootstrap,
    firebaseUser,
    publicTier,
    sendWs,
    showToast,
  ]);

  const handleRollDie = useCallback(
    async (matchId: string) => {
      const currentUser = userRef.current;
      if (!currentUser) {
        openAuthModal('login');
        return;
      }

      const executeRtdbRoll = async () => {
        if (!activeMatch || activeMatch.id !== matchId) return;
        const myColor = findMySeatColor(activeMatch, currentUser.id);
        if (!myColor) return;
        try {
          const committed = await performRealtimeMatchRoll(matchId, myColor);
          if (committed && mountedRef.current) {
            applyIncomingMatchState(committed);
          }
        } catch (err) {
          if (mountedRef.current) {
            showToast(formatFirestoreUserError(err), 'error');
          }
        }
      };

      if (isRtdbMatchId(matchId)) {
        await executeRtdbRoll();
        return;
      }

      const token = authTokenRef.current;
      const wsOpen = wsRef.current?.readyState === WebSocket.OPEN;
      const hasBotSeat = Boolean(
        activeMatch && getActiveSeatOrder(activeMatch).some((c) => Boolean(activeMatch.players[c]?.isBot))
      );

      if (token && wsOpen && !hasBotSeat) {
        try {
          const res = await fetch(`/api/matches/${encodeURIComponent(matchId)}/roll`, {
            method: 'POST',
            headers: getClubAuthHeaders(
              token,
              { 'Content-Type': 'application/json' },
              currentUser.id
            ),
            body: JSON.stringify({}),
          });
          if (res.ok) {
            const data = await safeJson<{ match?: MatchState }>(res);
            if (data?.match) {
              applyIncomingMatchState(data.match);
            }
            return;
          }
          if (res.status === 404) {
            if (databaseBackend === 'rtdb') {
              const rtdbMatch = await fetchRealtimeMatchState(matchId);
              if (rtdbMatch) {
                rtdbMatchIdsRef.current.add(matchId);
                setRtdbActiveMatchId(matchId);
                await executeRtdbRoll();
              }
            }
            return;
          }
        } catch {
          if (sendWs('match:roll', { matchId })) return;
        }
      } else if (token && wsOpen && hasBotSeat) {
        if (sendWs('match:roll', { matchId })) return;
      }

      if (activeMatch && activeMatch.id === matchId) {
        const myColor = findMySeatColor(activeMatch, currentUser.id);
        if (!myColor) return;
        const next = applyClientRoll(activeMatch, myColor);
        if (next) {
          setActiveMatch(next);
          if (!isMatchFreeOrBot(next) && databaseBackend === 'rtdb') {
            rtdbMatchIdsRef.current.add(matchId);
            await executeRtdbRoll();
          }
        }
      }
    },
    [activeMatch, applyIncomingMatchState, isRtdbMatchId, openAuthModal, sendWs, showToast]
  );

  const handleMoveToken = useCallback(
    async (matchId: string, tokenIndex: number) => {
      const currentUser = userRef.current;
      if (!currentUser) {
        openAuthModal('login');
        return;
      }

      const executeRtdbMove = async () => {
        if (!activeMatch || activeMatch.id !== matchId) return;
        const myColor = findMySeatColor(activeMatch, currentUser.id);
        if (!myColor) return;
        try {
          const committed = await performRealtimeMatchMove(matchId, myColor, tokenIndex);
          if (committed && mountedRef.current) {
            applyIncomingMatchState(committed);
          }
        } catch (err) {
          if (mountedRef.current) {
            showToast(formatFirestoreUserError(err), 'error');
          }
        }
      };

      if (isRtdbMatchId(matchId)) {
        await executeRtdbMove();
        return;
      }

      const token = authTokenRef.current;
      const wsOpen = wsRef.current?.readyState === WebSocket.OPEN;
      const hasBotSeat = Boolean(
        activeMatch && getActiveSeatOrder(activeMatch).some((c) => Boolean(activeMatch.players[c]?.isBot))
      );

      if (token && wsOpen && !hasBotSeat) {
        try {
          const res = await fetch(`/api/matches/${encodeURIComponent(matchId)}/move`, {
            method: 'POST',
            headers: getClubAuthHeaders(
              token,
              { 'Content-Type': 'application/json' },
              currentUser.id
            ),
            body: JSON.stringify({ tokenIndex }),
          });
          if (res.ok) {
            const data = await safeJson<{ match?: MatchState }>(res);
            if (data?.match) {
              applyIncomingMatchState(data.match);
              if (data.match.phase === 'FINISHED') {
                void fetchBootstrap(token);
              }
            }
            return;
          }
          if (res.status === 404) {
            if (databaseBackend === 'rtdb') {
              const rtdbMatch = await fetchRealtimeMatchState(matchId);
              if (rtdbMatch) {
                rtdbMatchIdsRef.current.add(matchId);
                setRtdbActiveMatchId(matchId);
                await executeRtdbMove();
              }
            }
            return;
          }
        } catch {
          if (sendWs('match:move', { matchId, tokenIndex })) return;
        }
      } else if (token && wsOpen && hasBotSeat) {
        if (sendWs('match:move', { matchId, tokenIndex })) return;
      }

      if (activeMatch && activeMatch.id === matchId) {
        const myColor = findMySeatColor(activeMatch, currentUser.id);
        if (!myColor) return;
        const next = applyClientMove(activeMatch, myColor, tokenIndex);
        if (next) {
          setActiveMatch(next);
          if (!isMatchFreeOrBot(next) && databaseBackend === 'rtdb') {
            rtdbMatchIdsRef.current.add(matchId);
            await executeRtdbMove();
          }
        }
      }
    },
    [
      activeMatch,
      applyIncomingMatchState,
      fetchBootstrap,
      isRtdbMatchId,
      openAuthModal,
      sendWs,
      showToast,
    ]
  );

  const handleForfeitMatch = useCallback(
    async (matchId: string) => {
      const currentUser = userRef.current;
      if (!currentUser) return;

      const executeRtdbForfeit = async () => {
        if (!activeMatch || activeMatch.id !== matchId) return;
        const myColor = findMySeatColor(activeMatch, currentUser.id);
        if (!myColor) return;
        try {
          const committed = await forfeitRealtimeMatch(matchId, myColor);
          if (committed && mountedRef.current) {
            applyIncomingMatchState(committed);
          }
        } catch (err) {
          if (mountedRef.current) {
            showToast(formatFirestoreUserError(err), 'error');
          }
        }
      };

      if (isRtdbMatchId(matchId)) {
        await executeRtdbForfeit();
        return;
      }

      const token = authTokenRef.current;
      const wsOpen = wsRef.current?.readyState === WebSocket.OPEN;
      const isLocalClientMatch = activeMatch?.id.startsWith('match_local_') ?? false;
      const hasBotSeat = Boolean(
        activeMatch && getActiveSeatOrder(activeMatch).some((c) => Boolean(activeMatch.players[c]?.isBot))
      );

      if (token && wsOpen && hasBotSeat && !isLocalClientMatch) {
        if (sendWs('match:forfeit', { matchId })) return;
      }

      if (token && !isLocalClientMatch) {
        try {
          const res = await fetch(`/api/matches/${encodeURIComponent(matchId)}/forfeit`, {
            method: 'POST',
            headers: getClubAuthHeaders(
              token,
              { 'Content-Type': 'application/json' },
              currentUser.id
            ),
            body: JSON.stringify({}),
          });
          if (res.ok) {
            const data = await safeJson<{
              match?: MatchState;
              user?: UserProfile;
              ledger?: LedgerEntry[];
              walletCheckpoint?: string;
            }>(res);
            if (data?.walletCheckpoint && data.user) {
              setClubWalletCheckpoint(data.walletCheckpoint, data.user.id);
            }
            if (data?.user && userRef.current?.id === data.user.id) {
              commitServerUserProfile(data.user);
            }
            if (Array.isArray(data?.ledger)) {
              setLedger(toSafeArray<LedgerEntry>(data.ledger));
            }
            if (data?.match) {
              applyIncomingMatchState(data.match);
              void fetchBootstrap(token);
            }
            return;
          }
          if (res.status === 404) {
            if (databaseBackend === 'rtdb' && !isLocalClientMatch) {
              const rtdbMatch = await fetchRealtimeMatchState(matchId);
              if (rtdbMatch) {
                rtdbMatchIdsRef.current.add(matchId);
                setRtdbActiveMatchId(matchId);
                await executeRtdbForfeit();
                return;
              }
            }
          }
        } catch {
          if (sendWs('match:forfeit', { matchId })) return;
        }
      }

      if (activeMatch && activeMatch.id === matchId) {
        const myColor = findMySeatColor(activeMatch, currentUser.id);
        if (!myColor) return;
        const next = applyClientForfeit(activeMatch, myColor);
        setActiveMatch(next);
        if (!isMatchFreeOrBot(next) && databaseBackend === 'rtdb') {
          rtdbMatchIdsRef.current.add(matchId);
          await executeRtdbForfeit();
        }
      }
    },
    [activeMatch, applyIncomingMatchState, commitServerUserProfile, fetchBootstrap, isRtdbMatchId, sendWs, showToast]
  );

  const handleUpdateProfileName = async (name: string) => {
    const token = authTokenRef.current;
    const currentUser = userRef.current;
    if (!currentUser) {
      openAuthModal('login');
      return;
    }

    const cleanName = name.trim().slice(0, 60);
    if (cleanName.length < 2) {
      showToast(copyRef.current.app.usernameMinError, 'error');
      return;
    }

    if (currentUser.authProvider === 'google') {
      try {
        await updateUserProfileNameInFirestore(currentUser.id, cleanName);
        if (token) {
          void fetch('/api/users/profile', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({ username: cleanName }),
          }).catch(() => {});
        }
        showToast(`${copyRef.current.app.usernameUpdatedPrefix} ${cleanName}.`);
      } catch (err) {
        showToast(
          err instanceof Error ? err.message : copyRef.current.app.usernameFailed,
          'error'
        );
      }
      return;
    }

    if (!token) {
      openAuthModal('login');
      return;
    }
    const res = await fetch('/api/users/profile', {
      method: 'POST',
      headers: getClubAuthHeaders(
        token,
        { 'Content-Type': 'application/json' },
        currentUser.id
      ),
      body: JSON.stringify({ username: cleanName }),
    });
    const data = (await safeJson<{ user?: UserProfile; error?: string }>(res)) ?? {};
    if (res.ok && data.user) {
      commitServerUserProfile(data.user);
      showToast(`${copyRef.current.app.usernameUpdatedPrefix} ${data.user.displayName}.`);
    } else if (data.error) {
      showToast(data.error, 'error');
    }
  };

  const handleToggleFavorite = useCallback(
    async (target: FavoritePlayerTarget) => {
      const currentUser = userRef.current;
      if (!currentUser) {
        openAuthModal('login');
        return;
      }
      if (
        !target.userId ||
        target.userId === currentUser.id ||
        target.userId === 'bot_club' ||
        target.userId === 'addis_club_bot' ||
        target.userId === 'usr_admin'
      ) {
        return;
      }

      const existing = normalizeFavoriteEntries(currentUser.favorites);
      const alreadySaved = existing.some((f) => f.userId === target.userId);
      const entry = {
        userId: target.userId,
        displayName: target.displayName.trim() || 'Player',
        handle: target.handle.trim() || `@${target.userId.slice(-6)}`,
        ...(target.telegramUsername
          ? { telegramUsername: target.telegramUsername.replace(/^@+/, '') }
          : {}),
        addedAt: Date.now(),
      };
      const optimisticFavorites = alreadySaved
        ? existing.filter((f) => f.userId !== target.userId)
        : normalizeFavoriteEntries([entry, ...existing]);

      commitServerUserProfile({
        ...currentUser,
        favorites: optimisticFavorites,
      });
      showToast(
        alreadySaved
          ? copyRef.current.lobby.removedFavoriteToast
          : copyRef.current.lobby.addedFavoriteToast
      );

      let persistedViaServer = false;
      if (currentUser.authProvider !== 'google') {
        let token = authTokenRef.current;
        if (!token && currentUser.authProvider === 'telegram') {
          await performTelegramSignInRef.current(false);
          token = authTokenRef.current;
        }
        if (token) {
          try {
            const res = await fetch('/api/users/favorites/toggle', {
              method: 'POST',
              headers: getClubAuthHeaders(
                token,
                { 'Content-Type': 'application/json' },
                currentUser.id
              ),
              body: JSON.stringify({
                targetUserId: entry.userId,
                displayName: entry.displayName,
                handle: entry.handle,
                telegramUsername: entry.telegramUsername,
              }),
            });
            const data = await safeJson<{
              user?: UserProfile;
              walletCheckpoint?: string;
            }>(res);
            if (res.ok && data?.user) {
              persistedViaServer = true;
              if (data.walletCheckpoint) {
                setClubWalletCheckpoint(data.walletCheckpoint, data.user.id);
              }
              if (mountedRef.current && userRef.current?.id === data.user.id) {
                commitServerUserProfile(data.user);
              }
            }
          } catch {
            // Fall through to direct Firebase persistence below if configured
          }
        }
      }

      if (!persistedViaServer && isFirebaseConfigured) {
        const nextFavs = await toggleFavoritePlayerRealtime(currentUser.id, entry);
        if (nextFavs && mountedRef.current && userRef.current?.id === currentUser.id) {
          commitServerUserProfile({
            ...userRef.current,
            favorites: nextFavs,
          });
        }
      }
    },
    [commitServerUserProfile, openAuthModal, showToast]
  );

  const handleSearchPlayers = useCallback(
    async (queryText: string): Promise<UserProfile[]> => {
      const clean = queryText.trim();
      if (!clean) return [];

      const callerId = userRef.current?.id;
      const token = authTokenRef.current;

      const [serverRes, rtdbRes] = await Promise.allSettled([
        fetch(`/api/players/search?q=${encodeURIComponent(clean)}`, {
          headers: getClubAuthHeaders(token, {}, callerId),
        }).then((r) => (r.ok ? safeJson<{ players?: UserProfile[] }>(r) : null)),
        isFirebaseConfigured && databaseBackend === 'rtdb'
          ? searchRegisteredPlayersRealtime(clean, callerId)
          : Promise.resolve<UserProfile[]>([]),
      ]);

      const merged = new Map<string, UserProfile>();
      const onlineIdSet = new Set(allOnlinePlayers.map((p) => p.id));

      const addCandidate = (p: UserProfile) => {
        if (
          !p.id ||
          p.id === callerId ||
          p.isBot ||
          p.isAdmin ||
          p.id === 'bot_club' ||
          p.id === 'addis_club_bot' ||
          p.id === 'usr_admin' ||
          p.status !== 'active'
        ) {
          return;
        }
        const prev = merged.get(p.id);
        merged.set(p.id, {
          ...p,
          wins: 0,
          losses: 0,
          matchesPlayed: 0,
          online: Boolean(prev?.online || p.online || onlineIdSet.has(p.id)),
        });
      };

      if (rtdbRes.status === 'fulfilled') {
        for (const p of rtdbRes.value) {
          addCandidate(p);
        }
      }
      if (serverRes.status === 'fulfilled' && Array.isArray(serverRes.value?.players)) {
        for (const p of serverRes.value.players) {
          addCandidate(p);
        }
      }

      return Array.from(merged.values())
        .sort((a, b) => {
          if (a.online !== b.online) return a.online ? -1 : 1;
          return a.displayName.localeCompare(b.displayName);
        })
        .slice(0, 20);
    },
    [allOnlinePlayers]
  );

  const handleRespondChallenge = (challengeId: string, accept: boolean) => {
    const targetInvite = toSafeArray<ChallengeInvite>(incomingChallenges).find(
      (c) => c.id === challengeId
    );
    setIncomingChallenges((prev) =>
      toSafeArray<ChallengeInvite>(prev).filter((c) => c.id !== challengeId)
    );
    if (!challengeId.startsWith('chal_') && sendWs('challenge:respond', { challengeId, accept })) {
      return;
    }

    if (!user || !targetInvite) return;
    if (!accept) {
      void updateChallengeStatusRealtime(user.id, challengeId, 'declined').catch((err) =>
        showToast(formatFirestoreUserError(err), 'error')
      );
      return;
    }
    if (activeMatch && activeMatch.phase !== 'FINISHED') {
      showToast('Finish your current match before accepting a new challenge.', 'error');
      return;
    }
    if (user.balanceETB < targetInvite.stakeETB) {
      showToast(
        `${copyRef.current.app.insufficientBalanceStakePrefix} ${targetInvite.stakeETB} ${copyRef.current.app.insufficientBalanceStakeSuffix}`,
        'error'
      );
      void updateChallengeStatusRealtime(user.id, challengeId, 'declined').catch(() => {});
      return;
    }

    void (async () => {
      try {
        const challengerCheck = await validateChallengeParticipantRealtime(
          targetInvite.fromUserId,
          targetInvite.stakeETB
        );
        if (!mountedRef.current) return;
        if (!challengerCheck.ok) {
          showToast(
            challengerCheck.reason ?? 'Challenger balance is insufficient to start match.',
            'error'
          );
          await updateChallengeStatusRealtime(user.id, challengeId, 'declined').catch(() => {});
          return;
        }
        const match = createClientMatchState({
          redUser: {
            id: targetInvite.fromUserId,
            displayName: challengerCheck.profile?.displayName ?? targetInvite.fromUserName,
          },
          yellowUser: { id: user.id, displayName: user.displayName, isBot: false },
          stakeETB: targetInvite.stakeETB,
          commissionRate: config.commissionRate,
          nowMs: getRealtimeServerNow(),
        });
        rtdbMatchIdsRef.current.add(match.id);
        await saveRealtimeMatchState(match);
        await updateChallengeStatusRealtime(user.id, challengeId, 'accepted', match.id);
        if (!mountedRef.current) return;
        setRtdbActiveMatchId(match.id);
        applyIncomingMatchState(match);
      } catch (err) {
        if (!mountedRef.current) return;
        showToast(formatFirestoreUserError(err), 'error');
      }
    })();
  };

  const fetchTablesState = useCallback(async () => {
    const token = authTokenRef.current;
    const callerId = userRef.current?.id;
    if (!token || !callerId) return;
    try {
      const res = await fetch('/api/tables/state', {
        headers: getClubAuthHeaders(token, undefined, callerId),
      });
      if (!res.ok || !mountedRef.current) return;
      const data = await safeJson<{
        activeTable?: LudoTableRoom | null;
        publicTables?: LudoTableRoom[];
        allPublicTables?: LudoTableRoom[];
        invites?: TableInvite[];
      }>(res);
      if (!data || !mountedRef.current) return;
      if ('activeTable' in data) {
        setActiveTable(data.activeTable ?? null);
      }
      const nextTier = userRef.current?.currentTier ?? publicTier;
      if (Array.isArray(data.allPublicTables)) {
        setPublicTables(
          toSafeArray<LudoTableRoom>(data.allPublicTables).filter(
            (t) => t.stakeETB === nextTier
          )
        );
      } else if (Array.isArray(data.publicTables)) {
        setPublicTables(toSafeArray<LudoTableRoom>(data.publicTables));
      }
      if (Array.isArray(data.invites)) {
        setTableInvites(toSafeArray<TableInvite>(data.invites));
      }
    } catch {
      // Ignore transient poll errors
    }
  }, [publicTier]);

  useEffect(() => {
    if (!user?.id || !authToken) return;
    void fetchTablesState();
  }, [user?.id, authToken, activeLobbyTier, fetchTablesState]);

  useEffect(() => {
    if (!activeTable || !authToken) return;
    if (wsRef.current?.readyState === WebSocket.OPEN) return;
    const timer = setInterval(() => {
      void fetchTablesState();
    }, 3500);
    return () => clearInterval(timer);
  }, [activeTable?.id, authToken, fetchTablesState]);

  const handleQuickJoinTable = useCallback(
    async (playerCount: PlayerCountOption, stakeETB: number) => {
      const currentUser = userRef.current;
      if (!currentUser) {
        openAuthModal('login');
        return;
      }
      if (activeMatch && activeMatch.phase !== 'FINISHED') {
        navigate('arena');
        return;
      }
      if (currentUser.balanceETB < stakeETB) {
        showToast(
          `${copyRef.current.app.insufficientBalanceStakePrefix} ${stakeETB} ${copyRef.current.app.insufficientBalanceStakeSuffix}`,
          'error'
        );
        return;
      }
      let token = authTokenRef.current;
      if (!token && currentUser.authProvider === 'telegram') {
        await performTelegramSignInRef.current(false);
        token = authTokenRef.current;
      }
      if (token) {
        try {
          const res = await fetch('/api/tables/quick-join', {
            method: 'POST',
            headers: getClubAuthHeaders(
              token,
              { 'Content-Type': 'application/json' },
              currentUser.id
            ),
            body: JSON.stringify({ playerCount, stakeETB }),
          });
          const data = await safeJson<{
            activeTable?: LudoTableRoom | null;
            match?: MatchState | null;
            publicTables?: LudoTableRoom[];
            allPublicTables?: LudoTableRoom[];
            error?: string;
          }>(res);
          if (!res.ok) {
            showToast(data?.error || 'Could not join table.', 'error');
            return;
          }
          if (Array.isArray(data?.allPublicTables)) {
            setPublicTables(
              toSafeArray<LudoTableRoom>(data.allPublicTables).filter(
                (t) => t.stakeETB === stakeETB
              )
            );
          } else if (Array.isArray(data?.publicTables)) {
            setPublicTables(toSafeArray<LudoTableRoom>(data.publicTables));
          }
          if (data?.match) {
            setActiveTable(null);
            applyIncomingMatchState(data.match);
            navigate('arena');
            return;
          }
          setActiveTable(data?.activeTable ?? null);
          showToast(
            data?.activeTable &&
              data.activeTable.seats.filter((s) => Boolean(s.userId)).length > 1
              ? copyRef.current.app.tableJoinedToast
              : copyRef.current.app.tableCreatedToast
          );
          return;
        } catch {
          // Fallback to WebSocket
        }
      }
      if (!sendWs('table:quick_join', { playerCount, stakeETB })) {
        showToast(copyRef.current.app.wsDisconnectedBot, 'error');
      }
    },
    [activeMatch, applyIncomingMatchState, navigate, openAuthModal, sendWs, showToast]
  );

  const handleCreatePrivateTable = useCallback(
    async (playerCount: PlayerCountOption, stakeETB: number) => {
      const currentUser = userRef.current;
      if (!currentUser) {
        openAuthModal('login');
        return;
      }
      if (activeMatch && activeMatch.phase !== 'FINISHED') {
        navigate('arena');
        return;
      }
      if (currentUser.balanceETB < stakeETB) {
        showToast(
          `${copyRef.current.app.insufficientBalanceStakePrefix} ${stakeETB} ${copyRef.current.app.insufficientBalanceStakeSuffix}`,
          'error'
        );
        return;
      }
      let token = authTokenRef.current;
      if (!token && currentUser.authProvider === 'telegram') {
        await performTelegramSignInRef.current(false);
        token = authTokenRef.current;
      }
      if (token) {
        try {
          const res = await fetch('/api/tables/private', {
            method: 'POST',
            headers: getClubAuthHeaders(
              token,
              { 'Content-Type': 'application/json' },
              currentUser.id
            ),
            body: JSON.stringify({ playerCount, stakeETB }),
          });
          const data = await safeJson<{
            activeTable?: LudoTableRoom | null;
            error?: string;
          }>(res);
          if (!res.ok) {
            showToast(data?.error || 'Could not create private table.', 'error');
            return;
          }
          setActiveTable(data?.activeTable ?? null);
          showToast(copyRef.current.app.tableCreatedToast);
          return;
        } catch {
          // Fallback to WebSocket
        }
      }
      if (!sendWs('table:create_private', { playerCount, stakeETB })) {
        showToast(copyRef.current.app.wsDisconnectedBot, 'error');
      }
    },
    [activeMatch, navigate, openAuthModal, sendWs, showToast]
  );

  const handleInviteToTable = useCallback(
    async (tableId: string, targetUserId: string) => {
      const currentUser = userRef.current;
      if (!currentUser) {
        openAuthModal('login');
        return;
      }
      let token = authTokenRef.current;
      if (!token && currentUser.authProvider === 'telegram') {
        await performTelegramSignInRef.current(false);
        token = authTokenRef.current;
      }
      if (token) {
        try {
          const res = await fetch(`/api/tables/${encodeURIComponent(tableId)}/invite`, {
            method: 'POST',
            headers: getClubAuthHeaders(
              token,
              { 'Content-Type': 'application/json' },
              currentUser.id
            ),
            body: JSON.stringify({ targetUserId }),
          });
          const data = await safeJson<{
            activeTable?: LudoTableRoom | null;
            error?: string;
          }>(res);
          if (!res.ok) {
            showToast(data?.error || 'Could not invite player.', 'error');
            return;
          }
          if (data?.activeTable) {
            setActiveTable(data.activeTable);
          }
          showToast(copyRef.current.app.tableInviteSentToast);
          return;
        } catch {
          // Fallback to WebSocket
        }
      }
      if (!sendWs('table:invite', { tableId, targetUserId })) {
        showToast(copyRef.current.app.wsDisconnectedBot, 'error');
      }
    },
    [openAuthModal, sendWs, showToast]
  );

  const handleRespondTableInvite = useCallback(
    async (inviteId: string, accept: boolean) => {
      const currentUser = userRef.current;
      setTableInvites((prev) => toSafeArray<TableInvite>(prev).filter((i) => i.id !== inviteId));
      if (!currentUser) {
        openAuthModal('login');
        return;
      }
      if (accept && activeMatch && activeMatch.phase !== 'FINISHED') {
        showToast('Finish your current match before joining a table.', 'error');
        return;
      }
      let token = authTokenRef.current;
      if (!token && currentUser.authProvider === 'telegram') {
        await performTelegramSignInRef.current(false);
        token = authTokenRef.current;
      }
      if (token) {
        try {
          const res = await fetch(
            `/api/tables/invites/${encodeURIComponent(inviteId)}/respond`,
            {
              method: 'POST',
              headers: getClubAuthHeaders(
                token,
                { 'Content-Type': 'application/json' },
                currentUser.id
              ),
              body: JSON.stringify({ accept }),
            }
          );
          const data = await safeJson<{
            activeTable?: LudoTableRoom | null;
            match?: MatchState | null;
            invites?: TableInvite[];
            error?: string;
          }>(res);
          if (!res.ok) {
            showToast(data?.error || 'Could not respond to table invitation.', 'error');
            return;
          }
          if (Array.isArray(data?.invites)) {
            setTableInvites(toSafeArray<TableInvite>(data.invites));
          }
          if (data?.match) {
            setActiveTable(null);
            applyIncomingMatchState(data.match);
            navigate('arena');
            return;
          }
          if (accept) {
            setActiveTable(data?.activeTable ?? null);
            showToast(copyRef.current.app.tableJoinedToast);
          }
          return;
        } catch {
          // Fallback to WebSocket
        }
      }
      if (!sendWs('table:invite_respond', { inviteId, accept })) {
        showToast(copyRef.current.app.wsDisconnectedBot, 'error');
      }
    },
    [activeMatch, applyIncomingMatchState, navigate, openAuthModal, sendWs, showToast]
  );

  const handleLeaveTable = useCallback(
    async (tableId: string) => {
      const currentUser = userRef.current;
      if (!currentUser) return;
      let token = authTokenRef.current;
      if (!token && currentUser.authProvider === 'telegram') {
        await performTelegramSignInRef.current(false);
        token = authTokenRef.current;
      }
      if (token) {
        try {
          const res = await fetch(`/api/tables/${encodeURIComponent(tableId)}/leave`, {
            method: 'POST',
            headers: getClubAuthHeaders(
              token,
              { 'Content-Type': 'application/json' },
              currentUser.id
            ),
            body: JSON.stringify({}),
          });
          const data = await safeJson<{
            activeTable?: LudoTableRoom | null;
            publicTables?: LudoTableRoom[];
          }>(res);
          if (res.ok) {
            setActiveTable(data?.activeTable ?? null);
            if (Array.isArray(data?.publicTables)) {
              setPublicTables(toSafeArray<LudoTableRoom>(data.publicTables));
            }
            showToast(copyRef.current.app.tableLeftToast);
            return;
          }
        } catch {
          // Fallback to WebSocket
        }
      }
      if (sendWs('table:leave', { tableId })) {
        setActiveTable(null);
        showToast(copyRef.current.app.tableLeftToast);
      }
    },
    [sendWs, showToast]
  );

  if (!bootstrapReady) {
    return (
      <div className="flex min-h-[var(--tg-viewport-stable-height,100dvh)] items-center justify-center bg-[#0A110E] text-sm text-[#A3B3AA]">
        {copy.app.loading}
      </div>
    );
  }

  const visibleIncomingChallenges =
    activeView === 'arena' && activeMatch && activeMatch.phase !== 'FINISHED'
      ? []
      : toSafeArray<ChallengeInvite>(incomingChallenges);

  const visibleTableInvites =
    activeView === 'arena' && activeMatch && activeMatch.phase !== 'FINISHED'
      ? []
      : toSafeArray<TableInvite>(tableInvites);

  return (
    <div className="min-h-[var(--tg-viewport-stable-height,100dvh)] bg-[#0A110E] text-[#F3F6F4] pb-[env(safe-area-inset-bottom)]">
      <div className="sticky top-0 z-[100]">
        <Header
          activeView={activeView}
          onNavigate={navigate}
          user={user}
          isAdmin={isAdminSession}
          hasActiveMatch={Boolean(activeMatch && activeMatch.phase !== 'FINISHED')}
          onQuickDeposit={() => {
            if (!user) {
              openAuthModal('login');
              return;
            }
            navigate('wallet');
          }}
          onOpenLogin={() => openAuthModal('login')}
          onLogout={() => {
            void handleLogout();
          }}
        />

        {(visibleIncomingChallenges.length > 0 || visibleTableInvites.length > 0) && (
          <div
            role="region"
            aria-live="polite"
            data-testid="incoming-challenge-banner"
            className="border-b border-[#D4AF37]/60 bg-[#13241D]/95 backdrop-blur-md shadow-lg"
          >
            <div className="mx-auto max-w-[1380px] divide-y divide-white/10 px-3 sm:px-6">
              {visibleIncomingChallenges.map((chg) => {
                const chgEconomics = calculateMatchEconomics(chg.stakeETB, config?.commissionRate);
                return (
                  <div
                    key={chg.id}
                    className="flex flex-wrap items-center justify-between gap-2.5 sm:gap-4 py-2 sm:py-2.5"
                  >
                    <div className="flex items-center gap-2.5 min-w-0 flex-1">
                      <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-[#D4AF37]/50 bg-[#D4AF37]/15 text-[#D4AF37]">
                        <Swords className="h-4 w-4" />
                      </div>
                      <div className="min-w-0">
                        <p className="font-display text-xs sm:text-sm font-bold text-[#F3F6F4] truncate">
                          {copy.lobby.incomingTitle}: {chg.fromUserName}
                        </p>
                        <p className="font-mono text-[11px] sm:text-xs text-[#D4AF37] tabular-nums truncate">
                          {copy.lobby.stakeWord} {chgEconomics.stakeETB} ETB · {copy.lobby.poolWord}{' '}
                          {chgEconomics.poolETB} ETB · {copy.lobby.payoutLabel}{' '}
                          {chgEconomics.winnerPayoutETB} ETB
                        </p>
                      </div>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <button
                        type="button"
                        onClick={() => handleRespondChallenge(chg.id, false)}
                        className="inline-flex min-h-[36px] items-center gap-1 rounded-lg border border-white/15 bg-white/5 px-3 py-1.5 text-xs font-semibold text-[#E5ECE8] hover:bg-white/10 transition-colors cursor-pointer whitespace-nowrap shrink-0"
                      >
                        <X className="h-3.5 w-3.5" />
                        {copy.lobby.decline}
                      </button>
                      <button
                        type="button"
                        onClick={() => handleRespondChallenge(chg.id, true)}
                        className="inline-flex min-h-[36px] items-center gap-1 rounded-lg bg-[#D4AF37] px-3.5 py-1.5 text-xs font-semibold text-[#0A110E] hover:bg-[#E5C158] transition-colors cursor-pointer whitespace-nowrap shrink-0"
                      >
                        <Check className="h-3.5 w-3.5" />
                        {copy.lobby.accept}
                      </button>
                    </div>
                  </div>
                );
              })}

              {visibleTableInvites.map((inv) => {
                const invEconomics = calculateMatchEconomics(
                  inv.stakeETB,
                  config?.commissionRate,
                  inv.playerCount
                );
                return (
                  <div
                    key={inv.id}
                    data-testid={`incoming-table-invite-${inv.id}`}
                    className="flex flex-wrap items-center justify-between gap-2.5 sm:gap-4 py-2 sm:py-2.5"
                  >
                    <div className="flex items-center gap-2.5 min-w-0 flex-1">
                      <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-[#34D399]/50 bg-[#10B981]/15 text-[#6EE7B7]">
                        <Users className="h-4 w-4" />
                      </div>
                      <div className="min-w-0">
                        <p className="font-display text-xs sm:text-sm font-bold text-[#F3F6F4] truncate">
                          {copy.lobby.incomingTableInviteTitle} ({inv.playerCount}{' '}
                          {copy.lobby.playersWord}): {inv.fromUserName}
                        </p>
                        <p className="font-mono text-[11px] sm:text-xs text-[#D4AF37] tabular-nums truncate">
                          {copy.lobby.stakeWord} {invEconomics.stakeETB} ETB · {copy.lobby.poolWord}{' '}
                          {invEconomics.poolETB} ETB · {copy.lobby.payoutLabel}{' '}
                          {invEconomics.winnerPayoutETB} ETB
                        </p>
                      </div>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <button
                        type="button"
                        onClick={() => void handleRespondTableInvite(inv.id, false)}
                        className="inline-flex min-h-[36px] items-center gap-1 rounded-lg border border-white/15 bg-white/5 px-3 py-1.5 text-xs font-semibold text-[#E5ECE8] hover:bg-white/10 transition-colors cursor-pointer whitespace-nowrap shrink-0"
                      >
                        <X className="h-3.5 w-3.5" />
                        {copy.lobby.decline}
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleRespondTableInvite(inv.id, true)}
                        className="inline-flex min-h-[36px] items-center gap-1 rounded-lg bg-[#D4AF37] px-3.5 py-1.5 text-xs font-semibold text-[#0A110E] hover:bg-[#E5C158] transition-colors cursor-pointer whitespace-nowrap shrink-0"
                      >
                        <Check className="h-3.5 w-3.5" />
                        {copy.lobby.joinTableAccept}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>

      {toast && (
        <div className="mx-auto mt-4 max-w-[1380px] px-4 sm:px-6">
          <div
            role="status"
            className={`flex items-center justify-between gap-4 rounded-xl border px-4 py-3 text-xs font-medium ${
              toast.tone === 'error'
                ? 'border-[#DC2626]/40 bg-[#DC2626]/15 text-[#FCA5A5]'
                : 'border-[#D4AF37]/40 bg-[#182922] text-[#F8E7A6]'
            }`}
          >
            <span>{toast.text}</span>
            <button
              type="button"
              onClick={() => setToast(null)}
              className="text-current opacity-75 hover:opacity-100 cursor-pointer shrink-0"
            >
              {copy.app.dismiss}
            </button>
          </div>
        </div>
      )}

      <main>
        {activeView === 'lobby' && (
          <LobbyView
            user={user}
            publicTier={publicTier}
            selectedPlayerCount={selectedPlayerCount}
            config={config}
            onlineInTier={effectiveOnlineInTier}
            allOnlinePlayers={allOnlinePlayers}
            tierCounts={effectiveTierCounts}
            sentChallengeIds={sentChallengeIds}
            favoriteIds={favoriteIds}
            activeTable={activeTable}
            publicTables={publicTables}
            onToggleFavorite={(target) => {
              void handleToggleFavorite(target);
            }}
            onSearchPlayers={handleSearchPlayers}
            onSelectPlayerCount={(count) => {
              setSelectedPlayerCount(count);
            }}
            onQuickJoinTable={(count, stake) => {
              void handleQuickJoinTable(count, stake);
            }}
            onCreatePrivateTable={(count, stake) => {
              void handleCreatePrivateTable(count, stake);
            }}
            onInviteToTable={(tableId, targetUserId) => {
              void handleInviteToTable(tableId, targetUserId);
            }}
            onLeaveTable={(tableId) => {
              void handleLeaveTable(tableId);
            }}
            onSelectTier={(tier) => {
              setPublicTier(tier);
              setUser((prev) => (prev ? { ...prev, currentTier: tier } : prev));
              const wsSent = sendWs('lobby:set_tier', { tier });
              if (user?.id && (databaseBackend === 'rtdb' || user.authProvider === 'google')) {
                void updateUserTierInFirestore(user.id, tier);
              }
              if (!wsSent) {
                void fetchBootstrap(authTokenRef.current, tier);
              }
            }}
            onOpenAuth={openAuthModal}
            onSendChallenge={(toUserId, stakeETB) => {
              if (!user) {
                openAuthModal('login');
                return;
              }
              if (activeMatch && activeMatch.phase !== 'FINISHED') {
                navigate('arena');
                return;
              }
              const targetPlayer =
                effectiveOnlineInTier.find((p) => p.id === toUserId) ??
                allOnlinePlayers.find((p) => p.id === toUserId);
              const preferRtdbMatch = databaseBackend === 'rtdb' && !targetPlayer?.isBot;

              if (!preferRtdbMatch && sendWs('challenge:send', { toUserId, stakeETB })) return;

              if (databaseBackend !== 'rtdb') {
                showToast(copyRef.current.app.wsDisconnectedBot, 'error');
                return;
              }
              if (user.balanceETB < stakeETB) {
                showToast(
                  `${copyRef.current.app.insufficientBalanceStakePrefix} ${stakeETB} ${copyRef.current.app.insufficientBalanceStakeSuffix}`,
                  'error'
                );
                return;
              }
              const invite: ChallengeInvite = {
                id: `chal_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
                fromUserId: user.id,
                fromUserName: user.displayName,
                toUserId,
                toUserName: targetPlayer?.displayName ?? 'Player',
                stakeETB,
                status: 'pending',
                createdAt: Date.now(),
              };
              setSentChallengeIds((prev) => new Set(prev).add(toUserId));

              void (async () => {
                try {
                  const targetCheck = await validateChallengeParticipantRealtime(toUserId, stakeETB);
                  if (!mountedRef.current) return;
                  if (!targetCheck.ok) {
                    setSentChallengeIds((prev) => {
                      const next = new Set(prev);
                      next.delete(toUserId);
                      return next;
                    });
                    showToast(targetCheck.reason ?? 'Unable to challenge player.', 'error');
                    return;
                  }
                  await sendChallengeRealtime(invite);
                  if (!mountedRef.current) return;

                  let expiryTimer: ReturnType<typeof setTimeout> | null = null;
                  const cleanupWatcher = () => {
                    if (expiryTimer) {
                      clearTimeout(expiryTimer);
                      expiryTimer = null;
                    }
                    const existing = sentChallengeUnsubsRef.current.get(invite.id);
                    if (existing) {
                      sentChallengeUnsubsRef.current.delete(invite.id);
                      existing();
                    }
                  };

                  const unsubSent = subscribeSentChallengeRealtime(
                    toUserId,
                    invite.id,
                    (statusData) => {
                      if (!statusData) return;
                      if (statusData.status === 'accepted' && statusData.matchId) {
                        setSentChallengeIds((prev) => {
                          const next = new Set(prev);
                          next.delete(toUserId);
                          return next;
                        });
                        rtdbMatchIdsRef.current.add(statusData.matchId);
                        setRtdbActiveMatchId(statusData.matchId);
                        cleanupWatcher();
                      } else if (statusData.status === 'declined') {
                        setSentChallengeIds((prev) => {
                          const next = new Set(prev);
                          next.delete(toUserId);
                          return next;
                        });
                        showToast(
                          `${invite.toUserName} ${copyRef.current.app.declinedPlayRequestSuffix}`,
                          'error'
                        );
                        cleanupWatcher();
                      }
                    }
                  );

                  sentChallengeUnsubsRef.current.set(invite.id, unsubSent);
                  expiryTimer = setTimeout(() => {
                    setSentChallengeIds((prev) => {
                      const next = new Set(prev);
                      next.delete(toUserId);
                      return next;
                    });
                    cleanupWatcher();
                  }, 125_000);
                } catch (err) {
                  if (!mountedRef.current) return;
                  setSentChallengeIds((prev) => {
                    const next = new Set(prev);
                    next.delete(toUserId);
                    return next;
                  });
                  showToast(formatFirestoreUserError(err), 'error');
                }
              })();
            }}
            onPlayBot={(_stakeETB, playerCount) => {
              if (!user) {
                openAuthModal('login');
                return;
              }
              if (activeMatch && activeMatch.phase !== 'FINISHED') {
                navigate('arena');
                return;
              }
              const count: PlayerCountOption =
                playerCount === 3 || playerCount === 4 ? playerCount : 2;
              if (sendWs('match:start_bot', { stakeETB: 0, playerCount: count })) return;

              const botMatch = createClientBotMatch(user, 0, 0, count);
              applyIncomingMatchState(botMatch);
            }}
            onOpenWalletDeposit={() => {
              if (!user) {
                openAuthModal('login');
                return;
              }
              navigate('wallet');
            }}
          />
        )}

        {activeView === 'arena' && (
          <MatchArena
            match={activeMatch}
            currentUserId={user?.id ?? ''}
            commissionRate={config.commissionRate}
            isRtdbMatch={isRtdbMatchId(activeMatch?.id)}
            favoriteIds={favoriteIds}
            onToggleFavorite={(target) => {
              void handleToggleFavorite(target);
            }}
            onRoll={(matchId) => {
              void handleRollDie(matchId);
            }}
            onMoveToken={(matchId, tokenIndex) => {
              void handleMoveToken(matchId, tokenIndex);
            }}
            onForfeit={(matchId) => {
              void handleForfeitMatch(matchId);
            }}
            onSyncMatch={(matchId) => {
              void syncMatchState(matchId);
            }}
            onBackToLobby={() => {
              if (activeMatch?.phase === 'FINISHED') {
                autoOpenedMatchIdRef.current = null;
                setActiveMatch(null);
                setRtdbActiveMatchId(null);
                if (user) {
                  void clearUserActiveMatch(user.id);
                }
              }
              navigate('lobby');
            }}
          />
        )}

        {activeView === 'wallet' && (
          <WalletView
            user={user}
            authToken={authToken}
            config={config}
            deposits={deposits}
            withdrawals={withdrawals}
            ledger={ledger}
            onRequireAuth={() => openAuthModal('login')}
            onUserUpdated={(nextUser) => {
              commitServerUserProfile(nextUser);
              showToast(copyRef.current.app.payoutUpdated);
            }}
            onDepositQueued={({ deposits: nextDeps, ledger: nextLedger }) => {
              setDeposits(nextDeps);
              setLedger(nextLedger);
            }}
            onWithdrawalCreated={({
              user: nextUser,
              withdrawals: nextWds,
              ledger: nextLedger,
            }) => {
              commitServerUserProfile(nextUser);
              setWithdrawals(nextWds);
              setLedger(nextLedger);
            }}
          />
        )}

        {activeView === 'rules' && <RulesView config={config} />}

        {activeView === 'profile' && (
          <ProfileView
            user={user}
            authToken={authToken}
            favoriteIds={favoriteIds}
            onToggleFavorite={(target) => {
              void handleToggleFavorite(target);
            }}
            onUpdateProfileName={(name) => {
              void handleUpdateProfileName(name);
            }}
            onUserUpdated={(nextUser) => {
              commitServerUserProfile(nextUser);
              showToast(copyRef.current.app.payoutUpdated);
            }}
            onLogout={() => {
              void handleLogout();
            }}
            onBackToLobby={() => navigate('lobby')}
            onRequireAuth={() => openAuthModal('login')}
          />
        )}

        {activeView === 'admin' && (
          <AdminView
            adminToken={adminToken}
            isFirebaseAdmin={isFirebaseAdmin}
            externalAuthError={authFlowError}
            dashboard={adminDashboard}
            hasActiveMatch={Boolean(activeMatch && activeMatch.phase !== 'FINISHED')}
            onReturnToLobby={() => navigate('lobby')}
            onReturnToArena={() => navigate('arena')}
            onAdminAuthenticated={handleAdminAuthenticated}
            onAdminDashboardUpdate={(next) => {
              setAdminDashboard(next);
              if (next?.config) {
                setConfig({
                  ...next.config,
                  stakeTiers: toSafeArray<number>(next.config.stakeTiers),
                });
              }
            }}
            onAdminLogout={() => {
              if (isFirebaseAdmin) {
                void signOutFirebase();
              }
              adminAutoRedirectedUidRef.current = null;
              setAdminToken(null);
              adminTokenRef.current = null;
              setIsFirebaseAdmin(false);
              setAdminDashboard(null);
              navigate('lobby');
            }}
          />
        )}
      </main>

      <AuthModal
        open={authModalOpen}
        initialMode={authModalMode}
        pendingGoogleUser={pendingGoogleUser}
        externalError={authFlowError}
        onClearExternalError={() => setAuthFlowError(null)}
        onClose={() => setAuthModalOpen(false)}
        onAuthenticated={handleAuthenticated}
        onRetryTelegramAuth={() => performTelegramSignIn(true)}
        onGoogleProfileCompleted={(profile) => {
          setPendingGoogleUser(null);
          setAuthFlowError(null);
          const effectiveAdmin = Boolean(
            isDesignatedAdminAccount(profile) || profile.isAdmin
          );
          const normalizedProfile = effectiveAdmin && !profile.isAdmin ? { ...profile, isAdmin: true } : profile;
          explicitGoogleFlowRef.current = true;
          commitServerUserProfile(normalizedProfile);
          if (effectiveAdmin) {
            setIsFirebaseAdmin(true);
            setActiveView('admin');
            safePushPath('/admin');
            showToast(copyRef.current.app.signedInAdmin);
          } else {
            showToast(
              `${copyRef.current.app.welcomePrefix} ${normalizedProfile.displayName}! ${copyRef.current.app.welcomeStarterSuffix}`
            );
          }
        }}
      />
    </div>
  );
}
