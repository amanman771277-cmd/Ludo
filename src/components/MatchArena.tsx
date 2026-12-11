import { useCallback, useEffect, useRef, useState } from 'react';
import { Volume2, VolumeX, Flag, Trophy, ArrowLeft, WifiOff, Star } from 'lucide-react';
import { useI18n } from '../i18n/LanguageContext';
import { getRealtimeServerNow } from '../services/firestoreService';
import type { MatchMoveLogItem, MatchState, PlayerSeatColor } from '../shared/types';
import { LudoBoard } from './LudoBoard';
import { VictoryConfetti } from './VictoryConfetti';
import { soundFX } from '../utils/sound';
import { normalizeTokenTuple, toSafeArray } from '../services/dbMappers';
import { getMatchCommissionPercent } from '../shared/feeCalculator';
import { ALL_SEAT_COLORS, getActiveSeatOrder } from '../shared/ludoEngine';

interface MatchArenaProps {
  match: MatchState | null;
  currentUserId: string;
  commissionRate?: number;
  isRtdbMatch?: boolean;
  favoriteIds?: Set<string>;
  onToggleFavorite?: (target: {
    userId: string;
    displayName: string;
    handle: string;
    telegramUsername?: string;
  }) => void;
  onRoll: (matchId: string) => void;
  onMoveToken: (matchId: string, tokenIndex: number) => void;
  onForfeit: (matchId: string) => void;
  onSyncMatch: (matchId: string) => void;
  onBackToLobby: () => void;
}

const PIP_MAP: Record<number, number[]> = {
  1: [4],
  2: [0, 8],
  3: [0, 4, 8],
  4: [0, 2, 6, 8],
  5: [0, 2, 4, 6, 8],
  6: [0, 2, 3, 5, 6, 8],
};

function DieFace({
  value,
  rolling,
  canRoll = false,
  onClick,
  ariaLabel,
}: {
  value: number | null;
  rolling: boolean;
  canRoll?: boolean;
  onClick?: () => void;
  ariaLabel?: string;
}) {
  const pips = value ? PIP_MAP[value] ?? [] : [];
  return (
    <button
      type="button"
      disabled={!canRoll}
      onClick={canRoll ? onClick : undefined}
      aria-label={ariaLabel}
      data-testid="dice-face"
      className={`grid h-13 w-13 sm:h-16 sm:w-16 shrink-0 grid-cols-3 grid-rows-3 gap-1 sm:gap-1.5 rounded-xl border border-[#D4AF37]/60 bg-[#F8FAFC] p-2 sm:p-2.5 shadow-inner transition-transform touch-manipulation ${
        rolling ? 'animate-dice-tumble' : ''
      } ${
        canRoll
          ? 'cursor-pointer ring-2 ring-[#D4AF37]/40 hover:ring-[#D4AF37] active:scale-95'
          : 'cursor-default'
      }`}
    >
      {Array.from({ length: 9 }).map((_, idx) => (
        <div key={idx} className="flex items-center justify-center">
          {pips.includes(idx) ? (
            <span className="h-2 w-2 sm:h-2.5 sm:w-2.5 rounded-full bg-[#0A110E]" />
          ) : value === null && idx === 4 ? (
            <span className="font-mono text-xs font-bold text-[#64748B]">?</span>
          ) : null}
        </div>
      ))}
    </button>
  );
}

