const express = require('express');
const router = express.Router();
const { pool } = require('../db');
const { authenticateToken } = require('../middleware/authMiddleware');
const { loadPlan, checkPlanLimit } = require('../middleware/planMiddleware');
const { createNotification, createNotificationForOwners } = require('../utils/notificationHelpers');

// Create inventory item
router.post('/items', authenticateToken, loadPlan, checkPlanLimit('inventory'), async (req, res) => {
  const companyId = req.user.companyId;
  if (!companyId) return res.status(400).json({ message: 'No company associated with your account' });
  if (req.user.role !== 'owner' && req.user.role !== 'admin') {
    return res.status(403).json({ message: 'Only owners can manage inventory' });
  }
  const { sku, name, description, quantity, unit, location, reorder_threshold, image_url } = req.body;
  if (!name || !name.trim()) return res.status(400).json({ message: 'Item name is required' });
  try {
    const result = await pool.query(
      'INSERT INTO inventory_items (sku, name, description, quantity, unit, location, reorder_threshold, image_url, company_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *',
      [sku, name.trim(), description, quantity || 0, unit || null, location || null, reorder_threshold || 0, image_url || null, companyId]
    );
    res.json(result.rows[0]);
  } catch (err) {
    console.error('Error creating inventory item:', err);
    res.status(500).json({ message: 'Server error' });
  }
});

// List inventory
router.get('/items', authenticateToken, async (req, res) => {
  const companyId = req.user.companyId;
  if (!companyId) return res.status(400).json({ message: 'No company associated with your account' });
  try {
    const result = await pool.query('SELECT * FROM inventory_items WHERE company_id = $1 ORDER BY name', [companyId]);
    res.json(result.rows);
  } catch (err) {
    console.error('Error fetching inventory items:', err);
    res.status(500).json({ message: 'Server error' });
  }
});

// Update inventory item
router.put('/items/:id', authenticateToken, async (req, res) => {
  const { id } = req.params;
  const companyId = req.user.companyId;
  if (!companyId) return res.status(400).json({ message: 'No company associated with your account' });
  if (req.user.role !== 'owner' && req.user.role !== 'admin') {
    return res.status(403).json({ message: 'Only owners or admins can update inventory' });
  }
  const { sku, name, description, quantity, unit, location, reorder_threshold, image_url } = req.body;
  try {
    const result = await pool.query(
      'UPDATE inventory_items SET sku = COALESCE($1, sku), name = COALESCE($2, name), description = COALESCE($3, description), quantity = COALESCE($4, quantity), unit = COALESCE($5, unit), location = COALESCE($6, location), reorder_threshold = COALESCE($7, reorder_threshold), image_url = COALESCE($8, image_url) WHERE id = $9 AND company_id = $10 RETURNING *',
      [sku, name, description, quantity, unit, location, reorder_threshold, image_url, id, companyId]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ message: 'Inventory item not found or access denied' });
    }
    res.json(result.rows[0]);
  } catch (err) {
    console.error('Error updating inventory item:', err);
    res.status(500).json({ message: 'Server error' });
  }
});

// Delete inventory item
router.delete('/items/:id', authenticateToken, async (req, res) => {
  const { id } = req.params;
  const companyId = req.user.companyId;
  if (!companyId) return res.status(400).json({ message: 'No company associated with your account' });
  if (req.user.role !== 'owner' && req.user.role !== 'admin') {
    return res.status(403).json({ message: 'Only owners or admins can delete inventory' });
  }
  try {
    const result = await pool.query('DELETE FROM inventory_items WHERE id = $1 AND company_id = $2 RETURNING *', [id, companyId]);
    if (result.rows.length === 0) {
      return res.status(404).json({ message: 'Inventory item not found or access denied' });
    }
    res.json({ success: true });
  } catch (err) {
    console.error('Error deleting inventory item:', err);
    res.status(500).json({ message: 'Server error' });
  }
});

