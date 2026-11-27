import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { protectedContract, type ProtectedCaseView, type ProtectedCaseList, type ProtectedQueue, type ProtectedPolicy, type ProtectedIdentityView, type ProtectedTransferResult, type ProtectedCaseStatus, type ProtectedNextAction } from '../../../packages/contracts/src/protected.js';
import { authenticated, conflict, expected, idempotent, invalid, invisible, record, uuid, version, type Context, type EventCode, type TrackedRequest } from './security.js';

const text = (max: number) => z.string().trim().min(1).max(max).refine(value => !value.includes('\u0000'));
const createSchema = z.object({ statement:text(4000), involvedActorIds:z.array(uuid).max(30).refine(v => new Set(v).size===v.length), noticeVersion:z.literal(protectedContract.policyVersion), acknowledged:z.literal(true) }).strict();
const statementSchema = z.object({ expectedVersion:version,text:text(2000) }).strict();
const appealSchema = z.object({ expectedVersion:version,text:text(2000) }).strict();
const entrySchema = z.object({ expectedVersion:version, kind:z.enum(['observation','protection_action','referral','receipt','review','decision','response']), text:text(2000) }).strict();
const transitionSchema = z.object({ expectedVersion:version,status:z.enum(['in_progress','review_pending','closed']) }).strict();
const grantSchema = z.object({ expectedVersion:version,granteeId:uuid,permission:z.enum(['read','write']),expiresAt:z.string().datetime({offset:true}) }).strict();
const identitySchema = z.object({ expectedVersion:version,purpose:z.literal('safeguarding_response'),reason:text(300) }).strict();
const transferSchema = z.object({ expectedVersion:version,staffId:uuid }).strict();
const pagination = z.object({limit:z.string().regex(/^(?:[1-9]|[1-4][0-9]|50)(?![\s\S])/).default('20').transform(Number),cursor:uuid.optional()}).strict();
type CaseRow = { id:string;school_id:string;student_actor_id:string;status:ProtectedCaseStatus;version:number;round:number;owner_id:string|null;submitted_at:Date;updated_at:Date;received_at:Date|null };
const next: Record<ProtectedCaseStatus,ProtectedNextAction> = { waiting:'await_staff',received:'review_statement',in_progress:'follow_up',review_pending:'review_outcome',closed:'closed',appealed:'consider_appeal' };
const iso = (v: Date | null) => v?.toISOString() ?? null;
async function caseRow(ctx: Context,id: string,write=false,manage=false): Promise<CaseRow> {
  const s = ctx.actor.school_id;
  const result = await ctx.client.query<CaseRow>('SELECT * FROM protection.cases WHERE school_id=$1 AND id=$2 AND protection.case_allowed($1,$2,$3) AND (NOT $4::boolean OR protection.can_manage($1,$2))', [s,id,write,manage]);
  if (!result.rows[0]) throw invisible();
  if (ctx.actor.role==='protector') {
    const grants = await ctx.client.query(`SELECT max(version)::int AS version FROM protection.case_access WHERE school_id=$1 AND case_id=$2 AND actor_id=$3 AND revoked_at IS NULL AND expires_at>statement_timestamp() AND purpose='case_support' AND (NOT $4::boolean OR permission='write')`, [s,id,ctx.actor.id,write]);
    if (!grants.rows[0]?.version) throw invisible();
    ctx.authorizationVersion = grants.rows[0].version;
  }
  return result.rows[0];
}
async function view(ctx: Context,id: string): Promise<ProtectedCaseView> {
  const n = await caseRow(ctx,id);
  const s = ctx.actor.school_id;
  const state = await ctx.client.query(`SELECT protection.case_allowed($1,$2,true) AS write,protection.can_manage($1,$2) AS manage,protection.owner_available($1,$2) AS available,protection.receivers_available($1,$2) AS receivers`, [s,id]);
  const flags = state.rows[0];
  const initial = await ctx.client.query('SELECT text FROM protection.entries WHERE school_id=$1 AND case_id=$2 AND initial', [s,id]);
  if (!initial.rows[0]) throw invisible();
  const history = await ctx.client.query('SELECT id,kind,text,created_at,author_id FROM protection.entries WHERE school_id=$1 AND case_id=$2 ORDER BY created_at DESC,id DESC LIMIT 51', [s,id]);
  const owner = n.owner_id ? (await ctx.client.query('SELECT id,display_name FROM protection.actors WHERE school_id=$1 AND id=$2', [s,n.owner_id])).rows[0] : null;
  const grants = flags.manage ? await ctx.client.query(`SELECT g.*,a.display_name FROM protection.case_access g JOIN protection.actors a ON a.school_id=g.school_id AND a.id=g.actor_id WHERE g.school_id=$1 AND g.case_id=$2 ORDER BY g.created_at,g.id`, [s,id]) : { rows:[] };
  return { id:n.id,schoolId:s,version:n.version,status:n.status,nextAction:flags.available?next[n.status]:'await_staff',statement:initial.rows[0].text,
    submittedAt:n.submitted_at.toISOString(),updatedAt:n.updated_at.toISOString(),receivedAt:iso(n.received_at),
    owner:owner ? {id:owner.id,displayName:owner.display_name}:null,staffing:flags.available?'assigned':n.owner_id||!flags.receivers?'unavailable':'waiting',
    entries:history.rows.slice(0,50).reverse().map(e=>({id:e.id,kind:e.kind,text:e.text,createdAt:e.created_at.toISOString(),authorId:e.author_id})),historyTruncated:history.rows.length>50,
    canWrite:flags.write,canManageAccess:flags.manage,canReadIdentity:flags.manage,
    accessGrants:grants.rows.map(g=>({id:g.id,actorId:g.actor_id,displayName:g.display_name,permission:g.permission,purpose:'case_support',expiresAt:g.expires_at.toISOString(),revokedAt:iso(g.revoked_at),version:g.version})) };
}
export async function policy(req: TrackedRequest,school: string): Promise<ProtectedPolicy> {
  return authenticated(req,'policy',school,async ctx=>{
    const people = await ctx.client.query("SELECT id,display_name,role,can_receive FROM protection.actors WHERE school_id=$1 AND active AND role IN ('protector','reference') ORDER BY id", [school]);
    await record(ctx,'policy');
    return {version:'synthetic-protection-v1',synthetic:true,
      confidentialityNotice:'仅获个案授权的保护人员可查看正文；被涉及人员被排除。身份仅在保护响应必要时经记录理由查看。请勿填写真实姓名、联系方式或其他可识别信息。',
      availabilityNotice:'本服务没有全天值守或即时通知承诺。等待接收不代表已处理；人员不可用或授权到期会显示无法值守。',
      emergencyGuidance:'如有即时危险，不要等待平台回复；请立即联系当地紧急服务或可信任的现场成年人。',
      staff:people.rows.filter(a=>a.role==='protector').map(a=>({id:a.id,displayName:a.display_name,canReceive:a.can_receive})),
      involvedPeople:people.rows.map(a=>({id:a.id,displayName:a.display_name}))};
  });
}
export async function getCase(req:TrackedRequest,school:string,id:string):Promise<ProtectedCaseView> {
  uuid.parse(id);
  return authenticated(req,'case_support',school,async ctx=>{const result=await view(ctx,id);await record(ctx,'read',id,result.version);return result;});
}
export async function listCases(req:TrackedRequest,school:string,query:unknown):Promise<ProtectedCaseList> {
  const page=pagination.parse(query);
  return authenticated(req,'case_support',school,async ctx=>{
    if(page.cursor) await caseRow(ctx,page.cursor);
    const rows=await ctx.client.query('SELECT id FROM protection.cases WHERE school_id=$1 AND ($2::uuid IS NULL OR id>$2) ORDER BY id LIMIT $3',[school,page.cursor??null,page.limit+1]);
    const items:ProtectedCaseView[]=[];
    for(const row of rows.rows.slice(0,page.limit)){const item=await view(ctx,row.id);await record(ctx,'read',row.id,item.version);items.push(item);}
    await record(ctx,'list');
    return {items,nextCursor:rows.rows.length>page.limit?items.at(-1)!.id:null};
  });
}
export async function queue(req:TrackedRequest,school:string,query:unknown):Promise<ProtectedQueue> {
  const page=pagination.parse(query);
  return authenticated(req,'intake',school,async ctx=>{
    if(ctx.actor.role!=='protector'||!ctx.actor.can_receive) throw invisible();
    if(page.cursor && !(await ctx.client.query('SELECT 1 FROM protection.queue($1) WHERE id=$2',[school,page.cursor])).rowCount) throw invisible();
    const result=await ctx.client.query('SELECT * FROM protection.queue($1) WHERE ($2::uuid IS NULL OR id>$2) ORDER BY id LIMIT $3',[school,page.cursor??null,page.limit+1]);
    const items:ProtectedQueue['items']=result.rows.slice(0,page.limit).map(n=>({id:n.id,version:n.version,submittedAt:n.submitted_at.toISOString(),staffing:n.staffing}));
    for(const item of items) await record(ctx,'queue',item.id,item.version);
    if(!items.length) await record(ctx,'queue');
    return {items,nextCursor:result.rows.length>page.limit?items.at(-1)!.id:null};
  });
}
export async function createCase(req:TrackedRequest,school:string):Promise<ProtectedCaseView> {
  const input=createSchema.parse(req.body);
  return authenticated(req,'case_support',school,async ctx=>{
    if(ctx.actor.role!=='student') throw invisible();
    // 重放也要校验，涉及人员必须是当前同校的有效个体
    const allowed=await ctx.client.query("SELECT id FROM protection.actors WHERE school_id=$1 AND active AND role IN ('protector','reference') AND id=ANY($2::uuid[])",[school,input.involvedActorIds]);
    if(allowed.rowCount!==input.involvedActorIds.length || input.involvedActorIds.includes(ctx.actor.id) || input.involvedActorIds.includes(ctx.actor.student_id!)) throw invalid();
    const {ref,replay}=await idempotent(ctx,req,'create',null,async()=>{
      const id=randomUUID();
      await ctx.client.query('INSERT INTO protection.cases(school_id,id,student_actor_id) VALUES($1,$2,$3)',[school,id,ctx.actor.id]);
      for(const actor of input.involvedActorIds) await ctx.client.query('INSERT INTO protection.case_conflicts(school_id,case_id,actor_id) VALUES($1,$2,$3)',[school,id,actor]);
      await ctx.client.query("INSERT INTO protection.entries(school_id,id,case_id,author_id,kind,text,initial,round) VALUES($1,$2,$3,$4,'statement',$5,true,1)",[school,randomUUID(),id,ctx.actor.id,input.statement]);
      return {id,version:1};
    });
    const result=await view(ctx,ref.id!);await record(ctx,'create',ref.id,result.version,true,replay);return result;
  });
}
type Command = Exclude<EventCode,'login'|'logout'|'session'|'policy'|'list'|'queue'|'read'|'create'>;
const schemas = {claim:expected,statements:statementSchema,entries:entrySchema,transitions:transitionSchema,appeals:appealSchema,grant:grantSchema,revoke:expected,identity:identitySchema,handover:transferSchema};
async function bump(ctx:Context,n:CaseRow,status:ProtectedCaseStatus=n.status,round=n.round):Promise<void> {
  const result=await ctx.client.query('UPDATE protection.cases SET version=version+1,updated_at=clock_timestamp(),status=$3,round=$4 WHERE school_id=$1 AND id=$2 AND version=$5',[n.school_id,n.id,status,round,n.version]);
  if(result.rowCount!==1) throw conflict();
}
async function addEntry(ctx:Context,n:CaseRow,kind:string,text:string,round=n.round):Promise<void> {
  await ctx.client.query('INSERT INTO protection.entries(school_id,id,case_id,author_id,kind,text,round) VALUES($1,$2,$3,$4,$5,$6,$7)',[n.school_id,randomUUID(),n.id,ctx.actor.id,kind,text,round]);
}
// 先鉴权再查幂等记录，每次响应都重建
export async function command(req:TrackedRequest,school:string,id:string,action:Command,grantId?:string):Promise<ProtectedCaseView|ProtectedIdentityView|ProtectedTransferResult> {
  uuid.parse(id); if(grantId!==undefined) uuid.parse(grantId);
  const input=schemas[action].parse(req.body);
  return authenticated(req,action==='identity'?'safeguarding_response':'case_support',school,async ctx=>{
    let n:CaseRow;
    if(action==='claim') {
      if(ctx.actor.role!=='protector'||!ctx.actor.can_receive) throw invisible();
      const pending=await ctx.client.query('SELECT * FROM protection.queue($1) WHERE id=$2',[school,id]);
      if(pending.rows[0]) n={...pending.rows[0],school_id:school} as CaseRow;
      else n=await caseRow(ctx,id,true);
    } else {
      const management=['grant','revoke','identity','handover'].includes(action);
      n=await caseRow(ctx,id,true,management);
      if(['statements','appeals'].includes(action) ? ctx.actor.role!=='student' : ctx.actor.role!=='protector') throw invisible();
    }
    const {ref,replay}=await idempotent(ctx,req,action,id,async()=>{
      if(n.version!==input.expectedVersion) throw conflict();
      if(action==='claim') {
        await ctx.client.query('SELECT protection.claim($1,$2,$3,$4)',[school,id,n.version,randomUUID()]);
      } else if(action==='statements') {
        if(n.status==='closed') throw conflict();
        await addEntry(ctx,n,'statement',statementSchema.parse(input).text);await bump(ctx,n);
      } else if(action==='entries') {
        if(!['received','in_progress','review_pending','appealed'].includes(n.status)) throw conflict();
        const e=entrySchema.parse(input);await addEntry(ctx,n,e.kind,e.text);await bump(ctx,n);
      } else if(action==='appeals') {
        if(n.status!=='closed') throw conflict();
        await addEntry(ctx,n,'appeal',appealSchema.parse(input).text,n.round+1);await bump(ctx,n,'appealed',n.round+1);
      } else if(action==='transitions') {
        const status=transitionSchema.parse(input).status;
        if(!((['received','appealed'].includes(n.status)&&status==='in_progress')||(n.status==='in_progress'&&status==='review_pending')||(n.status==='review_pending'&&status==='closed'))) throw conflict();
        if(status==='closed') {
          const evidence=await ctx.client.query(`SELECT kind,created_at FROM protection.entries WHERE school_id=$1 AND case_id=$2 AND round=$3 AND kind IN ('review','response','referral','receipt') ORDER BY created_at`,[school,id,n.round]);
          const es=evidence.rows;
          if(!es.some(e=>e.kind==='review')||!es.some(e=>e.kind==='response')) throw conflict();
          // 转介只认之后的回执，早于转介的回执不算
          let outstanding=0;
          for(const e of es) {
            if(e.kind==='referral') outstanding++;
            if(e.kind==='receipt'&&outstanding>0) outstanding--;
          }
          if(outstanding>0) throw conflict();
        }
        await bump(ctx,n,status);
      } else if(action==='grant') {
        const g=grantSchema.parse(input),expires=new Date(g.expiresAt);
        if(expires.getTime()<=Date.now()||expires.getTime()>Date.now()+24*3600000) throw invalid();
        if(!(await ctx.client.query('SELECT 1 WHERE protection.eligible_grantee($1,$2,$3,$4)',[school,id,g.granteeId,g.permission])).rowCount) throw invisible();
        await ctx.client.query(`INSERT INTO protection.case_access(school_id,id,case_id,actor_id,approved_by,permission,expires_at) VALUES($1,$2,$3,$4,$5,$6,$7)`,[school,randomUUID(),id,g.granteeId,ctx.actor.id,g.permission,expires]);await bump(ctx,n);
      } else if(action==='revoke') {
        const g=(await ctx.client.query('SELECT actor_id,revoked_at FROM protection.case_access WHERE school_id=$1 AND case_id=$2 AND id=$3',[school,id,grantId])).rows[0];
        if(!g) throw invisible();
        // 放弃自己的授权只能走交接，否则调用方失去权限后还会拿到个案
        if(g.actor_id===ctx.actor.id) throw invalid();
        if(g.revoked_at) throw conflict();
        await ctx.client.query('UPDATE protection.case_access SET revoked_at=clock_timestamp(),version=version+1 WHERE school_id=$1 AND id=$2',[school,grantId]);await bump(ctx,n);
      } else if(action==='handover') {
        await ctx.client.query('SELECT protection.handover($1,$2,$3,$4,$5)',[school,id,n.version,transferSchema.parse(input).staffId,randomUUID()]);
      }
      // 身份读取不改版本，也不缓存身份数据
      return {id,version:action==='identity'?n.version:n.version+1};
    });
    if(action==='identity') {
      const identity=identitySchema.parse(input);
      await caseRow(ctx,id,true,true);
      await ctx.client.query(`INSERT INTO protection.identity_reads(school_id,id,case_id,actor_id,purpose,reason,request_id) VALUES($1,$2,$3,$4,'safeguarding_response',$5,$6)`,[school,randomUUID(),id,ctx.actor.id,identity.reason,ctx.requestId]);
      const result=(await ctx.client.query('SELECT * FROM protection.identity($1,$2)',[school,id])).rows[0];
      if(!result) throw invisible();
      await record(ctx,action,id,n.version,true,replay);
      return {studentId:result.student_id,displayName:result.display_name};
    }
    if(action==='handover') {
      // 交接后（含重放）不再以原负责人身份读回个案
      await record(ctx,action,id,ref.version,true,replay);
      return {id,version:ref.version!,status:'transferred'};
    }
    const result=await view(ctx,id);await record(ctx,action,id,result.version,true,replay);return result;
  });
}
