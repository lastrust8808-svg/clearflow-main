import { createHash } from 'node:crypto';
import { reserveErpOperationJob } from './erpJobReservation.js';

function reject(statusCode, message) {
  return Object.assign(new Error(message), { statusCode });
}

// The account snapshot is server-scoped, but its contents are user writable.
// Require a separate, unrevoked issuer grant before binding any export request
// to a saved invoice. Lock both rows until the reservation commits.
export async function reserveInvoiceExport({ db, authenticatedScope, request }) {
  const { tenantId, actorId } = authenticatedScope ?? {};
  const { invoiceId, entityId, invoiceNumber } = request ?? {};
  const valid = value => typeof value === 'string' && value.length > 0 &&
    value.length <= 255 && value === value.trim() && !/[\x00-\x1f\x7f]/.test(value);
  if (!valid(tenantId) || !valid(actorId)) throw reject(401, 'Authentication required.');
  if (![invoiceId, entityId, invoiceNumber].every(valid)) {
    throw reject(400, 'Valid invoice delivery identifiers are required.');
  }

  const connection = await db.connect();
  try {
    await connection.query('BEGIN');
    const grant = await connection.query(
      `SELECT 1 FROM clearflow_entity_memberships
       WHERE account_id = $1 AND entity_id = $2 AND permission = 'invoice_create'
         AND revoked_at IS NULL FOR SHARE`,
      [tenantId, entityId],
    );
    if (grant.rowCount !== 1) throw reject(403, 'Verified issuer permission required.');
    const snapshot = await connection.query(
      'SELECT revision, app_data FROM clearflow_account_snapshots WHERE account_id = $1 FOR SHARE',
      [tenantId],
    );
    const row = snapshot.rows[0];
    const invoices = row?.app_data?.coreDataSnapshot?.invoices;
    const matching = Array.isArray(invoices) ? invoices.filter(invoice => invoice?.id === invoiceId) : [];
    if (matching.length !== 1 || matching[0].entityId !== entityId || matching[0].invoiceNumber !== invoiceNumber) {
      throw reject(404, 'Saved invoice not found in this account and entity.');
    }
    const revision = String(row.revision);
    if (!/^[1-9][0-9]*$/.test(revision)) throw reject(503, 'Invalid saved invoice revision.');
    // Identical retries of the same saved invoice version resolve to one job.
    // Persist the invoice snapshot, not browser-supplied invoice contents.
    const key = 'export:' + createHash('sha256')
      .update(JSON.stringify([entityId, invoiceId, revision])).digest('hex');
    const receipt = await reserveErpOperationJob({
      db: connection, authenticatedScope, operation: 'invoice_export', idempotencyKey: key,
      payload: { invoiceId, entityId, invoiceNumber, revision, invoice: matching[0] },
    });
    await connection.query('COMMIT');
    return receipt;
  } catch (error) {
    await connection.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    connection.release();
  }
}
