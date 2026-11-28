// Vercel serverless API handler.
// NOTE: Vercel is stateless — each invocation may run in a different process,
// so the in-memory Wi-Fi session store does NOT persist across requests.
// The Wi-Fi QR tab will show a clear warning on Vercel.
// All other features (Pendrive, Drag & Drop, Thermal, PDF) work fully.
import express from 'express';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import multer from 'multer';
import QRCode from 'qrcode';
import {
  SESSION_TTL_MS,
  claimUploadSlot,
  completeUpload,
  consumeSessionFile,
  createSession,
  destroySession,
  getSessionStatus,
  isValidTokenFormat,
  releaseUploadSlot,
} from '../server/sessions.js';

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1); // Vercel always sits behind a proxy

const IS_PROD = true;
const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;
const ALLOWED_MIMES = new Set(['image/png', 'image/jpeg']);

// Security headers (Vercel also sets these via vercel.json but belt-and-suspenders).
app.use(
  helmet({
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        defaultSrc: ["'self'"],
        imgSrc: ["'self'", 'blob:', 'data:'],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'"],
        objectSrc: ["'none'"],
        baseUri: ["'none'"],
        frameAncestors: ["'none'"],
        upgradeInsecureRequests: [],
      },
    },
    xContentTypeOptions: true,
    referrerPolicy: { policy: 'no-referrer' },
    frameguard: { action: 'deny' },
    hsts: { maxAge: 31536000, includeSubDomains: true },
    crossOriginResourcePolicy: { policy: 'same-origin' },
    crossOriginEmbedderPolicy: false,
  })
);

app.use((_req, res, next) => {
  res.setHeader('Permissions-Policy', 'camera=(self), microphone=(), geolocation=()');
  next();
});

const apiLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 90,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { error: 'Too many requests.' },
});

const sessionLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  limit: 20,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { error: 'Too many Wi-Fi QR requests.' },
});

const uploadLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  limit: 12,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { error: 'Upload rate limit exceeded.' },
});

app.use(apiLimiter, (_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_UPLOAD_BYTES, files: 1, fields: 2, parts: 4 },
  fileFilter: (_req, file, cb) => {
    if (!ALLOWED_MIMES.has(file.mimetype)) {
      return cb(new multer.MulterError('LIMIT_UNEXPECTED_FILE'));
    }
    return cb(null, true);
  },
});

function detectMagicMime(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 8) return null;
  if (
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
    buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
  ) return 'image/png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  return null;
}

// Wi-Fi session endpoints — functional in local mode; on Vercel they will
// return 503 with a clear explanation so the UI can surface it gracefully.
const IS_SERVERLESS = process.env.VERCEL === '1';

app.post('/api/wifi-session', sessionLimiter, async (req, res, next) => {
  if (IS_SERVERLESS) {
    return res.status(503).json({
      error: 'Wi-Fi QR upload is not available on Vercel (stateless serverless). Use Pendrive or Drag & Drop instead.',
      serverless: true,
    });
  }
  try {
    const { pollToken, uploadToken, expiresAt } = createSession();
    const host = req.headers.host || 'localhost';
    const scheme = 'https';
    const uploadUrl = `${scheme}://${host}/upload?token=${uploadToken}`;
    const qrDataUrl = await QRCode.toDataURL(uploadUrl, {
      width: 220, margin: 2, errorCorrectionLevel: 'M',
      color: { dark: '#0b0b0d', light: '#f2ead3' },
    });
    return res.status(201).json({ pollToken, uploadUrl, qrDataUrl, expiresAt, ttlSeconds: Math.floor(SESSION_TTL_MS / 1000) });
  } catch (err) {
    return next(err);
  }
});

app.get('/api/wifi-session/:pollToken', (req, res) => {
  if (IS_SERVERLESS) return res.status(503).json({ error: 'Wi-Fi sessions unavailable on Vercel.', serverless: true });
  const status = getSessionStatus(req.params.pollToken);
  if (!status) return res.status(404).json({ error: 'Session not found or expired.' });
  return res.json(status);
});

app.get('/api/wifi-session/:pollToken/file', (req, res) => {
  if (IS_SERVERLESS) return res.status(503).json({ error: 'Wi-Fi sessions unavailable on Vercel.', serverless: true });
  const file = consumeSessionFile(req.params.pollToken);
  if (!file) return res.status(404).json({ error: 'File unavailable or expired.' });
  const payload = Buffer.from(file.buffer);
  file.buffer.fill(0);
  res.setHeader('Content-Type', file.mime);
  res.setHeader('Content-Length', String(payload.length));
  res.on('finish', () => payload.fill(0));
  return res.send(payload);
});

app.delete('/api/wifi-session/:pollToken', (req, res) => {
  if (!IS_SERVERLESS && isValidTokenFormat(req.params.pollToken)) {
    destroySession(req.params.pollToken);
  }
  return res.sendStatus(204);
});

app.post('/api/wifi-session/:pollToken/cancel', (req, res) => {
  if (!IS_SERVERLESS && isValidTokenFormat(req.params.pollToken)) {
    destroySession(req.params.pollToken);
  }
  return res.sendStatus(204);
});

app.post('/api/upload', uploadLimiter, (req, res) => {
  if (IS_SERVERLESS) return res.status(503).json({ error: 'Wi-Fi upload unavailable on Vercel.', serverless: true });
  const rawToken = req.get('x-upload-token') || (typeof req.query.token === 'string' ? req.query.token : '');
  const claim = claimUploadSlot(rawToken);
  if (!claim.ok) return res.status(claim.status).json({ error: claim.error });

  const { session } = claim;
  return upload.single('image')(req, res, (err) => {
    if (err) {
      releaseUploadSlot(session);
      if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
        return res.status(413).json({ error: 'File exceeds 5 MB limit.' });
      }
      return res.status(400).json({ error: 'Invalid upload.' });
    }
    if (!req.file?.buffer?.length) {
      releaseUploadSlot(session);
      return res.status(400).json({ error: 'No image provided.' });
    }
    const magicMime = detectMagicMime(req.file.buffer);
    if (!magicMime || magicMime !== req.file.mimetype) {
      req.file.buffer.fill(0);
      releaseUploadSlot(session);
      return res.status(400).json({ error: 'Image signature mismatch.' });
    }
    completeUpload(session, { buffer: req.file.buffer, mime: magicMime });
    return res.status(200).json({ ok: true, message: 'Image transferred securely.' });
  });
});

app.use((err, _req, res, _next) => {
  const status = Number.isInteger(err?.status) ? err.status : 500;
  res.status(status).json({ error: 'Request could not be processed.' });
});

export default app;
