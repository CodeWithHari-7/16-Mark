import crypto from 'node:crypto';

export const SESSION_TTL_MS = 5 * 60 * 1000; // 5 minutes
const MAX_ACTIVE_SESSIONS = 50;
const TOKEN_HEX_REGEX = /^[a-f0-9]{32}$/; // 128-bit random token

const sessionsByPoll = new Map();
const pollByUpload = new Map();

export function isValidTokenFormat(token) {
  return typeof token === 'string' && TOKEN_HEX_REGEX.test(token);
}

function wipeBuffer(session) {
  if (session?.file?.buffer && Buffer.isBuffer(session.file.buffer)) {
    session.file.buffer.fill(0);
    session.file.buffer = null;
  }
}

export function destroySession(pollToken) {
  const session = sessionsByPoll.get(pollToken);
  if (!session) return false;
  clearTimeout(session.timer);
  wipeBuffer(session);
  pollByUpload.delete(session.uploadToken);
  sessionsByPoll.delete(pollToken);
  return true;
}

function pruneExpired() {
  const now = Date.now();
  for (const [pollToken, session] of sessionsByPoll.entries()) {
    if (session.expiresAt <= now) {
      destroySession(pollToken);
    }
  }
}

// Create an ephemeral one-time Wi-Fi upload session with 128-bit tokens.
export function createSession() {
  pruneExpired();

  if (sessionsByPoll.size >= MAX_ACTIVE_SESSIONS) {
    const oldestKey = sessionsByPoll.keys().next().value;
    if (oldestKey) destroySession(oldestKey);
  }

  const uploadToken = crypto.randomBytes(16).toString('hex');
  const pollToken = crypto.randomBytes(16).toString('hex');
  const expiresAt = Date.now() + SESSION_TTL_MS;

  const timer = setTimeout(() => {
    destroySession(pollToken);
  }, SESSION_TTL_MS);
  timer.unref();

  const session = {
    pollToken,
    uploadToken,
    expiresAt,
    used: false,
    inFlight: false,
    file: null,
    timer,
  };

  sessionsByPoll.set(pollToken, session);
  pollByUpload.set(uploadToken, pollToken);

  return { pollToken, uploadToken, expiresAt };
}

// Lock upload slot before buffering request payload.
export function claimUploadSlot(uploadToken) {
  pruneExpired();
  if (!isValidTokenFormat(uploadToken)) {
    return { ok: false, status: 401, error: 'Missing or invalid upload token.' };
  }

  const pollToken = pollByUpload.get(uploadToken);
  if (!pollToken) {
    return { ok: false, status: 410, error: 'Upload token expired or already used.' };
  }

  const session = sessionsByPoll.get(pollToken);
  if (!session || session.expiresAt <= Date.now()) {
    destroySession(pollToken);
    return { ok: false, status: 410, error: 'Upload token expired.' };
  }

  if (session.used || session.inFlight) {
    return { ok: false, status: 410, error: 'Upload token already consumed.' };
  }

  session.inFlight = true;
  return { ok: true, session };
}

export function releaseUploadSlot(session) {
  if (session && !session.used) {
    session.inFlight = false;
  }
}

// Finalize one-time upload and invalidate the upload token immediately.
export function completeUpload(session, fileData) {
  session.used = true;
  session.inFlight = false;
  session.file = fileData;
  pollByUpload.delete(session.uploadToken);
}

export function getSessionStatus(pollToken) {
  pruneExpired();
  if (!isValidTokenFormat(pollToken)) return null;
  const session = sessionsByPoll.get(pollToken);
  if (!session) return null;
  return {
    status: session.file ? 'ready' : 'pending',
    expiresAt: session.expiresAt,
  };
}

// Pop the in-memory image once and destroy the session immediately.
export function consumeSessionFile(pollToken) {
  pruneExpired();
  if (!isValidTokenFormat(pollToken)) return null;
  const session = sessionsByPoll.get(pollToken);
  if (!session || !session.file) return null;

  const file = session.file;
  session.file = null;
  destroySession(pollToken);
  return file;
}

export function destroyAllSessions() {
  for (const pollToken of [...sessionsByPoll.keys()]) {
    destroySession(pollToken);
  }
}
