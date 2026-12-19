const express = require('express');
const router = express.Router();
const bcrypt = require('bcrypt');
const { pool } = require('../db');
const { authenticateToken } = require('../middleware/authMiddleware');
const { redisClient } = require('../utils/redis');
const { storage } = require('../middleware/als');

// ─── Ensure optional columns exist ────────────────────────────────────────────
// companies table has: id, company_id (short code VARCHAR), company_name, owner_id, created_at
// We add optional extra cols: address, phone, contact_email, settings


// ─── Helper: get company row for a user ───────────────────────────────────────
// JWT stores companyId as the integer companies.id
async function getCompanyForUser(req) {
    const userId = req.user.userId || req.user.id;
    const jwtCompanyId = req.user.companyId; // integer companies.id from JWT

    const safeSelect = `
        SELECT c.id,
               c.company_name                          AS name,
               COALESCE(c.company_id, '')              AS company_id,
               COALESCE(c.address, '')                 AS address,
               COALESCE(c.phone, '')                   AS phone,
               COALESCE(c.contact_email, '')           AS contact_email,
               COALESCE(c.settings, '{}'::jsonb)       AS settings,
               c.created_at
        FROM companies c`;

    let result;
    if (jwtCompanyId) {
        // Primary path: use the integer id stored in JWT
        result = await pool.query(`${safeSelect} WHERE c.id = $1`, [jwtCompanyId]);
    }
    if (!result || !result.rows.length) {
        // Fallback: look up via users.company_id FK
        result = await pool.query(
            `${safeSelect} JOIN users u ON u.company_id = c.id WHERE u.id = $1`,
            [userId]
        );
    }

    if (!result.rows.length) return null;
    const row = result.rows[0];
    const s = row.settings || {};

    return {
        id: row.id,
        name: row.name,
        legal_name: s.legal_name || row.name,
        company_id: row.company_id,
        address: row.address || s.address || '',
        city: s.city || '',
        state: s.state || '',
        country: s.country || 'India',
        pincode: s.pincode || '',
        phone: row.phone || s.phone || '',
        contact_email: row.contact_email || s.contact_email || '',
        website: s.website || '',
        gstin: s.gstin || '',
        pan: s.pan || '',
        cin: s.cin || '',
        registration_number: s.registration_number || '',
        bank_name: s.bank_name || '',
        account_number: s.account_number || '',
        ifsc_code: s.ifsc_code || '',
        upi_id: s.upi_id || '',
        authorized_signatory_name: s.authorized_signatory_name || '',
        logo_url: s.logo_url || '',
        stamp_url: s.stamp_url || '',
        terms_and_conditions: s.terms_and_conditions || '1. Payment is due within 15 days of invoice date.\n2. Interest @ 18% p.a. will be charged on overdue invoices.',
        default_notes: s.default_notes || 'Thank you for choosing our services!',
        settings: s
    };
}

// ─── GET /api/settings/profile ────────────────────────────────────────────────
router.get('/profile', authenticateToken, async (req, res) => {
    try {
        const userId = req.user.userId || req.user.id;
        const result = await pool.query(
            `SELECT id, name, email, role,
                    COALESCE(phone, '') AS phone,
                    COALESCE(notification_prefs, '{}'::jsonb) AS notification_prefs,
                    NULLIF(to_jsonb(users)->>'avatar_url', '') AS avatar_url
             FROM users WHERE id = $1`,
            [userId]
        );
        if (!result.rows.length) return res.status(404).json({ message: 'User not found' });
        res.json(result.rows[0]);
    } catch (err) {
        console.error('GET /settings/profile error:', err.message);
        res.status(500).json({ message: "An internal server error occurred. Please try again." });
    }
});

// ─── PUT /api/settings/profile ────────────────────────────────────────────────
router.put('/profile', authenticateToken, async (req, res) => {
    try {
        const userId = req.user.userId || req.user.id;
        const { name, phone } = req.body;

        if (!name || !name.trim()) {
            return res.status(400).json({ message: 'Name is required' });
        }

        const result = await pool.query(
            `UPDATE users SET name = $1, phone = $2 WHERE id = $3
             RETURNING id, name, email, phone, role`,
            [name.trim(), phone?.trim() || null, userId]
        );
        res.json({ message: 'Profile updated successfully', user: result.rows[0] });
    } catch (err) {
        console.error('PUT /settings/profile error:', err.message);
        res.status(500).json({ message: "An internal server error occurred. Please try again." });
    }
});

