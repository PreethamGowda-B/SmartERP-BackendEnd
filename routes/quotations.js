'use strict';

const express = require('express');
const crypto = require('node:crypto');
const router = express.Router();
const { pool } = require('../db');
const { authenticateToken } = require('../middleware/authMiddleware');
const { loadPlan, checkPlanLimit } = require('../middleware/planMiddleware');
const { invalidateHttpCache } = require('../middleware/cache');

const STATES = ['draft', 'sent', 'approved', 'rejected', 'converted_to_job'];
const MAX_PAISE = 9999999999;

class WorkflowError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function authorizeSales(req, res, next) {
  res.set('Cache-Control', 'private, no-store');
  if (!['owner', 'admin', 'super_admin'].includes(req.user?.role)) {
    return res.status(403).json({ message: 'Company owner or administrator access required.' });
  }
  const companyId = req.user?.companyId || req.user?.company_id;
  if (!companyId) return res.status(401).json({ message: 'Company context is required.' });
  req.salesCompanyId = String(companyId);
  return next();
}

function ref(value, required = true) {
  if (!required && (value === null || value === undefined || value === '')) return null;
  if (typeof value !== 'string' && typeof value !== 'number') throw new WorkflowError(400, 'Invalid record identifier.');
  const s = String(value).trim();
  if (!s || s.length > 100) throw new WorkflowError(400, 'Invalid record identifier.');
  return s;
}

function titleValue(value) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 255) throw new WorkflowError(400, 'Quotation title must be 1–255 characters.');
  return value.trim();
}

function paise(value) {
  if (value === undefined || value === null || value === '') return 0;
  if (typeof value !== 'string' && typeof value !== 'number') throw new WorkflowError(400, 'Enter a valid non-negative amount with up to 2 decimal places.');
  const str = String(value).trim();
  if (!/^(?:0|[1-9]\d{0,7})(?:\.\d{1,2})?$/.test(str)) throw new WorkflowError(400, 'Enter a valid non-negative amount with up to 2 decimal places.');
  const [whole, fraction = ''] = str.split('.');
  const amount = Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
  if (amount > MAX_PAISE) throw new WorkflowError(400, 'Amount exceeds supported quotation limit.');
  return amount;
}

function decimal(value) {
  return String(Math.floor(value / 100)) + '.' + String(value % 100).padStart(2, '0');
}

function amounts(body, existing = {}) {
  const labor = paise(body.labor_amount ?? existing.labor_amount ?? 0);
  const spares = paise(body.spares_amount ?? existing.spares_amount ?? 0);
  const travel = paise(body.travel_amount ?? existing.travel_amount ?? 0);
  const total = labor + spares + travel;
  if (total > MAX_PAISE) throw new WorkflowError(400, 'Total exceeds supported quotation limit.');
  return [decimal(labor), decimal(spares), decimal(travel), decimal(total)];
}

function sendError(res, err) {
  if (err instanceof WorkflowError) return res.status(err.status).json({ success: false, message: err.message });
  if (err?.code === '42703' || err?.code === '42P01') return res.status(503).json({ success: false, message: 'Quotation workflow schema is not ready. Please contact your administrator.' });
  console.error('Quotation workflow failed:', err?.code || 'UNEXPECTED_ERROR');
  return res.status(500).json({ success: false, message: 'Quotation operation could not be completed. Please retry.' });
}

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

async function validateReferences(client, companyId, customerId, machineId) {
  const customer = await client.query(
    'SELECT id FROM customers WHERE company_id::text = $1 AND id::text = $2 AND is_deleted IS NOT TRUE FOR SHARE',
    [companyId, customerId]
  );
  if (!customer.rows.length) throw new WorkflowError(400, 'Active customer not found in your company.');
  if (machineId) {
    const machine = await client.query(
      'SELECT id FROM customer_machines WHERE company_id::text = $1 AND id::text = $2 AND customer_id::text = $3 FOR SHARE',
      [companyId, machineId, customerId]
    );
    if (!machine.rows.length) throw new WorkflowError(400, 'Machine does not belong to the selected customer.');
  }
}

async function readQuote(client, companyId, id, lock = false) {
  const found = await client.query('SELECT * FROM service_quotations WHERE company_id::text = $1 AND id::text = $2' + (lock ? ' FOR UPDATE' : ''), [companyId, id]);
  if (!found.rows.length) throw new WorkflowError(404, 'Quotation not found.');
  return found.rows[0];
}

