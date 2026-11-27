import { randomUUID } from 'node:crypto';
import { expect, test, type Browser, type Page } from '@playwright/test';
import type { NotificationList, NotificationView, Session } from '../../packages/contracts/src/index';
import { apiBase, apiGet, chooseActor, notificationsPath, seedIds, webOrigin } from './helpers';

// Browser coverage for the teacher work-protection insights and the guardian
// simulated-dispatch preferences. The isolated E2E database starts without the
// development-only demo business rows, so every scenario tolerates empty data
// and only creates a temporary published notice when no printable notice
// exists; that notice is withdrawn during cleanup.
const pageErrors = new WeakMap<Page, string[]>();
test.beforeEach(({ page }) => {
  const errors: string[] = [];
  pageErrors.set(page, errors);
  page.on('pageerror', error => errors.push(error.message));
});
test.afterEach(({ page }) => {
  expect(pageErrors.get(page) ?? [], '浏览器页面出现未捕获异常').toEqual([]);
});

async function openNotices(page: Page) {
  await page.getByRole('button', { name: '通知协作', exact: true }).click();
  const list = page.getByRole('region', { name: '已授权通知列表', exact: true });
  await expect(list).toBeVisible();
  await expect(list).toHaveAttribute('aria-busy', 'false');
  return list;
}

type PublishedFixture = { title: string; cleanup: () => Promise<void> };

async function publishSyntheticNotice(browser: Browser, title: string): Promise<PublishedFixture> {
  const context = await browser.newContext({ baseURL: webOrigin });
  try {
    const login = await context.request.post(`${apiBase}/v1/demo/login`, {
      headers: { Origin: webOrigin }, data: { actorKey: 'teacher-a' },
    });
    expect([200, 201], await login.text()).toContain(login.status());
    const session = await login.json() as Session;
    const post = async <T>(path: string, data: unknown): Promise<T> => {
      const response = await context.request.post(`${apiBase}${path}`, {
        headers: { Origin: webOrigin, 'X-CSRF-Token': session.csrfToken, 'Idempotency-Key': randomUUID() },
        data,
      });
      expect([200, 201], `POST ${path}: ${await response.text()}`).toContain(response.status());
      return response.json() as Promise<T>;
    };
    const draft = await post<NotificationView>(notificationsPath, {
      title, body: '合成打印校验通知：只用于验证打印按钮与打印单，验证结束后撤回。',
      kind: 'information', classId: seedIds.classA, dueAt: null,
    });
    expect(draft.status).toBe('draft');
    const published = await post<NotificationView>(`${notificationsPath}/${draft.id}/publish`, { expectedVersion: draft.version });
    expect(published.status).toBe('published');
    return {
      title,
      async cleanup() {
        try {
          const detail = await context.request.get(`${apiBase}${notificationsPath}/${published.id}`, { headers: { Origin: webOrigin } });
          if (!detail.ok()) return;
          const current = await detail.json() as NotificationView;
          if (current.status !== 'published') return;
          const withdrawn = await context.request.post(`${apiBase}${notificationsPath}/${current.id}/withdraw`, {
            headers: { Origin: webOrigin, 'X-CSRF-Token': session.csrfToken, 'Idempotency-Key': randomUUID() },
            data: { expectedVersion: current.version },
          });
          expect([200, 201], `撤回临时打印通知失败：${await withdrawn.text()}`).toContain(withdrawn.status());
        } finally {
          await context.close();
        }
      },
    };
  } catch (error) {
    await context.close();
    throw error;
  }
}

test('teacher sees content protection review and can print a published notice', async ({ page, browser }) => {
  test.setTimeout(60_000);
  await chooseActor(page, 'teacher-a');

  const nav = page.getByRole('button', { name: '内容保护复核', exact: true });
  await expect(nav).toBeVisible();
  await nav.click();
  const protection = page.getByRole('region', { name: '内容保护与超时复核', exact: true });
  await expect(protection).toBeVisible();
  await expect(protection).toHaveAttribute('aria-busy', 'false');
  await expect(protection.getByText(/举报成立会隐藏通知并进入超时复核/)).toBeVisible();
  const empty = protection.getByRole('heading', { name: '当前没有需要复核的保护个案', exact: true });
  const table = protection.getByRole('region', { name: /内容保护复核表格/, exact: false });
  await expect(empty.or(table)).toBeVisible();
  await expect(protection.getByText(/复核时限 \d+ 小时/)).toBeVisible();

  // The isolated runner seeds no notices; publish one only when nothing is
  // printable yet, and withdraw it again at the end of this test.
  const list = await apiGet<NotificationList>(page.request, `${notificationsPath}?limit=50`);
  let fixture: PublishedFixture | null = null;
  if (!list.items.some(item => item.status === 'published')) {
    fixture = await publishSyntheticNotice(browser, `合成E2E-打印通知单-${randomUUID().slice(0, 8)}`);
  }
  try {
    const noticeList = await openNotices(page);
    await page.getByLabel('状态筛选', { exact: true }).selectOption('published');
    await expect(noticeList.getByRole('button', { name: /^打开通知：/ }).first()).toBeVisible();
    const entry = noticeList.getByRole('button', { name: /^打开通知：/ }).first();
    const label = await entry.getAttribute('aria-label');
    const title = (label ?? '').replace(/^打开通知：/, '');
    expect(title.length).toBeGreaterThan(0);
    await entry.click();
    await expect(page.getByRole('heading', { name: title, exact: true })).toBeVisible();

    const printButton = page.getByRole('button', { name: '打印通知单（无需联网）', exact: true });
    await expect(printButton).toBeVisible();
    await page.evaluate(() => {
      (window as unknown as { __e2ePrinted?: boolean }).__e2ePrinted = false;
      window.print = () => { (window as unknown as { __e2ePrinted?: boolean }).__e2ePrinted = true; };
    });
    await printButton.click();
    expect(await page.evaluate(() => Boolean((window as unknown as { __e2ePrinted?: boolean }).__e2ePrinted))).toBe(true);

    // The print-only sheet is display:none on screen; emulate print media so
    // its accessible region can be asserted without opening a print dialog.
    await page.emulateMedia({ media: 'print' });
    const sheet = page.getByRole('region', { name: '打印用通知单', exact: true });
    await expect(sheet).toBeVisible();
    await expect(sheet).toContainText('班级通知打印单');
    await expect(sheet).toContainText(title);
    await page.emulateMedia({ media: 'screen' });
  } finally {
    if (fixture) await fixture.cleanup();
  }
});

