import type { PoolClient, Client } from 'pg';
import { seedIds } from '../../contracts/src/index.js';

const T1 = '40000000-0000-4000-8000-000000000001';
const T2 = '40000000-0000-4000-8000-000000000006';
const G1 = '40000000-0000-4000-8000-000000000002';
const G2 = '40000000-0000-4000-8000-000000000003';
const TB = '40000000-0000-4000-8000-000000000004';
const GB = '40000000-0000-4000-8000-000000000005';
const S = seedIds.schoolA;
const B = seedIds.schoolB;
const C = seedIds.classA;
const C2 = seedIds.classAOther;
const CB = seedIds.classB;
const A = seedIds.studentA;
const A2 = seedIds.studentA2;
const AO = seedIds.studentAOther;
const SB = seedIds.studentB;
const id = (n: number) => `70000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const at = (days: number, hours = 0) => new Date(Date.now() + days * 86400000 + hours * 3600000);
// 下面这些 date 列都按上海当地时间取日期，不能用 UTC 的那天
const shDay = (value: Date) => value.toLocaleDateString('en-CA', { timeZone: 'Asia/Shanghai' });
const hex = (n: string) => n.padEnd(64, '0').slice(0, 64);

async function add(client: PoolClient | Client, table: string, columns: string[], rows: unknown[][]): Promise<void> {
  if (!rows.length) return;
  const params: unknown[] = [];
  const tuples = rows.map(row => `(${row.map(value => { params.push(value); return `$${params.length}`; }).join(',')})`);
  await client.query(`INSERT INTO ${table} (${columns.join(',')}) VALUES ${tuples.join(',')} ON CONFLICT DO NOTHING`, params);
}

/** 去掉旧种子留在姓名和文案上的“示例·”前缀，重复执行无副作用 */
async function alignDemoNames(client: PoolClient | Client): Promise<void> {
  const done = await client.query("SELECT 1 FROM stsf_meta.migrations WHERE name='demo_names_v1'");
  if (done.rowCount) return;
  for (const statement of [
    "UPDATE auth.accounts SET display_name=replace(display_name,'示例·','') WHERE display_name LIKE '示例·%'",
    "UPDATE core.memberships SET display_name=replace(display_name,'示例·','') WHERE display_name LIKE '示例·%'",
    "UPDATE core.students SET name=replace(name,'示例·','') WHERE name LIKE '示例·%'",
    "UPDATE core.classes SET name=replace(name,'示例·','') WHERE name LIKE '示例·%'",
    "UPDATE core.notifications SET title=replace(title,'示例·',''), body=replace(body,'示例·','') WHERE title LIKE '示例·%' OR body LIKE '示例·%'",
    "UPDATE core.notification_versions SET title=replace(title,'示例·',''), body=replace(body,'示例·','') WHERE title LIKE '示例·%' OR body LIKE '示例·%'",
    "UPDATE core.export_jobs SET export_payload=replace(replace(export_payload,'示例·',''),'（合成数据）','') WHERE export_payload LIKE '%示例·%' OR export_payload LIKE '%（合成数据）%'",
  ]) await client.query(statement);
  await client.query("INSERT INTO stsf_meta.migrations(name,checksum) VALUES ('demo_names_v1','production-style-demo-names-v1')");
}

/** 本地开发用的完整合成演示数据，靠标记保证只写一次 */
export async function seedDemoData(client: PoolClient | Client): Promise<void> {
  if (process.env.NODE_ENV === 'production') throw new Error('Demo data seeding is not available in production');
  await alignDemoNames(client);
  const seeded = await client.query("SELECT 1 FROM stsf_meta.migrations WHERE name='demo_seed_v1'");
  if (seeded.rowCount) return;

  // 让 teacher-a 在两个班都有任教关系
  await add(client, 'core.teaching_assignments', ['school_id', 'teacher_id', 'class_id'], [[S, T1, C2], [S, T2, C]]);

  const n = {
    holiday: id(1001), draft: id(1002), withdrawn: id(1003), revised: id(1004), hidden: id(1005),
    pendingReport: id(1006), dismissedReport: id(1007), schoolB: id(1008),
  };
  const noticeColumns = ['school_id', 'id', 'class_id', 'author_id', 'title', 'body', 'kind', 'due_at', 'status', 'version', 'content_version', 'created_at', 'updated_at', 'hidden'];
  await add(client, 'core.notifications', noticeColumns, [
    [S, n.holiday, C, T1, '秋季运动会报名与回执', '本周五下午举行秋季运动会，请家长阅读安排并在周五前确认收到；参加亲子项目的家庭请填写参加意愿。', 'action', at(5), 'published', 2, 1, at(-3), at(-1), false],
    [S, n.draft, C, T1, '班级图书角开放时间调整（草稿）', '草稿：图书角下周起调整为午休开放，待与年级组确认后发布。', 'information', null, 'draft', 1, 0, at(-1), at(-1), false],
    [S, n.withdrawn, C, T1, '周三放学地点临时调整', '因校门施工，周三放学地点临时调整。后接学校通知施工延期，本通知撤回。', 'information', null, 'withdrawn', 2, 1, at(-6), at(-5), false],
    [S, n.revised, C, T1, '春游集合时间与物品清单（第二版）', '第二版：集合时间改为上午八点十分，请带好雨具和饮用水；午餐由学校统一准备。', 'information', at(10), 'published', 3, 2, at(-4), at(-1), false],
    [S, n.hidden, C, T2, '校外培训推荐信息', '某机构周末编程体验课，家长可自行了解。', 'information', null, 'published', 2, 1, at(-8), at(-2), true],
    [S, n.pendingReport, C, T2, '午餐菜单调查', '请家长填写孩子对午餐菜品的偏好，便于食堂调整。', 'information', null, 'published', 2, 1, at(-7), at(-2), false],
    [S, n.dismissedReport, C, T2, '班级相册链接说明', '班级相册仅限本班家长查看，请勿转发。', 'information', null, 'published', 2, 1, at(-9), at(-2), false],
    [B, n.schoolB, CB, TB, '远山学校冬季长跑通知', '请家长为孩子准备运动鞋和保暖外套，长跑活动按年级分批进行。', 'information', at(7), 'published', 2, 1, at(-2), at(-1), false],
  ]);
  await add(client, 'core.notification_versions', ['school_id', 'notification_id', 'content_version', 'title', 'body', 'due_at', 'created_at'], [
    [S, n.holiday, 1, '秋季运动会报名与回执', '本周五下午举行秋季运动会，请家长阅读安排并在周五前确认收到。', at(5), at(-3)],
    [S, n.withdrawn, 1, '周三放学地点临时调整', '因校门施工，周三放学地点临时调整至东门。', null, at(-6)],
    [S, n.revised, 1, '春游集合时间与物品清单', '集合时间为上午八点，请带好雨具和午餐。', at(10), at(-4)],
    [S, n.revised, 2, '春游集合时间与物品清单（第二版）', '第二版：集合时间改为上午八点十分，请带好雨具和饮用水；午餐由学校统一准备。', at(10), at(-1)],
    [S, n.hidden, 1, '校外培训推荐信息', '某机构周末编程体验课，家长可自行了解。', null, at(-8)],
    [S, n.pendingReport, 1, '午餐菜单调查', '请家长填写孩子对午餐菜品的偏好，便于食堂调整。', null, at(-7)],
    [S, n.dismissedReport, 1, '班级相册链接说明', '班级相册仅限本班家长查看，请勿转发。', null, at(-9)],
    [B, n.schoolB, 1, '远山学校冬季长跑通知', '请家长为孩子准备运动鞋和保暖外套，长跑活动按年级分批进行。', at(7), at(-2)],
  ]);
  await add(client, 'core.recipients', ['school_id', 'notification_id', 'content_version', 'student_id', 'guardian_id', 'delivery'], [
    [S, n.holiday, 1, A, G1, 'accepted'], [S, n.holiday, 1, A, G2, 'accepted'], [S, n.holiday, 1, A2, G1, 'accepted'],
    [S, n.revised, 1, A, G1, 'accepted'], [S, n.revised, 2, A, G1, 'accepted'], [S, n.revised, 2, A2, G1, 'queued'],
    [S, n.hidden, 1, A, G1, 'accepted'], [S, n.pendingReport, 1, A, G1, 'accepted'],
    [S, n.dismissedReport, 1, A, G1, 'accepted'], [B, n.schoolB, 1, SB, GB, 'accepted'],
  ]);
  await add(client, 'core.responses', ['school_id', 'notification_id', 'content_version', 'student_id', 'guardian_id', 'type', 'value', 'channel', 'recorded_by', 'created_at'], [
    [S, n.holiday, 1, A, G1, 'read', null, 'online', G1, at(-2)],
    [S, n.holiday, 1, A, G2, 'received', null, 'online', G2, at(-2)],
    [S, n.holiday, 1, A2, G1, 'participation', 'yes', 'online', G1, at(-1)],
    [S, n.revised, 1, A, G1, 'read', null, 'online', G1, at(-3)],
  ]);
  await add(client, 'core.notice_discussion', ['school_id', 'id', 'notification_id', 'author_id', 'text', 'version', 'created_at'], [
    [S, id(1101), n.holiday, G1, '请问亲子接力赛需要提前报名吗？', 1, at(-2, 1)],
    [S, id(1102), n.holiday, T2, '需要在周四前在回执里选择参加，现场也可以补报。', 1, at(-2, 3)],
    [S, id(1103), n.holiday, T1, '补充：运动会当天请穿运动鞋，带好水杯。', 1, at(-2, 5)],
  ]);

  // 请假与考勤
  const lv = { pending: id(3001), approved: id(3002), draft: id(3003), withdrawn: id(3004) };
  await add(client, 'core.leave_requests', ['school_id', 'id', 'student_id', 'class_id', 'applicant_id', 'starts_at', 'ends_at', 'status', 'version', 'policy_version', 'review_tier', 'submitted_at', 'decided_at', 'decided_by', 'decision_note', 'created_at', 'updated_at'], [
    [S, lv.pending, A, C, G1, at(2), at(3), 'pending', 2, 'synthetic-leave-v1', 'standard', at(-1), null, null, null, at(-1), at(-1)],
    [S, lv.approved, A2, C, G1, at(-3), at(-1), 'approved', 3, 'synthetic-leave-v1', 'standard', at(-4), at(-4, 2), T1, '已与家长电话确认，同意请假。', at(-4), at(-4, 2)],
    [S, lv.draft, A, C, G1, at(6), at(7), 'draft', 1, 'synthetic-leave-v1', 'standard', null, null, null, null, at(-1), at(-1)],
    [S, lv.withdrawn, A2, C, G2, at(-8), at(-7), 'withdrawn', 3, 'synthetic-leave-v1', 'standard', at(-9), null, null, null, at(-9), at(-8)],
  ]);
  await add(client, 'core.leave_private_details', ['school_id', 'request_id', 'category', 'reason'], [
    [S, lv.pending, 'personal', '家中有事，需要请假一天。'],
    [S, lv.approved, 'health', '孩子感冒发烧，遵医嘱在家休息两天。'],
    [S, lv.draft, 'other', '计划带孩子参加亲友婚礼。'],
  ]);
  await add(client, 'core.leave_history', ['school_id', 'request_id', 'version', 'action', 'actor_id', 'recorded_at'], [
    [S, lv.pending, 1, 'created', G1, at(-1)], [S, lv.pending, 2, 'submitted', G1, at(-1)],
    [S, lv.approved, 1, 'created', G1, at(-4)], [S, lv.approved, 2, 'submitted', G1, at(-4)], [S, lv.approved, 3, 'approved', T1, at(-4, 2)],
    [S, lv.draft, 1, 'created', G1, at(-1)],
    [S, lv.withdrawn, 1, 'created', G2, at(-9)], [S, lv.withdrawn, 2, 'submitted', G2, at(-9)], [S, lv.withdrawn, 3, 'withdrawn', G2, at(-8)],
  ]);
  await add(client, 'core.attendance_records', ['school_id', 'id', 'student_id', 'class_id', 'attendance_date', 'slot', 'kind', 'verification', 'version', 'occurred_at', 'recorded_at', 'source', 'note'], [
    [S, id(3101), A2, C, shDay(at(-2, -7)), 'morning', 'arrived', 'verified', 2, at(-2, -7), at(-2, -6), '校门闸机', '到校时间经门禁记录更正。'],
    [S, id(3102), A2, C, shDay(at(-2, -1)), 'afternoon', 'departed', 'verified', 1, at(-2, -1), at(-2), '班级点名', '按请假条离校。'],
    [S, id(3103), A, C, shDay(at(0, -7)), 'morning', 'missing_record', 'pending', 1, at(0, -7), at(0), '班级点名', '晨检未记录到到校时间，待核实。'],
  ]);
  await add(client, 'core.attendance_revisions', ['school_id', 'attendance_id', 'id', 'version', 'action', 'kind', 'occurred_at', 'recorded_at', 'recorded_by', 'source', 'note', 'reason', 'evidence'], [
    [S, id(3101), id(3201), 1, 'record', 'late', at(-2, -7), at(-2, -6), T1, '校门闸机', '初记为迟到。', null, null],
    [S, id(3101), id(3202), 2, 'correction', 'arrived', at(-2, -7), at(-2, -6), T1, '校门闸机', '核对后改为按时到校。', '家长提供门禁截图，时间显示为准时入校。', '家长提供的门禁截图'],
    [S, id(3102), id(3203), 1, 'record', 'departed', at(-2, -1), at(-2), T1, '班级点名', '按请假条离校。', null, null],
  ]);
  await add(client, 'core.attendance_work_items', ['school_id', 'id', 'attendance_id', 'status', 'owner_id', 'next_action'], [
    [S, id(3301), id(3103), 'open', T1, 'verify_observation'],
  ]);

  // 预约时段、协作行动与解读
  const slot = { open: id(2001), upcoming: id(2002), past: id(2003), appeal: id(2004) };
  await add(client, 'core.appointment_slots', ['school_id', 'id', 'class_id', 'host_id', 'starts_at', 'ends_at', 'capacity', 'status'], [
    [S, slot.open, C, T1, at(3, 9), at(3, 10), 4, 'open'],
    [S, slot.upcoming, C, T1, at(2, 14), at(2, 15), 3, 'open'],
    [S, slot.past, C, T1, at(-6, 14), at(-6, 15), 3, 'open'],
    [S, slot.appeal, C, T1, at(-12, 14), at(-12, 15), 3, 'open'],
  ]);
  const ap = { active: id(2101), upcoming: id(2102), reviewed: id(2103), appealed: id(2104) };
  await add(client, 'core.appointments', ['school_id', 'id', 'slot_id', 'student_id', 'guardian_id', 'topic', 'channel', 'status', 'version'], [
    [S, ap.active, slot.open, A, G1, '近期课堂专注情况沟通', 'in_person', 'confirmed', 1],
    [S, ap.upcoming, slot.upcoming, A2, G1, '作业完成节奏沟通', 'phone', 'confirmed', 1],
    [S, ap.reviewed, slot.past, A, G1, '阅读习惯与家庭配合', 'in_person', 'completed', 1],
    [S, ap.appealed, slot.appeal, A, G1, '课间冲突处理复盘', 'in_person', 'completed', 1],
  ]);
  await add(client, 'core.collaboration_entries', ['school_id', 'id', 'appointment_id', 'kind', 'text', 'source', 'occurred_at', 'outcome', 'author_id', 'version', 'created_at'], [
    [S, id(2201), ap.active, 'fact', '近两周数学课堂发言三次，作业按时提交。', '课堂观察记录', at(-5), null, T1, 2, at(-5)],
    [S, id(2202), ap.active, 'disagreement', '家长认为孩子在家学习时间较长，可能与课堂节奏有关，需要进一步了解。', null, null, null, G1, 3, at(-4)],
    [S, id(2203), ap.reviewed, 'fact', '连续三周每天阅读二十分钟。', '阅读记录表', at(-20), null, T1, 2, at(-20)],
    [S, id(2204), ap.reviewed, 'review', '家庭阅读打卡稳定，课堂表达更主动。', null, null, 'improved', T1, 3, at(-10)],
    [S, id(2205), ap.appealed, 'review', '双方对课间冲突的处理方式仍有分歧。', null, null, 'adjust', T1, 2, at(-8)],
    [S, id(2206), ap.appealed, 'appeal', '希望重新讨论处理方式，并听取孩子的说明。', null, null, null, G1, 3, at(-7)],
  ]);
  await add(client, 'core.collaboration_actions', ['school_id', 'id', 'appointment_id', 'description', 'owner_id', 'due_at', 'success_criterion', 'status', 'response_note', 'responded_at', 'proposed_by'], [
    [S, id(2301), ap.active, '每天晚饭后由家长记录十分钟专注阅读时间。', G1, at(7), '一周内完成五次记录。', 'accepted', '可以，我们从今晚开始记录。', at(-3), T1],
    [S, id(2302), ap.active, '课堂上每节课至少主动发言一次。', G1, at(7), '一周内达到四次。', 'declined', '孩子希望先从两次开始，逐步增加。', at(-3), T1],
    [S, id(2303), ap.reviewed, '亲子共读时轮流复述故事内容。', G1, at(-15), '两周内完成六次共读。', 'accepted', '已完成，孩子很喜欢。', at(-18), T1],
    [S, id(2304), ap.appealed, '由班主任再次组织双方当面沟通。', G1, at(4), '形成双方认可的复盘记录。', 'accepted', '同意当面沟通。', at(-6), T1],
  ]);

  // 作业窗口叠在一起，造出超过 120 分钟的冲突日
  const hw = { reading: id(4001), writing: id(4002), schoolB: id(4003) };
  await add(client, 'core.homework_assignments', ['school_id', 'id', 'class_id', 'subject', 'title', 'body', 'due_from', 'due_to', 'minutes_min', 'minutes_max', 'owner_id', 'status', 'version'], [
    [S, hw.reading, C, '语文', '本周阅读与摘抄', '每天阅读课外书二十分钟，摘抄两句喜欢的句子。', shDay(at(0)), shDay(at(1)), 160, 180, T1, 'published', 1],
    [S, hw.writing, C, '数学', '口算与错题整理', '每天完成一页口算，并整理一道错题。', shDay(at(0)), shDay(at(1)), 150, 170, T1, 'published', 1],
    [B, hw.schoolB, CB, '语文', '古诗背诵', '熟读并背诵两首古诗。', shDay(at(0)), shDay(at(1)), 30, 40, TB, 'published', 1],
  ]);
  await add(client, 'core.homework_feedback', ['school_id', 'id', 'assignment_id', 'student_id', 'author_id', 'text'], [
    [S, id(4101), hw.reading, A, T1, '摘抄很认真，注意把书名写在每页右上角。'],
  ]);

  // 活动
  const act = { open: id(5001), closed: id(5002) };
  await add(client, 'core.activities', ['school_id', 'id', 'class_id', 'title', 'kind', 'description', 'capacity', 'signup_from', 'signup_until', 'owner_id', 'state', 'version'], [
    [S, act.open, C, '周末植物观察小组', 'club', '周六上午在校园花园观察植物并做记录，请自备水壶。', 1, at(-1), at(6), T1, 'open', 1],
    [S, act.closed, C, '秋季班级拔河赛', 'sports', '上周五已举行的班级拔河活动。', 10, at(-20), at(-14), T1, 'closed', 1],
  ]);
  await add(client, 'core.activity_signups', ['school_id', 'id', 'activity_id', 'student_id', 'guardian_id', 'state', 'position', 'version'], [
    [S, id(5101), act.open, A, G1, 'confirmed', 1, 1],
    [S, id(5102), act.open, A2, G2, 'waitlisted', 2, 1],
  ]);

  // 健康与生活
  await add(client, 'core.health_life_records', ['school_id', 'id', 'student_id', 'kind', 'summary', 'detail', 'owner_id', 'status'], [
    [S, id(6001), A, 'clinic', '体育课后轻微擦伤', '已在校医室消毒处理，无明显不适。', T1, 'active'],
    [S, id(6002), A2, 'accommodation', '需要前排座位', '视力复查期间，暂时安排靠前座位。', T1, 'active'],
    [S, id(6003), A, 'meal', '午餐清淡饮食', '近期肠胃不适，午餐避免辛辣。', T1, 'active'],
    [S, id(6004), A2, 'transport', '放学由外婆接送', '本周放学由外婆接送，已登记。', T1, 'closed'],
  ]);

  // 成长记录
  await add(client, 'core.growth_entries', ['school_id', 'id', 'student_id', 'class_id', 'kind', 'title', 'text', 'occurred_at', 'recorded_by', 'student_voice_note', 'version'], [
    [S, id(7001), A, C, 'work', '观察日记：校园里的蜗牛', '连续三天记录蜗牛活动，配有手绘时间线。', at(-10), T1, null, 1],
    [S, id(7002), A, C, 'participation', '担任小组记录员', '在植物观察活动中主动承担小组记录任务。', at(-8), T1, null, 1],
    [S, id(7003), A, C, 'student_voice', '我喜欢的阅读方式', '我喜欢和爸爸一人读一页，这样不会觉得累。', at(-7), T1, '孩子口述，教师代记。', 1],
    [S, id(7004), A, C, 'teacher_feedback', '阅读分享进步明显', '本周分享时能说清故事的起因和结果。', at(-5), T1, null, 1],
    [S, id(7005), A, C, 'stage_review', '十一月阶段小复盘', '阅读坚持度提升，下一步练习复述时加入自己的感受。', at(-2), T1, null, 1],
  ]);

  // 资助申请
  await add(client, 'core.aid_applications', ['school_id', 'id', 'student_id', 'applicant_id', 'category', 'summary', 'details', 'checklist', 'status', 'review_note', 'outcome_reason', 'supplement_note', 'handled_by', 'handled_at', 'version'], [
    [S, id(8001), A, G1, 'meal', '申请午餐费用补助', '家庭近期收入减少，希望申请本学期午餐补助。', JSON.stringify([{ item: '低保证明', state: 'declared' }]), 'submitted', null, null, null, null, null, 1],
    [S, id(8002), A2, G1, 'transport', '申请校车交通补助', '家距学校较远，申请本学期校车费用补助。', JSON.stringify([{ item: '居住地址证明', state: 'declared' }, { item: '校车缴费单', state: 'declared', note: '已上传纸质复印件' }]), 'approved', '材料齐全，情况属实。', '经学校资助小组评议，本学期校车费用减半。', null, T1, at(-6), 2],
  ]);

  // 治理与共建
  await add(client, 'core.governance_proposals', ['school_id', 'id', 'title', 'body', 'kind', 'proposer_id', 'state', 'minutes', 'closed_by', 'closed_at'], [
    [S, id(9001), '建议增设午间安静阅读区', '希望在教学楼一层设置午间安静阅读区，由值日教师看护。', 'suggestion', G1, 'open', null, null, null],
    [S, id(9002), '关于调整课后服务结束时间的议题', '讨论是否将课后服务结束时间延后十五分钟。', 'agenda', T1, 'closed', '经家长代表与教师代表讨论，本学期暂不调整，学期末再评估。', T1, at(-9)],
  ]);
  await add(client, 'core.governance_feedback', ['school_id', 'id', 'proposal_id', 'author_id', 'text'], [
    [S, id(9101), id(9001), G1, '支持，建议先试行两周。'],
    [S, id(9102), id(9001), G2, '希望阅读区不安排写作业，保持安静。'],
  ]);
  await add(client, 'core.rule_versions', ['school_id', 'id', 'rule_key', 'version_number', 'content', 'effective_from', 'created_by'], [
    [S, id(9201), 'classroom-agreement', 1, '上课发言先举手，课间在指定区域活动。', at(-90), T1],
    [S, id(9202), 'classroom-agreement', 2, '上课发言先举手；课间在指定区域活动；新增午间阅读约定。', at(-10), T1],
  ]);

  // 隐私权请求
  await add(client, 'core.privacy_requests', ['school_id', 'id', 'actor_id', 'student_id', 'type', 'details', 'status', 'version', 'handled_by', 'handled_at', 'review_note', 'outcome_reason', 'remedy_channel', 'created_at'], [
    [S, id(1101 + 0), G1, A, 'access', '希望查阅孩子的课堂观察与作业反馈记录。', 'received', 1, null, null, null, null, null, at(-1)],
    [S, id(1102), G1, A, 'correction', '孩子姓名在一条旧记录中写错，希望更正。', 'in_review', 2, T1, at(-1), '已定位到相关记录，正在核对。', null, null, at(-3)],
    [S, id(1103), G1, A, 'deletion', '希望删除已不再使用的旧联系方式。', 'fulfilled', 3, T1, at(-3), '已处理并回复。', '已删除可删除数据，依法需保留的部分已说明。', '线上查询', at(-6)],
  ]);
  await add(client, 'core.privacy_request_items', ['school_id', 'id', 'request_id', 'kind', 'state', 'basis'], [
    [S, id(1111), id(1102), 'online_data', 'done', null],
    [S, id(1112), id(1102), 'backup_measures', 'pending', null],
    [S, id(1113), id(1103), 'online_data', 'done', null],
    [S, id(1114), id(1103), 'derived_and_cache', 'done', null],
    [S, id(1115), id(1103), 'ai_derived', 'retained', '依法保留必要的安全审计记录。'],
    [S, id(1116), id(1103), 'backup_measures', 'retained', '备份按保留策略在周期内自动覆盖。'],
  ]);

  // 内容举报：teacher-a 不是通知作者，所以可以处理
  await add(client, 'core.content_reports', ['school_id', 'id', 'notice_id', 'reporter_id', 'reason', 'status', 'handled_by', 'handled_at', 'handle_note', 'version', 'uphold_note', 'appeal_note', 'appealed_at'], [
    [S, id(1201), n.pendingReport, G2, '通知中的问卷链接无法打开，希望核实。', 'pending', null, null, null, 1, null, null, null],
    [S, id(1202), n.dismissedReport, G1, '担心相册链接可能被转发。', 'dismissed', T1, at(-2), '已核实为班级内部链接，仅本班家长可访问。', 2, null, null, null],
    [S, id(1203), n.hidden, G1, '通知包含校外机构推广信息，请核实。', 'appealed', T1, at(-2), '已核实并隐藏该通知。', 3, '通知含商业推广内容，成立。', '希望说明后续如何避免类似信息。', at(-1)],
  ]);

  // 关系变更历史与一个待接管事项，学生不动班
  await add(client, 'core.relationship_changes', ['school_id', 'id', 'change_type', 'subject_member_id', 'student_id', 'source_class_id', 'target_class_id', 'basis', 'effective_at', 'status', 'handover_member_id', 'handover_status', 'handover_completed_at', 'handover_note', 'created_by', 'target_version', 'applied_at'], [
    [S, id(1301), 'substitute_end', T2, null, C, null, '代课任务按计划结束。', at(-15), 'effective', T1, 'completed', at(-14), '课堂记录与家长沟通事项已交回陈老师。', T1, 1, at(-14)],
  ]);
  await add(client, 'core.work_items', ['school_id', 'id', 'title', 'owner_id', 'student_id', 'class_id', 'state', 'next_action', 'due_at', 'created_by'], [
    [S, id(1302), '待接管：二年级二班课堂观察记录', T1, AO, C2, 'open', '与许老师交接观察记录并确认后续跟进。', at(2), T1],
  ]);

  // 导出与导入历史
  await add(client, 'core.export_jobs', ['school_id', 'id', 'requester_id', 'kind', 'scope', 'state', 'ready_at', 'version', 'export_payload'], [
    [S, id(1401), T1, 'class_roster', JSON.stringify({ classId: C }), 'delivered', at(-1), 2, '一年级一班学生名单'],
  ]);
  await add(client, 'core.import_jobs', ['school_id', 'id', 'class_id', 'row_count', 'created_count', 'skipped_count', 'preview_hash', 'status', 'created_by'], [
    [S, id(1402), C, 12, 10, 2, hex('abcdef0123456789'), 'applied', T1],
  ]);

  // 学期与教学班
  const term = { active: id(1501), archived: id(1502) };
  await add(client, 'core.academic_terms', ['school_id', 'id', 'name', 'starts_on', 'ends_on', 'state'], [
    [S, term.active, '2026-2027 学年第一学期', shDay(at(-60)), shDay(at(120)), 'active'],
    [S, term.archived, '2025-2026 学年第二学期', shDay(at(-300)), shDay(at(-100)), 'archived'],
  ]);
  await add(client, 'core.teaching_groups', ['school_id', 'id', 'term_id', 'name', 'subject', 'teacher_id'], [
    [S, id(1511), term.active, '一年级语文阅读组', '语文', T1],
    [S, id(1512), term.active, '一年级数学思维组', '数学', T1],
  ]);
  await add(client, 'core.teaching_group_members', ['school_id', 'id', 'group_id', 'student_id'], [
    [S, id(1521), id(1511), A], [S, id(1522), id(1511), A2], [S, id(1523), id(1512), A], [S, id(1524), id(1512), AO],
  ]);

  // 支持计划：行动、观察、解读、复核都有样例
  const plan = id(1601);
  await add(client, 'core.support_plans', ['school_id', 'id', 'student_id', 'owner_id', 'goal', 'student_participation', 'status'], [
    [S, plan, A, T1, '在集体活动中主动表达一次想法', '与学生约定每周选择一个活动，由学生决定是否发言。', 'active'],
  ]);
  await add(client, 'core.support_actions', ['school_id', 'id', 'plan_id', 'source', 'description', 'owner_id', 'review_at', 'success_criterion', 'student_voice', 'status', 'response_note', 'responded_at', 'proposed_by'], [
    [S, id(1611), plan, 'student_initiated', '发言前先写下关键词，再由学生决定是否分享。', G1, at(5), '一周内使用两次关键词卡片。', '写下来我就不那么紧张了。', 'accepted', '我愿意试试。', at(-2), T1],
    [S, id(1612), plan, 'school_duty', '小组讨论时由教师点名邀请一次。', T1, at(7), '两次小组讨论中至少发言一次。', null, 'proposed', null, null, T1],
  ]);
  await add(client, 'core.support_observations', ['school_id', 'id', 'plan_id', 'text', 'source', 'occurred_at', 'verification', 'recorded_by'], [
    [S, id(1621), plan, '在小组分享时主动说出了一句完整的话。', '课堂观察', at(-4), 'verified', T1],
  ]);
  await add(client, 'core.support_interpretations', ['school_id', 'id', 'plan_id', 'text', 'author_id', 'basis', 'basis_observation_ids', 'uncertainty'], [
    [S, id(1631), plan, '提前准备关键词能降低表达压力，学生愿意在熟悉的小组中尝试。', T1, '基于近两周课堂观察与家长反馈。', [id(1621)], '目前只观察到一次，需要继续确认是否稳定。'],
  ]);
  await add(client, 'core.support_reviews', ['school_id', 'id', 'plan_id', 'outcome', 'text', 'reviewer_id'], [
    [S, id(1641), plan, 'needs_adjustment', '关键词卡片有效，下一步把场景从小组扩展到全班分享。', T1],
  ]);

  // 处理活动台账
  await add(client, 'core.processing_activities', ['school_id', 'id', 'code', 'purpose', 'lawful_basis', 'data_categories', 'notice_version', 'scope', 'owner_id', 'status'], [
    [S, id(1701), '到离校核对', '记录学生每日到离校情况并通知家长', '履行教育管理职责', ['到校时间', '离校时间'], '告知-2026-v1', '一年级一班', T1, 'active'],
    [S, id(1702), '成长记录', '记录学生成长表现与阶段复盘', '学生与家长知情同意', ['课堂观察', '作品记录'], '告知-2026-v1', '一年级一班', T1, 'active'],
  ]);
  await add(client, 'core.consent_records', ['school_id', 'id', 'guardian_id', 'processing_code', 'purpose', 'notice_version', 'granted_at'], [
    [S, id(1711), G1, '成长记录', '成长记录展示与家校沟通', '告知-2026-v1', at(-30)],
  ]);
  await add(client, 'core.retention_policies', ['school_id', 'id', 'data_category', 'retention_days', 'basis', 'notes', 'version'], [
    [S, id(1721), '到校时间', 365, '教育管理必要记录保留一年', '到期后按周期覆盖。', 1],
  ]);

  // 监护邀请：一个已接受待复核，一个待接受
  await add(client, 'core.guardian_invitations', ['school_id', 'id', 'student_id', 'invited_guardian_account_id', 'token_hash', 'state', 'expires_at', 'accepted_at', 'reviewed_by', 'reviewed_at', 'review_approved', 'review_note'], [
    [S, id(1801), AO, G1, hex('demo-accepted-invitation'), 'accepted', at(5), at(-2), null, null, null, null],
    [S, id(1802), AO, G2, hex('demo-pending-invitation'), 'pending', at(6), null, null, null, null, null],
  ]);

  await client.query("INSERT INTO stsf_meta.migrations(name,checksum) VALUES ('demo_seed_v1','full-feature-demo-v1')");
}