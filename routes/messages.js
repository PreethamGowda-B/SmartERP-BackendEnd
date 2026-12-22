const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const multer = require('multer');
const { pool } = require('../db');
const { authenticateToken } = require('../middleware/authMiddleware');
const { authenticateCustomer } = require('../middleware/customerAuthMiddleware');
const jwt = require('jsonwebtoken');
const { selectRequestAuthToken } = require('../middleware/requestAuthToken');
const { authorizeMedia } = require('../services/mediaAuthorization');
const { createNotification, broadcastToUser } = require('../utils/notificationHelpers');
const { loadPlan, checkPlanLimit } = require('../middleware/planMiddleware');
const { storage } = require('../middleware/als');
const { redisClient } = require('../utils/redis');
const { cloudinary, hasCloudinaryConfig } = require('../config/cloudinary');
const { requireValidFileSignature } = require('../utils/fileValidation');
const { recordCompanyStorageUsage, removeCompanyStorageUsage } = require('../services/companyStorage');
const { measureDatabaseFileParameter, withOutboundOperation } = require('../utils/outboundBandwidth');
const { MAX_FILE_SIZE, handleMulterError } = require('../config/uploadLimits');

// Multer setup for message attachments (in-memory, then we upload manually)
const uploadMiddleware = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_FILE_SIZE }, // 5 MB – global SmartERP upload policy
  fileFilter: (_req, file, cb) => {
    const allowed = [
      'image/jpeg', 'image/png', 'image/gif', 'image/webp',
      'application/pdf', 'application/msword',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'text/plain',
      'audio/webm', 'audio/ogg', 'audio/mpeg', 'audio/mp4', 'audio/wav', 'audio/x-m4a', 'audio/aac'
    ];
    const baseMime = (file.mimetype || '').split(';')[0].trim().toLowerCase();
    cb(null, allowed.includes(baseMime));
  }
});

// ─── GET /api/messages/media/:id ─────────────────────────────────────────────
// Stream public/inline message media (photos, voice notes, attachments)
// Defined before authentication middleware so <img> and <audio> tags render without auth headers.
function authenticateMediaRequest(req, res, next) {
  const candidateToken = selectRequestAuthToken(req) || req.cookies?.customer_access_token;
  if (!candidateToken) {
    return res.status(401).json({ message: 'Not authenticated' });
  }

  let verified = null;
  const candidateSecrets = [
    process.env.CUSTOMER_JWT_SECRET,
    process.env.JWT_SECRET,
    process.env.JWT_SECRET_OLD
  ].filter(Boolean);

  for (const secret of candidateSecrets) {
    try {
      verified = jwt.verify(candidateToken, secret);
      break;
    } catch (_) {}
  }

  if (!verified) {
    return res.status(401).json({ message: 'Invalid or expired token' });
  }

  if (verified.role === 'customer') {
    const customerId = verified.id || verified.customerId || verified.userId;
    const companyId = verified.companyId || verified.company_id;
    req.customer = { ...verified, id: customerId, customerId, companyId, role: 'customer' };
    return storage.run(
      { isWebRequest: true, companyId, role: 'customer', userId: customerId, bypassRls: false },
      next
    );
  }

  return authenticateToken(req, res, next);
}

router.get('/media/:id', authenticateMediaRequest, async (req, res) => {
  try {
    const { id } = req.params;
    const principal = req.customer
      ? { type: 'customer', customerId: req.customer.id, companyId: req.customer.companyId, role: 'customer' }
      : { type: 'staff', userId: req.user.userId || req.user.id, companyId: req.user.companyId, role: req.user.role };
    const access = await authorizeMedia({ pool, principal, mediaId: id });
    if (!access.allowed) return res.status(access.status).json({ message: 'Media not found' });
    const result = await pool.query(
      `SELECT file_name, file_type, file_size, data FROM message_media_files WHERE id = $1`,
      [id]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ message: 'Media not found' });
    }
    const file = result.rows[0];
    res.setHeader('Content-Type', file.file_type || 'application/octet-stream');
    if (file.file_size) {
      res.setHeader('Content-Length', file.file_size);
    }
    res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(file.file_name || 'media')}"`);
    res.setHeader('Cache-Control', 'private, no-store');
    return res.send(file.data);
  } catch (err) {
    console.error('Error fetching media:', err);
    res.status(500).json({ message: 'Error retrieving media' });
  }
});

// Global protection: authentication + plan loading required for all message routes.
// Note: messages is available on all plans — no requireFeature gate here.
// Individual endpoints that need plan data (e.g. history_days) read from req.plan directly.
router.use(authenticateToken, loadPlan);

// ─── GET /api/messages/contacts ──────────────────────────────────────────────
// Get all users in the same company (excluding current user) with online status
router.get('/contacts', async (req, res) => {
  try {
    const currentUserId = req.user.userId || req.user.id;
    const companyId = req.user.companyId;

    // Fetch all company users except the current user
    const result = await pool.query(
      `SELECT id AS user_id, name, role
       FROM users
       WHERE company_id::text = $1
         AND id::text != $2
         AND (is_deleted IS NULL OR is_deleted = FALSE)
       ORDER BY role, name`,
      [String(companyId), String(currentUserId)]
    );

    const users = result.rows;

    // Enrich each user with online status using a SINGLE bulk Redis query
    const redisKey = `online_users:${companyId}`;
    let onlineMap = {};
    try {
      if (redisClient && redisClient.status === 'ready') {
        onlineMap = (await redisClient.hgetall(redisKey)) || {};
      }
    } catch (redisErr) {
      console.warn('⚠️ Redis hgetall failed for contacts online status:', redisErr.message);
    }

    const usersWithStatus = users.map((user) => ({
      ...user,
      online_status: Boolean(onlineMap[String(user.user_id)])
    }));

    res.json(usersWithStatus);
  } catch (err) {
    console.error('Error fetching contacts:', err);
    res.status(500).json({ message: 'Server error fetching contacts' });
  }
});

