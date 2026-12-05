import express from 'express';

const COOKIE = 'clearflow_google_session';
const TOKEN_PATTERN = /^cfg_[A-Za-z0-9_-]{43}$/;
const cookieOptions = (secure) => ({
  httpOnly: true, secure, sameSite: 'lax', path: '/api/auth',
});

function readCookie(req) {
  const matches = (req.get('cookie') || '').split(';').map(s => s.trim())
    .filter(s => s.startsWith(COOKIE + '='));
  if (matches.length !== 1) return null;
  const token = matches[0].slice(COOKIE.length + 1);
  return TOKEN_PATTERN.test(token) ? token : null;
}

export function setGoogleSessionCookie(res, session, secure = process.env.NODE_ENV === 'production') {
  res.cookie(COOKIE, session.token, {
    ...cookieOptions(secure), maxAge: session.expiresIn * 1000,
  });
  res.set('Cache-Control', 'no-store');
}

// Only allow credentialed session operations from exact configured frontend
// origins with an explicit browser request marker (including CORS preflight).
export function createGoogleSessionRouter({ lookup, revoke, allowedOrigins,
  secure = process.env.NODE_ENV === 'production' }) {
  const router = express.Router();
  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (!allowedOrigins().has(req.get('origin')) ||
        req.get('X-Requested-With') !== 'XMLHttpRequest') {
      return res.status(403).json({ success: false, error: 'Origin not allowed.' });
    }
    next();
  });

  router.post('/restore', async (req, res) => {
    const token = readCookie(req);
    if (!token) return res.status(401).json({ success: false, error: 'Session required.' });
    try {
      const session = await lookup(token);
      if (!session) {
        res.clearCookie(COOKIE, cookieOptions(secure));
        return res.status(401).json({ success: false, error: 'Session expired.' });
      }
      return res.json({ success: true, session });
    } catch {
      return res.status(503).json({ success: false, error: 'Session unavailable.' });
    }
  });

  router.post('/logout', async (req, res) => {
    const cookie = readCookie(req);
    const bearer = /^Bearer (\S+)$/i.exec(req.get('authorization') || '')?.[1];
    // Revoke the header only if it is a Google session, and revoke the
    // cookie as well if a newer login replaced it in another tab.
    try {
      for (const token of new Set([cookie, bearer].filter(t => TOKEN_PATTERN.test(t || '')))) {
        await revoke(token);
      }
      res.clearCookie(COOKIE, cookieOptions(secure));
      return res.json({ success: true });
    } catch {
      return res.status(503).json({ success: false, error: 'Logout unavailable.' });
    }
  });
  return router;
}
