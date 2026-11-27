import { expect, test } from '@playwright/test';
import type { SchoolContext } from '../../packages/contracts/src/index';
import { apiBase, apiGet, chooseActor, openNotification, ownReceipt, publishedFixture, readNotification, seedIds, uniqueTitle, webOrigin } from './helpers';

test('teacher records a verified phone response without fabricating online reading', async ({ page, browser }) => {
  const title = uniqueTitle('电话回执');
  const notice = await publishedFixture(browser, title);
  await chooseActor(page, 'teacher-a');
  await openNotification(page, title);
  await page.getByRole('button', { name: '登记电话或纸面回执', exact: true }).click();
  const row = notice.recipients.find(item => item.studentId === seedIds.studentA)!;
  await page.getByLabel('接收人（学生 / 监护人）', { exact: true }).selectOption(`${row.studentId}:${row.guardianId}`);
  await page.getByLabel('登记渠道', { exact: true }).selectOption('phone');
  await page.getByRole('checkbox', { name: '我已核实所选监护人对该学生、本内容版本的实际回应。' }).check();
  await page.getByRole('button', { name: '保存线下回执', exact: true }).click();
  await expect.poll(async () => (await readNotification(page, notice.id)).recipients.find(item => item.studentId === row.studentId && item.guardianId === row.guardianId)?.receivedAt).not.toBeNull();
  const saved = (await readNotification(page, notice.id)).recipients.find(item => item.studentId === row.studentId && item.guardianId === row.guardianId)!;
  expect(saved.channel).toBe('phone');
  expect(saved.readAt).toBeNull();
  expect(saved.participation).toBeNull();
  await expect(page.getByText('电话或纸面回执已登记，不代表线上签收。', { exact: true })).toBeVisible();
});

test('privacy deletion request is received without falsely claiming data deletion', async ({ page }) => {
  await chooseActor(page, 'guardian-a');
  await page.getByRole('button', { name: '隐私申请', exact: true }).click();
  await page.getByLabel('关联孩子', { exact: true }).selectOption(seedIds.studentA);
  await page.getByLabel('申请类型', { exact: true }).selectOption('deletion');
  await page.getByLabel('申请说明', { exact: true }).fill('合成测试：申请删除示例资料，本轮仅测试受理。');
  await page.getByRole('button', { name: '提交申请', exact: true }).click();
  await expect(page.getByText('申请已受理', { exact: true })).toBeVisible();
  await expect(page.getByText('已进入处理流程；受理本身不等于数据已提供、更正或删除。', { exact: true })).toBeVisible();
  const context = await apiGet<SchoolContext>(page.request, `/v1/schools/${seedIds.schoolA}/context`);
  expect(context.students.some(student => student.id === seedIds.studentA)).toBe(true);
});

test('revoked guardian loses open-page access after refresh while the other guardian stays authorized', async ({ page, browser }) => {
  const title = uniqueTitle('撤销关系');
  const notice = await publishedFixture(browser, title);
  await chooseActor(page, 'teacher-a');
  const guardianContext = await browser.newContext({ baseURL: webOrigin });
  try {
    const guardianPage = await guardianContext.newPage();
    const guardian = await chooseActor(guardianPage, 'guardian-a2');
    await openNotification(guardianPage, title);
    const teacherContext = await apiGet<SchoolContext>(page.request, `/v1/schools/${seedIds.schoolA}/context`);
    const link = teacherContext.relationships.find(item => item.guardianName === guardian.user.displayName && item.studentId === seedIds.studentA)!;
    await page.getByRole('button', { name: '关系与权限', exact: true }).click();
    await page.getByRole('button', { name: `撤销${link.studentName}与${link.guardianName}的关系`, exact: true }).click();
    await page.getByLabel('撤销原因', { exact: true }).fill('合成验收：撤销周家长的单一关系。');
    await page.getByRole('checkbox', { name: '我已核对本班关系，并了解撤销后的权限影响。' }).check();
    await page.getByRole('button', { name: '确认撤销关系', exact: true }).click();
    await expect(page.getByText('关系已撤销。该关系不再授予访问或回应权限，刷新不能恢复；已读内容无法追回。', { exact: true })).toBeVisible();
    await guardianPage.getByRole('button', { name: '刷新详情', exact: true }).click();
    await expect(guardianPage.getByRole('heading', { name: title, exact: true })).toHaveCount(0);
    await expect(guardianPage.getByRole('button', { name: `打开通知：${title}`, exact: true })).toHaveCount(0);
    const denied = await guardianPage.request.get(`${apiBase}/v1/schools/${seedIds.schoolA}/notifications/${notice.id}`, { headers: { Origin: webOrigin } });
    expect(denied.status()).toBe(404);
    await chooseActor(guardianPage, 'guardian-a');
    await openNotification(guardianPage, title);
    expect(ownReceipt(await readNotification(guardianPage, notice.id), seedIds.studentA).receivedAt).toBeNull();
  } finally { await guardianContext.close(); }
});
