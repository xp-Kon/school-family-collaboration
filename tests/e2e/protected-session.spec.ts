import { expect, test, type APIResponse, type Page, type Route } from '@playwright/test';
import type { ProtectedActorKey, ProtectedCaseView, ProtectedIdentityView, ProtectedSession } from '../../packages/contracts/src/protected';
import { apiActor, apiGet, apiPost, casePath, chooseProtected, claimedFixture, confirm, contract, ids, openCase, readCase, schoolPath, uiWrite, unique } from './protected-helpers';

test.use({ timezoneId: 'Asia/Shanghai' });

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (cause: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

// The first request reaches the real API and commits before its actual response
// is delayed/lost. Subsequent requests also use the real API, never fixture JSON.
async function holdResponse<T>(page: Page, path: string, method = 'POST') {
  const fetched = deferred<{ status: number; data: T }>();
  const release = deferred<'deliver' | 'drop'>();
  const finished = deferred<void>();
  const attempts: { key?: string; csrf?: string; body: string | null }[] = [];
  const pattern = `**${path}`;
  let intercepted = false;
  const handler = async (route: Route) => {
    if (route.request().method() !== method) return route.continue();
    const request = route.request();
    attempts.push({ key: request.headers()['idempotency-key'], csrf: request.headers()['x-csrf-token'], body: request.postData() });
    if (intercepted) return route.continue();
    intercepted = true;
    let response: APIResponse | undefined;
    try {
      response = await route.fetch({ timeout: 10_000 });
      fetched.resolve({ status: response.status(), data: await response.json() as T });
      const disposition = await release.promise;
      // Session invalidation deliberately aborts this browser request. The
      // already-committed server response may therefore have no live consumer.
      if (disposition === 'drop') await route.abort('failed').catch(() => {});
      else await route.fulfill({ response }).catch(() => {});
    } catch (cause) {
      fetched.reject(cause);
      await route.abort('failed').catch(() => {});
    } finally {
      try { await response?.dispose(); } finally { finished.resolve(); }
    }
  };
  await page.route(pattern, handler);
  return {
    fetched: fetched.promise, finished: finished.promise, attempts,
    release: (disposition: 'deliver' | 'drop') => release.resolve(disposition),
    async dispose() {
      release.resolve('deliver');
      if (intercepted) await finished.promise;
      await page.unroute(pattern, handler);
    },
  };
}

async function resume(page: Page) {
  await page.bringToFront();
  // Headless tabs do not consistently emit native focus when brought forward.
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
}

async function identityCommand(page: Page) {
  await page.getByLabel('身份查看理由', { exact: true }).fill(unique('仅为本案保护回应'));
  await confirm(page, '按保护目的查看身份');
}

test('committed but lost write keeps its original key despite a read error and failed focus verification', async ({ page }) => {
  const record = await claimedFixture();
  const queuePattern = `**${schoolPath(record.schoolId)}/intake-queue?*`;
  const sessionPattern = `**${contract.prefix}/session`;
  const abortRead = (route: Route) => route.abort('failed');
  await page.route(queuePattern, abortRead);
  await chooseProtected(page, 'protector-a');
  await openCase(page, record);
  const text = unique('已经提交但浏览器尚未获知');
  await page.getByLabel('记录类型', { exact: true }).selectOption('observation');
  await page.getByLabel('记录正文', { exact: true }).fill(text);
  const held = await holdResponse<ProtectedCaseView>(page, `${casePath(record)}/entries`);
  try {
    await confirm(page, '保存处理记录');
    const committed = await held.fetched;
    expect([200, 201]).toContain(committed.status);
    expect(committed.data.version).toBe(record.version + 1);
    expect(committed.data.entries.filter(entry => entry.text === text)).toHaveLength(1);
    const queue = page.getByRole('region', { name: '待接收元数据队列' });
    await expect(queue.getByRole('alert')).toBeVisible();
    await expect(page.getByRole('button', { name: '重新读取当前授权', exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: '刷新授权数据', exact: true })).toBeDisabled();
    await expect(page.getByRole('button', { name: '刷新求助授权', exact: true })).toBeDisabled();
    held.release('drop');
    await held.finished;
    await expect(page.getByText('写入结果不确定。', { exact: false })).toBeVisible();
    await expect(page.getByRole('button', { name: '重新读取当前授权', exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: '清除失败并刷新授权，重新确认', exact: true })).toHaveCount(0);

    await page.route(sessionPattern, abortRead);
    await resume(page);
    await expect(page.getByRole('button', { name: '重试会话复核', exact: true })).toBeVisible();
    await expect(page.getByText(record.statement, { exact: true }).first()).toBeHidden();
    await expect(page.getByLabel('记录正文', { exact: true })).toBeHidden();
    await expect(page.getByRole('button', { name: '以原请求重试', exact: true })).toBeHidden();
    expect(held.attempts).toHaveLength(1);
    await page.unroute(sessionPattern, abortRead);
    await page.getByRole('button', { name: '重试会话复核', exact: true }).click();
    await expect(page.getByLabel('记录正文', { exact: true })).toHaveValue(text);
    await expect(page.getByLabel('记录正文', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: '刷新求助授权', exact: true })).toBeDisabled();
    const retried = await uiWrite<ProtectedCaseView>(page, '以原请求重试', `${casePath(record)}/entries`);
    expect(retried.version).toBe(committed.data.version);
    expect(held.attempts).toHaveLength(2);
    expect(held.attempts[0]!.key).toBeTruthy();
    expect(held.attempts[0]!.csrf).toBeTruthy();
    expect(held.attempts[1]).toEqual(held.attempts[0]);
    const saved = await readCase(page, record);
    expect(saved.version).toBe(record.version + 1);
    expect(saved.entries.filter(entry => entry.text === text)).toHaveLength(1);
    await expect(page.getByText(text, { exact: true }).first()).toBeVisible();
  } finally {
    await held.dispose();
    await page.unroute(sessionPattern, abortRead);
    await page.unroute(queuePattern, abortRead);
  }
});

