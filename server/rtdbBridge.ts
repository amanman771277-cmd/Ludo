import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  compactTransactionRef,
  doesSmsRecordMatchRef,
  extractSmsRecordFields,
  parseBankSmsPayload,
  verifyDepositMatch,
  type NormalizedStoredSmsRecord,
} from '../src/shared/smsParser.ts';
import { getMatchCommissionPercent } from '../src/shared/feeCalculator.ts';
import {
  computeMatchStatsShared,
  mergeMatchHistories,
  normalizeFavoriteEntries,
} from '../src/shared/matchHistory.ts';
import type {
  DepositAuditLogEntry,
  DepositRecord,
  FavoritePlayerEntry,
  LedgerEntry,
  PlayerSeatColor,
  SmsLogRecord,
  UserMatchRecord,
  UserProfile,
  WithdrawalRequest,
} from '../src/shared/types.ts';

export const NOT_FOUND_SMS_REASON =
  'Transaction ID not found in received bank SMS records. Please check the Transaction ID or wait a moment for the bank SMS to arrive and try again.';

const ADMIN_EMAILS = new Set([
  'amanman771277@gmail.com',
  'amanuelyohannes929@gmail.com',
]);

function isAdminTelegramUsernameRtdb(username?: string | null): boolean {
  const rawList = (process.env.ADMIN_TELEGRAM_USERNAMES || 'amanman777')
    .split(',')
    .map((s) => s.trim().replace(/^@+/, '').toLowerCase())
    .filter((s) => /^[a-z0-9_]{2,32}$/.test(s));
  const normalized = (username ?? '').trim().replace(/^@+/, '').toLowerCase();
  return Boolean(normalized && rawList.includes(normalized));
}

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

function readAppletConfig(): {
  apiKey?: string;
  appId?: string;
  projectId?: string;
  databaseURL?: string;
  firestoreDatabaseId?: string;
} {
  try {
    const raw = fs.readFileSync(path.resolve(process.cwd(), 'firebase-applet-config.json'), 'utf8');
    return JSON.parse(raw) as {
      apiKey?: string;
      appId?: string;
      projectId?: string;
      databaseURL?: string;
      firestoreDatabaseId?: string;
    };
  } catch {
    return {};
  }
}

export function getResolvedRtdbUrl(): string {
  const direct =
    extractRtdbUrl(process.env.FIREBASE_DATABASE_URL) ||
    extractRtdbUrl(process.env.VITE_FIREBASE_DATABASE_URL) ||
    extractRtdbUrl(process.env.FIREBASE_DATABASE_ID) ||
    extractRtdbUrl(process.env.VITE_FIREBASE_DATABASE_ID);
  if (direct) return direct;

  const applet = readAppletConfig();
  const appletUrl = extractRtdbUrl(applet.databaseURL);
  if (appletUrl) return appletUrl;

  const useRtdb = cleanEnv(process.env.VITE_FIREBASE_USE_RTDB).toLowerCase() === 'true';
  const envProjectId =
    cleanEnv(process.env.VITE_FIREBASE_PROJECT_ID) || cleanEnv(process.env.FIREBASE_PROJECT_ID);
  if ((useRtdb || envProjectId === 'social-media-54318') && envProjectId) {
    return `https://${envProjectId}-default-rtdb.firebaseio.com`;
  }
  return '';
}

export function hasRtdbUrlConfigured(): boolean {
  return Boolean(getResolvedRtdbUrl());
}

export function getFirebaseWebApiKey(): string {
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
  return Boolean(getResolvedRtdbUrl());
}

export function isRtdbConfiguredInEnv(): boolean {
  return Boolean(
    getResolvedRtdbUrl() || cleanEnv(process.env.FIREBASE_DATABASE_SECRET)
  );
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

export async function verifyFirebaseIdTokenWithLookup(
  idToken: string
): Promise<{ localId: string; email?: string; emailVerified?: boolean; phoneNumber?: string } | null> {
  const cleanToken = String(idToken ?? '').trim();
  if (!cleanToken) return null;
  const apiKey = getFirebaseWebApiKey();
  if (!apiKey) return null;

  try {
    const lookupRes = await fetch(
      `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(apiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idToken: cleanToken }),
      }
    );
    if (!lookupRes.ok) return null;
    const data = (await lookupRes.json()) as {
      users?: Array<{
        localId?: string;
        email?: string;
        emailVerified?: boolean;
        phoneNumber?: string;
      }>;
    };
    const fbUser = data.users?.[0];
    if (!fbUser?.localId) return null;
    return {
      localId: fbUser.localId,
      email: fbUser.email,
      emailVerified: fbUser.emailVerified,
      phoneNumber: fbUser.phoneNumber,
    };
  } catch {
    return null;
  }
}

function decodeFirestoreField(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object') return undefined;
  const f = raw as Record<string, unknown>;
  if ('nullValue' in f) return null;
  if ('booleanValue' in f) return Boolean(f.booleanValue);
  if ('integerValue' in f) return Number(f.integerValue);
  if ('doubleValue' in f) return Number(f.doubleValue);
  if ('stringValue' in f) return String(f.stringValue);
  if ('timestampValue' in f) {
    const ms = Date.parse(String(f.timestampValue));
    return Number.isFinite(ms) ? ms : null;
  }
  if ('arrayValue' in f && f.arrayValue && typeof f.arrayValue === 'object') {
    const vals = (f.arrayValue as { values?: unknown[] }).values;
    return Array.isArray(vals) ? vals.map((item) => decodeFirestoreField(item)) : [];
  }
  if ('mapValue' in f && f.mapValue && typeof f.mapValue === 'object') {
    const fields = (f.mapValue as { fields?: Record<string, unknown> }).fields;
    if (!fields || typeof fields !== 'object') return {};
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(fields)) {
      out[k] = decodeFirestoreField(v);
    }
    return out;
  }
  return undefined;
}

export async function fetchAuthoritativeFirebaseProfileWithIdToken(params: {
  uid: string;
  idToken: string;
  email?: string;
  emailVerified?: boolean;
}): Promise<{
  profileFields: Partial<UserProfile> | null;
  isVerifiedAdmin: boolean;
}> {
  const email = (params.email ?? '').trim().toLowerCase();
  const isAdminEmail = Boolean(params.emailVerified && ADMIN_EMAILS.has(email));

  const rtdbUrl = getResolvedRtdbUrl();
  if (rtdbUrl && params.idToken) {
    try {
      const userSnap = await fetch(
        `${rtdbUrl}/users/${encodeURIComponent(params.uid)}.json?auth=${encodeURIComponent(params.idToken)}`,
        { signal: AbortSignal.timeout(RTDB_TIMEOUT_MS) }
      );
      if (userSnap.ok) {
        const raw = (await userSnap.json()) as Record<string, unknown> | null;
        if (raw && typeof raw === 'object') {
          const phone = typeof raw.phoneNumber === 'string' ? raw.phoneNumber : undefined;
          return {
            profileFields: {
              balanceETB: Number.isFinite(Number(raw.balanceETB)) ? Number(raw.balanceETB) : undefined,
              lockedStakeETB: Number.isFinite(Number(raw.lockedStakeETB)) ? Number(raw.lockedStakeETB) : undefined,
              lockedWithdrawalETB: Number.isFinite(Number(raw.lockedWithdrawalETB)) ? Number(raw.lockedWithdrawalETB) : undefined,
              wins: Number.isFinite(Number(raw.wins)) ? Number(raw.wins) : undefined,
              losses: Number.isFinite(Number(raw.losses)) ? Number(raw.losses) : undefined,
              matchesPlayed: Number.isFinite(Number(raw.matchesPlayed)) ? Number(raw.matchesPlayed) : undefined,
              status: raw.status === 'suspended' ? 'suspended' : 'active',
              ...(phone ? { phoneNumber: phone } : {}),
              isAdmin: Boolean(isAdminEmail || raw.isAdmin === true || phone === '0977127799'),
            },
            isVerifiedAdmin: Boolean(isAdminEmail || raw.isAdmin === true || phone === '0977127799'),
          };
        }
      }
    } catch {
      // Fall back to Firestore check below
    }
  }

  const applet = readAppletConfig();
  const projectId =
    cleanEnv(process.env.VITE_FIREBASE_PROJECT_ID) ||
    cleanEnv(process.env.FIREBASE_PROJECT_ID) ||
    cleanEnv(applet.projectId);
  const databaseId =
    cleanEnv(process.env.VITE_FIREBASE_DATABASE_ID) ||
    cleanEnv(applet.firestoreDatabaseId) ||
    '(default)';

  if (projectId && params.idToken) {
    try {
      const url = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/${encodeURIComponent(databaseId)}/documents/users/${encodeURIComponent(params.uid)}`;
      const fsRes = await fetch(url, {
        headers: { Authorization: `Bearer ${params.idToken}` },
        signal: AbortSignal.timeout(RTDB_TIMEOUT_MS),
      });
      if (fsRes.ok) {
        const docJson = (await fsRes.json()) as { fields?: Record<string, unknown> };
        const fields = docJson.fields;
        if (fields && typeof fields === 'object') {
          const decoded: Record<string, unknown> = {};
          for (const [k, v] of Object.entries(fields)) {
            decoded[k] = decodeFirestoreField(v);
          }
          const phone = typeof decoded.phoneNumber === 'string' ? decoded.phoneNumber : undefined;
          const isAdmin = Boolean(isAdminEmail || decoded.isAdmin === true || phone === '0977127799');
          return {
            profileFields: {
              balanceETB: Number.isFinite(Number(decoded.balanceETB)) ? Number(decoded.balanceETB) : undefined,
              lockedStakeETB: Number.isFinite(Number(decoded.lockedStakeETB)) ? Number(decoded.lockedStakeETB) : undefined,
              lockedWithdrawalETB: Number.isFinite(Number(decoded.lockedWithdrawalETB)) ? Number(decoded.lockedWithdrawalETB) : undefined,
              wins: Number.isFinite(Number(decoded.wins)) ? Number(decoded.wins) : undefined,
              losses: Number.isFinite(Number(decoded.losses)) ? Number(decoded.losses) : undefined,
              matchesPlayed: Number.isFinite(Number(decoded.matchesPlayed)) ? Number(decoded.matchesPlayed) : undefined,
              status: decoded.status === 'suspended' ? 'suspended' : 'active',
              ...(phone ? { phoneNumber: phone } : {}),
              isAdmin,
            },
            isVerifiedAdmin: isAdmin,
          };
        }
      }
    } catch {
      // Best-effort Firestore lookup
    }
  }

  return {
    profileFields: null,
    isVerifiedAdmin: isAdminEmail,
  };
}

export async function registerAdminFirebaseIdToken(
  idToken: string,
  expectedUid?: string
): Promise<boolean> {
  const cleanToken = String(idToken ?? '').trim();
  if (!cleanToken || !getResolvedRtdbUrl()) return false;

  const fbUser = await verifyFirebaseIdTokenWithLookup(cleanToken);
  if (!fbUser) return false;
  if (expectedUid && fbUser.localId !== expectedUid) return false;

  const email = (fbUser.email ?? '').trim().toLowerCase();
  const isAdminEmail = Boolean(fbUser.emailVerified && ADMIN_EMAILS.has(email));

  if (!isAdminEmail) {
    try {
      const rtdbUrl = getResolvedRtdbUrl();
      const userSnap = await fetch(
        `${rtdbUrl}/users/${encodeURIComponent(fbUser.localId)}.json?auth=${encodeURIComponent(cleanToken)}`
      );
      if (!userSnap.ok) return false;
      const profile = (await userSnap.json()) as { phoneNumber?: string; isAdmin?: boolean } | null;
      if (!profile || (profile.phoneNumber !== '0977127799' && !profile.isAdmin)) {
        return false;
      }
    } catch {
      return false;
    }
  }

  cachedAdminToken = {
    idToken: cleanToken,
    expiresAtMs: parseJwtExpiryMs(cleanToken),
    uid: fbUser.localId,
  };
  return true;
}

const RTDB_TIMEOUT_MS = 8000;

async function rtdbGetWithEtag<T>(
  nodePath: string,
  authOverride?: string
): Promise<{ ok: boolean; status: number; data: T | null; etag: string | null }> {
  const baseUrl = getResolvedRtdbUrl();
  if (!baseUrl) return { ok: false, status: 0, data: null, etag: null };
  const auth = authOverride ?? getActiveRtdbAuthParam();
  const authQuery = auth ? `?auth=${encodeURIComponent(auth)}` : '';

  const cleanPath = nodePath.replace(/^\/+/, '');
  const url = cleanPath
    ? `${baseUrl}/${cleanPath}.json${authQuery}`
    : `${baseUrl}/.json${authQuery}`;
  try {
    const res = await fetch(url, {
      headers: { 'X-Firebase-ETag': 'true' },
      signal: AbortSignal.timeout(RTDB_TIMEOUT_MS),
    });
    if (!res.ok) {
      return { ok: false, status: res.status, data: null, etag: null };
    }
    const data = (await res.json()) as T | null;
    const etag = res.headers.get('ETag');
    return { ok: true, status: res.status, data, etag };
  } catch {
    return { ok: false, status: 0, data: null, etag: null };
  }
}

async function rtdbQueryEqualTo<T>(
  nodePath: string,
  orderByChild: string,
  equalToValue: string,
  authOverride?: string
): Promise<{ ok: boolean; status: number; data: T | null }> {
  const baseUrl = getResolvedRtdbUrl();
  if (!baseUrl) return { ok: false, status: 0, data: null };
  const auth = authOverride ?? getActiveRtdbAuthParam();

  const cleanPath = nodePath.replace(/^\/+/, '');
  const params = new URLSearchParams({
    orderBy: JSON.stringify(orderByChild),
    equalTo: JSON.stringify(equalToValue),
  });
  if (auth) {
    params.set('auth', auth);
  }
  try {
    const res = await fetch(`${baseUrl}/${cleanPath}.json?${params.toString()}`, {
      signal: AbortSignal.timeout(RTDB_TIMEOUT_MS),
    });
    if (res.ok) {
      const data = (await res.json()) as T | null;
      return { ok: true, status: res.status, data };
    }
    if (res.status === 400) {
      // Fallback when ".indexOn" is not defined in RTDB rules for this child key
      const authQuery = auth ? `?auth=${encodeURIComponent(auth)}` : '';
      const fullRes = await fetch(`${baseUrl}/${cleanPath}.json${authQuery}`, {
        signal: AbortSignal.timeout(RTDB_TIMEOUT_MS),
      });
      if (!fullRes.ok) {
        return { ok: false, status: fullRes.status, data: null };
      }
      const allData = (await fullRes.json()) as Record<string, Record<string, unknown>> | null;
      if (!allData || typeof allData !== 'object') {
        return { ok: true, status: 200, data: null };
      }
      const filtered: Record<string, Record<string, unknown>> = {};
      for (const [k, item] of Object.entries(allData)) {
        if (item && typeof item === 'object' && String(item[orderByChild] ?? '') === equalToValue) {
          filtered[k] = item;
        }
      }
      return {
        ok: true,
        status: 200,
        data: (Object.keys(filtered).length > 0 ? filtered : null) as T | null,
      };
    }
    return { ok: false, status: res.status, data: null };
  } catch {
    return { ok: false, status: 0, data: null };
  }
}

async function rtdbQueryLimitToLast<T>(
  nodePath: string,
  limit: number,
  authOverride?: string
): Promise<{ ok: boolean; status: number; data: T | null }> {
  const baseUrl = getResolvedRtdbUrl();
  if (!baseUrl) return { ok: false, status: 0, data: null };
  const auth = authOverride ?? getActiveRtdbAuthParam();

  const cleanPath = nodePath.replace(/^\/+/, '');
  const params = new URLSearchParams({
    orderBy: JSON.stringify('$key'),
    limitToLast: String(limit),
  });
  if (auth) {
    params.set('auth', auth);
  }
  try {
    const res = await fetch(`${baseUrl}/${cleanPath}.json?${params.toString()}`, {
      signal: AbortSignal.timeout(RTDB_TIMEOUT_MS),
    });
    if (!res.ok) {
      return { ok: false, status: res.status, data: null };
    }
    const data = (await res.json()) as T | null;
    return { ok: true, status: res.status, data };
  } catch {
    return { ok: false, status: 0, data: null };
  }
}

async function rtdbPutIfMatch(
  nodePath: string,
  payload: unknown,
  etag?: string | null,
  authOverride?: string
): Promise<{ ok: boolean; status: number }> {
  const baseUrl = getResolvedRtdbUrl();
  if (!baseUrl) return { ok: false, status: 0 };
  const auth = authOverride ?? getActiveRtdbAuthParam();
  const authQuery = auth ? `?auth=${encodeURIComponent(auth)}` : '';

  const cleanPath = nodePath.replace(/^\/+/, '');
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (etag) {
    headers['if-match'] = etag;
  }
  try {
    const res = await fetch(`${baseUrl}/${cleanPath}.json${authQuery}`, {
      method: 'PUT',
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(RTDB_TIMEOUT_MS),
    });
    return { ok: res.ok, status: res.status };
  } catch {
    return { ok: false, status: 0 };
  }
}

async function rtdbPatch(
  nodePath: string,
  payload: Record<string, unknown>,
  authOverride?: string
): Promise<{ ok: boolean; status: number }> {
  const baseUrl = getResolvedRtdbUrl();
  if (!baseUrl) return { ok: false, status: 0 };
  const auth = authOverride ?? getActiveRtdbAuthParam();
  const authQuery = auth ? `?auth=${encodeURIComponent(auth)}` : '';

  const cleanPath = nodePath.replace(/^\/+/, '');
  const url = cleanPath
    ? `${baseUrl}/${cleanPath}.json${authQuery}`
    : `${baseUrl}/.json${authQuery}`;
  try {
    const res = await fetch(url, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(RTDB_TIMEOUT_MS),
    });
    return { ok: res.ok, status: res.status };
  } catch {
    return { ok: false, status: 0 };
  }
}

