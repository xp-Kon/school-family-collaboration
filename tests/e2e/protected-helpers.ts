import { randomUUID } from 'node:crypto';
import { expect, request as playwrightRequest, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { protectedContract, protectedSeedIds, type ProtectedActorKey, type ProtectedCaseInput,
  type ProtectedCaseView, type ProtectedSession } from '../../packages/contracts/src/protected';

export { protectedContract as contract, protectedSeedIds as ids };
export const unique = (label: string) => `测试受限浏览器-${label}-${randomUUID()}`;
export const schoolPath = (schoolId: string) => `${protectedContract.prefix}/schools/${schoolId}`;
export const casePath = (record: Pick<ProtectedCaseView, 'schoolId' | 'id'>) => `${schoolPath(record.schoolId)}/cases/${record.id}`;
export function runnerOrigin(name: 'WEB_ORIGIN' | 'PROTECTED_BASE_URL' | 'BASE_URL'): string {
  const value = process.env[name];
  expect(value, `${name} must come from the isolated runner, not a development fallback`).toBeTruthy();
  const url = new URL(value!);
  expect(url.hostname).toBe('127.0.0.1');
  expect(url.port).toBeTruthy();
  expect(['3000', '55432', '55433']).not.toContain(url.port);
  expect(url.pathname).toBe('/');
  return url.origin;
}
export async function apiGet<T>(request: APIRequestContext, path: string, direct = true): Promise<T> {
  const response = await request.get(`${runnerOrigin(direct ? 'PROTECTED_BASE_URL' : 'WEB_ORIGIN')}${path}`, { headers: { Origin: runnerOrigin('WEB_ORIGIN') } });
  expect(response.status(), `GET ${path}: ${await response.text()}`).toBe(200);
  return response.json() as Promise<T>;
}
export async function apiPost<T>(request: APIRequestContext, session: ProtectedSession, path: string, body: unknown, key = randomUUID()): Promise<T> {
  const response = await request.post(`${runnerOrigin('PROTECTED_BASE_URL')}${path}`, {
    headers: { Origin: runnerOrigin('WEB_ORIGIN'), 'X-CSRF-Token': session.csrfToken, 'Idempotency-Key': key }, data: body,
  });
  expect([200, 201], `POST ${path}: ${await response.text()}`).toContain(response.status());
  return response.json() as Promise<T>;
}
export async function apiActor<T>(actorKey: ProtectedActorKey, use: (request: APIRequestContext, session: ProtectedSession) => Promise<T>): Promise<T> {
  // A separate APIRequestContext owns its cookie jar. Fixtures NEVER log in
  // using page.request and cannot silently switch the browser's current actor.
  const request = await playwrightRequest.newContext();
  try {
    const response = await request.post(`${runnerOrigin('PROTECTED_BASE_URL')}${protectedContract.prefix}/demo/login`, {
      headers: { Origin: runnerOrigin('WEB_ORIGIN') }, data: { actorKey },
    });
    expect([200, 201]).toContain(response.status());
    return await use(request, await response.json() as ProtectedSession);
  } finally { await request.dispose(); }
}
export async function chooseProtected(page: Page, actorKey: ProtectedActorKey): Promise<ProtectedSession> {
  await page.goto(runnerOrigin('WEB_ORIGIN'));
  const entry = page.getByRole('button', { name: '进入保密求助', exact: true }).or(page.getByRole('link', { name: '进入保密求助', exact: true }));
  await expect(entry).toBeVisible();
  await entry.click();
  const identity = page.getByLabel('测试数据身份', { exact: true });
  const logout = page.getByRole('button', { name: '退出保密求助', exact: true });
  await expect(identity.or(logout)).toBeVisible();
  if (await logout.isVisible()) await confirm(page, logout);
  await identity.selectOption(actorKey);
  await confirm(page, '进入保密求助区');
  await expect(logout).toBeVisible();
  const session = await apiGet<ProtectedSession>(page.request, `${protectedContract.prefix}/session`, false);
  expect(session.actor.role).toBe(actorKey.startsWith('student') ? 'student' : 'protector');
  expect('memberships' in session).toBe(false);
  return session;
}
export async function confirm(page: Page, target: string | Locator) {
  const button = typeof target === 'string' ? page.getByRole('button', { name: target, exact: true }) : target;
  await expect(button).toBeVisible();
  const form = button.locator('xpath=ancestor::form[1]');
  const scope = await form.count() ? form : page;
  const checks = scope.locator('input[type="checkbox"][required]:visible, input[type="checkbox"][aria-required="true"]:visible');
  await expect(checks.first(), 'key write requires a visible required acknowledgement').toBeVisible();
  for (const check of await checks.all()) await check.check();
  await button.click();
}
export async function uiWrite<T>(page: Page, target: string | Locator, path: string): Promise<T> {
  const received = page.waitForResponse(response => new URL(response.url()).pathname === path && response.request().method() === 'POST');
  await confirm(page, target);
  const response = await received;
  expect(new URL(response.url()).origin, 'browser calls only the Web same-origin proxy').toBe(runnerOrigin('WEB_ORIGIN'));
  expect([200, 201], await response.text()).toContain(response.status());
  const headers = response.request().headers();
  expect(headers['x-csrf-token']).toBeTruthy();
  expect(headers['idempotency-key']).toBeTruthy();
  return response.json() as Promise<T>;
}
export const readCase = (page: Page, record: Pick<ProtectedCaseView, 'id' | 'schoolId'>) => apiGet<ProtectedCaseView>(page.request, casePath(record), false);
export async function openCase(page: Page, record: Pick<ProtectedCaseView, 'id' | 'schoolId'>) {
  await page.getByTestId(`protected-case-open-${record.id}`).click();
  const view = await readCase(page, record);
  await expect(page.getByText(view.statement, { exact: true }).first()).toBeVisible();
}
export async function recordEntry(page: Page, record: ProtectedCaseView, kind: string, text: string): Promise<ProtectedCaseView> {
  await page.getByLabel('记录类型', { exact: true }).selectOption(kind);
  await page.getByLabel('记录正文', { exact: true }).fill(text);
  const result = await uiWrite<ProtectedCaseView>(page, '保存处理记录', `${casePath(record)}/entries`);
  expect(result.entries.some(entry => entry.kind === kind && entry.text === text)).toBe(true);
  return result;
}
export async function waitingFixture(overrides: Partial<ProtectedCaseInput> = {}): Promise<ProtectedCaseView> {
  return apiActor('student-a', async (request, session) => {
    const record = await apiPost<ProtectedCaseView>(request, session, `${schoolPath(session.schoolId)}/cases`, {
      statement: unique('本人陈述'), involvedActorIds: [], noticeVersion: protectedContract.policyVersion, acknowledged: true, ...overrides,
    } satisfies ProtectedCaseInput);
    expect(record.status).toBe('waiting');
    return record;
  });
}
export async function claimedFixture(overrides: Partial<ProtectedCaseInput> = {}): Promise<ProtectedCaseView> {
  const waiting = await waitingFixture(overrides);
  return apiActor('protector-a', async (request, session) => {
    const record = await apiPost<ProtectedCaseView>(request, session, `${casePath(waiting)}/claim`, { expectedVersion: waiting.version });
    expect(record.status).toBe('received');
    return record;
  });
}
export async function browserGet(page: Page, path: string): Promise<{ status: number; data: unknown }> {
  return page.evaluate(async endpoint => {
    const response = await fetch(endpoint, { credentials: 'same-origin' });
    return { status: response.status, data: await response.json() as unknown };
  }, path);
}
export function apiError(result: { status: number; data: unknown }, status: number, secrets: string[] = []) {
  expect(result.status).toBe(status);
  expect(result.data).not.toBeNull();
  expect(Object.keys(result.data as object).sort()).toEqual(['code', 'message', 'requestId']);
  for (const field of Object.values(result.data as Record<string, unknown>)) {
    expect(typeof field).toBe('string');
    expect(field).toBeTruthy();
  }
  for (const secret of secrets) expect(JSON.stringify(result.data)).not.toContain(secret);
}
export async function noOverflow(page: Page) {
  const bounds = await page.evaluate(() => ({ width: window.innerWidth, document: document.documentElement.scrollWidth, body: document.body.scrollWidth }));
  expect(bounds.document).toBeLessThanOrEqual(bounds.width + 1);
  expect(bounds.body).toBeLessThanOrEqual(bounds.width + 1);
}
export function localDeadline(hours = 1): string {
  // Tests explicitly use Asia/Shanghai; a datetime-local field has no UTC suffix.
  return new Date(Date.now() + (hours + 8) * 3_600_000).toISOString().slice(0, 16);
}
