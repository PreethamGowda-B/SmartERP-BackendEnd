-- Migration 059: Add missing columns for warranty_claims and payroll_validation_* tables
-- Fixes 500 errors on POST /api/warranty-claims and POST /api/v1/payroll-validation/validate-pre-run

ALTER TABLE public.warranty_claims
  ADD COLUMN IF NOT EXISTS claim_number VARCHAR(100),
  ADD COLUMN IF NOT EXISTS spare_part_name VARCHAR(255),
  ADD COLUMN IF NOT EXISTS supplier_name VARCHAR(255),
  ADD COLUMN IF NOT EXISTS failure_reason TEXT,
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();

UPDATE public.warranty_claims
   SET spare_part_name = COALESCE(spare_part_name, part_name),
       supplier_name = COALESCE(supplier_name, vendor_name)
 WHERE spare_part_name IS NULL
    OR supplier_name IS NULL;

ALTER TABLE public.payroll_validation_runs
  ADD COLUMN IF NOT EXISTS audit_status VARCHAR(50),
  ADD COLUMN IF NOT EXISTS record_count INTEGER DEFAULT 0,
  ADD COLUMN IF NOT EXISTS checks_executed INTEGER DEFAULT 0,
  ADD COLUMN IF NOT EXISTS check_results JSONB DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS payroll_fingerprint TEXT,
  ADD COLUMN IF NOT EXISTS source_updated_at TIMESTAMPTZ;

ALTER TABLE public.payroll_validation_flags
  ADD COLUMN IF NOT EXISTS source_table VARCHAR(100),
  ADD COLUMN IF NOT EXISTS source_record_id TEXT,
  ADD COLUMN IF NOT EXISTS finding_details JSONB DEFAULT '{}'::jsonb;
