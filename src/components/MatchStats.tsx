import { useEffect, useMemo, useState } from 'react';
import { Star } from 'lucide-react';
import { useI18n } from '../i18n/LanguageContext';
import type { UserMatchRecord, UserMatchStats, UserProfile } from '../shared/types';
import { mergeMatchHistories } from '../shared/matchHistory';
import { normalizeUserMatchRecord, toSafeArray } from '../services/dbMappers';
import { getClubAuthHeaders, safeJson } from '../utils/safeFetch';

interface MatchStatsProps {
  user: UserProfile;
  authToken?: string | null;
  variant?: 'compact' | 'full';
  favoriteIds?: Set<string>;
  onToggleFavorite?: (target: {
    userId: string;
    displayName: string;
    handle: string;
    telegramUsername?: string;
  }) => void;
}

interface MatchStatsApiPayload {
  userId?: string;
  matchStats?: UserMatchStats;
  matchHistory?: UserMatchRecord[];
}

export function MatchStats({
  user,
  authToken,
  variant = 'compact',
  favoriteIds,
  onToggleFavorite,
}: MatchStatsProps) {
  const { copy } = useI18n();
  const [fetchedStats, setFetchedStats] = useState<UserMatchStats | null>(null);
  const [fetchedHistory, setFetchedHistory] = useState<UserMatchRecord[] | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    setFetchedStats(null);
    setFetchedHistory(null);

    if (!authToken || user.authProvider === 'google') return;
    let cancelled = false;
    setLoading(true);

    fetch('/api/users/me/match-stats', {
      headers: getClubAuthHeaders(authToken, undefined, user.id),
    })
      .then((res) => (res.ok ? safeJson<MatchStatsApiPayload>(res) : null))
      .then((data) => {
        if (cancelled || !data) return;
        if (data.matchStats) setFetchedStats(data.matchStats);
        if (Array.isArray(data.matchHistory)) setFetchedHistory(data.matchHistory);
      })
      .catch(() => {
        // Fallback smoothly to in-memory UserProfile stats
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [authToken, user.id, user.matchesPlayed, user.wins, user.losses, user.matchHistory?.length, user.authProvider]);

  const metrics = useMemo(() => {
    const userHistory = toSafeArray<unknown>(user.matchHistory)
      .map((item, idx) => normalizeUserMatchRecord(item, idx))
      .filter((item): item is UserMatchRecord => item !== null);
    const apiHistory = toSafeArray<unknown>(fetchedHistory)
      .map((item, idx) => normalizeUserMatchRecord(item, idx))
      .filter((item): item is UserMatchRecord => item !== null);
    const history = mergeMatchHistories(apiHistory, userHistory);
    const baseStats =
      fetchedStats && (fetchedStats.totalGames ?? 0) >= (user.matchStats?.totalGames ?? 0)
        ? fetchedStats
        : user.matchStats;

    const historyWins = history.filter((m) => m?.result === 'win').length;
    const historyLosses = history.filter((m) => m?.result === 'loss').length;

    const totalGames = Math.max(
      history.length,
      baseStats?.totalGames ?? 0,
      user.matchesPlayed ?? 0
    );

    const wins =
      history.length >= totalGames && history.length > 0
        ? historyWins
        : Math.max(historyWins, baseStats?.wins ?? 0, user.wins ?? 0);

    const losses =
      history.length >= totalGames && history.length > 0
        ? historyLosses
        : Math.max(historyLosses, baseStats?.losses ?? 0, user.losses ?? 0, Math.max(0, totalGames - wins));

    const rawWinRate =
      totalGames > 0
        ? Math.round((wins / totalGames) * 1000) / 10
        : typeof baseStats?.winPercentage === 'number'
          ? baseStats.winPercentage
          : 0;

    const formattedWinRate =
      rawWinRate === 0 ? '0%' : `${rawWinRate.toFixed(1).replace(/\.0$/, '')}%`;

    return {
      totalGames,
      wins,
      losses,
      winPercentage: rawWinRate,
      formattedWinRate,
      history,
      latestMatch: history[0] ?? null,
    };
  }, [fetchedHistory, fetchedStats, user]);

  if (variant === 'compact') {
    return (
      <div
        data-testid="match-statistics"
        className="mt-3.5 border-t border-white/10 pt-3.5"
      >
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-xs font-semibold text-[#E5ECE8]">{copy.stats.title}</h3>
          <span className="font-mono text-[11px] text-[#8E9F96] tabular-nums">
            {loading
              ? copy.stats.updating
              : `${metrics.wins}${copy.stats.winShort} · ${metrics.losses}${copy.stats.lossShort}`}
          </span>
        </div>

        <dl className="mt-2.5 grid grid-cols-4 gap-2">
          <div>
            <dt className="text-[11px] text-[#8E9F96]">{copy.stats.games}</dt>
            <dd
              data-testid="match-stats-total"
              className="mt-0.5 font-mono text-sm font-bold text-[#F3F6F4] tabular-nums"
            >
              {metrics.totalGames}
            </dd>
          </div>

          <div>
            <dt className="text-[11px] text-[#8E9F96]">{copy.stats.wins}</dt>
            <dd
              data-testid="match-stats-wins"
              className="mt-0.5 font-mono text-sm font-bold text-[#4ADE80] tabular-nums"
            >
              {metrics.wins}
            </dd>
          </div>

          <div>
            <dt className="text-[11px] text-[#8E9F96]">{copy.stats.losses}</dt>
            <dd
              data-testid="match-stats-losses"
              className="mt-0.5 font-mono text-sm font-bold text-[#FCA5A5] tabular-nums"
            >
              {metrics.losses}
            </dd>
          </div>

          <div>
            <dt className="text-[11px] text-[#8E9F96]">{copy.stats.winRate}</dt>
            <dd
              data-testid="match-stats-winrate"
              className="mt-0.5 font-mono text-sm font-bold text-[#D4AF37] tabular-nums"
            >
              {metrics.formattedWinRate}
            </dd>
          </div>
        </dl>

        {metrics.latestMatch ? (
          <p className="mt-2.5 truncate text-[11px] text-[#8E9F96] tabular-nums">
            {copy.stats.lastMatch}{' '}
            {metrics.latestMatch.result === 'win' ? copy.stats.wonWord : copy.stats.lostWord}{' '}
            {copy.stats.vsWord} {metrics.latestMatch.opponentName || copy.arena.opponentFallback} ·{' '}
            {(metrics.latestMatch.stakeETB ?? 0).toLocaleString()} {copy.stats.stakeSuffix}
          </p>
        ) : (
          <p className="mt-2.5 text-[11px] text-[#8E9F96]">{copy.stats.emptyCompactHint}</p>
        )}
      </div>
    );
  }

  return (
    <div data-testid="match-statistics" className="space-y-6">
      <div className="animate-stat-enter rounded-2xl border border-white/10 bg-[#13201A] p-5 sm:p-6">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/10 pb-4">
          <div>
            <h2 className="font-display text-lg font-semibold text-[#F3F6F4]">
              {copy.stats.title}
            </h2>
            <p className="mt-0.5 text-xs text-[#8E9F96]">{copy.stats.subtitle}</p>
          </div>
          <span className="font-mono text-xs text-[#A3B3AA] tabular-nums">
            {loading
              ? copy.stats.refreshingStats
              : `${metrics.wins}${copy.stats.winShort} · ${metrics.losses}${copy.stats.lossShort}`}
          </span>
        </div>

        <dl className="mt-5 grid grid-cols-2 gap-4 sm:grid-cols-4">
          <div className="animate-stat-enter rounded-xl border border-white/10 bg-[#0E1814]/85 p-4 transition-all duration-150 ease-out hover:-translate-y-0.5 hover:border-[#D4AF37]/40 hover:bg-[#0E1814]">
            <dt className="text-xs text-[#8E9F96]">{copy.stats.totalGames}</dt>
            <dd
              data-testid="match-stats-total"
              className="mt-1 font-mono text-2xl font-bold text-[#F3F6F4] tabular-nums"
            >
              {metrics.totalGames}
            </dd>
          </div>

          <div className="animate-stat-enter [animation-delay:45ms] rounded-xl border border-white/10 bg-[#0E1814]/85 p-4 transition-all duration-150 ease-out hover:-translate-y-0.5 hover:border-[#4ADE80]/40 hover:bg-[#0E1814]">
            <dt className="text-xs text-[#8E9F96]">{copy.stats.wins}</dt>
            <dd
              data-testid="match-stats-wins"
              className="mt-1 font-mono text-2xl font-bold text-[#4ADE80] tabular-nums"
            >
              {metrics.wins}
            </dd>
          </div>

          <div className="animate-stat-enter [animation-delay:90ms] rounded-xl border border-white/10 bg-[#0E1814]/85 p-4 transition-all duration-150 ease-out hover:-translate-y-0.5 hover:border-[#FCA5A5]/40 hover:bg-[#0E1814]">
            <dt className="text-xs text-[#8E9F96]">{copy.stats.losses}</dt>
            <dd
              data-testid="match-stats-losses"
              className="mt-1 font-mono text-2xl font-bold text-[#FCA5A5] tabular-nums"
            >
              {metrics.losses}
            </dd>
          </div>

          <div className="animate-stat-enter [animation-delay:135ms] rounded-xl border border-white/10 bg-[#0E1814]/85 p-4 transition-all duration-150 ease-out hover:-translate-y-0.5 hover:border-[#D4AF37]/50 hover:bg-[#0E1814]">
            <dt className="text-xs text-[#8E9F96]">{copy.stats.winPercentage}</dt>
            <dd
              data-testid="match-stats-winrate"
              className="mt-1 font-mono text-2xl font-bold text-[#D4AF37] tabular-nums"
            >
              {metrics.formattedWinRate}
            </dd>
          </div>
        </dl>

        <div className="mt-5 space-y-1.5">
          <div className="flex items-center justify-between text-[11px] text-[#8E9F96] font-mono tabular-nums">
            <span>{copy.stats.winLossRatio}</span>
            <span>
              {metrics.formattedWinRate} {copy.stats.winRateSuffix}
            </span>
          </div>
          <div className="h-2 w-full overflow-hidden rounded-full bg-[#0E1814]">
            <div
              className="h-full rounded-full bg-[#D4AF37] transition-all duration-300"
              style={{ width: `${Math.min(100, Math.max(0, metrics.winPercentage))}%` }}
            />
          </div>
        </div>
      </div>

      <div className="animate-stat-enter [animation-delay:120ms] overflow-hidden rounded-2xl border border-white/10 bg-[#13201A]">
        <div className="flex items-center justify-between border-b border-white/10 px-5 sm:px-6 py-4">
          <h3 className="font-display text-base font-semibold text-[#F3F6F4]">
            {copy.stats.historicalRecords}
          </h3>
          <span className="font-mono text-xs text-[#8E9F96] tabular-nums">
            {metrics.history.length}{' '}
            {metrics.history.length === 1 ? copy.stats.recordSingular : copy.stats.recordPlural}
          </span>
        </div>

        {metrics.history.length === 0 ? (
          <p className="px-6 py-10 text-center text-xs text-[#8E9F96]">
            {copy.stats.noHistoryYet}
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-white/10 bg-[#0E1814] text-[#8E9F96]">
                <tr>
                  <th className="px-4 sm:px-6 py-3 font-medium">{copy.stats.colOpponent}</th>
                  <th className="px-4 sm:px-6 py-3 font-medium text-right">{copy.stats.colStake}</th>
                  <th className="px-4 sm:px-6 py-3 font-medium">{copy.stats.colOutcome}</th>
                  <th className="px-4 sm:px-6 py-3 font-medium text-right">{copy.stats.colPayout}</th>
                  <th className="px-4 sm:px-6 py-3 font-medium text-right">{copy.stats.colEnded}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/5 font-mono tabular-nums">
                {metrics.history.slice(0, 25).map((rec, idx) => {
                  const stakeETB = typeof rec?.stakeETB === 'number' ? rec.stakeETB : 0;
                  const payoutETB = typeof rec?.payoutETB === 'number' ? rec.payoutETB : 0;
                  const endedAt = typeof rec?.endedAt === 'number' ? rec.endedAt : Date.now();
                  return (
                    <tr
                      key={rec?.id ?? `match-rec-${idx}`}
                      className="transition-colors duration-150 hover:bg-white/[0.04]"
                    >
                      <td className="px-4 sm:px-6 py-3 font-sans font-medium text-[#F3F6F4]">
                        <div className="flex items-center gap-2">
                          <span>{rec?.opponentName || copy.arena.opponentFallback}</span>
                          {onToggleFavorite &&
                            rec?.opponentUserId &&
                            rec.opponentUserId !== 'bot_club' &&
                            rec.opponentUserId !== user.id && (
                              <button
                                type="button"
                                aria-label={
                                  favoriteIds?.has(rec.opponentUserId)
                                    ? copy.lobby.favoriteRemove
                                    : copy.lobby.favoriteAdd
                                }
                                title={
                                  favoriteIds?.has(rec.opponentUserId)
                                    ? copy.lobby.favoriteRemove
                                    : copy.lobby.favoriteAdd
                                }
                                onClick={() => {
                                  const name = rec.opponentName || copy.arena.opponentFallback;
                                  const cleanSlug =
                                    name
                                      .toLowerCase()
                                      .replace(/[^a-z0-9]+/g, '_')
                                      .replace(/^_|_$/g, '') || 'player';
                                  onToggleFavorite({
                                    userId: rec.opponentUserId!,
                                    displayName: name,
                                    handle: `@${cleanSlug}`,
                                  });
                                }}
                                className={`inline-flex h-6 w-6 items-center justify-center rounded border transition-colors cursor-pointer shrink-0 ${
                                  favoriteIds?.has(rec.opponentUserId)
                                    ? 'border-[#D4AF37]/45 bg-[#D4AF37]/15 text-[#D4AF37]'
                                    : 'border-white/10 bg-white/5 text-[#8E9F96] hover:border-[#D4AF37]/40 hover:text-[#D4AF37]'
                                }`}
                              >
                                <Star
                                  className={`h-3 w-3 ${
                                    favoriteIds?.has(rec.opponentUserId) ? 'fill-[#D4AF37]' : ''
                                  }`}
                                />
                              </button>
                            )}
                        </div>
                      </td>
                      <td className="px-4 sm:px-6 py-3 text-right text-[#CBD5CF]">
                        {stakeETB.toLocaleString()} ETB
                      </td>
                      <td
                        className={`px-4 sm:px-6 py-3 font-semibold ${
                          rec?.result === 'win' ? 'text-[#4ADE80]' : 'text-[#FCA5A5]'
                        }`}
                      >
                        {rec?.result === 'win' ? copy.stats.winLabel : copy.stats.lossLabel}
                      </td>
                      <td
                        className={`px-4 sm:px-6 py-3 text-right font-semibold ${
                          payoutETB > 0 ? 'text-[#D4AF37]' : 'text-[#73857C]'
                        }`}
                      >
                        {payoutETB > 0 ? `+${payoutETB.toLocaleString()} ETB` : '0 ETB'}
                      </td>
                      <td className="px-4 sm:px-6 py-3 text-right text-[#8E9F96] whitespace-nowrap">
                        {new Date(endedAt).toLocaleString([], {
                          month: 'short',
                          day: 'numeric',
                          hour: '2-digit',
                          minute: '2-digit',
                        })}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
