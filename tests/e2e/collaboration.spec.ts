import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import pg from 'pg';
import { expect, test, type Browser, type Locator, type Page } from '@playwright/test';
import type { Session } from '../../packages/contracts/src/index';
import type { AppointmentList, AppointmentSlotView, AppointmentView } from '../../packages/contracts/src/collaboration';
import {
  seedIds, origin, apiBase, schoolPath, apiGet, apiPost, apiActor, chooseActor,
  assertNoHorizontalOverflow,
} from './d3-helpers';
import { openWorkspaceNav } from './helpers';

// Real browser -> same-origin proxy -> API -> temporary PostgreSQL only.
// No success JSON mocks, no seed restoration, no real messages/notifications.
const slotPath = `${schoolPath}/appointment-slots`;
const appointmentPath = `${schoolPath}/appointments`;
const unique = (label: string) => `合成D4浏览器-${label}-${randomUUID()}`;
const pathFor = (view: Pick<AppointmentView, 'id'>) => `${appointmentPath}/${view.id}`;
const detail = (page: Page) => page.getByRole('region', { name: '预约详情工作区', exact: true });
const read = (page: Page, view: Pick<AppointmentView, 'id'>) => apiGet<AppointmentView>(page.request, pathFor(view));
const shanghaiTime = (value: string) => `${new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
}).format(new Date(value))}（北京时间）`;

test.use({ timezoneId: 'Asia/Shanghai' });
test.beforeEach(() => {
  // Existing helpers have development fallbacks; these new tests refuse them.
  expect(process.env.BASE_URL, 'use the isolated E2E runner').toBeTruthy();
  expect(process.env.WEB_ORIGIN).toBeTruthy();
  expect(new URL(apiBase).hostname).toBe('127.0.0.1');
  expect(['3000', '55432']).not.toContain(new URL(apiBase).port);
});