async function rtdbDelete(
  nodePath: string,
  authOverride?: string
): Promise<{ ok: boolean; status: number }> {
  const baseUrl = getResolvedRtdbUrl();
  if (!baseUrl) return { ok: false, status: 0 };
  const auth = authOverride ?? getActiveRtdbAuthParam();
  const authQuery = auth ? `?auth=${encodeURIComponent(auth)}` : '';

  const cleanPath = nodePath.replace(/^\/+/, '');
  try {
    const res = await fetch(`${baseUrl}/${cleanPath}.json${authQuery}`, {
      method: 'DELETE',
      signal: AbortSignal.timeout(RTDB_TIMEOUT_MS),
    });
    return { ok: res.ok, status: res.status };
  } catch {
    return { ok: false, status: 0 };
  }
}

function makeServerId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
}

export interface RtdbSmsMatchOutcome {
  synced: boolean;
  duplicate: boolean;
  matchedDepositId: string | null;
  rejectedDepositId?: string | null;
  creditedUserId: string | null;
  rejectedUserId?: string | null;
  creditedAmountETB: number;
  newBalanceETB: number | null;
  mismatchReason?: string;
  smsLog: SmsLogRecord;
}

interface RtdbSmsCandidate extends NormalizedStoredSmsRecord {
  source: 'smsLogs' | 'sms_webhooks' | 'memory';
  rawData?: Record<string, unknown>;
}

function collectNormalizedCandidates(
  rawMap: Record<string, Record<string, unknown>> | null | undefined,
  source: 'smsLogs' | 'sms_webhooks'
): RtdbSmsCandidate[] {
  if (!rawMap || typeof rawMap !== 'object') return [];
  const results: RtdbSmsCandidate[] = [];
  for (const [id, data] of Object.entries(rawMap)) {
    if (!data || typeof data !== 'object') continue;
    const normalized = extractSmsRecordFields(id, data);
    results.push({ ...normalized, source, rawData: data });
  }
  return results;
}

function isTxCodeUsedByOtherOrVerified(
  txData: Record<string, unknown> | null | undefined,
  currentDepositId: string | null,
  allDeposits: Array<[string, Record<string, unknown>]>
): boolean {
  if (!txData || typeof txData !== 'object') return false;
  if (txData.status === 'Verified') return true;
  const linkedDepId = typeof txData.depositId === 'string' ? txData.depositId : '';
  if (!linkedDepId) return true;
  if (currentDepositId && linkedDepId === currentDepositId) return false;
  const linkedDep = allDeposits.find(([id]) => id === linkedDepId)?.[1];
  if (!linkedDep) return true;
  return linkedDep.status !== 'Rejected';
}

async function markSmsMatchedInRtdb(params: {
  smsId: string;
  compactRef: string;
  depId: string;
  nowMs: number;
  allSmsLogs?: RtdbSmsCandidate[];
  allSmsWebhooks?: RtdbSmsCandidate[];
  authOverride?: string;
}) {
  const updates: Record<string, unknown> = {};
  const matchingLogIds = new Set<string>([params.smsId]);
  const matchingWebhookIds = new Set<string>([params.smsId]);

  for (const item of params.allSmsLogs ?? []) {
    if (
      item.id === params.smsId ||
      (params.compactRef && doesSmsRecordMatchRef(item, params.compactRef))
    ) {
      matchingLogIds.add(item.id);
    }
  }
  for (const item of params.allSmsWebhooks ?? []) {
    if (
      item.id === params.smsId ||
      (params.compactRef && doesSmsRecordMatchRef(item, params.compactRef))
    ) {
      matchingWebhookIds.add(item.id);
    }
  }

  // Only update nodes that exist (avoid creating partial stub records under non-admin auth)
  const existingLogIds = new Set((params.allSmsLogs ?? []).map((s) => s.id));
  const existingWebhookIds = new Set((params.allSmsWebhooks ?? []).map((s) => s.id));

  for (const id of matchingLogIds) {
    if (existingLogIds.size === 0 || existingLogIds.has(id)) {
      updates[`smsLogs/${id}/matched`] = true;
      updates[`smsLogs/${id}/matchedDepositId`] = params.depId;
      updates[`smsLogs/${id}/updatedAt`] = params.nowMs;
    }
  }
  for (const id of matchingWebhookIds) {
    if (existingWebhookIds.size === 0 || existingWebhookIds.has(id)) {
      updates[`sms_webhooks/${id}/matched`] = true;
      updates[`sms_webhooks/${id}/matchedDepositId`] = params.depId;
      updates[`sms_webhooks/${id}/updatedAt`] = params.nowMs;
    }
  }

  if (Object.keys(updates).length > 0) {
    await rtdbPatch('', updates, params.authOverride).catch(() => {});
  }
}

async function approveDepositAtomicallyInRtdb(params: {
  depId: string;
  smsId: string;
  channel: string;
  referenceId: string;
  compactRef: string;
  allDeposits?: Array<[string, Record<string, unknown>]>;
  allSmsLogs?: RtdbSmsCandidate[];
  allSmsWebhooks?: RtdbSmsCandidate[];
  authOverride?: string;
}): Promise<{
  approved: boolean;
  alreadyReviewed?: boolean;
  userId: string;
  amountETB: number;
  newBalanceETB: number | null;
}> {
  const depPath = `deposits/${params.depId}`;
  const depGet = await rtdbGetWithEtag<Record<string, unknown>>(depPath, params.authOverride);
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

  const nowMs = Date.now();

  // Atomic CAS claim on txCodes/{compactRef} BEFORE crediting balance
  if (params.compactRef.length >= 4) {
    const txCodeCheck = await rtdbGetWithEtag<Record<string, unknown>>(
      `txCodes/${params.compactRef}`,
      params.authOverride
    );
    if (!txCodeCheck.ok) {
      return {
        approved: false,
        alreadyReviewed: true,
        userId,
        amountETB,
        newBalanceETB: null,
      };
    }
    if (isTxCodeUsedByOtherOrVerified(txCodeCheck.data, params.depId, params.allDeposits ?? [])) {
      return {
        approved: false,
        alreadyReviewed: true,
        userId,
        amountETB,
        newBalanceETB: null,
      };
    }

    const txPut = await rtdbPutIfMatch(
      `txCodes/${params.compactRef}`,
      {
        depositId: params.depId,
        userId,
        referenceId: params.compactRef,
        status: 'Verified',
        createdAt:
          txCodeCheck.data && typeof txCodeCheck.data.createdAt === 'number'
            ? txCodeCheck.data.createdAt
            : nowMs,
        updatedAt: nowMs,
      },
      txCodeCheck.etag,
      params.authOverride
    );
    if (!txPut.ok) {
      return {
        approved: false,
        alreadyReviewed: true,
        userId,
        amountETB,
        newBalanceETB: null,
      };
    }
  }

  const displayChannel = params.channel === 'Unknown' ? 'Bank' : params.channel;
  const adminNote = `Auto-approved via ${displayChannel} SMS (${params.referenceId})`;

  const putDep = await rtdbPutIfMatch(
    depPath,
    {
      ...dep,
      status: 'Verified',
      mismatchFlag: false,
      reviewedAtMs: nowMs,
      adminNote,
      updatedAt: nowMs,
    },
    depGet.etag,
    params.authOverride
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

  let newBalanceETB: number | null = null;
  let userDisplayName = String(dep.userName ?? '');
  let userTelegramId: string | null = null;
  if (userId) {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const userGet = await rtdbGetWithEtag<Record<string, unknown>>(
        `users/${userId}`,
        params.authOverride
      );
      if (!userGet.ok || !userGet.data) break;
      userDisplayName = String(userGet.data.displayName ?? userDisplayName);
      if (typeof userGet.data.telegramId === 'string' && userGet.data.telegramId.trim()) {
        userTelegramId = userGet.data.telegramId.trim();
      } else if (userGet.data.authProvider === 'telegram' && /^\d{4,20}$/.test(userId)) {
        userTelegramId = userId;
      }
      const curBal = Number(userGet.data.balanceETB ?? 0);
      const nextBal = Math.round((curBal + amountETB) * 100) / 100;
      const userPut = await rtdbPutIfMatch(
        `users/${userId}`,
        {
          ...userGet.data,
          balanceETB: nextBal,
          lastDepositAtMs: nowMs,
          rev: (Number(userGet.data.rev ?? 0) || 0) + 1,
          updatedAt: nowMs,
        },
        userGet.etag,
        params.authOverride
      );
      if (userPut.ok) {
        newBalanceETB = nextBal;
        break;
      }
      if (userPut.status !== 412) break;
    }

    const ledId = makeServerId('led');
    const audId = makeServerId('aud');
    const updates: Record<string, unknown> = {
      [`ledger/${ledId}`]: {
        id: ledId,
        userId,
        type: 'deposit',
        amountETB,
        description: `Auto-verified deposit via ${displayChannel} SMS (${params.referenceId}) · 2h cooldown started`.slice(
          0,
          240
        ),
        status: 'Verified',
        createdAtMs: nowMs,
        createdAt: nowMs,
        updatedAt: nowMs,
      },
      [`auditLogs/${audId}`]: {
        id: audId,
        telegramId: userTelegramId,
        userId,
        depositId: params.depId,
        name: (userDisplayName || 'Player').slice(0, 60),
        amount: amountETB,
        transactionId: String(dep.transactionCode ?? params.referenceId).toUpperCase().slice(0, 64),
        channel: displayChannel.slice(0, 40),
        status: 'Verified',
        createdAtMs: nowMs,
        createdAt: nowMs,
        updatedAt: nowMs,
      },
    };

    const presenceGet = await rtdbGetWithEtag<Record<string, unknown>>(
      `lobbyPresence/${userId}`,
      params.authOverride
    );
    if (presenceGet.ok && presenceGet.data && newBalanceETB !== null) {
      updates[`lobbyPresence/${userId}/balanceETB`] = newBalanceETB;
      updates[`lobbyPresence/${userId}/updatedAt`] = nowMs;
    }

    await rtdbPatch('', updates, params.authOverride);
  }

  await markSmsMatchedInRtdb({
    smsId: params.smsId,
    compactRef: params.compactRef,
    depId: params.depId,
    nowMs,
    allSmsLogs: params.allSmsLogs,
    allSmsWebhooks: params.allSmsWebhooks,
    authOverride: params.authOverride,
  });

  return {
    approved: true,
    userId,
    amountETB,
    newBalanceETB,
  };
}

