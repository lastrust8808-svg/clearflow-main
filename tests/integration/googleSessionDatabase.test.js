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
