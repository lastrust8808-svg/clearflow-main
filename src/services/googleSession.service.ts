import { getApiBaseUrl } from './runtimeConfig.service';

export type GoogleServerSession = {
  token: string;
  expiresIn: number;
  user: { id: string; email: string; role: string };
};

const SIGNED_OUT_KEY = 'clearflow-google-explicitly-signed-out-v1';
export function googleRestoreSuppressed() {
  try { return window.localStorage.getItem(SIGNED_OUT_KEY) === '1'; }
  catch { return false; }
}
export function setGoogleRestoreSuppressed(value: boolean) {
  try {
    if (value) window.localStorage.setItem(SIGNED_OUT_KEY, '1');
    else window.localStorage.removeItem(SIGNED_OUT_KEY);
  } catch { /* The browser may disable local storage. Never store a bearer there. */ }
}

export function isGoogleServerSession(session: any): session is GoogleServerSession {
  return Boolean(session && /^cfg_[A-Za-z0-9_-]{43}$/.test(session.token) &&
    session.user?.id && typeof session.user?.email === 'string' &&
    session.user.email.trim() && Number.isFinite(session.expiresIn) && session.expiresIn > 0);
}

export async function restoreGoogleServerSession(signal?: AbortSignal): Promise<GoogleServerSession | null> {
  const response = await fetch(getApiBaseUrl() + '/api/auth/session/google/restore', {
    method: 'POST', credentials: 'include', cache: 'no-store', signal,
    headers: { 'X-Requested-With': 'XMLHttpRequest' },
  });
  if (response.status === 401) return null;
  if (!response.ok) throw new Error('Secure session restoration unavailable.');
  const payload = await response.json();
  if (!payload.success || !isGoogleServerSession(payload.session)) {
    throw new Error('Invalid secure session response.');
  }
  return payload.session;
}

export async function logoutGoogleServerSession(token?: string | null) {
  const response = await fetch(getApiBaseUrl() + '/api/auth/session/google/logout', {
    method: 'POST', credentials: 'include', cache: 'no-store',
    headers: {
      'X-Requested-With': 'XMLHttpRequest',
      ...(token ? { Authorization: 'Bearer ' + token } : {}),
    },
  });
  if (!response.ok) throw new Error('Server logout unavailable.');
}

// Reconnect the optional Drive grant without replacing the ClearFlow session.
export async function exchangeGoogleDriveCode(code: string, sessionToken: string, expectedEmail: string, signal?: AbortSignal) {
  const response = await fetch(getApiBaseUrl() + '/api/auth/google/drive/exchange', {
    method: 'POST', cache: 'no-store', signal,
    headers: {
      Authorization: 'Bearer ' + sessionToken,
      'Content-Type': 'application/json',
      'X-Requested-With': 'XMLHttpRequest',
    },
    body: JSON.stringify({ code, redirectUri: window.location.origin }),
  });
  const result = await response.json().catch(() => null);
  if (!response.ok || !result?.success) throw new Error(result?.error || 'Google Drive connection failed.');
  const expiresIn = Number(result.auth?.expiresIn);
  if (result.session || typeof result.auth?.accessToken !== 'string' || !result.auth.accessToken ||
      !Number.isFinite(expiresIn) || expiresIn <= 0 ||
      result.profile?.email?.trim().toLowerCase() !== expectedEmail.trim().toLowerCase()) {
    throw new Error('Google Drive returned an invalid or different account.');
  }
  return { accessToken: result.auth.accessToken as string, expiresIn };
}