// ─── POST /api/messages/conversations/start ──────────────────────────────────
// Get-or-create a 1:1 conversation between current user and other_user_id
router.post('/conversations/start', async (req, res) => {
  try {
    const currentUserId = req.user.userId || req.user.id;
    const { other_user_id } = req.body;

    // Validate input
    if (!other_user_id) {
      return res.status(400).json({ message: 'other_user_id is required' });
    }

    // Verify both users belong to the same company with indexed lookup
    const usersCheck = await pool.query(
      `SELECT id, company_id FROM users WHERE id IN ($1::uuid, $2::uuid) AND (is_deleted IS NULL OR is_deleted = FALSE)`,
      [String(currentUserId), String(other_user_id)]
    );

    if (usersCheck.rows.length === 0) {
      return res.status(403).json({ message: 'One or both users not found' });
    }

    const c1 = usersCheck.rows.find(u => String(u.id) === String(currentUserId))?.company_id;
    const c2 = usersCheck.rows.find(u => String(u.id) === String(other_user_id))?.company_id;

    if (!c1 || !c2 || String(c1) !== String(c2)) {
      return res.status(403).json({ message: 'Users do not belong to the same company' });
    }

    const companyId = c1;

    // Check if a conversation already exists between the two users using indexed lookup
    const existing = await pool.query(
      `SELECT c.id FROM conversations c
       JOIN conversation_participants cp1 ON cp1.conversation_id = c.id AND cp1.user_id = $1::uuid
       JOIN conversation_participants cp2 ON cp2.conversation_id = c.id AND cp2.user_id = $2::uuid
       WHERE c.company_id = $3
       LIMIT 1`,
      [String(currentUserId), String(other_user_id), companyId]
    );

    if (existing.rows.length > 0) {
      return res.json({ conversation_id: existing.rows[0].id, created: false });
    }

    // No existing conversation — create one in a transaction
    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      const convResult = await client.query(
        `INSERT INTO conversations (company_id) VALUES ($1::integer) RETURNING id`,
        [parseInt(companyId, 10)]
      );
      const newConversationId = convResult.rows[0].id;

      await client.query(
        `INSERT INTO conversation_participants (conversation_id, user_id) VALUES ($1,$2),($1,$3)`,
        [newConversationId, currentUserId, other_user_id]
      );

      await client.query('COMMIT');

      return res.status(201).json({ conversation_id: newConversationId, created: true });
    } catch (txErr) {
      await client.query('ROLLBACK');
      throw txErr;
    } finally {
      client.release();
    }
  } catch (err) {
    console.error('Error starting conversation:', err);
    res.status(500).json({ message: 'Server error starting conversation' });
  }
});

