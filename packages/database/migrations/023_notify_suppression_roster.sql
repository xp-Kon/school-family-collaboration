-- D6 review follow-up (P1-7/P1-8): terminal delivery state for superseded or
-- withdrawn notices, and a bounded teacher roster for pickers. Both functions
-- stay narrow: metadata only, explicit caller tenant/membership checks inside.

-- Revise keeps the new content version queued and suppresses every older queued
-- recipient; withdraw (keep IS NULL) suppresses all queued recipients. Rows
-- already accepted or suppressed are never rewritten.
CREATE FUNCTION core.suppress_notification_queued(s uuid, n uuid, keep integer)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, core AS $$
DECLARE
  affected integer;
BEGIN
  IF NOT (core.in_tenant(s) AND core.teacher_for_notice(s, n)) THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'recipient suppression is not authorized';
  END IF;
  UPDATE core.recipients
    SET delivery = 'suppressed'
    WHERE school_id = s AND notification_id = n AND delivery = 'queued'
      AND (keep IS NULL OR content_version <> keep);
  GET DIAGNOSTICS affected = ROW_COUNT;
  RETURN affected;
END
$$;

-- Current valid teacher members only, ordered for a stable picker, hard-bounded
-- at 200. Any current member (teacher or guardian) of that school may read it.
CREATE FUNCTION core.school_teacher_roster(s uuid)
RETURNS TABLE (id uuid, display_name text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, core AS $$
  SELECT m.user_id AS id, m.display_name
  FROM core.memberships m
  WHERE m.school_id = s AND m.role = 'teacher'
    AND core.valid_member(s, core.actor())
    AND core.valid_member(s, m.user_id, 'teacher')
  ORDER BY m.display_name, m.user_id
  LIMIT 200
$$;

REVOKE ALL ON FUNCTION core.suppress_notification_queued(uuid,uuid,integer),core.school_teacher_roster(uuid) FROM PUBLIC,stsf_app,stsf_worker;
GRANT EXECUTE ON FUNCTION core.suppress_notification_queued(uuid,uuid,integer),core.school_teacher_roster(uuid) TO stsf_app;