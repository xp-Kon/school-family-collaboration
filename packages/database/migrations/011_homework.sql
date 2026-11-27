-- FR-07 homework calendar and private academic feedback (with the first IN-04
-- burden-conflict slice). Assignments keep a suggested completion window and a
-- rough minute range; the daily burden comparison uses a versioned synthetic
-- threshold in the contracts, applied deterministically at read time. Nothing
-- here lets the system rewrite a teacher's assignment: conflicts are only
-- marked, and a teacher must confirm any change outside this slice.

CREATE TABLE core.homework_assignments (
  school_id uuid NOT NULL,
  id uuid NOT NULL,
  class_id uuid NOT NULL,
  subject text NOT NULL CHECK (length(btrim(subject)) BETWEEN 1 AND 60),
  title text NOT NULL CHECK (length(btrim(title)) BETWEEN 1 AND 160),
  body text CHECK (body IS NULL OR length(btrim(body)) BETWEEN 1 AND 4000),
  due_from date NOT NULL,
  due_to date NOT NULL,
  minutes_min integer NOT NULL CHECK (minutes_min BETWEEN 5 AND 600),
  minutes_max integer NOT NULL CHECK (minutes_max BETWEEN minutes_min AND 600),
  owner_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'published' CHECK (status IN ('published','withdrawn')),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (school_id,id),
  FOREIGN KEY (school_id,class_id) REFERENCES core.classes(school_id,id),
  FOREIGN KEY (school_id,owner_id) REFERENCES core.memberships(school_id,user_id),
  CHECK (due_to > due_from)
);
CREATE INDEX homework_assignments_class_due ON core.homework_assignments(school_id,class_id,due_from,due_to);

-- One private feedback record per student and assignment. Feedback is visible
-- only to its author, a teacher of the assignment class, or the guardian linked
-- to that very student; the RLS predicates below stay inline.
CREATE TABLE core.homework_feedback (
  school_id uuid NOT NULL,
  id uuid NOT NULL,
  assignment_id uuid NOT NULL,
  student_id uuid NOT NULL,
  author_id uuid NOT NULL,
  text text NOT NULL CHECK (length(btrim(text)) BETWEEN 1 AND 2000),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (school_id,id),
  UNIQUE (school_id,assignment_id,student_id),
  FOREIGN KEY (school_id,assignment_id) REFERENCES core.homework_assignments(school_id,id),
  FOREIGN KEY (school_id,student_id) REFERENCES core.students(school_id,id),
  FOREIGN KEY (school_id,author_id) REFERENCES core.memberships(school_id,user_id)
);
CREATE INDEX homework_feedback_student ON core.homework_feedback(school_id,student_id,assignment_id);

CREATE FUNCTION core.homework_emit(s uuid,n uuid,v integer,event text,request uuid) RETURNS void
LANGUAGE plpgsql SET search_path=pg_catalog,core AS $$
BEGIN
  INSERT INTO core.audit_events(school_id,id,actor_id,action,aggregate_id,aggregate_version,request_id)
    VALUES (s,gen_random_uuid(),core.actor(),event,n,v,request);
  INSERT INTO core.outbox(school_id,id,actor_id,event_type,aggregate_id,aggregate_version,payload)
    VALUES (s,gen_random_uuid(),core.actor(),event,n,v,'{}'::jsonb);
END $$;

