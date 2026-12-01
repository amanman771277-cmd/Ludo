import { useEffect, useState } from 'react';
import { AlertCircle, X, Lock, Phone, User, ShieldCheck, ExternalLink } from 'lucide-react';
import type { User as FirebaseUser } from 'firebase/auth';
import { isFirebaseConfigured } from '../firebase';
import { useI18n } from '../i18n/LanguageContext';
import {
  canUseRedirectAuth,
  completeGoogleProfileOnboarding,
  formatFirestoreUserError,
  signInWithGooglePopup,
  signInWithGoogleRedirect,
  signOutFirebase,
} from '../services/firestoreService';
import type { AuthResponse, UserProfile } from '../shared/types';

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
}: AuthModalProps) {
  const { copy, tDynamic } = useI18n();
  const [mode, setMode] = useState<AuthModalMode>(initialMode);
  const [username, setUsername] = useState('');
  const [phoneNumber, setPhoneNumber] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [showRedirectFallback, setShowRedirectFallback] = useState(false);

  const allowRedirect = canUseRedirectAuth();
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
    setShowRedirectFallback(false);
  }, [open, initialMode, pendingGoogleUser]);

  if (!open) return null;

  const handleGoogleSignIn = async () => {
    setError(null);
    onClearExternalError?.();
    setLoading(true);
    let redirected = false;
    try {
      const res = await signInWithGooglePopup();
      redirected = res.redirected;
    } catch (err) {
      const msg = err instanceof Error ? tDynamic(err.message) : copy.auth.errGoogleFailed;
      setError(msg);
      if (allowRedirect) {
        setShowRedirectFallback(true);
      }
    } finally {
      if (!redirected) {
        setLoading(false);
      }
    }
  };

  const handleGoogleRedirectSignIn = async () => {
    setError(null);
    onClearExternalError?.();
    setLoading(true);
    try {
      await signInWithGoogleRedirect();
    } catch (err) {
      setError(err instanceof Error ? tDynamic(err.message) : copy.auth.errGoogleRedirectFailed);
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
      const data = (await res.json()) as Partial<AuthResponse> & { error?: string };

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
                : isFirebaseConfigured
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

        {mode !== 'complete-google' && isFirebaseConfigured && (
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
            {allowRedirect && (
              <button
                type="button"
                disabled={loading}
                onClick={handleGoogleRedirectSignIn}
                data-testid="google-redirect-signin-button"
                className={`flex w-full items-center justify-center gap-2 rounded-lg border px-4 py-2 text-xs font-medium transition-colors cursor-pointer disabled:opacity-50 ${
                  showRedirectFallback
                    ? 'border-[#D4AF37]/60 bg-[#D4AF37]/10 text-[#F8E7A6] hover:bg-[#D4AF37]/20'
                    : 'border-white/15 bg-[#0E1814] text-[#CBD5CF] hover:border-white/30 hover:text-white'
                }`}
              >
                <ExternalLink className="h-3.5 w-3.5" />
                <span>{copy.auth.signInRedirect}</span>
              </button>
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

        {mode !== 'complete-google' && !isFirebaseConfigured && (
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

        {(mode === 'complete-google' || !isFirebaseConfigured) && (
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
