import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const runner = readFileSync(new URL('../server/scripts/applyStagingMigration.js', import.meta.url), 'utf8');

test('staging migration requires dedicated credential and verifies database identity', () => {
  assert.match(runner, /CLEARFLOW_STAGING_DATABASE_URL/);
  assert.match(runner, /parsed\.pathname\.slice\(1\)/);
  assert.match(runner, /result\.rows\[0\]\?\.name !== 'clearflow_staging'/);
  assert.doesNotMatch(runner, /CLEARFLOW_OWNER_DATABASE_URL|DATABASE_URL\s*\|\|/);
});

test('staging migration validates all ten tables and four migration versions before declaring success', () => {
  for (const name of ['clearflow_schema_migrations','clearflow_account_snapshots','clearflow_account_records','clearflow_entity_memberships','clearflow_b2b_deliveries','clearflow_plaid_items','clearflow_identity','clearflow_login_challenges','clearflow_login_sessions','erp_operation_jobs']) {
    assert.ok(runner.includes(name), name);
  }
  assert.match(runner, /required\.filter\(name => !found\.has\(name\)\)/);
  assert.match(runner, /requiredVersions\.filter\(name => !recordedVersions\.has\(name\)\)/);
  assert.match(runner, /002_plaid_items_and_legacy_records/);
  assert.match(runner, /004_auth_identity_and_sessions/);
  assert.match(runner, /005_erp_operation_jobs/);
  assert.match(runner, /names\.has\(key\)/);
});

test('versioned ERP migration preserves the independently tested proposed schema and records version after constraint verification', () => {
  const proposed = readFileSync(new URL('../server/db/erp_operation_jobs.proposed.sql', import.meta.url), 'utf8');
  const migration = readFileSync(new URL('../server/db/versions/005_erp_operation_jobs.sql', import.meta.url), 'utf8');
  const ddl = proposed.slice(proposed.indexOf('CREATE TABLE'), proposed.indexOf('-- No public'));
  assert.ok(migration.includes(ddl));
  assert.ok(migration.indexOf('RAISE EXCEPTION') < migration.indexOf("VALUES ('005_erp_operation_jobs')"));
  assert.match(migration, /BEGIN;[\s\S]*COMMIT;/);
});
