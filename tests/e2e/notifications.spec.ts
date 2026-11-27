import { expect, test } from '@playwright/test';
import type { RecipientPreview } from '../../packages/contracts/src/index';
import { richTextPlainText } from '../../packages/contracts/src/index';
import {
  seedIds, webOrigin, apiGet, notificationsPath, uniqueTitle, chooseActor, openNotification,
  confirmationButton, createDraftThroughUi, reviseThroughUi, findNotification,
  readNotification, ownReceipt, publishedFixture,
} from './helpers';

test('teacher draft/publish → guardian per-child receipt → new version requires reconfirmation', async ({ page, browser }) => {
  const title = uniqueTitle('发布与重新确认');
  const originalBody = '合成家校通知第一版，请分别确认两个孩子。';
  await chooseActor(page, 'teacher-a');
  await createDraftThroughUi(page, title, originalBody);
  const draft = await findNotification(page, title);
  expect(draft.status).toBe('draft');
  expect(richTextPlainText(draft.body)).toBe(originalBody);
  await page.getByRole('button', { name: /预览接收|接收对象预览|预览范围/ }).click();
  const preview = await apiGet<RecipientPreview>(page.request, `${notificationsPath}/${draft.id}/preview`);
  // The E2E database is shared across specs. Assert the authoritative minimum:
  // both seed students are included and every active guardian link is counted.
  const context = await apiGet<{ students: { id: string }[]; relationships: { studentId: string; guardianName: string }[] }>(page.request, `/v1/schools/${seedIds.schoolA}/context`);
  const seedStudentIds: string[] = [seedIds.studentA, seedIds.studentA2];
  const seedStudents = context.students.filter(student => seedStudentIds.includes(student.id));
  const classGuardianLinks = context.relationships.filter(relationship => seedStudentIds.includes(relationship.studentId));
  expect(seedStudents).toHaveLength(2);
  expect(preview.students).toBeGreaterThanOrEqual(2);
  expect(preview.recipients).toBeGreaterThanOrEqual(classGuardianLinks.length);
  await expect(page.getByText('实际接收人', { exact: true }).locator('..')).toContainText(String(preview.recipients));
  await page.getByRole('checkbox', { name: '我已核对通知内容与接收范围，确认发布。' }).check();
  await page.getByRole('button', { name: '确认发布', exact: true }).click();
  await expect.poll(async () => (await readNotification(page, draft.id)).status).toBe('published');
  const published = await readNotification(page, draft.id);
  expect(published.contentVersion).toBeGreaterThan(0);

  // Separate browser contexts prevent a teacher cookie being reused by a parent.
  const guardianContext = await browser.newContext({ baseURL: webOrigin });
  try {
    const parent = await guardianContext.newPage();
    const session = await chooseActor(parent, 'guardian-a');
    await openNotification(parent, title);
    const initial = await readNotification(parent, draft.id);
    expect(initial.recipients).toHaveLength(2);
    expect(initial.recipients.every((row) => row.guardianId === session.user.id && row.receivedAt === null)).toBe(true);
    const childOne = ownReceipt(initial, seedIds.studentA);
    const childTwo = ownReceipt(initial, seedIds.studentA2);
    await confirmationButton(parent, childOne.studentName).click();
    await expect.poll(async () => ownReceipt(await readNotification(parent, draft.id), seedIds.studentA).receivedAt).not.toBeNull();
    expect(ownReceipt(await readNotification(parent, draft.id), seedIds.studentA2).receivedAt).toBeNull();
    await confirmationButton(parent, childTwo.studentName).click();
    await expect.poll(async () => (await readNotification(parent, draft.id)).recipients.filter((row) => row.receivedAt !== null).length).toBe(2);

    const revisedBody = '合成家校通知第二版：地点变更，旧版回执不能代替本次确认。';
    await reviseThroughUi(page, revisedBody);
    await expect.poll(async () => (await readNotification(page, draft.id)).contentVersion).toBe(published.contentVersion + 1);
    await parent.reload();
    await openNotification(parent, title);
    await expect(parent.getByRole('article').getByText(revisedBody, { exact: true })).toBeVisible();
    const revision = await readNotification(parent, draft.id);
    expect(revision.recipients.every((row) => row.receivedAt === null)).toBe(true);
    await expect(confirmationButton(parent, childOne.studentName)).toBeEnabled();
    await confirmationButton(parent, childOne.studentName).click();
    await expect.poll(async () => ownReceipt(await readNotification(parent, draft.id), seedIds.studentA).receivedAt).not.toBeNull();
    expect(ownReceipt(await readNotification(parent, draft.id), seedIds.studentA2).receivedAt).toBeNull();
  } finally { await guardianContext.close(); }
});

