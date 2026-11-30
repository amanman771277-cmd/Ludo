import { useEffect, useMemo, useState } from 'react';
import type { UserMatchRecord, UserMatchStats, UserProfile } from '../shared/types';
import { toSafeArray } from '../services/dbMappers';

interface MatchStatsProps {
  user: UserProfile;
  authToken?: string | null;
  variant?: 'compact' | 'full';
}

interface MatchStatsApiPayload {
  userId?: string;
  matchStats?: UserMatchStats;
  matchHistory?: UserMatchRecord[];
}

export function MatchStats({ user, authToken, variant = 'compact' }: MatchStatsProps) {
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
      headers: { Authorization: `Bearer ${authToken}` },
    })
      .then((res) => (res.ok ? (res.json() as Promise<MatchStatsApiPayload>) : null))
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
  }, [authToken, user.id, user.matchesPlayed, user.authProvider]);

  const metrics = useMemo(() => {
    const history = toSafeArray<UserMatchRecord>(fetchedHistory ?? user.matchHistory);
    const baseStats = fetchedStats ?? user.matchStats;

    const historyWins = history.filter((m) => m.result === 'win').length;
    const historyLosses = history.filter((m) => m.result === 'loss').length;

    const totalGames =
      history.length > 0
        ? Math.max(history.length, baseStats?.totalGames ?? user.matchesPlayed ?? 0)
        : baseStats?.totalGames ?? user.matchesPlayed ?? 0;

    const wins =
      history.length >= totalGames && history.length > 0
        ? historyWins
        : baseStats?.wins ?? user.wins ?? 0;

    const losses =
      history.length >= totalGames && history.length > 0
        ? historyLosses
        : baseStats?.losses ?? user.losses ?? Math.max(0, totalGames - wins);

    const rawWinRate =
      typeof baseStats?.winPercentage === 'number' && history.length < totalGames
        ? baseStats.winPercentage
        : totalGames > 0
          ? Math.round((wins / totalGames) * 1000) / 10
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
          <h3 className="text-xs font-semibold text-[#E5ECE8]">Match Statistics</h3>
          <span className="font-mono text-[11px] text-[#8E9F96] tabular-nums">
            {loading ? 'Updating...' : `${metrics.wins}W · ${metrics.losses}L`}
          </span>
        </div>

        <dl className="mt-2.5 grid grid-cols-4 gap-2">
          <div>
            <dt className="text-[11px] text-[#8E9F96]">Games</dt>
            <dd
              data-testid="match-stats-total"
              className="mt-0.5 font-mono text-sm font-bold text-[#F3F6F4] tabular-nums"
            >
              {metrics.totalGames}
            </dd>
          </div>

          <div>
            <dt className="text-[11px] text-[#8E9F96]">Wins</dt>
            <dd
              data-testid="match-stats-wins"
              className="mt-0.5 font-mono text-sm font-bold text-[#4ADE80] tabular-nums"
            >
              {metrics.wins}
            </dd>
          </div>

          <div>
            <dt className="text-[11px] text-[#8E9F96]">Losses</dt>
            <dd
              data-testid="match-stats-losses"
              className="mt-0.5 font-mono text-sm font-bold text-[#FCA5A5] tabular-nums"
            >
              {metrics.losses}
            </dd>
          </div>

          <div>
            <dt className="text-[11px] text-[#8E9F96]">Win Rate</dt>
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
            Last match: {metrics.latestMatch.result === 'win' ? 'Won' : 'Lost'} vs{' '}
            {metrics.latestMatch.opponentName} · {metrics.latestMatch.stakeETB} ETB stake
          </p>
        ) : (
          <p className="mt-2.5 text-[11px] text-[#8E9F96]">
            Play a match in the lobby to start tracking your win rate.
          </p>
        )}
      </div>
    );
  }

  return (
    <div data-testid="match-statistics" className="space-y-6">
      <div className="animate-stat-enter rounded-2xl border border-white/10 bg-[#13201A] p-6">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/10 pb-4">
          <div>
            <h2 className="font-display text-lg font-semibold text-[#F3F6F4]">
              Match Statistics
            </h2>
            <p className="mt-0.5 text-xs text-[#8E9F96]">
              Head-to-head performance metrics calculated from your completed match records.
            </p>
          </div>
          <span className="font-mono text-xs text-[#A3B3AA] tabular-nums">
            {loading ? 'Refreshing stats...' : `${metrics.wins}W · ${metrics.losses}L`}
          </span>
        </div>

        <dl className="mt-5 grid grid-cols-2 gap-4 sm:grid-cols-4">
          <div className="animate-stat-enter rounded-xl border border-white/10 bg-[#0E1814]/85 p-4 transition-all duration-150 ease-out hover:-translate-y-0.5 hover:border-[#D4AF37]/40 hover:bg-[#0E1814]">
            <dt className="text-xs text-[#8E9F96]">Total Games</dt>
            <dd
              data-testid="match-stats-total"
              className="mt-1 font-mono text-2xl font-bold text-[#F3F6F4] tabular-nums"
            >
              {metrics.totalGames}
            </dd>
          </div>

          <div className="animate-stat-enter [animation-delay:45ms] rounded-xl border border-white/10 bg-[#0E1814]/85 p-4 transition-all duration-150 ease-out hover:-translate-y-0.5 hover:border-[#4ADE80]/40 hover:bg-[#0E1814]">
            <dt className="text-xs text-[#8E9F96]">Wins</dt>
            <dd
              data-testid="match-stats-wins"
              className="mt-1 font-mono text-2xl font-bold text-[#4ADE80] tabular-nums"
            >
              {metrics.wins}
            </dd>
          </div>

          <div className="animate-stat-enter [animation-delay:90ms] rounded-xl border border-white/10 bg-[#0E1814]/85 p-4 transition-all duration-150 ease-out hover:-translate-y-0.5 hover:border-[#FCA5A5]/40 hover:bg-[#0E1814]">
            <dt className="text-xs text-[#8E9F96]">Losses</dt>
            <dd
              data-testid="match-stats-losses"
              className="mt-1 font-mono text-2xl font-bold text-[#FCA5A5] tabular-nums"
            >
              {metrics.losses}
            </dd>
          </div>

          <div className="animate-stat-enter [animation-delay:135ms] rounded-xl border border-white/10 bg-[#0E1814]/85 p-4 transition-all duration-150 ease-out hover:-translate-y-0.5 hover:border-[#D4AF37]/50 hover:bg-[#0E1814]">
            <dt className="text-xs text-[#8E9F96]">Win Percentage</dt>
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
            <span>Win / Loss Ratio</span>
            <span>{metrics.formattedWinRate} Win Rate</span>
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
        <div className="flex items-center justify-between border-b border-white/10 px-6 py-4">
          <h3 className="font-display text-base font-semibold text-[#F3F6F4]">
            Historical Match Records
          </h3>
          <span className="font-mono text-xs text-[#8E9F96] tabular-nums">
            {metrics.history.length} {metrics.history.length === 1 ? 'record' : 'records'}
          </span>
        </div>

        {metrics.history.length === 0 ? (
          <p className="px-6 py-10 text-center text-xs text-[#8E9F96]">
            No completed matches recorded yet. Start a match from the lobby to build your history.
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-white/10 bg-[#0E1814] text-[#8E9F96]">
                <tr>
                  <th className="px-6 py-3 font-medium">Opponent</th>
                  <th className="px-6 py-3 font-medium text-right">Stake</th>
                  <th className="px-6 py-3 font-medium">Outcome</th>
                  <th className="px-6 py-3 font-medium text-right">Payout</th>
                  <th className="px-6 py-3 font-medium text-right">Ended</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/5 font-mono tabular-nums">
                {metrics.history.slice(0, 25).map((rec) => (
                  <tr key={rec.id} className="transition-colors duration-150 hover:bg-white/[0.04]">
                    <td className="px-6 py-3 font-sans font-medium text-[#F3F6F4]">
                      {rec.opponentName}
                    </td>
                    <td className="px-6 py-3 text-right text-[#CBD5CF]">
                      {rec.stakeETB.toLocaleString()} ETB
                    </td>
                    <td
                      className={`px-6 py-3 font-semibold ${
                        rec.result === 'win' ? 'text-[#4ADE80]' : 'text-[#FCA5A5]'
                      }`}
                    >
                      {rec.result === 'win' ? 'Win' : 'Loss'}
                    </td>
                    <td
                      className={`px-6 py-3 text-right font-semibold ${
                        rec.payoutETB > 0 ? 'text-[#D4AF37]' : 'text-[#73857C]'
                      }`}
                    >
                      {rec.payoutETB > 0 ? `+${rec.payoutETB.toLocaleString()} ETB` : '0 ETB'}
                    </td>
                    <td className="px-6 py-3 text-right text-[#8E9F96] whitespace-nowrap">
                      {new Date(rec.endedAt).toLocaleString([], {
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
    </div>
  );
}
