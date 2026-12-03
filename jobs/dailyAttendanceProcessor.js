const cron = require('node-cron');
const { pool } = require('../db');
const { storage } = require('../middleware/als');
const AttendancePolicy = require('../services/attendancePolicyService');
const {
  logAttendanceProcessorCompletion,
  logAttendanceProcessorFailure,
} = require('../services/attendanceProcessorLogger');
const logger = require('../utils/logger');
const { runWithPostgresAdvisoryLock } = require('../utils/scheduledTaskLock');

function attachProcessorErrorContext(error, context) {
  if (error && (typeof error === 'object' || typeof error === 'function')) {
    try {
      error.attendanceProcessorContext = context;
    } catch {
      // Preserve the original failure if its error object cannot be annotated.
    }
  }
}

async function processCompany(companyId, workDate, now = new Date()) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Use try_advisory_xact_lock so we never block and tie up a pool connection if another pass is running
    const lockRes = await client.query('SELECT pg_try_advisory_xact_lock(hashtext($1)) AS locked', [`attendance-run:${companyId}:${workDate}`]);
    if (!lockRes.rows[0]?.locked) {
      await client.query('ROLLBACK');
      return { date: workDate, due: false, skipped_locked: true };
    }
    const result = await AttendancePolicy.processCompanyDate(companyId, workDate, client, now);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

let _attendanceRunning = false;
let _attendanceTask = null;

async function runDailyAttendanceProcessing(now = new Date()) {
  if (_attendanceRunning) {
    logger.debug('Attendance processing pass already in progress. Skipping duplicate tick.');
    return [];
  }
  _attendanceRunning = true;
  const startedAt = Date.now();
  try {
    return await storage.run({ isWebRequest: false, bypassRls: true, role: 'system' }, async () => {
    const companies = await pool.query("SELECT id FROM companies WHERE COALESCE(status, 'active') = 'active' ORDER BY id");
    const results = [];
    for (const { id: companyId } of companies.rows) {
      // Company policies currently default to IST. The policy service resolves
      // the work date and due cutoff for that company's timezone.
      try {
        const policy = await AttendancePolicy.getCompanyPolicy(companyId, pool);
        const today = AttendancePolicy.localDate(now, policy.timezone);
        const candidates = [today];
        // Recover the previous work date after a restart, but never rewrite a
        // processed historical row. The task intentionally has no data migration.
        const yesterdayDate = new Date(AttendancePolicy.zonedDateTimeToUtc(today, '12:00', policy.timezone).getTime() - 86400000);
        const yesterday = AttendancePolicy.localDate(yesterdayDate, policy.timezone);
        candidates.unshift(yesterday);
        for (const workDate of candidates) {
          try {
            const outcome = await processCompany(companyId, workDate, now);
            results.push({ company_id: companyId, ...outcome });
          } catch (error) {
            attachProcessorErrorContext(error, { companyId, workDate });
            throw error;
          }
        }
      } catch (error) {
        if (!error?.attendanceProcessorContext) attachProcessorErrorContext(error, { companyId });
        throw error;
      }
    }
    logAttendanceProcessorCompletion(results, Date.now() - startedAt, logger);
    return results;
  });
  } finally {
    _attendanceRunning = false;
  }
}

function startDailyAttendanceProcessor() {
  // Tick every 5 minutes so transient failures retry promptly without saturating
  // the primary DB pool across all companies every 60 seconds.
  if (_attendanceTask) return;
  _attendanceTask = cron.schedule('*/5 * * * *', () => {
    void runWithPostgresAdvisoryLock('daily-attendance', async () => {
      try { return await runDailyAttendanceProcessing(); }
      catch (error) {
        logAttendanceProcessorFailure(error, logger);
        throw error;
      }
    });
  }, { timezone: 'Asia/Kolkata' });

  // Catch up a missed cutoff after process restart. Service-level due checks
  // ensure this never closes today's session before its configured cutoff.
  void runWithPostgresAdvisoryLock('daily-attendance', async () => {
    try { return await runDailyAttendanceProcessing(); }
    catch (error) {
      logAttendanceProcessorFailure(error, logger, 'startup recovery failed');
      throw error;
    }
  });
  logger.info('Daily attendance processor scheduled (policy cutoff, Asia/Kolkata)', { pid: process.pid });
}

function stopDailyAttendanceProcessor() {
  if (_attendanceTask) {
    _attendanceTask.stop();
    _attendanceTask = null;
  }
}

module.exports = { startDailyAttendanceProcessor, stopDailyAttendanceProcessor, runDailyAttendanceProcessing, processCompany };
