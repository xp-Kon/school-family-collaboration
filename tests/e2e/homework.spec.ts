import { expect, test } from '@playwright/test';
import type { HomeworkAssignmentView, Session } from '../../packages/contracts/src';
import { apiBase, apiPost, chooseActor, seedIds, uniqueTitle, webOrigin } from './helpers';

// The browser passes are intentionally small: the integration suite owns the
// authorization matrix, while these flows prove the FR-07 screens actually
// create, list, summarize and expose private feedback through the real UI.

function schoolDay(offset: number): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' })
    .format(new Date(Date.now() + offset * 86_400_000));
}

test('teacher publishes homework and the burden view shows the assignment and rule version', async ({ page }) => {
  const title = uniqueTitle('课堂练习');
  const from = schoolDay(0);
  const to = schoolDay(3);
  await chooseActor(page, 'teacher-a');
  await page.getByRole('button', { name: '作业与反馈', exact: true }).click();
  await page.getByLabel('任教班级', { exact: true }).selectOption(seedIds.classA);
  await page.getByLabel('科目', { exact: true }).fill('数学');
  await page.getByLabel('作业标题', { exact: true }).fill(title);
  await page.getByLabel('完成窗口开始', { exact: true }).fill(from);
  await page.getByLabel('完成窗口结束', { exact: true }).fill(to);
  await page.getByLabel('预计时长下限（分钟）', { exact: true }).fill('30');
  await page.getByLabel('预计时长上限（分钟）', { exact: true }).fill('45');
  await page.getByRole('button', { name: '布置作业', exact: true }).click();
  await expect(page.getByText('作业已布置。负担视图会按同一规则重新计算，冲突日只作提示。', { exact: true })).toBeVisible();

  const list = page.getByRole('region', { name: '班级作业列表，可横向滚动' });
  const row = list.getByRole('row').filter({ hasText: title });
  await expect(row).toBeVisible();
  await expect(row).toContainText('数学');
  await expect(row).toContainText('已发布');

  const burden = page.getByRole('region', { name: '班级每日负担表，可横向滚动' });
  await expect(burden).toBeVisible();
  await expect(page.getByText('负担规则版本', { exact: true })).toBeVisible();
  await expect(page.getByText('第 1 版', { exact: true })).toBeVisible();
  await expect(burden.getByText(new RegExp(`数学｜${title}`)).first()).toBeVisible();
});

test('guardian sees the own child class homework and only that child private feedback', async ({ page, browser }) => {
  const title = uniqueTitle('监护人可见作业');
  const feedbackText = uniqueTitle('私密反馈');
  const context = await browser.newContext();
  try {
    const login = await context.request.post(`${apiBase}/v1/demo/login`, {
      headers: { Origin: webOrigin }, data: { actorKey: 'teacher-a' },
    });
    expect([200, 201]).toContain(login.status());
    const session = await login.json() as Session;
    const assignment = await apiPost<HomeworkAssignmentView>(context.request, session,
      `/v1/schools/${seedIds.schoolA}/homework-assignments`, {
        classId: seedIds.classA, subject: '语文', title, dueFrom: schoolDay(0), dueTo: schoolDay(2),
        minutesMin: 20, minutesMax: 30,
      });
    expect(assignment.status).toBe('published');
    await apiPost(context.request, session,
      `/v1/schools/${seedIds.schoolA}/homework-assignments/${assignment.id}/feedback`,
      { studentId: seedIds.studentA, text: feedbackText });
  } finally {
    await context.close();
  }

  await chooseActor(page, 'guardian-a');
  await page.getByRole('button', { name: '作业与反馈', exact: true }).click();
  await page.getByLabel('我的孩子', { exact: true }).selectOption({ label: '林小禾 · 一年级一班' });
  const list = page.getByRole('region', { name: '班级作业列表，可横向滚动' });
  const row = list.getByRole('row').filter({ hasText: title });
  await expect(row).toBeVisible();
  await expect(row).not.toContainText('撤回');

  await row.getByRole('button', { name: '私密反馈', exact: true }).click();
  await expect(page.getByText(feedbackText, { exact: true })).toBeVisible();
  await expect(page.getByText('私密反馈仅该学生的监护人与本班教师可见。其他家长和学生看不到这些内容，也不会被请求。', { exact: true })).toBeVisible();
});