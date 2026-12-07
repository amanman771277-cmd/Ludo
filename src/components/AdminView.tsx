import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ShieldCheck,
  Eye,
  Check,
  X,
  Plus,
  Trash2,
  LogOut,
  Users,
  Wallet,
  Clock,
  TrendingUp,
  Search,
  ArrowUpDown,
  ArrowUp,
  ArrowDown,
  BellRing,
  MessageSquareText,
  ArrowLeft,
  Gamepad2,
} from 'lucide-react';
import { useI18n } from '../i18n/LanguageContext';
import { isFirebaseConfigured } from '../firebase';
import {
  adminReviewDepositInFirestore,
  adminReviewWithdrawalInFirestore,
  adminUpdateSystemConfigInFirestore,
  adminUpdateUserInFirestore,
  ingestAndMatchSmsLogInFirestore,
  prewarmGoogleOneTap,
  renderGoogleOneTapButton,
  signInWithGoogleOneTap,
} from '../services/firestoreService';
import { toSafeArray } from '../services/dbMappers';
import { isTelegramWebView } from '../services/telegramWebApp';
import { safeJson } from '../utils/safeFetch';
import {
  getCommissionPercent,
  getMatchCommissionPercent,
  sanitizeCommissionRate,
} from '../shared/feeCalculator';
import type {
  AdminDashboardPayload,
  DepositAuditLogEntry,
  DepositRecord,
  LedgerEntry,
  MatchState,
  SmsLogRecord,
  UserProfile,
  WithdrawalRequest,
} from '../shared/types';

export interface AdminLoginPayload {
  authToken: string;
  adminToken: string;
  user: UserProfile;
  dashboard: AdminDashboardPayload;
  ledger: LedgerEntry[];
  deposits: DepositRecord[];
  withdrawals: WithdrawalRequest[];
  activeMatch: MatchState | null;
}

interface AdminViewProps {
  adminToken: string | null;
  isFirebaseAdmin?: boolean;
  externalAuthError?: string | null;
  dashboard: AdminDashboardPayload | null;
  hasActiveMatch?: boolean;
  onReturnToLobby?: () => void;
  onReturnToArena?: () => void;
  onAdminAuthenticated: (payload: AdminLoginPayload) => void;
  onAdminDashboardUpdate: (dashboard: AdminDashboardPayload) => void;
  onAdminLogout: () => void;
}

type AdminTab = 'overview' | 'users' | 'deposits' | 'withdrawals' | 'sms' | 'controls';
type DepositSortField = 'createdAt' | 'amount';
type SortDirection = 'desc' | 'asc';

interface DepositToast {
  id: string;
  userName: string;
  userPhone?: string;
  amountETB: number;
  transactionCode: string;
  createdAt: number;
}

