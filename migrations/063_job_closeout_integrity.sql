-- Controlled additive migration. Never applied by application startup.
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS completion_version INTEGER NOT NULL DEFAULT 0;
ALTER TABLE job_proof_of_work
  ADD COLUMN IF NOT EXISTS client_submission_id TEXT,
  ADD COLUMN IF NOT EXISTS submission_fingerprint TEXT,
  ADD COLUMN IF NOT EXISTS proof_completion_version INTEGER,
  ADD COLUMN IF NOT EXISTS signoff_completion_version INTEGER,
  ADD COLUMN IF NOT EXISTS signoff_actor_id TEXT,
  ADD COLUMN IF NOT EXISTS signoff_actor_role TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_job_proof_company_submission
  ON job_proof_of_work(company_id, client_submission_id) WHERE client_submission_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_job_proof_closeout_signoff
  ON job_proof_of_work(company_id, job_id, signoff_completion_version) WHERE signoff_completion_version IS NOT NULL;
CREATE OR REPLACE FUNCTION smarterp_increment_job_completion_version()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status = 'completed' AND OLD.status IS DISTINCT FROM 'completed' THEN
    NEW.completion_version := COALESCE(OLD.completion_version, 0) + 1;
  ELSE
    NEW.completion_version := OLD.completion_version;
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS job_closeout_version_on_completion ON jobs;
CREATE TRIGGER job_closeout_version_on_completion
  BEFORE UPDATE OF status, completion_version ON jobs
  FOR EACH ROW EXECUTE FUNCTION smarterp_increment_job_completion_version();
