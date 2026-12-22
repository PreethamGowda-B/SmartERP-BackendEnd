const express = require('express');
const crypto = require('crypto');
const router = express.Router();
const logger = require("../utils/logger");
const bcrypt = require('bcrypt');
const { body, validationResult } = require('express-validator');
const { pool } = require('../db');

const { authenticateToken } = require('../middleware/authMiddleware');

async function mapRowToEmployee(row) {
  // Use actual name from database if available, otherwise derive from email
  let name = row.name;
  if (!name) {
    const email = row.email || '';
    const local = email.split('@')[0] || '';
    name = local.replace('.', ' ').replace('_', ' ');
    name = name.charAt(0).toUpperCase() + name.slice(1);
  }
  return {
    id: row.id,
    name: name,
    email: row.email,
    phone: row.phone || '',
    position: row.position || 'Employee',
    status: row.is_active === false ? 'inactive' : 'active',
    currentJob: null,
    hoursThisWeek: 0,
    location: row.location || 'Unassigned',
    avatar: '/placeholder-user.jpg',
    created_at: row.created_at || null,
    department: row.department || null,
    is_active: row.is_active !== false,
    role: row.role || 'employee',
    rating: row.rating ? parseFloat(row.rating) : null,
    review_count: row.review_count ? parseInt(row.review_count) : 0,
  };
}

// ─── GET /api/employees/debug — raw user count for this company ──────────────
// Owner-only: basic employee count check (no internal DB/RLS details exposed)
router.get('/debug', authenticateToken, async (req, res) => {
  const companyId = req.user?.companyId;
  const role = req.user?.role;
  if (role !== 'owner' && role !== 'admin') {
    return res.status(403).json({ message: 'Access denied' });
  }
  try {
    const r1 = await pool.query(
      `SELECT COUNT(*) as total, array_agg(role) as roles FROM users WHERE company_id = $1 AND (is_deleted IS NULL OR is_deleted = FALSE)`,
      [companyId]
    );
    res.json({ companyId, userCount: r1.rows[0]?.total, roles: r1.rows[0]?.roles });
  } catch (err) {
    res.status(500).json({ error: 'Server error' });
  }
});

// ─── GET /api/employees ─────────────────────────────────────────────────────
router.get('/', authenticateToken, async (req, res) => {
  try {
    const companyId = req.user?.companyId;
    if (!companyId) {
      return res.status(400).json({ message: 'No company associated with your account' });
    }

    const result = await pool.query(
      `SELECT u.id, u.name, u.email, u.role, u.created_at,
              p.phone, p.position, p.department, p.hire_date, p.is_active,
              p.created_at AS profile_created_at,
              ROUND(AVG(r.rating)::numeric, 1) AS rating,
              COUNT(r.id)::int AS review_count
       FROM users u
       LEFT JOIN employee_profiles p ON u.id = p.user_id
       LEFT JOIN job_reviews r ON r.employee_id = u.id
       WHERE u.company_id = $1
         AND u.role != 'owner'
         AND u.role != 'admin'
         AND (u.is_deleted IS NULL OR u.is_deleted = FALSE)
       GROUP BY u.id, u.name, u.email, u.role, u.created_at,
                p.phone, p.position, p.department, p.hire_date, p.is_active, p.created_at
       ORDER BY u.created_at DESC NULLS LAST`,
      [companyId]
    );
    const employees = await Promise.all(result.rows.map(mapRowToEmployee));
    console.log(`✅ [GET /employees] returning ${employees.length} employees`);
    res.json(employees);
  } catch (err) {
    console.error('Error fetching employees:', err);
    res.status(500).json({ message: 'Server error fetching employees' });
  }
});

const { loadPlan, checkPlanLimit } = require('../middleware/planMiddleware');

