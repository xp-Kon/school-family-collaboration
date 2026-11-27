import { randomUUID } from 'node:crypto';
import { expect, type APIRequestContext, type Browser, type Page } from '@playwright/test';
import { demoActorProfiles, seedIds, type NotificationView, type Session } from '../../packages/contracts/src/index';

export { seedIds };
export const apiBase = (process.env.BASE_URL || 'http://127.0.0.1:3000').replace(/\/$/, '');
export const webOrigin = process.env.WEB_ORIGIN || 'http://127.0.0.1:5173';
export const notificationsPath = `/v1/schools/${seedIds.schoolA}/notifications`;
export const uniqueTitle = (label: string) => `合成E2E-${label}-${randomUUID().slice(0, 8)}`;

export async function apiGet<T>(request: APIRequestContext, path: string): Promise<T> {
  const response = await request.get(`${apiBase}${path}`, { headers: { Origin: webOrigin } });
  expect(response.status(), `GET ${path}: ${await response.text()}`).toBe(200);
  return response.json() as Promise<T>;
}

export async function apiPost<T>(request: APIRequestContext, session: Session, path: string, body: unknown): Promise<T> {
  const response = await request.post(`${apiBase}${path}`, {
    headers: { Origin: webOrigin, 'X-CSRF-Token': session.csrfToken, 'Idempotency-Key': randomUUID() },
    data: body,
  });
  expect([200, 201], `POST ${path}: ${await response.text()}`).toContain(response.status());
  return response.json() as Promise<T>;
}

// UI vocabulary is intentionally centralized: integration may adjust accessible
// labels here without weakening the semantic assertions in the three flows.
export async function chooseActor(page: Page, actorKey: keyof typeof demoActorProfiles) {
  await page.goto('/');
  const logout = page.getByRole('button', { name: /退出登录|退出身份|退出/ });
  const identity = page.getByLabel('合成身份', { exact: true });
  await expect(logout.or(identity)).toBeVisible();
  if (await logout.isVisible()) await logout.click();
  await identity.selectOption(actorKey);
  await page.getByRole('button', { name: /进入工作台|登录/ }).click();
  await expect(page.getByRole('button', { name: /退出登录|退出身份|退出/ })).toBeVisible();
  const session = await apiGet<Session>(page.request, '/v1/session');
  const profile = demoActorProfiles[actorKey];
  expect(session.memberships.some((membership) => membership.schoolId === profile.schoolId && membership.role === profile.role)).toBe(true);
  return session;
}

export async function openWorkspaceNav(page: Page) {
  // Phones keep the workspace nav in an off-canvas drawer; open it first when
  // the menu toggle is present. Desktop keeps the always-visible sidebar.
  const toggle = page.getByRole('button', { name: '菜单', exact: true });
  if (!(await toggle.isVisible().catch(() => false))) return;
  if (await toggle.getAttribute('aria-expanded') !== 'true') await toggle.click();
  await expect(page.getByRole('navigation', { name: '工作区导航' })).toBeVisible();
}

export async function openNotification(page: Page, title: string) {
  const heading = page.getByRole('heading', { name: title, exact: true });
  if (await heading.isVisible()) return;
  // The workspace opens on "我的今天"; notice flows start from the notice tab.
  await openWorkspaceNav(page);
  await page.getByRole('button', { name: '通知协作', exact: true }).click();
  const entry = page.getByRole('button', { name: `打开通知：${title}`, exact: true });
  await entry.click();
  await expect(page.getByRole('heading', { name: title, exact: true })).toBeVisible();
}

export function confirmationButton(page: Page, studentName: string) {
  return page.getByRole('button', { name: `${studentName}：确认收到`, exact: true });
}

export async function createDraftThroughUi(page: Page, title: string, body: string) {
  await page.getByRole('button', { name: '通知协作', exact: true }).click();
  await page.getByRole('button', { name: /新建草稿/ }).click();
  await page.getByLabel(/通知标题|^标题$/).fill(title);
  await page.getByLabel(/通知正文|通知内容|^正文$/).fill(body);
  await page.getByLabel(/通知类型/).selectOption('receipt');
  await page.getByLabel('授权班级', { exact: true }).selectOption(seedIds.classA);
  await page.getByRole('button', { name: /保存草稿|创建草稿/ }).click();
  await expect(page.getByRole('heading', { name: title, exact: true })).toBeVisible();
}

export async function reviseThroughUi(page: Page, body: string) {
  await page.getByRole('button', { name: '修改重大内容', exact: true }).click();
  await page.getByLabel('通知正文', { exact: true }).fill(body);
  await page.getByRole('checkbox', { name: '我理解新版本需要重新确认，不沿用旧版本的回执与意愿。' }).check();
  await page.getByRole('button', { name: '发布新版本', exact: true }).click();
}

export async function findNotification(page: Page, title: string) {
  const list = await apiGet<{ items: NotificationView[] }>(page.request, `${notificationsPath}?limit=50`);
  const matches = list.items.filter((notice) => notice.title === title);
  expect(matches).toHaveLength(1);
  return matches[0]!;
}

export async function readNotification(page: Page, id: string) {
  return apiGet<NotificationView>(page.request, `${notificationsPath}/${id}`);
}

export function ownReceipt(notice: NotificationView, studentId: string) {
  const matches = notice.recipients.filter((row) => row.studentId === studentId);
  expect(matches).toHaveLength(1); // This helper is only used for guardian views.
  return matches[0]!;
}

// Secondary flows use API fixtures, not guessed UI paths. The primary flow
// below still creates, publishes, confirms and revises through the actual UI.
export async function publishedFixture(browser: Browser, title: string, body = '仅用于浏览器验收的合成通知正文。', authorKey: 'teacher-a' | 'teacher-a2' = 'teacher-a') {
  const context = await browser.newContext();
  try {
    const response = await context.request.post(`${apiBase}/v1/demo/login`, {
      headers: { Origin: webOrigin }, data: { actorKey: authorKey },
    });
    expect([200, 201]).toContain(response.status());
    const session = await response.json() as Session;
    const draft = await apiPost<NotificationView>(context.request, session, notificationsPath, {
      title, body, kind: 'receipt', classId: seedIds.classA, dueAt: null,
    });
    expect(draft.status).toBe('draft');
    const notice = await apiPost<NotificationView>(context.request, session, `${notificationsPath}/${draft.id}/publish`, { expectedVersion: draft.version });
    expect(notice.status).toBe('published');
    expect(notice.recipients.length).toBeGreaterThanOrEqual(2);
    return notice;
  } finally { await context.close(); }
}
