import { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Bot,
  Lock,
  LogIn,
  Search,
  Send,
  Star,
  Swords,
  UserCheck,
  UserPlus,
  Users,
  Wallet,
  X,
} from 'lucide-react';
import { useI18n } from '../i18n/LanguageContext';
import type {
  FavoritePlayerEntry,
  LudoTableRoom,
  PlayerCountOption,
  SystemConfig,
  UserProfile,
} from '../shared/types';
import type { AuthModalMode } from './AuthModal';
import { toSafeArray } from '../services/dbMappers';
import { calculateMatchEconomics, getCommissionPercent } from '../shared/feeCalculator';

export interface FavoritePlayerTarget {
  userId: string;
  displayName: string;
  handle: string;
  telegramUsername?: string;
}

interface LobbyViewProps {
  user: UserProfile | null;
  publicTier: number;
  selectedPlayerCount: PlayerCountOption;
  config: SystemConfig;
  onlineInTier: UserProfile[];
  allOnlinePlayers?: UserProfile[];
  tierCounts: Record<number, number>;
  sentChallengeIds: Set<string>;
  favoriteIds?: Set<string>;
  activeTable?: LudoTableRoom | null;
  publicTables?: LudoTableRoom[];
  onSelectTier: (tier: number) => void;
  onSelectPlayerCount: (count: PlayerCountOption) => void;
  onOpenAuth: (mode?: AuthModalMode) => void;
  onSendChallenge: (toUserId: string, stakeETB: number) => void;
  onPlayBot: (stakeETB: number, playerCount: PlayerCountOption) => void;
  onQuickJoinTable: (playerCount: PlayerCountOption, stakeETB: number) => void;
  onCreatePrivateTable: (playerCount: PlayerCountOption, stakeETB: number) => void;
  onInviteToTable: (tableId: string, targetUserId: string) => void;
  onLeaveTable: (tableId: string) => void;
  onOpenWalletDeposit: () => void;
  onToggleFavorite?: (target: FavoritePlayerTarget) => void;
  onSearchPlayers?: (query: string) => Promise<UserProfile[]>;
}

function isRealActiveHuman(p: UserProfile | null | undefined, currentUserId?: string): p is UserProfile {
  if (!p) return false;
  if (
    p.isBot ||
    p.isAdmin ||
    p.id === 'bot_club' ||
    p.id === 'addis_club_bot' ||
    p.id === 'usr_admin' ||
    p.handle?.toLowerCase() === '@club_sparring' ||
    p.status === 'suspended'
  ) {
    return false;
  }
  if (currentUserId && p.id === currentUserId) return false;
  return true;
}