async function readConvertedJob(client, companyId, quotation) {
  if (!quotation.job_id || quotation.status !== 'converted_to_job') throw new WorkflowError(409, 'Quotation has an inconsistent conversion record. Review it before retrying.');
  const found = await client.query('SELECT * FROM jobs WHERE company_id::text = $1 AND id::text = $2', [companyId, String(quotation.job_id)]);
  if (!found.rows.length) throw new WorkflowError(409, 'This quotation references a missing job. Review it before retrying.');
  return found.rows[0];
}

// Let completed retries return the existing job before checking available plan capacity.
async function recoverConvertedJob(req, res, next) {
  try {
    const q = await readQuote(pool, req.salesCompanyId, ref(req.params.id));
    if (q.status === 'converted_to_job' || q.job_id) {
      const job = await readConvertedJob(pool, req.salesCompanyId, q);
      return res.json({ success: true, alreadyConverted: true, message: 'Quotation has already been converted.', job });
    }
    if (!['sent', 'approved'].includes(q.status)) throw new WorkflowError(409, 'Only a shared or approved quotation can be converted.');
    return next();
  } catch (err) { return sendError(res, err); }
}

router.get('/', authenticateToken, authorizeSales, async (req, res) => {
  try {
    const { id, customer_id, status, q, page = '1', limit = '50' } = req.query;
    if (typeof page !== 'string' || !/^[1-9]\d{0,4}$/.test(page) || typeof limit !== 'string' || !/^[1-9]\d{0,2}$/.test(limit) ||
        (q !== undefined && (typeof q !== 'string' || q.length > 100)) || (status !== undefined && !STATES.includes(status))) {
      throw new WorkflowError(400, 'Invalid quotation filter.');
    }
    const size = Math.min(Number(limit), 100);
    const params = [req.salesCompanyId];
    let condition = 'q.company_id::text = $1';
    if (id !== undefined) { params.push(ref(id)); condition += ' AND q.id::text = $' + params.length; }
    if (customer_id !== undefined) { params.push(ref(customer_id)); condition += ' AND q.customer_id::text = $' + params.length; }
    if (status) { params.push(status); condition += ' AND q.status = $' + params.length; }
    if (q?.trim()) {
      params.push('%' + q.trim().replace(/[\\%_]/g, '\\$&') + '%');
      const p = '$' + params.length;
      condition += ' AND (q.title ILIKE ' + p + ' OR q.quotation_number ILIKE ' + p + ' OR c.name ILIKE ' + p + ')';
    }
    params.push(size + 1, (Number(page) - 1) * size);
    const sql = "SELECT q.id, q.company_id, q.quotation_number, q.customer_id, q.machine_id, q.title, q.labor_amount, q.spares_amount, q.travel_amount, q.total_amount, q.status, q.job_id, q.created_at, q.updated_at, q.version_number, q.sent_at, q.converted_at, c.name AS customer_name, m.machine_name, m.serial_number, m.controller_type, j.status AS job_status, j.state AS job_state, inv.id AS invoice_id, inv.invoice_number, inv.status AS invoice_status FROM service_quotations q " +
      "LEFT JOIN customers c ON c.id::text = q.customer_id::text AND c.company_id::text = q.company_id::text " +
      "LEFT JOIN customer_machines m ON m.id::text = q.machine_id::text AND m.company_id::text = q.company_id::text AND m.customer_id::text = q.customer_id::text " +
      "LEFT JOIN jobs j ON j.id::text = q.job_id::text AND j.company_id::text = q.company_id::text " +
      "LEFT JOIN LATERAL (SELECT i.id, i.invoice_number, i.status FROM invoices i WHERE i.job_id::text = j.id::text AND i.company_id::text = q.company_id::text AND i.is_latest = TRUE ORDER BY i.created_at DESC, i.id LIMIT 1) inv ON TRUE " +
      "WHERE " + condition + " ORDER BY q.created_at DESC, q.id LIMIT $" + (params.length - 1) + " OFFSET $" + params.length;
    const result = await pool.query(sql, params);
    return res.json({ success: true, quotations: result.rows.slice(0, size), page: Number(page), hasMore: result.rows.length > size });
  } catch (err) { return sendError(res, err); }
});

