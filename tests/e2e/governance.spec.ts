import { expect, test } from '@playwright/test';
import { chooseActor, uniqueTitle } from './helpers';

// FR-12 through the real UI: a guardian raises a suggestion, every member of the
// school can see it, feedback stays author-or-teacher only, the teacher closes
// the item with written minutes, and rule history keeps every version.

test('guardian suggests, feedback stays author-only, teacher closes with minutes', async ({ page }) => {
  const title = uniqueTitle('治理建议');
  const body = '合成E2E-建议说明：希望每月的班级活动安排能提前一周公示。';
  const guardianFeedback = '合成E2E-家长一反馈：提前公示对双职工家庭安排时间很有帮助。';
  const otherFeedback = '合成E2E-家长二反馈：也希望说明活动需要准备哪些物品。';
  const minutes = '合成E2E-会议纪要：本月班会上已讨论，下次活动安排至少提前一周公示。';

  await chooseActor(page, 'guardian-a');
  await page.getByRole('button', { name: '治理与共建', exact: true }).click();
  const panel = page.getByRole('region', { name: '治理与共建', exact: true });
  await expect(panel.getByText(/意见反馈仅本人与教师可见/)).toBeVisible();
  await page.getByLabel('建议标题', { exact: true }).fill(title);
  await page.getByLabel('建议说明', { exact: true }).fill(body);
  await page.getByRole('button', { name: '提交建议', exact: true }).click();
  await expect(page.getByText('建议已提交，本校成员均可查看与反馈。', { exact: true })).toBeVisible();

  const row = panel.getByRole('row').filter({ hasText: title });
  await expect(row).toBeVisible();
  await expect(row).toContainText('家长建议');
  await expect(row).toContainText('进行中');
  await row.getByRole('button', { name: '查看与反馈', exact: true }).click();
  await expect(panel.getByText(`建议说明：${body}`, { exact: false })).toBeVisible();
  await page.getByLabel('我的反馈', { exact: true }).fill(guardianFeedback);
  await page.getByRole('button', { name: '提交反馈', exact: true }).click();
  await expect(page.getByText('反馈已提交。反馈仅本人与教师可见，不公示家庭信息。', { exact: true })).toBeVisible();
  await expect(panel.getByRole('row').filter({ hasText: guardianFeedback })).toBeVisible();

  // A second guardian can read the proposal but never another family's feedback.
  await chooseActor(page, 'guardian-a2');
  await page.getByRole('button', { name: '治理与共建', exact: true }).click();
  const secondPanel = page.getByRole('region', { name: '治理与共建', exact: true });
  const secondRow = secondPanel.getByRole('row').filter({ hasText: title });
  await expect(secondRow).toBeVisible();
  await secondRow.getByRole('button', { name: '查看与反馈', exact: true }).click();
  await expect(secondPanel.getByText(guardianFeedback, { exact: true })).toHaveCount(0);
  await page.getByLabel('我的反馈', { exact: true }).fill(otherFeedback);
  await page.getByRole('button', { name: '提交反馈', exact: true }).click();
  await expect(secondPanel.getByRole('row').filter({ hasText: otherFeedback })).toBeVisible();

  await chooseActor(page, 'teacher-a');
  await page.getByRole('button', { name: '治理与共建', exact: true }).click();
  const teacherPanel = page.getByRole('region', { name: '治理与共建', exact: true });
  const teacherRow = teacherPanel.getByRole('row').filter({ hasText: title });
  await expect(teacherRow).toBeVisible();
  await teacherRow.getByRole('button', { name: '查看与反馈', exact: true }).click();
  await expect(teacherPanel.getByText(guardianFeedback, { exact: true })).toBeVisible();
  await expect(teacherPanel.getByText(otherFeedback, { exact: true })).toBeVisible();
  await expect(page.getByLabel('会议纪要（必填）', { exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: '结束议题并记录会议纪要', exact: true }).click();
  const closeDialog = page.getByRole('dialog', { name: '结束议题并记录会议纪要', exact: true });
  await expect(closeDialog.getByLabel('会议纪要（必填）', { exact: true })).toBeVisible();
  await closeDialog.getByLabel('会议纪要（必填）', { exact: true }).fill(minutes);
  await closeDialog.getByRole('button', { name: '确认结束议题', exact: true }).click();
  await expect(closeDialog).toHaveCount(0);
  await expect(page.getByText('议题已结束，会议纪要对本校成员可见。', { exact: true })).toBeVisible();
  await expect(teacherPanel.getByText(`会议纪要：${minutes}`)).toBeVisible();
  await expect(teacherRow).toContainText('已结束');

  await chooseActor(page, 'guardian-a');
  await page.getByRole('button', { name: '治理与共建', exact: true }).click();
  const finalPanel = page.getByRole('region', { name: '治理与共建', exact: true });
  const finalRow = finalPanel.getByRole('row').filter({ hasText: title });
  await expect(finalRow).toContainText('已结束');
  await finalRow.getByRole('button', { name: '查看与反馈', exact: true }).click();
  await expect(finalPanel.getByText(`会议纪要：${minutes}`)).toBeVisible();
  await expect(finalPanel.getByText(guardianFeedback, { exact: true })).toBeVisible();
  await expect(finalPanel.getByText(otherFeedback, { exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '确认结束议题', exact: true })).toHaveCount(0);
});

test('teacher publishes a new rule version and the guardian sees the full history', async ({ page }) => {
  const ruleKey = uniqueTitle('班级活动公约');
  const first = '合成E2E-规则第一版：每月最后一周的周五整理班级物品。';
  const second = '合成E2E-规则第二版：活动安排至少提前一周公示，遇节假日顺延。';

  await chooseActor(page, 'teacher-a');
  await page.getByRole('button', { name: '治理与共建', exact: true }).click();
  const panel = page.getByRole('region', { name: '治理与共建', exact: true });
  await expect(panel.getByText('规则版本只增不改；同一规则的版本号依次递增，全体成员都能查看历史。', { exact: true })).toBeVisible();
  const ruleDialog = page.getByRole('dialog', { name: '发布规则新版本', exact: true });
  await expect(page.getByRole('button', { name: '发布规则新版本', exact: true })).toBeVisible();
  await page.getByRole('button', { name: '发布规则新版本', exact: true }).click();
  await expect(ruleDialog).toBeVisible();
  await ruleDialog.getByLabel('规则名称', { exact: true }).fill(ruleKey);
  await expect(ruleDialog.getByLabel('版本号', { exact: true })).toHaveValue('1');
  await ruleDialog.getByLabel('规则内容', { exact: true }).fill(first);
  await ruleDialog.getByRole('button', { name: '发布规则新版本', exact: true }).click();
  await expect(ruleDialog).toHaveCount(0);
  await expect(page.getByText('规则新版本已发布，历史版本保留且不可修改。', { exact: true })).toBeVisible();
  await expect(panel.getByRole('row').filter({ hasText: first })).toBeVisible();

  await page.getByRole('button', { name: '发布规则新版本', exact: true }).click();
  await expect(ruleDialog.getByLabel('版本号', { exact: true })).toHaveValue('2');
  await ruleDialog.getByLabel('规则内容', { exact: true }).fill(second);
  await ruleDialog.getByRole('button', { name: '发布规则新版本', exact: true }).click();
  await expect(ruleDialog).toHaveCount(0);
  await expect(panel.getByRole('row').filter({ hasText: second })).toBeVisible();
  await expect(panel.getByRole('row').filter({ hasText: first })).toBeVisible();
  await expect(panel.getByRole('row').filter({ hasText: first })).toContainText('第 1 版');
  await expect(panel.getByRole('row').filter({ hasText: second })).toContainText('第 2 版');

  await chooseActor(page, 'guardian-a');
  await page.getByRole('button', { name: '治理与共建', exact: true }).click();
  const guardianPanel = page.getByRole('region', { name: '治理与共建', exact: true });
  await expect(guardianPanel.getByRole('row').filter({ hasText: first })).toBeVisible();
  await expect(guardianPanel.getByRole('row').filter({ hasText: second })).toBeVisible();
  await expect(guardianPanel.getByText('规则版本只增不改；同一规则的版本号依次递增，全体成员都能查看历史。', { exact: true })).toBeVisible();
  await expect(guardianPanel.getByRole('button', { name: '发布规则新版本', exact: true })).toHaveCount(0);
});