async function openD4(page: Page) {
  await openWorkspaceNav(page);
  const parent = page.getByRole('button', { name: '预约与行动', exact: true });
  if (await parent.getAttribute('aria-expanded') !== 'true') await parent.click();
  await page.getByRole('button', { name: '预约时段', exact: true }).click();
  await expect(parent).toHaveAttribute('aria-expanded', 'true');
  await expect(page.getByRole('button', { name: '预约时段', exact: true })).toHaveAttribute('aria-current', 'page');
  await expect(page.getByRole('region', { name: '预约与行动工作区', exact: true })).toBeVisible();
}
async function openSlot(page: Page, slot: AppointmentSlotView, studentId = seedIds.studentA) {
  await openWorkspaceNav(page);
  await page.getByRole('button', { name: '预约时段', exact: true }).click();
  await page.getByRole('button', { name: '刷新授权数据', exact: true }).click();
  await page.getByLabel('预约孩子', { exact: true }).selectOption(studentId);
  const button = page.getByRole('button', { name: `打开预约时段：${slot.hostName}，${shanghaiTime(slot.startsAt)}`, exact: true });
  await expect(button).toBeVisible();
  await button.click();
  await expect(page.getByRole('form', { name: '预约沟通', exact: true })).toBeVisible();
}
async function openAppointment(page: Page, view: AppointmentView) {
  await openWorkspaceNav(page);
  await page.getByRole('button', { name: '我的预约与行动', exact: true }).click();
  await page.getByRole('button', { name: '刷新授权数据', exact: true }).click();
  await page.getByRole('button', { name: `打开预约：${view.studentName}，${view.topic}`, exact: true }).click();
  await expect(detail(page).getByText(view.topic, { exact: true })).toBeVisible();
}
async function submit(page: Page, name: string, formName?: string) {
  const scope: Page | Locator = formName ? page.getByRole('form', { name: formName, exact: true }) : page;
  for (const checkbox of await scope.locator('input[type="checkbox"][required]:visible').all()) await checkbox.check();
  await scope.getByRole('button', { name, exact: true }).click();
}
async function uiWrite<T>(page: Page, name: string, path: string, formName?: string): Promise<T> {
  const received = page.waitForResponse(response => new URL(response.url()).pathname === path && response.request().method() === 'POST');
  await submit(page, name, formName);
  const response = await received;
  expect(new URL(response.url()).origin).toBe(new URL(origin).origin);
  expect([200, 201], await response.text()).toContain(response.status());
  expect(response.request().headers()['x-csrf-token']).toBeTruthy();
  expect(response.request().headers()['idempotency-key']).toBeTruthy();
  return response.json() as Promise<T>;
}
async function advance(page: Page, view: AppointmentView, name: string, suffix: string, formName?: string) {
  const result = await uiWrite<AppointmentView>(page, name, `${pathFor(view)}/${suffix}`, formName);
  expect(result.id).toBe(view.id);
  expect(result.version).toBe(view.version + 1);
  return result;
}
async function fillFact(page: Page, text: string, source = unique('事实来源')) {
  await page.getByRole('button', { name: '追加事实或分歧', exact: true }).click();
  await page.getByLabel('记录类型', { exact: true }).selectOption('fact');
  await page.getByLabel('记录内容', { exact: true }).fill(text);
  await page.getByLabel('事实来源', { exact: true }).fill(source);
  await page.getByLabel('事实发生时间（学校时区）', { exact: true }).fill('2027-01-14T08:00');
  return source;
}
async function propose(page: Page, view: AppointmentView, description: string, supersedesId?: string) {
  await page.getByRole('button', { name: '提出行动建议', exact: true }).click();
  if (supersedesId) await page.getByLabel('替代旧行动（可选）', { exact: true }).selectOption(supersedesId);
  await page.getByLabel('行动目标', { exact: true }).fill(description);
  await page.getByLabel('行动负责人', { exact: true }).selectOption(view.guardianId);
  await page.getByLabel('行动截止时间（学校时区）', { exact: true }).fill('2027-01-24T18:00');
  await page.getByLabel('成功标准', { exact: true }).fill('合成标准：共同核对一次计划，不评价家庭。');
  return advance(page, view, '保存行动提案', 'actions', '提出行动建议');
}
async function respond(page: Page, view: AppointmentView, decision: 'accept' | 'decline', note: string) {
  const action = view.actions.at(-1)!;
  await page.getByRole('button', { name: `本人回应行动：${action.description}`, exact: true }).click();
  await page.getByLabel('本人决定', { exact: true }).selectOption(decision);
  await page.getByRole('form', { name: '本人行动确认', exact: true }).getByRole('textbox').fill(note);
  return advance(page, view, '确认本人回应', `actions/${action.id}/respond`, '本人行动确认');
}
async function review(page: Page, view: AppointmentView, outcome: 'adjust' | 'not_improved', text: string) {
  await page.getByRole('button', { name: '主持教师复核', exact: true }).click();
  await page.getByLabel('复核结论', { exact: true }).selectOption(outcome);
  await page.getByLabel('复核说明', { exact: true }).fill(text);
  return advance(page, view, '保存复核结论', 'review', '主持教师复核');
}
async function fixtureSlot(browser: Browser, day: string, capacity = 1) {
  return apiActor(browser, 'teacher-a', (request, session) => apiPost<AppointmentSlotView>(request, session, slotPath, {
    classId: seedIds.classA, startsAt: `${day}T09:00:00+08:00`, endsAt: `${day}T10:00:00+08:00`, capacity,
  }));
}
async function fixture(browser: Browser, day: string, topic = unique('API准备的预约')) {
  const slot = await fixtureSlot(browser, day);
  const appointment = await apiActor(browser, 'guardian-a', (request, session) => apiPost<AppointmentView>(request, session, appointmentPath, {
    slotId: slot.id, expectedVersion: slot.version, studentId: seedIds.studentA, topic, channel: 'phone',
  }));
  return { slot, appointment };
}

