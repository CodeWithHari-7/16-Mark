import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import rateLimit from 'express-rate-limit';
import helmet from 'helmet';
import multer from 'multer';
import QRCode from 'qrcode';
import { getLocalInterfaces, getPreferredLanIp, isSameNetwork } from './network.js';
import {
  SESSION_TTL_MS,
  claimUploadSlot,
  completeUpload,
  consumeSessionFile,
  createSession,
  destroyAllSessions,
  destroySession,
  getSessionStatus,
  isValidTokenFormat,
  releaseUploadSlot,
} from './sessions.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
const ASSETS_DIR = path.join(ROOT_DIR, 'assets');

const PORT = Number.parseInt(process.env.PORT || '3000', 10);
const HOST = process.env.HOST || '0.0.0.0';
const IS_PROD = process.env.NODE_ENV === 'production';
const TRUST_PROXY = process.env.TRUST_PROXY === '1';
const MAX_UPLOAD_BYTES = 5 * 1024 * 1024; // 5 MB
const ALLOWED_MIMES = new Set(['image/png', 'image/jpeg']);

const app = express();
app.disable('x-powered-by');
if (TRUST_PROXY) app.set('trust proxy', 1);

// Build strict allowlist of valid Host headers for this local server.
function getAllowedHosts() {
  const hosts = new Set(['localhost', '127.0.0.1', '[::1]']);
  const { ipv4 } = getLocalInterfaces();
  for (const iface of ipv4) {
    hosts.add(iface.address);
  }
  if (process.env.ALLOWED_HOST) {
    hosts.add(process.env.ALLOWED_HOST.trim().toLowerCase());
  }

  const withPort = new Set();
  for (const h of hosts) {
    withPort.add(`${h}:${PORT}`);
    if (TRUST_PROXY || (IS_PROD && PORT === 443) || (!IS_PROD && PORT === 80)) {
      withPort.add(h);
    }
  }
  return withPort;
}

// Validate Host header (blocks DNS rebinding) and lock down CORS.
app.use((req, res, next) => {
  const hostHeader = (req.headers.host || '').toLowerCase();
  const allowedHosts = getAllowedHosts();
  if (!allowedHosts.has(hostHeader)) {
    return res.status(403).json({ error: 'Disallowed Host header.' });
  }

  res.setHeader('Vary', 'Origin');
  const origin = req.get('origin');
  if (origin) {
    try {
      const parsed = new URL(origin);
      const expectedProto = (IS_PROD && (req.secure || (TRUST_PROXY && req.get('x-forwarded-proto') === 'https')))
        ? 'https:'
        : (req.secure ? 'https:' : 'http:');
      if (parsed.protocol !== expectedProto || parsed.host.toLowerCase() !== hostHeader) {
        return res.status(403).json({ error: 'Cross-origin requests are forbidden.' });
      }
    } catch {
      return res.status(403).json({ error: 'Invalid Origin header.' });
    }
  }

  if (req.method === 'OPTIONS') {
    return res.sendStatus(204);
  }
  return next();
});

// Enforce HTTPS-only when NODE_ENV=production.
app.use((req, res, next) => {
  if (!IS_PROD) return next();
  const isSecure = req.secure || (TRUST_PROXY && req.get('x-forwarded-proto') === 'https');
  if (isSecure) return next();

  if (req.method === 'GET' || req.method === 'HEAD') {
    return res.redirect(308, `https://${req.headers.host}${req.originalUrl}`);
  }
  return res.status(426).json({ error: 'HTTPS is required in production.' });
});

// Enforce same-network only access at socket IP level.
app.use((req, res, next) => {
  if (!isSameNetwork(req.socket.remoteAddress)) {
    return res.status(403).json({ error: 'Access restricted to same local network.' });
  }
  return next();
});

// Strict security headers via Helmet + Permissions-Policy.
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
        ...(IS_PROD ? { upgradeInsecureRequests: [] } : {}),
      },
    },
    xContentTypeOptions: true,
    referrerPolicy: { policy: 'no-referrer' },
    frameguard: { action: 'deny' },
    hsts: IS_PROD ? { maxAge: 31536000, includeSubDomains: true } : false,
    crossOriginResourcePolicy: { policy: 'same-origin' },
    crossOriginEmbedderPolicy: false,
  })
);

app.use((_req, res, next) => {
  res.setHeader('Permissions-Policy', 'camera=(self), microphone=(), geolocation=()');
  next();
});

// Rate limiters for API endpoints.
const apiLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 90,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { error: 'Too many requests. Please slow down.' },
});

const sessionLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  limit: 20,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { error: 'Too many Wi-Fi QR requests. Try again shortly.' },
});

const uploadLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  limit: 12,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { error: 'Upload rate limit exceeded. Wait before retrying.' },
});

app.use('/api', apiLimiter, (_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});

// Memory-only Multer upload configuration (zero files written to disk).
const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_UPLOAD_BYTES,
    files: 1,
    fields: 2,
    parts: 4,
  },
  fileFilter: (_req, file, cb) => {
    if (!ALLOWED_MIMES.has(file.mimetype)) {
      return cb(new multer.MulterError('LIMIT_UNEXPECTED_FILE', 'Only PNG and JPEG images are allowed.'));
    }
    return cb(null, true);
  },
});