// ─── PUT /api/settings/change-password ───────────────────────────────────────
router.put('/change-password', authenticateToken, async (req, res) => {
    const userId = req.user.userId || req.user.id;
    const { currentPassword, newPassword } = req.body;

    if (!currentPassword || !newPassword) {
        return res.status(400).json({ message: 'Both current and new password are required' });
    }
    if (typeof newPassword !== 'string' || newPassword.length < 8) {
        return res.status(400).json({ message: 'New password must be at least 8 characters' });
    }

    return storage.run({ isWebRequest: true, bypassRls: true, userId: String(userId) }, async () => {
        const client = await pool.connect();
        let txOpen = false;
        try {
            await client.query('BEGIN');
            txOpen = true;

            const userResult = await client.query(
                `SELECT password_hash FROM users WHERE id = $1 FOR UPDATE`, [userId]
            );
            if (!userResult.rows.length) {
                await client.query('ROLLBACK');
                txOpen = false;
                return res.status(404).json({ message: 'User not found' });
            }
            if (!userResult.rows[0].password_hash) {
                await client.query('ROLLBACK');
                txOpen = false;
                return res.status(400).json({ message: "Signed in with Google? Use 'Reset via Email OTP' to set your password." });
            }

            const match = await bcrypt.compare(currentPassword, userResult.rows[0].password_hash);
            if (!match) {
                await client.query('ROLLBACK');
                txOpen = false;
                return res.status(400).json({ message: 'Current password is incorrect' });
            }

            const newHash = await bcrypt.hash(newPassword, 10);
            await client.query(`UPDATE users SET password_hash = $1, password_set = TRUE WHERE id = $2`, [newHash, userId]);
            await client.query(`DELETE FROM refresh_tokens WHERE user_id = $1`, [userId]);
            await client.query('COMMIT');
            txOpen = false;

            if (redisClient && redisClient.status === 'ready') {
                await redisClient.set(`token_revoked:${userId}`, Date.now().toString(), 'EX', 86400).catch(() => {});
            }

            return res.json({ message: 'Password changed successfully' });
        } catch (err) {
            if (txOpen) await client.query('ROLLBACK').catch(() => {});
            console.error('PUT /settings/change-password error:', err.message);
            return res.status(500).json({ message: "An internal server error occurred. Please try again." });
        } finally {
            client.release();
        }
    });
});

// ─── PUT /api/settings/notification-prefs ────────────────────────────────────
router.put(['/notification-prefs', '/notifications'], authenticateToken, async (req, res) => {
    try {
        const userId = req.user.userId || req.user.id;
        const prefs = req.body;

        await pool.query(
            `UPDATE users SET notification_prefs = $1 WHERE id = $2`,
            [JSON.stringify(prefs), userId]
        );
        res.json({ message: 'Preferences saved' });
    } catch (err) {
        console.error('PUT /settings/notification-prefs error:', err.message);
        res.status(500).json({ message: "An internal server error occurred. Please try again." });
    }
});

// ─── GET /api/settings/company (owner/admin only) ─────────────────────────────
router.get('/company', authenticateToken, async (req, res) => {
    try {
        if (req.user.role !== 'owner' && req.user.role !== 'admin') {
            return res.status(403).json({ message: 'Access denied' });
        }
        const company = await getCompanyForUser(req);
        if (!company) return res.status(404).json({ message: 'Company not found' });
        res.json(company);
    } catch (err) {
        console.error('GET /settings/company error:', err.message);
        res.status(500).json({ message: "An internal server error occurred. Please try again." });
    }
});

// ─── GET /api/settings/company-info (all authenticated users) ─────────────────
// Employees can read their company's info (read-only)
router.get('/company-info', authenticateToken, async (req, res) => {
    try {
        const company = await getCompanyForUser(req);
        if (!company) return res.status(404).json({ message: 'Company not found' });
        res.json(company);
    } catch (err) {
        console.error('GET /settings/company-info error:', err.message);
        res.status(500).json({ message: "An internal server error occurred. Please try again." });
    }
});

