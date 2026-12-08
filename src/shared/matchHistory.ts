import type { FavoritePlayerEntry, UserMatchRecord, UserMatchStats, UserProfile } from './types';

export function normalizeFavoriteEntries(raw: unknown): FavoritePlayerEntry[] {
  const entries = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object'
      ? Object.values(raw as Record<string, unknown>)
      : [];
  const byId = new Map<string, FavoritePlayerEntry>();
  for (const item of entries) {
    if (!item || typeof item !== 'object') continue;
    const d = item as Record<string, unknown>;
    const userId = typeof d.userId === 'string' ? d.userId.trim() : '';
    if (!userId || userId === 'bot_club' || userId === 'addis_club_bot' || userId === 'usr_admin') {
      continue;
    }
    const displayName =
      typeof d.displayName === 'string' && d.displayName.trim().length > 0
        ? d.displayName.trim().slice(0, 60)
        : 'Player';
    const handle =
      typeof d.handle === 'string' && d.handle.trim().length > 0
        ? d.handle.trim()
        : `@${userId.slice(-6)}`;
    const telegramUsername =
      typeof d.telegramUsername === 'string' && d.telegramUsername.trim().length > 0
        ? d.telegramUsername.trim().replace(/^@+/, '')
        : undefined;
    const addedAtRaw = Number(d.addedAt ?? 0);
    const addedAt = Number.isFinite(addedAtRaw) && addedAtRaw > 0 ? addedAtRaw : Date.now();
    byId.set(userId, {
      userId,
      displayName,
      handle,
      ...(telegramUsername ? { telegramUsername } : {}),
      addedAt,
    });
  }
  return Array.from(byId.values())
    .sort((a, b) => b.addedAt - a.addedAt)
    .slice(0, 100);
}