// ─── POST /api/employees ────────────────────────────────────────────────────
router.post('/', authenticateToken, loadPlan, checkPlanLimit('employee'), [
  body('email').isEmail().withMessage('Valid email is required').normalizeEmail(),
  body('name').trim().notEmpty().withMessage('Name is required').escape(),
  body('password').optional({ checkFalsy: true }).isString(),
  body('position').optional({ checkFalsy: true }).trim().escape(),
  body('phone').optional({ checkFalsy: true }).isMobilePhone().withMessage('Invalid phone number').escape()
], async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({ message: "Validation failed", errors: errors.array() });
  }

  // Role guard — only owners, admins, and HR can create employees
  const role = req.user?.role;
  if (role !== 'owner' && role !== 'admin' && role !== 'hr') {
    return res.status(403).json({ message: 'Only owners or HR can create employees' });
  }

  const { email, password, position, phone, name } = req.body;
  if (!email) return res.status(400).json({ message: 'Email is required' });
  if (!name) return res.status(400).json({ message: 'Name is required' });

  // Auto-generate a cryptographically secure random password if not provided
  const pwd = password || crypto.randomBytes(18).toString('base64url');

  try {
    // Check for duplicate email
    const existing = await pool.query('SELECT id FROM users WHERE email = $1', [email]);
    if (existing.rows.length > 0) {
      return res.status(409).json({ message: 'An account with this email already exists' });
    }

    const companyId = req.user?.companyId;
    const companyCode = req.user?.companyCode || null;

    if (!companyId) {
      return res.status(400).json({ message: 'No company associated with your account' });
    }

    const hash = await bcrypt.hash(pwd, 10);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const insertUser = await client.query(
        'INSERT INTO users (name, email, password_hash, role, company_id, company_code) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id, name, email',
        [name, email, hash, 'employee', companyId, companyCode]
      );
      const userId = insertUser.rows[0].id;
      await client.query(
        'INSERT INTO employee_profiles (user_id, phone, position, company_id) VALUES ($1, $2, $3, $4)',
        [userId, phone || null, position || null, companyId]
      );
      await client.query('COMMIT');

      // 📣 Push Notification: Notify owner that a new employee was added
      const { notifyEmployeeAdded } = require('../services/smartNotificationService');
      const ownerId = req.user.userId || req.user.id;
      notifyEmployeeAdded(ownerId, companyId, name).catch(e => console.error('Push Error:', e.message));

      const employee = await mapRowToEmployee({ id: userId, name, email, phone, position, is_active: true });
      logger.business("EMPLOYEE_CREATED", { employeeId: userId, companyId, createdBy: req.user.id });
      res.status(201).json(employee);
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    console.error('Error creating employee:', err);
    res.status(500).json({ message: 'Server error creating employee' });
  }
});

// ─── PATCH /api/employees/:id ────────────────────────────────────────────────
// Update employee department, position, and account status
router.patch('/:id', authenticateToken, [
  body('department').optional({ checkFalsy: true }).trim().escape(),
  body('position').optional({ checkFalsy: true }).trim().escape(),
  body('role').optional({ checkFalsy: true }).isIn(['employee', 'hr', 'owner']).withMessage('Invalid role'),
  body('is_active').optional().isBoolean().withMessage('is_active must be a boolean')
], async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({ message: "Validation failed", errors: errors.array() });
  }

  // Only owners / admins can update employees
  // Only owners / admins / HR can update employees
  const role = req.user?.role;
  if (role !== 'owner' && role !== 'admin' && role !== 'hr') {
    return res.status(403).json({ message: 'Only owners or HR can update employees' });
  }

  const employeeId = req.params.id;
  if (!employeeId) {
    return res.status(400).json({ message: 'Invalid employee ID' });
  }

  const { department, position, is_active, role: newRole } = req.body;

  try {
    // Verify employee exists, belongs to same company, and is not an owner/admin
    const companyId = req.user?.companyId;
    const target = await pool.query('SELECT id, role, company_id FROM users WHERE id = $1', [employeeId]);
    if (target.rows.length === 0) {
      return res.status(404).json({ message: 'Employee not found' });
    }
    if (target.rows[0].role === 'owner' || target.rows[0].role === 'admin') {
      return res.status(403).json({ message: 'Cannot update an owner or admin account' });
    }
    if (String(target.rows[0].company_id) !== String(companyId)) {
      return res.status(403).json({ message: 'Access denied: employee does not belong to your company' });
    }

    const canChangeRole = role === 'owner' || role === 'admin';
    const isChangingRole = newRole !== undefined && newRole !== target.rows[0].role;
    if (isChangingRole && !canChangeRole) {
      return res.status(403).json({ message: 'Only owners or admins can change user roles' });
    }

    // Build update query dynamically based on provided fields
    const updates = [];
    const values = [];
    let paramIndex = 1;

    if (department !== undefined) {
      updates.push(`department = $${paramIndex}`);
      values.push(department);
      paramIndex++;
    }

    if (position !== undefined) {
      updates.push(`position = $${paramIndex}`);
      values.push(position);
      paramIndex++;
    }

    if (is_active !== undefined) {
      updates.push(`is_active = $${paramIndex}`);
      values.push(is_active);
      paramIndex++;
    }

    if (updates.length === 0 && !isChangingRole) {
      return res.status(400).json({ message: 'No fields to update' });
    }

    // Update both tables in a transaction
    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      // 1. Update users table if role is changing (owner/admin only)
      if (isChangingRole && canChangeRole) {
        await client.query(
          'UPDATE users SET role = $1 WHERE id = $2 AND company_id = $3',
          [newRole, employeeId, companyId]
        );
      }

      // 2. Update employee_profiles if profile fields are provided
      if (updates.length > 0) {
        values.push(employeeId, companyId);
        const updateProfileQuery = `
          UPDATE employee_profiles 
          SET ${updates.join(', ')}
          WHERE user_id = $${paramIndex} AND company_id = $${paramIndex + 1}
        `;
        await client.query(updateProfileQuery, values);
      }

      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }

    // Fetch updated employee data
    const result = await pool.query(
      `SELECT u.id, u.name, u.email, u.role, u.created_at, p.phone, p.position, p.department, p.hire_date, p.is_active, p.created_at AS profile_created_at
       FROM users u
       LEFT JOIN employee_profiles p ON u.id = p.user_id
       WHERE u.id = $1`,
      [employeeId]
    );

    const employee = await mapRowToEmployee(result.rows[0]);
    res.json(employee);
  } catch (err) {
    console.error('Error updating employee:', err);
    res.status(500).json({ message: 'Server error updating employee' });
  }
});

