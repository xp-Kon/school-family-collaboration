import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import type { ProtectedCaseView, ProtectedIdentityView, ProtectedPolicy, ProtectedQueue, ProtectedSession, ProtectedTransferResult } from '../../packages/contracts/src/protected';
import { protectedPolicyCopy } from '../../packages/contracts/src/protected';
import { seedIds, type SchoolContext, type Session } from '../../packages/contracts/src/index';
import {
  contract, ids, unique, schoolPath, casePath, runnerOrigin, apiGet, apiPost, apiActor,
  chooseProtected, confirm, uiWrite, readCase, openCase, recordEntry, waitingFixture,
  claimedFixture, browserGet, apiError, noOverflow, localDeadline,
} from './protected-helpers';

test.use({ timezoneId: 'Asia/Shanghai' });
// Additive tests: the existing 12 Core/D3 browser tests remain untouched. These
// use the real runner API/PostgreSQL/proxy; route interception only aborts faults.

test('student UI reports first protector → conflict denied → other protector explicitly receives, records, reviews and responds → student appeals', async ({ page, browser }) => {
  test.setTimeout(90_000);
  const student = await chooseProtected(page, 'student-a');
  const statement = unique('涉及首位保护人员的本人陈述');
  await page.getByRole('button', { name: '提交保密求助', exact: true }).click();
  for (const notice of [protectedPolicyCopy.confidentialityNotice, protectedPolicyCopy.availabilityNotice, protectedPolicyCopy.emergencyGuidance]) {
    await expect(page.getByText(notice, { exact: true }).first()).toBeVisible();
  }
  await page.getByLabel('求助陈述', { exact: true }).fill(statement);
  const involved = page.getByLabel('涉及人员', { exact: true });
  await expect(involved).toHaveAttribute('multiple', '');
  await involved.selectOption([ids.protectorA, ids.teacherA, ids.guardianA]);
  let record = await uiWrite<ProtectedCaseView>(page, '确认提交求助', `${schoolPath(student.schoolId)}/cases`);
  expect(record.status).toBe('waiting');
  expect(record.owner).toBeNull();
  expect(record.receivedAt).toBeNull();
  expect(record.nextAction).toBe('await_staff');
  await expect(page.getByText(/已处理成功|保护已完成|已经解决/)).toHaveCount(0);
  const conflictContext = await browser.newContext({ baseURL: runnerOrigin('WEB_ORIGIN') });
  const receivingContext = await browser.newContext({ baseURL: runnerOrigin('WEB_ORIGIN'), timezoneId: 'Asia/Shanghai' });
  try {
    const conflict = await conflictContext.newPage();
    await chooseProtected(conflict, 'protector-a');
    const queue = await browserGet(conflict, `${schoolPath(student.schoolId)}/intake-queue?limit=50`);
    expect(queue.status).toBe(200);
    expect((queue.data as ProtectedQueue).items.some(item => item.id === record.id)).toBe(false);
    expect(JSON.stringify(queue.data)).not.toContain(statement);
    await expect(conflict.getByTestId(`protected-case-claim-${record.id}`)).toHaveCount(0);
    await expect(conflict.getByTestId(`protected-case-open-${record.id}`)).toHaveCount(0);
    apiError(await browserGet(conflict, casePath(record)), 404, [statement]);
    await expect(conflict.getByText(statement, { exact: true })).toHaveCount(0);

    const staff = await receivingContext.newPage();
    await chooseProtected(staff, 'protector-a2');
    const metadata = await browserGet(staff, `${schoolPath(student.schoolId)}/intake-queue?limit=50`);
    expect(metadata.status).toBe(200);
    const queueItem = (metadata.data as ProtectedQueue).items.find(item => item.id === record.id);
    expect(queueItem).toBeTruthy();
    expect(Object.keys(queueItem!).sort()).toEqual(['id', 'staffing', 'submittedAt', 'version']);
    await expect(staff.getByText(statement, { exact: true })).toHaveCount(0);
    apiError(await browserGet(staff, casePath(record)), 404, [statement]);
    record = await uiWrite<ProtectedCaseView>(staff, staff.getByTestId(`protected-case-claim-${record.id}`), `${casePath(record)}/claim`);
    expect(record.status).toBe('received');
    expect(record.owner?.id).toBe(ids.protectorA2);
    expect(record.receivedAt).toBeTruthy();
    await openCase(staff, record);
    record = await uiWrite<ProtectedCaseView>(staff, '开始人工处理', `${casePath(record)}/transitions`);
    expect(record.status).toBe('in_progress');
    const observation = unique('人工观察并非学生陈述');
    const decision = unique('人工决定不代表学生认可');
    record = await recordEntry(staff, record, 'observation', observation);
    record = await recordEntry(staff, record, 'decision', decision);
    record = await uiWrite<ProtectedCaseView>(staff, '提交复核', `${casePath(record)}/transitions`);
    expect(record.status).toBe('review_pending');
    const review = unique('人工复核');
    const response = unique('明确提供给学生的回应');
    record = await recordEntry(staff, record, 'review', review);
    record = await recordEntry(staff, record, 'response', response);
    record = await uiWrite<ProtectedCaseView>(staff, '确认结案', `${casePath(record)}/transitions`);
    expect(record.status).toBe('closed');
    expect(record.entries.some(entry => entry.text === statement && entry.kind === 'statement')).toBe(true);
    expect(record.entries.some(entry => entry.text === observation && entry.kind === 'observation')).toBe(true);
    expect(record.entries.some(entry => entry.text === decision && entry.kind === 'decision')).toBe(true);

    await chooseProtected(page, 'student-a');
    await openCase(page, record);
    await expect(page.getByText(response, { exact: true }).first()).toBeVisible();
    for (const hidden of [observation, decision, review]) await expect(page.getByText(hidden, { exact: true })).toHaveCount(0);
    const studentView = await readCase(page, record);
    expect(studentView.entries.every(entry => ['statement', 'response', 'appeal'].includes(entry.kind))).toBe(true);
    expect(studentView.accessGrants).toEqual([]);
    expect(studentView.canReadIdentity).toBe(false);
    for (const name of ['记录正文', '授权人员', '身份查看理由']) await expect(page.getByLabel(name, { exact: true })).toHaveCount(0);
    const appealText = unique('学生不同意结案并请求重新处理');
    await page.getByLabel('申诉说明', { exact: true }).fill(appealText);
    const appealed = await uiWrite<ProtectedCaseView>(page, '提交申诉', `${casePath(record)}/appeals`);
    expect(appealed.status).toBe('appealed');
    expect(appealed.entries.some(entry => entry.kind === 'appeal' && entry.text === appealText)).toBe(true);
    expect((await readCase(staff, record)).status).toBe('appealed');
    apiError(await browserGet(conflict, casePath(record)), 404, [statement, response, appealText]);
  } finally {
    await conflictContext.close();
    await receivingContext.close();
  }
});