export function MatchArena({
  match: propMatch,
  currentUserId,
  commissionRate = 0.05,
  isRtdbMatch = false,
  favoriteIds,
  onToggleFavorite,
  onRoll,
  onMoveToken,
  onForfeit,
  onSyncMatch,
  onBackToLobby,
}: MatchArenaProps) {
  const { copy, tDynamic } = useI18n();
  const [presentedMatch, setPresentedMatch] = useState<MatchState | null>(propMatch);
  const [now, setNow] = useState(() => Date.now());
  const [isLocalOnline, setIsLocalOnline] = useState(() =>
    typeof navigator === 'undefined' ? true : navigator.onLine
  );
  const [rollingAnim, setRollingAnim] = useState(false);
  const [muted, setMuted] = useState(soundFX.muted);
  const [actionBusy, setActionBusy] = useState(false);
  const [isPawnAnimating, setIsPawnAnimating] = useState(false);

  const isPawnAnimatingRef = useRef(false);
  const queuedMatchRef = useRef<MatchState | null>(null);
  const presentedMatchRef = useRef<MatchState | null>(presentedMatch);
  const lastLocalRollAtRef = useRef(0);
  presentedMatchRef.current = presentedMatch;

  const match = propMatch ? presentedMatch ?? propMatch : null;
  const activeSeatOrder = match ? getActiveSeatOrder(match) : (['red', 'yellow'] as PlayerSeatColor[]);
  const safeLegalTokenIndices = toSafeArray<number>(match?.legalTokenIndices);
  const safeMoveLog = toSafeArray<MatchMoveLogItem>(match?.moveLog);

  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(id);
  }, []);

  useEffect(() => {
    const handleOnline = () => setIsLocalOnline(true);
    const handleOffline = () => setIsLocalOnline(false);
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, []);

  // Buffer newer turn states if a pawn is mid-step so animations finish smoothly before turn handoff
  useEffect(() => {
    if (!propMatch) {
      queuedMatchRef.current = null;
      isPawnAnimatingRef.current = false;
      setIsPawnAnimating(false);
      setPresentedMatch(null);
      return;
    }

    const currentPresented = presentedMatchRef.current;
    if (
      !currentPresented ||
      propMatch.id !== currentPresented.id ||
      propMatch.phase === 'FINISHED'
    ) {
      queuedMatchRef.current = null;
      setPresentedMatch(propMatch);
      return;
    }

    if (isPawnAnimatingRef.current && propMatch.updatedAt >= currentPresented.updatedAt) {
      queuedMatchRef.current = propMatch;
      return;
    }

    setPresentedMatch(propMatch);
  }, [propMatch]);

  const handleAnimatingChange = useCallback((animating: boolean) => {
    isPawnAnimatingRef.current = animating;
    setIsPawnAnimating(animating);
    if (!animating && queuedMatchRef.current) {
      const nextQueued = queuedMatchRef.current;
      queuedMatchRef.current = null;
      setPresentedMatch(nextQueued);
    }
  }, []);

  // Safety watchdog so animation lock can never stall past 1.55s
  useEffect(() => {
    if (!isPawnAnimating) return;
    const t = setTimeout(() => {
      handleAnimatingChange(false);
    }, 1550);
    return () => clearTimeout(t);
  }, [isPawnAnimating, handleAnimatingChange]);

  // Reset transient click guard whenever server state advances
  useEffect(() => {
    setActionBusy(false);
  }, [match?.id, match?.updatedAt, match?.phase, match?.currentTurn]);

  // Safety clear if a transient network glitch took longer than 1.5s
  useEffect(() => {
    if (!actionBusy) return;
    const t = setTimeout(() => {
      setActionBusy(false);
    }, 1500);
    return () => clearTimeout(t);
  }, [actionBusy]);

  // Sync latest match state immediately when returning to the Arena tab
  useEffect(() => {
    if (propMatch?.id && propMatch.phase !== 'FINISHED') {
      onSyncMatch(propMatch.id);
    }
  }, [propMatch?.id, onSyncMatch]);

  // Safety-net resync if a no-valid-move auto-pass, forced single-move, or turn deadline passes without a push
  useEffect(() => {
    if (!match || match.phase === 'FINISHED' || isPawnAnimating) return;
    const referenceNow = isRtdbMatch ? getRealtimeServerNow() : Date.now();
    const isAutoPassing = match.phase === 'MOVE' && safeLegalTokenIndices.length === 0;
    const isAutoMovingSingle = match.phase === 'MOVE' && safeLegalTokenIndices.length === 1;
    const rawDelayMs = Math.max(400, match.turnDeadline - referenceNow + 500);
    const delayMs = isAutoPassing
      ? 900
      : isAutoMovingSingle
        ? Math.min(rawDelayMs, 750)
        : rawDelayMs;

    let repeatTimer: ReturnType<typeof setInterval> | null = null;
    const initialTimer = setTimeout(() => {
      onSyncMatch(match.id);
      repeatTimer = setInterval(() => {
        onSyncMatch(match.id);
      }, 1200);
    }, delayMs);

    return () => {
      clearTimeout(initialTimer);
      if (repeatTimer) clearInterval(repeatTimer);
    };
  }, [
    match?.id,
    match?.phase,
    match?.currentTurn,
    match?.updatedAt,
    match?.turnDeadline,
    safeLegalTokenIndices.length,
    isPawnAnimating,
    isRtdbMatch,
    onSyncMatch,
  ]);

  useEffect(() => {
    if (!match?.diceValue) return;
    setRollingAnim(true);
    if (Date.now() - lastLocalRollAtRef.current > 900) {
      soundFX.playDiceRoll();
    }
    const t = setTimeout(() => setRollingAnim(false), 300);
    return () => clearTimeout(t);
  }, [match?.diceValue, match?.updatedAt]);

  const myColor: PlayerSeatColor | null =
    match
      ? ALL_SEAT_COLORS.find((color) => match.players?.[color]?.userId === currentUserId) ?? null
      : null;
  const isMySeatEliminated = Boolean(myColor && match?.players?.[myColor]?.eliminated);

  const isWinnerMe = Boolean(match?.phase === 'FINISHED' && match.winner && match.winner === myColor);
  const isDefeatMe = Boolean(
    match?.phase === 'FINISHED' && match.winner && myColor !== null && match.winner !== myColor
  );

  const celebrationKey =
    match?.phase === 'FINISHED' && match.winner && !isDefeatMe
      ? `${match.id}:${match.winner}`
      : null;

  useEffect(() => {
    if (celebrationKey) {
      soundFX.playVictory();
    }
  }, [celebrationKey]);

  if (!match) {
    return (
      <section className="mx-auto max-w-[900px] px-4 sm:px-6 py-12 sm:py-16 text-center">
        <div className="rounded-2xl border border-white/10 bg-[#13201A] p-8 sm:p-10">
          <h2 className="font-display text-2xl font-bold text-[#F3F6F4]">
            {copy.arena.noActiveMatch}
          </h2>
          <p className="mx-auto mt-2 max-w-md text-sm text-[#A3B3AA]">
            {copy.arena.noActiveMatchHint}
          </p>
          <button
            type="button"
            onClick={onBackToLobby}
            className="mt-6 inline-flex items-center gap-2 rounded-lg bg-[#D4AF37] px-5 py-2.5 text-sm font-semibold text-[#0A110E] hover:bg-[#E5C158] transition-colors cursor-pointer whitespace-nowrap shrink-0"
          >
            <ArrowLeft className="h-4 w-4" />
            {copy.arena.returnLobby}
          </button>
        </div>
      </section>
    );
  }

  const serverSyncedNow = getRealtimeServerNow();
  const effectiveNow = Math.max(now, serverSyncedNow);
  const turnClockNow = isRtdbMatch ? now + (serverSyncedNow - Date.now()) : now;

  const isMyTurn = !isMySeatEliminated && myColor !== null && match.currentTurn === myColor;
  const canRoll = isMyTurn && match.phase === 'ROLL' && !actionBusy && !isPawnAnimating;
  const secondsLeft = Math.max(0, Math.min(20, Math.ceil((match.turnDeadline - turnClockNow) / 1000)));
  const timerPct = Math.min(100, (secondsLeft / 20) * 100);

  const isFreeBotMatch =
    match.stakeETB <= 0 ||
    activeSeatOrder.some((color) => Boolean(match.players?.[color]?.isBot));
  const disconnectedSeat = !isFreeBotMatch
    ? activeSeatOrder
        .map((color) => match.players?.[color])
        .find(
          (seat) =>
            Boolean(seat) &&
            seat!.userId !== currentUserId &&
            !seat!.isBot &&
            !seat!.eliminated &&
            !seat!.connected &&
            typeof seat!.disconnectedAt === 'number'
        ) ?? null
    : null;
  const disconnectSecondsLeft =
    disconnectedSeat && disconnectedSeat.disconnectedAt
      ? Math.max(0, Math.ceil((disconnectedSeat.disconnectedAt + 30_000 - effectiveNow) / 1000))
      : null;

  const handleToggleMute = () => {
    soundFX.muted = !muted;
    setMuted(soundFX.muted);
  };

  const handleRollClick = () => {
    if (!canRoll) return;
    lastLocalRollAtRef.current = Date.now();
    setActionBusy(true);
    soundFX.playDiceRoll();
    onRoll(match.id);
  };

  const handleTokenClick = (tokenIndex: number) => {
    if (actionBusy || isPawnAnimating || !isMyTurn || match.phase !== 'MOVE') return;
    if (!safeLegalTokenIndices.includes(tokenIndex)) return;
    setActionBusy(true);
    onMoveToken(match.id, tokenIndex);
  };

  const noMovesAvailable =
    match.phase === 'MOVE' && safeLegalTokenIndices.length === 0;

  const finishReasonText =
    match.finishReason === 'disconnect_timeout'
      ? isWinnerMe
        ? copy.arena.wonByDisconnectSelf
        : copy.arena.wonByDisconnectOther
      : match.finishReason === 'forfeit'
        ? isDefeatMe
          ? copy.arena.lostByForfeitSelf
          : copy.arena.wonByForfeit
        : match.finishReason === 'home'
          ? isDefeatMe
            ? copy.arena.lostByHome
            : copy.arena.wonByHome
          : null;

  const matchFeePct = getMatchCommissionPercent(match, commissionRate);

  return (
    <section className="mx-auto max-w-[1380px] px-3 py-3 sm:px-6 sm:py-6">
      <VictoryConfetti triggerKey={celebrationKey} winnerColor={match.winner} />
      {/* Match Top Metadata Strip */}
      <div className="mb-3 sm:mb-5 flex flex-wrap items-center justify-between gap-2 sm:gap-4 border-b border-white/10 pb-3 sm:pb-4">
        <div className="min-w-0">
          <h1 className="font-display text-lg sm:text-2xl font-bold text-[#F3F6F4]">
            {activeSeatOrder.length === 4
              ? copy.arena.liveMatch4Title
              : activeSeatOrder.length === 3
                ? copy.arena.liveMatch3Title
                : copy.arena.liveMatchTitle}
          </h1>
          <div className="mt-0.5 flex flex-wrap items-center gap-1.5 sm:gap-2 text-[11px] sm:text-xs text-[#A3B3AA] font-mono tabular-nums">
            {isFreeBotMatch ? (
              <span className="text-[#4ADE80] font-semibold">
                {copy.arena.freeFunBadge}
              </span>
            ) : (
              <>
                <span>
                  {copy.arena.stakeWord} {match.stakeETB} ETB
                </span>
                <span aria-hidden="true">·</span>
                <span>
                  {copy.arena.poolWord} {match.poolETB} ETB
                </span>
                <span aria-hidden="true">·</span>
                <span>
                  {matchFeePct}% {copy.arena.feeWord} {match.commissionETB} ETB
                </span>
                <span aria-hidden="true">·</span>
                <span className="text-[#D4AF37]">
                  {copy.arena.winWord} {match.winnerPayoutETB} ETB
                </span>
              </>
            )}
          </div>
        </div>

        <div className="flex items-center gap-2 sm:gap-3 shrink-0">
          <button
            type="button"
            onClick={handleToggleMute}
            aria-label={muted ? copy.arena.unmuteSound : copy.arena.muteSound}
            className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-[#13201A] px-2.5 py-1.5 sm:px-3 sm:py-2 text-xs font-medium text-[#E5ECE8] hover:border-[#D4AF37]/40 transition-colors cursor-pointer whitespace-nowrap shrink-0"
          >
            {muted ? <VolumeX className="h-4 w-4" /> : <Volume2 className="h-4 w-4" />}
            <span className="hidden sm:inline">{muted ? copy.arena.muted : copy.arena.soundOn}</span>
          </button>

          {match.phase !== 'FINISHED' ? (
            <button
              type="button"
              onClick={() => onForfeit(match.id)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[#DC2626]/40 bg-[#DC2626]/15 px-2.5 py-1.5 sm:px-3 sm:py-2 text-xs font-medium text-[#FCA5A5] hover:bg-[#DC2626]/25 transition-colors cursor-pointer whitespace-nowrap shrink-0"
            >
              <Flag className="h-3.5 w-3.5" />
              {copy.arena.forfeit}
            </button>
          ) : (
            <button
              type="button"
              onClick={onBackToLobby}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[#D4AF37] px-3.5 py-1.5 sm:px-4 sm:py-2 text-xs font-semibold text-[#0A110E] hover:bg-[#E5C158] transition-colors cursor-pointer whitespace-nowrap shrink-0"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              {copy.arena.playAgain}
            </button>
          )}
        </div>
      </div>

      {/* Local Offline Warning Banner */}
      {!isLocalOnline && match.phase !== 'FINISHED' && (
        <div
          role="alert"
          data-testid="arena-local-offline-warning"
          className="mb-3 flex items-center gap-2.5 rounded-xl border border-[#DC2626]/50 bg-[#DC2626]/15 px-4 py-2.5 text-xs sm:text-sm text-[#FCA5A5]"
        >
          <WifiOff className="h-4 w-4 shrink-0" />
          <span>{copy.arena.localOfflineWarning}</span>
        </div>
      )}

      {/* Opponent Disconnect / 30s Auto-Win Countdown Notice */}
      {disconnectSecondsLeft !== null && disconnectedSeat && match.phase !== 'FINISHED' && (
        <div
          role="status"
          data-testid="arena-disconnect-countdown"
          className="mb-4 flex items-center justify-between gap-4 rounded-xl border border-[#F59E0B]/40 bg-[#F59E0B]/10 px-4 py-2.5 text-xs sm:text-sm text-[#FDE68A]"
        >
          <div className="flex items-center gap-2.5 min-w-0">
            <WifiOff className="h-4 w-4 shrink-0" />
            <span>
              {disconnectedSeat.displayName} {copy.arena.oppDisconnectedPrefix}{' '}
              {copy.arena.oppDisconnectedMid} {match.winnerPayoutETB} ETB{' '}
              {copy.arena.oppDisconnectedEnd}{' '}
              <strong className="font-mono tabular-nums">{disconnectSecondsLeft}s</strong>{' '}
              {copy.arena.oppDisconnectedSuffix}
            </span>
          </div>
        </div>
      )}

      {/* Main Split Arena */}
      <div className="grid grid-cols-1 gap-3 sm:gap-6 lg:grid-cols-12 items-start">
        {/* Left/Center: 15x15 Ludo Board */}
        <div className="lg:col-span-7">
          <LudoBoard
            match={match}
            myColor={myColor}
            interactionLocked={actionBusy || isPawnAnimating}
            onAnimatingChange={handleAnimatingChange}
            onSelectToken={handleTokenClick}
          />
        </div>

        {/* Right (Directly below board on mobile): Compact Turn Timer + Dice Controls, then Player Cards & Feed */}
        <div className="space-y-3 sm:space-y-4 lg:col-span-5">
          {/* Unified Turn Timer & Dice Roll Box */}
          <div className="rounded-xl border border-[#D4AF37]/30 bg-[#13201A] p-3.5 sm:p-4">
                <div className="flex items-center justify-between gap-3 text-xs">
                  <span className="font-medium text-[#E5ECE8] truncate">
                    {match.phase === 'FINISHED'
                      ? copy.arena.gameComplete
                      : isPawnAnimating
                        ? copy.arena.movingPawn
                        : noMovesAvailable
                          ? `${copy.arena.rolledWord} ${match.diceValue ?? ''} · ${copy.arena.noMovesPassing}`
                          : isMyTurn
                            ? match.phase === 'MOVE'
                              ? safeLegalTokenIndices.length === 1
                                ? copy.arena.movingPawn
                                : copy.arena.selectToken
                              : copy.arena.yourTurn
                            : `${match.players?.[match.currentTurn]?.displayName ?? copy.arena.opponentFallback}${copy.arena.turnSuffix}`}
                  </span>
                  {match.phase !== 'FINISHED' && !noMovesAvailable && (
                    <span
                      className={`font-mono font-semibold tabular-nums shrink-0 ${
                        secondsLeft <= 5 ? 'text-[#FCA5A5]' : 'text-[#D4AF37]'
                      }`}
                    >
                      {secondsLeft}s
                    </span>
                  )}
                </div>

                {match.phase !== 'FINISHED' && (
                  <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-white/10">
                    <div
                      className={`h-full transition-all duration-200 ${
                        secondsLeft <= 5 && !noMovesAvailable ? 'bg-[#EF233C]' : 'bg-[#D4AF37]'
                      }`}
                      style={{ width: `${noMovesAvailable ? 0 : timerPct}%` }}
                    />
                  </div>
                )}

                <div className="mt-3 flex items-center justify-between gap-4">
                  <DieFace
                    value={match.diceValue}
                    rolling={rollingAnim}
                    canRoll={canRoll}
                    onClick={handleRollClick}
                    ariaLabel={copy.arena.rollDie}
                  />

                  <div className="flex-1 min-w-0">
                    {match.phase === 'FINISHED' && match.winner ? (
                      isDefeatMe ? (
                        <div
                          data-testid="defeat-settlement-card"
                          className="relative overflow-hidden rounded-lg border border-[#DC2626]/45 bg-gradient-to-br from-[#DC2626]/15 via-[#1C191A] to-[#13201A] p-3.5"
                        >
                          <div className="relative flex items-start gap-2.5">
                            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-[#DC2626]/40 bg-[#DC2626]/15 text-[#FCA5A5]">
                              <Flag className="h-4 w-4" />
                            </div>
                            <div className="min-w-0 flex-1">
                              <div className="font-display font-bold text-sm sm:text-base text-[#FCA5A5] truncate">
                                {match.finishReason === 'forfeit'
                                  ? copy.arena.youForfeitedBanner
                                  : copy.arena.youLostBanner}
                              </div>
                              <p className="mt-0.5 text-[11px] text-[#E5ECE8] truncate">
                                {`${match.players?.[match.winner]?.displayName ?? copy.arena.winnerFallback} ${copy.arena.wonSuffix}`}
                                {finishReasonText ? ` · ${finishReasonText}` : ''}
                              </p>
                              <p className="mt-1 font-mono text-xs text-[#FCA5A5] tabular-nums">
                                {isFreeBotMatch
                                  ? copy.arena.freeFunLossNote
                                  : `${copy.arena.stakeSettledPrefix}${match.stakeETB} ETB`}
                              </p>
                            </div>
                          </div>
                        </div>
                      ) : (
                        <div
                          data-testid="victory-celebration-card"
                          className="animate-victory-pop relative overflow-hidden rounded-lg border border-[#D4AF37]/60 bg-gradient-to-br from-[#D4AF37]/20 via-[#182922] to-[#13201A] p-3.5"
                        >
                          <div
                            aria-hidden="true"
                            className="animate-victory-shimmer pointer-events-none absolute inset-y-0 left-0 w-1/2 bg-gradient-to-r from-transparent via-[#F3D778]/25 to-transparent"
                          />
                          <div className="relative flex items-start gap-2.5">
                            <div className="animate-trophy-celebrate flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-[#D4AF37]/50 bg-[#D4AF37]/20 text-[#D4AF37]">
                              <Trophy className="h-4 w-4" />
                            </div>
                            <div className="min-w-0 flex-1">
                              <div className="font-display font-bold text-sm sm:text-base text-[#F3D778] truncate">
                                {isWinnerMe
                                  ? copy.arena.youWonBanner
                                  : `${match.players?.[match.winner]?.displayName ?? copy.arena.winnerFallback} ${copy.arena.wonSuffix}`}
                              </div>
                              {finishReasonText && (
                                <p className="mt-0.5 text-[11px] text-[#FDE68A]">
                                  {finishReasonText}
                                </p>
                              )}
                              <p className="mt-1 font-mono text-xs text-[#E5ECE8] tabular-nums">
                                {isFreeBotMatch
                                  ? copy.arena.freeFunWinNote
                                  : `${copy.arena.creditedPrefix}${match.winnerPayoutETB} ETB (${matchFeePct}% ${copy.arena.feeWord}: ${match.commissionETB} ETB)`}
                              </p>
                            </div>
                          </div>
                        </div>
                      )
                    ) : (
                      <button
                        type="button"
                        disabled={!canRoll}
                        onClick={handleRollClick}
                        className={`w-full rounded-lg px-4 py-3 text-sm font-semibold transition-all whitespace-nowrap shrink-0 touch-manipulation ${
                          canRoll
                            ? 'bg-[#D4AF37] text-[#0A110E] hover:bg-[#E5C158] active:scale-[0.98] cursor-pointer'
                            : 'bg-white/5 text-[#8E9F96] cursor-not-allowed'
                        }`}
                      >
                        {isPawnAnimating
                          ? copy.arena.movingPawn
                          : actionBusy && isMyTurn && match.phase === 'ROLL'
                            ? copy.arena.rolling
                            : canRoll
                              ? copy.arena.rollDie
                              : noMovesAvailable
                                ? copy.arena.noMovesPassing
                                : isMyTurn && match.phase === 'MOVE'
                                  ? safeLegalTokenIndices.length === 1
                                    ? copy.arena.movingPawn
                                    : copy.arena.clickHighlightedPawn
                                  : copy.arena.opponentTurn}
                      </button>
                    )}
                  </div>
                </div>

            {match.phase === 'FINISHED' && (() => {
              const humanOpponents = activeSeatOrder
                .map((color) => match.players?.[color])
                .filter(
                  (seat): seat is NonNullable<typeof seat> =>
                    Boolean(
                      seat &&
                        seat.userId &&
                        !seat.isBot &&
                        !seat.userId.startsWith('bot_') &&
                        !seat.userId.startsWith('addis_club_bot') &&
                        seat.userId !== currentUserId
                    )
                );

              return (
                <div className="mt-3 flex flex-col gap-2">
                  <button
                    type="button"
                    onClick={onBackToLobby}
                    className="flex w-full items-center justify-center gap-2 rounded-lg bg-[#D4AF37] px-4 py-2.5 text-sm font-semibold text-[#0A110E] hover:bg-[#E5C158] transition-colors cursor-pointer whitespace-nowrap shrink-0"
                  >
                    <ArrowLeft className="h-4 w-4" />
                    {copy.arena.playAgain}
                  </button>
                  {onToggleFavorite &&
                    humanOpponents.map((oppSeat) => {
                      const isOppFavorited = Boolean(favoriteIds?.has(oppSeat.userId));
                      const label =
                        humanOpponents.length > 1
                          ? isOppFavorited
                            ? `${copy.lobby.favoritedLabel} (${oppSeat.displayName})`
                            : `${copy.arena.favoritePlayerPrefix} ${oppSeat.displayName}`
                          : isOppFavorited
                            ? copy.lobby.favoritedLabel
                            : copy.lobby.favoriteAdd;

                      return (
                        <button
                          key={oppSeat.userId}
                          type="button"
                          onClick={() =>
                            onToggleFavorite({
                              userId: oppSeat.userId,
                              displayName: oppSeat.displayName,
                              handle: `@${
                                oppSeat.displayName
                                  .toLowerCase()
                                  .replace(/[^a-z0-9_]/g, '')
                                  .slice(0, 18) || oppSeat.userId.slice(-6)
                              }`,
                            })
                          }
                          className={`flex w-full items-center justify-center gap-2 rounded-lg border px-4 py-2 text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                            isOppFavorited
                              ? 'border-[#D4AF37]/50 bg-[#D4AF37]/15 text-[#D4AF37]'
                              : 'border-white/15 bg-[#0E1814] text-[#E5ECE8] hover:border-[#D4AF37]/45 hover:text-[#D4AF37]'
                          }`}
                        >
                          <Star className={`h-3.5 w-3.5 ${isOppFavorited ? 'fill-[#D4AF37]' : ''}`} />
                          <span className="truncate">{label}</span>
                        </button>
                      );
                    })}
                </div>
              );
            })()}
          </div>

          {/* Player Cards */}
          <div className="grid grid-cols-2 gap-2.5 lg:grid-cols-1 lg:gap-3">
            {activeSeatOrder.map((seatColor) => {
              const seat = match.players?.[seatColor];
              if (!seat) return null;
              const isTurn = match.currentTurn === seatColor && match.phase !== 'FINISHED';
              const isSeatWinner = match.phase === 'FINISHED' && match.winner === seatColor;
              const homeCount = normalizeTokenTuple(match.tokens?.[seatColor]).filter(
                (p) => p === 56
              ).length;
              const isMe = seat.userId === currentUserId;
              const isEliminated = Boolean(seat.eliminated);
              const colorLabel =
                seatColor === 'red'
                  ? copy.arena.redLabel
                  : seatColor === 'green'
                    ? copy.arena.greenLabel
                    : seatColor === 'yellow'
                      ? copy.arena.yellowLabel
                      : copy.arena.blueLabel;

              const crestSrc =
                seatColor === 'red'
                  ? '/src/assets/images/crest_player_red_1795462616628.jpg'
                  : seatColor === 'yellow'
                    ? '/src/assets/images/crest_player_yellow_1795462616272.jpg'
                    : null;

              const badgeBgClass =
                seatColor === 'green'
                  ? 'border-[#00A651]/55 bg-[#00A651]/20 text-[#4ADE80]'
                  : 'border-[#0077E6]/55 bg-[#0077E6]/20 text-[#60A5FA]';

              return (
                <div
                  key={seatColor}
                  className={`flex items-center justify-between gap-2.5 sm:gap-4 rounded-xl border p-3 sm:p-3.5 transition-colors ${
                    isEliminated
                      ? 'border-white/5 bg-[#0E1814]/65 opacity-60'
                      : isTurn || isSeatWinner
                        ? 'border-[#D4AF37] bg-[#182922]'
                        : 'border-white/10 bg-[#13201A]'
                  }`}
                >
                  <div className="flex items-center gap-2.5 sm:gap-3.5 min-w-0">
                    {crestSrc ? (
                      <div className="h-9 w-9 sm:h-11 sm:w-11 shrink-0 overflow-hidden rounded-lg border border-white/15 bg-[#0A110E]">
                        <img
                          src={crestSrc}
                          alt={`${colorLabel} ${copy.arena.crestAltSuffix}`}
                          referrerPolicy="no-referrer"
                          className="h-full w-full object-cover"
                        />
                      </div>
                    ) : (
                      <div
                        aria-hidden="true"
                        className={`flex h-9 w-9 sm:h-11 sm:w-11 shrink-0 items-center justify-center rounded-lg border font-display text-sm sm:text-base font-bold ${badgeBgClass}`}
                      >
                        {(seat.displayName || colorLabel).slice(0, 1).toUpperCase()}
                      </div>
                    )}
                    <div className="min-w-0">
                      <p className="truncate font-display text-xs sm:text-base font-semibold text-[#F3F6F4]">
                        {seat.displayName} {isMe ? copy.arena.youTag : ''}
                      </p>
                      <p className="text-[11px] sm:text-xs text-[#A3B3AA] font-mono tabular-nums truncate">
                        {colorLabel} · {copy.arena.homeWord} {homeCount}/4
                        {isEliminated
                          ? ` · ${copy.arena.eliminatedTag}`
                          : !seat.connected
                            ? ` · ${copy.arena.offlineTag}`
                            : ''}
                      </p>
                    </div>
                  </div>
                  <div className="hidden sm:block text-right shrink-0">
                    <span
                      className={`inline-flex items-center gap-1 text-xs font-semibold whitespace-nowrap ${
                        isEliminated
                          ? 'text-[#FCA5A5]'
                          : isTurn || isSeatWinner
                            ? 'text-[#D4AF37]'
                            : 'text-[#73857C]'
                      }`}
                    >
                      {isSeatWinner && <Trophy className="h-3.5 w-3.5 shrink-0" />}
                      {isSeatWinner
                        ? copy.arena.winnerTag
                        : isEliminated
                          ? copy.arena.eliminatedTag
                          : isTurn
                            ? copy.arena.activeTurn
                            : copy.arena.waiting}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>

          {/* Synchronized Move History */}
          <div className="rounded-xl border border-white/10 bg-[#13201A] p-4 sm:p-5">
            <h2 className="font-display text-sm font-semibold text-[#F3F6F4]">
              {copy.arena.matchFeedTitle}
            </h2>
            <div className="mt-3 max-h-52 space-y-2 overflow-y-auto pr-1">
              {safeMoveLog.map((entry) => {
                const entryColorClass =
                  entry.color === 'red'
                    ? 'text-[#FCA5A5]'
                    : entry.color === 'green'
                      ? 'text-[#4ADE80]'
                      : entry.color === 'blue'
                        ? 'text-[#60A5FA]'
                        : 'text-[#FDE047]';

                return (
                  <div
                    key={entry.id}
                    className="flex items-start justify-between gap-3 border-b border-white/5 pb-2 text-xs last:border-0"
                  >
                    <div className="min-w-0">
                      <span className={`font-semibold ${entryColorClass}`}>
                        {entry.playerName}:
                      </span>{' '}
                      <span className="text-[#CBD5CF]">{tDynamic(entry.text)}</span>
                    </div>
                    <span className="font-mono text-[11px] text-[#73857C] tabular-nums shrink-0">
                      {new Date(entry.timestamp).toLocaleTimeString([], {
                        hour: '2-digit',
                        minute: '2-digit',
                        second: '2-digit',
                      })}
                    </span>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
