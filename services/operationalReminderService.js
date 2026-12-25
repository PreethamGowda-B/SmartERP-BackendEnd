'use strict';
const AttendancePolicy = require('./attendancePolicyService');

const REMINDER_LEAD_MINUTES = 15;
const TASK_REVIEW_WINDOW_MINUTES = 60;
const timeMinutes = time => Number(time.slice(0,2))*60+Number(time.slice(3));
const formatMinute = value => String(Math.floor(value/60)).padStart(2,'0')+':'+String(value%60).padStart(2,'0');

// Align the notification deadline with the policy actually used by clock-in.
// A zero-grace shift can open exactly at its late limit: tell staff to be ready,
// rather than instructing them to clock in before the system permits it.
function reminderWindows(now, policyInput) {
  const policy = AttendancePolicy.validatePolicy(policyInput);
  const date = AttendancePolicy.localDate(now, policy.timezone);
  const minutes = AttendancePolicy.localMillisecondsOfDay(now, policy.timezone)/60000;
  const start = timeMinutes(policy.shiftStart);
  const opens = timeMinutes(policy.earliestClockIn);
  const deadline = Math.min(timeMinutes(policy.lateThreshold)+policy.gracePeriodMinutes,timeMinutes(policy.clockInCutoff));
  const workingDay = new Date(date+'T12:00:00Z').getUTCDay() !== 0; // existing Mon-Sat schedule
  return {
    date, opensAt: policy.earliestClockIn, deadlineAt: formatMinute(deadline),
    attendanceDue: workingDay && opens <= deadline && minutes >= Math.max(0,deadline-REMINDER_LEAD_MINUTES) && minutes < deadline,
    taskReviewDue: workingDay && minutes >= start && minutes < Math.min(start+TASK_REVIEW_WINDOW_MINUTES,timeMinutes(policy.shiftEnd)),
    dayStart: AttendancePolicy.zonedDateTimeToUtc(date,'00:00',policy.timezone).toISOString(),
    deadlineUtc: AttendancePolicy.zonedDateTimeToUtc(date,formatMinute(deadline),policy.timezone).toISOString(),
  };
}

const activeEmployee = "u.role = 'employee' AND u.is_active = TRUE AND u.company_id::text = $1::text";
const notOnLeave = `NOT EXISTS (
  SELECT 1 FROM hr_employee_requests l
  WHERE l.company_id::text = u.company_id::text AND l.user_id::text = u.id::text
    AND l.request_type = 'leave' AND l.status = 'approved'
    AND COALESCE(l.details->>'start_date', l.details->>'from_date') <= $2::text
    AND COALESCE(l.details->>'end_date', l.details->>'to_date') >= $2::text
)`;

// Staff only see jobs actually assigned to them in the same company. An
// outstanding task is not necessarily overdue; do not invent its due date.
const openJobs = `(j.source IS NULL OR j.source != 'customer' OR j.approval_status = 'approved')
 AND COALESCE(j.progress,0) < 100
 AND COALESCE(j.status,'open') IN ('open','pending','active','in_progress','assigned','accepted','paused','waiting_material','waiting_customer')
 AND COALESCE(j.state,'open') IN ('open','assigned','accepted','in_progress','paused','waiting_material','waiting_customer')
 AND COALESCE(j.employee_status,'assigned') NOT IN ('declined','completed','cancelled')`;

async function insertAttendanceReminders(queryable, companyId, window, employeeId = null) {
  const message = window.opensAt === window.deadlineAt
    ? 'Your clock-in opens at '+window.opensAt+' (company time). Be ready to clock in at that time.'
    : 'Clock in between '+window.opensAt+' and '+window.deadlineAt+' (company time) to avoid being marked late.';
  const result = await queryable.query(
    `INSERT INTO notifications (user_id,company_id,type,title,message,priority,data,idempotency_key,created_at)
     SELECT u.id,u.company_id,'attendance_reminder','Upcoming clock-in', $3,'high',
       jsonb_build_object('url','/employee/time-tracking','date',$2::text,'expires_at',$4::text),
       'att_rem:'||u.id::text||':'||$2::text,NOW()
     FROM users u WHERE ${activeEmployee}
       AND ($5::text IS NULL OR u.id::text = $5::text)
       AND ${notOnLeave}
       AND NOT EXISTS (
         SELECT 1 FROM attendance a
         WHERE a.user_id::text = u.id::text AND a.company_id::text = u.company_id::text
           AND a.date = $2::date AND a.check_in_time IS NOT NULL
       )
     ON CONFLICT (idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
     RETURNING *`, [String(companyId),window.date,message,window.deadlineUtc,employeeId==null?null:String(employeeId)]);
  return result.rows;
}

