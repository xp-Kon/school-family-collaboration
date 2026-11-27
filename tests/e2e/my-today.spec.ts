import { expect, test, type Page } from '@playwright/test';
import type { MyTodayView } from '../../packages/contracts/src/index';
import { apiGet, chooseActor, publishedFixture, seedIds, uniqueTitle } from './helpers';

// §9 "我的今天" is a read-only aggregate. These tests never assert fixed counts:
// the seeded/shared database decides what is pending, and the page must render
// each section honestly — items, "暂无" for a confirmed empty section, or
// "暂不可用" for a section the server could not confirm.
const todayPath = `/v1/my-today?schoolId=${seedIds.schoolA}`;

async function expectHonestSections(page: Page, view: MyTodayView) {
  expect(view.sections.length).toBeGreaterThan(0);
  for (const section of view.sections) {
    const card = page.getByRole('region', { name: section.label, exact: true });
    await expect(card, section.label).toBeVisible();
    if (section.unavailable) {
      await expect(card.getByText('暂不可用', { exact: true })).toBeVisible();
      await expect(card.locator('li')).toHaveCount(0);
    } else if (section.items.length === 0) {
      await expect(card.getByText('暂无', { exact: true })).toBeVisible();
      await expect(card.locator('li')).toHaveCount(0);
    } else {
      await expect(card.locator('li').first()).toContainText(section.items[0]!.title);
      expect(await card.locator('li').count(), section.label).toBeLessThanOrEqual(5);
      if (section.truncated) await expect(card.getByText('仅显示前 5 条', { exact: true })).toBeVisible();
    }
  }
}

test('teacher: "我的今天" is the first tab, renders every teacher section honestly and reaches a business tab', async ({ page }) => {
  await chooseActor(page, 'teacher-a');
  const todayTab = page.getByRole('button', { name: '我的今天', exact: true });
  await expect(todayTab).toBeVisible();
  await expect(todayTab).toHaveAttribute('aria-current', 'page');

  const view = await apiGet<MyTodayView>(page.request, todayPath);
  expect(view.role).toBe('teacher');
  for (const key of ['leave_approvals', 'my_open_items', 'upcoming_slots', 'privacy_requests', 'content_reports', 'aid_applications']) {
    expect(view.sections.some(section => section.key === key), key).toBe(true);
  }
  await expectHonestSections(page, view);

  // Role boundary: teacher-only sections are present, guardian-only ones are not.
  await expect(page.getByRole('region', { name: '待审批请假', exact: true })).toBeVisible();
  await expect(page.getByRole('region', { name: '待回执通知', exact: true })).toHaveCount(0);
  await expect(page.getByRole('region', { name: '我的待处理申请', exact: true })).toHaveCount(0);

  // A card shortcut opens the matching business tab.
  await page.getByRole('button', { name: '前往「请假与考勤」', exact: true }).click();
  await expect(page.getByRole('button', { name: '请假与考勤', exact: true })).toHaveAttribute('aria-expanded', 'true');
  await expect(page.getByRole('button', { name: '请假申请', exact: true })).toHaveAttribute('aria-current', 'page');
  // Switching tabs moves keyboard focus to the updated main content.
  await expect(page.locator('#main-content')).toBeFocused();
});

test('guardian: "我的今天" shows the receipt worklist and an item opens the notice tab', async ({ page, browser }) => {
  const title = uniqueTitle('我的今天回执');
  await publishedFixture(browser, title);
  await chooseActor(page, 'guardian-a');
  const todayTab = page.getByRole('button', { name: '我的今天', exact: true });
  await expect(todayTab).toBeVisible();
  await expect(todayTab).toHaveAttribute('aria-current', 'page');

  const view = await apiGet<MyTodayView>(page.request, todayPath);
  expect(view.role).toBe('guardian');
  await expectHonestSections(page, view);

  // Role boundary: guardian sections are present, teacher-only handle lists are not.
  const receipts = page.getByRole('region', { name: '待回执通知', exact: true });
  await expect(receipts).toBeVisible();
  await expect(page.getByRole('region', { name: '待审批请假', exact: true })).toHaveCount(0);
  await expect(page.getByRole('region', { name: '待处理举报', exact: true })).toHaveCount(0);

  // The freshly published notice is the newest pending receipt; opening it moves
  // to the notice tab where the same notice is listed.
  const item = receipts.getByRole('button').filter({ hasText: title }).first();
  await expect(item).toBeVisible();
  await expect(receipts.getByText('待回执', { exact: true }).first()).toBeVisible();
  await item.click();
  await expect(page.getByRole('button', { name: '通知协作', exact: true })).toHaveAttribute('aria-current', 'page');
  await expect(page.getByRole('button', { name: `打开通知：${title}`, exact: true })).toBeVisible();
});