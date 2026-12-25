const express = require('express');
const router = express.Router();
const { pool } = require('../db');
const { authenticateToken } = require('../middleware/authMiddleware');
const { createNotification } = require('../utils/notificationHelpers');
const { sendPayrollReleasedEmail } = require('../services/emailNotificationService');
const { loadPlan } = require('../middleware/planMiddleware');
const { requireFeature } = require('../middleware/featureGuard');
const { checkPermission } = require('../middleware/rbac');

// ─── POST /api/payroll ───────────────────────────────────────────────────────
// Create new payroll record (Owner only, Basic+ plan)
router.post('/', authenticateToken, loadPlan, requireFeature('payroll'), checkPermission('payroll:write'), async (req, res) => {
  try {
    const { role, userId } = req.user;

    // Only owners can create payroll
    if (role !== 'owner' && role !== 'admin') {
      return res.status(403).json({ message: 'Only owners can create payroll records' });
    }

    const {
      employee_email,
      payroll_month,
      payroll_year,
      base_salary,
      extra_amount = 0,
      salary_increment = 0,
      deduction = 0,
      remarks = null
    } = req.body;

    // Validate required fields
    if (!employee_email || !payroll_month || !payroll_year || !base_salary) {
      return res.status(400).json({
        message: 'Missing required fields: employee_email, payroll_month, payroll_year, base_salary'
      });
    }

    // Validate numeric fields (safe addition)
    const _month = parseInt(payroll_month, 10);
    const _year = parseInt(payroll_year, 10);
    const _baseSalary = Number(base_salary);
    const _extraAmount = Number(extra_amount);
    const _salaryIncrement = Number(salary_increment);
    const _deduction = Number(deduction);
    if (isNaN(_month) || _month < 1 || _month > 12) {
      return res.status(400).json({ message: 'payroll_month must be between 1 and 12' });
    }
    if (isNaN(_year) || _year < 2000 || _year > 2100) {
      return res.status(400).json({ message: 'payroll_year must be a valid year' });
    }
    if (!Number.isFinite(_baseSalary) || _baseSalary < 0) {
      return res.status(400).json({ message: 'base_salary must be a non-negative finite number' });
    }
    if (!Number.isFinite(_extraAmount) || _extraAmount < 0 || !Number.isFinite(_salaryIncrement) || _salaryIncrement < 0 || !Number.isFinite(_deduction) || _deduction < 0) {
      return res.status(400).json({ message: 'extra_amount, salary_increment, and deduction must be non-negative finite numbers' });
    }

    // Validate employee exists within the same company (case-insensitive, trims, includes all non-owner company staff)
    const employeeResult = await pool.query(
      `SELECT id, name, email, role FROM users
       WHERE LOWER(TRIM(email)) = LOWER(TRIM($1)) 
         AND role IN ('employee','hr','admin') AND is_active = TRUE
         AND company_id::text = $2::text`,
      [employee_email, String(req.user.companyId)]
    );

    if (employeeResult.rows.length === 0) {
      return res.status(404).json({
        message: 'Employee not found with this email address in your company'
      });
    }

    const employee = employeeResult.rows[0];

    // ─── FETCH ATTENDANCE SUMMARY ────────────────────────────────────────────
    const attendanceResult = await pool.query(
      `SELECT 
        COUNT(*) FILTER (WHERE status = 'present') as present_days,
        COUNT(*) FILTER (WHERE status = 'absent') as absent_days,
        COUNT(*) FILTER (WHERE status = 'half_day') as half_days,
        COALESCE(SUM(working_hours), 0) as total_hours
       FROM attendance
       WHERE user_id::text = $1::text
         AND company_id::text = $2::text
         AND EXTRACT(MONTH FROM date) = $3
         AND EXTRACT(YEAR FROM date) = $4`,
      [String(employee.id), String(req.user.companyId), payroll_month, payroll_year]
    );

    const attendanceSummary = attendanceResult.rows[0] || {
      present_days: 0,
      absent_days: 0,
      half_days: 0,
      total_hours: 0
    };

    const presentDays = parseInt(attendanceSummary.present_days) || 0;
    const absentDays = parseInt(attendanceSummary.absent_days) || 0;
    const halfDays = parseInt(attendanceSummary.half_days) || 0;
    const totalHours = parseFloat(attendanceSummary.total_hours) || 0;

    // ✅ Total salary = base salary + extra + increment - deduction
    // Attendance data (presentDays, absentDays etc.) is stored for records only.
    // If the owner wants to deduct for absences, they should use the 'deduction' field explicitly.
    const total_salary = Math.max(0, _baseSalary + _extraAmount + _salaryIncrement - _deduction);

    console.log(`📊 Payroll for ${employee.email}: Present=${presentDays}, Absent=${absentDays}, Half=${halfDays}, Total Hours=${totalHours}`);
    console.log(`💰 Base: ${base_salary}, Extra: ${extra_amount}, Increment: ${salary_increment}, Deduction: ${deduction}, Total: ${total_salary.toFixed(2)}`);

    // Check if payroll already exists for this employee and period
    const existingPayroll = await pool.query(
      `SELECT id FROM payroll 
             WHERE employee_id = $1 AND payroll_month = $2 AND payroll_year = $3`,
      [employee.id, payroll_month, payroll_year]
    );

    if (existingPayroll.rows.length > 0) {
      return res.status(409).json({
        message: `Payroll already exists for ${employee_email} for ${payroll_month}/${payroll_year}`
      });
    }

    // Create payroll record with attendance data
    const result = await pool.query(
      `INSERT INTO payroll 
             (employee_email, employee_id, employee_name, payroll_month, payroll_year, 
              base_salary, extra_amount, salary_increment, deduction, total_salary, 
              present_days, absent_days, half_days, total_working_hours,
              remarks, created_by, company_id, created_at, updated_at) 
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, NOW(), NOW()) 
             RETURNING *`,
      [
        employee.email,
        employee.id,
        employee.name,
        payroll_month,
        payroll_year,
        base_salary,
        extra_amount,
        salary_increment,
        deduction,
        total_salary,
        presentDays,
        absentDays,
        halfDays,
        totalHours,
        remarks,
        userId,
        req.user.companyId || null
      ]
    );

    const payrollRecord = result.rows[0];

    // 📣 Push Notification: Notify owner of payroll creation
    const { notifyPayrollGenerated } = require('../services/smartNotificationService');
    notifyPayrollGenerated(userId, req.user.companyId || null, payrollRecord.id).catch(e => console.error('Push Error (Owner):', e.message));

    // Send notification to employee
    try {
      await createNotification({
        user_id: employee.id,
        company_id: req.user.companyId,
        type: 'payroll',
        idempotency_key: `payroll_created:${req.user.companyId}:${payrollRecord.id}:${employee.id}`,
        in_app_push_only: true,
        title: 'New Payroll Available',
        message: `Your payroll for ${payroll_month}/${payroll_year} has been processed. Total: ₹${total_salary.toFixed(2)}`,
        priority: 'high',
        data: {
          payroll_id: payrollRecord.id,
          month: payroll_month,
          year: payroll_year,
          total_salary,
          url: employee.role === 'hr' ? '/hr/payroll' : employee.role === 'admin' ? '/owner/payroll' : '/employee/payroll'
        }
      });

      // 📧 Email: Send payslip email to employee
      sendPayrollReleasedEmail({
        employeeEmail: employee.email,
        employeeName: employee.name,
        month: payroll_month,
        year: payroll_year,
        totalSalary: total_salary,
        presentDays: presentDays,
        deduction: deduction
      });
    } catch (notifErr) {
      console.error('❌ Failed to send payroll notification:', notifErr);
    }

    console.log(`✅ Payroll created for ${employee_email} - ${payroll_month}/${payroll_year}`);
    res.status(201).json(payrollRecord);
  } catch (err) {
    console.error('❌ Error creating payroll:', err);
    res.status(500).json({ message: 'Server error creating payroll' });
  }
});

