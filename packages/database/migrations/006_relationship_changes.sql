-- UC-05 relationship changes and work handover. Runtime keeps SELECT only;
-- every mutation passes through the tenant/actor-bound command below.
-- Existing validity columns (memberships, teaching_assignments, guardian_links)
-- are versioned here so each change carries an optimistic lock (BR-03).
ALTER TABLE core.students ADD COLUMN version integer NOT NULL DEFAULT 1 CHECK (version>0);
ALTER TABLE core.teaching_assignments ADD COLUMN version integer NOT NULL DEFAULT 1 CHECK (version>0);

CREATE TABLE core.relationship_changes (
  school_id uuid NOT NULL,
  id uuid NOT NULL,
  change_type text NOT NULL CHECK (change_type IN ('class_transfer','substitute_end','guardianship_change','teacher_departure')),
  subject_member_id uuid,
  student_id uuid,
  source_class_id uuid,
  target_class_id uuid,
  basis text NOT NULL CHECK (length(btrim(basis)) BETWEEN 1 AND 500),
  effective_at timestamptz NOT NULL CHECK (isfinite(effective_at)),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','effective','cancelled')),
  handover_member_id uuid,
  handover_status text NOT NULL DEFAULT 'none' CHECK (handover_status IN ('none','blocked','assigned','completed')),
  handover_completed_at timestamptz,
  handover_note text CHECK (length(btrim(handover_note)) BETWEEN 1 AND 500),
  created_by uuid NOT NULL,
  target_version integer NOT NULL CHECK (target_version>0),
  applied_at timestamptz,
  version integer NOT NULL DEFAULT 1 CHECK (version>0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (school_id,id),
  FOREIGN KEY (school_id,subject_member_id) REFERENCES core.memberships(school_id,user_id),
  FOREIGN KEY (school_id,student_id) REFERENCES core.students(school_id,id),
  FOREIGN KEY (school_id,source_class_id) REFERENCES core.classes(school_id,id),
  FOREIGN KEY (school_id,target_class_id) REFERENCES core.classes(school_id,id),
  FOREIGN KEY (school_id,handover_member_id) REFERENCES core.memberships(school_id,user_id),
  FOREIGN KEY (school_id,created_by) REFERENCES core.memberships(school_id,user_id),
  CHECK (
    (change_type='class_transfer' AND subject_member_id IS NULL AND student_id IS NOT NULL AND target_class_id IS NOT NULL)
    OR (change_type='substitute_end' AND subject_member_id IS NOT NULL AND source_class_id IS NOT NULL AND student_id IS NULL AND target_class_id IS NULL)
    OR (change_type='guardianship_change' AND subject_member_id IS NOT NULL AND student_id IS NOT NULL AND source_class_id IS NULL AND target_class_id IS NULL)
    OR (change_type='teacher_departure' AND subject_member_id IS NOT NULL AND student_id IS NULL AND source_class_id IS NULL AND target_class_id IS NULL)
  ),
  CHECK (handover_member_id IS NULL OR handover_member_id<>subject_member_id),
  CHECK (status<>'pending' OR handover_status='none'),
  CHECK (status<>'cancelled' OR handover_status='none'),
  CHECK (status='effective' OR (applied_at IS NULL AND handover_status<>'completed')),
  CHECK (status='effective' OR applied_at IS NULL),
  CHECK (handover_status<>'completed' OR handover_member_id IS NOT NULL),
  CHECK (handover_status='completed' OR handover_completed_at IS NULL)
);
CREATE INDEX relationship_changes_subject ON core.relationship_changes(school_id,subject_member_id);
CREATE INDEX relationship_changes_page ON core.relationship_changes(school_id,id);

-- Enrollment history is modelled as validity periods (half-open intervals);
-- transferring a class never overwrites past attribution (§4.2 invariant 3).
CREATE TABLE core.enrollment_periods (
  school_id uuid NOT NULL,
  id uuid NOT NULL,
  change_id uuid NOT NULL,
  student_id uuid NOT NULL,
  class_id uuid NOT NULL,
  valid_from timestamptz NOT NULL CHECK (isfinite(valid_from)),
  valid_to timestamptz CHECK (isfinite(valid_to)),
  state text NOT NULL DEFAULT 'active' CHECK (state IN ('active','ended')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (school_id,id),
  FOREIGN KEY (school_id,change_id) REFERENCES core.relationship_changes(school_id,id),
  FOREIGN KEY (school_id,student_id) REFERENCES core.students(school_id,id),
  FOREIGN KEY (school_id,class_id) REFERENCES core.classes(school_id,id),
  CHECK (valid_to IS NULL OR valid_to>valid_from),
  CHECK (state<>'active' OR valid_to IS NULL)
);
CREATE UNIQUE INDEX enrollment_periods_current ON core.enrollment_periods(school_id,student_id) WHERE state='active';
CREATE INDEX enrollment_periods_student ON core.enrollment_periods(school_id,student_id,valid_from);

-- Open work items always keep a responsible owner: the original owner or an
-- assigned, still-valid interim takeover member. Blocked handover stays visible.
CREATE TABLE core.work_items (
  school_id uuid NOT NULL,
  id uuid NOT NULL,
  title text NOT NULL CHECK (length(btrim(title)) BETWEEN 1 AND 200),
  owner_id uuid NOT NULL,
  student_id uuid,
  class_id uuid NOT NULL,
  state text NOT NULL DEFAULT 'open' CHECK (state IN ('open','closed')),
  next_action text NOT NULL CHECK (length(btrim(next_action)) BETWEEN 1 AND 200),
  due_at timestamptz CHECK (isfinite(due_at)),
  version integer NOT NULL DEFAULT 1 CHECK (version>0),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (school_id,id),
  FOREIGN KEY (school_id,owner_id) REFERENCES core.memberships(school_id,user_id),
  FOREIGN KEY (school_id,student_id) REFERENCES core.students(school_id,id),
  FOREIGN KEY (school_id,class_id) REFERENCES core.classes(school_id,id),
  FOREIGN KEY (school_id,created_by) REFERENCES core.memberships(school_id,user_id)
);
CREATE INDEX work_items_owner ON core.work_items(school_id,owner_id,state);
CREATE INDEX work_items_page ON core.work_items(school_id,id);

CREATE TABLE core.work_item_transfers (
  school_id uuid NOT NULL,
  id uuid NOT NULL,
  change_id uuid NOT NULL,
  work_item_id uuid NOT NULL,
  from_owner uuid NOT NULL,
  to_owner uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (school_id,id),
  UNIQUE (school_id,change_id,work_item_id),
  FOREIGN KEY (school_id,change_id) REFERENCES core.relationship_changes(school_id,id),
  FOREIGN KEY (school_id,work_item_id) REFERENCES core.work_items(school_id,id),
  FOREIGN KEY (school_id,from_owner) REFERENCES core.memberships(school_id,user_id),
  FOREIGN KEY (school_id,to_owner) REFERENCES core.memberships(school_id,user_id),
  CHECK (from_owner<>to_owner)
);

CREATE FUNCTION core.visible_relationship_change(s uuid,n uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,core AS $$
  SELECT core.in_tenant(s) AND EXISTS (SELECT 1 FROM core.relationship_changes rc
    WHERE rc.school_id=s AND rc.id=n AND core.valid_member(s,core.actor())
      AND (rc.created_by=core.actor() OR rc.handover_member_id=core.actor()))
$$;
CREATE FUNCTION core.visible_work_item(s uuid,n uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,core AS $$
  SELECT core.in_tenant(s) AND EXISTS (SELECT 1 FROM core.work_items w
    WHERE w.school_id=s AND w.id=n AND core.valid_member(s,core.actor())
      AND (w.owner_id=core.actor() OR core.teaches(s,w.class_id)))
$$;
CREATE FUNCTION core.visible_enrollment_period(s uuid,n uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,core AS $$
  SELECT core.in_tenant(s) AND EXISTS (SELECT 1 FROM core.enrollment_periods ep
    WHERE ep.school_id=s AND ep.id=n AND core.valid_member(s,core.actor())
      AND (core.linked(s,ep.student_id,core.actor()) OR core.teaches(s,ep.class_id)
        OR EXISTS (SELECT 1 FROM core.relationship_changes rc WHERE rc.school_id=s AND rc.id=ep.change_id
          AND rc.created_by=core.actor())))
$$;
-- Only context for an already authorized change is returned; names come from
-- tenant rows that the caller may not see through RLS on their own.
CREATE FUNCTION core.relationship_change_context(s uuid,n uuid)
RETURNS TABLE (change_type text,status text,handover_status text,subject_member_id uuid,subject_member_name text,
  student_id uuid,student_name text,source_class_id uuid,source_class_name text,target_class_id uuid,target_class_name text,
  basis text,effective_at timestamptz,handover_member_id uuid,handover_member_name text,handover_completed_at timestamptz,
  handover_note text,transferred_items integer,created_by uuid,created_by_name text,created_at timestamptz,applied_at timestamptz,version integer)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,core AS $$
  SELECT rc.change_type,rc.status,rc.handover_status,rc.subject_member_id,sm.display_name,rc.student_id,st.name,
    rc.source_class_id,sc.name,rc.target_class_id,tc.name,rc.basis,rc.effective_at,rc.handover_member_id,hm.display_name,
    rc.handover_completed_at,rc.handover_note,
    (SELECT count(*)::int FROM core.work_item_transfers wt WHERE wt.school_id=s AND wt.change_id=rc.id),
    rc.created_by,cm.display_name,rc.created_at,rc.applied_at,rc.version
    FROM core.relationship_changes rc
    LEFT JOIN core.memberships sm ON sm.school_id=rc.school_id AND sm.user_id=rc.subject_member_id
    LEFT JOIN core.students st ON st.school_id=rc.school_id AND st.id=rc.student_id
    LEFT JOIN core.classes sc ON sc.school_id=rc.school_id AND sc.id=rc.source_class_id
    LEFT JOIN core.classes tc ON tc.school_id=rc.school_id AND tc.id=rc.target_class_id
    LEFT JOIN core.memberships hm ON hm.school_id=rc.school_id AND hm.user_id=rc.handover_member_id
    LEFT JOIN core.memberships cm ON cm.school_id=rc.school_id AND cm.user_id=rc.created_by
    WHERE rc.school_id=s AND rc.id=n AND core.visible_relationship_change(s,n)
$$;
CREATE FUNCTION core.work_item_context(s uuid,n uuid)
RETURNS TABLE (title text,owner_id uuid,owner_name text,student_id uuid,student_name text,class_id uuid,class_name text,
  state text,next_action text,due_at timestamptz,version integer,created_by uuid,created_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,core AS $$
  SELECT w.title,w.owner_id,om.display_name,w.student_id,st.name,w.class_id,c.name,w.state,w.next_action,
    w.due_at,w.version,w.created_by,w.created_at
    FROM core.work_items w
    LEFT JOIN core.memberships om ON om.school_id=w.school_id AND om.user_id=w.owner_id
    LEFT JOIN core.students st ON st.school_id=w.school_id AND st.id=w.student_id
    JOIN core.classes c ON c.school_id=w.school_id AND c.id=w.class_id
    WHERE w.school_id=s AND w.id=n AND core.visible_work_item(s,n)
$$;

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['relationship_changes','enrollment_periods','work_items','work_item_transfers'] LOOP
    EXECUTE format('ALTER TABLE core.%I ENABLE ROW LEVEL SECURITY',t);
    EXECUTE format('ALTER TABLE core.%I FORCE ROW LEVEL SECURITY',t);
    EXECUTE format('REVOKE ALL ON core.%I FROM PUBLIC,stsf_app,stsf_worker',t);
  END LOOP;
END $$;
-- The visible_* helpers above stay private to definer-owned functions and
-- audit tooling; the runtime role never receives EXECUTE on them (the RLS
-- catalog regression asserts this). Policies therefore inline the same
-- predicates instead of calling the helpers, so stsf_app row reads still work.
CREATE POLICY relationship_changes_read ON core.relationship_changes FOR SELECT TO stsf_app
  USING (core.in_tenant(school_id) AND core.valid_member(school_id,core.actor())
    AND (created_by=core.actor() OR handover_member_id=core.actor()));
CREATE POLICY enrollment_periods_read ON core.enrollment_periods FOR SELECT TO stsf_app
  USING (core.in_tenant(school_id) AND core.valid_member(school_id,core.actor())
    AND (core.linked(school_id,student_id,core.actor()) OR core.teaches(school_id,class_id)
      OR EXISTS (SELECT 1 FROM core.relationship_changes rc WHERE rc.school_id=school_id AND rc.id=change_id
        AND rc.created_by=core.actor())));
CREATE POLICY work_items_read ON core.work_items FOR SELECT TO stsf_app
  USING (core.in_tenant(school_id) AND core.valid_member(school_id,core.actor())
    AND (owner_id=core.actor() OR core.teaches(school_id,class_id)));
CREATE POLICY work_items_create ON core.work_items FOR INSERT TO stsf_app WITH CHECK (core.in_tenant(school_id) AND owner_id=core.actor() AND created_by=core.actor() AND core.teaches(school_id,class_id));
CREATE POLICY work_item_transfers_read ON core.work_item_transfers FOR SELECT TO stsf_app
  USING (core.in_tenant(school_id) AND core.valid_member(school_id,core.actor())
    AND (EXISTS (SELECT 1 FROM core.work_items w WHERE w.school_id=school_id AND w.id=work_item_id
        AND (w.owner_id=core.actor() OR core.teaches(school_id,w.class_id)))
      OR EXISTS (SELECT 1 FROM core.relationship_changes rc WHERE rc.school_id=school_id AND rc.id=change_id
        AND (rc.created_by=core.actor() OR rc.handover_member_id=core.actor()))));

-- Private helpers: neither runtime role may invoke these directly.
CREATE FUNCTION core.relationship_time(value text) RETURNS timestamptz
LANGUAGE plpgsql SET search_path=pg_catalog,core AS $$
BEGIN
  IF value IS NULL OR value !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](\.[0-9]+)?(Z|[+-]([01][0-9]|2[0-3]):?[0-5][0-9])$' THEN
    RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid relationship change input';
  END IF;
  RETURN value::timestamptz;
END $$;
CREATE FUNCTION core.relationship_emit(s uuid,n uuid,v integer,event text,request uuid) RETURNS void
LANGUAGE plpgsql SET search_path=pg_catalog,core AS $$
BEGIN
  INSERT INTO core.audit_events(school_id,id,actor_id,action,aggregate_id,aggregate_version,request_id)
    VALUES (s,gen_random_uuid(),core.actor(),event,n,v,request);
  INSERT INTO core.outbox(school_id,id,actor_id,event_type,aggregate_id,aggregate_version,payload)
    VALUES (s,gen_random_uuid(),core.actor(),event,n,v,'{}'::jsonb);
END $$;

-- Pre-submit impact preview: class names, per-class metadata counts and scope
-- counts only. No notice bodies, no case text, no student private fields.
CREATE FUNCTION core.relationship_change_preview(s uuid,ctype text,subject uuid,student uuid,source uuid,target uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,core AS $$
DECLARE
  actor uuid := core.actor();
  current_class uuid;
  class_name text;
  class_row record;
  affected jsonb := '[]'::jsonb;
  scope jsonb := '[]'::jsonb;
  student_name text;
  target_version integer := NULL;
BEGIN
  IF NOT coalesce(core.in_tenant(s) AND core.valid_member(s,actor,'teacher'),false) THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Relationship change unavailable';
  END IF;
  IF ctype NOT IN ('class_transfer','substitute_end','guardianship_change','teacher_departure')
    OR (subject IS NOT NULL AND subject=actor) THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Relationship change unavailable';
  END IF;
  IF ctype='class_transfer' THEN
    IF subject IS NOT NULL OR source IS NOT NULL OR target IS NULL THEN
      RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid relationship change input';
    END IF;
    SELECT st.class_id,st.version,st.name INTO current_class,target_version,student_name FROM core.students st WHERE st.school_id=s AND st.id=student AND st.active;
    IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Relationship change unavailable'; END IF;
    SELECT c.name INTO class_name FROM core.classes c WHERE c.school_id=s AND c.id=current_class;
    affected := affected || jsonb_build_array(jsonb_build_object('classId',current_class,'className',class_name,
      'publishedNotices',(SELECT count(*)::int FROM core.notifications nt WHERE nt.school_id=s AND nt.class_id=current_class AND nt.status='published' AND core.visible_notice(s,nt.id)),
      'openWorkItems',(SELECT count(*)::int FROM core.work_items w WHERE w.school_id=s AND w.class_id=current_class AND w.state='open' AND core.visible_work_item(s,w.id))));
    SELECT c.name INTO class_name FROM core.classes c WHERE c.school_id=s AND c.id=target;
    IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Relationship change unavailable'; END IF;
    affected := affected || jsonb_build_array(jsonb_build_object('classId',target,'className',class_name,
      'publishedNotices',(SELECT count(*)::int FROM core.notifications nt WHERE nt.school_id=s AND nt.class_id=target AND nt.status='published' AND core.visible_notice(s,nt.id)),
      'openWorkItems',(SELECT count(*)::int FROM core.work_items w WHERE w.school_id=s AND w.class_id=target AND w.state='open' AND core.visible_work_item(s,w.id))));
    scope := jsonb_build_array(
      jsonb_build_object('label','当前班级在读学生数','count',(SELECT count(*)::int FROM core.students x WHERE x.school_id=s AND x.class_id=current_class AND x.active)),
      jsonb_build_object('label','转入班级在读学生数','count',(SELECT count(*)::int FROM core.students x WHERE x.school_id=s AND x.class_id=target AND x.active)));
  ELSIF ctype='substitute_end' THEN
    IF subject IS NULL OR student IS NOT NULL OR source IS NULL OR target IS NOT NULL THEN
      RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid relationship change input';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM core.memberships m WHERE m.school_id=s AND m.user_id=subject AND m.role='teacher' AND core.valid_member(s,subject,'teacher')) THEN
      RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Relationship change unavailable';
    END IF;
    SELECT t.version INTO target_version FROM core.teaching_assignments t WHERE t.school_id=s AND t.teacher_id=subject AND t.class_id=source
      AND t.active AND t.valid_from<=statement_timestamp() AND (t.valid_to IS NULL OR t.valid_to>statement_timestamp());
    IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Relationship change unavailable'; END IF;
    SELECT c.name INTO class_name FROM core.classes c WHERE c.school_id=s AND c.id=source;
    affected := affected || jsonb_build_array(jsonb_build_object('classId',source,'className',class_name,
      'publishedNotices',(SELECT count(*)::int FROM core.notifications nt WHERE nt.school_id=s AND nt.class_id=source AND nt.status='published' AND core.visible_notice(s,nt.id)),
      'openWorkItems',(SELECT count(*)::int FROM core.work_items w WHERE w.school_id=s AND w.class_id=source AND w.state='open' AND core.visible_work_item(s,w.id))));
    scope := jsonb_build_array(jsonb_build_object('label','该班级当前有效任教教师数','count',
      (SELECT count(*)::int FROM core.teaching_assignments t WHERE t.school_id=s AND t.class_id=source AND t.active
        AND t.valid_from<=statement_timestamp() AND (t.valid_to IS NULL OR t.valid_to>statement_timestamp())
        AND core.valid_member(s,t.teacher_id,'teacher'))));
  ELSIF ctype='guardianship_change' THEN
    IF subject IS NULL OR student IS NULL OR source IS NOT NULL OR target IS NOT NULL THEN
      RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid relationship change input';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM core.memberships m WHERE m.school_id=s AND m.user_id=subject AND m.role='guardian' AND core.valid_member(s,subject,'guardian'))
      OR NOT core.linked(s,student,subject) THEN
      RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Relationship change unavailable';
    END IF;
    SELECT st.name INTO student_name FROM core.students st WHERE st.school_id=s AND st.id=student;
    SELECT st.class_id INTO current_class FROM core.students st WHERE st.school_id=s AND st.id=student;
    SELECT l.version INTO target_version FROM core.guardian_links l WHERE l.school_id=s AND l.guardian_id=subject AND l.student_id=student;
    SELECT c.name INTO class_name FROM core.classes c WHERE c.school_id=s AND c.id=current_class;
    affected := affected || jsonb_build_array(jsonb_build_object('classId',current_class,'className',class_name,
      'publishedNotices',(SELECT count(*)::int FROM core.notifications nt WHERE nt.school_id=s AND nt.class_id=current_class AND nt.status='published' AND core.visible_notice(s,nt.id)),
      'openWorkItems',(SELECT count(*)::int FROM core.work_items w WHERE w.school_id=s AND w.class_id=current_class AND w.state='open' AND core.visible_work_item(s,w.id))));
    scope := jsonb_build_array(
      jsonb_build_object('label','该监护人当前有效监护关系数','count',(SELECT count(*)::int FROM core.guardian_links l WHERE l.school_id=s AND l.guardian_id=subject AND core.linked(s,l.student_id,l.guardian_id))),
      jsonb_build_object('label','该监护人的通知参与记录数','count',(SELECT count(*)::int FROM core.recipients r WHERE r.school_id=s AND r.guardian_id=subject)),
      jsonb_build_object('label','该监护人的在途回应数','count',(SELECT count(*)::int FROM core.responses rs WHERE rs.school_id=s AND rs.guardian_id=subject)));
  ELSE
    IF subject IS NULL OR student IS NOT NULL OR source IS NOT NULL OR target IS NOT NULL THEN
      RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid relationship change input';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM core.memberships m WHERE m.school_id=s AND m.user_id=subject AND m.role='teacher' AND core.valid_member(s,subject,'teacher')) THEN
      RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Relationship change unavailable';
    END IF;
    FOR class_row IN SELECT c.id,c.name FROM core.teaching_assignments t JOIN core.classes c ON c.school_id=t.school_id AND c.id=t.class_id
      WHERE t.school_id=s AND t.teacher_id=subject AND t.active AND t.valid_from<=statement_timestamp()
        AND (t.valid_to IS NULL OR t.valid_to>statement_timestamp()) ORDER BY c.id LOOP
      affected := affected || jsonb_build_array(jsonb_build_object('classId',class_row.id,'className',class_row.name,
        'publishedNotices',(SELECT count(*)::int FROM core.notifications nt WHERE nt.school_id=s AND nt.class_id=class_row.id AND nt.status='published' AND core.visible_notice(s,nt.id)),
        'openWorkItems',(SELECT count(*)::int FROM core.work_items w WHERE w.school_id=s AND w.class_id=class_row.id AND w.state='open' AND core.visible_work_item(s,w.id))));
    END LOOP;
    scope := jsonb_build_array(
      jsonb_build_object('label','当前有效任教班级数','count',(SELECT count(*)::int FROM core.teaching_assignments t WHERE t.school_id=s AND t.teacher_id=subject AND t.active
        AND t.valid_from<=statement_timestamp() AND (t.valid_to IS NULL OR t.valid_to>statement_timestamp()))),
      jsonb_build_object('label','名下未关闭事项数','count',(SELECT count(*)::int FROM core.work_items w WHERE w.school_id=s AND w.owner_id=subject AND w.state='open')),
      jsonb_build_object('label','主持中的开放预约时段数','count',(SELECT count(*)::int FROM core.appointment_slots sl WHERE sl.school_id=s AND sl.host_id=subject AND sl.status='open')));
    SELECT m.version INTO target_version FROM core.memberships m WHERE m.school_id=s AND m.user_id=subject AND core.valid_member(s,subject,'teacher');
  END IF;
  RETURN jsonb_build_object('changeType',ctype,'subjectMemberId',subject,'studentId',student,'studentName',student_name,
    'affectedClasses',affected,'participationScope',scope,'targetVersion',target_version);
END $$;

-- Synthetic staff directory for change creation: class and teacher rosters are
-- organizational metadata required to name a change subject or target class.
-- Only current teacher members may read it; no business bodies are included.
CREATE FUNCTION core.relationship_change_directory(s uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,core AS $$
  SELECT jsonb_build_object(
    'classes',(SELECT coalesce(jsonb_agg(jsonb_build_object('id',c.id,'name',c.name) ORDER BY c.id),'[]'::jsonb)
      FROM core.classes c WHERE c.school_id=s),
    'teachers',(SELECT coalesce(jsonb_agg(jsonb_build_object('id',m.user_id,'name',m.display_name) ORDER BY m.user_id),'[]'::jsonb)
      FROM core.memberships m WHERE m.school_id=s AND m.role='teacher' AND core.valid_member(s,m.user_id,'teacher')))
    WHERE core.in_tenant(s) AND core.valid_member(s,core.actor(),'teacher')
$$;

-- No caller-supplied participant is trusted. Every command takes the same
-- advisory lock as tenantTransaction, including direct runtime SQL invocations.
-- The function is the only write path: no mutable identity columns, no arbitrary
-- status edits, no handover bypass. Authorization is judged here, after the
-- school lock, against the CURRENT valid relationship rows (§5.3).
CREATE FUNCTION core.relationship_command(s uuid,op text,target uuid,expected integer,data jsonb,request uuid,event text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,core AS $$
DECLARE
  rc core.relationship_changes%ROWTYPE;
  moved record;
  result_id uuid;
  result_version integer;
  subject uuid;
  student_value uuid;
  source_value uuid;
  target_value uuid;
  handover_value uuid;
  effective_value timestamptz;
  basis_value text;
  target_version integer;
  note_value text;
  current_version integer;
  current_class uuid;
  open_items integer;
  moved_count integer;
  handover_state text;
  expected_event text;
BEGIN
  IF NOT coalesce(core.in_tenant(s) AND core.valid_member(s,core.actor(),'teacher'),false) THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Relationship change unavailable';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('stsf:school:'||s::text,0));
  -- Recheck after waiting for authorization-changing transactions.
  IF NOT coalesce(core.valid_member(s,core.actor(),'teacher'),false) THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Relationship change unavailable';
  END IF;
  expected_event := CASE op WHEN 'create' THEN 'relationship.change_created' WHEN 'apply' THEN 'relationship.change_applied'
    WHEN 'cancel' THEN 'relationship.change_cancelled' WHEN 'assign_handover' THEN 'relationship.handover_assigned'
    WHEN 'complete_handover' THEN 'relationship.handover_completed' END;
  IF expected_event IS NULL OR event IS DISTINCT FROM expected_event OR request IS NULL OR data IS NULL OR jsonb_typeof(data)<>'object' THEN
    RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid relationship change input';
  END IF;
  IF op='create' THEN
    subject := NULLIF(data->>'subjectMemberId','')::uuid;
    student_value := NULLIF(data->>'studentId','')::uuid;
    source_value := NULLIF(data->>'sourceClassId','')::uuid;
    target_value := NULLIF(data->>'targetClassId','')::uuid;
    handover_value := NULLIF(data->>'handoverMemberId','')::uuid;
    basis_value := data->>'basis';
    effective_value := core.relationship_time(data->>'effectiveAt');
    target_version := NULLIF(data->>'expectedVersion','')::integer;
    IF basis_value IS NULL OR length(btrim(basis_value)) NOT BETWEEN 1 AND 500 OR target_version IS NULL OR target_version<1
      OR effective_value IS NULL THEN
      RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid relationship change input';
    END IF;
    IF data->>'changeType'='class_transfer' THEN
      IF subject IS NOT NULL OR student_value IS NULL OR source_value IS NOT NULL OR target_value IS NULL OR handover_value IS NOT NULL THEN
        RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid relationship change input';
      END IF;
      SELECT st.class_id INTO current_class FROM core.students st WHERE st.school_id=s AND st.id=student_value AND st.active;
      IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Relationship change unavailable'; END IF;
      IF NOT EXISTS (SELECT 1 FROM core.classes c WHERE c.school_id=s AND c.id=target_value) THEN
        RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Relationship change unavailable';
      END IF;
      IF current_class=target_value THEN RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Relationship change conflict'; END IF;
      -- A past-effective change mutates immediately, so its underlying version
      -- must be fresh at creation. Future-effective changes re-validate the
      -- stored version at apply time (§6.2), because the world may move first.
      IF effective_value<=statement_timestamp() AND (SELECT version FROM core.students WHERE school_id=s AND id=student_value)<>target_version THEN
        RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Relationship change conflict';
      END IF;
    ELSIF data->>'changeType'='substitute_end' THEN
      IF subject IS NULL OR subject=core.actor() OR student_value IS NOT NULL OR source_value IS NULL OR target_value IS NOT NULL THEN
        RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Relationship change unavailable';
      END IF;
      IF NOT EXISTS (SELECT 1 FROM core.memberships m WHERE m.school_id=s AND m.user_id=subject AND core.valid_member(s,subject,'teacher')) THEN
        RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Relationship change unavailable';
      END IF;
      SELECT t.version INTO current_version FROM core.teaching_assignments t WHERE t.school_id=s AND t.teacher_id=subject AND t.class_id=source_value
        AND t.active AND t.valid_from<=statement_timestamp() AND (t.valid_to IS NULL OR t.valid_to>statement_timestamp());
      IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Relationship change unavailable'; END IF;
      IF effective_value<=statement_timestamp() AND current_version<>target_version THEN RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Relationship change conflict'; END IF;
    ELSIF data->>'changeType'='guardianship_change' THEN
      IF subject IS NULL OR subject=core.actor() OR student_value IS NULL OR source_value IS NOT NULL OR target_value IS NOT NULL THEN
        RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Relationship change unavailable';
      END IF;
      IF NOT EXISTS (SELECT 1 FROM core.memberships m WHERE m.school_id=s AND m.user_id=subject AND core.valid_member(s,subject,'guardian')) THEN
        RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Relationship change unavailable';
      END IF;
      IF NOT core.linked(s,student_value,subject) THEN
        RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Relationship change unavailable';
      END IF;
      SELECT l.version INTO current_version FROM core.guardian_links l WHERE l.school_id=s AND l.guardian_id=subject AND l.student_id=student_value;
      IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Relationship change unavailable'; END IF;
      IF effective_value<=statement_timestamp() AND current_version<>target_version THEN RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Relationship change conflict'; END IF;
    ELSIF data->>'changeType'='teacher_departure' THEN
      IF subject IS NULL OR subject=core.actor() OR student_value IS NOT NULL OR source_value IS NOT NULL OR target_value IS NOT NULL THEN
        RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Relationship change unavailable';
      END IF;
      SELECT m.version INTO current_version FROM core.memberships m WHERE m.school_id=s AND m.user_id=subject AND core.valid_member(s,subject,'teacher');
      IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Relationship change unavailable'; END IF;
      IF effective_value<=statement_timestamp() AND current_version<>target_version THEN RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Relationship change conflict'; END IF;
    ELSE
      RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid relationship change input';
    END IF;
    IF handover_value IS NOT NULL AND (subject IS NULL OR handover_value=subject
      OR NOT EXISTS (SELECT 1 FROM core.memberships m WHERE m.school_id=s AND m.user_id=handover_value AND core.valid_member(s,handover_value,'teacher'))) THEN
      RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Relationship change unavailable';
    END IF;
    result_id := gen_random_uuid(); result_version := 1;
    INSERT INTO core.relationship_changes(school_id,id,change_type,subject_member_id,student_id,source_class_id,target_class_id,
      basis,effective_at,handover_member_id,created_by,target_version)
      VALUES (s,result_id,data->>'changeType',subject,student_value,source_value,target_value,basis_value,effective_value,
        handover_value,core.actor(),target_version);
  ELSIF op IN ('apply','cancel','assign_handover','complete_handover') THEN
    SELECT * INTO rc FROM core.relationship_changes WHERE school_id=s AND id=target FOR UPDATE;
    IF NOT FOUND OR NOT coalesce(core.visible_relationship_change(s,target),false) THEN
      RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Relationship change unavailable';
    END IF;
    IF rc.subject_member_id=core.actor() AND op<>'complete_handover' THEN
      RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Relationship change unavailable';
    END IF;
    IF op='apply' THEN
      IF expected IS DISTINCT FROM rc.version OR rc.status<>'pending' THEN
        RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Relationship change conflict';
      END IF;
      IF rc.effective_at>statement_timestamp() THEN
        RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Relationship change conflict';
      END IF;
      handover_state := 'none';
      IF rc.change_type='class_transfer' THEN
        SELECT st.class_id,st.version INTO current_class,current_version FROM core.students st WHERE st.school_id=s AND st.id=rc.student_id AND st.active;
        IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Relationship change unavailable'; END IF;
        IF current_version<>rc.target_version OR current_class=rc.target_class_id THEN
          RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Relationship change conflict';
        END IF;
        UPDATE core.students SET class_id=rc.target_class_id,version=version+1 WHERE school_id=s AND id=rc.student_id;
        UPDATE core.enrollment_periods SET valid_to=rc.effective_at,state='ended' WHERE school_id=s AND student_id=rc.student_id AND state='active';
        INSERT INTO core.enrollment_periods(school_id,id,change_id,student_id,class_id,valid_from)
          VALUES (s,gen_random_uuid(),rc.id,rc.student_id,rc.target_class_id,rc.effective_at);
        UPDATE core.relationship_changes SET source_class_id=current_class WHERE school_id=s AND id=target;
      ELSIF rc.change_type='substitute_end' THEN
        SELECT t.version INTO current_version FROM core.teaching_assignments t WHERE t.school_id=s AND t.teacher_id=rc.subject_member_id AND t.class_id=rc.source_class_id
          AND t.active AND t.valid_from<=statement_timestamp() AND (t.valid_to IS NULL OR t.valid_to>statement_timestamp());
        IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Relationship change unavailable'; END IF;
        IF current_version<>rc.target_version THEN RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Relationship change conflict'; END IF;
        UPDATE core.teaching_assignments SET valid_to=rc.effective_at,active=false,version=version+1
          WHERE school_id=s AND teacher_id=rc.subject_member_id AND class_id=rc.source_class_id;
      ELSIF rc.change_type='guardianship_change' THEN
        SELECT l.version INTO current_version FROM core.guardian_links l WHERE l.school_id=s AND l.guardian_id=rc.subject_member_id AND l.student_id=rc.student_id;
        IF NOT FOUND OR NOT core.linked(s,rc.student_id,rc.subject_member_id) THEN
          RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Relationship change unavailable';
        END IF;
        IF current_version<>rc.target_version THEN RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Relationship change conflict'; END IF;
        UPDATE core.guardian_links SET valid_to=rc.effective_at,version=version+1
          WHERE school_id=s AND guardian_id=rc.subject_member_id AND student_id=rc.student_id;
      ELSE
        SELECT m.version INTO current_version FROM core.memberships m WHERE m.school_id=s AND m.user_id=rc.subject_member_id;
        IF NOT FOUND OR NOT core.valid_member(s,rc.subject_member_id,'teacher') THEN
          RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Relationship change unavailable';
        END IF;
        IF current_version<>rc.target_version THEN RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Relationship change conflict'; END IF;
        UPDATE core.memberships SET valid_to=rc.effective_at,version=version+1 WHERE school_id=s AND user_id=rc.subject_member_id;
      END IF;
      -- Handover: open items move only to a still-valid interim takeover member;
      -- otherwise the change shows a visible blocked state and items keep their
      -- original owner (never ownerless, never silently dropped). The transfer
      -- scope follows the ended relationship: 代课结束 only releases the ended
      -- class, 离职 releases every open item; a guardian or a class transfer has
      -- no departing work-item owner, so no handover is required.
      IF rc.change_type='teacher_departure' OR rc.change_type='substitute_end' THEN
        SELECT count(*) INTO open_items FROM core.work_items WHERE school_id=s AND owner_id=rc.subject_member_id AND state='open'
          AND (rc.change_type='teacher_departure' OR class_id=rc.source_class_id);
        handover_value := rc.handover_member_id;
        IF open_items=0 THEN
          handover_state := 'none';
        ELSIF handover_value IS NOT NULL AND handover_value<>rc.subject_member_id
          AND EXISTS (SELECT 1 FROM core.memberships m WHERE m.school_id=s AND m.user_id=handover_value AND core.valid_member(s,handover_value,'teacher')) THEN
          moved_count := 0;
          FOR moved IN UPDATE core.work_items SET owner_id=handover_value,version=version+1
            WHERE school_id=s AND owner_id=rc.subject_member_id AND state='open'
              AND (rc.change_type='teacher_departure' OR class_id=rc.source_class_id) RETURNING id LOOP
            INSERT INTO core.work_item_transfers(school_id,id,change_id,work_item_id,from_owner,to_owner)
              VALUES (s,gen_random_uuid(),rc.id,moved.id,rc.subject_member_id,handover_value);
            moved_count := moved_count+1;
          END LOOP;
          handover_state := CASE WHEN moved_count>0 THEN 'assigned' ELSE 'none' END;
        ELSE
          handover_state := 'blocked';
        END IF;
      END IF;
      result_id := rc.id; result_version := rc.version+1;
      UPDATE core.relationship_changes SET status='effective',applied_at=clock_timestamp(),version=version+1,
        handover_status=handover_state WHERE school_id=s AND id=target;
    ELSIF op='cancel' THEN
      IF rc.created_by<>core.actor() THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Relationship change unavailable'; END IF;
      IF expected IS DISTINCT FROM rc.version OR rc.status<>'pending' THEN
        RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Relationship change conflict';
      END IF;
      result_id := rc.id; result_version := rc.version+1;
      UPDATE core.relationship_changes SET status='cancelled',version=version+1 WHERE school_id=s AND id=target;
    ELSIF op='assign_handover' THEN
      handover_value := NULLIF(data->>'memberId','')::uuid;
      -- A class transfer has no departing subject: takeover assignment targets a
      -- departing owner only and must not leave an unusable handover member.
      IF rc.subject_member_id IS NULL THEN
        RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Relationship change unavailable';
      END IF;
      IF rc.status='cancelled' OR expected IS DISTINCT FROM rc.version THEN
        RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Relationship change conflict';
      END IF;
      IF rc.status='effective' AND rc.handover_status NOT IN ('none','blocked') THEN
        RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Relationship change conflict';
      END IF;
      IF handover_value IS NULL OR handover_value=rc.subject_member_id
        OR NOT EXISTS (SELECT 1 FROM core.memberships m WHERE m.school_id=s AND m.user_id=handover_value AND core.valid_member(s,handover_value,'teacher')) THEN
        RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Relationship change unavailable';
      END IF;
      handover_state := rc.handover_status;
      IF rc.status='pending' THEN
        -- A pending assignment only records the provisional takeover; the
        -- change state has not transitioned, so the optimistic version stays
        -- and apply keeps validating the pre-assignment version.
        result_id := rc.id; result_version := rc.version;
        UPDATE core.relationship_changes SET handover_member_id=handover_value
          WHERE school_id=s AND id=target;
      ELSE
        moved_count := 0;
        FOR moved IN UPDATE core.work_items SET owner_id=handover_value,version=version+1
          WHERE school_id=s AND owner_id=rc.subject_member_id AND state='open'
            AND (rc.change_type='teacher_departure' OR (rc.change_type='substitute_end' AND class_id=rc.source_class_id)) RETURNING id LOOP
          INSERT INTO core.work_item_transfers(school_id,id,change_id,work_item_id,from_owner,to_owner)
            VALUES (s,gen_random_uuid(),rc.id,moved.id,rc.subject_member_id,handover_value);
          moved_count := moved_count+1;
        END LOOP;
        IF moved_count>0 THEN handover_state := 'assigned'; END IF;
        result_id := rc.id; result_version := rc.version+1;
        UPDATE core.relationship_changes SET handover_member_id=handover_value,handover_status=handover_state,version=version+1
          WHERE school_id=s AND id=target;
      END IF;
    ELSE
      IF rc.handover_member_id IS NULL OR rc.handover_member_id<>core.actor() THEN
        RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Relationship change unavailable';
      END IF;
      IF expected IS DISTINCT FROM rc.version OR rc.status<>'effective' OR rc.handover_status<>'assigned' THEN
        RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Relationship change conflict';
      END IF;
      note_value := data->>'note';
      IF note_value IS NOT NULL AND length(btrim(note_value)) NOT BETWEEN 1 AND 500 THEN
        RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid relationship change input';
      END IF;
      result_id := rc.id; result_version := rc.version+1;
      UPDATE core.relationship_changes SET handover_status='completed',handover_completed_at=clock_timestamp(),
        handover_note=note_value,version=version+1 WHERE school_id=s AND id=target;
    END IF;
  ELSE
    RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid relationship change input';
  END IF;
  PERFORM core.relationship_emit(s,result_id,result_version,event,request);
  RETURN result_id;
END $$;

REVOKE ALL ON FUNCTION core.visible_relationship_change(uuid,uuid),core.visible_work_item(uuid,uuid),core.visible_enrollment_period(uuid,uuid),core.relationship_change_context(uuid,uuid),core.work_item_context(uuid,uuid),core.relationship_time(text),core.relationship_emit(uuid,uuid,integer,text,uuid),core.relationship_change_preview(uuid,text,uuid,uuid,uuid,uuid),core.relationship_change_directory(uuid),core.relationship_command(uuid,text,uuid,integer,jsonb,uuid,text) FROM PUBLIC,stsf_app,stsf_worker;
GRANT SELECT ON core.relationship_changes,core.enrollment_periods,core.work_items,core.work_item_transfers TO stsf_app;
GRANT INSERT ON core.work_items TO stsf_app;
-- visible_* helpers stay revoked from both runtime roles: RLS policies inline
-- their predicates, and only the definer-owned context/preview/directory/command
-- surface is callable by the app.
GRANT EXECUTE ON FUNCTION core.relationship_change_context(uuid,uuid),core.work_item_context(uuid,uuid),core.relationship_change_preview(uuid,text,uuid,uuid,uuid,uuid),core.relationship_change_directory(uuid),core.relationship_command(uuid,text,uuid,integer,jsonb,uuid,text) TO stsf_app;