// ─── PUT /api/settings/company (owner/admin only) ─────────────────────────────
router.put('/company', authenticateToken, async (req, res) => {
    try {
        if (req.user.role !== 'owner' && req.user.role !== 'admin') {
            return res.status(403).json({ message: 'Access denied' });
        }

        const userId = req.user.userId || req.user.id;
        const jwtCompanyId = req.user.companyId;
        const { name, address, phone, contact_email, settings, company_id } = req.body;

        if (!name || !name.trim()) {
            return res.status(400).json({ message: 'Company name is required' });
        }

        // Resolve the integer companies.id
        let companyDbId = jwtCompanyId || null;
        if (!companyDbId) {
            const lookup = await pool.query(
                `SELECT c.id FROM companies c JOIN users u ON u.company_id = c.id WHERE u.id = $1`,
                [userId]
            );
            if (lookup.rows.length) companyDbId = lookup.rows[0].id;
        }
        if (!companyDbId) return res.status(404).json({ message: 'Company not found' });

        // Merge only allowlisted branding, tax, and bank fields into settings JSONB
        const existingRes = await pool.query(`SELECT settings FROM companies WHERE id = $1`, [companyDbId]);
        const existingSettings = existingRes.rows[0]?.settings || {};
        const safeSettingsInput = settings && typeof settings === 'object' ? settings : {};

        const mergedSettings = {
            ...existingSettings,
            legal_name: req.body.legal_name ?? safeSettingsInput.legal_name ?? existingSettings.legal_name ?? name.trim(),
            logo_url: req.body.logo_url ?? safeSettingsInput.logo_url ?? existingSettings.logo_url ?? '',
            gstin: req.body.gstin ?? safeSettingsInput.gstin ?? existingSettings.gstin ?? '',
            pan: req.body.pan ?? safeSettingsInput.pan ?? existingSettings.pan ?? '',
            cin: req.body.cin ?? safeSettingsInput.cin ?? existingSettings.cin ?? '',
            registration_number: req.body.registration_number ?? safeSettingsInput.registration_number ?? existingSettings.registration_number ?? '',
            city: req.body.city ?? safeSettingsInput.city ?? existingSettings.city ?? '',
            state: req.body.state ?? safeSettingsInput.state ?? existingSettings.state ?? '',
            country: req.body.country ?? safeSettingsInput.country ?? existingSettings.country ?? 'India',
            pincode: req.body.pincode ?? safeSettingsInput.pincode ?? existingSettings.pincode ?? '',
            website: req.body.website ?? safeSettingsInput.website ?? existingSettings.website ?? '',
            bank_name: req.body.bank_name ?? safeSettingsInput.bank_name ?? existingSettings.bank_name ?? '',
            account_number: req.body.account_number ?? safeSettingsInput.account_number ?? existingSettings.account_number ?? '',
            ifsc_code: req.body.ifsc_code ?? safeSettingsInput.ifsc_code ?? existingSettings.ifsc_code ?? '',
            upi_id: req.body.upi_id ?? safeSettingsInput.upi_id ?? existingSettings.upi_id ?? '',
            authorized_signatory_name: req.body.authorized_signatory_name ?? safeSettingsInput.authorized_signatory_name ?? existingSettings.authorized_signatory_name ?? '',
            stamp_url: req.body.stamp_url ?? safeSettingsInput.stamp_url ?? existingSettings.stamp_url ?? '',
            terms_and_conditions: req.body.terms_and_conditions ?? safeSettingsInput.terms_and_conditions ?? existingSettings.terms_and_conditions ?? '',
            default_notes: req.body.default_notes ?? safeSettingsInput.default_notes ?? existingSettings.default_notes ?? ''
        };

        const result = await pool.query(
            `UPDATE companies
             SET company_name   = $1,
                 address        = $2,
                 phone          = $3,
                 contact_email  = $4,
                 settings       = $5::jsonb,
                 updated_at     = NOW()
             WHERE id = $6
             RETURNING *`,
            [
                name.trim(),
                address?.trim() || null,
                phone?.trim() || null,
                contact_email?.trim() || null,
                JSON.stringify(mergedSettings),
                companyDbId,
            ]
        );

        const updatedCompany = await getCompanyForUser(req);
        res.json({ message: 'Company settings updated', company: updatedCompany });
    } catch (err) {
        console.error('PUT /settings/company error:', err.message);
        res.status(500).json({ message: "An internal server error occurred. Please try again." });
    }
});

