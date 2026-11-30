import { useEffect, useState } from 'react';
import { AlertTriangle, CheckCircle2, Landmark, Save, Smartphone } from 'lucide-react';
import type { PreferredPayoutMethod, UserProfile } from '../shared/types';

interface PayoutAccountsPanelProps {
  user: UserProfile;
  authToken: string | null;
  onUserUpdated: (user: UserProfile) => void;
}

export function PayoutAccountsPanel({
  user,
  authToken,
  onUserUpdated,
}: PayoutAccountsPanelProps) {
  const [preferredMethod, setPreferredMethod] = useState<PreferredPayoutMethod>(
    user.payoutSettings?.preferredMethod ?? 'Telebirr'
  );
  const [telebirrPhone, setTelebirrPhone] = useState(
    user.payoutSettings?.telebirr?.phoneNumber ?? user.phoneNumber ?? ''
  );
  const [telebirrHolder, setTelebirrHolder] = useState(
    user.payoutSettings?.telebirr?.accountHolderName ?? user.displayName ?? ''
  );
  const [cbeAccount, setCbeAccount] = useState(
    user.payoutSettings?.cbe?.accountNumber ?? ''
  );
  const [cbeHolder, setCbeHolder] = useState(
    user.payoutSettings?.cbe?.accountHolderName ?? ''
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);

  useEffect(() => {
    setPreferredMethod(user.payoutSettings?.preferredMethod ?? 'Telebirr');
    setTelebirrPhone(user.payoutSettings?.telebirr?.phoneNumber ?? user.phoneNumber ?? '');
    setTelebirrHolder(
      user.payoutSettings?.telebirr?.accountHolderName ?? user.displayName ?? ''
    );
    setCbeAccount(user.payoutSettings?.cbe?.accountNumber ?? '');
    setCbeHolder(user.payoutSettings?.cbe?.accountHolderName ?? '');
  }, [user]);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSuccess(null);
    setSaving(true);

    try {
      const payload = {
        preferredMethod,
        telebirr:
          telebirrPhone.trim() || telebirrHolder.trim()
            ? {
                phoneNumber: telebirrPhone.trim(),
                accountHolderName: telebirrHolder.trim(),
              }
            : undefined,
        cbe:
          cbeAccount.trim() || cbeHolder.trim()
            ? {
                accountNumber: cbeAccount.trim(),
                accountHolderName: cbeHolder.trim(),
              }
            : undefined,
      };

      if (user.authProvider === 'google') {
        const { normalizePhone, updateUserPayoutSettingsInFirestore } = await import(
          '../services/firestoreService'
        );

        let nextTelebirr = user.payoutSettings?.telebirr;
        if (payload.telebirr) {
          const normalizedPhone = normalizePhone(payload.telebirr.phoneNumber);
          if (!normalizedPhone) {
            setError('Please enter a valid Telebirr phone number.');
            return;
          }
          if (user.phoneNumber && normalizedPhone !== user.phoneNumber) {
            setError(
              `Telebirr phone number must match your registered account phone number (${user.phoneNumber}).`
            );
            return;
          }
          const holder = payload.telebirr.accountHolderName.slice(0, 60);
          if (holder.length < 3) {
            setError(
              'Please enter your full name matching your Telebirr account (at least 3 characters).'
            );
            return;
          }
          nextTelebirr = { phoneNumber: normalizedPhone, accountHolderName: holder };
        }

        let nextCbe = user.payoutSettings?.cbe;
        if (payload.cbe) {
          const cleanAccount = payload.cbe.accountNumber.replace(/[\s-]+/g, '').trim();
          if (!/^\d{8,20}$/.test(cleanAccount)) {
            setError('Please enter a valid CBE account number (8 to 20 digits).');
            return;
          }
          const holder = payload.cbe.accountHolderName.slice(0, 60);
          if (holder.length < 3) {
            setError(
              'Please enter your full name matching your CBE bank account (at least 3 characters).'
            );
            return;
          }
          nextCbe = { accountNumber: cleanAccount, accountHolderName: holder };
        }

        if (preferredMethod === 'Telebirr' && !nextTelebirr) {
          setError('Please fill in your Telebirr phone number and matching account holder name.');
          return;
        }
        if (preferredMethod === 'CBE' && !nextCbe) {
          setError('Please fill in your CBE account number and matching account holder full name.');
          return;
        }

        const nextPayoutSettings = {
          preferredMethod,
          ...(nextTelebirr ? { telebirr: nextTelebirr } : {}),
          ...(nextCbe ? { cbe: nextCbe } : {}),
        };

        await updateUserPayoutSettingsInFirestore(user.id, nextPayoutSettings);
        const updatedUser: UserProfile = {
          ...user,
          payoutSettings: nextPayoutSettings,
        };

        if (authToken) {
          void fetch('/api/users/payout-accounts', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${authToken}`,
            },
            body: JSON.stringify(payload),
          }).catch(() => {});
        }

        onUserUpdated(updatedUser);
        setSuccess(
          `Saved payout details (${preferredMethod} set as preferred for withdrawals) in Firestore.`
        );
        return;
      }

      if (!authToken) {
        setError('Please sign in again to save payout account details.');
        return;
      }

      const res = await fetch('/api/users/payout-accounts', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${authToken}`,
        },
        body: JSON.stringify(payload),
      });
      const data = (await res.json()) as { user?: UserProfile; error?: string };
      if (!res.ok || !data.user) {
        setError(data.error || 'Failed to save payout account details.');
        return;
      }

      onUserUpdated(data.user);
      setSuccess(
        `Saved payout details (${data.user.payoutSettings?.preferredMethod ?? preferredMethod} set as preferred for withdrawals).`
      );
    } catch (err) {
      setError(
        err instanceof Error ? err.message : 'Network error while saving payout details.'
      );
    } finally {
      setSaving(false);
    }
  };

  return (
    <form
      onSubmit={handleSave}
      data-testid="payout-accounts-panel"
      className="space-y-5 rounded-2xl border border-white/10 bg-[#13201A] p-6"
    >
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/10 pb-4">
        <div>
          <h2 className="font-display text-lg font-semibold text-[#F3F6F4]">
            Saved Withdrawal Payout Accounts
          </h2>
          <p className="mt-0.5 text-xs text-[#A3B3AA]">
            Register your personal Telebirr and CBE details for instant auto-fill when requesting withdrawals.
          </p>
        </div>

        <div className="inline-flex items-center gap-1 rounded-xl border border-white/10 bg-[#0E1814] p-1">
          {(['Telebirr', 'CBE'] as const).map((method) => (
            <button
              key={method}
              type="button"
              onClick={() => {
                setPreferredMethod(method);
                setError(null);
                setSuccess(null);
              }}
              className={`rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap ${
                preferredMethod === method
                  ? 'bg-[#D4AF37] text-[#0A110E]'
                  : 'text-[#A3B3AA] hover:text-[#F3F6F4]'
              }`}
            >
              Prefer {method}
            </button>
          ))}
        </div>
      </div>

      <div className="flex items-start gap-2.5 rounded-xl border border-amber-500/30 bg-amber-500/10 p-3.5 text-xs text-amber-200">
        <AlertTriangle className="h-4 w-4 shrink-0 text-amber-400 mt-0.5" />
        <p>
          Your account holder full name should match your registered Telebirr or CBE bank account
          exactly to prevent withdrawal delays.
        </p>
      </div>

      <div className="grid grid-cols-1 gap-6 md:grid-cols-2">
        {/* Telebirr Account */}
        <div className="space-y-3 rounded-xl border border-white/10 bg-[#0E1814] p-4">
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-2 text-xs font-semibold text-[#F3F6F4]">
              <Smartphone className="h-4 w-4 text-[#D4AF37]" />
              Telebirr Account
            </span>
            {preferredMethod === 'Telebirr' && (
              <span className="font-mono text-[11px] font-semibold text-[#4ADE80]">
                Preferred
              </span>
            )}
          </div>

          <div>
            <label className="block text-[11px] text-[#8E9F96]">
              Registered Phone Number (matches account phone)
            </label>
            <input
              type="tel"
              value={telebirrPhone}
              onChange={(e) => setTelebirrPhone(e.target.value)}
              placeholder={user.phoneNumber || '09XXXXXXXX'}
              className="mt-1 w-full rounded-lg border border-white/15 bg-[#13201A] px-3 py-2 font-mono text-xs text-[#F3F6F4] focus:border-[#D4AF37] focus:outline-none"
            />
          </div>

          <div>
            <label className="block text-[11px] text-[#8E9F96]">
              Telebirr Account Holder Full Name
            </label>
            <input
              type="text"
              value={telebirrHolder}
              onChange={(e) => setTelebirrHolder(e.target.value)}
              placeholder="Full name on Telebirr"
              maxLength={60}
              className="mt-1 w-full rounded-lg border border-white/15 bg-[#13201A] px-3 py-2 text-xs text-[#F3F6F4] focus:border-[#D4AF37] focus:outline-none"
            />
          </div>
        </div>

        {/* CBE Account */}
        <div className="space-y-3 rounded-xl border border-white/10 bg-[#0E1814] p-4">
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-2 text-xs font-semibold text-[#F3F6F4]">
              <Landmark className="h-4 w-4 text-[#D4AF37]" />
              CBE Bank Account
            </span>
            {preferredMethod === 'CBE' && (
              <span className="font-mono text-[11px] font-semibold text-[#4ADE80]">
                Preferred
              </span>
            )}
          </div>

          <div>
            <label className="block text-[11px] text-[#8E9F96]">
              CBE Account Number
            </label>
            <input
              type="text"
              inputMode="numeric"
              value={cbeAccount}
              onChange={(e) => setCbeAccount(e.target.value)}
              placeholder="1000XXXXXXXXX"
              className="mt-1 w-full rounded-lg border border-white/15 bg-[#13201A] px-3 py-2 font-mono text-xs text-[#F3F6F4] focus:border-[#D4AF37] focus:outline-none"
            />
          </div>

          <div>
            <label className="block text-[11px] text-[#8E9F96]">
              CBE Account Holder Full Name
            </label>
            <input
              type="text"
              value={cbeHolder}
              onChange={(e) => setCbeHolder(e.target.value)}
              placeholder="Full name on CBE account"
              maxLength={60}
              className="mt-1 w-full rounded-lg border border-white/15 bg-[#13201A] px-3 py-2 text-xs text-[#F3F6F4] focus:border-[#D4AF37] focus:outline-none"
            />
          </div>
        </div>
      </div>

      {error && (
        <p className="rounded-lg border border-[#DC2626]/40 bg-[#DC2626]/10 px-3.5 py-2.5 text-xs text-[#FCA5A5]">
          {error}
        </p>
      )}
      {success && (
        <div className="flex items-center gap-2 rounded-lg border border-[#16A34A]/40 bg-[#16A34A]/10 px-3.5 py-2.5 text-xs text-[#86EFAC]">
          <CheckCircle2 className="h-4 w-4 shrink-0" />
          <span>{success}</span>
        </div>
      )}

      <div className="flex justify-end">
        <button
          type="submit"
          disabled={saving}
          className="inline-flex items-center gap-2 rounded-lg bg-[#D4AF37] px-5 py-2.5 text-xs font-semibold text-[#0A110E] hover:bg-[#E5C158] disabled:opacity-50 transition-colors cursor-pointer"
        >
          <Save className="h-3.5 w-3.5" />
          {saving ? 'Saving Payout Accounts...' : 'Save Payout Details'}
        </button>
      </div>
    </form>
  );
}
