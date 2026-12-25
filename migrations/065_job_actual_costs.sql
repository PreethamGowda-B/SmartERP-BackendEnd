-- Controlled additive migration, after 063 and 064.
CREATE TABLE job_actual_cost_entries (
 company_id TEXT NOT NULL,id UUID NOT NULL,job_id UUID NOT NULL REFERENCES jobs(id),
 category TEXT NOT NULL CHECK(category IN ('labor','travel','overhead','other')),
 entry_type TEXT NOT NULL CHECK(entry_type IN ('cost','reversal')),
 amount NUMERIC(16,2) NOT NULL CHECK(amount>0),incurred_on DATE NOT NULL,
 evidence_reference TEXT NOT NULL CHECK(length(trim(evidence_reference)) BETWEEN 3 AND 250),
 description TEXT NOT NULL CHECK(length(trim(description)) BETWEEN 3 AND 500),
 reverses_id UUID,recorded_by UUID NOT NULL REFERENCES users(id),recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 PRIMARY KEY(company_id,id),FOREIGN KEY(company_id,reverses_id) REFERENCES job_actual_cost_entries(company_id,id),
 CHECK((entry_type='cost' AND reverses_id IS NULL) OR (entry_type='reversal' AND reverses_id IS NOT NULL AND reverses_id<>id))
);
CREATE UNIQUE INDEX idx_job_actual_cost_reversal_once ON job_actual_cost_entries(company_id,reverses_id) WHERE reverses_id IS NOT NULL;
CREATE INDEX idx_job_actual_cost_job ON job_actual_cost_entries(company_id,job_id,recorded_at DESC);
CREATE TABLE job_cost_reviews (
 company_id TEXT NOT NULL,id UUID NOT NULL,job_id UUID NOT NULL REFERENCES jobs(id),
 snapshot_hash TEXT NOT NULL CHECK(length(snapshot_hash)=64),
 review_reference TEXT NOT NULL CHECK(length(trim(review_reference)) BETWEEN 8 AND 500),
 reviewed_by UUID NOT NULL REFERENCES users(id),reviewed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 PRIMARY KEY(company_id,id)
);
CREATE INDEX idx_job_cost_reviews_job ON job_cost_reviews(company_id,job_id,reviewed_at DESC,id);
ALTER TABLE job_actual_cost_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE job_actual_cost_entries FORCE ROW LEVEL SECURITY;
ALTER TABLE job_cost_reviews ENABLE ROW LEVEL SECURITY;
ALTER TABLE job_cost_reviews FORCE ROW LEVEL SECURITY;
CREATE POLICY job_actual_cost_company ON job_actual_cost_entries USING(company_id=NULLIF(current_setting('app.current_company_id',true),'')) WITH CHECK(company_id=NULLIF(current_setting('app.current_company_id',true),''));
CREATE POLICY job_cost_reviews_company ON job_cost_reviews USING(company_id=NULLIF(current_setting('app.current_company_id',true),'')) WITH CHECK(company_id=NULLIF(current_setting('app.current_company_id',true),''));
REVOKE ALL ON job_actual_cost_entries,job_cost_reviews FROM PUBLIC;
DO $$ BEGIN
 IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname='smarterp_app') THEN
  REVOKE ALL ON job_actual_cost_entries,job_cost_reviews FROM smarterp_app;
  GRANT SELECT,INSERT ON job_actual_cost_entries,job_cost_reviews TO smarterp_app;
 END IF;
END $$;
CREATE FUNCTION smarterp_guard_job_actual_cost() RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE original job_actual_cost_entries%ROWTYPE;
BEGIN
 IF TG_OP<>'INSERT' THEN RAISE EXCEPTION 'Job cost records are append-only' USING ERRCODE='23514'; END IF;
 IF NOT EXISTS(SELECT 1 FROM jobs WHERE id=NEW.job_id AND company_id::text=NEW.company_id)
 OR NOT EXISTS(SELECT 1 FROM users WHERE id=NEW.recorded_by AND company_id::text=NEW.company_id AND LOWER(role) IN ('owner','admin') AND COALESCE(is_active,TRUE) AND NOT COALESCE(is_deleted,FALSE)) THEN
  RAISE EXCEPTION 'Job cost tenant or actor mismatch' USING ERRCODE='23514';
 END IF;
 IF NEW.entry_type='reversal' THEN
  SELECT * INTO original FROM job_actual_cost_entries WHERE company_id=NEW.company_id AND id=NEW.reverses_id;
  IF NOT FOUND OR original.entry_type<>'cost' OR original.job_id<>NEW.job_id OR original.category<>NEW.category OR original.amount<>NEW.amount OR original.incurred_on<>NEW.incurred_on THEN
   RAISE EXCEPTION 'Cost reversal must match original job, category, amount and date' USING ERRCODE='23514';
  END IF;
 END IF;
 RETURN NEW;
END; $$;
CREATE TRIGGER job_actual_cost_guard BEFORE INSERT OR UPDATE OR DELETE ON job_actual_cost_entries FOR EACH ROW EXECUTE FUNCTION smarterp_guard_job_actual_cost();
CREATE FUNCTION smarterp_guard_job_cost_review() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP<>'INSERT' THEN RAISE EXCEPTION 'Job cost reviews are append-only' USING ERRCODE='23514'; END IF;
 IF NOT EXISTS(SELECT 1 FROM jobs WHERE id=NEW.job_id AND company_id::text=NEW.company_id)
 OR NOT EXISTS(SELECT 1 FROM users WHERE id=NEW.reviewed_by AND company_id::text=NEW.company_id AND LOWER(role) IN ('owner','admin') AND COALESCE(is_active,TRUE) AND NOT COALESCE(is_deleted,FALSE)) THEN
  RAISE EXCEPTION 'Cost review tenant or actor mismatch' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END; $$;
CREATE TRIGGER job_cost_review_guard BEFORE INSERT OR UPDATE OR DELETE ON job_cost_reviews FOR EACH ROW EXECUTE FUNCTION smarterp_guard_job_cost_review();