// ─── POST /api/messages ───────────────────────────────────────────────────────
// Send a new message in a conversation
router.post('/', async (req, res) => {
  try {
    const senderId = req.user.userId || req.user.id;
    const companyId = req.user.companyId;

    // Accept conversation_id + content (new model), fall back to legacy message field
    const {
      conversation_id,
      content,
      message: legacyMessage,  // legacy fallback
      message_type: clientMessageType,
      attachment,               // { file_url, file_name, file_type, file_size, media_url, media_type }
    } = req.body;

    const msgContent = content ?? legacyMessage;
    const msgType = clientMessageType || (attachment?.media_type === 'audio' ? 'audio' : attachment?.file_type?.startsWith('image/') ? 'image' : attachment ? 'document' : 'text');

    // Validation
    if (!conversation_id) {
      return res.status(400).json({ message: 'conversation_id is required' });
    }
    // Allow empty content if there's an attachment
    if ((!msgContent || String(msgContent).trim().length === 0) && !attachment) {
      return res.status(400).json({ message: 'content cannot be empty' });
    }
    if (msgContent && String(msgContent).length > 2000) {
      return res.status(400).json({ message: 'Message too long (max 2000 characters)' });
    }

    // Verify requester is a participant AND resolve recipient in a single query
    const participantsResult = await pool.query(
      `SELECT user_id, (user_id::text = $2) AS is_sender
       FROM conversation_participants
       WHERE conversation_id = $1`,
      [conversation_id, String(senderId)]
    );
    const isParticipant = participantsResult.rows.some(r => r.is_sender);
    if (!isParticipant) {
      return res.status(403).json({ message: 'Access denied — you are not a participant in this conversation' });
    }
    const recipientId = participantsResult.rows.find(r => !r.is_sender)?.user_id ?? null;

    const trimmedContent = String(msgContent || '').trim();
    const mediaUrl = attachment?.media_url || attachment?.file_url || null;
    const mediaType = attachment?.media_type || null;
    const fileName = attachment?.file_name || null;
    const fileSize = attachment?.file_size || null;

    // Resolve company_id for strict multi-tenant isolation and RLS compliance
    let messageCompanyId = companyId || null;
    if (!messageCompanyId) {
      try {
        const convRow = await pool.query('SELECT company_id FROM conversations WHERE id = $1', [conversation_id]);
        messageCompanyId = convRow.rows[0]?.company_id || null;
      } catch (cErr) {
        // fallback
      }
    }

    // Cross-tenant attachment validation: Ensure media is not already owned by another company
    if (mediaUrl && messageCompanyId) {
      const mediaId = String(mediaUrl).match(/\/api\/messages\/media\/([0-9a-f-]{36})(?:$|\?)/i)?.[1];
      if (mediaId) {
        const existingOwnership = await pool.query(
          `SELECT DISTINCT company_id::text FROM (
             SELECT company_id::text FROM employee_documents WHERE file_url LIKE $1
             UNION ALL
             SELECT company_id::text FROM messages WHERE media_url LIKE $1
             UNION ALL
             SELECT j.company_id::text FROM job_messages jm JOIN jobs j ON j.id = jm.job_id WHERE jm.media_url LIKE $1
           ) owners WHERE company_id IS NOT NULL`,
          [`%/api/messages/media/${mediaId}%`]
        );
        if (existingOwnership.rows.some(r => String(r.company_id) !== String(messageCompanyId))) {
          return res.status(403).json({ message: 'Attachment belongs to another organization' });
        }
      }
    }

    // Helper to safely detect UUID format
    const isUUID = (val) => Boolean(val && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(val)));

    // Insert message — production messages table has both 'message' (old, NOT NULL) and 'content' (new) columns
    const safeSenderId = isUUID(senderId) ? String(senderId) : null;
    const safeRecipientId = isUUID(recipientId) ? String(recipientId) : null;
    // In SmartERP, company_id is an integer (e.g. 1) or text — NEVER cast it to UUID!
    const safeCompanyId = messageCompanyId != null && messageCompanyId !== '' && messageCompanyId !== 'null'
      ? messageCompanyId
      : null;

    let result;
    try {
      result = await pool.query(
        `INSERT INTO messages (
           conversation_id, sender_id, receiver_id, company_id,
           message, content, message_type,
           media_url, media_type, file_name, file_size, created_at
         )
         VALUES (
           $1::uuid,
           CASE WHEN $2::text IS NULL OR $2::text = '' THEN NULL ELSE $2::uuid END,
           CASE WHEN $3::text IS NULL OR $3::text = '' THEN NULL ELSE $3::uuid END,
           $4,
           $5, $5, COALESCE($6, 'text'),
           $7, $8, $9, $10, NOW()
         )
         RETURNING id, conversation_id, sender_id, content, message, message_type, media_url, media_type, file_name, file_size, created_at`,
        [
          conversation_id,
          safeSenderId,
          safeRecipientId,
          safeCompanyId,
          trimmedContent || (fileName || 'Attachment'),
          msgType,
          mediaUrl,
          mediaType,
          fileName,
          fileSize
        ]
      );
    } catch (insertErr) {
      // Fallback: if company_id column causes type error, retry without company_id
      if (insertErr.message && (insertErr.message.includes('company_id') || insertErr.message.includes('column') || insertErr.code === '42703')) {
        console.warn('⚠️ Retrying message insert without company_id:', insertErr.message);
        result = await pool.query(
          `INSERT INTO messages (
             conversation_id, sender_id, receiver_id,
             message, content, message_type,
             media_url, media_type, file_name, file_size, created_at
           )
           VALUES (
             $1::uuid,
             CASE WHEN $2::text IS NULL OR $2::text = '' THEN NULL ELSE $2::uuid END,
             CASE WHEN $3::text IS NULL OR $3::text = '' THEN NULL ELSE $3::uuid END,
             $4, $4, COALESCE($5, 'text'),
             $6, $7, $8, $9, NOW()
           )
           RETURNING id, conversation_id, sender_id, content, message, message_type, media_url, media_type, file_name, file_size, created_at`,
          [
            conversation_id,
            safeSenderId,
            safeRecipientId,
            trimmedContent || (fileName || 'Attachment'),
            msgType,
            mediaUrl,
            mediaType,
            fileName,
            fileSize
          ]
        );
      } else {
        throw insertErr;
      }
    }

    const sentMessage = result.rows[0];

    let senderName = req.user.name || null;
    const senderRole = req.user.role || 'employee';
    if (!senderName) {
      try {
        const senderInfo = await pool.query(
          `SELECT name FROM users WHERE id::text = $1 LIMIT 1`,
          [String(senderId)]
        );
        senderName = senderInfo.rows[0]?.name ?? 'User';
      } catch (infoErr) {
        senderName = 'User';
      }
    }

    // Build attachment payload for SSE (if any)
    const attachmentPayload = mediaUrl ? {
      file_url: mediaUrl,
      file_name: fileName,
      file_type: attachment?.file_type || mediaType || 'application/octet-stream',
      file_size: fileSize || 0,
      media_url: mediaUrl,
      media_type: mediaType || msgType,
    } : undefined;

    // Broadcast real-time SSE event immediately (non-blocking)
    if (recipientId) {
      try {
        broadcastToUser(recipientId, {
          type: 'new_message',
          data: {
            conversation_id,
            message_id: sentMessage.id,
            sender_id: senderId,
            sender_name: senderName,
            content: trimmedContent,
            message_type: msgType,
            created_at: sentMessage.created_at,
            ...(attachmentPayload ? { attachment: attachmentPayload } : {}),
          }
        });
      } catch (broadcastErr) {
        console.warn('⚠️ broadcastToUser failed:', broadcastErr.message);
      }
    }

    // Respond immediately so UI feels instant
    res.status(201).json({
      id: sentMessage.id,
      conversation_id: sentMessage.conversation_id,
      sender_id: sentMessage.sender_id,
      sender_name: senderName,
      content: sentMessage.content,
      message_type: sentMessage.message_type,
      created_at: sentMessage.created_at,
      is_mine: true,
      receipt: 'sent',
      ...(attachmentPayload ? { attachment: attachmentPayload } : {}),
    });

    // Update conversation timestamp & push notification in background
    setImmediate(async () => {
      await pool.query(
        `UPDATE conversations SET updated_at = NOW() WHERE id = $1`,
        [conversation_id]
      ).catch(() => {});

      if (recipientId) {
        try {
          const recipientInfo = await pool.query(
            `SELECT role FROM users WHERE id::text = $1`,
            [String(recipientId)]
          );
          const recipientRole = recipientInfo.rows[0]?.role ?? 'employee';
          const targetUrl = recipientRole === 'owner' || recipientRole === 'admin'
            ? '/owner/messages'
            : '/employee/messages';

          await createNotification({
            user_id: recipientId,
            company_id: companyId,
            type: 'message',
            title: 'New Message',
            message: `New message from ${senderName}`,
            priority: senderRole === 'owner' ? 'high' : 'medium',
            actor_id: senderId,
            data: {
              message_id: sentMessage.id,
              sender_id: senderId,
              conversation_id,
              url: targetUrl
            }
          });
        } catch (notifErr) {
          console.error('❌ Failed to send message notification in background:', notifErr);
        }
      }
    });
  } catch (err) {
    console.error('Error sending message:', err);
    res.status(500).json({ message: 'Server error sending message' });
  }
});

