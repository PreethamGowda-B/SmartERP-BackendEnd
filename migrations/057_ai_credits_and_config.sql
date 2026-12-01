-- ====================================================================
-- Migration 057: AI Credit Management, Cost Telemetry & Runtime Config
-- ====================================================================
BEGIN;

CREATE TABLE IF NOT EXISTS public.ai_credit_balances (
  company_id TEXT PRIMARY KEY,
  plan_tier VARCHAR(32) NOT NULL DEFAULT 'starter',
  monthly_allocation INTEGER NOT NULL DEFAULT 20 CHECK (monthly_allocation >= 0),
  credits_used INTEGER NOT NULL DEFAULT 0 CHECK (credits_used >= 0),
  daily_limit INTEGER CHECK (daily_limit IS NULL OR daily_limit > 0),
  per_user_daily_limit INTEGER CHECK (per_user_daily_limit IS NULL OR per_user_daily_limit > 0),
  period_start TIMESTAMPTZ NOT NULL DEFAULT (date_trunc('month', NOW() AT TIME ZONE 'Asia/Kolkata') AT TIME ZONE 'Asia/Kolkata'),
  period_end TIMESTAMPTZ NOT NULL DEFAULT ((date_trunc('month', NOW() AT TIME ZONE 'Asia/Kolkata') + INTERVAL '1 month') AT TIME ZONE 'Asia/Kolkata'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.ai_credit_ledger (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  request_key VARCHAR(128),
  operation_type VARCHAR(64) NOT NULL,
  credits_delta INTEGER NOT NULL,
  prompt_tokens INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  estimated_cost_usd NUMERIC(12, 6) NOT NULL DEFAULT 0,
  provider VARCHAR(40),
  model VARCHAR(120),
  status VARCHAR(24) NOT NULL DEFAULT 'reserved'
    CHECK (status IN ('reserved', 'committed', 'refunded')),
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_ai_credit_ledger_company_request_key
  ON public.ai_credit_ledger (company_id, request_key)
  WHERE request_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_ai_credit_ledger_company_created
  ON public.ai_credit_ledger (company_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_ai_credit_ledger_user_created
  ON public.ai_credit_ledger (company_id, user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.ai_runtime_config (
  config_key VARCHAR(80) PRIMARY KEY,
  config_value JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_by TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Seed default configurable plan credits & operation costs
INSERT INTO public.ai_runtime_config (config_key, config_value)
VALUES
  ('plan_monthly_credits', '{"starter":20,"professional":200,"enterprise":1000}'::jsonb),
  ('operation_costs', '{"simple_question":1,"erp_summary":2,"document_summary":3,"advanced_document_analysis":5,"image_analysis":5,"cnc_alarm_analysis":8,"advanced_business_analysis":10}'::jsonb)
ON CONFLICT (config_key) DO NOTHING;

-- Strict tenant isolation RLS
ALTER TABLE public.ai_credit_balances ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ai_credit_balances_tenant_isolation ON public.ai_credit_balances;
CREATE POLICY ai_credit_balances_tenant_isolation ON public.ai_credit_balances
  FOR ALL USING (
    pg_has_role(current_user, 'smarterp_superadmin', 'MEMBER')
    OR company_id::text = NULLIF(current_setting('app.current_company_id', true), '')
  )
  WITH CHECK (
    pg_has_role(current_user, 'smarterp_superadmin', 'MEMBER')
    OR company_id::text = NULLIF(current_setting('app.current_company_id', true), '')
  );

ALTER TABLE public.ai_credit_ledger ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ai_credit_ledger_tenant_isolation ON public.ai_credit_ledger;
CREATE POLICY ai_credit_ledger_tenant_isolation ON public.ai_credit_ledger
  FOR ALL USING (
    pg_has_role(current_user, 'smarterp_superadmin', 'MEMBER')
    OR company_id::text = NULLIF(current_setting('app.current_company_id', true), '')
  )
  WITH CHECK (
    pg_has_role(current_user, 'smarterp_superadmin', 'MEMBER')
    OR company_id::text = NULLIF(current_setting('app.current_company_id', true), '')
  );

ALTER TABLE public.ai_runtime_config ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ai_runtime_config_read_all_write_admin ON public.ai_runtime_config;
CREATE POLICY ai_runtime_config_read_all_write_admin ON public.ai_runtime_config
  FOR SELECT USING (true);

DROP POLICY IF EXISTS ai_runtime_config_admin_write ON public.ai_runtime_config;
CREATE POLICY ai_runtime_config_admin_write ON public.ai_runtime_config
  FOR ALL USING (pg_has_role(current_user, 'smarterp_superadmin', 'MEMBER'))
  WITH CHECK (pg_has_role(current_user, 'smarterp_superadmin', 'MEMBER'));

-- Least-privilege grants for application runtime role
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'smarterp_app') THEN
    GRANT SELECT, INSERT, UPDATE ON public.ai_credit_balances, public.ai_credit_ledger TO smarterp_app;
    GRANT SELECT ON public.ai_runtime_config TO smarterp_app;
  END IF;
END $$;

COMMIT;
