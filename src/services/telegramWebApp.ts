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
  isExpanded?: boolean;
  viewportHeight?: number;
  viewportStableHeight?: number;
  ready?: () => void;
  expand?: () => void;
  onEvent?: (eventType: string, callback: () => void) => void;
  offEvent?: (eventType: string, callback: () => void) => void;
}

declare global {
  interface Window {
    Telegram?: {
      WebApp?: TelegramWebAppInstance;
    };
    TelegramWebviewProxy?: unknown;
    TelegramGameProxy?: unknown;
  }
}

const VALID_TELEGRAM_ID_RE = /^\d{4,20}$/;

let cachedLaunchContext: TelegramLaunchContext | null = null;
let cachedRawInitData = '';
let cachedTelegramDetected = false;
let viewportSyncBoundFor: TelegramWebAppInstance | null = null;

function sanitizeTelegramUser(raw: Partial<TelegramMiniAppUser> | null | undefined): TelegramMiniAppUser | null {
  if (!raw || raw.id === undefined || raw.id === null) return null;
  const idStr = String(raw.id).trim();
  if (!VALID_TELEGRAM_ID_RE.test(idStr)) return null;
  return {
    id: raw.id,
    first_name: typeof raw.first_name === 'string' ? raw.first_name : undefined,
    last_name: typeof raw.last_name === 'string' ? raw.last_name : undefined,
    username: typeof raw.username === 'string' ? raw.username : undefined,
    language_code: typeof raw.language_code === 'string' ? raw.language_code : undefined,
    photo_url: typeof raw.photo_url === 'string' ? raw.photo_url : undefined,
  };
}

function parseUserFromInitData(initData: string): TelegramMiniAppUser | null {
  if (!initData) return null;
  const candidates = [initData];
  try {
    const decoded = decodeURIComponent(initData);
    if (decoded && decoded !== initData) candidates.push(decoded);
  } catch {
    // Keep original candidate
  }
  for (const candidate of candidates) {
    try {
      const params = new URLSearchParams(candidate);
      const rawUser = params.get('user');
      if (!rawUser) continue;
      const parsed = JSON.parse(rawUser) as Partial<TelegramMiniAppUser> | null;
      const sanitized = sanitizeTelegramUser(parsed);
      if (sanitized) return sanitized;
    } catch {
      // Try next candidate
    }
  }
  return null;
}

function readTelegramLocationHints(): {
  initData: string;
  hasTelegramParams: boolean;
} {
  if (typeof window === 'undefined') {
    return { initData: '', hasTelegramParams: false };
  }
  try {
    const rawHash = window.location.hash.startsWith('#')
      ? window.location.hash.slice(1)
      : window.location.hash;
    const rawSearch = window.location.search.startsWith('?')
      ? window.location.search.slice(1)
      : window.location.search;

    let initData = '';
    let hasTelegramParams = false;

    if (rawHash) {
      const hashParams = new URLSearchParams(rawHash);
      const fromHash = hashParams.get('tgWebAppData')?.trim() ?? '';
      if (fromHash) initData = fromHash;
      if (
        fromHash ||
        hashParams.has('tgWebAppPlatform') ||
        hashParams.has('tgWebAppVersion') ||
        hashParams.has('tgWebAppThemeParams')
      ) {
        hasTelegramParams = true;
      }
    }

    if (rawSearch) {
      const searchParams = new URLSearchParams(rawSearch);
      const fromSearch = searchParams.get('tgWebAppData')?.trim() ?? '';
      if (!initData && fromSearch) initData = fromSearch;
      if (
        fromSearch ||
        searchParams.has('tgWebAppPlatform') ||
        searchParams.has('tgWebAppVersion') ||
        searchParams.has('tgWebAppThemeParams')
      ) {
        hasTelegramParams = true;
      }
    }

    return { initData, hasTelegramParams };
  } catch {
    return { initData: '', hasTelegramParams: false };
  }
}

