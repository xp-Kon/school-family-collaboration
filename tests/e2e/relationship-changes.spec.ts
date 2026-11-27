import { expect, test } from '@playwright/test';
import pg from 'pg';
import { apiBase, chooseActor, seedIds, uniqueTitle } from './helpers';

// The seed inserts teacher-a2's membership moments before this spec runs, while
// a realistic past-effective departure needs a membership window that starts
// before effectiveAt (memberships enforce valid_to > valid_from). This fixture
// only backdates that existing seed membership inside the temporary cluster; it
// invents no IDs and changes no current authorization.
async function backdateSeedMembership(userId: string) {
  expect(process.env.SYNTHETIC_DEMO).toBe('1');
  expect(process.env.NODE_ENV).not.toBe('production');
  expect(process.env.TEST_ADMIN_DATABASE_URL).toBeTruthy();
  expect(process.env.DATABASE_URL).toBeTruthy();
  const admin = new URL(process.env.TEST_ADMIN_DATABASE_URL!);
  const runtime = new URL(process.env.DATABASE_URL!);
  expect(admin.host).toBe(runtime.host);
  expect(admin.pathname).toBe(runtime.pathname);
  expect(admin.hostname).toBe('127.0.0.1');
  expect(admin.port).not.toBe('55432');
  expect(new URL(apiBase).port).not.toBe('3000');
  const pool = new pg.Pool({ connectionString: admin.href, max: 1, connectionTimeoutMillis: 10_000 });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`stsf:school:${seedIds.schoolA}`]);
    const updated = await client.query("UPDATE core.memberships SET valid_from=now()-interval '1 day' WHERE school_id=$1 AND user_id=$2 AND role='teacher' AND revoked_at IS NULL", [seedIds.schoolA, userId]);
    expect(updated.rowCount).toBe(1);
    await client.query('COMMIT');
  } catch (error) { await client.query('ROLLBACK'); throw error; }
  finally { client.release(); await pool.end(); }
}

function schoolMinute(date: Date): string {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(date);
  const value = (type: string) => parts.find(part => part.type === type)!.value;
  return `${value('year')}-${value('month')}-${value('day')}T${value('hour')}:${value('minute')}`;
}

// UC-05 browser acceptance through the real UI: a departing teacher first
// registers an open work item, then a colleague previews the departure impact,
// submits it with an audited basis, and the subject sees the pending change
// read-only. Applying it without a takeover shows the visible blocked handover
// while the work item keeps its original owner. Only seed actors from
// packages/database/src/setup.ts are used (teacher-a 陈老师 and teacher-a2
// 许老师 both teach classA 一年级一班).
test('teacher departs by handover: preview, submit, subject read-only, then blocked handover keeps the item owner', async ({ page }) => {
  test.setTimeout(90_000);
  const itemTitle = uniqueTitle('离职交接事项');
  const subject = await chooseActor(page, 'teacher-a2');
  await page.getByRole('button', { name: '关系变更', exact: true }).click();
  await expect(page.getByRole('button', { name: '关系变更', exact: true })).toHaveAttribute('aria-expanded', 'true');
  await expect(page.getByRole('button', { name: '变更清单', exact: true })).toHaveAttribute('aria-current', 'page');
  await expect(page.getByRole('region', { name: '变更清单列表', exact: true })).toBeVisible();

  await page.getByRole('button', { name: '未关闭事项', exact: true }).click();
  await expect(page.getByRole('button', { name: '未关闭事项', exact: true })).toHaveAttribute('aria-current', 'page');
  await page.getByRole('button', { name: '登记未关闭事项', exact: true }).click();
  await page.getByLabel('所属班级', { exact: true }).selectOption(seedIds.classA);
  await page.getByLabel('事项标题', { exact: true }).fill(itemTitle);
  await page.getByLabel('下一步', { exact: true }).fill('合成验收：由临时接管人接手并核对。');
  await page.getByRole('button', { name: '登记事项', exact: true }).click();
  await expect(page.getByText('已登记事项。事项始终有负责人，交接由关系变更流程处理。', { exact: true })).toBeVisible();
  const created = page.getByLabel(`事项：${itemTitle}`);
  await expect(created).toContainText('负责人 许老师');
  await expect(created.getByText('未关闭', { exact: true })).toBeVisible();

  await backdateSeedMembership(subject.user.id);
  const effectiveAt = schoolMinute(new Date(Date.now() - 120_000));

  await chooseActor(page, 'teacher-a');
  await page.getByRole('button', { name: '关系变更', exact: true }).click();
  await page.getByRole('button', { name: '创建变更申请', exact: true }).click();
  await page.getByLabel('变更类型', { exact: true }).selectOption('teacher_departure');
  await page.getByLabel('变更主体教师', { exact: true }).selectOption(subject.user.id);
  await page.getByLabel('生效时间（北京时间）', { exact: true }).fill(effectiveAt);
  await page.getByLabel('变更依据', { exact: true }).fill('合成验收：许老师调岗离职，校内已审核。');
  await page.getByRole('button', { name: '查询影响预览', exact: true }).click();

  const preview = page.getByRole('region', { name: '变更影响预览' });
  await expect(preview).toBeVisible();
  await expect(preview.getByRole('heading', { name: /影响预览（基于关系版本 \d+）/ })).toBeVisible();
  await expect(preview.getByRole('heading', { name: '主体名下未关闭事项（标题）', exact: true })).toBeVisible();
  await expect(preview.getByText(itemTitle, { exact: false })).toBeVisible();
  await expect(preview.getByText('名下未关闭事项数', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '提交变更申请', exact: true }).click();
  await expect(page.getByText('已创建变更申请。生效时刻起旧关系不再授予新访问；交接结果以最新状态为准。', { exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: '离职 · 待生效', exact: true })).toBeVisible();

  // The change subject reads their own pending change but gets no action.
  await chooseActor(page, 'teacher-a2');
  await page.getByRole('button', { name: '关系变更', exact: true }).click();
  await page.getByRole('button', { name: /离职/ }).click();
  await expect(page.getByRole('heading', { name: '离职 · 待生效', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '生效变更', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '撤销变更', exact: true })).toHaveCount(0);
  await expect(page.getByText('当前状态下没有可执行的操作。', { exact: true })).toBeVisible();

  await chooseActor(page, 'teacher-a');
  await page.getByRole('button', { name: '关系变更', exact: true }).click();
  await page.getByRole('button', { name: /离职/ }).click();
  await page.getByRole('button', { name: '生效变更', exact: true }).click();
  await expect(page.getByText('已生效变更。旧关系的新授权判定自此拒绝；交接结果以最新状态为准。', { exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: '离职 · 已生效', exact: true })).toBeVisible();
  await expect(page.getByRole('alert').filter({ hasText: '交接阻塞：名下仍有未关闭事项且没有接管人。事项仍归原负责人；指派接管人后完成交接。' })).toBeVisible();
  await expect(page.getByRole('region', { name: '关系变更详情工作区' }).getByText('交接阻塞', { exact: true })).toBeVisible();

  await page.getByRole('button', { name: '未关闭事项', exact: true }).click();
  const kept = page.getByLabel(`事项：${itemTitle}`);
  await expect(kept).toBeVisible();
  await expect(kept).toContainText('负责人 许老师');
  await expect(kept.getByText('未关闭', { exact: true })).toBeVisible();
});

