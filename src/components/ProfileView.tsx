import { useEffect, useState } from 'react';
import { ArrowLeft, LogIn, LogOut } from 'lucide-react';
import { useI18n } from '../i18n/LanguageContext';
import type { UserProfile } from '../shared/types';
import { MatchStats } from './MatchStats';
import { PayoutAccountsPanel } from './PayoutAccountsPanel';

interface ProfileViewProps {
  user: UserProfile | null;
  authToken: string | null;
  favoriteIds?: Set<string>;
  onToggleFavorite?: (target: {
    userId: string;
    displayName: string;
    handle: string;
    telegramUsername?: string;
  }) => void;
  onUpdateProfileName: (name: string) => void;
  onUserUpdated: (user: UserProfile) => void;
  onLogout: () => void;
  onBackToLobby: () => void;
  onRequireAuth: () => void;
}

export function ProfileView({
  user,
  authToken,
  favoriteIds,
  onToggleFavorite,
  onUpdateProfileName,
  onUserUpdated,
  onLogout,
  onBackToLobby,
  onRequireAuth,
}: ProfileViewProps) {
  const { copy } = useI18n();
  const [nameInput, setNameInput] = useState(user?.displayName ?? '');

  useEffect(() => {
    setNameInput(user?.displayName ?? '');
  }, [user?.displayName]);

  if (!user || (!authToken && user.authProvider !== 'google')) {
    return (
      <section className="mx-auto max-w-[600px] space-y-4 px-4 sm:px-6 py-12 sm:py-16">
        <div>
          <button
            type="button"
            onClick={onBackToLobby}
            className="inline-flex items-center gap-1.5 rounded-lg border border-white/15 bg-[#13201A] px-4 py-2 text-xs font-semibold text-[#E5ECE8] hover:border-white/30 transition-colors cursor-pointer whitespace-nowrap shrink-0"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            {copy.profile.backToLobby}
          </button>
        </div>
        <div className="rounded-2xl border border-white/10 bg-[#13201A] p-8 text-center">
          <h1 className="font-display text-2xl font-bold text-[#F3F6F4]">{copy.profile.title}</h1>
          <p className="mt-2 text-sm text-[#A3B3AA]">{copy.profile.signInPrompt}</p>
          <button
            type="button"
            onClick={onRequireAuth}
            className="mt-6 inline-flex items-center gap-2 rounded-lg bg-[#D4AF37] px-5 py-2.5 text-sm font-semibold text-[#0A110E] hover:bg-[#E5C158] transition-colors cursor-pointer"
          >
            <LogIn className="h-4 w-4" />
            {copy.profile.loginOrRegister}
          </button>
        </div>
      </section>
    );
  }

  return (
    <section className="mx-auto max-w-[1100px] space-y-6 px-4 sm:px-6 py-6 sm:py-8">
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-white/10 pb-5">
        <div className="min-w-0">
          <h1 className="font-display text-2xl font-bold text-[#F3F6F4] sm:text-3xl">
            {copy.profile.title}
          </h1>
          <p className="mt-1 text-xs text-[#8E9F96] break-words">
            {copy.profile.signedInAs}{' '}
            <span className="font-mono font-semibold text-[#E5ECE8]">
              {user.phoneNumber ?? user.handle}
            </span>{' '}
            · {user.displayName} ({user.handle})
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <button
            type="button"
            onClick={onBackToLobby}
            data-testid="profile-back-to-lobby"
            className="inline-flex items-center gap-1.5 rounded-lg border border-white/15 bg-[#13201A] px-4 py-2 text-xs font-semibold text-[#E5ECE8] hover:border-[#D4AF37]/50 hover:text-[#D4AF37] transition-colors cursor-pointer whitespace-nowrap shrink-0"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            {copy.profile.backToLobby}
          </button>
          <button
            type="button"
            onClick={onLogout}
            data-testid="profile-sign-out"
            className="inline-flex items-center gap-1.5 rounded-lg border border-[#DC2626]/35 bg-[#DC2626]/10 px-4 py-2 text-xs font-semibold text-[#FCA5A5] hover:bg-[#DC2626]/20 transition-colors cursor-pointer whitespace-nowrap shrink-0"
          >
            <LogOut className="h-3.5 w-3.5" />
            {copy.profile.signOut}
          </button>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-6 rounded-2xl border border-white/10 bg-[#13201A] p-5 sm:p-6 lg:grid-cols-12 lg:items-center">
        <div className="space-y-2 lg:col-span-6">
          <label
            htmlFor="profile-username-input"
            className="block text-xs font-semibold text-[#CBD5CF]"
          >
            {copy.profile.usernameLabel}
          </label>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              onUpdateProfileName(nameInput);
            }}
            className="flex flex-wrap sm:flex-nowrap items-center gap-2"
          >
            <input
              id="profile-username-input"
              type="text"
              value={nameInput}
              onChange={(e) => setNameInput(e.target.value)}
              maxLength={28}
              aria-label={copy.profile.usernameLabel}
              className="min-w-0 flex-1 rounded-lg border border-white/15 bg-[#0E1814] px-3.5 py-2 text-sm text-[#F3F6F4] focus:border-[#D4AF37] focus:outline-none"
            />
            <button
              type="submit"
              className="rounded-lg bg-[#D4AF37] px-4 py-2 text-xs font-semibold text-[#0A110E] hover:bg-[#E5C158] transition-colors cursor-pointer whitespace-nowrap shrink-0"
            >
              {copy.profile.saveUsername}
            </button>
          </form>
        </div>

        <div className="flex flex-wrap items-center gap-6 sm:gap-8 font-mono tabular-nums lg:col-span-6 lg:justify-end">
          <div>
            <span className="block text-xs text-[#8E9F96]">{copy.profile.availableBalance}</span>
            <span className="text-xl font-bold text-[#D4AF37]">
              {(user.balanceETB ?? 0).toLocaleString('en-US', { maximumFractionDigits: 2 })} ETB
            </span>
          </div>
          <div>
            <span className="block text-xs text-[#8E9F96]">{copy.profile.inMatchEscrow}</span>
            <span className="text-lg font-semibold text-[#E5ECE8]">
              {(user.lockedStakeETB ?? 0).toLocaleString()} ETB
            </span>
          </div>
          {(user.lockedWithdrawalETB ?? 0) > 0 && (
            <div>
              <span className="block text-xs text-[#8E9F96]">{copy.profile.pendingWithdrawals}</span>
              <span className="text-lg font-semibold text-[#FDE047]">
                {(user.lockedWithdrawalETB ?? 0).toLocaleString()} ETB
              </span>
            </div>
          )}
        </div>
      </div>

      <PayoutAccountsPanel user={user} authToken={authToken} onUserUpdated={onUserUpdated} />

      <MatchStats
        user={user}
        authToken={authToken}
        variant="full"
        favoriteIds={favoriteIds}
        onToggleFavorite={onToggleFavorite}
      />
    </section>
  );
}
