import { expect, test } from '@playwright/test';
import type { NotificationView } from '../../packages/contracts/src';
import { apiPost, chooseActor, notificationsPath, openNotification, seedIds, uniqueTitle } from './helpers';

test('guardian saves reminder preferences and sees the quiet-window state', async ({ page }) => {
  await chooseActor(page, 'guardian-a');
  await page.getByRole('button', { name: '通知协作', exact: true }).click();
  const preferences = page.getByRole('region', { name: '提醒偏好', exact: true });
  await expect(preferences).toBeVisible();
  await preferences.getByLabel('提醒提前天数', { exact: true }).selectOption('7');
  await preferences.getByLabel('静默开始时间', { exact: true }).fill('00:00');
  await preferences.getByLabel('静默结束时间', { exact: true }).fill('23:59');
  await preferences.getByRole('button', { name: '保存提醒偏好', exact: true }).click();
  await expect(page.getByText('提醒偏好已保存：类型与渠道偏好只影响模拟派发队列，不改变查阅、回执或行动义务。', { exact: true })).toBeVisible();
  await expect(preferences.getByText(/当前处于静默时段/)).toBeVisible();
});

test('teacher uploads a draft attachment and the published guardian downloads it', async ({ page }) => {
  const session = await chooseActor(page, 'teacher-a');
  const title = uniqueTitle('附件通知');
  const filename = uniqueTitle('发布前材料') + '.pdf';
  const draft = await apiPost<NotificationView>(page.request, session, notificationsPath, {
    title, body: '仅用于验证附件上传与下载的合成正文。', kind: 'information', classId: seedIds.classA, dueAt: null,
  });
  await openNotification(page, title);
  const section = page.getByRole('region', { name: '附件', exact: true });
  await expect(section.getByText(/附件只在草稿阶段/)).toBeVisible();
  await page.getByLabel(/选择附件/).setInputFiles({
    name: filename, mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4\n% synthetic e2e attachment\n'),
  });
  await section.getByRole('button', { name: '上传附件', exact: true }).click();
  await expect(page.getByText('附件已上传。发布通知后，当前接收人可以下载；发布后附件不可替换或删除。', { exact: true })).toBeVisible();
  const list = section.getByRole('list', { name: '通知附件列表' });
  await expect(list.getByText(filename, { exact: true })).toBeVisible();

  await apiPost<NotificationView>(page.request, session, `${notificationsPath}/${draft.id}/publish`, { expectedVersion: draft.version });
  await chooseActor(page, 'guardian-a');
  await openNotification(page, title);
  const guardianSection = page.getByRole('region', { name: '附件', exact: true });
  const guardianList = guardianSection.getByRole('list', { name: '通知附件列表' });
  await expect(guardianList.getByText(filename, { exact: true })).toBeVisible();
  await expect(guardianSection.getByLabel(/选择附件/)).toHaveCount(0);
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    guardianList.getByRole('link', { name: '下载', exact: true }).click(),
  ]);
  expect(download.suggestedFilename()).toBe(filename);
});

test('a due action notice appears in the guardian reminder section', async ({ page }) => {
  const session = await chooseActor(page, 'teacher-a');
  const title = uniqueTitle('到期提醒');
  const draft = await apiPost<NotificationView>(page.request, session, notificationsPath, {
    title, body: '请在本周内完成行动并确认。', kind: 'action', classId: seedIds.classA,
    dueAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
  });
  await apiPost<NotificationView>(page.request, session, `${notificationsPath}/${draft.id}/publish`, { expectedVersion: draft.version });
  await chooseActor(page, 'guardian-a');
  const reminders = page.getByRole('region', { name: '到期提醒', exact: true });
  await expect(reminders).toBeVisible();
  await expect(reminders).toContainText(title);
});