const express = require('express');
const router = express.Router();
const { pool } = require('../db');
const { authenticateToken } = require('../middleware/authMiddleware');
const { rateLimit } = require('express-rate-limit');
const searchLimiter = rateLimit({
  windowMs: 60_000, limit: 60, standardHeaders: 'draft-8', legacyHeaders: false,
  keyGenerator: req => JSON.stringify([req.user?.companyId || req.user?.company_id, req.user?.id || req.user?.userId]),
  message: { success: false, message: 'Too many searches. Please wait a moment.' },
});

const queries = [
  ['machine', "SELECT id::text, machine_name AS title, serial_number AS subtitle FROM customer_machines WHERE company_id::text = $1 AND (machine_name ILIKE $2 OR serial_number ILIKE $2 OR make ILIKE $2 OR model ILIKE $2 OR controller_type ILIKE $2) ORDER BY machine_name, id LIMIT 5"],
  ['job', "SELECT id::text, title, status AS subtitle FROM jobs WHERE company_id::text = $1 AND (source IS NULL OR source != 'customer' OR approval_status = 'approved') AND (title ILIKE $2 OR alarm_code ILIKE $2 OR description ILIKE $2) ORDER BY created_at DESC, id LIMIT 5"],
  ['quotation', "SELECT id::text, title, quotation_number AS subtitle FROM service_quotations WHERE company_id::text = $1 AND (title ILIKE $2 OR quotation_number ILIKE $2) ORDER BY created_at DESC, id LIMIT 5"],
  ['customer', "SELECT id::text, name AS title, CASE WHEN email LIKE '%@direct.local' THEN NULL ELSE email END AS subtitle FROM customers WHERE company_id::text = $1 AND is_deleted IS NOT TRUE AND (name ILIKE $2 OR email ILIKE $2 OR phone ILIKE $2) ORDER BY name, id LIMIT 5"],
  ['employee', "SELECT id::text, COALESCE(NULLIF(name, ''), email) AS title, role AS subtitle FROM users WHERE company_id::text = $1 AND role IN ('employee', 'hr') AND is_deleted IS NOT TRUE AND (name ILIKE $2 OR email ILIKE $2) ORDER BY name, id LIMIT 5"],
  ['invoice', "SELECT id::text, invoice_number AS title, customer_name AS subtitle FROM invoices WHERE company_id::text = $1 AND is_latest = TRUE AND (invoice_number ILIKE $2 OR customer_name ILIKE $2) ORDER BY created_at DESC, id LIMIT 5"],
];

function resultUrl(category, id) {
  const encoded = encodeURIComponent(id);
  switch (category) {
    case 'machine': return '/owner/machines/' + encoded;
    case 'job': return '/owner/jobs/' + encoded;
    case 'customer': return '/owner/customers?id=' + encoded;
    case 'employee': return '/owner/employees?employee=' + encoded;
    case 'invoice': return '/owner/finance/invoices?tab=invoices&invoice=' + encoded;
    case 'quotation': return '/owner/quotations?quotation=' + encoded;
    default: return null;
  }
}

router.get('/global', authenticateToken, searchLimiter, async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  const companyId = req.user?.companyId || req.user?.company_id;
  if (!['owner', 'admin'].includes(req.user?.role)) {
    return res.status(403).json({ success: false, message: 'Owner or administrator access required.' });
  }
  if (!companyId) return res.status(401).json({ success: false, message: 'Company context is required.' });

  const q = req.query.q;
  if (q !== undefined && (typeof q !== 'string' || q.length > 100)) {
    return res.status(400).json({ success: false, message: 'Search must be at most 100 characters.' });
  }
  const term = (q || '').trim();
  if (term.length < 2) return res.json({ success: true, results: [], unavailable: [] });

  // Treat user-entered wildcard characters as literal text.
  const pattern = '%' + term.replace(/[\\%_]/g, '\\$&') + '%';
  const results = [];
  const unavailable = [];
  // Limit concurrent database acquisitions per request; independent optional
  // modules can fail without reporting a false "no results" for those modules.
  for (let start = 0; start < queries.length; start += 3) {
    const batch = queries.slice(start, start + 3);
    const settled = await Promise.allSettled(batch.map(async ([, sql]) => pool.query(sql, [String(companyId), pattern])));
    settled.forEach((outcome, index) => {
      const category = batch[index][0];
      if (outcome.status === 'rejected') {
        unavailable.push(category);
        console.warn('Enterprise search category unavailable:', category, outcome.reason?.code || 'QUERY_FAILED');
        return;
      }
      for (const row of outcome.value.rows) {
        results.push({ id: row.id, title: row.title, subtitle: row.subtitle, category, url: resultUrl(category, row.id) });
      }
    });
  }
  if (unavailable.length === queries.length) {
    return res.status(503).json({ success: false, message: 'Search temporarily unavailable.' });
  }
  return res.json({ success: true, results, unavailable });
});

module.exports = router;
