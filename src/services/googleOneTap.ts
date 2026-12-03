export interface GoogleCredentialResponse {
  credential: string;
  select_by?: string;
  clientId?: string;
}

export interface GooglePromptMomentNotification {
  isDisplayMoment: () => boolean;
  isDisplayed: () => boolean;
  isNotDisplayed: () => boolean;
  getNotDisplayedReason: () => string;
  isSkippedMoment: () => boolean;
  getSkippedReason: () => string;
  isDismissedMoment: () => boolean;
  getDismissedReason: () => string;
  getMomentType: () => 'display' | 'skipped' | 'dismissed';
}

interface GoogleIdConfiguration {
  client_id: string;
  callback: (response: GoogleCredentialResponse) => void;
  auto_select?: boolean;
  cancel_on_tap_outside?: boolean;
  context?: 'signin' | 'signup' | 'use';
  itp_support?: boolean;
  use_fedcm_for_prompt?: boolean;
}

interface GoogleButtonConfiguration {
  type?: 'standard' | 'icon';
  theme?: 'outline' | 'filled_blue' | 'filled_black';
  size?: 'large' | 'medium' | 'small';
  text?: 'signin_with' | 'signup_with' | 'continue_with' | 'signin';
  shape?: 'rectangular' | 'pill' | 'circle' | 'square';
  logo_alignment?: 'left' | 'center';
  width?: number;
}

interface GoogleAccountsIdApi {
  initialize: (config: GoogleIdConfiguration) => void;
  prompt: (momentListener?: (notification: GooglePromptMomentNotification) => void) => void;
  renderButton: (parent: HTMLElement, options: GoogleButtonConfiguration) => void;
  disableAutoSelect: () => void;
  cancel: () => void;
}

declare global {
  interface Window {
    google?: {
      accounts?: {
        id?: GoogleAccountsIdApi;
      };
    };
  }
}

export interface OneTapPromptResult {
  credential: string | null;
  cancelled?: boolean;
  notDisplayed?: boolean;
  reason?: string;
}

const GIS_SCRIPT_SRC = 'https://accounts.google.com/gsi/client';

let activeCredentialHandler: ((response: GoogleCredentialResponse) => void) | null = null;
let initializedClientId: string | null = null;

export function loadGoogleIdentityScript(timeoutMs = 6000): Promise<GoogleAccountsIdApi> {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return Promise.reject(new Error('Google Identity Services requires a browser environment.'));
  }

  if (window.google?.accounts?.id) {
    return Promise.resolve(window.google.accounts.id);
  }

  return new Promise<GoogleAccountsIdApi>((resolve, reject) => {
    let settled = false;
    const finishOk = (api: GoogleAccountsIdApi) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearInterval(poll);
      resolve(api);
    };
    const finishErr = (msg: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearInterval(poll);
      reject(new Error(msg));
    };

    const timer = setTimeout(() => {
      if (window.google?.accounts?.id) {
        finishOk(window.google.accounts.id);
      } else {
        finishErr('Timed out loading Google One Tap script.');
      }
    }, timeoutMs);

    const poll = setInterval(() => {
      if (window.google?.accounts?.id) {
        finishOk(window.google.accounts.id);
      }
    }, 50);

    let script = document.querySelector<HTMLScriptElement>(
      `script[src^="${GIS_SCRIPT_SRC}"]`
    );
    if (!script) {
      script = document.createElement('script');
      script.src = GIS_SCRIPT_SRC;
      script.async = true;
      script.defer = true;
      document.head.appendChild(script);
    }

    script.addEventListener(
      'load',
      () => {
        if (window.google?.accounts?.id) {
          finishOk(window.google.accounts.id);
        }
      },
      { once: true }
    );
    script.addEventListener(
      'error',
      () => finishErr('Unable to load Google One Tap Sign-In library.'),
      { once: true }
    );
  });
}

export function isFedCmAllowedInDocument(): boolean {
  if (typeof window === 'undefined' || typeof document === 'undefined') return false;
  try {
    const docWithPolicy = document as Document & {
      featurePolicy?: { allowsFeature?: (feature: string) => boolean };
      permissionsPolicy?: { allowsFeature?: (feature: string) => boolean };
    };
    const policy = docWithPolicy.permissionsPolicy || docWithPolicy.featurePolicy;
    if (policy && typeof policy.allowsFeature === 'function') {
      return policy.allowsFeature('identity-credentials-get');
    }
    return window.self === window.top;
  } catch {
    return false;
  }
}

