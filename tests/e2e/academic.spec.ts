import { expect, test, type Page } from '@playwright/test';
import type { AcademicTermView, Session } from '../../packages/contracts/src/index';
import { apiPost, chooseActor, seedIds, uniqueTitle } from './helpers';

const termsPath = `/v1/schools/${seedIds.schoolA}/academic-terms`;

async function createTermFixture(page: Page, session: Session, name: string, startsOn: string, endsOn: string) {
  return apiPost<AcademicTermView>(page.request, session, termsPath, { name, startsOn, endsOn });
}

// FR-01 browser acceptance through the real UI: a teacher creates a term and
// sees it in the calendar list; groups are created inside an active term and
// the roster count follows the server result; overlapping terms are refused
// with an everyday-language prompt instead of a silent failure.
test('teacher creates a term and sees it in the term list', async ({ page }) => {
  const name = uniqueTitle('学期');
  await chooseActor(page, 'teacher-a');
  const academicTab = page.getByRole('button', { name: '学期与教学班', exact: true });
  await academicTab.click();
  await expect(academicTab).toHaveAttribute('aria-current', 'page');
  await expect(page.getByRole('heading', { name: '本校学期', exact: true })).toBeVisible();
  await expect(page.getByText('学期用于组织走班教学；学期从开始日期当天起算，到结束日期当天开始前结束，所以结束日可以与下一学期开始日相同，但同一学校的学期之间不能有任何重叠。归档只改变状态，不删除历史。', { exact: false })).toBeVisible();

  await page.getByLabel('学期名称', { exact: true }).fill(name);
  await page.getByLabel('开始日期', { exact: true }).fill('2099-09-01');
  await page.getByLabel('结束日期', { exact: true }).fill('2100-01-20');
  await page.getByRole('button', { name: '创建学期', exact: true }).click();

  const row = page.getByRole('row').filter({ hasText: name });
  await expect(row).toBeVisible();
  await expect(row.getByText('2099/9/1 至 2100/1/20', { exact: true })).toBeVisible();
  await expect(row.getByText('进行中', { exact: true })).toBeVisible();
});

test('overlapping term is rejected with a prompt the teacher can act on', async ({ page }) => {
  const session = await chooseActor(page, 'teacher-a');
  await createTermFixture(page, session, uniqueTitle('基准学期'), '2098-02-01', '2098-07-01');
  await page.getByRole('button', { name: '学期与教学班', exact: true }).click();

  await page.getByLabel('学期名称', { exact: true }).fill(uniqueTitle('重叠学期'));
  await page.getByLabel('开始日期', { exact: true }).fill('2098-06-01');
  await page.getByLabel('结束日期', { exact: true }).fill('2098-09-01');
  await page.getByRole('button', { name: '创建学期', exact: true }).click();

  const conflict = page.getByRole('alert').filter({ hasText: '该学期与已有学期的时间重叠，系统已拒绝。' });
  await expect(conflict).toBeVisible();
  await expect(conflict).toContainText('结束日可以与下一学期开始日相同，但学期之间不能有任何重叠；请调整日期后重新提交。');
});

test('teacher creates a teaching group and manages the roster in batches', async ({ page }) => {
  const session = await chooseActor(page, 'teacher-a');
  const term = await createTermFixture(page, session, uniqueTitle('走班学期'), '2096-02-01', '2096-07-01');
  const groupName = uniqueTitle('教学班');

  await page.getByRole('button', { name: '学期与教学班', exact: true }).click();
  await page.getByLabel('所属学期', { exact: true }).selectOption(term.id);
  await page.getByLabel('教学班名称', { exact: true }).fill(groupName);
  await page.getByLabel('科目', { exact: true }).fill('数学');
  await page.getByRole('button', { name: '创建教学班', exact: true }).click();

  const row = page.getByRole('row').filter({ hasText: groupName });
  await expect(row).toBeVisible();
  await expect(row.getByText('共 0 人', { exact: true })).toBeVisible();

  await page.getByRole('button', { name: `管理成员：${groupName}`, exact: true }).click();
  const memberDialog = page.getByRole('dialog', { name: '教学班成员管理', exact: true });
  await expect(memberDialog.getByRole('heading', { name: '当前成员：0 人', exact: true })).toBeVisible();
  await memberDialog.getByRole('checkbox', { name: /林小禾/ }).check();
  await memberDialog.getByRole('checkbox', { name: /林小苗/ }).check();
  await memberDialog.getByRole('button', { name: '添加成员', exact: true }).click();
  await expect(memberDialog.getByText('添加完成：当前成员 2 人。', { exact: false })).toBeVisible();
  await expect(memberDialog.getByRole('heading', { name: '当前成员：2 人', exact: true })).toBeVisible();
  await expect(row.getByText('共 2 人', { exact: true })).toBeVisible();
  await expect(page.getByText('林小禾', { exact: false }).first()).toBeVisible();

  await memberDialog.getByRole('checkbox', { name: /林小禾/ }).check();
  await memberDialog.getByRole('button', { name: '批量移除选中成员', exact: true }).click();
  await memberDialog.getByRole('button', { name: '确认移除 1 名学生', exact: true }).click();
  await expect(memberDialog.getByText('移除完成：当前成员 1 人。', { exact: false })).toBeVisible();
  await expect(memberDialog.getByRole('heading', { name: '当前成员：1 人', exact: true })).toBeVisible();
  await expect(row.getByText('共 1 人', { exact: true })).toBeVisible();

  await memberDialog.getByRole('button', { name: '关闭弹框', exact: true }).click();
  await expect(memberDialog).toHaveCount(0);
});