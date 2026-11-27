-- UC-07 content reports (FR-16 minimal loop). A guardian or teacher who can
-- see a notice files a bounded reason; a teacher of the same school handles
-- the report (minimal loop implements dismissal). Writes stay at the
-- application layer: RLS policies are the write path, no command function.
-- One report per (notice, reporter): a replayed report is idempotent through
-- the shared key store, a second distinct report conflicts (23505 -> 409).
CREATE TABLE core.content_reports (
  school_id uuid NOT NULL,
  id uuid NOT NULL,
  notice_id uuid NOT NULL,
  reporter_id uuid NOT NULL,
  reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 500),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','upheld','dismissed')),
  handled_by uuid,
  handled_at timestamptz,
  handle_note text CHECK (handle_note IS NULL OR length(btrim(handle_note)) BETWEEN 1 AND 500),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (school_id,id),
  FOREIGN KEY (school_id,notice_id) REFERENCES core.notifications(school_id,id),
  FOREIGN KEY (school_id,handled_by) REFERENCES core.memberships(school_id,user_id),
  UNIQUE (school_id,notice_id,reporter_id)
);

ALTER TABLE core.content_reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.content_reports FORCE ROW LEVEL SECURITY;
REVOKE ALL ON core.content_reports FROM PUBLIC,stsf_app,stsf_worker;

-- Teachers of the school see the whole worklist; a reporter sees only their
-- own report (the POST report response is re-read through the same predicate).
CREATE POLICY reports_read ON core.content_reports FOR SELECT TO stsf_app
  USING (core.in_tenant(school_id) AND (core.valid_member(school_id,core.actor(),'teacher')
    OR reporter_id=core.actor()));
-- The reporter must be able to see the notice itself: the predicate is judged
-- inside RLS, so a caller who cannot see the notice can never insert a row.
CREATE POLICY reports_create ON core.content_reports FOR INSERT TO stsf_app
  WITH CHECK (core.in_tenant(school_id) AND reporter_id=core.actor()
    AND core.valid_member(school_id,core.actor())
    AND core.visible_notice(school_id,notice_id));
-- Only a teacher of the school moves a pending report to a terminal state,
-- stamped with their own identity; a reporter can never update their row.
CREATE POLICY reports_handle ON core.content_reports FOR UPDATE TO stsf_app
  USING (core.in_tenant(school_id) AND core.valid_member(school_id,core.actor(),'teacher')
    AND status='pending')
  WITH CHECK (core.in_tenant(school_id) AND core.valid_member(school_id,core.actor(),'teacher')
    AND status IN ('upheld','dismissed') AND handled_by=core.actor() AND handled_at IS NOT NULL
    AND handle_note IS NOT NULL);

GRANT SELECT,INSERT ON core.content_reports TO stsf_app;
GRANT UPDATE (status,handled_by,handled_at,handle_note,version) ON core.content_reports TO stsf_app;

-- Reporter and handler names come from membership rows the caller may not see
-- through RLS on their own (a guardian cannot read teacher memberships).
-- Row visibility (reporter-or-teacher) is re-judged inside the function.
CREATE FUNCTION core.content_report_context(s uuid,n uuid)
RETURNS TABLE (id uuid,notice_id uuid,reporter_id uuid,reporter_name text,reason text,status text,
  handled_by_name text,handled_at timestamptz,handle_note text,created_at timestamptz,version integer)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,core AS $$
  SELECT r.id,r.notice_id,r.reporter_id,rm.display_name,r.reason,r.status,
    hm.display_name,r.handled_at,r.handle_note,r.created_at,r.version
  FROM core.content_reports r
  JOIN core.memberships rm ON rm.school_id=r.school_id AND rm.user_id=r.reporter_id
  LEFT JOIN core.memberships hm ON hm.school_id=r.school_id AND hm.user_id=r.handled_by
  WHERE r.school_id=s AND r.id=n AND core.in_tenant(s) AND core.valid_member(s,core.actor())
    AND (r.reporter_id=core.actor() OR core.valid_member(s,core.actor(),'teacher'))
$$;

REVOKE ALL ON FUNCTION core.content_report_context(uuid,uuid) FROM PUBLIC,stsf_app,stsf_worker;
GRANT EXECUTE ON FUNCTION core.content_report_context(uuid,uuid) TO stsf_app;
