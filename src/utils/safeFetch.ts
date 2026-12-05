// Held in React/JS memory and optionally mirrored (HMAC-signed token only) in browser storage
// with try/catch so restricted WebViews never throw SecurityError.
let memoryClubCheckpoint: string | null = null;
let memoryClubCheckpointUid: string | null = null;

const CP_KEY_PREFIX = 'addis_ludo_cp_v1_';
const CP_LAST_UID_KEY = 'addis_ludo_cp_last_uid';

function safeStorageGet(key: string): string | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function safeStorageSet(key: string, value: string): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    window.localStorage.setItem(key, value);
  } catch {
    // Ignore storage quota or restricted iframe errors
  }
}

function safeStorageRemove(key: string): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    window.localStorage.removeItem(key);
  } catch {
    // Ignore restricted iframe errors
  }
}

export function setClubWalletCheckpoint(
  token: string | null | undefined,
  uid?: string | null
): void {
  if (!token) {
    const prevUid = memoryClubCheckpointUid || safeStorageGet(CP_LAST_UID_KEY);
    memoryClubCheckpoint = null;
    memoryClubCheckpointUid = null;
    if (prevUid) {
      safeStorageRemove(`${CP_KEY_PREFIX}${prevUid}`);
    }
    safeStorageRemove(CP_LAST_UID_KEY);
    return;
  }
  const trimmed = token.trim();
  if (!trimmed) return;
  memoryClubCheckpoint = trimmed;
  if (uid !== undefined) {
    memoryClubCheckpointUid = uid ?? null;
  }
  const effectiveUid = uid ?? memoryClubCheckpointUid;
  if (effectiveUid) {
    safeStorageSet(`${CP_KEY_PREFIX}${effectiveUid}`, trimmed);
    safeStorageSet(CP_LAST_UID_KEY, effectiveUid);
  }
}

export function getClubWalletCheckpoint(expectedUid?: string | null): string | null {
  if (expectedUid) {
    if (memoryClubCheckpoint && memoryClubCheckpointUid === expectedUid) {
      return memoryClubCheckpoint;
    }
    const storedForUid = safeStorageGet(`${CP_KEY_PREFIX}${expectedUid}`);
    if (storedForUid) {
      memoryClubCheckpoint = storedForUid;
      memoryClubCheckpointUid = expectedUid;
      return storedForUid;
    }
    return null;
  }

  if (memoryClubCheckpoint) return memoryClubCheckpoint;
  const lastUid = safeStorageGet(CP_LAST_UID_KEY);
  if (lastUid) {
    const stored = safeStorageGet(`${CP_KEY_PREFIX}${lastUid}`);
    if (stored) {
      memoryClubCheckpoint = stored;
      memoryClubCheckpointUid = lastUid;
      return stored;
    }
  }
  return null;
}

export function getClubAuthHeaders(
  authToken?: string | null,
  extraHeaders?: Record<string, string>,
  expectedUid?: string | null
): Record<string, string> {
  const headers: Record<string, string> = { ...(extraHeaders ?? {}) };
  if (authToken) {
    headers.Authorization = `Bearer ${authToken}`;
  }
  const cp = getClubWalletCheckpoint(expectedUid);
  if (cp) {
    headers['X-Club-Checkpoint'] = cp;
  }
  return headers;
}

export async function safeJson<T>(res: Response): Promise<T | null> {
  try {
    const headerCp = res.headers.get('x-club-checkpoint');
    if (headerCp && headerCp.trim()) {
      memoryClubCheckpoint = headerCp.trim();
    }
    const text = await res.text();
    if (!text) return null;
    const parsed = JSON.parse(text) as T;
    if (parsed && typeof parsed === 'object') {
      const rec = parsed as Record<string, unknown>;
      const cp = typeof rec.walletCheckpoint === 'string' ? rec.walletCheckpoint.trim() : '';
      const uObj = rec.user && typeof rec.user === 'object' ? (rec.user as Record<string, unknown>) : null;
      const uid = uObj && typeof uObj.id === 'string' ? uObj.id : undefined;
      if (cp) {
        setClubWalletCheckpoint(cp, uid);
      } else if (headerCp && headerCp.trim() && uid) {
        setClubWalletCheckpoint(headerCp.trim(), uid);
      }
    }
    return parsed;
  } catch {
    return null;
  }
}