// ─── DELETE /api/employees/:id ──────────────────────────────────────────────
router.delete('/:id', authenticateToken, async (req, res) => {
  // Only owners / admins can delete employees
  const role = req.user?.role;
  if (role !== 'owner' && role !== 'admin') {
    return res.status(403).json({ message: 'Only owners can delete employees' });
  }

  const employeeId = req.params.id;
  if (!employeeId) {
    return res.status(400).json({ message: 'Invalid employee ID' });
  }

  // Prevent deleting yourself
  if (employeeId === req.user.id || employeeId === req.user.userId) {
    return res.status(400).json({ message: 'You cannot delete your own account' });
  }

  try {
    // Confirm the target user exists, belongs to same company, and is not an owner/admin
    const companyId = req.user?.companyId;
    const target = await pool.query('SELECT id, role, company_id FROM users WHERE id = $1', [employeeId]);
    if (target.rows.length === 0) {
      return res.status(404).json({ message: 'Employee not found' });
    }
    if (target.rows[0].role === 'owner' || target.rows[0].role === 'admin') {
      return res.status(403).json({ message: 'Cannot delete an owner or admin account' });
    }
    if (String(target.rows[0].company_id) !== String(companyId)) {
      return res.status(403).json({ message: 'Access denied: employee does not belong to your company' });
    }

    // employee_profiles has ON DELETE CASCADE, so deleting from users removes the profile too.
    // Also clean up any refresh tokens for this user.
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('DELETE FROM refresh_tokens WHERE user_id = $1', [employeeId]);
      await client.query('DELETE FROM users WHERE id = $1', [employeeId]);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }

    res.status(200).json({ message: 'Employee deleted successfully' });
  } catch (err) {
    console.error('Error deleting employee:', err);
    res.status(500).json({ message: 'Server error deleting employee' });
  }
});

// ─── GET /api/employees/:id/performance ────────────────────────────────────
// Fetch average rating and customer review history for an employee
router.get('/:id/performance', authenticateToken, async (req, res) => {
  try {
    const { id } = req.params;
    const companyId = req.user.companyId;
    const requesterId = req.user.userId || req.user.id;
    const isPrivileged = ['owner', 'admin', 'hr', 'super_admin'].includes(req.user.role);

    if (!isPrivileged && String(requesterId) !== String(id)) {
      return res.status(403).json({ message: 'Access denied' });
    }

    const empCheck = await pool.query(
      'SELECT id FROM users WHERE id = $1 AND company_id = $2',
      [id, companyId]
    );
    if (empCheck.rows.length === 0) {
      return res.status(404).json({ message: 'Employee not found' });
    }

    const [avgResult, reviewsResult] = await Promise.all([
      pool.query(
        `SELECT ROUND(AVG(r.rating)::numeric, 1) as average_rating,
                COUNT(r.id)::int as total_reviews
         FROM job_reviews r
         JOIN users u ON r.employee_id = u.id
         WHERE r.employee_id = $1 AND u.company_id = $2`,
        [id, companyId]
      ),
      pool.query(
        `SELECT r.*, j.title as job_title, c.name as customer_name
         FROM job_reviews r
         JOIN users u ON r.employee_id = u.id
         LEFT JOIN jobs j ON r.job_id = j.id AND j.company_id = $2
         LEFT JOIN customers c ON r.customer_id = c.id AND c.company_id = $2
         WHERE r.employee_id = $1 AND u.company_id = $2
         ORDER BY r.created_at DESC`,
        [id, companyId]
      )
    ]);

    res.json({
      average_rating: parseFloat(avgResult.rows[0]?.average_rating || 0),
      total_reviews: parseInt(avgResult.rows[0]?.total_reviews || 0),
      reviews: reviewsResult.rows
    });
  } catch (err) {
    console.error('Error fetching employee performance reviews:', err);
    res.status(500).json({ message: 'Server error fetching performance data' });
  }
});

module.exports = router;
