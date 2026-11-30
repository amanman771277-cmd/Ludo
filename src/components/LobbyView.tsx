import {
  AlertTriangle,
  Bot,
  Check,
  Lock,
  LogIn,
  Send,
  Swords,
  UserCheck,
  UserPlus,
  Wallet,
  X,
} from 'lucide-react';
import { enCopy } from '../i18n/en';
import type { ChallengeInvite, SystemConfig, UserProfile } from '../shared/types';
import type { AuthModalMode } from './AuthModal';
import { toSafeArray } from '../services/dbMappers';

interface LobbyViewProps {
  user: UserProfile | null;
  publicTier: number;
  config: SystemConfig;
  onlineInTier: UserProfile[];
  tierCounts: Record<number, number>;
  sentChallengeIds: Set<string>;
  incomingChallenges: ChallengeInvite[];
  onSelectTier: (tier: number) => void;
  onOpenAuth: (mode?: AuthModalMode) => void;
  onSendChallenge: (toUserId: string, stakeETB: number) => void;
  onPlayBot: (stakeETB: number) => void;
  onRespondChallenge: (challengeId: string, accept: boolean) => void;
  onOpenWalletDeposit: () => void;
}

export function LobbyView({
  user,
  publicTier,
  config,
  onlineInTier,
  tierCounts,
  sentChallengeIds,
  incomingChallenges,
  onSelectTier,
  onOpenAuth,
  onSendChallenge,
  onPlayBot,
  onRespondChallenge,
  onOpenWalletDeposit,
}: LobbyViewProps) {

  const safeStakeTiers = toSafeArray<number>(config?.stakeTiers);
  const safeOnlineInTier = toSafeArray<UserProfile>(onlineInTier);
  const safeIncomingChallenges = toSafeArray<ChallengeInvite>(incomingChallenges);
  const safeTierCounts = tierCounts && typeof tierCounts === 'object' ? tierCounts : {};
  const safeSentChallengeIds =
    sentChallengeIds instanceof Set ? sentChallengeIds : new Set<string>();

  const activeTier = user ? user.currentTier : publicTier;
  const poolETB = activeTier * 2;
  const commissionETB = Math.round(poolETB * (config?.commissionRate ?? 0.1) * 100) / 100;
  const winnerPayoutETB = Math.round((poolETB - commissionETB) * 100) / 100;
  const canAffordTier = user ? user.balanceETB >= activeTier : true;
  const insufficientBalance = Boolean(user && !canAffordTier);
  const balanceShortfallETB = user
    ? Math.max(0, Math.round((activeTier - user.balanceETB) * 100) / 100)
    : 0;

  return (
    <section className="mx-auto max-w-[1380px] space-y-8 px-6 py-8">
      {safeIncomingChallenges.map((chg) => (
        <div
          key={chg.id}
          className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-[#D4AF37] bg-[#182922] p-5"
        >
          <div>
            <p className="font-display text-base font-bold text-[#F3F6F4]">
              {enCopy.lobby.incomingTitle}: {chg.fromUserName}
            </p>
            <p className="mt-1 font-mono text-xs text-[#D4AF37] tabular-nums">
              Stake {chg.stakeETB} ETB · Pool {chg.stakeETB * 2} ETB · Winner Receives{' '}
              {Math.round(chg.stakeETB * 2 * (1 - config.commissionRate))} ETB
            </p>
          </div>
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={() => onRespondChallenge(chg.id, false)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-white/15 bg-white/5 px-4 py-2 text-xs font-semibold text-[#E5ECE8] hover:bg-white/10 transition-colors cursor-pointer whitespace-nowrap shrink-0"
            >
              <X className="h-3.5 w-3.5" />
              {enCopy.lobby.decline}
            </button>
            <button
              type="button"
              onClick={() => onRespondChallenge(chg.id, true)}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[#D4AF37] px-4 py-2 text-xs font-semibold text-[#0A110E] hover:bg-[#E5C158] transition-colors cursor-pointer whitespace-nowrap shrink-0"
            >
              <Check className="h-3.5 w-3.5" />
              {enCopy.lobby.accept}
            </button>
          </div>
        </div>
      ))}

      <div className="relative overflow-hidden rounded-2xl border border-[#D4AF37]/25 bg-[#111D17]">
        <img
          src="/src/assets/images/lounge_emerald_felt_1795462615902.jpg"
          alt="Luxury emerald felt Ludo lounge table"
          referrerPolicy="no-referrer"
          className="absolute inset-0 h-full w-full object-cover opacity-35"
        />
        <div className="relative bg-gradient-to-r from-[#0A110E]/95 via-[#0A110E]/85 to-[#0A110E]/65 p-6 sm:p-8">
          <div className="grid grid-cols-1 gap-6 lg:grid-cols-12 lg:items-center">
            <div className={user ? 'lg:col-span-12' : 'lg:col-span-7'}>
              <h1 className="font-display text-3xl font-bold tracking-tight text-[#F3F6F4] sm:text-4xl text-balance">
                {enCopy.lobby.title}
              </h1>
              <p className="mt-2.5 max-w-2xl text-sm leading-relaxed text-[#CBD5CF]">
                {enCopy.lobby.subtitle}
              </p>
              <div className="mt-4 flex flex-wrap items-center gap-3 text-xs text-[#A3B3AA] font-mono tabular-nums">
                <span>Min Deposit {config.minDepositETB} ETB</span>
                <span aria-hidden="true">·</span>
                <span>Max Deposit {config.maxDepositETB.toLocaleString()} ETB</span>
                <span aria-hidden="true">·</span>
                <span>Platform Commission {Math.round(config.commissionRate * 100)}%</span>
                <span aria-hidden="true">·</span>
                <span>2h Withdrawal Cooldown</span>
              </div>
            </div>

            {!user && (
              <div className="rounded-xl border border-[#D4AF37]/25 bg-[#0A110E]/90 p-5 lg:col-span-5">
                <p className="font-display text-base font-bold text-[#F3F6F4]">
                  Sign In to Join Matches
                </p>
                <p className="mt-1 text-xs leading-relaxed text-[#A3B3AA]">
                  Sign in to link your player profile, play real ETB stake matches, and receive a 600 ETB starter balance.
                </p>
                <div className="mt-4 flex flex-wrap items-center gap-3">
                  <button
                    type="button"
                    onClick={() => onOpenAuth('login')}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-[#D4AF37] px-4 py-2 text-xs font-semibold text-[#0A110E] hover:bg-[#E5C158] transition-colors cursor-pointer whitespace-nowrap shrink-0"
                  >
                    <LogIn className="h-3.5 w-3.5" />
                    Sign In
                  </button>
                  <button
                    type="button"
                    onClick={() => onOpenAuth('register')}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-white/15 bg-white/5 px-4 py-2 text-xs font-semibold text-[#F3F6F4] hover:bg-white/10 transition-colors cursor-pointer whitespace-nowrap shrink-0"
                  >
                    <UserPlus className="h-3.5 w-3.5" />
                    Register Account
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

      <div className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <h2 className="font-display text-lg font-semibold text-[#F3F6F4]">
            {enCopy.lobby.stakeTiersTitle}
          </h2>
          <div className="flex flex-wrap items-center gap-2 font-mono text-xs text-[#A3B3AA] tabular-nums">
            <span>
              {enCopy.lobby.poolLabel}: <strong className="text-[#F3F6F4]">{poolETB} ETB</strong>
            </span>
            <span aria-hidden="true">·</span>
            <span>
              {enCopy.lobby.commissionLabel} ({Math.round(config.commissionRate * 100)}%):{' '}
              <strong className="text-[#F3F6F4]">{commissionETB} ETB</strong>
            </span>
            <span aria-hidden="true">·</span>
            <span>
              {enCopy.lobby.payoutLabel}:{' '}
              <strong className="text-[#D4AF37]">{winnerPayoutETB} ETB</strong>
            </span>
          </div>
        </div>

        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 lg:grid-cols-5">
          {safeStakeTiers.map((tier) => {
            const isSelected = activeTier === tier;
            const tierPool = tier * 2;
            const tierWin = Math.round(tierPool * (1 - (config?.commissionRate ?? 0.1)));
            const onlineCount = safeTierCounts[tier] ?? 0;
            const tierAffordable = !user || user.balanceETB >= tier;

            return (
              <button
                key={tier}
                type="button"
                onClick={() => onSelectTier(tier)}
                className={`flex flex-col items-start rounded-xl border p-4 text-left transition-colors cursor-pointer ${
                  isSelected
                    ? tierAffordable
                      ? 'border-[#D4AF37] bg-[#182922]'
                      : 'border-[#F59E0B] bg-[#1E1C13]'
                    : tierAffordable
                      ? 'border-white/10 bg-[#13201A] hover:border-white/25'
                      : 'border-white/10 bg-[#13201A]/85 hover:border-[#F59E0B]/45'
                }`}
              >
                <span className="font-mono text-lg font-bold text-[#F3F6F4] tabular-nums">
                  {tier.toLocaleString()} ETB
                </span>
                <span className="mt-1 font-mono text-xs text-[#D4AF37] tabular-nums">
                  Win {tierWin.toLocaleString()} ETB
                </span>
                <div className="mt-2 flex w-full items-center justify-between gap-2 text-xs tabular-nums">
                  <span className="text-[#8E9F96]">{onlineCount} online</span>
                  {!tierAffordable && (
                    <span className="inline-flex items-center gap-1 font-mono text-[11px] font-medium text-[#FDE68A]">
                      <Lock className="h-3 w-3 shrink-0" />
                      Low balance
                    </span>
                  )}
                </div>
              </button>
            );
          })}
        </div>
      </div>

      <div className="rounded-2xl border border-white/10 bg-[#13201A] p-6">
        <div className="flex flex-wrap items-center justify-between gap-4 border-b border-white/10 pb-4">
          <div>
            <h2 className="font-display text-lg font-semibold text-[#F3F6F4]">
              {activeTier.toLocaleString()} ETB Players Online
            </h2>
            <p className="mt-0.5 text-xs text-[#A3B3AA]">
              Tap any player to send a head-to-head Play Request, or start immediately with the Club Bot.
            </p>
          </div>

          <div className="flex items-center gap-3">
            {insufficientBalance && (
              <button
                type="button"
                onClick={onOpenWalletDeposit}
                className="inline-flex items-center gap-1.5 rounded-lg bg-[#D4AF37] px-4 py-2 text-xs font-semibold text-[#0A110E] hover:bg-[#E5C158] transition-colors cursor-pointer whitespace-nowrap shrink-0"
              >
                <Wallet className="h-3.5 w-3.5" />
                Deposit
              </button>
            )}
            <button
              type="button"
              disabled={insufficientBalance}
              title={
                insufficientBalance
                  ? `Deposit at least ${balanceShortfallETB.toLocaleString()} ETB more to play at this tier`
                  : undefined
              }
              onClick={() => (user ? onPlayBot(activeTier) : onOpenAuth('login'))}
              className={`inline-flex items-center gap-2 rounded-lg px-4 py-2 text-xs font-semibold transition-colors whitespace-nowrap shrink-0 ${
                !insufficientBalance
                  ? 'bg-[#D4AF37] text-[#0A110E] hover:bg-[#E5C158] cursor-pointer'
                  : 'border border-white/10 bg-white/5 text-[#73857C] cursor-not-allowed'
              }`}
            >
              {insufficientBalance ? <Lock className="h-3.5 w-3.5" /> : <Bot className="h-4 w-4" />}
              {user ? enCopy.lobby.playBot : 'Login to Play'}
            </button>
          </div>
        </div>

        {user && insufficientBalance && (
          <div
            role="alert"
            data-testid="lobby-insufficient-balance-banner"
            className="mt-4 flex flex-wrap items-center justify-between gap-4 rounded-xl border border-[#F59E0B]/45 bg-[#F59E0B]/10 p-4"
          >
            <div className="flex items-start gap-3 min-w-0">
              <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-[#F59E0B]" />
              <div className="min-w-0">
                <p className="font-display text-sm font-bold text-[#FDE68A]">
                  {enCopy.lobby.insufficientBalance} for {activeTier.toLocaleString()} ETB Tier
                </p>
                <p className="mt-0.5 text-xs text-[#E5ECE8]/90 tabular-nums">
                  Your current balance is{' '}
                  <span className="font-mono font-semibold text-[#F3F6F4]">
                    {user.balanceETB.toLocaleString('en-US', { maximumFractionDigits: 2 })} ETB
                  </span>
                  . Deposit at least{' '}
                  <span className="font-mono font-semibold text-[#FDE68A]">
                    {balanceShortfallETB.toLocaleString('en-US', { maximumFractionDigits: 2 })} ETB
                  </span>{' '}
                  more to send Play Requests.
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={onOpenWalletDeposit}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[#D4AF37] px-4 py-2 text-xs font-semibold text-[#0A110E] hover:bg-[#E5C158] transition-colors cursor-pointer whitespace-nowrap shrink-0"
            >
              <Wallet className="h-3.5 w-3.5" />
              Deposit
            </button>
          </div>
        )}

        {safeOnlineInTier.length === 0 ? (
          <div className="py-10 text-center text-sm text-[#8E9F96]">
            No other online players in this tier with ≥ {activeTier.toLocaleString()} ETB yet — challenge Addis Club Bot or invite a friend!
          </div>
        ) : (
          <div className="mt-5 grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-3">
            {safeOnlineInTier.map((opponent) => {
              const alreadySent = safeSentChallengeIds.has(opponent.id);
              const oppCanAfford = opponent.isBot || opponent.balanceETB >= activeTier;
              const disabled = user ? insufficientBalance || !oppCanAfford || alreadySent : false;

              return (
                <div
                  key={opponent.id}
                  className={`flex flex-wrap items-center justify-between gap-3 rounded-xl border bg-[#0E1814] p-4 ${
                    insufficientBalance ? 'border-[#F59E0B]/25' : 'border-white/10'
                  }`}
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      {opponent.isBot ? (
                        <Bot className="h-4 w-4 text-[#D4AF37] shrink-0" />
                      ) : (
                        <UserCheck className="h-4 w-4 text-[#4ADE80] shrink-0" />
                      )}
                      <p className="truncate font-display text-sm font-semibold text-[#F3F6F4]">
                        {opponent.displayName}
                      </p>
                    </div>
                    <p className="mt-1 truncate font-mono text-xs text-[#8E9F96] tabular-nums">
                      {opponent.handle} · {opponent.wins} wins ·{' '}
                      {opponent.isBot ? 'Instant Sparring' : `${opponent.balanceETB.toLocaleString()} ETB`}
                    </p>
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      type="button"
                      disabled={disabled}
                      title={
                        insufficientBalance
                          ? `Insufficient balance (${user?.balanceETB.toLocaleString()} ETB) for ${activeTier.toLocaleString()} ETB stake`
                          : !oppCanAfford
                            ? 'Opponent balance is below this stake tier'
                            : undefined
                      }
                      onClick={() => {
                        if (!user) {
                          onOpenAuth('login');
                          return;
                        }
                        if (opponent.isBot) {
                          onPlayBot(activeTier);
                        } else {
                          onSendChallenge(opponent.id, activeTier);
                        }
                      }}
                      className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-2 text-xs font-semibold transition-colors whitespace-nowrap shrink-0 ${
                        alreadySent
                          ? 'border border-[#D4AF37]/40 bg-[#D4AF37]/10 text-[#D4AF37] cursor-default'
                          : disabled
                            ? 'border border-white/10 bg-white/5 text-[#73857C] cursor-not-allowed'
                            : 'bg-[#1C3328] text-[#F3F6F4] hover:bg-[#D4AF37] hover:text-[#0A110E] cursor-pointer'
                      }`}
                    >
                      {alreadySent ? (
                        <>
                          <Send className="h-3.5 w-3.5" />
                          {enCopy.lobby.requestSent}
                        </>
                      ) : insufficientBalance ? (
                        <>
                          <Lock className="h-3.5 w-3.5" />
                          {opponent.isBot ? 'Play Now' : 'Play Request'}
                        </>
                      ) : (
                        <>
                          <Swords className="h-3.5 w-3.5" />
                          {opponent.isBot ? 'Play Now' : 'Play Request'}
                        </>
                      )}
                    </button>

                    {insufficientBalance && !alreadySent && (
                      <button
                        type="button"
                        onClick={onOpenWalletDeposit}
                        className="inline-flex items-center gap-1 rounded-lg bg-[#D4AF37] px-3 py-2 text-xs font-semibold text-[#0A110E] hover:bg-[#E5C158] transition-colors cursor-pointer whitespace-nowrap shrink-0"
                      >
                        <Wallet className="h-3.5 w-3.5" />
                        Deposit
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </section>
  );
}
