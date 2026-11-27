import { expect, test } from '@playwright/test';
import { chooseActor, uniqueTitle } from './helpers';

// FR-11 closed loop through the real UI: the guardian submits a neutral summary
// with family details kept separate, the teacher worklist stays metadata-only,
// the handler records a decline with reason and remedy, and the guardian sees
// the recorded outcome and appeals with a reason.
test('guardian submits, teacher declines with remedy, guardian sees the outcome and appeals', async ({ page }) => {
  const summary = uniqueTitle('资助申请中性说明');
  const details = uniqueTitle('资助家庭隐私说明');
  const reason = uniqueTitle('资助拒绝理由');
  const remedy = '合成E2E-学校资助工作小组书面复核渠道';
  const appeal = uniqueTitle('资助申诉理由');
  const resolution = uniqueTitle('资助申诉复核理由');

  await chooseActor(page, 'guardian-a');
  await page.getByRole('button', { name: '资助申请', exact: true }).click();
  await expect(page.getByText('仅登记声明的材料项，不收附件；不公示家庭隐私；仅申请人与处理教师可见详情；不替代真实资助流程。', { exact: true })).toBeVisible();
  await page.getByLabel('关联孩子', { exact: true }).selectOption({ label: '林小禾 · 一年级一班' });
  await page.getByLabel('资助类别', { exact: true }).selectOption('meal');
  await page.getByLabel('申请说明（中性描述）', { exact: true }).fill(summary);
  await page.getByLabel('家庭隐私说明（可选）', { exact: true }).fill(details);
  await page.getByLabel('材料项 1', { exact: true }).fill('在读情况');
  await page.getByRole('button', { name: '提交资助申请', exact: true }).click();
  await expect(page.getByText('资助申请已提交', { exact: true })).toBeVisible();
  await expect(page.getByText('已进入处理流程；受理不等于已获得资助。', { exact: true })).toBeVisible();
  await expect(page.getByRole('row', { name: /餐费支持/ }).filter({ hasText: '林小禾' })).toBeVisible();

  await chooseActor(page, 'teacher-a');
  await page.getByRole('button', { name: '资助申请', exact: true }).click();
  const row = page.getByRole('row').filter({ hasText: summary });
  await expect(row).toBeVisible();
  await expect(row.getByText('含隐私说明（列表不展示）', { exact: true })).toBeVisible();
  await row.getByRole('button', { name: '打开处理表单', exact: true }).click();
  await expect(page.getByText(`中性说明：${summary}`, { exact: true })).toBeVisible();
  await expect(page.getByText('本申请包含家庭隐私说明，仅申请人与处理教师可见，不在此展示。', { exact: true })).toBeVisible();
  await expect(page.getByText(details)).toHaveCount(0);
  await page.getByLabel('复核备注（可选）', { exact: true }).fill('合成E2E-资助复核备注');
  await page.getByRole('button', { name: '开始复核', exact: true }).click();
  await expect(page.getByText('已开始复核；家庭隐私说明仅对处理教师可见。', { exact: true })).toBeVisible();
  await row.getByRole('button', { name: '打开处理表单', exact: true }).click();
  await expect(page.getByText(`家庭隐私说明：${details}`, { exact: true })).toBeVisible();
  await page.getByLabel('决定理由（必填）', { exact: true }).fill(reason);
  await page.getByLabel('救济渠道（拒绝时必填，批准时不填）', { exact: true }).fill(remedy);
  await page.getByRole('button', { name: '拒绝申请', exact: true }).click();
  await expect(page.getByText('拒绝决定已提交，理由与救济渠道对申请人可见。', { exact: true })).toBeVisible();
  await expect(page.getByText('未通过', { exact: true }).first()).toBeVisible();
  await row.getByRole('button', { name: '查看详情', exact: true }).click();
  await expect(page.getByText(`结论说明：${reason}`, { exact: true })).toBeVisible();
  await expect(page.getByText(`救济渠道：${remedy}`, { exact: true })).toBeVisible();

  await chooseActor(page, 'guardian-a');
  await page.getByRole('button', { name: '资助申请', exact: true }).click();
  const own = page.getByRole('row').filter({ hasText: summary });
  await expect(own.getByText('未通过', { exact: true })).toBeVisible();
  await own.getByRole('button', { name: '查看详情', exact: true }).click();
  await expect(page.getByText(`结论说明：${reason}`, { exact: true })).toBeVisible();
  await expect(page.getByText(`救济渠道：${remedy}`, { exact: true })).toBeVisible();
  await page.getByLabel('申诉理由（必填）', { exact: true }).fill(appeal);
  await page.getByRole('button', { name: '提交申诉', exact: true }).click();
  await expect(page.getByText('申诉已提交，等待老师复核；复核结论会在记录中更新。', { exact: true })).toBeVisible();
  await expect(page.getByText('已申诉', { exact: true }).first()).toBeVisible();
  await own.getByRole('button', { name: '查看详情', exact: true }).click();
  await expect(page.getByText(`申诉理由：${appeal}`, { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '提交申诉', exact: true })).toHaveCount(0);

  await chooseActor(page, 'teacher-a');
  await page.getByRole('button', { name: '资助申请', exact: true }).click();
  await page.getByRole('row').filter({ hasText: summary }).getByRole('button', { name: '打开处理表单', exact: true }).click();
  await expect(page.getByText(`申诉理由：${appeal}`, { exact: true })).toBeVisible();
  await page.getByLabel('复核理由（必填）', { exact: true }).fill(resolution);
  await page.getByRole('button', { name: '批准申诉', exact: true }).click();
  await expect(page.getByText('申诉已复核通过，结论对申请人可见。', { exact: true })).toBeVisible();
  await expect(page.getByText('已通过', { exact: true }).first()).toBeVisible();

  await chooseActor(page, 'guardian-a');
  await page.getByRole('button', { name: '资助申请', exact: true }).click();
  const resolved = page.getByRole('row').filter({ hasText: summary });
  await expect(resolved.getByText('已通过', { exact: true })).toBeVisible();
  await resolved.getByRole('button', { name: '查看详情', exact: true }).click();
  await expect(page.getByText(`结论说明：${resolution}`, { exact: true })).toBeVisible();
  await expect(page.getByText(/申诉已于.+复核：复核后通过/)).toBeVisible();
  await expect(page.getByRole('button', { name: '提交申诉', exact: true })).toHaveCount(0);
});

