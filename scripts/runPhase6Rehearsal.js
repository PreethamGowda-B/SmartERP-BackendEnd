'use strict';
// Explicitly starts a brand-new private, loopback-only PostgreSQL cluster.
// Never reads DATABASE_URL or connects to an existing database.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),net=require('node:net'),crypto=require('node:crypto');
const {spawnSync,spawn}=require('node:child_process');
const assert=require('node:assert/strict');
if(!process.argv.includes('--disposable'))throw Error('Pass --disposable to run the isolated rehearsal.');
const bin=process.env.SMARTERP_REHEARSAL_PG_BIN||'C:\\Program Files\\PostgreSQL\\18\\bin';
const tool=name=>path.join(bin,name+(process.platform==='win32'?'.exe':''));
for(const n of ['initdb','postgres','pg_ctl','pg_dump','pg_restore','createdb','psql'])assert.ok(fs.existsSync(tool(n)),'Missing PostgreSQL binary '+n);
const temp=fs.realpathSync(os.tmpdir()),root=fs.mkdtempSync(path.join(temp,'smarterp-phase6-'));
const data=path.join(root,'cluster'),log=path.join(root,'postgres.log'),pwfile=path.join(root,'test-password.txt');
const password=crypto.randomBytes(28).toString('hex'),user='phase6_rehearsal',db='phase6_rehearsal';
const browserMode=process.argv.includes('--browser-fixture');
const run=(command,args,env=process.env,options={})=>{
 const r=spawnSync(command,args,{env,encoding:'utf8',windowsHide:true,timeout:120000,...options});
 if(r.stdout)process.stdout.write(r.stdout);if(r.stderr)process.stderr.write(r.stderr);
 if(r.error||r.status!==0)throw Error(path.basename(command)+' exited '+(r.status??r.error?.code));
};
async function main(){
 const listener=net.createServer();await new Promise((resolve,reject)=>listener.once('error',reject).listen(0,'127.0.0.1',resolve));
 const port=listener.address().port;await new Promise(resolve=>listener.close(resolve));
 let started=false,finished=false,server,logFd,serverExited=false,frontend;
 // Strip ambient credentials; only explicit local fixture connection is passed.
 const baseEnv={...process.env};for(const key of Object.keys(baseEnv))if(/^PG[A-Z_]*$|^DATABASE_URL$|^DIRECT_URL$|^DB_SSL.*$|^JWT_SECRET.*$|^REDIS_URL$/.test(key))delete baseEnv[key];
 const env={...baseEnv,PGHOST:'127.0.0.1',PGPORT:String(port),PGUSER:user,PGPASSWORD:password,PGDATABASE:db,NODE_ENV:'test',REDIS_URL:'',JWT_SECRET:crypto.randomBytes(32).toString('hex'),SMARTERP_PHASE6_MARKER:'disposable-loopback-cluster',SMARTERP_PHASE6_PORT:String(port),SMARTERP_PHASE6_PASSWORD:password,DATABASE_URL:'postgresql://'+user+':'+password+'@127.0.0.1:'+port+'/'+db+'?sslmode=disable',DB_SSL:'false',OUTBOUND_BANDWIDTH_TELEMETRY:'false',LOG_LEVEL:'warn'};
 try{
  fs.writeFileSync(pwfile,password,{mode:0o600});
  run(tool('initdb'),['-D',data,'-U',user,'--pwfile='+pwfile,'--auth=scram-sha-256','--encoding=UTF8','--locale=C'],baseEnv);
  fs.unlinkSync(pwfile);
  // The cluster is private, encrypted-password authenticated, and bound to
  // loopback on an OS-selected free port; no existing service is restarted.
  // Keep the PostgreSQL child in the foreground of this runner (hidden
  // window), rather than detach it through pg_ctl on Windows.
  logFd=fs.openSync(log,'a');
  server=spawn(tool('postgres'),['-D',data,'-h','127.0.0.1','-p',String(port)],{env:baseEnv,windowsHide:true,stdio:['ignore',logFd,logFd]});
  server.once('exit',()=>{serverExited=true});
  server.once('error',()=>{serverExited=true});
  started=true;
  const {Client}=require('pg');let ready=false;
  for(let i=0;i<100&&!serverExited;i++){
    const probe=new Client({host:'127.0.0.1',port,user,password,database:'postgres',ssl:false,connectionTimeoutMillis:500});
    try{await probe.connect();const r=await probe.query('SELECT current_user');assert.equal(r.rows[0].current_user,user);ready=true;await probe.end();break}catch(_){await probe.end().catch(()=>{});await new Promise(r=>setTimeout(r,150))}
  }
  if(!ready)throw Error('Disposable PostgreSQL child did not become ready.');
  console.log('Private PostgreSQL server ready on loopback.');
  run(tool('createdb'),[db],{...env,PGDATABASE:'postgres'});
  if(browserMode){
    const frontendRepo=path.resolve(__dirname,'../../SmartERP-Frontend');
    const next=path.join(frontendRepo,'node_modules/next/dist/bin/next');
    assert.ok(fs.existsSync(next),'Run npm install in frontend first.');
    const frontendEnv={...baseEnv,NEXT_PUBLIC_APP_ENV:'development',NEXT_PUBLIC_API_URL:'http://127.0.0.1:3999',NEXT_PUBLIC_RAZORPAY_KEY_ID:'rzp_test_fixture',NEXT_PUBLIC_SENTRY_DSN:'',SENTRY_DSN:'',NEXT_TELEMETRY_DISABLED:'1'};
    // Public API URLs are baked into Next.js client assets. Rebuild with explicit
    // synthetic configuration rather than serving an existing production build.
    for(const key of ['NEXT_PUBLIC_FIREBASE_API_KEY','NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN','NEXT_PUBLIC_FIREBASE_PROJECT_ID','NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET','NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID','NEXT_PUBLIC_FIREBASE_APP_ID','NEXT_PUBLIC_FIREBASE_MEASUREMENT_ID','NEXT_PUBLIC_VAPID_KEY','SENTRY_AUTH_TOKEN'])frontendEnv[key]='';
    for(const p of [3001,3999]){
      const check=net.createServer();
      await new Promise((resolve,reject)=>check.once('error',reject).listen(p,'127.0.0.1',resolve));
      await new Promise(resolve=>check.close(resolve));
    }
    run(process.execPath,[next,'build'],frontendEnv,{cwd:frontendRepo,timeout:600000});
    frontend=spawn(process.execPath,[next,'start','-H','127.0.0.1','-p','3001'],{cwd:frontendRepo,env:frontendEnv,windowsHide:true,stdio:'inherit'});
    const testEnv={...env,SMARTERP_PHASE7_BROWSER_FIXTURE:'1',SMARTERP_PHASE7_STOP_FILE:path.join(root,'browser-finished.flag')};
    const child=spawn(process.execPath,['--test','tests/phase6PostgresRehearsal.test.js'],{env:testEnv,windowsHide:true,stdio:'inherit'});
    await new Promise((resolve,reject)=>{child.once('error',reject);child.once('exit',code=>code===0?resolve():reject(Error('Browser fixture test exited '+code)))});
    // Browser fixture can contain explicit synthetic UI writes. Do not assert
    // fixed baseline counts from the non-interactive rehearsal after those writes.
    finished=true;console.log('Browser fixture session ended.');return;
  }
  run(process.execPath,['--test','tests/phase6PostgresRehearsal.test.js'],env,{timeout:180000});
  const stageEnv={...env,SMARTERP_STAGING_DATABASE_URL:env.DATABASE_URL};
  const targetArgs=['--expect-host','127.0.0.1','--expect-database',db,'--expect-role',user];
  run(process.execPath,['scripts/enterpriseStagingMigrations.js','--inspect',...targetArgs],stageEnv);
  run(process.execPath,['scripts/enterpriseStagingMigrations.js','--apply-staging',...targetArgs,'--confirm-database',db],stageEnv);

  const dump=path.join(root,'rehearsal.dump');
  run(tool('pg_dump'),['--format=custom','--file='+dump,db],env);
  run(tool('createdb'),['phase6_restore'],{...env,PGDATABASE:'postgres'});
  run(tool('pg_restore'),['--exit-on-error','--dbname=phase6_restore',dump],env);
  run(tool('psql'),['-X','-v','ON_ERROR_STOP=1','-d','phase6_restore','-c',"SELECT count(*) AS restored_controlled_migrations FROM app_migration_history WHERE migration_id IN ('062_service_quotation_lifecycle','063_job_closeout_integrity','064_job_material_allocations','065_job_actual_costs'); SELECT count(*) AS restored_invoices FROM invoices; SELECT count(*) AS restored_cost_entries FROM job_actual_cost_entries; DO $$ BEGIN IF (SELECT count(*) FROM app_migration_history WHERE migration_id IN ('062_service_quotation_lifecycle','063_job_closeout_integrity','064_job_material_allocations','065_job_actual_costs'))<>4 OR (SELECT count(*) FROM invoices)<>2 OR (SELECT count(*) FROM job_actual_cost_entries)<>2 THEN RAISE EXCEPTION 'Restore counts differ from verified fixture'; END IF; END $$;"],env);
  finished=true;console.log('Disposable PostgreSQL rehearsal and backup/restore completed.');
 }finally{
  if(frontend&&frontend.exitCode===null)frontend.kill();
  if(fs.existsSync(pwfile))fs.unlinkSync(pwfile);
  if(started&&!serverExited){
    try{run(tool('pg_ctl'),['-D',data,'-m','fast','-w','stop'],baseEnv)}
    catch(e){console.error('Unable to confirm fixture cluster stop; scratch data retained:',root);throw e}
    await Promise.race([new Promise(resolve=>{if(server.exitCode!==null)resolve();else server.once('exit',resolve)}),new Promise(resolve=>setTimeout(resolve,3000))]);
    if(server.exitCode===null&&!serverExited)throw Error('Fixture server did not exit, scratch retained.');
  }
  if(logFd!==undefined)fs.closeSync(logFd);
  // Only remove the owned mkdtemp directory after verifying its real target
  // is exactly beneath the temp root. Never delete project or user DB data.
  const resolved=fs.realpathSync(root);
  if(finished&&path.dirname(resolved)===temp&&path.basename(resolved).startsWith('smarterp-phase6-'))fs.rmSync(resolved,{recursive:true,force:false});
  else console.log('Scratch diagnostic files retained at:',root);
 }
}
main().catch(e=>{console.error(e.message);process.exitCode=1});