test('real network abort cannot fake success; explicit retry sends the same key/body to the real server exactly once', async ({ page }) => {
  const record = await claimedFixture();
  await chooseProtected(page, 'protector-a');
  await openCase(page, record);
  const text = unique('网络故障期间不得显示已经保存');
  await page.getByLabel('记录类型', { exact: true }).selectOption('observation');
  await page.getByLabel('记录正文', { exact: true }).fill(text);
  const pattern = `**${casePath(record)}/entries`;
  const attempts: { key: string | undefined; csrf: string | undefined; body: string | null }[] = [];
  await page.route(pattern, async route => {
    const request = route.request();
    if (request.method() !== 'POST') return route.continue();
    attempts.push({ key: request.headers()['idempotency-key'], csrf: request.headers()['x-csrf-token'], body: request.postData() });
    if (attempts.length === 1) await route.abort('failed');
    else await route.continue(); // Never fulfill a synthetic successful response.
  });
  try {
    await confirm(page, '保存处理记录');
    await expect(page.getByRole('alert').filter({ hasText: /失败|网络|重试|未成功/ })).toBeVisible();
    const unchanged = await readCase(page, record);
    expect(unchanged.version).toBe(record.version);
    expect(unchanged.entries.some(entry => entry.text === text)).toBe(false);
    await expect(page.getByText(/记录已保存|保存成功|处理成功/)).toHaveCount(0);
    expect(attempts).toHaveLength(1);
    expect(attempts[0]!.key).toBeTruthy();
    expect(attempts[0]!.csrf).toBeTruthy();
    const retried = page.waitForResponse(response => new URL(response.url()).pathname === `${casePath(record)}/entries` && response.request().method() === 'POST');
    await confirm(page, '以原请求重试');
    expect([200, 201]).toContain((await retried).status());
    expect(attempts).toHaveLength(2);
    expect(attempts[1]).toEqual(attempts[0]);
    const saved = await readCase(page, record);
    expect(saved.version).toBe(record.version + 1);
    expect(saved.entries.filter(entry => entry.text === text)).toHaveLength(1);
    await expect(page.getByText(text, { exact: true }).first()).toBeVisible();
  } finally { await page.unroute(pattern); }
});

