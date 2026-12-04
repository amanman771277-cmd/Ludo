import { useEffect, useRef, useState } from 'react';
import {
  Upload,
  ScanSearch,
  Clock,
  CheckCircle2,
  AlertTriangle,
  SendHorizontal,
  LogIn,
  ChevronDown,
  ChevronUp,
} from 'lucide-react';
import { useI18n } from '../i18n/LanguageContext';
import type {
  DepositRecord,
  LedgerEntry,
  OcrExtractionResult,
  SystemConfig,
  UserProfile,
  WithdrawalRequest,
} from '../shared/types';
import { PayoutAccountsPanel } from './PayoutAccountsPanel';
import { auth } from '../firebase';
import {
  checkTxReferenceDuplicateInFirestore,
  createWithdrawalInFirestore,
  reconcilePendingDepositInBackend,
  rejectUnmatchedDepositInBackend,
  submitDepositInFirestore,
} from '../services/firestoreService';
import { toSafeArray } from '../services/dbMappers';
import { getClubAuthHeaders, safeJson } from '../utils/safeFetch';

const CLOUDINARY_CLOUD_NAME = 'du5fpqadb';
const CLOUDINARY_UPLOAD_PRESET = 'Ludovico';

interface WalletViewProps {
  user: UserProfile | null;
  authToken: string | null;
  config: SystemConfig;
  deposits: DepositRecord[];
  withdrawals: WithdrawalRequest[];
  ledger: LedgerEntry[];
  onRequireAuth: () => void;
  onUserUpdated: (user: UserProfile) => void;
  onDepositQueued: (payload: { deposits: DepositRecord[]; ledger: LedgerEntry[] }) => void;
  onWithdrawalCreated: (payload: {
    user: UserProfile;
    withdrawals: WithdrawalRequest[];
    ledger: LedgerEntry[];
  }) => void;
}

type WalletTab = 'deposit' | 'withdraw' | 'ledger';

function formatCountdown(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  return [hrs, mins, secs].map((n) => String(n).padStart(2, '0')).join(':');
}

