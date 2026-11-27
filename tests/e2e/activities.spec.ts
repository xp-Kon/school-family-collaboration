import { expect, test } from '@playwright/test';
import { chooseActor, uniqueTitle } from './helpers';

// FR-08 through the real UI: the owning teacher creates an activity, hands it
// over, and the new owner manages it. Signup capacity is enforced by the
// server; the page reports the confirmed seat or the waitlist position.
test('teacher creates an activity, sees signup counts and hands over ownership', async ({ page }) => {
  const title = uniqueTitle('教师创建活动');
  await chooseActor(page, 'teacher-a');
  await page.getByRole('button', { name: '活动与课后服务', exact: true }).click();
  await page.getByLabel('活动名称', { exact: true }).fill(title);
  await page.getByLabel('活动类型', { exact: true }).selectOption('after_school');
  await page.getByLabel('名额', { exact: true }).fill('5');
  await page.getByLabel('活动说明（可选）', { exact: true }).fill('合成E2E-课后服务说明');
  await page.getByRole('button', { name: '创建活动', exact: true }).click();
  const row = page.getByRole('row', { name: new RegExp(title) });
  await expect(row).toBeVisible();
  await expect(row.getByText('0/5', { exact: true })).toBeVisible();
  await expect(row.getByText('候补 0 人', { exact: true })).toBeVisible();
  await expect(row.getByText('报名中', { exact: true })).toBeVisible();

  await row.getByRole('button', { name: '移交负责人', exact: true }).click();
  await page.getByLabel('新负责人', { exact: true }).selectOption({ label: '许老师' });
  await page.getByRole('button', { name: '确认移交', exact: true }).click();
  await expect(page.getByText('活动负责人已移交。', { exact: true })).toBeVisible();
  await expect(row.getByText('许老师', { exact: true })).toBeVisible();

  await chooseActor(page, 'teacher-a2');
  await page.getByRole('button', { name: '活动与课后服务', exact: true }).click();
  const owned = page.getByRole('row', { name: new RegExp(title) });
  await owned.getByRole('button', { name: '关闭报名', exact: true }).click();
  await expect(page.getByText('报名已关闭，已有报名保持不变。', { exact: true })).toBeVisible();
  await expect(owned.getByText('已关闭报名', { exact: true })).toBeVisible();
});

test('guardian sees confirmed or waitlist position and cancellation promotes the waitlisted child', async ({ page }) => {
  const title = uniqueTitle('候补递补');
  await chooseActor(page, 'teacher-a');
  await page.getByRole('button', { name: '活动与课后服务', exact: true }).click();
  await page.getByLabel('活动名称', { exact: true }).fill(title);
  await page.getByLabel('活动类型', { exact: true }).selectOption('sports');
  await page.getByLabel('名额', { exact: true }).fill('1');
  await page.getByRole('button', { name: '创建活动', exact: true }).click();
  const teacherRow = page.getByRole('row', { name: new RegExp(title) });
  await expect(teacherRow.getByText('0/1', { exact: true })).toBeVisible();

  await chooseActor(page, 'guardian-a');
  await page.getByRole('button', { name: '活动与课后服务', exact: true }).click();
  const row = page.getByRole('row', { name: new RegExp(title) });
  await row.getByLabel('选择孩子', { exact: true }).selectOption({ label: '林小禾' });
  await row.getByRole('button', { name: '报名', exact: true }).click();
  await expect(page.getByText('林小禾报名已确认。', { exact: true })).toBeVisible();
  await expect(row.getByText('1/1', { exact: true })).toBeVisible();
  await expect(row.getByText(/已确认/)).toBeVisible();

  await row.getByLabel('选择孩子', { exact: true }).selectOption({ label: '林小苗' });
  await row.getByRole('button', { name: '报名', exact: true }).click();
  await expect(row.getByText(/候补第 2 位/)).toBeVisible();
  await expect(row.getByText('候补 1 人', { exact: true })).toBeVisible();
  await expect(row.getByText('1/1', { exact: true })).toBeVisible();

  await row.getByRole('button', { name: '取消报名：林小禾', exact: true }).click();
  await expect(page.getByText('已取消报名，已递补一名候补孩子。', { exact: true })).toBeVisible();
  await expect(row.getByText('候补 0 人', { exact: true })).toBeVisible();
  await expect(row.getByText(/已确认/)).toBeVisible();
  await expect(row.getByText('已取消：林小禾', { exact: true })).toBeVisible();

  await row.getByRole('button', { name: '取消报名：林小苗', exact: true }).click();
  await expect(page.getByText('已取消报名。', { exact: true })).toBeVisible();
  await expect(row.getByText('0/1', { exact: true })).toBeVisible();
  await expect(row.getByText('尚未报名', { exact: true })).toBeVisible();
});