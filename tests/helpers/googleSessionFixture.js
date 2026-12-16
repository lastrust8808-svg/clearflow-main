import crypto from 'node:crypto';
import pg from 'pg';

// Test-only database adapter. No network, provider, or persisted credentials.
export function installGoogleSessionFixture(t, emails = ['alice@example.com', 'bob@example.com']) {
  const secret = 'disposable-google-session-fixture-secret';
  const oldSecret = process.env.CLEARFLOW_AUTH_SECRET;
  const oldUrl = process.env.CLEARFLOW_AUTH_DATABASE_URL;
  process.env.CLEARFLOW_AUTH_SECRET = secret;
  process.env.CLEARFLOW_AUTH_DATABASE_URL = 'postgres://fixture@127.0.0.1/clearflow_google_session_test';
  const original = pg.Pool.prototype.query;
  const rows = new Map();
  const tokens = new Map();
  for (const email of emails) {
    const token = 'cfg_' + crypto.createHash('sha256').update(email).digest('base64url');
    tokens.set(email, token);
    const digest = crypto.createHmac('sha256', secret).update(token).digest('hex');
    rows.set(digest, { id: email, email, role: 'customer', expiresIn: 600 });
  }
  let unavailable = false;
  let revoked = false;
  pg.Pool.prototype.query = async function (sql, params) {
    if (/^CREATE TABLE IF NOT EXISTS clearflow_(identity|login_challenges|login_sessions)/.test(sql)) return { rows: [] };
    if (/FROM clearflow_login_sessions s\s+JOIN clearflow_identity u/.test(sql)) {
      if (unavailable) throw new Error('fixture database unavailable');
      return { rows: !revoked && rows.has(params[0]) ? [rows.get(params[0])] : [] };
    }
    throw new Error('Unexpected query in isolated identity fixture');
  };
  t.after(() => {
    pg.Pool.prototype.query = original;
    if (oldSecret === undefined) delete process.env.CLEARFLOW_AUTH_SECRET;
    else process.env.CLEARFLOW_AUTH_SECRET = oldSecret;
    if (oldUrl === undefined) delete process.env.CLEARFLOW_AUTH_DATABASE_URL;
    else process.env.CLEARFLOW_AUTH_DATABASE_URL = oldUrl;
  });
  return { token: email => tokens.get(email), setUnavailable: value => { unavailable = value; }, revoke: () => { revoked = true; } };
}
