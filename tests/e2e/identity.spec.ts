import { expect, test } from '@playwright/test';
import { chooseActor, seedIds, uniqueTitle } from './helpers';

test('school administrator sees members, grade scopes, classes and dispute workspace', async ({ page }) => {
  await chooseActor(page, 'admin-a');
  await expect(page.getByText('学校管理员工作台', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '学校管理', exact: true }).click();
  await expect(page).toHaveURL(/#\/adminIdentity$/);
  await expect(page.getByRole('heading', { name: '本校成员', exact: true })).toBeVisible();

  const members = page.getByRole('region', { name: '本校成员列表，可横向滚动' });
  await expect(members.getByRole('row', { name: /何年级/ })).toContainText('年级负责人');
  await expect(members.getByRole('row', { name: /何年级/ })).toContainText('小学一年级');
  await expect(members.getByRole('row', { name: /郑校医/ })).toContainText('校医与心理');
  await expect(members.getByRole('row', { name: /林小禾/ })).toContainText('学生');
  await expect(members.getByRole('row', { name: /韩家委/ })).toContainText('家委会');

  const classes = page.getByRole('region', { name: '班级学段列表' });
  await expect(classes.getByRole('row', { name: /七年级一班/ })).toContainText('初中');
  await expect(classes.getByRole('row', { name: /一年级一班/ })).toContainText('小学');
  await expect(page.getByText('暂无家长邀请争议')).toBeVisible();
  await expect(page.getByRole('heading', { name: '审计记录完整性', exact: true })).toBeVisible();
  await expect(page.getByText('已校验条数', { exact: true })).toBeVisible();
  await expect(page.getByText('完整', { exact: false }).first()).toBeVisible();
});

test('grade lead can only open classes inside the assigned grade', async ({ page }) => {
  await chooseActor(page, 'grade-lead-a');
  await expect(page.getByText('年级负责人 · 小学一年级', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '学校管理', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: '通知协作', exact: true }).click();
  await page.getByRole('button', { name: /新建草稿/ }).click();
  await expect(page.getByRole('heading', { name: '填写通知内容', exact: true })).toBeVisible();
  const options = await page.getByLabel('授权班级', { exact: true }).locator('option').allTextContents();
  expect(options.join('|')).toContain('一年级一班');
  expect(options.join('|')).toContain('一年级二班');
  expect(options.join('|')).not.toContain('七年级一班');
});

test('health worker records a handover school-wide while a non-teaching teacher cannot see it', async ({ page }) => {
  await chooseActor(page, 'health-a');
  await expect(page.getByText('校医与心理工作台', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '我的今天', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '通知协作', exact: true })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: '记录列表', exact: true })).toBeVisible();

  const summary = uniqueTitle('校医全校交接');
  const form = page.getByRole('form', { name: '创建健康记录', exact: true });
  await form.getByLabel('任教班级', { exact: true }).selectOption(seedIds.classAOther);
  await form.getByLabel('学生', { exact: true }).selectOption(seedIds.studentAOther);
  await form.getByLabel('记录类型', { exact: true }).selectOption('meal');
  await form.getByLabel('摘要（必填，最多 500 字）', { exact: true }).fill(summary);
  await form.getByLabel('补充说明（可选，最多 1000 字）', { exact: true }).fill('合成E2E-校医按全校范围记录交接。');
  await page.getByRole('button', { name: '创建记录', exact: true }).click();
  await expect(page.getByText(/记录已创建/)).toBeVisible();
  await expect(page.getByRole('row', { name: new RegExp(summary) })).toBeVisible();

  await chooseActor(page, 'teacher-a');
  await page.getByRole('button', { name: '健康与生活', exact: true }).click();
  await expect(page.getByText('包含你记录的与任教班级学生的记录')).toBeVisible();
  await expect(page.getByText(summary)).toHaveCount(0);
});

test('student workspace shows only the student enrollment and verified guardians', async ({ page }) => {
  await chooseActor(page, 'student-a');
  await expect(page.getByText('学生工作台', { exact: true })).toBeVisible();
  const nav = page.getByRole('button', { name: '我的在校信息', exact: true });
  await expect(nav).toHaveAttribute('aria-current', 'page');
  await expect(page.getByRole('button', { name: '通知协作', exact: true })).toHaveCount(0);

  const enrollment = page.getByRole('region', { name: '我的学籍信息' });
  await expect(enrollment.getByRole('row', { name: /姓名/ })).toContainText('林小禾');
  await expect(enrollment).toContainText('一年级一班');
  await expect(enrollment).toContainText('小学一年级');
  const guardians = page.getByRole('region', { name: '我的监护人关系' });
  await expect(guardians).toContainText('林家长');
  await expect(guardians).toContainText('周家长');
  await expect(guardians).toContainText('已核验');
});