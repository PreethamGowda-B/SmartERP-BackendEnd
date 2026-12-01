-- Rollback for Migration 055: Restore Migration 051 companies_tenant_isolation policy

BEGIN;

DROP POLICY IF EXISTS companies_tenant_isolation ON public.companies;

CREATE POLICY companies_tenant_isolation ON public.companies
  FOR ALL
  USING (
    pg_has_role(current_user, 'smarterp_superadmin', 'MEMBER')
    OR (
      company_id IS NOT NULL
      AND company_id::text = NULLIF(current_setting('app.current_company_id', true), '')
    )
  )
  WITH CHECK (
    pg_has_role(current_user, 'smarterp_superadmin', 'MEMBER')
    OR (
      company_id IS NOT NULL
      AND company_id::text = NULLIF(current_setting('app.current_company_id', true), '')
    )
  );

COMMIT;
