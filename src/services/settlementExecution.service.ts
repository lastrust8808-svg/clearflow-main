import { getApiBaseUrl } from './runtimeConfig.service';
import { bankingSession } from './storageSession.service';

type SettlementExecutionRail =
  | 'FedNow'
  | 'RTP'
  | 'Fedwire'
  | 'SameDayACH'
  | 'StandardACH'
  | 'CheckIssue'
  | 'LedgerRemittance'
  | 'None';

type ProcessorStatus =
  | 'queued'
  | 'processing'
  | 'settled'
  | 'requires_review'
  | 'blocked';

type ExecutionProvider = 'plaid' | 'mercury' | 'manual';
type ExecutionMode = 'live' | 'staged';
type ExecutionPayeeType = 'bank_payee' | 'biller_direct' | 'manual_payee';
type ExternalExecutionStatus =
  | 'draft'
  | 'submitted'
  | 'accepted'
  | 'processing'
  | 'settled'
  | 'failed'
  | 'returned'
  | 'applied'
  | 'manual_review'
  | 'staged';
type FundsRightsClassification =
  | 'consumer_household'
  | 'commercial_business'
  | 'fiduciary_administrative'
  | 'mixed_review';
type FundsApplicationClass =
  | 'consumer_ppd'
  | 'consumer_web'
  | 'consumer_tel'
  | 'commercial_ccd'
  | 'commercial_ctx'
  | 'fiduciary_admin'
  | 'check_issue'
  | 'biller_direct_review'
  | 'manual_review';

interface ExecuteSettlementPayload {
  entityId: string;
  paymentId: string;
  settlementId: string;
  amount: number;
  currency: string;
  direction: 'incoming' | 'outgoing';
  method: 'ach' | 'wire' | 'check' | 'card' | 'cash' | 'digital_asset' | 'other';
  fundsRightsClassification?: FundsRightsClassification;
  urgency?: 'instant' | 'same_day' | 'standard' | 'final';
  sourceBankAccount?: {
    id: string;
    institutionName?: string;
    accountName?: string;
    last4?: string;
    routingNumber?: string;
    accountNumber?: string;
    achOriginationEnabled?: boolean;
    wireEnabled?: boolean;
    checkDraftEnabled?: boolean;
    positivePayEnabled?: boolean;
    overdraftPolicy?: 'none' | 'bank_authorized' | 'controlled_sweep' | 'manual_review';
    connectionType?: string;
  } | null;
  sourceLedgerAccount?: {
    id: string;
    name: string;
    remittanceEligible?: boolean;
    remittanceClassification?: string;
  } | null;
  vendorInstruction?: {
    beneficiaryName?: string;
    bankName?: string;
    routingNumber?: string;
    accountNumber?: string;
    railPreference?: 'ach' | 'eft' | 'wire';
    remittanceEmail?: string;
    verificationStatus?: 'unverified' | 'routing_valid' | 'verified' | 'invalid';
  } | null;
  vendorReceiveMethod?: 'ach' | 'wire' | 'paper_check' | 'lockbox_coupon' | 'digital_wallet' | 'manual_review';
}

interface ExecuteSettlementResponse {
  success: true;
  execution: {
    durable: true;
    entityId: string;
    paymentId: string;
    settlementId: string;
    amount: number;
    currency: string;
    id: string;
    rail: SettlementExecutionRail;
    processorStatus: ProcessorStatus;
    verificationStatus: 'verified' | 'pending' | 'exception';
    verificationMethod:
      | 'bank_confirmation'
      | 'wallet_confirmation'
      | 'internal_control_token'
      | 'reserve_attestation'
      | 'manual_override';
    executionReason: string;
    executionReference: string;
    fundsRightsClassification?: FundsRightsClassification;
    fundsApplicationClass?: FundsApplicationClass;
    sourceType: 'bank_account' | 'ledger_account' | 'manual_remittance';
    vendorInstructionVerified: boolean;
    simulatedProcessing: boolean;
    liveExecution: boolean;
    executionMode: ExecutionMode;
    executionProvider: ExecutionProvider;
    payeeType: ExecutionPayeeType;
    externalStatus: ExternalExecutionStatus;
  };
}

export interface SettlementExecutionCapabilitiesResponse {
  success: boolean;
  capabilities: {
    provider: ExecutionProvider;
    executionMode: ExecutionMode;
    plaidEnvironment: string;
    liveBankExecutionReady: boolean;
    mercuryApprovalReady?: boolean;
    achOriginationReady: boolean;
    wireOriginationReady: boolean;
    billerDirectReady: boolean;
    printableCheckReady: boolean;
    positivePayReady: boolean;
    supportedPayeeTypes: ExecutionPayeeType[];
    supportedMethods: string[];
    notes: string[];
  };
}

// Payment posting is a pre-release operation. An authenticated, bound,
// durable reservation is the only acceptable response; finality belongs to
// a separate provider-evidence workflow, not this call.
export async function executeSettlementProcessing(payload: ExecuteSettlementPayload): Promise<ExecuteSettlementResponse> {
  const { headers } = bankingSession();
  const response = await fetch(`${getApiBaseUrl()}/api/erp/settlements/execute`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    cache: 'no-store',
  });
  if (!response.ok) throw new Error('Settlement reservation was not accepted.');
  const result = await response.json();
  const receipt = result?.execution;
  if (result?.success !== true || receipt?.durable !== true ||
      receipt.entityId !== payload.entityId || receipt.paymentId !== payload.paymentId ||
      receipt.settlementId !== payload.settlementId || receipt.amount !== payload.amount ||
      receipt.currency !== payload.currency ||
      typeof receipt.id !== 'string' || !receipt.id.trim() ||
      typeof receipt.executionReference !== 'string' || !receipt.executionReference.trim() ||
      !['queued', 'requires_review', 'blocked'].includes(receipt.processorStatus) ||
      !['pending', 'exception'].includes(receipt.verificationStatus) ||
      receipt.executionMode !== 'staged' || receipt.liveExecution !== false ||
      receipt.simulatedProcessing !== false ||
      !['staged', 'manual_review'].includes(receipt.externalStatus)) {
    throw new Error('Settlement reservation receipt could not be verified.');
  }
  return result as ExecuteSettlementResponse;
}

export async function getSettlementExecutionCapabilities() {
  try {
    const { headers } = bankingSession();
    const response = await fetch(`${getApiBaseUrl()}/api/erp/settlements/execution-capabilities`, { headers, cache: 'no-store' });
    if (!response.ok) {
      throw new Error('Failed to load execution capabilities.');
    }

    return (await response.json()) as SettlementExecutionCapabilitiesResponse;
  } catch {
    return {
      success: false,
      capabilities: {
        provider: 'manual',
        executionMode: 'staged',
        plaidEnvironment: 'sandbox',
        liveBankExecutionReady: false,
        achOriginationReady: false,
        wireOriginationReady: false,
        billerDirectReady: false,
        printableCheckReady: true,
        positivePayReady: false,
        supportedPayeeTypes: ['manual_payee', 'bank_payee', 'biller_direct'],
        supportedMethods: ['check'],
        notes: [
          'Live settlement execution capabilities could not be loaded.',
          'Printable check records can still be staged locally; Positive Pay submission is not confirmed.',
          'Treat external execution as staged until a provider confirms submission.',
        ],
      },
    };
  }
}
