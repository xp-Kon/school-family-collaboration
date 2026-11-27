import { expect, test } from '@playwright/test';
import { chooseActor } from './helpers';

// §3.4 #20: the active workspace tab is written to the URL hash (#/homework),
// so reload and browser back/forward restore it; #/support-plans stays a
// separate route and must not be treated as a tab.
test('teacher tab is reflected in the URL, survives reload, and browser back returns to the previous tab', async ({ page }) => {
  await chooseActor(page, 'teacher-a');
  const today = page.getByRole('button', { name: '我的今天', exact: true });
  const notices = page.getByRole('button', { name: '通知协作', exact: true });
  const homework = page.getByRole('button', { name: '作业与反馈', exact: true });
  await expect(today).toHaveAttribute('aria-current', 'page');
  await expect(page).toHaveURL(/\/$/);

  await notices.click();
  await expect(page).toHaveURL(/#\/notices$/);
  await expect(notices).toHaveAttribute('aria-current', 'page');

  await homework.click();
  await expect(page).toHaveURL(/#\/homework$/);
  await expect(homework).toHaveAttribute('aria-current', 'page');
  await expect(page.getByRole('heading', { name: '请选择任教班级', exact: true })).toBeVisible();

  await page.reload();
  await expect(page).toHaveURL(/#\/homework$/);
  await expect(homework).toHaveAttribute('aria-current', 'page');
  await expect(page.getByRole('heading', { name: '请选择任教班级', exact: true })).toBeVisible();

  await page.goBack();
  await expect(page).toHaveURL(/#\/notices$/);
  await expect(notices).toHaveAttribute('aria-current', 'page');

  // The support-plan route keeps its own hash and history entry; going back
  // restores the tab the user left, without a tab/hash conflict.
  await page.getByRole('button', { name: '支持计划', exact: true }).click();
  await expect(page).toHaveURL(/#\/support-plans$/);
  await expect(page.getByRole('button', { name: '支持计划', exact: true })).toHaveAttribute('aria-current', 'page');
  await expect(page.getByRole('region', { name: '支持计划工作区', exact: true })).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(/#\/notices$/);
  await expect(notices).toHaveAttribute('aria-current', 'page');

  // An unknown tab hash falls back to "我的今天" instead of a blank workspace.
  await page.goto('/#/not-a-real-tab');
  await expect(today).toHaveAttribute('aria-current', 'page');
});

// Sidebar groups: opening a sub feature keeps its parent expanded, and any other
// main feature closes the list so only the current context stays on screen.
test('teacher: sub feature expands its group, another main tab collapses it', async ({ page }) => {
  await chooseActor(page, 'teacher-a');
  const leave = page.getByRole('button', { name: '请假与考勤', exact: true });
  const leaves = page.getByRole('button', { name: '请假申请', exact: true });
  const attendance = page.getByRole('button', { name: '实际考勤', exact: true });
  await expect(leave).toHaveAttribute('aria-expanded', 'false');
  await expect(leaves).toHaveCount(0);

  await leave.click();
  await expect(page).toHaveURL(/#\/leaveRequests$/);
  await expect(leave).toHaveAttribute('aria-expanded', 'true');
  await expect(leaves).toHaveAttribute('aria-current', 'page');

  await attendance.click();
  await expect(page).toHaveURL(/#\/attendance$/);
  await expect(attendance).toHaveAttribute('aria-current', 'page');
  await expect(leave).toHaveAttribute('aria-expanded', 'true');

  await page.getByRole('button', { name: '通知协作', exact: true }).click();
  await expect(page).toHaveURL(/#\/notices$/);
  await expect(leave).toHaveAttribute('aria-expanded', 'false');
  await expect(leaves).toHaveCount(0);
  await expect(attendance).toHaveCount(0);

  // A reload restores both the sub tab and the expanded group from the hash.
  await page.goto('/#/attendance');
  await expect(attendance).toHaveAttribute('aria-current', 'page');
  await expect(leave).toHaveAttribute('aria-expanded', 'true');
});