export function toSafeRecordArray<T>(val: unknown): T[] {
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

export function normalizeUserMatchRecordShared(
  raw: unknown,
  fallbackIndex = 0
): UserMatchRecord | null {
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

  const opponentUserId =
    typeof d.opponentUserId === 'string' && d.opponentUserId.trim().length > 0
      ? d.opponentUserId.trim()
      : undefined;

  return {
    id,
    matchId: id,
    stakeETB,
    stake: stakeETB,
    ...(opponentUserId ? { opponentUserId } : {}),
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

export function computeMatchStatsShared(
  totalGames: number,
  wins: number,
  losses: number
): UserMatchStats {
  const safeTotal = Math.max(0, totalGames);
  const safeWins = Math.max(0, wins);
  const safeLosses = Math.max(0, losses);
  const winPercentage =
    safeTotal > 0 ? Math.round((safeWins / safeTotal) * 1000) / 10 : 0;
  return {
    totalGames: safeTotal,
    wins: safeWins,
    losses: safeLosses,
    winPercentage,
  };
}

export function mergeMatchHistories(
  ...lists: Array<unknown>
): UserMatchRecord[] {
  const byKey = new Map<string, UserMatchRecord>();

  for (const list of lists) {
    const items = toSafeRecordArray<unknown>(list);
    for (let i = 0; i < items.length; i += 1) {
      const rec = normalizeUserMatchRecordShared(items[i], i);
      if (!rec) continue;
      const key = (rec.matchId || rec.id).trim();
      if (!key) continue;
      const existing = byKey.get(key);
      if (!existing) {
        byKey.set(key, rec);
        continue;
      }
      // Prefer whichever copy has richer / newer fields
      const pick =
        rec.endedAt > existing.endedAt ||
        (!existing.finishReason && rec.finishReason) ||
        (existing.fee === undefined && rec.fee !== undefined)
          ? {
              ...existing,
              ...rec,
              finishReason: rec.finishReason ?? existing.finishReason,
              fee: rec.fee ?? existing.fee,
            }
          : {
              ...rec,
              ...existing,
              finishReason: existing.finishReason ?? rec.finishReason,
              fee: existing.fee ?? rec.fee,
            };
      byKey.set(key, pick);
    }
  }

  return Array.from(byKey.values())
    .sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0))
    .slice(0, 100);
}

export function reconcileUserProfileProgress(
  current: UserProfile | null | undefined,
  incoming: UserProfile
): UserProfile {
  const incomingHistory = mergeMatchHistories(incoming.matchHistory);
  if (!current || current.id !== incoming.id) {
    const historyWins = incomingHistory.filter((m) => m.result === 'win').length;
    const historyLosses = incomingHistory.filter((m) => m.result === 'loss').length;
    const wins = Math.max(incoming.wins ?? 0, historyWins);
    const losses = Math.max(incoming.losses ?? 0, historyLosses);
    const matchesPlayed = Math.max(incoming.matchesPlayed ?? 0, wins + losses, incomingHistory.length);
    return {
      ...incoming,
      wins,
      losses,
      matchesPlayed,
      matchStats: computeMatchStatsShared(matchesPlayed, wins, losses),
      matchHistory: incomingHistory,
    };
  }

  const mergedHistory = mergeMatchHistories(incomingHistory, current.matchHistory);
  const currentRev = typeof current.rev === 'number' ? current.rev : 0;
  const incomingRev = typeof incoming.rev === 'number' ? incoming.rev : 0;
  const currentMatches = Math.max(current.matchesPlayed ?? 0, (current.matchHistory ?? []).length);
  const incomingMatches = Math.max(incoming.matchesPlayed ?? 0, incomingHistory.length);

  // If the incoming snapshot has strictly fewer matches or lower server revision than
  // our current in-memory state for the same user, keep the newer wallet/match state
  // while merging metadata and any unioned match history records.
  const incomingIsStale =
    incomingMatches < currentMatches ||
    (currentRev > 0 && incomingRev > 0 && incomingRev < currentRev) ||
    (currentRev > 0 && incomingRev === 0 && incomingMatches === 0 && currentMatches > 0);

  const historyWins = mergedHistory.filter((m) => m.result === 'win').length;
  const historyLosses = mergedHistory.filter((m) => m.result === 'loss').length;
  const wins = Math.max(current.wins ?? 0, incoming.wins ?? 0, historyWins);
  const losses = Math.max(current.losses ?? 0, incoming.losses ?? 0, historyLosses);
  const matchesPlayed = Math.max(currentMatches, incomingMatches, wins + losses, mergedHistory.length);
  const nextRev = Math.max(currentRev, incomingRev);

  const preservedProvider = incoming.authProvider ?? current.authProvider;
  const preservedTelegramId = incoming.telegramId ?? current.telegramId;
  const preservedTelegramUsername = incoming.telegramUsername ?? current.telegramUsername;
  const resolvedFavorites = Array.isArray(incoming.favorites)
    ? normalizeFavoriteEntries(incoming.favorites)
    : Array.isArray(current.favorites)
      ? normalizeFavoriteEntries(current.favorites)
      : undefined;

  if (incomingIsStale) {
    return {
      ...current,
      ...(preservedProvider ? { authProvider: preservedProvider } : {}),
      ...(preservedTelegramId ? { telegramId: preservedTelegramId } : {}),
      ...(preservedTelegramUsername ? { telegramUsername: preservedTelegramUsername } : {}),
      displayName: incoming.displayName || current.displayName,
      handle: incoming.handle || current.handle,
      online: incoming.online,
      currentTier: incoming.currentTier ?? current.currentTier,
      payoutSettings: incoming.payoutSettings ?? current.payoutSettings,
      ...(Array.isArray(current.favorites)
        ? { favorites: normalizeFavoriteEntries(current.favorites) }
        : resolvedFavorites
          ? { favorites: resolvedFavorites }
          : {}),
      ...(nextRev > 0 ? { rev: nextRev } : {}),
      wins,
      losses,
      matchesPlayed,
      matchStats: computeMatchStatsShared(matchesPlayed, wins, losses),
      matchHistory: mergedHistory,
    };
  }

  return {
    ...current,
    ...incoming,
    ...(preservedProvider ? { authProvider: preservedProvider } : {}),
    ...(preservedTelegramId ? { telegramId: preservedTelegramId } : {}),
    ...(preservedTelegramUsername ? { telegramUsername: preservedTelegramUsername } : {}),
    ...(resolvedFavorites ? { favorites: resolvedFavorites } : {}),
    ...(nextRev > 0 ? { rev: nextRev } : {}),
    wins,
    losses,
    matchesPlayed,
    matchStats: computeMatchStatsShared(matchesPlayed, wins, losses),
    matchHistory: mergedHistory,
  };
}
