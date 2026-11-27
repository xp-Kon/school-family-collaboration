-- FR-07 homework scores: one numeric score and an optional short comment per
-- student and assignment. Scores are imported in two steps (preview, then
-- confirm) and only for published assignments. Guardians read only their own
-- children; the import event carries counts, never names or scores.

CREATE TABLE core.homework_scores (
  school_id uuid NOT NULL,
  id uuid NOT NULL,
  assignment_id uuid NOT NULL,
  student_id uuid NOT NULL,
  score numeric(5,2) NOT NULL CHECK (score BETWEEN 0 AND 100),
  comment text CHECK (comment IS NULL OR length(btrim(comment)) BETWEEN 1 AND 500),
  recorded_by uuid NOT NULL,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (school_id,id),
  UNIQUE (school_id,assignment_id,student_id),
  FOREIGN KEY (school_id,assignment_id) REFERENCES core.homework_assignments(school_id,id),
  FOREIGN KEY (school_id,student_id) REFERENCES core.students(school_id,id),
  FOREIGN KEY (school_id,recorded_by) REFERENCES core.memberships(school_id,user_id)
);
CREATE INDEX homework_scores_assignment ON core.homework_scores(school_id,assignment_id);

ALTER TABLE core.homework_scores ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.homework_scores FORCE ROW LEVEL SECURITY;
REVOKE ALL ON core.homework_scores FROM PUBLIC,stsf_app,stsf_worker;

-- Teachers read every score of the classes they teach. A guardian reads only
-- scores of the very student they are currently, verifiably linked to, and only
-- while the assignment is still published. No direct write grant exists; all
-- writes go through the command below.
CREATE POLICY homework_scores_read ON core.homework_scores FOR SELECT TO stsf_app
  USING (core.in_tenant(school_id) AND core.valid_member(school_id,core.actor())
    AND EXISTS (SELECT 1 FROM core.homework_assignments a
      WHERE a.school_id=homework_scores.school_id AND a.id=homework_scores.assignment_id
        AND (core.teaches(a.school_id,a.class_id)
          OR (a.status='published'
            AND core.linked(homework_scores.school_id,homework_scores.student_id,core.actor())))));

