'use strict';

/**
 * scripts/migrate_cloudinary_authenticated.js
 *
 * Safe, opt-in migration script to move previously public Cloudinary employee
 * documents (/upload/) to authenticated delivery (/authenticated/).
 *
 * Default mode is DRY RUN (read-only). No assets or DB rows are modified
 * unless BOTH --apply AND CONFIRM_BACKUP_COMPLETE=true are supplied.
 * Original public assets are NOT deleted by this script so rollback remains
 * safe until you independently verify every migrated document.
 */

require('dotenv').config();
const { pool } = require('../db');
const { storage } = require('../middleware/als');
const { cloudinary, hasCloudinaryConfig } = require('../config/cloudinary');

const APPLY = process.argv.includes('--apply');
const BACKUP_CONFIRMED = process.env.CONFIRM_BACKUP_COMPLETE === 'true';

function parsePublicUploadUrl(fileUrl) {
  if (!fileUrl || typeof fileUrl !== 'string') return null;
  if (!fileUrl.includes('res.cloudinary.com') || !fileUrl.includes('/upload/')) return null;

  const parsed = new URL(fileUrl);
  const segments = parsed.pathname.split('/');
  const uploadIdx = segments.indexOf('upload');
  if (uploadIdx < 1) return null;

  const resourceType = segments[uploadIdx - 1];
  const afterUpload = segments.slice(uploadIdx + 1);
  if (afterUpload.length > 0 && /^v\d+$/.test(afterUpload[0])) {
    afterUpload.shift();
  }
  const publicIdWithExt = afterUpload.join('/');
  const publicId = resourceType === 'raw'
    ? publicIdWithExt
    : publicIdWithExt.replace(/\.[^.]+$/, '');

  return { resourceType, publicId, publicIdWithExt };
}

async function run() {
  if (!hasCloudinaryConfig) {
    console.error('Cloudinary is not configured. Aborting.');
    process.exit(1);
  }
  if (APPLY && !BACKUP_CONFIRMED) {
    console.error('Refusing to run with --apply without CONFIRM_BACKUP_COMPLETE=true.');
    process.exit(1);
  }

  console.log(`Mode: ${APPLY ? 'APPLY' : 'DRY RUN (no changes will be written)'}`);

  const result = await storage.run({ isWebRequest: false, bypassRls: true }, () =>
    pool.query(
      `SELECT id, company_id, file_url
         FROM employee_documents
        WHERE file_url LIKE '%res.cloudinary.com%'
          AND file_url LIKE '%/upload/%'
        ORDER BY created_at ASC`
    )
  );

  console.log(`Found ${result.rows.length} legacy public Cloudinary employee document(s).`);

  let migrated = 0;
  let skipped = 0;
  let failed = 0;

  for (const row of result.rows) {
    const info = parsePublicUploadUrl(row.file_url);
    if (!info || !info.publicId) {
      skipped += 1;
      continue;
    }
    if (!APPLY) {
      console.log(`[DRY RUN] Would migrate doc id=${row.id} company=${row.company_id} resourceType=${info.resourceType}`);
      migrated += 1;
      continue;
    }

    try {
      const renamed = await cloudinary.uploader.rename(
        info.publicId,
        info.publicId,
        {
          resource_type: info.resourceType,
          type: 'upload',
          to_type: 'authenticated',
          overwrite: false,
          invalidate: true,
        }
      );
      if (renamed?.secure_url) {
        await storage.run({ isWebRequest: false, bypassRls: true }, () =>
          pool.query(
            'UPDATE employee_documents SET file_url = $1 WHERE id = $2 AND company_id = $3',
            [renamed.secure_url, row.id, row.company_id]
          )
        );
        migrated += 1;
        console.log(`[MIGRATED] doc id=${row.id} company=${row.company_id}`);
      } else {
        failed += 1;
        console.warn(`[WARN] No secure_url returned for doc id=${row.id}`);
      }
    } catch (err) {
      failed += 1;
      console.error(`[ERROR] doc id=${row.id}: ${err.message}`);
    }
  }

  console.log(`Summary: migrated=${migrated}, skipped=${skipped}, failed=${failed}`);
  await pool.end();
}

if (require.main === module) {
  run().catch((err) => {
    console.error('Migration failed:', err.message);
    process.exit(1);
  });
}

module.exports = { parsePublicUploadUrl };