test('390px long text, private student projection, append-only supplement and scoped HttpOnly browser cookie remain usable', async ({ page }) => {
  const statement = `${unique('移动端陈述')} ${'测试长陈述仅用于验收。'.repeat(80)} ${'UnbrokenSyntheticText'.repeat(40)}`;
  const staffOnly = unique('学生不可见的人工调查');
  let record = await claimedFixture({ statement });
  record = await apiActor('protector-a', async (request, session) => {
    const observed = await apiPost<ProtectedCaseView>(request, session, `${casePath(record)}/entries`, { expectedVersion: record.version, kind: 'observation', text: staffOnly });
    return apiPost<ProtectedCaseView>(request, session, `${casePath(record)}/entries`, { expectedVersion: observed.version, kind: 'response', text: unique('测试可见回应') });
  });
  await page.setViewportSize({ width: 390, height: 844 });
  const session = await chooseProtected(page, 'student-a');
  await openCase(page, record);
  await expect(page.getByText(statement, { exact: true }).first()).toBeVisible();
  await expect(page.getByText(staffOnly, { exact: true })).toHaveCount(0);
  expect(JSON.stringify(await readCase(page, record))).not.toContain(staffOnly);
  await noOverflow(page);
  const supplement = unique('新的学生补充不会覆盖原陈述');
  await page.getByLabel('补充陈述', { exact: true }).fill(supplement);
  const submit = page.getByRole('button', { name: '保存补充陈述', exact: true });
  await submit.scrollIntoViewIfNeeded();
  await expect(submit).toBeInViewport();
  const result = await uiWrite<ProtectedCaseView>(page, submit, `${casePath(record)}/statements`);
  expect(result.statement).toBe(statement);
  expect(result.entries.some(entry => entry.kind === 'statement' && entry.text === supplement)).toBe(true);
  expect(result.entries.every(entry => ['statement', 'response', 'appeal'].includes(entry.kind))).toBe(true);
  await noOverflow(page);
  for (const name of ['保存处理记录', '确认求助授权', '按保护目的查看身份', '开始人工处理', '确认结案']) await expect(page.getByRole('button', { name, exact: true })).toHaveCount(0);
  const cookie = (await page.context().cookies()).find(cookie => cookie.name === contract.cookie.name);
  expect(cookie).toBeTruthy();
  expect(cookie!.path).toBe(contract.cookie.path);
  expect(cookie!.httpOnly).toBe(true);
  expect(cookie!.sameSite).toBe('Strict');
  const browserStorage = await page.evaluate(() => ({ cookie: document.cookie, local: JSON.stringify(localStorage), session: JSON.stringify(sessionStorage) }));
  expect(browserStorage.cookie).not.toContain(contract.cookie.name);
  expect(JSON.stringify(browserStorage)).not.toContain(cookie!.value);
  expect(JSON.stringify(browserStorage)).not.toContain(statement);
  const denied = await page.request.post(`${runnerOrigin('WEB_ORIGIN')}${casePath(record)}/entries`, {
    headers: { Origin: runnerOrigin('WEB_ORIGIN'), 'X-CSRF-Token': session.csrfToken, 'Idempotency-Key': randomUUID() },
    data: { expectedVersion: result.version, kind: 'decision', text: unique('越权决定') },
  });
  expect([403, 404]).toContain(denied.status());
  expect((await readCase(page, record)).version).toBe(result.version);
});

