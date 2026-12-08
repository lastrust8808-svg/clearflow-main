import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { installGoogleSessionFixture } from './helpers/googleSessionFixture.js';
import auth from '../server/routes/auth.js';

test('Drive reconnect requires an active same-identity ClearFlow session and never replaces it', async t => {
  const originalFetch = globalThis.fetch;
  const oldEnv = { ...process.env };
  const fixture = installGoogleSessionFixture(t);
  process.env.GOOGLE_CLIENT_ID = 'fixture-google-client';
  process.env.GOOGLE_CLIENT_SECRET = 'fixture-google-secret';
  process.env.GOOGLE_ALLOWED_ORIGINS = 'https://clearflow.site';
  let profile = { email: 'alice@example.com', email_verified: true };
  let providerCalls = 0;
  globalThis.fetch = async (url, options) => {
    if (url === 'https://oauth2.googleapis.com/token') {
      providerCalls++;
      return { ok: true, json: async () => ({ access_token: 'fixture-drive-token', expires_in: 3600, scope: 'https://www.googleapis.com/auth/drive.file https://www.googleapis.com/auth/drive.appdata' }) };
    }
    if (url === 'https://openidconnect.googleapis.com/v1/userinfo') {
      providerCalls++;
      return { ok: true, json: async () => profile };
    }
    throw new Error('Unexpected outbound request');
  };
  const app = express(); app.use(express.json()); app.use('/api/auth', auth);
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => { server.close(); globalThis.fetch = originalFetch; process.env = oldEnv; });
  const base = 'http://127.0.0.1:' + server.address().port + '/api/auth/google/drive/exchange';
  const post = (token, origin = 'https://clearflow.site') => originalFetch(base, {
    method: 'POST', headers: {
      Origin: origin, 'X-Requested-With': 'XMLHttpRequest', 'Content-Type': 'application/json',
      ...(token ? { Authorization: 'Bearer ' + token } : {}),
    },
    body: JSON.stringify({ code: 'test-code', redirectUri: origin }),
  });
  const token = fixture.token('alice@example.com');
  assert.equal((await post()).status, 401);
  assert.equal((await post(token, 'https://evil.test')).status, 403);
  assert.equal(providerCalls, 0);
  const first = await post(token);
  assert.equal(first.status, 200);
  const body = await first.json();
  assert.equal(body.auth.accessToken, 'fixture-drive-token');
  assert.equal(body.profile.email, 'alice@example.com');
  assert.equal(body.session, undefined);
  assert.equal(first.headers.get('set-cookie'), null);
  assert.equal(first.headers.get('cache-control'), 'no-store');
  profile = { email: 'bob@example.com', email_verified: true };
  assert.equal((await post(token)).status, 403);
  profile = { email: 'alice@example.com', email_verified: false };
  assert.equal((await post(token)).status, 403);
  fixture.revoke();
  assert.equal((await post(token)).status, 401);
});