test('a delayed real identity success waits through a failed session check without replaying the POST', async ({ page }) => {
  const record = await claimedFixture();
  await chooseProtected(page, 'protector-a');
  await openCase(page, record);
  const held = await holdResponse<ProtectedIdentityView>(page, `${casePath(record)}/identity-access`);
  const sessionPattern = `**${contract.prefix}/session`;
  const abortRead = (route: Route) => route.abort('failed');
  try {
    await identityCommand(page);
    const identity = await held.fetched;
    expect(identity.status).toBe(200);
    await page.route(sessionPattern, abortRead);
    held.release('deliver');
    await held.finished;
    await expect(page.getByRole('button', { name: '重试会话复核', exact: true })).toBeVisible();
    await expect(page.getByText(record.statement, { exact: true }).first()).toBeHidden();
    await expect(page.getByRole('region', { name: '本次保护目的身份查看结果' })).toHaveCount(0);
    expect(held.attempts).toHaveLength(1);
    await page.unroute(sessionPattern, abortRead);
    await page.getByRole('button', { name: '重试会话复核', exact: true }).click();
    const result = page.getByRole('region', { name: '本次保护目的身份查看结果' });
    await expect(result).toBeVisible();
    await expect(result).toContainText(identity.data.displayName);
    await expect(result).toContainText(identity.data.studentId);
    await expect(page.getByText(record.statement, { exact: true }).first()).toBeVisible();
    expect(held.attempts).toHaveLength(1);
  } finally {
    await held.dispose();
    await page.unroute(sessionPattern, abortRead);
  }
});