// ─── GET /api/messages/conversation/:conversationId ──────────────────────────
// Get paginated messages in a conversation (newest-first).
// Uses cursor-based pagination: pass ?before=<ISO timestamp> to page back.
// Returns up to 30 messages per request. Falls back to OFFSET only if no cursor given.
router.get('/conversation/:conversationId', async (req, res) => {
  try {
    const currentUserId = req.user.userId || req.user.id;
    const { conversationId } = req.params;
    const pageSize = 30;
    const historyDays = req.plan?.messages_history_days ?? 30;

    // cursor = ISO timestamp of the oldest message the client already has.
    // When omitted, fetch the very latest messages.
    const before = req.query.before ? new Date(req.query.before) : null;
    // Legacy page-based fallback (page=1 → no offset, page=2+ → offset)
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const legacyOffset = before ? 0 : (page - 1) * pageSize;

    // Verify requester is a participant
    const participantCheck = await pool.query(
      `SELECT id FROM conversation_participants WHERE conversation_id = $1 AND user_id::text = $2`,
      [conversationId, String(currentUserId)]
    );
    if (participantCheck.rows.length === 0) {
      return res.status(403).json({ message: 'Access denied — you are not a participant in this conversation' });
    }

    // Cursor-based: WHERE created_at < :before (uses index on conversation_id, created_at)
    // Legacy OFFSET fallback when no cursor is provided (page 1 is equivalent)
    let queryText, queryParams;
    if (before && !isNaN(before.getTime())) {
      queryText = `
        SELECT m.id, m.conversation_id, m.sender_id, u.name AS sender_name,
               COALESCE(m.content, m.message) AS content,
               COALESCE(m.message_type, 'text') AS message_type,
               m.media_url, m.media_type, m.file_name, m.file_size, m.duration,
               m.erp_record_type, m.erp_record_id,
               m.created_at,
               CASE WHEN m.sender_id::text = $1 THEN true ELSE false END AS is_mine
         FROM messages m
         JOIN users u ON u.id = m.sender_id
        WHERE m.conversation_id = $2
          AND m.created_at >= NOW() - ($3 * INTERVAL '1 day')
          AND m.created_at < $5
        ORDER BY m.created_at DESC
        LIMIT $4`;
      queryParams = [String(currentUserId), conversationId, historyDays, pageSize + 1, before.toISOString()];
    } else {
      queryText = `
        SELECT m.id, m.conversation_id, m.sender_id, u.name AS sender_name,
               COALESCE(m.content, m.message) AS content,
               COALESCE(m.message_type, 'text') AS message_type,
               m.media_url, m.media_type, m.file_name, m.file_size, m.duration,
               m.erp_record_type, m.erp_record_id,
               m.created_at,
               CASE WHEN m.sender_id::text = $1 THEN true ELSE false END AS is_mine
         FROM messages m
         JOIN users u ON u.id = m.sender_id
        WHERE m.conversation_id = $2
          AND m.created_at >= NOW() - ($3 * INTERVAL '1 day')
        ORDER BY m.created_at DESC
        LIMIT $4 OFFSET $5`;
      queryParams = [String(currentUserId), conversationId, historyDays, pageSize + 1, legacyOffset];
    }

    const result = await pool.query(queryText, queryParams);

    const fetched = result.rows;
    const hasMore = fetched.length > pageSize;
    const sliced = hasMore ? fetched.slice(0, pageSize) : fetched;

    const messages = sliced.map((row) => {
      const mediaUrl = row.media_url;
      const isImg = row.message_type === 'image' || (row.media_type && row.media_type.startsWith('image'));
      const isAud = row.message_type === 'audio' || (row.media_type && row.media_type.startsWith('audio'));
      const mediaType = isImg ? 'image' : isAud ? 'audio' : (row.media_type || (mediaUrl ? 'document' : null));

      const attachment = mediaUrl ? {
        file_url: mediaUrl,
        media_url: mediaUrl,
        file_name: row.file_name || (isAud ? 'Voice Note' : isImg ? 'Photo' : 'Attachment'),
        file_type: isImg ? 'image/jpeg' : isAud ? 'audio/webm' : 'application/octet-stream',
        media_type: mediaType,
        file_size: row.file_size || 0,
      } : undefined;

      return { ...row, attachment };
    });

    // Return the oldest message timestamp as the next cursor for the frontend
    const nextCursor = hasMore && sliced.length > 0
      ? sliced[sliced.length - 1].created_at
      : null;

    res.json({ messages, has_more: hasMore, next_cursor: nextCursor });
  } catch (err) {
    console.error('Error fetching conversation:', err);
    res.status(500).json({ message: 'Server error fetching conversation' });
  }
});

