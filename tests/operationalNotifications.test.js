
'use strict';
const test=require('node:test'), assert=require('node:assert/strict');
const path=require('node:path');
const {reminderWindows,runOperationalReminders}=require('../services/operationalReminderService');
const AttendancePolicy=require('../services/attendancePolicyService');
const {deliverPersistedPush,buildPersistedPush,safePortalUrl}=require('../services/persistedNotificationPush');
const ist=(date,time)=>AttendancePolicy.zonedDateTimeToUtc(date,time);
const day='2026-12-24';
test('clock reminder follows the actual company late threshold and grace, never sends after cutoff',()=>{
 const p=AttendancePolicy.DEFAULT_ATTENDANCE_POLICY;
 assert.equal(reminderWindows(ist(day,'08:44'),p).attendanceDue,false);
 assert.equal(reminderWindows(ist(day,'08:45'),p).attendanceDue,true);
 assert.equal(reminderWindows(ist(day,'08:59'),p).attendanceDue,true);
 assert.equal(reminderWindows(ist(day,'09:00'),p).attendanceDue,false);
 assert.equal(reminderWindows(ist('2026-12-27','08:50'),p).attendanceDue,false);
 const custom={...p,shiftStart:'10:00',earliestClockIn:'09:45',lateThreshold:'10:00',gracePeriodMinutes:10};
 assert.equal(reminderWindows(ist(day,'09:50'),custom).attendanceDue,false);
 assert.equal(reminderWindows(ist(day,'09:55'),custom).attendanceDue,true);
 assert.equal(reminderWindows(ist(day,'10:09'),custom).deadlineAt,'10:10');
 assert.equal(reminderWindows(ist(day,'10:10'),custom).attendanceDue,false);
 assert.equal(reminderWindows(ist(day,'09:10'),custom).taskReviewDue,false);
 assert.equal(reminderWindows(ist(day,'10:25'),custom).taskReviewDue,true);
 assert.equal(reminderWindows(ist(day,'11:00'),custom).taskReviewDue,false);
});
test('private payroll push never leaks salary, remote URL or other portal',()=>{
 const n={id:'5',user_id:'emp',company_id:'c',type:'payroll',title:'Salary ₹98,000',message:'Salary ₹98,000',data:{total_salary:98000,url:'https://outside.example'},recipient_role:'employee'};
 const msg=buildPersistedPush(n);
 assert.equal(msg.title,'Payroll update');
 assert.ok(!JSON.stringify(msg).includes('98000'));
 assert.equal(msg.data.url,'/employee/notifications');
 assert.equal(msg.data.recipient_id,'emp');
 assert.equal(msg.data.recipient_company_id,'c');
 assert.equal(msg.data.recipient_role,'employee');
 assert.equal(buildPersistedPush({...n,type:'employee_clock_in',recipient_role:'employee'}),null);
 assert.equal(safePortalUrl('/owner/jobs/17','owner'),'/owner/jobs/17');
 assert.equal(safePortalUrl('/owner/../employee/jobs','owner'),'/owner/notifications');
 assert.equal(buildPersistedPush({...n,data:{expires_at:ist(day,'09:00').toISOString()}},ist(day,'09:00')),null);
});

