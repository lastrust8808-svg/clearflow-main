// A locally approved release is not provider evidence. Until bank dispatch
// is wired to the durable approval adapter, preserve its queued record.
type ReleasePayment = {
  direction: string;
  counterpartyType: string;
  method: string;
  status: string;
  releaseStatus?: string;
  complianceConfirmationStatus?: string;
  approvalStatus?: string;
  entityId: string;
  linkedSettlementId?: string;
};
type ReleaseSettlement = { id: string; entityId: string; processorStatus?: string };
export function getOutgoingReleaseBlockReason(payment?: ReleasePayment, settlement?: ReleaseSettlement): string | undefined {
  if (!payment || payment.direction !== 'outgoing' || payment.counterpartyType !== 'vendor' ||
      payment.status !== 'initiated' || payment.releaseStatus !== 'queued' ||
      payment.complianceConfirmationStatus === 'pending' ||
      !['approved', 'not_required'].includes(payment.approvalStatus ?? '') ||
      !settlement || settlement.id !== payment.linkedSettlementId || settlement.entityId !== payment.entityId ||
      ['requires_review', 'blocked', 'settled'].includes(settlement.processorStatus ?? '')) {
    return 'Payment is not eligible for release; verify approval, compliance and linked settlement.';
  }
  if (['ach', 'wire', 'check'].includes(payment.method)) {
    return 'Bank dispatch is awaiting the durable provider approval adapter. Payment remains queued; no funds have been released.';
  }
  if (payment.method !== 'digital_asset') return 'This payment method is not supported for controlled release.';
  return undefined;
}

export function isWalletTransactionHash(hash: unknown): hash is string {
  return typeof hash === 'string' && /^0x[0-9a-f]{64}$/i.test(hash);
}