// ─── GET /api/messages/conversations ─────────────────────────────────────────
// Get list of all conversations for the current user — conversation-model-based
router.get('/conversations', async (req, res) => {
  try {
    const currentUserId = req.user.userId || req.user.id;
    const companyId = req.user.companyId;

    const result = await pool.query(
      `SELECT
        c.id AS conversation_id,
        other_u.id AS other_user_id,
        other_u.name AS other_user_name,
        other_u.role AS other_user_role,
        LEFT(COALESCE(last_msg.content, last_msg.message), 80) AS last_message,
        last_msg.created_at AS last_message_time,
        CASE WHEN last_msg.sender_id::text = $1 THEN true ELSE false END AS is_last_message_mine,
        COALESCE((
          SELECT COUNT(*)
          FROM messages m2
          WHERE m2.conversation_id = c.id
            AND m2.sender_id::text != $1
            AND (my_cp.last_read_at IS NULL OR m2.created_at > my_cp.last_read_at)
        ), 0) AS unread_count,
        c.updated_at
      FROM conversations c
      JOIN conversation_participants my_cp ON my_cp.conversation_id = c.id AND my_cp.user_id::text = $1
      JOIN conversation_participants other_cp ON other_cp.conversation_id = c.id AND other_cp.user_id::text != $1
      JOIN users other_u ON other_u.id = other_cp.user_id
      LEFT JOIN LATERAL (
        SELECT content, message, sender_id, created_at
        FROM messages
        WHERE conversation_id = c.id
        ORDER BY created_at DESC
        LIMIT 1
      ) last_msg ON true
      WHERE c.company_id::text = $2
        AND (other_u.is_deleted IS NULL OR other_u.is_deleted = FALSE)
      ORDER BY c.updated_at DESC NULLS LAST`,
      [String(currentUserId), String(companyId)]
    );

    const redisKey = `online_users:${companyId}`;
    let onlineMap = {};
    try {
      if (redisClient && redisClient.status === 'ready') {
        onlineMap = (await redisClient.hgetall(redisKey)) || {};
      }
    } catch (redisErr) {
      console.warn('⚠️ Redis hgetall failed for conversations online status:', redisErr.message);
    }

    const rows = result.rows.map((row) => ({
      conversation_id: row.conversation_id,
      other_user_id: row.other_user_id,
      other_user_name: row.other_user_name,
      other_user_role: row.other_user_role,
      last_message: row.last_message ?? null,
      last_message_time: row.last_message_time ? new Date(row.last_message_time).toISOString() : null,
      unread_count: parseInt(row.unread_count, 10),
      is_last_message_mine: row.is_last_message_mine ?? false,
      other_user_online: Boolean(onlineMap[String(row.other_user_id)]),
    }));

    res.json(rows);
  } catch (err) {
    console.error('Error fetching conversations:', err);
    res.status(500).json({ message: 'Server error fetching conversations' });
  }
});

// ─── PATCH /api/messages/conversation/:conversationId/read ───────────────────
// Mark conversation as read for the current user via last_read_at
router.patch('/conversation/:conversationId/read', async (req, res) => {
  try {
    const currentUserId = req.user.userId || req.user.id;
    const { conversationId } = req.params;

    // Verify participant membership
    const participantCheck = await pool.query(
      `SELECT id FROM conversation_participants WHERE conversation_id = $1 AND user_id::text = $2`,
      [conversationId, String(currentUserId)]
    );
    if (participantCheck.rows.length === 0) {
      return res.status(403).json({ message: 'Access denied — you are not a participant in this conversation' });
    }

    await pool.query(
      `UPDATE conversation_participants SET last_read_at = NOW() WHERE conversation_id = $1 AND user_id::text = $2`,
      [conversationId, String(currentUserId)]
    );

    // Upsert read receipts for all unread messages in this conversation sent by the other participant
    const unreadMessages = await pool.query(
      `SELECT id FROM messages
       WHERE conversation_id = $1
         AND sender_id::text != $2
         AND created_at >= COALESCE(
           (SELECT last_read_at FROM conversation_participants
            WHERE conversation_id = $1 AND user_id::text = $2),
           '1970-01-01'
         )`,
      [conversationId, String(currentUserId)]
    );

    if (unreadMessages.rows.length > 0) {
      const messageIds = unreadMessages.rows.map(r => r.id);

      // Single batched upsert for read receipts (replaces N+1 sequential INSERTs)
      await pool.query(
        `INSERT INTO message_read_receipts (message_id, user_id, status, created_at)
         SELECT msg_id, $2::UUID, 'read', NOW()
         FROM UNNEST($1::UUID[]) AS msg_id
         ON CONFLICT (message_id, user_id, status) DO NOTHING`,
        [messageIds, String(currentUserId)]
      );

      // Find the sender of these messages (the other participant) to broadcast receipt_update
      const senderResult = await pool.query(
        `SELECT DISTINCT sender_id FROM messages WHERE id = ANY($1::UUID[])`,
        [messageIds]
      );

      for (const { sender_id } of senderResult.rows) {
        if (String(sender_id) !== String(currentUserId)) {
          try {
            broadcastToUser(sender_id, {
              type: 'receipt_update',
              data: {
                conversation_id: conversationId,
                message_ids: messageIds,
                status: 'read'
              }
            });
          } catch { /* non-critical */ }
        }
      }
    }

    res.json({ success: true });
  } catch (err) {
    console.error('Error marking conversation as read:', err);
    res.status(500).json({ message: 'Server error marking conversation as read' });
  }
});

// ─── GET /api/messages/unread-count ──────────────────────────────────────────
// Get total unread message count across all conversations — conversation-model-based
router.get('/unread-count', async (req, res) => {
  try {
    const currentUserId = req.user.userId || req.user.id;
    const companyId = req.user.companyId;

    const result = await pool.query(
      `SELECT COALESCE(SUM(sub.cnt), 0) AS count
       FROM (
         SELECT COUNT(*) AS cnt
         FROM conversations c
         JOIN conversation_participants my_cp ON my_cp.conversation_id = c.id AND my_cp.user_id::text = $1
         WHERE c.company_id::text = $2
           AND EXISTS (
             SELECT 1 FROM messages m
             WHERE m.conversation_id = c.id
               AND m.sender_id::text != $1
               AND (my_cp.last_read_at IS NULL OR m.created_at > my_cp.last_read_at)
           )
       ) sub`,
      [String(currentUserId), String(companyId)]
    );

    res.json({ count: parseInt(result.rows[0].count, 10) });
  } catch (err) {
    console.error('Error fetching unread count:', err);
    res.status(500).json({ message: 'Server error fetching unread count' });
  }
});

