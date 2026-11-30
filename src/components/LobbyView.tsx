import { Swords, Bot, UserCheck, Send, Check, X, LogIn, UserPlus } from 'lucide-react';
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

            return (
              <button
                key={tier}
                type="button"
                onClick={() => onSelectTier(tier)}
                className={`flex flex-col items-start rounded-xl border p-4 text-left transition-colors cursor-pointer ${
                  isSelected
                    ? 'border-[#D4AF37] bg-[#182922]'
                    : 'border-white/10 bg-[#13201A] hover:border-white/25'
                }`}
              >
                <span className="font-mono text-lg font-bold text-[#F3F6F4] tabular-nums">
                  {tier.toLocaleString()} ETB
                </span>
                <span className="mt-1 font-mono text-xs text-[#D4AF37] tabular-nums">
                  Win {tierWin.toLocaleString()} ETB
                </span>
                <span className="mt-2 text-xs text-[#8E9F96] tabular-nums">
                  {onlineCount} online
                </span>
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
            {user && !canAffordTier && (
              <button
                type="button"
                onClick={onOpenWalletDeposit}
                className="rounded-lg border border-[#D4AF37]/50 bg-[#D4AF37]/10 px-4 py-2 text-xs font-semibold text-[#D4AF37] hover:bg-[#D4AF37]/20 transition-colors cursor-pointer whitespace-nowrap shrink-0"
              >
                Top Up Balance
              </button>
            )}
            <button
              type="button"
              disabled={user ? !canAffordTier : false}
              onClick={() => (user ? onPlayBot(activeTier) : onOpenAuth('login'))}
              className={`inline-flex items-center gap-2 rounded-lg px-4 py-2 text-xs font-semibold transition-colors whitespace-nowrap shrink-0 ${
                !user || canAffordTier
                  ? 'bg-[#D4AF37] text-[#0A110E] hover:bg-[#E5C158] cursor-pointer'
                  : 'bg-white/5 text-[#73857C] cursor-not-allowed'
              }`}
            >
              <Bot className="h-4 w-4" />
              {user ? enCopy.lobby.playBot : 'Login to Play'}
            </button>
          </div>
        </div>

        {safeOnlineInTier.length === 0 ? (
          <div className="py-10 text-center text-sm text-[#8E9F96]">
            No other online players in this tier with ≥ {activeTier.toLocaleString()} ETB yet — challenge Addis Club Bot or invite a friend!
          </div>
        ) : (
          <div className="mt-5 grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-3">
            {safeOnlineInTier.map((opponent) => {
              const alreadySent = safeSentChallengeIds.has(opponent.id);
              const oppCanAfford = opponent.isBot || opponent.balanceETB >= activeTier;
              const disabled = user ? !canAffordTier || !oppCanAfford || alreadySent : false;

              return (
                <div
                  key={opponent.id}
                  className="flex items-center justify-between gap-4 rounded-xl border border-white/10 bg-[#0E1814] p-4"
                >
                  <div className="min-w-0">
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

                  <button
                    type="button"
                    disabled={disabled}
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
                    className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-2 text-xs font-semibold transition-colors whitespace-nowrap shrink-0 ${
                      alreadySent
                        ? 'border border-[#D4AF37]/40 bg-[#D4AF37]/10 text-[#D4AF37] cursor-default'
                        : disabled
                          ? 'bg-white/5 text-[#73857C] cursor-not-allowed'
                          : 'bg-[#1C3328] text-[#F3F6F4] hover:bg-[#D4AF37] hover:text-[#0A110E] cursor-pointer'
                    }`}
                  >
                    {alreadySent ? (
                      <>
                        <Send className="h-3.5 w-3.5" />
                        {enCopy.lobby.requestSent}
                      </>
                    ) : (
                      <>
                        <Swords className="h-3.5 w-3.5" />
                        {opponent.isBot ? 'Play Now' : 'Play Request'}
                      </>
                    )}
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </section>
  );
}
