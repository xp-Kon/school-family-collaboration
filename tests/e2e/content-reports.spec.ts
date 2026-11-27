import { expect, test } from '@playwright/test';
import { chooseActor, openNotification, publishedFixture, uniqueTitle } from './helpers';

// UC-07 closed loop through the real UI: a guardian reports a published notice,
// the authorized teacher dismisses it with a written note, and the reporter
// still sees the recorded at-submission state. The panel only claims what the
// server evidences — a dismissal is a recorded teacher decision, never a
// statement that the reported content was removed or the violation handled.
test('guardian reports a published notice, teacher dismisses with a written note, reporter sees the recorded state', async ({ page, browser }) => {
  const title = uniqueTitle('内容举报闭环');
  await publishedFixture(browser, title);
  const reason = uniqueTitle('举报理由-内容表述不当');

  await chooseActor(page, 'guardian-a');
  await openNotification(page, title);
  await page.getByRole('button', { name: '举报此通知', exact: true }).click();
  await page.getByLabel('举报理由', { exact: true }).fill(reason);
  await page.getByRole('button', { name: '提交举报', exact: true }).click();
  await expect(page.getByText('已提交内容举报', { exact: true })).toBeVisible();
  await expect(page.getByText(/提交时状态：待处理/)).toBeVisible();

  await chooseActor(page, 'teacher-a2');
  await page.getByRole('button', { name: '内容举报处理', exact: true }).click();
  const row = page.getByRole('row').filter({ hasText: title });
  await expect(row.filter({ hasText: '待处理' })).toBeVisible();
  await row.getByRole('button', { name: '打开处置表单' }).click();
  await expect(page.getByText(`举报理由：${reason}`)).toBeVisible();
  await page.getByLabel('核实说明（必填）', { exact: true }).fill('合成E2E-已核对内容与现行要求一致，驳回该举报');
  await page.getByRole('button', { name: '确认核实驳回', exact: true }).click();
  await page.getByRole('button', { name: '确认核实驳回', exact: true }).click();
  await expect(row.filter({ hasText: '已核实驳回' })).toBeVisible();

  await chooseActor(page, 'guardian-a');
  await openNotification(page, title);
  await expect(page.getByText('已提交内容举报', { exact: true })).toBeVisible();
  await expect(page.getByText(/提交时状态：待处理/)).toBeVisible();
  await expect(page.getByRole('button', { name: '举报此通知', exact: true })).toHaveCount(0);
});

// FR-16 disposition: upholding a report hides the notice from every guardian,
// while teachers keep the notice and see it labelled hidden. The panel copy
// states the effect before the teacher decides; the notice text itself is
// never edited by a ruling.
test('teacher upholds a report: the guardian list loses the notice, the teacher keeps it labelled hidden', async ({ page, browser }) => {
  const title = uniqueTitle('举报成立屏蔽');
  await publishedFixture(browser, title);
  const reason = uniqueTitle('举报理由-内容与班级安排不符');

  await chooseActor(page, 'guardian-a');
  await openNotification(page, title);
  await page.getByRole('button', { name: '举报此通知', exact: true }).click();
  await page.getByLabel('举报理由', { exact: true }).fill(reason);
  await page.getByRole('button', { name: '提交举报', exact: true }).click();
  await expect(page.getByText('已提交内容举报', { exact: true })).toBeVisible();

  await chooseActor(page, 'teacher-a2');
  await page.getByRole('button', { name: '内容举报处理', exact: true }).click();
  const row = page.getByRole('row').filter({ hasText: title });
  await expect(row.filter({ hasText: '待处理' })).toBeVisible();
  await row.getByRole('button', { name: '打开处置表单' }).click();
  await page.getByLabel('核实说明（必填）', { exact: true }).fill('合成E2E-经核实举报成立，该通知暂停对家长展示');
  await page.getByRole('button', { name: '确认举报成立（屏蔽通知）', exact: true }).click();
  await page.getByRole('button', { name: '确认举报成立（屏蔽通知）', exact: true }).click();
  await expect(row.filter({ hasText: '举报成立' })).toBeVisible();

  await openNotification(page, title);
  await expect(page.getByRole('button', { name: `打开通知：${title}`, exact: true }).getByText('已屏蔽（对家长不可见）', { exact: true })).toBeVisible();
  await expect(page.getByRole('region', { name: '通知工作区' }).getByText('已屏蔽（对家长不可见）', { exact: true })).toBeVisible();

  await chooseActor(page, 'guardian-a');
  await page.getByRole('button', { name: '通知协作', exact: true }).click();
  await expect(page.getByRole('region', { name: '已授权通知列表' })).toHaveAttribute('aria-busy', 'false');
  await expect(page.getByRole('button', { name: `打开通知：${title}`, exact: true })).toHaveCount(0);
});