async function rejectDepositAtomicallyInRtdb(params: {
  depId: string;
  compactRef: string;
  reason: string;
  duplicateDetected?: boolean;
  authOverride?: string;
}): Promise<{ rejected: boolean; userId: string }> {
  const depPath = `deposits/${params.depId}`;
  const depGet = await rtdbGetWithEtag<Record<string, unknown>>(depPath, params.authOverride);
  if (!depGet.ok || !depGet.data || depGet.data.status !== 'Pending Review') {
    return { rejected: false, userId: String(depGet.data?.userId ?? '') };
  }

  const dep = depGet.data;
  const userId = String(dep.userId ?? '');
  const txCode = String(dep.transactionCode ?? '');
  const nowMs = Date.now();
  const cleanReason = params.reason.slice(0, 240);

  const putDep = await rtdbPutIfMatch(
    depPath,
    {
      ...dep,
      status: 'Rejected',
      mismatchFlag: true,
      duplicateDetected: Boolean(params.duplicateDetected || dep.duplicateDetected),
      reviewedAtMs: nowMs,
      adminNote: cleanReason,
      updatedAt: nowMs,
    },
    depGet.etag,
    params.authOverride
  );
  if (!putDep.ok) {
    return { rejected: false, userId };
  }

  if (userId) {
    const ledId = makeServerId('led');
    await rtdbPatch(
      '',
      {
        [`ledger/${ledId}`]: {
          id: ledId,
          userId,
          type: 'deposit',
          amountETB: 0,
          description: `Deposit rejected (${txCode}): ${cleanReason}`.slice(0, 240),
          status: 'Rejected',
          createdAtMs: nowMs,
          createdAt: nowMs,
          updatedAt: nowMs,
        },
      },
      params.authOverride
    );
  }

  // Only release txCodes lock if it belonged to this rejected deposit and was never verified
  if (params.compactRef.length >= 4 && !params.duplicateDetected) {
    const txSnap = await rtdbGetWithEtag<Record<string, unknown>>(
      `txCodes/${params.compactRef}`,
      params.authOverride
    );
    if (
      txSnap.ok &&
      txSnap.data &&
      txSnap.data.depositId === params.depId &&
      txSnap.data.status !== 'Verified'
    ) {
      await rtdbDelete(`txCodes/${params.compactRef}`, params.authOverride).catch(() => {});
    }
  }

  return { rejected: true, userId };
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
    const invalidPayload = {
      ...baseSmsLog,
      compactRef: '',
      receivedAtMs,
      createdAt: receivedAtMs,
      updatedAt: receivedAtMs,
    };
    await rtdbPatch('', {
      [`smsLogs/${smsId}`]: invalidPayload,
      [`sms_webhooks/${smsId}`]: invalidPayload,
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

  const [depositsRes, smsLogsRes, smsWebhooksRes, txCodeRes] = await Promise.all([
    rtdbGetWithEtag<Record<string, Record<string, unknown>>>('deposits'),
    rtdbGetWithEtag<Record<string, Record<string, unknown>>>('smsLogs'),
    rtdbGetWithEtag<Record<string, Record<string, unknown>>>('sms_webhooks'),
    rtdbGetWithEtag<Record<string, unknown>>(`txCodes/${compactRef}`),
  ]);

  if (!depositsRes.ok || (!smsLogsRes.ok && !smsWebhooksRes.ok)) {
    return null;
  }

  const allDeposits = depositsRes.data ? Object.entries(depositsRes.data) : [];
  const allSmsLogs = collectNormalizedCandidates(smsLogsRes.data, 'smsLogs');
  const allSmsWebhooks = collectNormalizedCandidates(smsWebhooksRes.data, 'sms_webhooks');
  const combinedSms = [...allSmsLogs, ...allSmsWebhooks];

  // Backfill any unparsed raw sms_webhooks records so indexed queries find them later
  const backfillUpdates: Record<string, unknown> = {};
  for (const wh of allSmsWebhooks) {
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
    await rtdbPatch('', backfillUpdates).catch(() => {});
  }

  // Match against Pending Review deposit with matching compactRef
  const pendingEntry = allDeposits.find(
    ([, d]) =>
      d &&
      d.status === 'Pending Review' &&
      compactTransactionRef(String(d.transactionCode ?? '')) === compactRef
  );

  // Strict Duplicate Ref Guard: never credit the same Ref twice
  const alreadyMatchedSms = combinedSms.find(
    (s) => s.matched && doesSmsRecordMatchRef(s, compactRef)
  );
  const alreadyVerifiedDep = allDeposits.find(
    ([, d]) =>
      d &&
      d.status === 'Verified' &&
      compactTransactionRef(String(d.transactionCode ?? '')) === compactRef
  );
  const alreadyUsedTxCode =
    txCodeRes.ok &&
    isTxCodeUsedByOtherOrVerified(txCodeRes.data, pendingEntry?.[0] ?? null, allDeposits);

  if (alreadyMatchedSms || alreadyVerifiedDep || alreadyUsedTxCode) {
    const existingDepId =
      alreadyVerifiedDep?.[0] ??
      alreadyMatchedSms?.matchedDepositId ??
      (typeof txCodeRes.data?.depositId === 'string' ? txCodeRes.data.depositId : null);

    // If a duplicate Pending Review deposit somehow exists for an already-credited Ref, reject it clearly!
    if (pendingEntry) {
      await rejectDepositAtomicallyInRtdb({
        depId: pendingEntry[0],
        compactRef,
        reason: 'This CBE / Telebirr Transaction ID has already been used.',
        duplicateDetected: true,
      });
    }

    return {
      synced: true,
      duplicate: true,
      matchedDepositId: existingDepId,
      rejectedDepositId: pendingEntry?.[0] ?? null,
      creditedUserId: null,
      rejectedUserId: pendingEntry ? String(pendingEntry[1]?.userId ?? '') : null,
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
  const existingUnmatchedEntry = combinedSms.find(
    (s) => !s.matched && doesSmsRecordMatchRef(s, compactRef)
  );
  const effectiveSmsId = existingUnmatchedEntry?.id ?? smsId;
  const effectiveSmsLog: SmsLogRecord = {
    ...baseSmsLog,
    id: effectiveSmsId,
  };

  // Persist incoming SMS record into both smsLogs and sms_webhooks
  const storedRecord = {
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
  };
  const smsPersistUpdates: Record<string, unknown> = {};
  if (!smsLogsRes.data?.[effectiveSmsId]) {
    smsPersistUpdates[`smsLogs/${effectiveSmsId}`] = storedRecord;
  }
  if (!smsWebhooksRes.data?.[effectiveSmsId]) {
    smsPersistUpdates[`sms_webhooks/${effectiveSmsId}`] = storedRecord;
  }
  if (Object.keys(smsPersistUpdates).length > 0) {
    await rtdbPatch('', smsPersistUpdates);
  }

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
    smsCandidateRefs: existingUnmatchedEntry?.candidateCompactRefs,
    smsRawText: parsed.rawText,
    deposit: {
      status: String(depData.status ?? ''),
      transactionCode: String(depData.transactionCode ?? ''),
      requestedAmountETB: Number(depData.requestedAmountETB ?? 0),
      paymentMethod: String(depData.paymentMethod ?? ''),
    },
  });

  if (!check.ok) {
    const reason = check.message ?? 'SMS details mismatch';
    const rejection = await rejectDepositAtomicallyInRtdb({
      depId,
      compactRef,
      reason,
    });
    return {
      synced: true,
      duplicate: false,
      matchedDepositId: null,
      rejectedDepositId: rejection.rejected ? depId : null,
      creditedUserId: null,
      rejectedUserId: rejection.userId || null,
      creditedAmountETB: 0,
      newBalanceETB: null,
      mismatchReason: reason,
      smsLog: effectiveSmsLog,
    };
  }

  const approval = await approveDepositAtomicallyInRtdb({
    depId,
    smsId: effectiveSmsId,
    channel: parsed.channel,
    referenceId: parsed.referenceId,
    compactRef,
    allDeposits,
    allSmsLogs,
    allSmsWebhooks,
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
  depositId: string,
  extraSmsCandidates: SmsLogRecord[] = [],
  options?: { rejectIfNotFound?: boolean; expectedUserId?: string }
): Promise<{
  matched: boolean;
  rejected?: boolean;
  duplicate?: boolean;
  notFound?: boolean;
  forbidden?: boolean;
  depositId: string;
  creditedUserId?: string;
  amountETB?: number;
  mismatchReason?: string;
} | null> {
  if (!isRtdbBridgeReady() || !depositId) return null;

  const [depRes, depositsRes, smsLogsRes, smsWebhooksRes] = await Promise.all([
    rtdbGetWithEtag<Record<string, unknown>>(`deposits/${depositId}`),
    rtdbGetWithEtag<Record<string, Record<string, unknown>>>('deposits'),
    rtdbGetWithEtag<Record<string, Record<string, unknown>>>('smsLogs'),
    rtdbGetWithEtag<Record<string, Record<string, unknown>>>('sms_webhooks'),
  ]);

  if (!depRes.ok || !depRes.data || (!smsLogsRes.ok && !smsWebhooksRes.ok)) return null;
  const dep = depRes.data;
  if (options?.expectedUserId && String(dep.userId ?? '') !== options.expectedUserId) {
    return {
      matched: false,
      forbidden: true,
      depositId,
      mismatchReason: 'Deposit belongs to a different account.',
    };
  }
  if (dep.status === 'Verified') {
    return {
      matched: true,
      depositId,
      creditedUserId: String(dep.userId ?? ''),
      amountETB: Number(dep.requestedAmountETB ?? 0),
    };
  }
  if (dep.status === 'Rejected') {
    return {
      matched: false,
      rejected: true,
      duplicate: Boolean(dep.duplicateDetected),
      depositId,
      mismatchReason: typeof dep.adminNote === 'string' ? dep.adminNote : undefined,
    };
  }

  const rawTxCode = String(dep.transactionCode ?? '');
  const compactRef = compactTransactionRef(rawTxCode);
  if (!compactRef || compactRef.length < 4) return { matched: false, depositId };

  const allDeposits = depositsRes.ok && depositsRes.data ? Object.entries(depositsRes.data) : [];
  const allSmsLogs = collectNormalizedCandidates(smsLogsRes.data, 'smsLogs');
  const allSmsWebhooks = collectNormalizedCandidates(smsWebhooksRes.data, 'sms_webhooks');

  const memoryCandidates: RtdbSmsCandidate[] = extraSmsCandidates.map((s) => ({
    ...extractSmsRecordFields(s.id, s as unknown as Record<string, unknown>),
    source: 'memory',
  }));

  const seenIds = new Set<string>();
  const combinedCandidates: RtdbSmsCandidate[] = [];
  for (const item of [...allSmsLogs, ...allSmsWebhooks, ...memoryCandidates]) {
    if (seenIds.has(item.id)) continue;
    seenIds.add(item.id);
    combinedCandidates.push(item);
  }

  const txCodeRes = await rtdbGetWithEtag<Record<string, unknown>>(`txCodes/${compactRef}`);
  const alreadyVerifiedOther = allDeposits.some(
    ([id, d]) =>
      id !== depositId &&
      d &&
      d.status === 'Verified' &&
      compactTransactionRef(String(d.transactionCode ?? '')) === compactRef
  );
  const alreadyMatchedSms = combinedCandidates.some(
    (s) => s.matched && doesSmsRecordMatchRef(s, rawTxCode)
  );
  const alreadyUsedTx =
    txCodeRes.ok && isTxCodeUsedByOtherOrVerified(txCodeRes.data, depositId, allDeposits);

  if (alreadyVerifiedOther || alreadyMatchedSms || alreadyUsedTx) {
    const dupReason = 'This CBE / Telebirr Transaction ID has already been used.';
    await rejectDepositAtomicallyInRtdb({
      depId: depositId,
      compactRef,
      reason: dupReason,
      duplicateDetected: true,
    });
    return {
      matched: false,
      rejected: true,
      duplicate: true,
      depositId,
      mismatchReason: dupReason,
    };
  }

  let firstMismatchReason: string | undefined;
  for (const s of combinedCandidates) {
    if (s.matched) continue;
    const check = verifyDepositMatch({
      smsChannel: s.channel,
      smsRef: s.referenceId,
      smsAmount: s.amount,
      smsCandidateRefs: s.candidateCompactRefs,
      smsRawText: s.rawText,
      deposit: {
        status: String(dep.status ?? ''),
        transactionCode: rawTxCode,
        requestedAmountETB: Number(dep.requestedAmountETB ?? 0),
        paymentMethod: String(dep.paymentMethod ?? ''),
      },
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

    if (s.source === 'memory') {
      const persisted = {
        id: s.id,
        channel: s.channel.slice(0, 40),
        referenceId: s.referenceId.slice(0, 64),
        compactRef: s.compactRef,
        amount: s.amount,
        rawText: s.rawText.slice(0, 1000),
        matched: false,
        matchedDepositId: null,
        receivedAtMs: s.receivedAtMs,
        createdAt: s.receivedAtMs,
        updatedAt: s.receivedAtMs,
      };
      await rtdbPatch('', {
        [`smsLogs/${s.id}`]: persisted,
        [`sms_webhooks/${s.id}`]: persisted,
      });
    }

    const approval = await approveDepositAtomicallyInRtdb({
      depId: depositId,
      smsId: s.id,
      channel: s.channel,
      referenceId: s.referenceId || rawTxCode,
      compactRef,
      allDeposits,
      allSmsLogs,
      allSmsWebhooks,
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
    await rejectDepositAtomicallyInRtdb({
      depId: depositId,
      compactRef,
      reason: firstMismatchReason,
    });
    return {
      matched: false,
      rejected: true,
      depositId,
      mismatchReason: firstMismatchReason,
    };
  }

  if (options?.rejectIfNotFound) {
    await rejectDepositAtomicallyInRtdb({
      depId: depositId,
      compactRef,
      reason: NOT_FOUND_SMS_REASON,
    });
    return {
      matched: false,
      rejected: true,
      notFound: true,
      depositId,
      mismatchReason: NOT_FOUND_SMS_REASON,
    };
  }

  return { matched: false, depositId };
}

export async function reconcileDepositWithUserTokenInRtdb(params: {
  depositId: string;
  transactionCode: string;
  firebaseIdToken: string;
  extraSmsCandidates?: SmsLogRecord[];
  rejectIfNotFound?: boolean;
}): Promise<{
  matched: boolean;
  rejected?: boolean;
  duplicate?: boolean;
  notFound?: boolean;
  depositId: string;
  creditedUserId?: string;
  amountETB?: number;
  mismatchReason?: string;
  matchedSms?: SmsLogRecord;
} | null> {
  const baseUrl = getResolvedRtdbUrl();
  if (!baseUrl || !params.firebaseIdToken || !params.depositId) return null;

  const fbUser = await verifyFirebaseIdTokenWithLookup(params.firebaseIdToken);
  if (!fbUser) return null;

  const depRes = await rtdbGetWithEtag<Record<string, unknown>>(
    `deposits/${params.depositId}`,
    params.firebaseIdToken
  );
  if (!depRes.ok || !depRes.data) return null;
  const dep = depRes.data;
  if (String(dep.userId ?? '') !== fbUser.localId) return null;

  if (dep.status === 'Verified') {
    return {
      matched: true,
      depositId: params.depositId,
      creditedUserId: fbUser.localId,
      amountETB: Number(dep.requestedAmountETB ?? 0),
    };
  }
  if (dep.status === 'Rejected') {
    return {
      matched: false,
      rejected: true,
      duplicate: Boolean(dep.duplicateDetected),
      depositId: params.depositId,
      mismatchReason: typeof dep.adminNote === 'string' ? dep.adminNote : undefined,
    };
  }

  const rawTxCode = String(dep.transactionCode ?? params.transactionCode ?? '').trim();
  const normCode = rawTxCode.toUpperCase();
  const lowerCode = rawTxCode.toLowerCase();
  const compactRef = compactTransactionRef(normCode);
  if (!compactRef || compactRef.length < 4) return { matched: false, depositId: params.depositId };

  const [
    depositsByCompact,
    depositsByNorm,
    txCodeRes,
    smsLogsCompact,
    smsLogsRef,
    smsLogsRefLower,
    smsLogsRecent,
    smsWhCompact,
    smsWhRef,
    smsWhRefLower,
    smsWhRecent,
  ] = await Promise.all([
    rtdbQueryEqualTo<Record<string, Record<string, unknown>>>(
      'deposits',
      'compactCode',
      compactRef,
      params.firebaseIdToken
    ),
    normCode && normCode !== compactRef
      ? rtdbQueryEqualTo<Record<string, Record<string, unknown>>>(
          'deposits',
          'transactionCode',
          normCode,
          params.firebaseIdToken
        )
      : Promise.resolve({ ok: true, status: 200, data: null }),
    rtdbGetWithEtag<Record<string, unknown>>(`txCodes/${compactRef}`, params.firebaseIdToken),
    rtdbQueryEqualTo<Record<string, Record<string, unknown>>>(
      'smsLogs',
      'compactRef',
      compactRef,
      params.firebaseIdToken
    ),
    rtdbQueryEqualTo<Record<string, Record<string, unknown>>>(
      'smsLogs',
      'referenceId',
      normCode,
      params.firebaseIdToken
    ),
    lowerCode && lowerCode !== normCode
      ? rtdbQueryEqualTo<Record<string, Record<string, unknown>>>(
          'smsLogs',
          'referenceId',
          lowerCode,
          params.firebaseIdToken
        )
      : Promise.resolve({ ok: true, status: 200, data: null }),
    rtdbQueryLimitToLast<Record<string, Record<string, unknown>>>(
      'smsLogs',
      200,
      params.firebaseIdToken
    ),
    rtdbQueryEqualTo<Record<string, Record<string, unknown>>>(
      'sms_webhooks',
      'compactRef',
      compactRef,
      params.firebaseIdToken
    ),
    rtdbQueryEqualTo<Record<string, Record<string, unknown>>>(
      'sms_webhooks',
      'referenceId',
      normCode,
      params.firebaseIdToken
    ),
    lowerCode && lowerCode !== normCode
      ? rtdbQueryEqualTo<Record<string, Record<string, unknown>>>(
          'sms_webhooks',
          'referenceId',
          lowerCode,
          params.firebaseIdToken
        )
      : Promise.resolve({ ok: true, status: 200, data: null }),
    rtdbQueryLimitToLast<Record<string, Record<string, unknown>>>(
      'sms_webhooks',
      300,
      params.firebaseIdToken
    ),
  ]);

  const depositMap = new Map<string, Record<string, unknown>>();
  for (const res of [depositsByCompact, depositsByNorm]) {
    if (res.ok && res.data) {
      for (const [id, d] of Object.entries(res.data)) {
        depositMap.set(id, d);
      }
    }
  }
  const allDeposits = Array.from(depositMap.entries());

  const allSmsLogs = [
    ...collectNormalizedCandidates(smsLogsCompact.data, 'smsLogs'),
    ...collectNormalizedCandidates(smsLogsRef.data, 'smsLogs'),
    ...collectNormalizedCandidates(smsLogsRefLower.data, 'smsLogs'),
    ...collectNormalizedCandidates(smsLogsRecent.data, 'smsLogs'),
  ].filter((s) => doesSmsRecordMatchRef(s, normCode));

  const allSmsWebhooks = [
    ...collectNormalizedCandidates(smsWhCompact.data, 'sms_webhooks'),
    ...collectNormalizedCandidates(smsWhRef.data, 'sms_webhooks'),
    ...collectNormalizedCandidates(smsWhRefLower.data, 'sms_webhooks'),
    ...collectNormalizedCandidates(smsWhRecent.data, 'sms_webhooks'),
  ].filter((s) => doesSmsRecordMatchRef(s, normCode));

  const memoryCandidates: RtdbSmsCandidate[] = (params.extraSmsCandidates ?? [])
    .map((s) => ({
      ...extractSmsRecordFields(s.id, s as unknown as Record<string, unknown>),
      source: 'memory' as const,
    }))
    .filter((s) => doesSmsRecordMatchRef(s, normCode));

  const seenIds = new Set<string>();
  const combined: RtdbSmsCandidate[] = [];
  for (const item of [...allSmsLogs, ...allSmsWebhooks, ...memoryCandidates]) {
    if (seenIds.has(item.id)) continue;
    seenIds.add(item.id);
    combined.push(item);
  }

  const alreadyVerifiedOther = allDeposits.some(
    ([id, d]) =>
      id !== params.depositId &&
      d &&
      d.status === 'Verified' &&
      compactTransactionRef(String(d.transactionCode ?? '')) === compactRef
  );
  const alreadyMatchedSms = combined.some(
    (s) => s.matched && doesSmsRecordMatchRef(s, normCode)
  );
  const alreadyUsedTx =
    txCodeRes.ok && isTxCodeUsedByOtherOrVerified(txCodeRes.data, params.depositId, allDeposits);

  if (alreadyVerifiedOther || alreadyMatchedSms || alreadyUsedTx) {
    const dupReason = 'This CBE / Telebirr Transaction ID has already been used.';
    await rejectDepositAtomicallyInRtdb({
      depId: params.depositId,
      compactRef,
      reason: dupReason,
      duplicateDetected: true,
      authOverride: params.firebaseIdToken,
    });
    return {
      matched: false,
      rejected: true,
      duplicate: true,
      depositId: params.depositId,
      mismatchReason: dupReason,
    };
  }

  let firstMismatchReason: string | undefined;
  for (const s of combined) {
    if (s.matched) continue;
    const check = verifyDepositMatch({
      smsChannel: s.channel,
      smsRef: s.referenceId,
      smsAmount: s.amount,
      smsCandidateRefs: s.candidateCompactRefs,
      smsRawText: s.rawText,
      deposit: {
        status: String(dep.status ?? ''),
        transactionCode: normCode,
        requestedAmountETB: Number(dep.requestedAmountETB ?? 0),
        paymentMethod: String(dep.paymentMethod ?? ''),
      },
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

    const approval = await approveDepositAtomicallyInRtdb({
      depId: params.depositId,
      smsId: s.id,
      channel: s.channel,
      referenceId: s.referenceId || normCode,
      compactRef,
      allDeposits,
      allSmsLogs,
      allSmsWebhooks,
      authOverride: params.firebaseIdToken,
    });

    if (approval.approved) {
      return {
        matched: true,
        depositId: params.depositId,
        creditedUserId: approval.userId,
        amountETB: approval.amountETB,
        matchedSms: {
          id: s.id,
          channel: s.channel,
          referenceId: s.referenceId,
          amount: s.amount,
          rawText: s.rawText,
          matched: true,
          matchedDepositId: params.depositId,
          receivedAt: s.receivedAtMs,
        },
      };
    }
  }

  if (firstMismatchReason) {
    await rejectDepositAtomicallyInRtdb({
      depId: params.depositId,
      compactRef,
      reason: firstMismatchReason,
      authOverride: params.firebaseIdToken,
    });
    return {
      matched: false,
      rejected: true,
      depositId: params.depositId,
      mismatchReason: firstMismatchReason,
    };
  }

  if (params.rejectIfNotFound) {
    await rejectDepositAtomicallyInRtdb({
      depId: params.depositId,
      compactRef,
      reason: NOT_FOUND_SMS_REASON,
      authOverride: params.firebaseIdToken,
    });
    return {
      matched: false,
      rejected: true,
      notFound: true,
      depositId: params.depositId,
      mismatchReason: NOT_FOUND_SMS_REASON,
    };
  }

  return { matched: false, depositId: params.depositId };
}

export async function findAndClaimSmsInRtdbForServerDeposit(params: {
  depositId: string;
  userId: string;
  transactionCode: string;
  requestedAmountETB: number;
  paymentMethod: string;
}): Promise<{
  checked: boolean;
  matched: boolean;
  duplicate?: boolean;
  rejected?: boolean;
  mismatchReason?: string;
  matchedSms?: SmsLogRecord;
}> {
  if (!isRtdbBridgeReady()) {
    return { checked: false, matched: false };
  }
  const compactRef = compactTransactionRef(params.transactionCode);
  if (!compactRef || compactRef.length < 5) {
    return { checked: true, matched: false };
  }

  const [txCodeRes, depositsRes, smsLogsRes, smsWhRes] = await Promise.all([
    rtdbGetWithEtag<Record<string, unknown>>(`txCodes/${compactRef}`),
    rtdbGetWithEtag<Record<string, Record<string, unknown>>>('deposits'),
    rtdbGetWithEtag<Record<string, Record<string, unknown>>>('smsLogs'),
    rtdbGetWithEtag<Record<string, Record<string, unknown>>>('sms_webhooks'),
  ]);

  if (!smsLogsRes.ok && !smsWhRes.ok) {
    return { checked: false, matched: false };
  }

  const allDeposits = depositsRes.ok && depositsRes.data ? Object.entries(depositsRes.data) : [];
  const allSmsLogs = collectNormalizedCandidates(smsLogsRes.data, 'smsLogs');
  const allSmsWebhooks = collectNormalizedCandidates(smsWhRes.data, 'sms_webhooks');
  const combined = [...allSmsLogs, ...allSmsWebhooks];

  const alreadyUsedTx =
    txCodeRes.ok && isTxCodeUsedByOtherOrVerified(txCodeRes.data, params.depositId, allDeposits);
  const alreadyVerifiedDep = allDeposits.some(
    ([id, d]) =>
      id !== params.depositId &&
      d &&
      d.status === 'Verified' &&
      compactTransactionRef(String(d.transactionCode ?? '')) === compactRef
  );
  const alreadyMatchedSms = combined.some(
    (s) => s.matched && doesSmsRecordMatchRef(s, params.transactionCode)
  );

  if (alreadyUsedTx || alreadyVerifiedDep || alreadyMatchedSms) {
    return {
      checked: true,
      matched: false,
      duplicate: true,
      rejected: true,
      mismatchReason: 'This CBE / Telebirr Transaction ID has already been used.',
    };
  }

  let firstMismatchReason: string | undefined;
  for (const s of combined) {
    if (s.matched) continue;
    const check = verifyDepositMatch({
      smsChannel: s.channel,
      smsRef: s.referenceId,
      smsAmount: s.amount,
      smsCandidateRefs: s.candidateCompactRefs,
      smsRawText: s.rawText,
      deposit: {
        status: 'Pending Review',
        transactionCode: params.transactionCode,
        requestedAmountETB: params.requestedAmountETB,
        paymentMethod: params.paymentMethod,
      },
    });
    if (!check.ok) {
      if (check.reason === 'amount_mismatch' || check.reason === 'invalid_amount') {
        firstMismatchReason = check.message;
      }
      continue;
    }

    const nowMs = Date.now();
    const txPut = await rtdbPutIfMatch(
      `txCodes/${compactRef}`,
      {
        depositId: params.depositId,
        userId: params.userId,
        referenceId: compactRef,
        status: 'Verified',
        createdAt: nowMs,
        updatedAt: nowMs,
      },
      txCodeRes.etag
    );
    if (!txPut.ok) {
      return {
        checked: true,
        matched: false,
        duplicate: true,
        rejected: true,
        mismatchReason: 'This CBE / Telebirr Transaction ID has already been used.',
      };
    }

    await markSmsMatchedInRtdb({
      smsId: s.id,
      compactRef,
      depId: params.depositId,
      nowMs,
      allSmsLogs,
      allSmsWebhooks,
    });

    return {
      checked: true,
      matched: true,
      matchedSms: {
        id: s.id,
        channel: s.channel,
        referenceId: s.referenceId,
        amount: s.amount,
        rawText: s.rawText,
        matched: true,
        matchedDepositId: params.depositId,
        receivedAt: s.receivedAtMs,
      },
    };
  }

  if (firstMismatchReason) {
    return {
      checked: true,
      matched: false,
      rejected: true,
      mismatchReason: firstMismatchReason,
    };
  }

  return { checked: true, matched: false };
}

export async function checkTxRefUsedInRtdb(rawCode: string): Promise<boolean> {
  if (!isRtdbBridgeReady()) return false;
  const compact = compactTransactionRef(rawCode);
  const norm = String(rawCode ?? '').trim().toUpperCase().replace(/\s+/g, '');
  if (!compact || compact.length < 5 || compact === 'UNREADABLE') return false;

  const [txCompact, txNorm, depositsRes, smsLogsRes, smsWhRes] = await Promise.all([
    rtdbGetWithEtag<Record<string, unknown>>(`txCodes/${compact}`),
    norm && norm !== compact
      ? rtdbGetWithEtag<Record<string, unknown>>(`txCodes/${norm}`)
      : Promise.resolve(null),
    rtdbGetWithEtag<Record<string, Record<string, unknown>>>('deposits'),
    rtdbGetWithEtag<Record<string, Record<string, unknown>>>('smsLogs'),
    rtdbGetWithEtag<Record<string, Record<string, unknown>>>('sms_webhooks'),
  ]);

  const allDeposits = depositsRes.ok && depositsRes.data ? Object.entries(depositsRes.data) : [];
  if (txCompact.ok && isTxCodeUsedByOtherOrVerified(txCompact.data, null, allDeposits)) {
    return true;
  }
  if (txNorm && txNorm.ok && isTxCodeUsedByOtherOrVerified(txNorm.data, null, allDeposits)) {
    return true;
  }
  if (
    allDeposits.some(
      ([, d]) =>
        d &&
        compactTransactionRef(String(d.transactionCode ?? '')) === compact &&
        d.status !== 'Rejected'
    )
  ) {
    return true;
  }
  const allSms = [
    ...collectNormalizedCandidates(smsLogsRes.data, 'smsLogs'),
    ...collectNormalizedCandidates(smsWhRes.data, 'sms_webhooks'),
  ];
  return allSms.some((s) => s.matched && doesSmsRecordMatchRef(s, rawCode));
}

export async function fetchSystemConfigFromRtdb(): Promise<{
  stakeTiers?: number[];
  minDepositETB?: number;
  maxDepositETB?: number;
  commissionRate?: number;
  updatedAtMs?: number;
} | null> {
  const rtdbUrl = getResolvedRtdbUrl();
  if (!rtdbUrl) return null;
  try {
    const authParam = getActiveRtdbAuthParam();
    const authQuery = authParam ? `?auth=${encodeURIComponent(authParam)}` : '';
    const res = await fetch(`${rtdbUrl}/systemSettings/club.json${authQuery}`);
    if (!res.ok) return null;
    const raw = (await res.json()) as Record<string, unknown> | null;
    if (!raw || typeof raw !== 'object') return null;

    const result: {
      stakeTiers?: number[];
      minDepositETB?: number;
      maxDepositETB?: number;
      commissionRate?: number;
      updatedAtMs?: number;
    } = {};

    if (Array.isArray(raw.stakeTiers) || (raw.stakeTiers && typeof raw.stakeTiers === 'object')) {
      const tiers = Object.values(raw.stakeTiers as Record<string, unknown>)
        .map(Number)
        .filter((n) => Number.isFinite(n) && n >= 10);
      if (tiers.length > 0) {
        result.stakeTiers = Array.from(new Set(tiers)).sort((a, b) => a - b);
      }
    }
    const minDep = Number(raw.minDepositETB);
    if (Number.isFinite(minDep) && minDep >= 10) result.minDepositETB = Math.round(minDep);
    const maxDep = Number(raw.maxDepositETB);
    if (Number.isFinite(maxDep) && maxDep >= (result.minDepositETB ?? 10)) {
      result.maxDepositETB = Math.round(maxDep);
    }
    const comm = Number(raw.commissionRate);
    if (Number.isFinite(comm) && comm >= 0 && comm <= 0.3) {
      result.commissionRate = Math.round(comm * 10000) / 10000;
    }
    const updated = Number(raw.updatedAt);
    if (Number.isFinite(updated) && updated > 0) {
      result.updatedAtMs = updated;
    }
    return result;
  } catch {
    return null;
  }
}

interface FirestoreRestValue {
  integerValue?: string | number;
  doubleValue?: number;
  stringValue?: string;
  timestampValue?: string;
  arrayValue?: { values?: FirestoreRestValue[] };
}

function readFirestoreRestNumber(val?: FirestoreRestValue): number | null {
  if (!val || typeof val !== 'object') return null;
  if (typeof val.doubleValue === 'number' && Number.isFinite(val.doubleValue)) {
    return val.doubleValue;
  }
  if (val.integerValue !== undefined) {
    const n = Number(val.integerValue);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

export async function fetchSystemConfigFromFirestore(): Promise<{
  stakeTiers?: number[];
  minDepositETB?: number;
  maxDepositETB?: number;
  commissionRate?: number;
  updatedAtMs?: number;
} | null> {
  const applet = readAppletConfig();
  const envProjectId =
    cleanEnv(process.env.VITE_FIREBASE_PROJECT_ID) || cleanEnv(process.env.FIREBASE_PROJECT_ID);
  const projectId =
    cleanEnv(applet.projectId) || (envProjectId !== 'remixed-project-id' ? envProjectId : '');
  if (!projectId) return null;

  const rawDbId =
    cleanEnv(applet.firestoreDatabaseId) || cleanEnv(process.env.VITE_FIREBASE_DATABASE_ID);
  const dbId =
    rawDbId && !rawDbId.includes('://') && /^[a-z0-9-]+$/i.test(rawDbId) ? rawDbId : '(default)';

  try {
    const res = await fetch(
      `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/${encodeURIComponent(dbId)}/documents/systemSettings/club`,
      { signal: AbortSignal.timeout(4000) }
    );
    if (!res.ok) return null;
    const doc = (await res.json()) as {
      fields?: Record<string, FirestoreRestValue>;
      updateTime?: string;
    } | null;
    const fields = doc?.fields;
    if (!fields || typeof fields !== 'object') return null;

    const result: {
      stakeTiers?: number[];
      minDepositETB?: number;
      maxDepositETB?: number;
      commissionRate?: number;
      updatedAtMs?: number;
    } = {};

    const tierValues = fields.stakeTiers?.arrayValue?.values;
    if (Array.isArray(tierValues)) {
      const tiers = tierValues
        .map((v) => readFirestoreRestNumber(v))
        .filter((n): n is number => n !== null && Number.isFinite(n) && n >= 10);
      if (tiers.length > 0) {
        result.stakeTiers = Array.from(new Set(tiers)).sort((a, b) => a - b);
      }
    }

    const minDep = readFirestoreRestNumber(fields.minDepositETB);
    if (minDep !== null && minDep >= 10) result.minDepositETB = Math.round(minDep);

    const maxDep = readFirestoreRestNumber(fields.maxDepositETB);
    if (maxDep !== null && maxDep >= (result.minDepositETB ?? 10)) {
      result.maxDepositETB = Math.round(maxDep);
    }

    const comm = readFirestoreRestNumber(fields.commissionRate);
    if (comm !== null && Number.isFinite(comm) && comm >= 0 && comm <= 0.3) {
      result.commissionRate = Math.round(comm * 10000) / 10000;
    }

    const updatedRaw = fields.updatedAt?.timestampValue || doc?.updateTime;
    if (typeof updatedRaw === 'string' && updatedRaw.trim()) {
      const parsedMs = Date.parse(updatedRaw);
      if (Number.isFinite(parsedMs) && parsedMs > 0) {
        result.updatedAtMs = parsedMs;
      }
    }

    return result;
  } catch {
    return null;
  }
}

export async function fetchSystemConfigFromFirebase(): Promise<{
  stakeTiers?: number[];
  minDepositETB?: number;
  maxDepositETB?: number;
  commissionRate?: number;
  updatedAtMs?: number;
} | null> {
  if (getResolvedRtdbUrl()) {
    const rtdbCfg = await fetchSystemConfigFromRtdb();
    if (rtdbCfg) return rtdbCfg;
  }

  const applet = readAppletConfig();
  const hasProvisionedApplet = Boolean(
    applet.apiKey &&
      applet.projectId &&
      applet.appId &&
      applet.projectId !== 'remixed-project-id'
  );
  if (hasProvisionedApplet) {
    return fetchSystemConfigFromFirestore();
  }

  return fetchSystemConfigFromFirestore();
}

export async function syncSystemConfigToRtdb(config: {
  stakeTiers: number[];
  minDepositETB: number;
  maxDepositETB: number;
  commissionRate: number;
}): Promise<boolean> {
  if (!isRtdbBridgeReady()) return false;
  const rtdbUrl = getResolvedRtdbUrl();
  if (!rtdbUrl) return false;
  const authParam = getActiveRtdbAuthParam();
  const authQuery = authParam ? `?auth=${encodeURIComponent(authParam)}` : '';

  try {
    const res = await fetch(
      `${rtdbUrl}/systemSettings/club.json${authQuery}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          stakeTiers: config.stakeTiers,
          minDepositETB: config.minDepositETB,
          maxDepositETB: config.maxDepositETB,
          commissionRate: config.commissionRate,
          updatedAt: { '.sv': 'timestamp' },
        }),
      }
    );
    return res.ok;
  } catch {
    return false;
  }
}

function toSafeArrayServer<T>(val: unknown): T[] {
  if (Array.isArray(val)) {
    return val.filter((item): item is T => item !== undefined && item !== null);
  }
  if (val && typeof val === 'object') {
    const entries = Object.entries(val as Record<string, unknown>);
    entries.sort(([a], [b]) => {
      const na = Number(a);
      const nb = Number(b);
      if (Number.isFinite(na) && Number.isFinite(nb)) return na - nb;
      return a.localeCompare(b);
    });
    return entries
      .map(([, v]) => v)
      .filter((item): item is T => item !== undefined && item !== null);
  }
  return [];
}

function normalizeUserMatchRecordServer(raw: unknown, fallbackIndex = 0): UserMatchRecord | null {
  if (!raw || typeof raw !== 'object') return null;
  const d = raw as Record<string, unknown>;
  const endedAtRaw = Number(d.endedAt ?? d.endedAtMs ?? d.timestamp ?? Date.now());
  const endedAt = Number.isFinite(endedAtRaw) && endedAtRaw > 0 ? endedAtRaw : Date.now();
  const rawId =
    typeof d.id === 'string' && d.id.trim().length > 0
      ? d.id.trim()
      : typeof d.matchId === 'string' && d.matchId.trim().length > 0
        ? d.matchId.trim()
        : '';
  const id = rawId || `match_${endedAt}_${fallbackIndex}`;
  const stakeRaw = Number(d.stakeETB ?? d.stake ?? 0);
  const stakeETB = Number.isFinite(stakeRaw) ? stakeRaw : 0;
  const payoutRaw = Number(d.payoutETB ?? d.payout ?? 0);
  const payoutETB = Number.isFinite(payoutRaw) ? payoutRaw : 0;
  const feeRaw = Number(d.fee ?? d.commissionETB ?? 0);
  const fee = Number.isFinite(feeRaw) ? feeRaw : undefined;
  const opponentName =
    typeof d.opponentName === 'string' && d.opponentName.trim().length > 0
      ? d.opponentName
      : typeof d.opponent === 'string' && d.opponent.trim().length > 0
        ? d.opponent
        : 'Opponent';
  const result: 'win' | 'loss' = d.result === 'win' || d.outcome === 'win' ? 'win' : 'loss';
  const finishReason =
    d.finishReason === 'home' ||
    d.finishReason === 'forfeit' ||
    d.finishReason === 'disconnect_timeout'
      ? d.finishReason
      : undefined;
  return {
    id,
    matchId: id,
    stakeETB,
    stake: stakeETB,
    opponentName,
    opponent: opponentName,
    result,
    outcome: result,
    payoutETB,
    payout: payoutETB,
    ...(fee !== undefined ? { fee } : {}),
    endedAt,
    timestamp: endedAt,
    ...(finishReason ? { finishReason } : {}),
  };
}

function computeMatchStatsServer(totalGames: number, wins: number, losses: number) {
  const winPercentage = totalGames > 0 ? Math.round((wins / totalGames) * 1000) / 10 : 0;
  return { totalGames, wins, losses, winPercentage };
}

function mapRtdbRecordToUserProfile(uid: string, data: Record<string, unknown>): UserProfile {
  const matchHistory = mergeMatchHistories(
    toSafeArrayServer<unknown>(data.matchHistory)
      .map((item, idx) => normalizeUserMatchRecordServer(item, idx))
      .filter((item): item is UserMatchRecord => item !== null)
  );
  const historyWins = matchHistory.filter((m) => m.result === 'win').length;
  const historyLosses = matchHistory.filter((m) => m.result === 'loss').length;
  const rawWins = Math.max(0, Number(data.wins ?? 0) || 0);
  const rawLosses = Math.max(0, Number(data.losses ?? 0) || 0);
  const rawMatchesPlayed = Math.max(
    0,
    Number(data.matchesPlayed ?? rawWins + rawLosses) || rawWins + rawLosses
  );
  const wins = Math.max(rawWins, historyWins);
  const losses = Math.max(rawLosses, historyLosses);
  const matchesPlayed = Math.max(rawMatchesPlayed, wins + losses, matchHistory.length);
  const rawStats = data.matchStats as UserProfile['matchStats'] | undefined;
  const matchStats =
    rawStats &&
    typeof rawStats === 'object' &&
    Number(rawStats.totalGames ?? 0) >= matchesPlayed &&
    Number(rawStats.wins ?? 0) >= wins &&
    Number(rawStats.losses ?? 0) >= losses
      ? {
          totalGames: Number(rawStats.totalGames ?? matchesPlayed),
          wins: Number(rawStats.wins ?? wins),
          losses: Number(rawStats.losses ?? losses),
          winPercentage: Number(
            rawStats.winPercentage ??
              (matchesPlayed > 0 ? Math.round((wins / matchesPlayed) * 1000) / 10 : 0)
          ),
        }
      : computeMatchStatsServer(matchesPlayed, wins, losses);

  const revRaw = Number(data.rev ?? 0);
  const balRaw = Number(data.balanceETB ?? 0);
  const stakeRaw = Number(data.lockedStakeETB ?? 0);
  const wdRaw = Number(data.lockedWithdrawalETB ?? 0);

  return {
    id: String(data.id ?? uid),
    ...(typeof data.email === 'string' && data.email ? { email: data.email } : {}),
    authProvider:
      data.authProvider === 'google' || data.authProvider === 'telegram' || data.authProvider === 'local'
        ? data.authProvider
        : /^\d{4,20}$/.test(uid)
          ? 'telegram'
          : 'local',
    ...(typeof data.telegramId === 'string' && data.telegramId
      ? { telegramId: data.telegramId }
      : /^\d{4,20}$/.test(uid)
        ? { telegramId: uid }
        : {}),
    ...(typeof data.telegramUsername === 'string' && data.telegramUsername
      ? { telegramUsername: data.telegramUsername }
      : {}),
    displayName: String(data.displayName ?? `Player ${uid.slice(-4)}`),
    handle: String(data.handle ?? `@tg_${uid.slice(-6)}`),
    ...(typeof data.phoneNumber === 'string' && data.phoneNumber
      ? { phoneNumber: data.phoneNumber }
      : {}),
    isAdmin: Boolean(data.isAdmin),
    balanceETB: Number.isFinite(balRaw) ? Math.round(balRaw * 100) / 100 : 0,
    lockedStakeETB: Number.isFinite(stakeRaw) ? Math.round(stakeRaw * 100) / 100 : 0,
    lockedWithdrawalETB: Number.isFinite(wdRaw) ? Math.round(wdRaw * 100) / 100 : 0,
    lastDepositAt:
      typeof data.lastDepositAtMs === 'number'
        ? data.lastDepositAtMs
        : typeof data.lastDepositAt === 'number'
          ? data.lastDepositAt
          : null,
    online: data.online === true,
    currentTier: Number(data.currentTier ?? 100) || 100,
    status: data.status === 'suspended' ? 'suspended' : 'active',
    wins,
    losses,
    matchesPlayed,
    matchStats,
    matchHistory,
    favorites: normalizeFavoriteEntries(data.favorites),
    ...(data.payoutSettings && typeof data.payoutSettings === 'object'
      ? { payoutSettings: data.payoutSettings as UserProfile['payoutSettings'] }
      : {}),
    ...(Number.isFinite(revRaw) && revRaw > 0 ? { rev: revRaw } : {}),
  };
}

function mapRtdbRecordToDeposit(id: string, d: Record<string, unknown>): DepositRecord {
  const status: DepositRecord['status'] =
    d.status === 'Verified' || d.status === 'Rejected' ? d.status : 'Pending Review';
  return {
    id: String(d.id ?? id),
    userId: String(d.userId ?? ''),
    userName: String(d.userName ?? 'Player'),
    ...(typeof d.userPhone === 'string' ? { userPhone: d.userPhone } : {}),
    requestedAmountETB: Number(d.requestedAmountETB ?? 0) || 0,
    extractedAmountETB:
      typeof d.extractedAmountETB === 'number' ? d.extractedAmountETB : null,
    transactionCode: String(d.transactionCode ?? ''),
    paymentMethod: String(d.paymentMethod ?? 'Telebirr'),
    paymentDetails: String(d.paymentDetails ?? ''),
    confidence:
      d.confidence === 'High' || d.confidence === 'Low' ? d.confidence : 'Medium',
    duplicateDetected: Boolean(d.duplicateDetected),
    mismatchFlag: Boolean(d.mismatchFlag),
    screenshotDataUrl: String(d.screenshotDataUrl ?? ''),
    ...(d.screenshotProvider === 'cloudinary' || d.screenshotProvider === 'inline'
      ? { screenshotProvider: d.screenshotProvider }
      : {}),
    status,
    createdAt: Number(d.createdAtMs ?? d.createdAt ?? Date.now()) || Date.now(),
    reviewedAt:
      typeof d.reviewedAtMs === 'number'
        ? d.reviewedAtMs
        : typeof d.reviewedAt === 'number'
          ? d.reviewedAt
          : null,
    ...(typeof d.adminNote === 'string' ? { adminNote: d.adminNote } : {}),
  };
}

function mapRtdbRecordToWithdrawal(id: string, w: Record<string, unknown>): WithdrawalRequest {
  const status: WithdrawalRequest['status'] =
    w.status === 'Approved' || w.status === 'Rejected' || w.status === 'Expired / Refunded'
      ? w.status
      : 'Pending';
  const createdAt = Number(w.createdAtMs ?? w.createdAt ?? Date.now()) || Date.now();
  return {
    id: String(w.id ?? id),
    userId: String(w.userId ?? ''),
    userName: String(w.userName ?? 'Player'),
    amountETB: Number(w.amountETB ?? 0) || 0,
    payoutMethod: String(w.payoutMethod ?? 'Telebirr'),
    payoutAccount: String(w.payoutAccount ?? ''),
    accountHolder: String(w.accountHolder ?? ''),
    status,
    createdAt,
    refundDeadline: Number(w.refundDeadlineMs ?? w.refundDeadline ?? createdAt + 86_400_000),
    processedAt:
      typeof w.processedAtMs === 'number'
        ? w.processedAtMs
        : typeof w.processedAt === 'number'
          ? w.processedAt
          : null,
    ...(typeof w.adminNote === 'string' ? { adminNote: w.adminNote } : {}),
  };
}

function mapRtdbRecordToLedger(id: string, l: Record<string, unknown>): LedgerEntry {
  const type: LedgerEntry['type'] =
    l.type === 'withdrawal' ||
    l.type === 'stake_lock' ||
    l.type === 'match_win' ||
    l.type === 'refund'
      ? l.type
      : 'deposit';
  return {
    id: String(l.id ?? id),
    userId: String(l.userId ?? ''),
    type,
    amountETB: Number(l.amountETB ?? 0) || 0,
    description: String(l.description ?? ''),
    status: String(l.status ?? 'Completed'),
    createdAt: Number(l.createdAtMs ?? l.createdAt ?? Date.now()) || Date.now(),
  };
}

export type TelegramRtdbLoadResult =
  | {
      status: 'ok';
      isNewUser: boolean;
      user: UserProfile;
      deposits: DepositRecord[];
      withdrawals: WithdrawalRequest[];
      ledger: LedgerEntry[];
    }
  | {
      status: 'unavailable';
      reason: string;
    }
  | {
      status: 'error';
      reason: string;
      httpStatus?: number;
    };

export async function upsertAndLoadTelegramUserInRtdb(input: {
  telegramId: string;
  firstName: string;
  displayName: string;
  handle: string;
  username?: string;
}): Promise<TelegramRtdbLoadResult> {
  if (!isRtdbBridgeReady()) {
    return {
      status: 'unavailable',
      reason: hasRtdbUrlConfigured()
        ? 'Firebase Realtime Database credentials (FIREBASE_DATABASE_SECRET) are not configured on the server.'
        : 'Firebase Realtime Database bridge is not configured.',
    };
  }

  const uid = input.telegramId.trim();
  const nowMs = Date.now();

  const [initialUserRes, depositsRes, withdrawalsRes, ledgerRes] = await Promise.all([
    rtdbGetWithEtag<Record<string, unknown>>(`users/${uid}`),
    rtdbQueryEqualTo<Record<string, Record<string, unknown>>>('deposits', 'userId', uid),
    rtdbQueryEqualTo<Record<string, Record<string, unknown>>>('withdrawals', 'userId', uid),
    rtdbQueryEqualTo<Record<string, Record<string, unknown>>>('ledger', 'userId', uid),
  ]);

  if (!initialUserRes.ok) {
    return {
      status: 'error',
      reason: `Failed to read Telegram user profile from Firebase Realtime Database (HTTP ${initialUserRes.status}).`,
      httpStatus: initialUserRes.status,
    };
  }

  let userResData = initialUserRes.data;
  let userProfile: UserProfile | null = null;
  let createdNewUser = false;

  if (!userResData) {
    const starterPayoutSettings = {
      preferredMethod: 'Telebirr' as const,
      telebirr: {
        phoneNumber: '',
        accountHolderName: input.displayName,
      },
    };
    const isTelegramAdmin = isAdminTelegramUsernameRtdb(input.username);
    const newUserRecord: Record<string, unknown> = {
      id: uid,
      authProvider: 'telegram',
      telegramId: uid,
      ...(input.username ? { telegramUsername: input.username } : {}),
      firstName: input.firstName,
      displayName: input.displayName,
      handle: input.handle,
      isAdmin: isTelegramAdmin,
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
      matchStats: { totalGames: 0, wins: 0, losses: 0, winPercentage: 0 },
      matchHistory: [],
      rev: 1,
      payoutSettings: starterPayoutSettings,
      createdAt: nowMs,
      updatedAt: nowMs,
    };

    let etagForCreate = initialUserRes.etag ?? 'null_etag';
    for (let attempt = 0; attempt < 4; attempt++) {
      if (attempt > 0) {
        const recheck = await rtdbGetWithEtag<Record<string, unknown>>(`users/${uid}`);
        if (!recheck.ok) {
          return {
            status: 'error',
            reason: `Failed to verify Telegram profile in Firebase Realtime Database (HTTP ${recheck.status}).`,
            httpStatus: recheck.status,
          };
        }
        if (recheck.data) {
          userResData = recheck.data;
          break;
        }
        etagForCreate = recheck.etag ?? 'null_etag';
      }

      const putRes = await rtdbPutIfMatch(`users/${uid}`, newUserRecord, etagForCreate);
      if (putRes.status === 412) {
        continue;
      }
      if (!putRes.ok) {
        return {
          status: 'error',
          reason: `Failed to create Telegram profile in Firebase Realtime Database (HTTP ${putRes.status}).`,
          httpStatus: putRes.status,
        };
      }

      createdNewUser = true;
      userProfile = {
        id: uid,
        authProvider: 'telegram',
        telegramId: uid,
        ...(input.username ? { telegramUsername: input.username } : {}),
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
        matchStats: { totalGames: 0, wins: 0, losses: 0, winPercentage: 0 },
        matchHistory: [],
        rev: 1,
        payoutSettings: starterPayoutSettings,
      };

      const secondaryUpdates: Record<string, unknown> = {
        [`lobbyPresence/${uid}`]: {
          userId: uid,
          id: uid,
          authProvider: 'telegram',
          telegramId: uid,
          ...(input.username ? { telegramUsername: input.username } : {}),
          displayName: input.displayName,
          handle: input.handle,
          currentTier: 100,
          balanceETB: 0,
          wins: 0,
          isOnline: !isTelegramAdmin,
          online: !isTelegramAdmin,
          isAdmin: isTelegramAdmin,
          status: 'active',
          lastActiveAtMs: nowMs,
          updatedAt: nowMs,
        },
      };
      await rtdbPatch('', secondaryUpdates);
      break;
    }

    if (!userProfile && !userResData) {
      return {
        status: 'error',
        reason: 'Concurrent initialization conflict while loading Telegram profile from Firebase.',
      };
    }
  }

  if (userResData && !userProfile) {
    const mapped = mapRtdbRecordToUserProfile(uid, userResData);
    const effectiveTgUsername = input.username ?? mapped.telegramUsername;
    const isTelegramAdmin = isAdminTelegramUsernameRtdb(effectiveTgUsername);
    userProfile = {
      ...mapped,
      id: uid,
      authProvider: 'telegram',
      telegramId: uid,
      ...(effectiveTgUsername ? { telegramUsername: effectiveTgUsername } : {}),
      isAdmin: isTelegramAdmin,
      online: true,
    };

    const patchUpdates: Record<string, unknown> = {
      [`users/${uid}/authProvider`]: 'telegram',
      [`users/${uid}/telegramId`]: uid,
      [`users/${uid}/firstName`]: input.firstName,
      ...(input.username ? { [`users/${uid}/telegramUsername`]: input.username } : {}),
      [`users/${uid}/isAdmin`]: isTelegramAdmin,
      [`users/${uid}/online`]: true,
      [`users/${uid}/updatedAt`]: nowMs,
      [`lobbyPresence/${uid}`]: {
        userId: uid,
        id: uid,
        authProvider: 'telegram',
        telegramId: uid,
        ...(userProfile.telegramUsername ? { telegramUsername: userProfile.telegramUsername } : {}),
        displayName: userProfile.displayName,
        handle: userProfile.handle,
        currentTier: userProfile.currentTier,
        balanceETB: userProfile.balanceETB,
        wins: userProfile.wins,
        isOnline: !isTelegramAdmin,
        online: !isTelegramAdmin,
        isAdmin: isTelegramAdmin,
        status: userProfile.status,
        lastActiveAtMs: nowMs,
        updatedAt: nowMs,
      },
    };

    const patchRes = await rtdbPatch('', patchUpdates);
    if (!patchRes.ok) {
      return {
        status: 'error',
        reason: `Failed to sync Telegram presence in Firebase Realtime Database (HTTP ${patchRes.status}).`,
        httpStatus: patchRes.status,
      };
    }
  }

  const deposits =
    depositsRes.ok && depositsRes.data
      ? Object.entries(depositsRes.data).map(([id, d]) => mapRtdbRecordToDeposit(id, d))
      : [];
  const withdrawals =
    withdrawalsRes.ok && withdrawalsRes.data
      ? Object.entries(withdrawalsRes.data).map(([id, w]) => mapRtdbRecordToWithdrawal(id, w))
      : [];
  const ledger =
    ledgerRes.ok && ledgerRes.data
      ? Object.entries(ledgerRes.data).map(([id, l]) => mapRtdbRecordToLedger(id, l))
      : [];

  return {
    status: 'ok',
    isNewUser: createdNewUser,
    user: userProfile!,
    deposits: deposits.sort((a, b) => b.createdAt - a.createdAt),
    withdrawals: withdrawals.sort((a, b) => b.createdAt - a.createdAt),
    ledger: ledger.sort((a, b) => b.createdAt - a.createdAt),
  };
}

export async function syncServerUserStateToRtdb(
  user: UserProfile,
  ledgerEntry?: LedgerEntry | null
): Promise<boolean> {
  if (!isRtdbBridgeReady() || !user?.id || user.isBot) return false;
  const nowMs = Date.now();
  const updates: Record<string, unknown> = {
    ...(user.authProvider ? { [`users/${user.id}/authProvider`]: user.authProvider } : {}),
    ...(user.telegramId ? { [`users/${user.id}/telegramId`]: user.telegramId } : {}),
    ...(user.telegramUsername ? { [`users/${user.id}/telegramUsername`]: user.telegramUsername } : {}),
    ...(user.phoneNumber ? { [`users/${user.id}/phoneNumber`]: user.phoneNumber } : {}),
    [`users/${user.id}/id`]: user.id,
    [`users/${user.id}/displayName`]: user.displayName,
    [`users/${user.id}/handle`]: user.handle,
    [`users/${user.id}/balanceETB`]: user.balanceETB,
    [`users/${user.id}/lockedStakeETB`]: user.lockedStakeETB,
    [`users/${user.id}/lockedWithdrawalETB`]: user.lockedWithdrawalETB ?? 0,
    [`users/${user.id}/lastDepositAtMs`]: user.lastDepositAt,
    [`users/${user.id}/online`]: user.online,
    [`users/${user.id}/isAdmin`]: Boolean(user.isAdmin),
    [`users/${user.id}/currentTier`]: user.currentTier,
    [`users/${user.id}/status`]: user.status,
    [`users/${user.id}/wins`]: user.wins,
    [`users/${user.id}/losses`]: user.losses,
    [`users/${user.id}/matchesPlayed`]: user.matchesPlayed,
    [`users/${user.id}/matchStats`]: user.matchStats,
    [`users/${user.id}/matchHistory`]: mergeMatchHistories(user.matchHistory),
    ...(Array.isArray(user.favorites)
      ? { [`users/${user.id}/favorites`]: normalizeFavoriteEntries(user.favorites) }
      : {}),
    ...(typeof user.rev === 'number' ? { [`users/${user.id}/rev`]: user.rev } : {}),
    ...(user.payoutSettings ? { [`users/${user.id}/payoutSettings`]: user.payoutSettings } : {}),
    [`users/${user.id}/updatedAt`]: nowMs,
    [`lobbyPresence/${user.id}`]: {
      userId: user.id,
      id: user.id,
      ...(user.authProvider ? { authProvider: user.authProvider } : {}),
      ...(user.telegramId ? { telegramId: user.telegramId } : {}),
      ...(user.telegramUsername ? { telegramUsername: user.telegramUsername } : {}),
      displayName: user.displayName,
      handle: user.handle,
      currentTier: user.currentTier,
      balanceETB: user.balanceETB,
      wins: user.wins,
      isOnline: Boolean(user.online && user.status === 'active' && !user.isAdmin),
      online: Boolean(user.online && user.status === 'active' && !user.isAdmin),
      isAdmin: Boolean(user.isAdmin),
      status: user.status,
      lastActiveAtMs: nowMs,
      updatedAt: nowMs,
    },
  };

  if (ledgerEntry) {
    updates[`ledger/${ledgerEntry.id}`] = {
      id: ledgerEntry.id,
      userId: ledgerEntry.userId,
      type: ledgerEntry.type,
      amountETB: ledgerEntry.amountETB,
      description: ledgerEntry.description.slice(0, 240),
      status: ledgerEntry.status,
      createdAtMs: ledgerEntry.createdAt,
      createdAt: ledgerEntry.createdAt,
      updatedAt: nowMs,
    };
  }

  const res = await rtdbPatch('', updates);
  return res.ok;
}

export async function persistDepositAndAuditInRtdb(params: {
  deposit: DepositRecord;
  auditLog?: DepositAuditLogEntry | null;
  user?: UserProfile | null;
  ledgerEntry?: LedgerEntry | null;
}): Promise<boolean> {
  if (!isRtdbBridgeReady()) return false;
  const nowMs = Date.now();
  const compactCode = compactTransactionRef(params.deposit.transactionCode);
  const updates: Record<string, unknown> = {
    [`deposits/${params.deposit.id}`]: {
      id: params.deposit.id,
      userId: params.deposit.userId,
      userName: params.deposit.userName.slice(0, 60),
      userPhone: (params.deposit.userPhone ?? params.deposit.userName).slice(0, 40),
      ...(params.user?.telegramId ? { telegramId: params.user.telegramId } : {}),
      requestedAmountETB: params.deposit.requestedAmountETB,
      extractedAmountETB: params.deposit.extractedAmountETB,
      transactionCode: params.deposit.transactionCode,
      compactCode,
      paymentMethod: params.deposit.paymentMethod.slice(0, 40),
      paymentDetails: params.deposit.paymentDetails.slice(0, 240),
      confidence: params.deposit.confidence,
      duplicateDetected: params.deposit.duplicateDetected,
      mismatchFlag: params.deposit.mismatchFlag,
      screenshotDataUrl: params.deposit.screenshotDataUrl.slice(0, 2000),
      screenshotProvider: params.deposit.screenshotProvider ?? 'none',
      status: params.deposit.status,
      createdAtMs: params.deposit.createdAt,
      reviewedAtMs: params.deposit.reviewedAt,
      ...(params.deposit.adminNote ? { adminNote: params.deposit.adminNote.slice(0, 240) } : {}),
      createdAt: params.deposit.createdAt,
      updatedAt: nowMs,
    },
  };

  if (params.user && params.deposit.status === 'Verified') {
    updates[`users/${params.user.id}/balanceETB`] = params.user.balanceETB;
    updates[`users/${params.user.id}/lastDepositAtMs`] = params.user.lastDepositAt ?? nowMs;
    if (typeof params.user.rev === 'number') {
      updates[`users/${params.user.id}/rev`] = params.user.rev;
    }
    updates[`users/${params.user.id}/updatedAt`] = nowMs;
    updates[`lobbyPresence/${params.user.id}/balanceETB`] = params.user.balanceETB;
    updates[`lobbyPresence/${params.user.id}/updatedAt`] = nowMs;
    if (compactCode.length >= 4) {
      updates[`txCodes/${compactCode}`] = {
        depositId: params.deposit.id,
        userId: params.deposit.userId,
        referenceId: compactCode,
        status: 'Verified',
        createdAt: params.deposit.createdAt,
        updatedAt: nowMs,
      };
    }
  }

  if (params.ledgerEntry) {
    updates[`ledger/${params.ledgerEntry.id}`] = {
      id: params.ledgerEntry.id,
      userId: params.ledgerEntry.userId,
      type: params.ledgerEntry.type,
      amountETB: params.ledgerEntry.amountETB,
      description: params.ledgerEntry.description.slice(0, 240),
      status: params.ledgerEntry.status,
      createdAtMs: params.ledgerEntry.createdAt,
      createdAt: params.ledgerEntry.createdAt,
      updatedAt: nowMs,
    };
  }

  if (params.auditLog) {
    updates[`auditLogs/${params.auditLog.id}`] = {
      ...params.auditLog,
      createdAtMs: params.auditLog.createdAt,
      updatedAt: nowMs,
    };
  }

  const res = await rtdbPatch('', updates);
  return res.ok;
}

export async function persistWithdrawalAndLedgerInRtdb(params: {
  withdrawal: WithdrawalRequest;
  user?: UserProfile | null;
  ledgerEntry?: LedgerEntry | null;
}): Promise<boolean> {
  if (!isRtdbBridgeReady()) return false;
  const nowMs = Date.now();
  const updates: Record<string, unknown> = {
    [`withdrawals/${params.withdrawal.id}`]: {
      id: params.withdrawal.id,
      userId: params.withdrawal.userId,
      userName: params.withdrawal.userName.slice(0, 60),
      amountETB: params.withdrawal.amountETB,
      payoutMethod: params.withdrawal.payoutMethod.slice(0, 40),
      payoutAccount: params.withdrawal.payoutAccount.slice(0, 40),
      accountHolder: params.withdrawal.accountHolder.slice(0, 60),
      status: params.withdrawal.status,
      createdAtMs: params.withdrawal.createdAt,
      refundDeadlineMs: params.withdrawal.refundDeadline,
      processedAtMs: params.withdrawal.processedAt,
      ...(params.withdrawal.adminNote ? { adminNote: params.withdrawal.adminNote.slice(0, 240) } : {}),
      createdAt: params.withdrawal.createdAt,
      updatedAt: nowMs,
    },
  };

  if (params.user) {
    updates[`users/${params.user.id}/balanceETB`] = params.user.balanceETB;
    updates[`users/${params.user.id}/lockedWithdrawalETB`] = params.user.lockedWithdrawalETB ?? 0;
    if (typeof params.user.rev === 'number') {
      updates[`users/${params.user.id}/rev`] = params.user.rev;
    }
    updates[`users/${params.user.id}/updatedAt`] = nowMs;
    updates[`lobbyPresence/${params.user.id}/balanceETB`] = params.user.balanceETB;
    updates[`lobbyPresence/${params.user.id}/updatedAt`] = nowMs;
  }

  if (params.ledgerEntry) {
    updates[`ledger/${params.ledgerEntry.id}`] = {
      id: params.ledgerEntry.id,
      userId: params.ledgerEntry.userId,
      type: params.ledgerEntry.type,
      amountETB: params.ledgerEntry.amountETB,
      description: params.ledgerEntry.description.slice(0, 240),
      status: params.ledgerEntry.status,
      createdAtMs: params.ledgerEntry.createdAt,
      createdAt: params.ledgerEntry.createdAt,
      updatedAt: nowMs,
    };
  }

  const res = await rtdbPatch('', updates);
  return res.ok;
}

export async function patchUserFieldsInRtdb(
  uid: string,
  userFields: Record<string, unknown>,
  lobbyFields?: Record<string, unknown>
): Promise<boolean> {
  if (!isRtdbBridgeReady() || !uid) return false;
  const nowMs = Date.now();
  const updates: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(userFields)) {
    updates[`users/${uid}/${k}`] = v;
  }
  updates[`users/${uid}/updatedAt`] = nowMs;
  if (lobbyFields) {
    for (const [k, v] of Object.entries(lobbyFields)) {
      updates[`lobbyPresence/${uid}/${k}`] = v;
    }
    updates[`lobbyPresence/${uid}/lastActiveAtMs`] = nowMs;
    updates[`lobbyPresence/${uid}/updatedAt`] = nowMs;
  }
  const res = await rtdbPatch('', updates);
  return res.ok;
}

export async function fetchRtdbUserAndLedger(uid: string): Promise<{
  user: UserProfile | null;
  deposits: DepositRecord[];
  withdrawals: WithdrawalRequest[];
  ledger: LedgerEntry[];
} | null> {
  if (!isRtdbBridgeReady() || !uid) return null;
  const [userRes, depositsRes, withdrawalsRes, ledgerRes] = await Promise.all([
    rtdbGetWithEtag<Record<string, unknown>>(`users/${uid}`),
    rtdbQueryEqualTo<Record<string, Record<string, unknown>>>('deposits', 'userId', uid),
    rtdbQueryEqualTo<Record<string, Record<string, unknown>>>('withdrawals', 'userId', uid),
    rtdbQueryEqualTo<Record<string, Record<string, unknown>>>('ledger', 'userId', uid),
  ]);
  if (!userRes.ok) return null;
  const user = userRes.data ? mapRtdbRecordToUserProfile(uid, userRes.data) : null;
  const deposits =
    depositsRes.ok && depositsRes.data
      ? Object.entries(depositsRes.data).map(([id, d]) => mapRtdbRecordToDeposit(id, d))
      : [];
  const withdrawals =
    withdrawalsRes.ok && withdrawalsRes.data
      ? Object.entries(withdrawalsRes.data).map(([id, w]) => mapRtdbRecordToWithdrawal(id, w))
      : [];
  const ledger =
    ledgerRes.ok && ledgerRes.data
      ? Object.entries(ledgerRes.data).map(([id, l]) => mapRtdbRecordToLedger(id, l))
      : [];
  return {
    user,
    deposits: deposits.sort((a, b) => b.createdAt - a.createdAt),
    withdrawals: withdrawals.sort((a, b) => b.createdAt - a.createdAt),
    ledger: ledger.sort((a, b) => b.createdAt - a.createdAt),
  };
}

export async function fetchAdminCollectionsFromRtdb(): Promise<{
  users: UserProfile[];
  deposits: DepositRecord[];
  withdrawals: WithdrawalRequest[];
  smsLogs: SmsLogRecord[];
} | null> {
  if (!isRtdbBridgeReady()) return null;
  const [usersRes, depositsRes, withdrawalsRes, smsLogsRes, presenceRes] = await Promise.all([
    rtdbGetWithEtag<Record<string, Record<string, unknown>>>('users'),
    rtdbGetWithEtag<Record<string, Record<string, unknown>>>('deposits'),
    rtdbGetWithEtag<Record<string, Record<string, unknown>>>('withdrawals'),
    rtdbQueryLimitToLast<Record<string, Record<string, unknown>>>('smsLogs', 80),
    rtdbGetWithEtag<Record<string, Record<string, unknown>>>('lobbyPresence'),
  ]);
  if (!usersRes.ok && !depositsRes.ok && !withdrawalsRes.ok && !smsLogsRes.ok) {
    return null;
  }

  const nowMs = Date.now();
  const PRESENCE_TTL_MS = 90_000;
  const freshOnlineIds = new Set<string>();
  if (presenceRes.ok && presenceRes.data) {
    for (const [pKey, pVal] of Object.entries(presenceRes.data)) {
      if (!pVal || typeof pVal !== 'object') continue;
      const uid = String(pVal.userId ?? pKey);
      const isOnline = Boolean(pVal.isOnline ?? pVal.online);
      const isAdmin = Boolean(pVal.isAdmin);
      const isBot = Boolean(pVal.isBot) || uid === 'bot_club' || uid === 'addis_club_bot';
      const status = pVal.status === 'suspended' ? 'suspended' : 'active';
      const lastActiveMs = Number(pVal.lastActiveAtMs ?? pVal.updatedAt ?? 0);
      if (
        isOnline &&
        !isAdmin &&
        !isBot &&
        status === 'active' &&
        Number.isFinite(lastActiveMs) &&
        lastActiveMs > 0 &&
        nowMs - lastActiveMs <= PRESENCE_TTL_MS
      ) {
        freshOnlineIds.add(uid);
      }
    }
  }

  const users: UserProfile[] =
    usersRes.ok && usersRes.data
      ? Object.entries(usersRes.data)
          .filter(([, raw]) => raw && typeof raw === 'object')
          .map(([uid, raw]) => {
            const mapped = mapRtdbRecordToUserProfile(uid, raw);
            return {
              ...mapped,
              online: freshOnlineIds.has(uid),
            };
          })
      : [];
  const deposits: DepositRecord[] =
    depositsRes.ok && depositsRes.data
      ? Object.entries(depositsRes.data)
          .filter(([, raw]) => raw && typeof raw === 'object')
          .map(([id, raw]) => mapRtdbRecordToDeposit(id, raw))
          .sort((a, b) => b.createdAt - a.createdAt)
      : [];
  const withdrawals: WithdrawalRequest[] =
    withdrawalsRes.ok && withdrawalsRes.data
      ? Object.entries(withdrawalsRes.data)
          .filter(([, raw]) => raw && typeof raw === 'object')
          .map(([id, raw]) => mapRtdbRecordToWithdrawal(id, raw))
          .sort((a, b) => b.createdAt - a.createdAt)
      : [];
  const smsLogs: SmsLogRecord[] =
    smsLogsRes.ok && smsLogsRes.data
      ? collectNormalizedCandidates(smsLogsRes.data, 'smsLogs')
          .map((item) => ({
            id: item.id,
            channel: item.channel,
            referenceId: item.referenceId,
            amount: item.amount,
            rawText: item.rawText,
            matched: item.matched,
            matchedDepositId: item.matchedDepositId ?? null,
            receivedAt: item.receivedAtMs,
          }))
          .sort((a, b) => b.receivedAt - a.receivedAt)
      : [];

  return { users, deposits, withdrawals, smsLogs };
}

export async function fetchRtdbMatchRawServer(
  matchId: string
): Promise<Record<string, unknown> | null> {
  if (!isRtdbBridgeReady() || !matchId) return null;
  const res = await rtdbGetWithEtag<Record<string, unknown>>(`matches/${matchId}`).catch(() => null);
  return res?.ok && res.data ? res.data : null;
}

export async function lockMatchStakeAtomicallyInRtdb(input: {
  uid: string;
  matchId: string;
  stakeETB: number;
  opponentName: string;
}): Promise<{
  ok: boolean;
  locked: boolean;
  duplicate: boolean;
  errorReason?: 'not_configured' | 'not_found' | 'insufficient_balance' | 'rtdb_error' | 'conflict';
  user: UserProfile | null;
  ledgerEntry: LedgerEntry | null;
}> {
  if (!isRtdbBridgeReady() || !input.uid || !input.matchId) {
    return {
      ok: false,
      locked: false,
      duplicate: false,
      errorReason: 'not_configured',
      user: null,
      ledgerEntry: null,
    };
  }

  const nowMs = Date.now();
  const ledId = makeServerId('led');

  for (let attempt = 0; attempt < 5; attempt++) {
    const userRes = await rtdbGetWithEtag<Record<string, unknown>>(`users/${input.uid}`);
    if (!userRes.ok) {
      return {
        ok: false,
        locked: false,
        duplicate: false,
        errorReason: 'rtdb_error',
        user: null,
        ledgerEntry: null,
      };
    }
    if (!userRes.data) {
      return {
        ok: false,
        locked: false,
        duplicate: false,
        errorReason: 'not_found',
        user: null,
        ledgerEntry: null,
      };
    }

    const d = userRes.data;
    const existingHistory = toSafeArrayServer<unknown>(d.matchHistory)
      .map((item, idx) => normalizeUserMatchRecordServer(item, idx))
      .filter((item): item is UserMatchRecord => item !== null);
    const settledMap =
      d.settledMatchIds && typeof d.settledMatchIds === 'object'
        ? (d.settledMatchIds as Record<string, unknown>)
        : {};
    const lockedMap =
      d.lockedMatchIds && typeof d.lockedMatchIds === 'object'
        ? { ...(d.lockedMatchIds as Record<string, unknown>) }
        : {};

    if (
      settledMap[input.matchId] ||
      lockedMap[input.matchId] ||
      existingHistory.some((m) => m.id === input.matchId || m.matchId === input.matchId)
    ) {
      return {
        ok: true,
        locked: false,
        duplicate: true,
        user: mapRtdbRecordToUserProfile(input.uid, d),
        ledgerEntry: null,
      };
    }

    const curBal = Number(d.balanceETB ?? 0) || 0;
    const curStake = Number(d.lockedStakeETB ?? 0) || 0;
    if (curBal < input.stakeETB) {
      return {
        ok: false,
        locked: false,
        duplicate: false,
        errorReason: 'insufficient_balance',
        user: mapRtdbRecordToUserProfile(input.uid, d),
        ledgerEntry: null,
      };
    }

    const nextBal = Math.round((curBal - input.stakeETB) * 100) / 100;
    const nextStake = Math.round((curStake + input.stakeETB) * 100) / 100;
    lockedMap[input.matchId] = { stakeETB: input.stakeETB, lockedAtMs: nowMs };

    const nextUserPayload: Record<string, unknown> = {
      ...d,
      balanceETB: nextBal,
      lockedStakeETB: nextStake,
      lockedMatchIds: lockedMap,
      rev: (Number(d.rev ?? 0) || 0) + 1,
      updatedAt: nowMs,
    };

    const putRes = await rtdbPutIfMatch(`users/${input.uid}`, nextUserPayload, userRes.etag);
    if (putRes.status === 412) continue;
    if (!putRes.ok) {
      return {
        ok: false,
        locked: false,
        duplicate: false,
        errorReason: 'rtdb_error',
        user: null,
        ledgerEntry: null,
      };
    }

    const ledgerEntry: LedgerEntry = {
      id: ledId,
      userId: input.uid,
      type: 'stake_lock',
      amountETB: -input.stakeETB,
      description: `Escrowed stake for ${input.stakeETB} ETB match vs ${input.opponentName}`.slice(
        0,
        240
      ),
      status: 'Locked',
      createdAt: nowMs,
    };

    await rtdbPatch('', {
      [`ledger/${ledId}`]: {
        ...ledgerEntry,
        createdAtMs: nowMs,
        updatedAt: nowMs,
      },
      [`lobbyPresence/${input.uid}/balanceETB`]: nextBal,
      [`lobbyPresence/${input.uid}/lastActiveAtMs`]: nowMs,
      [`lobbyPresence/${input.uid}/updatedAt`]: nowMs,
    });

    return {
      ok: true,
      locked: true,
      duplicate: false,
      user: mapRtdbRecordToUserProfile(input.uid, nextUserPayload),
      ledgerEntry,
    };
  }

  return {
    ok: false,
    locked: false,
    duplicate: false,
    errorReason: 'conflict',
    user: null,
    ledgerEntry: null,
  };
}

export async function settleMatchAtomicallyInRtdb(input: {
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
}): Promise<{
  ok: boolean;
  settled: boolean;
  duplicate: boolean;
  errorReason?: 'not_configured' | 'not_found' | 'insufficient_balance' | 'rtdb_error' | 'conflict';
  user: UserProfile | null;
  ledgerEntry: LedgerEntry | null;
}> {
  if (!isRtdbBridgeReady() || !input.uid || !input.matchId) {
    return {
      ok: false,
      settled: false,
      duplicate: false,
      errorReason: 'not_configured',
      user: null,
      ledgerEntry: null,
    };
  }

  const nowMs = Date.now();
  const ledId = makeServerId('led');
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

  for (let attempt = 0; attempt < 5; attempt++) {
    const userRes = await rtdbGetWithEtag<Record<string, unknown>>(`users/${input.uid}`);
    if (!userRes.ok) {
      return {
        ok: false,
        settled: false,
        duplicate: false,
        errorReason: 'rtdb_error',
        user: null,
        ledgerEntry: null,
      };
    }
    if (!userRes.data) {
      return {
        ok: false,
        settled: false,
        duplicate: false,
        errorReason: 'not_found',
        user: null,
        ledgerEntry: null,
      };
    }

    const d = userRes.data;
    const existingHistory = toSafeArrayServer<unknown>(d.matchHistory)
      .map((item, idx) => normalizeUserMatchRecordServer(item, idx))
      .filter((item): item is UserMatchRecord => item !== null);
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
      return {
        ok: true,
        settled: false,
        duplicate: true,
        user: mapRtdbRecordToUserProfile(input.uid, d),
        ledgerEntry: null,
      };
    }

    const curBal = Number(d.balanceETB ?? 0) || 0;
    const curStake = Number(d.lockedStakeETB ?? 0) || 0;
    const wasMatchLocked = curStake >= input.stakeETB;

    if (!wasMatchLocked && curBal < input.stakeETB && input.won) {
      return {
        ok: false,
        settled: false,
        duplicate: false,
        errorReason: 'insufficient_balance',
        user: mapRtdbRecordToUserProfile(input.uid, d),
        ledgerEntry: null,
      };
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
    const nextBal = input.won ? Math.round((baseBal + payoutAmount) * 100) / 100 : baseBal;
    const nextWins = (Number(d.wins ?? 0) || 0) + (input.won ? 1 : 0);
    const nextLosses = (Number(d.losses ?? 0) || 0) + (input.won ? 0 : 1);
    const nextPlayed = Math.max(
      (Number(d.matchesPlayed ?? 0) || 0) + 1,
      nextWins + nextLosses
    );
    const result: 'win' | 'loss' = input.won ? 'win' : 'loss';
    const nextHistory = mergeMatchHistories(
      [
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
      ],
      existingHistory
    );

    delete lockedMap[input.matchId];
    settledMap[input.matchId] = nowMs;
    const prunedSettledMap = Object.fromEntries(Object.entries(settledMap).slice(-60));

    const nextUserPayload: Record<string, unknown> = {
      ...d,
      balanceETB: nextBal,
      lockedStakeETB: nextStake,
      lockedMatchIds: lockedMap,
      settledMatchIds: prunedSettledMap,
      wins: nextWins,
      losses: nextLosses,
      matchesPlayed: nextPlayed,
      matchStats: computeMatchStatsShared(nextPlayed, nextWins, nextLosses),
      matchHistory: nextHistory,
      rev: (Number(d.rev ?? 0) || 0) + 1,
      updatedAt: nowMs,
    };

    const putRes = await rtdbPutIfMatch(`users/${input.uid}`, nextUserPayload, userRes.etag);
    if (putRes.status === 412) continue;
    if (!putRes.ok) {
      return {
        ok: false,
        settled: false,
        duplicate: false,
        errorReason: 'rtdb_error',
        user: null,
        ledgerEntry: null,
      };
    }

    let ledgerEntry: LedgerEntry | null = null;
    const updates: Record<string, unknown> = {
      [`lobbyPresence/${input.uid}/balanceETB`]: nextBal,
      [`lobbyPresence/${input.uid}/wins`]: nextWins,
      [`lobbyPresence/${input.uid}/lastActiveAtMs`]: nowMs,
      [`lobbyPresence/${input.uid}/updatedAt`]: nowMs,
    };

    if (input.won) {
      ledgerEntry = {
        id: ledId,
        userId: input.uid,
        type: 'match_win',
        amountETB: payoutAmount,
        description: `Won ${input.stakeETB} ETB match vs ${input.opponentName} (${feePct}% fee: ${input.commissionETB} ETB)`.slice(
          0,
          240
        ),
        status: 'Credited',
        createdAt: nowMs,
      };
      updates[`ledger/${ledId}`] = {
        ...ledgerEntry,
        createdAtMs: nowMs,
        updatedAt: nowMs,
      };
    }

    const recentMatchRes = await rtdbGetWithEtag<Record<string, unknown>>(
      `recentMatches/${rmId}`
    ).catch(() => null);
    if (!recentMatchRes || !recentMatchRes.data) {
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
        createdAt: nowMs,
        updatedAt: nowMs,
      };
    }

    await rtdbPatch('', updates);

    if (input.won) {
      for (let sAttempt = 0; sAttempt < 4; sAttempt++) {
        const clubRes = await rtdbGetWithEtag<Record<string, unknown>>('systemSettings/club');
        if (!clubRes.ok || !clubRes.data) break;
        const nextClub = {
          ...clubRes.data,
          totalCommissionEarnedETB:
            Math.round(
              ((Number(clubRes.data.totalCommissionEarnedETB ?? 0) || 0) + input.commissionETB) *
                100
            ) / 100,
          completedMatchesCount: (Number(clubRes.data.completedMatchesCount ?? 0) || 0) + 1,
          updatedAt: nowMs,
        };
        const clubPut = await rtdbPutIfMatch('systemSettings/club', nextClub, clubRes.etag);
        if (clubPut.status !== 412) break;
      }
    }

    return {
      ok: true,
      settled: true,
      duplicate: false,
      user: mapRtdbRecordToUserProfile(input.uid, nextUserPayload),
      ledgerEntry,
    };
  }

  return {
    ok: false,
    settled: false,
    duplicate: false,
    errorReason: 'conflict',
    user: null,
    ledgerEntry: null,
  };
}

export async function toggleFavoritePlayerInRtdbServer(
  uid: string,
  target: FavoritePlayerEntry
): Promise<FavoritePlayerEntry[] | null> {
  if (!isRtdbBridgeReady() || !uid || !target.userId || uid === target.userId) return null;
  for (let attempt = 0; attempt < 4; attempt++) {
    const userRes = await rtdbGetWithEtag<Record<string, unknown>>(`users/${uid}`);
    if (!userRes.ok || !userRes.data) return null;
    const current = normalizeFavoriteEntries(userRes.data.favorites);
    const exists = current.some((f) => f.userId === target.userId);
    const nextFavorites = exists
      ? current.filter((f) => f.userId !== target.userId)
      : normalizeFavoriteEntries([{ ...target, addedAt: Date.now() }, ...current]);
    const nextRev = (Number(userRes.data.rev ?? 0) || 0) + 1;
    const putRes = await rtdbPutIfMatch(
      `users/${uid}`,
      {
        ...userRes.data,
        favorites: nextFavorites,
        rev: nextRev,
        updatedAt: Date.now(),
      },
      userRes.etag
    );
    if (putRes.status === 412) continue;
    if (!putRes.ok) return null;
    return nextFavorites;
  }
  return null;
}

export async function searchPlayersInRtdbServer(
  queryText: string,
  excludeUserId?: string
): Promise<Array<Pick<UserProfile, 'id' | 'displayName' | 'handle' | 'telegramUsername' | 'currentTier' | 'balanceETB' | 'online' | 'status'>>> {
  if (!isRtdbBridgeReady()) return [];
  const normalized = queryText.trim().replace(/^@+/, '').toLowerCase();
  if (!normalized) return [];

  const [usersRes, presenceRes] = await Promise.all([
    rtdbGetWithEtag<Record<string, Record<string, unknown>>>('users'),
    rtdbGetWithEtag<Record<string, Record<string, unknown>>>('lobbyPresence'),
  ]);
  if (!usersRes.ok || !usersRes.data) return [];

  const nowMs = Date.now();
  const PRESENCE_TTL_MS = 90_000;
  const freshOnlineIds = new Set<string>();
  if (presenceRes.ok && presenceRes.data) {
    for (const [pKey, pVal] of Object.entries(presenceRes.data)) {
      if (!pVal || typeof pVal !== 'object') continue;
      const uid = String(pVal.userId ?? pKey);
      const isOnline = Boolean(pVal.isOnline ?? pVal.online);
      const isAdmin = Boolean(pVal.isAdmin);
      const isBot = Boolean(pVal.isBot) || uid === 'bot_club' || uid === 'addis_club_bot';
      const status = pVal.status === 'suspended' ? 'suspended' : 'active';
      const lastActiveMs = Number(pVal.lastActiveAtMs ?? pVal.updatedAt ?? 0);
      if (
        isOnline &&
        !isAdmin &&
        !isBot &&
        status === 'active' &&
        Number.isFinite(lastActiveMs) &&
        lastActiveMs > 0 &&
        nowMs - lastActiveMs <= PRESENCE_TTL_MS
      ) {
        freshOnlineIds.add(uid);
      }
    }
  }

  const results: Array<
    Pick<
      UserProfile,
      'id' | 'displayName' | 'handle' | 'telegramUsername' | 'currentTier' | 'balanceETB' | 'online' | 'status'
    >
  > = [];

  for (const [uid, raw] of Object.entries(usersRes.data)) {
    if (!raw || typeof raw !== 'object') continue;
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
      displayName,
      handle,
      ...(telegramUsername ? { telegramUsername } : {}),
      currentTier: Number(raw.currentTier ?? 100) || 100,
      balanceETB: Number(raw.balanceETB ?? 0) || 0,
      online: freshOnlineIds.has(uid),
      status,
    });
  }

  results.sort((a, b) => {
    if (a.online !== b.online) return a.online ? -1 : 1;
    return a.displayName.localeCompare(b.displayName);
  });

  return results.slice(0, 25);
}