function detectMagicMime(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 8) return null;
  if (
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
    buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg';
  }
  return null;
}

// Create one-time Wi-Fi upload token + QR data URL (5-minute TTL).
app.post('/api/wifi-session', sessionLimiter, async (req, res, next) => {
  try {
    const { pollToken, uploadToken, expiresAt } = createSession();
    const scheme = (IS_PROD || req.secure) ? 'https' : 'http';
    const lanIp = getPreferredLanIp();
    const uploadUrl = `${scheme}://${lanIp}:${PORT}/upload?token=${uploadToken}`;

    const qrDataUrl = await QRCode.toDataURL(uploadUrl, {
      width: 220,
      margin: 2,
      errorCorrectionLevel: 'M',
      color: { dark: '#0b0b0d', light: '#f2ead3' },
    });

    return res.status(201).json({
      pollToken,
      uploadUrl,
      qrDataUrl,
      expiresAt,
      ttlSeconds: Math.floor(SESSION_TTL_MS / 1000),
    });
  } catch (err) {
    return next(err);
  }
});

// Poll status of pending Wi-Fi upload.
app.get('/api/wifi-session/:pollToken', (req, res) => {
  const status = getSessionStatus(req.params.pollToken);
  if (!status) {
    return res.status(404).json({ error: 'Session not found or expired.' });
  }
  return res.json(status);
});

// Download uploaded image once and immediately purge from server RAM.
app.get('/api/wifi-session/:pollToken/file', (req, res) => {
  const file = consumeSessionFile(req.params.pollToken);
  if (!file) {
    return res.status(404).json({ error: 'Uploaded file unavailable or expired.' });
  }

  const payload = Buffer.from(file.buffer);
  file.buffer.fill(0);

  res.setHeader('Content-Type', file.mime);
  res.setHeader('Content-Length', String(payload.length));
  res.on('finish', () => payload.fill(0));
  return res.send(payload);
});

app.delete('/api/wifi-session/:pollToken', (req, res) => {
  if (!isValidTokenFormat(req.params.pollToken)) {
    return res.status(400).json({ error: 'Invalid session token.' });
  }
  destroySession(req.params.pollToken);
  return res.sendStatus(204);
});

app.post('/api/wifi-session/:pollToken/cancel', (req, res) => {
  if (isValidTokenFormat(req.params.pollToken)) {
    destroySession(req.params.pollToken);
  }
  return res.sendStatus(204);
});

// Mobile upload endpoint: verifies 128-bit token before buffering, validates MIME + magic bytes.
app.post('/api/upload', uploadLimiter, (req, res) => {
  const rawToken = req.get('x-upload-token') || (typeof req.query.token === 'string' ? req.query.token : '');
  const claim = claimUploadSlot(rawToken);
  if (!claim.ok) {
    return res.status(claim.status).json({ error: claim.error });
  }

  const { session } = claim;
  return upload.single('image')(req, res, (err) => {
    if (err) {
      releaseUploadSlot(session);
      if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
        return res.status(413).json({ error: 'File exceeds maximum 5 MB limit.' });
      }
      return res.status(400).json({ error: 'Invalid upload. Only PNG/JPEG images up to 5 MB are accepted.' });
    }

    if (!req.file || !req.file.buffer || req.file.buffer.length === 0) {
      releaseUploadSlot(session);
      return res.status(400).json({ error: 'No image file provided.' });
    }

    const magicMime = detectMagicMime(req.file.buffer);
    if (!magicMime || magicMime !== req.file.mimetype) {
      req.file.buffer.fill(0);
      releaseUploadSlot(session);
      return res.status(400).json({ error: 'Image signature does not match PNG or JPEG.' });
    }

    completeUpload(session, {
      buffer: req.file.buffer,
      mime: magicMime,
    });
    return res.status(200).json({ ok: true, message: 'Image transferred securely.' });
  });
});

// Serve mobile upload page on /upload as a shorter QR target.
app.get('/upload', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.sendFile(path.join(PUBLIC_DIR, 'upload.html'));
});

app.get('/favicon.ico', (_req, res) => res.sendStatus(204));

app.use('/assets', express.static(ASSETS_DIR, { dotfiles: 'ignore', fallthrough: false }));
app.use(express.static(PUBLIC_DIR, { dotfiles: 'ignore' }));

// Global error handler without leaking stack traces.
app.use((err, _req, res, _next) => {
  const status = Number.isInteger(err?.status) ? err.status : 500;
  res.status(status).json({ error: status === 404 ? 'Not found.' : 'Request could not be processed.' });
});

function createServer() {
  const keyPath = process.env.TLS_KEY_PATH;
  const certPath = process.env.TLS_CERT_PATH;
  if (IS_PROD && keyPath && certPath) {
    return {
      proto: 'https',
      server: https.createServer(
        { key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) },
        app
      ),
    };
  }
  return { proto: 'http', server: http.createServer(app) };
}

const { proto, server } = createServer();
server.listen(PORT, HOST, () => {
  const lanIp = getPreferredLanIp();
  console.log(`16mark listening on ${proto}://localhost:${PORT} (LAN: ${proto}://${lanIp}:${PORT})`);
});

function shutdown() {
  destroyAllSessions();
  server.close(() => process.exit(0));
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