// ─── GET /api/messages/search ─────────────────────────────────────────────────
// Search messages within a conversation using ILIKE
router.get('/search', async (req, res) => {
  try {
    const currentUserId = req.user.userId || req.user.id;
    const companyId = req.user.companyId;
    const { q, conversationId } = req.query;

    // Validate required params
    if (!conversationId) {
      return res.status(400).json({ message: 'conversationId is required' });
    }
    if (!q || String(q).trim().length < 2) {
      return res.status(400).json({ message: 'q must be at least 2 characters' });
    }

    // Verify requester is a participant
    const participantCheck = await pool.query(
      `SELECT id FROM conversation_participants WHERE conversation_id = $1 AND user_id::text = $2`,
      [conversationId, String(currentUserId)]
    );
    if (participantCheck.rows.length === 0) {
      return res.status(403).json({ message: 'Access denied — you are not a participant in this conversation' });
    }

    const searchPattern = `%${q.trim()}%`;

    const result = await pool.query(
      `SELECT m.id, m.conversation_id, m.sender_id, u.name AS sender_name,
              COALESCE(m.content, m.message) AS content,
              m.created_at,
              CASE WHEN m.sender_id::text = $1 THEN true ELSE false END AS is_mine
       FROM messages m
       JOIN users u ON u.id = m.sender_id
       WHERE m.conversation_id = $2
         AND m.company_id::text = $3
         AND COALESCE(m.content, m.message) ILIKE $4
       ORDER BY m.created_at DESC
       LIMIT 50`,
      [String(currentUserId), conversationId, String(companyId), searchPattern]
    );

    res.json(result.rows);
  } catch (err) {
    console.error('Error searching messages:', err);
    res.status(500).json({ message: 'Server error searching messages' });
  }
});

// ─── GET /api/messages/owner ─────────────────────────────────────────────────
// Get owner user ID (helper endpoint for employees)
router.get('/owner', async (req, res) => {
  try {
    const companyId = req.user.companyId;

    console.log(`🔍 Fetching owner for employee ${req.user.userId} (Company: ${companyId})`);

    let result;

    // Strict company isolation: only return owners for the current employee's company
    if (companyId) {
      result = await pool.query(
        `SELECT id, name, email 
                 FROM users 
                 WHERE (role = 'owner' OR role = 'admin') 
                 AND company_id = $1
                 ORDER BY role DESC
                 LIMIT 1`,
        [companyId]
      );
    }

    if (!result || result.rows.length === 0) {
      console.error(`❌ No owner found for company ${companyId}`);
      return res.status(404).json({ message: 'Owner not found' });
    }

    const owner = result.rows[0];
    console.log(`✅ Found owner: ${owner.name} (${owner.id})`);
    res.json(owner);
  } catch (err) {
    console.error('Error fetching owner:', err);
    res.status(500).json({ message: 'Server error fetching owner' });
  }
});


// ─── GET /api/messages/job/:jobId ─────────────────────────────────────────────
// Get full message history for a specific job (employee and owner/admin)
router.get('/job/:jobId', async (req, res) => {
  try {
    const employeeId = req.user.userId || req.user.id;
    const companyId = req.user.companyId;
    const userRole = req.user.role;
    const isOwnerOrAdmin = ['owner', 'admin', 'super_admin'].includes(userRole);
    const { jobId } = req.params;

    // Verify employee is assigned to this job or owner/admin of the company
    let jobCheck;
    if (isOwnerOrAdmin) {
      jobCheck = await pool.query(
        'SELECT id FROM jobs WHERE id = $1 AND company_id::text = $2',
        [jobId, String(companyId)]
      );
    } else {
      jobCheck = await pool.query(
        'SELECT id FROM jobs WHERE id = $1 AND assigned_to::text = $2 AND company_id::text = $3',
        [jobId, String(employeeId), String(companyId)]
      );
    }
    if (jobCheck.rows.length === 0) {
      return res.status(403).json({ message: 'Access denied' });
    }

    const result = await pool.query(
      `SELECT id, sender_type, sender_id, sender_name, message, media_url, media_type, file_name, file_size,
              read_by_employee, read_by_customer, created_at
       FROM job_messages
       WHERE job_id = $1
       ORDER BY created_at ASC
       LIMIT 200`,
      [jobId]
    );

    // Mark customer messages as read by employee/staff
    pool.query(
      `UPDATE job_messages SET read_by_employee = TRUE
       WHERE job_id = $1 AND sender_type = 'customer' AND read_by_employee = FALSE`,
      [jobId]
    ).catch(() => {});

    res.json(result.rows);
  } catch (err) {
    console.error('Error fetching job messages:', err);
    res.status(500).json({ message: 'Server error' });
  }
});

