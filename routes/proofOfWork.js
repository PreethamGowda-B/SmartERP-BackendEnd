'use strict';
const express = require('express');
const router = express.Router({ mergeParams: true });
const jwt = require('jsonwebtoken');
const crypto = require('node:crypto');
const { pool } = require('../db');
const { authenticateToken } = require('../middleware/authMiddleware');
const { authenticateCustomer } = require('../middleware/customerAuthMiddleware');
const { requireClockIn } = require('../middleware/attendanceGatekeeperMiddleware');
const { createNotificationForOwners, createCustomerPortalNotification } = require('../utils/notificationHelpers');
const EventMessagingService = require('../services/eventMessagingService');
const { detectFileSignature } = require('../utils/fileValidation');
const { loadPlan, checkPlanLimit } = require('../middleware/planMiddleware');
const { recordCompanyStorageUsage } = require('../services/companyStorage');
const { measureDatabaseFileParameter } = require('../utils/outboundBandwidth');
const { MAX_FILE_SIZE } = require('../config/uploadLimits');
const { invalidateHttpCache } = require('../middleware/cache');
const { CloseoutError, actorFields, canReadProof, canUploadProof, canSignOff, lockJob, ensureSchema, completionState, writeFieldProgress } = require('../services/jobCloseoutService');

function sendError(res, error) {
  if (error instanceof CloseoutError) return res.status(error.statusCode).json({ success: false, message: error.message, code: error.code });
  if (['42703', '42P01'].includes(error?.code)) return res.status(503).json({ success: false, message: 'Service evidence schema is not ready. Please contact your administrator.', code: 'CLOSEOUT_SCHEMA_REQUIRED' });
  console.error('Service proof operation failed:', error?.code || 'UNEXPECTED_ERROR');
  return res.status(500).json({ success: false, message: 'Could not confirm the service evidence operation. Please retry.' });
}

async function bindCurrentCaller(req, res, next, caller) {
  const actor = actorFields(caller);
  if (!actor.id || !actor.companyId) return res.status(401).json({ message: 'Company and account context are required.' });
  if (!['owner','admin','hr','employee','manager','technician','customer'].includes(actor.role)) return res.status(403).json({ message: 'Access denied.' });
  try {
    const sql = actor.role === 'customer'
      ? "SELECT id FROM customers WHERE id::text=$1 AND company_id::text=$2 AND is_deleted IS NOT TRUE AND COALESCE(to_jsonb(customers)->>'status','active') NOT IN ('suspended','inactive') AND COALESCE(to_jsonb(customers)->>'is_active','true') <> 'false'"
      : "SELECT id FROM users WHERE id::text=$1 AND company_id::text=$2 AND LOWER(role::text)=$3 AND is_active=TRUE AND is_deleted IS NOT TRUE";
    const present = await pool.query(sql, actor.role === 'customer' ? [actor.id, actor.companyId] : [actor.id, actor.companyId, actor.role]);
    if (!present.rows.length) return res.status(403).json({ message: 'Account or company membership is no longer valid.' });
    req.proofCaller = caller;
    return next();
  } catch (err) { return res.status(503).json({ message: 'Could not verify current account membership.' }); }
}

// Decode only to choose the canonical verifier. Never authorize a decoded
// payload. Explicit Bearer credentials must not be shadowed by a stale cookie.
async function authenticateProofCaller(req, res, next) {
  const header = req.headers?.authorization;
  const cookies = req.cookies || {};
  const bearer = typeof header === 'string' && header.startsWith('Bearer ') ? header.slice(7) : null;
  if (header && !bearer) return res.status(401).json({ message: 'Invalid authorization header.' });
  const staffCookie = cookies.user_access_token || cookies.access_token || cookies.superadmin_access_token;
  const customerCookie = cookies.customer_access_token;
  if (!bearer && staffCookie && customerCookie) return res.status(401).json({ message: 'Multiple portal sessions found. Refresh the intended portal session and try again.' });
  const token = bearer || staffCookie || customerCookie;
  if (!token) return res.status(401).json({ message: 'Authentication required.' });
  let role;
  try { role = jwt.decode(token)?.role; } catch (_) {}
  if (!role) return res.status(401).json({ message: 'Invalid or expired token.' });
  const customer = role === 'customer';
  const previousHeader = req.headers.authorization;
  const previousCookies = req.cookies;
  // The existing account/session middleware performs signature validation,
  // revocation, company suspension and the request's RLS context.
  req.headers.authorization = 'Bearer ' + token;
  if (customer) { req.cookies = { ...cookies }; delete req.cookies.customer_access_token; }
  const verify = customer ? authenticateCustomer : authenticateToken;
  try {
    return await verify(req, res, () => {
      req.headers.authorization = previousHeader;
      req.cookies = previousCookies;
      return bindCurrentCaller(req, res, next, customer ? req.customer : req.user);
    });
  } finally {
    req.headers.authorization = previousHeader;
    req.cookies = previousCookies;
  }
}

