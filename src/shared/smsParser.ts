export type ParsedSmsChannel = 'Telebirr' | 'CBE Birr' | 'CBE' | 'Unknown';

export interface ParsedBankSms {
  channel: 'Telebirr' | 'CBE Birr' | 'CBE';
  referenceId: string;
  compactRef: string;
  amount: number;
  rawText: string;
}

export interface DepositMatchCheckResult {
  ok: boolean;
  reason?:
    | 'already_reviewed'
    | 'invalid_ref'
    | 'ref_mismatch'
    | 'invalid_amount'
    | 'amount_mismatch'
    | 'channel_mismatch';
  message?: string;
}

export function normalizeTransactionRef(raw: string): string {
  return String(raw ?? '')
    .trim()
    .toUpperCase()
    .replace(/\s+/g, '')
    .replace(/[^A-Z0-9_-]/g, '');
}

export function compactTransactionRef(raw: string): string {
  return String(raw ?? '')
    .trim()
    .toUpperCase()
    .replace(/[\s_-]+/g, '')
    .replace(/[^A-Z0-9]/g, '');
}

export function normalizePaymentChannel(raw?: string | null): ParsedSmsChannel {
  const lower = String(raw ?? '').trim().toLowerCase();
  if (!lower) return 'Unknown';
  if (lower.includes('telebirr') || lower === 'tb') return 'Telebirr';
  if (lower.includes('cbe birr') || lower.includes('cbebirr')) return 'CBE Birr';
  if (
    lower.includes('cbe') ||
    lower.includes('commercial bank') ||
    lower.includes('bank transfer')
  ) {
    return 'CBE';
  }
  return 'Unknown';
}

export function arePaymentChannelsCompatible(
  smsChannel?: string | null,
  depositMethod?: string | null
): boolean {
  const sc = normalizePaymentChannel(smsChannel);
  if (sc === 'Unknown') return false;

  const dmRaw = String(depositMethod ?? '').trim();
  if (!dmRaw) return true;
  const dmLower = dmRaw.toLowerCase();
  const dm = normalizePaymentChannel(dmRaw);

  if (sc === 'Telebirr') {
    return dm === 'Telebirr';
  }
  if (sc === 'CBE') {
    return dm === 'CBE';
  }
  if (sc === 'CBE Birr') {
    return dm === 'CBE Birr' || dmLower.includes('bank transfer');
  }
  return false;
}

export function parseBankSmsPayload(input: {
  channel?: string;
  referenceId?: string;
  amount?: number | string;
  rawText?: string;
}): ParsedBankSms {
  const rawText = String(input.rawText ?? '').trim();
  const explicitChannel = normalizePaymentChannel(input.channel);
  const textChannel = normalizePaymentChannel(rawText);
  const channel: 'Telebirr' | 'CBE Birr' | 'CBE' =
    explicitChannel !== 'Unknown'
      ? explicitChannel
      : textChannel !== 'Unknown'
        ? textChannel
        : 'Telebirr';

  let extractedRef = normalizeTransactionRef(input.referenceId ?? '');
  if (!extractedRef && rawText) {
    const refMatch =
      rawText.match(
        /\b(FT[A-Z0-9]{5,24}|TB[-_A-Z0-9]{4,24}|CI[A-Z0-9]{5,24}|B[IJL][A-Z0-9]{5,24}|TXN[-_A-Z0-9]{4,24})\b/i
      ) ||
      rawText.match(
        /(?:transaction\s*(?:number|id|no|code)|receipt\s*(?:no|number)|ref(?:erence)?(?:\s*no)?|txn(?:\s*id)?)\s*(?:is|:|#|-)?\s*([A-Z0-9_-]{5,32})/i
      );
    if (refMatch) {
      extractedRef = normalizeTransactionRef(refMatch[1] || refMatch[0]);
    }
  }

  const cleanRef = extractedRef.slice(0, 64);
  const compactRef = compactTransactionRef(cleanRef);

  let extractedAmount = Number(input.amount);
  if (!Number.isFinite(extractedAmount) || extractedAmount <= 0) {
    const amtMatch =
      rawText.match(
        /(?:received|credited(?:\s+with)?|deposited|transferred|amount)\s*(?:is|:|-)?\s*(?:ETB|Birr)?\s*([0-9,]+(?:\.\d{1,2})?)/i
      ) ||
      rawText.match(
        /(?:received|credited(?:\s+with)?|deposited|transferred)\s+([0-9,]+(?:\.\d{1,2})?)\s*(?:ETB|Birr)/i
      ) ||
      rawText.match(/(?:ETB|Birr)\s*([0-9,]+(?:\.\d{1,2})?)/i) ||
      rawText.match(/([0-9,]+(?:\.\d{1,2})?)\s*(?:ETB|Birr)/i);
    extractedAmount = amtMatch ? Number(amtMatch[1].replace(/,/g, '')) : 0;
  }

  const normalizedAmount =
    Number.isFinite(extractedAmount) && extractedAmount > 0
      ? Math.round(extractedAmount * 100) / 100
      : 0;

  return {
    channel,
    referenceId: cleanRef || 'UNREADABLE',
    compactRef,
    amount: normalizedAmount,
    rawText:
      rawText ||
      `${channel} credit ${normalizedAmount > 0 ? normalizedAmount : ''} ETB Ref ${cleanRef || 'UNREADABLE'}`.trim(),
  };
}

export function verifyDepositMatch(params: {
  smsChannel: string;
  smsRef: string;
  smsAmount: number;
  deposit: {
    status: string;
    transactionCode: string;
    requestedAmountETB: number;
    paymentMethod: string;
  };
}): DepositMatchCheckResult {
  const smsCompact = compactTransactionRef(params.smsRef);
  const depCompact = compactTransactionRef(params.deposit.transactionCode);

  if (!smsCompact || smsCompact.length < 4 || params.smsRef === 'UNREADABLE') {
    return {
      ok: false,
      reason: 'invalid_ref',
      message: 'SMS does not contain a valid Transaction Reference ID.',
    };
  }
  if (!depCompact || smsCompact !== depCompact) {
    return {
      ok: false,
      reason: 'ref_mismatch',
      message: 'Transaction Reference ID does not match.',
    };
  }
  if (params.deposit.status !== 'Pending Review') {
    return {
      ok: false,
      reason: 'already_reviewed',
      message: 'Deposit is no longer pending review.',
    };
  }

  const smsAmt = Number(params.smsAmount);
  const reqAmt = Number(params.deposit.requestedAmountETB);
  if (!Number.isFinite(smsAmt) || smsAmt <= 0 || !Number.isFinite(reqAmt) || reqAmt <= 0) {
    return {
      ok: false,
      reason: 'invalid_amount',
      message: 'SMS amount could not be verified as a positive ETB transfer.',
    };
  }
  if (Math.abs(reqAmt - smsAmt) > 1) {
    return {
      ok: false,
      reason: 'amount_mismatch',
      message: `Amount mismatch: deposit requested ${reqAmt} ETB, SMS received ${smsAmt} ETB.`,
    };
  }

  if (!arePaymentChannelsCompatible(params.smsChannel, params.deposit.paymentMethod)) {
    return {
      ok: false,
      reason: 'channel_mismatch',
      message: `Channel mismatch: deposit selected ${params.deposit.paymentMethod}, SMS came from ${params.smsChannel}.`,
    };
  }

  return { ok: true };
}