// UC-05 follow-up: the registerer manages their own open item end to end. The
// item is selected from the list, its next action is edited under the current
// version, and closing it needs the explicit confirmation checkbox before the
// item leaves the "未关闭事项" list.
test('owner edits then closes an open work item from the detail panel', async ({ page }) => {
  test.setTimeout(90_000);
  const itemTitle = uniqueTitle('事项编辑关闭');
  const firstAction = '合成验收：先登记，再修改下一步。';
  const nextAction = '合成验收：已更新下一步，随后关闭。';
  await chooseActor(page, 'teacher-a');
  await page.getByRole('button', { name: '关系变更', exact: true }).click();
  await page.getByRole('button', { name: '未关闭事项', exact: true }).click();
  await page.getByRole('button', { name: '登记未关闭事项', exact: true }).click();
  await page.getByLabel('所属班级', { exact: true }).selectOption(seedIds.classA);
  await page.getByLabel('事项标题', { exact: true }).fill(itemTitle);
  await page.getByLabel('下一步', { exact: true }).fill(firstAction);
  await page.getByRole('button', { name: '登记事项', exact: true }).click();
  await expect(page.getByText('已登记事项。事项始终有负责人，交接由关系变更流程处理。', { exact: true })).toBeVisible();

  const entry = page.getByLabel(`事项：${itemTitle}`, { exact: true });
  await entry.click();
  const detail = page.getByRole('region', { name: '关系变更详情工作区' });
  await expect(detail.getByRole('heading', { name: itemTitle, exact: true })).toBeVisible();
  await expect(detail.getByText(firstAction, { exact: true })).toBeVisible();
  await expect(detail.getByRole('checkbox', { name: '我已核对事项已办结，确认关闭', exact: true })).not.toBeChecked();
  await expect(detail.getByRole('button', { name: '关闭事项', exact: true })).toBeDisabled();

  await detail.getByLabel('下一步', { exact: true }).fill(nextAction);
  await detail.getByRole('button', { name: '保存更改', exact: true }).click();
  await expect(page.getByText('已保存事项修改，版本已更新。', { exact: true })).toBeVisible();
  await expect(detail.getByText(nextAction, { exact: true })).toBeVisible();
  await expect(detail.getByText('版本', { exact: true })).toBeVisible();

  await detail.getByRole('checkbox', { name: '我已核对事项已办结，确认关闭', exact: true }).check();
  await detail.getByRole('button', { name: '关闭事项', exact: true }).click();
  await expect(page.getByText('已关闭事项。已关闭事项从“未关闭事项”列表移除，版本与审计记录保留。', { exact: true })).toBeVisible();
  await expect(page.getByLabel(`事项：${itemTitle}`, { exact: true })).toHaveCount(0);
  await expect(detail.getByRole('heading', { name: '事项始终有负责人', exact: true })).toBeVisible();
});
