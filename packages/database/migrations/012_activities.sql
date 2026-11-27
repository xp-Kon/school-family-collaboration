-- FR-08 activities and after-school services. Registration capacity is decided
-- under the activity row lock plus a recount, never by an unconditional insert
-- after a read. Waitlist promotion is ordered by the immutable queue ticket.
-- Every participant-level write runs through the single command below.
CREATE TABLE core.activities (
  school_id uuid NOT NULL,
  id uuid NOT NULL,
  class_id uuid NOT NULL,
  title text NOT NULL CHECK (length(btrim(title)) BETWEEN 1 AND 200),
  kind text NOT NULL CHECK (kind IN ('club','labor','sports','arts','study_tour','after_school')),
  description text NOT NULL DEFAULT '' CHECK (length(description)<=2000),
  capacity integer NOT NULL CHECK (capacity BETWEEN 1 AND 50),
  signup_from timestamptz NOT NULL CHECK (isfinite(signup_from)),
  signup_until timestamptz NOT NULL CHECK (isfinite(signup_until)),
  owner_id uuid NOT NULL,
  state text NOT NULL DEFAULT 'open' CHECK (state IN ('open','closed','cancelled')),
  version integer NOT NULL DEFAULT 1 CHECK (version>0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (school_id,id),
  FOREIGN KEY (school_id,class_id) REFERENCES core.classes(school_id,id),
  FOREIGN KEY (school_id,owner_id) REFERENCES core.memberships(school_id,user_id),
  CHECK (signup_until>signup_from)
);
CREATE INDEX activities_class ON core.activities(school_id,class_id,id);
CREATE TABLE core.activity_signups (
  school_id uuid NOT NULL,
  id uuid NOT NULL,
  activity_id uuid NOT NULL,
  student_id uuid NOT NULL,
  guardian_id uuid NOT NULL,
  state text NOT NULL CHECK (state IN ('confirmed','waitlisted','cancelled')),
  "position" integer NOT NULL CHECK ("position">0),
  version integer NOT NULL DEFAULT 1 CHECK (version>0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (school_id,id),
  UNIQUE (school_id,activity_id,student_id),
  UNIQUE (school_id,id,activity_id),
  FOREIGN KEY (school_id,activity_id) REFERENCES core.activities(school_id,id),
  FOREIGN KEY (school_id,student_id) REFERENCES core.students(school_id,id),
  FOREIGN KEY (school_id,guardian_id) REFERENCES core.memberships(school_id,user_id)
);
CREATE INDEX activity_signups_queue ON core.activity_signups(school_id,activity_id,state,"position");

-- Visibility stays inline in the policies: a teacher who currently teaches the
-- class, or a guardian with a current verified link to a student in it.
CREATE FUNCTION core.visible_activity(s uuid,n uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,core AS $$
  SELECT core.in_tenant(s) AND EXISTS (SELECT 1 FROM core.activities a
    WHERE a.school_id=s AND a.id=n AND (core.teaches(s,a.class_id)
      OR EXISTS (SELECT 1 FROM core.students st WHERE st.school_id=s AND st.class_id=a.class_id
        AND st.active AND core.linked(s,st.id,core.actor()))))
$$;
CREATE FUNCTION core.visible_activity_signup(s uuid,n uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,core AS $$
  SELECT core.in_tenant(s) AND EXISTS (SELECT 1 FROM core.activity_signups g
    JOIN core.activities a ON a.school_id=g.school_id AND a.id=g.activity_id
    WHERE g.school_id=s AND g.id=n AND (g.guardian_id=core.actor() OR core.teaches(s,a.class_id)))
$$;

-- Only context for an already visible activity is returned; names and aggregate
-- counts come from tenant rows the caller may not see through RLS on its own.
CREATE FUNCTION core.activity_context(s uuid,n uuid)
RETURNS TABLE (id uuid,school_id uuid,class_id uuid,class_name text,title text,kind text,description text,
  capacity integer,signup_from timestamptz,signup_until timestamptz,owner_id uuid,owner_name text,state text,
  version integer,created_at timestamptz,confirmed_count integer,waitlisted_count integer)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,core AS $$
  SELECT a.id,a.school_id,a.class_id,c.name,a.title,a.kind,a.description,a.capacity,a.signup_from,a.signup_until,
    a.owner_id,m.display_name,a.state,a.version,a.created_at,
    (SELECT count(*)::integer FROM core.activity_signups x WHERE x.school_id=a.school_id AND x.activity_id=a.id AND x.state='confirmed'),
    (SELECT count(*)::integer FROM core.activity_signups x WHERE x.school_id=a.school_id AND x.activity_id=a.id AND x.state='waitlisted')
    FROM core.activities a
    JOIN core.classes c ON c.school_id=a.school_id AND c.id=a.class_id
    JOIN core.memberships m ON m.school_id=a.school_id AND m.user_id=a.owner_id
    WHERE a.school_id=s AND a.id=n AND core.visible_activity(s,n)
$$;
CREATE FUNCTION core.activity_signups_context(s uuid,activity uuid)
RETURNS TABLE (id uuid,activity_id uuid,student_id uuid,student_name text,guardian_id uuid,guardian_name text,
  state text,"position" integer,version integer,created_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,core AS $$
  SELECT g.id,g.activity_id,g.student_id,st.name,g.guardian_id,gm.display_name,g.state,g."position",g.version,g.created_at
    FROM core.activity_signups g
    JOIN core.activities a ON a.school_id=g.school_id AND a.id=g.activity_id
    LEFT JOIN core.students st ON st.school_id=g.school_id AND st.id=g.student_id
    LEFT JOIN core.memberships gm ON gm.school_id=g.school_id AND gm.user_id=g.guardian_id
    WHERE g.school_id=s AND g.activity_id=activity AND core.visible_activity(s,activity)
      AND (g.guardian_id=core.actor() OR core.teaches(s,a.class_id))
    ORDER BY g."position",g.created_at,g.id
$$;

-- Audit is metadata-only. Signup/transfer events also reach the outbox; closure
-- is an administrative mark that needs no downstream effect, so it is audited
-- without an outbox row. The request id is mandatory (audit_events.request_id).
CREATE FUNCTION core.activity_audit(s uuid,n uuid,v integer,action text,request uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,core AS $$
BEGIN
  INSERT INTO core.audit_events(school_id,id,actor_id,action,aggregate_id,aggregate_version,request_id)
    VALUES (s,gen_random_uuid(),core.actor(),action,n,v,request);
END $$;
CREATE FUNCTION core.activity_emit(s uuid,n uuid,v integer,event text,request uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,core AS $$
BEGIN
  PERFORM core.activity_audit(s,n,v,event,request);
  INSERT INTO core.outbox(school_id,id,actor_id,event_type,aggregate_id,aggregate_version,payload)
    VALUES (s,gen_random_uuid(),core.actor(),event,n,v,'{}'::jsonb);
END $$;

-- No caller-supplied participant or seat count is trusted. The school advisory
-- lock is the same one tenantTransaction takes, so authorization revocations
-- and concurrent signups serialize; scope is re-judged after the wait, and the
-- activity row lock plus a recount decides capacity (no read-then-blind-insert).
CREATE FUNCTION core.activity_command(s uuid,op text,target uuid,expected integer,data jsonb,request uuid,event text)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,core AS $$
DECLARE
  a core.activities%ROWTYPE;
  g core.activity_signups%ROWTYPE;
  signup_row core.activity_signups%ROWTYPE;
  expected_event text;
  student_value uuid;
  teacher_value uuid;
  next_position integer;
  signup_state text;
  signup_existed boolean;
  promoted_id uuid;
  promoted_position integer;
  promoted_version integer;
  cancelled_row record;
BEGIN
  IF NOT coalesce(core.in_tenant(s) AND core.valid_member(s,core.actor()),false) THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Activity unavailable';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('stsf:school:'||s::text,0));
  IF NOT coalesce(core.valid_member(s,core.actor()),false) THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Activity unavailable';
  END IF;
  IF request IS NULL OR data IS NULL OR jsonb_typeof(data)<>'object'
    OR (event IS NOT NULL AND event NOT IN ('activity.signup_confirmed','activity.waitlisted',
      'activity.signup_cancelled','activity.owner_transferred')) THEN
    RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid activity input';
  END IF;
  expected_event := CASE op WHEN 'cancel' THEN 'activity.signup_cancelled'
    WHEN 'transfer' THEN 'activity.owner_transferred' WHEN 'signup' THEN 'derived' ELSE NULL END;
  IF expected_event IS DISTINCT FROM 'derived' AND event IS DISTINCT FROM expected_event THEN
    RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid activity input';
  END IF;
  IF op='signup' AND event IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid activity input';
  END IF;
  SELECT * INTO a FROM core.activities WHERE school_id=s AND id=target FOR UPDATE;
  IF NOT FOUND OR NOT coalesce(core.visible_activity(s,target),false) THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Activity unavailable';
  END IF;
  IF op='signup' THEN
    IF expected IS DISTINCT FROM a.version OR a.state<>'open'
      OR statement_timestamp()<a.signup_from OR statement_timestamp()>a.signup_until THEN
      RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Activity conflict';
    END IF;
    student_value := (data->>'studentId')::uuid;
    IF NOT coalesce(core.linked(s,student_value,core.actor()),false) OR NOT EXISTS (
      SELECT 1 FROM core.students st WHERE st.school_id=s AND st.id=student_value AND st.active AND st.class_id=a.class_id) THEN
      RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Activity unavailable';
    END IF;
    SELECT * INTO g FROM core.activity_signups
      WHERE school_id=s AND activity_id=target AND student_id=student_value FOR UPDATE;
    signup_existed := FOUND;
    IF signup_existed AND g.state<>'cancelled' THEN
      RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Activity conflict';
    END IF;
    SELECT coalesce(max(x."position"),0)+1 INTO next_position FROM core.activity_signups x
      WHERE x.school_id=s AND x.activity_id=target;
    IF (SELECT count(*) FROM core.activity_signups x
        WHERE x.school_id=s AND x.activity_id=target AND x.state='confirmed')<a.capacity THEN
      signup_state := 'confirmed';
    ELSE
      signup_state := 'waitlisted';
    END IF;
    IF signup_existed THEN
      UPDATE core.activity_signups SET state=signup_state,guardian_id=core.actor(),
        "position"=next_position,version=version+1
        WHERE school_id=s AND id=g.id RETURNING * INTO signup_row;
    ELSE
      INSERT INTO core.activity_signups(school_id,id,activity_id,student_id,guardian_id,state,"position")
        VALUES (s,gen_random_uuid(),target,student_value,core.actor(),signup_state,next_position)
        RETURNING * INTO signup_row;
    END IF;
    event := CASE signup_state WHEN 'confirmed' THEN 'activity.signup_confirmed' ELSE 'activity.waitlisted' END;
    PERFORM core.activity_emit(s,signup_row.id,signup_row.version,event,request);
    RETURN '{"promoted":null}'::jsonb;
  ELSIF op='cancel' THEN
    student_value := (data->>'studentId')::uuid;
    SELECT * INTO g FROM core.activity_signups
      WHERE school_id=s AND activity_id=target AND student_id=student_value FOR UPDATE;
    IF NOT FOUND OR g.guardian_id<>core.actor()
      OR NOT coalesce(core.linked(s,student_value,core.actor()),false) THEN
      RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Activity unavailable';
    END IF;
    IF g.state='cancelled' OR expected IS DISTINCT FROM g.version THEN
      RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Activity conflict';
    END IF;
    UPDATE core.activity_signups SET state='cancelled',version=version+1
      WHERE school_id=s AND id=g.id RETURNING * INTO signup_row;
    PERFORM core.activity_emit(s,signup_row.id,signup_row.version,event,request);
    promoted_id := NULL;
    -- A released seat is refilled in queue order, before another signup can race.
    IF g.state='confirmed' AND a.state='open' THEN
      SELECT x.id,x."position" INTO promoted_id,promoted_position FROM core.activity_signups x
        WHERE x.school_id=s AND x.activity_id=target AND x.state='waitlisted'
        ORDER BY x."position",x.created_at,x.id LIMIT 1 FOR UPDATE;
      IF promoted_id IS NOT NULL THEN
        UPDATE core.activity_signups SET state='confirmed',version=version+1
          WHERE school_id=s AND id=promoted_id RETURNING version INTO promoted_version;
        PERFORM core.activity_emit(s,promoted_id,promoted_version,'activity.signup_confirmed',request);
      END IF;
    END IF;
    RETURN jsonb_build_object('promoted',CASE WHEN promoted_id IS NULL THEN NULL
      ELSE jsonb_build_object('id',promoted_id,'position',promoted_position) END);
  ELSIF op IN ('close','cancel_activity') THEN
    IF a.owner_id<>core.actor() THEN
      RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Activity unavailable';
    END IF;
    IF expected IS DISTINCT FROM a.version OR (op='close' AND a.state<>'open') OR (op='cancel_activity' AND a.state='cancelled') THEN
      RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Activity conflict';
    END IF;
    IF op='close' THEN
      UPDATE core.activities SET state='closed',version=version+1 WHERE school_id=s AND id=target;
      PERFORM core.activity_audit(s,target,a.version+1,'activity.closed',request);
      RETURN '{"promoted":null}'::jsonb;
    END IF;
    UPDATE core.activities SET state='cancelled',version=version+1 WHERE school_id=s AND id=target;
    PERFORM core.activity_audit(s,target,a.version+1,'activity.cancelled',request);
    -- Released seats leave no waitlist behind; every affected signup is audited.
    FOR cancelled_row IN UPDATE core.activity_signups SET state='cancelled',version=version+1
      WHERE school_id=s AND activity_id=target AND state<>'cancelled' RETURNING id,version LOOP
      PERFORM core.activity_emit(s,cancelled_row.id,cancelled_row.version,'activity.signup_cancelled',request);
    END LOOP;
    RETURN '{"promoted":null}'::jsonb;
  ELSIF op='transfer' THEN
    IF a.owner_id<>core.actor() OR a.state='cancelled' THEN
      RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Activity unavailable';
    END IF;
    IF expected IS DISTINCT FROM a.version THEN
      RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Activity conflict';
    END IF;
    teacher_value := (data->>'teacherId')::uuid;
    IF NOT coalesce(core.valid_member(s,teacher_value,'teacher'),false) THEN
      RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Activity unavailable';
    END IF;
    UPDATE core.activities SET owner_id=teacher_value,version=version+1 WHERE school_id=s AND id=target;
    PERFORM core.activity_emit(s,target,a.version+1,event,request);
    RETURN '{"promoted":null}'::jsonb;
  ELSE
    RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid activity input';
  END IF;
END $$;

ALTER TABLE core.activities ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.activities FORCE ROW LEVEL SECURITY;
ALTER TABLE core.activity_signups ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.activity_signups FORCE ROW LEVEL SECURITY;
REVOKE ALL ON core.activities,core.activity_signups FROM PUBLIC,stsf_app,stsf_worker;
CREATE POLICY activity_read ON core.activities FOR SELECT TO stsf_app USING (core.visible_activity(school_id,id));
-- Creation is the only direct insert: the owner must teach the class and can
-- never name another owner or start in a non-open state.
CREATE POLICY activity_insert ON core.activities FOR INSERT TO stsf_app
  WITH CHECK (core.in_tenant(school_id) AND owner_id=core.actor() AND core.teaches(school_id,class_id) AND version=1);
CREATE POLICY activity_signup_read ON core.activity_signups FOR SELECT TO stsf_app
  USING (core.visible_activity_signup(school_id,id));

REVOKE ALL ON FUNCTION core.visible_activity(uuid,uuid),core.visible_activity_signup(uuid,uuid),
  core.activity_context(uuid,uuid),core.activity_signups_context(uuid,uuid),
  core.activity_audit(uuid,uuid,integer,text,uuid),core.activity_emit(uuid,uuid,integer,text,uuid),
  core.activity_command(uuid,text,uuid,integer,jsonb,uuid,text) FROM PUBLIC,stsf_app,stsf_worker;
GRANT SELECT ON core.activities,core.activity_signups TO stsf_app;
GRANT INSERT ON core.activities TO stsf_app;
GRANT EXECUTE ON FUNCTION core.visible_activity(uuid,uuid),core.visible_activity_signup(uuid,uuid),
  core.activity_context(uuid,uuid),core.activity_signups_context(uuid,uuid),
  core.activity_command(uuid,text,uuid,integer,jsonb,uuid,text) TO stsf_app;