test('two real identities: host creates slot → guardian books → fact/action → explicit decline → adjustment/replacement/accept → no improvement → guardian appeal', async ({ page, browser }) => {
  test.setTimeout(90_000);
  const host = await chooseActor(page, 'teacher-a');
  await openD4(page);
  await page.getByRole('button', { name: '创建预约时段', exact: true }).click();
  await page.getByLabel('预约班级', { exact: true }).selectOption(seedIds.classA);
  await page.getByLabel('时段开始时间', { exact: true }).fill('2027-01-14T09:00');
  await page.getByLabel('时段结束时间', { exact: true }).fill('2027-01-14T10:00');
  await page.getByLabel('预约容量（1–10）', { exact: true }).fill('2');
  const slot = await uiWrite<AppointmentSlotView>(page, '创建预约时段', slotPath, '创建预约时段');
  expect(slot.hostId).toBe(host.user.id);
  expect(slot.version).toBe(1);
  expect(Date.parse(slot.startsAt)).toBe(Date.parse('2027-01-14T09:00:00+08:00'));
  const guardianContext = await browser.newContext({ baseURL: origin, timezoneId: 'Asia/Shanghai' });
  try {
    const parent = await guardianContext.newPage();
    const guardian = await chooseActor(parent, 'guardian-a');
    await openD4(parent);
    await openSlot(parent, slot);
    const topic = unique('真实两身份黄金流程');
    await parent.getByLabel('沟通主题', { exact: true }).fill(topic);
    await parent.getByLabel('沟通方式', { exact: true }).selectOption('in_person');
    let v = await uiWrite<AppointmentView>(parent, '确认预约', appointmentPath, '预约沟通');
    expect(v.status).toBe('confirmed');
    expect(v.guardianId).toBe(guardian.user.id);
    expect(v.studentId).toBe(seedIds.studentA);
    expect(v.actions).toHaveLength(0);
    expect(v.entries).toHaveLength(0);
    await openAppointment(page, v);
    const factText = unique('观察事实');
    const source = await fillFact(page, factText);
    v = await advance(page, v, '保存沟通记录', 'entries', '追加沟通记录');
    expect(v.entries[0]).toMatchObject({ kind: 'fact', text: factText, source, authorId: host.user.id });
    const firstProposal = unique('可拒绝的家庭行动');
    v = await propose(page, v, firstProposal);
    expect(v.actions[0]).toMatchObject({ status: 'proposed', ownerId: guardian.user.id, respondedAt: null });
    await expect(page.getByRole('button', { name: `本人回应行动：${firstProposal}`, exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: '主持教师复核', exact: true })).toBeDisabled();
    await openAppointment(parent, v);
    const refusal = unique('本人拒绝的说明');
    v = await respond(parent, v, 'decline', refusal);
    expect(v.actions[0]).toMatchObject({ status: 'declined', responseNote: refusal });
    await expect(detail(parent).getByText(refusal, { exact: true })).toBeVisible();
    await parent.getByRole('button', { name: '追加事实或分歧', exact: true }).click();
    await parent.getByLabel('记录类型', { exact: true }).selectOption('disagreement');
    const disagreement = unique('保留分歧而非覆盖事实');
    await parent.getByLabel('记录内容', { exact: true }).fill(disagreement);
    await expect(parent.getByLabel('事实来源', { exact: true })).toHaveCount(0);
    v = await advance(parent, v, '保存沟通记录', 'entries', '追加沟通记录');
    await openAppointment(page, v);
    v = await review(page, v, 'adjust', unique('教师调整行动')); 
    expect(v.status).toBe('confirmed');
    const oldAction = structuredClone(v.actions[0]!);
    const replacementText = unique('调整后的新提案仍须本人确认');
    v = await propose(page, v, replacementText, oldAction.id);
    expect(v.actions.at(-1)).toMatchObject({ supersedesId: oldAction.id, status: 'proposed', respondedAt: null });
    expect(v.actions.find(item => item.id === oldAction.id)).toEqual(oldAction);
    await expect(page.getByRole('button', { name: '主持教师复核', exact: true })).toBeDisabled();
    await openAppointment(parent, v);
    v = await respond(parent, v, 'accept', '');
    expect(v.actions.at(-1)?.status).toBe('accepted');
    await expect(parent.getByRole('button', { name: `本人回应行动：${firstProposal}`, exact: true })).toHaveCount(0);
    await openAppointment(page, v);
    const reviewText = unique('尚未改善不等于归责');
    v = await review(page, v, 'not_improved', reviewText);
    expect(v.status).toBe('completed');
    expect(v.entries.at(-1)).toMatchObject({ kind: 'review', outcome: 'not_improved', text: reviewText });
    await expect(page.getByRole('button', { name: '对复核提出申诉', exact: true })).toHaveCount(0);
    await openAppointment(parent, v);
    await parent.getByRole('button', { name: '对复核提出申诉', exact: true }).click();
    const appealText = unique('原监护人申诉重开');
    await parent.getByLabel('申诉说明', { exact: true }).fill(appealText);
    v = await advance(parent, v, '提交申诉并重开', 'appeal', '原监护人申诉');
    expect(v.status).toBe('confirmed');
    expect(v.entries.at(-1)).toMatchObject({ kind: 'appeal', text: appealText, authorId: guardian.user.id });
    expect(v.entries.some(entry => entry.text === factText)).toBe(true);
    expect(v.entries.some(entry => entry.text === disagreement)).toBe(true);
    expect(v.entries.some(entry => entry.text === reviewText)).toBe(true);
    expect(v.actions.find(item => item.id === oldAction.id)).toEqual(oldAction);
    await expect(detail(parent).getByText(appealText, { exact: true })).toBeVisible();
    expect((await apiGet<AppointmentSlotView>(page.request, `${slotPath}/${slot.id}`)).version).toBe(slot.version);
  } finally { await guardianContext.close(); }
});

