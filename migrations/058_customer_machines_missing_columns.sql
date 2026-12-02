-- Migration 058: Ensure customer_machines has all columns expected by Machine Registry API
BEGIN;

ALTER TABLE public.customer_machines
  ADD COLUMN IF NOT EXISTS warranty_expiry DATE,
  ADD COLUMN IF NOT EXISTS ip_address VARCHAR(100),
  ADD COLUMN IF NOT EXISTS iot_device_id VARCHAR(100),
  ADD COLUMN IF NOT EXISTS critical_level VARCHAR(50) DEFAULT 'medium',
  ADD COLUMN IF NOT EXISTS amc_contract_number VARCHAR(100);

-- Backfill warranty_expiry from legacy warranty_end_date if present
UPDATE public.customer_machines
   SET warranty_expiry = COALESCE(warranty_expiry, warranty_end_date)
 WHERE warranty_expiry IS NULL AND warranty_end_date IS NOT NULL;

COMMIT;
