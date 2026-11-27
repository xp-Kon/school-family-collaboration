-- Notification preferences by notice type and channel, a truthful simulated
-- dispatch queue that honours quiet hours, and a metadata-only invalidation feed
-- for the SSE endpoint.
--
-- Nothing here sends SMS, push or mail. A dispatch row records what the synthetic
-- worker would schedule under the guardian's preferences; "sent" means only that
-- the local simulation released the row, never that a person was reached. Quiet
-- hours delay the simulation; they never change read, receipt or action duties.

ALTER TABLE core.notification_preferences
  ADD COLUMN channel text NOT NULL DEFAULT 'online' CHECK (channel IN ('online','phone','paper')),
  ADD COLUMN information_enabled boolean NOT NULL DEFAULT true,
  ADD COLUMN receipt_enabled boolean NOT NULL DEFAULT true;

-- The read function gains three output columns; replacing a function cannot
-- change its row type, so recreate it and restore the same grants.
DROP FUNCTION core.notification_preference_get(uuid);
CREATE FUNCTION core.notification_preference_get(s uuid)
RETURNS TABLE (reminder_days smallint,quiet_from time,quiet_to time,channel text,
  information_enabled boolean,receipt_enabled boolean,version integer,updated_at timestamptz)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,core AS $$
DECLARE
  p core.notification_preferences%ROWTYPE;
BEGIN
  IF NOT coalesce(core.in_tenant(s) AND core.valid_member(s,core.actor(),'guardian'),false) THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Notification preference unavailable';
  END IF;
  SELECT * INTO p FROM core.notification_preferences WHERE school_id=s AND guardian_id=core.actor();
  IF FOUND THEN
    RETURN QUERY SELECT p.reminder_days,p.quiet_from,p.quiet_to,p.channel,
      p.information_enabled,p.receipt_enabled,p.version,p.updated_at;
    RETURN;
  END IF;
  RETURN QUERY SELECT 3::smallint,'21:00'::time,'07:00'::time,'online'::text,true,true,0,NULL::timestamptz;
END $$;
REVOKE ALL ON FUNCTION core.notification_preference_get(uuid) FROM PUBLIC,stsf_app,stsf_worker;
GRANT EXECUTE ON FUNCTION core.notification_preference_get(uuid) TO stsf_app;

-- The command accepts the six preference fields. Action notices have no switch:
-- they always remain queued, because they carry a duty rather than a courtesy.
CREATE OR REPLACE FUNCTION core.notification_preference_command(s uuid,expected integer,data jsonb,request uuid,event text) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,core AS $$
DECLARE
  v_days smallint;
  v_from time;
  v_to time;
  v_channel text;
  v_info boolean;
  v_receipt boolean;
  v_version integer;
BEGIN
  IF NOT coalesce(core.in_tenant(s) AND core.valid_member(s,core.actor(),'guardian'),false) THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Notification preference unavailable';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('stsf:school:'||s::text,0));
  IF NOT coalesce(core.valid_member(s,core.actor(),'guardian'),false) THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Notification preference unavailable';
  END IF;
  IF request IS NULL OR data IS NULL OR jsonb_typeof(data)<>'object'
    OR event IS DISTINCT FROM 'notification.preference_updated'
    OR expected IS NULL OR expected<0 OR expected>2147483646
    OR (SELECT count(*) FROM jsonb_object_keys(data))<>6
    OR NOT (data ?& ARRAY['reminderDays','quietFrom','quietTo','channel','informationEnabled','receiptEnabled'])
    OR jsonb_typeof(data->'informationEnabled')<>'boolean'
    OR jsonb_typeof(data->'receiptEnabled')<>'boolean' THEN
    RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid notification preference input';
  END IF;
  IF (data->>'reminderDays') !~ '^(?:[0-9]|1[0-4])$'
    OR (data->>'quietFrom') !~ '^(?:[01][0-9]|2[0-3]):[0-5][0-9]$'
    OR (data->>'quietTo') !~ '^(?:[01][0-9]|2[0-3]):[0-5][0-9]$'
    OR (data->>'channel') NOT IN ('online','phone','paper') THEN
    RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid notification preference input';
  END IF;
  v_days := (data->>'reminderDays')::smallint;
  v_from := (data->>'quietFrom')::time;
  v_to := (data->>'quietTo')::time;
  v_channel := data->>'channel';
  v_info := (data->>'informationEnabled')::boolean;
  v_receipt := (data->>'receiptEnabled')::boolean;
  IF expected=0 THEN
    INSERT INTO core.notification_preferences(school_id,guardian_id,reminder_days,quiet_from,quiet_to,channel,information_enabled,receipt_enabled)
      VALUES (s,core.actor(),v_days,v_from,v_to,v_channel,v_info,v_receipt);
    v_version := 1;
  ELSE
    UPDATE core.notification_preferences
      SET reminder_days=v_days,quiet_from=v_from,quiet_to=v_to,channel=v_channel,
        information_enabled=v_info,receipt_enabled=v_receipt,version=version+1,updated_at=clock_timestamp()
      WHERE school_id=s AND guardian_id=core.actor() AND version=expected
      RETURNING version INTO v_version;
    IF v_version IS NULL THEN
      RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Notification preference conflict';
    END IF;
  END IF;
  INSERT INTO core.audit_events(school_id,id,actor_id,action,aggregate_id,aggregate_version,request_id)
    VALUES (s,gen_random_uuid(),core.actor(),event,core.actor(),v_version,request);
  INSERT INTO core.outbox(school_id,id,actor_id,event_type,aggregate_id,aggregate_version,payload)
    VALUES (s,gen_random_uuid(),core.actor(),event,core.actor(),v_version,
      jsonb_build_object('reminderDays',v_days,'quietFrom',to_char(v_from,'HH24:MI'),
        'quietTo',to_char(v_to,'HH24:MI'),'channel',v_channel,
        'informationEnabled',v_info,'receiptEnabled',v_receipt,'version',v_version));
  RETURN v_version;
