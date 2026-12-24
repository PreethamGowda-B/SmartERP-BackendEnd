/**
 * routes/customers.js
 *
 * REST Endpoints for Company Customer Management (Staff & Owner context).
 * Exposes /api/customers and /api/v1/customers for tenant quotations, remote support,
 * customer directories, and dropdown selection.
 */

'use strict';

const express = require('express');
const router = express.Router();
const logger = require("../utils/logger");
const { pool } = require('../db');
const { authenticateToken } = require('../middleware/authMiddleware');

router.use(authenticateToken);

/**
 * GET /api/customers
 * Returns all active customers for the authenticated tenant company.
 * Query params:
 *   - q: text filter across name, email, phone
 *   - limit: maximum rows (default 100, max 500)
 */
router.get('/', async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  if (!['owner', 'admin', 'hr', 'super_admin'].includes(req.user?.role)) {
    return res.status(403).json({ success: false, error: 'Authorized staff access required.' });
  }
  try {
    const companyId = req.user.companyId || req.user.company_id;
    if (!companyId) {
      return res.status(401).json({ success: false, error: 'Company context is required.' });
    }

    const { q, limit = 100 } = req.query;
    if (q !== undefined && (typeof q !== "string" || q.length > 100)) return res.status(400).json({ success: false, error: "Invalid customer search." });
    const maxLimit = Math.min(Math.max(parseInt(limit, 10) || 100, 1), 500);

    let query = `
      SELECT id, name, email, phone, company_id, created_at
      FROM customers
      WHERE company_id::text = $1::text
        AND (is_deleted IS NOT TRUE)
    `;
    const params = [String(companyId)];

    if (q && String(q).trim()) {
      params.push('%' + q.trim().replace(/[\\%_]/g, '\\$&') + '%');
      query += ` AND (name ILIKE $${params.length} OR email ILIKE $${params.length} OR phone ILIKE $${params.length})`;
    }

    query += ` ORDER BY name ASC LIMIT $${params.length + 1}`;
    params.push(maxLimit);

    const result = await pool.query(query, params);

    return res.json({
      success: true,
      customers: result.rows,
      total: result.rowCount,
    });
  } catch (err) {
    console.error('GET /api/customers error:', err.message);
    return res.status(500).json({ success: false, error: "Customer data unavailable." });
  }
});

// Owner customer directory: bound page sizes and return honest pagination.
router.get('/directory', async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  if (!['owner', 'admin'].includes(req.user?.role)) {
    return res.status(403).json({ success: false, error: 'Owner or administrator access required.' });
  }
  const companyId = req.user?.companyId || req.user?.company_id;
  if (!companyId) return res.status(401).json({ success: false, error: 'Company context is required.' });

  const { q = '', id, page = '1' } = req.query;
  if (typeof q !== 'string' || q.length > 100 ||
      (id !== undefined && (typeof id !== 'string' || id.length > 100)) ||
      typeof page !== 'string' || !/^[1-9]\d{0,4}$/.test(page)) {
    return res.status(400).json({ success: false, error: 'Invalid directory filter.' });
  }

  const pageNumber = Number(page);
  const pageSize = 25;
  const params = [String(companyId)];
  let where = 'company_id::text = $1 AND is_deleted IS NOT TRUE';
  if (id) {
    params.push(id);
    where += ' AND id::text = $' + params.length;
  } else if (q.trim()) {
    params.push('%' + q.trim().replace(/[\\%_]/g, '\\$&') + '%');
    const param = '$' + params.length;
    where += ' AND (name ILIKE ' + param + ' OR email ILIKE ' + param + ' OR phone ILIKE ' + param + ')';
  }
  params.push(pageSize + 1, (pageNumber - 1) * pageSize);
  const limit = '$' + (params.length - 1);
  const offset = '$' + params.length;
  try {
    const result = await pool.query(
      'SELECT id, name, email, phone, created_at FROM customers WHERE ' + where +
      ' ORDER BY name, id LIMIT ' + limit + ' OFFSET ' + offset, params
    );
    return res.json({ success: true, customers: result.rows.slice(0, pageSize), page: pageNumber, hasMore: result.rows.length > pageSize });
  } catch (err) {
    console.error('Customer directory query failed:', err?.code || 'QUERY_FAILED');
    return res.status(500).json({ success: false, error: 'Customer directory unavailable.' });
  }
});