test('teacher requires supplement, another teacher sees metadata only, then approval closes the loop', async ({ page }) => {
  const summary = uniqueTitle('资助补正中性说明');
  const details = uniqueTitle('资助补正隐私说明');
  const supplement = uniqueTitle('请补充材料说明');
  const reason = uniqueTitle('资助通过理由');

  await chooseActor(page, 'guardian-a');
  await page.getByRole('button', { name: '资助申请', exact: true }).click();
  await page.getByLabel('关联孩子', { exact: true }).selectOption({ label: '林小禾 · 一年级一班' });
  await page.getByLabel('资助类别', { exact: true }).selectOption('transport');
  await page.getByLabel('申请说明（中性描述）', { exact: true }).fill(summary);
  await page.getByLabel('家庭隐私说明（可选）', { exact: true }).fill(details);
  await page.getByLabel('材料项 1', { exact: true }).fill('在读情况');
  await page.getByRole('button', { name: '添加材料项', exact: true }).click();
  await page.getByLabel('材料项 2', { exact: true }).fill('家庭情况说明');
  await page.getByLabel('材料备注 2（可选）', { exact: true }).fill('合成E2E-已当面说明');
  await page.getByRole('button', { name: '提交资助申请', exact: true }).click();
  await expect(page.getByText('资助申请已提交', { exact: true })).toBeVisible();

  await chooseActor(page, 'teacher-a');
  await page.getByRole('button', { name: '资助申请', exact: true }).click();
  await page.getByRole('row').filter({ hasText: summary }).getByRole('button', { name: '打开处理表单', exact: true }).click();
  await page.getByRole('button', { name: '开始复核', exact: true }).click();
  await page.getByRole('row').filter({ hasText: summary }).getByRole('button', { name: '打开处理表单', exact: true }).click();
  await expect(page.getByText(`家庭隐私说明：${details}`, { exact: true })).toBeVisible();
  await page.getByLabel('补正要求（必填）', { exact: true }).fill(supplement);
  await page.getByRole('button', { name: '要求补正', exact: true }).click();
  await expect(page.getByText('补正要求已提交，申请人可见。', { exact: true })).toBeVisible();
  await expect(page.getByText('待补正材料', { exact: true }).first()).toBeVisible();
  await page.getByRole('row').filter({ hasText: summary }).getByRole('button', { name: '打开处理表单', exact: true }).click();
  await expect(page.getByText(`补正要求：${supplement}`, { exact: true })).toBeVisible();

  await chooseActor(page, 'teacher-a2');
  await page.getByRole('button', { name: '资助申请', exact: true }).click();
  await page.getByRole('row').filter({ hasText: summary }).getByRole('button', { name: '打开处理表单', exact: true }).click();
  await expect(page.getByText(`中性说明：${summary}`, { exact: true })).toBeVisible();
  await expect(page.getByText('本申请包含家庭隐私说明，仅申请人与处理教师可见，不在此展示。', { exact: true })).toBeVisible();
  await expect(page.getByText(details)).toHaveCount(0);
  await expect(page.getByText(supplement)).toHaveCount(0);
  await expect(page.getByText('待补正材料', { exact: true }).first()).toBeVisible();

  await chooseActor(page, 'guardian-a');
  await page.getByRole('button', { name: '资助申请', exact: true }).click();
  const own = page.getByRole('row').filter({ hasText: summary });
  await expect(own.getByText('待补正材料', { exact: true })).toBeVisible();
  await own.getByRole('button', { name: '查看详情', exact: true }).click();
  await expect(page.getByText(`家庭隐私说明：${details}`, { exact: true })).toBeVisible();
  await expect(page.getByText(`补正要求：${supplement}`, { exact: true })).toBeVisible();

  await chooseActor(page, 'teacher-a');
  await page.getByRole('button', { name: '资助申请', exact: true }).click();
  await page.getByRole('row').filter({ hasText: summary }).getByRole('button', { name: '打开处理表单', exact: true }).click();
  await page.getByRole('button', { name: '重新开始复核', exact: true }).click();
  await expect(page.getByText('已开始复核；家庭隐私说明仅对处理教师可见。', { exact: true })).toBeVisible();
  await page.getByRole('row').filter({ hasText: summary }).getByRole('button', { name: '打开处理表单', exact: true }).click();
  await page.getByLabel('决定理由（必填）', { exact: true }).fill(reason);
  await page.getByRole('button', { name: '批准申请', exact: true }).click();
  await expect(page.getByText('批准决定已提交，结论对申请人可见。', { exact: true })).toBeVisible();
  await expect(page.getByText('已通过', { exact: true }).first()).toBeVisible();
  await page.getByRole('row').filter({ hasText: summary }).getByRole('button', { name: '查看详情', exact: true }).click();
  await expect(page.getByText(`结论说明：${reason}`, { exact: true })).toBeVisible();

  await chooseActor(page, 'guardian-a');
  await page.getByRole('button', { name: '资助申请', exact: true }).click();
  const outcome = page.getByRole('row').filter({ hasText: summary });
  await expect(outcome.getByText('已通过', { exact: true })).toBeVisible();
  await outcome.getByRole('button', { name: '查看详情', exact: true }).click();
  await expect(page.getByText(`结论说明：${reason}`, { exact: true })).toBeVisible();
});
// The applicant answers a supplement request online with the same bounded
// fields, the application returns to review, and the handler decides on the
// updated materials.
test('guardian answers a supplement request online, then the teacher decides on the updated materials', async ({ page }) => {
  const summary = uniqueTitle('资助补正前中性说明');
  const updated = uniqueTitle('资助补正后中性说明');
  const note = uniqueTitle('请补正在读情况');
  const reason = uniqueTitle('资助补正后通过理由');

  await chooseActor(page, 'guardian-a');
  await page.getByRole('button', { name: '资助申请', exact: true }).click();
  await page.getByLabel('关联孩子', { exact: true }).selectOption({ label: '林小禾 · 一年级一班' });
  await page.getByLabel('资助类别', { exact: true }).selectOption('materials');
  await page.getByLabel('申请说明（中性描述）', { exact: true }).fill(summary);
  await page.getByLabel('材料项 1', { exact: true }).fill('在读情况');
  await page.getByLabel('材料状态 1', { exact: true }).selectOption('missing');
  await page.getByRole('button', { name: '提交资助申请', exact: true }).click();
  await expect(page.getByText('资助申请已提交', { exact: true })).toBeVisible();

  await chooseActor(page, 'teacher-a');
  await page.getByRole('button', { name: '资助申请', exact: true }).click();
  await page.getByRole('row').filter({ hasText: summary }).getByRole('button', { name: '打开处理表单', exact: true }).click();
  await page.getByRole('button', { name: '开始复核', exact: true }).click();
  await expect(page.getByText('已开始复核；家庭隐私说明仅对处理教师可见。', { exact: true })).toBeVisible();
  await page.getByRole('row').filter({ hasText: summary }).getByRole('button', { name: '打开处理表单', exact: true }).click();
  await page.getByLabel('补正要求（必填）', { exact: true }).fill(note);
  await page.getByRole('button', { name: '要求补正', exact: true }).click();
  await expect(page.getByText('补正要求已提交，申请人可见。', { exact: true })).toBeVisible();
  await expect(page.getByText('待补正材料', { exact: true }).first()).toBeVisible();

  await chooseActor(page, 'guardian-a');
  await page.getByRole('button', { name: '资助申请', exact: true }).click();
  const own = page.getByRole('row').filter({ hasText: summary });
  await expect(own.getByText('待补正材料', { exact: true })).toBeVisible();
  await own.getByRole('button', { name: '查看详情', exact: true }).click();
  await expect(page.getByText(`补正要求：${note}`, { exact: true })).toBeVisible();
  await page.getByLabel('补正后的申请说明（中性描述）', { exact: true }).fill(updated);
  await page.getByLabel('补正材料状态 1', { exact: true }).selectOption('declared');
  await page.getByRole('button', { name: '提交补正材料', exact: true }).click();
  await expect(page.getByText('补正材料已提交，状态回到审核中，请等待老师决定。', { exact: true })).toBeVisible();
  const refreshed = page.getByRole('row').filter({ hasText: updated });
  await expect(refreshed.getByText('审核中', { exact: true })).toBeVisible();

  await chooseActor(page, 'teacher-a');
  await page.getByRole('button', { name: '资助申请', exact: true }).click();
  await page.getByRole('row').filter({ hasText: updated }).getByRole('button', { name: '打开处理表单', exact: true }).click();
  await expect(page.getByText(`中性说明：${updated}`, { exact: true })).toBeVisible();
  await expect(page.getByText('在读情况：已声明', { exact: true })).toBeVisible();
  await expect(page.getByText(`补正要求：${note}`, { exact: true })).toBeVisible();
  await page.getByLabel('决定理由（必填）', { exact: true }).fill(reason);
  await page.getByRole('button', { name: '批准申请', exact: true }).click();
  await expect(page.getByText('批准决定已提交，结论对申请人可见。', { exact: true })).toBeVisible();
  await expect(page.getByText('已通过', { exact: true }).first()).toBeVisible();
});
