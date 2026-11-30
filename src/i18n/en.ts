/**
 * Centralized English UI copy dictionary.
 * Localization-ready: duplicate this object for Amharic (`am`) or Afaan Oromo (`om`)
 * and switch active dictionaries via React Context without modifying components.
 */
export const enCopy = {
  brandName: 'Addis Ludo Club',
  nav: {
    lobby: 'Lobby',
    arena: 'Arena',
    wallet: 'Wallet',
    rules: 'Rules',
    admin: 'Admin',
  },
  header: {
    depositCta: 'Deposit ETB',
    balanceLabel: 'Available Balance',
    loginCta: 'Login',
    logoutCta: 'Logout',
  },
  lobby: {
    title: 'Head-to-Head ETB Stake Lobby',
    subtitle:
      'Select a stake tier, challenge an online player, or test a live match against the club sparring bot. Winner takes 90% of the pool.',
    stakeTiersTitle: 'Selectable Stake Tiers',
    poolLabel: 'Match Pool',
    payoutLabel: 'Winner Receives',
    commissionLabel: 'Platform Fee',
    onlinePlayersTitle: 'Online Players in Tier',
    sendRequest: 'Send Play Request',
    requestSent: 'Request Sent',
    playBot: 'Play Club Bot',
    insufficientBalance: 'Insufficient Balance',
    emptyTier: 'No other online players in this tier yet — challenge Addis Club Bot or invite a friend.',
    incomingTitle: 'Incoming Match Challenge',
    accept: 'Accept & Lock Stake',
    decline: 'Decline',
  },
  arena: {
    noActiveMatch: 'No Active Match',
    returnLobby: 'Return to Stake Lobby',
    rollDie: 'Roll Die',
    rolling: 'Rolling...',
    yourTurn: 'Your Turn',
    opponentTurn: 'Opponent Turn',
    selectToken: 'Select a highlighted token to move',
    turnTimer: 'Turn Timer',
    forfeit: 'Forfeit Match',
    victoryTitle: 'Match Settled',
    playAgain: 'Back to Lobby',
    reconnecting: 'Opponent reconnecting',
  },
  wallet: {
    title: 'ETB Wallet & Verification',
    tabDeposit: 'Deposit (OCR)',
    tabWithdraw: 'Withdraw',
    tabHistory: 'Ledger',
    minMaxNote: 'Allowed range',
    uploadLabel: 'Upload Payment Screenshot',
    analyzeBtn: 'Scan Receipt with AI OCR',
    submitDepositBtn: 'Submit to Admin Queue',
    cooldownTitle: '2-Hour Withdrawal Cooldown Active',
    cooldownHint:
      'For payment verification security, withdrawals unlock exactly 2 hours after your most recent deposit.',
    withdrawReady: 'Withdrawal Unlocked',
    submitWithdrawBtn: 'Submit Withdrawal Request',
  },
  admin: {
    title: 'Operations & Risk Console',
    claimTitle: 'Initialize Admin Access',
    loginTitle: 'Admin Sign In',
    overviewTab: 'Overview',
    depositsTab: 'Deposits & OCR',
    withdrawalsTab: 'Withdrawals',
    controlsTab: 'Stakes & Limits',
  },
} as const;

export type AppCopy = typeof enCopy;
