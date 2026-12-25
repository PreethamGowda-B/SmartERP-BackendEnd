'use strict';
// Explicit staging-only operator interface. No dotenv or DATABASE_URL fallback.
const fs=require('node:fs'),path=require('node:path'),{Client}=require('pg');
const {applyForwardMigration,migrationChecksum}=require('../migrations/forwardMigrationRunner');
const ids=['039_invoice_payment_idempotency','062_service_quotation_lifecycle','063_job_closeout_integrity','064_job_material_allocations','065_job_actual_costs'];
function arg(name){const i=process.argv.indexOf(name);return i<0?null:process.argv[i+1]}
async function main(){
 const raw=process.env.SMARTERP_STAGING_DATABASE_URL,expectedHost=arg('--expect-host'),expectedDb=arg('--expect-database'),expectedRole=arg('--expect-role');
 const apply=process.argv.includes('--apply-staging'),inspect=process.argv.includes('--inspect');
 if(apply===inspect||!raw||!expectedHost||!expectedDb||!expectedRole)throw Error('Use --inspect OR --apply-staging with explicit expected host/database/role and SMARTERP_STAGING_DATABASE_URL.');
 if(!/(staging|stage|test|rehearsal|dev)/i.test(expectedDb))throw Error('Database name must explicitly identify staging/test; production is not supported.');
 const url=new URL(raw);
 if(!['postgres:','postgresql:'].includes(url.protocol)||url.hostname!==expectedHost||decodeURIComponent(url.pathname.slice(1))!==expectedDb||decodeURIComponent(url.username)!==expectedRole)throw Error('Connection target does not match explicitly expected staging identity.');
 const local=['127.0.0.1','localhost','::1'].includes(url.hostname);
 if(!local&&['disable','allow','prefer','no-verify','require'].includes(url.searchParams.get('sslmode')||''))throw Error('Remote staging requires verified TLS; use sslmode=verify-full or omit sslmode.');
 const client=new Client({host:url.hostname,port:Number(url.port||5432),database:expectedDb,user:expectedRole,password:decodeURIComponent(url.password),ssl:local?false:{rejectUnauthorized:true,...(process.env.SMARTERP_STAGING_DB_CA?{ca:fs.readFileSync(process.env.SMARTERP_STAGING_DB_CA,'utf8')}:{})},connectionTimeoutMillis:10000,statement_timeout:60000});
 await client.connect();
 try{
  const target=(await client.query("SELECT current_database() AS db,current_user AS role,has_schema_privilege(current_user,'public','CREATE') AS can_create")).rows[0];
  if(target.db!==expectedDb||target.role!==expectedRole)throw Error('Connected database identity differs from expected staging identity.');
  const baseline=(await client.query("SELECT to_regclass('public.jobs') IS NOT NULL AS jobs,to_regclass('public.job_proof_of_work') IS NOT NULL AS proof,to_regclass('public.service_quotations') IS NOT NULL AS quotes,to_regclass('public.inventory_items') IS NOT NULL AS inventory,to_regclass('public.inventory_stock_transactions') IS NOT NULL AS ledger,to_regclass('public.invoice_payments') IS NOT NULL AS payments,EXISTS(SELECT 1 FROM pg_roles WHERE rolname='smarterp_app' AND NOT rolbypassrls AND NOT rolsuper) AS app_role,EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='invoices' AND column_name='request_fingerprint') AS invoice_fingerprint,EXISTS(SELECT 1 FROM pg_index WHERE indexrelid=to_regclass('public.idx_invoices_company_idempotency') AND indisunique AND indpred IS NOT NULL) AS invoice_key,EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid=to_regclass('public.invoices') AND conname='invoices_idempotency_fingerprint_check') AS invoice_check, to_regclass('public.app_migration_history') IS NOT NULL AS history")).rows[0];
  const missing=Object.entries(baseline).filter(([key,value])=>key!=='history'&&!value).map(([key])=>key);
  const history=baseline.history?(await client.query('SELECT migration_id,checksum_sha256 FROM app_migration_history WHERE migration_id=ANY($1)',[ids])).rows:[];
  const results=ids.map(id=>{const sql=fs.readFileSync(path.join(__dirname,'../migrations',id+'.sql'),'utf8');const record=history.find(r=>r.migration_id===id);const checksum=migrationChecksum(sql);return {id,sql,state:!record?'pending':record.checksum_sha256.trim()===checksum?'recorded':'checksum_mismatch'}});
  console.log(JSON.stringify({target:{host:expectedHost,database:target.db,role:target.role},mode:apply?'apply-staging':'inspect',missing_baselines:missing,migrations:results.map(({id,state})=>({id,state}))},null,2));
  if(missing.length||results.some(r=>r.state==='checksum_mismatch'))throw Error('Baseline or checksum verification failed; no migration applied.');
  if(inspect)return;
  if(!target.can_create||arg('--confirm-database')!==expectedDb)throw Error('Staging application requires schema CREATE privileges and --confirm-database matching the named staging database.');
  // 040 remains an independently reviewed pre-existing prerequisite. The
  // allow-listed and checksum-aware runner applies only the explicit set below.
  for(const item of results){const outcome=await applyForwardMigration(client,{migrationId:item.id,sql:item.sql});console.log(outcome.migrationId+': '+outcome.status)}
 }finally{await client.end()}
}
main().catch(error=>{console.error('Enterprise staging check failed:',error.code||error.message);process.exitCode=1});
