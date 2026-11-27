import { expect, test, type Page } from '@playwright/test';
import { chooseActor, uniqueTitle } from './helpers';

// FR-14 through the real UI: the processing register is recorded by one teacher
// and readable by every teacher of the school; a guardian registers and
// withdraws their own consent (with the receipt-is-not-consent statement); a
// teacher defines a retention policy whose versions every member can read, with
// the explicit "no automatic deletion" statement.
async function openLedger(page: Page) {
  await page.getByRole('button', { name: '隐私与记录', exact: true }).click();
  await expect(page.getByRole('heading', { name: '保留策略', exact: true })).toBeVisible();
}

test('teacher records a processing activity, another teacher reads it, and retirement only changes status', async ({ page }) => {
  const code = uniqueTitle('处理代码');
  const purpose = uniqueTitle('到离校核对目的');
  const basis = '合成E2E-校规与法定职责';
  const noticeVersion = uniqueTitle('告知版本');
  const scope = '本校在读学生（仅合成数据）';

  await chooseActor(page, 'teacher-a');
  await openLedger(page);
  const form = page.getByRole('form', { name: '登记处理活动', exact: true });
  await form.getByLabel('处理代码', { exact: true }).fill(code);
  await form.getByLabel('告知版本', { exact: true }).fill(noticeVersion);
  await form.getByLabel('处理目的', { exact: true }).fill(purpose);
  await form.getByLabel('合法性依据', { exact: true }).fill(basis);
  await form.getByLabel('处理范围', { exact: true }).fill(scope);
  await form.getByLabel(/信息类别/).fill('到离校时间, 请假事由');
  await form.getByRole('button', { name: '登记处理活动', exact: true }).click();
  await expect(page.getByText('处理活动已登记。台账对本校全体教师可见；退休是登记新状态，不删除既有记录。', { exact: true })).toBeVisible();

  const row = page.getByRole('row').filter({ hasText: code });
  await expect(row).toBeVisible();
  await expect(row.getByText(purpose, { exact: true })).toBeVisible();
  await expect(row.getByText(basis, { exact: true })).toBeVisible();
  await expect(row.getByText('到离校时间、请假事由', { exact: true })).toBeVisible();
  await expect(row.getByText(noticeVersion, { exact: true })).toBeVisible();
  await expect(row.getByText(scope, { exact: true })).toBeVisible();
  await expect(row.getByText('生效中', { exact: true })).toBeVisible();
  await expect(row.getByText('第 1 版', { exact: true })).toBeVisible();

  await chooseActor(page, 'teacher-a2');
  await openLedger(page);
  const shared = page.getByRole('row').filter({ hasText: code });
  await expect(shared).toBeVisible();
  await expect(shared.getByText(purpose, { exact: true })).toBeVisible();
  await shared.getByRole('button', { name: '登记退休', exact: true }).click();
  await shared.getByRole('button', { name: '确认登记退休', exact: true }).click();
  await expect(page.getByText('处理活动已登记退休。既有记录保留，不删除历史。', { exact: true })).toBeVisible();
  const retired = page.getByRole('row').filter({ hasText: code });
  await expect(retired.getByText('已退休', { exact: true })).toBeVisible();
  await expect(retired.getByText('第 2 版', { exact: true })).toBeVisible();
  await expect(retired.getByText('无可用操作', { exact: true })).toBeVisible();
  await expect(retired.getByText(purpose, { exact: true })).toBeVisible();
});