// ─── POST /api/messages/job/:jobId ────────────────────────────────────────────
// Employee or Owner/Admin sends a message in a job chat
router.post('/job/:jobId', async (req, res) => {
  try {
    const employeeId = req.user.userId || req.user.id;
    const companyId = req.user.companyId;
    const userRole = req.user.role;
    const isOwnerOrAdmin = ['owner', 'admin', 'super_admin'].includes(userRole);
    const { jobId } = req.params;
    const { message } = req.body;

    if (!message || !message.trim()) {
      return res.status(400).json({ message: 'Message cannot be empty' });
    }

    // Verify access
    let jobCheck;
    if (isOwnerOrAdmin) {
      jobCheck = await pool.query(
        `SELECT j.id, j.customer_id, u.name AS employee_name
         FROM jobs j
         LEFT JOIN users u ON u.id::text = $2
         WHERE j.id = $1 AND j.company_id::text = $3`,
        [jobId, String(employeeId), String(companyId)]
      );
    } else {
      jobCheck = await pool.query(
        `SELECT j.id, j.customer_id, u.name AS employee_name
         FROM jobs j
         LEFT JOIN users u ON u.id = j.assigned_to
         WHERE j.id = $1 AND j.assigned_to::text = $2 AND j.company_id::text = $3`,
        [jobId, String(employeeId), String(companyId)]
      );
    }
    if (jobCheck.rows.length === 0) {
      return res.status(403).json({ message: 'Access denied — you do not have permission for this job' });
    }

    const job = jobCheck.rows[0];
    const senderName = job.employee_name || (isOwnerOrAdmin ? 'Owner' : 'Technician');

    const safeCompanyId = job.company_id != null ? String(job.company_id) : String(companyId);

    // Insert message
    const result = await pool.query(
      `INSERT INTO job_messages (job_id, sender_type, sender_id, sender_name, message, company_id, read_by_employee, read_by_customer)
       VALUES ($1, 'employee', $2, $3, $4, $5, TRUE, FALSE)
       RETURNING id, sender_type, sender_id, sender_name, message, media_url, media_type, file_name, file_size,
         read_by_employee, read_by_customer, created_at`,
      [jobId, String(employeeId), senderName, message.trim(), safeCompanyId]
    );

    const newMessage = result.rows[0];

    // Publish SSE to customer portal (uses top-level { redisClient })
    try {
      if (redisClient && redisClient.status === 'ready') {
        redisClient.publish(
          `customer_job_events:${jobId}`,
          JSON.stringify({ type: 'chat_message', jobId, message: newMessage })
        ).catch(() => { });
      }
    } catch { }

    res.status(201).json(newMessage);

    // Notify customer asynchronously after returning HTTP response
    if (job.customer_id) {
      setImmediate(() => {
        const { createCustomerPortalNotification } = require('../utils/notificationHelpers');
        createCustomerPortalNotification({
          customerId: job.customer_id,
          companyId: String(companyId),
          type: 'customer_message',
          title: isOwnerOrAdmin ? 'New Message from Management' : 'New Message from Technician',
          message: `${senderName}: ${message.trim().substring(0, 60)}${message.length > 60 ? '…' : ''}`,
          jobId,
          url: `/customer/job/${jobId}`,
        }).catch(() => { });
      });
    }
  } catch (err) {
    console.error('Error sending job message:', err);
    res.status(500).json({ message: 'Server error' });
  }
});

// ─── GET /api/messages/job-conversations ─────────────────────────────────────
// Returns list of job conversations:
// - Employee: where they are assigned_to
// - Owner/Admin: all company job conversations with customers
// Each item includes last_message, unread_count, customer name
router.get('/job-conversations', async (req, res) => {
  try {
    const employeeId = req.user.userId || req.user.id;
    const companyId = req.user.companyId;
    const userRole = req.user.role;
    const isOwnerOrAdmin = ['owner', 'admin', 'super_admin'].includes(userRole);

    let query;
    let queryParams;

    if (isOwnerOrAdmin) {
      query = `SELECT
          j.id              AS job_id,
          j.title           AS job_title,
          j.status          AS job_status,
          j.employee_status,
          j.customer_id,
          c.name            AS customer_name,
          c.email           AS customer_email,
          jm_stats.last_message_time,
          jm_stats.last_message,
          COALESCE(jm_stats.total_messages, 0) AS total_messages,
          COALESCE(jm_stats.unread_count, 0)   AS unread_count
       FROM jobs j
       LEFT JOIN customers c ON c.id = j.customer_id
       LEFT JOIN LATERAL (
         SELECT
           MAX(jm.created_at) AS last_message_time,
           (ARRAY_AGG(COALESCE(NULLIF(jm.message, ''), '📎 ' || jm.file_name, '') ORDER BY jm.created_at DESC))[1] AS last_message,
           COUNT(*)::int AS total_messages,
           COUNT(*) FILTER (WHERE jm.sender_type = 'customer' AND jm.read_by_employee = false)::int AS unread_count
         FROM job_messages jm
         WHERE jm.job_id = j.id
       ) jm_stats ON TRUE
       WHERE j.company_id::text = $1
         AND j.customer_id IS NOT NULL
       ORDER BY jm_stats.last_message_time DESC NULLS LAST`;
      queryParams = [String(companyId)];
    } else {
      query = `SELECT
          j.id              AS job_id,
          j.title           AS job_title,
          j.status          AS job_status,
          j.employee_status,
          j.customer_id,
          c.name            AS customer_name,
          c.email           AS customer_email,
          jm_stats.last_message_time,
          jm_stats.last_message,
          COALESCE(jm_stats.total_messages, 0) AS total_messages,
          COALESCE(jm_stats.unread_count, 0)   AS unread_count
       FROM jobs j
       LEFT JOIN customers c ON c.id = j.customer_id
       LEFT JOIN LATERAL (
         SELECT
           MAX(jm.created_at) AS last_message_time,
           (ARRAY_AGG(COALESCE(NULLIF(jm.message, ''), '📎 ' || jm.file_name, '') ORDER BY jm.created_at DESC))[1] AS last_message,
           COUNT(*)::int AS total_messages,
           COUNT(*) FILTER (WHERE jm.sender_type = 'customer' AND jm.read_by_employee = false)::int AS unread_count
         FROM job_messages jm
         WHERE jm.job_id = j.id
       ) jm_stats ON TRUE
       WHERE j.assigned_to::text = $1
         AND j.company_id::text = $2
         AND j.customer_id IS NOT NULL
       ORDER BY jm_stats.last_message_time DESC NULLS LAST`;
      queryParams = [String(employeeId), String(companyId)];
    }

    const result = await pool.query(query, queryParams);
    res.json(result.rows);
  } catch (err) {
    console.error('GET /messages/job-conversations error:', err.message);
    res.status(500).json({ message: 'Server error' });
  }
});