function bindStaff(req, res, next) { return bindCurrentCaller(req, res, next, req.user); }
async function transaction(work) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const value = await work(client);
    await client.query('COMMIT');
    return value;
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    throw err;
  } finally { client.release(); }
}
function imageBytes(value, pngOnly, maxBytes) {
  if (!value) return 0;
  const match = typeof value === 'string' && value.match(pngOnly ? /^data:(image\/png);base64,([A-Za-z0-9+/]+={0,2})$/ : /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/]+={0,2})$/);
  if (!match) throw new CloseoutError(400, pngOnly ? 'Signature must be a PNG image.' : 'Photo must be a JPEG, PNG or WebP image.', 'INVALID_IMAGE');
  const buf = Buffer.from(match[2], 'base64');
  if (buf.length > maxBytes) throw new CloseoutError(413, pngOnly ? 'Signature image must be 1 MB or smaller.' : 'Compressed site proof images must be 5 MB or smaller.', 'IMAGE_TOO_LARGE');
  if (detectFileSignature(buf)?.mime !== match[1]) throw new CloseoutError(400, 'Image contents do not match the declared image type.', 'INVALID_IMAGE');
  if (pngOnly) {
    if (buf.length < 45 || buf.subarray(12,16).toString('ascii') !== 'IHDR' || buf.readUInt32BE(8) !== 13 ||
        !buf.readUInt32BE(16) || !buf.readUInt32BE(20) || buf.readUInt32BE(16) > 4096 || buf.readUInt32BE(20) > 4096 ||
        buf.subarray(buf.length-8,buf.length-4).toString('ascii') !== 'IEND') throw new CloseoutError(400, 'Signature PNG is incomplete or invalid.', 'INVALID_SIGNATURE');
  }
  return buf.length;
}
function sizeForQuota(value, pngOnly, limit) {
  try { return imageBytes(value, pngOnly, limit); } catch (_) { return 0; }
}
function notesValue(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value !== 'string' || value.length > 10000) throw new CloseoutError(400, 'Notes must be at most 10,000 characters.', 'INVALID_NOTES');
  return value.trim() || null;
}
function coordinate(value, limit) {
  if (value == null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) > limit) throw new CloseoutError(400, 'GPS coordinates are invalid.', 'INVALID_GPS');
  return value;
}
function digest(value) { return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex'); }
function checkVersion(value, job) {
  if (value !== undefined && (!Number.isInteger(value) || value !== Number(job.completion_version))) {
    throw new CloseoutError(409, 'The job completion has changed. Refresh the job before continuing.', 'CLOSEOUT_VERSION_CONFLICT');
  }
}
function closeoutSummary(job, proofs) {
  const version = Number(job.completion_version);
  const signed = proofs.filter(p => p.signed_at && p.customer_signature_url && p.signoff_completion_version != null && Number(p.signoff_completion_version) === version);
  return { completionVersion: version, jobStatus: job.status, jobState: job.state || null, completedAt: job.completed_at || null, currentSignoffRecorded: signed.length === 1, legacySignoffPresent: proofs.some(p => p.signed_at && p.signoff_completion_version == null) };
}
function staffProjection(proof, actor) {
  // Customer portal gets progress/evidence only, never internal GPS or staff identity.
  if (actorFields(actor).role !== 'customer') return proof;
  const { id, job_id, photo_url, stage, created_at, signed_at, signoff_completion_version } = proof;
  return { id, job_id, photo_url, stage, created_at, signed_at, signoff_completion_version };
}

async function recoverProofBeforeQuota(req, res, next) {
  try {
    const body = req.body || {};
    if (typeof body.client_submission_id !== 'string' || !body.client_submission_id.trim() || body.client_submission_id.length > 100) return next();
    const caller = req.proofCaller, actor = actorFields(caller);
    const stored = (await pool.query('SELECT * FROM job_proof_of_work WHERE company_id::text=$1 AND client_submission_id=$2', [actor.companyId, body.client_submission_id])).rows[0];
    if (!stored) return next();
    const job = (await pool.query('SELECT * FROM jobs WHERE id::text=$1 AND company_id::text=$2', [req.params.id, actor.companyId])).rows[0];
    if (!job || !canUploadProof(job, caller)) throw new CloseoutError(403, 'Proof access denied.', 'PROOF_ACCESS_DENIED');
    ensureSchema(job);
    const photo = body.photo_url || null;
    const notes = notesValue(body.notes);
    imageBytes(photo, false, MAX_FILE_SIZE);
    const lat = coordinate(body.gps_latitude, 90), lng = coordinate(body.gps_longitude, 180);
    const stage = body.stage || 'in_progress';
    const fingerprint = digest([String(req.params.id), actor.id, photo, notes, stage, lat, lng]);
    const oldDigest = stored.submission_fingerprint || digest([String(stored.job_id), String(stored.uploaded_by_id), stored.photo_url || null, stored.notes?.trim() || null, stored.stage, stored.gps_latitude == null ? null : Number(stored.gps_latitude), stored.gps_longitude == null ? null : Number(stored.gps_longitude)]);
    if (oldDigest !== fingerprint) throw new CloseoutError(409, 'This proof request ID was used for different evidence.', 'PROOF_REQUEST_CONFLICT');
    return res.json({ success: true, duplicate: true, message: 'This site proof was already saved.', proof: stored, jobStatus: job.status, completionVersion: stored.stage === 'completed' ? stored.proof_completion_version : job.completion_version, completedNow: false });
  } catch (err) { return sendError(res, err); }
}

async function recoverSignoffBeforeQuota(req, res, next) {
  try {
    const body = req.body || {};
    if (!Number.isInteger(body.expected_completion_version) || !body.signature_url) return next();
    const caller = req.proofCaller, actor = actorFields(caller);
    const job = (await pool.query('SELECT * FROM jobs WHERE id::text=$1 AND company_id::text=$2', [req.params.id, actor.companyId])).rows[0];
    if (!job) throw new CloseoutError(404, 'Job not found.', 'JOB_NOT_FOUND');
    if (!canSignOff(job, caller)) throw new CloseoutError(403, 'Customer acknowledgment access denied.', 'SIGNOFF_ACCESS_DENIED');
    ensureSchema(job); checkVersion(body.expected_completion_version, job);
    const existing = (await pool.query('SELECT * FROM job_proof_of_work WHERE company_id::text=$1 AND job_id::text=$2 AND signoff_completion_version=$3 LIMIT 2', [actor.companyId, String(job.id), body.expected_completion_version])).rows;
    if (!existing.length) return next();
    imageBytes(body.signature_url, true, 1024 * 1024);
    const notes = notesValue(body.customer_notes);
    if (existing.length !== 1 || existing[0].customer_signature_url !== body.signature_url || (existing[0].notes || null) !== notes) throw new CloseoutError(409, 'An acknowledgment already exists for this completion.', 'SIGNOFF_CONFLICT');
    return res.json({ success: true, duplicate: true, signoff: staffProjection(existing[0], caller), completionVersion: Number(job.completion_version), message: 'Customer acknowledgment was already recorded.' });
  } catch (err) { return sendError(res, err); }
}

router.post('/:id/proof-of-work', authenticateToken, bindStaff, recoverProofBeforeQuota, requireClockIn, loadPlan,
  checkPlanLimit('storage', { getRequestedUsage: req => sizeForQuota(req.body?.photo_url, false, MAX_FILE_SIZE) }), async (req, res) => {
  try {
    const caller = req.proofCaller || req.user;
    const actor = actorFields(caller);
    if (!actor.id || !actor.companyId) throw new CloseoutError(401, 'Company context is required.', 'COMPANY_REQUIRED');
    const jobId = req.params.id;
    const body = req.body || {};
    const photo = body.photo_url || null;
    const notes = notesValue(body.notes);
    const bytes = imageBytes(photo, false, MAX_FILE_SIZE);
    if (!photo && !notes) throw new CloseoutError(400, 'Photo or site notes are required.', 'PROOF_REQUIRED');
    const stage = body.stage || 'in_progress';
    if (!['in_progress','testing','completed'].includes(stage)) throw new CloseoutError(400, 'Invalid site proof stage.', 'INVALID_STAGE');
    const lat = coordinate(body.gps_latitude, 90), lng = coordinate(body.gps_longitude, 180);
    if ((lat === null) !== (lng === null)) throw new CloseoutError(400, 'GPS requires both coordinates, or neither.', 'INVALID_GPS');
    const submissionId = body.client_submission_id == null ? null : body.client_submission_id;
    if (submissionId !== null && (typeof submissionId !== 'string' || !submissionId.trim() || submissionId.length > 100)) throw new CloseoutError(400, 'Invalid proof submission ID.', 'INVALID_REQUEST_ID');
    const fingerprint = digest([String(jobId), actor.id, photo, notes, stage, lat, lng]);
    const outcome = await transaction(async client => {
      const job = await lockJob(client, actor.companyId, jobId);
      ensureSchema(job);
      if (!canUploadProof(job, caller)) throw new CloseoutError(403, 'Only authorized staff assigned to this job can submit proof.', 'PROOF_ACCESS_DENIED');
      if (submissionId) {
        const existing = (await client.query('SELECT * FROM job_proof_of_work WHERE company_id::text=$1 AND client_submission_id=$2', [actor.companyId, submissionId])).rows[0];
        if (existing) {
          // Legacy rows lack a fingerprint; compare original payload instead.
          const oldDigest = existing.submission_fingerprint || digest([String(existing.job_id), String(existing.uploaded_by_id), existing.photo_url || null, existing.notes?.trim() || null, existing.stage, existing.gps_latitude == null ? null : Number(existing.gps_latitude), existing.gps_longitude == null ? null : Number(existing.gps_longitude)]);
          if (oldDigest !== fingerprint) throw new CloseoutError(409, 'This proof request ID was used for different evidence.', 'PROOF_REQUEST_CONFLICT');
          return { proof: existing, job, replayed: true, completedNow: false };
        }
      }
      checkVersion(body.expected_completion_version, job);
      if (['closed','cancelled','billed_and_closed'].includes(String(job.status).toLowerCase()) || ['verified','invoiced','paid','archived','cancelled','under_review'].includes(String(job.state).toLowerCase())) {
        throw new CloseoutError(409, 'This job is closed or under review; request an owner review before submitting new field evidence.', 'JOB_STATE_CONFLICT');
      }
      let completion = { job, completedNow: false };
      if (stage === 'completed') {
        // Proof and the technician's completion are persisted together.
        completion = await writeFieldProgress(client, job, caller, 100);
      } else if (completionState(job)) {
        throw new CloseoutError(409, 'Completed jobs cannot be moved back to field work through a proof submission.', 'JOB_STATE_CONFLICT');
      }
      const result = await measureDatabaseFileParameter({
        operation: 'job_proof_photo_insert', fileBytes: photo ? Buffer.byteLength(photo, 'utf8') : 0,
        run: () => client.query(
          "INSERT INTO job_proof_of_work (job_id,company_id,uploaded_by_id,uploaded_by_name,photo_url,notes,gps_latitude,gps_longitude,stage,client_submission_id,submission_fingerprint,proof_completion_version) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT (company_id,client_submission_id) WHERE client_submission_id IS NOT NULL DO NOTHING RETURNING *",
          [jobId, job.company_id, actor.id, caller.name || 'Technician', photo, notes, lat, lng, stage, submissionId, submissionId ? fingerprint : null, stage === 'completed' ? completion.job.completion_version : null]
        )
      });
      if (!result.rows[0]) throw new CloseoutError(409, 'Proof request was already used. Refresh and retry the same submission.', 'PROOF_REQUEST_CONFLICT');
      if (bytes) await recordCompanyStorageUsage(job.company_id, 'job-proof:' + result.rows[0].id, bytes, 'job_proof_image', client);
      const verified = await client.query('SELECT * FROM job_proof_of_work WHERE id = $1 AND job_id::text = $2::text AND company_id::text = $3::text', [result.rows[0].id, String(jobId), actor.companyId]);
      if (verified.rows.length !== 1) throw new Error('Stored proof could not be confirmed before commit.');
      return { proof: verified.rows[0], job: completion.job, replayed: false, completedNow: completion.completedNow };
    });

    if (!outcome.replayed) {
      try { invalidateHttpCache(actor.companyId); } catch (_) {}
      try {
        await createNotificationForOwners({ company_id: actor.companyId, type: 'proof_of_work', title: 'Site Proof Uploaded',
          message: 'Site evidence recorded for ' + outcome.job.title, priority: 'medium', idempotency_key: 'proof_of_work:' + actor.companyId + ':' + outcome.proof.id,
          actor_id: actor.id, data: { job_id: jobId, proof_id: outcome.proof.id, url: '/owner/jobs/' + jobId } });
      } catch (_) {}
      if (outcome.completedNow) {
        try {
          await createNotificationForOwners({ company_id: actor.companyId, type: 'job_completed', title: 'Service completed – review required',
            message: outcome.job.title + ' has been completed by the technician. Review the service before issuing an invoice.',
            idempotency_key: 'job_completed:' + actor.companyId + ':' + jobId + ':' + outcome.job.completion_version,
            actor_id: actor.id, priority: 'medium', data: { job_id: jobId, url: '/owner/jobs/' + jobId } });
          if (outcome.job.customer_id) await createCustomerPortalNotification({ customerId: outcome.job.customer_id, companyId: actor.companyId, type: 'customer_job_completed', title: 'Service completed', message: 'The technician recorded service completion. An invoice will be available after company review and issuance.', jobId, url: '/customer/job/' + jobId });
        } catch (_) {}
        // This legacy metric is best effort, but must never be decremented on retries.
        pool.query('UPDATE employee_profiles SET active_job_count=GREATEST(0, COALESCE(active_job_count,0)-1) WHERE user_id::text=$1 AND company_id::text=$2', [actor.id, actor.companyId]).catch(() => {});
      }
      try {
        if (outcome.job.machine_id) await pool.query("INSERT INTO machine_timeline_events (company_id,machine_id,job_id,event_type,title,description,created_at) VALUES ($1,$2,$3,'proof_submitted','Site Proof Uploaded',$4,NOW())", [actor.companyId, outcome.job.machine_id, jobId, 'Service evidence recorded.']);
      } catch (_) {}
      EventMessagingService.onProofUploaded({ jobId, companyId: actor.companyId, photoUrl: photo || '', notes: notes || '', technicianName: caller.name || 'Technician', senderId: actor.id }).catch(() => {});
    }
    return res.status(outcome.replayed ? 200 : 201).json({ success: true, duplicate: outcome.replayed, message: outcome.replayed ? 'This site proof was already saved.' : 'Site proof saved.', proof: outcome.proof, jobStatus: outcome.job.status, completionVersion: outcome.proof.stage === 'completed' ? outcome.proof.proof_completion_version : outcome.job.completion_version, completedNow: outcome.completedNow });
  } catch (err) { return sendError(res, err); }
});

const getProofHandler = async (req, res) => {
  try {
    res.set?.('Cache-Control', 'private, no-store');
    const caller = req.proofCaller;
    const actor = actorFields(caller);
    const outcome = await transaction(async client => {
      const job = await lockJob(client, actor.companyId, req.params.id);
      ensureSchema(job);
      if (!canReadProof(job, caller)) throw new CloseoutError(403, 'You are not authorized to view this job evidence.', 'PROOF_ACCESS_DENIED');
      const summaryOnly = String(req.path || '').endsWith('/signoff-status');
      const columns = summaryOnly ? "signed_at,signoff_completion_version,(customer_signature_url IS NOT NULL AND customer_signature_url <> '') AS customer_signature_url" : '*';
      const result = await client.query('SELECT ' + columns + ' FROM job_proof_of_work WHERE job_id::text=$1 AND company_id::text=$2 ORDER BY created_at,id', [req.params.id, actor.companyId]);
      return { job, proofs: result.rows || [] };
    });
    const closeout = closeoutSummary(outcome.job, outcome.proofs);
    if (String(req.path || '').endsWith('/signoff-status')) return res.json({ success: true, closeout });
    return res.json({ success: true, proofs: outcome.proofs.map(p => staffProjection(p, caller)), closeout });
  } catch (err) { return sendError(res, err); }
};

const recordSignoffHandler = async (req, res) => {
  try {
    const caller = req.proofCaller;
    const actor = actorFields(caller);
    const body = req.body || {};
    const signature = body.signature_url;
    if (!signature) throw new CloseoutError(400, 'Customer signature is required.', 'SIGNATURE_REQUIRED');
    const bytes = imageBytes(signature, true, 1024 * 1024);
    const notes = notesValue(body.customer_notes);
    const outcome = await transaction(async client => {
      const job = await lockJob(client, actor.companyId, req.params.id);
      ensureSchema(job);
      if (!canSignOff(job, caller)) throw new CloseoutError(403, 'Only the job customer or authorized service staff may record this acknowledgment.', 'SIGNOFF_ACCESS_DENIED');
      if (!Number.isInteger(body.expected_completion_version)) throw new CloseoutError(400, 'Refresh the completed job before recording acknowledgment.', 'CLOSEOUT_VERSION_REQUIRED');
      checkVersion(body.expected_completion_version, job);
      const version = Number(job.completion_version);
      const rows = (await client.query('SELECT * FROM job_proof_of_work WHERE company_id::text=$1 AND job_id::text=$2 AND signoff_completion_version=$3 LIMIT 2', [actor.companyId, String(job.id), version])).rows;
      if (rows.length) {
        if (rows.length !== 1 || rows[0].customer_signature_url !== signature || (rows[0].notes || null) !== notes) throw new CloseoutError(409, 'An acknowledgment is already recorded for this completion. Request an owner review before making changes.', 'SIGNOFF_CONFLICT');
        return { proof: rows[0], version, replayed: true };
      }
      if (!completionState(job) || ['invoiced','paid','archived','cancelled'].includes(String(job.state).toLowerCase())) throw new CloseoutError(409, 'The technician must complete the current service job before customer acknowledgment can be recorded.', 'JOB_NOT_COMPLETED');
      const result = await client.query(
        "INSERT INTO job_proof_of_work (job_id,company_id,notes,stage,customer_signature_url,signed_at,signoff_completion_version,signoff_actor_id,signoff_actor_role) VALUES ($1,$2,$3,'completed',$4,NOW(),$5,$6,$7) RETURNING *",
        [String(job.id), job.company_id, notes, signature, version, actor.id, actor.role]
      );
      if (!result.rows[0]) throw new Error('Acknowledgment insert was not confirmed.');
      await recordCompanyStorageUsage(job.company_id, 'job-signoff:' + result.rows[0].id, bytes, 'job_customer_signature', client);
      return { proof: result.rows[0], version, replayed: false };
    });
    if (!outcome.replayed) {
      try { invalidateHttpCache(actor.companyId); } catch (_) {}
      try { await createNotificationForOwners({ company_id: actor.companyId, type: 'proof_of_work', title: 'Customer acknowledgment recorded', message: 'Customer acknowledgement was recorded for the current service completion. Owner invoice review is still required.', idempotency_key: 'customer_signoff:' + actor.companyId + ':' + outcome.proof.id, actor_id: actor.id, data: { job_id: req.params.id, url: '/owner/jobs/' + req.params.id } }); } catch (_) {}
    }
    return res.json({ success: true, duplicate: outcome.replayed, signoff: staffProjection(outcome.proof, caller), completionVersion: outcome.version, message: 'Customer acknowledgment recorded. Invoice issuance remains a separate owner review.' });
  } catch (err) { return sendError(res, err); }
};

const signatureQuota = checkPlanLimit('storage', { getRequestedUsage: req => sizeForQuota(req.body?.signature_url, true, 1024 * 1024) });
router.get('/:id/proof-of-work', authenticateProofCaller, getProofHandler);
router.post('/:id/customer-signoff', authenticateProofCaller, recoverSignoffBeforeQuota, loadPlan, signatureQuota, recordSignoffHandler);

// Mounted under /api/customer/jobs after the canonical customer authentication.
// Only the customer's own evidence and acknowledgment endpoints are exposed.
const customerRouter = express.Router({ mergeParams: true });
function bindCustomer(req, res, next) {
  if (req.customer?.role !== 'customer') return res.status(403).json({ message: 'Customer authentication required.' });
  return bindCurrentCaller(req, res, next, req.customer);
}
customerRouter.get('/:id/proof-of-work', bindCustomer, getProofHandler);
customerRouter.get('/:id/signoff-status', bindCustomer, getProofHandler);
customerRouter.post('/:id/customer-signoff', bindCustomer, recoverSignoffBeforeQuota, loadPlan, signatureQuota, recordSignoffHandler);

module.exports = router;
module.exports.customerRouter = customerRouter;
