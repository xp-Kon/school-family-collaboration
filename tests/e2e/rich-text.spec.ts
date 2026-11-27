import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { apiBase, chooseActor, findNotification, notificationsPath, openNotification, publishedFixture, seedIds, uniqueTitle, webOrigin } from './helpers';

test('notification body renders constrained rich text and leaves markup inert', async ({ page, browser }) => {
  const title = uniqueTitle('富文本通知');
  const body = '请查看以下内容：\n\n**重点：周五停课**\n\n- 带好雨具\n- 按时接送\n\n> 以学校正式通知为准\n\n<script>window.__richTextXss = true</script>';
  await publishedFixture(browser, title, body);
  await chooseActor(page, 'guardian-a');
  await openNotification(page, title);
  await expect(page.locator('.notice-body strong', { hasText: '重点：周五停课' })).toBeVisible();
  await expect(page.locator('.notice-body li', { hasText: '带好雨具' })).toBeVisible();
  await expect(page.locator('.notice-body li', { hasText: '按时接送' })).toBeVisible();
  await expect(page.locator('.notice-body blockquote')).toContainText('以学校正式通知为准');
  await expect(page.locator('.notice-body')).toContainText('<script>window.__richTextXss = true</script>');
  expect(await page.evaluate(() => (window as Window & { __richTextXss?: boolean }).__richTextXss)).toBeUndefined();
});

test('rich text editor applies formatting, tables and persists a structured document', async ({ page }) => {
  const title = uniqueTitle('富文本编辑');
  const session = await chooseActor(page, 'teacher-a');
  const unsafeBody = JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', content: [{
    type: 'text', text: '不安全链接', marks: [{ type: 'link', attrs: { href: 'javascript:alert(1)' } }],
  }] }] });
  const rejected = await page.request.post(apiBase + notificationsPath, {
    headers: { Origin: webOrigin, 'X-CSRF-Token': session.csrfToken, 'Idempotency-Key': randomUUID() },
    data: { title: `${title}-不安全`, body: unsafeBody, kind: 'information', classId: seedIds.classA, dueAt: null },
  });
  expect(rejected.status()).toBe(400);
  await page.getByRole('button', { name: '通知协作', exact: true }).click();
  await page.getByRole('button', { name: /新建草稿/ }).click();
  const body = page.getByLabel('通知正文', { exact: true });
  await body.fill('重点事项');
  await body.press('Control+a');
  await page.getByRole('button', { name: '加粗', exact: true }).click();
  await page.locator('.rt-font select').selectOption('20px');
  await page.getByRole('button', { name: '居中', exact: true }).click();
  await expect(page.locator('.rich-text-canvas .ProseMirror strong')).toHaveText('重点事项');
  await body.press('Control+End');
  await page.getByRole('button', { name: '插入图片或表格' }).click();
  await page.getByRole('menuitem', { name: '插入表格' }).click();
  await expect(page.locator('.rich-text-canvas .ProseMirror table')).toBeVisible();
  await page.getByLabel('通知标题', { exact: true }).fill(title);
  await page.getByLabel('通知类型', { exact: true }).selectOption('receipt');
  await page.getByLabel('授权班级', { exact: true }).selectOption(seedIds.classA);
  await page.getByRole('button', { name: '保存草稿', exact: true }).click();
  await expect(page.getByRole('heading', { name: title, exact: true })).toBeVisible();
  const notice = await findNotification(page, title);
  expect(notice.body.startsWith('{"type":"doc"')).toBe(true);
  expect(notice.body).toContain('"textAlign":"center"');
  expect(notice.body).toContain('"fontSize":"20px"');
  expect(notice.body).toContain('"type":"table"');
  await page.getByRole('button', { name: '预览接收范围', exact: true }).click();
  await page.getByRole('checkbox', { name: '我已核对通知内容与接收范围，确认发布。' }).check();
  await page.getByRole('button', { name: '确认发布', exact: true }).click();
  await page.getByRole('button', { name: '修改重大内容', exact: true }).click();
  await expect(page.locator('.rich-text-canvas .ProseMirror strong')).toHaveText('重点事项');
  await expect(page.locator('.rich-text-canvas .ProseMirror table')).toBeVisible();
});