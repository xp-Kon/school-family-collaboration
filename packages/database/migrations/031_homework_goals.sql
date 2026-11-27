-- Stage goals for a class and subject. A goal records only a title, an
-- optional description, a date range and an owner. Closing a goal stops it
-- without deleting history; nothing here computes completion, scores or
-- automatic evaluation.

CREATE TABLE core.homework_goals (
  school_id uuid NOT NULL,
  id uuid NOT NULL,
  class_id uuid NOT NULL,
  subject text NOT NULL CHECK (length(btrim(subject)) BETWEEN 1 AND 60),
  title text NOT NULL CHECK (length(btrim(title)) BETWEEN 1 AND 160),
  description text CHECK (description IS NULL OR length(btrim(description)) BETWEEN 1 AND 2000),
  starts_on date NOT NULL,
  ends_on date NOT NULL,
  owner_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','closed')),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (school_id,id),
  FOREIGN KEY (school_id,class_id) REFERENCES core.classes(school_id,id),
  FOREIGN KEY (school_id,owner_id) REFERENCES core.memberships(school_id,user_id),
  CHECK (ends_on >= starts_on)
);
CREATE INDEX homework_goals_class_start ON core.homework_goals(school_id,class_id,starts_on);

CREATE FUNCTION core.homework_goal_emit(s uuid,n uuid,v integer,event text,request uuid) RETURNS void
LANGUAGE plpgsql SET search_path=pg_catalog,core AS $$
DECLARE
  g core.homework_goals%ROWTYPE;
BEGIN
  SELECT * INTO g FROM core.homework_goals WHERE school_id=s AND id=n;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Homework goal conflict';
  END IF;
  INSERT INTO core.audit_events(school_id,id,actor_id,action,aggregate_id,aggregate_version,request_id)
    VALUES (s,gen_random_uuid(),core.actor(),event,n,v,request);
  INSERT INTO core.outbox(school_id,id,actor_id,event_type,aggregate_id,aggregate_version,payload)
    VALUES (s,gen_random_uuid(),core.actor(),event,n,v,
      jsonb_build_object('goalId',g.id,'classId',g.class_id,'status',g.status,'version',v));
END $$;