router.get('/:id/history', authenticateToken, authorizeSales, async (req, res) => {
  try {
    const q = await readQuote(pool, req.salesCompanyId, ref(req.params.id));
    return res.json({ success: true, quotation: q, history: q.revision_history || [] });
  } catch (err) { return sendError(res, err); }
});

router.post('/', authenticateToken, authorizeSales, async (req, res) => {
  try {
    const body = req.body || {};
    const customerId = ref(body.customer_id);
    const machineId = ref(body.machine_id, false);
    const title = titleValue(body.title);
    const values = amounts(body);
    const requestId = body.client_request_id == null ? null : ref(body.client_request_id);
    if (requestId && !/^[a-zA-Z0-9_-]{16,100}$/.test(requestId)) throw new WorkflowError(400, 'Invalid quotation creation request ID.');
    const fingerprint = crypto.createHash('sha256').update(JSON.stringify([customerId, machineId, title, ...values])).digest('hex');
    async function lookupReplay(client) {
      if (!requestId) return null;
      const result = await client.query('SELECT * FROM service_quotations WHERE company_id::text=$1 AND client_request_id=$2', [req.salesCompanyId, requestId]);
      const existing = result.rows[0];
      if (!existing) return null;
      if (existing.create_fingerprint !== fingerprint) throw new WorkflowError(409, 'This creation request was already used for different quotation details. Review the existing record.');
      return existing;
    }
    const quotationNumber = 'QT-' + new Date().toISOString().slice(0, 10).replace(/-/g, '') + '-' + crypto.randomBytes(6).toString('hex').toUpperCase();
    const quotation = await transaction(async client => {
      const previous = await lookupReplay(client);
      if (previous) return { row: previous, replay: true };
      await validateReferences(client, req.salesCompanyId, customerId, machineId);
      const result = await client.query(
        "INSERT INTO service_quotations (company_id, quotation_number, customer_id, machine_id, title, labor_amount, spares_amount, travel_amount, total_amount, status, version_number, revision_history,client_request_id,create_fingerprint) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'draft',1,'[]'::jsonb,$10,$11) ON CONFLICT (company_id,client_request_id) WHERE client_request_id IS NOT NULL DO NOTHING RETURNING *",
        [req.salesCompanyId, quotationNumber, customerId, machineId, title, ...values, requestId, fingerprint]
      );
      if (result.rows[0]) return { row: result.rows[0], replay: false };
      const repeated = await lookupReplay(client);
      if (!repeated) throw new WorkflowError(409, "Quotation creation could not be confirmed.");
      return { row: repeated, replay: true };
    });
    return res.status(quotation.replay ? 200 : 201).json({ success: true, quotation: quotation.row, replayed: quotation.replay });
  } catch (err) { return sendError(res, err); }
});

router.post('/:id/revise', authenticateToken, authorizeSales, async (req, res) => {
  try {
    const id = ref(req.params.id);
    const body = req.body || {};
    const note = body.revision_notes;
    if (note !== undefined && (typeof note !== 'string' || note.length > 500)) throw new WorkflowError(400, 'Revision notes must be at most 500 characters.');
    const quotation = await transaction(async client => {
      const old = await readQuote(client, req.salesCompanyId, id, true);
      if (old.job_id || !['draft','sent','rejected'].includes(old.status)) throw new WorkflowError(409, 'Approved or converted quotations cannot be revised.');
      if (body.expected_version !== undefined && Number(body.expected_version) !== Number(old.version_number)) throw new WorkflowError(409, 'Quotation was revised elsewhere. Reload before editing.');
      if (!Number.isInteger(Number(old.version_number)) || Number(old.version_number) >= 100) throw new WorkflowError(409, 'Quotation revision limit reached.');
      const title = body.title === undefined ? old.title : titleValue(body.title);
      const values = amounts(body, old);
      const history = { version_number: old.version_number, title: old.title, labor_amount: old.labor_amount, spares_amount: old.spares_amount, travel_amount: old.travel_amount, total_amount: old.total_amount, status: old.status, sent_at: old.sent_at, revised_at: new Date().toISOString(), revised_by: String(req.user.id || req.user.userId || ''), revision_notes: note?.trim() || null };
      const result = await client.query(
        "UPDATE service_quotations SET title=$1,labor_amount=$2,spares_amount=$3,travel_amount=$4,total_amount=$5,status='draft',sent_at=NULL,version_number=version_number+1,revision_history=revision_history || $6::jsonb,updated_at=NOW() WHERE company_id::text=$7 AND id::text=$8 RETURNING *",
        [title, ...values, JSON.stringify([history]), req.salesCompanyId, id]
      );
      return result.rows[0];
    });
    return res.json({ success: true, quotation, message: 'Revision saved as a new draft. Share it before recording approval.' });
  } catch (err) { return sendError(res, err); }
});

