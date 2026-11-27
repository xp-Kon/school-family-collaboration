-- FR-16 content disposition and appeal. Extends the UC-07 report loop:
--   * A teacher may uphold a report; upholding hides the reported notice from
--     every guardian (list and detail both read through core.visible_notice),
--     while teachers keep seeing it labelled hidden.
--   * The reporter may appeal an upheld report; a teacher then re-decides
--     (uphold again or dismiss). A dismissal of the appeal restores guardian
--     visibility unless another upheld/appealed report still protects it.
--   * All three transitions run through one SECURITY DEFINER command; the
--     school lock, a row lock and the expected version guard the write, and
--     business text never enters audit/outbox metadata.
ALTER TABLE core.notifications ADD COLUMN hidden boolean NOT NULL DEFAULT false;

-- Teachers of the class keep the whole notice; a guardian only sees a
-- published, non-hidden notice they were a recipient of. Both the list and
-- the detail path call this predicate through RLS, so a hidden notice is
-- uniformly absent (404) for guardians.
CREATE OR REPLACE FUNCTION core.visible_notice(s uuid, n uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, core AS $$
  SELECT core.in_tenant(s) AND EXISTS (SELECT 1 FROM core.notifications nt WHERE nt.school_id=s AND nt.id=n
    AND (core.teaches(s,nt.class_id) OR (nt.status='published' AND NOT nt.hidden AND EXISTS (
      SELECT 1 FROM core.recipients r WHERE r.school_id=s AND r.notification_id=n
      AND r.content_version=nt.content_version AND r.guardian_id=core.actor()
      AND core.linked(s,r.student_id,r.guardian_id)))))
$$;

-- 'appealed' joins the report state machine; each disposition carries its own
-- written note. Checks are additive, so existing pending/dismissed rows stay
-- valid and every terminal state keeps its evidence.
ALTER TABLE core.content_reports DROP CONSTRAINT content_reports_status_check;
ALTER TABLE core.content_reports ADD CONSTRAINT content_reports_status_check
  CHECK (status IN ('pending','upheld','dismissed','appealed'));
ALTER TABLE core.content_reports
  ADD COLUMN uphold_note text CHECK (uphold_note IS NULL OR length(btrim(uphold_note)) BETWEEN 1 AND 500),
  ADD COLUMN appeal_note text CHECK (appeal_note IS NULL OR length(btrim(appeal_note)) BETWEEN 1 AND 500),
  ADD COLUMN appealed_at timestamptz;
ALTER TABLE core.content_reports ADD CONSTRAINT content_reports_upheld_evidence
  CHECK (status<>'upheld' OR (uphold_note IS NOT NULL AND handled_by IS NOT NULL AND handled_at IS NOT NULL));
ALTER TABLE core.content_reports ADD CONSTRAINT content_reports_appealed_evidence
  CHECK (status<>'appealed' OR (uphold_note IS NOT NULL AND appeal_note IS NOT NULL
    AND appealed_at IS NOT NULL AND handled_by IS NOT NULL AND handled_at IS NOT NULL));
ALTER TABLE core.content_reports ADD CONSTRAINT content_reports_dismissed_evidence
  CHECK (status<>'dismissed' OR (handle_note IS NOT NULL AND handled_by IS NOT NULL AND handled_at IS NOT NULL));

-- Single disposition command: uphold/dismiss are teacher decisions on a
-- pending report or a re-decision on an appealed one; appeal is the reporter's
-- own action on an upheld report. The advisory lock matches tenantTransaction;
-- the row is locked and the role/status/version predicate is re-judged after
-- waiting. 42501 is the uniform invisible result, P0001 the conflict result,
-- 22023 a request-shape error. Function parameters never shadow column names.
CREATE FUNCTION core.content_report_command(s uuid,n uuid,op text,expected integer,data jsonb,request uuid)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,core AS $$
DECLARE
  report_row core.content_reports%ROWTYPE;
  note_text text;
  next_version integer;
  event_name text;
BEGIN
  IF request IS NULL OR data IS NULL OR jsonb_typeof(data)<>'object'
    OR op NOT IN ('uphold','dismiss','appeal') OR expected IS NULL OR expected<1
    OR (SELECT count(*) FROM jsonb_object_keys(data))<>1 THEN
    RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid content report command';
  END IF;
  note_text := btrim(data->>'note');
  IF note_text IS NULL OR length(note_text) NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid content report command';
  END IF;
  IF NOT coalesce(core.in_tenant(s) AND core.valid_member(s,core.actor()),false) THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Content report unavailable';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('stsf:school:'||s::text,0));
  IF NOT coalesce(core.valid_member(s,core.actor()),false) THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Content report unavailable';
  END IF;
  SELECT * INTO report_row FROM core.content_reports WHERE school_id=s AND id=n FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Content report unavailable';
  END IF;
  IF op='appeal' THEN
    IF report_row.reporter_id<>core.actor() THEN
      RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Content report unavailable';
    END IF;
    IF report_row.status<>'upheld' OR expected IS DISTINCT FROM report_row.version THEN
      RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Content report conflict';
    END IF;
    UPDATE core.content_reports SET status='appealed',appeal_note=note_text,
      appealed_at=clock_timestamp(),version=version+1
      WHERE school_id=s AND id=n AND version=expected;
    next_version := expected+1;
    event_name := 'content.report_appealed';
  ELSIF op='uphold' THEN
    IF NOT core.valid_member(s,core.actor(),'teacher') THEN
      RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Content report unavailable';
    END IF;
    IF report_row.status NOT IN ('pending','appealed') OR expected IS DISTINCT FROM report_row.version THEN
      RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Content report conflict';
    END IF;
    UPDATE core.content_reports SET status='upheld',uphold_note=note_text,handled_by=core.actor(),
      handled_at=clock_timestamp(),version=version+1
      WHERE school_id=s AND id=n AND version=expected;
    UPDATE core.notifications SET hidden=true WHERE school_id=s AND id=report_row.notice_id;
    next_version := expected+1;
    event_name := 'content.report_upheld';
  ELSE
    IF NOT core.valid_member(s,core.actor(),'teacher') THEN
      RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Content report unavailable';
    END IF;
    IF report_row.status NOT IN ('pending','appealed') OR expected IS DISTINCT FROM report_row.version THEN
      RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Content report conflict';
    END IF;
    UPDATE core.content_reports SET status='dismissed',handle_note=note_text,handled_by=core.actor(),
      handled_at=clock_timestamp(),version=version+1
      WHERE school_id=s AND id=n AND version=expected;
    -- Overturning the appeal restores guardian visibility only when no other
    -- upheld/appealed report on the same notice still protects it.
    IF report_row.status='appealed' THEN
      UPDATE core.notifications SET hidden=EXISTS (
        SELECT 1 FROM core.content_reports r WHERE r.school_id=s
          AND r.notice_id=report_row.notice_id AND r.id<>n AND r.status IN ('upheld','appealed'))
        WHERE school_id=s AND id=report_row.notice_id;
    END IF;
    next_version := expected+1;
    event_name := 'content.report_dismissed';
  END IF;
  INSERT INTO core.audit_events(school_id,id,actor_id,action,aggregate_id,aggregate_version,request_id)
    VALUES (s,gen_random_uuid(),core.actor(),event_name,n,next_version,request);
  INSERT INTO core.outbox(school_id,id,actor_id,event_type,aggregate_id,aggregate_version,payload)
    VALUES (s,gen_random_uuid(),core.actor(),event_name,n,next_version,
      jsonb_build_object('noticeId',report_row.notice_id));
  RETURN next_version;
END $$;

REVOKE ALL ON FUNCTION core.content_report_command(uuid,uuid,text,integer,jsonb,uuid) FROM PUBLIC,stsf_app,stsf_worker;
GRANT EXECUTE ON FUNCTION core.content_report_command(uuid,uuid,text,integer,jsonb,uuid) TO stsf_app;

-- The context function gains the disposition columns; changing the OUT row
-- shape requires a drop/recreate (CREATE OR REPLACE cannot widen it).
DROP FUNCTION core.content_report_context(uuid,uuid);
CREATE FUNCTION core.content_report_context(s uuid,n uuid)
RETURNS TABLE (id uuid,notice_id uuid,reporter_id uuid,reporter_name text,reason text,status text,
  handled_by_name text,handled_at timestamptz,handle_note text,uphold_note text,appeal_note text,
  appealed_at timestamptz,created_at timestamptz,version integer)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,core AS $$
  SELECT r.id,r.notice_id,r.reporter_id,rm.display_name,r.reason,r.status,
    hm.display_name,r.handled_at,r.handle_note,r.uphold_note,r.appeal_note,r.appealed_at,r.created_at,r.version
  FROM core.content_reports r
  JOIN core.memberships rm ON rm.school_id=r.school_id AND rm.user_id=r.reporter_id
  LEFT JOIN core.memberships hm ON hm.school_id=r.school_id AND hm.user_id=r.handled_by
  WHERE r.school_id=s AND r.id=n AND core.in_tenant(s) AND core.valid_member(s,core.actor())
    AND (r.reporter_id=core.actor() OR core.valid_member(s,core.actor(),'teacher'))
$$;

REVOKE ALL ON FUNCTION core.content_report_context(uuid,uuid) FROM PUBLIC,stsf_app,stsf_worker;
GRANT EXECUTE ON FUNCTION core.content_report_context(uuid,uuid) TO stsf_app;