test('teacher workload overview keeps existing section and adds budget and rule sandbox', async ({ page }) => {
  await chooseActor(page, 'teacher-a');
  await page.getByRole('button', { name: '工作概览', exact: true }).click();

  const existing = page.getByRole('region', { name: '工作积压与作业负担统计区', exact: true });
  const insights = page.getByRole('region', { name: '作业负担洞察与规则沙箱区', exact: true });
  await expect(existing).toBeVisible();
  await expect(insights).toBeVisible();
  await expect(insights.getByRole('heading', { name: '只模拟不应用', exact: true })).toBeVisible();
  await expect(insights.getByRole('heading', { name: '班级每周作业分钟预算', exact: true })).toBeVisible();
  await expect(insights.getByText(/系统不会据此自动限制、调整或拒绝任何作业发布/)).toBeVisible();
  await expect(insights.getByText(/结果不会应用，不写入任何数据/)).toBeVisible();

  const budgetForm = insights.locator('section').filter({ has: page.getByRole('heading', { name: '班级每周作业分钟预算', exact: true }) });
  await expect(budgetForm.getByLabel(/每周参考分钟/, { exact: false })).toBeVisible();
  await expect(budgetForm.getByRole('button', { name: '保存参考预算', exact: true })).toBeDisabled();

  const reviewSection = insights.locator('section').filter({ has: page.getByRole('heading', { name: '冲突日复核记录', exact: true }) });
  await expect(reviewSection.getByLabel('冲突日期', { exact: true })).toBeVisible();
  await expect(reviewSection.getByLabel(/登记说明/, { exact: false })).toBeVisible();
  await expect(reviewSection.getByRole('button', { name: '登记冲突日复核', exact: true })).toBeDisabled();
});

test('guardian sees simulation-only dispatch preferences and queue without saving', async ({ page }) => {
  await chooseActor(page, 'guardian-a');
  const writes: string[] = [];
  page.on('request', request => {
    if (request.method() === 'PUT' && request.url().includes('/notification-preferences')) writes.push(request.url());
  });

  await openNotices(page);
  const preferences = page.getByRole('region', { name: '提醒偏好', exact: true });
  await expect(preferences).toBeVisible();
  await expect(preferences.getByText(/类型与渠道偏好只影响本地模拟派发队列/)).toBeVisible();
  await expect(preferences.getByText(/合成环境没有真实短信、推送或邮件通道/)).toBeVisible();
  await expect(preferences.getByLabel('模拟派发渠道', { exact: true })).toBeVisible();
  await expect(preferences.getByRole('heading', { name: '模拟派发队列', exact: true })).toBeVisible();
  await expect(preferences.getByText(/派发队列只是本地模拟/)).toBeVisible();
  await expect(preferences.getByRole('button', { name: '保存提醒偏好', exact: true })).toBeVisible();
  // The policy is asserted without interacting with the form: saving is not required.
  expect(writes).toEqual([]);
});

test('teacher can inspect an existing draft review section', async ({ page }) => {
  await chooseActor(page, 'teacher-a');
  const noticeList = await openNotices(page);
  await page.getByLabel('状态筛选', { exact: true }).selectOption('draft');
  const drafts = noticeList.getByRole('button', { name: /^打开通知：/ });
  if (await drafts.count() === 0) {
    test.skip(true, '当前 E2E 数据库没有草稿，跳过审核区检查');
    return;
  }
  await drafts.first().click();
  await expect(page.getByRole('heading', { name: '审核人复核', exact: true })).toBeVisible();
  await expect(page.getByText(/当前审核人：/)).toBeVisible();
  await expect(page.getByText(/审核只针对首次发布/)).toBeVisible();
});

test('dual teacher/guardian identity shows the acting-capability switch when seeded', async ({ page }) => {
  await chooseActor(page, 'teacher-a');
  const session = await page.evaluate(async () => (await fetch('/v1/session')).json()) as Session;
  const teacher = session.memberships.find(item => item.schoolId === seedIds.schoolA && item.capability === 'teacher');
  if (!teacher?.capabilities?.includes('guardian')) {
    test.skip(true, '当前 teacher-a 未被赋予监护人能力，跳过双身份切换检查');
    return;
  }
  const switcher = page.getByLabel('当前使用身份', { exact: true });
  await expect(switcher).toBeVisible();
  await expect(switcher.locator('option')).toHaveText([/教师视角/, /家长视角/]);
});