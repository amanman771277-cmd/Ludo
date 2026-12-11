import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  compactTransactionRef,
  doesSmsRecordMatchRef,
  parseBankSmsPayload,
  verifyDepositMatch,
} from '../src/shared/smsParser.ts';
import { calculateMatchEconomics, getMatchCommissionPercent } from '../src/shared/feeCalculator.ts';
import {
  ALL_SEAT_COLORS,
  getActiveSeatOrder,
} from '../src/shared/ludoEngine.ts';
import {
  mergeMatchHistories,
  normalizeFavoriteEntries,
  reconcileUserProfileProgress,
} from '../src/shared/matchHistory.ts';
import type {
  AdminDashboardPayload,
  ChallengeInvite,
  DepositAuditLogEntry,
  DepositRecord,
  FavoritePlayerEntry,
  LedgerEntry,
  LudoTableRoom,
  MatchState,
  PlayerCountOption,
  PlayerSeatColor,
  SmsLogRecord,
  SystemConfig,
  TableInvite,
  UserMatchRecord,
  UserMatchStats,
  UserProfile,
  WithdrawalRequest,
} from '../src/shared/types.ts';
import type { TelegramRtdbLoadResult } from './rtdbBridge.ts';

/**
 * Server-authoritative store for Addis Ludo Club.
 *
 * FIREBASE / PRODUCTION INTEGRATION HOOKS:
 * - Replace the `users`, `deposits`, `withdrawals`, and `usedTransactionCodes` Maps
 *   with Cloud Firestore collections (`users/{uid}`, `deposits/{id}`, `withdrawals/{id}`,
 *   `txCodes/{normalizedCode}`).
 * - Wrap deposit approvals, stake locking, and match payouts inside
 *   `firestore.runTransaction(...)` to guarantee atomic balance updates.
 * - Replace `matches` Map + WebSocket broadcasts with Firebase Realtime Database
 *   (`matches/{matchId}`) or Firestore snapshot listeners (`onSnapshot`).
 */
export const WITHDRAWAL_REFUND_WINDOW_MS = 24 * 60 * 60 * 1000; // 24 hours
const NOT_FOUND_SMS_REASON = 'Transaction ID not found in received bank SMS records.';

export class ClubStore {
  config: SystemConfig = {
    stakeTiers: [100, 200, 500, 1000],
    minDepositETB: 100,
    maxDepositETB: 50000,
    commissionRate: 0.05,
    withdrawalCooldownMs: 2 * 60 * 60 * 1000, // 2 hours (7,200,000 ms)
    withdrawalRefundWindowMs: WITHDRAWAL_REFUND_WINDOW_MS,
  };

  users = new Map<string, UserProfile>();
  private phoneToUserId = new Map<string, string>();
  private userCredentials = new Map<string, { salt: string; hash: string }>();
  private sessionTokens = new Map<string, string>();
  private revokedTokens = new Set<string>();
  private pendingUserNotices = new Map<string, string[]>();
  usedTransactionCodes = new Set<string>();
  deposits: DepositRecord[] = [];
  withdrawals: WithdrawalRequest[] = [];
  ledger: LedgerEntry[] = [];
  smsLogs: SmsLogRecord[] = [];
  depositAuditLogs: DepositAuditLogEntry[] = [];
  challenges = new Map<string, ChallengeInvite>();
  tables = new Map<string, LudoTableRoom>();
  tableInvites = new Map<string, TableInvite>();
  matches = new Map<string, MatchState>();
  recentMatches: AdminDashboardPayload['recentMatches'] = [];
  private lockedMatchUserKeys = new Set<string>();
  private settledMatchUserKeys = new Set<string>();
  private lastUserActivityAt = new Map<string, number>();

  totalCommissionEarnedETB = 0;
  completedMatchesCount = 0;

  // Admin auth state
  readonly adminPhone: string;
  readonly adminEmails = new Set([
    'amanman771277@gmail.com',
    'amanuelyohannes929@gmail.com',
  ]);
  readonly adminTelegramUsernames = new Set(
    (process.env.ADMIN_TELEGRAM_USERNAMES || 'amanman777')
      .split(',')
      .map((s) => s.trim().replace(/^@+/, '').toLowerCase())
      .filter((s) => /^[a-z0-9_]{2,32}$/.test(s))
  );
  private adminTokens = new Set<string>();
  private revokedAdminTokens = new Set<string>();
  private readonly sessionSigningKey: Buffer;
  private snapshotSaveTimer: ReturnType<typeof setTimeout> | null = null;

  constructor() {
    this.adminPhone = this.normalizePhone(process.env.ADMIN_PHONE || '0977127799') ?? '0977127799';
    const secretSeed =
      (process.env.SESSION_SECRET ?? '').trim() ||
      (process.env.TELEGRAM_BOT_TOKEN ?? '').trim() ||
      (process.env.FIREBASE_DATABASE_SECRET ?? '').trim() ||
      (process.env.ADMIN_PASSCODE ?? '').trim() ||
      (process.env.GEMINI_API_KEY ?? '').trim();
    this.sessionSigningKey = secretSeed
      ? crypto.createHmac('sha256', 'addis-ludo-club-session-v1').update(secretSeed).digest()
      : crypto.randomBytes(32);
    this.seedInitialState();
    this.loadSnapshotFromDisk();
    if (this.hasDiskPersistence() && typeof process !== 'undefined') {
      const flushOnExit = () => {
        this.flushSnapshotSync();
      };
      process.once('beforeExit', flushOnExit);
      process.once('SIGTERM', flushOnExit);
      process.once('SIGINT', flushOnExit);
    }
  }

  hasDiskPersistence(): boolean {
    return Boolean(this.getSnapshotFilePath());
  }

  markMatchStakeLocked(matchId: string, userId: string): void {
    if (!matchId || !userId) return;
    this.lockedMatchUserKeys.add(`${matchId}:${userId}`);
  }

  markMatchSettled(matchId: string, userId: string): void {
    if (!matchId || !userId) return;
    const key = `${matchId}:${userId}`;
    this.settledMatchUserKeys.add(key);
    this.lockedMatchUserKeys.delete(key);
  }

  private getSnapshotFilePath(): string | null {
    if (
      process.env.VERCEL ||
      process.env.AWS_LAMBDA_FUNCTION_NAME ||
      process.env.DISABLE_CLUB_DISK_SNAPSHOT === '1'
    ) {
      return null;
    }
    const custom = (process.env.CLUB_SNAPSHOT_FILE ?? '').trim();
    if (custom) return path.resolve(custom);
    return path.resolve(process.cwd(), '.data', 'club-store.json');
  }

  private loadSnapshotFromDisk(): void {
    const filePath = this.getSnapshotFilePath();
    if (!filePath || !fs.existsSync(filePath)) return;
    try {
      const raw = fs.readFileSync(filePath, 'utf8');
      if (!raw.trim()) return;
      const snap = JSON.parse(raw) as {
        config?: SystemConfig;
        users?: UserProfile[];
        phoneToUserId?: Array<[string, string]>;
        userCredentials?: Array<[string, { salt: string; hash: string }]>;
        usedTransactionCodes?: string[];
        deposits?: DepositRecord[];
        withdrawals?: WithdrawalRequest[];
        ledger?: LedgerEntry[];
        smsLogs?: SmsLogRecord[];
        depositAuditLogs?: DepositAuditLogEntry[];
        recentMatches?: AdminDashboardPayload['recentMatches'];
        lockedMatchUserKeys?: string[];
        settledMatchUserKeys?: string[];
        totalCommissionEarnedETB?: number;
        completedMatchesCount?: number;
      };

      if (snap.config && Array.isArray(snap.config.stakeTiers) && snap.config.stakeTiers.length > 0) {
        this.config = { ...this.config, ...snap.config };
      }
      if (Array.isArray(snap.users)) {
        for (const u of snap.users) {
          if (!u || !u.id || u.isBot || u.id === 'usr_admin') continue;
          const cleanHistory = mergeMatchHistories(u.matchHistory);
          const merged = reconcileUserProfileProgress(this.users.get(u.id), {
            ...u,
            online: false,
            ...(u.authProvider === 'telegram'
              ? { isAdmin: this.isAdminTelegramUsername(u.telegramUsername) }
              : {}),
            matchHistory: cleanHistory,
          });
          this.users.set(u.id, merged);
          for (const m of cleanHistory) {
            const mId = (m.matchId || m.id || '').trim();
            if (mId) this.settledMatchUserKeys.add(`${mId}:${u.id}`);
          }
        }
      }
      if (Array.isArray(snap.phoneToUserId)) {
        for (const [phone, uid] of snap.phoneToUserId) {
          if (phone && uid && uid !== 'usr_admin') {
            this.phoneToUserId.set(phone, uid);
          }
        }
      }
      if (Array.isArray(snap.userCredentials)) {
        for (const [uid, cred] of snap.userCredentials) {
          if (uid && uid !== 'usr_admin' && cred?.salt && cred?.hash) {
            this.userCredentials.set(uid, cred);
          }
        }
      }
      if (Array.isArray(snap.usedTransactionCodes)) {
        for (const code of snap.usedTransactionCodes) {
          if (typeof code === 'string' && code) this.usedTransactionCodes.add(code);
        }
      }
      if (Array.isArray(snap.deposits)) this.deposits = snap.deposits.slice(0, 500);
      if (Array.isArray(snap.withdrawals)) this.withdrawals = snap.withdrawals.slice(0, 500);
      if (Array.isArray(snap.ledger)) this.ledger = snap.ledger.slice(0, 800);
      if (Array.isArray(snap.smsLogs)) this.smsLogs = snap.smsLogs.slice(0, 200);
      if (Array.isArray(snap.depositAuditLogs)) {
        this.depositAuditLogs = snap.depositAuditLogs.slice(0, 300);
      }
      if (Array.isArray(snap.recentMatches)) {
        this.recentMatches = snap.recentMatches.slice(0, 100);
      }
      if (Array.isArray(snap.lockedMatchUserKeys)) {
        for (const k of snap.lockedMatchUserKeys) {
          if (typeof k === 'string' && k) this.lockedMatchUserKeys.add(k);
        }
      }
      if (Array.isArray(snap.settledMatchUserKeys)) {
        for (const k of snap.settledMatchUserKeys) {
          if (typeof k === 'string' && k) this.settledMatchUserKeys.add(k);
        }
      }
      if (typeof snap.totalCommissionEarnedETB === 'number' && Number.isFinite(snap.totalCommissionEarnedETB)) {
        this.totalCommissionEarnedETB = snap.totalCommissionEarnedETB;
      }
      if (typeof snap.completedMatchesCount === 'number' && Number.isFinite(snap.completedMatchesCount)) {
        this.completedMatchesCount = snap.completedMatchesCount;
      }
    } catch {
      // Ignore corrupt snapshot file cleanly
    }
  }

