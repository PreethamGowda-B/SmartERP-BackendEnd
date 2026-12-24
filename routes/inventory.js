const express = require('express');
const crypto = require('crypto');
const router = express.Router();
const multer = require('multer');
const { pool } = require('../db');
const { authenticateToken } = require('../middleware/authMiddleware');
const { loadPlan, checkPlanLimit } = require('../middleware/planMiddleware');
const { cloudinary, hasCloudinaryConfig, deleteCloudinaryAsset } = require('../config/cloudinary');
const { trackCreation, trackAllChanges, trackDeletion, trackRestoration, getItemHistory } = require('../utils/inventoryHistory');
const { checkPermission } = require('../middleware/rbac');
const { requireValidFileSignature } = require('../utils/fileValidation');
const { requireFeature } = require('../middleware/featureGuard');
const { recordCompanyStorageUsage, removeCompanyStorageUsage } = require('../services/companyStorage');
const { withOutboundOperation } = require('../utils/outboundBandwidth');
const { MAX_FILE_SIZE, handleMulterError } = require('../config/uploadLimits');

// Configure multer with memory storage for server-side magic byte inspection
const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_FILE_SIZE }, // 5MB limit
});

async function uploadInventoryImage(file, companyId) {
    if (!file || !hasCloudinaryConfig || !file.buffer) return null;
    return withOutboundOperation('cloudinary', 'inventory_image_upload', () => new Promise((resolve) => {
        const stream = cloudinary.uploader.upload_stream(
            {
                folder: `smarterp/inventory/${companyId}`,
                resource_type: 'image',
                public_id: `inv_${crypto.randomUUID()}`,
                transformation: [{ width: 1200, crop: 'limit' }]
            },
            (error, result) => {
                if (error) {
                    console.warn('⚠️ Cloudinary inventory upload failed:', error.message);
                    resolve(null);
                } else {
                    resolve(result.secure_url);
                }
            }
        );
        stream.end(file.buffer);
    }), { responsibleModule: 'routes/inventory' });
}

// Predefined categories and units
const VALID_CATEGORIES = ['Raw Materials', 'Finished Goods', 'Tools', 'Supplies', 'Uncategorized'];
const VALID_UNITS = ['bags', 'kg', 'pieces', 'liters', 'boxes', 'meters', 'units'];
const requireInventoryImageEntitlement = (req, res, next) => {
    if (!req.file) return next();
    return requireFeature('inventory_images', 'inventory images')(req, res, next);
};
const loadInventoryImageForStorageReplacement = async (req, res, next) => {
    if (!req.file || !req.user?.companyId || !req.params?.id) return next();
    try {
        const result = await pool.query(
            'SELECT id, image_url, image_storage_key, image_size_bytes FROM inventory_items WHERE id = $1 AND company_id = $2',
            [req.params.id, req.user.companyId]
        );
        req.inventoryQuotaOldItem = result.rows[0] || null;
        return next();
    } catch (error) {
        console.error('Could not load current inventory image for storage quota:', error.code || error.name);
        return res.status(503).json({ code: 'PLAN_LIMIT_CHECK_UNAVAILABLE', message: 'Could not verify the storage limit. Please retry shortly.' });
    }
};

const { body, validationResult } = require('express-validator');

