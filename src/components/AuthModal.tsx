import { useEffect, useRef, useState } from 'react';
import { AlertCircle, X, Lock, Phone, User, ShieldCheck } from 'lucide-react';
import type { User as FirebaseUser } from 'firebase/auth';
import { isFirebaseConfigured } from '../firebase';
import { useI18n } from '../i18n/LanguageContext';
import {
  completeGoogleProfileOnboarding,
  formatFirestoreUserError,
  prewarmGoogleOneTap,
  renderGoogleOneTapButton,
  signInWithGoogleOneTap,
  signOutFirebase,
} from '../services/firestoreService';
import { isTelegramMiniApp, isTelegramWebView } from '../services/telegramWebApp';
import type { AuthResponse, UserProfile } from '../shared/types';
import { safeJson } from '../utils/safeFetch';

export type AuthModalMode = 'login' | 'register' | 'complete-google';

interface AuthModalProps {
  open: boolean;
  initialMode?: AuthModalMode;
  pendingGoogleUser?: FirebaseUser | null;
  externalError?: string | null;
  onClearExternalError?: () => void;
  onClose: () => void;
  onAuthenticated: (auth: AuthResponse) => void;
  onGoogleProfileCompleted?: (user: UserProfile) => void;
  onRetryTelegramAuth?: () => Promise<boolean>;
}