// ─── POST /api/messages/typing ───────────────────────────────────────────────
// Broadcast a typing_indicator SSE event to the other participant — NOT persisted
router.post('/typing', async (req, res) => {
  try {
    const senderId = req.user.userId || req.user.id;
    const { conversation_id, typing } = req.body;

    if (!conversation_id) {
      return res.status(400).json({ message: 'conversation_id is required' });
    }

    // Verify sender is a participant
    const participantCheck = await pool.query(
      `SELECT id FROM conversation_participants WHERE conversation_id = $1 AND user_id::text = $2`,
      [conversation_id, String(senderId)]
    );
    if (participantCheck.rows.length === 0) {
      return res.status(403).json({ message: 'Access denied' });
    }

    // Get other participant
    const otherResult = await pool.query(
      `SELECT user_id FROM conversation_participants WHERE conversation_id = $1 AND user_id::text != $2`,
      [conversation_id, String(senderId)]
    );
    const recipientId = otherResult.rows[0]?.user_id ?? null;

    // Get sender name
    const senderInfo = await pool.query(
      `SELECT name FROM users WHERE id::text = $1`,
      [String(senderId)]
    );
    const senderName = senderInfo.rows[0]?.name ?? 'Someone';

    if (recipientId) {
      try {
        broadcastToUser(recipientId, {
          type: 'typing_indicator',
          data: {
            conversation_id,
            user_id: senderId,
            user_name: senderName,
            typing: !!typing
          }
        });
      } catch { /* non-critical */ }
    }

    res.json({ success: true });
  } catch (err) {
    console.error('Error broadcasting typing indicator:', err);
    res.status(500).json({ message: 'Server error' });
  }
});

// ─── POST /api/messages/upload ────────────────────────────────────────────────
// Upload a file attachment for a message. Returns file metadata.
router.post(
  '/upload',
  uploadMiddleware.single('attachment'),
  handleMulterError,
  requireValidFileSignature({
    allowedMimes: [
      'image/jpeg', 'image/png', 'image/webp', 'image/gif', 'application/pdf',
      'audio/webm', 'audio/ogg', 'audio/mpeg', 'audio/mp4', 'audio/wav', 'audio/x-m4a', 'audio/aac'
    ],
    fieldName: 'attachment',
    required: true
  }),
  checkPlanLimit('storage', { getRequestedUsage: (req) => req.file?.size || 0 }),
  async (req, res) => {
    let companyId = null;
    let storageKey = null;
    try {
      if (!req.file) {
        return res.status(400).json({ message: 'No file provided' });
      }

      const { originalname, mimetype, size, buffer, validatedMime } = req.file;
      const cleanMime = (validatedMime || mimetype || '').split(';')[0].trim().toLowerCase();
      const isImage = cleanMime.startsWith('image/');
      const isAudio = cleanMime.startsWith('audio/');
      companyId = req.user?.companyId || req.user?.company_id;
      const folder = `smarterp/${companyId || 'global'}/messages`;
      storageKey = `message-upload:${crypto.randomUUID()}`;
      await recordCompanyStorageUsage(companyId, storageKey, size, 'message_attachment');

      let fileUrl = null;

      // 1. Attempt upload to Cloudinary if credentials are configured
      if (hasCloudinaryConfig) {
        try {
          const isDocument = !isImage && !isAudio;
          const rawExt = isDocument
            ? (cleanMime === 'application/pdf' ? '.pdf' : (require('path').extname(originalname || '').toLowerCase().replace(/[^a-z0-9.]/g, '').slice(0, 10) || ''))
            : '';
          const uploadResult = await withOutboundOperation('cloudinary', 'message_attachment_upload', () => new Promise((resolve, reject) => {
            const stream = cloudinary.uploader.upload_stream(
              {
                folder,
                resource_type: isImage ? 'image' : isAudio ? 'video' : 'raw',
                public_id: `msg_${crypto.randomUUID()}${rawExt}`,
                ...(isImage && { transformation: [{ width: 1200, crop: 'limit' }] })
              },
              (error, result) => {
                if (error) reject(error);
                else resolve(result);
              }
            );
            stream.end(buffer);
          }), { responsibleModule: 'routes/messages' });
          if (uploadResult && uploadResult.secure_url) {
            fileUrl = uploadResult.secure_url;
          }
        } catch (cloudErr) {
          console.warn('⚠️ Cloudinary upload failed, falling back to database media storage:', cloudErr.message);
        }
      }

      // 2. High-performance, resilient fallback: store binary buffer in PostgreSQL message_media_files
      if (!fileUrl) {
        const insertRes = await measureDatabaseFileParameter({
          operation: 'message_attachment_fallback_insert',
          fileBytes: buffer.byteLength,
          run: () => pool.query(
            `INSERT INTO message_media_files (file_name, file_type, file_size, data, company_id, uploaded_by)
             VALUES ($1, $2, $3, $4, $5, $6)
             RETURNING id`,
            [originalname || (isAudio ? 'voicenote.webm' : 'attachment'), cleanMime, size, buffer, String(companyId || ''), String(req.user?.userId || req.user?.id || '')]
          ),
        });
        const mediaId = insertRes.rows[0].id;
        const configuredBase = process.env.BASE_URL || process.env.BACKEND_URL ||
          (process.env.NODE_ENV === 'production' ? 'https://api.prozync.in' : null);
        const baseOrigin = configuredBase
          ? configuredBase.replace(/\/+$/, '')
          : `${req.protocol === 'http' && !req.secure ? 'http' : 'https'}://${req.get('host') || 'localhost:4000'}`;
        fileUrl = `${baseOrigin}/api/messages/media/${mediaId}`;
      }

      res.json({
        url: fileUrl,
        file_url: fileUrl,
        media_url: fileUrl,
        file_name: originalname || (isAudio ? 'Voice Note' : 'Attachment'),
        file_type: cleanMime,
        media_type: isImage ? 'image' : isAudio ? 'audio' : 'document',
        file_size: size
      });
    } catch (err) {
      if (typeof storageKey !== 'undefined' && storageKey) {
        await removeCompanyStorageUsage(companyId, storageKey).catch(() => {});
      }
      console.error('Error uploading message attachment:', err);
      res.status(500).json({ message: 'File upload failed: ' + (err.message || 'Server error') });
    }
  }
);

module.exports = router;

