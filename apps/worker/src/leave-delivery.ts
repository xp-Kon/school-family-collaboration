import type { PoolClient } from 'pg';
import { z } from 'zod';

export type DeliveryMode = 'accept' | 'fail' | 'timeout';
export interface LeaveEvent { aggregate_id: string; aggregate_version: number; payload: unknown }
const metadata = z.object({}).strict();

// 效果只是中性的模拟提示，不代表真实送达；调用方持有学校锁并把投递、
// Inbox、Outbox 一起提交；即使终态或重复投递也先鉴权再去重
export async function deliverLeave(client: PoolClient, school: string, event: LeaveEvent, mode: DeliveryMode): Promise<'completed' | 'retry' | 'failed'> {
  metadata.parse(event.payload);
  z.string().uuid().parse(event.aggregate_id);
  z.number().int().positive().parse(event.aggregate_version);
  const auth = await client.query('SELECT core.deliverable_leave($1,$2,$3) AS allowed', [school, event.aggregate_id, event.aggregate_version]);
  const result = await client.query(`SELECT status,attempts FROM core.leave_deliveries
    WHERE school_id=$1 AND request_id=$2 AND request_version=$3 FOR UPDATE`, [school, event.aggregate_id, event.aggregate_version]);
  const d = result.rows[0];
  if (!d) throw new Error('Missing leave delivery metadata');
  if (d.status !== 'queued') return d.status === 'failed' ? 'failed' : 'completed';
  const attempts = Math.min(5, d.attempts + (auth.rows[0].allowed ? 1 : 0));
  const status = !auth.rows[0].allowed ? 'suppressed' : mode === 'timeout' ? 'unknown' : mode === 'fail' ? (attempts >= 5 ? 'failed' : 'queued') : 'accepted';
  const lastError = !auth.rows[0].allowed || mode === 'accept' ? null : mode === 'fail' ? 'simulated_failure' : 'simulated_timeout';
  await client.query(`UPDATE core.leave_deliveries SET status=$4,attempts=$5,last_error=$6,
    accepted_at=CASE WHEN $4='accepted' THEN clock_timestamp() ELSE NULL END
    WHERE school_id=$1 AND request_id=$2 AND request_version=$3 AND status='queued'`, [school, event.aggregate_id, event.aggregate_version, status, attempts, lastError]);
  return status === 'queued' ? 'retry' : status === 'failed' ? 'failed' : 'completed';
}

// 对齐队列耗尽状态，包括进程在最后一次租约中退出的情况；终态不回退，已撤销的请求置为 suppressed
export async function reconcileFailedLeaves(client: PoolClient, school: string): Promise<void> {
  await client.query(`UPDATE core.leave_deliveries d SET status=CASE WHEN core.deliverable_leave(d.school_id,d.request_id,d.request_version)
      THEN 'failed' ELSE 'suppressed' END,attempts=5
    WHERE d.school_id=$1 AND d.status='queued' AND EXISTS (SELECT 1 FROM core.outbox o WHERE o.school_id=d.school_id
      AND o.aggregate_id=d.request_id AND o.aggregate_version=d.request_version AND o.status='failed'
      AND o.event_type IN ('leave.submitted','leave.approved','leave.rejected','leave.withdrawn'))`, [school]);
}
