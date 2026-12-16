import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

// Use the actual TypeScript client with the same extensionless resolution as Vite.
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('./') && specifier.endsWith('.service')) {
      return nextResolve(specifier + '.ts', context);
    }
    return nextResolve(specifier, context);
  },
});
const client = await import('../src/services/erpOperations.service.ts');
const session = await import('../src/services/storageSession.service.ts');
hooks.deregister();
const invoice = { invoiceId: 'invoice-123', entityId: 'entity-123', invoiceNumber: 'INV-123' };
const statement = { reconciliationId: 'rec-123', bankAccountId: 'bank-123', statementEndingBalance: 10, statementFileName: 'test.csv', exceptionNotes: '' };
const close = { reconciliationId: 'rec-123', closeSummary: 'Approved summary' };
const requests = [
  () => client.queueInvoiceDelivery(invoice),
  () => client.queueInvoiceExport(invoice),
  () => client.importReconciliationStatement(statement),
  () => client.closeReconciliationJob(close),
];

test('ERP operations never synthesize queue or completion receipts on network failure', async t => {
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('offline'); });
  session.setStorageAccessToken('cfg_' + 'a'.repeat(43), 'google:test@example.test');
  for (const request of requests) await assert.rejects(request());
  session.setStorageAccessToken(null);
});

test('ERP operations never acknowledge rejected HTTP responses or malformed receipts', async t => {
  session.setStorageAccessToken('cfg_' + 'a'.repeat(43), 'google:test@example.test');
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response('{}', { status: 401 }));
  for (const request of requests) await assert.rejects(request());
  fetch.mock.mockImplementation(async () => Response.json({ success: true }));
  for (const request of requests) await assert.rejects(request());
  fetch.mock.mockImplementation(async () => Response.json({ success: true, job: {
    id: '123e4567-e89b-42d3-a456-426614174000', status: 'queued',
    queuedAt: '2026-12-13T00:00:00.000Z', operation: 'export',
  } }));
  await assert.rejects(client.queueInvoiceExport(invoice), /could not be verified/);
  session.setStorageAccessToken(null);
});

test('invoice export requires a current session and uses the authenticated server receipt only', async t => {
  const id = '123e4567-e89b-42d3-a456-426614174000';
  const fetch = t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(init.headers.Authorization, 'Bearer cfg_' + 'a'.repeat(43));
    assert.equal(init.headers['x-clearflow-account-id'], 'google:test@example.test');
    assert.deepEqual(JSON.parse(init.body), invoice);
    return Response.json({ success: true, job: { id, status: 'queued', queuedAt: '2026-12-13T00:00:00.000Z', operation: 'export', durable: true } }, { status: 201 });
  });
  session.setStorageAccessToken(null);
  await assert.rejects(client.queueInvoiceExport(invoice));
  assert.equal(fetch.mock.callCount(), 0);
  session.setStorageAccessToken('cfg_' + 'a'.repeat(43), 'google:test@example.test');
  assert.equal((await client.queueInvoiceExport(invoice)).job.id, id);
  assert.equal(fetch.mock.callCount(), 1);
  session.setStorageAccessToken(null);
});