export function AuthModal({
  open,
  initialMode = 'login',
  pendingGoogleUser = null,
  externalError = null,
  onClearExternalError,
  onClose,
  onAuthenticated,
  onGoogleProfileCompleted,
  onRetryTelegramAuth,
}: AuthModalProps) {
  const { copy, tDynamic } = useI18n();
  const [mode, setMode] = useState<AuthModalMode>(initialMode);
  const [username, setUsername] = useState('');
  const [phoneNumber, setPhoneNumber] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [showGisButtonFallback, setShowGisButtonFallback] = useState(false);
  const gisButtonContainerRef = useRef<HTMLDivElement | null>(null);

  const inTelegramWebView = isTelegramWebView();
  const hasTelegramContext = isTelegramMiniApp();
  const showGoogleSection = mode !== 'complete-google' && isFirebaseConfigured && !inTelegramWebView;
  const showPhonePasswordTabs = mode !== 'complete-google' && (!isFirebaseConfigured || inTelegramWebView);
  const showAuthForm = mode === 'complete-google' || !isFirebaseConfigured || inTelegramWebView;

  const displayError = error || (externalError ? tDynamic(externalError) : null);

  useEffect(() => {
    if (!open) return;
    if (pendingGoogleUser) {
      setMode('complete-google');
      setUsername((prev) => prev || pendingGoogleUser.displayName || '');
    } else {
      setMode(initialMode);
    }
    setError(null);
    setShowGisButtonFallback(false);
    if (isFirebaseConfigured && !isTelegramWebView()) {
      void prewarmGoogleOneTap();
    }
  }, [open, initialMode, pendingGoogleUser]);

  useEffect(() => {
    if (
      !open ||
      !showGisButtonFallback ||
      mode === 'complete-google' ||
      !isFirebaseConfigured ||
      inTelegramWebView
    ) {
      return;
    }
    const el = gisButtonContainerRef.current;
    if (!el) return;
    void renderGoogleOneTapButton(
      el,
      () => {
        setError(null);
        setLoading(false);
      },
      (msg) => {
        setError(tDynamic(msg));
        setLoading(false);
      }
    );
  }, [open, showGisButtonFallback, mode, inTelegramWebView, tDynamic]);

  if (!open) return null;

  const handleGoogleSignIn = async () => {
    setError(null);
    onClearExternalError?.();
    setLoading(true);
    try {
      const res = await signInWithGoogleOneTap();
      if (res.cancelled) {
        setShowGisButtonFallback(true);
      }
    } catch (err) {
      const msg = err instanceof Error ? tDynamic(err.message) : copy.auth.errGoogleFailed;
      setError(msg);
      setShowGisButtonFallback(true);
    } finally {
      setLoading(false);
    }
  };

  const handleSwitchGoogleAccount = async () => {
    setError(null);
    onClearExternalError?.();
    setLoading(true);
    try {
      await signOutFirebase();
      setMode('login');
      setUsername('');
      setPhoneNumber('');
    } catch (err) {
      setError(err instanceof Error ? tDynamic(err.message) : copy.auth.errSignOutFailed);
    } finally {
      setLoading(false);
    }
  };

  const handleCompleteGoogleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!pendingGoogleUser) return;
    setError(null);
    onClearExternalError?.();
    setLoading(true);
    try {
      const profile = await completeGoogleProfileOnboarding({
        firebaseUser: pendingGoogleUser,
        fullName: username,
        phoneNumber,
      });
      onGoogleProfileCompleted?.(profile);
      onClose();
    } catch (err) {
      setError(tDynamic(formatFirestoreUserError(err)));
    } finally {
      setLoading(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (mode === 'complete-google') {
      await handleCompleteGoogleSubmit(e);
      return;
    }

    setError(null);
    onClearExternalError?.();
    setLoading(true);

    try {
      const endpoint = mode === 'register' ? '/api/auth/register' : '/api/auth/login';
      const payload =
        mode === 'register'
          ? { username: username.trim(), phoneNumber: phoneNumber.trim(), password }
          : { phoneNumber: phoneNumber.trim(), password };

      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data =
        (await safeJson<Partial<AuthResponse> & { error?: string }>(res)) ?? {};

      if (!res.ok || !data.authToken || !data.user) {
        setError(data.error ? tDynamic(data.error) : copy.auth.errAuthFailed);
        return;
      }

      setPassword('');
      onAuthenticated(data as AuthResponse);
    } catch {
      setError(copy.auth.errNetwork);
    } finally {
      setLoading(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-[120] flex items-center justify-center bg-black/80 p-4 backdrop-blur-xs overflow-y-auto"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-labelledby="auth-modal-title"
    >
      <div
        className="w-full max-w-[440px] rounded-2xl border border-[#D4AF37]/30 bg-[#13201A] p-5 sm:p-6 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-4">
          <div className="min-w-0">
            <h2 id="auth-modal-title" className="font-display text-xl font-bold text-[#F3F6F4]">
              {mode === 'complete-google'
                ? copy.auth.completeProfileTitle
                : mode === 'login'
                  ? copy.auth.signInTitle
                  : copy.auth.createAccountTitle}
            </h2>
            <p className="mt-1 text-xs text-[#A3B3AA]">
              {mode === 'complete-google'
                ? `${copy.auth.completeProfilePrefix} ${pendingGoogleUser?.email ?? copy.auth.googleAccountFallback}. ${copy.auth.completeProfileSuffix}`
                : isFirebaseConfigured && !inTelegramWebView
                  ? copy.auth.googleSubtitle
                  : mode === 'login'
                    ? copy.auth.phoneLoginSubtitle
                    : copy.auth.phoneRegisterSubtitle}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={copy.auth.closeModal}
            className="rounded-lg border border-white/10 p-1.5 text-[#A3B3AA] hover:text-[#F3F6F4] cursor-pointer shrink-0"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div
          role="note"
          data-testid="auth-withdrawal-reminder"
          className="mt-4 flex items-start gap-2.5 rounded-xl border border-amber-500/35 bg-amber-500/10 p-3.5 text-xs leading-relaxed text-amber-200"
        >
          <AlertCircle className="h-4 w-4 shrink-0 text-amber-400 mt-0.5" />
          <p>
            <strong className="font-semibold text-amber-300">{copy.auth.importantLabel}</strong>{' '}
            {copy.auth.withdrawalReminder}
          </p>
        </div>

        {showGoogleSection && (
          <div className="mt-5 space-y-3">
            <button
              type="button"
              disabled={loading}
              onClick={handleGoogleSignIn}
              data-testid="google-signin-button"
              className="flex w-full items-center justify-center gap-2.5 rounded-lg bg-[#D4AF37] px-4 py-3 text-sm font-semibold text-[#0A110E] hover:bg-[#E5C158] disabled:opacity-50 transition-colors cursor-pointer"
            >
              <ShieldCheck className="h-4 w-4" />
              <span>{loading ? copy.auth.signingIn : copy.auth.continueGoogle}</span>
            </button>
            {showGisButtonFallback && (
              <div
                ref={gisButtonContainerRef}
                data-testid="google-gis-button-fallback"
                className="flex min-h-[44px] w-full items-center justify-center overflow-hidden rounded-lg border border-white/10 bg-[#0E1814] py-1"
              />
            )}
            {displayError && (
              <p
                role="alert"
                className="rounded-lg border border-[#DC2626]/40 bg-[#DC2626]/10 px-3 py-2 text-xs leading-relaxed text-[#FCA5A5]"
              >
                {displayError}
              </p>
            )}
            <p className="text-center text-[11px] text-[#8E9F96]">
              {copy.auth.googleVerifyHint}
            </p>
          </div>
        )}

        {inTelegramWebView && mode !== 'complete-google' && hasTelegramContext && onRetryTelegramAuth && (
          <div className="mt-4">
            <button
              type="button"
              disabled={loading}
              onClick={() => {
                setError(null);
                onClearExternalError?.();
                setLoading(true);
                void onRetryTelegramAuth()
                  .then((ok) => {
                    if (ok) {
                      onClose();
                    } else {
                      setError(tDynamic(copy.app.telegramAuthFailed));
                    }
                  })
                  .catch(() => {
                    setError(tDynamic(copy.app.telegramAuthFailed));
                  })
                  .finally(() => {
                    setLoading(false);
                  });
              }}
              data-testid="telegram-retry-signin-button"
              className="flex w-full items-center justify-center gap-2 rounded-lg bg-[#229ED9] px-4 py-2.5 text-sm font-semibold text-white hover:bg-[#1E8EC3] disabled:opacity-50 transition-colors cursor-pointer"
            >
              <ShieldCheck className="h-4 w-4" />
              <span>{loading ? copy.auth.pleaseWait : 'Telegram'}</span>
            </button>
          </div>
        )}

        {showPhonePasswordTabs && (
          <div className="mt-3 grid grid-cols-2 gap-1 rounded-xl border border-white/10 bg-[#0E1814] p-1">
            <button
              type="button"
              onClick={() => {
                setMode('login');
                setError(null);
              }}
              className={`rounded-lg py-2 text-xs font-semibold transition-colors cursor-pointer ${
                mode === 'login'
                  ? 'bg-[#D4AF37] text-[#0A110E]'
                  : 'text-[#A3B3AA] hover:text-[#F3F6F4]'
              }`}
            >
              {copy.auth.loginTab}
            </button>
            <button
              type="button"
              onClick={() => {
                setMode('register');
                setError(null);
              }}
              className={`rounded-lg py-2 text-xs font-semibold transition-colors cursor-pointer ${
                mode === 'register'
                  ? 'bg-[#D4AF37] text-[#0A110E]'
                  : 'text-[#A3B3AA] hover:text-[#F3F6F4]'
              }`}
            >
              {copy.auth.registerTab}
            </button>
          </div>
        )}

        {showAuthForm && (
          <form onSubmit={handleSubmit} className="mt-4 space-y-4">
            {(mode === 'register' || mode === 'complete-google') && (
              <div>
                <label className="block text-xs font-medium text-[#CBD5CF]">
                  {copy.auth.fullNameLabel}
                </label>
                <div className="relative mt-1.5">
                  <User className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[#8E9F96]" />
                  <input
                    type="text"
                    required
                    minLength={2}
                    maxLength={60}
                    value={username}
                    onChange={(e) => setUsername(e.target.value)}
                    placeholder={copy.auth.fullNamePlaceholder}
                    className="w-full rounded-lg border border-white/15 bg-[#0E1814] py-2.5 pl-9 pr-3.5 text-sm text-[#F3F6F4] focus:border-[#D4AF37] focus:outline-none"
                  />
                </div>
              </div>
            )}

            <div>
              <label className="block text-xs font-medium text-[#CBD5CF]">
                {copy.auth.phoneLabel}
              </label>
              <div className="relative mt-1.5">
                <Phone className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[#8E9F96]" />
                <input
                  type="tel"
                  required
                  value={phoneNumber}
                  onChange={(e) => setPhoneNumber(e.target.value)}
                  placeholder={copy.auth.phonePlaceholder}
                  className="w-full rounded-lg border border-white/15 bg-[#0E1814] py-2.5 pl-9 pr-3.5 font-mono text-sm text-[#F3F6F4] focus:border-[#D4AF37] focus:outline-none"
                />
              </div>
            </div>

            {mode !== 'complete-google' && (
              <div>
                <label className="block text-xs font-medium text-[#CBD5CF]">
                  {copy.auth.passwordLabel}
                </label>
                <div className="relative mt-1.5">
                  <Lock className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[#8E9F96]" />
                  <input
                    type="password"
                    required
                    minLength={6}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder={copy.auth.passwordPlaceholder}
                    className="w-full rounded-lg border border-white/15 bg-[#0E1814] py-2.5 pl-9 pr-3.5 text-sm text-[#F3F6F4] focus:border-[#D4AF37] focus:outline-none"
                  />
                </div>
              </div>
            )}

            {displayError && (
              <p
                role="alert"
                className="rounded-lg border border-[#DC2626]/40 bg-[#DC2626]/10 px-3 py-2 text-xs leading-relaxed text-[#FCA5A5]"
              >
                {displayError}
              </p>
            )}

            <button
              type="submit"
              disabled={loading}
              className="w-full rounded-lg bg-[#D4AF37] px-4 py-2.5 text-sm font-semibold text-[#0A110E] hover:bg-[#E5C158] disabled:opacity-50 transition-colors cursor-pointer"
            >
              {loading
                ? copy.auth.pleaseWait
                : mode === 'complete-google'
                  ? copy.auth.saveProfileClaim
                  : mode === 'login'
                    ? copy.auth.loginTab
                    : copy.auth.createAccountClaim}
            </button>

            {mode === 'complete-google' && (
              <button
                type="button"
                disabled={loading}
                onClick={handleSwitchGoogleAccount}
                className="w-full text-center text-[11px] text-[#A3B3AA] hover:text-[#F3F6F4] transition-colors cursor-pointer disabled:opacity-50"
              >
                {copy.auth.useDifferentGoogle}
              </button>
            )}
          </form>
        )}
      </div>
    </div>
  );
}
