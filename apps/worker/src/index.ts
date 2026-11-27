import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { academicEvents, activityEvents, aidEvents, attachmentEvents, collaborationEvents, contentReportEvents, controlledExportEvents, discussionEvents, governanceEvents, growthEvents, guardianInvitationEvents, healthLifeEvents, homeworkEvents, homeworkGoalEvents, homeworkScoreEvents, importEvents, notificationPreferenceEvents, privacyLedgerEvents, privacyRightsEvents, relationshipChangeEvents, seedIds, supportEvents } from '../../../packages/contracts/src/index.js';
import { assertRuntimeRole, getWorkerPool, syntheticSchools, tenantTransaction } from '../../../packages/database/src/pool.js';
import { deliverLeave, reconcileFailedLeaves, type DeliveryMode } from './leave-delivery.js';

const leaveEvents = new Set(['leave.submitted', 'leave.approved', 'leave.rejected', 'leave.withdrawn']);
// 这些事件在 Core 已同步生效，Worker 只做确认，不能静默消费未知类型
const synchronousEvents = new Set(['notification.created', 'notification.withdrawn', 'notification.response.read',
  'notification.response.received', 'notification.response.participation', 'relationship.revoked', 'privacy.received',
  'leave.created', 'attendance.record', 'attendance.event', 'attendance.correction', ...collaborationEvents,
  ...relationshipChangeEvents, ...privacyRightsEvents, ...supportEvents, ...contentReportEvents, ...controlledExportEvents,
  ...importEvents, ...guardianInvitationEvents, ...homeworkEvents, ...homeworkGoalEvents, ...homeworkScoreEvents, ...activityEvents, ...healthLifeEvents, ...growthEvents, ...aidEvents, ...governanceEvents, ...privacyLedgerEvents, ...academicEvents, ...discussionEvents, ...attachmentEvents, ...notificationPreferenceEvents,
  'notification.reviewer_assigned', 'notification.review_submitted', 'notification.review_approved', 'notification.review_rejected',
  'content.protection_opened', 'content.protection_overdue', 'content.protection_kept', 'content.protection_restored', 'retention.executed']);

const WORKER_ACTOR = '60000000-0000-4000-8000-000000000001';
const payloadSchema = z.object({ contentVersion: z.number().int().positive() }).strict();
interface ClaimedEvent { id: string; lease_token: string; attempts: number }

// 启动时清理一次幂等键，之后每 120 轮清理一次；失败只计数，不能影响派发循环
const CLEANUP_EVERY_PASSES = 120;
let passesUntilCleanup = 0;
let cleanupFailureCount = 0;

function idempotencyRetentionDays(): number {
  const raw = process.env.IDEMPOTENCY_RETENTION_DAYS;
  if (!raw) return 7;
  const days = Number(raw);
  if (!Number.isInteger(days) || days < 1 || days > 3650) throw new Error('IDEMPOTENCY_RETENTION_DAYS must be a positive integer');
  return days;
}

async function cleanupIdempotencyKeys(pool: ReturnType<typeof getWorkerPool>): Promise<void> {
  try {
    // SECURITY DEFINER 例程按时间全局删除，以 stsf_worker 跑即可，不需要租户上下文；
    // 行内容、payload 和 SQL 错误都不能打印
    await pool.query("SELECT core.cleanup_idempotency_keys($1::int * interval '1 day')", [idempotencyRetentionDays()]);
  } catch {
    cleanupFailureCount += 1;
    console.error(`幂等键清理失败（累计 ${cleanupFailureCount} 次），Worker 继续运行。`);
  }
}