-- The single teacher write path for assignments and feedback. Every branch
-- takes the school advisory lock, re-checks the teaching scope after waiting,
-- and re-reads the row version under FOR UPDATE (optimistic lock). A withdrawn
-- assignment rejects new feedback instead of silently resurrecting it.
CREATE FUNCTION core.homework_command(s uuid,op text,target uuid,expected integer,data jsonb,request uuid,event text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,core AS $$
DECLARE
  v_assignment core.homework_assignments%ROWTYPE;
  v_existing core.homework_feedback%ROWTYPE;
  v_feedback uuid;
  v_class uuid;
  v_next integer;
BEGIN
  IF NOT coalesce(core.in_tenant(s) AND core.valid_member(s,core.actor()),false) THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Homework unavailable';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('stsf:school:'||s::text,0));
  IF NOT coalesce(core.valid_member(s,core.actor(),'teacher'),false) THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Homework unavailable';
  END IF;
  IF request IS NULL OR data IS NULL OR jsonb_typeof(data)<>'object'
    OR event IS DISTINCT FROM (CASE op WHEN 'create_assignment' THEN 'homework.assignment_created'
      WHEN 'withdraw_assignment' THEN 'homework.assignment_withdrawn'
      WHEN 'record_feedback' THEN 'homework.feedback_recorded' END) THEN
    RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid homework input';
  END IF;
  IF op='create_assignment' THEN
    IF target IS NULL OR data->>'classId' IS NULL OR NOT core.teaches(s,(data->>'classId')::uuid) THEN
      RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Homework unavailable';
    END IF;
    INSERT INTO core.homework_assignments(school_id,id,class_id,subject,title,body,due_from,due_to,
      minutes_min,minutes_max,owner_id)
      VALUES (s,target,(data->>'classId')::uuid,data->>'subject',data->>'title',data->>'body',
        (data->>'dueFrom')::date,(data->>'dueTo')::date,(data->>'minutesMin')::integer,
        (data->>'minutesMax')::integer,core.actor());
    v_next := 1;
    PERFORM core.homework_emit(s,target,v_next,event,request);
    RETURN target;
  ELSIF op='withdraw_assignment' THEN
    SELECT * INTO v_assignment FROM core.homework_assignments WHERE school_id=s AND id=target FOR UPDATE;
    IF NOT FOUND OR v_assignment.owner_id<>core.actor() OR NOT core.teaches(s,v_assignment.class_id) THEN
      RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Homework unavailable';
    END IF;
    IF expected IS DISTINCT FROM v_assignment.version OR v_assignment.status<>'published' THEN
      RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Homework conflict';
    END IF;
    UPDATE core.homework_assignments SET status='withdrawn',version=version+1 WHERE school_id=s AND id=target;
    IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Homework conflict'; END IF;
    v_next := v_assignment.version+1;
    PERFORM core.homework_emit(s,target,v_next,event,request);
    RETURN target;
  ELSIF op='record_feedback' THEN
    IF data->>'studentId' IS NULL THEN
      RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid homework input';
    END IF;
    SELECT * INTO v_assignment FROM core.homework_assignments WHERE school_id=s AND id=target FOR UPDATE;
    IF NOT FOUND OR v_assignment.status<>'published' OR NOT core.teaches(s,v_assignment.class_id) THEN
      RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Homework unavailable';
    END IF;
    SELECT class_id INTO v_class FROM core.students
      WHERE school_id=s AND id=(data->>'studentId')::uuid AND active;
    IF v_class IS DISTINCT FROM v_assignment.class_id THEN
      RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Homework unavailable';
    END IF;
    SELECT * INTO v_existing FROM core.homework_feedback
      WHERE school_id=s AND assignment_id=target AND student_id=(data->>'studentId')::uuid;
    IF FOUND THEN
      IF v_existing.text IS DISTINCT FROM data->>'text' THEN
        RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Homework conflict';
      END IF;
      RETURN v_existing.id;
    END IF;
    v_feedback := gen_random_uuid();
    INSERT INTO core.homework_feedback(school_id,id,assignment_id,student_id,author_id,text)
      VALUES (s,v_feedback,target,(data->>'studentId')::uuid,core.actor(),data->>'text');
    PERFORM core.homework_emit(s,target,1,event,request);
    RETURN v_feedback;
  END IF;
  RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid homework input';
END $$;

ALTER TABLE core.homework_assignments ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.homework_assignments FORCE ROW LEVEL SECURITY;
ALTER TABLE core.homework_feedback ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.homework_feedback FORCE ROW LEVEL SECURITY;
REVOKE ALL ON core.homework_assignments,core.homework_feedback FROM PUBLIC,stsf_app,stsf_worker;

-- Teachers read the classes they teach; guardians read only the class of a
-- child they are currently, verifiably linked to.
CREATE POLICY homework_assignments_read ON core.homework_assignments FOR SELECT TO stsf_app
  USING (core.in_tenant(school_id) AND (core.teaches(school_id,class_id)
    OR EXISTS (SELECT 1 FROM core.students st WHERE st.school_id=homework_assignments.school_id
      AND st.class_id=homework_assignments.class_id AND st.active
      AND core.linked(st.school_id,st.id,core.actor()))));
-- Feedback: its author, a teacher of the assignment class, or the linked
-- guardian of that student. Other children never match this policy.
CREATE POLICY homework_feedback_read ON core.homework_feedback FOR SELECT TO stsf_app
  USING (core.in_tenant(school_id) AND (author_id=core.actor()
    OR core.linked(school_id,student_id,core.actor())
    OR EXISTS (SELECT 1 FROM core.homework_assignments a WHERE a.school_id=homework_feedback.school_id
      AND a.id=homework_feedback.assignment_id AND core.teaches(a.school_id,a.class_id))));

-- View assembly happens inside SECURITY DEFINER context functions: class,
-- owner and student names may sit in tenant rows the caller cannot see via RLS
-- on their own. Both functions re-judge visibility for every returned row.
CREATE FUNCTION core.homework_assignment_context(s uuid,n uuid)
RETURNS TABLE (id uuid,class_id uuid,class_name text,subject text,title text,body text,
  due_from text,due_to text,minutes_min integer,minutes_max integer,owner_id uuid,owner_name text,
  status text,version integer,created_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,core AS $$
  SELECT a.id,a.class_id,c.name,a.subject,a.title,a.body,to_char(a.due_from,'YYYY-MM-DD'),
    to_char(a.due_to,'YYYY-MM-DD'),a.minutes_min,a.minutes_max,a.owner_id,m.display_name,a.status,
    a.version,a.created_at
  FROM core.homework_assignments a
  JOIN core.classes c ON c.school_id=a.school_id AND c.id=a.class_id
  JOIN core.memberships m ON m.school_id=a.school_id AND m.user_id=a.owner_id
  WHERE a.school_id=s AND a.id=n AND core.in_tenant(s) AND core.valid_member(s,core.actor())
    AND (core.teaches(a.school_id,a.class_id)
      OR EXISTS (SELECT 1 FROM core.students st WHERE st.school_id=a.school_id AND st.class_id=a.class_id
        AND st.active AND core.linked(st.school_id,st.id,core.actor())))
$$;

CREATE FUNCTION core.homework_feedback_context(s uuid,n uuid)
RETURNS TABLE (id uuid,assignment_id uuid,student_id uuid,student_name text,author_id uuid,
  author_name text,text text,version integer,created_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,core AS $$
  SELECT f.id,f.assignment_id,f.student_id,st.name,f.author_id,m.display_name,f.text,f.version,f.created_at
  FROM core.homework_feedback f
  JOIN core.students st ON st.school_id=f.school_id AND st.id=f.student_id
  JOIN core.memberships m ON m.school_id=f.school_id AND m.user_id=f.author_id
  JOIN core.homework_assignments a ON a.school_id=f.school_id AND a.id=f.assignment_id
  WHERE f.school_id=s AND f.assignment_id=n AND core.in_tenant(s) AND core.valid_member(s,core.actor())
    AND (core.teaches(s,a.class_id) OR f.author_id=core.actor()
      OR core.linked(s,f.student_id,core.actor()))
$$;

REVOKE ALL ON FUNCTION core.homework_command(uuid,text,uuid,integer,jsonb,uuid,text),
  core.homework_emit(uuid,uuid,integer,text,uuid),
  core.homework_assignment_context(uuid,uuid),core.homework_feedback_context(uuid,uuid)
  FROM PUBLIC,stsf_app,stsf_worker;
GRANT SELECT ON core.homework_assignments,core.homework_feedback TO stsf_app;
GRANT EXECUTE ON FUNCTION core.homework_command(uuid,text,uuid,integer,jsonb,uuid,text),
  core.homework_assignment_context(uuid,uuid),core.homework_feedback_context(uuid,uuid) TO stsf_app;