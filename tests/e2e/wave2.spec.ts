import { expect, test } from '@playwright/test';
import type { HomeworkAssignmentView } from '../../packages/contracts/src';
import { apiPost, chooseActor, openNotification, publishedFixture, seedIds, uniqueTitle } from './helpers';

function schoolDay(offset: number): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' })
    .format(new Date(Date.now() + offset * 86_400_000));
}

test('teacher creates and closes a stage goal; the linked guardian reads it', async ({ page }) => {
  const title = uniqueTitle('阶段目标');
  await chooseActor(page, 'teacher-a');
  await page.getByRole('button', { name: '作业与反馈', exact: true }).click();
  await page.getByLabel('任教班级', { exact: true }).selectOption(seedIds.classA);
  await page.getByLabel('目标科目', { exact: true }).fill('语文');
  await page.getByLabel('目标标题', { exact: true }).fill(title);
  await page.getByLabel('目标说明（可选）', { exact: true }).fill('本阶段完成共读与摘记，不计算完成度。');
  await page.getByRole('button', { name: '创建阶段目标', exact: true }).click();
  await expect(page.getByText('阶段目标已创建，已加入当前班级的目标列表。', { exact: true })).toBeVisible();

  const goals = page.getByRole('region', { name: '班级阶段目标列表，可横向滚动' });
  const row = goals.getByRole('row', { name: `阶段目标：${title}` });
  await expect(row).toContainText('语文');
  await expect(row).toContainText('进行中');
  await expect(row).toContainText('陈老师');
  await row.getByRole('button', { name: `结束阶段目标：${title}`, exact: true }).click();
  await expect(page.getByText('阶段目标已结束。历史记录保留，只更新目标状态。', { exact: true })).toBeVisible();
  await expect(row).toContainText('已结束');
  await expect(row.getByRole('button', { name: /结束阶段目标/ })).toHaveCount(0);

  await chooseActor(page, 'guardian-a');
  await page.getByRole('button', { name: '作业与反馈', exact: true }).click();
  await page.getByLabel('我的孩子', { exact: true }).selectOption({ label: '林小禾 · 一年级一班' });
  const guardianGoals = page.getByRole('region', { name: '班级阶段目标列表，可横向滚动' });
  await expect(guardianGoals.getByRole('row', { name: `阶段目标：${title}` })).toContainText('已结束');
  await expect(page.getByRole('button', { name: '创建阶段目标', exact: true })).toHaveCount(0);
});

test('teacher closes discussion, history remains, and the guardian composer disappears', async ({ page, browser }) => {
  const title = uniqueTitle('讨论锁定');
  await publishedFixture(browser, title);
  await chooseActor(page, 'teacher-a');
  await openNotification(page, title);
  const thread = page.getByRole('region', { name: '讨论记录', exact: true });
  await page.getByLabel('讨论留言（1-2000 字）', { exact: true }).fill(uniqueTitle('锁定前留言'));
  await page.getByRole('button', { name: '发送讨论留言', exact: true }).click();
  await expect(thread.getByRole('button', { name: '关闭讨论', exact: true })).toBeVisible();
  await thread.getByRole('button', { name: '关闭讨论', exact: true }).click();
  await expect(page.getByText('讨论已关闭，已有记录保留。', { exact: true })).toBeVisible();
  await expect(page.getByText('讨论已关闭，已有记录保留；只有该班教师可以重新开启。', { exact: true })).toBeVisible();
  await expect(page.getByLabel('讨论留言（1-2000 字）', { exact: true })).toHaveCount(0);

  await chooseActor(page, 'guardian-a');
  await openNotification(page, title);
  const guardianThread = page.getByRole('region', { name: '讨论记录', exact: true });
  await expect(guardianThread.getByText('讨论已关闭，已有记录保留；只有该班教师可以重新开启。', { exact: true })).toBeVisible();
  await expect(guardianThread.getByLabel('讨论留言（1-2000 字）', { exact: true })).toHaveCount(0);

  await chooseActor(page, 'teacher-a');
  await openNotification(page, title);
  await page.getByRole('button', { name: '开启讨论', exact: true }).click();
  await expect(page.getByText('讨论已开启。', { exact: true })).toBeVisible();
  await expect(page.getByLabel('讨论留言（1-2000 字）', { exact: true })).toBeVisible();
});

test('workload overview shows backlog metrics and the class homework conflict day', async ({ page }) => {
  const session = await chooseActor(page, 'teacher-a');
  await apiPost<HomeworkAssignmentView>(page.request, session, `/v1/schools/${seedIds.schoolA}/homework-assignments`, {
    classId: seedIds.classA, subject: '数学', title: uniqueTitle('高负担作业'),
    dueFrom: schoolDay(0), dueTo: schoolDay(1), minutesMin: 300, minutesMax: 300,
  });
  await page.getByRole('button', { name: '工作概览', exact: true }).click();
  await expect(page).toHaveURL(/#\/workload$/);
  await expect(page.getByRole('region', { name: '工作积压与作业负担统计区' })).toBeVisible();
  await expect(page.getByText('未关闭事项', { exact: true })).toBeVisible();
  await expect(page.getByText('待审批请假', { exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: '超过阈值的班级冲突日', exact: true })).toBeVisible();
  const conflicts = page.getByRole('region', { name: '作业负担冲突日表格，可横向滚动' });
  await expect(conflicts).toBeVisible();
  await expect(conflicts.getByRole('row').filter({ hasText: '一年级一班' }).first()).toContainText('冲突日（仅提示）');

  await chooseActor(page, 'guardian-a');
  await expect(page.getByRole('button', { name: '工作概览', exact: true })).toHaveCount(0);
});