// ─── POST /api/inventory ─────────────────────────────────────────────────────
// Create inventory item (both owner and employee can add)
router.post(
  '/',
  authenticateToken,
  loadPlan,
  checkPlanLimit('inventory'),
  upload.single('image'),
  handleMulterError,
  requireValidFileSignature({
    allowedMimes: ['image/jpeg', 'image/png', 'image/webp'],
    fieldName: 'image',
    required: false
  }),
  requireInventoryImageEntitlement,
  checkPlanLimit('storage', { getRequestedUsage: (req) => req.file?.size || 0 }),
  [
  body('name').trim().notEmpty().withMessage('Item name is required').escape(),
  body('description').optional({ checkFalsy: true }).trim().escape(),
  body('quantity').optional().isFloat({ min: 0, max: 999999999 }),
  body('min_quantity').optional({ checkFalsy: true }).isInt().toInt(),
  body('supplier_name').optional({ checkFalsy: true }).trim().escape(),
  body('supplier_contact').optional({ checkFalsy: true }).trim().escape(),
  body('supplier_email').optional({ checkFalsy: true }).trim().isEmail().normalizeEmail(),
], async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ message: "Validation failed", errors: errors.array() });
    }

    try {
        const companyId = req.user?.companyId;
        if (!companyId) {
            return res.status(401).json({ message: 'Not authenticated or no company associated' });
        }
        const {
            name, description, quantity, category, unit, min_quantity,
            supplier_name, supplier_contact, supplier_email
        } = req.body;
        const userId = req.user.userId;

        if (!name || !name.trim()) {
            return res.status(400).json({ message: 'Item name is required' });
        }

        // Validate category and unit
        const itemCategory = VALID_CATEGORIES.includes(category) ? category : 'Uncategorized';
        const itemUnit = VALID_UNITS.includes(unit) ? unit : 'pieces';

        // Get image URL from Cloudinary if file was uploaded
        let imageUrl = null;
        let imageStorageKey = null;
        if (req.file) {
            imageStorageKey = `inventory-image:${crypto.randomUUID()}`;
            await recordCompanyStorageUsage(req.user.companyId, imageStorageKey, req.file.size, 'inventory_image');
            imageUrl = await uploadInventoryImage(req.file, req.user.companyId);
            if (!imageUrl) {
                await removeCompanyStorageUsage(req.user.companyId, imageStorageKey);
                imageStorageKey = null;
            }
        }

        // Get employee name
        const userResult = await pool.query(
            'SELECT name, email FROM users WHERE id = $1',
            [userId]
        );
        const employeeName = userResult.rows[0]?.name || userResult.rows[0]?.email || 'Unknown';

        // Insert inventory item
        const result = await pool.query(
            `INSERT INTO inventory_items 
       (name, description, quantity, image_url, created_by, employee_name, 
        category, unit, min_quantity, supplier_name, supplier_contact, supplier_email, company_id, source_type, source_reference, created_at,
        image_storage_key, image_size_bytes)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 'manual_inventory_entry', 'MANUAL', NOW(), $14, $15)
       RETURNING *`,
            [
                name.trim(),
                description?.trim() || null,
                Number(quantity) || 0,
                imageUrl,
                userId,
                employeeName,
                itemCategory,
                itemUnit,
                parseInt(min_quantity) || 0,
                supplier_name?.trim() || null,
                supplier_contact?.trim() || null,
                supplier_email?.trim() || null,
                req.user.companyId || null,
                imageStorageKey,
                imageStorageKey ? req.file.size : null
            ]
        );

        // Track creation in history
        const newItem = result.rows[0];
        await trackCreation(newItem.id, newItem, userId, employeeName);
        if (Number(newItem.quantity) > 0) {
            try {
                await pool.query(
                    `INSERT INTO inventory_stock_transactions
                      (company_id, inventory_item_id, transaction_type, source_type, source_reference, quantity, unit, performed_by)
                     VALUES ($1,$2,'receipt','manual_inventory_entry',$3,$4,$5,$6)`,
                    [req.user.companyId, newItem.id, `MANUAL-${newItem.id}`, Number(newItem.quantity), newItem.unit, userId]
                );
            } catch (ledgerError) {
                // Preserve the established manual inventory operation if transaction-history storage is unavailable.
                console.warn('Manual inventory stock history could not be recorded:', ledgerError.code || ledgerError.name || 'ledger_error');
            }
        }

        // Send notification to all employees and owner about new inventory
        res.status(201).json(newItem);

        setImmediate(() => {
            const { createNotificationForCompany, createNotificationForOwners } = require('../utils/notificationHelpers');
            Promise.all([
                createNotificationForCompany({
                    company_id: companyId,
                    type: 'inventory_added',
                    idempotency_key: `inventory_added_employee:${companyId}:${newItem.id}`,
                    title: 'New Inventory Added',
                    message: `${name} (${quantity} ${itemUnit}) has been added to inventory by ${employeeName}`,
                    priority: 'low',
                    data: { inventory_id: newItem.id, item_name: name, quantity, url: '/employee/inventory' },
                    exclude_user_id: userId
                }),
                createNotificationForOwners({
                    company_id: companyId,
                    type: 'action_inventory_added',
                    idempotency_key: `inventory_added_owner:${companyId}:${newItem.id}`,
                    title: '📦 Inventory Updated',
                    message: `${employeeName} added ${newItem.name} to the stock.`,
                    priority: 'medium',
                    data: { inventory_id: newItem.id, item_name: name, url: '/owner/inventory' },
                    exclude_user_id: userId
                })
            ]).catch(notifErr => console.error('❌ Failed to send inventory notifications:', notifErr));
        });
    } catch (err) {
        console.error('Error creating inventory item:', err);
        res.status(500).json({ message: 'Server error creating inventory item' });
    }
});

