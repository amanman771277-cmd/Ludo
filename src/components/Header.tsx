import { useEffect, useRef, useState } from 'react';
import {
  Eye,
  EyeOff,
  Globe,
  LogIn,
  LogOut,
  MoreVertical,
  ScrollText,
  Settings,
  Wallet,
} from 'lucide-react';
import { useI18n } from '../i18n/LanguageContext';
import type { UserProfile } from '../shared/types';

export type AppView = 'lobby' | 'arena' | 'wallet' | 'rules' | 'profile' | 'admin';

const BALANCE_VISIBILITY_STORAGE_KEY = 'addis_ludo_balance_hidden';

interface HeaderProps {
  activeView: AppView;
  onNavigate: (view: AppView) => void;
  user: UserProfile | null;
  isAdmin: boolean;
  hasActiveMatch: boolean;
  onQuickDeposit: () => void;
  onOpenLogin: () => void;
  onLogout: () => void;
}

export function Header({
  activeView,
  onNavigate,
  user,
  isAdmin,
  hasActiveMatch,
  onQuickDeposit,
  onOpenLogin,
  onLogout,
}: HeaderProps) {
  const { lang, setLang, copy } = useI18n();
  const [menuOpen, setMenuOpen] = useState(false);
  const menuContainerRef = useRef<HTMLDivElement | null>(null);
  const [balanceHidden, setBalanceHidden] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem(BALANCE_VISIBILITY_STORAGE_KEY) === 'true';
    } catch {
      return false;
    }
  });

  useEffect(() => {
    try {
      window.localStorage.setItem(BALANCE_VISIBILITY_STORAGE_KEY, String(balanceHidden));
    } catch {
      // Ignore storage failures in private/restricted environments
    }
  }, [balanceHidden]);

  useEffect(() => {
    if (!menuOpen) return;

    const handlePointerDown = (e: PointerEvent) => {
      if (
        menuContainerRef.current &&
        !menuContainerRef.current.contains(e.target as Node)
      ) {
        setMenuOpen(false);
      }
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setMenuOpen(false);
      }
    };

    document.addEventListener('pointerdown', handlePointerDown);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [menuOpen]);

  const primaryNavItems: Array<{ id: AppView; label: string }> = [
    { id: 'lobby', label: copy.nav.lobby },
    { id: 'arena', label: hasActiveMatch ? copy.nav.arenaLive : copy.nav.arena },
  ];

  const menuNavItems: Array<{
    id: AppView;
    label: string;
    badge: string;
    badgeTone: 'emerald' | 'gold';
    icon: typeof Wallet;
  }> = [
    {
      id: 'wallet',
      label: copy.nav.wallet,
      badge: copy.header.walletBadge,
      badgeTone: 'emerald',
      icon: Wallet,
    },
    {
      id: 'rules',
      label: copy.nav.rules,
      badge: copy.header.rulesBadge,
      badgeTone: 'gold',
      icon: ScrollText,
    },
    ...(isAdmin
      ? [
          {
            id: 'admin' as const,
            label: copy.nav.admin,
            badge: copy.header.adminBadge,
            badgeTone: 'gold' as const,
            icon: Settings,
          },
        ]
      : []),
  ];

  const balanceETB = user?.balanceETB ?? 0;
  const formattedBalance = balanceHidden
    ? '•••• ETB'
    : `${balanceETB.toLocaleString('en-US', { maximumFractionDigits: 2 })} ETB`;

  const isMenuRouteActive =
    activeView === 'wallet' || activeView === 'rules' || activeView === 'admin';

  const handleMenuNavigate = (view: AppView) => {
    setMenuOpen(false);
    onNavigate(view);
  };

  return (
    <header className="relative z-[100] md:sticky md:top-0 border-b border-white/10 bg-[#0A110E]/95 backdrop-blur-md">
      <div className="mx-auto flex max-w-[1380px] items-center justify-between gap-2 sm:gap-6 px-3 sm:px-6 py-3 sm:py-4">
        <button
          type="button"
          onClick={() => {
            setMenuOpen(false);
            onNavigate('profile');
          }}
          title={copy.header.openProfileTitle}
          aria-label={copy.header.openProfileTitle}
          data-testid="header-brand-profile-link"
          className={`font-display text-sm sm:text-lg font-bold tracking-tight transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
            activeView === 'profile'
              ? 'text-[#D4AF37]'
              : 'text-[#F3F6F4] hover:text-[#D4AF37]'
          }`}
        >
          <span className="sm:hidden">{copy.brandShort}</span>
          <span className="hidden sm:inline">{copy.brandName}</span>
        </button>

        <nav aria-label={copy.header.primaryNavLabel} className="hidden md:flex items-center gap-6">
          {primaryNavItems.map((item) => {
            const isActive = activeView === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => {
                  setMenuOpen(false);
                  onNavigate(item.id);
                }}
                className={`text-sm font-medium transition-colors whitespace-nowrap shrink-0 pb-0.5 cursor-pointer ${
                  isActive
                    ? 'text-[#D4AF37] border-b border-[#D4AF37]'
                    : 'text-[#A3B3AA] hover:text-[#F3F6F4]'
                }`}
              >
                {item.label}
              </button>
            );
          })}
        </nav>

        <div className="flex items-center gap-1.5 sm:gap-2.5 shrink-0">
          <div className="flex items-center gap-1 whitespace-nowrap shrink-0">
            <span className="hidden xl:inline text-xs text-[#8E9F96]">
              {copy.header.balanceLabel}:
            </span>
            <span
              data-testid="header-available-balance"
              className="font-mono text-xs sm:text-sm font-semibold text-[#E5ECE8] tabular-nums"
            >
              {formattedBalance}
            </span>
            <button
              type="button"
              onClick={() => setBalanceHidden((prev) => !prev)}
              aria-label={balanceHidden ? copy.header.showBalance : copy.header.hideBalance}
              aria-pressed={balanceHidden}
              data-testid="balance-visibility-toggle"
              className="inline-flex h-8 w-8 items-center justify-center rounded-md text-[#A3B3AA] hover:bg-white/10 hover:text-[#F3F6F4] transition-colors cursor-pointer"
            >
              {balanceHidden ? (
                <EyeOff className="h-3.5 w-3.5" />
              ) : (
                <Eye className="h-3.5 w-3.5" />
              )}
            </button>
          </div>

          <button
            type="button"
            onClick={() => {
              setMenuOpen(false);
              onQuickDeposit();
            }}
            className="rounded-lg bg-[#D4AF37] px-2.5 sm:px-4 py-1.5 sm:py-2 text-[11px] sm:text-xs font-semibold text-[#0A110E] hover:bg-[#E5C158] transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            {copy.header.depositCta}
          </button>

          {user ? (
            <button
              type="button"
              onClick={() => {
                setMenuOpen(false);
                onNavigate('profile');
              }}
              title={copy.header.viewProfileTitle}
              className={`hidden lg:inline max-w-[120px] truncate text-xs font-medium transition-colors cursor-pointer ${
                activeView === 'profile'
                  ? 'text-[#D4AF37]'
                  : 'text-[#CBD5CF] hover:text-[#D4AF37]'
              }`}
            >
              {user.displayName}
            </button>
          ) : (
            <button
              type="button"
              onClick={() => {
                setMenuOpen(false);
                onOpenLogin();
              }}
              className="inline-flex items-center gap-1 rounded-lg border border-[#D4AF37]/50 bg-[#13201A] px-2.5 sm:px-3.5 py-1.5 sm:py-2 text-[11px] sm:text-xs font-semibold text-[#F3F6F4] hover:border-[#D4AF37] hover:text-[#D4AF37] transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <LogIn className="h-3.5 w-3.5" />
              <span>{copy.header.loginCta}</span>
            </button>
          )}

          {/* Top-right vertical three-dot popover dropdown menu */}
          <div ref={menuContainerRef} className="relative shrink-0">
            <button
              type="button"
              onClick={() => setMenuOpen((prev) => !prev)}
              aria-label={copy.header.moreMenuLabel}
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              data-testid="header-more-menu-button"
              className={`inline-flex h-9 w-9 items-center justify-center rounded-lg border transition-colors cursor-pointer ${
                menuOpen || isMenuRouteActive
                  ? 'border-amber-500/40 bg-[#0B131F]/95 text-amber-400'
                  : 'border-white/15 bg-[#0B131F]/80 text-slate-200 hover:border-amber-500/30 hover:text-amber-400'
              }`}
            >
              <MoreVertical className="h-4 w-4" />
            </button>

            {menuOpen && (
              <div
                role="menu"
                aria-label={copy.header.moreViewsLabel}
                data-testid="header-more-menu-panel"
                className="absolute top-full right-0 z-[110] mt-1.5 w-60 max-w-[calc(100vw-1.5rem)] origin-top-right rounded-xl border border-amber-500/20 bg-[#0B131F]/95 p-1.5 shadow-2xl backdrop-blur-md transition-all duration-150 ease-out"
              >
                <div className="space-y-0.5">
                  {menuNavItems.map((item) => {
                    const Icon = item.icon;
                    const isActive = activeView === item.id;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        role="menuitem"
                        onClick={() => handleMenuNavigate(item.id)}
                        className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left text-xs font-medium transition-colors cursor-pointer whitespace-nowrap ${
                          isActive
                            ? 'bg-amber-500/15 text-amber-400'
                            : 'text-slate-200 hover:bg-amber-500/10 hover:text-amber-400'
                        }`}
                      >
                        <span className="flex items-center gap-2 min-w-0">
                          <Icon className="h-3.5 w-3.5 shrink-0" />
                          <span className="truncate">{item.label}</span>
                        </span>
                        <span
                          className={`rounded px-1.5 py-0.5 font-mono text-[10px] font-semibold shrink-0 ${
                            item.badgeTone === 'emerald'
                              ? 'bg-emerald-500/15 text-emerald-400'
                              : 'bg-amber-500/15 text-amber-400'
                          }`}
                        >
                          {item.badge}
                        </span>
                      </button>
                    );
                  })}

                  <div
                    data-testid="header-language-switcher"
                    className="mt-1 border-t border-white/10 pt-1.5 px-2 pb-1"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-slate-300">
                        <Globe className="h-3.5 w-3.5 text-amber-400 shrink-0" />
                        <span>{copy.header.languageLabel}</span>
                      </span>
                      <div className="inline-flex items-center gap-1 rounded-lg border border-white/10 bg-black/30 p-0.5">
                        <button
                          type="button"
                          role="menuitemradio"
                          aria-checked={lang === 'am'}
                          data-testid="header-lang-am"
                          onClick={() => setLang('am')}
                          className={`rounded-md px-2 py-1 text-[11px] font-semibold transition-colors cursor-pointer ${
                            lang === 'am'
                              ? 'bg-amber-500 text-[#0A110E]'
                              : 'text-slate-300 hover:text-white'
                          }`}
                        >
                          {copy.header.languageAm}
                        </button>
                        <button
                          type="button"
                          role="menuitemradio"
                          aria-checked={lang === 'en'}
                          data-testid="header-lang-en"
                          onClick={() => setLang('en')}
                          className={`rounded-md px-2 py-1 text-[11px] font-semibold transition-colors cursor-pointer ${
                            lang === 'en'
                              ? 'bg-amber-500 text-[#0A110E]'
                              : 'text-slate-300 hover:text-white'
                          }`}
                        >
                          {copy.header.languageEn}
                        </button>
                      </div>
                    </div>
                  </div>

                  {user && (
                    <div className="mt-1 border-t border-white/10 pt-1">
                      <button
                        type="button"
                        role="menuitem"
                        data-testid="header-menu-signout"
                        onClick={() => {
                          setMenuOpen(false);
                          onLogout();
                        }}
                        className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs font-medium text-[#FCA5A5] hover:bg-[#DC2626]/15 transition-colors cursor-pointer whitespace-nowrap"
                      >
                        <LogOut className="h-3.5 w-3.5 shrink-0" />
                        <span>{copy.header.signOut}</span>
                      </button>
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Compact mobile primary switch (Lobby / Arena) */}
      <div className="flex md:hidden items-center justify-around gap-2 border-t border-white/5 px-4 py-2">
        {primaryNavItems.map((item) => {
          const isActive = activeView === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => {
                setMenuOpen(false);
                onNavigate(item.id);
              }}
              className={`px-3 py-1 text-xs font-medium whitespace-nowrap shrink-0 cursor-pointer ${
                isActive ? 'text-[#D4AF37] border-b border-[#D4AF37]' : 'text-[#A3B3AA]'
              }`}
            >
              {item.label}
            </button>
          );
        })}
      </div>
    </header>
  );
}
