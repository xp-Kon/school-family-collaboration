import { randomUUID } from 'node:crypto';
import { expect, type APIRequestContext, type Browser, type Page } from '@playwright/test';
import { openWorkspaceNav } from './helpers';
import { demoActorKeys, seedIds, type AttendanceInput, type AttendanceList, type AttendanceView,
  type LeaveInput, type LeaveView, type Session } from '../../packages/contracts/src/index';

export { seedIds };
export type ActorKey = typeof demoActorKeys[number];
export const origin = process.env.WEB_ORIGIN || process.env.E2E_BASE_URL || 'http://127.0.0.1:5174';
export const apiBase = (process.env.BASE_URL || origin).replace(/\/$/, '');
export const schoolPath = `/v1/schools/${seedIds.schoolA}`;
export const leavePath = `${schoolPath}/leave-requests`;
export const attendancePath = `${schoolPath}/attendance`;
export const unique = (label: string) => `合成D3-${label}-${randomUUID()}`;

export async function apiGet<T>(request: APIRequestContext, path: string): Promise<T> {
  const response = await request.get(`${apiBase}${path}`, { headers: { Origin: origin } });
  expect(response.status(), `GET ${path}: ${await response.text()}`).toBe(200);
  return response.json() as Promise<T>;
}
export async function apiPost<T>(request: APIRequestContext, session: Session, path: string, body: unknown, key = randomUUID()): Promise<T> {
  const response = await request.post(`${apiBase}${path}`, {
    headers: { Origin: origin, 'X-CSRF-Token': session.csrfToken, 'Idempotency-Key': key }, data: body,
  });
  expect([200, 201], `POST ${path}: ${await response.text()}`).toContain(response.status());
  return response.json() as Promise<T>;
}
export async function apiActor<T>(browser: Browser, actorKey: ActorKey,
  use: (request: APIRequestContext, session: Session) => Promise<T>): Promise<T> {
  // Every fixture owns a cookie jar; never change page.request's teacher/guardian.
  const context = await browser.newContext({ baseURL: origin, timezoneId: 'Asia/Shanghai' });
  try {
    const response = await context.request.post(`${apiBase}/v1/demo/login`, { headers: { Origin: origin }, data: { actorKey } });
    expect([200, 201]).toContain(response.status());
    return await use(context.request, await response.json() as Session);
  } finally { await context.close(); }
}
export async function chooseActor(page: Page, actorKey: ActorKey): Promise<Session> {
  await page.goto('/');
  const logout = page.getByRole('button', { name: /退出登录|退出身份|退出/ });
  const identity = page.getByLabel('合成身份', { exact: true });
  await expect(logout.or(identity)).toBeVisible();
  if (await logout.isVisible()) await logout.click();
  await identity.selectOption(actorKey);
  await page.getByRole('button', { name: /进入工作台|登录/ }).click();
  await expect(logout).toBeVisible();
  const session = await apiGet<Session>(page.request, '/v1/session');
  expect(session.memberships.some(membership => membership.schoolId === seedIds.schoolA &&
    membership.role === (actorKey.startsWith('teacher') ? 'teacher' : 'guardian'))).toBe(true);
  return session;
}
export async function openD3(page: Page, tab: '请假申请' | '实际考勤' = '请假申请') {
  await openWorkspaceNav(page);
  const parent = page.getByRole('button', { name: '请假与考勤', exact: true });
  if (await parent.getAttribute('aria-expanded') !== 'true') await parent.click();
  await page.getByRole('button', { name: tab, exact: true }).click();
}
export async function confirmWrite(page: Page, name: string) {
  // UI owner guarantees a visible required checkbox for key writes; do not
  // guess its explanatory text or silently skip confirmation if it is absent.
  const confirmations = page.locator('input[type="checkbox"]:visible');
  await expect(confirmations.first()).toBeVisible();
  for (const checkbox of await confirmations.all()) await checkbox.check();
  await page.getByRole('button', { name, exact: true }).click();
}
export async function selectAttendanceDate(page: Page, date: string, teacher = true) {
  await openD3(page, '实际考勤');
  if (teacher) await page.getByLabel('考勤班级', { exact: true }).selectOption(seedIds.classA);
  await page.getByLabel('考勤日期', { exact: true }).fill(date);
}
export async function openLeave(page: Page, id: string) {
  await page.getByTestId(`leave-open-${id}`).click();
}
export async function openAttendance(page: Page, id: string) {
  await page.getByTestId(`attendance-open-${id}`).click();
}
export const readLeave = (page: Page, id: string) => apiGet<LeaveView>(page.request, `${leavePath}/${id}`);
export const readAttendance = (page: Page, id: string) => apiGet<AttendanceView>(page.request, `${attendancePath}/${id}`);
export async function attendanceForDate(page: Page, date: string) {
  return apiGet<AttendanceList>(page.request, `${attendancePath}?date=${date}&classId=${seedIds.classA}&limit=50`);
}
export async function pendingFixture(browser: Browser, date: string, reason = unique('必要说明'), overrides: Partial<LeaveInput> = {}) {
  return apiActor(browser, 'guardian-a', async (request, session) => {
    const input: LeaveInput = { studentId: seedIds.studentA, startsAt: `${date}T08:00:00+08:00`, endsAt: `${date}T12:00:00+08:00`, category: 'personal', reason, ...overrides };
    const draft = await apiPost<LeaveView>(request, session, leavePath, input);
    expect(draft.status).toBe('draft');
    const waiting = await apiPost<LeaveView>(request, session, `${leavePath}/${draft.id}/submit`, { expectedVersion: draft.version });
    expect(waiting.status).toBe('pending');
    return waiting;
  });
}
export async function attendanceFixture(browser: Browser, date: string, overrides: Partial<AttendanceInput> = {}) {
  return apiActor(browser, 'teacher-a2', (request, session) => apiPost<AttendanceView>(request, session, attendancePath, {
    studentId: seedIds.studentA, slot: 'morning', kind: 'absent', occurredAt: `${date}T08:30:00+08:00`,
    source: unique('现场观察'), note: unique('中性观察'), ...overrides,
  } satisfies AttendanceInput));
}
export async function assertNoHorizontalOverflow(page: Page) {
  const dimensions = await page.evaluate(() => ({ viewport: window.innerWidth,
    document: document.documentElement.scrollWidth, body: document.body.scrollWidth }));
  expect(dimensions.document).toBeLessThanOrEqual(dimensions.viewport + 1);
  expect(dimensions.body).toBeLessThanOrEqual(dimensions.viewport + 1);
}