// 仅本地模拟派发；返回值是完成的事件数，不代表已读、已送达或已对外发送
export async function runWorkerOnce(options?: { deliveryMode?: DeliveryMode }): Promise<number> {
  const mode = z.enum(['accept', 'fail', 'timeout']).parse(options?.deliveryMode ?? 'accept');
  if (process.env.NODE_ENV === 'production' || process.env.SYNTHETIC_DEMO !== '1') throw new Error('Worker supports explicit synthetic mode only');
  const schools = syntheticSchools();
  const allowed: string[] = [seedIds.schoolA, seedIds.schoolB];
  if (schools.some(id => !allowed.includes(id))) throw new Error('Worker requires synthetic school IDs');
  const pool = getWorkerPool();
  await assertRuntimeRole(pool, 'stsf_worker');
  if (passesUntilCleanup === 0) await cleanupIdempotencyKeys(pool);
  passesUntilCleanup = passesUntilCleanup === 0 ? CLEANUP_EVERY_PASSES - 1 : passesUntilCleanup - 1;
  let completed = 0;
  for (const school of schools) {
    try {
      await tenantTransaction(pool, school, WORKER_ACTOR, async client => {
        await client.query('SELECT core.notification_dispatch_plan($1,200)', [school]);
        await client.query('SELECT core.notification_dispatch_tick($1,50)', [school]);
        await client.query('SELECT core.content_protection_sweep()');
      });
    } catch {
      console.error('模拟派发队列处理失败，Worker 继续运行。');
    }
    const claims = await tenantTransaction(pool, school, WORKER_ACTOR, async client => {
      // 回收重试次数用尽却没释放租约的事件，避免堵住队列
      await client.query(`UPDATE core.outbox SET status='failed',lease_token=NULL,lease_until=NULL
        WHERE school_id=$1 AND attempts>=5 AND status='processing' AND lease_until<=clock_timestamp()`, [school]);
      await reconcileFailedLeaves(client, school);
      const token = randomUUID();
      const result = await client.query<ClaimedEvent>(`WITH candidates AS (
        SELECT school_id,id FROM core.outbox WHERE school_id=$1 AND attempts<5 AND available_at<=clock_timestamp()
          AND (status='pending' OR (status='processing' AND lease_until<=clock_timestamp()))
        ORDER BY created_at,id FOR UPDATE SKIP LOCKED LIMIT 20)
        UPDATE core.outbox o SET status='processing',attempts=o.attempts+1,lease_token=$2,lease_until=clock_timestamp()+interval '30 seconds'
        FROM candidates c WHERE o.school_id=c.school_id AND o.id=c.id RETURNING o.id,o.lease_token,o.attempts`, [school, token]);
      return result.rows;
    });
    for (const claim of claims) {
      try {
        const didComplete = await tenantTransaction(pool, school, WORKER_ACTOR, async client => {
          const selected = await client.query(`SELECT id,event_type,aggregate_id,aggregate_version,payload FROM core.outbox
            WHERE school_id=$1 AND id=$2 AND status='processing' AND lease_token=$3 AND lease_until>clock_timestamp() FOR UPDATE`, [school, claim.id, claim.lease_token]);
          const event = selected.rows[0];
          if (!event) return false;
          if (leaveEvents.has(event.event_type)) {
            const outcome = await deliverLeave(client, school, event, mode);
            if (outcome === 'retry') {
              await client.query(`UPDATE core.outbox SET status=CASE WHEN attempts>=5 THEN 'failed' ELSE 'pending' END,
                available_at=clock_timestamp()+($4::int * interval '1 second'),lease_until=NULL,lease_token=NULL
                WHERE school_id=$1 AND id=$2 AND lease_token=$3`, [school, claim.id, claim.lease_token, Math.min(30, 2 ** claim.attempts)]);
              await reconcileFailedLeaves(client, school);
              return false;
            }
            await client.query('INSERT INTO core.inbox(school_id,event_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [school, claim.id]);
            await client.query(`UPDATE core.outbox SET status=$4,completed_at=clock_timestamp(),lease_until=NULL,lease_token=NULL
              WHERE school_id=$1 AND id=$2 AND lease_token=$3`, [school, claim.id, claim.lease_token, outcome]);
            return true;
          }
          if (!synchronousEvents.has(event.event_type) && event.event_type !== 'notification.published' && event.event_type !== 'notification.revised') {
            throw new Error('Unsupported event type');
          }
          const inbox = await client.query('SELECT 1 FROM core.inbox WHERE school_id=$1 AND event_id=$2', [school, claim.id]);
          if (!inbox.rowCount) {
            if (event.event_type === 'notification.published' || event.event_type === 'notification.revised') {
              const payload = payloadSchema.parse(event.payload);
              // 生效前在同一把授权锁内复核当前成员关系与有效关联
              await client.query(`UPDATE core.recipients r SET delivery=CASE
                WHEN core.current_content(r.school_id,r.notification_id,r.content_version)
                  AND core.linked(r.school_id,r.student_id,r.guardian_id) THEN 'accepted' ELSE 'suppressed' END
                WHERE r.school_id=$1 AND r.notification_id=$2 AND r.content_version=$3 AND r.delivery='queued'`, [school, event.aggregate_id, payload.contentVersion]);
            }
            await client.query('INSERT INTO core.inbox(school_id,event_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [school, claim.id]);
          }
          await client.query("UPDATE core.outbox SET status='completed',completed_at=clock_timestamp(),lease_until=NULL,lease_token=NULL WHERE school_id=$1 AND id=$2 AND lease_token=$3", [school, claim.id, claim.lease_token]);
          return true;
        });
        if (didComplete) completed++;
      } catch {
        // 不打印 payload、连接串或 SQL 错误；重试次数有上限，可在队列元数据里查
        await tenantTransaction(pool, school, WORKER_ACTOR, async client => {
          await client.query(`UPDATE core.outbox SET status=CASE WHEN attempts>=5 THEN 'failed' ELSE 'pending' END,
            available_at=clock_timestamp()+($4::int * interval '1 second'),lease_until=NULL,lease_token=NULL
            WHERE school_id=$1 AND id=$2 AND lease_token=$3`, [school, claim.id, claim.lease_token, Math.min(30, 2 ** claim.attempts)]);
          await reconcileFailedLeaves(client, school);
        });
      }
    }
  }
  return completed;
}
