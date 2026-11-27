-- Student self-service workspace: one read-only payload for the signed-in
-- student. Only the caller's own enrollment, own attendance, own homework
-- scores, own growth entries, own aid applications and the published notices
-- of the student's current class are assembled. No classmate, guardian of
-- another family, body text, receipt or other class row is returned.
CREATE OR REPLACE FUNCTION core.student_self_workspace(s uuid)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, core AS $$
DECLARE
  ctx record;
  v_today date;
  v_attendance jsonb;
  v_attendance_more boolean;
  v_homework jsonb;
  v_homework_more boolean;
  v_growth jsonb;
  v_growth_more boolean;
  v_aid jsonb;
  v_aid_more boolean;
  v_notices jsonb;
  v_notices_more boolean;
BEGIN
  IF NOT coalesce(core.in_tenant(s) AND core.valid_member(s,core.actor(),'student'),false) THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Student workspace unavailable';
  END IF;

  -- Reuse the established own-profile assembly: active student and verified,
  -- currently active guardian links only. No row means no bound student account.
  SELECT * INTO ctx FROM core.student_self_context(s);
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  v_today := (statement_timestamp() AT TIME ZONE 'Asia/Shanghai')::date;

  -- Own attendance for the most recent 30 school days, newest first. The 21st
  -- row is fetched only to report truncation; at most 20 rows leave the function.
  SELECT coalesce(jsonb_agg(jsonb_build_object(
      'id', x.id,
      'attendance_date', to_char(x.attendance_date,'YYYY-MM-DD'),
      'slot', x.slot,
      'kind', x.kind,
      'verification', x.verification,
      'occurred_at', x.occurred_at) ORDER BY x.attendance_date DESC,x.occurred_at DESC,x.id DESC),'[]'::jsonb),
    count(*) > 20
  INTO v_attendance,v_attendance_more
  FROM (
    SELECT a.id,a.attendance_date,a.slot,a.kind,a.verification,a.occurred_at
    FROM core.attendance_records a
    WHERE a.school_id=s AND a.student_id=ctx.student_id
      AND a.attendance_date BETWEEN v_today - 29 AND v_today
    ORDER BY a.attendance_date DESC,a.occurred_at DESC,a.id DESC
    LIMIT 21
  ) x;

  -- Published assignments of the student's current class due in the recent or
  -- upcoming window. Only the caller's own score row is joined.
  SELECT coalesce(jsonb_agg(jsonb_build_object(
      'assignment_id', x.id,
      'title', x.title,
      'subject', x.subject,
      'due_from', to_char(x.due_from,'YYYY-MM-DD'),
      'due_to', to_char(x.due_to,'YYYY-MM-DD'),
      'status', x.status,
      'score', x.score,
      'comment', x.comment) ORDER BY x.due_to,x.due_from,x.id),'[]'::jsonb),
    count(*) > 20
  INTO v_homework,v_homework_more
  FROM (
    SELECT h.id,h.title,h.subject,h.due_from,h.due_to,h.status,sc.score,sc.comment
    FROM core.homework_assignments h
    LEFT JOIN core.homework_scores sc ON sc.school_id=h.school_id
      AND sc.assignment_id=h.id AND sc.student_id=ctx.student_id
    WHERE h.school_id=s AND h.class_id=ctx.class_id AND h.status='published'
      AND h.due_to >= v_today - 30
    ORDER BY h.due_to,h.due_from,h.id
    LIMIT 21
  ) x;

  -- Own growth entries, newest occurrence first.
  SELECT coalesce(jsonb_agg(jsonb_build_object(
      'id', x.id,
      'kind', x.kind,
      'title', x.title,
      'occurred_at', x.occurred_at,
      'summary', x.text) ORDER BY x.occurred_at DESC,x.id DESC),'[]'::jsonb),
    count(*) > 20
  INTO v_growth,v_growth_more
  FROM (
    SELECT g.id,g.kind,g.title,g.occurred_at,g.text
    FROM core.growth_entries g
    WHERE g.school_id=s AND g.student_id=ctx.student_id
    ORDER BY g.occurred_at DESC,g.id DESC
    LIMIT 21
  ) x;

  -- Own aid applications, newest submission first. Details and review notes
  -- stay out of this self-service view.
  SELECT coalesce(jsonb_agg(jsonb_build_object(
      'id', x.id,
      'category', x.category,
      'summary', x.summary,
      'status', x.status,
      'created_at', x.created_at) ORDER BY x.created_at DESC,x.id DESC),'[]'::jsonb),
    count(*) > 20
  INTO v_aid,v_aid_more
  FROM (
    SELECT a.id,a.category,a.summary,a.status,a.created_at
    FROM core.aid_applications a
    WHERE a.school_id=s AND a.student_id=ctx.student_id
    ORDER BY a.created_at DESC,a.id DESC
    LIMIT 21
  ) x;

  -- Published, non-hidden notices of the student's current class. Titles and
  -- timing only: no body, responses or recipients leave the function.
  SELECT coalesce(jsonb_agg(jsonb_build_object(
      'id', x.id,
      'title', x.title,
      'kind', x.kind,
      'due_at', x.due_at,
      'created_at', x.created_at) ORDER BY x.created_at DESC,x.id DESC),'[]'::jsonb),
    count(*) > 20
  INTO v_notices,v_notices_more
  FROM (
    SELECT n.id,n.title,n.kind,n.due_at,n.created_at
    FROM core.notifications n
    WHERE n.school_id=s AND n.class_id=ctx.class_id
      AND n.status='published' AND NOT n.hidden
    ORDER BY n.created_at DESC,n.id DESC
    LIMIT 21
  ) x;

  RETURN jsonb_build_object(
    'student', jsonb_build_object(
      'id', ctx.student_id,
      'name', ctx.student_name,
      'class_id', ctx.class_id,
      'class_name', ctx.class_name,
      'stage', ctx.stage,
      'grade', ctx.grade),
    'guardians', ctx.guardians,
    'attendance', v_attendance,
    'homework', v_homework,
    'growth', v_growth,
    'aid', v_aid,
    'notices', v_notices,
    'truncated', v_attendance_more OR v_homework_more OR v_growth_more OR v_aid_more OR v_notices_more);
END $$;

REVOKE ALL ON FUNCTION core.student_self_workspace(uuid) FROM PUBLIC,stsf_app,stsf_worker;
GRANT EXECUTE ON FUNCTION core.student_self_workspace(uuid) TO stsf_app;