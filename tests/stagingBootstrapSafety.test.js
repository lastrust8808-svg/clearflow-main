import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

test('isolated staging refuses a production database target before making connections', () => {
  const result = spawnSync(process.execPath, ['server/scripts/startIsolatedStaging.js'], {
    env: { CLEARFLOW_STAGING_DATABASE_URL: 'postgres://fixture@127.0.0.1/clearflow_owner_data' }, encoding: 'utf8', timeout: 5000,
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Explicit clearflow_staging database URL required/);
});
test('isolated staging rejects a non-sandbox Plaid configuration before accessing the database', () => {
  const result = spawnSync(process.execPath, ['server/scripts/startIsolatedStaging.js'], {
    env: { CLEARFLOW_STAGING_DATABASE_URL: 'postgres://fixture@127.0.0.1/clearflow_staging',
      CLEARFLOW_AUTH_SECRET: 'a'.repeat(32), ENCRYPTION_KEY: 'b'.repeat(32), PLAID_ENV: 'production' },
    encoding: 'utf8', timeout: 5000,
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Only Plaid sandbox is permitted/);
});
