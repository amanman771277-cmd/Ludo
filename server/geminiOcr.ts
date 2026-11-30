import { GoogleGenAI, Type, type GenerateContentResponse } from '@google/genai';
import type { OcrExtractionResult } from '../src/shared/types.ts';

const ALLOWED_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/jpg', 'image/webp']);

/**
 * Parses a data URL into its MIME type and raw base64 payload.
 */
function parseImageDataUrl(dataUrl: string): { mimeType: string; base64Data: string } {
  const match = /^data:(image\/[a-zA-Z0-9+.-]+);base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl.trim());
  if (!match) {
    throw new Error('Invalid image format. Please upload a PNG, JPEG, or WebP screenshot.');
  }
  const mimeType = match[1].toLowerCase() === 'image/jpg' ? 'image/jpeg' : match[1].toLowerCase();
  if (!ALLOWED_MIME_TYPES.has(mimeType)) {
    throw new Error('Unsupported image MIME type. Use PNG, JPEG, or WebP.');
  }
  const base64Data = match[2];
  // ~6 MB decoded cap
  if (base64Data.length > 8_200_000) {
    throw new Error('Screenshot file is too large. Please upload an image under 6 MB.');
  }
  return { mimeType, base64Data };
}

/**
 * Server-side Gemini Vision OCR reader for Ethiopian payment receipts
 * (Telebirr, CBE Birr, Bank Transfer, etc.).
 *
 * PRODUCTION NOTE:
 * Keep GEMINI_API_KEY strictly on the server. Never call @google/genai from the browser.
 */
export async function analyzePaymentScreenshot(
  screenshotDataUrl: string
): Promise<OcrExtractionResult> {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    const err = new Error(
      'GEMINI_API_KEY is not configured in Settings > Secrets. Configure it for live AI receipt scanning or use Demo Receipt Simulation.'
    ) as Error & { statusCode?: number };
    err.statusCode = 503;
    throw err;
  }

  const { mimeType, base64Data } = parseImageDataUrl(screenshotDataUrl);

  const ai = new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });

  const prompt = [
    'Analyze this Ethiopian mobile payment or bank transfer screenshot (specifically CBE / Commercial Bank of Ethiopia, CBE Birr, Telebirr, Bank of Abyssinia, or Awash Bank).',
    'Extract the exact Transaction Reference ID:',
    '- For CBE (Commercial Bank of Ethiopia) receipts: specifically look for the CBE Transaction Reference / FT Number starting with "FT" followed by alphanumeric characters (e.g. FT23..., FT24..., FT26...).',
    '- For Telebirr receipts: specifically look for the Telebirr Transaction Number / Reference ID starting with "CI" or "R" followed by alphanumeric characters (e.g. CI..., R...).',
    '- If another bank reference is shown (e.g. TXN...), extract that exact reference code without labels or spaces.',
    'Extract the numeric transfer amount in ETB (Birr).',
    'Extract the payment method/provider (e.g. "CBE", "CBE Birr", or "Telebirr"), recipient or account details, sender name if visible, and timestamp text.',
    'Rate extraction confidence as High, Medium, or Low based on image clarity and completeness.',
    'If a field is unreadable or missing, return an empty string (or null for amountETB) and set confidence to Low.',
  ].join(' ');

  const response: GenerateContentResponse = await ai.models.generateContent({
    model: 'gemini-4-hydrogen',
    contents: {
      parts: [
        {
          inlineData: {
            mimeType,
            data: base64Data,
          },
        },
        { text: prompt },
      ],
    },
    config: {
      responseMimeType: 'application/json',
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          transactionCode: {
            type: Type.STRING,
            description:
              'Exact CBE Transaction Reference ID (typically starting with FT, e.g. FT23...) or Telebirr Reference ID (typically starting with CI or R), uppercase with no extra labels.',
          },
          amountETB: {
            type: Type.NUMBER,
            description: 'Numeric transfer amount in Ethiopian Birr (ETB). Use 0 if unreadable.',
          },
          paymentMethod: {
            type: Type.STRING,
            description: 'Provider name such as Telebirr, CBE, CBE Birr, Awash, or Unknown.',
          },
          paymentDetails: {
            type: Type.STRING,
            description: 'Summary of recipient phone/account, status, and payment reference.',
          },
          senderName: {
            type: Type.STRING,
            description: 'Sender name or account label if shown on receipt.',
          },
          timestampText: {
            type: Type.STRING,
            description: 'Date and time text shown on the receipt.',
          },
          confidence: {
            type: Type.STRING,
            description: 'Extraction confidence: High, Medium, or Low.',
          },
          rawSummary: {
            type: Type.STRING,
            description: 'Concise 1-sentence human-readable summary of the receipt.',
          },
        },
      },
    },
  });

  const rawText = (response.text ?? '{}').trim();
  let parsed: Partial<OcrExtractionResult>;
  try {
    parsed = JSON.parse(rawText) as Partial<OcrExtractionResult>;
  } catch {
    throw new Error('OCR model returned an unreadable response. Please retry with a clearer image.');
  }

  const normalizedCode = normalizeExtractedTransactionCode(
    parsed.transactionCode ?? '',
    parsed.paymentMethod ?? ''
  );
  const parsedAmount =
    typeof parsed.amountETB === 'number' && parsed.amountETB > 0 ? parsed.amountETB : null;
  const conf =
    parsed.confidence === 'High' || parsed.confidence === 'Medium' || parsed.confidence === 'Low'
      ? parsed.confidence
      : normalizedCode && parsedAmount
        ? 'Medium'
        : 'Low';

  return {
    transactionCode: normalizedCode || 'UNREADABLE',
    amountETB: parsedAmount,
    paymentMethod: (parsed.paymentMethod ?? 'Unknown').trim() || 'Unknown',
    paymentDetails: (parsed.paymentDetails ?? 'No payment details detected').trim(),
    senderName: (parsed.senderName ?? 'Unknown').trim(),
    timestampText: (parsed.timestampText ?? '').trim(),
    confidence: conf,
    rawSummary: (parsed.rawSummary ?? 'Receipt analyzed by Gemini Vision OCR.').trim(),
  };
}

function normalizeExtractedTransactionCode(rawCode: string, paymentMethod: string): string {
  const cleaned = rawCode
    .trim()
    .toUpperCase()
    .replace(/^(TRANSACTION\s*(ID|NO|REF|CODE)|REFERENCE\s*(ID|NO)?|REF(\s*NO)?|FT\s*NO)\s*[:#-]?\s*/i, '')
    .replace(/\s+/g, '');

  if (!cleaned) return '';

  const isCbe = /cbe|commercial\s*bank/i.test(paymentMethod);
  const isTelebirr = /telebirr/i.test(paymentMethod);

  if (isCbe) {
    const ftMatch = cleaned.match(/FT[A-Z0-9]{5,}/);
    if (ftMatch) return ftMatch[0];
  }

  if (isTelebirr) {
    const tbMatch = cleaned.match(/(?:CI|R)[A-Z0-9]{5,}/);
    if (tbMatch) return tbMatch[0];
  }

  const genericFtMatch = cleaned.match(/\bFT[A-Z0-9]{5,}\b/);
  if (genericFtMatch) return genericFtMatch[0];

  return cleaned;
}
