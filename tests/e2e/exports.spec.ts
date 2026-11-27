import { expect, test } from '@playwright/test';
import { chooseActor, seedIds } from './helpers';

// FR-15 browser acceptance through the real UI: the teacher creates a class
// roster export, the list turns ready, and the download returns the restricted
// CSV with the allow-list header. Revocation/authorization matrix is covered by
// integration tests; e2e never touches the database.
test('teacher creates exports through the UI and downloads the restricted CSV', async ({ page }) => {
  await chooseActor(page, 'teacher-a');
  await page.getByRole('button', { name: '信息导出', exact: true }).click();
  await expect(page.getByRole('heading', { name: '导出任务列表', exact: true })).toBeVisible();

  // class_roster: no date-range inputs for this kind.
  await page.getByLabel('授权班级', { exact: true }).selectOption(seedIds.classA);
  await page.getByRole('button', { name: '提交导出任务', exact: true }).click();
  await expect(page.getByText('导出任务已创建。下载时会再次核对任教权限，撤权后立即失效。', { exact: true })).toBeVisible();
  const rosterRow = page.getByRole('row', { name: /班级名册/ });
  await expect(rosterRow.filter({ hasText: '已就绪' }).first()).toBeVisible();

  // attendance_summary: the conditional date fields appear and are required.
  await page.getByLabel('导出类型', { exact: true }).selectOption('attendance_summary');
  await expect(page.getByLabel('开始日期', { exact: true })).toBeVisible();
  await page.getByLabel('授权班级', { exact: true }).selectOption(seedIds.classA);
  await page.getByLabel('开始日期', { exact: true }).fill('2024-01-01');
  await page.getByLabel('结束日期', { exact: true }).fill('2024-01-07');
  await page.getByRole('button', { name: '提交导出任务', exact: true }).click();
  const summaryRow = page.getByRole('row', { name: /考勤汇总/ });
  await expect(summaryRow.filter({ hasText: '已就绪' }).first()).toBeVisible();
  await expect(summaryRow.first().getByText('2024/1/1 至 2024/1/7', { exact: false })).toBeVisible();

  // Every download goes through a fresh server-side authorization check; fetch
  // with the page session and assert the restricted allow-list CSV header.
  const rosterHref = await rosterRow.first().getByRole('link', { name: '下载班级名册导出文件' }).getAttribute('href');
  expect(rosterHref).toMatch(/^\/v1\/schools\/[^/]+\/export-jobs\/[^/]+\/download$/);
  const roster = await page.request.get(rosterHref!);
  expect(roster.status(), `GET ${rosterHref}: ${await roster.text()}`).toBe(200);
  expect(roster.headers()['content-type']).toBe('text/csv; charset=utf-8');
  const rosterBody = await roster.body();
  expect([...rosterBody.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
  const rosterText = rosterBody.toString('utf8');
  expect(rosterText.startsWith('\uFEFF')).toBe(true);
  expect(rosterText.replace(/^\uFEFF/, '').startsWith('student_id,class_name,student_name')).toBe(true);

  const summaryHref = await summaryRow.first().getByRole('link', { name: '下载考勤汇总导出文件' }).getAttribute('href');
  const summary = await page.request.get(summaryHref!);
  expect(summary.status(), `GET ${summaryHref}: ${await summary.text()}`).toBe(200);
  expect(summary.headers()['content-type']).toBe('text/csv; charset=utf-8');
  const summaryBody = await summary.body();
  expect([...summaryBody.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
  const summaryText = summaryBody.toString('utf8');
  expect(summaryText.startsWith('\uFEFF')).toBe(true);
  expect(summaryText.replace(/^\uFEFF/, '').startsWith('attendance_date,kind,count')).toBe(true);
});

// Failed jobs keep their original kind and scope so a retry can reuse them
// without asking the teacher to fill the form again. The list is stubbed
// because the seeded fixtures only contain a delivered job.
test('failed export job offers a retry that resubmits its original scope', async ({ page }) => {
  const requesterId = '40000000-0000-4000-8000-000000000001';
  const failed = { id: '40000000-0000-4000-8000-000000000140', schoolId: seedIds.schoolA, requesterId,
    kind: 'attendance_summary', scope: { classId: seedIds.classA, dateFrom: '2024-01-01', dateTo: '2024-01-07' },
    state: 'failed', createdAt: '2026-01-01T00:00:00.000Z', readyAt: null, version: 1 };
  const ready = { id: '40000000-0000-4000-8000-000000000141', schoolId: seedIds.schoolA, requesterId,
    kind: 'class_roster', scope: { classId: seedIds.classA },
    state: 'ready', createdAt: '2026-01-01T00:00:00.000Z', readyAt: '2026-01-01T00:00:01.000Z', version: 2 };

  await chooseActor(page, 'teacher-a');
  await page.route(/\/v1\/schools\/[^/]+\/export-jobs\?limit=20$/, route => route.fulfill({ json: { items: [failed, ready], nextCursor: null } }));
  let submitted: unknown;
  await page.route(/\/v1\/schools\/[^/]+\/export-jobs$/, async route => {
    submitted = route.request().postDataJSON();
    await route.fulfill({ json: { ...failed, id: '40000000-0000-4000-8000-000000000142', state: 'queued' } });
  });
  await page.getByRole('button', { name: '信息导出', exact: true }).click();
  await expect(page.getByRole('heading', { name: '导出任务列表', exact: true })).toBeVisible();

  const failedRow = page.getByRole('row', { name: /考勤汇总/ });
  const readyRow = page.getByRole('row', { name: /班级名册/ });
  await expect(failedRow.getByRole('button', { name: '重试', exact: true })).toBeVisible();
  await expect(readyRow.getByRole('button', { name: '重试', exact: true })).toHaveCount(0);

  await failedRow.getByRole('button', { name: '重试', exact: true }).click();
  await expect(page.getByText('已重新提交导出任务；下载仍会重新核对权限。', { exact: true })).toBeVisible();
  expect(submitted).toEqual({ kind: 'attendance_summary', classId: seedIds.classA, dateFrom: '2024-01-01', dateTo: '2024-01-07' });
});

test('guardians never see the controlled exports tab', async ({ page }) => {
  await chooseActor(page, 'guardian-a');
  await expect(page.getByRole('button', { name: '信息导出', exact: true })).toHaveCount(0);
});
