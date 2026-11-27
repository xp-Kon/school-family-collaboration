import { expect, test } from '@playwright/test';
import { chooseActor, createDraftThroughUi, openNotification, publishedFixture, uniqueTitle } from './helpers';

// FR-03 through the real UI: teacher and receiving guardian exchange append-only
// messages on a published notice. The panel states that the thread is a record
// only and exposes no edit, delete or withdraw entry for a message.
const recordNote = '讨论只作记录，不构成事实认定、承诺或审批结果';

test('teacher posts in the discussion and the guardian reads it, with no edit or delete entry', async ({ page, browser }) => {
  const title = uniqueTitle('事项讨论教师发起');
  await publishedFixture(browser, title);
  const message = uniqueTitle('教师留言-请提前查看周五安排');

  await chooseActor(page, 'teacher-a');
  await openNotification(page, title);
  const thread = page.getByRole('region', { name: '讨论记录', exact: true });
  await expect(thread.getByText(recordNote)).toBeVisible();
  await expect(thread.getByRole('list', { name: '讨论留言，按时间先后排列' }).getByRole('button', { name: /编辑|删除/ })).toHaveCount(0);
  await page.getByLabel('讨论留言（1-2000 字）', { exact: true }).fill(message);
  await page.getByRole('button', { name: '发送讨论留言', exact: true }).click();
  await expect(thread.getByText(message, { exact: true })).toBeVisible();
  await expect(thread.getByText('陈老师', { exact: true })).toBeVisible();
  await expect(thread.locator('time')).toHaveCount(1);

  await chooseActor(page, 'guardian-a');
  await openNotification(page, title);
  const guardianThread = page.getByRole('region', { name: '讨论记录', exact: true });
  await expect(guardianThread.getByText(message, { exact: true })).toBeVisible();
  await expect(guardianThread.getByText('陈老师', { exact: true })).toBeVisible();
  await expect(guardianThread.getByRole('list', { name: '讨论留言，按时间先后排列' }).getByRole('button', { name: /编辑|删除/ })).toHaveCount(0);
});

test('guardian replies in the discussion and the teacher reads it, with no edit or delete entry', async ({ page, browser }) => {
  const title = uniqueTitle('事项讨论家长回复');
  await publishedFixture(browser, title);
  const message = uniqueTitle('家长留言-已了解并会按时准备');

  await chooseActor(page, 'guardian-a');
  await openNotification(page, title);
  const thread = page.getByRole('region', { name: '讨论记录', exact: true });
  await page.getByLabel('讨论留言（1-2000 字）', { exact: true }).fill(message);
  await page.getByRole('button', { name: '发送讨论留言', exact: true }).click();
  await expect(thread.getByText(message, { exact: true })).toBeVisible();
  await expect(thread.getByText('林家长', { exact: true })).toBeVisible();

  await chooseActor(page, 'teacher-a');
  await openNotification(page, title);
  const teacherThread = page.getByRole('region', { name: '讨论记录', exact: true });
  await expect(teacherThread.getByText(message, { exact: true })).toBeVisible();
  await expect(teacherThread.getByText('林家长', { exact: true })).toBeVisible();
  await expect(teacherThread.getByRole('list', { name: '讨论留言，按时间先后排列' }).getByRole('button', { name: /编辑|删除|撤回/ })).toHaveCount(0);
});

test('teacher sees an unpublished notice discussion as read-only history', async ({ page }) => {
  const title = uniqueTitle('事项讨论草稿只读');
  await chooseActor(page, 'teacher-a');
  await createDraftThroughUi(page, title, '这则草稿用于核对未发布时的讨论规则。');
  const thread = page.getByRole('region', { name: '讨论记录', exact: true });
  await expect(thread.getByText(/暂不接受新留言/)).toBeVisible();
  await expect(thread.getByText('还没有讨论记录。', { exact: true })).toBeVisible();
  await expect(page.getByLabel('讨论留言（1-2000 字）', { exact: true })).toHaveCount(0);
});