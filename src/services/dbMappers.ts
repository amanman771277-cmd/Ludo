import type {
  DepositRecord,
  LedgerEntry,
  PayoutAccountSettings,
  SmsLogRecord,
  SystemConfig,
  UserMatchRecord,
  UserMatchStats,
  UserProfile,
  WithdrawalRequest,
} from '../shared/types';
import { activeFirebaseConfigInfo, BOOTSTRAP_ADMIN_EMAIL } from '../firebase';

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
  const wins = Number(data.wins ?? 0);
  const losses = Number(data.losses ?? 0);
  const matchesPlayed = Number(data.matchesPlayed ?? wins + losses);
  const rawStats = data.matchStats as UserMatchStats | undefined;
  const matchStats =
    rawStats && typeof rawStats.totalGames === 'number'
      ? rawStats
      : computeMatchStats(matchesPlayed, wins, losses);

  const rawHistory = Array.isArray(data.matchHistory)
    ? (data.matchHistory as UserMatchRecord[])
    : data.matchHistory && typeof data.matchHistory === 'object'
      ? (Object.values(data.matchHistory as Record<string, UserMatchRecord>) as UserMatchRecord[])
      : [];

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
    matchHistory: rawHistory,
    payoutSettings: (data.payoutSettings as PayoutAccountSettings | undefined) ?? undefined,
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
