import crypto from 'node:crypto';

export interface TelegramWebAppRawUser {
  id?: string | number;
  first_name?: string;
  last_name?: string;
  username?: string;
  photo_url?: string;
  language_code?: string;
}

export interface VerifiedTelegramIdentity {
  telegramId: string;
  firstName: string;
  lastName: string;
  displayName: string;
  username?: string;
  handle: string;
  verifiedViaHmac: boolean;
}

const MAX_INIT_DATA_AGE_SECONDS = 30 * 24 * 60 * 60; // 30 days

function sanitizeText(raw: unknown, maxLen: number): string {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .trim()
    .slice(0, maxLen);
}

function sanitizeTelegramUsername(raw: unknown): string | undefined {
  const cleaned = sanitizeText(raw, 40).replace(/^@+/, '');
  if (!cleaned) return undefined;
  const alnum = cleaned.replace(/[^a-zA-Z0-9_]/g, '');
  return alnum.length >= 2 ? alnum.slice(0, 32) : undefined;
}

function normalizeTelegramId(raw: unknown): string | null {
  if (typeof raw === 'number') {
    if (!Number.isSafeInteger(raw) || raw <= 0) return null;
    const str = String(raw);
    return /^\d{4,20}$/.test(str) ? str : null;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    return /^\d{4,20}$/.test(trimmed) ? trimmed : null;
  }
  return null;
}

function extractUserFromInitData(initData: string): TelegramWebAppRawUser | null {
  try {
    const params = new URLSearchParams(initData);
    const userJson = params.get('user');
    if (!userJson) return null;
    const parsed = JSON.parse(userJson) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as TelegramWebAppRawUser;
  } catch {
    return null;
  }
}

export function verifyTelegramWebAppAuth(input: {
  initData?: string;
  user?: TelegramWebAppRawUser | null;
}): VerifiedTelegramIdentity {
  const botToken = (process.env.TELEGRAM_BOT_TOKEN ?? '').trim();
  const rawInitData = typeof input.initData === 'string' ? input.initData.trim() : '';

  let rawUser: TelegramWebAppRawUser | null = null;
  let verifiedViaHmac = false;

  if (botToken) {
    if (!rawInitData) {
      throw Object.assign(
        new Error('Telegram WebApp signature (initData) is required. Please reopen the Mini App from Telegram.'),
        { statusCode: 401 }
      );
    }

    const params = new URLSearchParams(rawInitData);
    const receivedHash = (params.get('hash') ?? '').trim().toLowerCase();

    if (!receivedHash) {
      throw Object.assign(
        new Error('Telegram WebApp signature hash is missing. Please reopen the Mini App from Telegram.'),
        { statusCode: 401 }
      );
    }

    if (!/^[a-f0-9]{64}$/.test(receivedHash)) {
      throw Object.assign(new Error('Invalid Telegram initData signature format.'), {
        statusCode: 401,
      });
    }

    const authDateSec = Number(params.get('auth_date') ?? '0');
    const nowSec = Math.floor(Date.now() / 1000);
    if (
      !Number.isFinite(authDateSec) ||
      authDateSec <= 0 ||
      nowSec - authDateSec > MAX_INIT_DATA_AGE_SECONDS ||
      authDateSec - nowSec > 300
    ) {
      throw Object.assign(
        new Error('Telegram session data expired. Please reopen the Mini App from Telegram.'),
        { statusCode: 401 }
      );
    }

    const checkPairs: string[] = [];
    const sortedKeys = Array.from(params.keys())
      .filter((k) => k !== 'hash')
      .sort();
    for (const key of sortedKeys) {
      const value = params.get(key) ?? '';
      checkPairs.push(`${key}=${value}`);
    }
    const dataCheckString = checkPairs.join('\n');

    const secretKey = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
    const expectedHash = crypto
      .createHmac('sha256', secretKey)
      .update(dataCheckString)
      .digest('hex');

    const receivedBuf = Buffer.from(receivedHash, 'hex');
    const expectedBuf = Buffer.from(expectedHash, 'hex');
    if (
      receivedBuf.length !== expectedBuf.length ||
      !crypto.timingSafeEqual(receivedBuf, expectedBuf)
    ) {
      throw Object.assign(new Error('Telegram signature verification failed.'), {
        statusCode: 401,
      });
    }

    rawUser = extractUserFromInitData(rawInitData);
    if (!rawUser) {
      throw Object.assign(new Error('Verified Telegram initData is missing user payload.'), {
        statusCode: 400,
      });
    }

    const signedTelegramId = normalizeTelegramId(rawUser.id);
    const bodyTelegramId = input.user ? normalizeTelegramId(input.user.id) : null;
    if (bodyTelegramId && signedTelegramId && bodyTelegramId !== signedTelegramId) {
      throw Object.assign(new Error('Telegram user ID does not match signed session.'), {
        statusCode: 401,
      });
    }
    verifiedViaHmac = true;
  } else {
    rawUser = (rawInitData ? extractUserFromInitData(rawInitData) : null) ?? input.user ?? null;
  }

  if (!rawUser || typeof rawUser !== 'object') {
    throw Object.assign(new Error('Telegram user identity is missing.'), { statusCode: 400 });
  }

  const telegramId = normalizeTelegramId(rawUser.id);
  if (!telegramId) {
    throw Object.assign(new Error('Valid numeric Telegram user ID is required.'), {
      statusCode: 400,
    });
  }

  const firstName = sanitizeText(rawUser.first_name, 60);
  const lastName = sanitizeText(rawUser.last_name, 60);
  const username = sanitizeTelegramUsername(rawUser.username);

  const combinedName = [firstName, lastName].filter(Boolean).join(' ').trim();
  const displayName = (combinedName || username || `Player ${telegramId.slice(-4)}`).slice(0, 60);
  if (displayName.length < 2) {
    throw Object.assign(new Error('Telegram profile name is too short.'), { statusCode: 400 });
  }

  const handle = username
    ? `@${username}`
    : `@tg_${telegramId.slice(-6)}`;

  return {
    telegramId,
    firstName: firstName || displayName,
    lastName,
    displayName,
    username,
    handle,
    verifiedViaHmac,
  };
}
