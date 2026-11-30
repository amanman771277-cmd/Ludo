const DATA_IMAGE_RE = /^data:image\/(png|jpeg|jpg|webp);base64,[A-Za-z0-9+/=]+$/i;
const MAX_IMAGE_CHARS = 10_000_000;

export const CLOUDINARY_CLOUD_NAME = process.env.CLOUDINARY_CLOUD_NAME?.trim() || 'du5fpqadb';
export const CLOUDINARY_UPLOAD_PRESET = process.env.CLOUDINARY_UPLOAD_PRESET?.trim() || 'Ludovico';

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const CLOUDINARY_URL_RE = new RegExp(
  `^https:\\/\\/res\\.cloudinary\\.com\\/${escapeRegex(CLOUDINARY_CLOUD_NAME)}\\/image\\/upload\\/`
);

export interface ReceiptUploadResult {
  url: string;
  provider: 'cloudinary';
}

export function isValidDataImageUrl(value: string): boolean {
  return value.length <= MAX_IMAGE_CHARS && DATA_IMAGE_RE.test(value);
}

export function isSafeReceiptReference(value: string): boolean {
  return isValidDataImageUrl(value) || CLOUDINARY_URL_RE.test(value);
}

export async function uploadReceiptToCloudinary(
  imageInput: string
): Promise<ReceiptUploadResult> {
  if (CLOUDINARY_URL_RE.test(imageInput)) {
    return { url: imageInput, provider: 'cloudinary' };
  }

  if (!isValidDataImageUrl(imageInput)) {
    throw Object.assign(
      new Error('Invalid receipt image format. Please upload a PNG, JPEG, or WebP screenshot.'),
      { statusCode: 400 }
    );
  }

  const form = new FormData();
  form.append('file', imageInput);
  form.append('upload_preset', CLOUDINARY_UPLOAD_PRESET);

  const response = await fetch(
    `https://api.cloudinary.com/v1_1/${encodeURIComponent(CLOUDINARY_CLOUD_NAME)}/image/upload`,
    {
      method: 'POST',
      body: form,
    }
  );

  if (!response.ok) {
    const errText = await response.text().catch(() => '');
    throw Object.assign(
      new Error(`Cloudinary unsigned upload failed (${response.status}): ${errText.slice(0, 120)}`),
      { statusCode: 502 }
    );
  }

  const data = (await response.json()) as { secure_url?: string };
  if (!data.secure_url || !CLOUDINARY_URL_RE.test(data.secure_url)) {
    throw Object.assign(new Error('Cloudinary upload did not return a valid secure image URL.'), {
      statusCode: 502,
    });
  }

  return { url: data.secure_url, provider: 'cloudinary' };
}
