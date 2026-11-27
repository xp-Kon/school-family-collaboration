import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import type { AttendanceSummary, LeaveList } from '../../packages/contracts/src/index';
import {
  seedIds, origin, apiBase, schoolPath, leavePath, unique, apiGet, chooseActor,
  openD3, confirmWrite, selectAttendanceDate, openLeave, openAttendance, readLeave, readAttendance,
  attendanceForDate, pendingFixture, attendanceFixture, assertNoHorizontalOverflow,
} from './d3-helpers';

// The runner supplies real isolated PostgreSQL/API/Worker/Vite. This file runs
// before notifications/operations: do not revoke any shared seeded relationship.
// datetime-local entries below intentionally use the school's Asia/Shanghai zone.
test.use({ timezoneId: 'Asia/Shanghai' });

test('guardian UI draft/submit → teacher approval → independent absence → correction and live summary/history', async ({ page, browser }) => {
  const date = '2026-11-18';
  const reason = unique('仅申请人可见的必要说明');
  await chooseActor(page, 'guardian-a');
  await openD3(page);
  await page.getByRole('button', { name: '新建请假', exact: true }).click();
  await page.getByLabel('请假学生', { exact: true }).selectOption(seedIds.studentA);
  await page.getByLabel('开始时间', { exact: true }).fill(`${date}T08:00`);
  await page.getByLabel('结束时间', { exact: true }).fill(`${date}T12:00`);
  await page.getByLabel('请假类别', { exact: true }).selectOption('personal');
  await page.getByLabel('必要说明', { exact: true }).fill(reason);
  // Draft may also carry a confirmation, but submit/decision/correction must.
  for (const checkbox of await page.locator('input[type="checkbox"]:visible').all()) await checkbox.check();
  await page.getByRole('button', { name: '保存请假草稿', exact: true }).click();
  await expect.poll(async () => (await apiGet<LeaveList>(page.request, `${leavePath}?limit=50`)).items.filter(item => item.reason === reason).length).toBe(1);
  const draft = (await apiGet<LeaveList>(page.request, `${leavePath}?limit=50`)).items.find(item => item.reason === reason)!;
  expect(draft.status).toBe('draft');
  expect(Date.parse(draft.startsAt)).toBe(Date.parse(`${date}T08:00:00+08:00`));
  expect(Date.parse(draft.endsAt)).toBe(Date.parse(`${date}T12:00:00+08:00`));
  await openLeave(page, draft.id);
  await confirmWrite(page, '提交请假');
  await expect.poll(async () => (await readLeave(page, draft.id)).status).toBe('pending');

  const context = await browser.newContext({ baseURL: origin, timezoneId: 'Asia/Shanghai' });
  try {
    const teacher = await context.newPage();
    await chooseActor(teacher, 'teacher-a');
    await openD3(teacher);
    await openLeave(teacher, draft.id);
    const waiting = await readLeave(teacher, draft.id);
    expect(waiting.reason).toBeNull();
    expect(waiting.category).toBeNull();
    await expect(teacher.getByText(reason, { exact: true })).toHaveCount(0);
    await teacher.getByLabel('审批说明', { exact: true }).fill('合成审批：仅确认必要时间区间，不推断实际到离校。');
    await confirmWrite(teacher, '批准请假');
    await expect.poll(async () => (await readLeave(teacher, draft.id)).status).toBe('approved');
    const approved = await readLeave(teacher, draft.id);
    expect(approved.version).toBe(waiting.version + 1);
    const untouched = await attendanceForDate(teacher, date);
    expect(untouched.items).toHaveLength(0);
    await selectAttendanceDate(teacher, date);
    const emptySummary = await apiGet<AttendanceSummary>(teacher.request, `${schoolPath}/attendance-summary?classId=${seedIds.classA}&date=${date}`);
    expect(emptySummary.total).toBe(0);
    await teacher.getByRole('button', { name: '记录实际考勤', exact: true }).click();
    await teacher.getByLabel('考勤学生', { exact: true }).selectOption(seedIds.studentA);
    await teacher.getByLabel('时段', { exact: true }).selectOption('morning');
    await teacher.getByLabel('实际情况', { exact: true }).selectOption('absent');
    await teacher.getByLabel('发生时间', { exact: true }).fill(`${date}T08:30`);
    const source = unique('现场点名来源');
    const note = unique('未观察到到校待核实');
    await teacher.getByLabel('记录来源', { exact: true }).fill(source);
    await teacher.getByLabel('观察说明', { exact: true }).fill(note);
    await confirmWrite(teacher, '保存考勤记录');
    await expect.poll(async () => (await attendanceForDate(teacher, date)).items.length).toBe(1);
    const absent = (await attendanceForDate(teacher, date)).items[0]!;
    expect(absent.kind).toBe('absent');
    expect(absent.verification).toBe('pending');
    expect(absent.matchedLeaveId).toBe(draft.id);
    expect(absent.workItem?.status).toBe('open');
    expect(absent.workItem?.ownerId).toBeTruthy();
    expect(absent.workItem?.nextAction).toBeTruthy();
    expect(absent.followup?.status).toBe('draft');
    expect(JSON.stringify(absent)).not.toMatch(/逃学|家庭失职|心理问题/);
    await openAttendance(teacher, absent.id);
    await expect(teacher.getByText(note, { exact: true }).first()).toBeVisible();
    await teacher.getByRole('button', { name: '核实并更正', exact: true }).click();
    await teacher.getByLabel('核实结果', { exact: true }).selectOption('missing_record');
    const correctionReason = unique('更正理由');
    const evidence = unique('人工核实依据');
    await teacher.getByLabel('更正理由', { exact: true }).fill(correctionReason);
    await teacher.getByLabel('核实依据', { exact: true }).fill(evidence);
    await confirmWrite(teacher, '确认更正');
    await expect.poll(async () => (await readAttendance(teacher, absent.id)).kind).toBe('missing_record');
    const fixed = await readAttendance(teacher, absent.id);
    expect(fixed.verification).toBe('verified');
    expect(fixed.workItem?.status).toBe('resolved');
    expect(fixed.followup?.status).toBe('invalidated');
    expect(fixed.history).toHaveLength(2);
    expect(fixed.history.some(revision => revision.kind === 'absent' && revision.note === note)).toBe(true);
    expect(fixed.history.some(revision => revision.kind === 'missing_record' && revision.evidence === evidence)).toBe(true);
    await expect(teacher.getByText(evidence, { exact: true }).first()).toBeVisible();
    await expect(teacher.getByText(note, { exact: true }).first()).toBeVisible();
    const summary = await apiGet<AttendanceSummary>(teacher.request, `${schoolPath}/attendance-summary?classId=${seedIds.classA}&date=${date}`);
    expect(summary.counts.absent).toBe(0);
    expect(summary.counts.missing_record).toBe(1);
    expect(summary.pending).toBe(0);
    expect(summary.total).toBe(1);
    // The parent gets current facts without any mutation control.
    await selectAttendanceDate(page, date, false);
    await openAttendance(page, absent.id);
    expect((await readAttendance(page, absent.id)).kind).toBe('missing_record');
    await expect(page.getByRole('button', { name: '核实并更正', exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: '记录实际考勤', exact: true })).toHaveCount(0);
  } finally { await context.close(); }
});