END $$;
REVOKE ALL ON FUNCTION core.notification_preference_command(uuid,integer,jsonb,uuid,text) FROM PUBLIC,stsf_app,stsf_worker;
GRANT EXECUTE ON FUNCTION core.notification_preference_command(uuid,integer,jsonb,uuid,text) TO stsf_app;

-- Simulated outbound queue. One row per notice content version and guardian;
-- the worker owns planning and release. Guardians read only their own rows.
CREATE TABLE core.notification_dispatches (
  school_id uuid NOT NULL,
  id uuid NOT NULL,
  notification_id uuid NOT NULL,
  content_version integer NOT NULL,
  guardian_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('information','receipt','action')),
  channel text NOT NULL CHECK (channel IN ('online','phone','paper')),
  status text NOT NULL CHECK (status IN ('scheduled','sent','suppressed')),
  reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 120),
  scheduled_for timestamptz NOT NULL,
  processed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (school_id,id),
  UNIQUE (school_id,notification_id,content_version,guardian_id),
  FOREIGN KEY (school_id,notification_id)
    REFERENCES core.notifications(school_id,id),
  FOREIGN KEY (school_id,guardian_id) REFERENCES core.memberships(school_id,user_id)
);
CREATE INDEX notification_dispatches_due ON core.notification_dispatches(school_id,status,scheduled_for);
CREATE INDEX notification_dispatches_guardian ON core.notification_dispatches(school_id,guardian_id,created_at);

ALTER TABLE core.notification_dispatches ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.notification_dispatches FORCE ROW LEVEL SECURITY;
REVOKE ALL ON core.notification_dispatches FROM PUBLIC,stsf_app,stsf_worker;
GRANT SELECT ON core.notification_dispatches TO stsf_app;
CREATE POLICY notification_dispatches_read ON core.notification_dispatches FOR SELECT TO stsf_app
  USING (core.in_tenant(school_id) AND guardian_id=core.actor()
    AND core.valid_member(school_id,core.actor(),'guardian'));

-- Deterministic Asia/Shanghai quiet-window judgement. The function returns the
-- next allowed release instant without interpreting any business content.
CREATE FUNCTION core.dispatch_release_time(p_from time,p_to time)
RETURNS timestamptz LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE
  local_now timestamp := clock_timestamp() AT TIME ZONE 'Asia/Shanghai';
  clock_now time := local_now::time;
  quiet boolean;
  target timestamp;
BEGIN
  IF p_from<=p_to THEN
    quiet := clock_now>=p_from AND clock_now<p_to;
    target := local_now::date + p_to;
  ELSE
    quiet := clock_now>=p_from OR clock_now<p_to;
    IF clock_now>=p_from THEN
      target := (local_now::date + 1) + p_to;
    ELSE
      target := local_now::date + p_to;
    END IF;
  END IF;
  IF NOT quiet THEN RETURN clock_timestamp(); END IF;
  RETURN target AT TIME ZONE 'Asia/Shanghai';
END $$;

-- Planning enqueues missing rows for the CURRENT content version of published,
-- non-hidden notices. Type switches suppress only informational/receipt kinds;
-- action notices always queue. Quiet windows push the simulated release time.
CREATE FUNCTION core.notification_dispatch_plan(s uuid, max_rows integer DEFAULT 200)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,core AS $$
DECLARE
  inserted integer := 0;
