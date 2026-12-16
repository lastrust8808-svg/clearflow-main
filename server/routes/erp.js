import { requireAccountAccess } from '../middleware/accountAuthorization.js';
import express from 'express';
import pg from 'pg';
import { reserveInvoiceExport } from '../services/erpInvoiceExport.js';
import { buildExecutionCapabilities } from '../services/paymentExecution.js';

const router = express.Router();
const url = process.env.CLEARFLOW_STORAGE_DATABASE_URL || process.env.CLEARFLOW_OWNER_DATABASE_URL;
const pool = url ? new pg.Pool({ connectionString: url, max: 5 }) : null;

// Bind the authorized account and actor before Express resets route params.
// Never use client-supplied tenant/actor fields or invoice IDs as authority.
router.use((req, res, next) => {
  const accountId = req.get('x-clearflow-account-id');
  if (!accountId) return res.status(401).json({ success: false, error: 'Authentication required.' });
  req.params.accountId = accountId;
  return requireAccountAccess(req, res, () => {
    req.erpScope = Object.freeze({ tenantId: accountId, actorId: req.verifiedIdentity.id });
    next();
  });
});

router.post('/invoice-exports', async (req, res) => {
  if (!pool) return res.status(503).json({ success: false, error: 'Durable ERP storage unavailable.' });
  try {
    const receipt = await reserveInvoiceExport({ db: pool, authenticatedScope: req.erpScope, request: req.body });
    return res.status(receipt.created ? 201 : 200).json({ success: true, job: {
      id: receipt.id, status: receipt.status, operation: 'export', queuedAt: receipt.createdAt,
      durable: true, replayed: receipt.replayed,
    } });
  } catch (error) {
    const status = [400, 401, 403, 404].includes(error.statusCode) ? error.statusCode :
      error.code === 'ERP_IDEMPOTENCY_CONFLICT' ? 409 : 503;
    return res.status(status).json({ success: false, error: status === 503
      ? 'Durable invoice export reservation unavailable.' : error.message });
  }
});

// These older routes used volatile arrays, reported false completion, or
// initiated provider actions before durable authorization. Do not expose a
// successful receipt until each operation has its own reviewed adapter.
function unavailable(_req, res) {
  return res.status(503).json({ success: false, error: 'This ERP operation requires durable authorization and completion evidence.' });
}
router.post('/invoice-deliveries', unavailable);
router.post('/settlements/execute', unavailable);
router.post('/reconciliations/:reconciliationId/statement-import', unavailable);
router.post('/reconciliations/:reconciliationId/close', unavailable);

router.get('/settlements/execution-capabilities', (_req, res) => {
  const capabilities = buildExecutionCapabilities();
  return res.status(200).json({ success: true, capabilities: {
    ...capabilities, provider: 'manual', executionMode: 'staged',
    liveBankExecutionReady: false, mercuryApprovalReady: false,
    achOriginationReady: false, wireOriginationReady: false, billerDirectReady: false,
    printableCheckReady: false, positivePayReady: false, supportedMethods: [],
    notes: ['ERP settlement dispatch is unavailable until durable approval and authorization are verified.'],
  } });
});

router.get('/ops-status', async (req, res) => {
  if (!pool) return res.status(503).json({ success: false, error: 'Durable ERP storage unavailable.' });
  try {
    const { rows } = await pool.query(
      'SELECT operation, count(*)::int AS count FROM erp_operation_jobs WHERE tenant_id = $1 AND actor_id = $2 GROUP BY operation',
      [req.erpScope.tenantId, req.erpScope.actorId],
    );
    const byOperation = new Map(rows.map(row => [row.operation, row.count]));
    return res.status(200).json({ success: true, counts: {
      invoiceDeliveries: byOperation.get('invoice_delivery') ?? 0,
      invoiceExports: byOperation.get('invoice_export') ?? 0,
      statementImports: byOperation.get('statement_import') ?? 0,
      reconciliationCloses: byOperation.get('reconciliation_close') ?? 0,
      settlementExecutions: 0,
    } });
  } catch {
    return res.status(503).json({ success: false, error: 'Durable ERP status unavailable.' });
  }
});

export default router;
