import { expect, test } from '@playwright/test';
import { chooseActor } from './helpers';

// FR-13 through the real UI: answers must come with their cited source and
// version, or an explicit "无法确认" when no built-in entry supports the
// question. The feature is available to both teachers and guardians.
const boundary = '只依据内置制度条目回答，列出引用来源与版本；无依据时会说明无法确认，不替代学校正式通知。';

test('teacher asks about leave approval and sees the answer with its citation', async ({ page }) => {
  await chooseActor(page, 'teacher-a');
  await page.getByRole('button', { name: '制度问答', exact: true }).click();
  await expect(page.getByText(boundary, { exact: true })).toBeVisible();

  await page.getByLabel('问题（1-500 字）', { exact: true }).fill('请假审批需要多长时间？');
  await page.getByRole('button', { name: '查询制度', exact: true }).click();

  const result = page.getByRole('region', { name: '制度问答结果', exact: true });
  await expect(result.getByRole('heading', { name: '回答', exact: true })).toBeVisible();
  await expect(result.getByText('你问的是：请假审批需要多长时间？', { exact: true })).toBeVisible();
  await expect(result.getByText(/标准权限与延长权限各有时间上限/)).toBeVisible();
  await expect(result.getByRole('heading', { name: '引用来源', exact: true })).toBeVisible();
  await expect(result.getByText('请假审批规则', { exact: true })).toBeVisible();
  await expect(result.getByText('第 1 版', { exact: true })).toBeVisible();
});

test('guardian asking an unrelated question sees an explicit "无法确认" without citations', async ({ page }) => {
  await chooseActor(page, 'guardian-a');
  await page.getByRole('button', { name: '制度问答', exact: true }).click();
  await expect(page.getByText(boundary, { exact: true })).toBeVisible();

  await page.getByLabel('问题（1-500 字）', { exact: true }).fill('明天适合穿什么颜色的衣服？');
  await page.getByRole('button', { name: '查询制度', exact: true }).click();

  const result = page.getByRole('region', { name: '制度问答结果', exact: true });
  await expect(result.getByRole('heading', { name: '无法确认', exact: true })).toBeVisible();
  await expect(result.getByText(/找不到能支持回答的依据/)).toBeVisible();
  await expect(result.getByRole('heading', { name: '引用来源', exact: true })).toHaveCount(0);
});

test('an empty question shows an inline alert and keeps focus in the input', async ({ page }) => {
  await chooseActor(page, 'guardian-a');
  await page.getByRole('button', { name: '制度问答', exact: true }).click();
  await page.getByRole('button', { name: '查询制度', exact: true }).click();
  const input = page.getByLabel('问题（1-500 字）', { exact: true });
  await expect(page.getByRole('alert').filter({ hasText: '请填写问题' })).toBeVisible();
  await expect(input).toBeFocused();
  await expect(input).toHaveAttribute('aria-invalid', 'true');
});

test('a switched-off assistant explains that other functions still work', async ({ page }) => {
  await page.route('**/v1/assistant/queries', route => route.fulfill({
    status: 404,
    contentType: 'application/json',
    body: JSON.stringify({ code: 'NOT_FOUND', message: '对象不可见或当前无权访问', requestId: 'e2e-assistant-off' }),
  }));
  await chooseActor(page, 'guardian-a');
  await page.getByRole('button', { name: '制度问答', exact: true }).click();
  await page.getByLabel('问题（1-500 字）', { exact: true }).fill('请假审批需要多长时间？');
  await page.getByRole('button', { name: '查询制度', exact: true }).click();
  await expect(page.getByRole('heading', { name: '该功能当前未启用，不影响其他功能使用', exact: true })).toBeVisible();
});