test('a real POST commits, its response is lost: explicit original-key retry does not duplicate the fact or version', async ({ page, browser }) => {
  const { appointment } = await fixture(browser, '2027-01-15');
  await chooseActor(page, 'teacher-a');
  await openD4(page);
  await openAppointment(page, appointment);
  const text = unique('已提交但丢失响应');
  await fillFact(page, text);
  const path = `${pathFor(appointment)}/entries`, pattern = `**${path}`;
  const attempts: { key: string | undefined; body: string | null }[] = [];
  let committed: AppointmentView | undefined;
  await page.route(pattern, async route => {
    const request = route.request();
    if (request.method() !== 'POST') return route.continue();
    attempts.push({ key: request.headers()['idempotency-key'], body: request.postData() });
    if (attempts.length === 1) {
      const response = await route.fetch(); // Actual server write BEFORE transport fault.
      expect([200, 201], await response.text()).toContain(response.status());
      committed = await response.json() as AppointmentView;
      await response.dispose();
      await route.abort('failed');
    } else await route.continue();
  });
  try {
    await submit(page, '保存沟通记录', '追加沟通记录');
    await expect(page.getByRole('alert').filter({ hasText: /未提交|无法连接/ })).toBeVisible();
    expect(committed?.version).toBe(appointment.version + 1);
    const persisted = await read(page, appointment);
    expect(persisted.entries.filter(entry => entry.text === text)).toHaveLength(1);
    expect(persisted.version).toBe(appointment.version + 1);
    expect(attempts).toHaveLength(1);
    expect(attempts[0]!.key).toBeTruthy();
    await expect(page.getByRole('button', { name: '刷新授权数据', exact: true })).toBeDisabled();
    await expect(page.getByRole('button', { name: '我的预约与行动', exact: true })).toBeDisabled();
    await expect(page.getByRole('status').filter({ hasText: '已追加沟通记录' })).toHaveCount(0);
    const replay = await uiWrite<AppointmentView>(page, '以原请求重试', path);
    expect(attempts).toHaveLength(2);
    expect(attempts[1]).toEqual(attempts[0]);
    expect(replay.version).toBe(persisted.version);
    expect(replay.entries).toEqual(persisted.entries);
    expect((await read(page, appointment)).entries.filter(entry => entry.text === text)).toHaveLength(1);
    await expect(detail(page).getByText(text, { exact: true })).toBeVisible();
  } finally { await page.unroute(pattern); }
});

test('capacity conflict is real and does not pretend to book; user must clear conflict and reload', async ({ page, browser }) => {
  const slot = await fixtureSlot(browser, '2027-01-16', 1);
  await chooseActor(page, 'guardian-a');
  await openD4(page);
  await openSlot(page, slot);
  const topic = unique('容量竞争的未提交预约');
  await page.getByLabel('沟通主题', { exact: true }).fill(topic);
  await page.getByLabel('沟通方式', { exact: true }).selectOption('phone');
  // A different, freshly synthesized guardian/student wins the single seat.
  const other = await freshGuardian(browser);
  try {
    const winner = await apiPost<AppointmentView>(other.context.request, other.session, appointmentPath, {
      slotId: slot.id, expectedVersion: slot.version, studentId: other.studentId, topic: unique('唯一成功预约'), channel: 'phone',
    });
    const received = page.waitForResponse(response => new URL(response.url()).pathname === appointmentPath && response.request().method() === 'POST');
    await submit(page, '确认预约', '预约沟通');
    expect((await received).status()).toBe(409);
    await expect(page.getByRole('alert').filter({ hasText: /冲突/ })).toBeVisible();
    await expect(page.getByRole('button', { name: '以原请求重试', exact: true })).toHaveCount(0);
    const ours = await apiGet<AppointmentList>(page.request, `${appointmentPath}?limit=50`);
    expect(ours.items.some(item => item.topic === topic || item.id === winner.id)).toBe(false);
    await expect(page.getByRole('status').filter({ hasText: '已确认本次预约' })).toHaveCount(0);
    await page.getByRole('button', { name: '清除冲突，重新加载', exact: true }).click();
    await expect(page.getByLabel('沟通主题', { exact: true })).toHaveCount(0);
    await expect(page.getByRole('region', { name: '预约与行动工作区', exact: true })).toBeVisible();
  } finally { await other.context.close(); }
});

