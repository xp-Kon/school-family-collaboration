-- Guardian reminder preferences: how many days ahead station-side due notices are
-- surfaced and a quiet window that only annotates those reminders. Nothing here
-- sends SMS, push or mail; quiet hours never change read/receipt obligations.
-- One row per (school, guardian); absence means the seeded defaults with version 0.

CREATE TABLE core.notification_preferences (
  school_id uuid NOT NULL,
  guardian_id uuid NOT NULL,
  reminder_days smallint NOT NULL DEFAULT 3 CHECK (reminder_days BETWEEN 0 AND 14),
  quiet_from time NOT NULL DEFAULT '21:00',
  quiet_to time NOT NULL DEFAULT '07:00',
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (school_id,guardian_id),
  FOREIGN KEY (school_id,guardian_id) REFERENCES core.memberships(school_id,user_id)
);

ALTER TABLE core.notification_preferences ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.notification_preferences FORCE ROW LEVEL SECURITY;
REVOKE ALL ON core.notification_preferences FROM PUBLIC,stsf_app,stsf_worker;
GRANT SELECT ON core.notification_preferences TO stsf_app;

-- A guardian may read only their own row; everyone else matches no row, and the
-- API additionally requires the guardian capability before calling the getter.
CREATE POLICY notification_preferences_read ON core.notification_preferences FOR SELECT TO stsf_app
  USING (core.in_tenant(school_id) AND guardian_id=core.actor()
    AND core.valid_member(school_id,core.actor(),'guardian'));

-- Caller-scoped read. A missing row returns the documented defaults with
-- version 0 so the page can render without inventing persisted state.
CREATE FUNCTION core.notification_preference_get(s uuid)
RETURNS TABLE (reminder_days smallint,quiet_from time,quiet_to time,version integer,updated_at timestamptz)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,core AS $$
DECLARE
  p core.notification_preferences%ROWTYPE;
BEGIN
  IF NOT coalesce(core.in_tenant(s) AND core.valid_member(s,core.actor(),'guardian'),false) THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Notification preference unavailable';
  END IF;
  SELECT * INTO p FROM core.notification_preferences WHERE school_id=s AND guardian_id=core.actor();
  IF FOUND THEN
    RETURN QUERY SELECT p.reminder_days,p.quiet_from,p.quiet_to,p.version,p.updated_at;
    RETURN;
  END IF;
  RETURN QUERY SELECT 3::smallint,'21:00'::time,'07:00'::time,0,NULL::timestamptz;
END $$;

-- The single write path. The school advisory lock serializes concurrent saves,
-- the membership is re-checked after waiting, expected=0 inserts only the first
-- row (an existing row is a unique conflict) and expected>0 updates under the
-- current row version. Audit and outbox carry reminder/quiet metadata only.
CREATE FUNCTION core.notification_preference_command(s uuid,expected integer,data jsonb,request uuid,event text) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,core AS $$
DECLARE
  v_days smallint;
  v_from time;
  v_to time;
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
    OR (SELECT count(*) FROM jsonb_object_keys(data))<>3
    OR NOT (data ?& ARRAY['reminderDays','quietFrom','quietTo']) THEN
    RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid notification preference input';
  END IF;
  IF (data->>'reminderDays') !~ '^(?:[0-9]|1[0-4])$'
    OR (data->>'quietFrom') !~ '^(?:[01][0-9]|2[0-3]):[0-5][0-9]$'
    OR (data->>'quietTo') !~ '^(?:[01][0-9]|2[0-3]):[0-5][0-9]$' THEN
    RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid notification preference input';
  END IF;
  v_days := (data->>'reminderDays')::smallint;
  v_from := (data->>'quietFrom')::time;
  v_to := (data->>'quietTo')::time;
  IF expected=0 THEN
    INSERT INTO core.notification_preferences(school_id,guardian_id,reminder_days,quiet_from,quiet_to)
      VALUES (s,core.actor(),v_days,v_from,v_to);
    v_version := 1;
  ELSE
    UPDATE core.notification_preferences
      SET reminder_days=v_days,quiet_from=v_from,quiet_to=v_to,version=version+1,updated_at=clock_timestamp()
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
        'quietTo',to_char(v_to,'HH24:MI'),'version',v_version));
  RETURN v_version;
END $$;

REVOKE ALL ON FUNCTION core.notification_preference_get(uuid),
  core.notification_preference_command(uuid,integer,jsonb,uuid,text)
  FROM PUBLIC,stsf_app,stsf_worker;
GRANT EXECUTE ON FUNCTION core.notification_preference_get(uuid),
  core.notification_preference_command(uuid,integer,jsonb,uuid,text) TO stsf_app;