import { expect, test } from '@playwright/test';
import { chooseActor, seedIds, uniqueTitle } from './helpers';

// FR-15 browser acceptance through the real UI: the teacher pastes a roster
// for an assigned class, analyzes the preflight (which writes nothing), confirms
// with the returned preview hash, and reads the metadata-only job history.
test('teacher analyzes a pasted roster, confirms, and sees the job in history', async ({ page }) => {
  const names = [uniqueTitle('导入甲'), uniqueTitle('导入乙'), uniqueTitle('导入丙')];

  await chooseActor(page, 'teacher-a');
  await page.getByRole('button', { name: '名单导入', exact: true }).click();
  await expect(page.getByText('仅导入本班学生姓名，导入前必须分析并核对。', { exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: '第一步：选择班级并分析名单', exact: true })).toBeVisible();

  await page.getByLabel('任教班级', { exact: true }).selectOption(seedIds.classA);
  await page.getByLabel('学生名单', { exact: true }).fill(names.join('\n'));
  await page.getByRole('button', { name: '分析名单', exact: true }).click();
  await expect(page.getByText('将创建 3 条；同名跳过 0 条；错误行 0 条。', { exact: true })).toBeVisible();

  await page.getByRole('button', { name: '确认导入', exact: true }).click();
  await expect(page.getByText('已创建 3 条学生记录，跳过 0 条。', { exact: true })).toBeVisible();
  const historyRow = page.getByRole('row').filter({ hasText: '第 1 批' }).first();
  await expect(historyRow).toBeVisible();
  await expect(historyRow.getByText('一年级一班', { exact: true })).toBeVisible();
  await expect(historyRow.getByText('已完成', { exact: true })).toBeVisible();
});

test('duplicate lines are skipped with a per-line reason the teacher can reconcile', async ({ page }) => {
  const first = uniqueTitle('导入同名甲');
  const second = uniqueTitle('导入同名乙');

  await chooseActor(page, 'teacher-a');
  await page.getByRole('button', { name: '名单导入', exact: true }).click();
  await page.getByLabel('任教班级', { exact: true }).selectOption(seedIds.classA);
  await page.getByLabel('学生名单', { exact: true }).fill([first, second, first].join('\n'));
  await page.getByRole('button', { name: '分析名单', exact: true }).click();
  await expect(page.getByText('将创建 2 条；同名跳过 1 条；错误行 0 条。', { exact: true })).toBeVisible();
  await expect(page.getByText('第 3 行：同一批次存在同名行，保留首条', { exact: true })).toBeVisible();

  await page.getByRole('button', { name: '确认导入', exact: true }).click();
  await expect(page.getByText('已创建 2 条学生记录，跳过 1 条。', { exact: true })).toBeVisible();
  const historyRow = page.getByRole('row').filter({ hasText: '第 1 批' }).first();
  await expect(historyRow).toBeVisible();
  await expect(historyRow.getByText('已完成', { exact: true })).toBeVisible();
});

test('editing the roster after analysis is rejected with a re-analysis prompt', async ({ page }) => {
  const original = [uniqueTitle('导入预检甲'), uniqueTitle('导入预检乙')];

  await chooseActor(page, 'teacher-a');
  await page.getByRole('button', { name: '名单导入', exact: true }).click();
  await page.getByLabel('任教班级', { exact: true }).selectOption(seedIds.classA);
  await page.getByLabel('学生名单', { exact: true }).fill(original.join('\n'));
  await page.getByRole('button', { name: '分析名单', exact: true }).click();
  await expect(page.getByText('将创建 2 条；同名跳过 0 条；错误行 0 条。', { exact: true })).toBeVisible();

  await page.getByLabel('学生名单', { exact: true }).fill([...original, uniqueTitle('导入预检丙')].join('\n'));
  await expect(page.getByText('分析后名单或班级有改动，重新分析即可覆盖本次结果；确认导入已暂时不可用。', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '确认导入', exact: true })).toBeDisabled();

  await page.getByRole('button', { name: '分析名单', exact: true }).click();
  await expect(page.getByText('将创建 3 条；同名跳过 0 条；错误行 0 条。', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '确认导入', exact: true })).toBeEnabled();
});

test('guardians never see the import tab', async ({ page }) => {
  await chooseActor(page, 'guardian-a');
  await expect(page.getByRole('button', { name: '名单导入', exact: true })).toHaveCount(0);
});