test('failed network approval stays pending; explicit retry preserves the original idempotency key and real server effect', async ({ page, browser }) => {
  const waiting = await pendingFixture(browser, '2026-11-19');
  await chooseActor(page, 'teacher-a2');
  await openD3(page);
  await openLeave(page, waiting.id);
  await page.getByLabel('审批说明', { exact: true }).fill('合成故障验收：失败不可伪装为已批准。');
  const pattern = `**/v1/schools/${seedIds.schoolA}/leave-requests/${waiting.id}/decisions`;
  const attempts: { key: string | undefined; body: string | null }[] = [];
  await page.route(pattern, async route => {
    const request = route.request();
    if (request.method() !== 'POST') return route.continue();
    attempts.push({ key: request.headers()['idempotency-key'], body: request.postData() });
    if (attempts.length === 1) await route.abort('failed'); // fault only; never fulfill a synthetic success
    else await route.continue();
  });
  try {
    await confirmWrite(page, '批准请假');
    await expect(page.getByRole('alert').filter({ hasText: /失败|网络|重试|未成功/ })).toBeVisible();
    const stillPending = await readLeave(page, waiting.id);
    expect(stillPending.status).toBe('pending');
    expect(stillPending.version).toBe(waiting.version);
    expect(stillPending.decidedAt).toBeNull();
    await expect(page.getByText(/审批成功|请假已批准/, { exact: false })).toHaveCount(0);
    expect(attempts).toHaveLength(1);
    expect(attempts[0]!.key).toBeTruthy();
    await expect(page.getByRole('button', { name: '以原请求重试', exact: true })).toBeEnabled();
    await page.getByRole('button', { name: '以原请求重试', exact: true }).click();
    await expect.poll(async () => (await readLeave(page, waiting.id)).status).toBe('approved');
    expect(attempts).toHaveLength(2);
    expect(attempts[1]).toEqual(attempts[0]);
    const approved = await readLeave(page, waiting.id);
    expect(approved.version).toBe(waiting.version + 1);
    expect(approved.decidedBy).toBe('40000000-0000-4000-8000-000000000006');
    expect((await attendanceForDate(page, '2026-11-19')).items).toHaveLength(0);
  } finally { await page.unroute(pattern); }
});