const switches: { label: string; actor: ProtectedActorKey; focus: boolean }[] = [
  { label: 'focus supersedes an old session response', actor: 'protector-a2', focus: true },
  { label: 'success verifies even when resume events are missed', actor: 'protector-a2', focus: false },
  { label: 'same actor with a new session token also invalidates', actor: 'protector-a', focus: false },
];
for (const scenario of switches) {
  test(`shared-cookie tab switch never renders delayed identity: ${scenario.label}`, async ({ page, context }) => {
    const record = await claimedFixture();
    const original = await chooseProtected(page, 'protector-a');
    await openCase(page, record);
    const draft = unique('身份切换后应丢弃的未提交观察');
    await page.getByLabel('记录正文', { exact: true }).fill(draft);
    const held = await holdResponse<ProtectedIdentityView>(page, `${casePath(record)}/identity-access`);
    let oldSession: Awaited<ReturnType<typeof holdResponse<ProtectedSession>>> | undefined;
    let other: Page | undefined;
    try {
      await identityCommand(page);
      const identity = await held.fetched;
      expect(identity.status).toBe(200);
      await page.evaluate(() => {
        const state = window as Window & { identityWasRendered?: boolean };
        state.identityWasRendered = false;
        new MutationObserver(() => {
          if (document.querySelector('[aria-label="本次保护目的身份查看结果"]')) state.identityWasRendered = true;
        }).observe(document.body, { subtree: true, childList: true });
      });
      if (scenario.focus) {
        oldSession = await holdResponse<ProtectedSession>(page, `${contract.prefix}/session`, 'GET');
        await resume(page);
        // Fail inside Playwright's bounded assertion, so finally still releases
        // the held POST if a regression skips the locked-window session check.
        await expect.poll(() => oldSession!.attempts.length).toBeGreaterThan(0);
        const stale = await oldSession.fetched;
        expect(stale.status).toBe(200);
        expect(stale.data.csrfToken).toBe(original.csrfToken);
        await expect(page.getByRole('region', { name: '登录状态复核' })).toBeVisible();
        await expect(page.getByText(record.statement, { exact: true }).first()).toBeHidden();
      } else {
        // Deliberately miss both resume events: post-success GET /session must
        // independently catch the change, not rely on a focus-only fix.
        await page.evaluate(() => {
          const stop = (event: Event) => event.stopImmediatePropagation();
          window.addEventListener('focus', stop, true);
          document.addEventListener('visibilitychange', stop, true);
        });
      }
      other = await context.newPage(); // Intentionally shares the HttpOnly cookie.
      const switched = await chooseProtected(other, scenario.actor);
      expect(switched.csrfToken).not.toBe(original.csrfToken);
      if (scenario.actor === 'protector-a') expect(switched.actor.id).toBe(original.actor.id);
      else expect(switched.actor.id).not.toBe(original.actor.id);
      await resume(page);
      await expect.poll(() => page.evaluate(() => document.visibilityState)).toBe('visible');
      if (scenario.focus) {
        await expect(page.getByRole('region', { name: '当前登录状态' })).toContainText(switched.actor.displayName);
        oldSession!.release('deliver'); // Late pre-switch /session must not restore A.
        await oldSession!.finished;
      }
      held.release('deliver');
      await held.finished;
      await expect(page.getByRole('region', { name: '当前登录状态' })).toContainText(switched.actor.displayName);
      await expect(page.getByText(record.statement, { exact: true })).toHaveCount(0);
      await expect(page.getByLabel('记录正文', { exact: true })).toHaveCount(0);
      await expect(page.getByLabel('身份查看理由', { exact: true })).toHaveCount(0);
      await expect(page.getByRole('region', { name: '本次保护目的身份查看结果' })).toHaveCount(0);
      expect(await page.evaluate(() => (window as Window & { identityWasRendered?: boolean }).identityWasRendered)).toBe(false);
      const visible = await page.locator('body').innerText();
      expect(visible).not.toContain(draft);
      expect(visible).not.toContain(identity.data.studentId);
      expect(held.attempts).toHaveLength(1);
    } finally {
      // Release every intercepted response even if any assertion/login fails.
      await oldSession?.dispose();
      await held.dispose();
      await other?.close();
    }
  });
}

for (const delayedIdentity of [false, true]) {
  test(`same session loses case access after remote handover: ${delayedIdentity ? 'delayed identity' : 'focus'}`, async ({ page }) => {
    const record = await claimedFixture();
    const original = await chooseProtected(page, 'protector-a');
    await openCase(page, record);
    const draft = unique('同会话失权后必须清除');
    await page.getByLabel('记录正文', { exact: true }).fill(draft);
    const held = delayedIdentity ? await holdResponse<ProtectedIdentityView>(page, `${casePath(record)}/identity-access`) : undefined;
    try {
      if (held) {
        await identityCommand(page);
        expect((await held.fetched).status).toBe(200);
      }
      await page.evaluate(() => {
        const state = window as Window & { identityWasRendered?: boolean };
        state.identityWasRendered = false;
        new MutationObserver(() => {
          if (document.querySelector('[aria-label="本次保护目的身份查看结果"]')) state.identityWasRendered = true;
        }).observe(document.body, { subtree: true, childList: true });
      });
      await apiActor('protector-a', async (request, session) => {
        const transfer = await apiPost<{ status: string }>(request, session, `${casePath(record)}/handover`, {
          expectedVersion: record.version, staffId: ids.protectorA2,
        });
        expect(transfer.status).toBe('transferred');
      });
      const current = await apiGet<ProtectedSession>(page.request, `${contract.prefix}/session`, false);
      expect(current.csrfToken).toBe(original.csrfToken);
      expect(current.actor.id).toBe(original.actor.id);
      if (held) {
        held.release('deliver');
        await held.finished;
      } else await resume(page);
      await expect(page.getByText(record.statement, { exact: true })).toHaveCount(0);
      await expect(page.getByLabel('记录正文', { exact: true })).toHaveCount(0);
      await expect(page.getByRole('region', { name: '本次保护目的身份查看结果' })).toHaveCount(0);
      expect(await page.evaluate(() => (window as Window & { identityWasRendered?: boolean }).identityWasRendered)).toBe(false);
      expect(await page.locator('body').innerText()).not.toContain(draft);
      if (held) expect(held.attempts).toHaveLength(1);
    } finally { await held?.dispose(); }
  });
}