test('390px long topic/fact/action text stays within viewport and owner controls remain usable', async ({ page, browser }) => {
  const topic = `${unique('长主题')}${'LongUnbrokenSyntheticTopic'.repeat(12)}`;
  expect(topic.length).toBeLessThanOrEqual(500);
  const { appointment } = await fixture(browser, '2027-01-17', topic);
  const factText = `${unique('长事实')}${'SyntheticUnbrokenFact'.repeat(75)}`;
  const description = `${unique('长行动')}${'SyntheticUnbrokenAction'.repeat(65)}`;
  const view = await apiActor(browser, 'teacher-a', async (request, session) => {
    const withFact = await apiPost<AppointmentView>(request, session, `${pathFor(appointment)}/entries`, {
      expectedVersion: appointment.version, kind: 'fact', text: factText, source: '合成浏览器移动端', occurredAt: '2027-01-17T08:00:00+08:00',
    });
    return apiPost<AppointmentView>(request, session, `${pathFor(appointment)}/actions`, {
      expectedVersion: withFact.version, description, ownerId: appointment.guardianId,
      dueAt: '2027-01-24T18:00:00+08:00', successCriterion: 'SyntheticCriterion'.repeat(20),
    });
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await chooseActor(page, 'guardian-a');
  await openD4(page);
  await openAppointment(page, view);
  await expect(detail(page).getByText(topic, { exact: true })).toBeVisible();
  await expect(detail(page).getByText(factText, { exact: true })).toBeVisible();
  await assertNoHorizontalOverflow(page);
  const button = page.getByRole('button', { name: `本人回应行动：${description}`, exact: true });
  await button.scrollIntoViewIfNeeded();
  await expect(button).toBeInViewport();
  await button.click();
  await page.getByLabel('本人决定', { exact: true }).selectOption('accept');
  await assertNoHorizontalOverflow(page);
  const result = await advance(page, view, '确认本人回应', `actions/${view.actions[0]!.id}/respond`, '本人行动确认');
  expect(result.actions[0]?.status).toBe('accepted');
  await expect(page.getByRole('button', { name: '主持教师复核', exact: true })).toHaveCount(0);
});

// Admin access is solely for NEW synthetic actors/session/link fixtures. It has
// the same temporary-cluster guard as integration/d3-helpers, never a fallback.
async function temporaryAdmin<T>(run: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  expect(process.env.SYNTHETIC_DEMO).toBe('1');
  expect(process.env.NODE_ENV).not.toBe('production');
  expect(process.env.TEST_ADMIN_DATABASE_URL).toBeTruthy();
  expect(process.env.DATABASE_URL).toBeTruthy();
  const admin = new URL(process.env.TEST_ADMIN_DATABASE_URL!);
  const runtime = new URL(process.env.DATABASE_URL!);
  expect(admin.host).toBe(runtime.host);
  expect(admin.pathname).toBe(runtime.pathname);
  expect(admin.hostname).toBe('127.0.0.1');
  expect(admin.port).toBeTruthy();
  expect(admin.port).not.toBe('55432');
  expect(new URL(apiBase).port).not.toBe('3000');
  const pool = new pg.Pool({ connectionString: admin.href, max: 1, connectionTimeoutMillis: 10_000 });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`stsf:school:${seedIds.schoolA}`]);
    const value = await run(client);
    await client.query('COMMIT');
    return value;
  } catch (error) { await client.query('ROLLBACK'); throw error; }
  finally { client.release(); await pool.end(); }
}
async function freshGuardian(browser: Browser) {
  const actorId = randomUUID(), studentId = randomUUID(), linkId = randomUUID();
  const displayName = unique('全新监护人'), token = randomBytes(32).toString('hex');
  const sha = (value: string) => createHash('sha256').update(value).digest('hex');
  const csrfToken = createHmac('sha256', token).update('stsf:csrf:v1').digest('hex');
  await temporaryAdmin(async client => {
    await client.query('INSERT INTO auth.accounts(id,actor_key,display_name) VALUES ($1,$2,$3)', [actorId, `d4-browser-${actorId}`, displayName]);
    await client.query("INSERT INTO core.memberships(school_id,id,user_id,display_name,role) VALUES ($1,$2,$2,$3,'guardian')", [seedIds.schoolA, actorId, displayName]);
    await client.query('INSERT INTO core.students(school_id,id,class_id,name) VALUES ($1,$2,$3,$4)', [seedIds.schoolA, studentId, seedIds.classA, unique('全新学生')]);
    await client.query('INSERT INTO core.guardian_links(school_id,id,guardian_id,student_id,verified) VALUES ($1,$2,$3,$4,true)', [seedIds.schoolA, linkId, actorId, studentId]);
    await client.query("INSERT INTO auth.sessions(token_hash,account_id,csrf_hash,expires_at) VALUES ($1,$2,$3,now()+interval '2 hours')", [sha(token), actorId, sha(csrfToken)]);
  });
  const context = await browser.newContext({ baseURL: origin, timezoneId: 'Asia/Shanghai' });
  await context.addCookies([{ name: 'stsf_session', value: token, domain: new URL(origin).hostname, path: '/v1', httpOnly: true, sameSite: 'Strict', secure: false }]);
  const session = await apiGet<Session>(context.request, '/v1/session');
  expect(session.user.id).toBe(actorId);
  expect(session.csrfToken).toBe(csrfToken);
  return { context, session, studentId, linkId };
}

