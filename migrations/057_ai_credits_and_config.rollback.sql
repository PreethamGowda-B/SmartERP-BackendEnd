-- Rollback for Migration 057
BEGIN;
DROP TABLE IF EXISTS public.ai_credit_ledger;
DROP TABLE IF EXISTS public.ai_credit_balances;
DROP TABLE IF EXISTS public.ai_runtime_config;
COMMIT;