-- The single write path for goals. Every branch serializes on the school
-- advisory lock, re-checks the teaching scope after waiting and keeps the
-- version check under FOR UPDATE. Only the owner teacher may close a goal,
-- and only while still teaching the class.
CREATE FUNCTION core.homework_goal_command(s uuid,op text,target uuid,expected integer,data jsonb,request uuid,event text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,core AS $$
DECLARE
  g core.homework_goals%ROWTYPE;
  v_class uuid;
  v_subject text;
  v_title text;
  v_description text;
  v_starts_text text;
  v_ends_text text;
  v_starts date;
  v_ends date;
BEGIN
  IF NOT coalesce(core.in_tenant(s) AND core.valid_member(s,core.actor(),'teacher'),false) THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Homework goal unavailable';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('stsf:school:'||s::text,0));
  IF NOT coalesce(core.valid_member(s,core.actor(),'teacher'),false) THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Homework goal unavailable';
  END IF;
  IF request IS NULL OR data IS NULL OR jsonb_typeof(data)<>'object'
    OR event IS DISTINCT FROM (CASE op WHEN 'create' THEN 'homework.goal_created'
      WHEN 'close' THEN 'homework.goal_closed' END) THEN
    RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid homework goal input';
  END IF;
  IF op='create' THEN
    IF data->>'classId' IS NULL THEN
      RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid homework goal input';
    END IF;
    v_class := (data->>'classId')::uuid;
    v_subject := btrim(coalesce(data->>'subject',''));
    v_title := btrim(coalesce(data->>'title',''));
    v_description := nullif(btrim(coalesce(data->>'description','')),'');
    v_starts_text := data->>'startsOn';
    v_ends_text := data->>'endsOn';
    IF v_subject='' OR length(v_subject)>60 OR v_title='' OR length(v_title)>160
      OR (data->>'description' IS NOT NULL AND (v_description IS NULL OR length(v_description)>2000))
      OR v_starts_text IS NULL OR v_starts_text !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
      OR v_ends_text IS NULL OR v_ends_text !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' THEN
      RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid homework goal input';
    END IF;
    v_starts := v_starts_text::date;
    v_ends := v_ends_text::date;
    IF v_ends < v_starts OR v_ends - v_starts > 180 THEN
      RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid homework goal input';
    END IF;
    -- Classes have no lifecycle flag in this schema; existence plus the
    -- teaching scope is the active-class check.
    IF NOT EXISTS (SELECT 1 FROM core.classes cl WHERE cl.school_id=s AND cl.id=v_class)
      OR NOT core.teaches(s,v_class) THEN
      RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Homework goal unavailable';
    END IF;
    INSERT INTO core.homework_goals(school_id,id,class_id,subject,title,description,starts_on,ends_on,owner_id)
      VALUES (s,target,v_class,v_subject,v_title,v_description,v_starts,v_ends,core.actor());
    PERFORM core.homework_goal_emit(s,target,1,event,request);
    RETURN target;
  ELSIF op='close' THEN
    SELECT * INTO g FROM core.homework_goals WHERE school_id=s AND id=target FOR UPDATE;
    IF NOT FOUND OR g.owner_id<>core.actor() OR NOT core.teaches(s,g.class_id) THEN
      RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Homework goal unavailable';
    END IF;
    IF expected IS DISTINCT FROM g.version OR g.status<>'active' THEN
      RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Homework goal conflict';
    END IF;
    UPDATE core.homework_goals SET status='closed',version=g.version+1
      WHERE school_id=s AND id=target;
    IF NOT FOUND THEN
      RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Homework goal conflict';
    END IF;
    PERFORM core.homework_goal_emit(s,target,g.version+1,event,request);
    RETURN target;
  END IF;
  RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid homework goal input';
END $$;

ALTER TABLE core.homework_goals ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.homework_goals FORCE ROW LEVEL SECURITY;
REVOKE ALL ON core.homework_goals FROM PUBLIC,stsf_app,stsf_worker;

-- Teachers read the classes they teach; guardians read only the class of a
-- child they are currently, verifiably linked to.
CREATE POLICY homework_goals_read ON core.homework_goals FOR SELECT TO stsf_app
  USING (core.in_tenant(school_id) AND core.valid_member(school_id,core.actor())
    AND (core.teaches(school_id,class_id)
      OR EXISTS (SELECT 1 FROM core.students st WHERE st.school_id=homework_goals.school_id
        AND st.class_id=homework_goals.class_id AND st.active
        AND core.linked(st.school_id,st.id,core.actor()))));

-- View assembly runs inside SECURITY DEFINER context so class and owner names
-- may come from tenant rows the caller cannot read directly. Visibility is
-- re-judged for every returned row.
CREATE FUNCTION core.homework_goal_context(s uuid,n uuid)
RETURNS TABLE (id uuid,class_id uuid,class_name text,subject text,title text,description text,
  starts_on text,ends_on text,owner_id uuid,owner_name text,status text,version integer,created_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,core AS $$
  SELECT g.id,g.class_id,c.name,g.subject,g.title,g.description,
    to_char(g.starts_on,'YYYY-MM-DD'),to_char(g.ends_on,'YYYY-MM-DD'),
    g.owner_id,m.display_name,g.status,g.version,g.created_at
  FROM core.homework_goals g
  JOIN core.classes c ON c.school_id=g.school_id AND c.id=g.class_id
  JOIN core.memberships m ON m.school_id=g.school_id AND m.user_id=g.owner_id
  WHERE g.school_id=s AND g.id=n AND core.in_tenant(s) AND core.valid_member(s,core.actor())
    AND (core.teaches(g.school_id,g.class_id)
      OR EXISTS (SELECT 1 FROM core.students st WHERE st.school_id=g.school_id AND st.class_id=g.class_id
        AND st.active AND core.linked(st.school_id,st.id,core.actor())))
$$;

REVOKE ALL ON FUNCTION core.homework_goal_emit(uuid,uuid,integer,text,uuid),
  core.homework_goal_command(uuid,text,uuid,integer,jsonb,uuid,text),
  core.homework_goal_context(uuid,uuid)
  FROM PUBLIC,stsf_app,stsf_worker;
GRANT SELECT ON core.homework_goals TO stsf_app;
GRANT EXECUTE ON FUNCTION core.homework_goal_command(uuid,text,uuid,integer,jsonb,uuid,text),
  core.homework_goal_context(uuid,uuid) TO stsf_app;