// ─── GET /api/payroll ────────────────────────────────────────────────────────
// Get payroll records (Owner sees all, Employee sees only their own)
router.get('/', authenticateToken, loadPlan, requireFeature('payroll'), async (req, res) => {
  try {
    const { role, userId } = req.user;
    const { month, year, employee_email } = req.query;

    let query;
    let params;

    const baseSelect = `SELECT p.*, c.company_name, c.company_id AS company_code, c.address AS company_address, c.phone AS company_phone, c.contact_email AS company_email FROM payroll p LEFT JOIN companies c ON c.id::text = p.company_id::text`;

    if (role === 'owner' || role === 'admin' || role === 'hr') {
      // Owner, admin, and HR see generated payroll records for their company
      query = `${baseSelect} WHERE p.company_id = $1`;
      params = [req.user.companyId];

      // Add optional filters
      if (month) {
        params.push(month);
        query += ` AND p.payroll_month = $` + params.length;
      }
      if (year) {
        params.push(year);
        query += ` AND p.payroll_year = $` + params.length;
      }
      if (employee_email) {
        params.push(employee_email);
        query += ` AND p.employee_email = $` + params.length;
      }

      query += ` ORDER BY p.payroll_year DESC, p.payroll_month DESC, p.created_at DESC`;
    } else {
      // Employee sees only their own payroll (scoped to their company)
      query = `${baseSelect} WHERE p.employee_id = $1 AND p.company_id = $2`;
      params = [userId, req.user.companyId];

      // Add optional filters
      if (month) {
        params.push(month);
        query += ` AND p.payroll_month = $` + params.length;
      }
      if (year) {
        params.push(year);
        query += ` AND p.payroll_year = $` + params.length;
      }

      query += ` ORDER BY p.payroll_year DESC, p.payroll_month DESC`;
    }

    const result = await pool.query(query, params);
    console.log(`✅ Fetched ${result.rows.length} payroll records for ${role}`);
    res.json(result.rows);
  } catch (err) {
    console.error('❌ Error fetching payroll:', err);
    res.status(500).json({ message: 'Server error fetching payroll' });
  }
});

