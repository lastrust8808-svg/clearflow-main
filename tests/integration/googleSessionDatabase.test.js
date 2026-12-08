import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import pg from 'pg';

// Only a specifically named, loopback CI database is permitted; do not infer
// an auth or production database from ambient environment configuration.
const url = process.env.CLEARFLOW_GOOGLE_SESSION_TEST_DATABASE_URL;
if (!url) throw new Error('Explicit disposable Google-session test database required.');
const parsed = new URL(url);
if (!['localhost', '127.0.0.1'].includes(parsed.hostname) ||
    parsed.pathname !== '/clearflow_google_session_test') {
  throw new Error('Refusing to run session-write tests outside the disposable database.');
}
process.env.CLEARFLOW_AUTH_DATABASE_URL = url;
process.env.CLEARFLOW_STORAGE_DATABASE_URL = url;
// The route fixture must never call a provider or send email.
delete process.env.CLEARFLOW_OWNER_DATABASE_URL;
for (const key of Object.keys(process.env)) {
  if (/^(MERCURY_|PLAID_|SMTP_)/.test(key)) delete process.env[key];
}
process.env.CLEARFLOW_AUTH_SECRET = 'test-only-google-session-ci-secret-32-bytes';
const { issueGoogleSession, lookupGoogleSession, revokeToken, suspendIdentity } =
  await import('../../server/services/identityStore.js');
const { requireAccountAccess } = await import('../../server/middleware/accountAuthorization.js');

function response() {
  return { code: 200, status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; } };
}

test('database-backed Google sessions isolate tenants, reject expired and revoked sessions, and reject suspended users', async t => {
  const email = 'session-' + crypto.randomUUID() + '@example.test';
  const second = 'second-' + crypto.randomUUID() + '@example.test';
  const first = await issueGoogleSession(email);
  const secondSession = await issueGoogleSession(second);
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  t.after(() => client.end());
  assert.match(first.token, /^cfg_[A-Za-z0-9_-]{43}$/);
  assert.equal((await lookupGoogleSession(first.token)).user.email, email);

  async function auth(token, accountId) {
    const res = response();
    let allowed = false;
    await requireAccountAccess({
      params: { accountId },
      get: key => key === 'authorization' ? 'Bearer ' + token : '',
    }, res, () => { allowed = true; });
    return { allowed, code: res.code };
  }
  assert.deepEqual(await auth(first.token, 'google:' + email), { allowed: true, code: 200 });
  assert.deepEqual(await auth(first.token, 'google:' + second), { allowed: false, code: 403 });
  assert.deepEqual(await auth(first.token, 'local:' + first.user.id), { allowed: false, code: 401 });
  assert.deepEqual(await auth('raw-google-token', 'google:' + email), { allowed: false, code: 401 });
  await revokeToken(first.token);
  assert.equal(await lookupGoogleSession(first.token), null);
  assert.deepEqual(await auth(first.token, 'google:' + email), { allowed: false, code: 401 });
  const expiring = await issueGoogleSession(email);
  const digest = crypto.createHmac('sha256', process.env.CLEARFLOW_AUTH_SECRET).update(expiring.token).digest('hex');
  await client.query("UPDATE clearflow_login_sessions SET expires=NOW()-INTERVAL '1 second' WHERE digest=$1", [digest]);
  assert.equal(await lookupGoogleSession(expiring.token), null);
  assert.deepEqual(await auth(expiring.token, 'google:' + email), { allowed: false, code: 401 });
  await suspendIdentity(secondSession.user.id);
  assert.equal(await lookupGoogleSession(secondSession.token), null);
});

test('authenticated browser bearer reaches real route boundaries without crossing tenants', async t => {
  const express = (await import('express')).default;
  const routes = await Promise.all(['storage', 'b2b', 'erp', 'plaid', 'mercury'].map(
    name => import('../../server/routes/' + name + '.js')));
  const app = express();
  app.use(express.json());
  ['storage', 'b2b', 'erp', 'plaid', 'mercury'].forEach((name, i) => app.use('/api/' + name, routes[i].default));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => server.close());
  const a = await issueGoogleSession('http-a-' + crypto.randomUUID() + '@example.test');
  const b = await issueGoogleSession('http-b-' + crypto.randomUUID() + '@example.test');
  process.env.CLEARFLOW_OWNER_EMAIL = b.user.email;
  const aId = 'google:' + a.user.email;
  const bId = 'google:' + b.user.email;
  const base = 'http://127.0.0.1:' + server.address().port;
  const get = (path, token, accountId, method = 'GET') => fetch(base + path, {
    method,
    headers: { ...(token ? { Authorization: 'Bearer ' + token } : {}),
      'x-clearflow-account-id': accountId, 'Content-Type': 'application/json' },
    ...(method === 'POST' ? { body: '{}' } : {}),
  });
  const storage = id => '/api/storage/accounts/' + encodeURIComponent(id) + '/persistence-mode';
  const b2b = id => '/api/b2b/' + encodeURIComponent(id) + '/invoices/fixture-not-found';
  assert.equal((await get(storage(aId), a.token, aId)).status, 200);
  assert.equal((await get(storage(bId), a.token, bId)).status, 403);
  assert.equal((await get(b2b(aId), a.token, aId)).status, 404);
  assert.equal((await get(b2b(bId), a.token, bId)).status, 403);
  assert.equal((await get('/api/erp/ops-status', a.token, aId)).status, 200);
  assert.equal((await get('/api/erp/ops-status', a.token, bId)).status, 403);
  assert.equal((await get('/api/plaid/signal/prepare', a.token, aId, 'POST')).status, 200);
  assert.equal((await get('/api/plaid/signal/prepare', a.token, bId, 'POST')).status, 403);
  assert.equal((await get('/api/mercury/payment-status/fixture', a.token, aId)).status, 403);
  assert.equal((await get('/api/mercury/payment-status/fixture', b.token, bId)).status, 503);
  await revokeToken(a.token);
  for (const [path, method] of [[storage(aId), 'GET'], [b2b(aId), 'GET'],
    ['/api/erp/ops-status', 'GET'], ['/api/plaid/signal/prepare', 'POST']]) {
    assert.equal((await get(path, a.token, aId, method)).status, 401);
  }
});

test('real identity HTTP endpoint verifies Google and email sessions and revokes them on logout', async t => {
  const express = (await import('express')).default;
  const { default: authRouter } = await import('../../server/routes/auth.js');
  const { issueChallenge, exchangeChallenge } = await import('../../server/services/identityStore.js');
  const app = express();
  app.use('/api/auth', authRouter);
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => server.close());
  const base = 'http://127.0.0.1:' + server.address().port + '/api/auth/session';
  const google = await issueGoogleSession('verify-' + crypto.randomUUID() + '@example.test');
  const email = 'email-' + crypto.randomUUID() + '@example.test';
  let code;
  await issueChallenge(email, async (_email, issued) => { code = issued; });
  const local = await exchangeChallenge(email, code);
  const request = (path, token, method = 'GET') => fetch(base + path, {
    method, headers: token ? { Authorization: 'Bearer ' + token } : {},
  });
  assert.equal((await request('/me')).status, 401);
  for (const session of [google, local]) {
    const verified = await request('/me', session.token);
    assert.equal(verified.status, 200);
    assert.equal(verified.headers.get('cache-control'), 'no-store');
    assert.deepEqual((await verified.json()).user, session.user);
    assert.equal((await request('/logout', session.token, 'POST')).status, 200);
    assert.equal((await request('/me', session.token)).status, 401);
  }
});