test('real newly-created guardian loses their link: write denial clears detail/form and replay cannot disclose committed text', async ({ browser }) => {
  const slot = await fixtureSlot(browser, '2027-01-18');
  const actor = await freshGuardian(browser);
  try {
    const appointment = await apiPost<AppointmentView>(actor.context.request, actor.session, appointmentPath, {
      slotId: slot.id, expectedVersion: slot.version, studentId: actor.studentId, topic: unique('失权应清空的正文'), channel: 'phone',
    });
    const entryKey = randomUUID();
    const body = { expectedVersion: appointment.version, kind: 'disagreement', text: unique('已提交的分歧正文') };
    const recorded = await apiPost<AppointmentView>(actor.context.request, actor.session, `${pathFor(appointment)}/entries`, body, entryKey);
    const page = await actor.context.newPage();
    await page.goto('/');
    await openD4(page);
    await openAppointment(page, recorded);
    const unsent = unique('撤权后不可保留的表单草稿');
    await fillFact(page, unsent);
    await expect(detail(page).getByText(body.text, { exact: true })).toBeVisible();
    await temporaryAdmin(client => client.query('UPDATE core.guardian_links SET revoked_at=now(),version=version+1 WHERE school_id=$1 AND id=$2 AND guardian_id=$3', [seedIds.schoolA, actor.linkId, actor.session.user.id]));
    const denied = page.waitForResponse(response => new URL(response.url()).pathname === `${pathFor(recorded)}/entries` && response.request().method() === 'POST');
    await submit(page, '保存沟通记录', '追加沟通记录');
    expect((await denied).status()).toBe(404);
    await expect(page.getByLabel('记录内容', { exact: true })).toHaveCount(0);
    await expect(page.getByRole('form', { name: '追加沟通记录', exact: true })).toHaveCount(0);
    await expect(page.getByText(appointment.topic, { exact: true })).toHaveCount(0);
    await expect(page.getByText(body.text, { exact: true })).toHaveCount(0);
    await expect(page.locator(`input[value*="${unsent}"], textarea:has-text("${unsent}")`)).toHaveCount(0);
    const replay = await actor.context.request.post(`${apiBase}${pathFor(recorded)}/entries`, {
      headers: { Origin: origin, 'X-CSRF-Token': actor.session.csrfToken, 'Idempotency-Key': entryKey }, data: body,
    });
    expect(replay.status()).toBe(404);
    const error = await replay.json() as Record<string, unknown>;
    expect(Object.keys(error).sort()).toEqual(['code', 'message', 'requestId']);
    expect(JSON.stringify(error)).not.toContain(body.text);
    const retained = await apiActor(browser, 'teacher-a', request => apiGet<AppointmentView>(request, pathFor(recorded)));
    expect(retained.version).toBe(recorded.version);
    expect(retained.entries.some(entry => entry.text === unsent)).toBe(false);
    expect(retained.entries.some(entry => entry.text === body.text)).toBe(true);
  } finally { await actor.context.close(); }
});