test('390px long text remains usable; guardians see current attendance but never teacher write actions', async ({ page, browser }) => {
  const longText = `${unique('移动端长说明')} ${'仅用于合成流程验收。'.repeat(30)} ${'LongUnbrokenSyntheticText'.repeat(12)}`;
  const waiting = await pendingFixture(browser, '2026-11-20', longText);
  const record = await attendanceFixture(browser, '2026-11-20', { note: longText });
  await page.setViewportSize({ width: 390, height: 844 });
  const guardian = await chooseActor(page, 'guardian-a');
  await openD3(page);
  await openLeave(page, waiting.id);
  await expect(page.getByText(longText, { exact: true }).first()).toBeVisible();
  await assertNoHorizontalOverflow(page);
  const withdraw = page.getByRole('button', { name: '撤回请假', exact: true });
  await withdraw.scrollIntoViewIfNeeded();
  await expect(withdraw).toBeInViewport();
  await expect(page.getByRole('button', { name: '批准请假', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '驳回请假', exact: true })).toHaveCount(0);
  await selectAttendanceDate(page, '2026-11-20', false);
  await openAttendance(page, record.id);
  await expect(page.getByText(longText, { exact: true }).first()).toBeVisible();
  await assertNoHorizontalOverflow(page);
  for (const name of ['记录实际考勤', '补充到离校事件', '核实并更正']) {
    await expect(page.getByRole('button', { name, exact: true })).toHaveCount(0);
  }
  // Hidden buttons are not the authority boundary: the real API also refuses.
  const denied = await page.request.post(`${apiBase}${schoolPath}/attendance-corrections`, {
    headers: { Origin: origin, 'X-CSRF-Token': guardian.csrfToken, 'Idempotency-Key': randomUUID() },
    data: { attendanceId: record.id, expectedVersion: record.version, kind: 'missing_record', reason: '无权限', evidence: '不可写入' },
  });
  expect([403, 404]).toContain(denied.status());
  expect((await readAttendance(page, record.id)).version).toBe(record.version);
  await openD3(page);
  await openLeave(page, waiting.id);
  await confirmWrite(page, '撤回请假');
  await expect.poll(async () => (await readLeave(page, waiting.id)).status).toBe('withdrawn');
  expect((await readAttendance(page, record.id)).kind, 'leave cancellation never erases actual observations').toBe('absent');
});