test('390px mobile viewport has no horizontal overflow and keeps confirmation usable', async ({ page, browser }) => {
  const title = uniqueTitle('移动端');
  const notice = await publishedFixture(browser, title, `合成移动端通知：${'请核对信息后确认。'.repeat(40)}\n${'LongUnbrokenSyntheticText'.repeat(12)}`);
  await page.setViewportSize({ width: 390, height: 844 });
  await chooseActor(page, 'guardian-a');
  await openNotification(page, title);
  const view = await readNotification(page, notice.id);
  const child = ownReceipt(view, seedIds.studentA);
  const confirm = confirmationButton(page, child.studentName);
  await expect(confirm).toBeVisible();
  await confirm.scrollIntoViewIfNeeded();
  await expect(confirm).toBeInViewport();
  const dimensions = await page.evaluate(() => ({
    viewport: window.innerWidth,
    document: document.documentElement.scrollWidth,
    body: document.body.scrollWidth,
  }));
  expect(dimensions.document).toBeLessThanOrEqual(dimensions.viewport + 1);
  expect(dimensions.body).toBeLessThanOrEqual(dimensions.viewport + 1);
  await confirm.click();
  await expect.poll(async () => ownReceipt(await readNotification(page, notice.id), seedIds.studentA).receivedAt).not.toBeNull();
  expect(ownReceipt(await readNotification(page, notice.id), seedIds.studentA2).receivedAt).toBeNull();
});

test('aborted receipt request shows an error and never fabricates signed state', async ({ page, browser }) => {
  const title = uniqueTitle('网络失败');
  const notice = await publishedFixture(browser, title);
  await chooseActor(page, 'guardian-a');
  await openNotification(page, title);
  const before = await readNotification(page, notice.id);
  const child = ownReceipt(before, seedIds.studentA);
  expect(child.receivedAt).toBeNull();
  const route = '**/v1/schools/*/notifications/*/responses';
  await page.route(route, async (request) => {
    if (request.request().method() === 'POST') await request.abort('failed');
    else await request.continue();
  });
  await confirmationButton(page, child.studentName).click();
  await expect(page.getByRole('alert').filter({ hasText: /失败|网络|重试|未成功/ })).toBeVisible();
  await expect(confirmationButton(page, child.studentName)).toBeDisabled();
  await expect(page.getByRole('button', { name: '以原请求重试', exact: true })).toBeEnabled();
  await expect(page.getByRole('region', { name: `${child.studentName}的当前版本回应`, exact: true }).getByText(/已确认收到|签收成功/)).toHaveCount(0);
  expect(ownReceipt(await readNotification(page, notice.id), seedIds.studentA).receivedAt).toBeNull();
  await page.unroute(route);
  await page.reload();
  await openNotification(page, title);
  await expect(confirmationButton(page, child.studentName)).toBeEnabled();
  expect(ownReceipt(await readNotification(page, notice.id), seedIds.studentA).receivedAt).toBeNull();
  // A successful explicit retry, not page reload, is what commits the receipt.
  await confirmationButton(page, child.studentName).click();
  await expect.poll(async () => ownReceipt(await readNotification(page, notice.id), seedIds.studentA).receivedAt).not.toBeNull();
});