BEGIN
  IF max_rows IS NULL OR max_rows<1 OR max_rows>500 THEN
    RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid dispatch limit';
  END IF;
  WITH candidates AS (
    SELECT n.school_id,n.id AS notification_id,n.content_version,r.guardian_id,n.kind,
      coalesce(p.channel,'online') AS channel,
      coalesce(p.quiet_from,'21:00'::time) AS quiet_from,
      coalesce(p.quiet_to,'07:00'::time) AS quiet_to,
      coalesce(p.information_enabled,true) AS information_enabled,
      coalesce(p.receipt_enabled,true) AS receipt_enabled
    FROM core.notifications n
    JOIN core.recipients r ON r.school_id=n.school_id AND r.notification_id=n.id
      AND r.content_version=n.content_version
    LEFT JOIN core.notification_preferences p ON p.school_id=n.school_id AND p.guardian_id=r.guardian_id
    WHERE n.school_id=s AND n.status='published' AND NOT n.hidden
      AND NOT EXISTS (SELECT 1 FROM core.notification_dispatches d
        WHERE d.school_id=n.school_id AND d.notification_id=n.id
          AND d.content_version=n.content_version AND d.guardian_id=r.guardian_id)
    ORDER BY n.created_at,n.id,r.guardian_id
    LIMIT max_rows
  )
  INSERT INTO core.notification_dispatches(school_id,id,notification_id,content_version,guardian_id,
    kind,channel,status,reason,scheduled_for)
  SELECT c.school_id,gen_random_uuid(),c.notification_id,c.content_version,c.guardian_id,
    c.kind,c.channel,
    CASE WHEN c.kind='action' OR (c.kind='information' AND c.information_enabled)
      OR (c.kind='receipt' AND c.receipt_enabled) THEN 'scheduled' ELSE 'suppressed' END,
    CASE WHEN c.kind='action' OR (c.kind='information' AND c.information_enabled)
      OR (c.kind='receipt' AND c.receipt_enabled)
      THEN CASE WHEN core.dispatch_release_time(c.quiet_from,c.quiet_to)>clock_timestamp()
        THEN '静默时段顺延' ELSE '等待模拟派发' END
      ELSE '按通知类型关闭' END,
    core.dispatch_release_time(c.quiet_from,c.quiet_to)
  FROM candidates c
  ON CONFLICT DO NOTHING;
  GET DIAGNOSTICS inserted = ROW_COUNT;
  RETURN inserted;
END $$;

-- Releasing is local simulation only: it never marks read, received or joined.
CREATE FUNCTION core.notification_dispatch_tick(s uuid, max_rows integer DEFAULT 50)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,core AS $$
DECLARE
  released integer;
BEGIN
  IF max_rows IS NULL OR max_rows<1 OR max_rows>200 THEN
    RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid dispatch limit';
  END IF;
  WITH due AS (
    SELECT school_id,id FROM core.notification_dispatches
    WHERE school_id=s AND status='scheduled' AND scheduled_for<=clock_timestamp()
    ORDER BY scheduled_for,id LIMIT max_rows FOR UPDATE SKIP LOCKED
  )
  UPDATE core.notification_dispatches d
    SET status='sent',processed_at=clock_timestamp()
    FROM due WHERE d.school_id=due.school_id AND d.id=due.id;
  GET DIAGNOSTICS released = ROW_COUNT;
  RETURN released;
END $$;

REVOKE ALL ON FUNCTION core.notification_dispatch_plan(uuid,integer),
  core.notification_dispatch_tick(uuid,integer),core.dispatch_release_time(time,time)
  FROM PUBLIC,stsf_app,stsf_worker;
GRANT EXECUTE ON FUNCTION core.notification_dispatch_plan(uuid,integer),
  core.notification_dispatch_tick(uuid,integer) TO stsf_worker;

-- Metadata-only invalidation feed for SSE. Only notices the caller could list
-- under the normal rules are returned; no title, body, receipt or student data
-- leaves the function. Guardians keep their recipient rows after withdrawal or
-- hiding, so a removal still produces an invalidation event.
CREATE FUNCTION core.notification_change_feed(s uuid, since timestamptz)
RETURNS TABLE (notification_id uuid, version integer, content_version integer,
  status text, hidden boolean, updated_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,core AS $$
  SELECT n.id,n.version,n.content_version,n.status,n.hidden,n.updated_at
  FROM core.notifications n
  WHERE n.school_id=s AND n.updated_at>since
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
REVOKE ALL ON FUNCTION core.notification_change_feed(uuid,timestamptz) FROM PUBLIC,stsf_app,stsf_worker;
GRANT EXECUTE ON FUNCTION core.notification_change_feed(uuid,timestamptz) TO stsf_app;