  flushSnapshotSync(): void {
    const filePath = this.getSnapshotFilePath();
    if (!filePath) return;
    if (this.snapshotSaveTimer) {
      clearTimeout(this.snapshotSaveTimer);
      this.snapshotSaveTimer = null;
    }
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      const payload = {
        savedAt: Date.now(),
        config: this.config,
        users: Array.from(this.users.values()).filter((u) => !u.isBot && u.id !== 'usr_admin'),
        phoneToUserId: Array.from(this.phoneToUserId.entries()).filter(([, uid]) => uid !== 'usr_admin'),
        userCredentials: Array.from(this.userCredentials.entries()).filter(([uid]) => uid !== 'usr_admin'),
        usedTransactionCodes: Array.from(this.usedTransactionCodes.values()).slice(-2000),
        deposits: this.deposits.slice(0, 500),
        withdrawals: this.withdrawals.slice(0, 500),
        ledger: this.ledger.slice(0, 800),
        smsLogs: this.smsLogs.slice(0, 200),
        depositAuditLogs: this.depositAuditLogs.slice(0, 300),
        recentMatches: this.recentMatches.slice(0, 100),
        lockedMatchUserKeys: Array.from(this.lockedMatchUserKeys.values()).slice(-1000),
        settledMatchUserKeys: Array.from(this.settledMatchUserKeys.values()).slice(-2000),
        totalCommissionEarnedETB: this.totalCommissionEarnedETB,
        completedMatchesCount: this.completedMatchesCount,
      };
      const tmpPath = `${filePath}.tmp`;
      fs.writeFileSync(tmpPath, JSON.stringify(payload), 'utf8');
      fs.renameSync(tmpPath, filePath);
    } catch {
      // Non-fatal in read-only runtimes
    }
  }

  scheduleSnapshotSave(): void {
    if (!this.getSnapshotFilePath()) return;
    if (this.snapshotSaveTimer) return;
    this.snapshotSaveTimer = setTimeout(() => {
      this.snapshotSaveTimer = null;
      this.flushSnapshotSync();
    }, 40);
    if (typeof this.snapshotSaveTimer.unref === 'function') {
      this.snapshotSaveTimer.unref();
    }
  }

  bumpUserRev(user: UserProfile | null | undefined): number {
    if (!user || user.isBot) return 0;
    const next = (typeof user.rev === 'number' && Number.isFinite(user.rev) ? user.rev : 0) + 1;
    user.rev = next;
    return next;
  }

  issueWalletCheckpoint(userId: string): string | undefined {
    const u = this.users.get(userId);
    if (!u || u.isBot || (u.isAdmin && u.authProvider !== 'telegram')) return undefined;
    const now = Date.now();
    const compactHist = mergeMatchHistories(u.matchHistory).slice(0, 30);
    return this.signPayload('alcw1', {
      uid: u.id,
      prv: u.authProvider ?? 'local',
      bal: u.balanceETB,
      lck: u.lockedStakeETB,
      wdl: u.lockedWithdrawalETB ?? 0,
      lda: u.lastDepositAt,
      w: u.wins,
      l: u.losses,
      mp: u.matchesPlayed,
      rev: u.rev ?? 0,
      tier: u.currentTier,
      name: u.displayName,
      hdl: u.handle,
      ...(u.telegramUsername ? { tgu: u.telegramUsername } : {}),
      hist: compactHist,
      iat: now,
      exp: now + 24 * 60 * 60 * 1000,
    });
  }

  hydrateFromWalletCheckpoint(token: string | undefined, expectedUid: string): UserProfile | null {
    const parsed = this.verifySignedPayload<{
      uid?: string;
      prv?: 'telegram' | 'google' | 'local';
      bal?: number;
      lck?: number;
      wdl?: number;
      lda?: number | null;
      w?: number;
      l?: number;
      mp?: number;
      rev?: number;
      tier?: number;
      name?: string;
      hdl?: string;
      tgu?: string;
      hist?: UserMatchRecord[];
      exp?: number;
    }>(token, 'alcw1');

    if (!parsed || parsed.uid !== expectedUid) return null;

    const history = mergeMatchHistories(parsed.hist);
    const wins = Math.max(Number(parsed.w ?? 0) || 0, history.filter((m) => m.result === 'win').length);
    const losses = Math.max(Number(parsed.l ?? 0) || 0, history.filter((m) => m.result === 'loss').length);
    const matchesPlayed = Math.max(Number(parsed.mp ?? 0) || 0, wins + losses, history.length);
    const rev = Math.max(Number(parsed.rev ?? 0) || 0, 1);

    const isTelegramUser = parsed.prv === 'telegram' || /^\d{4,20}$/.test(expectedUid);
    const isTelegramAdmin = isTelegramUser && this.isAdminTelegramUsername(parsed.tgu);

    const checkpointProfile: UserProfile = {
      id: expectedUid,
      authProvider: parsed.prv ?? (/^\d{4,20}$/.test(expectedUid) ? 'telegram' : 'local'),
      ...(isTelegramUser ? { telegramId: expectedUid } : {}),
      ...(parsed.tgu ? { telegramUsername: parsed.tgu } : {}),
      displayName: String(parsed.name ?? `Player ${expectedUid.slice(-4)}`),
      handle: String(parsed.hdl ?? `@tg_${expectedUid.slice(-6)}`),
      isAdmin: isTelegramAdmin,
      balanceETB: Number(parsed.bal ?? 0) || 0,
      lockedStakeETB: Number(parsed.lck ?? 0) || 0,
      lockedWithdrawalETB: Number(parsed.wdl ?? 0) || 0,
      lastDepositAt: typeof parsed.lda === 'number' ? parsed.lda : null,
      online: true,
      currentTier: Number(parsed.tier ?? 100) || 100,
      status: 'active',
      wins,
      losses,
      matchesPlayed,
      matchStats: this.computeMatchStats(matchesPlayed, wins, losses),
      matchHistory: history,
      rev,
    };

    const current = this.users.get(expectedUid);
    const merged = reconcileUserProfileProgress(current, checkpointProfile);
    if (current?.payoutSettings && !merged.payoutSettings) {
      merged.payoutSettings = current.payoutSettings;
    }
    this.users.set(expectedUid, merged);
    for (const m of merged.matchHistory ?? []) {
      const mId = (m.matchId || m.id || '').trim();
      if (mId) this.settledMatchUserKeys.add(`${mId}:${expectedUid}`);
    }
    return merged;
  }

  isAdminTelegramUsername(username?: string | null): boolean {
    const normalized = (username ?? '').trim().replace(/^@+/, '').toLowerCase();
    return Boolean(normalized && this.adminTelegramUsernames.has(normalized));
  }

  issueAdminTokenForVerifiedTelegramAdmin(user: UserProfile | null | undefined): string | undefined {
    if (!user || user.authProvider !== 'telegram' || !user.isAdmin) return undefined;
    if (!this.isAdminTelegramUsername(user.telegramUsername)) return undefined;
    return this.issueAdminToken();
  }

  isDesignatedAdminAccount(account?: {
    email?: string;
    phoneNumber?: string;
    telegramUsername?: string;
  } | null): boolean {
    if (!account) return false;
    const email = account.email?.trim().toLowerCase();
    if (email && this.adminEmails.has(email)) return true;
    if (account.telegramUsername && this.isAdminTelegramUsername(account.telegramUsername)) {
      return true;
    }
    const phone = account.phoneNumber ? this.normalizePhone(account.phoneNumber) : null;
    return Boolean(phone && phone === this.adminPhone);
  }

  normalizePhone(raw: string): string | null {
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

  private hashPassword(password: string): { salt: string; hash: string } {
    const salt = crypto.randomBytes(16).toString('hex');
    const hash = crypto.scryptSync(password, salt, 64).toString('hex');
    return { salt, hash };
  }

  private verifyPassword(password: string, cred: { salt: string; hash: string }): boolean {
    const derived = crypto.scryptSync(password, cred.salt, 64);
    const stored = Buffer.from(cred.hash, 'hex');
    return derived.length === stored.length && crypto.timingSafeEqual(derived, stored);
  }

  private computeMatchStats(totalGames: number, wins: number, losses: number): UserMatchStats {
    const winPercentage =
      totalGames > 0 ? Math.round((wins / totalGames) * 1000) / 10 : 0;
    return {
      totalGames,
      wins,
      losses,
      winPercentage,
    };
  }

  private seedInitialState() {
    const seedUsers: UserProfile[] = [
      {
        id: 'bot_club',
        displayName: 'Addis Club Bot',
        handle: '@club_sparring',
        balanceETB: 999999,
        lockedStakeETB: 0,
        lockedWithdrawalETB: 0,
        lastDepositAt: null,
        online: true,
        isBot: true,
        currentTier: 100,
        status: 'active',
        wins: 0,
        losses: 0,
        matchesPlayed: 0,
        matchStats: this.computeMatchStats(0, 0, 0),
      },
      {
        id: 'usr_admin',
        displayName: 'Club Admin',
        handle: '@admin',
        phoneNumber: this.adminPhone,
        isAdmin: true,
        balanceETB: 0,
        lockedStakeETB: 0,
        lockedWithdrawalETB: 0,
        lastDepositAt: null,
        online: false,
        currentTier: 100,
        status: 'active',
        wins: 0,
        losses: 0,
        matchesPlayed: 0,
        matchStats: this.computeMatchStats(0, 0, 0),
        matchHistory: [],
      },
    ];

    for (const u of seedUsers) {
      this.users.set(u.id, u);
      if (u.phoneNumber) {
        this.phoneToUserId.set(u.phoneNumber, u.id);
      }
    }

    const adminPassword = process.env.ADMIN_PASSCODE?.trim() || '123admin';
    this.userCredentials.set('usr_admin', this.hashPassword(adminPassword));
  }

  registerAccount(input: {
    phoneNumber: string;
    username: string;
    password: string;
  }): { user: UserProfile; authToken: string } {
    const normalizedPhone = this.normalizePhone(input.phoneNumber);
    if (!normalizedPhone) {
      throw Object.assign(new Error('Please enter a valid phone number (e.g. 0911223344).'), {
        statusCode: 400,
      });
    }

    const cleanUsername = input.username.trim().slice(0, 28);
    if (cleanUsername.length < 2) {
      throw Object.assign(new Error('Username must be at least 2 characters.'), {
        statusCode: 400,
      });
    }

    const password = input.password;
    if (!password || password.length < 6) {
      throw Object.assign(new Error('Password must be at least 6 characters.'), {
        statusCode: 400,
      });
    }

    if (this.phoneToUserId.has(normalizedPhone)) {
      throw Object.assign(
        new Error('This phone number is already registered. Only one account per phone number is allowed — please log in.'),
        { statusCode: 409 }
      );
    }

    const id = `usr_${crypto.randomBytes(5).toString('hex')}`;
    const handle = `@${cleanUsername.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '') || 'player'}`;

    const profile: UserProfile = {
      id,
      displayName: cleanUsername,
      handle,
      phoneNumber: normalizedPhone,
      isAdmin: false,
      balanceETB: 0,
      lockedStakeETB: 0,
      lockedWithdrawalETB: 0,
      lastDepositAt: null,
      online: true,
      currentTier: 100,
      status: 'active',
      wins: 0,
      losses: 0,
      matchesPlayed: 0,
      matchStats: this.computeMatchStats(0, 0, 0),
      matchHistory: [],
      rev: 1,
      payoutSettings: {
        preferredMethod: 'Telebirr',
        telebirr: {
          phoneNumber: normalizedPhone,
          accountHolderName: cleanUsername,
        },
      },
    };

    this.users.set(id, profile);
    this.phoneToUserId.set(normalizedPhone, id);
    this.userCredentials.set(id, this.hashPassword(password));

    this.scheduleSnapshotSave();
    this.markUserOnline(id, true);
    const authToken = this.issueSessionToken(id);
    return { user: profile, authToken };
  }

  loginAccount(input: {
    phoneNumber: string;
    password: string;
  }): { user: UserProfile; authToken: string; adminToken?: string } {
    const normalizedPhone = this.normalizePhone(input.phoneNumber);
    if (!normalizedPhone) {
      throw Object.assign(new Error('Please enter a valid phone number.'), { statusCode: 400 });
    }

    const userId = this.phoneToUserId.get(normalizedPhone);
    const user = userId ? this.users.get(userId) : undefined;
    const cred = userId ? this.userCredentials.get(userId) : undefined;

    if (!user || !cred || !this.verifyPassword(input.password, cred)) {
      throw Object.assign(new Error('Invalid phone number or password.'), { statusCode: 401 });
    }

    if (user.status === 'suspended') {
      throw Object.assign(new Error('This account has been suspended.'), { statusCode: 403 });
    }

    this.markUserOnline(user.id, true);
    const authToken = this.issueSessionToken(user.id);
    const isAdmin = Boolean(user.isAdmin && normalizedPhone === this.adminPhone);
    const adminToken = isAdmin ? this.issueAdminToken() : undefined;

    return { user, authToken, adminToken };
  }

  private signPayload(prefix: string, payload: Record<string, unknown>): string {
    const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const sig = crypto
      .createHmac('sha256', this.sessionSigningKey)
      .update(`${prefix}.${encoded}`)
      .digest('base64url');
    return `${prefix}.${encoded}.${sig}`;
  }

  private verifySignedPayload<T extends { exp?: number }>(
    token: string | undefined,
    expectedPrefix: string
  ): T | null {
    if (!token || typeof token !== 'string') return null;
    const parts = token.split('.');
    if (parts.length !== 3 || parts[0] !== expectedPrefix) return null;
    const [prefix, encoded, providedSig] = parts;
    if (!encoded || !providedSig) return null;

    const expectedSig = crypto
      .createHmac('sha256', this.sessionSigningKey)
      .update(`${prefix}.${encoded}`)
      .digest('base64url');

    const a = Buffer.from(providedSig, 'utf8');
    const b = Buffer.from(expectedSig, 'utf8');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return null;
    }

    try {
      const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as T;
      if (typeof parsed.exp === 'number' && Date.now() > parsed.exp) {
        return null;
      }
      return parsed;
    } catch {
      return null;
    }
  }

  private issueSessionToken(userId: string): string {
    const user = this.users.get(userId);
    const now = Date.now();
    const prv: 'telegram' | 'google' | 'local' =
      user?.authProvider === 'telegram'
        ? 'telegram'
        : user?.authProvider === 'google'
          ? 'google'
          : 'local';
    const claims: Record<string, unknown> = {
      uid: userId,
      prv,
      iat: now,
      exp: now + 7 * 24 * 60 * 60 * 1000,
    };
    if (prv === 'telegram' && user) {
      claims.tgName = user.displayName.slice(0, 60);
      claims.tgHandle = user.handle.slice(0, 40);
      if (user.telegramUsername) {
        claims.tgUsername = user.telegramUsername.slice(0, 32);
      }
    }
    const token = this.signPayload('alc1', claims);
    this.sessionTokens.set(token, userId);
    return token;
  }

  verifySessionTokenClaims(token: string | undefined): {
    uid: string;
    prv?: 'telegram' | 'google' | 'local';
    tgName?: string;
    tgHandle?: string;
    tgUsername?: string;
  } | null {
    if (!token || this.revokedTokens.has(token)) return null;
    const memUid = this.sessionTokens.get(token);
    if (memUid) {
      const u = this.users.get(memUid);
      return {
        uid: memUid,
        prv: u?.authProvider,
        tgName: u?.displayName,
        tgHandle: u?.handle,
        tgUsername: u?.telegramUsername,
      };
    }
    const verified = this.verifySignedPayload<{
      uid?: string;
      prv?: 'telegram' | 'google' | 'local';
      tgName?: string;
      tgHandle?: string;
      tgUsername?: string;
      exp?: number;
    }>(token, 'alc1');
    if (!verified?.uid || typeof verified.uid !== 'string') return null;
    return {
      uid: verified.uid,
      prv: verified.prv,
      tgName: verified.tgName,
      tgHandle: verified.tgHandle,
      tgUsername: verified.tgUsername,
    };
  }

  getUserForSessionToken(token: string | undefined): UserProfile | null {
    const claims = this.verifySessionTokenClaims(token);
    if (!claims) return null;
    return this.users.get(claims.uid) ?? null;
  }

  revokeSessionToken(token: string | undefined, adminToken?: string) {
    if (token) {
      this.sessionTokens.delete(token);
      this.revokedTokens.add(token);
      if (this.revokedTokens.size > 1000) {
        const first = this.revokedTokens.values().next().value;
        if (first) this.revokedTokens.delete(first);
      }
    }
    if (adminToken) {
      this.adminTokens.delete(adminToken);
      this.revokedAdminTokens.add(adminToken);
      if (this.revokedAdminTokens.size > 500) {
        const first = this.revokedAdminTokens.values().next().value;
        if (first) this.revokedAdminTokens.delete(first);
      }
    }
  }

  markUserOnline(userId: string, online: boolean) {
    const user = this.users.get(userId);
    if (online) {
      this.lastUserActivityAt.set(userId, Date.now());
      if (user) {
        user.online = !user.isAdmin && !user.isBot && user.status === 'active';
      }
    } else {
      this.lastUserActivityAt.delete(userId);
      if (user) {
        user.online = false;
      }
    }
  }

  isUserActivelyOnline(
    user: UserProfile,
    hasActiveSocketFn?: (uid: string) => boolean
  ): boolean {
    if (!user || user.isBot || user.isAdmin || user.status !== 'active') return false;
    if (hasActiveSocketFn?.(user.id)) return true;
    const lastActive = this.lastUserActivityAt.get(user.id) ?? 0;
    return Boolean(user.online && lastActive > 0 && Date.now() - lastActive <= 90_000);
  }

  getOnlinePlayersForTier(
    tier: number,
    excludeUserId?: string,
    hasActiveSocketFn?: (uid: string) => boolean
  ): UserProfile[] {
    return Array.from(this.users.values()).filter(
      (u) =>
        this.isUserActivelyOnline(u, hasActiveSocketFn) &&
        u.id !== excludeUserId &&
        u.currentTier === tier
    );
  }

  toggleFavoritePlayer(userId: string, target: FavoritePlayerEntry): FavoritePlayerEntry[] {
    const user = this.users.get(userId);
    if (!user || !target.userId || target.userId === userId) {
      return user?.favorites ?? [];
    }
    const current = normalizeFavoriteEntries(user.favorites);
    const exists = current.some((f) => f.userId === target.userId);
    const nextFavorites = exists
      ? current.filter((f) => f.userId !== target.userId)
      : normalizeFavoriteEntries([{ ...target, addedAt: Date.now() }, ...current]);
    user.favorites = nextFavorites;
    this.bumpUserRev(user);
    this.scheduleSnapshotSave();
    return nextFavorites;
  }

  getUserLedger(userId: string): LedgerEntry[] {
    return this.ledger.filter((l) => l.userId === userId).slice(0, 40);
  }

  getUserDeposits(userId: string): DepositRecord[] {
    return this.deposits.filter((d) => d.userId === userId);
  }

  getUserWithdrawals(userId: string): WithdrawalRequest[] {
    return this.withdrawals.filter((w) => w.userId === userId);
  }

  queueUserNotice(userId: string, notice: string) {
    const existing = this.pendingUserNotices.get(userId) ?? [];
    existing.push(notice);
    this.pendingUserNotices.set(userId, existing.slice(-10));
  }

  consumeUserNotices(userId: string): string[] {
    const notices = this.pendingUserNotices.get(userId) ?? [];
    if (notices.length > 0) {
      this.pendingUserNotices.delete(userId);
    }
    return notices;
  }

  processExpiredWithdrawals(now = Date.now()): Array<{
    withdrawal: WithdrawalRequest;
    user: UserProfile | undefined;
    notice: string;
  }> {
    const expiredEvents: Array<{
      withdrawal: WithdrawalRequest;
      user: UserProfile | undefined;
      notice: string;
    }> = [];

    for (const wd of this.withdrawals) {
      if (wd.status !== 'Pending' || now < wd.refundDeadline) {
        continue;
      }

      // Transition atomically before side effects so the same request can never be refunded twice
      wd.status = 'Expired / Refunded';
      wd.processedAt = now;
      if (!wd.adminNote) {
        wd.adminNote = '24-hour processing window expired — automatically refunded';
      }

      const user = this.users.get(wd.userId);
      if (user) {
        user.lockedWithdrawalETB = Math.max(
          0,
          Math.round(((user.lockedWithdrawalETB ?? 0) - wd.amountETB) * 100) / 100
        );
        user.balanceETB = Math.round((user.balanceETB + wd.amountETB) * 100) / 100;
        this.bumpUserRev(user);

        this.ledger.unshift({
          id: `led_${crypto.randomBytes(4).toString('hex')}`,
          userId: user.id,
          type: 'refund',
          amountETB: wd.amountETB,
          description: `Withdrawal auto-refunded (${wd.amountETB.toLocaleString()} ETB · 24h timeout)`,
          status: 'Expired / Refunded',
          createdAt: now,
        });
      }

      const notice = `Your ${wd.amountETB.toLocaleString()} ETB withdrawal request expired after 24 hours without processing and was automatically returned to your Available Balance.`;
      expiredEvents.push({ withdrawal: wd, user, notice });
    }

    if (expiredEvents.length > 0) {
      this.scheduleSnapshotSave();
    }

    return expiredEvents;
  }

  getUserMatchStatistics(userId: string): {
    matchStats: UserMatchStats;
    matchHistory: UserMatchRecord[];
  } {
    const user = this.users.get(userId);
    if (!user) {
      return {
        matchStats: this.computeMatchStats(0, 0, 0),
        matchHistory: [],
      };
    }
    const history = user.matchHistory ?? [];
    const totalGames = user.matchesPlayed ?? history.length;
    const wins = user.wins ?? history.filter((m) => m.result === 'win').length;
    const losses = user.losses ?? Math.max(0, totalGames - wins);
    const matchStats = this.computeMatchStats(totalGames, wins, losses);
    user.matchStats = matchStats;
    return {
      matchStats,
      matchHistory: history,
    };
  }

  getActiveMatchForUser(userId: string): MatchState | null {
    for (const match of this.matches.values()) {
      if (match.phase === 'FINISHED') continue;
      for (const color of ALL_SEAT_COLORS) {
        const seat = match.players[color];
        if (seat && seat.userId === userId && !seat.eliminated) {
          return match;
        }
      }
    }
    return null;
  }

  getActiveTableForUser(userId: string): LudoTableRoom | null {
    for (const table of this.tables.values()) {
      if (
        table.status === 'waiting' &&
        table.seats.some((s) => s.userId === userId)
      ) {
        return table;
      }
    }
    return null;
  }

  getPublicWaitingTables(stakeTier?: number): LudoTableRoom[] {
    return Array.from(this.tables.values())
      .filter(
        (t) =>
          t.status === 'waiting' &&
          t.mode === 'quick_join' &&
          (stakeTier === undefined || t.stakeETB === stakeTier)
      )
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  getPendingTableInvitesForUser(userId: string): TableInvite[] {
    return Array.from(this.tableInvites.values())
      .filter((inv) => {
        if (inv.toUserId !== userId || inv.status !== 'pending') return false;
        const tbl = this.tables.get(inv.tableId);
        return Boolean(tbl && tbl.status === 'waiting');
      })
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  // --- Admin Auth Helpers (Restricted strictly to configured admin phone) ---

  getAdminAuthStatus(): { configured: boolean; mode: 'phone_password' } {
    return { configured: true, mode: 'phone_password' };
  }

  verifyAdminCredentials(
    phoneNumber: string,
    password: string
  ): { user: UserProfile; authToken: string; adminToken: string } {
    const normalizedPhone = this.normalizePhone(phoneNumber);
    if (!normalizedPhone || normalizedPhone !== this.adminPhone) {
      throw Object.assign(
        new Error('Admin panel access is restricted exclusively to the authorized admin phone number.'),
        { statusCode: 403 }
      );
    }

    const result = this.loginAccount({ phoneNumber: normalizedPhone, password });
    if (!result.adminToken) {
      throw Object.assign(new Error('Admin privileges unavailable.'), { statusCode: 403 });
    }
    return {
      user: result.user,
      authToken: result.authToken,
      adminToken: result.adminToken,
    };
  }

  private issueAdminToken(): string {
    const now = Date.now();
    const token = this.signPayload('alc_adm1', {
      role: 'admin',
      iat: now,
      exp: now + 7 * 24 * 60 * 60 * 1000,
    });
    this.adminTokens.add(token);
    return token;
  }

  isValidAdminToken(token: string | undefined): boolean {
    if (!token || this.revokedAdminTokens.has(token)) return false;
    if (this.adminTokens.has(token)) return true;
    const verified = this.verifySignedPayload<{ role?: string; exp?: number }>(token, 'alc_adm1');
    return verified?.role === 'admin';
  }

  getAdminDashboard(hasActiveSocketFn?: (uid: string) => boolean): AdminDashboardPayload {
    const allUsers = Array.from(this.users.values())
      .filter((u) => !u.isBot && !u.isAdmin)
      .map((u) => ({
        ...u,
        online: this.isUserActivelyOnline(u, hasActiveSocketFn),
      }));
    const totalApprovedDepositsETB = this.deposits
      .filter((d) => d.status === 'Verified')
      .reduce((acc, d) => acc + d.requestedAmountETB, 0);
    const pendingDepositsCount = this.deposits.filter((d) => d.status === 'Pending Review').length;
    const pendingWithdrawals = this.withdrawals.filter((w) => w.status === 'Pending');
    const pendingWithdrawalsETB = pendingWithdrawals.reduce((acc, w) => acc + w.amountETB, 0);
    const activeMatchesCount = Array.from(this.matches.values()).filter(
      (m) => m.phase !== 'FINISHED'
    ).length;

    return {
      metrics: {
        totalUsers: allUsers.length,
        onlinePlayers: allUsers.filter((u) => u.online).length,
        totalApprovedDepositsETB,
        pendingDepositsCount,
        pendingWithdrawalsCount: pendingWithdrawals.length,
        pendingWithdrawalsETB,
        totalCommissionEarnedETB: Math.round(this.totalCommissionEarnedETB * 100) / 100,
        activeMatchesCount,
        completedMatchesCount: this.completedMatchesCount,
      },
      deposits: [...this.deposits].sort((a, b) => b.createdAt - a.createdAt),
      withdrawals: [...this.withdrawals].sort((a, b) => b.createdAt - a.createdAt),
      users: allUsers,
      config: { ...this.config, stakeTiers: [...this.config.stakeTiers] },
      smsLogs: [...this.smsLogs].slice(0, 50),
      depositAuditLogs: [...this.depositAuditLogs].slice(0, 100),
      recentMatches: [...this.recentMatches].slice(0, 20),
    };
  }

  recordDepositAuditLog(entry: Omit<DepositAuditLogEntry, 'id'> & { id?: string }): DepositAuditLogEntry {
    const cleanTx = compactTransactionRef(entry.transactionId) || entry.transactionId.trim().toUpperCase();
    const existing = this.depositAuditLogs.find(
      (a) =>
        (entry.depositId && a.depositId === entry.depositId) ||
        (a.userId === entry.userId &&
          compactTransactionRef(a.transactionId) === cleanTx &&
          a.status === entry.status)
    );
    if (existing) {
      return existing;
    }

    const created: DepositAuditLogEntry = {
      id: entry.id || `aud_${crypto.randomBytes(5).toString('hex')}`,
      telegramId: entry.telegramId ?? null,
      userId: entry.userId,
      ...(entry.depositId ? { depositId: entry.depositId } : {}),
      name: entry.name.slice(0, 60),
      amount: Math.round(Number(entry.amount) * 100) / 100,
      transactionId: entry.transactionId.trim().toUpperCase().slice(0, 64),
      channel: entry.channel.slice(0, 40),
      status: entry.status,
      createdAt: entry.createdAt || Date.now(),
    };
    this.depositAuditLogs.unshift(created);
    if (this.depositAuditLogs.length > 300) {
      this.depositAuditLogs.length = 300;
    }
    return created;
  }

  authenticateTelegramUser(input: {
    telegramId: string;
    displayName: string;
    handle: string;
    username?: string;
    authoritativeUsername?: boolean;
    rtdbHydration?: TelegramRtdbLoadResult | null;
    requireRtdb?: boolean;
  }): { user: UserProfile; authToken: string; adminToken?: string; isNewUser: boolean } {
    const telegramId = input.telegramId.trim();

    if (input.rtdbHydration?.status === 'error') {
      throw Object.assign(new Error(input.rtdbHydration.reason), { statusCode: 503 });
    }
    if (input.rtdbHydration?.status === 'unavailable' && input.requireRtdb) {
      throw Object.assign(new Error(input.rtdbHydration.reason), { statusCode: 503 });
    }
    if (!input.rtdbHydration && input.requireRtdb) {
      throw Object.assign(
        new Error('Firebase Realtime Database persistence is required for Telegram sessions.'),
        { statusCode: 503 }
      );
    }

    const rtdbOk = input.rtdbHydration?.status === 'ok' ? input.rtdbHydration : null;
    const rtdbUser = rtdbOk?.user ?? null;
    const existing = this.users.get(telegramId);

    if (rtdbUser?.status === 'suspended' || existing?.status === 'suspended') {
      throw Object.assign(new Error('This account has been suspended.'), { statusCode: 403 });
    }

    const baseUser = rtdbUser ?? existing ?? null;
    const isNewUser = rtdbOk ? rtdbOk.isNewUser : !baseUser;

    let resolvedUsername: string | undefined;
    let isTelegramAdmin = false;
    let profile: UserProfile;
    if (baseUser) {
      const mergedHistory = mergeMatchHistories(
        rtdbUser?.matchHistory,
        existing?.matchHistory,
        baseUser.matchHistory
      );
      const reconciledBase =
        rtdbUser && existing
          ? reconcileUserProfileProgress(existing, {
              ...rtdbUser,
              id: telegramId,
              authProvider: 'telegram',
              telegramId,
              matchHistory: mergedHistory,
            })
          : {
              ...baseUser,
              matchHistory: mergedHistory,
            };
      resolvedUsername = input.authoritativeUsername
        ? input.username
        : (input.username ?? reconciledBase.telegramUsername);
      isTelegramAdmin = this.isAdminTelegramUsername(resolvedUsername);
      const nextProfile: UserProfile = {
        ...reconciledBase,
        id: telegramId,
        authProvider: 'telegram',
        telegramId,
        displayName: reconciledBase.displayName || input.displayName,
        handle: reconciledBase.handle || input.handle,
        isAdmin: isTelegramAdmin,
        online: true,
        matchHistory: mergedHistory,
        rev: Math.max(reconciledBase.rev ?? 0, 1),
      };
      if (resolvedUsername) {
        nextProfile.telegramUsername = resolvedUsername;
      } else {
        delete nextProfile.telegramUsername;
      }
      profile = nextProfile;
    } else {
      resolvedUsername = input.username;
      isTelegramAdmin = this.isAdminTelegramUsername(resolvedUsername);
      profile = {
        id: telegramId,
        authProvider: 'telegram',
        telegramId,
        ...(resolvedUsername ? { telegramUsername: resolvedUsername } : {}),
        displayName: input.displayName,
        handle: input.handle,
        isAdmin: isTelegramAdmin,
        balanceETB: 0,
        lockedStakeETB: 0,
        lockedWithdrawalETB: 0,
        lastDepositAt: null,
        online: true,
        currentTier: 100,
        status: 'active',
        wins: 0,
        losses: 0,
        matchesPlayed: 0,
        matchStats: this.computeMatchStats(0, 0, 0),
        matchHistory: [],
        rev: 1,
        payoutSettings: {
          preferredMethod: 'Telebirr',
          telebirr: {
            phoneNumber: '',
            accountHolderName: input.displayName,
          },
        },
      };
    }

    this.users.set(telegramId, profile);
    for (const m of profile.matchHistory ?? []) {
      const mId = (m.matchId || m.id || '').trim();
      if (mId) this.settledMatchUserKeys.add(`${mId}:${telegramId}`);
    }

    if (rtdbOk) {
      for (const dep of rtdbOk.deposits) {
        if (!this.deposits.some((d) => d.id === dep.id)) {
          this.deposits.push(dep);
        }
        if (dep.status === 'Verified') {
          this.usedTransactionCodes.add(dep.transactionCode);
          this.usedTransactionCodes.add(compactTransactionRef(dep.transactionCode));
        }
      }
      for (const wd of rtdbOk.withdrawals) {
        if (!this.withdrawals.some((w) => w.id === wd.id)) {
          this.withdrawals.push(wd);
        }
      }
      for (const led of rtdbOk.ledger) {
        if (!this.ledger.some((l) => l.id === led.id)) {
          this.ledger.push(led);
        }
      }
      this.deposits.sort((a, b) => b.createdAt - a.createdAt);
      this.withdrawals.sort((a, b) => b.createdAt - a.createdAt);
      this.ledger.sort((a, b) => b.createdAt - a.createdAt);
    }

    this.markUserOnline(telegramId, !isTelegramAdmin && profile.status === 'active');
    this.flushSnapshotSync();
    const authToken = this.issueSessionToken(telegramId);
    const adminToken = isTelegramAdmin ? this.issueAdminToken() : undefined;
    return {
      user: profile,
      authToken,
      ...(adminToken ? { adminToken } : {}),
      isNewUser,
    };
  }

  syncFirebaseUserSession(input: {
    user: UserProfile;
    isAdminSession?: boolean;
    verifiedAdmin?: boolean;
    authoritativeFields?: Partial<UserProfile> | null;
  }): { user: UserProfile; authToken: string; adminToken?: string } {
    const incoming = input.user;
    const existing = this.users.get(incoming.id);
    const verifiedAdminFlag = Boolean(
      input.verifiedAdmin ||
        (existing?.isAdmin && this.isDesignatedAdminAccount(existing))
    );
    const mergedHistory =
      Array.isArray(incoming.matchHistory) && incoming.matchHistory.length > 0
        ? incoming.matchHistory
        : existing?.matchHistory ?? [];

    const authFields = input.authoritativeFields ?? null;
    const safeBalance =
      typeof authFields?.balanceETB === 'number' && Number.isFinite(authFields.balanceETB)
        ? Math.max(0, Math.round(authFields.balanceETB * 100) / 100)
        : existing
          ? existing.balanceETB
          : Math.max(0, Math.min(Number(incoming.balanceETB) || 0, 1000));
    const safeLockedStake =
      typeof authFields?.lockedStakeETB === 'number' && Number.isFinite(authFields.lockedStakeETB)
        ? Math.max(0, Math.round(authFields.lockedStakeETB * 100) / 100)
        : existing?.lockedStakeETB ?? 0;
    const safeLockedWithdrawal =
      typeof authFields?.lockedWithdrawalETB === 'number' &&
      Number.isFinite(authFields.lockedWithdrawalETB)
        ? Math.max(0, Math.round(authFields.lockedWithdrawalETB * 100) / 100)
        : existing?.lockedWithdrawalETB ?? 0;
    const safeStatus =
      authFields?.status === 'suspended' || existing?.status === 'suspended'
        ? 'suspended'
        : 'active';

    const synced: UserProfile = existing
      ? {
          ...existing,
          ...incoming,
          ...(authFields ?? {}),
          balanceETB: safeBalance,
          lockedStakeETB: safeLockedStake,
          lockedWithdrawalETB: safeLockedWithdrawal,
          status: safeStatus,
          isAdmin: verifiedAdminFlag,
          matchHistory: mergedHistory,
          online: true,
        }
      : {
          ...incoming,
          ...(authFields ?? {}),
          balanceETB: safeBalance,
          lockedStakeETB: safeLockedStake,
          lockedWithdrawalETB: safeLockedWithdrawal,
          status: safeStatus,
          isAdmin: verifiedAdminFlag,
          matchHistory: mergedHistory,
          online: true,
        };

    this.users.set(synced.id, synced);
    this.markUserOnline(synced.id, !verifiedAdminFlag && synced.status === 'active');
    this.bumpUserRev(synced);
    if (synced.phoneNumber && verifiedAdminFlag) {
      const normalized = this.normalizePhone(synced.phoneNumber);
      if (normalized && this.phoneToUserId.get(normalized) !== 'usr_admin') {
        this.phoneToUserId.set(normalized, synced.id);
      }
    }

    this.scheduleSnapshotSave();
    const authToken = this.issueSessionToken(synced.id);
    const adminToken = verifiedAdminFlag ? this.issueAdminToken() : undefined;

    return { user: synced, authToken, adminToken };
  }

  parseAndIngestSms(input: {
    channel?: string;
    referenceId?: string;
    amount?: number;
    rawText: string;
    receivedAt?: number;
  }): {
    smsLog: SmsLogRecord;
    matchedDeposit: DepositRecord | null;
    rejectedDeposit: DepositRecord | null;
    creditedUser: UserProfile | null;
    rejectedUser: UserProfile | null;
    duplicate?: boolean;
    mismatchReason?: string;
  } {
    const parsed = parseBankSmsPayload(input);
    const cleanRef = parsed.referenceId;
    const compactRef = parsed.compactRef;
    const nowMs =
      typeof input.receivedAt === 'number' && Number.isFinite(input.receivedAt) && input.receivedAt > 0
        ? Math.trunc(input.receivedAt)
        : Date.now();

    // Duplicate transaction reference credit guard
    if (compactRef.length >= 4 && cleanRef !== 'UNREADABLE') {
      const existingMatchedSms = this.smsLogs.find(
        (s) => s.matched && doesSmsRecordMatchRef(s, cleanRef)
      );
      const existingVerifiedDeposit = this.deposits.find(
        (d) =>
          d.status === 'Verified' &&
          compactTransactionRef(d.transactionCode) === compactRef
      );

      if (existingMatchedSms || existingVerifiedDeposit) {
        const dupLog: SmsLogRecord = {
          id: existingMatchedSms?.id ?? `sms_${crypto.randomBytes(5).toString('hex')}`,
          channel: parsed.channel,
          referenceId: cleanRef,
          amount: parsed.amount,
          rawText: parsed.rawText,
          matched: Boolean(existingVerifiedDeposit || existingMatchedSms?.matched),
          matchedDepositId:
            existingVerifiedDeposit?.id ?? existingMatchedSms?.matchedDepositId ?? null,
          receivedAt: existingMatchedSms?.receivedAt ?? nowMs,
        };
        return {
          smsLog: dupLog,
          matchedDeposit: null,
          rejectedDeposit: null,
          creditedUser: null,
          rejectedUser: null,
          duplicate: true,
          mismatchReason: 'Transaction reference has already been matched and credited.',
        };
      }
    }

    const smsLog: SmsLogRecord = {
      id: `sms_${crypto.randomBytes(5).toString('hex')}`,
      channel: parsed.channel,
      referenceId: cleanRef,
      amount: parsed.amount,
      rawText: parsed.rawText,
      matched: false,
      matchedDepositId: null,
      receivedAt: nowMs,
    };

    let matchedDeposit: DepositRecord | null = null;
    let rejectedDeposit: DepositRecord | null = null;
    let creditedUser: UserProfile | null = null;
    let rejectedUser: UserProfile | null = null;
    let mismatchReason: string | undefined;

    if ((compactRef.length >= 4 && cleanRef !== 'UNREADABLE') || parsed.candidateCompactRefs.length > 0) {
      const pending = this.deposits.find(
        (d) =>
          d.status === 'Pending Review' &&
          doesSmsRecordMatchRef(
            {
              referenceId: parsed.referenceId,
              candidateCompactRefs: parsed.candidateCompactRefs,
              rawText: parsed.rawText,
            },
            d.transactionCode
          )
      );

      if (pending) {
        const check = verifyDepositMatch({
          smsChannel: smsLog.channel,
          smsRef: smsLog.referenceId,
          smsAmount: smsLog.amount,
          smsCandidateRefs: parsed.candidateCompactRefs,
          smsRawText: smsLog.rawText,
          deposit: pending,
        });

        if (check.ok) {
          pending.status = 'Verified';
          pending.mismatchFlag = false;
          pending.reviewedAt = Date.now();
          pending.adminNote = `Auto-approved via ${smsLog.channel} SMS (${cleanRef})`;
          this.usedTransactionCodes.add(cleanRef);
          this.usedTransactionCodes.add(compactRef);

          const user = this.users.get(pending.userId) ?? null;
          if (user) {
            user.balanceETB =
              Math.round((user.balanceETB + pending.requestedAmountETB) * 100) / 100;
            user.lastDepositAt = Date.now();
            this.bumpUserRev(user);
            this.ledger.unshift({
              id: `led_${crypto.randomBytes(4).toString('hex')}`,
              userId: user.id,
              type: 'deposit',
              amountETB: pending.requestedAmountETB,
              description: `Auto-verified deposit via ${smsLog.channel} SMS (${cleanRef}) · 2h cooldown started`,
              status: 'Verified',
              createdAt: Date.now(),
            });
            creditedUser = user;
            this.recordDepositAuditLog({
              telegramId: user.telegramId ?? (user.authProvider === 'telegram' ? user.id : null),
              userId: user.id,
              depositId: pending.id,
              name: user.displayName,
              amount: pending.requestedAmountETB,
              transactionId: pending.transactionCode,
              channel: smsLog.channel,
              status: 'Verified',
              createdAt: Date.now(),
            });
          }

          smsLog.matched = true;
          smsLog.matchedDepositId = pending.id;
          matchedDeposit = pending;
        } else {
          mismatchReason = check.message ?? 'SMS verification failed.';
          pending.status = 'Rejected';
          pending.mismatchFlag = true;
          pending.reviewedAt = Date.now();
          pending.adminNote = mismatchReason.slice(0, 240);
          this.usedTransactionCodes.delete(pending.transactionCode);
          this.usedTransactionCodes.delete(compactRef);

          const user = this.users.get(pending.userId) ?? null;
          if (user) {
            this.ledger.unshift({
              id: `led_${crypto.randomBytes(4).toString('hex')}`,
              userId: user.id,
              type: 'deposit',
              amountETB: 0,
              description: `Deposit rejected (${pending.transactionCode}): ${mismatchReason}`.slice(
                0,
                240
              ),
              status: 'Rejected',
              createdAt: Date.now(),
            });
            rejectedUser = user;
          }
          rejectedDeposit = pending;
        }
      }
    }

    this.smsLogs.unshift(smsLog);
    this.smsLogs = this.smsLogs.slice(0, 100);
    this.scheduleSnapshotSave();

    return {
      smsLog,
      matchedDeposit,
      rejectedDeposit,
      creditedUser,
      rejectedUser,
      duplicate: false,
      mismatchReason,
    };
  }

  tryMatchNewDepositWithUnmatchedSms(
    deposit: DepositRecord,
    options?: { rejectIfNotFound?: boolean }
  ): {
    matchedSms: SmsLogRecord | null;
    creditedUser: UserProfile | null;
    rejected?: boolean;
    duplicate?: boolean;
    notFound?: boolean;
    mismatchReason?: string;
  } {
    if (deposit.status !== 'Pending Review') {
      return { matchedSms: null, creditedUser: null };
    }
    const compactRef = compactTransactionRef(deposit.transactionCode);
    if (compactRef.length < 4) {
      return { matchedSms: null, creditedUser: null };
    }

    // Prevent double-crediting an already-credited reference
    const alreadyCredited =
      this.deposits.some(
        (d) =>
          d.id !== deposit.id &&
          d.status === 'Verified' &&
          compactTransactionRef(d.transactionCode) === compactRef
      ) ||
      this.smsLogs.some(
        (s) => s.matched && doesSmsRecordMatchRef(s, deposit.transactionCode)
      );
    if (alreadyCredited) {
      const reason = 'Transaction reference has already been credited.';
      deposit.status = 'Rejected';
      deposit.duplicateDetected = true;
      deposit.mismatchFlag = true;
      deposit.reviewedAt = Date.now();
      deposit.adminNote = reason;
      this.ledger.unshift({
        id: `led_${crypto.randomBytes(4).toString('hex')}`,
        userId: deposit.userId,
        type: 'deposit',
        amountETB: 0,
        description: `Deposit rejected (${deposit.transactionCode}): ${reason}`.slice(0, 240),
        status: 'Rejected',
        createdAt: Date.now(),
      });
      return {
        matchedSms: null,
        creditedUser: null,
        rejected: true,
        duplicate: true,
        mismatchReason: reason,
      };
    }

    let firstMismatchReason: string | undefined;
    for (const smsLog of this.smsLogs) {
      if (smsLog.matched) continue;
      const check = verifyDepositMatch({
        smsChannel: smsLog.channel,
        smsRef: smsLog.referenceId,
        smsAmount: smsLog.amount,
        smsRawText: smsLog.rawText,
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

      deposit.status = 'Verified';
      deposit.mismatchFlag = false;
      deposit.reviewedAt = Date.now();
      deposit.adminNote = `Auto-approved via ${smsLog.channel} SMS (${smsLog.referenceId})`;
      this.usedTransactionCodes.add(deposit.transactionCode);
      this.usedTransactionCodes.add(compactRef);

      const user = this.users.get(deposit.userId) ?? null;
      if (user) {
        user.balanceETB =
          Math.round((user.balanceETB + deposit.requestedAmountETB) * 100) / 100;
        user.lastDepositAt = Date.now();
        this.bumpUserRev(user);
        this.ledger.unshift({
          id: `led_${crypto.randomBytes(4).toString('hex')}`,
          userId: user.id,
          type: 'deposit',
          amountETB: deposit.requestedAmountETB,
          description: `Auto-verified deposit via ${smsLog.channel} SMS (${smsLog.referenceId}) · 2h cooldown started`,
          status: 'Verified',
          createdAt: Date.now(),
        });
        this.recordDepositAuditLog({
          telegramId: user.telegramId ?? (user.authProvider === 'telegram' ? user.id : null),
          userId: user.id,
          depositId: deposit.id,
          name: user.displayName,
          amount: deposit.requestedAmountETB,
          transactionId: deposit.transactionCode,
          channel: smsLog.channel,
          status: 'Verified',
          createdAt: Date.now(),
        });
      }

      smsLog.matched = true;
      smsLog.matchedDepositId = deposit.id;
      this.scheduleSnapshotSave();
      return { matchedSms: smsLog, creditedUser: user };
    }

    if (firstMismatchReason) {
      deposit.status = 'Rejected';
      deposit.mismatchFlag = true;
      deposit.reviewedAt = Date.now();
      deposit.adminNote = firstMismatchReason.slice(0, 240);
      this.usedTransactionCodes.delete(deposit.transactionCode);
      this.usedTransactionCodes.delete(compactRef);
      this.ledger.unshift({
        id: `led_${crypto.randomBytes(4).toString('hex')}`,
        userId: deposit.userId,
        type: 'deposit',
        amountETB: 0,
        description: `Deposit rejected (${deposit.transactionCode}): ${firstMismatchReason}`.slice(
          0,
          240
        ),
        status: 'Rejected',
        createdAt: Date.now(),
      });
      return {
        matchedSms: null,
        creditedUser: null,
        rejected: true,
        mismatchReason: firstMismatchReason,
      };
    }

    if (options?.rejectIfNotFound) {
      deposit.status = 'Rejected';
      deposit.mismatchFlag = true;
      deposit.reviewedAt = Date.now();
      deposit.adminNote = NOT_FOUND_SMS_REASON;
      this.usedTransactionCodes.delete(deposit.transactionCode);
      this.usedTransactionCodes.delete(compactRef);
      this.ledger.unshift({
        id: `led_${crypto.randomBytes(4).toString('hex')}`,
        userId: deposit.userId,
        type: 'deposit',
        amountETB: 0,
        description: `Deposit rejected (${deposit.transactionCode}): ${NOT_FOUND_SMS_REASON}`.slice(
          0,
          240
        ),
        status: 'Rejected',
        createdAt: Date.now(),
      });
      return {
        matchedSms: null,
        creditedUser: null,
        rejected: true,
        notFound: true,
        mismatchReason: NOT_FOUND_SMS_REASON,
      };
    }

    return { matchedSms: null, creditedUser: null };
  }

  lockMatchStakeForUser(input: {
    userId: string;
    matchId: string;
    stakeETB: number;
    opponentName: string;
  }): { locked: boolean; duplicate: boolean } {
    const user = this.users.get(input.userId);
    if (!user || user.isBot) return { locked: false, duplicate: false };
    const key = `${input.matchId}:${input.userId}`;
    if (this.lockedMatchUserKeys.has(key) || this.settledMatchUserKeys.has(key)) {
      return { locked: false, duplicate: true };
    }
    if ((user.matchHistory ?? []).some((m) => m.id === input.matchId || m.matchId === input.matchId)) {
      return { locked: false, duplicate: true };
    }
    if (user.balanceETB < input.stakeETB) {
      return { locked: false, duplicate: false };
    }
    this.lockedMatchUserKeys.add(key);
    user.balanceETB = Math.round((user.balanceETB - input.stakeETB) * 100) / 100;
    user.lockedStakeETB = Math.round((user.lockedStakeETB + input.stakeETB) * 100) / 100;
    this.bumpUserRev(user);
    this.ledger.unshift({
      id: `led_${crypto.randomBytes(4).toString('hex')}`,
      userId: user.id,
      type: 'stake_lock',
      amountETB: -input.stakeETB,
      description: `Escrowed stake for ${input.stakeETB} ETB match vs ${input.opponentName}`.slice(0, 240),
      status: 'Locked',
      createdAt: Date.now(),
    });
    this.flushSnapshotSync();
    return { locked: true, duplicate: false };
  }

  settleSinglePlayerMatch(input: {
    userId: string;
    matchId: string;
    stakeETB: number;
    playerCount?: PlayerCountOption;
    won: boolean;
    opponentName: string;
    winnerName: string;
    winnerColor: PlayerSeatColor;
    finishReason?: 'home' | 'forfeit' | 'disconnect_timeout';
  }): { settled: boolean; duplicate: boolean; commissionETB: number; payoutETB: number } {
    const user = this.users.get(input.userId);
    const playerCount = input.playerCount === 3 || input.playerCount === 4 ? input.playerCount : 2;
    const economics = calculateMatchEconomics(
      input.stakeETB,
      this.config.commissionRate,
      playerCount
    );
    if (!user || user.isBot) {
      return {
        settled: false,
        duplicate: false,
        commissionETB: economics.commissionETB,
        payoutETB: input.won ? economics.winnerPayoutETB : 0,
      };
    }

    const key = `${input.matchId}:${input.userId}`;
    const alreadyInHistory = (user.matchHistory ?? []).some(
      (m) => m.id === input.matchId || m.matchId === input.matchId
    );
    if (this.settledMatchUserKeys.has(key) || alreadyInHistory) {
      return {
        settled: false,
        duplicate: true,
        commissionETB: economics.commissionETB,
        payoutETB: input.won ? economics.winnerPayoutETB : 0,
      };
    }

    const wasLocked = user.lockedStakeETB >= economics.stakeETB;
    if (!wasLocked && user.balanceETB < economics.stakeETB) {
      return {
        settled: false,
        duplicate: false,
        commissionETB: economics.commissionETB,
        payoutETB: 0,
      };
    }

    this.settledMatchUserKeys.add(key);
    this.lockedMatchUserKeys.delete(key);

    if (wasLocked) {
      user.lockedStakeETB = Math.max(
        0,
        Math.round((user.lockedStakeETB - economics.stakeETB) * 100) / 100
      );
    } else {
      user.balanceETB = Math.max(
        0,
        Math.round((user.balanceETB - economics.stakeETB) * 100) / 100
      );
    }

    const now = Date.now();
    const payoutETB = input.won ? economics.winnerPayoutETB : 0;
    const feePct = getMatchCommissionPercent(
      {
        poolETB: economics.poolETB,
        commissionETB: economics.commissionETB,
        commissionRate: economics.commissionRate,
      },
      this.config.commissionRate
    );

    if (input.won) {
      user.balanceETB = Math.round((user.balanceETB + payoutETB) * 100) / 100;
      user.wins += 1;
      this.ledger.unshift({
        id: `led_${crypto.randomBytes(4).toString('hex')}`,
        userId: user.id,
        type: 'match_win',
        amountETB: payoutETB,
        description: `Won ${economics.stakeETB} ETB${playerCount > 2 ? ` (${playerCount}P)` : ''} match vs ${input.opponentName} (${feePct}% fee: ${economics.commissionETB} ETB)`.slice(
          0,
          240
        ),
        status: 'Credited',
        createdAt: now,
      });
    } else {
      user.losses += 1;
    }

    user.matchesPlayed += 1;
    user.matchStats = this.computeMatchStats(user.matchesPlayed, user.wins, user.losses);
    user.matchHistory = mergeMatchHistories(
      [
        {
          id: input.matchId,
          matchId: input.matchId,
          stakeETB: economics.stakeETB,
          stake: economics.stakeETB,
          playerCount,
          opponentName: input.opponentName,
          opponent: input.opponentName,
          result: input.won ? ('win' as const) : ('loss' as const),
          outcome: input.won ? ('win' as const) : ('loss' as const),
          payoutETB,
          payout: payoutETB,
          fee: economics.commissionETB,
          endedAt: now,
          timestamp: now,
          ...(input.finishReason ? { finishReason: input.finishReason } : {}),
        },
      ],
      user.matchHistory
    );
    this.bumpUserRev(user);

    this.totalCommissionEarnedETB =
      Math.round((this.totalCommissionEarnedETB + economics.commissionETB) * 100) / 100;
    this.completedMatchesCount += 1;
    if (!this.recentMatches.some((rm) => rm.id === input.matchId)) {
      this.recentMatches.unshift({
        id: input.matchId,
        playerCount,
        stakeETB: economics.stakeETB,
        poolETB: economics.poolETB,
        commissionETB: economics.commissionETB,
        winnerName: input.winnerName,
        winnerColor: input.winnerColor,
        endedAt: now,
      });
    }
    this.flushSnapshotSync();

    return {
      settled: true,
      duplicate: false,
      commissionETB: economics.commissionETB,
      payoutETB,
    };
  }

  recordMatchSettlement(match: MatchState, winnerColor: PlayerSeatColor): {
    winnerSettled: boolean;
    loserSettled: boolean;
  } {
    const activeSeatOrder = getActiveSeatOrder(match);
    const hasBot = activeSeatOrder.some((c) => Boolean(match.players[c]?.isBot));
    if (match.stakeETB <= 0 || hasBot) {
      return { winnerSettled: false, loserSettled: false };
    }
    const winnerSeat = match.players[winnerColor];
    if (!winnerSeat) {
      return { winnerSettled: false, loserSettled: false };
    }

    const playerCount: PlayerCountOption =
      activeSeatOrder.length === 4 ? 4 : activeSeatOrder.length === 3 ? 3 : 2;
    const loserSeats = activeSeatOrder
      .filter((c) => c !== winnerColor)
      .map((c) => match.players[c])
      .filter((s): s is NonNullable<typeof s> => Boolean(s));

    const winnerOpponentNames =
      loserSeats.map((s) => s.displayName).join(', ') || 'Opponents';
    const primaryOppSeat = loserSeats[0];

    const winnerUser = this.users.get(winnerSeat.userId);
    const feePct = getMatchCommissionPercent(match, this.config.commissionRate);
    const now = Date.now();
    let winnerSettled = false;
    let loserSettled = false;

    if (winnerUser && !winnerUser.isBot) {
      const wKey = `${match.id}:${winnerUser.id}`;
      const alreadyInWinnerHistory = (winnerUser.matchHistory ?? []).some(
        (m) => m.id === match.id || m.matchId === match.id
      );
      if (!this.settledMatchUserKeys.has(wKey) && !alreadyInWinnerHistory) {
        this.settledMatchUserKeys.add(wKey);
        this.lockedMatchUserKeys.delete(wKey);
        winnerSettled = true;
        if (winnerUser.lockedStakeETB >= match.stakeETB) {
          winnerUser.lockedStakeETB = Math.max(
            0,
            Math.round((winnerUser.lockedStakeETB - match.stakeETB) * 100) / 100
          );
        } else {
          const shortfall = Math.max(
            0,
            Math.round((match.stakeETB - winnerUser.lockedStakeETB) * 100) / 100
          );
          winnerUser.lockedStakeETB = 0;
          winnerUser.balanceETB = Math.max(
            0,
            Math.round((winnerUser.balanceETB - Math.min(winnerUser.balanceETB, shortfall)) * 100) /
              100
          );
        }
        winnerUser.balanceETB =
          Math.round((winnerUser.balanceETB + match.winnerPayoutETB) * 100) / 100;
        winnerUser.wins += 1;
        winnerUser.matchesPlayed += 1;
        winnerUser.matchStats = this.computeMatchStats(
          winnerUser.matchesPlayed,
          winnerUser.wins,
          winnerUser.losses
        );
        winnerUser.matchHistory = mergeMatchHistories(
          [
            {
              id: match.id,
              matchId: match.id,
              stakeETB: match.stakeETB,
              stake: match.stakeETB,
              playerCount,
              ...(loserSeats.length === 1 && primaryOppSeat?.userId && !primaryOppSeat.isBot
                ? { opponentUserId: primaryOppSeat.userId }
                : {}),
              opponentName: winnerOpponentNames,
              opponent: winnerOpponentNames,
              result: 'win' as const,
              outcome: 'win' as const,
              payoutETB: match.winnerPayoutETB,
              payout: match.winnerPayoutETB,
              fee: match.commissionETB,
              endedAt: now,
              timestamp: now,
              ...(match.finishReason ? { finishReason: match.finishReason } : {}),
            },
          ],
          winnerUser.matchHistory
        );
        this.bumpUserRev(winnerUser);
        this.ledger.unshift({
          id: `led_${crypto.randomBytes(4).toString('hex')}`,
          userId: winnerUser.id,
          type: 'match_win',
          amountETB: match.winnerPayoutETB,
          description: `Won ${match.stakeETB} ETB${playerCount > 2 ? ` (${playerCount}P)` : ''} match vs ${winnerOpponentNames} (${feePct}% fee: ${match.commissionETB} ETB)`.slice(
            0,
            240
          ),
          status: 'Credited',
          createdAt: now,
        });
      }
    }

    for (const loserSeat of loserSeats) {
      const loserUser = this.users.get(loserSeat.userId);
      if (!loserUser || loserUser.isBot) continue;
      const lKey = `${match.id}:${loserUser.id}`;
      const alreadyInLoserHistory = (loserUser.matchHistory ?? []).some(
        (m) => m.id === match.id || m.matchId === match.id
      );
      if (this.settledMatchUserKeys.has(lKey) || alreadyInLoserHistory) continue;

      this.settledMatchUserKeys.add(lKey);
      this.lockedMatchUserKeys.delete(lKey);
      loserSettled = true;
      if (loserUser.lockedStakeETB >= match.stakeETB) {
        loserUser.lockedStakeETB = Math.max(
          0,
          Math.round((loserUser.lockedStakeETB - match.stakeETB) * 100) / 100
        );
      } else {
        const shortfall = Math.max(
          0,
          Math.round((match.stakeETB - loserUser.lockedStakeETB) * 100) / 100
        );
        loserUser.lockedStakeETB = 0;
        loserUser.balanceETB = Math.max(
          0,
          Math.round((loserUser.balanceETB - Math.min(loserUser.balanceETB, shortfall)) * 100) /
            100
        );
      }
      loserUser.losses += 1;
      loserUser.matchesPlayed += 1;
      loserUser.matchStats = this.computeMatchStats(
        loserUser.matchesPlayed,
        loserUser.wins,
        loserUser.losses
      );
      const oppLabelForLoser =
        playerCount > 2 ? `${winnerSeat.displayName} (${playerCount}P)` : winnerSeat.displayName;
      loserUser.matchHistory = mergeMatchHistories(
        [
          {
            id: match.id,
            matchId: match.id,
            stakeETB: match.stakeETB,
            stake: match.stakeETB,
            playerCount,
            ...(winnerSeat.userId && !winnerSeat.isBot ? { opponentUserId: winnerSeat.userId } : {}),
            opponentName: oppLabelForLoser,
            opponent: oppLabelForLoser,
            result: 'loss' as const,
            outcome: 'loss' as const,
            payoutETB: 0,
            payout: 0,
            fee: match.commissionETB,
            endedAt: now,
            timestamp: now,
            ...(match.finishReason ? { finishReason: match.finishReason } : {}),
          },
        ],
        loserUser.matchHistory
      );
      this.bumpUserRev(loserUser);
    }

    if (!this.recentMatches.some((rm) => rm.id === match.id)) {
      this.totalCommissionEarnedETB =
        Math.round((this.totalCommissionEarnedETB + match.commissionETB) * 100) / 100;
      this.completedMatchesCount += 1;
      this.recentMatches.unshift({
        id: match.id,
        playerCount,
        stakeETB: match.stakeETB,
        poolETB: match.poolETB,
        commissionETB: match.commissionETB,
        winnerName: winnerSeat.displayName,
        winnerColor,
        endedAt: now,
      });
    }
    if (winnerSettled || loserSettled) {
      this.flushSnapshotSync();
    }

    return { winnerSettled, loserSettled };
  }
}

export const store = new ClubStore();