export function AdminView({
  adminToken,
  isFirebaseAdmin = false,
  externalAuthError = null,
  dashboard,
  hasActiveMatch = false,
  onReturnToLobby,
  onReturnToArena,
  onAdminAuthenticated,
  onAdminDashboardUpdate,
  onAdminLogout,
}: AdminViewProps) {
  const { copy, tStatus, tChannel, tDynamic } = useI18n();
  const [phoneNumber, setPhoneNumber] = useState('');
  const [password, setPassword] = useState('');
  const [authError, setAuthError] = useState<string | null>(null);
  const [authLoading, setAuthLoading] = useState(false);
  const [busyActionKey, setBusyActionKey] = useState<string | null>(null);
  const [savingConfig, setSavingConfig] = useState(false);
  const [showGisButtonFallback, setShowGisButtonFallback] = useState(false);
  const gisButtonContainerRef = useRef<HTMLDivElement | null>(null);

  const safeDashboardDeposits = useMemo(
    () => toSafeArray<DepositRecord>(dashboard?.deposits),
    [dashboard?.deposits]
  );
  const safeDashboardWithdrawals = toSafeArray<WithdrawalRequest>(dashboard?.withdrawals);
  const safeDashboardUsers = toSafeArray<UserProfile>(dashboard?.users);
  const safeDashboardSmsLogs = toSafeArray<SmsLogRecord>(
    dashboard?.smsLogs
  );
  const safeDashboardRecentMatches = toSafeArray<
    AdminDashboardPayload['recentMatches'][number]
  >(dashboard?.recentMatches);
  const safeDashboardAuditLogs = toSafeArray<DepositAuditLogEntry>(
    dashboard?.depositAuditLogs
  );
  const safeStakeTiers = toSafeArray<number>(dashboard?.config?.stakeTiers);

  const [tab, setTab] = useState<AdminTab>('overview');
  const [userSearch, setUserSearch] = useState('');
  const [depositSearch, setDepositSearch] = useState('');
  const [depositSortField, setDepositSortField] = useState<DepositSortField>('createdAt');
  const [depositSortDir, setDepositSortDir] = useState<SortDirection>('desc');
  const [depositToasts, setDepositToasts] = useState<DepositToast[]>([]);
  const seenDepositIdsRef = useRef<Set<string> | null>(null);

  const [inspectScreenshot, setInspectScreenshot] = useState<{
    id: string;
    url: string;
    txCode: string;
    userName: string;
    userPhone?: string;
    amount: number;
    status: string;
    createdAt: number;
    provider?: string;
  } | null>(null);
  const [rejectNoteDraft, setRejectNoteDraft] = useState('');
  const [actionMessage, setActionMessage] = useState<string | null>(null);

  const [newTierInput, setNewTierInput] = useState('2500');
  const [minDepositDraft, setMinDepositDraft] = useState('100');
  const [maxDepositDraft, setMaxDepositDraft] = useState('50000');
  const [commissionDraft, setCommissionDraft] = useState('5');
  const [customBalanceDrafts, setCustomBalanceDrafts] = useState<Record<string, string>>({});

  const [smsChannel, setSmsChannel] = useState('Telebirr');
  const [smsRefInput, setSmsRefInput] = useState('');
  const [smsAmountInput, setSmsAmountInput] = useState('');
  const [smsRawInput, setSmsRawInput] = useState('');
  const [submittingSms, setSubmittingSms] = useState(false);

  const activeCommissionPct = getCommissionPercent(dashboard?.config?.commissionRate ?? 0.05);

  useEffect(() => {
    if (!dashboard) return;
    setMinDepositDraft(String(dashboard.config.minDepositETB));
    setMaxDepositDraft(String(dashboard.config.maxDepositETB));
    setCommissionDraft(String(getCommissionPercent(dashboard.config.commissionRate)));
  }, [
    dashboard?.config?.minDepositETB,
    dashboard?.config?.maxDepositETB,
    dashboard?.config?.commissionRate,
  ]);

  useEffect(() => {
    if ((!adminToken && !isFirebaseAdmin) || !dashboard) {
      seenDepositIdsRef.current = null;
      setDepositToasts([]);
      return;
    }

    const currentIds = new Set(safeDashboardDeposits.map((d) => d.id));
    if (seenDepositIdsRef.current === null) {
      seenDepositIdsRef.current = currentIds;
      return;
    }

    const newlyUploaded = safeDashboardDeposits.filter(
      (d) => !seenDepositIdsRef.current!.has(d.id) && d.status === 'Pending Review'
    );
    seenDepositIdsRef.current = currentIds;

    if (newlyUploaded.length > 0) {
      const additions: DepositToast[] = newlyUploaded.map((d) => ({
        id: d.id,
        userName: d.userName,
        userPhone: d.userPhone,
        amountETB: d.requestedAmountETB,
        transactionCode: d.transactionCode,
        createdAt: d.createdAt,
      }));
      setDepositToasts((prev) => {
        const existingIds = new Set(prev.map((t) => t.id));
        const uniqueNew = additions.filter((a) => !existingIds.has(a.id));
        return [...uniqueNew, ...prev].slice(0, 4);
      });
    }
  }, [adminToken, isFirebaseAdmin, dashboard, safeDashboardDeposits]);

  useEffect(() => {
    if (depositToasts.length === 0) return;
    const timer = setTimeout(() => {
      setDepositToasts((prev) => prev.slice(0, -1));
    }, 8000);
    return () => clearTimeout(timer);
  }, [depositToasts]);

  const toggleDepositSort = (field: DepositSortField) => {
    if (depositSortField === field) {
      setDepositSortDir((prev) => (prev === 'desc' ? 'asc' : 'desc'));
    } else {
      setDepositSortField(field);
      setDepositSortDir('desc');
    }
  };

  const filteredSortedDeposits = useMemo(() => {
    const list = safeDashboardDeposits;
    const rawQuery = depositSearch.trim().toLowerCase();
    const digitsQuery = rawQuery.replace(/\D/g, '');

    const filtered = rawQuery
      ? list.filter((dep) => {
          const refMatch = dep.transactionCode.toLowerCase().includes(rawQuery);
          const nameMatch = dep.userName.toLowerCase().includes(rawQuery);
          const phoneRaw = (dep.userPhone ?? '').toLowerCase();
          const phoneMatch = phoneRaw.includes(rawQuery);
          const phoneDigitsMatch =
            digitsQuery.length >= 2 && phoneRaw.replace(/\D/g, '').includes(digitsQuery);
          return refMatch || nameMatch || phoneMatch || phoneDigitsMatch;
        })
      : list;

    return [...filtered].sort((a, b) => {
      const valA = depositSortField === 'amount' ? a.requestedAmountETB : a.createdAt;
      const valB = depositSortField === 'amount' ? b.requestedAmountETB : b.createdAt;
      if (valA === valB) return b.createdAt - a.createdAt;
      return depositSortDir === 'desc' ? valB - valA : valA - valB;
    });
  }, [safeDashboardDeposits, depositSearch, depositSortField, depositSortDir]);

  const nonBotUsers = useMemo(
    () =>
      safeDashboardUsers.filter(
        (u) => !u.isBot && !u.isAdmin && u.id !== 'bot_club' && u.id !== 'usr_admin'
      ),
    [safeDashboardUsers]
  );

  const userDirectoryStats = useMemo(() => {
    let telegramCount = 0;
    let localCount = 0;
    let googleCount = 0;
    let onlineCount = 0;
    for (const u of nonBotUsers) {
      if (u.online) onlineCount += 1;
      const isTg = u.authProvider === 'telegram' || Boolean(u.telegramId);
      if (isTg) {
        telegramCount += 1;
      } else if (u.authProvider === 'google') {
        googleCount += 1;
      } else {
        localCount += 1;
      }
    }
    return {
      total: nonBotUsers.length,
      onlineCount,
      telegramCount,
      localCount,
      googleCount,
    };
  }, [nonBotUsers]);

  const filteredSortedUsers = useMemo(() => {
    const rawQuery = userSearch.trim().toLowerCase();
    const filtered = rawQuery
      ? nonBotUsers.filter((u) => {
          const haystacks = [
            u.displayName,
            u.handle,
            u.telegramUsername ? `@${u.telegramUsername.replace(/^@/, '')}` : '',
            u.telegramId,
            u.phoneNumber,
            u.email,
            u.id,
          ];
          return haystacks.some((val) => val && val.toLowerCase().includes(rawQuery));
        })
      : nonBotUsers;

    return [...filtered].sort((a, b) => {
      if (Boolean(a.online) !== Boolean(b.online)) {
        return a.online ? -1 : 1;
      }
      if (b.balanceETB !== a.balanceETB) {
        return b.balanceETB - a.balanceETB;
      }
      const gamesA = Number(a.matchesPlayed) || 0;
      const gamesB = Number(b.matchesPlayed) || 0;
      if (gamesB !== gamesA) {
        return gamesB - gamesA;
      }
      return (a.displayName || '').localeCompare(b.displayName || '');
    });
  }, [nonBotUsers, userSearch]);

  const handleAuthSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError(null);
    setAuthLoading(true);
    try {
      const authRes = await fetch('/api/admin/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          phoneNumber: phoneNumber.trim(),
          password,
        }),
      });
      const authData =
        (await safeJson<Partial<AdminLoginPayload> & { error?: string }>(authRes)) ?? {};
      if (!authRes.ok || !authData.adminToken || !authData.authToken || !authData.user || !authData.dashboard) {
        setAuthError(authData.error ? tDynamic(authData.error) : copy.admin.errAuthFailed);
        return;
      }

      setPassword('');
      onAdminAuthenticated(authData as AdminLoginPayload);
    } catch {
      setAuthError(copy.admin.errNetwork);
    } finally {
      setAuthLoading(false);
    }
  };

  const isAdminSignedIn = Boolean(adminToken || isFirebaseAdmin);

  useEffect(() => {
    if (!isAdminSignedIn && isFirebaseConfigured && !isTelegramWebView()) {
      void prewarmGoogleOneTap();
    }
  }, [isAdminSignedIn]);

  useEffect(() => {
    if (isAdminSignedIn || !showGisButtonFallback || !isFirebaseConfigured || isTelegramWebView()) {
      return;
    }
    const el = gisButtonContainerRef.current;
    if (!el) return;
    void renderGoogleOneTapButton(
      el,
      () => {
        setAuthError(null);
        setAuthLoading(false);
      },
      (msg) => {
        setAuthError(tDynamic(msg));
        setAuthLoading(false);
      }
    );
  }, [isAdminSignedIn, showGisButtonFallback, tDynamic]);

  const handleGoogleAdminSignIn = async () => {
    setAuthError(null);
    setAuthLoading(true);
    try {
      const res = await signInWithGoogleOneTap();
      if (res.cancelled) {
        setShowGisButtonFallback(true);
      }
      // App.tsx handles Firebase admin detection and populates dashboard
    } catch (err) {
      const msg = err instanceof Error ? tDynamic(err.message) : copy.admin.errGoogleFailed;
      setAuthError(msg);
      setShowGisButtonFallback(true);
    } finally {
      setAuthLoading(false);
    }
  };

  const reviewDeposit = async (id: string, action: 'approve' | 'reject', note?: string) => {
    if ((!adminToken && !isFirebaseAdmin) || busyActionKey === `dep:${id}`) return;
    setActionMessage(null);
    setBusyActionKey(`dep:${id}`);
    try {
      if (isFirebaseAdmin) {
        await adminReviewDepositInFirestore(id, action, note);
        setInspectScreenshot((prev) =>
          prev && prev.id === id
            ? { ...prev, status: action === 'approve' ? 'Verified' : 'Rejected' }
            : prev
        );
        setRejectNoteDraft('');
        setActionMessage(
          action === 'approve'
            ? copy.admin.depositApprovedMsg
            : copy.admin.depositRejectedMsg
        );
        return;
      }

      const res = await fetch(`/api/admin/deposits/${id}/review`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({ action, note }),
      });
      const data =
        (await safeJson<{ dashboard?: AdminDashboardPayload; error?: string }>(res)) ?? {};
      if (res.ok && data.dashboard) {
        onAdminDashboardUpdate(data.dashboard);
        setInspectScreenshot((prev) =>
          prev && prev.id === id
            ? { ...prev, status: action === 'approve' ? 'Verified' : 'Rejected' }
            : prev
        );
        setRejectNoteDraft('');
        setActionMessage(
          action === 'approve'
            ? copy.admin.depositApprovedMsg
            : copy.admin.depositRejectedMsg
        );
      } else {
        setActionMessage(data.error ? tDynamic(data.error) : copy.admin.depositFailedMsg);
      }
    } catch (err) {
      setActionMessage(err instanceof Error ? tDynamic(err.message) : copy.admin.depositFailedMsg);
    } finally {
      setBusyActionKey((prev) => (prev === `dep:${id}` ? null : prev));
    }
  };

  const reviewWithdrawal = async (id: string, action: 'approve' | 'reject') => {
    if ((!adminToken && !isFirebaseAdmin) || busyActionKey === `wd:${id}`) return;
    setActionMessage(null);
    setBusyActionKey(`wd:${id}`);
    try {
      if (isFirebaseAdmin) {
        await adminReviewWithdrawalInFirestore(id, action);
        setActionMessage(
          action === 'approve'
            ? copy.admin.withdrawalSentMsg
            : copy.admin.withdrawalRejectedMsg
        );
        return;
      }

      const res = await fetch(`/api/admin/withdrawals/${id}/review`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({ action }),
      });
      const data =
        (await safeJson<{ dashboard?: AdminDashboardPayload; error?: string }>(res)) ?? {};
      if (res.ok && data.dashboard) {
        onAdminDashboardUpdate(data.dashboard);
        setActionMessage(
          action === 'approve'
            ? copy.admin.withdrawalSentMsg
            : copy.admin.withdrawalRejectedMsg
        );
      } else {
        setActionMessage(data.error ? tDynamic(data.error) : copy.admin.withdrawalFailedMsg);
      }
    } catch (err) {
      setActionMessage(
        err instanceof Error ? tDynamic(err.message) : copy.admin.withdrawalFailedMsg
      );
    } finally {
      setBusyActionKey((prev) => (prev === `wd:${id}` ? null : prev));
    }
  };

  const saveSystemConfig = async (nextTiers?: number[]) => {
    if ((!adminToken && !isFirebaseAdmin) || !dashboard || savingConfig) return;
    setActionMessage(null);
    setSavingConfig(true);
    try {
      const cleanedTiers = Array.from(
        new Set(
          toSafeArray<number>(nextTiers ?? safeStakeTiers)
            .map((n) => Math.round(Number(n)))
            .filter((n) => Number.isFinite(n) && n >= 100 && n <= 100000)
        )
      ).sort((a, b) => a - b);
      const minDep = Math.max(10, Math.round(Number(minDepositDraft) || 100));
      const maxDep = Math.max(minDep, Math.round(Number(maxDepositDraft) || 50000));
      const parsedComm = Number(commissionDraft);
      const comm =
        commissionDraft.trim() === '' || !Number.isFinite(parsedComm)
          ? dashboard.config.commissionRate
          : sanitizeCommissionRate(parsedComm / 100);
      const finalTiers = cleanedTiers.length > 0 ? cleanedTiers : safeStakeTiers;

      if (isFirebaseAdmin) {
        await adminUpdateSystemConfigInFirestore({
          stakeTiers: finalTiers,
          minDepositETB: minDep,
          maxDepositETB: maxDep,
          commissionRate: comm,
        });
        if (adminToken) {
          void fetch('/api/admin/config', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${adminToken}`,
            },
            body: JSON.stringify({
              stakeTiers: finalTiers,
              minDepositETB: minDep,
              maxDepositETB: maxDep,
              commissionRate: comm,
            }),
          })
            .then((r) => (r.ok ? safeJson<{ dashboard?: AdminDashboardPayload }>(r) : null))
            .then((d: { dashboard?: AdminDashboardPayload } | null) => {
              if (d?.dashboard) onAdminDashboardUpdate(d.dashboard);
            })
            .catch(() => {});
        }
        setActionMessage(copy.admin.configSavedMsg);
        return;
      }

      const res = await fetch('/api/admin/config', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({
          stakeTiers: finalTiers,
          minDepositETB: minDep,
          maxDepositETB: maxDep,
          commissionRate: comm,
        }),
      });
      const data =
        (await safeJson<{ dashboard?: AdminDashboardPayload; error?: string }>(res)) ?? {};
      if (res.ok && data.dashboard) {
        onAdminDashboardUpdate(data.dashboard);
        setActionMessage(copy.admin.configSavedMsg);
      } else {
        setActionMessage(data.error ? tDynamic(data.error) : copy.admin.smsFailedMsg);
      }
    } catch (err) {
      setActionMessage(err instanceof Error ? tDynamic(err.message) : copy.admin.smsFailedMsg);
    } finally {
      setSavingConfig(false);
    }
  };

  const updateUser = async (
    userId: string,
    payload: { balanceDelta?: number; status?: 'active' | 'suspended'; clearCooldown?: boolean }
  ): Promise<boolean> => {
    if ((!adminToken && !isFirebaseAdmin) || busyActionKey === `usr:${userId}`) return false;
    setActionMessage(null);
    setBusyActionKey(`usr:${userId}`);
    try {
      if (isFirebaseAdmin) {
        await adminUpdateUserInFirestore(userId, payload);
        setActionMessage(copy.admin.userUpdatedMsg);
        return true;
      }

      const res = await fetch(`/api/admin/users/${userId}/update`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify(payload),
      });
      const data =
        (await safeJson<{ dashboard?: AdminDashboardPayload; error?: string }>(res)) ?? {};
      if (res.ok && data.dashboard) {
        onAdminDashboardUpdate(data.dashboard);
        setActionMessage(copy.admin.userUpdatedMsg);
        return true;
      } else {
        setActionMessage(data.error ? tDynamic(data.error) : copy.admin.smsFailedMsg);
        return false;
      }
    } catch (err) {
      setActionMessage(err instanceof Error ? tDynamic(err.message) : copy.admin.smsFailedMsg);
      return false;
    } finally {
      setBusyActionKey((prev) => (prev === `usr:${userId}` ? null : prev));
    }
  };

  const handleCustomBalanceAdjust = async (userId: string, sign: 1 | -1) => {
    const raw = (customBalanceDrafts[userId] ?? '').trim();
    const parsed = Number(raw);
    if (!raw || !Number.isFinite(parsed) || parsed <= 0 || parsed > 1_000_000) {
      setActionMessage(copy.admin.invalidCustomAmount);
      return;
    }
    const amount = Math.round(parsed * 100) / 100;
    const ok = await updateUser(userId, { balanceDelta: sign * amount });
    if (ok) {
      setCustomBalanceDrafts((prev) => {
        const next = { ...prev };
        delete next[userId];
        return next;
      });
    }
  };

  const handleIngestSms = async (e: React.FormEvent) => {
    e.preventDefault();
    setActionMessage(null);
    setSubmittingSms(true);
    try {
      const refId = smsRefInput.trim().toUpperCase();
      const amountNum = Number(smsAmountInput) || 0;
      const rawText =
        smsRawInput.trim() ||
        `${smsChannel} transfer confirmed. Amount ${amountNum} ETB. Ref: ${refId}`;

      if (isFirebaseAdmin) {
        const res = await ingestAndMatchSmsLogInFirestore({
          channel: smsChannel,
          referenceId: refId,
          amount: amountNum,
          rawText,
        });
        setSmsRefInput('');
        setSmsAmountInput('');
        setSmsRawInput('');
        if (res.duplicate) {
          setActionMessage(`${copy.admin.smsDuplicateBlocked} (${res.smsLog.referenceId}).`);
        } else if (res.matchedDepositId) {
          setActionMessage(`${copy.admin.smsMatchSuccess} (${res.smsLog.referenceId}).`);
        } else if (res.mismatchReason) {
          setActionMessage(`${copy.admin.smsMismatchPrefix} ${tDynamic(res.mismatchReason)}`);
        } else {
          setActionMessage(`${copy.admin.smsLoggedNoMatch} (${res.smsLog.referenceId})`);
        }
        return;
      }

      if (!adminToken) return;
      const res = await fetch('/api/admin/sms/simulate', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({
          channel: smsChannel,
          referenceId: refId,
          amount: amountNum,
          rawText,
        }),
      });
      const data =
        (await safeJson<{
          dashboard?: AdminDashboardPayload;
          matchedDepositId?: string | null;
          duplicate?: boolean;
          mismatchReason?: string;
          error?: string;
        }>(res)) ?? {};
      if (res.ok && data.dashboard) {
        onAdminDashboardUpdate(data.dashboard);
        setSmsRefInput('');
        setSmsAmountInput('');
        setSmsRawInput('');
        if (data.duplicate) {
          setActionMessage(`${copy.admin.smsDuplicateBlocked} (${refId}).`);
        } else if (data.matchedDepositId) {
          setActionMessage(`${copy.admin.smsMatchSuccess} (${refId}).`);
        } else if (data.mismatchReason) {
          setActionMessage(`${copy.admin.smsMismatchPrefix} ${tDynamic(data.mismatchReason)}`);
        } else {
          setActionMessage(`${copy.admin.smsLoggedNoMatch} (${refId})`);
        }
      } else {
        setActionMessage(data.error ? tDynamic(data.error) : copy.admin.smsFailedMsg);
      }
    } catch (err) {
      setActionMessage(err instanceof Error ? tDynamic(err.message) : copy.admin.smsFailedMsg);
    } finally {
      setSubmittingSms(false);
    }
  };

  if ((!adminToken && !isFirebaseAdmin) || !dashboard) {
    return (
      <section className="mx-auto max-w-[480px] px-4 sm:px-6 py-12 sm:py-16">
        <div className="rounded-2xl border border-[#D4AF37]/30 bg-[#13201A] p-6 sm:p-8">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2.5 text-[#D4AF37]">
              <ShieldCheck className="h-5 w-5 shrink-0" />
              <h1 className="font-display text-xl font-bold text-[#F3F6F4]">
                {copy.admin.loginTitle}
              </h1>
            </div>
            {onReturnToLobby && (
              <button
                type="button"
                onClick={onReturnToLobby}
                className="inline-flex items-center gap-1 rounded-lg border border-white/15 px-2.5 py-1 text-xs text-[#CBD5CF] hover:text-white transition-colors cursor-pointer"
              >
                <ArrowLeft className="h-3.5 w-3.5" />
                <span>{copy.admin.returnLobby}</span>
              </button>
            )}
          </div>
          <p className="mt-2 text-xs leading-relaxed text-[#A3B3AA]">
            {copy.admin.loginSubtitle}
          </p>

          {isFirebaseConfigured && (
            <div className="mt-5 space-y-3">
              <button
                type="button"
                disabled={authLoading}
                onClick={handleGoogleAdminSignIn}
                className="flex w-full items-center justify-center gap-2 rounded-lg border border-[#D4AF37]/40 bg-[#182922] px-4 py-2.5 text-xs font-semibold text-[#F8E7A6] hover:bg-[#1E352B] disabled:opacity-50 transition-colors cursor-pointer"
              >
                <ShieldCheck className="h-4 w-4 text-[#D4AF37]" />
                <span>{authLoading ? copy.admin.signingIn : copy.admin.signInGoogleAdmin}</span>
              </button>
              {showGisButtonFallback && (
                <div
                  ref={gisButtonContainerRef}
                  data-testid="admin-google-gis-button-fallback"
                  className="flex min-h-[44px] w-full items-center justify-center overflow-hidden rounded-lg border border-white/10 bg-[#0E1814] py-1"
                />
              )}
              <div className="flex items-center gap-3 text-[11px] text-[#73857C]">
                <span className="h-px flex-1 bg-white/10" />
                <span>{copy.admin.orOperatorLogin}</span>
                <span className="h-px flex-1 bg-white/10" />
              </div>
            </div>
          )}

          <form onSubmit={handleAuthSubmit} className="mt-4 space-y-4">
            <div>
              <label className="block text-xs font-medium text-[#CBD5CF]">
                {copy.admin.phoneLabel}
              </label>
              <input
                type="tel"
                required
                value={phoneNumber}
                onChange={(e) => setPhoneNumber(e.target.value)}
                placeholder={copy.admin.phonePlaceholder}
                className="mt-1.5 w-full rounded-lg border border-white/15 bg-[#0E1814] px-3.5 py-2.5 font-mono text-sm text-[#F3F6F4] focus:border-[#D4AF37] focus:outline-none"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-[#CBD5CF]">
                {copy.admin.passwordLabel}
              </label>
              <input
                type="password"
                minLength={6}
                required
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder={copy.admin.passwordPlaceholder}
                className="mt-1.5 w-full rounded-lg border border-white/15 bg-[#0E1814] px-3.5 py-2.5 text-sm text-[#F3F6F4] focus:border-[#D4AF37] focus:outline-none"
              />
            </div>

            {(authError || externalAuthError) && (
              <p role="alert" className="rounded-lg border border-[#DC2626]/40 bg-[#DC2626]/10 px-3 py-2 text-xs text-[#FCA5A5]">
                {authError || (externalAuthError ? tDynamic(externalAuthError) : '')}
              </p>
            )}

            <button
              type="submit"
              disabled={authLoading}
              className="w-full rounded-lg bg-[#D4AF37] px-4 py-2.5 text-sm font-semibold text-[#0A110E] hover:bg-[#E5C158] disabled:opacity-50 transition-colors cursor-pointer"
            >
              {authLoading ? copy.admin.verifying : copy.admin.signInBtn}
            </button>
          </form>
        </div>
      </section>
    );
  }

  const { metrics } = dashboard;

  return (
    <section className="mx-auto max-w-[1380px] space-y-6 px-4 sm:px-6 py-6 sm:py-8">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-white/10 pb-5">
        <div>
          <h1 className="font-display text-2xl font-bold text-[#F3F6F4] sm:text-3xl">
            {copy.admin.title}
          </h1>
          <p className="mt-1 text-xs text-[#A3B3AA]">
            {copy.admin.subtitle}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {onReturnToLobby && (
            <button
              type="button"
              data-testid="admin-return-lobby"
              onClick={onReturnToLobby}
              className="inline-flex items-center gap-1.5 rounded-lg border border-white/15 bg-[#13201A] px-3.5 py-2 text-xs font-medium text-[#CBD5CF] hover:text-white transition-colors cursor-pointer whitespace-nowrap shrink-0"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              {copy.admin.returnLobby}
            </button>
          )}
          {onReturnToArena && (
            <button
              type="button"
              data-testid="admin-return-arena"
              onClick={onReturnToArena}
              className={`inline-flex items-center gap-1.5 rounded-lg border px-3.5 py-2 text-xs font-medium transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                hasActiveMatch
                  ? 'border-[#D4AF37]/50 bg-[#182922] text-[#D4AF37] hover:bg-[#1E352B]'
                  : 'border-white/15 bg-[#13201A] text-[#CBD5CF] hover:text-white'
              }`}
            >
              <Gamepad2 className="h-3.5 w-3.5" />
              {copy.admin.returnArena}
            </button>
          )}
          <button
            type="button"
            onClick={onAdminLogout}
            className="inline-flex items-center gap-1.5 rounded-lg border border-white/15 bg-[#13201A] px-3.5 py-2 text-xs font-medium text-[#CBD5CF] hover:text-white transition-colors cursor-pointer whitespace-nowrap shrink-0"
          >
            <LogOut className="h-3.5 w-3.5" />
            {copy.admin.lockConsole}
          </button>
        </div>
      </div>

      {actionMessage && (
        <div className="rounded-xl border border-[#D4AF37]/40 bg-[#D4AF37]/10 px-4 py-3 text-xs text-[#F8E7A6]">
          {actionMessage}
        </div>
      )}

      {/* Segmented Admin Tabs */}
      <div className="inline-flex max-w-full flex-wrap items-center gap-1 rounded-xl border border-white/10 bg-[#13201A] p-1">
        {(
          [
            { id: 'overview', label: copy.admin.overviewTab },
            {
              id: 'users',
              label: `${copy.admin.usersTab} (${nonBotUsers.length})`,
            },
            {
              id: 'deposits',
              label: `${copy.admin.depositsTab} (${metrics.pendingDepositsCount})`,
            },
            {
              id: 'withdrawals',
              label: `${copy.admin.withdrawalsTab} (${metrics.pendingWithdrawalsCount})`,
            },
            {
              id: 'sms',
              label: `${copy.admin.smsTab} (${safeDashboardSmsLogs.length})`,
            },
            { id: 'controls', label: copy.admin.controlsTab },
          ] as const
        ).map((item) => (
          <button
            key={item.id}
            type="button"
            onClick={() => setTab(item.id)}
            className={`rounded-lg px-4 py-2 text-xs font-semibold transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
              tab === item.id
                ? 'bg-[#D4AF37] text-[#0A110E]'
                : 'text-[#A3B3AA] hover:text-[#F3F6F4]'
            }`}
          >
            {item.label}
          </button>
        ))}
      </div>

      {/* OVERVIEW METRICS */}
      {tab === 'overview' && (
        <div className="space-y-6">
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-5">
            <button
              type="button"
              onClick={() => setTab('users')}
              className="rounded-xl border border-white/10 bg-[#13201A] p-5 text-left transition-colors hover:border-[#D4AF37]/50 cursor-pointer"
            >
              <div className="flex items-center justify-between text-xs text-[#8E9F96]">
                <span>{copy.admin.totalUsers}</span>
                <Users className="h-4 w-4 text-[#A3B3AA]" />
              </div>
              <p className="mt-2 font-mono text-2xl font-bold text-[#F3F6F4] tabular-nums">
                {nonBotUsers.length}
              </p>
              <p className="mt-1 text-xs text-[#4ADE80] tabular-nums">
                {userDirectoryStats.onlineCount} {copy.admin.onlineNowSuffix}
              </p>
            </button>

            <div className="rounded-xl border border-white/10 bg-[#13201A] p-5">
              <div className="flex items-center justify-between text-xs text-[#8E9F96]">
                <span>{copy.admin.verifiedDeposits}</span>
                <Wallet className="h-4 w-4 text-[#A3B3AA]" />
              </div>
              <p className="mt-2 font-mono text-2xl font-bold text-[#F3F6F4] tabular-nums">
                {metrics.totalApprovedDepositsETB.toLocaleString()} ETB
              </p>
              <p className="mt-1 text-xs text-[#FDE047] tabular-nums">
                {metrics.pendingDepositsCount} {copy.admin.pendingOcrSuffix}
              </p>
            </div>

            <div className="rounded-xl border border-white/10 bg-[#13201A] p-5">
              <div className="flex items-center justify-between text-xs text-[#8E9F96]">
                <span>{copy.admin.pendingWithdrawals}</span>
                <Clock className="h-4 w-4 text-[#A3B3AA]" />
              </div>
              <p className="mt-2 font-mono text-2xl font-bold text-[#F3F6F4] tabular-nums">
                {metrics.pendingWithdrawalsETB.toLocaleString()} ETB
              </p>
              <p className="mt-1 text-xs text-[#A3B3AA] tabular-nums">
                {metrics.pendingWithdrawalsCount} {copy.admin.requestsInQueueSuffix}
              </p>
            </div>

            <div className="rounded-xl border border-[#D4AF37]/30 bg-[#182922] p-5">
              <div className="flex items-center justify-between text-xs text-[#D4AF37]">
                <span>
                  {activeCommissionPct}% {copy.admin.commissionEarned}
                </span>
                <TrendingUp className="h-4 w-4 text-[#D4AF37]" />
              </div>
              <p className="mt-2 font-mono text-2xl font-bold text-[#D4AF37] tabular-nums">
                {metrics.totalCommissionEarnedETB.toLocaleString()} ETB
              </p>
              <p className="mt-1 text-xs text-[#CBD5CF] tabular-nums">
                {metrics.completedMatchesCount} {copy.admin.settledMatchesSuffix}
              </p>
            </div>

            <div className="rounded-xl border border-white/10 bg-[#13201A] p-5">
              <div className="flex items-center justify-between text-xs text-[#8E9F96]">
                <span>{copy.admin.liveMatches}</span>
                <ShieldCheck className="h-4 w-4 text-[#A3B3AA]" />
              </div>
              <p className="mt-2 font-mono text-2xl font-bold text-[#F3F6F4] tabular-nums">
                {metrics.activeMatchesCount}
              </p>
              <p className="mt-1 text-xs text-[#8E9F96]">{copy.admin.activeTables}</p>
            </div>
          </div>

          <div className="overflow-x-auto rounded-2xl border border-white/10 bg-[#13201A]">
            <div className="border-b border-white/10 px-5 py-4">
              <h2 className="font-display text-base font-semibold text-[#F3F6F4]">
                {copy.admin.recentSettlements}
              </h2>
            </div>
            <table className="w-full text-left text-xs">
              <thead className="border-b border-white/10 bg-[#0E1814] text-[#8E9F96]">
                <tr>
                  <th className="px-5 py-3 font-medium">{copy.admin.colWinner}</th>
                  <th className="px-5 py-3 font-medium text-right">{copy.admin.colStakePerPlayer}</th>
                  <th className="px-5 py-3 font-medium text-right">{copy.admin.colTotalPool}</th>
                  <th className="px-5 py-3 font-medium text-right">{copy.admin.colFeeEarned}</th>
                  <th className="px-5 py-3 font-medium text-right">{copy.admin.colWinnerPayout}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/5 font-mono tabular-nums">
                {safeDashboardRecentMatches.map((m) => (
                  <tr key={m.id} className="hover:bg-white/[0.02]">
                    <td className="px-5 py-3 font-sans font-medium text-[#F3F6F4]">
                      {m.winnerName}
                    </td>
                    <td className="px-5 py-3 text-right text-[#CBD5CF] whitespace-nowrap">{m.stakeETB} ETB</td>
                    <td className="px-5 py-3 text-right text-[#CBD5CF] whitespace-nowrap">{m.poolETB} ETB</td>
                    <td className="px-5 py-3 text-right text-[#D4AF37] whitespace-nowrap">
                      +{m.commissionETB} ETB ({getMatchCommissionPercent(m, dashboard.config.commissionRate)}%)
                    </td>
                    <td className="px-5 py-3 text-right text-[#4ADE80] whitespace-nowrap">
                      {Math.round((m.poolETB - m.commissionETB) * 100) / 100} ETB
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* REGISTERED PLAYERS DIRECTORY */}
      {tab === 'users' && (
        <div className="space-y-5">
          <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
            <div className="rounded-xl border border-white/10 bg-[#13201A] p-4">
              <span className="text-xs text-[#8E9F96]">{copy.admin.totalRegisteredLabel}</span>
              <p className="mt-1.5 font-mono text-2xl font-bold text-[#F3F6F4] tabular-nums">
                {userDirectoryStats.total}
              </p>
              <p className="mt-0.5 text-xs text-[#4ADE80] tabular-nums">
                {userDirectoryStats.onlineCount} {copy.admin.onlineNowSuffix}
              </p>
            </div>

            <div className="rounded-xl border border-[#38BDF8]/25 bg-[#13201A] p-4">
              <span className="text-xs text-[#7DD3FC]">{copy.admin.telegramUsersLabel}</span>
              <p className="mt-1.5 font-mono text-2xl font-bold text-[#F3F6F4] tabular-nums">
                {userDirectoryStats.telegramCount}
              </p>
            </div>

            <div className="rounded-xl border border-[#D4AF37]/25 bg-[#13201A] p-4">
              <span className="text-xs text-[#F8E7A6]">{copy.admin.localUsersLabel}</span>
              <p className="mt-1.5 font-mono text-2xl font-bold text-[#F3F6F4] tabular-nums">
                {userDirectoryStats.localCount}
              </p>
            </div>

            <div className="rounded-xl border border-white/10 bg-[#13201A] p-4">
              <span className="text-xs text-[#A3B3AA]">{copy.admin.googleUsersLabel}</span>
              <p className="mt-1.5 font-mono text-2xl font-bold text-[#F3F6F4] tabular-nums">
                {userDirectoryStats.googleCount}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-white/10 bg-[#13201A] p-4">
            <div>
              <h2 className="font-display text-base font-semibold text-[#F3F6F4]">
                {copy.admin.registeredUsersTitle}
              </h2>
              <p className="mt-0.5 text-xs text-[#8E9F96]">
                {copy.admin.registeredUsersSubtitle}
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-3">
              <div className="relative min-w-[240px] sm:w-80">
                <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[#8E9F96]" />
                <input
                  type="text"
                  value={userSearch}
                  onChange={(e) => setUserSearch(e.target.value)}
                  placeholder={copy.admin.searchUsersPlaceholder}
                  aria-label={copy.admin.searchUsersPlaceholder}
                  className="w-full rounded-lg border border-white/15 bg-[#0E1814] py-2 pl-9 pr-9 text-xs text-[#F3F6F4] placeholder:text-[#73857C] focus:border-[#D4AF37] focus:outline-none"
                />
                {userSearch && (
                  <button
                    type="button"
                    onClick={() => setUserSearch('')}
                    aria-label={copy.admin.clearFilter}
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded p-0.5 text-[#8E9F96] hover:text-[#F3F6F4] cursor-pointer"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>
              <span className="font-mono text-xs text-[#A3B3AA] tabular-nums">
                {copy.admin.showingPrefix} {filteredSortedUsers.length} {copy.admin.showingMid}{' '}
                {nonBotUsers.length} {copy.admin.showingUsersSuffix}
              </span>
            </div>
          </div>

          <div className="overflow-x-auto rounded-2xl border border-white/10 bg-[#13201A]">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-white/10 bg-[#0E1814] text-[#8E9F96]">
                <tr>
                  <th className="px-4 py-3 font-medium">{copy.admin.colUsernameId}</th>
                  <th className="px-4 py-3 font-medium">{copy.admin.colAccountType}</th>
                  <th className="px-4 py-3 font-medium">{copy.admin.colMatchRecord}</th>
                  <th className="px-4 py-3 font-medium text-right">{copy.admin.colAmount}</th>
                  <th className="px-4 py-3 font-medium">{copy.admin.colStatus}</th>
                  <th className="px-4 py-3 font-medium text-right">{copy.admin.colControls}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/5">
                {filteredSortedUsers.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="px-4 py-10 text-center text-xs text-[#8E9F96]">
                      {copy.admin.noUsersMatch} &ldquo;{userSearch.trim()}&rdquo;.{' '}
                      {userSearch && (
                        <button
                          type="button"
                          onClick={() => setUserSearch('')}
                          className="text-[#D4AF37] hover:underline cursor-pointer"
                        >
                          {copy.admin.clearFilter}
                        </button>
                      )}
                    </td>
                  </tr>
                ) : (
                  filteredSortedUsers.map((u) => {
                    const isTelegramAccount =
                      u.authProvider === 'telegram' || Boolean(u.telegramId);
                    const isGoogleAccount = !isTelegramAccount && u.authProvider === 'google';
                    const normalizedHandle = u.telegramUsername
                      ? `@${u.telegramUsername.replace(/^@+/, '')}`
                      : u.handle || `@${u.id}`;
                    const games = Number(u.matchStats?.totalGames ?? u.matchesPlayed) || 0;
                    const wins = Number(u.matchStats?.wins ?? u.wins) || 0;
                    const losses =
                      Number(u.matchStats?.losses ?? u.losses) || Math.max(0, games - wins);
                    const winPct =
                      typeof u.matchStats?.winPercentage === 'number'
                        ? Math.round(u.matchStats.winPercentage)
                        : games > 0
                          ? Math.round((wins / games) * 100)
                          : 0;

                    return (
                      <tr key={u.id} className="hover:bg-white/[0.02]">
                        <td className="px-4 py-3">
                          <div className="flex items-center gap-2">
                            <span
                              className={`h-2 w-2 rounded-full shrink-0 ${
                                u.online ? 'bg-[#4ADE80]' : 'bg-[#64748B]'
                              }`}
                            />
                            <span className="font-medium text-[#F3F6F4]">{u.displayName}</span>
                            <span
                              className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                                u.online
                                  ? 'bg-[#4ADE80]/15 text-[#4ADE80]'
                                  : 'bg-white/5 text-[#8E9F96]'
                              }`}
                            >
                              {u.online ? copy.admin.onlineBadge : copy.admin.offlineBadge}
                            </span>
                          </div>
                          <p className="mt-0.5 font-mono text-[11px] text-[#D4AF37]">
                            {normalizedHandle}
                          </p>
                        </td>

                        <td className="px-4 py-3">
                          <span
                            className={`inline-block rounded px-2 py-0.5 text-[10px] font-semibold ${
                              isTelegramAccount
                                ? 'bg-[#38BDF8]/15 text-[#7DD3FC]'
                                : isGoogleAccount
                                  ? 'bg-white/10 text-[#E2E8F0]'
                                  : 'bg-[#D4AF37]/15 text-[#F8E7A6]'
                            }`}
                          >
                            {isTelegramAccount
                              ? copy.admin.tgBadge
                              : isGoogleAccount
                                ? copy.admin.googleBadge
                                : copy.admin.localBadge}
                          </span>
                          <p className="mt-1 font-mono text-[11px] text-[#8E9F96]">
                            {u.telegramId
                              ? `TG:${u.telegramId}`
                              : u.phoneNumber || u.email || u.id}
                          </p>
                        </td>

                        <td className="px-4 py-3 font-mono text-[11px] text-[#CBD5CF] tabular-nums whitespace-nowrap">
                          {wins}W - {losses}L · {games} · {winPct}%
                        </td>

                        <td className="px-4 py-3 text-right font-mono font-semibold text-[#D4AF37] tabular-nums whitespace-nowrap">
                          {u.balanceETB.toLocaleString()} ETB
                        </td>

                        <td className="px-4 py-3 whitespace-nowrap">
                          <span
                            className={
                              u.status === 'active' ? 'text-[#4ADE80]' : 'text-[#FCA5A5]'
                            }
                          >
                            {tStatus(u.status)}
                          </span>
                        </td>

                        <td className="px-4 py-3 text-right">
                          <div className="inline-flex flex-wrap items-center justify-end gap-1.5">
                            <div className="inline-flex items-center gap-1 rounded border border-white/15 bg-[#0E1814] px-1.5 py-0.5">
                              <input
                                type="number"
                                min={1}
                                max={1000000}
                                step="any"
                                aria-label={`${u.displayName} ${copy.admin.customAmountPlaceholder}`}
                                placeholder={copy.admin.customAmountPlaceholder}
                                value={customBalanceDrafts[u.id] ?? ''}
                                disabled={busyActionKey === `usr:${u.id}`}
                                onChange={(e) =>
                                  setCustomBalanceDrafts((prev) => ({
                                    ...prev,
                                    [u.id]: e.target.value,
                                  }))
                                }
                                className="w-20 bg-transparent px-1 py-0.5 font-mono text-[11px] text-[#F3F6F4] placeholder-[#6B7E74] focus:outline-none"
                              />
                              <button
                                type="button"
                                disabled={busyActionKey === `usr:${u.id}`}
                                onClick={() => void handleCustomBalanceAdjust(u.id, 1)}
                                className="rounded bg-[#D4AF37]/20 px-1.5 py-0.5 font-mono text-[11px] font-semibold text-[#D4AF37] hover:bg-[#D4AF37]/35 disabled:opacity-45 disabled:cursor-not-allowed cursor-pointer whitespace-nowrap"
                              >
                                {copy.admin.addAmount}
                              </button>
                              <button
                                type="button"
                                disabled={busyActionKey === `usr:${u.id}`}
                                onClick={() => void handleCustomBalanceAdjust(u.id, -1)}
                                className="rounded bg-[#DC2626]/20 px-1.5 py-0.5 font-mono text-[11px] font-semibold text-[#FCA5A5] hover:bg-[#DC2626]/35 disabled:opacity-45 disabled:cursor-not-allowed cursor-pointer whitespace-nowrap"
                              >
                                {copy.admin.deductAmount}
                              </button>
                            </div>
                            <button
                              type="button"
                              disabled={busyActionKey === `usr:${u.id}`}
                              onClick={() => void updateUser(u.id, { balanceDelta: 500 })}
                              className="rounded border border-white/15 px-2 py-1 font-mono text-[11px] text-[#CBD5CF] hover:border-[#D4AF37] disabled:opacity-45 disabled:cursor-not-allowed cursor-pointer"
                            >
                              +500
                            </button>
                            <button
                              type="button"
                              disabled={busyActionKey === `usr:${u.id}`}
                              onClick={() => void updateUser(u.id, { clearCooldown: true })}
                              className="rounded border border-white/15 px-2 py-1 text-[11px] text-[#CBD5CF] hover:border-[#D4AF37] disabled:opacity-45 disabled:cursor-not-allowed cursor-pointer whitespace-nowrap"
                            >
                              {copy.admin.clear2hLock}
                            </button>
                            <button
                              type="button"
                              disabled={busyActionKey === `usr:${u.id}`}
                              onClick={() =>
                                void updateUser(u.id, {
                                  status: u.status === 'active' ? 'suspended' : 'active',
                                })
                              }
                              className="rounded border border-white/15 px-2 py-1 text-[11px] text-[#FCA5A5] hover:border-[#DC2626] disabled:opacity-45 disabled:cursor-not-allowed cursor-pointer whitespace-nowrap"
                            >
                              {u.status === 'active' ? copy.admin.suspend : copy.admin.activate}
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* DEPOSITS & SCREENSHOT LOGS */}
      {tab === 'deposits' && (
        <div className="space-y-4">
          {/* Search & Count Toolbar */}
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-white/10 bg-[#13201A] p-4">
            <div className="relative flex-1 min-w-[220px] max-w-md">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[#8E9F96]" />
              <input
                type="text"
                value={depositSearch}
                onChange={(e) => setDepositSearch(e.target.value)}
                placeholder={copy.admin.searchPlaceholder}
                aria-label={copy.admin.searchPlaceholder}
                className="w-full rounded-lg border border-white/15 bg-[#0E1814] py-2 pl-9 pr-9 text-xs text-[#F3F6F4] placeholder:text-[#73857C] focus:border-[#D4AF37] focus:outline-none"
              />
              {depositSearch && (
                <button
                  type="button"
                  onClick={() => setDepositSearch('')}
                  aria-label={copy.admin.clearFilter}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded p-0.5 text-[#8E9F96] hover:text-[#F3F6F4] cursor-pointer"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>

            <div className="flex items-center gap-3 text-xs text-[#A3B3AA] font-mono tabular-nums">
              <span>
                {copy.admin.showingPrefix} {filteredSortedDeposits.length} {copy.admin.showingMid}{' '}
                {safeDashboardDeposits.length} {copy.admin.showingSuffix}
              </span>
            </div>
          </div>

          <div className="overflow-x-auto rounded-2xl border border-white/10 bg-[#13201A]">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-white/10 bg-[#0E1814] text-[#8E9F96]">
                <tr>
                  <th className="px-4 py-3 font-medium">{copy.admin.colPlayerPhone}</th>
                  <th className="px-4 py-3 font-medium">{copy.admin.colTxRefId}</th>
                  <th className="px-4 py-3 font-medium">{copy.admin.colMethodOcr}</th>
                  <th
                    className="px-4 py-3 font-medium text-right"
                    aria-sort={
                      depositSortField === 'amount'
                        ? depositSortDir === 'asc'
                          ? 'ascending'
                          : 'descending'
                        : 'none'
                    }
                  >
                    <button
                      type="button"
                      onClick={() => toggleDepositSort('amount')}
                      className={`inline-flex items-center gap-1 font-medium transition-colors cursor-pointer whitespace-nowrap ${
                        depositSortField === 'amount'
                          ? 'text-[#D4AF37]'
                          : 'text-[#8E9F96] hover:text-[#F3F6F4]'
                      }`}
                    >
                      <span>{copy.admin.colAmount}</span>
                      {depositSortField === 'amount' ? (
                        depositSortDir === 'asc' ? (
                          <ArrowUp className="h-3.5 w-3.5" />
                        ) : (
                          <ArrowDown className="h-3.5 w-3.5" />
                        )
                      ) : (
                        <ArrowUpDown className="h-3.5 w-3.5 opacity-60" />
                      )}
                    </button>
                  </th>
                  <th
                    className="px-4 py-3 font-medium"
                    aria-sort={
                      depositSortField === 'createdAt'
                        ? depositSortDir === 'asc'
                          ? 'ascending'
                          : 'descending'
                        : 'none'
                    }
                  >
                    <button
                      type="button"
                      onClick={() => toggleDepositSort('createdAt')}
                      className={`inline-flex items-center gap-1 font-medium transition-colors cursor-pointer whitespace-nowrap ${
                        depositSortField === 'createdAt'
                          ? 'text-[#D4AF37]'
                          : 'text-[#8E9F96] hover:text-[#F3F6F4]'
                      }`}
                    >
                      <span>{copy.admin.colSubmitted}</span>
                      {depositSortField === 'createdAt' ? (
                        depositSortDir === 'asc' ? (
                          <ArrowUp className="h-3.5 w-3.5" />
                        ) : (
                          <ArrowDown className="h-3.5 w-3.5" />
                        )
                      ) : (
                        <ArrowUpDown className="h-3.5 w-3.5 opacity-60" />
                      )}
                    </button>
                  </th>
                  <th className="px-4 py-3 font-medium">{copy.admin.colScreenshot}</th>
                  <th className="px-4 py-3 font-medium">{copy.admin.colStatus}</th>
                  <th className="px-4 py-3 font-medium text-right">{copy.admin.colActions}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/5">
                {filteredSortedDeposits.length === 0 ? (
                  <tr>
                    <td colSpan={8} className="px-4 py-10 text-center text-xs text-[#8E9F96]">
                      {copy.admin.noDepositsMatch} &ldquo;{depositSearch.trim()}&rdquo;.{' '}
                      <button
                        type="button"
                        onClick={() => setDepositSearch('')}
                        className="text-[#D4AF37] hover:underline cursor-pointer"
                      >
                        {copy.admin.clearFilter}
                      </button>
                    </td>
                  </tr>
                ) : (
                  filteredSortedDeposits.map((dep) => (
                    <tr key={dep.id} className="hover:bg-white/[0.02]">
                      <td className="px-4 py-3">
                        <p className="font-medium text-[#F3F6F4]">{dep.userName}</p>
                        <p className="font-mono text-[11px] text-[#8E9F96]">
                          {dep.userPhone || '-'}
                        </p>
                      </td>
                      <td className="px-4 py-3 font-mono text-[#D4AF37]">{dep.transactionCode}</td>
                      <td className="px-4 py-3 text-[#A3B3AA]">
                        <span>
                          {tChannel(dep.paymentMethod)} · {tStatus(dep.confidence)}
                        </span>
                        {dep.extractedAmountETB ? (
                          <span className="block text-[11px] text-[#8E9F96] tabular-nums">
                            {copy.admin.ocrLabel} {dep.extractedAmountETB.toLocaleString()} ETB
                            {dep.mismatchFlag ? ` · ${copy.admin.mismatchTag}` : ''}
                          </span>
                        ) : null}
                      </td>
                      <td className="px-4 py-3 text-right font-mono font-semibold text-[#F3F6F4] tabular-nums whitespace-nowrap">
                        {dep.requestedAmountETB.toLocaleString()} ETB
                      </td>
                      <td className="px-4 py-3 font-mono text-[11px] text-[#A3B3AA] tabular-nums whitespace-nowrap">
                        {new Date(dep.createdAt).toLocaleString([], {
                          month: 'short',
                          day: 'numeric',
                          hour: '2-digit',
                          minute: '2-digit',
                        })}
                      </td>
                      <td className="px-4 py-3">
                        {dep.screenshotDataUrl ? (
                          <button
                            type="button"
                            onClick={() => {
                              setRejectNoteDraft('');
                              setInspectScreenshot({
                                id: dep.id,
                                url: dep.screenshotDataUrl,
                                txCode: dep.transactionCode,
                                userName: dep.userName,
                                userPhone: dep.userPhone,
                                amount: dep.requestedAmountETB,
                                status: dep.status,
                                createdAt: dep.createdAt,
                                provider: dep.screenshotProvider,
                              });
                            }}
                            className="inline-flex items-center gap-2 text-[#D4AF37] hover:underline cursor-pointer whitespace-nowrap"
                          >
                            <img
                              src={dep.screenshotDataUrl}
                              alt={dep.transactionCode}
                              className="h-9 w-7 rounded border border-white/15 object-cover"
                            />
                            <Eye className="h-3.5 w-3.5" />
                            <span>{copy.admin.inspect}</span>
                          </button>
                        ) : (
                          <span className="text-[#73857C]">{copy.admin.manualRefEntry}</span>
                        )}
                      </td>
                      <td className="px-4 py-3">
                        <span
                          className={`font-semibold whitespace-nowrap ${
                            dep.status === 'Verified'
                              ? 'text-[#4ADE80]'
                              : dep.status === 'Rejected'
                                ? 'text-[#FCA5A5]'
                                : 'text-[#FDE047]'
                          }`}
                        >
                          {tStatus(dep.status)}
                        </span>
                      </td>
                      <td className="px-4 py-3 text-right">
                        {dep.status === 'Pending Review' ? (
                          <div className="inline-flex items-center gap-2">
                            <button
                              type="button"
                              disabled={busyActionKey === `dep:${dep.id}`}
                              onClick={() => reviewDeposit(dep.id, 'approve')}
                              className="inline-flex items-center gap-1 rounded bg-[#16A34A] px-2.5 py-1.5 text-[11px] font-semibold text-white hover:bg-[#15803D] disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer whitespace-nowrap"
                            >
                              <Check className="h-3 w-3" />
                              {copy.admin.approveDeposit}
                            </button>
                            <button
                              type="button"
                              disabled={busyActionKey === `dep:${dep.id}`}
                              onClick={() => reviewDeposit(dep.id, 'reject')}
                              className="inline-flex items-center gap-1 rounded bg-[#DC2626]/20 px-2.5 py-1.5 text-[11px] font-semibold text-[#FCA5A5] hover:bg-[#DC2626]/35 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer whitespace-nowrap"
                            >
                              <X className="h-3 w-3" />
                              {copy.admin.reject}
                            </button>
                          </div>
                        ) : (
                          <span className="text-[#73857C]">
                            {dep.status === 'Verified'
                              ? copy.admin.verifiedLabel
                              : copy.admin.rejectedLabel}
                          </span>
                        )}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>

          {safeDashboardAuditLogs.length > 0 && (
            <div className="overflow-x-auto rounded-2xl border border-white/10 bg-[#13201A] p-5">
              <div className="mb-3">
                <h3 className="font-display text-sm font-semibold text-[#F3F6F4]">
                  {copy.admin.auditLogTitle}
                </h3>
                <p className="mt-0.5 text-xs text-[#8E9F96]">
                  {copy.admin.auditLogSubtitle}
                </p>
              </div>
              <table className="w-full text-left text-xs">
                <thead className="border-b border-white/10 bg-[#0E1814] text-[#8E9F96]">
                  <tr>
                    <th className="px-4 py-2.5 font-medium">{copy.admin.colTelegramId}</th>
                    <th className="px-4 py-2.5 font-medium">{copy.admin.colPlayer}</th>
                    <th className="px-4 py-2.5 font-medium">{copy.admin.colTxRefId}</th>
                    <th className="px-4 py-2.5 font-medium text-right">{copy.admin.colAmount}</th>
                    <th className="px-4 py-2.5 font-medium">{copy.admin.colStatus}</th>
                    <th className="px-4 py-2.5 font-medium">{copy.admin.colSubmitted}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-white/5">
                  {safeDashboardAuditLogs.map((entry) => (
                    <tr key={entry.id} className="hover:bg-white/[0.02]">
                      <td className="px-4 py-2.5 font-mono text-[11px] text-[#A3B3AA]">
                        {entry.telegramId ? `TG:${entry.telegramId}` : entry.userId}
                      </td>
                      <td className="px-4 py-2.5 font-medium text-[#F3F6F4]">
                        {entry.name}
                      </td>
                      <td className="px-4 py-2.5 font-mono text-[#D4AF37]">
                        {entry.transactionId}
                      </td>
                      <td className="px-4 py-2.5 text-right font-mono font-semibold text-[#F3F6F4] tabular-nums whitespace-nowrap">
                        {entry.amount.toLocaleString()} ETB
                      </td>
                      <td className="px-4 py-2.5">
                        <span
                          className={`font-semibold whitespace-nowrap ${
                            entry.status === 'Verified'
                              ? 'text-[#4ADE80]'
                              : 'text-[#FCA5A5]'
                          }`}
                        >
                          {tStatus(entry.status)}
                        </span>
                      </td>
                      <td className="px-4 py-2.5 font-mono text-[11px] text-[#A3B3AA] tabular-nums whitespace-nowrap">
                        {new Date(entry.createdAt).toLocaleString([], {
                          month: 'short',
                          day: 'numeric',
                          hour: '2-digit',
                          minute: '2-digit',
                        })}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* WITHDRAWAL QUEUE */}
      {tab === 'withdrawals' && (
        <div className="overflow-x-auto rounded-2xl border border-white/10 bg-[#13201A]">
          <table className="w-full text-left text-xs">
            <thead className="border-b border-white/10 bg-[#0E1814] text-[#8E9F96]">
              <tr>
                <th className="px-4 py-3 font-medium">{copy.admin.colPlayer}</th>
                <th className="px-4 py-3 font-medium">{copy.admin.colPayoutDest}</th>
                <th className="px-4 py-3 font-medium">{copy.admin.colSubmittedWindow}</th>
                <th className="px-4 py-3 font-medium text-right">{copy.admin.colAmount}</th>
                <th className="px-4 py-3 font-medium">{copy.admin.colStatus}</th>
                <th className="px-4 py-3 font-medium text-right">{copy.admin.colActions}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-white/5">
              {safeDashboardWithdrawals.map((wd) => {
                const refundDeadline =
                  wd.refundDeadline ?? wd.createdAt + 24 * 60 * 60 * 1000;
                const msRemaining = Math.max(0, refundDeadline - Date.now());
                const hrsRemaining = Math.floor(msRemaining / 3_600_000);
                const minsRemaining = Math.floor((msRemaining % 3_600_000) / 60_000);

                return (
                  <tr key={wd.id} className="hover:bg-white/[0.02]">
                    <td className="px-4 py-3 font-medium text-[#F3F6F4]">{wd.userName}</td>
                    <td className="px-4 py-3 font-mono text-[#CBD5CF]">
                      {tChannel(wd.payoutMethod)} · {wd.payoutAccount} ({wd.accountHolder})
                    </td>
                    <td className="px-4 py-3 font-mono text-[11px] tabular-nums">
                      <span className="block text-[#A3B3AA]">
                        {new Date(wd.createdAt).toLocaleString([], {
                          month: 'short',
                          day: 'numeric',
                          hour: '2-digit',
                          minute: '2-digit',
                        })}
                      </span>
                      {wd.status === 'Pending' ? (
                        <span className="text-[#FDE047]">
                          {copy.admin.autoRefundInPrefix} {hrsRemaining}:
                          {String(minsRemaining).padStart(2, '0')}
                        </span>
                      ) : wd.processedAt ? (
                        <span className="text-[#73857C]">
                          {copy.admin.closedPrefix}{' '}
                          {new Date(wd.processedAt).toLocaleTimeString([], {
                            hour: '2-digit',
                            minute: '2-digit',
                          })}
                        </span>
                      ) : null}
                    </td>
                    <td className="px-4 py-3 text-right font-mono font-semibold text-[#F3F6F4] tabular-nums whitespace-nowrap">
                      {wd.amountETB.toLocaleString()} ETB
                    </td>
                    <td className="px-4 py-3">
                      <span
                        className={`font-semibold whitespace-nowrap ${
                          wd.status === 'Approved' || wd.status === 'Expired / Refunded'
                            ? 'text-[#4ADE80]'
                            : wd.status === 'Rejected'
                              ? 'text-[#FCA5A5]'
                              : 'text-[#FDE047]'
                        }`}
                      >
                        {wd.status === 'Approved' ? copy.admin.sentLabel : tStatus(wd.status)}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-right">
                      {wd.status === 'Pending' ? (
                        <div className="inline-flex items-center gap-2">
                          <button
                            type="button"
                            disabled={busyActionKey === `wd:${wd.id}`}
                            onClick={() => reviewWithdrawal(wd.id, 'approve')}
                            className="inline-flex items-center gap-1 rounded bg-[#16A34A] px-2.5 py-1.5 text-[11px] font-semibold text-white hover:bg-[#15803D] disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer whitespace-nowrap"
                          >
                            <Check className="h-3 w-3" />
                            {copy.admin.markSent}
                          </button>
                          <button
                            type="button"
                            disabled={busyActionKey === `wd:${wd.id}`}
                            onClick={() => reviewWithdrawal(wd.id, 'reject')}
                            className="inline-flex items-center gap-1 rounded bg-[#DC2626]/20 px-2.5 py-1.5 text-[11px] font-semibold text-[#FCA5A5] hover:bg-[#DC2626]/35 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer whitespace-nowrap"
                          >
                            <X className="h-3 w-3" />
                            {copy.admin.rejectRefund}
                          </button>
                        </div>
                      ) : (
                        <span className="text-[#73857C]">
                          {wd.status === 'Expired / Refunded'
                            ? copy.admin.autoRefunded
                            : wd.status === 'Rejected'
                              ? copy.admin.refunded
                              : copy.admin.processed}
                        </span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {/* SMS WEBHOOK LOGS (receivedBankSMS) */}
      {tab === 'sms' && (
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
          <form
            onSubmit={handleIngestSms}
            className="space-y-4 rounded-2xl border border-white/10 bg-[#13201A] p-5 sm:p-6 lg:col-span-5"
          >
            <div className="flex items-center gap-2 text-[#D4AF37]">
              <MessageSquareText className="h-4 w-4 shrink-0" />
              <h2 className="font-display text-lg font-semibold text-[#F3F6F4]">
                {copy.admin.smsWebhookTitle}
              </h2>
            </div>
            <p className="text-xs leading-relaxed text-[#A3B3AA]">
              {copy.admin.smsWebhookPrefix}{' '}
              <span className="font-mono text-[#E5ECE8]">POST /api/webhooks/sms</span>{' '}
              {copy.admin.smsWebhookSuffix}
            </p>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <label className="block text-[11px] text-[#8E9F96]">
                  {copy.admin.channelLabel}
                </label>
                <select
                  value={smsChannel}
                  onChange={(e) => setSmsChannel(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-white/15 bg-[#0E1814] px-3 py-2 text-xs text-[#F3F6F4]"
                >
                  <option value="Telebirr">Telebirr</option>
                  <option value="CBE">CBE</option>
                  <option value="CBE Birr">CBE Birr</option>
                </select>
              </div>
              <div>
                <label className="block text-[11px] text-[#8E9F96]">
                  {copy.admin.amountLabel}
                </label>
                <input
                  type="number"
                  min={1}
                  required
                  value={smsAmountInput}
                  onChange={(e) => setSmsAmountInput(e.target.value)}
                  placeholder="500"
                  className="mt-1 w-full rounded-lg border border-white/15 bg-[#0E1814] px-3 py-2 font-mono text-xs text-[#F3F6F4]"
                />
              </div>
            </div>

            <div>
              <label className="block text-[11px] text-[#8E9F96]">
                {copy.admin.txRefLabel}
              </label>
              <input
                type="text"
                required
                minLength={4}
                value={smsRefInput}
                onChange={(e) => setSmsRefInput(e.target.value.toUpperCase())}
                placeholder={copy.admin.txRefPlaceholder}
                className="mt-1 w-full rounded-lg border border-white/15 bg-[#0E1814] px-3 py-2 font-mono text-xs text-[#F3F6F4]"
              />
            </div>

            <div>
              <label className="block text-[11px] text-[#8E9F96]">
                {copy.admin.rawSmsLabel}
              </label>
              <textarea
                rows={3}
                value={smsRawInput}
                onChange={(e) => setSmsRawInput(e.target.value)}
                placeholder={copy.admin.rawSmsPlaceholder}
                className="mt-1 w-full rounded-lg border border-white/15 bg-[#0E1814] px-3 py-2 text-xs text-[#F3F6F4]"
              />
            </div>

            <button
              type="submit"
              disabled={submittingSms}
              className="w-full rounded-lg bg-[#D4AF37] px-4 py-2.5 text-xs font-semibold text-[#0A110E] hover:bg-[#E5C158] disabled:opacity-50 transition-colors cursor-pointer"
            >
              {submittingSms ? copy.admin.matchingSms : copy.admin.logSmsBtn}
            </button>
          </form>

          <div className="overflow-x-auto rounded-2xl border border-white/10 bg-[#13201A] p-5 sm:p-6 lg:col-span-7">
            <h2 className="font-display text-lg font-semibold text-[#F3F6F4]">
              {copy.admin.receivedSmsTitle}
            </h2>
            <div className="mt-4 space-y-3">
              {safeDashboardSmsLogs.length === 0 ? (
                <p className="py-10 text-center text-xs text-[#8E9F96]">
                  {copy.admin.noSmsYet}
                </p>
              ) : (
                safeDashboardSmsLogs.map((sms) => (
                  <div
                    key={sms.id}
                    className="flex flex-wrap items-start justify-between gap-3 rounded-xl border border-white/10 bg-[#0E1814] p-3.5"
                  >
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-2 font-mono text-xs">
                        <span className="font-semibold text-[#D4AF37]">{sms.referenceId}</span>
                        <span className="text-[#8E9F96]">·</span>
                        <span className="text-[#F3F6F4] tabular-nums">
                          {sms.amount.toLocaleString()} ETB
                        </span>
                        <span className="text-[#8E9F96]">· {tChannel(sms.channel)}</span>
                      </div>
                      <p className="break-words text-xs text-[#A3B3AA]">{tDynamic(sms.rawText)}</p>
                      <p className="font-mono text-[11px] text-[#73857C] tabular-nums">
                        {new Date(sms.receivedAt).toLocaleString()}
                      </p>
                    </div>
                    <span
                      className={`text-xs font-semibold shrink-0 ${
                        sms.matched ? 'text-[#4ADE80]' : 'text-[#FDE047]'
                      }`}
                    >
                      {sms.matched ? copy.admin.autoMatchedCredited : copy.admin.unmatched}
                    </span>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      )}

      {/* STAKE & SYSTEM CONTROLS */}
      {tab === 'controls' && (
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
          <div className="space-y-5 rounded-2xl border border-white/10 bg-[#13201A] p-5 sm:p-6 lg:col-span-5">
            <h2 className="font-display text-lg font-semibold text-[#F3F6F4]">
              {copy.admin.stakesLimitsTitle}
            </h2>

            <div>
              <span className="block text-xs font-medium text-[#CBD5CF]">
                {copy.admin.activeStakeTiers}
              </span>
              <div className="mt-2 flex flex-wrap gap-2">
                {safeStakeTiers.map((tier) => (
                  <div
                    key={tier}
                    className="inline-flex items-center gap-2 rounded-lg border border-white/15 bg-[#0E1814] px-3 py-1.5 font-mono text-xs text-[#F3F6F4]"
                  >
                    <span>{tier} ETB</span>
                    {safeStakeTiers.length > 1 && (
                      <button
                        type="button"
                        disabled={savingConfig}
                        aria-label={`${tier} ETB`}
                        onClick={() =>
                          saveSystemConfig(
                            safeStakeTiers.filter((t) => t !== tier)
                          )
                        }
                        className="text-[#FCA5A5] hover:text-white disabled:opacity-40 cursor-pointer"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    )}
                  </div>
                ))}
              </div>

              <div className="mt-3 flex items-center gap-2">
                <input
                  type="number"
                  min={100}
                  step={50}
                  value={newTierInput}
                  onChange={(e) => setNewTierInput(e.target.value)}
                  className="w-36 rounded-lg border border-white/15 bg-[#0E1814] px-3 py-2 font-mono text-xs text-[#F3F6F4]"
                />
                <button
                  type="button"
                  disabled={savingConfig}
                  onClick={() => {
                    const val = Number(newTierInput);
                    if (val >= 100 && !safeStakeTiers.includes(val)) {
                      saveSystemConfig([...safeStakeTiers, val]);
                    }
                  }}
                  className="inline-flex items-center gap-1 rounded-lg bg-[#D4AF37] px-3 py-2 text-xs font-semibold text-[#0A110E] hover:bg-[#E5C158] disabled:opacity-50 cursor-pointer whitespace-nowrap"
                >
                  <Plus className="h-3.5 w-3.5" />
                  {copy.admin.addTier}
                </button>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <div>
                <label className="block text-[11px] text-[#8E9F96]">
                  {copy.admin.minDepositLabel}
                </label>
                <input
                  type="number"
                  value={minDepositDraft}
                  onChange={(e) => setMinDepositDraft(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-white/15 bg-[#0E1814] px-3 py-2 font-mono text-xs text-[#F3F6F4]"
                />
              </div>
              <div>
                <label className="block text-[11px] text-[#8E9F96]">
                  {copy.admin.maxDepositLabel}
                </label>
                <input
                  type="number"
                  value={maxDepositDraft}
                  onChange={(e) => setMaxDepositDraft(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-white/15 bg-[#0E1814] px-3 py-2 font-mono text-xs text-[#F3F6F4]"
                />
              </div>
              <div>
                <label className="block text-[11px] text-[#8E9F96]">
                  {copy.admin.commissionLabel}
                </label>
                <input
                  type="number"
                  min={0}
                  max={30}
                  value={commissionDraft}
                  onChange={(e) => setCommissionDraft(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-white/15 bg-[#0E1814] px-3 py-2 font-mono text-xs text-[#F3F6F4]"
                />
              </div>
            </div>

            <button
              type="button"
              disabled={savingConfig}
              onClick={() => saveSystemConfig()}
              className="w-full rounded-lg border border-[#D4AF37]/50 bg-[#D4AF37]/15 px-4 py-2.5 text-xs font-semibold text-[#D4AF37] hover:bg-[#D4AF37]/25 disabled:opacity-50 transition-colors cursor-pointer"
            >
              {copy.admin.saveParamsBtn}
            </button>
          </div>

          <div className="overflow-x-auto rounded-2xl border border-white/10 bg-[#13201A] p-5 sm:p-6 lg:col-span-7">
            <h2 className="font-display text-lg font-semibold text-[#F3F6F4]">
              {copy.admin.playerAccountsTitle}
            </h2>
            <table className="mt-4 w-full text-left text-xs">
              <thead className="border-b border-white/10 text-[#8E9F96]">
                <tr>
                  <th className="py-2 font-medium">{copy.admin.colPlayer}</th>
                  <th className="py-2 font-medium text-right">{copy.admin.colAmount}</th>
                  <th className="py-2 font-medium">{copy.admin.colStatus}</th>
                  <th className="py-2 font-medium text-right">{copy.admin.colControls}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/5">
                {nonBotUsers.map((u) => (
                  <tr key={u.id}>
                    <td className="py-3 text-[#F3F6F4]">
                      {u.displayName}{' '}
                      <span className="font-mono text-[11px] text-[#8E9F96]">{u.handle}</span>
                    </td>
                    <td className="py-3 text-right font-mono font-semibold text-[#D4AF37] tabular-nums whitespace-nowrap">
                      {u.balanceETB.toLocaleString()} ETB
                    </td>
                    <td className="py-3 whitespace-nowrap">
                      <span
                        className={
                          u.status === 'active' ? 'text-[#4ADE80]' : 'text-[#FCA5A5]'
                        }
                      >
                        {tStatus(u.status)}
                      </span>
                    </td>
                    <td className="py-3 text-right">
                      <div className="inline-flex flex-wrap items-center justify-end gap-1.5">
                        <div className="inline-flex items-center gap-1 rounded border border-white/15 bg-[#0E1814] px-1.5 py-0.5">
                          <input
                            type="number"
                            min={1}
                            max={1000000}
                            step="any"
                            aria-label={`${u.displayName} ${copy.admin.customAmountPlaceholder}`}
                            placeholder={copy.admin.customAmountPlaceholder}
                            value={customBalanceDrafts[u.id] ?? ''}
                            disabled={busyActionKey === `usr:${u.id}`}
                            onChange={(e) =>
                              setCustomBalanceDrafts((prev) => ({
                                ...prev,
                                [u.id]: e.target.value,
                              }))
                            }
                            className="w-20 bg-transparent px-1 py-0.5 font-mono text-[11px] text-[#F3F6F4] placeholder-[#6B7E74] focus:outline-none"
                          />
                          <button
                            type="button"
                            disabled={busyActionKey === `usr:${u.id}`}
                            onClick={() => void handleCustomBalanceAdjust(u.id, 1)}
                            className="rounded bg-[#D4AF37]/20 px-1.5 py-0.5 font-mono text-[11px] font-semibold text-[#D4AF37] hover:bg-[#D4AF37]/35 disabled:opacity-45 disabled:cursor-not-allowed cursor-pointer whitespace-nowrap"
                          >
                            {copy.admin.addAmount}
                          </button>
                          <button
                            type="button"
                            disabled={busyActionKey === `usr:${u.id}`}
                            onClick={() => void handleCustomBalanceAdjust(u.id, -1)}
                            className="rounded bg-[#DC2626]/20 px-1.5 py-0.5 font-mono text-[11px] font-semibold text-[#FCA5A5] hover:bg-[#DC2626]/35 disabled:opacity-45 disabled:cursor-not-allowed cursor-pointer whitespace-nowrap"
                          >
                            {copy.admin.deductAmount}
                          </button>
                        </div>
                        <button
                          type="button"
                          disabled={busyActionKey === `usr:${u.id}`}
                          onClick={() => void updateUser(u.id, { balanceDelta: 500 })}
                          className="rounded border border-white/15 px-2 py-1 font-mono text-[11px] text-[#CBD5CF] hover:border-[#D4AF37] disabled:opacity-45 disabled:cursor-not-allowed cursor-pointer"
                        >
                          +500
                        </button>
                        <button
                          type="button"
                          disabled={busyActionKey === `usr:${u.id}`}
                          onClick={() => void updateUser(u.id, { clearCooldown: true })}
                          className="rounded border border-white/15 px-2 py-1 text-[11px] text-[#CBD5CF] hover:border-[#D4AF37] disabled:opacity-45 disabled:cursor-not-allowed cursor-pointer whitespace-nowrap"
                        >
                          {copy.admin.clear2hLock}
                        </button>
                        <button
                          type="button"
                          disabled={busyActionKey === `usr:${u.id}`}
                          onClick={() =>
                            void updateUser(u.id, {
                              status: u.status === 'active' ? 'suspended' : 'active',
                            })
                          }
                          className="rounded border border-white/15 px-2 py-1 text-[11px] text-[#FCA5A5] hover:border-[#DC2626] disabled:opacity-45 disabled:cursor-not-allowed cursor-pointer whitespace-nowrap"
                        >
                          {u.status === 'active' ? copy.admin.suspend : copy.admin.activate}
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Screenshot Inspection Lightbox */}
      {inspectScreenshot && (
        <div
          className="fixed inset-0 z-[120] flex items-center justify-center bg-black/80 p-4 sm:p-6"
          onClick={() => setInspectScreenshot(null)}
        >
          <div
            className="max-h-[90vh] w-full max-w-lg overflow-auto rounded-2xl border border-white/15 bg-[#13201A] p-5"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="mb-3 flex items-start justify-between gap-4">
              <div>
                <p className="font-display text-base font-bold text-[#F3F6F4]">
                  {inspectScreenshot.userName} · {inspectScreenshot.amount.toLocaleString()} ETB
                </p>
                <p className="font-mono text-xs text-[#D4AF37]">
                  {inspectScreenshot.txCode}
                  {inspectScreenshot.userPhone ? ` · ${inspectScreenshot.userPhone}` : ''}
                </p>
                <p className="mt-0.5 text-[11px] text-[#8E9F96] tabular-nums">
                  {copy.admin.submittedPrefix} {new Date(inspectScreenshot.createdAt).toLocaleString()}
                  {inspectScreenshot.provider === 'cloudinary' ? ' · Cloudinary CDN' : ''}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setInspectScreenshot(null)}
                className="rounded-lg border border-white/15 px-3 py-1.5 text-xs text-[#CBD5CF] hover:text-white cursor-pointer"
              >
                {copy.admin.closeBtn}
              </button>
            </div>
            <img
              src={inspectScreenshot.url}
              alt={inspectScreenshot.txCode}
              className="w-full rounded-lg border border-white/10"
            />
            {inspectScreenshot.status === 'Pending Review' && (
              <div className="mt-4 space-y-3 border-t border-white/10 pt-4">
                <input
                  type="text"
                  value={rejectNoteDraft}
                  onChange={(e) => setRejectNoteDraft(e.target.value)}
                  placeholder={copy.admin.rejectNotePlaceholder}
                  className="w-full rounded-lg border border-white/15 bg-[#0E1814] px-3 py-2 text-xs text-[#F3F6F4] focus:border-[#D4AF37] focus:outline-none"
                />
                <div className="flex flex-wrap items-center justify-end gap-2">
                  <button
                    type="button"
                    disabled={busyActionKey === `dep:${inspectScreenshot.id}`}
                    onClick={() => reviewDeposit(inspectScreenshot.id, 'reject', rejectNoteDraft)}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-[#DC2626]/20 px-4 py-2 text-xs font-semibold text-[#FCA5A5] hover:bg-[#DC2626]/35 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
                  >
                    <X className="h-3.5 w-3.5" />
                    {copy.admin.reject}
                  </button>
                  <button
                    type="button"
                    disabled={busyActionKey === `dep:${inspectScreenshot.id}`}
                    onClick={() => reviewDeposit(inspectScreenshot.id, 'approve')}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-[#16A34A] px-4 py-2 text-xs font-semibold text-white hover:bg-[#15803D] disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
                  >
                    <Check className="h-3.5 w-3.5" />
                    {copy.admin.approveDeposit}
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Admin Toast Notification Stack for Incoming Deposit Screenshots */}
      {depositToasts.length > 0 && (
        <div
          aria-live="polite"
          aria-label={copy.admin.newDepositToastTitle}
          className="fixed bottom-5 right-5 z-[120] flex w-full max-w-sm flex-col gap-2.5 px-4 sm:px-0"
        >
          {depositToasts.map((item) => (
            <div
              key={item.id}
              role="alert"
              className="rounded-xl border border-[#D4AF37]/60 bg-[#13201A]/95 p-4 shadow-2xl backdrop-blur-md"
            >
              <div className="flex items-start gap-3">
                <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[#D4AF37]/15 text-[#D4AF37]">
                  <BellRing className="h-4 w-4" />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center justify-between gap-2">
                    <p className="font-display text-xs font-bold text-[#F3F6F4]">
                      {copy.admin.newDepositToastTitle}
                    </p>
                    <button
                      type="button"
                      onClick={() =>
                        setDepositToasts((prev) => prev.filter((t) => t.id !== item.id))
                      }
                      aria-label={copy.admin.closeBtn}
                      className="text-[#8E9F96] hover:text-[#F3F6F4] cursor-pointer"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                  <p className="mt-1 text-xs text-[#CBD5CF]">
                    <span className="font-semibold text-[#F3F6F4]">{item.userName}</span>
                    {item.userPhone ? (
                      <span className="font-mono text-[#A3B3AA]"> ({item.userPhone})</span>
                    ) : null}{' '}
                    {copy.admin.submittedWord}{' '}
                    <span className="font-mono font-semibold text-[#D4AF37] tabular-nums">
                      {item.amountETB.toLocaleString()} ETB
                    </span>
                  </p>
                  <div className="mt-2 flex items-center justify-between gap-2">
                    <span className="font-mono text-[11px] text-[#8E9F96]">
                      {copy.admin.refWord} {item.transactionCode}
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        setTab('deposits');
                        setDepositToasts((prev) => prev.filter((t) => t.id !== item.id));
                      }}
                      className="rounded-md bg-[#D4AF37] px-2.5 py-1 text-[11px] font-semibold text-[#0A110E] hover:bg-[#E5C158] transition-colors cursor-pointer whitespace-nowrap"
                    >
                      {copy.admin.reviewDepositBtn}
                    </button>
                  </div>
                </div>
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