export function WalletView({
  user,
  authToken,
  config,
  deposits,
  withdrawals,
  ledger,
  onRequireAuth,
  onUserUpdated,
  onDepositQueued,
  onWithdrawalCreated,
}: WalletViewProps) {
  const { copy, tStatus, tChannel, tDynamic } = useI18n();
  const safeDeposits = toSafeArray<DepositRecord>(deposits);
  const safeWithdrawals = toSafeArray<WithdrawalRequest>(withdrawals);
  const safeLedger = toSafeArray<LedgerEntry>(ledger);

  const [tab, setTab] = useState<WalletTab>('deposit');
  const [now, setNow] = useState(() => Date.now());

  const [depositAmount, setDepositAmount] = useState<string>('500');
  const [paymentMethod, setPaymentMethod] = useState<string>('Telebirr');
  const [screenshotDataUrl, setScreenshotDataUrl] = useState<string>('');
  const [uploadedUrl, setUploadedUrl] = useState<string>('');
  const [uploadProvider, setUploadProvider] = useState<'cloudinary' | 'inline' | null>(null);
  const [uploadingImage, setUploadingImage] = useState(false);
  const [analyzing, setAnalyzing] = useState(false);
  const [ocrError, setOcrError] = useState<string | null>(null);
  const [ocrResult, setOcrResult] = useState<OcrExtractionResult | null>(null);
  const [duplicateDetected, setDuplicateDetected] = useState(false);
  const [manualTxCode, setManualTxCode] = useState('');
  const [showOptionalReceipt, setShowOptionalReceipt] = useState(false);
  const [submittingDeposit, setSubmittingDeposit] = useState(false);
  const [depositSuccess, setDepositSuccess] = useState<string | null>(null);
  const [depositConfirmedBanner, setDepositConfirmedBanner] = useState<string | null>(null);
  const seenDepositStatusRef = useRef<Map<string, DepositRecord['status']>>(new Map());
  const seenDepositUserIdRef = useRef<string | null>(null);
  const depositListSeededRef = useRef(false);

  const [withdrawAmount, setWithdrawAmount] = useState<string>('200');
  const [payoutMethod, setPayoutMethod] = useState<string>('Telebirr');
  const [payoutAccount, setPayoutAccount] = useState<string>('');
  const [accountHolder, setAccountHolder] = useState<string>(user?.displayName ?? '');
  const [withdrawError, setWithdrawError] = useState<string | null>(null);
  const [withdrawSuccess, setWithdrawSuccess] = useState<string | null>(null);
  const [submittingWithdraw, setSubmittingWithdraw] = useState(false);

  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);

  useEffect(() => {
    const uid = user?.id ?? null;
    if (seenDepositUserIdRef.current !== uid) {
      seenDepositUserIdRef.current = uid;
      seenDepositStatusRef.current = new Map();
      depositListSeededRef.current = false;
      setDepositConfirmedBanner(null);
    }
    if (!uid) return;

    const currentMap = seenDepositStatusRef.current;
    if (!depositListSeededRef.current) {
      for (const dep of safeDeposits) {
        currentMap.set(dep.id, dep.status);
      }
      depositListSeededRef.current = true;
      return;
    }

    for (const dep of safeDeposits) {
      const prevStatus = currentMap.get(dep.id);
      if (dep.status === 'Verified' && prevStatus === 'Pending Review') {
        setDepositSuccess(null);
        setOcrError(null);
        setDepositConfirmedBanner(
          `${copy.wallet.depositConfirmedBannerPrefix} ${dep.requestedAmountETB.toLocaleString()} ${copy.wallet.depositConfirmedBannerMid} ${dep.transactionCode}${copy.wallet.depositConfirmedBannerSuffix}`
        );
      } else if (dep.status === 'Rejected' && prevStatus === 'Pending Review') {
        setDepositSuccess(null);
        setDepositConfirmedBanner(null);
        setOcrError(
          `${copy.wallet.depositRejectedBannerPrefix} ${dep.transactionCode} ${copy.wallet.depositRejectedBannerSuffix}${dep.adminNote ? ` (${tDynamic(dep.adminNote)})` : ''}`
        );
      }
      currentMap.set(dep.id, dep.status);
    }
  }, [user?.id, safeDeposits, copy, tDynamic]);

  useEffect(() => {
    const saved = user?.payoutSettings;
    if (saved) {
      if (saved.preferredMethod === 'CBE' && saved.cbe) {
        setPayoutMethod('CBE Bank');
        setPayoutAccount(saved.cbe.accountNumber);
        setAccountHolder(saved.cbe.accountHolderName);
        return;
      }
      if (saved.telebirr) {
        setPayoutMethod('Telebirr');
        setPayoutAccount(saved.telebirr.phoneNumber);
        setAccountHolder(saved.telebirr.accountHolderName);
        return;
      }
      if (saved.cbe) {
        setPayoutMethod('CBE Bank');
        setPayoutAccount(saved.cbe.accountNumber);
        setAccountHolder(saved.cbe.accountHolderName);
        return;
      }
    }
    if (user?.phoneNumber) {
      setPayoutAccount((prev) => prev || user.phoneNumber || '');
    }
    if (user?.displayName) {
      setAccountHolder((prev) => prev || user.displayName);
    }
  }, [user?.payoutSettings, user?.phoneNumber, user?.displayName]);

  const applySavedPayoutPreset = (target: 'Telebirr' | 'CBE') => {
    const saved = user?.payoutSettings;
    if (target === 'Telebirr' && saved?.telebirr) {
      setPayoutMethod('Telebirr');
      setPayoutAccount(saved.telebirr.phoneNumber);
      setAccountHolder(saved.telebirr.accountHolderName);
    } else if (target === 'CBE' && saved?.cbe) {
      setPayoutMethod('CBE Bank');
      setPayoutAccount(saved.cbe.accountNumber);
      setAccountHolder(saved.cbe.accountHolderName);
    }
  };

  useEffect(() => {
    if (!user || (!authToken && user.authProvider !== 'google')) return;
    const trimmed = manualTxCode.trim();
    if (trimmed.length < 5) {
      setDuplicateDetected(false);
      return;
    }

    let cancelled = false;
    const timer = setTimeout(async () => {
      try {
        if (user?.authProvider === 'google') {
          const dup = await checkTxReferenceDuplicateInFirestore(trimmed);
          if (!cancelled) {
            setDuplicateDetected(dup);
          }
          return;
        }

        if (!authToken) return;
        const res = await fetch(
          `/api/deposits/check-ref?code=${encodeURIComponent(trimmed)}`,
          {
            headers: { Authorization: `Bearer ${authToken}` },
          }
        );
        if (!res.ok || cancelled) return;
        const data = (await safeJson<{ duplicate?: boolean }>(res)) ?? {};
        if (!cancelled) {
          setDuplicateDetected(Boolean(data.duplicate));
        }
      } catch {
        // Submit transaction still enforces strict duplicate check
      }
    }, 220);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [authToken, manualTxCode, user]);

  if (!user || (!authToken && user.authProvider !== 'google')) {
    return (
      <section className="mx-auto max-w-[600px] px-4 sm:px-6 py-12 sm:py-16">
        <div className="rounded-2xl border border-white/10 bg-[#13201A] p-6 sm:p-8 text-center">
          <h1 className="font-display text-2xl font-bold text-[#F3F6F4]">{copy.wallet.title}</h1>
          <p className="mt-2 text-sm text-[#A3B3AA]">
            {copy.wallet.signInPrompt}
          </p>
          <button
            type="button"
            onClick={onRequireAuth}
            className="mt-6 inline-flex items-center gap-2 rounded-lg bg-[#D4AF37] px-5 py-2.5 text-sm font-semibold text-[#0A110E] hover:bg-[#E5C158] transition-colors cursor-pointer"
          >
            <LogIn className="h-4 w-4" />
            {copy.wallet.loginOrRegister}
          </button>
        </div>
      </section>
    );
  }

  const cooldownRemainingMs =
    user.lastDepositAt !== null
      ? Math.max(0, user.lastDepositAt + config.withdrawalCooldownMs - now)
      : 0;
  const isCooldownActive = cooldownRemainingMs > 0;

  const runAnalyzeForDataUrl = async (dataUrl: string) => {
    if (!authToken) {
      setOcrError(copy.wallet.errSessionSyncing);
      return;
    }
    setAnalyzing(true);
    setOcrError(null);
    try {
      const res = await fetch('/api/deposits/analyze', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${authToken}`,
        },
        body: JSON.stringify({ screenshotDataUrl: dataUrl }),
      });
      const data =
        (await safeJson<{
          extraction?: OcrExtractionResult;
          duplicateDetected?: boolean;
          duplicateMessage?: string;
          error?: string;
        }>(res)) ?? {};

      if (!res.ok || !data.extraction) {
        setOcrError(
          data.error ? tDynamic(data.error) : copy.wallet.errOcrFailed
        );
        return;
      }

      setOcrResult(data.extraction);
      setDuplicateDetected(Boolean(data.duplicateDetected));
      if (data.extraction.transactionCode && data.extraction.transactionCode !== 'UNREADABLE') {
        setManualTxCode(data.extraction.transactionCode);
      }
      if (data.extraction.amountETB) {
        setDepositAmount(String(data.extraction.amountETB));
      }
      if (data.extraction.paymentMethod && data.extraction.paymentMethod !== 'Unknown') {
        setPaymentMethod(data.extraction.paymentMethod);
      }
    } catch {
      setOcrError(copy.wallet.errOcrNetwork);
    } finally {
      setAnalyzing(false);
    }
  };

  const uploadReceiptUnsigned = async (fileOrDataUrl: File | string, fallbackDataUrl: string) => {
    setUploadingImage(true);
    try {
      const form = new FormData();
      form.append('file', fileOrDataUrl);
      form.append('upload_preset', CLOUDINARY_UPLOAD_PRESET);

      const directRes = await fetch(
        `https://api.cloudinary.com/v1_1/${CLOUDINARY_CLOUD_NAME}/image/upload`,
        {
          method: 'POST',
          body: form,
        }
      );
      if (directRes.ok) {
        const directData = (await safeJson<{ secure_url?: string }>(directRes)) ?? {};
        if (directData.secure_url) {
          setUploadedUrl(directData.secure_url);
          setUploadProvider('cloudinary');
          return;
        }
      }

      // Fallback relay through server unsigned upload if browser blocks direct Cloudinary request
      if (!authToken) return;
      const relayRes = await fetch('/api/deposits/upload', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${authToken}`,
        },
        body: JSON.stringify({ screenshotDataUrl: fallbackDataUrl }),
      });
      const relayData =
        (await safeJson<{
          url?: string;
          provider?: 'cloudinary' | 'inline';
        }>(relayRes)) ?? {};
      if (relayRes.ok && relayData.url) {
        setUploadedUrl(relayData.url);
        setUploadProvider(relayData.provider ?? 'cloudinary');
      }
    } catch {
      // Final unsigned upload will still run on /api/deposits/submit if needed
    } finally {
      setUploadingImage(false);
    }
  };

  const handleFileSelect = (file: File | undefined) => {
    if (!file) return;
    setOcrError(null);
    setOcrResult(null);
    setDuplicateDetected(false);
    setDepositSuccess(null);
    setUploadedUrl('');
    setUploadProvider(null);
    setManualTxCode('');

    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        const dataUrl = reader.result;
        setScreenshotDataUrl(dataUrl);
        void uploadReceiptUnsigned(file, dataUrl);
        void runAnalyzeForDataUrl(dataUrl);
      }
    };
    reader.readAsDataURL(file);
  };

  const handleAnalyzeScreenshot = async () => {
    if (!screenshotDataUrl) return;
    setDepositSuccess(null);
    await runAnalyzeForDataUrl(screenshotDataUrl);
  };

  const handleSubmitDeposit = async (e: React.FormEvent) => {
    e.preventDefault();
    setOcrError(null);
    setDepositSuccess(null);
    setDepositConfirmedBanner(null);
    setSubmittingDeposit(true);

    const txCodeToSubmit = (manualTxCode || ocrResult?.transactionCode || '').trim().toUpperCase();
    const attachedScreenshot = uploadedUrl || screenshotDataUrl;
    const amountNum = Number(depositAmount);

    try {
      if (user.authProvider === 'google') {
        if (!Number.isFinite(amountNum) || amountNum < config.minDepositETB) {
          setOcrError(`${copy.wallet.errMinDepositPrefix} ${config.minDepositETB} ETB.`);
          return;
        }
        if (amountNum > config.maxDepositETB) {
          setOcrError(`${copy.wallet.errMaxDepositPrefix} ${config.maxDepositETB.toLocaleString()} ETB.`);
          return;
        }

        let finalReceiptUrl = uploadedUrl;
        let finalProvider = uploadProvider ?? undefined;
        if (!finalReceiptUrl && screenshotDataUrl && authToken) {
          try {
            const relayRes = await fetch('/api/deposits/upload', {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${authToken}`,
              },
              body: JSON.stringify({ screenshotDataUrl }),
            });
            if (relayRes.ok) {
              const relayData =
                (await safeJson<{
                  url?: string;
                  provider?: 'cloudinary' | 'inline';
                }>(relayRes)) ?? {};
              if (relayData.url) {
                finalReceiptUrl = relayData.url;
                finalProvider = relayData.provider ?? 'cloudinary';
              }
            }
          } catch {
            // Proceed even if optional screenshot upload relay failed
          }
        }

        const mismatchFlag =
          typeof ocrResult?.amountETB === 'number' &&
          ocrResult.amountETB > 0 &&
          Math.abs(ocrResult.amountETB - amountNum) > 1;

        let createdDeposit: DepositRecord;
        try {
          createdDeposit = await submitDepositInFirestore({
            user,
            requestedAmountETB: amountNum,
            extractedAmountETB: ocrResult?.amountETB ?? null,
            transactionCode: txCodeToSubmit,
            paymentMethod,
            paymentDetails:
              ocrResult?.paymentDetails ??
              (finalReceiptUrl
                ? 'Submitted payment receipt screenshot'
                : 'Manual CBE / Telebirr Transaction ID submission'),
            confidence: ocrResult?.confidence ?? (finalReceiptUrl ? 'Medium' : 'High'),
            mismatchFlag,
            screenshotDataUrl: finalReceiptUrl || '',
            screenshotProvider: finalProvider,
          });
        } catch (fsErr) {
          const msg = fsErr instanceof Error ? fsErr.message : copy.wallet.errDepositSubmit;
          if (msg.includes('already been used')) {
            setDuplicateDetected(true);
            setOcrError(copy.wallet.duplicateTxError);
          } else {
            setOcrError(tDynamic(msg));
          }
          return;
        }

        if (createdDeposit.status === 'Verified') {
          setDepositConfirmedBanner(copy.wallet.depositConfirmedImmediate);
          setDepositSuccess(null);
          setScreenshotDataUrl('');
          setUploadedUrl('');
          setUploadProvider(null);
          setOcrResult(null);
          setManualTxCode('');
          setShowOptionalReceipt(false);
          setDuplicateDetected(false);
          return;
        }

        if (createdDeposit.status === 'Rejected') {
          setDepositSuccess(null);
          setDepositConfirmedBanner(null);
          if (createdDeposit.duplicateDetected) {
            setDuplicateDetected(true);
          }
          setOcrError(
            `${copy.wallet.depositRejectedBannerPrefix} ${createdDeposit.transactionCode} ${copy.wallet.depositRejectedBannerSuffix}${createdDeposit.adminNote ? ` (${tDynamic(createdDeposit.adminNote)})` : ''}`
          );
          return;
        }

        let matchedImmediately = false;
        let rejectedImmediately = false;
        let duplicateImmediately = false;
        let mismatchReason: string | undefined;
        let notifyCompleted = false;

        if (authToken) {
          try {
            const firebaseIdToken = auth?.currentUser
              ? await auth.currentUser.getIdToken().catch(() => undefined)
              : undefined;
            const notifyRes = await fetch('/api/deposits/firebase-notify', {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${authToken}`,
              },
              body: JSON.stringify({
                depositId: createdDeposit.id,
                transactionCode: createdDeposit.transactionCode,
                rejectIfNotFound: true,
                ...(firebaseIdToken ? { firebaseIdToken } : {}),
              }),
            });
            if (notifyRes.ok) {
              const notifyData =
                (await safeJson<{
                  matched?: boolean;
                  rejected?: boolean;
                  duplicate?: boolean;
                  mismatchReason?: string;
                }>(notifyRes)) ?? {};
              matchedImmediately = Boolean(notifyData.matched);
              rejectedImmediately = Boolean(notifyData.rejected);
              duplicateImmediately = Boolean(notifyData.duplicate);
              mismatchReason = notifyData.mismatchReason;
              notifyCompleted = matchedImmediately || rejectedImmediately;
            }
          } catch {
            // Fall through to direct client RTDB reconciliation fallback
          }
        }

        if (!notifyCompleted) {
          const clientOutcome = await reconcilePendingDepositInBackend(createdDeposit);
          if (clientOutcome.matched) {
            matchedImmediately = true;
          } else if (clientOutcome.rejected) {
            rejectedImmediately = true;
            duplicateImmediately = Boolean(clientOutcome.duplicate);
            mismatchReason = clientOutcome.mismatchReason;
          } else {
            const rej = await rejectUnmatchedDepositInBackend(createdDeposit);
            if (rej.rejected) {
              rejectedImmediately = true;
              mismatchReason = rej.reason;
            }
          }
        }

        if (matchedImmediately) {
          setDepositConfirmedBanner(copy.wallet.depositConfirmedImmediate);
          setDepositSuccess(null);
        } else if (rejectedImmediately) {
          setDepositSuccess(null);
          setDepositConfirmedBanner(null);
          if (duplicateImmediately) {
            setDuplicateDetected(true);
          }
          setOcrError(
            mismatchReason
              ? `${copy.wallet.depositRejectedBannerPrefix} ${createdDeposit.transactionCode} ${copy.wallet.depositRejectedBannerSuffix} (${tDynamic(mismatchReason)})`
              : `${copy.wallet.depositRejectedBannerPrefix} ${createdDeposit.transactionCode} ${copy.wallet.depositRejectedBannerSuffix}`
          );
          return;
        } else {
          setDepositSuccess(
            finalReceiptUrl
              ? copy.wallet.depositSavedWithReceipt
              : copy.wallet.depositSavedManual
          );
        }
        setScreenshotDataUrl('');
        setUploadedUrl('');
        setUploadProvider(null);
        setOcrResult(null);
        setManualTxCode('');
        setShowOptionalReceipt(false);
        setDuplicateDetected(false);
        return;
      }

      const res = await fetch('/api/deposits/submit', {
        method: 'POST',
        headers: getClubAuthHeaders(
          authToken,
          { 'Content-Type': 'application/json' },
          user.id
        ),
        body: JSON.stringify({
          requestedAmountETB: amountNum,
          extractedAmountETB: ocrResult?.amountETB ?? null,
          transactionCode: txCodeToSubmit,
          paymentMethod,
          paymentDetails:
            ocrResult?.paymentDetails ??
            (attachedScreenshot
              ? 'Submitted payment receipt screenshot'
              : 'Manual CBE / Telebirr Transaction ID submission'),
          confidence: ocrResult?.confidence ?? (attachedScreenshot ? 'Medium' : 'High'),
          screenshotDataUrl: attachedScreenshot || undefined,
        }),
      });
      const data =
        (await safeJson<{
          deposit?: DepositRecord;
          user?: UserProfile;
          deposits?: DepositRecord[];
          ledger?: LedgerEntry[];
          autoMatched?: boolean;
          rejected?: boolean;
          duplicate?: boolean;
          mismatchReason?: string;
          error?: string;
        }>(res)) ?? {};

      if (!res.ok) {
        if (res.status === 409) {
          setDuplicateDetected(true);
        }
        setOcrError(data.error ? tDynamic(data.error) : copy.wallet.errDepositSubmit);
        return;
      }

      if (data.user) {
        onUserUpdated(data.user);
      }
      if (data.deposits && data.ledger) {
        onDepositQueued({ deposits: data.deposits, ledger: data.ledger });
      }
      if (data.autoMatched) {
        setDepositConfirmedBanner(copy.wallet.depositConfirmedImmediate);
        setDepositSuccess(null);
      } else if (data.rejected) {
        setDepositSuccess(null);
        setDepositConfirmedBanner(null);
        if (data.duplicate) {
          setDuplicateDetected(true);
        }
        setOcrError(
          data.mismatchReason
            ? `${copy.wallet.depositRejectedBannerPrefix} ${txCodeToSubmit} ${copy.wallet.depositRejectedBannerSuffix} (${tDynamic(data.mismatchReason)})`
            : `${copy.wallet.depositRejectedBannerPrefix} ${txCodeToSubmit} ${copy.wallet.depositRejectedBannerSuffix}`
        );
        return;
      } else {
        setDepositSuccess(
          attachedScreenshot
            ? copy.wallet.depositSentWithReceipt
            : copy.wallet.depositSentManual
        );
      }
      setScreenshotDataUrl('');
      setUploadedUrl('');
      setUploadProvider(null);
      setOcrResult(null);
      setManualTxCode('');
      setDuplicateDetected(false);
    } catch {
      setOcrError(copy.wallet.errDepositNetwork);
    } finally {
      setSubmittingDeposit(false);
    }
  };

  const handleSubmitWithdrawal = async (e: React.FormEvent) => {
    e.preventDefault();
    setWithdrawError(null);
    setWithdrawSuccess(null);
    setSubmittingWithdraw(true);

    try {
      if (user.authProvider === 'google') {
        const amount = Math.round(Number(withdrawAmount) * 100) / 100;
        if (!Number.isFinite(amount) || amount < config.minDepositETB) {
          setWithdrawError(`${copy.wallet.errMinWithdrawPrefix} ${config.minDepositETB} ETB.`);
          return;
        }
        const cleanAccount = payoutAccount.trim().slice(0, 40);
        const cleanHolder = (accountHolder.trim() || user.displayName).slice(0, 60);
        if (cleanAccount.length < 5) {
          setWithdrawError(copy.wallet.errWithdrawAccount);
          return;
        }
        if (cleanHolder.length < 2) {
          setWithdrawError(copy.wallet.errWithdrawHolder);
          return;
        }

        const result = await createWithdrawalInFirestore({
          user,
          amountETB: amount,
          payoutMethod,
          payoutAccount: cleanAccount,
          accountHolder: cleanHolder,
          config,
        });

        onWithdrawalCreated({
          user: {
            ...user,
            balanceETB: result.nextBalanceETB,
            lockedWithdrawalETB: result.nextLockedWithdrawalETB,
          },
          withdrawals: [result.withdrawal, ...safeWithdrawals],
          ledger: safeLedger,
        });

        setWithdrawSuccess(
          `${copy.wallet.withdrawSuccessPrefix} ${amount.toLocaleString()} ETB ${copy.wallet.withdrawSuccessSuffix}`
        );
        if (!user.payoutSettings) {
          setPayoutAccount('');
        }
        return;
      }

      const res = await fetch('/api/withdrawals', {
        method: 'POST',
        headers: getClubAuthHeaders(
          authToken,
          { 'Content-Type': 'application/json' },
          user.id
        ),
        body: JSON.stringify({
          amountETB: Number(withdrawAmount),
          payoutMethod,
          payoutAccount,
          accountHolder,
        }),
      });
      const data =
        (await safeJson<{
          user?: UserProfile;
          withdrawals?: WithdrawalRequest[];
          ledger?: LedgerEntry[];
          error?: string;
        }>(res)) ?? {};

      if (!res.ok || !data.user) {
        setWithdrawError(data.error ? tDynamic(data.error) : copy.wallet.errWithdrawFailed);
        return;
      }

      onWithdrawalCreated({
        user: data.user,
        withdrawals: data.withdrawals ?? safeWithdrawals,
        ledger: data.ledger ?? safeLedger,
      });
      setWithdrawSuccess(
        `${copy.wallet.withdrawSuccessPrefix} ${Number(withdrawAmount).toLocaleString()} ETB ${copy.wallet.withdrawSuccessSuffix}`
      );
      if (!user.payoutSettings) {
        setPayoutAccount('');
      }
    } catch (err) {
      setWithdrawError(
        err instanceof Error ? tDynamic(err.message) : copy.wallet.errWithdrawNetwork
      );
    } finally {
      setSubmittingWithdraw(false);
    }
  };

  return (
    <section className="mx-auto max-w-[1200px] space-y-6 px-4 sm:px-6 py-6 sm:py-8">
      {/* Wallet Header Summary */}
      <div className="flex flex-wrap items-end justify-between gap-6 border-b border-white/10 pb-6">
        <div>
          <h1 className="font-display text-2xl font-bold text-[#F3F6F4] sm:text-3xl">
            {copy.wallet.title}
          </h1>
          <p className="mt-1 text-sm text-[#A3B3AA]">
            {copy.wallet.subtitle}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-6 font-mono tabular-nums">
          <div>
            <span className="block text-xs text-[#8E9F96]">{copy.wallet.availableBalance}</span>
            <span className="text-2xl font-bold text-[#D4AF37]">
              {user.balanceETB.toLocaleString('en-US', { maximumFractionDigits: 2 })} ETB
            </span>
          </div>
          <div>
            <span className="block text-xs text-[#8E9F96]">{copy.wallet.inMatchEscrow}</span>
            <span className="text-lg font-semibold text-[#E5ECE8]">
              {user.lockedStakeETB.toLocaleString()} ETB
            </span>
          </div>
          <div>
            <span className="block text-xs text-[#8E9F96]">{copy.wallet.pendingWithdrawals}</span>
            <span
              data-testid="wallet-pending-withdrawal-balance"
              className="text-lg font-semibold text-[#FDE047]"
            >
              {(user.lockedWithdrawalETB ?? 0).toLocaleString('en-US', {
                maximumFractionDigits: 2,
              })}{' '}
              ETB
            </span>
          </div>
        </div>
      </div>

      {/* Segmented Wallet Tabs */}
      <div className="inline-flex max-w-full flex-wrap items-center gap-1 rounded-xl border border-white/10 bg-[#13201A] p-1">
        {(
          [
            { id: 'deposit', label: copy.wallet.tabDeposit },
            { id: 'withdraw', label: copy.wallet.tabWithdraw },
            { id: 'ledger', label: copy.wallet.tabHistory },
          ] as const
        ).map((item) => (
          <button
            key={item.id}
            type="button"
            onClick={() => setTab(item.id)}
            className={`rounded-lg px-4 py-2 text-xs font-semibold transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
              tab === item.id
                ? 'bg-[#D4AF37] text-[#0A110E]'
                : 'text-[#A3B3AA] hover:text-[#F3F6F4]'
            }`}
          >
            {item.label}
          </button>
        ))}
      </div>

      {/* TAB 1: DEPOSIT + AI OCR */}
      {tab === 'deposit' && (
        <div className="grid grid-cols-1 gap-8 lg:grid-cols-12">
          <form
            onSubmit={handleSubmitDeposit}
            className="space-y-5 rounded-2xl border border-white/10 bg-[#13201A] p-5 sm:p-6 lg:col-span-7"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="font-display text-lg font-semibold text-[#F3F6F4]">
                {copy.wallet.uploadTitle}
              </h2>
              <span className="font-mono text-xs text-[#8E9F96] tabular-nums">
                {copy.wallet.minMaxNote}: {config.minDepositETB} –{' '}
                {config.maxDepositETB.toLocaleString()} ETB
              </span>
            </div>

            {/* Quick Amount Presets */}
            <div className="space-y-2">
              <label className="block text-xs font-medium text-[#CBD5CF]">
                {copy.wallet.depositAmountLabel}
              </label>
              <div className="flex flex-wrap gap-2">
                {[100, 200, 500, 1000, 2500].map((amt) => (
                  <button
                    key={amt}
                    type="button"
                    onClick={() => setDepositAmount(String(amt))}
                    className={`rounded-lg border px-3 py-1.5 font-mono text-xs font-semibold tabular-nums transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                      Number(depositAmount) === amt
                        ? 'border-[#D4AF37] bg-[#D4AF37]/15 text-[#D4AF37]'
                        : 'border-white/10 bg-[#0E1814] text-[#CBD5CF] hover:border-white/25'
                    }`}
                  >
                    {amt.toLocaleString()} ETB
                  </button>
                ))}
              </div>
              <input
                type="number"
                min={config.minDepositETB}
                max={config.maxDepositETB}
                value={depositAmount}
                onChange={(e) => setDepositAmount(e.target.value)}
                required
                className="mt-2 w-full rounded-lg border border-white/15 bg-[#0E1814] px-3.5 py-2.5 font-mono text-sm text-[#F3F6F4] focus:border-[#D4AF37] focus:outline-none"
              />
            </div>

            {/* Payment Method */}
            <div className="space-y-2">
              <label className="block text-xs font-medium text-[#CBD5CF]">
                {copy.wallet.paymentChannelLabel}
              </label>
              <select
                value={paymentMethod}
                onChange={(e) => setPaymentMethod(e.target.value)}
                className="w-full rounded-lg border border-white/15 bg-[#0E1814] px-3.5 py-2.5 text-sm text-[#F3F6F4] focus:border-[#D4AF37] focus:outline-none"
              >
                <option value="Telebirr">{copy.wallet.channelTelebirrDesc}</option>
                <option value="CBE Birr">{copy.wallet.channelCbeBirrDesc}</option>
                <option value="Bank Transfer">{copy.wallet.channelBankDesc}</option>
              </select>
            </div>

            {/* Primary Direct CBE / Telebirr Transaction Reference ID Input */}
            <div className="space-y-2">
              <label
                htmlFor="cbe-telebirr-ref-input"
                className="block text-xs font-medium text-[#CBD5CF]"
              >
                {copy.wallet.refInputLabel}
              </label>
              <input
                id="cbe-telebirr-ref-input"
                type="text"
                required
                minLength={5}
                placeholder={copy.wallet.refInputPlaceholder}
                value={manualTxCode}
                onChange={(e) => {
                  const nextVal = e.target.value.toUpperCase();
                  setManualTxCode(nextVal);
                  setDuplicateDetected(false);
                  const compact = nextVal.replace(/[\s-]+/g, '');
                  if (compact.startsWith('FT')) {
                    setPaymentMethod('Bank Transfer');
                  } else if (compact.startsWith('CI') || compact.startsWith('TB') || /^R\d/.test(compact)) {
                    setPaymentMethod('Telebirr');
                  }
                  if (ocrError) {
                    setOcrError(null);
                  }
                }}
                className={`w-full rounded-lg border bg-[#0E1814] px-3.5 py-2.5 font-mono text-sm text-[#F3F6F4] focus:outline-none ${
                  duplicateDetected
                    ? 'border-[#DC2626] focus:border-[#DC2626]'
                    : 'border-white/15 focus:border-[#D4AF37]'
                }`}
              />
              <p className="text-[11px] text-[#8E9F96]">
                {copy.wallet.refInputHelpPrefix}
                <span className="font-mono text-[#CBD5CF]">FT...</span>
                {copy.wallet.refInputHelpMid}
                <span className="font-mono text-[#CBD5CF]">CI... / R...</span>
                {copy.wallet.refInputHelpSuffix}
              </p>
            </div>

            {duplicateDetected && (
              <div className="flex items-start gap-2 rounded-xl border border-[#DC2626]/50 bg-[#DC2626]/15 p-3.5 text-xs font-medium text-[#FCA5A5]">
                <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
                <span>{copy.wallet.duplicateTxError}</span>
              </div>
            )}

            {ocrError && ocrError !== copy.wallet.duplicateTxError && (
              <div className="rounded-xl border border-[#DC2626]/40 bg-[#DC2626]/10 p-4 text-xs text-[#FCA5A5]">
                <div className="flex items-start gap-2">
                  <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
                  <p>{ocrError}</p>
                </div>
              </div>
            )}

            {ocrResult && !duplicateDetected && (
              <div className="space-y-2 rounded-xl border border-white/15 bg-[#0E1814] p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-[#D4AF37]">
                    {copy.wallet.ocrDetailsTitle} ({tStatus(ocrResult.confidence)}{' '}
                    {copy.wallet.confidenceWord})
                  </span>
                  <span className="text-xs font-semibold text-[#4ADE80]">
                    {copy.wallet.uniqueVerified}
                  </span>
                </div>
                <p className="text-xs text-[#A3B3AA]">{tDynamic(ocrResult.paymentDetails)}</p>
              </div>
            )}

            {depositConfirmedBanner && (
              <div
                role="status"
                className="flex items-start gap-2 rounded-xl border border-[#4ADE80]/50 bg-[#16A34A]/20 p-4 text-xs font-semibold text-[#BBF7D0]"
              >
                <CheckCircle2 className="h-4 w-4 shrink-0 mt-0.5 text-[#4ADE80]" />
                <span>{depositConfirmedBanner}</span>
              </div>
            )}

            {depositSuccess && (
              <div className="flex items-start gap-2 rounded-xl border border-[#16A34A]/40 bg-[#16A34A]/10 p-4 text-xs text-[#86EFAC]">
                <CheckCircle2 className="h-4 w-4 shrink-0 mt-0.5" />
                <span>{depositSuccess}</span>
              </div>
            )}

            <button
              type="submit"
              disabled={
                submittingDeposit ||
                uploadingImage ||
                manualTxCode.trim().length < 5 ||
                duplicateDetected
              }
              className="w-full rounded-lg bg-[#D4AF37] px-5 py-3 text-sm font-semibold text-[#0A110E] hover:bg-[#E5C158] disabled:cursor-not-allowed disabled:opacity-45 transition-colors cursor-pointer"
            >
              {submittingDeposit
                ? copy.wallet.submittingDeposit
                : uploadingImage
                  ? copy.wallet.uploadingScreenshot
                  : copy.wallet.submitDepositBtn}
            </button>

            {/* Secondary Optional Receipt Screenshot + AI OCR */}
            <div className="border-t border-white/10 pt-4">
              <button
                type="button"
                onClick={() => setShowOptionalReceipt((prev) => !prev)}
                className="flex w-full items-center justify-between text-xs font-medium text-[#A3B3AA] hover:text-[#F3F6F4] transition-colors cursor-pointer"
              >
                <span>
                  {showOptionalReceipt || Boolean(screenshotDataUrl)
                    ? copy.wallet.hideOptionalReceipt
                    : copy.wallet.toggleOptionalReceipt}
                </span>
                {showOptionalReceipt || Boolean(screenshotDataUrl) ? (
                  <ChevronUp className="h-4 w-4 shrink-0" />
                ) : (
                  <ChevronDown className="h-4 w-4 shrink-0" />
                )}
              </button>

              {(showOptionalReceipt || Boolean(screenshotDataUrl)) && (
                <div className="mt-3 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <label className="block text-xs font-medium text-[#CBD5CF]">
                      {copy.wallet.uploadLabel}{' '}
                      <span className="text-[#8E9F96]">{copy.wallet.optionalManualHint}</span>
                    </label>
                    {screenshotDataUrl && (
                      <button
                        type="button"
                        onClick={() => {
                          setScreenshotDataUrl('');
                          setUploadedUrl('');
                          setUploadProvider(null);
                          setOcrResult(null);
                          setOcrError(null);
                        }}
                        className="text-xs text-[#8E9F96] hover:text-[#FCA5A5] transition-colors cursor-pointer"
                      >
                        {copy.wallet.removeScreenshot}
                      </button>
                    )}
                  </div>
                  <label className="flex cursor-pointer flex-col items-center justify-center rounded-xl border border-dashed border-white/20 bg-[#0E1814] p-4 text-center hover:border-[#D4AF37]/60 transition-colors">
                    <Upload className="h-5 w-5 text-[#D4AF37]" />
                    <span className="mt-1.5 text-xs font-medium text-[#E5ECE8]">
                      {copy.wallet.chooseFileHint}
                    </span>
                    <span className="mt-1 text-[11px] text-[#8E9F96]">
                      {copy.wallet.ocrHint}
                    </span>
                    <input
                      type="file"
                      accept="image/png,image/jpeg,image/webp"
                      onChange={(e) => handleFileSelect(e.target.files?.[0])}
                      className="hidden"
                    />
                  </label>

                  {screenshotDataUrl && (
                    <div className="space-y-3 rounded-xl border border-white/10 bg-[#0E1814] p-4">
                      <div className="flex flex-wrap items-center justify-between gap-4">
                        <div className="flex items-center gap-3">
                          <img
                            src={uploadedUrl || screenshotDataUrl}
                            alt={copy.wallet.receiptAttached}
                            className="h-16 w-12 rounded border border-white/15 object-cover"
                          />
                          <div>
                            <p className="text-xs font-semibold text-[#F3F6F4]">
                              {uploadingImage
                                ? copy.wallet.uploadingReceipt
                                : uploadProvider === 'cloudinary'
                                  ? copy.wallet.uploadedCloudinary
                                  : copy.wallet.receiptAttached}
                            </p>
                            <p className="text-xs text-[#8E9F96]">
                              {analyzing
                                ? copy.wallet.extractingRef
                                : ocrResult
                                  ? `${ocrResult.amountETB ? `${ocrResult.amountETB} ETB` : copy.wallet.amountManual} · ${tChannel(ocrResult.paymentMethod)}`
                                  : copy.wallet.clickScanHint}
                            </p>
                          </div>
                        </div>
                        <button
                          type="button"
                          disabled={analyzing}
                          onClick={handleAnalyzeScreenshot}
                          className="inline-flex items-center gap-2 rounded-lg bg-[#D4AF37] px-4 py-2 text-xs font-semibold text-[#0A110E] hover:bg-[#E5C158] disabled:opacity-60 transition-colors cursor-pointer whitespace-nowrap shrink-0"
                        >
                          <ScanSearch className="h-4 w-4" />
                          {analyzing ? copy.wallet.scanningReceipt : copy.wallet.analyzeBtn}
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          </form>

          {/* Right Column: User Deposit Submissions */}
          <div className="rounded-2xl border border-white/10 bg-[#13201A] p-5 sm:p-6 lg:col-span-5">
            <h2 className="font-display text-lg font-semibold text-[#F3F6F4]">
              {copy.wallet.depositQueueTitle}
            </h2>
            <p className="mt-1 text-xs text-[#8E9F96]">
              {copy.wallet.depositQueueHint}
            </p>
            <div className="mt-4 space-y-3">
              {safeDeposits.length === 0 ? (
                <p className="py-8 text-center text-xs text-[#8E9F96]">
                  {copy.wallet.noDepositsYet}
                </p>
              ) : (
                safeDeposits.map((dep) => (
                  <div
                    key={dep.id}
                    className="flex items-center justify-between gap-3 rounded-xl border border-white/10 bg-[#0E1814] p-3.5"
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      {dep.screenshotDataUrl && (
                        <img
                          src={dep.screenshotDataUrl}
                          alt={dep.transactionCode}
                          className="h-11 w-9 rounded border border-white/15 object-cover shrink-0"
                        />
                      )}
                      <div className="min-w-0">
                        <p className="font-mono text-sm font-semibold text-[#F3F6F4] tabular-nums">
                          {dep.requestedAmountETB.toLocaleString()} ETB
                        </p>
                        <p className="truncate font-mono text-xs text-[#8E9F96]">
                          {dep.transactionCode} · {tChannel(dep.paymentMethod)}
                        </p>
                        <p className="text-[11px] text-[#73857C] tabular-nums">
                          {new Date(dep.createdAt).toLocaleString([], {
                            month: 'short',
                            day: 'numeric',
                            hour: '2-digit',
                            minute: '2-digit',
                          })}
                          {dep.adminNote ? ` · ${tDynamic(dep.adminNote)}` : ''}
                        </p>
                      </div>
                    </div>
                    <span
                      className={`text-xs font-semibold shrink-0 ${
                        dep.status === 'Verified'
                          ? 'text-[#4ADE80]'
                          : dep.status === 'Rejected'
                            ? 'text-[#FCA5A5]'
                            : 'text-[#FDE047]'
                      }`}
                    >
                      {dep.status === 'Verified'
                        ? copy.wallet.verifiedCreditedStatus
                        : tStatus(dep.status)}
                    </span>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      )}

      {/* TAB 2: WITHDRAWAL WITH 2-HOUR COOLDOWN */}
      {tab === 'withdraw' && (
        <div className="grid grid-cols-1 gap-8 lg:grid-cols-12">
          <div className="space-y-5 rounded-2xl border border-white/10 bg-[#13201A] p-5 sm:p-6 lg:col-span-7">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="font-display text-lg font-semibold text-[#F3F6F4]">
                {copy.wallet.requestWithdrawalTitle}
              </h2>
              <span className="font-mono text-xs text-[#8E9F96] tabular-nums">
                {copy.wallet.availableShort} {user.balanceETB.toLocaleString()} ETB
              </span>
            </div>

            {isCooldownActive ? (
              <div className="rounded-xl border border-[#F59E0B]/40 bg-[#F59E0B]/10 p-6">
                <div className="flex items-center gap-2.5 text-[#FDE047]">
                  <Clock className="h-5 w-5 shrink-0" />
                  <h3 className="font-display text-base font-semibold">
                    {copy.wallet.cooldownTitle}
                  </h3>
                </div>
                <p className="mt-2 text-sm text-[#CBD5CF]">{copy.wallet.cooldownHint}</p>
                <div className="mt-4 rounded-lg border border-[#F59E0B]/30 bg-[#0A110E] p-4 text-center">
                  <span className="block text-xs text-[#8E9F96]">
                    {copy.wallet.timeRemainingUnlock}
                  </span>
                  <span className="mt-1 block font-mono text-3xl font-bold text-[#FDE047] tabular-nums">
                    {formatCountdown(cooldownRemainingMs)}
                  </span>
                </div>
              </div>
            ) : (
              <div className="flex items-center gap-2 rounded-xl border border-[#16A34A]/35 bg-[#16A34A]/10 px-4 py-3 text-xs font-medium text-[#86EFAC]">
                <CheckCircle2 className="h-4 w-4 shrink-0" />
                <span>
                  {copy.wallet.withdrawReady} — {copy.wallet.withdrawReadyRule}
                </span>
              </div>
            )}

            <form onSubmit={handleSubmitWithdrawal} className="space-y-4">
              {(user.payoutSettings?.telebirr || user.payoutSettings?.cbe) && (
                <div className="flex flex-wrap items-center gap-2 rounded-xl border border-white/10 bg-[#0E1814] p-3">
                  <span className="text-[11px] font-medium text-[#8E9F96]">
                    {copy.wallet.savedPayoutAccounts}
                  </span>
                  {user.payoutSettings?.telebirr && (
                    <button
                      type="button"
                      onClick={() => applySavedPayoutPreset('Telebirr')}
                      className={`rounded-lg border px-2.5 py-1 text-[11px] font-semibold transition-colors cursor-pointer whitespace-nowrap ${
                        payoutMethod === 'Telebirr' &&
                        payoutAccount === user.payoutSettings.telebirr.phoneNumber
                          ? 'border-[#D4AF37] bg-[#D4AF37]/15 text-[#D4AF37]'
                          : 'border-white/15 bg-[#13201A] text-[#CBD5CF] hover:border-white/30'
                      }`}
                    >
                      Telebirr · {user.payoutSettings.telebirr.phoneNumber}
                    </button>
                  )}
                  {user.payoutSettings?.cbe && (
                    <button
                      type="button"
                      onClick={() => applySavedPayoutPreset('CBE')}
                      className={`rounded-lg border px-2.5 py-1 text-[11px] font-semibold transition-colors cursor-pointer whitespace-nowrap ${
                        payoutMethod === 'CBE Bank' &&
                        payoutAccount === user.payoutSettings.cbe.accountNumber
                          ? 'border-[#D4AF37] bg-[#D4AF37]/15 text-[#D4AF37]'
                          : 'border-white/15 bg-[#13201A] text-[#CBD5CF] hover:border-white/30'
                      }`}
                    >
                      CBE · {user.payoutSettings.cbe.accountNumber}
                    </button>
                  )}
                </div>
              )}

              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div>
                  <label className="block text-xs font-medium text-[#CBD5CF]">
                    {copy.wallet.amountLabel}
                  </label>
                  <input
                    type="number"
                    min={config.minDepositETB}
                    max={Math.max(config.minDepositETB, user.balanceETB)}
                    value={withdrawAmount}
                    onChange={(e) => setWithdrawAmount(e.target.value)}
                    disabled={isCooldownActive}
                    required
                    className="mt-1.5 w-full rounded-lg border border-white/15 bg-[#0E1814] px-3.5 py-2.5 font-mono text-sm text-[#F3F6F4] disabled:opacity-50"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-[#CBD5CF]">
                    {copy.wallet.payoutChannelLabel}
                  </label>
                  <select
                    value={payoutMethod}
                    onChange={(e) => setPayoutMethod(e.target.value)}
                    disabled={isCooldownActive}
                    className="mt-1.5 w-full rounded-lg border border-white/15 bg-[#0E1814] px-3.5 py-2.5 text-sm text-[#F3F6F4] disabled:opacity-50"
                  >
                    <option value="Telebirr">Telebirr</option>
                    <option value="CBE Birr">CBE Birr</option>
                    <option value="CBE Bank">{copy.wallet.channelCbeBankLabel}</option>
                    <option value="Awash Bank">{copy.wallet.channelAwashLabel}</option>
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div>
                  <label className="block text-xs font-medium text-[#CBD5CF]">
                    {copy.wallet.phoneOrAccountLabel}
                  </label>
                  <input
                    type="text"
                    placeholder={copy.wallet.phoneOrAccountPlaceholder}
                    value={payoutAccount}
                    onChange={(e) => setPayoutAccount(e.target.value)}
                    disabled={isCooldownActive}
                    required
                    className="mt-1.5 w-full rounded-lg border border-white/15 bg-[#0E1814] px-3.5 py-2.5 font-mono text-sm text-[#F3F6F4] disabled:opacity-50"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-[#CBD5CF]">
                    {copy.wallet.accountHolderLabel}
                  </label>
                  <input
                    type="text"
                    value={accountHolder}
                    onChange={(e) => setAccountHolder(e.target.value)}
                    disabled={isCooldownActive}
                    required
                    className="mt-1.5 w-full rounded-lg border border-white/15 bg-[#0E1814] px-3.5 py-2.5 text-sm text-[#F3F6F4] disabled:opacity-50"
                  />
                </div>
              </div>

              <p className="text-[11px] text-amber-300/90">
                {copy.wallet.accountHolderReminder}
              </p>

              {withdrawError && (
                <p className="rounded-lg border border-[#DC2626]/40 bg-[#DC2626]/10 px-3.5 py-2.5 text-xs text-[#FCA5A5]">
                  {withdrawError}
                </p>
              )}
              {withdrawSuccess && (
                <p className="rounded-lg border border-[#16A34A]/40 bg-[#16A34A]/10 px-3.5 py-2.5 text-xs text-[#86EFAC]">
                  {withdrawSuccess}
                </p>
              )}

              <button
                type="submit"
                disabled={isCooldownActive || submittingWithdraw || user.balanceETB < config.minDepositETB}
                className="inline-flex w-full items-center justify-center gap-2 rounded-lg bg-[#D4AF37] px-5 py-3 text-sm font-semibold text-[#0A110E] hover:bg-[#E5C158] disabled:cursor-not-allowed disabled:opacity-45 transition-colors cursor-pointer"
              >
                <SendHorizontal className="h-4 w-4" />
                {isCooldownActive
                  ? `${copy.wallet.lockedPrefix} (${formatCountdown(cooldownRemainingMs)})`
                  : submittingWithdraw
                    ? copy.wallet.submittingWithdraw
                    : copy.wallet.submitWithdrawBtn}
              </button>
            </form>
          </div>

          <div className="rounded-2xl border border-white/10 bg-[#13201A] p-5 sm:p-6 lg:col-span-5">
            <h2 className="font-display text-lg font-semibold text-[#F3F6F4]">
              {copy.wallet.withdrawalRequestsTitle}
            </h2>
            <p className="mt-1 text-xs text-[#8E9F96]">
              {copy.wallet.withdrawalRequestsHint}
            </p>
            <div className="mt-4 space-y-3">
              {safeWithdrawals.length === 0 ? (
                <p className="py-8 text-center text-xs text-[#8E9F96]">
                  {copy.wallet.noWithdrawalsYet}
                </p>
              ) : (
                safeWithdrawals.map((wd) => {
                  const refundDeadline =
                    wd.refundDeadline ?? wd.createdAt + (config.withdrawalRefundWindowMs ?? 86_400_000);
                  const remainingRefundMs = Math.max(0, refundDeadline - now);
                  const statusLabel =
                    wd.status === 'Approved'
                      ? copy.wallet.sentStatus
                      : wd.status === 'Rejected'
                        ? copy.wallet.rejectedRefundedStatus
                        : tStatus(wd.status);

                  return (
                    <div
                      key={wd.id}
                      className="flex items-start justify-between gap-3 rounded-xl border border-white/10 bg-[#0E1814] p-3.5"
                    >
                      <div className="min-w-0 space-y-0.5">
                        <p className="font-mono text-sm font-semibold text-[#F3F6F4] tabular-nums">
                          {wd.amountETB.toLocaleString()} ETB
                        </p>
                        <p className="truncate font-mono text-xs text-[#8E9F96]">
                          {tChannel(wd.payoutMethod)} · {wd.payoutAccount}
                        </p>
                        <p className="text-[11px] text-[#73857C] tabular-nums">
                          {new Date(wd.createdAt).toLocaleString([], {
                            month: 'short',
                            day: 'numeric',
                            hour: '2-digit',
                            minute: '2-digit',
                          })}
                        </p>
                        {wd.status === 'Pending' && (
                          <p className="font-mono text-[11px] text-[#FDE047] tabular-nums">
                            {copy.wallet.autoRefundsInPrefix} {formatCountdown(remainingRefundMs)}{' '}
                            {copy.wallet.autoRefundsInSuffix}
                          </p>
                        )}
                        {wd.status === 'Expired / Refunded' && (
                          <p className="text-[11px] text-[#4ADE80]">
                            {copy.wallet.expiredReturnedNote}
                          </p>
                        )}
                        {wd.status === 'Rejected' && (
                          <p className="text-[11px] text-[#FCA5A5]">
                            {copy.wallet.rejectedReturnedNote}
                          </p>
                        )}
                      </div>
                      <span
                        className={`text-xs font-semibold shrink-0 text-right ${
                          wd.status === 'Approved' || wd.status === 'Expired / Refunded'
                            ? 'text-[#4ADE80]'
                            : wd.status === 'Rejected'
                              ? 'text-[#FCA5A5]'
                              : 'text-[#FDE047]'
                        }`}
                      >
                        {statusLabel}
                      </span>
                    </div>
                  );
                })
              )}
            </div>
          </div>

          <div className="lg:col-span-12">
            <PayoutAccountsPanel
              user={user}
              authToken={authToken}
              onUserUpdated={onUserUpdated}
            />
          </div>
        </div>
      )}

      {/* TAB 3: LEDGER */}
      {tab === 'ledger' && (
        <div className="overflow-x-auto rounded-2xl border border-white/10 bg-[#13201A]">
          <table className="w-full text-left text-xs">
            <thead className="border-b border-white/10 bg-[#0E1814] text-[#8E9F96]">
              <tr>
                <th className="px-4 py-3 font-medium">{copy.wallet.ledgerColDesc}</th>
                <th className="px-4 py-3 font-medium">{copy.wallet.ledgerColStatus}</th>
                <th className="px-4 py-3 font-medium text-right">{copy.wallet.ledgerColAmount}</th>
                <th className="px-4 py-3 font-medium text-right">{copy.wallet.ledgerColTime}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-white/5">
              {safeLedger.length === 0 ? (
                <tr>
                  <td colSpan={4} className="px-4 py-8 text-center text-[#8E9F96]">
                    {copy.wallet.noLedgerYet}
                  </td>
                </tr>
              ) : (
                safeLedger.map((item) => (
                  <tr key={item.id} className="hover:bg-white/[0.02]">
                    <td className="px-4 py-3 text-[#E5ECE8]">{tDynamic(item.description)}</td>
                    <td className="px-4 py-3 text-[#A3B3AA]">{tStatus(item.status)}</td>
                    <td
                      className={`px-4 py-3 text-right font-mono font-semibold tabular-nums whitespace-nowrap ${
                        item.amountETB > 0
                          ? 'text-[#4ADE80]'
                          : item.amountETB < 0
                            ? 'text-[#FCA5A5]'
                            : 'text-[#A3B3AA]'
                      }`}
                    >
                      {item.amountETB > 0 ? `+${item.amountETB}` : item.amountETB} ETB
                    </td>
                    <td className="px-4 py-3 text-right font-mono text-[#8E9F96] tabular-nums whitespace-nowrap">
                      {new Date(item.createdAt).toLocaleTimeString([], {
                        hour: '2-digit',
                        minute: '2-digit',
                      })}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
