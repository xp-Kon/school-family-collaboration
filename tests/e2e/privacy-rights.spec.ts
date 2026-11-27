import { expect, test } from '@playwright/test';
import { chooseActor, openWorkspaceNav, uniqueTitle } from './helpers';
import { assertNoHorizontalOverflow } from './d3-helpers';

// UC-06 closed loop through the real UI: guardian submits, the authorized
// teacher resolves every scope checklist item, fulfillment becomes visible to
// the requester with the recorded retention basis. The platform only claims
// completion the checklist evidences.
test('guardian submits, teacher resolves the checklist, requester sees the honest outcome', async ({ page }) => {
  const details = uniqueTitle('权利闭环申请说明');
  await chooseActor(page, 'guardian-a');
  await page.getByRole('button', { name: '隐私申请', exact: true }).click();
  await page.getByLabel('关联孩子', { exact: true }).selectOption({ label: '林小禾 · 一年级一班' });
  await page.getByLabel('申请类型', { exact: true }).selectOption('access');
  await page.getByLabel('申请说明', { exact: true }).fill(details);
  await page.getByRole('button', { name: '提交申请', exact: true }).click();
  await expect(page.getByText('申请已受理', { exact: true })).toBeVisible();
  await expect(page.getByText('已进入处理流程；受理本身不等于数据已提供、更正或删除。', { exact: true })).toBeVisible();
  await expect(page.getByRole('row', { name: /林小禾/ }).filter({ hasText: '查阅' }).getByText('尚未开始处理')).toBeVisible();

  await chooseActor(page, 'teacher-a');
  await page.getByRole('button', { name: '信息权利处理', exact: true }).click();
  const row = page.getByRole('row', { name: /林家长/ }).filter({ hasText: '查阅' }).filter({ hasText: '已受理' });
  await expect(row).toBeVisible();
  await row.getByRole('button', { name: '打开处理表单' }).click();
  await expect(page.getByRole('dialog', { name: /^处理 查阅申请/ })).toBeVisible();
  await expect(page.getByText(`申请说明：${details}`)).toBeVisible();
  await page.getByRole('textbox', { name: '复核备注（可选）' }).fill('合成E2E-复核备注');
  await page.getByRole('button', { name: '开始复核' }).click();
  await expect(page.getByText(/处理中 · 版本/)).toBeVisible();

  const item = (label: string) => page.getByRole('listitem').filter({ hasText: label });
  for (const label of ['在线业务数据', '派生视图、索引、缓存与导出', '备份恢复后的再处理措施']) {
    await expect(item(label).getByRole('radio', { name: '已完成' })).toBeChecked();
    await item(label).getByRole('button', { name: '记录', exact: true }).click();
    await expect(item(label).getByText('已完成', { exact: true })).toBeVisible();
  }
  await item('AI 派生记录').getByRole('radio', { name: '依法保留' }).check();
  await item('AI 派生记录').getByLabel('保留依据').fill('合成E2E-依法留存类别与依据');
  await item('AI 派生记录').getByRole('button', { name: '记录', exact: true }).click();
  await expect(item('AI 派生记录').getByText('依法保留（合成E2E-依法留存类别与依据）')).toBeVisible();
  await expect(page.getByRole('button', { name: '办结', exact: true })).toBeEnabled();
  await page.getByRole('button', { name: '办结', exact: true }).click();
  await page.getByRole('button', { name: '办结', exact: true }).click();
  await expect(page.getByRole('row', { name: /林家长/ }).filter({ hasText: '已办结' })).toBeVisible();

  await chooseActor(page, 'guardian-a');
  await page.getByRole('button', { name: '隐私申请', exact: true }).click();
  const outcome = page.getByRole('row', { name: /林小禾/ }).filter({ hasText: '查阅' });
  await expect(outcome.filter({ hasText: '已办结' })).toBeVisible();
  await expect(outcome.getByText('合成E2E-依法留存类别与依据')).toBeVisible();
});

test('390px: privacy handling list and processing form do not overflow horizontally', async ({ page }) => {
  const details = uniqueTitle('移动端隐私处理说明');
  await chooseActor(page, 'guardian-a');
  await page.getByRole('button', { name: '隐私申请', exact: true }).click();
  await page.getByLabel('关联孩子', { exact: true }).selectOption({ label: '林小禾 · 一年级一班' });
  await page.getByLabel('申请类型', { exact: true }).selectOption('access');
  await page.getByLabel('申请说明', { exact: true }).fill(details);
  await page.getByRole('button', { name: '提交申请', exact: true }).click();
  await expect(page.getByText('申请已受理', { exact: true })).toBeVisible();

  await page.setViewportSize({ width: 390, height: 844 });
  await chooseActor(page, 'teacher-a');
  await openWorkspaceNav(page);
  await page.getByRole('button', { name: '信息权利处理', exact: true }).click();
  await assertNoHorizontalOverflow(page);
  const open = page.getByRole('button', { name: '打开处理表单' }).first();
  await open.scrollIntoViewIfNeeded();
  await expect(open).toBeInViewport();
  await open.click();
  await expect(page.getByText(/^申请说明：/)).toBeVisible();
  await assertNoHorizontalOverflow(page);
});

test('390px: support plan creation form does not overflow horizontally', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await chooseActor(page, 'teacher-a');
  await openWorkspaceNav(page);
  await page.getByRole('button', { name: '支持计划', exact: true }).click();
  const create = page.getByRole('button', { name: '创建支持计划', exact: true }).first();
  await expect(create).toBeEnabled();
  await create.click();
  const createDialog = page.getByRole('dialog', { name: '创建支持计划', exact: true });
  await expect(createDialog).toBeVisible();
  await expect(page.getByRole('heading', { name: '创建支持计划', level: 2 })).toBeVisible();
  await assertNoHorizontalOverflow(page);
  const submit = createDialog.getByRole('button', { name: '创建支持计划', exact: true });
  await submit.scrollIntoViewIfNeeded();
  await expect(submit).toBeInViewport();
  const cancel = createDialog.getByRole('button', { name: '取消创建', exact: true });
  await expect(cancel).toBeVisible();
  await cancel.click();
  await expect(createDialog).toHaveCount(0);
});