test('UI write grant and UI revocation immediately clear a stale recipient form on real 404; no phantom saved entry', async ({ page, browser }) => {
  let record = await claimedFixture();
  await chooseProtected(page, 'protector-a');
  await openCase(page, record);
  await page.getByLabel('授权人员', { exact: true }).selectOption(ids.readerA);
  await page.getByLabel('授权权限', { exact: true }).selectOption('write');
  await page.getByLabel('授权截止时间', { exact: true }).fill(localDeadline());
  record = await uiWrite<ProtectedCaseView>(page, '确认求助授权', `${casePath(record)}/access-grants`);
  const grant = record.accessGrants.find(item => item.actorId === ids.readerA && item.revokedAt === null)!;
  expect(grant.permission).toBe('write');
  expect(grant.purpose).toBe('case_support');
  const recipientContext = await browser.newContext({ baseURL: runnerOrigin('WEB_ORIGIN') });
  try {
    const recipient = await recipientContext.newPage();
    await chooseProtected(recipient, 'protector-reader-a');
    await openCase(recipient, record);
    const unsaved = unique('撤权后必须清除的未提交正文');
    await recipient.getByLabel('记录类型', { exact: true }).selectOption('observation');
    await recipient.getByLabel('记录正文', { exact: true }).fill(unsaved);
    await expect(recipient.getByRole('button', { name: '按保护目的查看身份', exact: true })).toHaveCount(0);
    const revoked = await uiWrite<ProtectedCaseView>(page, page.getByTestId(`protected-grant-revoke-${grant.id}`), `${casePath(record)}/access-grants/${grant.id}/revoke`);
    expect(revoked.accessGrants.find(item => item.id === grant.id)?.revokedAt).toBeTruthy();
    const denial = recipient.waitForResponse(response => new URL(response.url()).pathname === `${casePath(record)}/entries` && response.request().method() === 'POST');
    await confirm(recipient, '保存处理记录');
    const denied = await denial;
    apiError({ status: denied.status(), data: await denied.json() }, 404, [record.statement, unsaved]);
    await expect(recipient.getByRole('status').filter({ hasText: /^登录状态或授权已变化。本地求助内容、原请求、选择、表单与身份查看结果已清空。$/ })).toBeVisible();
    await expect(recipient.getByLabel('记录正文', { exact: true })).toHaveCount(0);
    await expect(recipient.getByText(record.statement, { exact: true })).toHaveCount(0);
    await expect(recipient.getByTestId(`protected-case-open-${record.id}`)).toHaveCount(0);
    expect(await recipient.locator('body').innerText()).not.toContain(unsaved);
    apiError(await browserGet(recipient, casePath(record)), 404, [record.statement, unsaved]);
    expect((await readCase(page, record)).entries.some(entry => entry.text === unsaved)).toBe(false);
  } finally { await recipientContext.close(); }
});

