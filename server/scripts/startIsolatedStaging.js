// Staging runtime only. Abort before any database access if the target is wrong.
import { spawnSync } from 'node:child_process';
import pg from 'pg';
const url = process.env.CLEARFLOW_STAGING_DATABASE_URL;
if (!url || new URL(url).pathname !== '/clearflow_staging') {
  throw new Error('Explicit clearflow_staging database URL required.');
}
if ((process.env.CLEARFLOW_AUTH_SECRET || '').length < 32 ||
    (process.env.ENCRYPTION_KEY || '').length < 32) {
  throw new Error('Independent staging auth and vault secrets required.');
}
// No live payment, owner data, email or SMS credentials may enter this runtime.
for (const key of Object.keys(process.env)) {
  if (/^(MERCURY_|SMTP_|TWILIO_|SMS_|CLEARFLOW_OWNER_|CLEARFLOW_ASSISTANT_|CLEARFLOW_PLATFORM_|REMITTANCE_VAULT_KEY)/.test(key)) delete process.env[key];
}
if (process.env.PLAID_ENV && process.env.PLAID_ENV !== 'sandbox') {
  throw new Error('Only Plaid sandbox is permitted in staging.');
}
Object.assign(process.env, {
  NODE_ENV: 'production', CLEARFLOW_ISOLATED_STAGING: 'true', CLEARFLOW_STORAGE_DATABASE_URL: url,
  CLEARFLOW_AUTH_DATABASE_URL: url, PLAID_ENV: 'sandbox',
  CLEARFLOW_ALLOW_BANKING_MOCKS: 'false', CLEARFLOW_SERVE_FRONTEND: 'true',
});
// A same-origin frontend avoids third-party cookie restrictions. Only the
// actual Render-assigned staging origin may perform OAuth or restore sessions.
const origin = process.env.RENDER_EXTERNAL_URL;
if (!origin || new URL(origin).protocol !== 'https:' || new URL(origin).origin !== origin ||
    !new URL(origin).hostname.endsWith('.onrender.com')) {
  throw new Error('A valid Render HTTPS staging origin is required.');
}
process.env.GOOGLE_ALLOWED_ORIGINS = origin;
process.env.CLEARFLOW_ALLOWED_ORIGINS = origin;
const db = new pg.Client({ connectionString: url, connectionTimeoutMillis: 5000 });
try {
  await db.connect();
  const result = await db.query('SELECT current_database() AS name');
  if (result.rows[0]?.name !== 'clearflow_staging') throw new Error('Database identity mismatch.');
} finally {
  await db.end();
}
const migrate = spawnSync(process.execPath, ['server/scripts/applyStagingMigration.js'], { stdio: 'inherit', env: process.env });
if (migrate.status !== 0) throw new Error('Staging schema verification failed.');
await import('../../server.js');