test('actual PostgreSQL WASM notification SQL isolates roles/tenants, excludes leave/clocked-in/closed work, dedupes retries',{skip:!process.env.SMARTERP_TEST_PGLITE_MODULE},async()=>{
 const {PGlite}=require(process.env.SMARTERP_TEST_PGLITE_MODULE);
 const db=new PGlite();
 const ids={a:'10000000-0000-4000-8000-000000000001',b:'10000000-0000-4000-8000-000000000002',c:'10000000-0000-4000-8000-000000000003',owner:'20000000-0000-4000-8000-000000000001',emp:'20000000-0000-4000-8000-000000000002',clocked:'20000000-0000-4000-8000-000000000003',leave:'20000000-0000-4000-8000-000000000004',disabled:'20000000-0000-4000-8000-000000000005',other:'20000000-0000-4000-8000-000000000006',suspended:'20000000-0000-4000-8000-000000000007',hr:'20000000-0000-4000-8000-000000000008'};
 try{
 await db.exec("CREATE TABLE companies(id uuid PRIMARY KEY,status text); CREATE TABLE users(id uuid PRIMARY KEY,company_id uuid,role text,is_active boolean); CREATE TABLE company_settings(company_id uuid,setting_key text,setting_value text,updated_at timestamptz); CREATE TABLE attendance(id serial,user_id uuid,company_id uuid,date date,check_in_time timestamptz); CREATE TABLE hr_employee_requests(id serial,company_id text,user_id text,request_type text,status text,details jsonb); CREATE TABLE jobs(id serial,company_id text,assigned_to uuid,created_at timestamptz,status text,state text,employee_status text,progress integer,source text,approval_status text); CREATE TABLE notifications(id serial PRIMARY KEY,user_id uuid,company_id uuid,type text,title text,message text,priority text,data jsonb,idempotency_key text,created_at timestamptz); CREATE UNIQUE INDEX notification_dedupe ON notifications(idempotency_key) WHERE idempotency_key IS NOT NULL; CREATE TABLE user_devices(user_id uuid,fcm_token text);");
 await db.query("INSERT INTO companies VALUES($1,'active'),($2,'active'),($3,'suspended')",[ids.a,ids.b,ids.c]);
 for(const [id,co,role,active] of [[ids.owner,ids.a,'owner',true],[ids.emp,ids.a,'employee',true],[ids.clocked,ids.a,'employee',true],[ids.leave,ids.a,'employee',true],[ids.disabled,ids.a,'employee',false],[ids.other,ids.b,'employee',true],[ids.suspended,ids.c,'employee',true],[ids.hr,ids.a,'hr',true]])await db.query('INSERT INTO users VALUES($1,$2,$3,$4)',[id,co,role,active]);
 const custom={...AttendancePolicy.DEFAULT_ATTENDANCE_POLICY,shiftStart:'10:00',earliestClockIn:'09:45',lateThreshold:'10:00',gracePeriodMinutes:10};
 await db.query("INSERT INTO company_settings VALUES($1,'attendance_policy',$2,NOW())",[ids.b,JSON.stringify(custom)]);
 await db.query('INSERT INTO attendance(user_id,company_id,date,check_in_time) VALUES($1,$2,$3,$4)',[ids.clocked,ids.a,day,ist(day,'08:50')]);
 await db.query("INSERT INTO hr_employee_requests(company_id,user_id,request_type,status,details) VALUES($1,$2,'leave','approved',$3)",[ids.a,ids.leave,JSON.stringify({start_date:day,end_date:day})]);
 const previous=ist('2026-12-23','12:00');
 for(const [co,assignee,st,state,progress,source,approval,created] of [[ids.a,ids.emp,'in_progress','in_progress',35,null,null,previous],[ids.a,ids.emp,'completed','completed',100,null,null,previous],[ids.a,ids.emp,'cancelled','cancelled',20,null,null,previous],[ids.a,ids.emp,'open','assigned',0,'customer','pending_approval',previous],[ids.a,ids.emp,'open','assigned',0,null,null,ist(day,'08:00')],[ids.b,ids.emp,'in_progress','in_progress',10,null,null,previous],[ids.a,ids.leave,'open','assigned',0,null,null,previous],[ids.a,null,'open','open',0,null,null,previous]])await db.query("INSERT INTO jobs(company_id,assigned_to,created_at,status,state,employee_status,progress,source,approval_status) VALUES($1,$2,$3,$4,$5,'assigned',$6,$7,$8)",[co,assignee,created,st,state,progress,source,approval]);
 const delivered=[],errors=[],run=now=>runOperationalReminders({queryable:db,now,publish:rows=>delivered.push(...rows),onError:e=>errors.push(e.message)});
 let result=await run(ist(day,'08:50'));assert.deepEqual(errors,[]);assert.equal(result.attendance,1);assert.equal(delivered[0].user_id,ids.emp);assert.match(delivered[0].message,/opens at 09:00/);
 result=await run(ist(day,'08:55'));assert.equal(result.attendance,0);
 result=await run(ist(day,'09:05'));assert.deepEqual(errors,[]);assert.equal(result.jobs,2);
 assert.equal(delivered.find(x=>x.type==='job_followup').data.count,1);
 const owner=delivered.find(x=>x.type==='job_review_reminder');assert.equal(owner.user_id,ids.owner);assert.equal(owner.data.unassigned,1);assert.equal(owner.data.review,1);
 result=await run(ist(day,'09:15'));assert.equal(result.jobs,0);
 result=await run(ist(day,'10:00'));assert.equal(result.attendance,1);assert.equal(delivered.at(-1).user_id,ids.other);assert.match(delivered.at(-1).message,/09:45 and 10:10/);
 result=await run(ist(day,'10:11'));assert.equal(result.attendance,0);assert.deepEqual(errors,[]);
 // Device routing re-reads the persisted recipient, never the referring actor.
 await db.query('INSERT INTO user_devices VALUES($1,$2),($3,$4),($5,$6)',[ids.emp,'fixture-emp-token',ids.owner,'fixture-owner-token',ids.other,'fixture-other-token']);
 const calls=[],runInternal=fn=>fn(),send=async(tokens,title,body,data)=>{calls.push({tokens,title,body,data});return {failedTokens:[]}};
 await deliverPersistedPush([delivered[0].id,owner.id],{queryable:db,runInternal,send,now:ist(day,'08:52')});
 assert.deepEqual(calls.map(x=>x.tokens[0]).sort(),['fixture-emp-token','fixture-owner-token']);
 await db.query('UPDATE users SET company_id=$1 WHERE id=$2',[ids.b,ids.emp]);
 calls.length=0;await deliverPersistedPush([delivered[0].id],{queryable:db,runInternal,send,now:ist(day,'08:53')});assert.equal(calls.length,0);
 }finally{await db.close()}
});
