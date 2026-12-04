import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const RULES_PATH = path.resolve(process.cwd(), 'firestore.rules');

interface DirtyPayloadCase {
  id: number;
  name: string;
  collection: string;
  requiredRuleSignature: RegExp;
}

const DIRTY_DOZEN_TESTS: DirtyPayloadCase[] = [
  {
    id: 1,
    name: 'Rejects unverified email admin spoof',
    collection: 'admins / isAdmin()',
    requiredRuleSignature: /request\.auth\.token\.email_verified\s*==\s*true/,
  },
  {
    id: 2,
    name: 'Blocks self-assigned isAdmin=true on user creation',
    collection: 'users',
    requiredRuleSignature: /incoming\(\)\.isAdmin\s*==\s*false/,
  },
  {
    id: 3,
    name: 'Enforces initial starter balance on user creation',
    collection: 'users',
    requiredRuleSignature: /incoming\(\)\.balanceETB\s*==\s*600/,
  },
  {
    id: 4,
    name: 'Blocks shadow fields on user profile updates via affectedKeys().hasOnly()',
    collection: 'users',
    requiredRuleSignature: /affectedKeys\(\)\.hasOnly\(/,
  },
  {
    id: 5,
    name: 'Restricts users get/list against non-owner PII leaks',
    collection: 'users',
    requiredRuleSignature: /allow get:\s*if\s*isSignedIn\(\)\s*&&\s*isValidId\(userId\)\s*&&\s*\(isOwner\(userId\)\s*\|\|\s*isAdmin\(\)\)/,
  },
  {
    id: 6,
    name: 'Enforces unique one-account-per-phone in phoneIndex',
    collection: 'phoneIndex',
    requiredRuleSignature: /!exists\(\/databases\/\$\(database\)\/documents\/phoneIndex\/\$\(phoneNumber\)\)/,
  },
  {
    id: 7,
    name: 'Enforces unique deposit transaction reference IDs in txCodes',
    collection: 'txCodes',
    requiredRuleSignature: /!exists\(\/databases\/\$\(database\)\/documents\/txCodes\/\$\(referenceId\)\)/,
  },
  {
    id: 8,
    name: 'Blocks non-admin deposit approval',
    collection: 'deposits',
    requiredRuleSignature: /match \/deposits\/\{depositId\}[\s\S]*allow update:[\s\S]*isAdmin\(\)/,
  },
  {
    id: 9,
    name: 'Enforces atomic txCodes existence on deposit creation',
    collection: 'deposits',
    requiredRuleSignature: /existsAfter\(\/databases\/\$\(database\)\/documents\/txCodes\//,
  },
  {
    id: 10,
    name: 'Enforces server clock refundDeadlineMs gate for 24h auto-refund',
    collection: 'withdrawals',
    requiredRuleSignature: /request\.time\.toMillis\(\)\s*>=\s*existing\(\)\.refundDeadlineMs/,
  },
  {
    id: 11,
    name: 'Enforces strict ETB conservation during withdrawal escrow transitions',
    collection: 'users',
    requiredRuleSignature:
      /\(incoming\(\)\.balanceETB\s*\+\s*incoming\(\)\.lockedWithdrawalETB\)\s*==\s*\(existing\(\)\.balanceETB\s*\+\s*existing\(\)\.lockedWithdrawalETB\)/,
  },
  {
    id: 12,
    name: 'Enforces path ID regex hardening and string size bounds',
    collection: 'global',
    requiredRuleSignature: /function isValidId\(id\)[\s\S]*id\.size\(\)\s*<=\s*128/,
  },
  {
    id: 13,
    name: 'Isolates lobbyPresence from PII via strict field allowlist',
    collection: 'lobbyPresence',
    requiredRuleSignature: /function isValidLobbyPresence\(data\)[\s\S]*data\.keys\(\)\.hasOnly\(/,
  },
  {
    id: 14,
    name: 'Enforces non-privileged online list filter on lobbyPresence',
    collection: 'lobbyPresence',
    requiredRuleSignature: /match \/lobbyPresence\/\{userId\}[\s\S]*allow list:\s*if\s*resource\.data\.isOnline\s*==\s*true;/,
  },
  {
    id: 15,
    name: 'Verifies lobbyPresence matches authoritative users/{userId} post-write state',
    collection: 'lobbyPresence',
    requiredRuleSignature: /matchesUserProfileAfter\(userId,\s*incoming\(\)\)/,
  },
  {
    id: 16,
    name: 'Allows match stake-lock/settlement idempotency maps while bounding balance transitions',
    collection: 'users',
    requiredRuleSignature: /affectedKeys\(\)\.hasOnly\(\['balanceETB',\s*'lockedStakeETB',\s*'lockedMatchIds',\s*'settledMatchIds',\s*'wins',\s*'losses',\s*'matchesPlayed',\s*'matchStats',\s*'matchHistory',\s*'updatedAt'\]\)/,
  },
];

test('Dirty Dozen security invariants are enforced in firestore.rules', () => {
  assert.ok(fs.existsSync(RULES_PATH), 'firestore.rules must exist');
  const rulesText = fs.readFileSync(RULES_PATH, 'utf8');

  assert.match(rulesText, /rules_version\s*=\s*'2';/);
  assert.match(rulesText, /match \/\{document=\*\*\}\s*\{\s*allow read, write:\s*if false;\s*\}/);

  for (const tc of DIRTY_DOZEN_TESTS) {
    assert.match(
      rulesText,
      tc.requiredRuleSignature,
      `Dirty Dozen #${tc.id} (${tc.name}) failed check on ${tc.collection}`
    );
  }
});
