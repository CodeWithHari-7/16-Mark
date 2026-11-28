export const MAX_FILE_BYTES = 5 * 1024 * 1024; // 5 MB
const MAX_IMAGE_DIM = 4096;
const ALLOWED_MIMES = new Set(['image/png', 'image/jpeg']);

// Check file header magic bytes for PNG or JPEG.
export async function detectMagicMime(file) {
  const header = new Uint8Array(await file.slice(0, 12).arrayBuffer());
  if (
    header.length >= 8 &&
    header[0] === 0x89 && header[1] === 0x50 && header[2] === 0x4e && header[3] === 0x47 &&
    header[4] === 0x0d && header[5] === 0x0a && header[6] === 0x1a && header[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (header.length >= 3 && header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff) {
    return 'image/jpeg';
  }
  return null;
}

// Validate file type (MIME + magic bytes) and size ceiling.
export async function validateImageFile(file) {
  if (!(file instanceof Blob) || file.size === 0) {
    throw new Error('Selected file is empty or unreadable.');
  }
  if (file.size > MAX_FILE_BYTES) {
    throw new Error('Image exceeds the 5 MB maximum size limit.');
  }
  if (!ALLOWED_MIMES.has(file.type)) {
    throw new Error('Only PNG and JPEG images are allowed.');
  }

  const magicMime = await detectMagicMime(file);
  if (!magicMime || magicMime !== file.type) {
    throw new Error('File signature does not match a valid PNG or JPEG image.');
  }
  return magicMime;
}

export function clearCanvas(canvas) {
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  if (ctx && canvas.width > 0 && canvas.height > 0) {
    ctx.clearRect(0, 0, canvas.width, canvas.height);
  }
  canvas.width = 0;
  canvas.height = 0;
}

function sanitizeBaseName(name, mime) {
  const ext = mime === 'image/png' ? 'png' : 'jpg';
  const raw = typeof name === 'string' ? name.replace(/\.[^.]+$/, '') : 'engraving';
  const safe = raw.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48) || 'engraving';
  return `${safe}.${ext}`;
}

// Decode and re-encode image via offscreen canvas to strip EXIF/XMP/GPS metadata.
export async function stripMetadataViaCanvas(file) {
  const mime = await validateImageFile(file);
  const rawUrl = URL.createObjectURL(file);

  const img = await new Promise((resolve, reject) => {
    const el = new Image();
    el.decoding = 'async';
    el.onload = () => {
      URL.revokeObjectURL(rawUrl);
      resolve(el);
    };
    el.onerror = () => {
      URL.revokeObjectURL(rawUrl);
      reject(new Error('Image could not be decoded. File may be corrupted.'));
    };
    el.src = rawUrl;
  });

  if (img.naturalWidth <= 0 || img.naturalHeight <= 0) {
    throw new Error('Image has invalid dimensions.');
  }

  const scale = Math.min(1, MAX_IMAGE_DIM / Math.max(img.naturalWidth, img.naturalHeight));
  const width = Math.max(1, Math.round(img.naturalWidth * scale));
  const height = Math.max(1, Math.round(img.naturalHeight * scale));

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { alpha: mime === 'image/png' });
  if (!ctx) {
    clearCanvas(canvas);
    throw new Error('Canvas 2D context is unavailable.');
  }

  ctx.drawImage(img, 0, 0, width, height);

  try {
    const cleanBlob = await new Promise((resolve, reject) => {
      canvas.toBlob(
        (blob) => (blob ? resolve(blob) : reject(new Error('Failed to re-encode image.'))),
        mime,
        mime === 'image/jpeg' ? 0.92 : undefined
      );
    });

    const cleanFile = new File([cleanBlob], sanitizeBaseName(file.name, mime), { type: mime });
    return { file: cleanFile, width, height, mime };
  } finally {
    clearCanvas(canvas);
  }
}