// ─── GET /api/payroll/all ────────────────────────────────────────────────────
// Get all payroll records (Owner only)
router.get('/all', authenticateToken, loadPlan, requireFeature('payroll'), async (req, res) => {
  try {
    const { role, companyId } = req.user;
    if (role !== 'owner' && role !== 'admin' && role !== 'hr') {
      return res.status(403).json({ message: 'Only owners, administrators, or HR can view payroll summaries' });
    }

    const { month, year, employee_email } = req.query;

    let query = `SELECT p.*, c.company_name, c.company_id AS company_code, c.address AS company_address, c.phone AS company_phone, c.contact_email AS company_email FROM payroll p LEFT JOIN companies c ON c.id::text = p.company_id::text WHERE p.company_id = $1`;
    const params = [companyId];

    if (month) {
      params.push(month);
      query += ` AND p.payroll_month = $` + params.length;
    }
    if (year) {
      params.push(year);
      query += ` AND p.payroll_year = $` + params.length;
    }
    if (employee_email) {
      params.push(employee_email);
      query += ` AND p.employee_email ILIKE $` + params.length; // Case-insensitive search
    }

    query += ` ORDER BY p.payroll_year DESC, p.payroll_month DESC, p.created_at DESC`;

    const result = await pool.query(query, params);
    console.log(`✅ Fetched ${result.rows.length} payroll records for company ${companyId}`);
    res.json(result.rows);
  } catch (err) {
    console.error('❌ Error fetching all payroll:', err);
    res.status(500).json({ message: 'Server error fetching all payroll' });
  }
});

// ─── GET /api/payroll/employees ──────────────────────────────────────────────
// Get list of employees for payroll creation (Owner only)
router.get('/employees', authenticateToken, loadPlan, requireFeature('payroll'), async (req, res) => {
  try {
    const { role } = req.user;

    if (role !== 'owner' && role !== 'admin') {
      return res.status(403).json({ message: 'Access denied' });
    }

    const result = await pool.query(
      `SELECT id, name, email FROM users WHERE role = 'employee' AND company_id = $1 ORDER BY name ASC`,
      [req.user.companyId]
    );

    res.json(result.rows);
  } catch (err) {
    console.error('❌ Error fetching employees:', err);
    res.status(500).json({ message: 'Server error fetching employees' });
  }
});

module.exports = router;
