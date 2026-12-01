-- ====================================================================
-- Migration 056: Fix inventory_history RLS policy table reference
-- ====================================================================
-- Migration 051 referenced public.inventory instead of public.inventory_items,
-- causing INSERT INTO inventory_history to fail with 42501 (RLS violation).

BEGIN;

ALTER TABLE public.inventory_history ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS inventory_history_tenant_isolation ON public.inventory_history;
CREATE POLICY inventory_history_tenant_isolation ON public.inventory_history
  FOR ALL USING (
    pg_has_role(current_user, 'smarterp_superadmin', 'MEMBER')
    OR EXISTS (
      SELECT 1 FROM public.inventory_items i
      WHERE i.id::text = inventory_history.inventory_item_id::text
        AND i.company_id::text = NULLIF(current_setting('app.current_company_id', true), '')
    )
  )
  WITH CHECK (
    pg_has_role(current_user, 'smarterp_superadmin', 'MEMBER')
    OR EXISTS (
      SELECT 1 FROM public.inventory_items i
      WHERE i.id::text = inventory_history.inventory_item_id::text
        AND i.company_id::text = NULLIF(current_setting('app.current_company_id', true), '')
    )
  );

COMMIT;