async function insertTaskReminders(queryable,companyId,window,publish=()=>{}) {
  const employee = await queryable.query(
    `WITH pending AS (
       SELECT u.id,u.company_id,COUNT(j.id)::int AS count
       FROM users u JOIN jobs j ON j.company_id::text = u.company_id::text AND j.assigned_to::text = u.id::text
       WHERE ${activeEmployee} AND ${notOnLeave}
         AND j.created_at < $3::timestamptz AND ${openJobs}
       GROUP BY u.id,u.company_id
     )
     INSERT INTO notifications (user_id,company_id,type,title,message,priority,data,idempotency_key,created_at)
     SELECT id,company_id,'job_followup','Review your open jobs',
       'You have '||count||' earlier assigned job(s) still open. Review and update the progress or complete the work.',
       'medium',jsonb_build_object('url','/employee/jobs','count',count,'date',$2::text),
       'ops_job_followup:'||company_id::text||':'||id::text||':'||$2::text,NOW()
     FROM pending
     ON CONFLICT (idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING RETURNING *`,
    [String(companyId),window.date,window.dayStart]);
  publish(employee.rows);
  const owners = await queryable.query(
    `WITH queue AS (
       SELECT COUNT(*) FILTER (WHERE ${openJobs} AND j.assigned_to IS NULL)::int AS unassigned,
              COUNT(*) FILTER (WHERE j.state = 'completed' AND j.status = 'completed')::int AS review
       FROM jobs j WHERE j.company_id::text = $1::text
         AND (j.source IS NULL OR j.source != 'customer' OR j.approval_status = 'approved')
     )
     INSERT INTO notifications (user_id,company_id,type,title,message,priority,data,idempotency_key,created_at)
     SELECT u.id,u.company_id,'job_review_reminder','Review your operations',
       'Your task list has '||q.unassigned||' unassigned and '||q.review||' completed job(s) awaiting review.',
       'medium',jsonb_build_object('url','/owner/jobs','unassigned',q.unassigned,'review',q.review,'date',$2::text),
       'ops_owner_review:'||u.company_id::text||':'||u.id::text||':'||$2::text,NOW()
     FROM users u CROSS JOIN queue q
     WHERE u.company_id::text = $1::text AND u.is_active = TRUE AND u.role IN ('owner','admin')
       AND (q.unassigned > 0 OR q.review > 0)
     ON CONFLICT (idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING RETURNING *`,
     [String(companyId),window.date]);
  publish(owners.rows);
  return [...employee.rows,...owners.rows];
}

// Runs only from the server's internal scheduled task. No attendance or job
// records are changed, and the historical work dates are never backfilled.
async function runOperationalReminders({queryable, publish, now = null, companyId = null, employeeId = null, attendanceOnly = false, onError = () => {}}) {
  const companies = await queryable.query(
    "SELECT c.id FROM companies c WHERE COALESCE(c.status,'active') = 'active' AND COALESCE(to_jsonb(c)->'settings'->>'is_suspended','false') <> 'true' AND ($1::text IS NULL OR c.id::text = $1::text) ORDER BY c.id",
    [companyId==null?null:String(companyId)]);
  let attendance = 0, jobs = 0, failedCompanies = 0;
  for(const company of companies.rows) {
    try {
      const policy = await AttendancePolicy.getCompanyPolicy(company.id,queryable);
      const window = reminderWindows(now || new Date(),policy);
      if(window.attendanceDue){
        const inserted=await insertAttendanceReminders(queryable,company.id,window,employeeId);
        attendance+=inserted.length;publish(inserted);
      }
      if(!attendanceOnly && !employeeId && window.taskReviewDue){
        const inserted=await insertTaskReminders(queryable,company.id,window,publish);
        jobs+=inserted.length;
      }
    } catch(error) {failedCompanies++;onError(error,company.id);}
  }
  return {attendance,jobs,failedCompanies};
}

module.exports={reminderWindows,insertAttendanceReminders,insertTaskReminders,runOperationalReminders};
