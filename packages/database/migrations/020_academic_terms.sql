-- FR-01 academic calendar and teaching groups (incremental organisation data).
--   * academic_terms: school terms with a half-open [starts_on,ends_on) range
--     semantics, so a term that starts exactly when another ends is allowed
--     while any real overlap inside one school is rejected (23P01 -> 409).
--   * teaching_groups: a subject class inside one active term, taught by one
--     teacher of the same school. UNIQUE(school_id,term_id,name) stops duplicate
--     group names inside a term.
--   * teaching_group_members: roster rows. A student may belong to a group even
--     when the group is not their administrative class (走班); only school
--     membership and the active flag are required.
-- All three tables FORCE RLS and expose no direct write grant for runtime
-- roles. Every write runs through core.academic_command (SECURITY DEFINER,
-- school lock, post-lock teacher re-check, optimistic version where a caller
-- supplies expectedVersion).

CREATE TABLE core.academic_terms (
  school_id uuid NOT NULL REFERENCES core.schools(school_id),
  id uuid NOT NULL,
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 100),
  starts_on date NOT NULL,
  ends_on date NOT NULL,
  state text NOT NULL DEFAULT 'active' CHECK (state IN ('active','archived')),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (school_id,id),
  CHECK (ends_on > starts_on)
);
CREATE INDEX academic_terms_range ON core.academic_terms(school_id,starts_on,ends_on);

-- Half-open overlap judgement: two ranges conflict only when each starts
-- strictly before the other ends. Touching boundaries stay legal.
CREATE FUNCTION core.academic_terms_no_overlap() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,core AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM core.academic_terms t
    WHERE t.school_id=NEW.school_id AND t.id<>NEW.id
      AND t.starts_on < NEW.ends_on AND t.ends_on > NEW.starts_on) THEN
    RAISE EXCEPTION USING ERRCODE='23P01',MESSAGE='Academic term range overlap';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER academic_terms_no_overlap BEFORE INSERT OR UPDATE OF school_id,starts_on,ends_on
  ON core.academic_terms FOR EACH ROW EXECUTE FUNCTION core.academic_terms_no_overlap();

CREATE TABLE core.teaching_groups (
  school_id uuid NOT NULL,
  id uuid NOT NULL,
  term_id uuid NOT NULL,
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 100),
  subject text NOT NULL CHECK (length(btrim(subject)) BETWEEN 1 AND 60),
  teacher_id uuid NOT NULL,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (school_id,id),
  UNIQUE (school_id,term_id,name),
  FOREIGN KEY (school_id,term_id) REFERENCES core.academic_terms(school_id,id),
  FOREIGN KEY (school_id,teacher_id) REFERENCES core.memberships(school_id,user_id)
);
CREATE INDEX teaching_groups_page ON core.teaching_groups(school_id,term_id,id);

CREATE TABLE core.teaching_group_members (
  school_id uuid NOT NULL,
  id uuid NOT NULL,
  group_id uuid NOT NULL,
  student_id uuid NOT NULL,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (school_id,id),
  UNIQUE (school_id,group_id,student_id),
  FOREIGN KEY (school_id,group_id) REFERENCES core.teaching_groups(school_id,id),
  FOREIGN KEY (school_id,student_id) REFERENCES core.students(school_id,id)
);
CREATE INDEX teaching_group_members_page ON core.teaching_group_members(school_id,group_id,created_at,student_id);

CREATE FUNCTION core.academic_emit(s uuid,n uuid,v integer,event text,request uuid) RETURNS void
LANGUAGE plpgsql SET search_path=pg_catalog,core AS $$
BEGIN
  INSERT INTO core.audit_events(school_id,id,actor_id,action,aggregate_id,aggregate_version,request_id)
    VALUES (s,gen_random_uuid(),core.actor(),event,n,v,request);
  INSERT INTO core.outbox(school_id,id,actor_id,event_type,aggregate_id,aggregate_version,payload)
    VALUES (s,gen_random_uuid(),core.actor(),event,n,v,'{}'::jsonb);
END $$;