export function LobbyView({
  user,
  publicTier,
  selectedPlayerCount,
  config,
  onlineInTier,
  allOnlinePlayers = [],
  tierCounts,
  sentChallengeIds,
  favoriteIds,
  activeTable = null,
  publicTables = [],
  onSelectTier,
  onSelectPlayerCount,
  onOpenAuth,
  onSendChallenge,
  onPlayBot,
  onQuickJoinTable,
  onCreatePrivateTable,
  onInviteToTable,
  onLeaveTable,
  onOpenWalletDeposit,
  onToggleFavorite,
  onSearchPlayers,
}: LobbyViewProps) {
  const { copy } = useI18n();
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState<UserProfile[]>([]);
  const [searching, setSearching] = useState(false);
  const [depositPromptTarget, setDepositPromptTarget] = useState<{
    displayName: string;
    stakeETB: number;
  } | null>(null);

  const safeStakeTiers = toSafeArray<number>(config?.stakeTiers);
  const safeOnlineInTier = useMemo(
    () =>
      toSafeArray<UserProfile>(onlineInTier).filter(
        (p) => isRealActiveHuman(p, user?.id) && p.online !== false
      ),
    [onlineInTier, user?.id]
  );

  const onlineById = useMemo(() => {
    const map = new Map<string, UserProfile>();
    for (const p of toSafeArray<UserProfile>(allOnlinePlayers)) {
      if (isRealActiveHuman(p, user?.id) && p.online === true) {
        map.set(p.id, p);
      }
    }
    for (const p of safeOnlineInTier) {
      if (p.online === true) {
        map.set(p.id, p);
      }
    }
    return map;
  }, [allOnlinePlayers, safeOnlineInTier, user?.id]);

  const safeFavorites = useMemo(
    () =>
      toSafeArray<FavoritePlayerEntry>(user?.favorites).filter(
        (f) => f && f.userId && f.userId !== user?.id && f.userId !== 'bot_club'
      ),
    [user?.favorites, user?.id]
  );

  const derivedFavoriteIds = useMemo(() => {
    if (favoriteIds instanceof Set) return favoriteIds;
    return new Set(safeFavorites.map((f) => f.userId));
  }, [favoriteIds, safeFavorites]);

  useEffect(() => {
    const clean = searchQuery.trim();
    if (!clean) {
      setSearchResults([]);
      setSearching(false);
      return;
    }

    const norm = clean.replace(/^@+/, '').toLowerCase();
    const immediateLocal = Array.from(onlineById.values()).filter(
      (p) =>
        p.displayName.toLowerCase().includes(norm) ||
        p.handle.replace(/^@+/, '').toLowerCase().includes(norm) ||
        (p.telegramUsername ? p.telegramUsername.toLowerCase().includes(norm) : false) ||
        (p.telegramId ? p.telegramId.toLowerCase().includes(norm) : false)
    );
    setSearchResults(immediateLocal);

    if (!onSearchPlayers) return;
    let cancelled = false;
    setSearching(true);
    const timer = setTimeout(() => {
      void onSearchPlayers(clean)
        .then((remote) => {
          if (cancelled) return;
          const merged = new Map<string, UserProfile>();
          for (const item of toSafeArray<UserProfile>(remote)) {
            if (!isRealActiveHuman(item, user?.id)) continue;
            const liveOverlay = onlineById.get(item.id);
            merged.set(item.id, {
              ...item,
              online: Boolean(liveOverlay || item.online === true),
              ...(liveOverlay ? { balanceETB: liveOverlay.balanceETB, currentTier: liveOverlay.currentTier } : {}),
            });
          }
          for (const localItem of immediateLocal) {
            if (!merged.has(localItem.id)) {
              merged.set(localItem.id, localItem);
            }
          }
          const sorted = Array.from(merged.values()).sort((a, b) => {
            if (Boolean(a.online) !== Boolean(b.online)) return a.online ? -1 : 1;
            return a.displayName.localeCompare(b.displayName);
          });
          setSearchResults(sorted);
        })
        .catch(() => {
          // Keep immediate local matches on transient network error
        })
        .finally(() => {
          if (!cancelled) setSearching(false);
        });
    }, 220);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [searchQuery, onlineById, onSearchPlayers, user?.id]);

  const safeTierCounts = tierCounts && typeof tierCounts === 'object' ? tierCounts : {};
  const safeSentChallengeIds =
    sentChallengeIds instanceof Set ? sentChallengeIds : new Set<string>();

  const activeTier = user ? user.currentTier : publicTier;
  const activeEconomics = calculateMatchEconomics(
    activeTier,
    config?.commissionRate,
    selectedPlayerCount
  );
  const { poolETB, commissionETB, winnerPayoutETB, commissionPercent } = activeEconomics;
  const canAffordTier = user ? user.balanceETB >= activeTier : true;
  const insufficientBalance = Boolean(user && !canAffordTier);
  const balanceShortfallETB = user
    ? Math.max(0, Math.round((activeTier - user.balanceETB) * 100) / 100)
    : 0;

  const isSearchActive = searchQuery.trim().length > 0;
  const safePublicTables = useMemo(
    () =>
      toSafeArray<LudoTableRoom>(publicTables).filter(
        (t) =>
          t &&
          t.status === 'waiting' &&
          (!activeTable || t.id !== activeTable.id)
      ),
    [publicTables, activeTable]
  );
  const isHostingOpenTable = Boolean(
    user &&
      activeTable &&
      activeTable.status === 'waiting' &&
      activeTable.hostUserId === user.id &&
      activeTable.seats.some((s) => s.userId === null)
  );

  const formatSecondaryHandle = (handle: string, telegramUsername?: string) => {
    const cleanHandle = handle?.trim() || '@player';
    if (telegramUsername) {
      const cleanTg = `@${telegramUsername.replace(/^@+/, '')}`;
      if (cleanTg.toLowerCase() !== cleanHandle.toLowerCase()) {
        return `${cleanTg} · ${cleanHandle}`;
      }
      return cleanTg;
    }
    return cleanHandle;
  };

  return (
    <section className="mx-auto max-w-[1380px] space-y-6 sm:space-y-8 px-4 sm:px-6 py-6 sm:py-8">
      <div className="relative overflow-hidden rounded-2xl border border-[#D4AF37]/25 bg-[#111D17]">
        <img
          src="/src/assets/images/lounge_emerald_felt_1795462615902.jpg"
          alt={copy.lobby.loungeImageAlt}
          referrerPolicy="no-referrer"
          className="absolute inset-0 h-full w-full object-cover opacity-35"
        />
        <div className="relative bg-gradient-to-r from-[#0A110E]/95 via-[#0A110E]/85 to-[#0A110E]/65 p-5 sm:p-8">
          <div className="grid grid-cols-1 gap-6 lg:grid-cols-12 lg:items-center">
            <div className={user ? 'lg:col-span-12' : 'lg:col-span-7'}>
              <h1 className="font-display text-2xl sm:text-4xl font-bold tracking-tight text-[#F3F6F4] text-balance">
                {copy.lobby.title}
              </h1>
              <p className="mt-2.5 max-w-2xl text-sm leading-relaxed text-[#CBD5CF]">
                {copy.lobby.subtitle}
              </p>
              <div className="mt-4 flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs text-[#A3B3AA] font-mono tabular-nums">
                <span>
                  {copy.lobby.minDeposit} {config.minDepositETB} ETB
                </span>
                <span aria-hidden="true">·</span>
                <span>
                  {copy.lobby.maxDeposit} {config.maxDepositETB.toLocaleString()} ETB
                </span>
                <span aria-hidden="true">·</span>
                <span>
                  {copy.lobby.platformCommission} {getCommissionPercent(config?.commissionRate)}%
                </span>
                <span aria-hidden="true">·</span>
                <span>{copy.lobby.cooldownBadge}</span>
              </div>
            </div>

            {!user && (
              <div className="rounded-xl border border-[#D4AF37]/25 bg-[#0A110E]/90 p-5 lg:col-span-5">
                <p className="font-display text-base font-bold text-[#F3F6F4]">
                  {copy.lobby.signInToJoin}
                </p>
                <p className="mt-1 text-xs leading-relaxed text-[#A3B3AA]">
                  {copy.lobby.signInToJoinHint}
                </p>
                <div className="mt-4 flex flex-wrap items-center gap-3">
                  <button
                    type="button"
                    onClick={() => onOpenAuth('login')}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-[#D4AF37] px-4 py-2 text-xs font-semibold text-[#0A110E] hover:bg-[#E5C158] transition-colors cursor-pointer whitespace-nowrap shrink-0"
                  >
                    <LogIn className="h-3.5 w-3.5" />
                    {copy.lobby.signIn}
                  </button>
                  <button
                    type="button"
                    onClick={() => onOpenAuth('register')}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-white/15 bg-white/5 px-4 py-2 text-xs font-semibold text-[#F3F6F4] hover:bg-white/10 transition-colors cursor-pointer whitespace-nowrap shrink-0"
                  >
                    <UserPlus className="h-3.5 w-3.5" />
                    {copy.lobby.registerAccount}
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

      <div className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex flex-wrap items-center gap-3">
            <h2 className="font-display text-lg font-semibold text-[#F3F6F4]">
              {copy.lobby.stakeTiersTitle}
            </h2>
            <div
              role="group"
              aria-label={copy.lobby.playerCountTitle}
              className="inline-flex items-center rounded-xl border border-white/10 bg-[#0E1814] p-1"
            >
              {([2, 3, 4] as const).map((count) => {
                const active = selectedPlayerCount === count;
                const label =
                  count === 2
                    ? copy.lobby.players2
                    : count === 3
                      ? copy.lobby.players3
                      : copy.lobby.players4;
                return (
                  <button
                    key={count}
                    type="button"
                    data-testid={`player-count-${count}`}
                    onClick={() => onSelectPlayerCount(count)}
                    className={`rounded-lg px-2.5 py-1.5 text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap ${
                      active
                        ? 'bg-[#D4AF37] text-[#0A110E]'
                        : 'text-[#A3B3AA] hover:text-[#F3F6F4]'
                    }`}
                  >
                    {label}
                  </button>
                );
              })}
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2 font-mono text-xs text-[#A3B3AA] tabular-nums">
            <span>
              {copy.lobby.poolLabel}: <strong className="text-[#F3F6F4]">{poolETB} ETB</strong>
            </span>
            <span aria-hidden="true">·</span>
            <span>
              {copy.lobby.commissionLabel} ({commissionPercent}%):{' '}
              <strong className="text-[#F3F6F4]">{commissionETB} ETB</strong>
            </span>
            <span aria-hidden="true">·</span>
            <span>
              {copy.lobby.payoutLabel}:{' '}
              <strong className="text-[#D4AF37]">{winnerPayoutETB} ETB</strong>
            </span>
          </div>
        </div>

        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 lg:grid-cols-5">
          {safeStakeTiers.map((tier) => {
            const isSelected = activeTier === tier;
            const tierWin = calculateMatchEconomics(
              tier,
              config?.commissionRate,
              selectedPlayerCount
            ).winnerPayoutETB;
            const onlineCount = safeTierCounts[tier] ?? 0;
            const tierAffordable = !user || user.balanceETB >= tier;

            return (
              <button
                key={tier}
                type="button"
                onClick={() => onSelectTier(tier)}
                className={`flex flex-col items-start rounded-xl border p-3.5 sm:p-4 text-left transition-colors cursor-pointer ${
                  isSelected
                    ? tierAffordable
                      ? 'border-[#D4AF37] bg-[#182922]'
                      : 'border-[#F59E0B] bg-[#1E1C13]'
                    : tierAffordable
                      ? 'border-white/10 bg-[#13201A] hover:border-white/25'
                      : 'border-white/10 bg-[#13201A]/85 hover:border-[#F59E0B]/45'
                }`}
              >
                <span className="font-mono text-base sm:text-lg font-bold text-[#F3F6F4] tabular-nums">
                  {tier.toLocaleString()} ETB
                </span>
                <span className="mt-1 font-mono text-xs text-[#D4AF37] tabular-nums">
                  {copy.lobby.winPrefix} {tierWin.toLocaleString()} ETB
                </span>
                <div className="mt-2 flex w-full flex-wrap items-center justify-between gap-1 text-xs tabular-nums">
                  <span className="text-[#8E9F96]">
                    {onlineCount} {copy.lobby.onlineSuffix}
                  </span>
                  {!tierAffordable && (
                    <span className="inline-flex items-center gap-1 font-mono text-[11px] font-medium text-[#FDE68A]">
                      <Lock className="h-3 w-3 shrink-0" />
                      {copy.lobby.lowBalance}
                    </span>
                  )}
                </div>
              </button>
            );
          })}
        </div>
      </div>

      {/* Active Waiting Table Room OR 3 & 4-Player Quick Join / Private Table Panel */}
      {(activeTable || selectedPlayerCount >= 3 || safePublicTables.length > 0) && (
        <div
          data-testid="lobby-multiplayer-tables"
          className="rounded-2xl border border-[#D4AF37]/30 bg-[#13201A] p-4 sm:p-6 space-y-4"
        >
          {activeTable ? (
            <div data-testid="active-waiting-table" className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/10 pb-3.5">
                <div>
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="font-display text-lg font-bold text-[#F3F6F4]">
                      {copy.lobby.waitingTableTitle}
                    </h2>
                    <span className="rounded-md border border-[#D4AF37]/40 bg-[#D4AF37]/15 px-2 py-0.5 font-mono text-[11px] font-semibold text-[#D4AF37]">
                      {activeTable.mode === 'private_table'
                        ? copy.lobby.privateTableBadge
                        : copy.lobby.publicTableBadge}
                    </span>
                    <span className="rounded-md border border-white/10 bg-[#0E1814] px-2 py-0.5 font-mono text-[11px] text-[#CBD5CF]">
                      {activeTable.playerCount} {copy.lobby.playersWord} ·{' '}
                      {activeTable.stakeETB.toLocaleString()} ETB
                    </span>
                  </div>
                  <p className="mt-1 text-xs text-[#A3B3AA]">
                    {copy.lobby.waitingForPlayersHint}
                  </p>
                </div>
                <button
                  type="button"
                  data-testid="leave-table-btn"
                  onClick={() => onLeaveTable(activeTable.id)}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-[#DC2626]/40 bg-[#DC2626]/15 px-3.5 py-2 text-xs font-semibold text-[#FCA5A5] hover:bg-[#DC2626]/25 transition-colors cursor-pointer whitespace-nowrap"
                >
                  <X className="h-3.5 w-3.5" />
                  {copy.lobby.leaveTableBtn}
                </button>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
                {activeTable.seats.map((seat) => {
                  const dotColor =
                    seat.color === 'red'
                      ? 'bg-[#EF233C]'
                      : seat.color === 'green'
                        ? 'bg-[#00A651]'
                        : seat.color === 'yellow'
                          ? 'bg-[#F5B700]'
                          : 'bg-[#0077E6]';
                  const seatLabel =
                    seat.color === 'red'
                      ? copy.arena.redLabel
                      : seat.color === 'green'
                        ? copy.arena.greenLabel
                        : seat.color === 'yellow'
                          ? copy.arena.yellowLabel
                          : copy.arena.blueLabel;

                  return (
                    <div
                      key={seat.color}
                      className={`rounded-xl border p-3.5 ${
                        seat.userId
                          ? 'border-[#4ADE80]/30 bg-[#0E1814]'
                          : 'border-dashed border-white/15 bg-[#0E1814]/50'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="inline-flex items-center gap-1.5 font-mono text-[11px] font-semibold text-[#CBD5CF]">
                          <span className={`h-2.5 w-2.5 rounded-full ${dotColor}`} />
                          {seatLabel}
                        </span>
                        <span className="font-mono text-[10px] text-[#8E9F96]">
                          {seat.userId ? copy.lobby.onlineBadge : copy.lobby.openSeatLabel}
                        </span>
                      </div>
                      <p className="mt-2 truncate font-display text-sm font-semibold text-[#F3F6F4]">
                        {seat.displayName ?? copy.lobby.openSeatLabel}
                      </p>
                      {seat.handle && (
                        <p className="truncate font-mono text-[11px] text-[#8E9F96]">
                          {seat.handle}
                        </p>
                      )}
                    </div>
                  );
                })}
              </div>

              {isHostingOpenTable && (
                <p className="text-xs text-[#D4AF37]">
                  {copy.lobby.searchInviteHint}
                </p>
              )}
            </div>
          ) : (
            <div className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-4">
                <div>
                  <h2 className="font-display text-lg font-semibold text-[#F3F6F4] flex items-center gap-2">
                    <Users className="h-5 w-5 text-[#D4AF37]" />
                    {copy.lobby.tablesPanelTitle}
                  </h2>
                  <p className="mt-0.5 text-xs text-[#A3B3AA]">
                    {copy.lobby.tablesPanelSubtitle}
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2.5">
                  <button
                    type="button"
                    data-testid="quick-join-table-btn"
                    onClick={() => {
                      if (!user) {
                        onOpenAuth('login');
                        return;
                      }
                      if (insufficientBalance) {
                        setDepositPromptTarget({
                          displayName: `${selectedPlayerCount} ${copy.lobby.playersWord} · ${copy.lobby.quickJoinBtn}`,
                          stakeETB: activeTier,
                        });
                        return;
                      }
                      onQuickJoinTable(selectedPlayerCount, activeTier);
                    }}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-[#D4AF37] px-4 py-2 text-xs font-semibold text-[#0A110E] hover:bg-[#E5C158] transition-colors cursor-pointer whitespace-nowrap"
                  >
                    <Users className="h-3.5 w-3.5" />
                    {copy.lobby.quickJoinBtn} ({selectedPlayerCount}P · {activeTier.toLocaleString()} ETB)
                  </button>

                  <button
                    type="button"
                    data-testid="create-private-table-btn"
                    onClick={() => {
                      if (!user) {
                        onOpenAuth('login');
                        return;
                      }
                      if (insufficientBalance) {
                        setDepositPromptTarget({
                          displayName: `${selectedPlayerCount} ${copy.lobby.playersWord} · ${copy.lobby.privateTableBadge}`,
                          stakeETB: activeTier,
                        });
                        return;
                      }
                      onCreatePrivateTable(selectedPlayerCount, activeTier);
                    }}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-[#D4AF37]/45 bg-[#182922] px-4 py-2 text-xs font-semibold text-[#F3F6F4] hover:bg-[#D4AF37] hover:text-[#0A110E] transition-colors cursor-pointer whitespace-nowrap"
                  >
                    <UserPlus className="h-3.5 w-3.5" />
                    {copy.lobby.createPrivateTableBtn} ({selectedPlayerCount}P)
                  </button>
                </div>
              </div>

              <div className="space-y-2.5 border-t border-white/10 pt-3.5">
                <p className="font-mono text-xs font-semibold text-[#CBD5CF]">
                  {copy.lobby.publicTablesTitle} ({safePublicTables.length})
                </p>
                {safePublicTables.length === 0 ? (
                  <p className="text-xs text-[#8E9F96]">{copy.lobby.noPublicTables}</p>
                ) : (
                  <div className="grid grid-cols-1 gap-3 md:grid-cols-2 lg:grid-cols-3">
                    {safePublicTables.map((tbl) => {
                      const filled = tbl.seats.filter((s) => Boolean(s.userId)).length;
                      const tblAffordable = !user || user.balanceETB >= tbl.stakeETB;
                      return (
                        <div
                          key={tbl.id}
                          className="flex items-center justify-between gap-3 rounded-xl border border-white/10 bg-[#0E1814] p-3.5"
                        >
                          <div className="min-w-0">
                            <p className="truncate font-display text-sm font-semibold text-[#F3F6F4]">
                              {tbl.playerCount} {copy.lobby.playersWord} · {tbl.stakeETB.toLocaleString()} ETB
                            </p>
                            <p className="mt-0.5 font-mono text-[11px] text-[#A3B3AA] tabular-nums">
                              {filled}/{tbl.playerCount} {copy.lobby.seatsFilledSuffix} ·{' '}
                              {tbl.seats
                                .filter((s) => s.displayName)
                                .map((s) => s.displayName)
                                .join(', ')}
                            </p>
                          </div>
                          <button
                            type="button"
                            onClick={() => {
                              if (!user) {
                                onOpenAuth('login');
                                return;
                              }
                              if (!tblAffordable) {
                                setDepositPromptTarget({
                                  displayName: `${tbl.playerCount} ${copy.lobby.playersWord}`,
                                  stakeETB: tbl.stakeETB,
                                });
                                return;
                              }
                              onQuickJoinTable(tbl.playerCount, tbl.stakeETB);
                            }}
                            className="inline-flex items-center gap-1.5 rounded-lg bg-[#1C3328] px-3 py-2 text-xs font-semibold text-[#F3F6F4] hover:bg-[#D4AF37] hover:text-[#0A110E] transition-colors cursor-pointer whitespace-nowrap shrink-0"
                          >
                            {copy.lobby.joinSeatBtn}
                          </button>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      )}

      {user && (
        <div
          data-testid="lobby-favorites-section"
          className="rounded-2xl border border-[#D4AF37]/20 bg-[#13201A] p-4 sm:p-5"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Star className="h-4 w-4 fill-[#D4AF37] text-[#D4AF37]" />
              <h2 className="font-display text-base font-semibold text-[#F3F6F4]">
                {copy.lobby.favoritesTitle}
              </h2>
              {safeFavorites.length > 0 && (
                <span className="font-mono text-xs text-[#8E9F96] tabular-nums">
                  ({safeFavorites.length})
                </span>
              )}
            </div>
          </div>

          {safeFavorites.length === 0 ? (
            <p className="mt-2 text-xs text-[#8E9F96]">{copy.lobby.favoritesEmptyHint}</p>
          ) : (
            <div className="mt-3.5 grid grid-cols-1 gap-3 md:grid-cols-2 lg:grid-cols-3">
              {safeFavorites.map((fav) => {
                const livePlayer = onlineById.get(fav.userId);
                const isOnline = Boolean(livePlayer);
                const alreadySent = safeSentChallengeIds.has(fav.userId);
                const oppCanAfford = livePlayer ? livePlayer.balanceETB >= activeTier : true;
                const challengeDisabled =
                  !isOnline || !oppCanAfford || alreadySent;

                return (
                  <div
                    key={fav.userId}
                    data-testid={`favorite-card-${fav.userId}`}
                    className={`flex items-center justify-between gap-3 rounded-xl border p-3.5 ${
                      isOnline
                        ? 'border-[#4ADE80]/30 bg-[#0E1814]'
                        : 'border-white/10 bg-[#0E1814]/65'
                    }`}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span
                          aria-hidden="true"
                          className={`h-2.5 w-2.5 shrink-0 rounded-full ${
                            isOnline ? 'bg-[#4ADE80]' : 'bg-[#64748B]'
                          }`}
                        />
                        <p className="truncate font-display text-sm font-semibold text-[#F3F6F4]">
                          {livePlayer?.displayName ?? fav.displayName}
                        </p>
                      </div>
                      <div className="mt-1 flex flex-wrap items-center gap-2 font-mono text-[11px]">
                        <span className="truncate text-[#8E9F96]">
                          {formatSecondaryHandle(
                            livePlayer?.handle ?? fav.handle,
                            livePlayer?.telegramUsername ?? fav.telegramUsername
                          )}
                        </span>
                        <span
                          className={`inline-flex items-center rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                            isOnline
                              ? 'bg-[#4ADE80]/15 text-[#4ADE80]'
                              : 'bg-white/5 text-[#8E9F96]'
                          }`}
                        >
                          {isOnline ? copy.lobby.onlineBadge : copy.lobby.offlineBadge}
                        </span>
                      </div>
                    </div>

                    <div className="flex items-center gap-1.5 shrink-0">
                      {isOnline && (() => {
                        const tableInvited = Boolean(
                          isHostingOpenTable && activeTable?.invitedUserIds.includes(fav.userId)
                        );
                        const tableAlreadySeated = Boolean(
                          isHostingOpenTable && activeTable?.seats.some((s) => s.userId === fav.userId)
                        );
                        const isInviteAction = isHostingOpenTable && activeTable;
                        const btnSent = isInviteAction ? (tableInvited || tableAlreadySeated) : alreadySent;
                        const btnDisabled = isInviteAction
                          ? !isOnline || btnSent || (livePlayer ? livePlayer.balanceETB < activeTable.stakeETB : false)
                          : challengeDisabled;

                        return (
                          <button
                            type="button"
                            disabled={btnDisabled}
                            title={
                              insufficientBalance
                                ? `${copy.lobby.insufficientBalance} (${user.balanceETB.toLocaleString()} ETB / ${activeTier.toLocaleString()} ETB)`
                                : !oppCanAfford
                                  ? copy.lobby.opponentBelowTier
                                  : undefined
                            }
                            onClick={() => {
                              if (isInviteAction && activeTable) {
                                onInviteToTable(activeTable.id, fav.userId);
                                return;
                              }
                              if (insufficientBalance) {
                                setDepositPromptTarget({
                                  displayName: livePlayer?.displayName ?? fav.displayName,
                                  stakeETB: activeTier,
                                });
                                return;
                              }
                              onSendChallenge(fav.userId, activeTier);
                            }}
                            className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-semibold transition-colors whitespace-nowrap shrink-0 ${
                              btnSent
                                ? 'border border-[#D4AF37]/40 bg-[#D4AF37]/10 text-[#D4AF37] cursor-default'
                                : btnDisabled
                                  ? 'border border-white/10 bg-white/5 text-[#73857C] cursor-not-allowed'
                                  : insufficientBalance
                                    ? 'border border-[#F59E0B]/45 bg-[#F59E0B]/10 text-[#FDE68A] hover:bg-[#F59E0B]/20 cursor-pointer'
                                    : 'bg-[#1C3328] text-[#F3F6F4] hover:bg-[#D4AF37] hover:text-[#0A110E] cursor-pointer'
                            }`}
                          >
                            {btnSent ? (
                              <>
                                <Send className="h-3.5 w-3.5" />
                                {isInviteAction ? copy.lobby.tableInviteSentBadge : copy.lobby.requestSent}
                              </>
                            ) : insufficientBalance && !isInviteAction ? (
                              <>
                                <Lock className="h-3.5 w-3.5" />
                                {copy.lobby.playRequest}
                              </>
                            ) : (
                              <>
                                <Swords className="h-3.5 w-3.5" />
                                {isInviteAction ? copy.lobby.inviteToTableBtn : copy.lobby.playRequest}
                              </>
                            )}
                          </button>
                        );
                      })()}

                      {onToggleFavorite && (
                        <button
                          type="button"
                          aria-label={copy.lobby.favoriteRemove}
                          title={copy.lobby.favoriteRemove}
                          onClick={() =>
                            onToggleFavorite({
                              userId: fav.userId,
                              displayName: livePlayer?.displayName ?? fav.displayName,
                              handle: livePlayer?.handle ?? fav.handle,
                              ...(livePlayer?.telegramUsername || fav.telegramUsername
                                ? { telegramUsername: livePlayer?.telegramUsername ?? fav.telegramUsername }
                                : {}),
                            })
                          }
                          className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-[#D4AF37]/35 bg-[#D4AF37]/10 text-[#D4AF37] hover:bg-[#D4AF37]/20 transition-colors cursor-pointer shrink-0"
                        >
                          <Star className="h-3.5 w-3.5 fill-[#D4AF37]" />
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      <div className="rounded-2xl border border-white/10 bg-[#13201A] p-4 sm:p-6">
        <div className="flex flex-wrap items-center justify-between gap-4 border-b border-white/10 pb-4">
          <div>
            <h2 className="font-display text-lg font-semibold text-[#F3F6F4]">
              {activeTier.toLocaleString()} ETB · {copy.lobby.playersOnlineTitle}
            </h2>
            <p className="mt-0.5 text-xs text-[#A3B3AA]">{copy.lobby.tierSubtitle}</p>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            {insufficientBalance && (
              <button
                type="button"
                onClick={onOpenWalletDeposit}
                className="inline-flex items-center gap-1.5 rounded-lg bg-[#D4AF37] px-4 py-2 text-xs font-semibold text-[#0A110E] hover:bg-[#E5C158] transition-colors cursor-pointer whitespace-nowrap shrink-0"
              >
                <Wallet className="h-3.5 w-3.5" />
                {copy.lobby.depositCta}
              </button>
            )}
            <button
              type="button"
              data-testid="lobby-play-bot-button"
              onClick={() => (user ? onPlayBot(0, selectedPlayerCount) : onOpenAuth('login'))}
              className="inline-flex items-center gap-2 rounded-lg bg-[#D4AF37] px-4 py-2 text-xs font-semibold text-[#0A110E] hover:bg-[#E5C158] transition-colors cursor-pointer whitespace-nowrap shrink-0"
            >
              <Bot className="h-4 w-4" />
              {user
                ? selectedPlayerCount >= 3
                  ? `${selectedPlayerCount}P · ${copy.lobby.playBotsFreeMulti}`
                  : copy.lobby.playBot
                : copy.lobby.loginToPlay}
            </button>
          </div>
        </div>

        {/* Player Search Bar directly above Online Players */}
        <div className="mt-4 flex items-center gap-2">
          <div className="relative flex-1">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[#8E9F96]" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder={copy.lobby.searchPlayersPlaceholder}
              aria-label={copy.lobby.searchPlayersPlaceholder}
              data-testid="lobby-player-search-input"
              className="w-full rounded-xl border border-white/15 bg-[#0E1814] py-2.5 pl-9 pr-9 text-sm text-[#F3F6F4] placeholder:text-[#73857C] focus:border-[#D4AF37] focus:outline-none"
            />
            {isSearchActive && (
              <button
                type="button"
                aria-label={copy.lobby.clearSearch}
                onClick={() => setSearchQuery('')}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded-md p-1 text-[#8E9F96] hover:bg-white/10 hover:text-[#F3F6F4] cursor-pointer"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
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
                  {copy.lobby.insufficientBalance} · {activeTier.toLocaleString()} ETB{' '}
                  {copy.lobby.insufficientForTierSuffix}
                </p>
                <p className="mt-0.5 text-xs text-[#E5ECE8]/90 tabular-nums">
                  {copy.lobby.yourBalanceIs}{' '}
                  <span className="font-mono font-semibold text-[#F3F6F4]">
                    {user.balanceETB.toLocaleString('en-US', { maximumFractionDigits: 2 })} ETB
                  </span>
                  . {copy.lobby.insufficientShortfallTitle}{' '}
                  <span className="font-mono font-semibold text-[#FDE68A]">
                    {balanceShortfallETB.toLocaleString('en-US', { maximumFractionDigits: 2 })} ETB
                  </span>{' '}
                  {copy.lobby.depositMoreToSend}
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={onOpenWalletDeposit}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[#D4AF37] px-4 py-2 text-xs font-semibold text-[#0A110E] hover:bg-[#E5C158] transition-colors cursor-pointer whitespace-nowrap shrink-0"
            >
              <Wallet className="h-3.5 w-3.5" />
              {copy.lobby.depositCta}
            </button>
          </div>
        )}

        {isSearchActive ? (
          <div className="mt-5 space-y-3" data-testid="lobby-search-results">
            <div className="flex items-center justify-between text-xs text-[#A3B3AA]">
              <span>
                {copy.lobby.searchResultsTitle} ({searchResults.length})
              </span>
              {searching && <span className="font-mono">{copy.lobby.searchingPlayers}</span>}
            </div>

            {searchResults.length === 0 ? (
              <div className="py-8 text-center text-sm text-[#8E9F96]">
                {searching
                  ? copy.lobby.searchingPlayers
                  : `${copy.lobby.noSearchMatches} "${searchQuery.trim()}"`}
              </div>
            ) : (
              <div className="grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-3">
                {searchResults.map((player) => {
                  const isOnline = Boolean(player.online);
                  const alreadySent = safeSentChallengeIds.has(player.id);
                  const oppCanAfford = player.balanceETB >= activeTier;
                  const disabled =
                    !isOnline || (user ? !oppCanAfford || alreadySent : false);
                  const isFavorite = derivedFavoriteIds.has(player.id);

                  return (
                    <div
                      key={player.id}
                      className={`flex flex-wrap items-center justify-between gap-3 rounded-xl border bg-[#0E1814] p-4 ${
                        isOnline ? 'border-[#4ADE80]/30' : 'border-white/10 opacity-85'
                      }`}
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <span
                            aria-hidden="true"
                            className={`h-2.5 w-2.5 shrink-0 rounded-full ${
                              isOnline ? 'bg-[#4ADE80]' : 'bg-[#64748B]'
                            }`}
                          />
                          <p className="truncate font-display text-sm font-semibold text-[#F3F6F4]">
                            {player.displayName}
                          </p>
                        </div>
                        <div className="mt-1 flex flex-wrap items-center gap-2 font-mono text-xs">
                          <span className="truncate text-[#8E9F96]">
                            {formatSecondaryHandle(player.handle, player.telegramUsername)}
                          </span>
                          <span
                            className={`inline-flex items-center rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                              isOnline
                                ? 'bg-[#4ADE80]/15 text-[#4ADE80]'
                                : 'bg-white/5 text-[#8E9F96]'
                            }`}
                          >
                            {isOnline ? copy.lobby.onlineBadge : copy.lobby.offlineBadge}
                          </span>
                        </div>
                      </div>

                      <div className="flex items-center gap-2 shrink-0">
                        {isOnline && (() => {
                          const tableInvited = Boolean(
                            isHostingOpenTable && activeTable?.invitedUserIds.includes(player.id)
                          );
                          const tableSeated = Boolean(
                            isHostingOpenTable && activeTable?.seats.some((s) => s.userId === player.id)
                          );
                          const isInviteAction = isHostingOpenTable && activeTable;
                          const btnSent = isInviteAction ? (tableInvited || tableSeated) : alreadySent;
                          const btnDisabled = isInviteAction
                            ? !isOnline || btnSent || player.balanceETB < activeTable.stakeETB
                            : disabled;

                          return (
                            <button
                              type="button"
                              disabled={btnDisabled}
                              title={
                                insufficientBalance
                                  ? `${copy.lobby.insufficientBalance} (${user?.balanceETB.toLocaleString()} ETB / ${activeTier.toLocaleString()} ETB)`
                                  : !oppCanAfford
                                    ? copy.lobby.opponentBelowTier
                                    : undefined
                              }
                              onClick={() => {
                                if (!user) {
                                  onOpenAuth('login');
                                  return;
                                }
                                if (isInviteAction && activeTable) {
                                  onInviteToTable(activeTable.id, player.id);
                                  return;
                                }
                                if (insufficientBalance) {
                                  setDepositPromptTarget({
                                    displayName: player.displayName,
                                    stakeETB: activeTier,
                                  });
                                  return;
                                }
                                onSendChallenge(player.id, activeTier);
                              }}
                              className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-2 text-xs font-semibold transition-colors whitespace-nowrap shrink-0 ${
                                btnSent
                                  ? 'border border-[#D4AF37]/40 bg-[#D4AF37]/10 text-[#D4AF37] cursor-default'
                                  : btnDisabled
                                    ? 'border border-white/10 bg-white/5 text-[#73857C] cursor-not-allowed'
                                    : insufficientBalance && !isInviteAction
                                      ? 'border border-[#F59E0B]/45 bg-[#F59E0B]/10 text-[#FDE68A] hover:bg-[#F59E0B]/20 cursor-pointer'
                                      : 'bg-[#1C3328] text-[#F3F6F4] hover:bg-[#D4AF37] hover:text-[#0A110E] cursor-pointer'
                              }`}
                            >
                              {btnSent ? (
                                <>
                                  <Send className="h-3.5 w-3.5" />
                                  {isInviteAction ? copy.lobby.tableInviteSentBadge : copy.lobby.requestSent}
                                </>
                              ) : insufficientBalance && !isInviteAction ? (
                                <>
                                  <Lock className="h-3.5 w-3.5" />
                                  {copy.lobby.playRequest}
                                </>
                              ) : (
                                <>
                                  <Swords className="h-3.5 w-3.5" />
                                  {isInviteAction ? copy.lobby.inviteToTableBtn : copy.lobby.playRequest}
                                </>
                              )}
                            </button>
                          );
                        })()}

                        {onToggleFavorite && (
                          <button
                            type="button"
                            aria-label={isFavorite ? copy.lobby.favoriteRemove : copy.lobby.favoriteAdd}
                            title={isFavorite ? copy.lobby.favoriteRemove : copy.lobby.favoriteAdd}
                            onClick={() => {
                              if (!user) {
                                onOpenAuth('login');
                                return;
                              }
                              onToggleFavorite({
                                userId: player.id,
                                displayName: player.displayName,
                                handle: player.handle,
                                ...(player.telegramUsername
                                  ? { telegramUsername: player.telegramUsername }
                                  : {}),
                              });
                            }}
                            className={`inline-flex h-8 w-8 items-center justify-center rounded-lg border transition-colors cursor-pointer shrink-0 ${
                              isFavorite
                                ? 'border-[#D4AF37]/45 bg-[#D4AF37]/15 text-[#D4AF37]'
                                : 'border-white/15 bg-white/5 text-[#8E9F96] hover:border-[#D4AF37]/40 hover:text-[#D4AF37]'
                            }`}
                          >
                            <Star className={`h-3.5 w-3.5 ${isFavorite ? 'fill-[#D4AF37]' : ''}`} />
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        ) : safeOnlineInTier.length === 0 ? (
          <div className="py-10 text-center text-sm text-[#8E9F96]">
            {copy.lobby.emptyTierPrefix} {activeTier.toLocaleString()} ETB{' '}
            {copy.lobby.emptyTierSuffix}
          </div>
        ) : (
          <div className="mt-5 grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-3">
            {safeOnlineInTier.map((opponent) => {
              const alreadySent = safeSentChallengeIds.has(opponent.id);
              const oppCanAfford = opponent.balanceETB >= activeTier;
              const disabled = user ? !oppCanAfford || alreadySent : false;
              const isFavorite = derivedFavoriteIds.has(opponent.id);

              return (
                <div
                  key={opponent.id}
                  className={`flex flex-wrap items-center justify-between gap-3 rounded-xl border bg-[#0E1814] p-4 ${
                    insufficientBalance ? 'border-[#F59E0B]/25' : 'border-white/10'
                  }`}
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <UserCheck className="h-4 w-4 text-[#4ADE80] shrink-0" />
                      <p className="truncate font-display text-sm font-semibold text-[#F3F6F4]">
                        {opponent.displayName}
                      </p>
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-2 font-mono text-xs text-[#8E9F96] tabular-nums">
                      <span className="truncate">
                        {formatSecondaryHandle(opponent.handle, opponent.telegramUsername)}
                      </span>
                      <span className="inline-flex items-center gap-1 rounded bg-[#4ADE80]/15 px-1.5 py-0.5 text-[10px] font-semibold text-[#4ADE80]">
                        <span className="h-1.5 w-1.5 rounded-full bg-[#4ADE80]" />
                        {copy.lobby.onlineBadge}
                      </span>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2 shrink-0">
                    {onToggleFavorite && (
                      <button
                        type="button"
                        aria-label={isFavorite ? copy.lobby.favoriteRemove : copy.lobby.favoriteAdd}
                        title={isFavorite ? copy.lobby.favoriteRemove : copy.lobby.favoriteAdd}
                        onClick={() => {
                          if (!user) {
                            onOpenAuth('login');
                            return;
                          }
                          onToggleFavorite({
                            userId: opponent.id,
                            displayName: opponent.displayName,
                            handle: opponent.handle,
                            ...(opponent.telegramUsername
                              ? { telegramUsername: opponent.telegramUsername }
                              : {}),
                          });
                        }}
                        className={`inline-flex h-8 w-8 items-center justify-center rounded-lg border transition-colors cursor-pointer shrink-0 ${
                          isFavorite
                            ? 'border-[#D4AF37]/45 bg-[#D4AF37]/15 text-[#D4AF37]'
                            : 'border-white/15 bg-white/5 text-[#8E9F96] hover:border-[#D4AF37]/40 hover:text-[#D4AF37]'
                        }`}
                      >
                        <Star className={`h-3.5 w-3.5 ${isFavorite ? 'fill-[#D4AF37]' : ''}`} />
                      </button>
                    )}

                    {(() => {
                      const tableInvited = Boolean(
                        isHostingOpenTable && activeTable?.invitedUserIds.includes(opponent.id)
                      );
                      const tableSeated = Boolean(
                        isHostingOpenTable && activeTable?.seats.some((s) => s.userId === opponent.id)
                      );
                      const isInviteAction = isHostingOpenTable && activeTable;
                      const btnSent = isInviteAction ? (tableInvited || tableSeated) : alreadySent;
                      const btnDisabled = isInviteAction
                        ? btnSent || opponent.balanceETB < activeTable.stakeETB
                        : disabled;

                      return (
                        <button
                          type="button"
                          disabled={btnDisabled}
                          title={
                            insufficientBalance
                              ? `${copy.lobby.insufficientBalance} (${user?.balanceETB.toLocaleString()} ETB / ${activeTier.toLocaleString()} ETB)`
                              : !oppCanAfford
                                ? copy.lobby.opponentBelowTier
                                : undefined
                          }
                          onClick={() => {
                            if (!user) {
                              onOpenAuth('login');
                              return;
                            }
                            if (isInviteAction && activeTable) {
                              onInviteToTable(activeTable.id, opponent.id);
                              return;
                            }
                            if (insufficientBalance) {
                              setDepositPromptTarget({
                                displayName: opponent.displayName,
                                stakeETB: activeTier,
                              });
                              return;
                            }
                            onSendChallenge(opponent.id, activeTier);
                          }}
                          className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-2 text-xs font-semibold transition-colors whitespace-nowrap shrink-0 ${
                            btnSent
                              ? 'border border-[#D4AF37]/40 bg-[#D4AF37]/10 text-[#D4AF37] cursor-default'
                              : btnDisabled
                                ? 'border border-white/10 bg-white/5 text-[#73857C] cursor-not-allowed'
                                : insufficientBalance && !isInviteAction
                                  ? 'border border-[#F59E0B]/45 bg-[#F59E0B]/10 text-[#FDE68A] hover:bg-[#F59E0B]/20 cursor-pointer'
                                  : 'bg-[#1C3328] text-[#F3F6F4] hover:bg-[#D4AF37] hover:text-[#0A110E] cursor-pointer'
                          }`}
                        >
                          {btnSent ? (
                            <>
                              <Send className="h-3.5 w-3.5" />
                              {isInviteAction ? copy.lobby.tableInviteSentBadge : copy.lobby.requestSent}
                            </>
                          ) : insufficientBalance && !isInviteAction ? (
                            <>
                              <Lock className="h-3.5 w-3.5" />
                              {copy.lobby.playRequest}
                            </>
                          ) : (
                            <>
                              <Swords className="h-3.5 w-3.5" />
                              {isInviteAction ? copy.lobby.inviteToTableBtn : copy.lobby.playRequest}
                            </>
                          )}
                        </button>
                      );
                    })()}

                    {insufficientBalance && !alreadySent && (
                      <button
                        type="button"
                        onClick={onOpenWalletDeposit}
                        className="inline-flex items-center gap-1 rounded-lg bg-[#D4AF37] px-3 py-2 text-xs font-semibold text-[#0A110E] hover:bg-[#E5C158] transition-colors cursor-pointer whitespace-nowrap shrink-0"
                      >
                        <Wallet className="h-3.5 w-3.5" />
                        {copy.lobby.depositCta}
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {user && depositPromptTarget && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="deposit-prompt-title"
          data-testid="lobby-deposit-prompt-modal"
          className="fixed inset-0 z-[130] flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm"
        >
          <div className="w-full max-w-md rounded-2xl border border-[#D4AF37]/40 bg-[#0E1814] p-5 sm:p-6 shadow-2xl">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-[#F59E0B]/40 bg-[#F59E0B]/15 text-[#FDE68A]">
                  <Wallet className="h-5 w-5" />
                </div>
                <div>
                  <h3
                    id="deposit-prompt-title"
                    className="font-display text-base sm:text-lg font-bold text-[#F3F6F4]"
                  >
                    {copy.lobby.depositPromptTitle}
                  </h3>
                  <p className="text-xs text-[#A3B3AA]">{depositPromptTarget.displayName}</p>
                </div>
              </div>
              <button
                type="button"
                aria-label={copy.lobby.closePromptBtn}
                onClick={() => setDepositPromptTarget(null)}
                className="rounded-lg p-1.5 text-[#8E9F96] hover:bg-white/10 hover:text-[#F3F6F4] cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="mt-4 space-y-2 rounded-xl border border-white/10 bg-[#13201A] p-3.5 font-mono text-xs tabular-nums">
              <div className="flex items-center justify-between">
                <span className="text-[#8E9F96]">{copy.lobby.depositPromptRequiredLabel}</span>
                <span className="font-semibold text-[#F3F6F4]">
                  {depositPromptTarget.stakeETB.toLocaleString()} ETB
                </span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-[#8E9F96]">{copy.lobby.depositPromptBalanceLabel}</span>
                <span className="font-semibold text-[#FDE68A]">
                  {user.balanceETB.toLocaleString('en-US', { maximumFractionDigits: 2 })} ETB
                </span>
              </div>
              <div className="flex items-center justify-between border-t border-white/10 pt-2">
                <span className="text-[#8E9F96]">{copy.lobby.depositPromptShortfallLabel}</span>
                <span className="font-bold text-[#D4AF37]">
                  {Math.max(
                    0,
                    Math.round((depositPromptTarget.stakeETB - user.balanceETB) * 100) / 100
                  ).toLocaleString('en-US', { maximumFractionDigits: 2 })}{' '}
                  ETB
                </span>
              </div>
            </div>

            <p className="mt-3 text-xs leading-relaxed text-[#CBD5CF]">
              {copy.lobby.depositPromptHint}
            </p>

            <div className="mt-5 flex flex-col gap-2.5 sm:flex-row">
              <button
                type="button"
                data-testid="lobby-deposit-prompt-confirm"
                onClick={() => {
                  setDepositPromptTarget(null);
                  onOpenWalletDeposit();
                }}
                className="flex flex-1 items-center justify-center gap-2 rounded-xl bg-[#D4AF37] px-4 py-2.5 text-xs font-bold text-[#0A110E] hover:bg-[#E5C158] transition-colors cursor-pointer"
              >
                <Wallet className="h-4 w-4" />
                {copy.lobby.depositNowBtn}
              </button>
              <button
                type="button"
                data-testid="lobby-deposit-prompt-play-bot"
                onClick={() => {
                  setDepositPromptTarget(null);
                  onPlayBot(0, selectedPlayerCount);
                }}
                className="flex flex-1 items-center justify-center gap-2 rounded-xl border border-white/15 bg-[#13201A] px-4 py-2.5 text-xs font-semibold text-[#F3F6F4] hover:border-[#D4AF37]/50 hover:text-[#D4AF37] transition-colors cursor-pointer"
              >
                <Bot className="h-4 w-4" />
                {copy.lobby.playBotFreeBtn}
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