// ─── GET /api/inventory ──────────────────────────────────────────────────────
// Get all inventory items (excluding deleted by default)
router.get('/', authenticateToken, async (req, res) => {
    try {
        const { include_deleted, category, supplier } = req.query;

        const companyId = req.user?.companyId;
        if (!companyId) {
            return res.status(401).json({ message: 'Not authenticated or no company associated' });
        }
        let query = `SELECT 
        id, name, description, quantity, reserved_quantity, quantity-reserved_quantity AS available_quantity, image_url, employee_name, office_name, source_type, source_reference,
        created_by, created_at, updated_at, updated_by,
        category, unit, min_quantity,
        supplier_name, supplier_contact, supplier_email,
        is_deleted, deleted_at
       FROM inventory_items 
       WHERE company_id = $1`;

        const params = [companyId];
        let paramIndex = 2;

        // Apply filters to main query (was missing before)
        if (include_deleted !== 'true') {
            query += ' AND (is_deleted = FALSE OR is_deleted IS NULL)';
        }
        if (category) {
            query += ' AND category = $' + paramIndex++;
            params.push(category);
        }
        if (supplier) {
            query += ' AND supplier_name ILIKE $' + paramIndex++;
            params.push('%' + supplier + '%');
        }

        const page = Math.max(1, parseInt(req.query.page, 10) || 1);
        const limit = Math.min(200, Math.max(1, parseInt(req.query.limit, 10) || 100));
        const offset = (page - 1) * limit;

        // ── Count Query (Replicate filters) ──────────────────────────────────
        let countQuery = `SELECT COUNT(*) FROM inventory_items WHERE company_id = $1`;
        const countParams = [companyId];
        let cIdx = 2;
        if (include_deleted !== 'true') countQuery += ` AND (is_deleted = FALSE OR is_deleted IS NULL)`;
        if (category) { countQuery += ' AND category = $' + cIdx++; countParams.push(category); }
        if (supplier) { countQuery += ' AND supplier_name ILIKE $' + cIdx++; countParams.push(`%${supplier}%`); }
        
        query += ' ORDER BY created_at DESC LIMIT $' + paramIndex + ' OFFSET $' + (paramIndex + 1);
        params.push(limit, offset);

        const [result, countResult] = await Promise.all([
            pool.query(query, params),
            pool.query(countQuery, countParams)
        ]);
        const total = parseInt(countResult.rows[0]?.count || 0);

        // Set pagination header
        res.set('X-Total-Count', total);
        res.set('X-Page', page);
        res.set('X-Limit', limit);

        // Sanitize image_url: any non-Cloudinary local paths no longer exist on Render's ephemeral fs
        const rows = result.rows.map(item => ({
            ...item,
            image_url: item.image_url && item.image_url.startsWith('https://') ? item.image_url : null
        }));

        res.json(rows);
    } catch (err) {
        console.error('Error fetching inventory items:', err);
        res.status(500).json({ message: 'Server error fetching inventory items' });
    }
});

