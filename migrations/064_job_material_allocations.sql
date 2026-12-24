-- Controlled additive migration. Requires existing jobs and inventory receipt ledger.
ALTER TABLE inventory_items ADD COLUMN IF NOT EXISTS reserved_quantity NUMERIC NOT NULL DEFAULT 0;
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS open_material_reservations INTEGER NOT NULL DEFAULT 0;
ALTER TABLE inventory_items ADD CONSTRAINT inventory_reserved_quantity_valid CHECK
  (reserved_quantity >= 0 AND (reserved_quantity = 0 OR (quantity IS NOT NULL AND quantity >= reserved_quantity AND NOT COALESCE(is_deleted,FALSE))));
ALTER TABLE jobs ADD CONSTRAINT jobs_open_material_reservations_valid CHECK (open_material_reservations >= 0);

CREATE TABLE job_material_allocations (
  company_id TEXT NOT NULL,
  id UUID NOT NULL,
  job_id UUID NOT NULL REFERENCES jobs(id),
  inventory_item_id INTEGER NOT NULL REFERENCES inventory_items(id),
  item_name TEXT NOT NULL,
  unit TEXT NOT NULL,
  reserved_quantity NUMERIC(16,3) NOT NULL CHECK (reserved_quantity > 0),
  consumed_quantity NUMERIC(16,3),
  actual_cost NUMERIC(16,2) CHECK (actual_cost >= 0),
  cost_reference TEXT,
  cost_recorded_by UUID REFERENCES users(id),
  cost_recorded_at TIMESTAMPTZ,
  state TEXT NOT NULL DEFAULT 'reserved' CHECK (state IN ('reserved','settled')),
  reserved_by UUID NOT NULL REFERENCES users(id),
  settled_by UUID REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  settled_at TIMESTAMPTZ,
  PRIMARY KEY(company_id,id),
  CHECK ((actual_cost IS NULL AND cost_recorded_by IS NULL AND cost_recorded_at IS NULL) OR (actual_cost IS NOT NULL AND cost_recorded_by IS NOT NULL AND cost_recorded_at IS NOT NULL)),
  CHECK ((state='reserved' AND consumed_quantity IS NULL AND actual_cost IS NULL AND cost_reference IS NULL AND settled_at IS NULL AND settled_by IS NULL)
      OR (state='settled' AND consumed_quantity IS NOT NULL AND consumed_quantity >= 0 AND consumed_quantity <= reserved_quantity AND settled_at IS NOT NULL AND settled_by IS NOT NULL
       AND ((consumed_quantity=0 AND actual_cost IS NULL AND cost_reference IS NULL) OR (consumed_quantity>0 AND ((actual_cost IS NULL AND cost_reference IS NULL) OR (actual_cost IS NOT NULL AND cost_reference IS NOT NULL AND LENGTH(TRIM(cost_reference))>=3))))))
);
CREATE INDEX idx_job_material_allocations_job ON job_material_allocations(company_id,job_id,created_at DESC);
ALTER TABLE job_material_allocations ENABLE ROW LEVEL SECURITY;
ALTER TABLE job_material_allocations FORCE ROW LEVEL SECURITY;
CREATE POLICY job_material_allocations_company ON job_material_allocations
  USING (company_id = NULLIF(current_setting('app.current_company_id',true),''))
  WITH CHECK (company_id = NULLIF(current_setting('app.current_company_id',true),''));
REVOKE ALL ON job_material_allocations FROM PUBLIC;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='smarterp_app') THEN
    GRANT SELECT,INSERT,UPDATE ON job_material_allocations TO smarterp_app;
    REVOKE DELETE,TRUNCATE ON job_material_allocations FROM smarterp_app;
  END IF;
END $$;

-- All inventory writers, including legacy routes and counter invoices, must preserve reserved stock.
CREATE FUNCTION smarterp_protect_reserved_stock() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.reserved_quantity>0 AND (NEW.unit IS DISTINCT FROM OLD.unit OR NEW.company_id IS DISTINCT FROM OLD.company_id) THEN
    RAISE EXCEPTION 'Release the stock reservations before changing the unit or tenant' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END; $$;
CREATE TRIGGER inventory_reserved_stock_guard BEFORE UPDATE ON inventory_items
  FOR EACH ROW EXECUTE FUNCTION smarterp_protect_reserved_stock();

CREATE FUNCTION smarterp_guard_job_material_history() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='INSERT' THEN
    IF NOT EXISTS(SELECT 1 FROM jobs WHERE id=NEW.job_id AND company_id::text=NEW.company_id)
       OR NOT EXISTS(SELECT 1 FROM inventory_items WHERE id=NEW.inventory_item_id AND company_id::text=NEW.company_id)
       OR NOT EXISTS(SELECT 1 FROM users WHERE id=NEW.reserved_by AND company_id::text=NEW.company_id) THEN
      RAISE EXCEPTION 'Allocation tenant references do not match' USING ERRCODE='23514';
    END IF;
  ELSE
    IF (NEW.company_id,NEW.id,NEW.job_id,NEW.inventory_item_id,NEW.item_name,NEW.unit,NEW.reserved_quantity,NEW.reserved_by,NEW.created_at)
       IS DISTINCT FROM (OLD.company_id,OLD.id,OLD.job_id,OLD.inventory_item_id,OLD.item_name,OLD.unit,OLD.reserved_quantity,OLD.reserved_by,OLD.created_at) THEN
      RAISE EXCEPTION 'Reservation identity is immutable' USING ERRCODE='23514';
    END IF;
    IF OLD.state='settled' AND (NEW.state,NEW.consumed_quantity,NEW.settled_by,NEW.settled_at) IS DISTINCT FROM (OLD.state,OLD.consumed_quantity,OLD.settled_by,OLD.settled_at) THEN
      RAISE EXCEPTION 'Settled stock history is immutable' USING ERRCODE='23514';
    END IF;
    IF OLD.actual_cost IS NOT NULL AND (NEW.actual_cost,NEW.cost_reference,NEW.cost_recorded_by,NEW.cost_recorded_at) IS DISTINCT FROM (OLD.actual_cost,OLD.cost_reference,OLD.cost_recorded_by,OLD.cost_recorded_at) THEN
      RAISE EXCEPTION 'Recorded material cost is immutable' USING ERRCODE='23514';
    END IF;
    IF (NEW.settled_by IS NOT NULL AND NOT EXISTS(SELECT 1 FROM users WHERE id=NEW.settled_by AND company_id::text=NEW.company_id))
       OR (NEW.cost_recorded_by IS NOT NULL AND NOT EXISTS(SELECT 1 FROM users WHERE id=NEW.cost_recorded_by AND company_id::text=NEW.company_id)) THEN
      RAISE EXCEPTION 'Allocation actor tenant does not match' USING ERRCODE='23514';
    END IF;
  END IF;
  RETURN NEW;
END; $$;
CREATE TRIGGER job_material_history_guard BEFORE INSERT OR UPDATE ON job_material_allocations
  FOR EACH ROW EXECUTE FUNCTION smarterp_guard_job_material_history();
