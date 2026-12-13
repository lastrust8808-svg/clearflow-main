import { getApiBaseUrl } from './runtimeConfig.service';
import { bankingSession } from './storageSession.service';

type OperationStatus = 'queued' | 'processing' | 'failed' | 'outcome_unknown' | 'processed' | 'sent' | 'fallback_required';

interface DeliveryQueueResponse {
  success: true;
  job: {
    id: string;
    status: OperationStatus;
    queuedAt: string;
    operation: 'send' | 'export';
    durable: true;
    sentAt?: string;
    deliveryChannel?: 'smtp' | 'manual' | 'internal';
    fallbackReason?: string | null;
  };
}

interface StatementImportResponse {
  success: true;
  importJob: { id: string; status: OperationStatus; importedAt: string; durable: true };
}

interface ReconciliationCloseResponse {
  success: true;
  closeJob: { id: string; status: OperationStatus; closedAt: string; durable: true };
}

function validReceipt(job: any, timestamp: string) {
  return job?.durable === true &&
    typeof job.id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(job.id) &&
    typeof job[timestamp] === 'string' && Number.isFinite(Date.parse(job[timestamp]));
}

// Only authenticated server receipts can establish an accepted job. Never
// turn an offline request, authorization failure or malformed response into
// an apparently successful accounting operation.
async function requestOperation(path: string, payload: unknown) {
  const { headers } = bankingSession();
  const response = await fetch(getApiBaseUrl() + '/api/erp' + path, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    cache: 'no-store',
  });
  if (!response.ok) throw new Error('ERP request was not accepted. Verify your session, permissions and server availability.');
  const result = await response.json();
  if (result?.success !== true) throw new Error('ERP server did not confirm this operation.');
  return result;
}

export async function queueInvoiceDelivery(payload: {
  invoiceId: string;
  entityId: string;
  invoiceNumber: string;
  deliveryMethod?: string;
  recipientEmail?: string;
  internalDeliveryTarget?: string;
  fromName?: string;
  emailSubject?: string;
  emailTextBody?: string;
  emailHtmlBody?: string;
  attachmentFileName?: string;
  attachmentHtml?: string;
  replyTo?: string;
}): Promise<DeliveryQueueResponse> {
  const result = await requestOperation('/invoice-deliveries', payload);
  if (!validReceipt(result.job, 'queuedAt') || result.job.operation !== 'send' ||
      !['queued', 'processing', 'sent', 'fallback_required'].includes(result.job.status)) {
    throw new Error('Invoice delivery receipt could not be verified.');
  }
  if (result.job.status === 'sent' && !validReceipt(result.job, 'sentAt')) {
    throw new Error('Invoice delivery completion could not be verified.');
  }
  return result;
}

export async function queueInvoiceExport(payload: {
  invoiceId: string;
  entityId: string;
  invoiceNumber: string;
}): Promise<DeliveryQueueResponse> {
  const result = await requestOperation('/invoice-exports', payload);
  if (!validReceipt(result.job, 'queuedAt') || result.job.operation !== 'export' ||
      !['queued', 'processing'].includes(result.job.status)) {
    throw new Error('Invoice export reservation could not be verified.');
  }
  return result;
}

export async function importReconciliationStatement(payload: {
  reconciliationId: string;
  bankAccountId: string;
  statementEndingBalance: number;
  statementFileName: string;
  exceptionNotes: string;
}): Promise<StatementImportResponse> {
  const result = await requestOperation('/reconciliations/' + encodeURIComponent(payload.reconciliationId) + '/statement-import', payload);
  if (!validReceipt(result.importJob, 'importedAt') || result.importJob.status !== 'processed') {
    throw new Error('Statement import completion could not be verified.');
  }
  return result;
}

export async function closeReconciliationJob(payload: {
  reconciliationId: string;
  closeSummary: string;
  exceptionNotes?: string;
}): Promise<ReconciliationCloseResponse> {
  const result = await requestOperation('/reconciliations/' + encodeURIComponent(payload.reconciliationId) + '/close', payload);
  if (!validReceipt(result.closeJob, 'closedAt') || result.closeJob.status !== 'processed') {
    throw new Error('Reconciliation completion could not be verified.');
  }
  return result;
}
