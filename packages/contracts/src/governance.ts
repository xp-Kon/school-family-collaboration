import { z } from 'zod';
import { richTextValue } from './richText.js';

// 反馈不是公示内容，只作者本人与本校教师可见；提案正文仅本校成员可读
export type GovernanceProposalKind = 'suggestion' | 'agenda';
export type GovernanceProposalState = 'open' | 'closed';

export interface GovernanceProposalView {
  id: string;
  schoolId: string;
  title: string;
  body: string;
  kind: GovernanceProposalKind;
  proposerId: string;
  proposerName: string;
  state: GovernanceProposalState;
  minutes: string | null;
  closedByName: string | null;
  closedAt: string | null;
  createdAt: string;
  version: number;
  canClose: boolean;
}

export interface GovernanceProposalList {
  items: GovernanceProposalView[];
  nextCursor: string | null;
}

export interface GovernanceFeedbackView {
  id: string;
  proposalId: string;
  authorId: string;
  authorName: string;
  text: string;
  createdAt: string;
}

export interface GovernanceFeedbackList {
  items: GovernanceFeedbackView[];
  nextCursor: string | null;
}

export interface RuleVersionView {
  id: string;
  schoolId: string;
  ruleKey: string;
  versionNumber: number;
  content: string;
  effectiveFrom: string;
  createdBy: string;
  createdAt: string;
}

export interface RuleVersionList {
  items: RuleVersionView[];
  nextCursor: string | null;
}

const uuid = z.string().uuid();
const version = z.number().int().min(1).max(2147483646);
const boundedText = (max: number, min = 1) => z.string().trim().min(min).max(max).refine(value => !value.includes('\u0000'));

export const governancePolicy = {
  version: 'synthetic-governance-v1',
  synthetic: true,
  timezone: 'Asia/Shanghai',
  maxTitleLength: 200,
  maxBodyLength: 4000,
  maxMinutesLength: 4000,
  maxFeedbackLength: 2000,
  maxRuleKeyLength: 100,
  maxRuleContentLength: 4000,
  kinds: ['suggestion', 'agenda'],
  kindNames: { suggestion: '家长建议', agenda: '议题征集' },
  states: ['open', 'closed'],
  stateNames: { open: '进行中', closed: '已结束' },
  notice: '监护人可提出建议、查看公开议题与规则版本；教师发布议题、议事记录与规则。意见反馈仅作者本人与本校教师可见，不公示家庭信息；议事记录在议题结束时必填，规则版本只增不改。',
} as const;

export const governanceProposalCreateSchema = z.object({
  title: boundedText(governancePolicy.maxTitleLength),
  body: richTextValue(governancePolicy.maxBodyLength),
  kind: z.enum(['suggestion', 'agenda']),
}).strict();

export const governanceProposalCloseSchema = z.object({
  expectedVersion: version,
  minutes: richTextValue(governancePolicy.maxMinutesLength),
}).strict();

export const governanceFeedbackCreateSchema = z.object({
  text: boundedText(governancePolicy.maxFeedbackLength),
}).strict();

export const governanceRulePublishSchema = z.object({
  ruleKey: boundedText(governancePolicy.maxRuleKeyLength),
  versionNumber: version,
  content: richTextValue(governancePolicy.maxRuleContentLength),
  effectiveFrom: z.string().datetime({ offset: true }),
}).strict();

export const governanceEvents = [
  'governance.proposal_created',
  'governance.proposal_closed',
  'governance.feedback_recorded',
  'governance.rule_published',
] as const;

export const governanceApi = {
  proposals: 'GET|POST /v1/schools/:schoolId/governance-proposals',
  proposal: 'GET /v1/schools/:schoolId/governance-proposals/:id',
  close: 'POST /v1/schools/:schoolId/governance-proposals/:id/close',
  feedback: 'POST /v1/schools/:schoolId/governance-proposals/:id/feedback',
  feedbackList: 'GET /v1/schools/:schoolId/governance-feedback?proposalId=',
  rules: 'GET|POST /v1/schools/:schoolId/rule-versions',
} as const;