function applyTelegramViewportVars(tg: TelegramWebAppInstance | undefined): void {
  if (typeof document === 'undefined' || !tg) return;
  try {
    const stableHeight = Number(tg.viewportStableHeight || tg.viewportHeight || 0);
    if (Number.isFinite(stableHeight) && stableHeight > 200) {
      document.documentElement.style.setProperty(
        '--tg-viewport-stable-height',
        `${Math.round(stableHeight)}px`
      );
    }
  } catch {
    // Non-fatal in restricted WebViews
  }
}

/**
 * Returns true when running inside a Telegram WebView / Mini App container
 * (distinct from a regular desktop/mobile browser that merely loaded telegram-web-app.js).
 */
export function isTelegramWebView(): boolean {
  if (typeof window === 'undefined') return false;
  if (cachedTelegramDetected) return true;

  const tg = window.Telegram?.WebApp;
  const sdkInitData = typeof tg?.initData === 'string' ? tg.initData.trim() : '';
  const platform = typeof tg?.platform === 'string' ? tg.platform.trim().toLowerCase() : '';
  const hasKnownPlatform = Boolean(platform && platform !== 'unknown');
  const hasUnsafeUser = Boolean(sanitizeTelegramUser(tg?.initDataUnsafe?.user));
  const loc = readTelegramLocationHints();
  const hasNativeBridge = Boolean(window.TelegramWebviewProxy || window.TelegramGameProxy);
  const hasTelegramUa =
    typeof navigator !== 'undefined' && /Telegram/i.test(navigator.userAgent || '');

  const detected = Boolean(
    sdkInitData ||
      hasUnsafeUser ||
      hasKnownPlatform ||
      loc.hasTelegramParams ||
      hasNativeBridge ||
      hasTelegramUa ||
      cachedRawInitData ||
      cachedLaunchContext
  );

  if (detected) {
    cachedTelegramDetected = true;
  }
  return detected;
}

/**
 * Safely calls Telegram WebApp.ready() and WebApp.expand() if inside Telegram,
 * and binds viewport height variables without ever throwing on missing/partial shims.
 */
export function initTelegramWebAppSdk(): boolean {
  if (typeof window === 'undefined') return false;

  const loc = readTelegramLocationHints();
  if (loc.initData && !cachedRawInitData) {
    cachedRawInitData = loc.initData;
  }

  const tg = window.Telegram?.WebApp;
  const inTelegram = isTelegramWebView();

  if (tg) {
    try {
      tg.ready?.();
    } catch {
      // Non-fatal in non-standard WebView shims
    }

    if (inTelegram) {
      try {
        tg.expand?.();
      } catch {
        // Non-fatal
      }

      applyTelegramViewportVars(tg);
      if (viewportSyncBoundFor !== tg) {
        viewportSyncBoundFor = tg;
        try {
          tg.onEvent?.('viewportChanged', () => {
            applyTelegramViewportVars(tg);
          });
        } catch {
          // Non-fatal
        }
      }
    }
  }

  return inTelegram;
}

function resolveTelegramUser(tg: TelegramWebAppInstance | undefined): TelegramLaunchContext | null {
  const sdkInitData = typeof tg?.initData === 'string' ? tg.initData.trim() : '';
  const loc = readTelegramLocationHints();
  if (sdkInitData) {
    cachedRawInitData = sdkInitData;
  } else if (loc.initData && !cachedRawInitData) {
    cachedRawInitData = loc.initData;
  }

  const initData = sdkInitData || loc.initData || cachedRawInitData;
  let user = sanitizeTelegramUser(tg?.initDataUnsafe?.user);

  if (!user && initData) {
    user = parseUserFromInitData(initData);
  }

  if (!user) {
    return cachedLaunchContext;
  }

  const resolved: TelegramLaunchContext = {
    isTelegram: true,
    initData,
    user,
  };
  cachedLaunchContext = resolved;
  cachedTelegramDetected = true;
  return resolved;
}

export function isTelegramMiniApp(): boolean {
  if (typeof window === 'undefined') return false;
  return resolveTelegramUser(window.Telegram?.WebApp) !== null;
}

export function getTelegramLaunchContext(): TelegramLaunchContext | null {
  if (typeof window === 'undefined') return null;
  initTelegramWebAppSdk();
  return resolveTelegramUser(window.Telegram?.WebApp);
}