// ─── DELETE /api/inventory/:id ───────────────────────────────────────────────
// Delete inventory item (only owner/admin)
router.delete('/:id', authenticateToken, checkPermission('inventory:write'), async (req, res) => {
    try {
        const { id } = req.params;
        const role = req.user.role;

        // Only owners/admins can delete
        if (role !== 'owner' && role !== 'admin') {
            return res.status(403).json({ message: 'Only owners can delete inventory items' });
        }

        const result = await pool.query(
            'DELETE FROM inventory_items WHERE id = $1 AND company_id = $2 RETURNING *',
            [id, req.user.companyId]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({ message: 'Inventory item not found or access denied' });
        }

        const deletedItem = result.rows[0];
        if (deletedItem.image_url) {
            await deleteCloudinaryAsset(deletedItem.image_url).catch(() => {});
        }
        if (deletedItem.image_storage_key) {
            await removeCompanyStorageUsage(req.user.companyId, deletedItem.image_storage_key).catch(() => {});
        }

        res.json({ message: 'Inventory item deleted successfully' });
    } catch (err) {
        if (['23514','23503'].includes(err.code)) return res.status(409).json({message:'This stock item has reserved stock or transaction history. Release reservations or archive it instead of deleting history.'});
        console.error('Error deleting inventory item:', err);
        res.status(500).json({ message: 'Server error' });
    }
});

