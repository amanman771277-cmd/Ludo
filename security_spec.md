# Addis Ludo Club — Firestore Security Specification (Phase 0)

## 1. Data Invariants
1. **Default-Deny Safety Net**: Every path not explicitly matched under `/databases/{database}/documents` is denied.
2. **Verified Identity & Zero-Trust Auth**: All player and admin mutations require `request.auth != null && request.auth.token.email_verified == true`.
3. **One Account Per Phone Number**: `/phoneIndex/{phoneNumber}` allows creation only when `!exists(/databases/$(database)/documents/phoneIndex/$(phoneNumber))` and `incoming().userId == request.auth.uid`.
4. **Unique Deposit Reference IDs**: `/txCodes/{referenceId}` enforces uniqueness via `!exists(...)` and atomic `existsAfter(/databases/$(database)/documents/deposits/$(incoming().depositId))`. Users cannot overwrite or delete used transaction codes.
5. **PII Isolation & Query Enforcement**: `/users/{userId}` contains phone numbers and payout accounts, so `get` is strictly restricted to `isOwner(userId) || isAdmin()`, and `list` is restricted solely to `isAdmin()`. Every `list` rule on `/deposits`, `/withdrawals`, and `/ledger` explicitly constrains `resource.data.userId == request.auth.uid || isAdmin()`.
6. **Financial Conservation & Terminal State Locking**:
   - Users cannot elevate `isAdmin`, `status`, or arbitrarily inflate `balanceETB`.
   - Withdrawal creation atomically deducts `balanceETB` and adds the exact same amount to `lockedWithdrawalETB` while locking status to `Pending`.
   - Match stake locks strictly conserve `balanceETB + lockedStakeETB` while recording bounded `lockedMatchIds`; match settlements strictly increment `matchesPlayed` by `1` (`wins + losses == matchesPlayed`), record bounded `settledMatchIds`, and cap `balanceETB` payouts to the unlocked stake pool (or prevent balance increase on loss).
   - 24-hour auto-refund on `withdrawals/{withdrawalId}` checks `request.time.toMillis() >= existing().refundDeadlineMs` server-side.
   - Once a deposit (`Verified` | `Rejected`) or withdrawal (`Approved` | `Rejected` | `Expired / Refunded`) reaches a terminal state, non-admins cannot mutate it.
7. **Admin-Only SMS & System Controls**: `/smsLogs` (`receivedBankSMS`) and `/systemSettings` mutations are strictly limited to verified admins (`amanuelyohannes929@gmail.com` with `email_verified == true` or `/admins/{uid}`).
8. **PII-Free Live Lobby Presence (`/lobbyPresence/{userId}`)**: Public lobby queries only list `/lobbyPresence` documents where `resource.data.isOnline == true`, exposing zero PII (`email`, `phoneNumber`, `payoutSettings` remain strictly inside `/users`). Non-admin players can only write their own `lobbyPresence/{uid}` matching their authoritative `/users/{uid}` fields (`getAfter`), and admins/suspended accounts cannot appear as `isOnline: true`.

## 2. The "Dirty Dozen" Adversarial Payloads
1. **Unverified Admin Spoof**: `auth = { token: { email: "amanuelyohannes929@gmail.com", email_verified: false } }` reading `/smsLogs/sms_1` -> **PERMISSION_DENIED**.
2. **Self-Privilege Escalation on Signup**: `users/{uid}` create payload with `{ isAdmin: true }` -> **PERMISSION_DENIED**.
3. **Balance Inflation on Signup**: `users/{uid}` create payload with `{ balanceETB: 999999 }` instead of `600` -> **PERMISSION_DENIED**.
4. **Shadow Field Injection on Profile Update**: `users/{uid}` update adding ghost field `isVerifiedPayout: true` -> **PERMISSION_DENIED**.
5. **Cross-User PII Read**: Non-admin user calling `get(/users/other_uid)` or `list(/users)` -> **PERMISSION_DENIED**.
6. **Duplicate Phone Hijack**: Creating `/phoneIndex/0911223344` when already claimed -> **PERMISSION_DENIED**.
7. **Duplicate Deposit Reference Replay**: Creating `/txCodes/FT261123USED` or `/deposits/dep_2` reusing existing `transactionCode` -> **PERMISSION_DENIED**.
8. **Self-Approval of Deposit**: Deposit creator updating `/deposits/{id}` to `{ status: "Verified" }` -> **PERMISSION_DENIED**.
9. **Orphaned Deposit Without TxCode Lock**: Creating `/deposits/{id}` without matching `/txCodes/{referenceId}` in same batch -> **PERMISSION_DENIED**.
10. **Premature Withdrawal Auto-Refund**: User attempting to mark `/withdrawals/{id}` as `Expired / Refunded` before `request.time.toMillis() >= refundDeadlineMs` -> **PERMISSION_DENIED**.
11. **Withdrawal Balance Minting**: User updating `users/{uid}` with `{ balanceETB: 5000, lockedWithdrawalETB: 0 }` (violating balance conservation) -> **PERMISSION_DENIED**.
12. **Resource Poisoning (1MB ID / Unbounded Array)**: Submitting document ID > 128 chars, invalid characters in ID, or `matchHistory` > 100 entries -> **PERMISSION_DENIED**.
