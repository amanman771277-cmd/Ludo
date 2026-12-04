// Held strictly in React/JS memory (never persisted to localStorage or sessionStorage)
let memoryClubCheckpoint: string | null = null;
let memoryClubCheckpointUid: string | null = null;

export function setClubWalletCheckpoint(
  token: string | null | undefined,
  uid?: string | null
): void {
  if (!token) {
    memoryClubCheckpoint = null;
    memoryClubCheckpointUid = null;
    return;
  }
  const trimmed = token.trim();
  if (!trimmed) return;
  memoryClubCheckpoint = trimmed;
  if (uid !== undefined) {
    memoryClubCheckpointUid = uid ?? null;
  }
}

export function getClubWalletCheckpoint(expectedUid?: string | null): string | null {
  if (!memoryClubCheckpoint) return null;
  if (expectedUid && memoryClubCheckpointUid && memoryClubCheckpointUid !== expectedUid) {
    return null;
  }
  return memoryClubCheckpoint;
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
        memoryClubCheckpoint = cp;
        if (uid) memoryClubCheckpointUid = uid;
      } else if (headerCp && uid) {
        memoryClubCheckpointUid = uid;
      }
    }
    return parsed;
  } catch {
    return null;
  }
}
