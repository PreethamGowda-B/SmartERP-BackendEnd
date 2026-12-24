const express = require('express');
const router = express.Router();
const { pool } = require('../db');
const { authenticateToken } = require('../middleware/authMiddleware');
const { cacheMiddleware } = require('../middleware/cache');
const AttendancePolicy = require('../services/attendancePolicyService');

// ─── GET /api/dashboard/owner/metrics ────────────────────────────────────────
router.get('/owner/metrics', authenticateToken, cacheMiddleware(60), async (req, res) => {
    // 🛡️ H-1 Fix: Server-side authorization check (owner / super_admin only)
    if (req.user.role !== 'owner' && req.user.role !== 'super_admin') {
        return res.status(403).json({ 
            message: "Access Denied: Owner administrative privileges required to view company financial metrics." 
        });
    }

    try {
        const companyId = req.user.companyId || req.user.company_id;
        const policy = companyId ? await AttendancePolicy.getCompanyPolicy(companyId, pool) : AttendancePolicy.DEFAULT_ATTENDANCE_POLICY;
        const today = AttendancePolicy.localDate(new Date(), policy.timezone);

        // 🚀 Consolidated into 2 parallel queries (aggregated counts + projects) to reduce connection acquisition
        const [countsResult, projectsResult] = await Promise.all([
            pool.query(
                `SELECT
                   (SELECT COUNT(*) FROM jobs WHERE status IN ('active', 'in_progress', 'open', 'accepted') AND company_id = $1) AS active_jobs,
                   (SELECT COUNT(*) FROM users WHERE role = 'employee' AND company_id = $1 AND (is_deleted IS NULL OR is_deleted = FALSE)) AS active_employees,
                   (SELECT COUNT(DISTINCT user_id) FROM attendance WHERE date = $2 AND company_id = $1 AND status IN ('present', 'half_day', 'late')) AS today_attendance`,
                [companyId, today]
            ),
            pool.query(
                `SELECT j.id, j.title, j.description, j.status,
                  COALESCE(j.employee_status, 'pending') AS employee_status,
                  COALESCE(j.priority, 'medium') AS priority,
                  COALESCE(j.progress, 0) AS progress,
                  j.created_at, j.assigned_to,
                  u.name AS assignee_name
                 FROM jobs j
                 LEFT JOIN users u ON u.id = j.assigned_to AND u.company_id::text = j.company_id::text
                 WHERE (
                     j.status IN ('active', 'in_progress', 'open')
                     OR COALESCE(j.employee_status, '') = 'accepted'
                   )
                   AND j.company_id = $1
                 ORDER BY j.created_at DESC
                 LIMIT 5`,
                [companyId]
            ),
        ]);

        const counts = countsResult.rows[0] || {};
        res.json({
            activeJobs: parseInt(counts.active_jobs || 0, 10),
            activeEmployees: parseInt(counts.active_employees || 0, 10),
            todayAttendance: parseInt(counts.today_attendance || 0, 10),
            budgetUtilization: '0.0',
            totalBudget: 0,
            totalSpent: 0,
            activeProjects: projectsResult.rows,
        });
    } catch (err) {
        console.error('❌ Dashboard metrics error:', err.message);
        res.status(500).json({ message: 'Dashboard data unavailable.' });
    }
});

