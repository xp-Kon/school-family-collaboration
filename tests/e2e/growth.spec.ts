import { expect, test } from '@playwright/test';
import { chooseActor, seedIds, uniqueTitle } from './helpers';

// FR-10 through the real UI: records are append-only. The teacher appends
// feedback that the linked guardian can read but not alter, and the guardian
// appends the student's own voice (with the required wording note) that the
// teacher can read. Neither role gets an edit or delete entry.

const childOption = '林小禾 · 一年级一班';

test('teacher appends teacher feedback and the guardian reads it without edit controls', async ({ page }) => {
  const title = uniqueTitle('教师反馈');
  await chooseActor(page, 'teacher-a');
  await page.getByRole('button', { name: '成长记录', exact: true }).click();
  const panel = page.getByRole('region', { name: '成长记录', exact: true });
  await expect(panel.getByText('记录只增不改；不形成综合评分或排名。')).toBeVisible();

  await page.getByLabel('任教班级', { exact: true }).selectOption(seedIds.classA);
  await page.getByLabel('学生', { exact: true }).selectOption(seedIds.studentA);
  await page.getByLabel('记录类型', { exact: true }).selectOption('teacher_feedback');
  await page.getByLabel('记录标题', { exact: true }).fill(title);
  await page.getByLabel('记录正文', { exact: true }).fill('合成E2E-教师反馈正文：本周小组讨论中主动记录了分工。');
  await page.getByRole('button', { name: '追加记录', exact: true }).click();
  await expect(page.getByText('成长记录已追加。记录只增不改，不形成综合评分或排名。', { exact: true })).toBeVisible();

  const teacherRow = panel.getByRole('row').filter({ hasText: title });
  await expect(teacherRow).toBeVisible();
  await expect(teacherRow).toContainText('教师反馈');
  await expect(panel.getByRole('table').getByRole('button', { name: /编辑|删除/ })).toHaveCount(0);

  await chooseActor(page, 'guardian-a');
  await page.getByRole('button', { name: '成长记录', exact: true }).click();
  await page.getByLabel('我的孩子', { exact: true }).selectOption({ label: childOption });
  const guardianPanel = page.getByRole('region', { name: '成长记录', exact: true });
  const guardianRow = guardianPanel.getByRole('row').filter({ hasText: title });
  await expect(guardianRow).toBeVisible();
  await expect(guardianRow).toContainText('教师反馈');
  await expect(guardianRow).toContainText('合成E2E-教师反馈正文：本周小组讨论中主动记录了分工。');
  await expect(guardianPanel.getByRole('table').getByRole('button', { name: /编辑|删除/ })).toHaveCount(0);
  await expect(guardianPanel.getByText('记录只增不改；不形成综合评分或排名。')).toBeVisible();
});

test('guardian appends the student voice with the wording note and the teacher reads it', async ({ page }) => {
  const title = uniqueTitle('学生自述');
  const note = '学生本人说：这次活动我负责记录小组分工，下次想试试做汇报。';
  await chooseActor(page, 'guardian-a');
  await page.getByRole('button', { name: '成长记录', exact: true }).click();
  await page.getByLabel('我的孩子', { exact: true }).selectOption({ label: childOption });
  await expect(page.getByLabel('记录类型', { exact: true })).toHaveValue('student_voice');

  await page.getByLabel('记录标题', { exact: true }).fill(title);
  await page.getByLabel('记录正文', { exact: true }).fill('合成E2E-学生自述正文：活动后孩子讲述了分工感受。');
  await page.getByLabel('学生本人表达说明', { exact: true }).fill(note);
  await page.getByRole('button', { name: '追加学生自述', exact: true }).click();
  await expect(page.getByText('学生自述已追加，并已注明学生本人表达。记录只增不改，不形成综合评分或排名。', { exact: true })).toBeVisible();

  const guardianPanel = page.getByRole('region', { name: '成长记录', exact: true });
  const guardianRow = guardianPanel.getByRole('row').filter({ hasText: title });
  await expect(guardianRow).toBeVisible();
  await expect(guardianRow).toContainText('学生自述');
  await expect(guardianRow).toContainText(note);
  await expect(guardianPanel.getByRole('table').getByRole('button', { name: /编辑|删除/ })).toHaveCount(0);

  await chooseActor(page, 'teacher-a');
  await page.getByRole('button', { name: '成长记录', exact: true }).click();
  await page.getByLabel('任教班级', { exact: true }).selectOption(seedIds.classA);
  const teacherPanel = page.getByRole('region', { name: '成长记录', exact: true });
  const teacherRow = teacherPanel.getByRole('row').filter({ hasText: title });
  await expect(teacherRow).toBeVisible();
  await expect(teacherRow).toContainText(note);
  await expect(teacherPanel.getByRole('table').getByRole('button', { name: /编辑|删除/ })).toHaveCount(0);
});