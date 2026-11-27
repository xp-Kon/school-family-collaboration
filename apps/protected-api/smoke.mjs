// Local integration smoke, not independent D4 acceptance. Compile first into .local/build.
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createServer } from 'node:net';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import EmbeddedPostgres from 'embedded-postgres';
import pg from 'pg';
import { migrateAndSeedProtected } from './.local/build/packages/protected-database/src/setup.js';
import { createProtectedApp } from './.local/build/apps/protected-api/src/app.js';
import { closeProtectedPools, assertProtectedRuntime, getProtectedPool } from './.local/build/packages/protected-database/src/pool.js';
import { protectedSeedIds as ids } from './.local/build/packages/contracts/src/protected.js';
import { seedIds } from './.local/build/packages/contracts/src/index.js';

const execute=promisify(execFile),root=path.dirname(fileURLToPath(import.meta.url));
const directory=await mkdtemp(path.join(root,'.local','smoke-'));
const probe=createServer();await new Promise(r=>probe.listen(0,'127.0.0.1',r));
const port=probe.address().port;await new Promise(r=>probe.close(r));
assert(![55432,55433].includes(port),'never use development PostgreSQL ports');
const password=randomBytes(24).toString('hex'),appPassword=randomBytes(24).toString('hex');
const cluster=new EmbeddedPostgres({databaseDir:path.join(directory,'postgres'),port,user:'protected_smoke_admin',password,authMethod:'scram-sha-256',persistent:true,createPostgresUser:false,initdbFlags:['--encoding=UTF8','--locale=C'],onLog:()=>{},onError:()=>{}});
const platform=process.platform==='win32'?'windows':process.platform;
const {pg_ctl:pgCtl}=await import(`@embedded-postgres/${platform}-${process.arch}`);
const start=()=>execute(pgCtl,['-D',path.join(directory,'postgres'),'-l',path.join(directory,'postgres.log'),'-o',`-h 127.0.0.1 -p ${port}`,'-w','start'],{timeout:30000,windowsHide:true});
const stop=()=>execute(pgCtl,['-D',path.join(directory,'postgres'),'-m','fast','-w','stop'],{timeout:30000,windowsHide:true});
const adminUrl=`postgresql://protected_smoke_admin:${password}@127.0.0.1:${port}/postgres`;
const privateUrl=adminUrl.replace('/postgres','/stsf_protected');
process.env.NODE_ENV='development';process.env.SYNTHETIC_DEMO='1';process.env.WEB_ORIGIN='http://127.0.0.1:5173';
process.env.PROTECTED_DATABASE_URL=`postgresql://stsf_protected_app:${appPassword}@127.0.0.1:${port}/stsf_protected`;
let app,admin,started=false,base,checks=0;
const ok=(value,message)=>{assert(value,message);checks++;};
const school=seedIds.schoolA,prefix=`/protected/v1/schools/${school}`;
async function request(actor,route,body,key=randomUUID(),overrides={}){
  const headers={...(actor?{Cookie:actor.cookie}:{}),...(body!==undefined?{'Content-Type':'application/json',Origin:process.env.WEB_ORIGIN,'X-CSRF-Token':actor?.csrf??'','Idempotency-Key':key}:{}) ,...overrides};
  const r=await fetch(`${base}${route}`,{method:body===undefined?'GET':'POST',headers,...(body!==undefined?{body:JSON.stringify(body)}:{})});
  return {status:r.status,body:await r.json(),headers:r.headers};
}
async function login(key){const r=await request(null,'/protected/v1/demo/login',{actorKey:key});assert.equal(r.status,200,JSON.stringify(r.body));return {cookie:r.headers.get('set-cookie').split(';')[0],csrf:r.body.csrfToken,session:r.body};}
const post=(a,id,action,body,key)=>request(a,`${prefix}/cases/${id}/${action}`,body,key);
async function successful(p){const r=await p;assert.equal(r.status,200,JSON.stringify(r.body));checks++;return r.body;}
const get=(a,id)=>request(a,`${prefix}/cases/${id}`);
async function create(a,involved=[]){return successful(request(a,`${prefix}/cases`,{statement:'PRIVATE_STATEMENT_MARKER',involvedActorIds:involved,noticeVersion:'synthetic-protection-v1',acknowledged:true}));}
try{
  await cluster.initialise();await start();started=true;
  await migrateAndSeedProtected(adminUrl,appPassword);
  await migrateAndSeedProtected(adminUrl,appPassword);
  await stop();started=false;await start();started=true;
  await migrateAndSeedProtected(adminUrl,appPassword);
  admin=new pg.Client({connectionString:privateUrl});await admin.connect();
  const tables=(await admin.query("SELECT c.relname,c.relrowsecurity,c.relforcerowsecurity,pg_get_userbyid(c.relowner) AS owner FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='protection' AND c.relkind='r'")).rows;
  ok(tables.length===10&&tables.every(t=>t.relrowsecurity&&t.relforcerowsecurity&&t.owner==='stsf_protected_migrator'),'all ten private tables FORCE RLS and owner isolation');
  const functions=(await admin.query("SELECT p.prosecdef,p.proconfig,has_function_privilege('public',p.oid,'execute') AS public FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='protection'")).rows;
  ok(functions.every(f=>!f.public&&f.proconfig.some(v=>v.startsWith('search_path='))),'fixed search paths and no PUBLIC function execution');
  await admin.query("UPDATE protection_meta.migrations SET checksum='tampered' WHERE name='001_protection.sql'");
  await assert.rejects(migrateAndSeedProtected(adminUrl,appPassword),/checksum/);checks++;
  const {createHash}=await import('node:crypto'),{readFile}=await import('node:fs/promises');
  const migration=await readFile(path.join(root,'../../packages/protected-database/migrations/001_protection.sql'),'utf8');
  await admin.query("UPDATE protection_meta.migrations SET checksum=$1 WHERE name='001_protection.sql'",[createHash('sha256').update(migration.replace(/\r\n/g,'\n')).digest('hex')]);
  await assertProtectedRuntime();
  const runtime=getProtectedPool();
  for(const t of ['actors','sessions','cases','entries','case_access'])ok((await runtime.query(`SELECT * FROM protection.${t}`)).rowCount===0,`${t} missing context returns no rows`);
  await assert.rejects(runtime.query('UPDATE protection.entries SET text=\'changed\''),e=>e.code==='42501');checks++;
  await assert.rejects(runtime.query('DELETE FROM protection.audit_events'),e=>e.code==='42501');checks++;
  app=await createProtectedApp();await app.listen(0,'127.0.0.1');base=await app.getUrl();
  ok((await request(null,'/healthz')).status===200,'minimal health');
  const student=await login('student-a'),protector=await login('protector-a'),other=await login('protector-a2'),reader=await login('protector-reader-a'),foreign=await login('protector-b'),studentB=await login('student-b');
  const cookie=(await request(null,'/protected/v1/demo/login',{actorKey:'student-a'})).headers.get('set-cookie');
  ok(cookie.includes('HttpOnly')&&cookie.includes('SameSite=Strict')&&cookie.includes('Path=/protected/v1'),'isolated strict cookie');
  ok((await request(null,'/protected/v1/session',undefined,undefined,{Cookie:'stsf_session=core'})).status===401,'Core cookie is not accepted');
  ok((await request(null,'/protected/v1/demo/login',{actorKey:'student-a'},undefined,{Origin:'http://evil.invalid'})).status===403,'login exact origin');
  const policy=await successful(request(student,`${prefix}/policy`));
  ok(policy.involvedPeople.some(p=>p.id===ids.teacherA)&&policy.involvedPeople.some(p=>p.id===ids.guardianA),'synthetic known involved people');
  for(const involved of [[ids.protectorB],[seedIds.studentA],[randomUUID()]])ok((await request(student,`${prefix}/cases`,{statement:'x',involvedActorIds:involved,noticeVersion:'synthetic-protection-v1',acknowledged:true})).status===400,'invalid involved actors rejected');
  const initial={statement:'PRIVATE_STATEMENT_MARKER',involvedActorIds:[ids.protectorA],noticeVersion:'synthetic-protection-v1',acknowledged:true};
  const createKey=randomUUID();let c=await successful(request(student,`${prefix}/cases`,initial,createKey));
  const caseId=c.id;
  ok(c.status==='waiting'&&c.staffing==='waiting'&&c.owner===null,'waiting is not received');
  ok((await successful(request(student,`${prefix}/cases`,initial,createKey))).id===caseId,'create replay one effect');
  ok((await request(student,`${prefix}/cases`,{...initial,statement:'changed'},createKey)).status===409,'different body same key conflict');
  ok((await get(protector,caseId)).status===404&&(await get(other,caseId)).status===404,'staff roles alone never expose case body');
  ok((await get(foreign,caseId)).status===404&&(await get(studentB,caseId)).status===404,'cross-school denied');
  ok(!(await successful(request(protector,`${prefix}/intake-queue`))).items.some(i=>i.id===caseId),'involved receiver excluded');
  const queued=(await successful(request(other,`${prefix}/intake-queue`))).items.find(i=>i.id===caseId);
  ok(queued&&Object.keys(queued).sort().join(',')==='id,staffing,submittedAt,version','metadata-only queue');
  ok((await request(reader,`${prefix}/intake-queue`)).status===404,'reader cannot receive');
  const claims=await Promise.all(Array.from({length:50},()=>post(other,caseId,'claim',{expectedVersion:1})));
  ok(claims.filter(r=>r.status===200).length===1&&claims.filter(r=>r.status===409).length===49,'50 same-version claims: one winner');
  c=await successful(get(other,caseId));ok(c.status==='received'&&c.receivedAt&&c.staffing==='assigned','claim grants access explicitly');
  const grant=async(actor,permission='read')=>successful(post(other,caseId,'access-grants',{expectedVersion:c.version,granteeId:actor,permission,expiresAt:new Date(Date.now()+3600000).toISOString()}));
  ok((await post(other,caseId,'access-grants',{expectedVersion:c.version,granteeId:ids.protectorA,permission:'read',expiresAt:new Date(Date.now()+3600000).toISOString()})).status===404,'conflicting grant rejected');
  for(const [granteeId,permission] of [[ids.protectorB,'read'],[randomUUID(),'read']]) {
    ok((await post(other,caseId,'access-grants',{expectedVersion:c.version,granteeId,permission,expiresAt:new Date(Date.now()+3600000).toISOString()})).status===404,'grant rejects cross-school and unknown actors');
  }
  ok((await post(other,caseId,'access-grants',{expectedVersion:c.version,granteeId:ids.readerA,permission:'read',expiresAt:new Date(Date.now()+25*3600000).toISOString()})).status===400,'grant TTL capped at 24 hours');
  c=await grant(ids.readerA);
  ok((await successful(get(reader,caseId))).canWrite===false,'explicit reader grant read only');
  ok((await post(reader,caseId,'entries',{expectedVersion:c.version,kind:'response',text:'x'})).status===404,'read grant cannot write');
  const studentView=await successful(get(student,caseId));ok(studentView.accessGrants.length===0&&!studentView.canManageAccess&&!studentView.canReadIdentity,'student sees no grants or management');
  c=await successful(post(other,caseId,'entries',{expectedVersion:c.version,kind:'observation',text:'PRIVATE_STAFF_MARKER'}));
  c=await successful(post(other,caseId,'entries',{expectedVersion:c.version,kind:'response',text:'Student visible response'}));
  const filtered=await successful(get(student,caseId));ok(!JSON.stringify(filtered).includes('PRIVATE_STAFF_MARKER')&&filtered.entries.some(e=>e.kind==='response'),'student receives only explicit responses');
  const identityBody={expectedVersion:c.version,purpose:'safeguarding_response',reason:'PRIVATE_REASON_MARKER'},identityKey=randomUUID();
  const identity=await successful(post(other,caseId,'identity-access',identityBody,identityKey));ok(identity.studentId===seedIds.studentA,'managed identity view');
  await successful(post(other,caseId,'identity-access',identityBody,identityKey));
  ok((await post(reader,caseId,'identity-access',identityBody)).status===404,'read grant cannot read identity');
  ok((await post(other,caseId,'identity-access',{...identityBody,purpose:'anything'})).status===400,'identity purpose fixed');
  const g=c.accessGrants.find(g=>g.actorId===ids.readerA);
  c=await successful(post(other,caseId,`access-grants/${g.id}/revoke`,{expectedVersion:c.version}));
  ok((await get(reader,caseId)).status===404,'revocation takes effect immediately');
  // Direct privileged fault injection verifies deny precedence even over a grant.
  await admin.query("INSERT INTO protection.case_access(school_id,id,case_id,actor_id,approved_by,permission,expires_at) VALUES($1,$2,$3,$4,$5,'write',now()+interval '1 hour')",[school,randomUUID(),caseId,ids.protectorA,ids.protectorA2]);
  ok((await get(protector,caseId)).status===404&&(await post(protector,caseId,'identity-access',identityBody)).status===404,'conflict deny beats injected grant');
  ok((await post(other,caseId,'handover',{expectedVersion:c.version,staffId:ids.protectorA})).status===404,'handover rejects involved recipient');
  // Lifecycle, manual receipt, review/response in current appeal round.
  c=await successful(post(other,caseId,'transitions',{expectedVersion:c.version,status:'in_progress'}));
  c=await successful(post(other,caseId,'entries',{expectedVersion:c.version,kind:'referral',text:'manual referral'}));
  c=await successful(post(other,caseId,'entries',{expectedVersion:c.version,kind:'review',text:'manual review'}));
  c=await successful(post(other,caseId,'transitions',{expectedVersion:c.version,status:'review_pending'}));
  ok((await post(other,caseId,'transitions',{expectedVersion:c.version,status:'closed'})).status===409,'referral requires receipt');
  c=await successful(post(other,caseId,'entries',{expectedVersion:c.version,kind:'receipt',text:'manual receipt'}));
  c=await successful(post(other,caseId,'transitions',{expectedVersion:c.version,status:'closed'}));
  c=await successful(post(student,caseId,'appeals',{expectedVersion:c.version,text:'student appeal'}));ok(c.status==='appealed'&&c.nextAction==='consider_appeal','appeal explicitly reopens');
  c=await successful(post(other,caseId,'transitions',{expectedVersion:c.version,status:'in_progress'}));
  c=await successful(post(other,caseId,'transitions',{expectedVersion:c.version,status:'review_pending'}));
  ok((await post(other,caseId,'transitions',{expectedVersion:c.version,status:'closed'})).status===409,'old round review/response cannot close new round');
  // History truncation and strict pagination (no numeric coercion).
  for(let i=0;i<52;i++)c=await successful(post(student,caseId,'statements',{expectedVersion:c.version,text:`additional ${i}`}));
  const history=await successful(get(student,caseId));ok(history.historyTruncated&&history.entries.length===50&&history.statement==='PRIVATE_STATEMENT_MARKER','newest 50, original statement retained');
  for(const limit of ['0','51','1.0','01','1e1','-1'])ok((await request(student,`${prefix}/cases?limit=${limit}`)).status===400,'strict bounded page limit');
  ok((await request(reader,`${prefix}/cases?cursor=${caseId}`)).status===404,'cursor must be visible');
  ok((await post(student,caseId,'statements',{expectedVersion:c.version,text:'x'},undefined,{})).status!==500,'ordinary append');
  ok((await request(student,`${prefix}/cases/${caseId}/statements`,{expectedVersion:c.version,text:'x'},undefined,{'X-CSRF-Token':'bad'})).status===403,'CSRF mandatory');
  ok((await request(student,`${prefix}/cases/${caseId}/statements`,{expectedVersion:c.version,text:'x'},'',{})).status===400,'idempotency key mandatory');
  // A separate non-conflicting case exercises handover and replay ACL loss.
  let transfer=await create(student);transfer=await successful(post(protector,transfer.id,'claim',{expectedVersion:transfer.version}));
  const entryBody={expectedVersion:transfer.version,kind:'observation',text:'private handover evidence'},entryKey=randomUUID();
  transfer=await successful(post(protector,transfer.id,'entries',entryBody,entryKey));
  const handoverBody={expectedVersion:transfer.version,staffId:ids.protectorA2},handoverKey=randomUUID();
  const handed=await successful(post(protector,transfer.id,'handover',handoverBody,handoverKey));
  ok(Object.keys(handed).sort().join(',')==='id,status,version'&&handed.status==='transferred','handover minimal result');
  ok((await get(protector,transfer.id)).status===404&&(await post(protector,transfer.id,'entries',entryBody,entryKey)).status===404&&(await post(protector,transfer.id,'handover',handoverBody,handoverKey)).status===404,'old owner loses reads and both replay paths');
  transfer=await successful(get(other,transfer.id));
  await admin.query("UPDATE protection.case_access SET expires_at=created_at+interval '1 millisecond' WHERE school_id=$1 AND case_id=$2 AND actor_id=$3",[school,transfer.id,ids.protectorA2]);
  ok((await get(other,transfer.id)).status===404,'expired owner loses access');
  ok((await successful(get(student,transfer.id))).staffing==='unavailable','expired owner staffing unavailable');
  transfer=await successful(post(protector,transfer.id,'claim',{expectedVersion:transfer.version}));
  ok(transfer.owner.id===ids.protectorA,'other eligible receiver can reclaim');
  await admin.query('UPDATE protection.actors SET active=false,version=version+1 WHERE school_id=$1 AND id=$2',[school,ids.protectorA]);
  ok((await get(protector,transfer.id)).status===401,'inactive actor session rejected');
  ok((await successful(get(student,transfer.id))).staffing==='unavailable','inactive owner staffing unavailable');
  transfer=await successful(post(other,transfer.id,'claim',{expectedVersion:transfer.version}));
  await admin.query('UPDATE protection.actors SET active=true,version=version+1 WHERE school_id=$1 AND id=$2',[school,ids.protectorA]);
  // Runtime RLS checks with a real context: purpose and conflict beat grants.
  const direct=await runtime.connect();
  try{await direct.query('BEGIN');await direct.query("SELECT set_config('app.school_id',$1,true),set_config('app.actor_id',$2,true),set_config('app.purpose','case_support',true)",[school,ids.protectorA]);
    ok((await direct.query('SELECT * FROM protection.entries WHERE case_id=$1',[caseId])).rowCount===0,'DB RLS involved actor cannot read entries');
    await direct.query("SELECT set_config('app.actor_id',$1,true),set_config('app.purpose','arbitrary',true)",[ids.protectorA2]);
    ok((await direct.query('SELECT * FROM protection.cases')).rowCount===0,'DB RLS arbitrary purpose denied');
    await direct.query("SELECT set_config('app.purpose','safeguarding_response',true)");
    ok((await direct.query('SELECT * FROM protection.identity($1,$2)',[school,caseId])).rowCount===0,'DB identity function requires same-transaction reason record');
    await direct.query('ROLLBACK');
    await direct.query('BEGIN');
    await direct.query("SELECT set_config('app.school_id',$1,true),set_config('app.actor_id',$2,true),set_config('app.purpose','case_support',true)",[school,ids.studentActorA]);
    ok((await direct.query("SELECT * FROM protection.entries WHERE case_id=$1 AND kind='observation'",[caseId])).rowCount===0,'DB student RLS excludes staff entries');
    await assert.rejects(direct.query('INSERT INTO protection.case_conflicts(school_id,case_id,actor_id) VALUES($1,$2,$3)',[school,randomUUID(),ids.protectorB]));checks++;
    await direct.query('ROLLBACK');
  }finally{direct.release();}
  const before=(await admin.query('SELECT (SELECT count(*) FROM protection.entries) AS entries,(SELECT count(*) FROM protection.outbox) AS outbox,(SELECT count(*) FROM protection.idempotency_keys) AS keys')).rows[0];
  await admin.query("CREATE FUNCTION protection.fail_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic audit failure'; END $$; CREATE TRIGGER fail_audit BEFORE INSERT ON protection.audit_events FOR EACH ROW EXECUTE FUNCTION protection.fail_audit()");
  const logs=[],original=console.error;console.error=(...args)=>logs.push(args);
  try{
    ok((await get(other,transfer.id)).status===500,'read fails closed when audit fails');
    ok((await post(other,transfer.id,'entries',{expectedVersion:transfer.version,kind:'observation',text:'NEVER_LOG_THIS'})).status===500,'write fails when audit fails');
  }finally{console.error=original;}
  ok(logs.length===2&&logs.every(v=>v.length===1&&/^[0-9a-f-]{36}$/.test(v[0])),'failure logs only request IDs');
  const after=(await admin.query('SELECT (SELECT count(*) FROM protection.entries) AS entries,(SELECT count(*) FROM protection.outbox) AS outbox,(SELECT count(*) FROM protection.idempotency_keys) AS keys')).rows[0];
  assert.deepEqual(after,before);checks++;
  await admin.query('DROP TRIGGER fail_audit ON protection.audit_events; DROP FUNCTION protection.fail_audit()');
  const metadata=JSON.stringify((await admin.query('SELECT to_jsonb(a) AS item FROM protection.audit_events a UNION ALL SELECT to_jsonb(o) FROM protection.outbox o UNION ALL SELECT to_jsonb(i) FROM protection.idempotency_keys i')).rows);
  ok(!metadata.includes('PRIVATE_')&&!metadata.includes('NEVER_LOG_THIS')&&!metadata.includes('csrfToken'),'no plaintext in audit/outbox/idempotency');
  ok((await admin.query("SELECT count(*)::int AS n FROM protection.identity_reads WHERE reason='PRIVATE_REASON_MARKER'")).rows[0].n===2,'identity replay separately records private reason');
  const reasonCount=(await admin.query('SELECT count(*) AS n FROM protection.identity_reads')).rows[0].n;
  await admin.query("UPDATE protection.case_access SET revoked_at=clock_timestamp(),version=version+1 WHERE school_id=$1 AND case_id=$2 AND actor_id=$3",[school,caseId,ids.protectorA2]);
  ok((await post(other,caseId,'identity-access',identityBody,identityKey)).status===404,'identity replay rechecks revoked current grant');
  ok((await admin.query('SELECT count(*) AS n FROM protection.identity_reads')).rows[0].n===reasonCount,'denied identity replay performs no private access');
  const serverLog=await readFile(path.join(directory,'postgres.log'),'utf8');
  ok(!serverLog.includes('PRIVATE_')&&!serverLog.includes('NEVER_LOG_THIS'),'PostgreSQL diagnostics omit private parameters and rows');
  const saved=(await admin.query('SELECT (SELECT count(*) FROM protection.cases) AS cases,(SELECT count(*) FROM protection.entries) AS entries')).rows[0];
  await migrateAndSeedProtected(adminUrl,appPassword);
  assert.deepEqual((await admin.query('SELECT (SELECT count(*) FROM protection.cases) AS cases,(SELECT count(*) FROM protection.entries) AS entries')).rows[0],saved);checks++;
  const logoutKey=randomUUID();
  await successful(request(student,'/protected/v1/logout',{},logoutKey));ok((await request(student,'/protected/v1/session')).status===401,'logout revokes isolated session');
  const newSession=await login('student-a');
  ok((await request(newSession,'/protected/v1/logout',{},logoutKey)).status===409,'old logout key cannot silently skip a new session revocation');
  await successful(request(newSession,'/protected/v1/logout',{}));
  const fks=(await admin.query("SELECT array_length(conkey,1) AS columns FROM pg_constraint WHERE contype='f' AND connamespace='protection'::regnamespace")).rows;
  ok(fks.length>=10&&fks.every(f=>f.columns===2),'private foreign keys include school boundary');
  await admin.query('ALTER ROLE stsf_protected_app BYPASSRLS');
  try{await assert.rejects(assertProtectedRuntime());checks++;}finally{await admin.query('ALTER ROLE stsf_protected_app NOBYPASSRLS');}
  process.env.NODE_ENV='production';await assert.rejects(createProtectedApp());checks++;process.env.NODE_ENV='development';
  console.log(`Protected isolated PostgreSQL smoke passed: ${checks} checks; PostgreSQL port ${port}; no development databases used.`);
}finally{
  await app?.close();await closeProtectedPools();await admin?.end();if(started)await stop();
}
