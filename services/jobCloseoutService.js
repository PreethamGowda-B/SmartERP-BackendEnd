'use strict';

class CloseoutError extends Error {
  constructor(statusCode, message, code) { super(message); this.statusCode = statusCode; this.code = code; }
}
const FIELD_ROLES = new Set(['employee', 'technician', 'manager']);
const SUPERVISOR_ROLES = new Set(['owner', 'admin', 'hr']);
const FINAL_STATES = new Set(['under_review', 'verified', 'invoiced', 'paid', 'archived', 'cancelled']);
const ACTIVE_STATES = new Set(['open','assigned','accepted','in_progress','active','paused','waiting_material','waiting_customer','pending']);

function actorFields(actor) {
  return { id: String(actor?.id || actor?.userId || actor?.customerId || ''), companyId: String(actor?.companyId || actor?.company_id || ''), role: String(actor?.role || '').toLowerCase() };
}
function isAssigned(job, actor) {
  const a = actorFields(actor);
  if (!a.id || !a.companyId || a.companyId !== String(job.company_id) || !FIELD_ROLES.has(a.role)) return false;
  return [job.assigned_to, job.assigned_employee_id, job.accepted_by, job.current_worker_id].some(id => id != null && String(id) === a.id);
}
function isAccepted(job, actor) {
  const a = actorFields(actor);
  if (!isAssigned(job, actor)) return false;
  // A reassigned technician must not use a stale accepted_by value.
  if (job.assigned_to && String(job.assigned_to) !== a.id) return false;
  if (job.assigned_employee_id && String(job.assigned_employee_id) !== a.id) return false;
  return String(job.accepted_by || '') === a.id ||
    (String(job.assigned_to || '') === a.id && ['accepted','completed'].includes(String(job.employee_status || '').toLowerCase()));
}
function canReadProof(job, actor) {
  const a = actorFields(actor);
  if (!a.id || !a.companyId || a.companyId !== String(job.company_id)) return false;
  if (SUPERVISOR_ROLES.has(a.role)) return true;
  if (a.role === 'customer') return Boolean(job.customer_id && String(job.customer_id) === a.id);
  return isAssigned(job, actor);
}
function canUploadProof(job, actor) {
  const a = actorFields(actor);
  if (!a.id || !a.companyId || a.companyId !== String(job.company_id)) return false;
  return SUPERVISOR_ROLES.has(a.role) || isAssigned(job, actor);
}
function canSignOff(job, actor) {
  const a = actorFields(actor);
  if (!a.id || !a.companyId || a.companyId !== String(job.company_id) || !job.customer_id) return false;
  if (a.role === 'customer') return a.id === String(job.customer_id);
  return ['owner','admin'].includes(a.role) || isAccepted(job, actor);
}
async function lockJob(client, companyId, id) {
  const result = await client.query('SELECT * FROM jobs WHERE id::text = $1::text AND company_id::text = $2::text FOR UPDATE', [String(id), String(companyId)]);
  if (!result.rows.length) throw new CloseoutError(404, 'Job not found.', 'JOB_NOT_FOUND');
  return result.rows[0];
}
function ensureSchema(job) {
  if (!Number.isInteger(Number(job.completion_version)) || job.completion_version == null) {
    throw new CloseoutError(503, 'Service closeout schema is not ready. Please contact your administrator.', 'CLOSEOUT_SCHEMA_REQUIRED');
  }
}
function completionState(job) {
  const status = String(job.status || '').toLowerCase();
  const state = String(job.state || '').toLowerCase();
  return status === 'completed' && !['cancelled','archived'].includes(state);
}

/** Caller holds an explicit row lock and transaction. The DB trigger increments
 * completion_version when status first changes to completed. */
async function writeFieldProgress(client, job, actor, progress) {
  ensureSchema(job);
  const a = actorFields(actor);
  if (!Number.isInteger(progress) || progress < 0 || progress > 100) throw new CloseoutError(400, 'Progress must be a whole number from 0 to 100.', 'INVALID_PROGRESS');
  if (!isAccepted(job, actor)) throw new CloseoutError(403, 'Only the current accepted technician can update field progress.', 'TECHNICIAN_REQUIRED');
  const status = String(job.status || '').toLowerCase();
  const state = String(job.state || '').toLowerCase();
  if (status === 'completed' && progress === 100 && completionState(job)) return { job, changed: false, completedNow: false };
  if (!ACTIVE_STATES.has(status) || FINAL_STATES.has(state) || state === 'completed') {
    throw new CloseoutError(409, 'This job is closed or under review. Field progress cannot be changed.', 'JOB_STATE_CONFLICT');
  }
  if (String(job.source || '').startsWith('customer') && job.approval_status !== 'approved') {
    throw new CloseoutError(409, 'Customer job approval is required before completing work.', 'JOB_APPROVAL_REQUIRED');
  }
  if (progress < Number(job.progress || 0)) throw new CloseoutError(409, 'Progress cannot move backwards. Request an owner review.', 'PROGRESS_CONFLICT');
  if (progress === Number(job.progress || 0) && status === 'in_progress') return { job, changed: false, completedNow: false };
  const completed = progress === 100;
  const next = completed ? 'completed' : 'in_progress';
  const result = await client.query(
    // Direct assignment lets PostgreSQL infer the persisted worker ID type.
    // CASE with an untyped parameter inferred TEXT on production UUID columns.
    completed
      ? "UPDATE jobs SET progress=$1,status=$2,state=$2,completed_at=NOW(),completed_by=$3,employee_status='completed',current_worker_id=$3 WHERE id::text=$4 AND company_id::text=$5 RETURNING *"
      : "UPDATE jobs SET progress=$1,status=$2,state=$2,completed_at=NULL,completed_by=NULL,current_worker_id=$3 WHERE id::text=$4 AND company_id::text=$5 RETURNING *",
    [progress, next, a.id, String(job.id), a.companyId]
  );
  if (!result.rows.length) throw new CloseoutError(409, 'Job changed during completion. Refresh and retry.', 'JOB_STATE_CONFLICT');
  return { job: result.rows[0], changed: true, completedNow: completed };
}
module.exports = { CloseoutError, actorFields, isAssigned, isAccepted, canReadProof, canUploadProof, canSignOff, lockJob, ensureSchema, completionState, writeFieldProgress };