test('identity result and open form disappear after remote UI handover; old owner identical identity replay is denied', async ({ page, browser }) => {
  let record = await claimedFixture();
  const owner = await chooseProtected(page, 'protector-a');
  await openCase(page, record);
  const reason = unique('仅为保护回应查看临时可见身份');
  await page.getByLabel('身份查看理由', { exact: true }).fill(reason);
  const identityRequest = page.waitForRequest(request => new URL(request.url()).pathname === `${casePath(record)}/identity-access` && request.method() === 'POST');
  const identity = await uiWrite<ProtectedIdentityView>(page, '按保护目的查看身份', `${casePath(record)}/identity-access`);
  const original = await identityRequest;
  expect(original.postDataJSON()).toMatchObject({ purpose: 'safeguarding_response', reason });
  await expect(page.getByText(identity.displayName, { exact: true }).first()).toBeVisible();
  const unsaved = unique('交接后必须清除的未提交观察');
  await page.getByLabel('记录类型', { exact: true }).selectOption('observation');
  await page.getByLabel('记录正文', { exact: true }).fill(unsaved);
  const transferContext = await browser.newContext({ baseURL: runnerOrigin('WEB_ORIGIN') });
  const receiverContext = await browser.newContext({ baseURL: runnerOrigin('WEB_ORIGIN') });
  try {
    const transferPage = await transferContext.newPage();
    await chooseProtected(transferPage, 'protector-a');
    await openCase(transferPage, record);
    await transferPage.getByLabel('接管人员', { exact: true }).selectOption(ids.protectorA2);
    const transferred = await uiWrite<ProtectedTransferResult>(transferPage, '确认交接', `${casePath(record)}/handover`);
    expect(Object.keys(transferred).sort()).toEqual(['id', 'status', 'version']);
    expect(transferred.status).toBe('transferred');
    await expect(transferPage.getByText(record.statement, { exact: true })).toHaveCount(0);
    const denial = page.waitForResponse(response => new URL(response.url()).pathname === `${casePath(record)}/entries` && response.request().method() === 'POST');
    await confirm(page, '保存处理记录');
    const denied = await denial;
    apiError({ status: denied.status(), data: await denied.json() }, 404, [record.statement, unsaved]);
    for (const label of ['记录正文', '身份查看理由', '授权人员']) await expect(page.getByLabel(label, { exact: true })).toHaveCount(0);
    await expect(page.getByText(identity.displayName, { exact: true })).toHaveCount(0);
    await expect(page.getByText(record.statement, { exact: true })).toHaveCount(0);
    const bodyText = await page.locator('body').innerText();
    expect(bodyText).not.toContain(unsaved);
    expect(bodyText).not.toContain(reason);
    const replay = await page.request.post(`${runnerOrigin('WEB_ORIGIN')}${casePath(record)}/identity-access`, {
      headers: { Origin: runnerOrigin('WEB_ORIGIN'), 'X-CSRF-Token': owner.csrfToken, 'Idempotency-Key': original.headers()['idempotency-key']! }, data: original.postDataJSON(),
    });
    apiError({ status: replay.status(), data: await replay.json() }, 404, [identity.displayName, identity.studentId, reason]);
    const receiver = await receiverContext.newPage();
    await chooseProtected(receiver, 'protector-a2');
    await openCase(receiver, record);
    record = await readCase(receiver, record);
    expect(record.owner?.id).toBe(ids.protectorA2);
    expect(record.canWrite).toBe(true);
    expect(record.entries.some(entry => entry.text === unsaved)).toBe(false);
    await recordEntry(receiver, record, 'observation', unique('接管人的真实人工记录'));
  } finally {
    await transferContext.close();
    await receiverContext.close();
  }
});

test('all designated receivers involved stays visibly waiting/unavailable with emergency guidance, not handled', async ({ page }) => {
  const student = await chooseProtected(page, 'student-a');
  const policy = await apiGet<ProtectedPolicy>(page.request, `${schoolPath(student.schoolId)}/policy`, false);
  await page.getByRole('button', { name: '提交保密求助', exact: true }).click();
  await page.getByLabel('求助陈述', { exact: true }).fill(unique('全部保护人员被涉及'));
  await page.getByLabel('涉及人员', { exact: true }).selectOption(policy.staff.map(person => person.id));
  const record = await uiWrite<ProtectedCaseView>(page, '确认提交求助', `${schoolPath(student.schoolId)}/cases`);
  expect(record.status).toBe('waiting');
  expect(record.staffing).toBe('unavailable');
  expect(record.owner).toBeNull();
  expect(record.receivedAt).toBeNull();
  expect(record.nextAction).toBe('await_staff');
  await openCase(page, record);
  await expect(page.getByText(/暂无.*可.*人员|无人.*接收|暂不可用|无法.*接收|unavailable/).first()).toBeVisible();
  await expect(page.getByText(protectedPolicyCopy.emergencyGuidance, { exact: true }).first()).toBeVisible();
  await expect(page.getByText(/^(?:处理成功|已处理|已解决|已接收并处理)[。！!]?$/)).toHaveCount(0);
});

