import { expect, test } from '@playwright/test';
import type { HomeworkAssignmentView } from '../../packages/contracts/src';
import { apiPost, chooseActor, seedIds, uniqueTitle } from './helpers';

function schoolDay(offset: number): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' })
    .format(new Date(Date.now() + offset * 86_400_000));
}

test('teacher previews and imports scores; the guardian sees only their own child', async ({ page }) => {
  const session = await chooseActor(page, 'teacher-a');
  const title = uniqueTitle('成绩导入作业');
  await apiPost<HomeworkAssignmentView>(page.request, session, `/v1/schools/${seedIds.schoolA}/homework-assignments`, {
    classId: seedIds.classA, subject: '数学', title, dueFrom: schoolDay(0), dueTo: schoolDay(2),
    minutesMin: 20, minutesMax: 30,
  });
  await page.getByRole('button', { name: '作业与反馈', exact: true }).click();
  await page.getByLabel('任教班级', { exact: true }).selectOption(seedIds.classA);
  const row = page.getByRole('region', { name: '班级作业列表，可横向滚动' }).getByRole('row').filter({ hasText: title });
  await row.getByRole('button', { name: '成绩', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: `作业成绩 · ${title}` });
  await expect(dialog).toBeVisible();
  await dialog.getByLabel('成绩文本', { exact: true }).fill('林小禾,88,认真\n林小苗,92');
  await dialog.getByRole('button', { name: '预览成绩', exact: true }).click();
  await expect(dialog.getByRole('region', { name: '成绩导入预览表，可横向滚动' })).toContainText('林小禾');
  await dialog.getByRole('button', { name: '确认导入', exact: true }).click();
  await expect(page.getByText('成绩已导入，共 2 条。本班教师和对应监护人可以查看。', { exact: true })).toBeVisible();
  await expect(dialog.getByRole('region', { name: '作业成绩列表，可横向滚动' })).toContainText('88');
  await page.keyboard.press('Escape');

  await chooseActor(page, 'guardian-a');
  await page.getByRole('button', { name: '作业与反馈', exact: true }).click();
  await page.getByLabel('我的孩子', { exact: true }).selectOption({ label: '林小禾 · 一年级一班' });
  const guardianRow = page.getByRole('region', { name: '班级作业列表，可横向滚动' }).getByRole('row').filter({ hasText: title });
  await guardianRow.getByRole('button', { name: '成绩', exact: true }).click();
  const guardianDialog = page.getByRole('dialog', { name: `作业成绩 · ${title}` });
  await expect(guardianDialog.getByRole('region', { name: '作业成绩列表，可横向滚动' })).toContainText('林小禾');
  await expect(guardianDialog.getByRole('region', { name: '作业成绩列表，可横向滚动' })).toContainText('88');
  await expect(guardianDialog.getByText('林小苗')).toHaveCount(0);
});