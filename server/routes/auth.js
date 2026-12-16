import { authConfigured, issueChallenge, exchangeChallenge, lookupSession, revokeToken, issueGoogleSession, lookupGoogleSession } from '../services/identityStore.js';
import express from 'express';
import { createGoogleSessionRouter, setGoogleSessionCookie } from './googleSession.js';
import { isMailerConfigured, sendPlainEmail } from '../utils/mailer.js';
import { isSmsConfigured, sendVerificationSms } from '../utils/messenger.js';

const router = express.Router();

// Legacy browser-generated verification codes cannot establish server identity.
// Disable the insecure preview/delivery endpoint in production until server-issued
// single-use challenges and durable local sessions are migrated.
router.use('/verification/start', (req, res, next) => {
  if (process.env.NODE_ENV === 'production') {
    return res.status(503).json({ success: false, error: 'Legacy verification is disabled pending secure account migration.' });
  }
  return next();
});

const DEFAULT_ALLOWED_GOOGLE_ORIGINS = new Set([
  'http://localhost:3001',
  'http://127.0.0.1:3001',
  'https://clearflow.site',
  'https://www.clearflow.site',
  'https://clearflow-site.vercel.app',
]);

function getAllowedGoogleOrigins() {
  const configured = (process.env.GOOGLE_ALLOWED_ORIGINS || '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);

  return new Set(
    configured.length > 0 ? configured : Array.from(DEFAULT_ALLOWED_GOOGLE_ORIGINS)
  );
}

router.use('/session/google', createGoogleSessionRouter({
  lookup: lookupGoogleSession,
  revoke: revokeToken,
  allowedOrigins: getAllowedGoogleOrigins,
}));

async function fetchGoogleUserProfile(accessToken) {
  const response = await fetch('https://openidconnect.googleapis.com/v1/userinfo', {
    headers: {
      Authorization: `Bearer ${accessToken}`,
    },
  });

  if (!response.ok) {
    throw new Error('Unable to load Google profile after authorization.');
  }

  return response.json();
}

router.post('/verification/start', async (req, res) => {
  const { contactType, contactValue, maskedTarget, code } = req.body || {};

  if (!contactType || !contactValue || !maskedTarget || !code) {
    return res.status(400).json({
      success: false,
      error: 'Missing verification delivery payload.',
    });
  }

  if (contactType === 'phone') {
    if (!isSmsConfigured()) {
      return res.status(200).json({
        success: true,
        deliveryMode: 'in_app_preview',
        maskedTarget,
        message: 'SMS delivery is not configured yet, so the verification code is staying in preview mode.',
      });
    }

    try {
      await sendVerificationSms({
        to: contactValue,
        body: `Your ClearFlow verification code is ${code}. This code expires in 10 minutes.`,
      });

      return res.status(200).json({
        success: true,
        deliveryMode: 'sms_sent',
        maskedTarget,
        message: `Verification code sent by text to ${maskedTarget}.`,
      });
    } catch (error) {
      return res.status(200).json({
        success: true,
        deliveryMode: 'in_app_preview',
        maskedTarget,
        message:
          error instanceof Error
            ? `SMS delivery failed, so the code is available in preview mode. ${error.message}`
            : 'SMS delivery failed, so the code is available in preview mode.',
      });
    }
  }

  if (!isMailerConfigured()) {
    return res.status(200).json({
      success: true,
      deliveryMode: 'in_app_preview',
      maskedTarget,
      message: 'SMTP is not configured, so the verification code is staying in preview mode.',
    });
  }

  try {
    await sendPlainEmail({
      to: contactValue,
      subject: 'Your ClearFlow verification code',
      text: `Your ClearFlow verification code is ${code}. This code expires in 10 minutes.`,
      html: `<p>Your ClearFlow verification code is <strong style="font-size:18px;">${code}</strong>.</p><p>This code expires in 10 minutes.</p>`,
      fromName: 'ClearFlow Access',
    });

    return res.status(200).json({
      success: true,
      deliveryMode: 'email_sent',
      maskedTarget,
      message: `Verification code sent to ${maskedTarget}.`,
    });
  } catch (error) {
    return res.status(200).json({
      success: true,
      deliveryMode: 'in_app_preview',
      maskedTarget,
      message:
        error instanceof Error
          ? `Email delivery failed, so the code is available in preview mode. ${error.message}`
          : 'Email delivery failed, so the code is available in preview mode.',
    });
  }
});

// Secure email sign-in endpoints. The code is generated, stored, and checked on the server.
router.post('/session/email/start', async (req, res) => {
  if (!authConfigured() || !isMailerConfigured()) {
    return res.status(503).json({ success: false, error: 'Secure email sign-in is not configured.' });
  }
  try {
    await issueChallenge(req.body?.email, async (email, code) => {
      await sendPlainEmail({
        to: email, subject: 'Your ClearFlow sign-in code',
        text: `Your ClearFlow sign-in code is ${code}. It expires in 10 minutes.`,
        fromName: 'ClearFlow Access',
      });
    });
    return res.json({ success: true, message: 'If eligible, a sign-in code has been sent.' });
  } catch (error) {
    return res.status(error.message === 'Invalid email' ? 400 : 503)
      .json({ success: false, error: 'Unable to start secure sign-in.' });
  }
});
router.post('/session/email/verify', async (req, res) => {
  if (!authConfigured()) return res.status(503).json({ success: false, error: 'Sign-in unavailable.' });
  try {
    const result = await exchangeChallenge(req.body?.email, req.body?.code);
    if (!result) return res.status(401).json({ success: false, error: 'Invalid or expired code.' });
    return res.json({ success: true, ...result });
  } catch {
    return res.status(503).json({ success: false, error: 'Sign-in unavailable.' });
  }
});
// Shared parser for identity verification and revocation; reject malformed headers.
export function readSessionBearer(header) {
  return /^Bearer ((?:cfg_)?[A-Za-z0-9_-]{43})$/i.exec(header || '')?.[1];
}

router.get('/session/me', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const token = readSessionBearer(req.get('authorization'));
    const user = await lookupSession(token);
    return user ? res.json({ success: true, user }) :
      res.status(401).json({ success: false, error: 'Session expired.' });
  } catch {
    return res.status(503).json({ success: false, error: 'Session unavailable.' });
  }
});
router.post('/session/logout', async (req, res) => {
  try {
    const token = readSessionBearer(req.get('authorization'));
    await revokeToken(token);
    return res.json({ success: true });
  } catch {
    return res.status(503).json({ success: false, error: 'Logout unavailable.' });
  }
});