function ensureGisInitialized(api: GoogleAccountsIdApi, clientId: string) {
  if (initializedClientId === clientId) return;
  initializedClientId = clientId;
  const allowFedCm = isFedCmAllowedInDocument();
  api.initialize({
    client_id: clientId,
    auto_select: false,
    cancel_on_tap_outside: true,
    context: 'signin',
    itp_support: true,
    use_fedcm_for_prompt: allowFedCm,
    callback: (response: GoogleCredentialResponse) => {
      activeCredentialHandler?.(response);
    },
  });
}

export async function promptGoogleOneTapCredential(
  clientId: string
): Promise<OneTapPromptResult> {
  if (!clientId) {
    return { credential: null, notDisplayed: true, reason: 'missing_client_id' };
  }

  if (!isFedCmAllowedInDocument()) {
    return {
      credential: null,
      notDisplayed: true,
      reason: 'identity_credentials_get_disabled',
    };
  }

  const api = await loadGoogleIdentityScript();
  ensureGisInitialized(api, clientId);

  return new Promise<OneTapPromptResult>((resolve) => {
    let settled = false;
    let dismissTimer: ReturnType<typeof setTimeout> | null = null;

    const done = (result: OneTapPromptResult) => {
      if (settled) return;
      settled = true;
      if (dismissTimer) clearTimeout(dismissTimer);
      clearTimeout(safetyTimer);
      if (activeCredentialHandler === handleCredential) {
        activeCredentialHandler = null;
      }
      resolve(result);
    };

    const handleCredential = (response: GoogleCredentialResponse) => {
      if (response?.credential) {
        done({ credential: response.credential });
      } else {
        done({ credential: null, notDisplayed: true, reason: 'empty_credential' });
      }
    };

    activeCredentialHandler = handleCredential;

    // Safety timeout so loading spinner never hangs indefinitely if GIS never emits a moment
    const safetyTimer = setTimeout(() => {
      done({ credential: null, notDisplayed: true, reason: 'prompt_timeout' });
    }, 15_000);

    try {
      api.cancel();
    } catch {
      // Safe no-op if no active prompt
    }

    try {
      api.prompt((notification) => {
        if (settled) return;
        if (notification.isNotDisplayed()) {
          done({
            credential: null,
            notDisplayed: true,
            reason: notification.getNotDisplayedReason?.() || 'not_displayed',
          });
          return;
        }
        if (notification.isSkippedMoment()) {
          done({
            credential: null,
            notDisplayed: true,
            reason: notification.getSkippedReason?.() || 'skipped',
          });
          return;
        }
        if (notification.isDismissedMoment()) {
          const reason = notification.getDismissedReason?.() || 'dismissed';
          if (reason === 'credential_returned') {
            // Credential callback arrives right alongside credential_returned
            return;
          }
          dismissTimer = setTimeout(() => {
            done({ credential: null, cancelled: true, reason });
          }, 150);
        }
      });
    } catch {
      done({ credential: null, notDisplayed: true, reason: 'prompt_error' });
    }
  });
}

export async function renderGoogleIdentityButton(
  container: HTMLElement,
  clientId: string,
  onCredential: (credential: string) => void
): Promise<boolean> {
  if (!clientId || !container) return false;
  try {
    const api = await loadGoogleIdentityScript();
    ensureGisInitialized(api, clientId);
    activeCredentialHandler = (response) => {
      if (response?.credential) {
        onCredential(response.credential);
      }
    };
    container.innerHTML = '';
    const width = Math.min(380, Math.max(240, container.clientWidth || 320));
    api.renderButton(container, {
      type: 'standard',
      theme: 'filled_black',
      size: 'large',
      text: 'continue_with',
      shape: 'rectangular',
      logo_alignment: 'left',
      width,
    });
    return true;
  } catch {
    return false;
  }
}

export function disableGoogleAutoSelect(): void {
  try {
    window.google?.accounts?.id?.disableAutoSelect();
  } catch {
    // Non-fatal
  }
}
