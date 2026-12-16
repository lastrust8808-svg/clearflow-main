import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { reserveInvoiceExport } from '../server/services/erpInvoiceExport.js';

const scope = { tenantId: 'google:tenant@example.test', actorId: 'actor-123' };
const invoice = { id: 'invoice-123', entityId: 'entity-123', invoiceNumber: 'INV-123', totalAmount: 25 };
const request = { invoiceId: invoice.id, entityId: invoice.entityId, invoiceNumber: invoice.invoiceNumber };

function database({ granted = true, savedInvoice = invoice, failInsert = false } = {}) {
  const rows = new Map(), calls = [];
  let released = 0;
  const conn = {
    async query(sql, params = []) {
      calls.push({sql, params});
      if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rows: [] };
      if (sql.includes('clearflow_entity_memberships')) {
        assert.deepEqual(params, [scope.tenantId, invoice.entityId]);
        return { rowCount: granted ? 1 : 0 };
      }
      if (sql.includes('clearflow_account_snapshots')) {
        assert.deepEqual(params, [scope.tenantId]);
        return { rows: [{ revision: '7', app_data: { coreDataSnapshot: { invoices: [savedInvoice] } } }] };
      }
      if (sql.includes('INSERT INTO erp_operation_jobs')) {
        if (failInsert) throw new Error('database unavailable');
        const [tenant, actor, op, key, digest, json] = params;
        assert.deepEqual([tenant, actor, op], [scope.tenantId, scope.actorId, 'invoice_export']);
        assert.deepEqual(JSON.parse(json).invoice, invoice);
        if (rows.has(key)) return { rows: [] };
        const row = { id: randomUUID(), tenant_id: tenant, actor_id: actor, operation: op,
          idempotency_key: key, payload_sha256: digest, status: 'queued', created_at: new Date() };
        rows.set(key, row);
        return { rows: [row] };
      }
      if (sql.includes('FROM erp_operation_jobs')) return { rows: [rows.get(params[2])] };
      throw Error('Unexpected SQL: ' + sql);
    },
    release() { released++; },
  };
  return { connect: async () => conn, rows, calls, released: () => released };
}

test('export reservation binds saved invoice and session identity and commits before acknowledging', async () => {
  const db = database();
  const first = await reserveInvoiceExport({ db, authenticatedScope: scope, request: {...request, actorId: 'forged', invoice: { totalAmount: 999 }} });
  assert.equal(first.status, 'queued');
  assert.equal(first.created, true);
  assert.equal(db.calls.at(-1).sql, 'COMMIT');
  const again = await reserveInvoiceExport({ db, authenticatedScope: scope, request });
  assert.equal(again.id, first.id);
  assert.equal(again.replayed, true);
  assert.equal(db.rows.size, 1);
  assert.equal(db.released(), 2);
});

test('missing grant, mismatched saved entity, and storage failure cannot produce a receipt', async () => {
  for (const [options, expected] of [
    [{ granted: false }, { statusCode: 403 }],
    [{ savedInvoice: {...invoice, entityId: 'different-entity'} }, { statusCode: 404 }],
    [{ failInsert: true }, /database unavailable/],
  ]) {
    const db = database(options);
    await assert.rejects(reserveInvoiceExport({ db, authenticatedScope: scope, request }), expected);
    assert.equal(db.calls.at(-1).sql, 'ROLLBACK');
    assert.equal(db.rows.size, 0);
    assert.equal(db.released(), 1);
  }
});