function transition(to, from) {
  return async (req, res) => {
    try {
      const id = ref(req.params.id);
      const row = await transaction(async client => {
        const quote = await readQuote(client, req.salesCompanyId, id, true);
        if (quote.job_id) throw new WorkflowError(409, 'Converted quotation cannot be changed.');
        if (req.body?.expected_version !== undefined && Number(req.body.expected_version) !== Number(quote.version_number)) throw new WorkflowError(409, 'Quotation was revised elsewhere. Reload before continuing.');
        if (quote.status === to) return quote;
        if (!from.includes(quote.status)) throw new WorkflowError(409, 'This quotation cannot move to that state.');
        const result = await client.query(
          "UPDATE service_quotations SET status=$1, sent_at=CASE WHEN $1='sent' THEN NOW() ELSE sent_at END,updated_at=NOW() WHERE company_id::text=$2 AND id::text=$3 RETURNING *",
          [to, req.salesCompanyId, id]
        );
        return result.rows[0];
      });
      return res.json({ success: true, quotation: row });
    } catch (err) { return sendError(res, err); }
  };
}

router.post('/:id/mark-sent', authenticateToken, authorizeSales, transition('sent', ['draft']));
router.post('/:id/reject', authenticateToken, authorizeSales, transition('rejected', ['sent']));

router.post('/:id/approve', authenticateToken, authorizeSales, recoverConvertedJob, loadPlan, checkPlanLimit('job'), async (req, res) => {
  try {
    const id = ref(req.params.id);
    const companyId = req.salesCompanyId;
    const actorId = ref(req.user.id || req.user.userId);
    const converted = await transaction(async client => {
      const q = await readQuote(client, companyId, id, true);
      if (q.job_id || q.status === 'converted_to_job') return { job: await readConvertedJob(client, companyId, q), alreadyConverted: true };
      if (!['sent','approved'].includes(q.status)) throw new WorkflowError(409, 'Only a shared or approved quotation can be converted.');
      if (req.body?.expected_version !== undefined && Number(req.body.expected_version) !== Number(q.version_number)) throw new WorkflowError(409, 'Quotation was revised elsewhere. Reload and confirm the current version.');
      await validateReferences(client, companyId, String(q.customer_id), q.machine_id ? String(q.machine_id) : null);
      const [labor, spares, travel, total] = amounts({}, q);
      if (paise(q.total_amount) !== paise(total)) throw new WorkflowError(409, 'Quotation total is inconsistent. Review the estimate before approving.');
      const description = 'Service approved from quotation ' + q.quotation_number + ' (version ' + q.version_number + ').';
      const data = { quotation_id: q.id, quotation_number: q.quotation_number, quotation_version: q.version_number };
      const result = await client.query(
        "INSERT INTO jobs (title,description,customer_id,company_id,machine_id,service_type,priority,status,employee_status,state,source,created_by,owner_id,visible_to_all,data,estimated_cost,approval_status,approved_at) VALUES ($1,$2,$3,$4,$5,'general','medium','open','pending','open','owner',$6,$7,FALSE,$8::jsonb,$9,'approved',NOW()) RETURNING *",
        [q.title, description, q.customer_id, q.company_id, q.machine_id, actorId, req.user.role === 'owner' ? actorId : null, JSON.stringify(data), total]
      );
      const job = result.rows[0];
      const update = await client.query("UPDATE service_quotations SET status='converted_to_job',job_id=$1,converted_at=NOW(),updated_at=NOW() WHERE company_id::text=$2 AND id::text=$3 AND job_id IS NULL RETURNING id", [String(job.id), companyId, id]);
      if (!update.rows.length) throw new WorkflowError(409, 'Quotation changed during conversion. Please retry.');
      return { job, alreadyConverted: false };
    });
    try { invalidateHttpCache(companyId); } catch (_) {}
    return res.json({ success: true, ...converted, message: converted.alreadyConverted ? 'Quotation has already been converted.' : 'Approval recorded and service job created.' });
  } catch (err) { return sendError(res, err); }
});

module.exports = router;
