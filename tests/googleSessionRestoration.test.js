import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const source = readFileSync(new URL('../src/contexts/AuthContext.tsx', import.meta.url), 'utf8');

test('remembered Google email alone never restores an authenticated workspace', () => {
  assert.doesNotMatch(source, /const restoreRememberedSession/);
  assert.match(source, /const session = await restoreGoogleServerSession/);
});

test('Google workspace initialization uses the verified server session, not a placeholder token', () => {
  assert.doesNotMatch(source, /'google-oauth-token'/);
  assert.match(source, /setStorageAccessToken\(session\.token,/);
});

import express from 'express';
import { createGoogleSessionRouter, setGoogleSessionCookie } from '../server/routes/googleSession.js';

test('HTTP session restore is cookie-bound, origin-scoped, revocable and fail-closed', async t => {
  const token = 'cfg_' + 'a'.repeat(43);
  const user = { id: 'user-1', email: 'jen@example.test', role: 'customer' };
  let active = true;
  let unavailable = false;
  const app = express();
  app.post('/fixture/issue', (_req, res) => {
    setGoogleSessionCookie(res, { token, expiresIn: 43200 }, true);
    res.json({ success: true });
  });
  app.use('/api/auth/session/google', createGoogleSessionRouter({
    secure: true,
    allowedOrigins: () => new Set(['https://clearflow.site']),
    lookup: async candidate => {
      if (unavailable) throw new Error('database unreachable');
      return active && candidate === token ? { token, expiresIn: 600, user } : null;
    },
    revoke: async candidate => { if (candidate === token) active = false; },
  }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => server.close());
  const base = 'http://127.0.0.1:' + server.address().port;
  const issue = await fetch(base + '/fixture/issue', { method: 'POST' });
  const cookie = issue.headers.get('set-cookie');
  assert.match(cookie, /HttpOnly/i);
  assert.match(cookie, /Secure/i);
  assert.match(cookie, /SameSite=Lax/i);
  assert.match(cookie, /Path=\/api\/auth/i);
  assert.match(cookie, /Max-Age=43200/i);
  assert.doesNotMatch(cookie, /Domain=/i);
  assert.equal(issue.headers.get('cache-control'), 'no-store');
  const cookieHeader = cookie.split(';')[0];
  const headers = {
    Origin: 'https://clearflow.site', 'X-Requested-With': 'XMLHttpRequest', Cookie: cookieHeader,
  };
  const post = (action = 'restore', overrides = {}) => fetch(base + '/api/auth/session/google/' + action, {
    method: 'POST', headers: { ...headers, ...overrides },
  });
  assert.equal((await post('restore', { Origin: 'https://evil.test' })).status, 403);
  assert.equal((await post('restore', { 'X-Requested-With': '' })).status, 403);
  assert.equal((await post('restore', { Cookie: '' })).status, 401);
  assert.equal((await post('restore', { Cookie: cookieHeader + '; ' + cookieHeader })).status, 401);
  assert.equal((await post('restore', { Cookie: 'clearflow_google_session=cfg_' + 'b'.repeat(43) })).status, 401);
  const restored = await post();
  assert.equal(restored.status, 200);
  assert.equal(restored.headers.get('cache-control'), 'no-store');
  assert.deepEqual((await restored.json()).session.user, user);
  unavailable = true;
  assert.equal((await post()).status, 503);
  unavailable = false;
  const logout = await post('logout');
  assert.equal(logout.status, 200);
  assert.match(logout.headers.get('set-cookie'), /Expires=Thu, 01 Jan 1970/i);
  // A retained or replayed cookie cannot restore a revoked session.
  assert.equal((await post()).status, 401);
});

test('the welcome screen waits for server-session restoration before opening a new popup', () => {
  const app = readFileSync(new URL('../src/app/App.tsx', import.meta.url), 'utf8');
  assert.match(app, /if \(!auth\.isInitialized && !publicRoute\)/);
  assert.doesNotMatch(app, /Continue Onboarding Now/);
});