// ─── PUT /api/inventory/:id ──────────────────────────────────────────────────
// Update inventory item
router.put(
  '/:id',
  authenticateToken,
  checkPermission('inventory:write'),
  upload.single('image'),
  handleMulterError,
  requireValidFileSignature({
    allowedMimes: ['image/jpeg', 'image/png', 'image/webp'],
    fieldName: 'image',
    required: false
  }),
  loadPlan,
  requireInventoryImageEntitlement,
  loadInventoryImageForStorageReplacement,
  checkPlanLimit('storage', {
    getRequestedUsage: (req) => req.file?.size || 0,
    getReplacementKey: (req) => req.file ? (req.inventoryQuotaOldItem?.image_storage_key || null) : null,
  }),
  [
  body('name').optional({ checkFalsy: true }).trim().escape(),
  body('description').optional({ checkFalsy: true }).trim().escape(),
  body('quantity').optional().isFloat({ min: 0, max: 999999999 }),
  body('min_quantity').optional({ checkFalsy: true }).isInt().toInt(),
  body('supplier_name').optional({ checkFalsy: true }).trim().escape(),
  body('supplier_contact').optional({ checkFalsy: true }).trim().escape(),
  body('supplier_email').optional({ checkFalsy: true }).trim().isEmail().normalizeEmail(),
], async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ message: "Validation failed", errors: errors.array() });
    }

    try {
        const { id } = req.params;
        const {
            name, description, quantity, category, unit, min_quantity,
            supplier_name, supplier_contact, supplier_email
        } = req.body;
        const userId = req.user.userId;

        // Get current item for history tracking (scoped to company)
        const currentResult = await pool.query(
            'SELECT * FROM inventory_items WHERE id = $1 AND company_id = $2',
            [id, req.user.companyId]
        );

        if (currentResult.rows.length === 0) {
            return res.status(404).json({ message: 'Inventory item not found or access denied' });
        }

        const oldItem = currentResult.rows[0];
        if (quantity !== undefined && req.body.expected_quantity !== undefined && Number(req.body.expected_quantity) !== Number(oldItem.quantity)) {
          return res.status(409).json({message:'Stock changed since you opened this item. Refresh and review the physical quantity.'});
        }
        if (quantity !== undefined && Number(quantity)<Number(oldItem.reserved_quantity||0)) return res.status(409).json({message:'Quantity cannot fall below stock reserved for jobs.'});

        if(Number(oldItem.reserved_quantity||0)>0 && unit && unit!==oldItem.unit) return res.status(409).json({message:'Release reservations before changing the stock unit.'});
        // Validate category and unit
        const itemCategory = VALID_CATEGORIES.includes(category) ? category : oldItem.category;
        const itemUnit = VALID_UNITS.includes(unit) ? unit : oldItem.unit;

        // Handle image upload
        let imageUrl = oldItem.image_url;
        let imageStorageKey = null;
        if (req.file) {
            imageStorageKey = `inventory-image:${crypto.randomUUID()}`;
            await recordCompanyStorageUsage(req.user.companyId, imageStorageKey, req.file.size, 'inventory_image');
            const uploadedUrl = await uploadInventoryImage(req.file, req.user.companyId);
            if (uploadedUrl) {
                imageUrl = uploadedUrl;
                // Previous asset is retained until the item update succeeds.
            } else {
                await removeCompanyStorageUsage(req.user.companyId, imageStorageKey);
                imageStorageKey = null;
            }
        }

        // Get user name
        const userResult = await pool.query(
            'SELECT name, email FROM users WHERE id = $1',
            [userId]
        );
        const userName = userResult.rows[0]?.name || userResult.rows[0]?.email || 'Unknown';

        // Update item
        const result = await pool.query(
            `UPDATE inventory_items 
             SET name = $1, description = $2, quantity = CASE WHEN $3::numeric IS NULL THEN quantity ELSE $3::numeric END, image_url = $4,
                 category = $5, unit = $6, min_quantity = $7,
                 supplier_name = $8, supplier_contact = $9, supplier_email = $10,
                 updated_by = $11, updated_at = NOW(),
                 image_storage_key = $14, image_size_bytes = $15
             WHERE id = $12 AND company_id = $13 AND ($3::numeric IS NULL OR quantity IS NOT DISTINCT FROM $16::numeric)
             RETURNING *`,
            [
                name?.trim() || oldItem.name,
                description?.trim() || oldItem.description,
                quantity !== undefined && Number(quantity)!==Number(oldItem.quantity) ? Number(quantity) : null,
                imageUrl,
                itemCategory,
                itemUnit,
                min_quantity !== undefined ? parseInt(min_quantity) : oldItem.min_quantity,
                supplier_name?.trim() || oldItem.supplier_name,
                supplier_contact?.trim() || oldItem.supplier_contact,
                supplier_email?.trim() || oldItem.supplier_email,
                userId,
                id,
                req.user.companyId,
                imageStorageKey || oldItem.image_storage_key || null,
                imageStorageKey ? req.file.size : oldItem.image_size_bytes || null,
                oldItem.quantity
            ]
        );

        if (!result.rows.length) {
            if (imageStorageKey) {
                await deleteCloudinaryAsset(imageUrl).catch(()=>{});
                await removeCompanyStorageUsage(req.user.companyId,imageStorageKey).catch(()=>{});
            }
            return res.status(409).json({message:"Stock changed during editing. Refresh and review."});
        }
        const newItem = result.rows[0];
        const oldImageStorageKey = oldItem.image_storage_key || (oldItem.image_url ? `inventory-image:${oldItem.id}` : null);
        if (imageStorageKey && imageUrl && oldImageStorageKey && oldImageStorageKey !== imageStorageKey) {
            await removeCompanyStorageUsage(req.user.companyId, oldImageStorageKey).catch(()=>{});
            if(oldItem.image_url && oldItem.image_url!==imageUrl) await deleteCloudinaryAsset(oldItem.image_url).catch(()=>{});
        }

        // Track changes in history
        await trackAllChanges(id, oldItem, newItem, userId, userName);

        const companyId = req.user?.companyId;
        if (!companyId) {
            return res.status(401).json({ message: 'Not authenticated or no company associated' });
        }

        res.json(newItem);

        // 📣 Push Notification asynchronously: Notify Owners about Inventory Update
        setImmediate(() => {
            const { createNotificationForOwners } = require('../utils/notificationHelpers');
            const notifications = [
                createNotificationForOwners({
                    company_id: companyId,
                    type: 'inventory_updated',
                    title: '📦 Inventory Updated',
                    message: `${userName} updated the item: ${newItem.name}`,
                    priority: 'low',
                    data: { inventory_id: id, item_name: newItem.name, url: '/owner/inventory' }
                })
            ];

            if (newItem.quantity < newItem.min_quantity && (oldItem.quantity >= oldItem.min_quantity || oldItem.min_quantity === 0)) {
                notifications.push(
                    createNotificationForOwners({
                        company_id: companyId,
                        type: 'inventory_low_stock',
                        title: '⚠️ Low Stock Alert',
                        message: `${newItem.name} is running low (${newItem.quantity} ${newItem.unit} remaining).`,
                        priority: 'high',
                        data: { inventory_id: id, item_name: newItem.name, quantity: newItem.quantity, url: '/owner/inventory' }
                    })
                );
            }

            Promise.all(notifications).catch(notifErr =>
                console.error('❌ Failed to send inventory update notification:', notifErr.message)
            );
        });
    } catch (err) {
        if (['23514','23503'].includes(err.code)) return res.status(409).json({message:'This stock item has reserved stock or transaction history. Release reservations or archive it instead of deleting history.'});
        console.error('Error updating inventory item:', err);
        res.status(500).json({ message: 'Server error updating inventory item' });
    }
});

