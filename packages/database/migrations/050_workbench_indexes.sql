-- Workbench read indexes for "我的今天" (apps/core-api/src/myToday.ts).
-- Both queries filter one school and a bounded status set, then order by
-- created_at DESC,id. The existing keys (school_id,id) and
-- (school_id,notice_id,reporter_id) cannot serve that order, so each table gets
-- one composite index matching the filter + sort exactly. Additive only:
-- no earlier migration is edited, renamed or re-numbered.

CREATE INDEX IF NOT EXISTS privacy_requests_created
  ON core.privacy_requests(school_id,created_at DESC,id);
CREATE INDEX IF NOT EXISTS content_reports_created
  ON core.content_reports(school_id,created_at DESC,id);