// FR-16 appeal loop: the reporter appeals an upheld report from the notice
// detail, the teacher re-decides, and a dismissal of the appeal restores
// guardian visibility. Every ruling is written down.
test('reporter appeals an upheld report, the teacher dismisses the appeal and the notice becomes visible again', async ({ page, browser }) => {
  const title = uniqueTitle('举报申诉二审');
  await publishedFixture(browser, title, '仅用于浏览器验收的合成通知正文。', 'teacher-a2');
  const reason = uniqueTitle('举报理由-表述不当');
  const appealNote = uniqueTitle('申诉理由-申请复核');

  await chooseActor(page, 'teacher-a2');
  await openNotification(page, title);
  await page.getByRole('button', { name: '举报此通知', exact: true }).click();
  await page.getByLabel('举报理由', { exact: true }).fill(reason);
  await page.getByRole('button', { name: '提交举报', exact: true }).click();
  await expect(page.getByText('已提交内容举报', { exact: true })).toBeVisible();

  await chooseActor(page, 'teacher-a');
  await page.getByRole('button', { name: '内容举报处理', exact: true }).click();
  const row = page.getByRole('row').filter({ hasText: title });
  await row.getByRole('button', { name: '打开处置表单' }).click();
  await page.getByLabel('核实说明（必填）', { exact: true }).fill('合成E2E-经核实举报成立，先屏蔽待复核');
  await page.getByRole('button', { name: '确认举报成立（屏蔽通知）', exact: true }).click();
  await page.getByRole('button', { name: '确认举报成立（屏蔽通知）', exact: true }).click();
  await expect(row.filter({ hasText: '举报成立' })).toBeVisible();

  await chooseActor(page, 'teacher-a2');
  await openNotification(page, title);
  await expect(page.getByText(/最新进展：举报成立/)).toBeVisible();
  await page.getByRole('button', { name: '提出申诉', exact: true }).click();
  await page.getByLabel('申诉理由', { exact: true }).fill(appealNote);
  await page.getByRole('button', { name: '提交申诉', exact: true }).click();
  await expect(page.getByText(/最新进展：已申诉/)).toBeVisible();

  await chooseActor(page, 'teacher-a');
  await page.getByRole('button', { name: '内容举报处理', exact: true }).click();
  const appealedRow = page.getByRole('row').filter({ hasText: title });
  await expect(appealedRow.filter({ hasText: '已申诉' })).toBeVisible();
  await appealedRow.getByRole('button', { name: '打开二审表单' }).click();
  await page.getByLabel('核实说明（必填）', { exact: true }).fill('合成E2E-二审驳回申诉，恢复对家长展示');
  await page.getByRole('button', { name: '二审驳回（恢复可见）', exact: true }).click();
  await page.getByRole('button', { name: '二审驳回（恢复可见）', exact: true }).click();
  await expect(appealedRow.filter({ hasText: '已核实驳回' })).toBeVisible();

  await chooseActor(page, 'guardian-a');
  await page.getByRole('button', { name: '通知协作', exact: true }).click();
  await expect(page.getByRole('button', { name: `打开通知：${title}`, exact: true })).toBeVisible();
});

// Guardian path: "我的举报" is a guardian-only tab that lists only the caller's
// own reports. "我的今天" links the pending report there; after an uphold the
// original notice is no longer visible, the page says so, and the reporter can
// appeal once from the same list.
test('guardian tracks an own report on "我的举报" and appeals the upheld ruling there', async ({ page, browser }) => {
  const title = uniqueTitle('我的举报页闭环');
  await publishedFixture(browser, title);
  const reason = uniqueTitle('举报理由-我的举报页');
  const appealNote = uniqueTitle('申诉理由-我的举报页');

  await chooseActor(page, 'guardian-a');
  await openNotification(page, title);
  await page.getByRole('button', { name: '举报此通知', exact: true }).click();
  await page.getByLabel('举报理由', { exact: true }).fill(reason);
  await page.getByRole('button', { name: '提交举报', exact: true }).click();
  await expect(page.getByText('已提交内容举报', { exact: true })).toBeVisible();

  // The aggregate links the pending report to the new guardian page.
  await page.getByRole('button', { name: '我的今天', exact: true }).click();
  const applications = page.getByRole('region', { name: '我的待处理申请', exact: true });
  await applications.getByRole('button').filter({ hasText: '内容举报' }).click();
  await expect(page.getByRole('button', { name: '我的举报', exact: true })).toHaveAttribute('aria-current', 'page');
  const board = page.getByRole('region', { name: '我的举报', exact: true });
  const pendingRow = board.getByRole('row').filter({ hasText: reason });
  await expect(pendingRow).toContainText(title);
  await expect(pendingRow).toContainText('待处理');

  await chooseActor(page, 'teacher-a2');
  await page.getByRole('button', { name: '内容举报处理', exact: true }).click();
  const teacherRow = page.getByRole('row').filter({ hasText: title });
  await expect(teacherRow.filter({ hasText: '待处理' })).toBeVisible();
  await teacherRow.getByRole('button', { name: '打开处置表单' }).click();
  await page.getByLabel('核实说明（必填）', { exact: true }).fill('合成E2E-监护人页举报成立，通知对家长隐藏');
  await page.getByRole('button', { name: '确认举报成立（屏蔽通知）', exact: true }).click();
  await page.getByRole('button', { name: '确认举报成立（屏蔽通知）', exact: true }).click();
  await expect(teacherRow.filter({ hasText: '举报成立' })).toBeVisible();

  await chooseActor(page, 'guardian-a');
  await page.getByRole('button', { name: '我的举报', exact: true }).click();
  const upheldRow = page.getByRole('region', { name: '我的举报', exact: true }).getByRole('row').filter({ hasText: reason });
  await expect(upheldRow).toContainText('举报成立');
  await expect(upheldRow.getByText('原通知当前不可见', { exact: true })).toBeVisible();
  await upheldRow.getByRole('button', { name: '打开申诉表单' }).click();
  await page.getByLabel('申诉理由', { exact: true }).fill(appealNote);
  await page.getByRole('button', { name: '提交申诉', exact: true }).click();
  await expect(page.getByText(/申诉已提交，正在等待教师复核/)).toBeVisible();

  const appealedRow = page.getByRole('region', { name: '我的举报', exact: true }).getByRole('row').filter({ hasText: reason });
  await expect(appealedRow).toContainText('已申诉');
  await expect(appealedRow).toContainText(appealNote);
  await expect(appealedRow.getByRole('button', { name: '打开申诉表单' })).toHaveCount(0);
});
