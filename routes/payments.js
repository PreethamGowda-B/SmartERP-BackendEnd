/**
 * routes/payments.js — HARDENED
 *
 * - Role guard: only owner/admin can record payments or view full list
 * - Multi-tenant: all queries scoped to company_id
 */
const express = require('express');
const router = express.Router();
const logger = require("../utils/logger");
const { pool } = require('../db');
const { authenticateToken } = require('../middleware/authMiddleware');
const PayrollValidationService = require('../services/payrollValidationService');

function requireOwnerOrAdmin(req, res, next) {
  if (!['owner', 'admin'].includes(req.user?.role)) {
    return res.status(403).json({ success: false, error: 'Only owners or admins can manage payments' });
  }
  next();
}

// Record a payment for a payroll entry — owner/admin only, company-scoped
router.post('/pay', authenticateToken, requireOwnerOrAdmin, async (req, res) => {
  const { payrollEntryId, method, reference } = req.body;
  const companyId = req.user.companyId;

  if (!payrollEntryId) {
    return res.status(400).json({ success: false, error: 'payrollEntryId is required' });
  }

  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');

    // Lock the payroll entry row inside the transaction to prevent concurrent duplicate payouts
    const entryCheck = await client.query(
      `SELECT pe.id, pe.status, p.payroll_month, p.payroll_year FROM payroll_entries pe
       JOIN payroll p ON p.id = pe.payroll_id
       WHERE pe.id = $1 AND p.company_id::text = $2
       FOR UPDATE OF pe`,
      [payrollEntryId, String(companyId)]
    );

    if (entryCheck.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ success: false, error: 'Payroll entry not found or access denied' });
    }

    const entry = entryCheck.rows[0];
    if (String(entry.status || '').toLowerCase() === 'paid') {
      await client.query('ROLLBACK');
      return res.status(409).json({ success: false, error: 'Payroll entry has already been paid.' });
    }

    const auditResult = await client.query(
      `SELECT id::text FROM payroll_validation_runs
        WHERE company_id::text = $1::text AND month = $2 AND year = $3
        ORDER BY created_at DESC, id DESC LIMIT 1`,
      [String(companyId), entry.payroll_month, entry.payroll_year]
    );
    if (!auditResult.rows.length) {
      await client.query('ROLLBACK');
      return res.status(409).json({ success: false, error: 'Payout blocked: run and approve the current payroll audit first.' });
    }
    const audit = await PayrollValidationService.getRunDetails({ companyId, runId: auditResult.rows[0].id });
    const criticalUnresolved = audit?.flags?.some((flag) => flag.severity === 'critical' && !flag.is_resolved);
    const checks = audit?.run?.check_results;
    const checksComplete = Array.isArray(checks) && checks.length === 7
      && checks.every((check) => !['unable_to_validate', 'not_applicable'].includes(check.status));
    if (!audit?.run?.is_approved || !['passed', 'needs_review', 'failed'].includes(audit.run.audit_status) || Number(audit.run.checks_executed) !== 7
      || !checksComplete || audit.run.is_stale || criticalUnresolved) {
      await client.query('ROLLBACK');
      return res.status(409).json({ success: false, error: 'Payout blocked: a current, complete audit with no unresolved critical findings is required.' });
    }

    const result = await client.query(
      'INSERT INTO payroll_payments (payroll_entry_id, paid_at, method, reference) VALUES ($1, NOW(), $2, $3) RETURNING *',
      [payrollEntryId, method || null, reference || null]
    );
    await client.query('UPDATE payroll_entries SET status = $1 WHERE id = $2', ['paid', payrollEntryId]);
    await client.query('COMMIT');

    logger.business("PAYMENT_RECEIVED", { payrollEntryId, companyId, paymentId: result.rows[0].id, method });
    res.json({ success: true, data: result.rows[0], error: null });
  } catch (err) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    console.error('payments POST /pay error:', err.message);
    res.status(500).json({ success: false, error: 'Server error' });
  } finally {
    if (client) client.release();
  }
});

// List payments — company-scoped
router.get('/list', authenticateToken, requireOwnerOrAdmin, async (req, res) => {
  const companyId = req.user.companyId;
  try {
    const result = await pool.query(
      `SELECT pp.*, pe.user_id AS employee_user_id
       FROM payroll_payments pp
       JOIN payroll_entries pe ON pp.payroll_entry_id = pe.id
       JOIN payroll p ON p.id = pe.payroll_id
       WHERE p.company_id::text = $1
       ORDER BY pp.paid_at DESC`,
      [String(companyId)]
    );
    res.json({ success: true, data: result.rows, error: null });
  } catch (err) {
    console.error('payments GET /list error:', err.message);
    res.status(500).json({ success: false, error: 'Server error' });
  }
});

module.exports = router;
