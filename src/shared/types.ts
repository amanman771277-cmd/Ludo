export type PlayerSeatColor = 'red' | 'yellow';

export type UserStatus = 'active' | 'suspended';

export interface UserMatchRecord {
  id: string;
  matchId?: string;
  stakeETB: number;
  stake?: number;
  opponentUserId?: string;
  opponentName: string;
  opponent?: string;
  result: 'win' | 'loss';
  outcome?: 'win' | 'loss';
  payoutETB: number;
  payout?: number;
  fee?: number;
  endedAt: number;
  timestamp?: number;
  finishReason?: 'home' | 'forfeit' | 'disconnect_timeout';
}

export interface FavoritePlayerEntry {
  userId: string;
  displayName: string;
  handle: string;
  telegramUsername?: string;
  addedAt: number;
}

export interface UserMatchStats {
  totalGames: number;
  wins: number;
  losses: number;
  winPercentage: number;
}

export type PreferredPayoutMethod = 'Telebirr' | 'CBE';

export interface PayoutAccountSettings {
  preferredMethod: PreferredPayoutMethod;
  telebirr?: {
    phoneNumber: string;
    accountHolderName: string;
  };
  cbe?: {
    accountNumber: string;
    accountHolderName: string;
  };
}

export interface UserProfile {
  id: string;
  email?: string;
  authProvider?: 'google' | 'local' | 'telegram';
  telegramId?: string;
  telegramUsername?: string;
  displayName: string;
  handle: string;
  phoneNumber?: string;
  isAdmin?: boolean;
  balanceETB: number;
  lockedStakeETB: number;
  lockedWithdrawalETB: number;
  lastDepositAt: number | null;
  online: boolean;
  isBot?: boolean;
  currentTier: number;
  status: UserStatus;
  wins: number;
  losses: number;
  matchesPlayed: number;
  matchStats: UserMatchStats;
  matchHistory?: UserMatchRecord[];
  favorites?: FavoritePlayerEntry[];
  payoutSettings?: PayoutAccountSettings;
  rev?: number;
}

export interface AuthResponse {
  authToken: string;
  user: UserProfile;
  isAdmin: boolean;
  adminToken?: string;
  adminDashboard?: AdminDashboardPayload;
  ledger: LedgerEntry[];
  deposits: DepositRecord[];
  withdrawals: WithdrawalRequest[];
  activeMatch: MatchState | null;
  notifications?: string[];
  walletCheckpoint?: string;
}

export interface SystemConfig {
  stakeTiers: number[];
  minDepositETB: number;
  maxDepositETB: number;
  commissionRate: number; // e.g., 0.05 = 5%
  withdrawalCooldownMs: number; // 2 * 60 * 60 * 1000 = 7,200,000 ms
  withdrawalRefundWindowMs: number; // 24 * 60 * 60 * 1000 = 86,400,000 ms
}

export type DepositStatus = 'Pending Review' | 'Verified' | 'Rejected';

export interface OcrExtractionResult {
  transactionCode: string;
  amountETB: number | null;
  paymentMethod: string;
  paymentDetails: string;
  senderName: string;
  timestampText: string;
  confidence: 'High' | 'Medium' | 'Low';
  rawSummary: string;
  isDemoFallback?: boolean;
}

export interface DepositRecord {
  id: string;
  userId: string;
  userName: string;
  userPhone?: string;
  requestedAmountETB: number;
  extractedAmountETB: number | null;
  transactionCode: string;
  paymentMethod: string;
  paymentDetails: string;
  confidence: 'High' | 'Medium' | 'Low';
  duplicateDetected: boolean;
  mismatchFlag: boolean;
  screenshotDataUrl: string;
  screenshotProvider?: 'cloudinary' | 'inline';
  status: DepositStatus;
  createdAt: number;
  reviewedAt: number | null;
  adminNote?: string;
}

export type WithdrawalStatus = 'Pending' | 'Approved' | 'Rejected' | 'Expired / Refunded';

export interface WithdrawalRequest {
  id: string;
  userId: string;
  userName: string;
  amountETB: number;
  payoutMethod: string;
  payoutAccount: string;
  accountHolder: string;
  status: WithdrawalStatus;
  createdAt: number;
  refundDeadline: number;
  processedAt: number | null;
  adminNote?: string;
}

export interface LedgerEntry {
  id: string;
  userId: string;
  type: 'deposit' | 'withdrawal' | 'stake_lock' | 'match_win' | 'refund';
  amountETB: number;
  description: string;
  status: string;
  createdAt: number;
}

export interface SmsLogRecord {
  id: string;
  channel: string;
  referenceId: string;
  amount: number;
  rawText: string;
  matched: boolean;
  matchedDepositId?: string | null;
  receivedAt: number;
}

export interface ChallengeInvite {
  id: string;
  fromUserId: string;
  fromUserName: string;
  toUserId: string;
  toUserName: string;
  stakeETB: number;
  status: 'pending' | 'accepted' | 'declined' | 'expired';
  createdAt: number;
}

export interface MatchPlayerSeat {
  userId: string;
  displayName: string;
  color: PlayerSeatColor;
  connected: boolean;
  disconnectedAt: number | null;
  isBot?: boolean;
}

export type MatchPhase = 'ROLL' | 'MOVE' | 'FINISHED';

export interface MatchMoveLogItem {
  id: string;
  color: PlayerSeatColor;
  playerName: string;
  text: string;
  timestamp: number;
}

export interface MatchState {
  id: string;
  stakeETB: number;
  poolETB: number;
  commissionRate?: number;
  commissionETB: number;
  winnerPayoutETB: number;
  players: Record<PlayerSeatColor, MatchPlayerSeat>;
  tokens: Record<PlayerSeatColor, [number, number, number, number]>;
  currentTurn: PlayerSeatColor;
  diceValue: number | null;
  consecutiveSixes: number;
  phase: MatchPhase;
  legalTokenIndices: number[];
  turnDeadline: number;
  winner: PlayerSeatColor | null;
  finishReason?: 'home' | 'forfeit' | 'disconnect_timeout';
  moveLog: MatchMoveLogItem[];
  createdAt: number;
  updatedAt: number;
}

export interface AdminOverviewMetrics {
  totalUsers: number;
  onlinePlayers: number;
  totalApprovedDepositsETB: number;
  pendingDepositsCount: number;
  pendingWithdrawalsCount: number;
  pendingWithdrawalsETB: number;
  totalCommissionEarnedETB: number;
  activeMatchesCount: number;
  completedMatchesCount: number;
}

export interface DepositAuditLogEntry {
  id: string;
  telegramId: string | null;
  userId: string;
  depositId?: string;
  name: string;
  amount: number;
  transactionId: string;
  channel: string;
  status: 'Verified' | 'Rejected';
  createdAt: number;
}

export interface AdminDashboardPayload {
  metrics: AdminOverviewMetrics;
  deposits: DepositRecord[];
  withdrawals: WithdrawalRequest[];
  users: UserProfile[];
  config: SystemConfig;
  smsLogs?: SmsLogRecord[];
  depositAuditLogs?: DepositAuditLogEntry[];
  recentMatches: Array<{
    id: string;
    stakeETB: number;
    poolETB: number;
    commissionETB: number;
    winnerName: string;
    winnerColor: PlayerSeatColor;
    endedAt: number;
  }>;
}
