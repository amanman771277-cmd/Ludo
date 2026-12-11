export interface MatchEconomics {
  stakeETB: number;
  poolETB: number;
  commissionRate: number;
  commissionPercent: number;
  commissionETB: number;
  winnerPayoutETB: number;
}

export function sanitizeCommissionRate(rate: unknown, fallback = 0.05): number {
  const n = Number(rate);
  if (!Number.isFinite(n) || n < 0 || n > 0.3) return fallback;
  return Math.round(n * 10000) / 10000;
}

export function getCommissionPercent(rate: unknown, fallback = 0.05): number {
  const sanitized = sanitizeCommissionRate(rate, fallback);
  return Math.round(sanitized * 10000) / 100;
}

export function calculateMatchEconomics(
  stakeETB: number,
  commissionRate: unknown,
  playerCount: 2 | 3 | 4 = 2
): MatchEconomics {
  const safeStake = Math.max(0, Math.round((Number(stakeETB) || 0) * 100) / 100);
  const safePlayers = playerCount === 3 || playerCount === 4 ? playerCount : 2;
  const poolETB = Math.round(safeStake * safePlayers * 100) / 100;
  const rate = sanitizeCommissionRate(commissionRate);
  const commissionPercent = Math.round(rate * 10000) / 100;
  const commissionETB = Math.round(poolETB * rate * 100) / 100;
  const winnerPayoutETB = Math.round((poolETB - commissionETB) * 100) / 100;
  return {
    stakeETB: safeStake,
    poolETB,
    commissionRate: rate,
    commissionPercent,
    commissionETB,
    winnerPayoutETB,
  };
}

export function getMatchCommissionPercent(
  match: {
    poolETB?: number;
    commissionETB?: number;
    commissionRate?: number;
  },
  fallbackRate = 0.05
): number {
  if (typeof match.commissionRate === 'number' && Number.isFinite(match.commissionRate)) {
    return getCommissionPercent(match.commissionRate, fallbackRate);
  }
  const pool = Number(match.poolETB ?? 0);
  const comm = Number(match.commissionETB ?? 0);
  if (Number.isFinite(pool) && pool > 0 && Number.isFinite(comm) && comm >= 0) {
    return Math.round((comm / pool) * 10000) / 100;
  }
  return getCommissionPercent(fallbackRate, 0.05);
}