// Create material request - only employees can create requests
router.post('/requests', authenticateToken, loadPlan, async (req, res) => {
  const { requestNumber, items } = req.body; // items: [{ inventory_item_id, name, quantity, unit }]
  try {
    if (req.user.role !== 'employee' && req.user.role !== 'user') {
      return res.status(403).json({ message: 'Only employees can create material requests' });
    }

    // --- Subscription Limit Check ---
    const companyId = req.user.companyId;
    if (companyId && req.plan) {
      const maxRequests = req.plan.max_material_requests;
      if (maxRequests !== null) {
        // Count existing material requests for the company
        // If your table lacks company_id directly, we count based on the user's company
        // However, assuming company_id exists on material_requests:
        const countRes = await pool.query(
          `SELECT COUNT(*) as exact_count FROM material_requests 
           WHERE requested_by IN (SELECT id FROM users WHERE company_id = $1)
              OR company_id = $1`,
          [companyId]
        );
        const currentCount = parseInt(countRes.rows[0].exact_count, 10);
        
        if (currentCount >= maxRequests) {
          return res.status(403).json({
            message: "Material request limit reached for your current plan.",
            upgrade_required: true,
            feature: "Material Requests",
            current_plan: req.plan.name,
            upgrade_url: "/owner/billing"
          });
        }
      }
    }
    // --------------------------------

    const result = await pool.query(
      'INSERT INTO material_requests (request_number, requested_by, company_id) VALUES ($1,$2,$3) RETURNING *', 
      [requestNumber || null, req.user.userId, companyId || null]
    );
    const requestId = result.rows[0].id;
    const requestItems = Array.isArray(items) ? items : [];
    if (requestItems.length > 0) {
      const itemIds = requestItems.map(it => it.inventory_item_id || null);
      const itemNames = requestItems.map(it => it.name || null);
      const itemQuantities = requestItems.map(it => it.quantity);
      const itemUnits = requestItems.map(it => it.unit || null);
      await pool.query(
        `INSERT INTO material_request_items (request_id, inventory_item_id, name, quantity, unit)
         SELECT $1, u.inventory_item_id, u.name, u.quantity, u.unit
         FROM UNNEST($2::int[], $3::text[], $4::numeric[], $5::text[]) AS u(inventory_item_id, name, quantity, unit)`,
        [requestId, itemIds, itemNames, itemQuantities, itemUnits]
      );
    }

    res.json({ id: requestId });

    // Notify company owners/admins asynchronously after returning HTTP response
    if (companyId) {
      setImmediate(() => {
        createNotificationForOwners({
          company_id: companyId,
          type: 'material_request',
          title: 'New Material Request',
          message: `User ${req.user.userId} created a new material request (#${requestId}).`,
          data: { requestId, url: '/owner/inventory' },
          idempotency_key: `material_request:${companyId}:${requestId}`
        }).catch(nerr => console.warn('Failed to create owner notifications for new material request', nerr));
      });
    }
  } catch (err) {
    console.error('Error creating material request', err);
    res.status(500).json({ message: 'Server error' });
  }
});

// List requests
// - employees see only their requests
// - owners/admins see all requests (scoped to their company)
router.get('/requests', authenticateToken, async (req, res) => {
  try {
    const companyId = req.user.companyId;
    if (!companyId) return res.status(400).json({ message: 'No company associated with your account' });

    if (req.user.role === 'employee' || req.user.role === 'user') {
      const result = await pool.query(
        'SELECT * FROM material_requests WHERE requested_by = $1 AND company_id = $2 ORDER BY created_at DESC',
        [req.user.userId, companyId]
      );
      return res.json(result.rows);
    }

    // Owners/admins: scoped to their company only
    const result = await pool.query(
      'SELECT * FROM material_requests WHERE company_id = $1 ORDER BY created_at DESC',
      [companyId]
    );
    res.json(result.rows);
  } catch (err) {
    console.error('Error listing material requests', err);
    res.status(500).json({ message: 'Server error' });
  }
});

// Approve/reject a request - only owners/admins can perform
router.put('/requests/:id', authenticateToken, async (req, res) => {
  const { id } = req.params
  const { action } = req.body // 'approve' or 'reject'
  const companyId = req.user.companyId;
  try {
    if (req.user.role !== 'admin' && req.user.role !== 'owner') {
      return res.status(403).json({ message: 'Only owners or admins can approve or reject requests' });
    }

    // Verify company matching first
    const reqCheck = await pool.query('SELECT requested_by FROM material_requests WHERE id = $1 AND company_id = $2', [id, companyId]);
    if (reqCheck.rows.length === 0) {
      return res.status(404).json({ message: 'Material request not found or access denied' });
    }
    const requesterId = reqCheck.rows[0].requested_by;

    if (action === 'approve') {
      await pool.query('UPDATE material_requests SET status = $1, approved_by = $2, updated_at = NOW() WHERE id = $3 AND company_id = $4', ['approved', req.user.userId, id, companyId]);
      res.json({ ok: true });
      if (requesterId) {
        setImmediate(() => {
          createNotification({
            user_id: requesterId,
            company_id: companyId,
            type: 'material_request_approved',
            title: 'Material Request Approved',
            message: `Your material request #${id} has been approved.`,
            data: { requestId: id, url: '/employee/requests' }
          }).catch(nerr => console.warn('Failed to notify requester about approval', nerr));
        });
      }
      return;
    }

    if (action === 'reject') {
      await pool.query('UPDATE material_requests SET status = $1, updated_at = NOW() WHERE id = $2 AND company_id = $3', ['rejected', id, companyId]);
      res.json({ ok: true });
      if (requesterId) {
        setImmediate(() => {
          createNotification({
            user_id: requesterId,
            company_id: companyId,
            type: 'material_request_rejected',
            title: 'Material Request Rejected',
            message: `Your material request #${id} has been rejected.`,
            data: { requestId: id, url: '/employee/requests' }
          }).catch(nerr => console.warn('Failed to notify requester about rejection', nerr));
        });
      }
      return;
    }

    res.status(400).json({ message: 'Invalid action' })
  } catch (err) {
    console.error('Error updating material request', err)
    res.status(500).json({ message: 'Server error' })
  }
});

module.exports = router;
