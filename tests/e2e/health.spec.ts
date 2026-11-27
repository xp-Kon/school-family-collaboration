import { expect, test, type Page } from '@playwright/test';
import { chooseActor, seedIds, uniqueTitle } from './helpers';

// FR-09 through the real UI: a teacher records a minimal health-and-life
// handover item for a student in a taught class, the guardian of that student
// reads it but cannot change it, and only the recording teacher can update or
// close it. Visibility is limited to the author, the student's guardians and
// the current class teachers; the page says so explicitly.
const visibilityNote = '仅记录者、该学生监护人与现任班教师可见，其他教师不可见；不含诊疗原文。';

async function openHealthTab(page: Page) {
  const tab = page.getByRole('button', { name: '健康与生活', exact: true });
  await tab.click();
  await expect(tab).toHaveAttribute('aria-current', 'page');
  await expect(page.getByRole('heading', { name: '记录列表', exact: true })).toBeVisible();
  await expect(page.getByText(visibilityNote).first()).toBeVisible();
}

async function createRecord(page: Page, summary: string, detail: string): Promise<void> {
  const form = page.getByRole('form', { name: '创建健康记录', exact: true });
  await form.getByLabel('任教班级', { exact: true }).selectOption(seedIds.classA);
  await form.getByLabel('学生', { exact: true }).selectOption(seedIds.studentA);
  await form.getByLabel('记录类型', { exact: true }).selectOption('meal');
  await form.getByLabel('摘要（必填，最多 500 字）', { exact: true }).fill(summary);
  await form.getByLabel('补充说明（可选，最多 1000 字）', { exact: true }).fill(detail);
  await form.getByRole('button', { name: '创建记录', exact: true }).click();
  await expect(page.getByText(/记录已创建/)).toBeVisible();
  await expect(page.getByRole('row', { name: new RegExp(summary) })).toBeVisible();
}

test('teacher creates a health-and-life record for a taught-class student and sees the detail', async ({ page }) => {
  const summary = uniqueTitle('餐食交接');
  const detail = '合成E2E-午餐需单独留餐，交接给值班老师。';
  await chooseActor(page, 'teacher-a');
  await openHealthTab(page);
  await createRecord(page, summary, detail);

  const row = page.getByRole('row', { name: new RegExp(summary) });
  await expect(row.getByText('林小禾', { exact: true })).toBeVisible();
  await expect(row.getByText('餐食需求', { exact: true })).toBeVisible();
  await expect(row.getByText('进行中', { exact: true })).toBeVisible();
  await expect(row.getByText('第 1 版', { exact: true })).toBeVisible();

  await row.getByRole('button', { name: '查看详情', exact: true }).click();
  const detailDialog = page.getByRole('dialog', { name: '健康与生活记录详情', exact: true });
  await expect(detailDialog.getByRole('heading', { name: summary, exact: true })).toBeVisible();
  await expect(detailDialog.locator('p.d3-text')).toHaveText(detail);
  await expect(detailDialog.getByText(visibilityNote, { exact: true })).toBeVisible();
  await expect(detailDialog.getByLabel('摘要（最多 500 字）', { exact: true })).toHaveValue(summary);
});

test('guardian sees the own child record read-only and cannot create or close records', async ({ page }) => {
  const summary = uniqueTitle('监护人查看');
  await chooseActor(page, 'teacher-a');
  await openHealthTab(page);
  await createRecord(page, summary, '合成E2E-校车交接说明。');

  await chooseActor(page, 'guardian-a');
  await openHealthTab(page);
  await expect(page.getByRole('form', { name: '创建健康记录', exact: true })).toHaveCount(0);

  const row = page.getByRole('row', { name: new RegExp(summary) });
  await expect(row).toBeVisible();
  await expect(row.getByText('林小禾', { exact: true })).toBeVisible();
  await expect(row.getByText('第 1 版', { exact: true })).toBeVisible();

  await row.getByRole('button', { name: '查看详情', exact: true }).click();
  const detailDialog = page.getByRole('dialog', { name: '健康与生活记录详情', exact: true });
  await expect(detailDialog.getByRole('heading', { name: summary, exact: true })).toBeVisible();
  await expect(detailDialog.getByText(visibilityNote, { exact: true })).toBeVisible();
  await expect(detailDialog.getByRole('form', { name: '更新健康记录', exact: true })).toHaveCount(0);
  await expect(detailDialog.getByRole('button', { name: '结束记录', exact: true })).toHaveCount(0);
  await expect(detailDialog.getByText('你可以查看记录，但不能修改或结束记录。', { exact: true })).toBeVisible();
});

test('teacher updates the record version and then closes it', async ({ page }) => {
  const summary = uniqueTitle('记录结束');
  const updated = `${summary}-更新`;
  await chooseActor(page, 'teacher-a');
  await openHealthTab(page);
  await createRecord(page, summary, '合成E2E-初始补充说明。');

  const row = page.getByRole('row', { name: new RegExp(summary) });
  await row.getByRole('button', { name: '查看详情', exact: true }).click();
  const detailDialog = page.getByRole('dialog', { name: '健康与生活记录详情', exact: true });
  const editForm = detailDialog.getByRole('form', { name: '更新健康记录', exact: true });
  await editForm.getByLabel('摘要（最多 500 字）', { exact: true }).fill(updated);
  await editForm.getByLabel('补充说明（最多 1000 字）', { exact: true }).fill('合成E2E-更新后的交接说明。');
  await editForm.getByRole('button', { name: '保存更新', exact: true }).click();
  await expect(page.getByText('记录已更新，版本号已递增。', { exact: true })).toBeVisible();
  await expect(detailDialog.getByRole('heading', { name: updated, exact: true })).toBeVisible();
  const updatedRow = page.getByRole('row', { name: new RegExp(updated) });
  await expect(updatedRow.getByText('第 2 版', { exact: true })).toBeVisible();

  await detailDialog.getByRole('button', { name: '结束记录', exact: true }).click();
  await expect(page.getByText('记录已结束，内容仍按原可见范围保留。', { exact: true })).toBeVisible();
  await expect(updatedRow.getByText('已结束', { exact: true })).toBeVisible();
  await expect(detailDialog.getByText('第 3 版', { exact: true })).toBeVisible();
  await expect(detailDialog.getByRole('button', { name: '结束记录', exact: true })).toHaveCount(0);
  await expect(detailDialog.getByRole('button', { name: '保存更新', exact: true })).toHaveCount(0);
  await detailDialog.getByRole('button', { name: '关闭弹框', exact: true }).click();
  await expect(detailDialog).toHaveCount(0);
});