test('Protected cookie coexists with Core session; Core D1–D3 UI/read views remain intact with no automatic projection', async ({ page }) => {
  await page.goto(runnerOrigin('WEB_ORIGIN'));
  await page.getByLabel('合成身份', { exact: true }).selectOption('teacher-a');
  await page.getByRole('button', { name: '进入工作台', exact: true }).click();
  await expect(page.getByRole('button', { name: '退出登录', exact: true })).toBeVisible();
  const coreSession = await apiGet<Session>(page.request, '/v1/session', false);
  const coreSchool = `/v1/schools/${seedIds.schoolA}`;
  const endpoints = [`${coreSchool}/context`, `${coreSchool}/notifications?limit=50`, `${coreSchool}/leave-requests?limit=50`, `${coreSchool}/attendance?limit=50`];
  const before = new Map<string, unknown>();
  for (const endpoint of endpoints) before.set(endpoint, await apiGet(page.request, endpoint, false));
  const context = before.get(endpoints[0]!) as SchoolContext;
  expect(context.students.length).toBeGreaterThan(0);
  // Import runs may add students without a guardian relationship; the core
  // relationship view only lists rows backed by an existing relationship.
  const related = context.relationships[0];
  expect(related).toBeTruthy();
  const student = await chooseProtected(page, 'student-a');
  expect(coreSession.user.id).not.toBe(student.actor.id);
  const cookies = await page.context().cookies();
  expect(cookies.some(cookie => cookie.name === contract.cookie.name && cookie.path === contract.cookie.path && cookie.httpOnly)).toBe(true);
  await page.getByRole('button', { name: '提交保密求助', exact: true }).click();
  const statement = unique('不会进入Core通知请假考勤');
  await page.getByLabel('求助陈述', { exact: true }).fill(statement);
  await page.getByLabel('涉及人员', { exact: true }).selectOption([ids.teacherA, ids.guardianA]);
  const record = await uiWrite<ProtectedCaseView>(page, '确认提交求助', `${schoolPath(student.schoolId)}/cases`);
  expect(await apiGet<Session>(page.request, '/v1/session', false)).toEqual(coreSession);
  expect(await apiGet<ProtectedSession>(page.request, `${contract.prefix}/session`, false)).toEqual(student);
  expect(await page.context().cookies()).toEqual(cookies);
  for (const endpoint of endpoints) {
    const after = await apiGet(page.request, endpoint, false);
    expect(after).toEqual(before.get(endpoint));
    expect(JSON.stringify(after)).not.toContain(statement);
    expect(JSON.stringify(after)).not.toContain(record.id);
  }
  await page.goto(runnerOrigin('WEB_ORIGIN'));
  await expect(page.getByRole('button', { name: '退出登录', exact: true })).toBeVisible();
  await page.getByRole('button', { name: '通知协作', exact: true }).click();
  await expect(page.getByRole('button', { name: /新建草稿/ })).toBeVisible();
  await page.getByRole('button', { name: '关系与权限', exact: true }).click();
  await expect(page.getByRole('rowheader', { name: related!.studentName, exact: false }).first()).toBeVisible();
  await page.getByRole('button', { name: '请假与考勤', exact: true }).click();
  await expect(page.getByRole('button', { name: '请假与考勤', exact: true })).toHaveAttribute('aria-expanded', 'true');
  await expect(page.getByRole('button', { name: '请假申请', exact: true })).toHaveAttribute('aria-current', 'page');
  await page.getByRole('button', { name: '实际考勤', exact: true }).click();
  await expect(page.getByRole('button', { name: '实际考勤', exact: true })).toHaveAttribute('aria-current', 'page');
  await expect(page.getByLabel('考勤日期', { exact: true })).toBeVisible();
  await expect(page.getByText(statement, { exact: true })).toHaveCount(0);
});