test('teacher appends actual arrival/departure events through UI without overwriting earlier evidence', async ({ page, browser }) => {
  const record = await attendanceFixture(browser, '2026-11-21', { kind: 'arrived', occurredAt: '2026-11-20T23:50:00Z' });
  await chooseActor(page, 'teacher-a2');
  await selectAttendanceDate(page, '2026-11-21');
  await openAttendance(page, record.id);
  await page.getByRole('button', { name: '补充到离校事件', exact: true }).click();
  await page.getByLabel('实际情况', { exact: true }).selectOption('departed');
  await page.getByLabel('发生时间', { exact: true }).fill('2026-11-21T11:30');
  const source = unique('离校事件来源');
  await page.getByLabel('记录来源', { exact: true }).fill(source);
  await page.getByLabel('观察说明', { exact: true }).fill('合成实际离校观察，与请假审批无关。');
  await confirmWrite(page, '保存补充事件');
  await expect.poll(async () => (await readAttendance(page, record.id)).kind).toBe('departed');
  const result = await readAttendance(page, record.id);
  expect(result.attendanceDate).toBe('2026-11-21');
  expect(result.verification).toBe('verified');
  expect(result.history).toHaveLength(2);
  expect(result.history.some(revision => revision.id === record.history[0]!.id && revision.kind === 'arrived')).toBe(true);
  expect(result.history.some(revision => revision.kind === 'departed' && revision.source === source)).toBe(true);
  await expect(page.getByText(source, { exact: true }).first()).toBeVisible();
  const list = await attendanceForDate(page, '2026-11-21');
  expect(list.items.filter(item => item.studentId === seedIds.studentA && item.slot === 'morning')).toHaveLength(1);
});

for (const resource of ['attendance', 'attendance-summary']) {
  test(`${resource} authorization denial clears the open observation form and reloads authorized context`, async ({ page }) => {
    await chooseActor(page, 'teacher-a');
    await selectAttendanceDate(page, '2026-11-22');
    await expect(page.getByRole('button', { name: '刷新授权数据', exact: true })).toBeEnabled();
    await page.getByRole('button', { name: '记录实际考勤', exact: true }).click();
    const note = unique('权限拒绝后不可保留的观察');
    await page.getByLabel('考勤学生', { exact: true }).selectOption(seedIds.studentA);
    await page.getByLabel('观察说明', { exact: true }).fill(note);
    let contextReloads = 0;
    let manualContextReload = false;
    page.on('request', request => {
      if (!request.url().endsWith(`${schoolPath}/context`)) return;
      // The topbar refresh below reloads context itself; count the denial-triggered reload that follows.
      if (!manualContextReload) { manualContextReload = true; return; }
      contextReloads++;
    });
    const pattern = `**/v1/schools/${seedIds.schoolA}/${resource}?*`;
    await page.route(pattern, route => {
      const url = new URL(route.request().url());
      url.searchParams.set('classId', seedIds.classB);
      return route.continue({ url: url.toString() });
    });
    try {
      const deniedResponse = page.waitForResponse(response => response.url().includes(`/${resource}?`) && [403, 404].includes(response.status()));
      await page.getByRole('button', { name: '刷新授权数据', exact: true }).click();
      await deniedResponse;
      await expect(page.getByLabel('考勤学生', { exact: true })).toHaveCount(0);
      await expect(page.getByLabel('观察说明', { exact: true })).toHaveCount(0);
      await expect.poll(() => contextReloads).toBe(1);
    } finally { await page.unroute(pattern); }
    await openD3(page, '实际考勤');
    await page.getByRole('button', { name: '记录实际考勤', exact: true }).click();
    await expect(page.getByLabel('观察说明', { exact: true })).toHaveValue('');
    await expect(page.getByLabel('考勤学生', { exact: true })).toHaveValue('');
  });
}