router.get('/status', async (req, res) => {
  return res.status(200).json({
    success: true,
    status: {
      smtpConfigured: isMailerConfigured(),
      smsConfigured: isSmsConfigured(),
      smsProvider: process.env.SMS_PROVIDER || null,
      plaidConfigured: Boolean(process.env.PLAID_CLIENT_ID && process.env.PLAID_SECRET),
    },
  });
});

// Drive-only reconnection uses an existing ClearFlow session; it cannot issue
// or replace a login cookie, switch the active account, or reopen a workspace.
const googleExchange = (driveOnly = false) => async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const { code, redirectUri } = req.body || {};
  const requestMarker = req.get('X-Requested-With');
  const requestOrigin = req.get('origin');
  const allowedOrigins = getAllowedGoogleOrigins();
  const googleClientId =
    process.env.GOOGLE_CLIENT_ID || process.env.VITE_GOOGLE_CLIENT_ID || '';
  const googleClientSecret = process.env.GOOGLE_CLIENT_SECRET || '';

  if (requestMarker !== 'XMLHttpRequest') {
    return res.status(400).json({
      success: false,
      error: 'Google authorization exchange requires a verified browser request.',
    });
  }

  if (!code || typeof code !== 'string') {
    return res.status(400).json({
      success: false,
      error: 'Missing Google authorization code.',
    });
  }

  if (!requestOrigin || !allowedOrigins.has(requestOrigin)) {
    return res.status(403).json({
      success: false,
      error: 'This Google authorization origin is not allowed.',
    });
  }

  // The OAuth redirect must be an exact registered application origin.
  // Never allow an arbitrary client-supplied redirect URI.
  const effectiveRedirectUri = typeof redirectUri === 'string' && redirectUri.trim()
    ? redirectUri.trim()
    : requestOrigin;
  if (effectiveRedirectUri !== requestOrigin || !allowedOrigins.has(effectiveRedirectUri)) {
    return res.status(400).json({
      success: false,
      error: 'Invalid Google authorization redirect URI.',
    });
  }

  if (!googleClientId || !googleClientSecret) {
    return res.status(500).json({
      success: false,
      error: 'Google OAuth server credentials are not configured yet.',
    });
  }

  try {
    const existingToken = driveOnly ? readSessionBearer(req.get('authorization')) : null;
    const existingUser = driveOnly ? await lookupSession(existingToken) : null;
    if (driveOnly && !existingUser) {
      return res.status(401).json({ success: false, error: 'Active ClearFlow session required.' });
    }
    const tokenPayload = new URLSearchParams({
      code,
      client_id: googleClientId,
      client_secret: googleClientSecret,
      redirect_uri: effectiveRedirectUri,
      grant_type: 'authorization_code',
    });

    const tokenResponse = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: tokenPayload.toString(),
    });

    const tokenData = await tokenResponse.json();

    if (!tokenResponse.ok || !tokenData.access_token) {
      return res.status(400).json({
        success: false,
        error:
          tokenData?.error_description ||
          tokenData?.error ||
          'Google authorization exchange failed.',
      });
    }

    const profile = await fetchGoogleUserProfile(tokenData.access_token);
    if (!profile.email || profile.email_verified !== true) {
      return res.status(403).json({ success: false, error: 'Verified Google email required.' });
    }
    let session;
    if (driveOnly) {
      // Recheck after the provider round trip: logout or suspension may have
      // occurred while Google was asking for consent.
      const current = await lookupSession(existingToken);
      if (!current || current.id !== existingUser.id) {
        return res.status(401).json({ success: false, error: 'ClearFlow session expired.' });
      }
      if (current.email.trim().toLowerCase() !== profile.email.trim().toLowerCase()) {
        return res.status(403).json({ success: false, error: 'Connect the Google account matching your current ClearFlow session.' });
      }
      const scopes = new Set(String(tokenData.scope || '').split(/\s+/));
      if (!scopes.has('https://www.googleapis.com/auth/drive.appdata') ||
          !scopes.has('https://www.googleapis.com/auth/drive.file')) {
        return res.status(403).json({ success: false, error: 'Required Google Drive permissions were not granted.' });
      }
    } else {
      if (!authConfigured()) {
        return res.status(503).json({ success: false, error: 'Server-side authentication is not configured.' });
      }
      session = await issueGoogleSession(profile.email);
      setGoogleSessionCookie(res, session);
    }

    return res.status(200).json({
      ...(session ? { session } : {}),
      success: true,
      auth: {
        accessToken: tokenData.access_token,
        expiresIn: tokenData.expires_in ?? null,
        scope: tokenData.scope ?? null,
        tokenType: tokenData.token_type ?? 'Bearer',
      },
      profile: {
        email: profile.email || '',
        name: profile.name || profile.email || '',
        picture: profile.picture || null,
      },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      error:
        error instanceof Error
          ? error.message
          : 'Google authorization exchange could not be completed.',
    });
  }
};
router.post('/google/exchange', googleExchange());
router.post('/google/drive/exchange', googleExchange(true));

export default router;
