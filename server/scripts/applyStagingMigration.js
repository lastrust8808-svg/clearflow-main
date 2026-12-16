// Execute only from an authorized private runtime with a staging-only database URL.
// Usage: CLEARFLOW_STAGING_DATABASE_URL=... node server/scripts/applyStagingMigration.js
import pg from 'pg';
import { readFileSync } from 'node:fs';
import { backfillPlaidItems } from '../services/plaidItemMigration.js';
const url = process.env.CLEARFLOW_STAGING_DATABASE_URL;
if (!url) throw new Error('CLEARFLOW_STAGING_DATABASE_URL is required.');
const parsed = new URL(url);
if (!['clearflow_staging'].includes(decodeURIComponent(parsed.pathname.slice(1)))) {
  throw new Error('Refusing migration: target database is not clearflow_staging.');
}
const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 10000 });
try {
  await client.connect();
  const result = await client.query('SELECT current_database() AS name');
  if (result.rows[0]?.name !== 'clearflow_staging') throw new Error('Database identity mismatch.');
  const sql = readFileSync(new URL('../db/versions/001_storage_foundation.sql', import.meta.url), 'utf8');
  await client.query(sql);
  await client.query(readFileSync(new URL('../db/versions/002_plaid_items_and_legacy_records.sql', import.meta.url), 'utf8'));
  await client.query(readFileSync(new URL('../db/versions/004_auth_identity_and_sessions.sql', import.meta.url), 'utf8'));
  await client.query(readFileSync(new URL('../db/versions/005_erp_operation_jobs.sql', import.meta.url), 'utf8'));
  const itemTable = await client.query("SELECT to_regclass('public.clearflow_plaid_items') AS name");
  if (!itemTable.rows[0]?.name) throw new Error('Plaid item table missing.');
  await client.query('BEGIN');
  try {
    await backfillPlaidItems(client);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
  const required = [
    'clearflow_schema_migrations', 'clearflow_account_snapshots',
    'clearflow_account_records', 'clearflow_entity_memberships',
    'clearflow_b2b_deliveries', 'clearflow_plaid_items',
    'clearflow_identity', 'clearflow_login_challenges', 'clearflow_login_sessions', 'erp_operation_jobs',
  ];
  const check = await client.query(`SELECT table_name FROM information_schema.tables
    WHERE table_schema='public' AND table_name = ANY($1::text[])`, [required]);
  const found = new Set(check.rows.map(row => row.table_name));
  const missingTables = required.filter(name => !found.has(name));
  if (missingTables.length) throw new Error('Migration verification failed: missing or inaccessible tables: ' + missingTables.join(', '));
  const requiredVersions = ['001_storage_foundation', '002_plaid_items_and_legacy_records', '004_auth_identity_and_sessions', '005_erp_operation_jobs'];
  const version = await client.query('SELECT version FROM public.clearflow_schema_migrations WHERE version = ANY($1::text[])', [requiredVersions]);
  const recordedVersions = new Set(version.rows.map(row => row.version));
  const missingVersions = requiredVersions.filter(name => !recordedVersions.has(name));
  if (missingVersions.length) throw new Error('Migration versions missing: ' + missingVersions.join(', '));
  const columns = await client.query(`SELECT table_name, column_name FROM information_schema.columns
    WHERE table_schema='public' AND table_name = ANY($1::text[])`, [required]);
  const names = new Set(columns.rows.map(row => `${row.table_name}.${row.column_name}`));
  for (const key of ['clearflow_account_snapshots.revision', 'clearflow_account_records.payload',
    'clearflow_entity_memberships.revoked_at', 'clearflow_b2b_deliveries.invoice_payload',
    'clearflow_plaid_items.account_id', 'clearflow_plaid_items.encrypted_payload', 'clearflow_plaid_items.revision',
    'clearflow_identity.email', 'clearflow_identity.disabled', 'clearflow_login_challenges.digest',
    'clearflow_login_sessions.digest', 'clearflow_login_sessions.expires', 'clearflow_login_sessions.revoked',
    'erp_operation_jobs.tenant_id', 'erp_operation_jobs.actor_id', 'erp_operation_jobs.operation',
    'erp_operation_jobs.idempotency_key', 'erp_operation_jobs.payload_sha256', 'erp_operation_jobs.payload',
    'erp_operation_jobs.status', 'erp_operation_jobs.dispatch_started_at']) {
    if (!names.has(key)) throw new Error(`Migration verification failed: ${key} missing.`);
  }
  console.log('Staging migration applied and ten required tables plus four migration versions verified.');
} finally {
  await client.end();
}