// ─── POST /api/settings/avatar (Authenticated self-only profile photo upload) ─
const multer = require('multer');
const crypto = require('crypto');
const { cloudinary, hasCloudinaryConfig, deleteCloudinaryAsset } = require('../config/cloudinary');
const { requireValidFileSignature } = require('../utils/fileValidation');

const AVATAR_MAX_BYTES = 2 * 1024 * 1024; // 2 MB
const avatarUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: AVATAR_MAX_BYTES, files: 1 },
    fileFilter: (_req, file, cb) => {
        const allowed = ['image/jpeg', 'image/png', 'image/webp'];
        if (allowed.includes(String(file.mimetype || '').toLowerCase())) {
            return cb(null, true);
        }
        return cb(new Error('Only JPG, PNG, and WebP profile images are allowed.'));
    },
});

router.post(
    '/avatar',
    authenticateToken,
    (req, res, next) => {
        avatarUpload.single('avatar')(req, res, (err) => {
            if (err) {
                return res.status(400).json({ message: err.message || 'Invalid profile image upload.' });
            }
            next();
        });
    },
    requireValidFileSignature({
        allowedMimes: ['image/jpeg', 'image/png', 'image/webp'],
        fieldName: 'avatar',
        required: true,
    }),
    async (req, res) => {
        const userId = req.user.userId || req.user.id;
        const companyId = req.user.companyId || req.user.company_id || 'platform';
        if (!hasCloudinaryConfig) {
            return res.status(503).json({ message: 'Image storage is not configured.' });
        }
        try {
            const oldRes = await pool.query(
                "SELECT NULLIF(to_jsonb(u)->>'avatar_url', '') AS avatar_url FROM users u WHERE u.id = $1 LIMIT 1",
                [userId]
            );
            const oldUrl = oldRes.rows[0]?.avatar_url || null;

            const uploadResult = await new Promise((resolve, reject) => {
                const stream = cloudinary.uploader.upload_stream(
                    {
                        folder: `smarterp/avatars/${companyId}`,
                        resource_type: 'image',
                        public_id: `avatar_${userId}_${crypto.randomUUID()}`,
                        transformation: [{ width: 400, height: 400, crop: 'fill', gravity: 'face', quality: 'auto' }],
                    },
                    (error, result) => {
                        if (error) reject(error);
                        else resolve(result);
                    }
                );
                stream.end(req.file.buffer);
            });

            const avatarUrl = uploadResult.secure_url;
            await pool.query(
                'UPDATE users SET avatar_url = $1 WHERE id = $2',
                [avatarUrl, userId]
            );

            if (oldUrl) {
                await deleteCloudinaryAsset(oldUrl).catch(() => {});
            }

            return res.json({ success: true, avatar_url: avatarUrl });
        } catch (err) {
            if (err && err.code === '42703') {
                return res.status(503).json({ message: 'Profile photo storage migration (061_user_avatar_url.sql) is pending.' });
            }
            console.error('POST /settings/avatar error:', err.message);
            return res.status(500).json({ message: 'Failed to upload profile photo.' });
        }
    }
);

// ─── DELETE /api/settings/avatar (Remove own profile photo) ───────────────────
router.delete('/avatar', authenticateToken, async (req, res) => {
    const userId = req.user.userId || req.user.id;
    try {
        const oldRes = await pool.query(
            "SELECT NULLIF(to_jsonb(u)->>'avatar_url', '') AS avatar_url FROM users u WHERE u.id = $1 LIMIT 1",
            [userId]
        );
        const oldUrl = oldRes.rows[0]?.avatar_url || null;

        await pool.query('UPDATE users SET avatar_url = NULL WHERE id = $1', [userId]);

        if (oldUrl) {
            await deleteCloudinaryAsset(oldUrl).catch(() => {});
        }
        return res.json({ success: true, avatar_url: null });
    } catch (err) {
        if (err && err.code === '42703') {
            return res.status(503).json({ message: 'Profile photo storage migration (061_user_avatar_url.sql) is pending.' });
        }
        console.error('DELETE /settings/avatar error:', err.message);
        return res.status(500).json({ message: 'Failed to remove profile photo.' });
    }
});

module.exports = router;