// ─── GET /api/dashboard/owner/recent-activity ────────────────────────────────
router.get('/owner/recent-activity', authenticateToken, async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    if (!['owner', 'admin', 'super_admin'].includes(req.user?.role)) return res.status(403).json({ message: 'Owner access required.' });
    if (!req.user?.companyId && !req.user?.company_id) return res.status(401).json({ message: 'Company context required.' });
    try {
        const userId = req.user.userId || req.user.id;
        const companyId = req.user.companyId || req.user.company_id;

        // Pull notifications targeted to this owner or company-wide notifications (excluding other users' private reminders)
        let activities = [];
        try {
            const notifResult = await pool.query(
                `SELECT id, type, title, message, priority, created_at
                 FROM notifications
                 WHERE company_id::text = $2::text AND (user_id = $1 OR user_id IS NULL)
                 ORDER BY created_at DESC LIMIT 25`,
                [userId, companyId]
            );
            
            // Deduplicate consecutive or identical events (e.g. repeated creation bursts)
            const seen = new Set();
            activities = (notifResult.rows || []).filter(item => {
                const cleanTitle = (item.title || '').trim().toLowerCase();
                const cleanMsg = (item.message || '').trim().toLowerCase();
                const key = `${cleanTitle}:${cleanMsg}`;
                if (seen.has(key)) return false;
                seen.add(key);
                return true;
            }).slice(0, 10);
        } catch (e) { /* notifications table may vary */ }

        // If no notifications, synthesize from recent job + attendance events concurrently
        if (activities.length === 0) {
            const [recentJobs, recentAttendance] = await Promise.all([
                pool.query(
                    `SELECT id, title, status, created_at, 'job' AS type, priority
                     FROM jobs
                     WHERE company_id = $1
                     ORDER BY created_at DESC LIMIT 5`,
                    [companyId]
                ),
                pool.query(
                    `SELECT a.id, u.name, a.status, a.date, a.created_at
                     FROM attendance a
                     JOIN users u ON u.id = a.user_id AND u.company_id::text = a.company_id::text
                     WHERE u.company_id = $1
                     ORDER BY a.created_at DESC LIMIT 5`,
                    [companyId]
                ),
            ]);

            activities = [
                ...recentJobs.rows.map(j => ({
                    id: j.id,
                    type: 'job',
                    title: `Job: ${j.title}`,
                    message: `Status: ${j.status}`,
                    priority: j.priority || 'medium',
                    created_at: j.created_at,
                })),
                ...recentAttendance.rows.map(a => ({
                    id: `att-${a.id}`,
                    type: 'attendance',
                    title: `${a.name} marked attendance`,
                    message: `Status: ${a.status} on ${a.date}`,
                    priority: 'low',
                    created_at: a.created_at,
                })),
            ].sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime())
                .slice(0, 10);
        }

        res.json(activities);
    } catch (err) {
        console.error('❌ Dashboard recent-activity error:', err.message);
        res.status(500).json({ message: 'Dashboard data unavailable.' });
    }
});

// Read-only operational work queue. Each category reports unavailable
// independently, so a database or optional-module failure cannot imply all clear.
router.get('/owner/action-center', authenticateToken, async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    if (!['owner', 'admin'].includes(req.user?.role)) {
        return res.status(403).json({ message: 'Owner or administrator access required.' });
    }
    const companyId = req.user?.companyId || req.user?.company_id;
    if (!companyId) return res.status(401).json({ message: 'Company context required.' });

    const activeJobs = "company_id::text = $1 AND status IN ('active', 'in_progress', 'open', 'accepted') AND (source IS NULL OR source != 'customer' OR approval_status = 'approved')";
    const queries = [
        ['unassignedJobs', async () => pool.query(
            "SELECT id::text, title, COUNT(*) OVER()::int AS total FROM jobs WHERE " + activeJobs +
            " AND COALESCE(NULLIF(assigned_to::text, ''), NULLIF(assigned_employee_id::text, ''), NULLIF(accepted_by::text, '')) IS NULL ORDER BY created_at DESC, id LIMIT 3", [String(companyId)])],
        ['priorityJobs', async () => pool.query(
            "SELECT id::text, title, COUNT(*) OVER()::int AS total FROM jobs WHERE " + activeJobs +
            " AND LOWER(priority) IN ('high', 'urgent', 'critical') ORDER BY created_at DESC, id LIMIT 3", [String(companyId)])],
        ['lowStock', async () => pool.query(
            "SELECT id::text, name AS title, COUNT(*) OVER()::int AS total FROM inventory_items WHERE company_id::text = $1 AND is_deleted IS NOT TRUE AND min_quantity > 0 AND quantity-reserved_quantity < min_quantity ORDER BY (quantity-reserved_quantity)::numeric / NULLIF(min_quantity, 0), id LIMIT 3", [String(companyId)])],
        ['overdueInvoices', async () => {
            const policy = await AttendancePolicy.getCompanyPolicy(companyId, pool);
            const today = AttendancePolicy.localDate(new Date(), policy.timezone);
            return pool.query(
                "SELECT id::text, invoice_number AS title, COUNT(*) OVER()::int AS total FROM invoices WHERE company_id::text = $1 AND is_latest = TRUE AND LOWER(status) IN ('issued', 'sent', 'viewed', 'partially_paid', 'disputed') AND amount_due > 0 AND due_date < $2::date ORDER BY due_date, id LIMIT 3",
                [String(companyId), today]);
        }],
    ];
    const outcomes = await Promise.allSettled(queries.map(([, run]) => run()));
    const groups = Object.fromEntries(outcomes.map((outcome, i) => {
        const key = queries[i][0];
        if (outcome.status === 'rejected') {
            console.warn('Action center category unavailable:', key, outcome.reason?.code || 'QUERY_FAILED');
            return [key, { count: null, records: [] }];
        }
        const rows = outcome.value.rows;
        return [key, { count: rows.length ? Number(rows[0].total) : 0, records: rows.map(({ id, title }) => ({ id, title })) }];
    }));
    return res.json({ success: true, checkedAt: new Date().toISOString(), groups });
});

module.exports = router;
