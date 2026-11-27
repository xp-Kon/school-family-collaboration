-- Rich text values are now stored as structured JSON documents instead of
-- plain text. The API validates the document structure and keeps the original
-- human-readable length limits; the column checks below only need to admit the
-- JSON overhead (node/mark names and attribute keys), so they are raised to a
-- bounded technical ceiling and are not user-facing limits.

ALTER TABLE core.notifications DROP CONSTRAINT IF EXISTS notifications_body_check;
ALTER TABLE core.notifications ADD CONSTRAINT notifications_body_check CHECK (length(body) BETWEEN 1 AND 140000);

ALTER TABLE core.notice_discussion DROP CONSTRAINT IF EXISTS notice_discussion_text_check;
ALTER TABLE core.notice_discussion ADD CONSTRAINT notice_discussion_text_check CHECK (length(btrim(text)) BETWEEN 1 AND 40000);

ALTER TABLE core.governance_proposals DROP CONSTRAINT IF EXISTS governance_proposals_body_check;
ALTER TABLE core.governance_proposals ADD CONSTRAINT governance_proposals_body_check CHECK (length(btrim(body)) BETWEEN 1 AND 60000);
ALTER TABLE core.governance_proposals DROP CONSTRAINT IF EXISTS governance_proposals_minutes_check;
ALTER TABLE core.governance_proposals ADD CONSTRAINT governance_proposals_minutes_check CHECK (minutes IS NULL OR length(btrim(minutes)) BETWEEN 1 AND 60000);

ALTER TABLE core.rule_versions DROP CONSTRAINT IF EXISTS rule_versions_content_check;
ALTER TABLE core.rule_versions ADD CONSTRAINT rule_versions_content_check CHECK (length(btrim(content)) BETWEEN 1 AND 60000);

ALTER TABLE core.support_plans DROP CONSTRAINT IF EXISTS support_plans_goal_check;
ALTER TABLE core.support_plans ADD CONSTRAINT support_plans_goal_check CHECK (length(btrim(goal)) BETWEEN 1 AND 16000);
ALTER TABLE core.support_plans DROP CONSTRAINT IF EXISTS support_plans_student_participation_check;
ALTER TABLE core.support_plans ADD CONSTRAINT support_plans_student_participation_check CHECK (length(btrim(student_participation)) BETWEEN 1 AND 24000);

ALTER TABLE core.support_actions DROP CONSTRAINT IF EXISTS support_actions_description_check;
ALTER TABLE core.support_actions ADD CONSTRAINT support_actions_description_check CHECK (length(btrim(description)) BETWEEN 1 AND 24000);

ALTER TABLE core.support_observations DROP CONSTRAINT IF EXISTS support_observations_text_check;
ALTER TABLE core.support_observations ADD CONSTRAINT support_observations_text_check CHECK (length(btrim(text)) BETWEEN 1 AND 24000);

ALTER TABLE core.support_interpretations DROP CONSTRAINT IF EXISTS support_interpretations_text_check;
ALTER TABLE core.support_interpretations ADD CONSTRAINT support_interpretations_text_check CHECK (length(btrim(text)) BETWEEN 1 AND 24000);

ALTER TABLE core.support_reviews DROP CONSTRAINT IF EXISTS support_reviews_text_check;
ALTER TABLE core.support_reviews ADD CONSTRAINT support_reviews_text_check CHECK (length(btrim(text)) BETWEEN 1 AND 24000);

ALTER TABLE core.growth_entries DROP CONSTRAINT IF EXISTS growth_entries_text_check;
ALTER TABLE core.growth_entries ADD CONSTRAINT growth_entries_text_check CHECK (length(btrim(text)) BETWEEN 1 AND 60000);

ALTER TABLE core.homework_feedback DROP CONSTRAINT IF EXISTS homework_feedback_text_check;
ALTER TABLE core.homework_feedback ADD CONSTRAINT homework_feedback_text_check CHECK (length(btrim(text)) BETWEEN 1 AND 40000);