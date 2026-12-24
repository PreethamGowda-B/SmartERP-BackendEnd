-- Controlled additive migration: quotation lifecycle and immutable-by-workflow snapshots.
-- Existing records start at version 1; unknown historical versions are not invented.
ALTER TABLE service_quotations
  ADD COLUMN IF NOT EXISTS version_number INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS revision_history JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS sent_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS converted_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS client_request_id TEXT,
  ADD COLUMN IF NOT EXISTS create_fingerprint TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_service_quotations_company_create_request
  ON service_quotations(company_id, client_request_id) WHERE client_request_id IS NOT NULL;
