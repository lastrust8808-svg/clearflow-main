-- Draft additive migration for the integrated ERP reservation adapter.
-- Execute only through the approved staging migration/restore process.
-- Production migration requires separate approval.
BEGIN;
SET LOCAL search_path TO public, pg_catalog;
CREATE TABLE IF NOT EXISTS erp_operation_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Mirror the service's basic identifier bounds at the persistence layer:
  -- no empty, overlong, boundary-whitespace or control-bearing identities.
  -- Full Unicode NFC/format-control validation remains in the service.
  tenant_id text NOT NULL CONSTRAINT erp_tenant_identity_format CHECK (
    char_length(tenant_id) BETWEEN 1 AND 255
    AND tenant_id !~ '[[:cntrl:]]'
    AND tenant_id ~ '^[^[:space:]](.*[^[:space:]])?$'
  ),
  actor_id text NOT NULL CONSTRAINT erp_actor_identity_format CHECK (
    char_length(actor_id) BETWEEN 1 AND 255
    AND actor_id !~ '[[:cntrl:]]'
    AND actor_id ~ '^[^[:space:]](.*[^[:space:]])?$'
  ),
  operation text NOT NULL CHECK (operation IN (
    'invoice_delivery', 'invoice_export', 'statement_import', 'reconciliation_close'
  )),
  -- Keep the database idempotency contract aligned with reserveErpOperationJob.
  idempotency_key text NOT NULL CONSTRAINT erp_idempotency_key_format CHECK (
    idempotency_key ~ '^[A-Za-z0-9._:-]{8,128}$'
  ),
  -- The reservation digest is always lowercase SHA-256 hex. Reject malformed
  -- database rows before they can be mistaken for an idempotent acceptance.
  payload_sha256 char(64) NOT NULL CONSTRAINT erp_payload_digest_format
    CHECK (payload_sha256 ~ '^[0-9a-f]{64}$'),
  payload jsonb NOT NULL,
  status text NOT NULL DEFAULT 'queued' CHECK (
    status IN ('queued', 'processing', 'failed', 'outcome_unknown')
  ),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  failure_code text CHECK (failure_code IS NULL OR failure_code IN (
    'ERP_WORKER_ERROR', 'ERP_PROVIDER_REJECTED',
    'ERP_VALIDATION_REJECTED', 'ERP_RETRY_EXHAUSTED'
  )),
  -- Reject malformed worker audit IDs even when SQL bypasses the service.
  -- A NULL worker is valid for unclaimed or quarantined jobs.
  claimed_by text CONSTRAINT erp_worker_identity_format CHECK (
    claimed_by IS NULL OR (
      char_length(claimed_by) BETWEEN 1 AND 255
      AND claimed_by !~ '[[:cntrl:]]'
      AND claimed_by ~ '^[^[:space:]](.*[^[:space:]])?$'
    )
  ),
  claimed_at timestamptz,
  lease_expires_at timestamptz,
  dispatch_started_at timestamptz,
  CONSTRAINT erp_dispatch_fence_consistency CHECK (
    dispatch_started_at IS NULL OR status IN ('processing', 'outcome_unknown')
  ),
  -- A processing worker must not acquire a pre-dispatch fence before its
  -- claim or after its lease expires. Once quarantined as outcome_unknown,
  -- the lease is deliberately cleared but the original fence is retained.
  -- Keep timestamps monotonic even for direct SQL writes bypassing the API.
  CONSTRAINT erp_job_time_ordering CHECK (
    updated_at >= created_at
    AND (status <> 'processing' OR dispatch_started_at IS NULL OR
         (dispatch_started_at >= claimed_at AND
          dispatch_started_at < lease_expires_at))
  ),
  CONSTRAINT erp_failure_reason_consistency CHECK (
    (status = 'failed' AND failure_code IS NOT NULL)
    OR (status <> 'failed' AND failure_code IS NULL)
  ),
  CONSTRAINT erp_worker_claim_consistency CHECK (
    (status = 'processing' AND claimed_by IS NOT NULL AND claimed_at IS NOT NULL
     AND lease_expires_at IS NOT NULL AND lease_expires_at > claimed_at)
    OR (status <> 'processing' AND claimed_by IS NULL AND claimed_at IS NULL
        AND lease_expires_at IS NULL)
  ),
  UNIQUE (tenant_id, operation, idempotency_key)
);
CREATE INDEX IF NOT EXISTS erp_operation_jobs_queued_claim_idx
  ON erp_operation_jobs (tenant_id, operation, created_at, id)
  WHERE status = 'queued';
CREATE INDEX IF NOT EXISTS erp_operation_jobs_tenant_status_idx
  ON erp_operation_jobs (tenant_id, status, created_at);
-- Refuse to mark a legacy/incomplete table as migrated. Constraints below
-- are part of the worker/tenant contract exercised by the ERP CI suite.
DO $$
DECLARE expected text[] := ARRAY[
  'erp_tenant_identity_format', 'erp_actor_identity_format',
  'erp_idempotency_key_format', 'erp_payload_digest_format',
  'erp_worker_identity_format', 'erp_dispatch_fence_consistency',
  'erp_job_time_ordering', 'erp_failure_reason_consistency',
  'erp_worker_claim_consistency', 'erp_operation_jobs_status_check',
  'erp_operation_jobs_operation_check'
];
BEGIN
  IF EXISTS (
    SELECT 1 FROM unnest(expected) AS e(name)
    WHERE NOT EXISTS (
      SELECT 1 FROM pg_constraint WHERE conrelid='public.erp_operation_jobs'::regclass
        AND conname=e.name AND contype='c' AND convalidated
    )
  ) OR NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conrelid='public.erp_operation_jobs'::regclass
      AND contype='u' AND convalidated
      AND pg_get_constraintdef(oid)='UNIQUE (tenant_id, operation, idempotency_key)'
  ) THEN
    RAISE EXCEPTION 'ERP operation jobs schema lacks required durable reservation constraints';
  END IF;
END $$;
INSERT INTO public.clearflow_schema_migrations(version)
VALUES ('005_erp_operation_jobs') ON CONFLICT (version) DO NOTHING;
COMMIT;
