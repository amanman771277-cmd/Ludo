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
} from 'lucide-react';
import { enCopy } from '../i18n/en';
import { isFirebaseConfigured } from '../firebase';
import {
  adminReviewDepositInFirestore,
  adminReviewWithdrawalInFirestore,
  adminUpdateSystemConfigInFirestore,
  adminUpdateUserInFirestore,
  canUseRedirectAuth,
  ingestAndMatchSmsLogInFirestore,
  signInWithGooglePopup,
  signInWithGoogleRedirect,
} from '../services/firestoreService';
import { toSafeArray } from '../services/dbMappers';
import type {
  AdminDashboardPayload,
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
  onAdminAuthenticated: (payload: AdminLoginPayload) => void;
  onAdminDashboardUpdate: (dashboard: AdminDashboardPayload) => void;
  onAdminLogout: () => void;
}

type AdminTab = 'overview' | 'deposits' | 'withdrawals' | 'sms' | 'controls';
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
  onAdminAuthenticated,
  onAdminDashboardUpdate,
  onAdminLogout,
}: AdminViewProps) {
  const [phoneNumber, setPhoneNumber] = useState('');
  const [password, setPassword] = useState('');
  const [authError, setAuthError] = useState<string | null>(null);
  const [authLoading, setAuthLoading] = useState(false);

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
  const safeStakeTiers = toSafeArray<number>(dashboard?.config?.stakeTiers);

  const [tab, setTab] = useState<AdminTab>('overview');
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
  const [commissionDraft, setCommissionDraft] = useState('10');

  const [smsChannel, setSmsChannel] = useState('Telebirr');
  const [smsRefInput, setSmsRefInput] = useState('');
  const [smsAmountInput, setSmsAmountInput] = useState('');
  const [smsRawInput, setSmsRawInput] = useState('');
  const [submittingSms, setSubmittingSms] = useState(false);

  useEffect(() => {
    if (!dashboard) return;
    setMinDepositDraft(String(dashboard.config.minDepositETB));
    setMaxDepositDraft(String(dashboard.config.maxDepositETB));
    setCommissionDraft(String(Math.round(dashboard.config.commissionRate * 100)));
  }, [dashboard]);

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
      const authData = (await authRes.json()) as Partial<AdminLoginPayload> & { error?: string };
      if (!authRes.ok || !authData.adminToken || !authData.authToken || !authData.user || !authData.dashboard) {
        setAuthError(authData.error || 'Admin authentication failed.');
        return;
      }

      setPassword('');
      onAdminAuthenticated(authData as AdminLoginPayload);
    } catch {
      setAuthError('Network error during admin authentication.');
    } finally {
      setAuthLoading(false);
    }
  };

  const handleGoogleAdminSignIn = async () => {
    setAuthError(null);
    setAuthLoading(true);
    let redirected = false;
    try {
      const res = await signInWithGooglePopup();
      redirected = res.redirected;
      // App.tsx handles Firebase admin detection and populates dashboard
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Google Admin sign-in failed.';
      setAuthError(msg);
    } finally {
      if (!redirected) {
        setAuthLoading(false);
      }
    }
  };

  const handleGoogleAdminRedirectSignIn = async () => {
    setAuthError(null);
    setAuthLoading(true);
    try {
      await signInWithGoogleRedirect();
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'Google Admin redirect sign-in failed.');
      setAuthLoading(false);
    }
  };

  const reviewDeposit = async (id: string, action: 'approve' | 'reject', note?: string) => {
    if (!adminToken && !isFirebaseAdmin) return;
    setActionMessage(null);
    if (isFirebaseAdmin) {
      try {
        await adminReviewDepositInFirestore(id, action, note);
        setInspectScreenshot((prev) =>
          prev && prev.id === id
            ? { ...prev, status: action === 'approve' ? 'Verified' : 'Rejected' }
            : prev
        );
        setRejectNoteDraft('');
        setActionMessage(
          action === 'approve'
            ? 'Deposit verified in Firestore, Available Balance credited instantly, and 2-hour withdrawal timer started.'
            : 'Deposit rejected in Firestore and user notified.'
        );
      } catch (err) {
        setActionMessage(err instanceof Error ? err.message : 'Failed to update deposit.');
      }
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
    const data = (await res.json()) as { dashboard?: AdminDashboardPayload; error?: string };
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
          ? 'Deposit verified, Available Balance credited instantly, and 2-hour withdrawal timer started.'
          : 'Deposit rejected and user notified.'
      );
    } else {
      setActionMessage(data.error || 'Failed to update deposit.');
    }
  };

  const reviewWithdrawal = async (id: string, action: 'approve' | 'reject') => {
    if (!adminToken && !isFirebaseAdmin) return;
    setActionMessage(null);
    if (isFirebaseAdmin) {
      try {
        await adminReviewWithdrawalInFirestore(id, action);
        setActionMessage(
          action === 'approve'
            ? 'Withdrawal marked as Sent in Firestore.'
            : 'Withdrawal rejected and balance refunded to user in Firestore.'
        );
      } catch (err) {
        setActionMessage(err instanceof Error ? err.message : 'Failed to process withdrawal.');
      }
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
    const data = (await res.json()) as { dashboard?: AdminDashboardPayload; error?: string };
    if (res.ok && data.dashboard) {
      onAdminDashboardUpdate(data.dashboard);
      setActionMessage(
        action === 'approve'
          ? 'Withdrawal marked as Sent.'
          : 'Withdrawal rejected and balance refunded to user.'
      );
    } else {
      setActionMessage(data.error || 'Failed to process withdrawal.');
    }
  };

  const saveSystemConfig = async (nextTiers?: number[]) => {
    if ((!adminToken && !isFirebaseAdmin) || !dashboard) return;
    const cleanedTiers = Array.from(
      new Set(
        toSafeArray<number>(nextTiers ?? safeStakeTiers)
          .map((n) => Math.round(Number(n)))
          .filter((n) => Number.isFinite(n) && n >= 100 && n <= 100000)
      )
    ).sort((a, b) => a - b);
    const minDep = Math.max(10, Math.round(Number(minDepositDraft) || 100));
    const maxDep = Math.max(minDep, Math.round(Number(maxDepositDraft) || 50000));
    const comm = Math.min(0.3, Math.max(0, (Number(commissionDraft) || 10) / 100));

    if (isFirebaseAdmin) {
      await adminUpdateSystemConfigInFirestore({
        stakeTiers: cleanedTiers.length > 0 ? cleanedTiers : safeStakeTiers,
        minDepositETB: minDep,
        maxDepositETB: maxDep,
        commissionRate: comm,
      });
      setActionMessage('Platform stake & limit settings saved to Firestore.');
      return;
    }

    const res = await fetch('/api/admin/config', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({
        stakeTiers: nextTiers ?? safeStakeTiers,
        minDepositETB: Number(minDepositDraft),
        maxDepositETB: Number(maxDepositDraft),
        commissionRate: Number(commissionDraft) / 100,
      }),
    });
    const data = (await res.json()) as { dashboard?: AdminDashboardPayload; error?: string };
    if (res.ok && data.dashboard) {
      onAdminDashboardUpdate(data.dashboard);
      setActionMessage('Platform stake & limit settings updated.');
    }
  };

  const updateUser = async (
    userId: string,
    payload: { balanceDelta?: number; status?: 'active' | 'suspended'; clearCooldown?: boolean }
  ) => {
    if (!adminToken && !isFirebaseAdmin) return;
    if (isFirebaseAdmin) {
      await adminUpdateUserInFirestore(userId, payload);
      setActionMessage('Player account updated in Firestore.');
      return;
    }

    const res = await fetch(`/api/admin/users/${userId}/update`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify(payload),
    });
    const data = (await res.json()) as { dashboard?: AdminDashboardPayload };
    if (res.ok && data.dashboard) {
      onAdminDashboardUpdate(data.dashboard);
      setActionMessage('Player account updated.');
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
        setActionMessage(
          res.matchedDepositId
            ? `SMS logged in Firestore and auto-approved pending deposit (${res.smsLog.referenceId}).`
            : `SMS logged in Firestore (${res.smsLog.referenceId}) — no matching pending deposit found yet.`
        );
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
      const data = (await res.json()) as {
        dashboard?: AdminDashboardPayload;
        matchedDepositId?: string | null;
        error?: string;
      };
      if (res.ok && data.dashboard) {
        onAdminDashboardUpdate(data.dashboard);
        setSmsRefInput('');
        setSmsAmountInput('');
        setSmsRawInput('');
        setActionMessage(
          data.matchedDepositId
            ? `SMS webhook logged and auto-approved pending deposit (${refId}).`
            : `SMS webhook logged (${refId}) — awaiting matching user deposit submission.`
        );
      } else {
        setActionMessage(data.error || 'Failed to log SMS payload.');
      }
    } catch (err) {
      setActionMessage(err instanceof Error ? err.message : 'Failed to log SMS payload.');
    } finally {
      setSubmittingSms(false);
    }
  };

  if ((!adminToken && !isFirebaseAdmin) || !dashboard) {
    return (
      <section className="mx-auto max-w-[480px] px-6 py-16">
        <div className="rounded-2xl border border-[#D4AF37]/30 bg-[#13201A] p-8">
          <div className="flex items-center gap-2.5 text-[#D4AF37]">
            <ShieldCheck className="h-5 w-5" />
            <h1 className="font-display text-xl font-bold text-[#F3F6F4]">
              {enCopy.admin.loginTitle}
            </h1>
          </div>
          <p className="mt-2 text-xs leading-relaxed text-[#A3B3AA]">
            Sign in with your authorized Google Admin account or operator phone &amp; password.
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
                <span>{authLoading ? 'Signing in...' : 'Sign in with Google (Firestore Admin)'}</span>
              </button>
              {canUseRedirectAuth() && (
                <button
                  type="button"
                  disabled={authLoading}
                  onClick={handleGoogleAdminRedirectSignIn}
                  className="flex w-full items-center justify-center rounded-lg border border-white/15 bg-[#0E1814] px-4 py-2 text-xs font-medium text-[#CBD5CF] hover:border-white/30 hover:text-white disabled:opacity-50 transition-colors cursor-pointer"
                >
                  Sign in with Redirect instead
                </button>
              )}
              <div className="flex items-center gap-3 text-[11px] text-[#73857C]">
                <span className="h-px flex-1 bg-white/10" />
                <span>or operator phone login</span>
                <span className="h-px flex-1 bg-white/10" />
              </div>
            </div>
          )}

          <form onSubmit={handleAuthSubmit} className="mt-4 space-y-4">
            <div>
              <label className="block text-xs font-medium text-[#CBD5CF]">
                Admin Phone Number
              </label>
              <input
                type="tel"
                required
                value={phoneNumber}
                onChange={(e) => setPhoneNumber(e.target.value)}
                placeholder="09XXXXXXXX"
                className="mt-1.5 w-full rounded-lg border border-white/15 bg-[#0E1814] px-3.5 py-2.5 font-mono text-sm text-[#F3F6F4] focus:border-[#D4AF37] focus:outline-none"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-[#CBD5CF]">
                Password
              </label>
              <input
                type="password"
                minLength={6}
                required
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="Enter admin password"
                className="mt-1.5 w-full rounded-lg border border-white/15 bg-[#0E1814] px-3.5 py-2.5 text-sm text-[#F3F6F4] focus:border-[#D4AF37] focus:outline-none"
              />
            </div>

            {(authError || externalAuthError) && (
              <p role="alert" className="rounded-lg border border-[#DC2626]/40 bg-[#DC2626]/10 px-3 py-2 text-xs text-[#FCA5A5]">
                {authError || externalAuthError}
              </p>
            )}

            <button
              type="submit"
              disabled={authLoading}
              className="w-full rounded-lg bg-[#D4AF37] px-4 py-2.5 text-sm font-semibold text-[#0A110E] hover:bg-[#E5C158] disabled:opacity-50 transition-colors cursor-pointer"
            >
              {authLoading ? 'Verifying...' : 'Sign In to Admin Panel'}
            </button>
          </form>
        </div>
      </section>
    );
  }

  const { metrics } = dashboard;

  return (
    <section className="mx-auto max-w-[1380px] space-y-6 px-6 py-8">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-white/10 pb-5">
        <div>
          <h1 className="font-display text-2xl font-bold text-[#F3F6F4] sm:text-3xl">
            {enCopy.admin.title}
          </h1>
          <p className="mt-1 text-xs text-[#A3B3AA]">
            Live oversight of OCR deposit reviews, 2-hour cooldown payouts, and 10% commission revenue.
          </p>
        </div>
        <button
          type="button"
          onClick={onAdminLogout}
          className="inline-flex items-center gap-1.5 rounded-lg border border-white/15 bg-[#13201A] px-3.5 py-2 text-xs font-medium text-[#CBD5CF] hover:text-white transition-colors cursor-pointer whitespace-nowrap shrink-0"
        >
          <LogOut className="h-3.5 w-3.5" />
          Lock Console
        </button>
      </div>

      {actionMessage && (
        <div className="rounded-xl border border-[#D4AF37]/40 bg-[#D4AF37]/10 px-4 py-3 text-xs text-[#F8E7A6]">
          {actionMessage}
        </div>
      )}

      {/* Segmented Admin Tabs */}
      <div className="inline-flex flex-wrap items-center gap-1 rounded-xl border border-white/10 bg-[#13201A] p-1">
        {(
          [
            { id: 'overview', label: enCopy.admin.overviewTab },
            {
              id: 'deposits',
              label: `${enCopy.admin.depositsTab} (${metrics.pendingDepositsCount})`,
            },
            {
              id: 'withdrawals',
              label: `${enCopy.admin.withdrawalsTab} (${metrics.pendingWithdrawalsCount})`,
            },
            {
              id: 'sms',
              label: `SMS Logs (${safeDashboardSmsLogs.length})`,
            },
            { id: 'controls', label: enCopy.admin.controlsTab },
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
            <div className="rounded-xl border border-white/10 bg-[#13201A] p-5">
              <div className="flex items-center justify-between text-xs text-[#8E9F96]">
                <span>Total Users</span>
                <Users className="h-4 w-4 text-[#A3B3AA]" />
              </div>
              <p className="mt-2 font-mono text-2xl font-bold text-[#F3F6F4] tabular-nums">
                {metrics.totalUsers}
              </p>
              <p className="mt-1 text-xs text-[#4ADE80] tabular-nums">
                {metrics.onlinePlayers} online now
              </p>
            </div>

            <div className="rounded-xl border border-white/10 bg-[#13201A] p-5">
              <div className="flex items-center justify-between text-xs text-[#8E9F96]">
                <span>Verified Deposits</span>
                <Wallet className="h-4 w-4 text-[#A3B3AA]" />
              </div>
              <p className="mt-2 font-mono text-2xl font-bold text-[#F3F6F4] tabular-nums">
                {metrics.totalApprovedDepositsETB.toLocaleString()} ETB
              </p>
              <p className="mt-1 text-xs text-[#FDE047] tabular-nums">
                {metrics.pendingDepositsCount} pending OCR review
              </p>
            </div>

            <div className="rounded-xl border border-white/10 bg-[#13201A] p-5">
              <div className="flex items-center justify-between text-xs text-[#8E9F96]">
                <span>Pending Withdrawals</span>
                <Clock className="h-4 w-4 text-[#A3B3AA]" />
              </div>
              <p className="mt-2 font-mono text-2xl font-bold text-[#F3F6F4] tabular-nums">
                {metrics.pendingWithdrawalsETB.toLocaleString()} ETB
              </p>
              <p className="mt-1 text-xs text-[#A3B3AA] tabular-nums">
                {metrics.pendingWithdrawalsCount} requests in queue
              </p>
            </div>

            <div className="rounded-xl border border-[#D4AF37]/30 bg-[#182922] p-5">
              <div className="flex items-center justify-between text-xs text-[#D4AF37]">
                <span>10% Commission Earned</span>
                <TrendingUp className="h-4 w-4 text-[#D4AF37]" />
              </div>
              <p className="mt-2 font-mono text-2xl font-bold text-[#D4AF37] tabular-nums">
                {metrics.totalCommissionEarnedETB.toLocaleString()} ETB
              </p>
              <p className="mt-1 text-xs text-[#CBD5CF] tabular-nums">
                {metrics.completedMatchesCount} settled matches
              </p>
            </div>

            <div className="rounded-xl border border-white/10 bg-[#13201A] p-5">
              <div className="flex items-center justify-between text-xs text-[#8E9F96]">
                <span>Live Matches</span>
                <ShieldCheck className="h-4 w-4 text-[#A3B3AA]" />
              </div>
              <p className="mt-2 font-mono text-2xl font-bold text-[#F3F6F4] tabular-nums">
                {metrics.activeMatchesCount}
              </p>
              <p className="mt-1 text-xs text-[#8E9F96]">Active tables on board</p>
            </div>
          </div>

          <div className="overflow-hidden rounded-2xl border border-white/10 bg-[#13201A]">
            <div className="border-b border-white/10 px-5 py-4">
              <h2 className="font-display text-base font-semibold text-[#F3F6F4]">
                Recent Match Commission Settlements
              </h2>
            </div>
            <table className="w-full text-left text-xs">
              <thead className="border-b border-white/10 bg-[#0E1814] text-[#8E9F96]">
                <tr>
                  <th className="px-5 py-3 font-medium">Winner</th>
                  <th className="px-5 py-3 font-medium text-right">Stake / Player</th>
                  <th className="px-5 py-3 font-medium text-right">Total Pool</th>
                  <th className="px-5 py-3 font-medium text-right">10% Fee Earned</th>
                  <th className="px-5 py-3 font-medium text-right">Winner Payout</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/5 font-mono tabular-nums">
                {safeDashboardRecentMatches.map((m) => (
                  <tr key={m.id} className="hover:bg-white/[0.02]">
                    <td className="px-5 py-3 font-sans font-medium text-[#F3F6F4]">
                      {m.winnerName}
                    </td>
                    <td className="px-5 py-3 text-right text-[#CBD5CF]">{m.stakeETB} ETB</td>
                    <td className="px-5 py-3 text-right text-[#CBD5CF]">{m.poolETB} ETB</td>
                    <td className="px-5 py-3 text-right text-[#D4AF37]">
                      +{m.commissionETB} ETB
                    </td>
                    <td className="px-5 py-3 text-right text-[#4ADE80]">
                      {m.poolETB - m.commissionETB} ETB
                    </td>
                  </tr>
                ))}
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
            <div className="relative flex-1 min-w-[240px] max-w-md">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[#8E9F96]" />
              <input
                type="text"
                value={depositSearch}
                onChange={(e) => setDepositSearch(e.target.value)}
                placeholder="Search by phone number or reference ID..."
                aria-label="Search deposits by phone number or reference ID"
                className="w-full rounded-lg border border-white/15 bg-[#0E1814] py-2 pl-9 pr-9 text-xs text-[#F3F6F4] placeholder:text-[#73857C] focus:border-[#D4AF37] focus:outline-none"
              />
              {depositSearch && (
                <button
                  type="button"
                  onClick={() => setDepositSearch('')}
                  aria-label="Clear deposit search"
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded p-0.5 text-[#8E9F96] hover:text-[#F3F6F4] cursor-pointer"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>

            <div className="flex items-center gap-3 text-xs text-[#A3B3AA] font-mono tabular-nums">
              <span>
                Showing {filteredSortedDeposits.length} of {safeDashboardDeposits.length} deposits
              </span>
            </div>
          </div>

          <div className="overflow-x-auto rounded-2xl border border-white/10 bg-[#13201A]">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-white/10 bg-[#0E1814] text-[#8E9F96]">
                <tr>
                  <th className="px-4 py-3 font-medium">Player &amp; Phone</th>
                  <th className="px-4 py-3 font-medium">Transaction Ref ID</th>
                  <th className="px-4 py-3 font-medium">Method &amp; OCR</th>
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
                      <span>Amount</span>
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
                      <span>Submitted</span>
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
                  <th className="px-4 py-3 font-medium">Screenshot</th>
                  <th className="px-4 py-3 font-medium">Status</th>
                  <th className="px-4 py-3 font-medium text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/5">
                {filteredSortedDeposits.length === 0 ? (
                  <tr>
                    <td colSpan={8} className="px-4 py-10 text-center text-xs text-[#8E9F96]">
                      No deposits match &ldquo;{depositSearch.trim()}&rdquo;.{' '}
                      <button
                        type="button"
                        onClick={() => setDepositSearch('')}
                        className="text-[#D4AF37] hover:underline cursor-pointer"
                      >
                        Clear filter
                      </button>
                    </td>
                  </tr>
                ) : (
                  filteredSortedDeposits.map((dep) => (
                    <tr key={dep.id} className="hover:bg-white/[0.02]">
                      <td className="px-4 py-3">
                        <p className="font-medium text-[#F3F6F4]">{dep.userName}</p>
                        <p className="font-mono text-[11px] text-[#8E9F96]">
                          {dep.userPhone || 'N/A'}
                        </p>
                      </td>
                      <td className="px-4 py-3 font-mono text-[#D4AF37]">{dep.transactionCode}</td>
                      <td className="px-4 py-3 text-[#A3B3AA]">
                        <span>
                          {dep.paymentMethod} · {dep.confidence}
                        </span>
                        {dep.extractedAmountETB ? (
                          <span className="block text-[11px] text-[#8E9F96] tabular-nums">
                            OCR: {dep.extractedAmountETB.toLocaleString()} ETB
                            {dep.mismatchFlag ? ' · Mismatch' : ''}
                          </span>
                        ) : null}
                      </td>
                      <td className="px-4 py-3 text-right font-mono font-semibold text-[#F3F6F4] tabular-nums">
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
                              alt={`Preview ${dep.transactionCode}`}
                              className="h-9 w-7 rounded border border-white/15 object-cover"
                            />
                            <Eye className="h-3.5 w-3.5" />
                            <span>Inspect</span>
                          </button>
                        ) : (
                          <span className="text-[#73857C]">Manual Ref Entry</span>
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
                          {dep.status}
                        </span>
                      </td>
                      <td className="px-4 py-3 text-right">
                        {dep.status === 'Pending Review' ? (
                          <div className="inline-flex items-center gap-2">
                            <button
                              type="button"
                              onClick={() => reviewDeposit(dep.id, 'approve')}
                              className="inline-flex items-center gap-1 rounded bg-[#16A34A] px-2.5 py-1.5 text-[11px] font-semibold text-white hover:bg-[#15803D] cursor-pointer whitespace-nowrap"
                            >
                              <Check className="h-3 w-3" />
                              Approve / Confirm Deposit
                            </button>
                            <button
                              type="button"
                              onClick={() => reviewDeposit(dep.id, 'reject')}
                              className="inline-flex items-center gap-1 rounded bg-[#DC2626]/20 px-2.5 py-1.5 text-[11px] font-semibold text-[#FCA5A5] hover:bg-[#DC2626]/35 cursor-pointer whitespace-nowrap"
                            >
                              <X className="h-3 w-3" />
                              Reject
                            </button>
                          </div>
                        ) : (
                          <span className="text-[#73857C]">
                            {dep.status === 'Verified' ? 'Verified' : 'Rejected'}
                          </span>
                        )}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* WITHDRAWAL QUEUE */}
      {tab === 'withdrawals' && (
        <div className="overflow-x-auto rounded-2xl border border-white/10 bg-[#13201A]">
          <table className="w-full text-left text-xs">
            <thead className="border-b border-white/10 bg-[#0E1814] text-[#8E9F96]">
              <tr>
                <th className="px-4 py-3 font-medium">Player</th>
                <th className="px-4 py-3 font-medium">Payout Destination</th>
                <th className="px-4 py-3 font-medium">Submitted &amp; 24h Window</th>
                <th className="px-4 py-3 font-medium text-right">Amount</th>
                <th className="px-4 py-3 font-medium">Status</th>
                <th className="px-4 py-3 font-medium text-right">Actions</th>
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
                      {wd.payoutMethod} · {wd.payoutAccount} ({wd.accountHolder})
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
                          Auto-refund in {hrsRemaining}h {String(minsRemaining).padStart(2, '0')}m
                        </span>
                      ) : wd.processedAt ? (
                        <span className="text-[#73857C]">
                          Closed{' '}
                          {new Date(wd.processedAt).toLocaleTimeString([], {
                            hour: '2-digit',
                            minute: '2-digit',
                          })}
                        </span>
                      ) : null}
                    </td>
                    <td className="px-4 py-3 text-right font-mono font-semibold text-[#F3F6F4] tabular-nums">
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
                        {wd.status === 'Approved' ? 'Sent' : wd.status}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-right">
                      {wd.status === 'Pending' ? (
                        <div className="inline-flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => reviewWithdrawal(wd.id, 'approve')}
                            className="inline-flex items-center gap-1 rounded bg-[#16A34A] px-2.5 py-1.5 text-[11px] font-semibold text-white hover:bg-[#15803D] cursor-pointer whitespace-nowrap"
                          >
                            <Check className="h-3 w-3" />
                            Mark Sent
                          </button>
                          <button
                            type="button"
                            onClick={() => reviewWithdrawal(wd.id, 'reject')}
                            className="inline-flex items-center gap-1 rounded bg-[#DC2626]/20 px-2.5 py-1.5 text-[11px] font-semibold text-[#FCA5A5] hover:bg-[#DC2626]/35 cursor-pointer whitespace-nowrap"
                          >
                            <X className="h-3 w-3" />
                            Reject &amp; Refund
                          </button>
                        </div>
                      ) : (
                        <span className="text-[#73857C]">
                          {wd.status === 'Expired / Refunded'
                            ? 'Auto-Refunded'
                            : wd.status === 'Rejected'
                              ? 'Refunded'
                              : 'Processed'}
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
            className="space-y-4 rounded-2xl border border-white/10 bg-[#13201A] p-6 lg:col-span-5"
          >
            <div className="flex items-center gap-2 text-[#D4AF37]">
              <MessageSquareText className="h-4 w-4" />
              <h2 className="font-display text-lg font-semibold text-[#F3F6F4]">
                Bank SMS Auto-Match Webhook
              </h2>
            </div>
            <p className="text-xs leading-relaxed text-[#A3B3AA]">
              Forward Telebirr or CBE SMS notifications to{' '}
              <span className="font-mono text-[#E5ECE8]">POST /api/webhooks/sms</span> or submit a
              verification SMS below to auto-approve matching pending deposits.
            </p>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <label className="block text-[11px] text-[#8E9F96]">Channel</label>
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
                <label className="block text-[11px] text-[#8E9F96]">Amount (ETB)</label>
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
                Transaction Reference ID
              </label>
              <input
                type="text"
                required
                minLength={4}
                value={smsRefInput}
                onChange={(e) => setSmsRefInput(e.target.value.toUpperCase())}
                placeholder="e.g. TB-2026-441820 or FT231048921"
                className="mt-1 w-full rounded-lg border border-white/15 bg-[#0E1814] px-3 py-2 font-mono text-xs text-[#F3F6F4]"
              />
            </div>

            <div>
              <label className="block text-[11px] text-[#8E9F96]">
                Raw SMS Body (optional)
              </label>
              <textarea
                rows={3}
                value={smsRawInput}
                onChange={(e) => setSmsRawInput(e.target.value)}
                placeholder="You have received 500 ETB from ... Ref TB-2026-441820"
                className="mt-1 w-full rounded-lg border border-white/15 bg-[#0E1814] px-3 py-2 text-xs text-[#F3F6F4]"
              />
            </div>

            <button
              type="submit"
              disabled={submittingSms}
              className="w-full rounded-lg bg-[#D4AF37] px-4 py-2.5 text-xs font-semibold text-[#0A110E] hover:bg-[#E5C158] disabled:opacity-50 transition-colors cursor-pointer"
            >
              {submittingSms ? 'Matching SMS...' : 'Log SMS & Auto-Match Deposit'}
            </button>
          </form>

          <div className="overflow-x-auto rounded-2xl border border-white/10 bg-[#13201A] p-6 lg:col-span-7">
            <h2 className="font-display text-lg font-semibold text-[#F3F6F4]">
              Received Bank SMS Logs (receivedBankSMS)
            </h2>
            <div className="mt-4 space-y-3">
              {safeDashboardSmsLogs.length === 0 ? (
                <p className="py-10 text-center text-xs text-[#8E9F96]">
                  No incoming Telebirr/CBE SMS webhook logs recorded yet.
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
                        <span className="text-[#8E9F96]">· {sms.channel}</span>
                      </div>
                      <p className="break-words text-xs text-[#A3B3AA]">{sms.rawText}</p>
                      <p className="font-mono text-[11px] text-[#73857C] tabular-nums">
                        {new Date(sms.receivedAt).toLocaleString()}
                      </p>
                    </div>
                    <span
                      className={`text-xs font-semibold shrink-0 ${
                        sms.matched ? 'text-[#4ADE80]' : 'text-[#FDE047]'
                      }`}
                    >
                      {sms.matched ? 'Auto-Matched & Credited' : 'Unmatched'}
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
          <div className="space-y-5 rounded-2xl border border-white/10 bg-[#13201A] p-6 lg:col-span-5">
            <h2 className="font-display text-lg font-semibold text-[#F3F6F4]">
              Stake Tiers &amp; Limits
            </h2>

            <div>
              <span className="block text-xs font-medium text-[#CBD5CF]">
                Active Stake Tiers (ETB)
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
                        aria-label={`Remove ${tier} ETB tier`}
                        onClick={() =>
                          saveSystemConfig(
                            safeStakeTiers.filter((t) => t !== tier)
                          )
                        }
                        className="text-[#FCA5A5] hover:text-white cursor-pointer"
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
                  onClick={() => {
                    const val = Number(newTierInput);
                    if (val >= 100 && !safeStakeTiers.includes(val)) {
                      saveSystemConfig([...safeStakeTiers, val]);
                    }
                  }}
                  className="inline-flex items-center gap-1 rounded-lg bg-[#D4AF37] px-3 py-2 text-xs font-semibold text-[#0A110E] hover:bg-[#E5C158] cursor-pointer whitespace-nowrap"
                >
                  <Plus className="h-3.5 w-3.5" />
                  Add Tier
                </button>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <div>
                <label className="block text-[11px] text-[#8E9F96]">Min Deposit (ETB)</label>
                <input
                  type="number"
                  value={minDepositDraft}
                  onChange={(e) => setMinDepositDraft(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-white/15 bg-[#0E1814] px-3 py-2 font-mono text-xs text-[#F3F6F4]"
                />
              </div>
              <div>
                <label className="block text-[11px] text-[#8E9F96]">Max Deposit (ETB)</label>
                <input
                  type="number"
                  value={maxDepositDraft}
                  onChange={(e) => setMaxDepositDraft(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-white/15 bg-[#0E1814] px-3 py-2 font-mono text-xs text-[#F3F6F4]"
                />
              </div>
              <div>
                <label className="block text-[11px] text-[#8E9F96]">Commission (%)</label>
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
              onClick={() => saveSystemConfig()}
              className="w-full rounded-lg border border-[#D4AF37]/50 bg-[#D4AF37]/15 px-4 py-2.5 text-xs font-semibold text-[#D4AF37] hover:bg-[#D4AF37]/25 transition-colors cursor-pointer"
            >
              Save Platform Parameters
            </button>
          </div>

          <div className="overflow-x-auto rounded-2xl border border-white/10 bg-[#13201A] p-6 lg:col-span-7">
            <h2 className="font-display text-lg font-semibold text-[#F3F6F4]">
              Player Accounts &amp; Balances
            </h2>
            <table className="mt-4 w-full text-left text-xs">
              <thead className="border-b border-white/10 text-[#8E9F96]">
                <tr>
                  <th className="py-2 font-medium">Player</th>
                  <th className="py-2 font-medium text-right">Balance</th>
                  <th className="py-2 font-medium">Status</th>
                  <th className="py-2 font-medium text-right">Controls</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/5">
                {safeDashboardUsers.map((u) => (
                  <tr key={u.id}>
                    <td className="py-3 text-[#F3F6F4]">
                      {u.displayName}{' '}
                      <span className="font-mono text-[11px] text-[#8E9F96]">{u.handle}</span>
                    </td>
                    <td className="py-3 text-right font-mono font-semibold text-[#D4AF37] tabular-nums">
                      {u.balanceETB.toLocaleString()} ETB
                    </td>
                    <td className="py-3">
                      <span
                        className={
                          u.status === 'active' ? 'text-[#4ADE80]' : 'text-[#FCA5A5]'
                        }
                      >
                        {u.status}
                      </span>
                    </td>
                    <td className="py-3 text-right">
                      <div className="inline-flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => updateUser(u.id, { balanceDelta: 500 })}
                          className="rounded border border-white/15 px-2 py-1 font-mono text-[11px] text-[#CBD5CF] hover:border-[#D4AF37] cursor-pointer"
                        >
                          +500
                        </button>
                        <button
                          type="button"
                          onClick={() => updateUser(u.id, { clearCooldown: true })}
                          className="rounded border border-white/15 px-2 py-1 text-[11px] text-[#CBD5CF] hover:border-[#D4AF37] cursor-pointer whitespace-nowrap"
                        >
                          Clear 2h Lock
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            updateUser(u.id, {
                              status: u.status === 'active' ? 'suspended' : 'active',
                            })
                          }
                          className="rounded border border-white/15 px-2 py-1 text-[11px] text-[#FCA5A5] hover:border-[#DC2626] cursor-pointer"
                        >
                          {u.status === 'active' ? 'Suspend' : 'Activate'}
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
          className="fixed inset-0 z-[120] flex items-center justify-center bg-black/80 p-6"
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
                  Submitted {new Date(inspectScreenshot.createdAt).toLocaleString()}
                  {inspectScreenshot.provider === 'cloudinary' ? ' · Cloudinary CDN' : ''}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setInspectScreenshot(null)}
                className="rounded-lg border border-white/15 px-3 py-1.5 text-xs text-[#CBD5CF] hover:text-white cursor-pointer"
              >
                Close
              </button>
            </div>
            <img
              src={inspectScreenshot.url}
              alt={`Receipt for ${inspectScreenshot.txCode}`}
              className="w-full rounded-lg border border-white/10"
            />
            {inspectScreenshot.status === 'Pending Review' && (
              <div className="mt-4 space-y-3 border-t border-white/10 pt-4">
                <input
                  type="text"
                  value={rejectNoteDraft}
                  onChange={(e) => setRejectNoteDraft(e.target.value)}
                  placeholder="Optional rejection note for user (if rejecting)"
                  className="w-full rounded-lg border border-white/15 bg-[#0E1814] px-3 py-2 text-xs text-[#F3F6F4] focus:border-[#D4AF37] focus:outline-none"
                />
                <div className="flex flex-wrap items-center justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => reviewDeposit(inspectScreenshot.id, 'reject', rejectNoteDraft)}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-[#DC2626]/20 px-4 py-2 text-xs font-semibold text-[#FCA5A5] hover:bg-[#DC2626]/35 cursor-pointer"
                  >
                    <X className="h-3.5 w-3.5" />
                    Reject
                  </button>
                  <button
                    type="button"
                    onClick={() => reviewDeposit(inspectScreenshot.id, 'approve')}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-[#16A34A] px-4 py-2 text-xs font-semibold text-white hover:bg-[#15803D] cursor-pointer"
                  >
                    <Check className="h-3.5 w-3.5" />
                    Approve / Confirm Deposit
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
          aria-label="New Deposit Notifications"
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
                      New Deposit Screenshot Uploaded
                    </p>
                    <button
                      type="button"
                      onClick={() =>
                        setDepositToasts((prev) => prev.filter((t) => t.id !== item.id))
                      }
                      aria-label="Dismiss deposit alert"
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
                    submitted{' '}
                    <span className="font-mono font-semibold text-[#D4AF37] tabular-nums">
                      {item.amountETB.toLocaleString()} ETB
                    </span>
                  </p>
                  <div className="mt-2 flex items-center justify-between gap-2">
                    <span className="font-mono text-[11px] text-[#8E9F96]">
                      Ref: {item.transactionCode}
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        setTab('deposits');
                        setDepositToasts((prev) => prev.filter((t) => t.id !== item.id));
                      }}
                      className="rounded-md bg-[#D4AF37] px-2.5 py-1 text-[11px] font-semibold text-[#0A110E] hover:bg-[#E5C158] transition-colors cursor-pointer whitespace-nowrap"
                    >
                      Review Deposit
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
