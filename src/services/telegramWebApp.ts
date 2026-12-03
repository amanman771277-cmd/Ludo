export interface TelegramMiniAppUser {
  id: number | string;
  first_name?: string;
  last_name?: string;
  username?: string;
  language_code?: string;
  photo_url?: string;
}

export interface TelegramLaunchContext {
  isTelegram: true;
  initData: string;
  user: TelegramMiniAppUser;
}

interface TelegramWebAppInstance {
  initData?: string;
  initDataUnsafe?: {
    user?: TelegramMiniAppUser;
    auth_date?: number | string;
    hash?: string;
  };
  platform?: string;
  version?: string;
  ready?: () => void;
  expand?: () => void;
}

declare global {
  interface Window {
    Telegram?: {
      WebApp?: TelegramWebAppInstance;
    };
  }
}

const VALID_TELEGRAM_ID_RE = /^\d{5,20}$/;

function parseUserFromInitData(initData: string): TelegramMiniAppUser | null {
  if (!initData) return null;
  try {
    const params = new URLSearchParams(initData);
    const rawUser = params.get('user');
    if (!rawUser) return null;
    const parsed = JSON.parse(rawUser) as Partial<TelegramMiniAppUser> | null;
    if (!parsed || parsed.id === undefined || parsed.id === null) return null;
    const idStr = String(parsed.id).trim();
    if (!VALID_TELEGRAM_ID_RE.test(idStr)) return null;
    return {
      id: parsed.id,
      first_name: typeof parsed.first_name === 'string' ? parsed.first_name : undefined,
      last_name: typeof parsed.last_name === 'string' ? parsed.last_name : undefined,
      username: typeof parsed.username === 'string' ? parsed.username : undefined,
      language_code: typeof parsed.language_code === 'string' ? parsed.language_code : undefined,
      photo_url: typeof parsed.photo_url === 'string' ? parsed.photo_url : undefined,
    };
  } catch {
    return null;
  }
}

function extractInitDataFromLocation(): string {
  if (typeof window === 'undefined') return '';
  try {
    const rawHash = window.location.hash.startsWith('#')
      ? window.location.hash.slice(1)
      : window.location.hash;
    if (rawHash) {
      const hashParams = new URLSearchParams(rawHash);
      const fromHash = hashParams.get('tgWebAppData')?.trim();
      if (fromHash) return fromHash;
    }
    const rawSearch = window.location.search.startsWith('?')
      ? window.location.search.slice(1)
      : window.location.search;
    if (rawSearch) {
      const searchParams = new URLSearchParams(rawSearch);
      const fromSearch = searchParams.get('tgWebAppData')?.trim();
      if (fromSearch) return fromSearch;
    }
  } catch {
    // Ignore malformed URL hash/query params
  }
  return '';
}

function resolveTelegramUser(tg: TelegramWebAppInstance | undefined): TelegramLaunchContext | null {
  const sdkInitData = typeof tg?.initData === 'string' ? tg.initData.trim() : '';
  const urlInitData = extractInitDataFromLocation();
  const initData = sdkInitData || urlInitData;
  const unsafeUser = tg?.initDataUnsafe?.user;

  let user: TelegramMiniAppUser | null = null;
  if (unsafeUser && unsafeUser.id !== undefined && unsafeUser.id !== null) {
    const idStr = String(unsafeUser.id).trim();
    if (VALID_TELEGRAM_ID_RE.test(idStr)) {
      user = {
        id: unsafeUser.id,
        first_name: typeof unsafeUser.first_name === 'string' ? unsafeUser.first_name : undefined,
        last_name: typeof unsafeUser.last_name === 'string' ? unsafeUser.last_name : undefined,
        username: typeof unsafeUser.username === 'string' ? unsafeUser.username : undefined,
        language_code:
          typeof unsafeUser.language_code === 'string' ? unsafeUser.language_code : undefined,
        photo_url: typeof unsafeUser.photo_url === 'string' ? unsafeUser.photo_url : undefined,
      };
    }
  }

  if (!user && initData) {
    user = parseUserFromInitData(initData);
  }

  if (!user) return null;
  return {
    isTelegram: true,
    initData,
    user,
  };
}

export function isTelegramMiniApp(): boolean {
  if (typeof window === 'undefined') return false;
  return resolveTelegramUser(window.Telegram?.WebApp) !== null;
}

export function getTelegramLaunchContext(): TelegramLaunchContext | null {
  if (typeof window === 'undefined') return null;
  const tg = window.Telegram?.WebApp;
  const ctx = resolveTelegramUser(tg);
  if (!ctx) return null;
  try {
    tg?.ready?.();
    tg?.expand?.();
  } catch {
    // Non-fatal in non-standard WebView shims
  }
  return ctx;
}
