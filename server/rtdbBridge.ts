import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  compactTransactionRef,
  parseBankSmsPayload,
  verifyDepositMatch,
} from '../src/shared/smsParser.ts';
import type { SmsLogRecord } from '../src/shared/types.ts';

const ADMIN_EMAILS = new Set([
  'amanman771277@gmail.com',
  'amanuelyohannes929@gmail.com',
]);

interface CachedAdminToken {
  idToken: string;
  expiresAtMs: number;
  uid: string;
}

let cachedAdminToken: CachedAdminToken | null = null;

function cleanEnv(val: string | undefined): string {
  return (val ?? '').trim().replace(/^["']|["']$/g, '');
}

function extractRtdbUrl(raw: string | undefined): string {
  const trimmed = cleanEnv(raw);
  if (!trimmed) return '';
  const match = trimmed.match(/https:\/\/[a-z0-9.-]+(?:\.firebaseio\.com|\.firebasedatabase\.app)/i);
  return match ? match[0].replace(/\/+$/, '') : '';
}

function readAppletConfig(): { apiKey?: string; projectId?: string; databaseURL?: string } {
  try {
    const raw = fs.readFileSync(path.resolve(process.cwd(), 'firebase-applet-config.json'), 'utf8');
    return JSON.parse(raw) as { apiKey?: string; projectId?: string; databaseURL?: string };
  } catch {
    return {};
  }
}

export function getResolvedRtdbUrl(): string {
  const direct =
    extractRtdbUrl(process.env.FIREBASE_DATABASE_URL) ||
    extractRtdbUrl(process.env.VITE_FIREBASE_DATABASE_URL) ||
    extractRtdbUrl(process.env.VITE_FIREBASE_DATABASE_ID);
  if (direct) return direct;

  const applet = readAppletConfig();
  const appletUrl = extractRtdbUrl(applet.databaseURL);
  if (appletUrl) return appletUrl;

  const useRtdb = cleanEnv(process.env.VITE_FIREBASE_USE_RTDB).toLowerCase() === 'true';
  const envProjectId = cleanEnv(process.env.VITE_FIREBASE_PROJECT_ID);
  if ((useRtdb || envProjectId === 'social-media-54318') && envProjectId) {
    return `https://${envProjectId}-default-rtdb.firebaseio.com`;
  }
  return '';
}

function getFirebaseWebApiKey(): string {
  const envKey = cleanEnv(process.env.VITE_FIREBASE_API_KEY) || cleanEnv(process.env.FIREBASE_API_KEY);
  if (envKey) return envKey;
  return cleanEnv(readAppletConfig().apiKey);
}

function getActiveRtdbAuthParam(): string | null {
  const secret = cleanEnv(process.env.FIREBASE_DATABASE_SECRET);
  if (secret) return secret;

  if (cachedAdminToken && cachedAdminToken.expiresAtMs > Date.now() + 15_000) {
    return cachedAdminToken.idToken;
  }
  cachedAdminToken = null;
  return null;
}

export function isRtdbBridgeReady(): boolean {
  return Boolean(getResolvedRtdbUrl() && getActiveRtdbAuthParam());
}

function parseJwtExpiryMs(token: string): number {
  try {
    const parts = token.split('.');
    if (parts.length < 2) return Date.now() + 30 * 60_000;
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as {
      exp?: number;
    };
    if (typeof payload.exp === 'number' && Number.isFinite(payload.exp)) {
      return payload.exp * 1000;
    }
  } catch {
    // Fallback TTL
  }
  return Date.now() + 30 * 60_000;
}

export async function registerAdminFirebaseIdToken(
  idToken: string,
  expectedUid?: string
): Promise<boolean> {
  const cleanToken = String(idToken ?? '').trim();
  if (!cleanToken || !getResolvedRtdbUrl()) return false;

  const apiKey = getFirebaseWebApiKey();
  if (!apiKey) return false;

  try {
    const lookupRes = await fetch(
      `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(apiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idToken: cleanToken }),
      }
    );
    if (!lookupRes.ok) return false;
    const data = (await lookupRes.json()) as {
      users?: Array<{ localId?: string; email?: string; emailVerified?: boolean }>;
    };
    const fbUser = data.users?.[0];
    if (!fbUser?.localId) return false;
    if (expectedUid && fbUser.localId !== expectedUid) return false;

    const email = (fbUser.email ?? '').trim().toLowerCase();
    const isAdminEmail = Boolean(fbUser.emailVerified && ADMIN_EMAILS.has(email));

    if (!isAdminEmail) {
      // Check RTDB profile phoneNumber == 0977127799 using the caller's own token
      const rtdbUrl = getResolvedRtdbUrl();
      const userSnap = await fetch(
        `${rtdbUrl}/users/${encodeURIComponent(fbUser.localId)}.json?auth=${encodeURIComponent(cleanToken)}`
      );
      if (!userSnap.ok) return false;
      const profile = (await userSnap.json()) as { phoneNumber?: string; isAdmin?: boolean } | null;
      if (!profile || (profile.phoneNumber !== '0977127799' && !profile.isAdmin)) {
        return false;
      }
    }

    cachedAdminToken = {
      idToken: cleanToken,
      expiresAtMs: parseJwtExpiryMs(cleanToken),
      uid: fbUser.localId,
    };
    return true;
  } catch {
    return false;
  }
}

async function rtdbGetWithEtag<T>(
  nodePath: string
): Promise<{ ok: boolean; status: number; data: T | null; etag: string | null }> {
  const baseUrl = getResolvedRtdbUrl();
  const auth = getActiveRtdbAuthParam();
  if (!baseUrl || !auth) return { ok: false, status: 0, data: null, etag: null };

  const cleanPath = nodePath.replace(/^\/+/, '');
  const res = await fetch(`${baseUrl}/${cleanPath}.json?auth=${encodeURIComponent(auth)}`, {
    headers: { 'X-Firebase-ETag': 'true' },
  });
  if (!res.ok) {
    return { ok: false, status: res.status, data: null, etag: null };
  }
  const data = (await res.json()) as T | null;
  const etag = res.headers.get('ETag');
  return { ok: true, status: res.status, data, etag };
}

async function rtdbPutIfMatch(
  nodePath: string,
  payload: unknown,
  etag?: string | null
): Promise<{ ok: boolean; status: number }> {
  const baseUrl = getResolvedRtdbUrl();
  const auth = getActiveRtdbAuthParam();
  if (!baseUrl || !auth) return { ok: false, status: 0 };

  const cleanPath = nodePath.replace(/^\/+/, '');
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (etag) {
    headers['if-match'] = etag;
  }
  const res = await fetch(`${baseUrl}/${cleanPath}.json?auth=${encodeURIComponent(auth)}`, {
    method: 'PUT',
    headers,
    body: JSON.stringify(payload),
  });
  return { ok: res.ok, status: res.status };
}

async function rtdbPatch(
  nodePath: string,
  payload: Record<string, unknown>
): Promise<{ ok: boolean; status: number }> {
  const baseUrl = getResolvedRtdbUrl();
  const auth = getActiveRtdbAuthParam();
  if (!baseUrl || !auth) return { ok: false, status: 0 };

  const cleanPath = nodePath.replace(/^\/+/, '');
  const res = await fetch(`${baseUrl}/${cleanPath}.json?auth=${encodeURIComponent(auth)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return { ok: res.ok, status: res.status };
}

function makeServerId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
}

export interface RtdbSmsMatchOutcome {
  synced: boolean;
  duplicate: boolean;
  matchedDepositId: string | null;
  creditedUserId: string | null;
  creditedAmountETB: number;
  newBalanceETB: number | null;
  mismatchReason?: string;
  smsLog: SmsLogRecord;
}

async function approveDepositAtomicallyInRtdb(params: {
  depId: string;
  smsId: string;
  channel: string;
  referenceId: string;
  compactRef: string;
}): Promise<{
  approved: boolean;
  alreadyReviewed?: boolean;
  userId: string;
  amountETB: number;
  newBalanceETB: number | null;
}> {
  const depPath = `deposits/${params.depId}`;
  const depGet = await rtdbGetWithEtag<Record<string, unknown>>(depPath);
  if (!depGet.ok || !depGet.data) {
    return { approved: false, userId: '', amountETB: 0, newBalanceETB: null };
  }

  const dep = depGet.data;
  if (dep.status !== 'Pending Review') {
    return {
      approved: false,
      alreadyReviewed: true,
      userId: String(dep.userId ?? ''),
      amountETB: Number(dep.requestedAmountETB ?? 0),
      newBalanceETB: null,
    };
  }

  const userId = String(dep.userId ?? '');
  const amountETB = Number(dep.requestedAmountETB ?? 0);
  if (!Number.isFinite(amountETB) || amountETB <= 0) {
    return { approved: false, userId, amountETB: 0, newBalanceETB: null };
  }
  if (params.compactRef.length >= 4) {
    const txCodeCheck = await rtdbGetWithEtag<Record<string, unknown>>(`txCodes/${params.compactRef}`);
    if (txCodeCheck.ok && txCodeCheck.data !== null) {
      return {
        approved: false,
        alreadyReviewed: true,
        userId,
        amountETB,
        newBalanceETB: null,
      };
    }
  }
  const nowMs = Date.now();
  const adminNote = `Auto-approved via ${params.channel} SMS (${params.referenceId})`;

  const putDep = await rtdbPutIfMatch(
    depPath,
    {
      ...dep,
      status: 'Verified',
      reviewedAtMs: nowMs,
      adminNote,
      updatedAt: nowMs,
    },
    depGet.etag
  );

  if (!putDep.ok) {
    return {
      approved: false,
      alreadyReviewed: putDep.status === 412,
      userId,
      amountETB,
      newBalanceETB: null,
    };
  }

  // Atomically credit user balance using ETag retry loop
  let newBalanceETB: number | null = null;
  if (userId) {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const userGet = await rtdbGetWithEtag<Record<string, unknown>>(`users/${userId}`);
      if (!userGet.ok || !userGet.data) break;
      const curBal = Number(userGet.data.balanceETB ?? 0);
      const nextBal = Math.round((curBal + amountETB) * 100) / 100;
      const userPut = await rtdbPutIfMatch(
        `users/${userId}`,
        {
          ...userGet.data,
          balanceETB: nextBal,
          lastDepositAtMs: nowMs,
          updatedAt: nowMs,
        },
        userGet.etag
      );
      if (userPut.ok) {
        newBalanceETB = nextBal;
        break;
      }
      if (userPut.status !== 412) break;
    }

    const ledId = makeServerId('led');
    const updates: Record<string, unknown> = {
      [`ledger/${ledId}`]: {
        id: ledId,
        userId,
        type: 'deposit',
        amountETB,
        description: `Verified deposit via ${params.channel} SMS (${params.referenceId}) · 2h cooldown started`.slice(
          0,
          240
        ),
        status: 'Verified',
        createdAtMs: nowMs,
        createdAt: nowMs,
        updatedAt: nowMs,
      },
    };

    if (params.compactRef.length >= 4) {
      updates[`txCodes/${params.compactRef}`] = {
        depositId: params.depId,
        userId,
        referenceId: params.compactRef,
        createdAt: nowMs,
        updatedAt: nowMs,
      };
    }

    const presenceGet = await rtdbGetWithEtag<Record<string, unknown>>(`lobbyPresence/${userId}`);
    if (presenceGet.ok && presenceGet.data && newBalanceETB !== null) {
      updates[`lobbyPresence/${userId}/balanceETB`] = newBalanceETB;
      updates[`lobbyPresence/${userId}/updatedAt`] = nowMs;
    }

    await rtdbPatch('', updates);
  }

  await rtdbPatch(`smsLogs/${params.smsId}`, {
    matched: true,
    matchedDepositId: params.depId,
    updatedAt: nowMs,
  });

  return {
    approved: true,
    userId,
    amountETB,
    newBalanceETB,
  };
}

export async function ingestAndMatchSmsInRtdb(input: {
  id?: string;
  channel?: string;
  referenceId?: string;
  amount?: number;
  rawText: string;
  receivedAt?: number;
}): Promise<RtdbSmsMatchOutcome | null> {
  if (!isRtdbBridgeReady()) return null;

  const parsed = parseBankSmsPayload(input);
  const smsId =
    input.id && /^[a-zA-Z0-9_-]+$/.test(input.id) ? input.id : makeServerId('sms');
  const rawReceivedAt = Number(input.receivedAt);
  const receivedAtMs =
    Number.isFinite(rawReceivedAt) && rawReceivedAt > 0
      ? Math.trunc(rawReceivedAt)
      : Date.now();
  const compactRef = parsed.compactRef;

  const baseSmsLog: SmsLogRecord = {
    id: smsId,
    channel: parsed.channel,
    referenceId: parsed.referenceId,
    amount: parsed.amount,
    rawText: parsed.rawText.slice(0, 1000),
    matched: false,
    matchedDepositId: null,
    receivedAt: receivedAtMs,
  };

  if (!compactRef || compactRef.length < 4 || parsed.referenceId === 'UNREADABLE') {
    await rtdbPatch(`smsLogs/${smsId}`, {
      ...baseSmsLog,
      receivedAtMs,
      createdAt: receivedAtMs,
      updatedAt: receivedAtMs,
    });
    return {
      synced: true,
      duplicate: false,
      matchedDepositId: null,
      creditedUserId: null,
      creditedAmountETB: 0,
      newBalanceETB: null,
      mismatchReason: 'Missing valid transaction reference ID.',
      smsLog: baseSmsLog,
    };
  }

  const [depositsRes, smsLogsRes, txCodeRes] = await Promise.all([
    rtdbGetWithEtag<Record<string, Record<string, unknown>>>('deposits'),
    rtdbGetWithEtag<Record<string, Record<string, unknown>>>('smsLogs'),
    rtdbGetWithEtag<Record<string, unknown>>(`txCodes/${compactRef}`),
  ]);

  if (!depositsRes.ok || !smsLogsRes.ok) {
    return null;
  }

  const allDeposits = depositsRes.data ? Object.entries(depositsRes.data) : [];
  const allSmsLogs = smsLogsRes.data ? Object.entries(smsLogsRes.data) : [];

  // Strict Duplicate Ref Guard: never credit the same Ref twice
  const alreadyMatchedSms = allSmsLogs.find(
    ([, s]) =>
      s &&
      Boolean(s.matched) &&
      compactTransactionRef(String(s.referenceId ?? '')) === compactRef
  );
  const alreadyVerifiedDep = allDeposits.find(
    ([, d]) =>
      d &&
      d.status === 'Verified' &&
      compactTransactionRef(String(d.transactionCode ?? '')) === compactRef
  );
  const alreadyUsedTxCode = txCodeRes.ok && txCodeRes.data !== null;

  if (alreadyMatchedSms || alreadyVerifiedDep || alreadyUsedTxCode) {
    const existingDepId =
      alreadyVerifiedDep?.[0] ??
      (typeof alreadyMatchedSms?.[1]?.matchedDepositId === 'string'
        ? alreadyMatchedSms[1].matchedDepositId
        : null) ??
      (typeof txCodeRes.data?.depositId === 'string' ? txCodeRes.data.depositId : null);
    return {
      synced: true,
      duplicate: true,
      matchedDepositId: existingDepId,
      creditedUserId: null,
      creditedAmountETB: 0,
      newBalanceETB: null,
      mismatchReason: 'Transaction reference has already been matched and credited.',
      smsLog: {
        ...baseSmsLog,
        matched: Boolean(existingDepId || alreadyUsedTxCode),
        matchedDepositId: existingDepId,
      },
    };
  }

  // Reuse existing unmatched SMS log if the same forwarder retries the exact same Ref
  const existingUnmatchedEntry = allSmsLogs.find(
    ([, s]) =>
      s &&
      !s.matched &&
      compactTransactionRef(String(s.referenceId ?? '')) === compactRef
  );
  const effectiveSmsId = existingUnmatchedEntry?.[0] ?? smsId;
  const effectiveSmsLog: SmsLogRecord = {
    ...baseSmsLog,
    id: effectiveSmsId,
  };

  // Persist incoming SMS log once
  const existingSameSms = smsLogsRes.data?.[effectiveSmsId];
  if (!existingSameSms) {
    await rtdbPutIfMatch(`smsLogs/${effectiveSmsId}`, {
      id: effectiveSmsId,
      channel: parsed.channel.slice(0, 40),
      referenceId: parsed.referenceId.slice(0, 64),
      compactRef,
      amount: parsed.amount,
      rawText: parsed.rawText.slice(0, 1000),
      matched: false,
      matchedDepositId: null,
      receivedAtMs,
      createdAt: receivedAtMs,
      updatedAt: receivedAtMs,
    });
  }

  // Match against Pending Review deposit with matching compactRef
  const pendingEntry = allDeposits.find(
    ([, d]) =>
      d &&
      d.status === 'Pending Review' &&
      compactTransactionRef(String(d.transactionCode ?? '')) === compactRef
  );

  if (!pendingEntry) {
    return {
      synced: true,
      duplicate: false,
      matchedDepositId: null,
      creditedUserId: null,
      creditedAmountETB: 0,
      newBalanceETB: null,
      smsLog: effectiveSmsLog,
    };
  }

  const [depId, depData] = pendingEntry;
  const check = verifyDepositMatch({
    smsChannel: parsed.channel,
    smsRef: parsed.referenceId,
    smsAmount: parsed.amount,
    deposit: {
      status: String(depData.status ?? ''),
      transactionCode: String(depData.transactionCode ?? ''),
      requestedAmountETB: Number(depData.requestedAmountETB ?? 0),
      paymentMethod: String(depData.paymentMethod ?? ''),
    },
  });

  if (!check.ok) {
    const nowMs = Date.now();
    await rtdbPatch(`deposits/${depId}`, {
      mismatchFlag: true,
      adminNote: (check.message ?? 'SMS details mismatch').slice(0, 240),
      updatedAt: nowMs,
    });
    return {
      synced: true,
      duplicate: false,
      matchedDepositId: null,
      creditedUserId: null,
      creditedAmountETB: 0,
      newBalanceETB: null,
      mismatchReason: check.message,
      smsLog: effectiveSmsLog,
    };
  }

  const approval = await approveDepositAtomicallyInRtdb({
    depId,
    smsId: effectiveSmsId,
    channel: parsed.channel,
    referenceId: parsed.referenceId,
    compactRef,
  });

  if (!approval.approved) {
    return {
      synced: true,
      duplicate: Boolean(approval.alreadyReviewed),
      matchedDepositId: null,
      creditedUserId: null,
      creditedAmountETB: 0,
      newBalanceETB: null,
      mismatchReason: approval.alreadyReviewed
        ? 'Deposit was already reviewed.'
        : 'Unable to lock deposit for approval.',
      smsLog: effectiveSmsLog,
    };
  }

  return {
    synced: true,
    duplicate: false,
    matchedDepositId: depId,
    creditedUserId: approval.userId,
    creditedAmountETB: approval.amountETB,
    newBalanceETB: approval.newBalanceETB,
    smsLog: {
      ...effectiveSmsLog,
      matched: true,
      matchedDepositId: depId,
    },
  };
}

export async function reconcileDepositWithUnmatchedSmsInRtdb(
  depositId: string
): Promise<{
  matched: boolean;
  depositId: string;
  creditedUserId?: string;
  amountETB?: number;
  mismatchReason?: string;
} | null> {
  if (!isRtdbBridgeReady() || !depositId) return null;

  const [depRes, depositsRes, smsLogsRes] = await Promise.all([
    rtdbGetWithEtag<Record<string, unknown>>(`deposits/${depositId}`),
    rtdbGetWithEtag<Record<string, Record<string, unknown>>>('deposits'),
    rtdbGetWithEtag<Record<string, Record<string, unknown>>>('smsLogs'),
  ]);

  if (!depRes.ok || !depRes.data || !smsLogsRes.ok) return null;
  const dep = depRes.data;
  if (dep.status !== 'Pending Review') {
    return { matched: false, depositId };
  }

  const compactRef = compactTransactionRef(String(dep.transactionCode ?? ''));
  if (!compactRef || compactRef.length < 4) return { matched: false, depositId };

  const allDeposits = depositsRes.ok && depositsRes.data ? Object.entries(depositsRes.data) : [];
  const allSmsLogs = smsLogsRes.data ? Object.entries(smsLogsRes.data) : [];

  // Duplicate guard
  const alreadyVerifiedOther = allDeposits.some(
    ([id, d]) =>
      id !== depositId &&
      d &&
      d.status === 'Verified' &&
      compactTransactionRef(String(d.transactionCode ?? '')) === compactRef
  );
  const alreadyMatchedSms = allSmsLogs.some(
    ([, s]) =>
      s &&
      Boolean(s.matched) &&
      compactTransactionRef(String(s.referenceId ?? '')) === compactRef
  );
  if (alreadyVerifiedOther || alreadyMatchedSms) {
    return {
      matched: false,
      depositId,
      mismatchReason: 'Transaction reference has already been credited.',
    };
  }

  let firstMismatchReason: string | undefined;
  for (const [smsId, s] of allSmsLogs) {
    if (!s || Boolean(s.matched)) continue;
    const check = verifyDepositMatch({
      smsChannel: String(s.channel ?? ''),
      smsRef: String(s.referenceId ?? ''),
      smsAmount: Number(s.amount ?? 0),
      deposit: {
        status: String(dep.status ?? ''),
        transactionCode: String(dep.transactionCode ?? ''),
        requestedAmountETB: Number(dep.requestedAmountETB ?? 0),
        paymentMethod: String(dep.paymentMethod ?? ''),
      },
    });
    if (!check.ok) {
      if (check.reason === 'amount_mismatch' || check.reason === 'channel_mismatch') {
        firstMismatchReason = check.message;
      }
      continue;
    }

    const approval = await approveDepositAtomicallyInRtdb({
      depId: depositId,
      smsId,
      channel: String(s.channel ?? 'Telebirr'),
      referenceId: String(s.referenceId ?? dep.transactionCode ?? ''),
      compactRef,
    });
    if (approval.approved) {
      return {
        matched: true,
        depositId,
        creditedUserId: approval.userId,
        amountETB: approval.amountETB,
      };
    }
  }

  if (firstMismatchReason) {
    await rtdbPatch(`deposits/${depositId}`, {
      mismatchFlag: true,
      adminNote: firstMismatchReason.slice(0, 240),
      updatedAt: Date.now(),
    });
  }

  return { matched: false, depositId, mismatchReason: firstMismatchReason };
}

export async function checkTxRefUsedInRtdb(rawCode: string): Promise<boolean> {
  if (!isRtdbBridgeReady()) return false;
  const compact = compactTransactionRef(rawCode);
  const norm = String(rawCode ?? '').trim().toUpperCase().replace(/\s+/g, '');
  if (!compact || compact.length < 5 || compact === 'UNREADABLE') return false;

  const [txCompact, txNorm, depositsRes] = await Promise.all([
    rtdbGetWithEtag<unknown>(`txCodes/${compact}`),
    norm && norm !== compact ? rtdbGetWithEtag<unknown>(`txCodes/${norm}`) : Promise.resolve(null),
    rtdbGetWithEtag<Record<string, Record<string, unknown>>>('deposits'),
  ]);

  if (txCompact.ok && txCompact.data !== null) return true;
  if (txNorm && txNorm.ok && txNorm.data !== null) return true;
  if (depositsRes.ok && depositsRes.data) {
    return Object.values(depositsRes.data).some(
      (d) =>
        d &&
        compactTransactionRef(String(d.transactionCode ?? '')) === compact &&
        d.status !== 'Rejected'
    );
  }
  return false;
}
