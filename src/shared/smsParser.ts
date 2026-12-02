export type ParsedSmsChannel = 'Telebirr' | 'CBE Birr' | 'CBE' | 'Unknown';

export interface ParsedBankSms {
  channel: ParsedSmsChannel;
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
  if (
    lower.includes('telebirr') ||
    lower === 'tb' ||
    lower === '127' ||
    lower === '+251127' ||
    lower.includes('ethio telecom')
  ) {
    return 'Telebirr';
  }
  if (
    lower.includes('cbe birr') ||
    lower.includes('cbebirr') ||
    lower.includes('cbe-birr')
  ) {
    return 'CBE Birr';
  }
  if (
    lower === 'cbe' ||
    lower === '8622' ||
    lower.includes('cbe') ||
    lower.includes('commercial bank') ||
    lower.includes('bank transfer') ||
    lower.includes('awash') ||
    lower.includes('abyssinia')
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
  // If SMS forwarder did not specify a bank/sender channel, allow matching on exact Ref + Amount
  if (sc === 'Unknown') return true;

  const dmRaw = String(depositMethod ?? '').trim();
  if (!dmRaw) return true;
  const dmLower = dmRaw.toLowerCase();
  const dm = normalizePaymentChannel(dmRaw);
  if (dm === 'Unknown') return true;

  if (sc === 'Telebirr') {
    return dm === 'Telebirr';
  }
  if (sc === 'CBE' || sc === 'CBE Birr') {
    return dm === 'CBE' || dm === 'CBE Birr' || dmLower.includes('bank transfer');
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

  let extractedRef = normalizeTransactionRef(input.referenceId ?? '');
  if (!extractedRef && rawText) {
    const refMatch =
      rawText.match(
        /\b(FT[A-Z0-9]{5,24}|TB[-_A-Z0-9]{4,24}|CI[A-Z0-9]{5,24}|D[A-D][A-Z0-9]{5,24}|B[HIJL][A-Z0-9]{5,24}|TXN[-_A-Z0-9]{4,24})\b/i
      ) ||
      rawText.match(
        /(?:transaction\s*(?:number|id|no|code)|receipt\s*(?:no|number)|ref(?:erence)?(?:\s*no|\s*id)?|txn(?:\s*id|\s*no)?)\s*(?:is|:|#|-)?\s*([A-Z0-9_-]{5,32})/i
      ) ||
      rawText.match(/\b(?:id|code)\s*(?:is|:|#)\s*([A-Z0-9_-]{5,32})/i);
    if (refMatch) {
      extractedRef = normalizeTransactionRef(refMatch[1] || refMatch[0]);
    }
  }

  const cleanRef = extractedRef.slice(0, 64);
  const compactRef = compactTransactionRef(cleanRef);

  const explicitChannel = normalizePaymentChannel(input.channel);
  const textChannel = normalizePaymentChannel(rawText);
  const refPrefixChannel: ParsedSmsChannel = /^FT[A-Z0-9]{4,}/i.test(cleanRef)
    ? 'CBE'
    : /^(CI|TB|DA|DB|DC|DD|BI|BJ|BL)[A-Z0-9]{4,}/i.test(cleanRef)
      ? 'Telebirr'
      : 'Unknown';

  const channel: ParsedSmsChannel =
    explicitChannel !== 'Unknown'
      ? explicitChannel
      : textChannel !== 'Unknown'
        ? textChannel
        : refPrefixChannel;

  let extractedAmount = Number(
    typeof input.amount === 'string'
      ? input.amount.replace(/,/g, '').replace(/(?:ETB|Birr)/gi, '').trim()
      : input.amount
  );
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
      `${channel === 'Unknown' ? 'Bank' : channel} credit ${normalizedAmount > 0 ? normalizedAmount : ''} ETB Ref ${cleanRef || 'UNREADABLE'}`.trim(),
  };
}

function pickFirstRecordString(...values: unknown[]): string {
  for (const val of values) {
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
    if (typeof val === 'number' && Number.isFinite(val)) {
      return String(val);
    }
  }
  return '';
}

function parseRecordTimestampMs(...values: unknown[]): number {
  for (const val of values) {
    if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
      return val < 1e12 ? Math.trunc(val * 1000) : Math.trunc(val);
    }
    if (typeof val === 'string' && val.trim()) {
      const trimmed = val.trim();
      if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
        const num = Number(trimmed);
        if (Number.isFinite(num) && num > 0) {
          return num < 1e12 ? Math.trunc(num * 1000) : Math.trunc(num);
        }
      }
      const parsedMs = Date.parse(trimmed);
      if (Number.isFinite(parsedMs) && parsedMs > 0) {
        return Math.trunc(parsedMs);
      }
    }
  }
  return Date.now();
}

export interface NormalizedStoredSmsRecord {
  id: string;
  channel: ParsedSmsChannel;
  referenceId: string;
  compactRef: string;
  amount: number;
  rawText: string;
  matched: boolean;
  matchedDepositId: string | null;
  receivedAtMs: number;
  needsNormalization: boolean;
}

export function extractSmsRecordFields(
  id: string,
  raw: Record<string, unknown>
): NormalizedStoredSmsRecord {
  const nested =
    raw.data && typeof raw.data === 'object' && !Array.isArray(raw.data)
      ? (raw.data as Record<string, unknown>)
      : undefined;

  const rawTextInput = pickFirstRecordString(
    raw.rawText,
    raw.text,
    raw.message,
    raw.body,
    raw.sms,
    raw.content,
    raw.msg,
    raw.smsText,
    raw.fullText,
    raw.payload,
    nested?.rawText,
    nested?.text,
    nested?.message,
    nested?.body
  );

  const rawChannelInput = pickFirstRecordString(
    raw.channel,
    raw.from,
    raw.sender,
    raw.senderName,
    raw.address,
    raw.source,
    raw.provider,
    raw.phone,
    nested?.channel,
    nested?.from,
    nested?.sender
  );

  const rawRefInput = pickFirstRecordString(
    raw.referenceId,
    raw.transactionCode,
    raw.ref,
    raw.txRef,
    raw.txnId,
    raw.transactionId,
    raw.txId,
    raw.refNo,
    nested?.referenceId,
    nested?.transactionCode,
    nested?.ref
  );

  const rawAmountInput = pickFirstRecordString(
    raw.amount,
    raw.amountETB,
    raw.amt,
    nested?.amount,
    nested?.amountETB
  );

  const parsed = parseBankSmsPayload({
    channel: rawChannelInput || undefined,
    referenceId: rawRefInput || undefined,
    amount: rawAmountInput || undefined,
    rawText: rawTextInput,
  });

  const receivedAtMs = parseRecordTimestampMs(
    raw.receivedAtMs,
    raw.receivedAt,
    raw.time,
    raw.timestamp,
    raw.sentAt,
    raw.date,
    raw.createdAt,
    nested?.time,
    nested?.timestamp
  );

  const needsNormalization =
    !raw.compactRef ||
    !raw.referenceId ||
    typeof raw.amount !== 'number' ||
    !raw.channel ||
    !raw.rawText;

  return {
    id,
    channel: parsed.channel,
    referenceId: parsed.referenceId,
    compactRef: parsed.compactRef,
    amount: parsed.amount,
    rawText: parsed.rawText.slice(0, 1000),
    matched: Boolean(raw.matched),
    matchedDepositId: typeof raw.matchedDepositId === 'string' ? raw.matchedDepositId : null,
    receivedAtMs,
    needsNormalization,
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
