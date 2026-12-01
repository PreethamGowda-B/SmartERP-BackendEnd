-- Migration 055: Fix companies_tenant_isolation RLS policy to match companies.id
--
-- Background:
-- In `companies`, `id` is the primary key referenced by `users.company_id`,
-- JWT `companyId`, and `app.current_company_id` (e.g. `34`), whereas
-- `companies.company_id` is the human-readable code (e.g. `SMR1033`).
-- Migration 051 applied the generic `company_id::text = app.current_company_id`
-- template to `companies`, causing tenant queries (such as `loadPlan` in
-- `middleware/planMiddleware.js`) to return 0 rows and fail with HTTP 403
-- (`COMPANY_CONTEXT_UNAVAILABLE`) on `/api/subscription/status` and
-- `/api/ai/capabilities`.

BEGIN;

DROP POLICY IF EXISTS companies_tenant_isolation ON public.companies;

CREATE POLICY companies_tenant_isolation ON public.companies
  FOR ALL
  USING (
    pg_has_role(current_user, 'smarterp_superadmin', 'MEMBER')
    OR (
      id IS NOT NULL
      AND id::text = NULLIF(current_setting('app.current_company_id', true), '')
    )
  )
  WITH CHECK (
    pg_has_role(current_user, 'smarterp_superadmin', 'MEMBER')
    OR (
      id IS NOT NULL
      AND id::text = NULLIF(current_setting('app.current_company_id', true), '')
    )
  );

COMMIT;
