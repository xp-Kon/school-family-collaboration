// 规则库检索式问答：命中才回带引用，未命中直接拒答，不接外部模型
export interface AssistantCitation { sourceId: string; title: string; version: string }
export interface AssistantAnswer {
  grounded: true;
  answer: string;
  citations: AssistantCitation[];
  note: string;
}
export interface AssistantRefusal {
  grounded: false;
  message: string;
  note: string;
}
export type AssistantResult = AssistantAnswer | AssistantRefusal;

interface CorpusEntry { id: string; title: string; version: string; keywords: string[]; text: string }

export const assistantCorpus: CorpusEntry[] = [
  { id: 'policy-leave', title: '请假审批规则', version: 'synthetic-leave-v1',
    keywords: ['请假', '审批', '批准', '驳回', '多长', '时限', '时长'],
    text: '监护人可为孩子提交请假并明确提交审批；标准权限与延长权限各有时间上限，超过标准时长的申请需由更高权限的审批人处理；申请人不能审批自己的申请。批准请假不代表实际到离校，考勤另行记录。' },
  { id: 'policy-attendance', title: '考勤与待核实', version: 'synthetic-attendance-v1',
    keywords: ['考勤', '缺勤', '未到', '核实', '迟到', '更正'],
    text: '实际到离校由教师按观察独立记录；无匹配请假的缺勤会生成待核实事项，由负责人跟进；核实更正保留原始观察与修订链，并同步更新汇总统计。' },
  { id: 'policy-appointment', title: '预约与行动规则', version: 'synthetic-collaboration-v1',
    keywords: ['预约', '约谈', '时段', '行动', '确认', '复核', '申诉', '名额'],
    text: '教师开放有时段与名额的预约，同一时段不会超额；会面后由主持教师记录事实与拟定行动，行动须负责人本人接受才算承诺；到期复核允许“未改善”“信息不足”“需调整”，家长可申诉重开。' },
  { id: 'policy-privacy', title: '信息权利申请流程', version: 'synthetic-privacy-rights-v1',
    keywords: ['隐私', '权利', '查阅', '更正', '删除', '申请', '办结', '依法保留'],
    text: '查阅、更正、删除申请由授权教师处理；处理清单须逐项记录“已完成”或“依法保留（附依据）”后才能办结；拒绝必须附书面理由与救济渠道。系统不会自动删除数据，受理不等于已处理。' },
  { id: 'policy-report', title: '内容举报处置', version: 'synthetic-content-report-v1',
    keywords: ['举报', '屏蔽', '内容', '处置', '申诉', '通知不当'],
    text: '对已发布通知可提交举报；教师核实后驳回或认定成立；成立会隐藏该通知对家长的展示；举报人可对结果申诉，二审驳回会恢复通知可见；处置不修改通知原文。' },
  { id: 'policy-export', title: '信息导出范围', version: 'synthetic-export-v1',
    keywords: ['导出', 'csv', '名册', '考勤汇总', '权限', '下载'],
    text: '导出仅包含按类型允许的最小字段：班级名册仅含学生编号、班级名与姓名；考勤汇总仅含每日分类计数。每次下载都会重新核对当前任教权限，撤权后立即失效，已下载副本无法追回。' },
  { id: 'policy-invitation', title: '家长邀请与核验', version: 'synthetic-invitation-v1',
    keywords: ['邀请', '邀请码', '核验', '绑定', '监护关系', '家长'],
    text: '监护关系必须经学校邀请与核验：教师签发一次性邀请码（仅显示一次、7 天有效），家长接受后关系为待核验，教师核验通过前家长看不到孩子的业务数据。' },
  { id: 'policy-support', title: '学生支持计划原则', version: 'synthetic-support-v1',
    keywords: ['支持计划', '行动', '复核', '目标', '学校职责'],
    text: '支持计划围绕具体可观察的目标组织学校行动、家庭自愿配合与学生行动；学校职责不转移给家庭；复核结论允许“未改善”“信息不足”“需调整”，只有“已完成有效”关闭计划；不建立人格分或风险标签。' },
];

export const assistantPolicy = {
  version: 'synthetic-assistant-v1',
  synthetic: true,
  maxQuestionLength: 500,
  maxCitations: 2,
  note: '仅基于内置制度条目作答并附来源与版本；无法确认时如实说明，不提供推测。停用该功能不影响其他业务。',
} as const;