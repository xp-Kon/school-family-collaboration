-- FR-09 health and life collaboration (clinic, accommodation, meal, transport).
-- Records carry only the minimum necessary text and are never broadcast to the
-- whole school: the minimum reasonable audience is the author, the student's
-- currently valid guardians and the teachers of the student's current class.
CREATE TABLE core.health_life_records (
  school_id uuid NOT NULL,
  id uuid NOT NULL,
  student_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('clinic','accommodation','meal','transport')),
  summary text NOT NULL CHECK (length(btrim(summary)) BETWEEN 1 AND 500),
  detail text CHECK (detail IS NULL OR length(btrim(detail)) BETWEEN 1 AND 1000),
  owner_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','closed')),
  version integer NOT NULL DEFAULT 1 CHECK (version>0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (school_id,id),
  FOREIGN KEY (school_id,student_id) REFERENCES core.students(school_id,id),
  FOREIGN KEY (school_id,owner_id) REFERENCES core.memberships(school_id,user_id)
);
CREATE INDEX health_life_records_student ON core.health_life_records(school_id,student_id,status);
CREATE INDEX health_life_records_owner ON core.health_life_records(school_id,owner_id,status);

-- Private visibility helper: owner, current class teacher or currently linked
-- guardian only. Kept private (no runtime EXECUTE) so the RLS policy below
-- inlines the same predicate instead of calling it.
CREATE FUNCTION core.visible_health_record(s uuid,n uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,core AS $$
  SELECT core.in_tenant(s) AND core.valid_member(s,core.actor()) AND EXISTS (
    SELECT 1 FROM core.health_life_records r
    JOIN core.students st ON st.school_id=r.school_id AND st.id=r.student_id
    WHERE r.school_id=s AND r.id=n AND st.active
      AND (r.owner_id=core.actor() OR core.teaches(s,st.class_id) OR core.linked(s,r.student_id,core.actor())))
$$;

-- Names come from tenant rows the caller may not see through RLS (a class
-- teacher does not own a record written by a colleague, a guardian cannot read
-- memberships), so only already authorized context is assembled here.
CREATE FUNCTION core.health_life_context(s uuid,n uuid)
RETURNS TABLE (student_id uuid,student_name text,class_id uuid,class_name text,owner_name text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,core AS $$
  SELECT r.student_id,st.name,st.class_id,c.name,o.display_name
    FROM core.health_life_records r
    JOIN core.students st ON st.school_id=r.school_id AND st.id=r.student_id
    JOIN core.classes c ON c.school_id=st.school_id AND c.id=st.class_id
    JOIN core.memberships o ON o.school_id=r.school_id AND o.user_id=r.owner_id
    WHERE r.school_id=s AND r.id=n AND core.visible_health_record(s,n)
$$;

-- Event bodies stay metadata-only: aggregate ID, kind, version and status.
-- Summary and detail never travel through audit, outbox or idempotency rows.
CREATE FUNCTION core.health_life_emit(s uuid,n uuid,v integer,event text,kind text,status text,request uuid) RETURNS void
LANGUAGE plpgsql SET search_path=pg_catalog,core AS $$
BEGIN
  INSERT INTO core.audit_events(school_id,id,actor_id,action,aggregate_id,aggregate_version,request_id)
    VALUES (s,gen_random_uuid(),core.actor(),event,n,v,request);
  INSERT INTO core.outbox(school_id,id,actor_id,event_type,aggregate_id,aggregate_version,payload)
    VALUES (s,gen_random_uuid(),core.actor(),event,n,v,
      jsonb_build_object('recordId',n,'kind',kind,'status',status,'version',v));
END $$;

-- Single SECURITY DEFINER write path (create/update/close). Same advisory lock
-- as tenantTransaction, authorization and student validity re-checked after
-- waiting, then the row is locked and the optimistic version compared.
CREATE FUNCTION core.health_life_command(s uuid,op text,target uuid,expected integer,data jsonb,request uuid,event text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,core AS $$
DECLARE
  rec core.health_life_records%ROWTYPE;
  v_event text;
  v_kind text;
  v_summary text;
  v_detail text;
  v_student uuid;
  v_class uuid;
  v_id uuid;
  v_status text;
BEGIN
  IF NOT coalesce(core.in_tenant(s) AND core.valid_member(s,core.actor()),false) THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Health record unavailable';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('stsf:school:'||s::text,0));
  IF NOT coalesce(core.valid_member(s,core.actor()),false) THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Health record unavailable';
  END IF;
  v_event := CASE op WHEN 'create' THEN 'health.record_created'
    WHEN 'update' THEN 'health.record_updated' WHEN 'close' THEN 'health.record_closed' END;
  IF v_event IS NULL OR event IS DISTINCT FROM v_event OR request IS NULL
    OR data IS NULL OR jsonb_typeof(data)<>'object' THEN
    RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid health record input';
  END IF;
  IF op='create' THEN
    IF NOT coalesce(core.valid_member(s,core.actor(),'teacher'),false) THEN
      RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Health record unavailable';
    END IF;
    v_student := (data->>'studentId')::uuid;
    v_kind := data->>'kind';
    v_summary := data->>'summary';
    v_detail := data->>'detail';
    IF v_student IS NULL OR v_kind IS NULL OR v_kind NOT IN ('clinic','accommodation','meal','transport')
      OR v_summary IS NULL OR length(btrim(v_summary)) NOT BETWEEN 1 AND 500
      OR (v_detail IS NOT NULL AND length(btrim(v_detail)) NOT BETWEEN 1 AND 1000) THEN
      RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid health record input';
    END IF;
    -- Student must be active and currently enrolled in a class the caller teaches.
    SELECT st.class_id INTO v_class FROM core.students st
      WHERE st.school_id=s AND st.id=v_student AND st.active;
    IF v_class IS NULL OR NOT coalesce(core.teaches(s,v_class),false) THEN
      RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Health record unavailable';
    END IF;
    v_id := gen_random_uuid();
    INSERT INTO core.health_life_records(school_id,id,student_id,kind,summary,detail,owner_id)
      VALUES (s,v_id,v_student,v_kind,v_summary,v_detail,core.actor());
    PERFORM core.health_life_emit(s,v_id,1,event,v_kind,'active',request);
    RETURN v_id;
  END IF;
  SELECT * INTO rec FROM core.health_life_records WHERE school_id=s AND id=target FOR UPDATE;
  IF NOT FOUND OR rec.owner_id<>core.actor() THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Health record unavailable';
  END IF;
  IF expected IS DISTINCT FROM rec.version OR rec.status<>'active' THEN
    RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Health record conflict';
  END IF;
  IF op='update' THEN
    v_kind := data->>'kind';
    v_summary := data->>'summary';
    v_detail := data->>'detail';
    IF v_kind IS NULL OR v_kind NOT IN ('clinic','accommodation','meal','transport')
      OR v_summary IS NULL OR length(btrim(v_summary)) NOT BETWEEN 1 AND 500
      OR (v_detail IS NOT NULL AND length(btrim(v_detail)) NOT BETWEEN 1 AND 1000) THEN
      RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid health record input';
    END IF;
    UPDATE core.health_life_records SET kind=v_kind,summary=v_summary,detail=v_detail,version=rec.version+1
      WHERE school_id=s AND id=target;
    v_status := 'active';
  ELSIF op='close' THEN
    UPDATE core.health_life_records SET status='closed',version=rec.version+1 WHERE school_id=s AND id=target;
    v_kind := rec.kind;
    v_status := 'closed';
  ELSE
    RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid health record input';
  END IF;
  PERFORM core.health_life_emit(s,target,rec.version+1,event,v_kind,v_status,request);
  RETURN target;
END $$;

ALTER TABLE core.health_life_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.health_life_records FORCE ROW LEVEL SECURITY;
REVOKE ALL ON core.health_life_records FROM PUBLIC,stsf_app,stsf_worker;

-- Inline minimum-audience predicate: author, current class teachers, or the
-- student's currently valid guardians. Any other same-school teacher is denied.
CREATE POLICY health_life_read ON core.health_life_records FOR SELECT TO stsf_app
  USING (core.in_tenant(school_id) AND core.valid_member(school_id,core.actor())
    AND (owner_id=core.actor() OR EXISTS (
      SELECT 1 FROM core.students st WHERE st.school_id=health_life_records.school_id
        AND st.id=health_life_records.student_id AND st.active
        AND (core.teaches(health_life_records.school_id,st.class_id)
          OR core.linked(health_life_records.school_id,health_life_records.student_id,core.actor())))));

REVOKE ALL ON FUNCTION core.visible_health_record(uuid,uuid),core.health_life_context(uuid,uuid),
  core.health_life_emit(uuid,uuid,integer,text,text,text,uuid),
  core.health_life_command(uuid,text,uuid,integer,jsonb,uuid,text) FROM PUBLIC,stsf_app,stsf_worker;
-- Read-only runtime surface: no INSERT/UPDATE/DELETE grant exists, so every
-- write goes through the command above.
GRANT SELECT ON core.health_life_records TO stsf_app;
GRANT EXECUTE ON FUNCTION core.health_life_context(uuid,uuid),core.health_life_command(uuid,text,uuid,integer,jsonb,uuid,text) TO stsf_app;