-- Single write path. The caller must be a current teacher of the tenant before
-- and after the school advisory lock (revocation may land while waiting).
-- Member batches are deduplicated here; a batch that changes nothing is a
-- successful no-op and emits no event/version churn (idempotent remove and
-- repeated add). Cross-school or inactive students/terms are reported as
-- invisible (42501) so existence never leaks; a structurally invalid body is
-- 22023.
CREATE FUNCTION core.academic_command(s uuid,op text,target uuid,expected integer,
  data jsonb,request uuid,event text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,core AS $$
DECLARE
  term_row core.academic_terms%ROWTYPE;
  group_row core.teaching_groups%ROWTYPE;
  member_ids uuid[];
  changed integer;
  row_version integer;
BEGIN
  IF NOT coalesce(core.in_tenant(s) AND core.valid_member(s,core.actor(),'teacher'),false) THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Academic object unavailable';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('stsf:school:'||s::text,0));
  IF NOT coalesce(core.valid_member(s,core.actor(),'teacher'),false) THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Academic object unavailable';
  END IF;
  IF op NOT IN ('term_create','term_archive','group_create','group_member_add','group_member_remove')
    OR event IS DISTINCT FROM (CASE op WHEN 'term_create' THEN 'academic.term_created'
        WHEN 'term_archive' THEN 'academic.term_archived' WHEN 'group_create' THEN 'academic.group_created'
        WHEN 'group_member_add' THEN 'academic.group_member_added'
        WHEN 'group_member_remove' THEN 'academic.group_member_removed' END)
    OR request IS NULL OR data IS NULL OR jsonb_typeof(data)<>'object' THEN
    RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid academic input';
  END IF;
  IF op='term_create' THEN
    IF data->>'name' IS NULL OR length(btrim(data->>'name')) NOT BETWEEN 1 AND 100
      OR data->>'starts_on' IS NULL OR data->>'starts_on' !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
      OR data->>'ends_on' IS NULL OR data->>'ends_on' !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' THEN
      RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid academic input';
    END IF;
    IF (data->>'ends_on')::date <= (data->>'starts_on')::date THEN
      RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid academic input';
    END IF;
    INSERT INTO core.academic_terms(school_id,id,name,starts_on,ends_on)
      VALUES (s,target,btrim(data->>'name'),(data->>'starts_on')::date,(data->>'ends_on')::date);
    PERFORM core.academic_emit(s,target,1,event,request);
    RETURN target;
  END IF;
  IF op='term_archive' THEN
    SELECT * INTO term_row FROM core.academic_terms WHERE school_id=s AND id=target FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Academic object unavailable'; END IF;
    IF term_row.state<>'active' OR expected IS DISTINCT FROM term_row.version THEN
      RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Academic term conflict';
    END IF;
    UPDATE core.academic_terms SET state='archived',version=version+1 WHERE school_id=s AND id=target;
    SELECT version INTO row_version FROM core.academic_terms WHERE school_id=s AND id=target;
    PERFORM core.academic_emit(s,target,row_version,event,request);
    RETURN target;
  END IF;
  IF op='group_create' THEN
    IF data->>'term_id' IS NULL OR data->>'term_id' !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
      OR data->>'name' IS NULL OR length(btrim(data->>'name')) NOT BETWEEN 1 AND 100
      OR data->>'subject' IS NULL OR length(btrim(data->>'subject')) NOT BETWEEN 1 AND 60 THEN
      RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid academic input';
    END IF;
    SELECT * INTO term_row FROM core.academic_terms WHERE school_id=s AND id=(data->>'term_id')::uuid;
    IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Academic object unavailable'; END IF;
    IF term_row.state<>'active' THEN
      RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Academic term conflict';
    END IF;
    INSERT INTO core.teaching_groups(school_id,id,term_id,name,subject,teacher_id)
      VALUES (s,target,term_row.id,btrim(data->>'name'),btrim(data->>'subject'),core.actor());
    PERFORM core.academic_emit(s,target,1,event,request);
    RETURN target;
  END IF;
  -- group_member_add / group_member_remove
  SELECT * INTO group_row FROM core.teaching_groups WHERE school_id=s AND id=target FOR UPDATE;
  IF NOT FOUND OR group_row.teacher_id<>core.actor() THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Academic object unavailable';
  END IF;
  IF jsonb_typeof(data->'student_ids') IS DISTINCT FROM 'array'
    OR jsonb_array_length(data->'student_ids') NOT BETWEEN 1 AND 50 THEN
    RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid academic input';
  END IF;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements_text(data->'student_ids') AS t(v)
    WHERE t.v !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$') THEN
    RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid academic input';
  END IF;
  SELECT array_agg(DISTINCT t.v::uuid) INTO member_ids FROM jsonb_array_elements_text(data->'student_ids') AS t(v);
  IF member_ids IS NULL THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid academic input'; END IF;
  IF EXISTS (SELECT 1 FROM unnest(member_ids) AS m(sid)
    WHERE NOT EXISTS (SELECT 1 FROM core.students st WHERE st.school_id=s AND st.id=m.sid AND st.active)) THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Academic object unavailable';
  END IF;
  IF op='group_member_add' THEN
    INSERT INTO core.teaching_group_members(school_id,id,group_id,student_id)
      SELECT s,gen_random_uuid(),target,m.sid FROM unnest(member_ids) AS m(sid)
      ON CONFLICT (school_id,group_id,student_id) DO NOTHING;
  ELSE
    DELETE FROM core.teaching_group_members
      WHERE school_id=s AND group_id=target AND student_id=ANY(member_ids);
  END IF;
  GET DIAGNOSTICS changed = ROW_COUNT;
  IF changed>0 THEN
    UPDATE core.teaching_groups SET version=version+1 WHERE school_id=s AND id=target;
    SELECT version INTO row_version FROM core.teaching_groups WHERE school_id=s AND id=target;
    PERFORM core.academic_emit(s,target,row_version,event,request);
  END IF;
  RETURN target;
END $$;

ALTER TABLE core.academic_terms ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.academic_terms FORCE ROW LEVEL SECURITY;
ALTER TABLE core.teaching_groups ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.teaching_groups FORCE ROW LEVEL SECURITY;
ALTER TABLE core.teaching_group_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.teaching_group_members FORCE ROW LEVEL SECURITY;
REVOKE ALL ON core.academic_terms,core.teaching_groups,core.teaching_group_members FROM PUBLIC,stsf_app,stsf_worker;

-- Every valid member of the school reads the calendar and the groups; writes
-- have no table grant at all and run only through core.academic_command.
CREATE POLICY academic_terms_read ON core.academic_terms FOR SELECT TO stsf_app
  USING (core.in_tenant(school_id) AND core.valid_member(school_id,core.actor()));
CREATE POLICY teaching_groups_read ON core.teaching_groups FOR SELECT TO stsf_app
  USING (core.in_tenant(school_id) AND core.valid_member(school_id,core.actor()));
CREATE POLICY teaching_group_members_read ON core.teaching_group_members FOR SELECT TO stsf_app
  USING (core.in_tenant(school_id) AND core.valid_member(school_id,core.actor()));

-- Display names (teacher, term, student) come from tenant rows that member RLS
-- may hide; both functions re-judge school membership before returning.
CREATE FUNCTION core.teaching_group_context(s uuid,n uuid)
RETURNS TABLE (id uuid,term_id uuid,term_name text,term_state text,name text,subject text,
  teacher_id uuid,teacher_name text,created_at timestamptz,version integer)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,core AS $$
  SELECT g.id,g.term_id,t.name,t.state,g.name,g.subject,g.teacher_id,m.display_name,g.created_at,g.version
    FROM core.teaching_groups g
    JOIN core.academic_terms t ON t.school_id=g.school_id AND t.id=g.term_id
    JOIN core.memberships m ON m.school_id=g.school_id AND m.user_id=g.teacher_id
    WHERE g.school_id=s AND g.id=n AND core.in_tenant(s) AND core.valid_member(s,core.actor())
$$;

CREATE FUNCTION core.teaching_group_members_context(s uuid,g uuid)
RETURNS TABLE (student_id uuid,student_name text,class_id uuid,created_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,core AS $$
  SELECT gm.student_id,st.name,st.class_id,gm.created_at
    FROM core.teaching_group_members gm
    JOIN core.students st ON st.school_id=gm.school_id AND st.id=gm.student_id
    WHERE gm.school_id=s AND gm.group_id=g AND core.in_tenant(s) AND core.valid_member(s,core.actor())
    ORDER BY gm.created_at,gm.student_id
$$;

REVOKE ALL ON FUNCTION core.academic_command(uuid,text,uuid,integer,jsonb,uuid,text),
  core.academic_emit(uuid,uuid,integer,text,uuid),
  core.academic_terms_no_overlap(),
  core.teaching_group_context(uuid,uuid),core.teaching_group_members_context(uuid,uuid)
  FROM PUBLIC,stsf_app,stsf_worker;
GRANT SELECT ON core.academic_terms,core.teaching_groups,core.teaching_group_members TO stsf_app;
GRANT EXECUTE ON FUNCTION core.academic_command(uuid,text,uuid,integer,jsonb,uuid,text),
  core.teaching_group_context(uuid,uuid),core.teaching_group_members_context(uuid,uuid) TO stsf_app;