// ─── PATCH /api/inventory/:id/archive ────────────────────────────────────────
// Soft delete (archive) inventory item (owner only)
router.patch('/:id/archive', authenticateToken, async (req, res) => {
    try {
        const { id } = req.params;
        const role = req.user.role;
        const userId = req.user.userId;

        if (role !== 'owner' && role !== 'admin') {
            return res.status(403).json({ message: 'Only owners can archive inventory items' });
        }

        // Get user name
        const userResult = await pool.query(
            'SELECT name, email FROM users WHERE id = $1',
            [userId]
        );
        const userName = userResult.rows[0]?.name || userResult.rows[0]?.email || 'Unknown';

        const result = await pool.query(
            `UPDATE inventory_items 
             SET is_deleted = TRUE, deleted_at = NOW(), deleted_by = $1
             WHERE id = $2 AND company_id = $3 AND (is_deleted = FALSE OR is_deleted IS NULL)
             RETURNING *`,
            [userId, id, req.user.companyId]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({ message: 'Inventory item not found or access denied' });
        }
        // Track deletion in history
        await trackDeletion(id, userId, userName);

        res.json({ message: 'Inventory item archived successfully', item: result.rows[0] });
    } catch (err) {
        if (['23514','23503'].includes(err.code)) return res.status(409).json({message:'This stock item has reserved stock or transaction history. Release reservations or archive it instead of deleting history.'});
        console.error('Error archiving inventory item:', err);
        res.status(500).json({ message: 'Server error' });
    }
});