-- View assembly stays inside SECURITY DEFINER so the student name may come from
-- a tenant row the caller cannot read directly. Visibility is re-judged for
-- every returned row with the same predicate as the table policy.
CREATE FUNCTION core.homework_score_context(s uuid,n uuid)
RETURNS TABLE (assignment_id uuid,student_id uuid,student_name text,score numeric,comment text,
  version integer,updated_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,core AS $$
  SELECT sc.assignment_id,sc.student_id,st.name,sc.score,sc.comment,sc.version,sc.updated_at
  FROM core.homework_scores sc
  JOIN core.students st ON st.school_id=sc.school_id AND st.id=sc.student_id
  JOIN core.homework_assignments a ON a.school_id=sc.school_id AND a.id=sc.assignment_id
  WHERE sc.school_id=s AND sc.assignment_id=n
    AND core.in_tenant(s) AND core.valid_member(s,core.actor())
    AND (core.teaches(s,a.class_id)
      OR (a.status='published' AND core.linked(s,sc.student_id,core.actor())))
  ORDER BY st.name,sc.student_id
$$;

-- The single write path for scores. It serializes on the school advisory lock,
-- re-checks the teaching scope after waiting, locks the assignment, and only
-- then accepts the already-normalized rows. Every row must point at an active
-- student of the assignment class; scores allow at most two decimals; comments
-- are 1..500 characters or null. Existing rows are updated in place with a new
-- version. Audit and outbox carry the assignment id and count only.
CREATE FUNCTION core.homework_score_import(s uuid,assignment uuid,data jsonb,request uuid) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,core AS $$
DECLARE
  a core.homework_assignments%ROWTYPE;
  v_rows jsonb;
  v_row jsonb;
  v_student uuid;
  v_score numeric;
  v_comment text;
  v_count integer;
  v_written integer;
  v_index integer;
BEGIN
  IF NOT coalesce(core.in_tenant(s) AND core.valid_member(s,core.actor(),'teacher'),false) THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Homework score unavailable';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('stsf:school:'||s::text,0));
  IF NOT coalesce(core.valid_member(s,core.actor(),'teacher'),false) THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Homework score unavailable';
  END IF;
  IF request IS NULL OR data IS NULL OR jsonb_typeof(data)<>'object'
    OR (CASE WHEN jsonb_typeof(data->'rows')='array' THEN jsonb_array_length(data->'rows') ELSE 0 END) NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid homework score input';
  END IF;
  SELECT * INTO a FROM core.homework_assignments WHERE school_id=s AND id=assignment FOR UPDATE;
  IF NOT FOUND OR a.status<>'published' OR NOT core.teaches(s,a.class_id) THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Homework score unavailable';
  END IF;
  v_rows := data->'rows';
  v_count := jsonb_array_length(v_rows);
  FOR v_index IN 0..v_count-1 LOOP
    v_row := v_rows->v_index;
    IF jsonb_typeof(v_row) IS DISTINCT FROM 'object'
      OR jsonb_typeof(v_row->'studentId') IS DISTINCT FROM 'string'
      OR jsonb_typeof(v_row->'score') IS DISTINCT FROM 'number'
      OR (v_row ? 'comment' AND jsonb_typeof(v_row->'comment') NOT IN ('string','null'))
      OR (v_row->>'studentId') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      OR (v_row->>'score') !~ '^(?:100(?:\.0{1,2})?|(?:[0-9]|[1-9][0-9])(?:\.[0-9]{1,2})?)$' THEN
      RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid homework score input';
    END IF;
    v_student := (v_row->>'studentId')::uuid;
    v_score := (v_row->>'score')::numeric;
    v_comment := null;
    IF v_row ? 'comment' AND jsonb_typeof(v_row->'comment')='string' THEN
      v_comment := btrim(v_row->>'comment');
      IF length(v_comment) NOT BETWEEN 1 AND 500 THEN
        RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid homework score input';
      END IF;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM core.students st WHERE st.school_id=s AND st.id=v_student
      AND st.class_id=a.class_id AND st.active) THEN
      RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Homework score unavailable';
    END IF;
    INSERT INTO core.homework_scores(school_id,id,assignment_id,student_id,score,comment,recorded_by)
      VALUES (s,gen_random_uuid(),assignment,v_student,v_score,v_comment,core.actor())
      ON CONFLICT (school_id,assignment_id,student_id) DO UPDATE
        SET score=EXCLUDED.score,comment=EXCLUDED.comment,recorded_by=EXCLUDED.recorded_by,
          version=core.homework_scores.version+1,updated_at=clock_timestamp()
        WHERE core.homework_scores.version<2147483646;
    GET DIAGNOSTICS v_written = ROW_COUNT;
    IF v_written<>1 THEN
      RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Homework score conflict';
    END IF;
  END LOOP;
  INSERT INTO core.audit_events(school_id,id,actor_id,action,aggregate_id,aggregate_version,request_id)
    VALUES (s,gen_random_uuid(),core.actor(),'homework.scores_imported',assignment,1,request);
  INSERT INTO core.outbox(school_id,id,actor_id,event_type,aggregate_id,aggregate_version,payload)
    VALUES (s,gen_random_uuid(),core.actor(),'homework.scores_imported',assignment,1,
      jsonb_build_object('assignmentId',assignment,'count',v_count));
  RETURN v_count;
END $$;

REVOKE ALL ON FUNCTION core.homework_score_context(uuid,uuid),
  core.homework_score_import(uuid,uuid,jsonb,uuid)
  FROM PUBLIC,stsf_app,stsf_worker;
GRANT SELECT ON core.homework_scores TO stsf_app;
GRANT EXECUTE ON FUNCTION core.homework_score_context(uuid,uuid),
  core.homework_score_import(uuid,uuid,jsonb,uuid) TO stsf_app;