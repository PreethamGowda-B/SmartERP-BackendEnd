-- Migration 060: Convert job_messages.company_id from uuid to text so integer company IDs (e.g. '1') satisfy RLS
DROP POLICY IF EXISTS job_messages_tenant_isolation ON public.job_messages;

ALTER TABLE public.job_messages
  ALTER COLUMN company_id TYPE TEXT USING company_id::text;

UPDATE public.job_messages jm
   SET company_id = j.company_id::text
  FROM public.jobs j
 WHERE jm.job_id = j.id
   AND (jm.company_id IS NULL OR jm.company_id = '');

CREATE POLICY job_messages_tenant_isolation ON public.job_messages
  FOR ALL
  USING (
    pg_has_role(CURRENT_USER, 'smarterp_superadmin'::name, 'MEMBER')
    OR (
      company_id IS NOT NULL
      AND company_id::text = NULLIF(current_setting('app.current_company_id', true), '')
    )
  )
  WITH CHECK (
    pg_has_role(CURRENT_USER, 'smarterp_superadmin'::name, 'MEMBER')
    OR (
      company_id IS NOT NULL
      AND company_id::text = NULLIF(current_setting('app.current_company_id', true), '')
    )
  );