// ─── PATCH /api/inventory/:id/restore ────────────────────────────────────────
// Restore archived inventory item (owner only)
router.patch('/:id/restore', authenticateToken, loadPlan, checkPlanLimit('inventory'), async (req, res) => {
    try {
        const { id } = req.params;
        const role = req.user.role;
        const userId = req.user.userId;

        if (role !== 'owner' && role !== 'admin') {
            return res.status(403).json({ message: 'Only owners can restore inventory items' });
        }

        // Get user name
        const userResult = await pool.query(
            'SELECT name, email FROM users WHERE id = $1',
            [userId]
        );
        const userName = userResult.rows[0]?.name || userResult.rows[0]?.email || 'Unknown';

        const result = await pool.query(
            `UPDATE inventory_items 
             SET is_deleted = FALSE, deleted_at = NULL, deleted_by = NULL
             WHERE id = $1 AND company_id = $2 AND is_deleted = TRUE
             RETURNING *`,
            [id, req.user.companyId]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({ message: 'Inventory item not found or access denied' });
        }

        // Track restoration in history
        await trackRestoration(id, userId, userName);

        res.json({ message: 'Inventory item restored successfully', item: result.rows[0] });
    } catch (err) {
        console.error('Error restoring inventory item:', err);
        res.status(500).json({ message: 'Server error' });
    }
});

// ─── GET /api/inventory/:id/history ──────────────────────────────────────────
// Get history for a specific inventory item
router.get('/:id/stock-transactions', authenticateToken, async (req, res) => {
    try {
        const companyId = req.user?.companyId || req.user?.company_id;
        if (!companyId) return res.status(401).json({ message: 'Not authenticated or no company associated' });
        if (!['owner', 'admin'].includes(String(req.user?.role || '').toLowerCase())) {
            return res.status(403).json({ message: 'Only owners can view stock transaction history' });
        }
        const result = await pool.query(
            `SELECT t.id, t.transaction_type, t.source_type, t.source_reference, t.material_request_id,
                    t.purchase_bill_id, t.quantity, t.unit, t.invoice_number, t.performed_by,
                    u.name AS performed_by_name, t.created_at
               FROM inventory_stock_transactions t
               LEFT JOIN users u ON u.id = t.performed_by AND u.company_id::text=t.company_id
              WHERE t.inventory_item_id::text = $1::text AND t.company_id::text = $2::text
              ORDER BY t.created_at DESC`,
            [req.params.id, String(companyId)]
        );
        return res.json(result.rows);
    } catch (error) {
        console.error('Inventory stock transaction history failed:', error.code || error.name || 'db_error');
        return res.status(500).json({ message: 'Unable to retrieve stock transaction history' });
    }
});

router.get('/:id/history', authenticateToken, async (req, res) => {
    try {
        const { id } = req.params;
        const companyId = req.user?.companyId;
        if (!companyId) {
            return res.status(401).json({ message: 'Not authenticated or no company associated' });
        }

        // Security check: verify item belongs to this company
        const itemCheck = await pool.query(
            'SELECT id FROM inventory_items WHERE id = $1 AND company_id = $2',
            [id, companyId]
        );

        if (itemCheck.rows.length === 0) {
            return res.status(404).json({ message: 'Inventory item not found or access denied' });
        }

        const history = await getItemHistory(id);

        res.json(history);
    } catch (err) {
        console.error('Error fetching inventory history:', err);
        res.status(500).json({ message: 'Server error fetching history' });
    }
});

// ─── GET /api/inventory/low-stock ────────────────────────────────────────────
// Get low-stock items (quantity < min_quantity)
router.get('/low-stock', authenticateToken, async (req, res) => {
    try {
        const companyId = req.user?.companyId;
        if (!companyId) {
            return res.status(401).json({ message: 'Not authenticated or no company associated' });
        }
        const result = await pool.query(
            `SELECT * FROM inventory_items 
             WHERE company_id = $1
             AND (is_deleted = FALSE OR is_deleted IS NULL)
             AND quantity - reserved_quantity < min_quantity
             AND min_quantity > 0
             ORDER BY ((quantity-reserved_quantity)::float / NULLIF(min_quantity, 0)) ASC`,
            [companyId]
        );

        res.json(result.rows);
    } catch (err) {
        console.error('Error fetching low-stock items:', err);
        res.status(500).json({ message: 'Server error fetching low-stock items' });
    }
});

module.exports = router;