test('guardian registers own consent, another guardian cannot see it, and withdrawal changes the status', async ({ page }) => {
  const code = uniqueTitle('同意代码');
  const purpose = uniqueTitle('照片展示目的');
  const noticeVersion = uniqueTitle('同意告知版本');
  const statement = '业务回执不等于同意；撤回后相应处理停止，但已发生的记录不删除。';

  await chooseActor(page, 'guardian-a');
  await openLedger(page);
  await expect(page.getByText(statement, { exact: true })).toBeVisible();
  const form = page.getByRole('form', { name: '登记同意', exact: true });
  await form.getByLabel('处理代码', { exact: true }).fill(code);
  await form.getByLabel('告知版本', { exact: true }).fill(noticeVersion);
  await form.getByLabel('处理目的', { exact: true }).fill(purpose);
  await form.getByRole('button', { name: '登记同意', exact: true }).click();
  await expect(page.getByText('同意已登记。业务回执不等于同意；撤回后相应处理停止，但已发生的记录不删除。', { exact: true })).toBeVisible();

  const row = page.getByRole('row').filter({ hasText: code });
  await expect(row).toBeVisible();
  await expect(row.getByText(purpose, { exact: true })).toBeVisible();
  await expect(row.getByText(noticeVersion, { exact: true })).toBeVisible();
  await expect(row.getByText('生效中', { exact: true })).toBeVisible();

  await chooseActor(page, 'guardian-a2');
  await openLedger(page);
  await expect(page.getByText(statement, { exact: true })).toBeVisible();
  await expect(page.getByText(code)).toHaveCount(0);

  await chooseActor(page, 'guardian-a');
  await openLedger(page);
  const own = page.getByRole('row').filter({ hasText: code });
  await own.getByRole('button', { name: '撤回同意', exact: true }).click();
  await own.getByRole('button', { name: '确认撤回同意', exact: true }).click();
  await expect(page.getByText('同意已撤回；撤回后相应处理停止，但已发生的记录不删除。', { exact: true })).toBeVisible();
  const withdrawn = page.getByRole('row').filter({ hasText: code });
  await expect(withdrawn.getByText('已撤回', { exact: true })).toBeVisible();
  await expect(withdrawn.getByText('第 2 版', { exact: true })).toBeVisible();
  await expect(withdrawn.getByText(purpose, { exact: true })).toBeVisible();
  await expect(page.getByText(statement, { exact: true })).toBeVisible();
});

test('teacher defines a retention policy with version history and the guardian reads it with the no-deletion statement', async ({ page }) => {
  const category = uniqueTitle('保留类别');
  const firstBasis = '合成E2E-校务档案管理办法';
  const secondBasis = '合成E2E-修订后的档案办法';
  const statement = '仅登记策略，系统当前不自动删除数据。';

  await chooseActor(page, 'teacher-a');
  await openLedger(page);
  await expect(page.getByText(statement, { exact: true })).toBeVisible();
  const form = page.getByRole('form', { name: '定义保留策略', exact: true });
  await form.getByLabel('数据类别', { exact: true }).fill(category);
  await form.getByLabel(/保留天数/).fill('365');
  await form.getByLabel('保留依据', { exact: true }).fill(firstBasis);
  await form.getByRole('button', { name: '登记保留策略', exact: true }).click();
  await expect(page.getByText('保留策略已登记。仅登记策略，系统当前不自动删除数据。', { exact: true })).toBeVisible();
  let row = page.getByRole('row').filter({ hasText: category });
  await expect(row.getByText('365 天', { exact: true })).toBeVisible();
  await expect(row.getByText('第 1 版', { exact: true })).toBeVisible();
  await expect(row.getByText('无早期版本', { exact: true })).toBeVisible();

  await form.getByLabel('数据类别', { exact: true }).fill(category);
  await form.getByLabel(/保留天数/).fill('730');
  await form.getByLabel('保留依据', { exact: true }).fill(secondBasis);
  await form.getByRole('button', { name: '登记保留策略', exact: true }).click();
  row = page.getByRole('row').filter({ hasText: category });
  await expect(row.getByText('730 天', { exact: true })).toBeVisible();
  await expect(row.getByText('第 2 版', { exact: true })).toBeVisible();
  await expect(row.getByText(secondBasis, { exact: true })).toBeVisible();
  await expect(row.getByText(`第 1 版 · 365 天 · ${firstBasis}`, { exact: true })).toBeVisible();

  await chooseActor(page, 'guardian-a');
  await openLedger(page);
  await expect(page.getByText(statement, { exact: true })).toBeVisible();
  await expect(page.getByRole('form', { name: '定义保留策略', exact: true })).toHaveCount(0);
  const visible = page.getByRole('row').filter({ hasText: category });
  await expect(visible).toBeVisible();
  await expect(visible.getByText('730 天', { exact: true })).toBeVisible();
  await expect(visible.getByText('第 2 版', { exact: true })).toBeVisible();
  await expect(visible.getByText(`第 1 版 · 365 天 · ${firstBasis}`, { exact: true })).toBeVisible();
});