/**
 * GET /api/customers/:id
 * Retrieves a single customer by ID within the authenticated tenant.
 */
router.get('/:id', async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  if (!['owner', 'admin', 'hr', 'super_admin'].includes(req.user?.role)) {
    return res.status(403).json({ success: false, error: 'Authorized staff access required.' });
  }
  try {
    const companyId = req.user.companyId || req.user.company_id;
    if (!companyId) return res.status(401).json({ success: false, error: "Company context is required." });
    const { id } = req.params;

    const result = await pool.query(
      `SELECT id, name, email, phone, company_id, created_at
       FROM customers
       WHERE id::text = $1::text
         AND company_id::text = $2::text
         AND (is_deleted IS NOT TRUE)
       LIMIT 1`,
      [String(id), String(companyId)]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Customer not found.' });
    }

    return res.json({ success: true, customer: result.rows[0] });
  } catch (err) {
    console.error('GET /api/customers/:id error:', err.message);
    return res.status(500).json({ success: false, error: "Customer data unavailable." });
  }
});

/**
 * POST /api/customers
 * Creates a new customer record under the authenticated tenant company.
 */
router.post('/', async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  if (!['owner', 'admin'].includes(req.user?.role)) {
    return res.status(403).json({ success: false, error: 'Only company owners or administrators may create customers.' });
  }
  const companyId = req.user?.companyId || req.user?.company_id;
  if (!companyId) return res.status(401).json({ success: false, error: 'Company context is required.' });

  const { name, email, phone } = req.body || {};
  if (typeof name !== 'string' || !name.trim() || name.trim().length > 255 ||
      (email !== undefined && email !== null && typeof email !== 'string') ||
      (phone !== undefined && phone !== null && typeof phone !== 'string')) {
    return res.status(400).json({ success: false, error: 'Enter a valid customer name and contact information.' });
  }
  const cleanedEmail = String(email || '').trim().toLowerCase();
  const cleanedPhone = String(phone || '').trim();
  if (cleanedEmail && (cleanedEmail.length > 255 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanedEmail) || cleanedEmail.endsWith('@direct.local'))) {
    return res.status(400).json({ success: false, error: 'Enter a valid email address, or leave it blank.' });
  }
  if (cleanedPhone && (!/^[+0-9() -]{7,35}$/.test(cleanedPhone) || cleanedPhone.replace(/\D/g, '').length < 7 || cleanedPhone.replace(/\D/g, '').length > 15)) {
    return res.status(400).json({ success: false, error: 'Enter a valid phone number, or leave it blank.' });
  }
  // Existing customer schema requires a globally unique non-null email. Internal
  // placeholders are not sign-in credentials or deliverable customer addresses.
  const emailVal = cleanedEmail || 'client_' + require('node:crypto').randomUUID() + '@direct.local';
  try {
    const result = await pool.query(
      'INSERT INTO customers (company_id,name,email,phone) VALUES ($1,$2,$3,$4) RETURNING id,name,email,phone,company_id,created_at',
      [companyId, name.trim(), emailVal, cleanedPhone || null]
    );
    const row = result.rows[0];
    try { logger.business('CUSTOMER_CREATED', { customerId: row.id, companyId }); } catch (_) {}
    return res.status(201).json({ success: true, customer: { ...row, email: cleanedEmail || null } });
  } catch (err) {
    // Do not disclose whether an address is registered to a different tenant.
    if (err?.code === '23505') return res.status(409).json({ success: false, error: 'Customer could not be created with these details. Check your existing records or use another contact address.' });
    console.error('Customer creation failed:', err?.code || 'QUERY_FAILED');
    return res.status(500).json({ success: false, error: 'Customer creation unavailable.' });
  }
});

module.exports = router;
