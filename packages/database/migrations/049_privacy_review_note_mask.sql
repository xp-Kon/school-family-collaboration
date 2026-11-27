-- Review fixes #7 and #8 (docs/reviews/28-代码审查报告.md §四).
--
-- #7: the internal review note of a privacy request was only trimmed in the
-- application layer; any direct caller of the SECURITY DEFINER context function
-- still received it. The view now masks the column for every caller without the
-- teacher capability, exactly like core.aid_application_context does (027:165).
-- The application layer keeps its own trim as redundant defence in depth.
CREATE OR REPLACE FUNCTION core.privacy_request_context(s uuid,n uuid)
RETURNS TABLE (id uuid,actor_id uuid,requester_name text,student_id uuid,student_name text,type text,status text,
  details text,handled_by_name text,handled_at timestamptz,review_note text,outcome_reason text,
  remedy_channel text,created_at timestamptz,version integer)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,core AS $$
  SELECT pr.id,pr.actor_id,am.display_name,pr.student_id,st.name,pr.type,pr.status,pr.details,
    hm.display_name,pr.handled_at,
    CASE WHEN core.valid_member(s,core.actor(),'teacher') THEN pr.review_note ELSE NULL END,
    pr.outcome_reason,pr.remedy_channel,pr.created_at,pr.version
    FROM core.privacy_requests pr
    JOIN core.memberships am ON am.school_id=pr.school_id AND am.user_id=pr.actor_id
    LEFT JOIN core.students st ON st.school_id=pr.school_id AND st.id=pr.student_id
    LEFT JOIN core.memberships hm ON hm.school_id=pr.school_id AND hm.user_id=pr.handled_by
    WHERE pr.school_id=s AND pr.id=n AND core.in_tenant(s) AND core.valid_member(s,core.actor())
      AND (pr.actor_id=core.actor() AND core.linked(s,pr.student_id,core.actor())
        OR (core.valid_member(s,core.actor(),'teacher') AND EXISTS (
          SELECT 1 FROM core.students st2 WHERE st2.school_id=s AND st2.id=pr.student_id AND st2.active
            AND core.teaches(s,st2.class_id))))
$$;

-- #8: (updated_at, id) cursor for the SSE invalidation feed. updated_at alone is
-- not enough in either direction: a JS Date truncates PostgreSQL microseconds, so
-- `updated_at > since` re-delivers the newest row on every poll, while advancing
-- since past the millisecond would silently skip rows written in the same
-- millisecond. The feed therefore takes the pair and also returns the exact
-- microsecond cursor as text so the client never has to rebuild it from a Date.
DROP FUNCTION core.notification_change_feed(uuid,timestamptz);
CREATE FUNCTION core.notification_change_feed(s uuid, since timestamptz, since_id uuid)
RETURNS TABLE (notification_id uuid, version integer, content_version integer,
  status text, hidden boolean, updated_at timestamptz, cursor text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,core AS $$
  SELECT n.id,n.version,n.content_version,n.status,n.hidden,n.updated_at,
    to_char(n.updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
  FROM core.notifications n
  WHERE n.school_id=s
    AND (n.updated_at>since OR (n.updated_at=since AND n.id>since_id))
    AND core.in_tenant(s) AND core.valid_member(s,core.actor())
    AND (
      core.teaches(s,n.class_id)
      OR core.valid_member(s,core.actor(),'school_admin')
      OR (core.valid_member(s,core.actor(),'grade_lead') AND EXISTS (
        SELECT 1 FROM core.grade_assignments g
        JOIN core.classes c ON c.school_id=g.school_id AND c.id=n.class_id
        WHERE g.school_id=s AND g.user_id=core.actor() AND g.active
          AND c.stage=g.stage AND c.grade=g.grade))
      OR EXISTS (SELECT 1 FROM core.recipients r
        WHERE r.school_id=s AND r.notification_id=n.id AND r.guardian_id=core.actor())
      OR EXISTS (SELECT 1 FROM core.student_accounts sa
        JOIN core.students st ON st.school_id=sa.school_id AND st.id=sa.student_id
        WHERE sa.school_id=s AND sa.user_id=core.actor() AND st.active
          AND st.class_id=n.class_id AND n.status='published' AND NOT n.hidden)
    )
  ORDER BY n.updated_at,n.id LIMIT 50
$$;
REVOKE ALL ON FUNCTION core.notification_change_feed(uuid,timestamptz,uuid) FROM PUBLIC,stsf_app,stsf_worker;
GRANT EXECUTE ON FUNCTION core.notification_change_feed(uuid,timestamptz,uuid) TO stsf_app;