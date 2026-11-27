-- Identity and role foundation: school administrator, grade lead, health and
-- wellbeing staff, parent committee, and student identities; stage/grade scopes;
-- account deactivation; manual review of rejected guardian invitations.
--
-- Existing teacher/guardian authorities are preserved through capability
-- mapping in core.valid_member:
--   * teacher capability  -> teacher, grade_lead (grade-scoped), school_admin (school-wide)
--   * guardian capability -> guardian, parent_committee (still requires a verified link)
--   * health_worker       -> only health records and roster context
--   * student             -> only their own student profile
-- No cross-school data movement is introduced; see packages/contracts identityPolicy.

ALTER TABLE core.classes ADD COLUMN stage text NOT NULL DEFAULT 'primary';
ALTER TABLE core.classes ADD COLUMN grade smallint NOT NULL DEFAULT 1;
ALTER TABLE core.classes ADD CONSTRAINT classes_stage_grade_check CHECK (
  (stage = 'primary' AND grade BETWEEN 1 AND 6)
  OR (stage IN ('junior','senior') AND grade BETWEEN 1 AND 3));

ALTER TABLE core.memberships DROP CONSTRAINT IF EXISTS memberships_role_check;
ALTER TABLE core.memberships ADD CONSTRAINT memberships_role_check CHECK (
  role IN ('teacher','guardian','student','school_admin','grade_lead','health_worker','parent_committee'));

CREATE TABLE core.grade_assignments (
  school_id uuid NOT NULL,
  id uuid NOT NULL,
  user_id uuid NOT NULL,
  stage text NOT NULL CHECK (stage IN ('primary','junior','senior')),
  grade smallint NOT NULL CHECK (grade BETWEEN 1 AND 6),
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (school_id,id),
  UNIQUE (school_id,user_id,stage,grade),
  FOREIGN KEY (school_id,user_id) REFERENCES core.memberships(school_id,user_id),
  CHECK ((stage = 'primary' AND grade BETWEEN 1 AND 6)
    OR (stage IN ('junior','senior') AND grade BETWEEN 1 AND 3))
);
CREATE INDEX grade_assignments_scope ON core.grade_assignments(school_id,stage,grade,active);

CREATE TABLE core.student_accounts (
  school_id uuid NOT NULL,
  student_id uuid NOT NULL,
  user_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (school_id,student_id),
  UNIQUE (school_id,user_id),
  FOREIGN KEY (school_id,student_id) REFERENCES core.students(school_id,id),
  FOREIGN KEY (school_id,user_id) REFERENCES core.memberships(school_id,user_id)
);

CREATE TABLE core.member_admin_events (
  school_id uuid NOT NULL,
  id uuid NOT NULL,
  target_user_id uuid NOT NULL,
  actor_id uuid NOT NULL,
  action text NOT NULL CHECK (action IN ('member_deactivated','member_reactivated','grade_assigned','grade_unassigned')),
  reason text CHECK (reason IS NULL OR length(btrim(reason)) BETWEEN 1 AND 500),
  stage text CHECK (stage IS NULL OR stage IN ('primary','junior','senior')),
  grade smallint CHECK (grade IS NULL OR grade BETWEEN 1 AND 6),
  request_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (school_id,id),
  FOREIGN KEY (school_id,target_user_id) REFERENCES core.memberships(school_id,user_id),
  FOREIGN KEY (school_id,actor_id) REFERENCES core.memberships(school_id,user_id)
);
CREATE INDEX member_admin_events_target ON core.member_admin_events(school_id,target_user_id,created_at DESC);

CREATE TABLE core.guardian_invitation_disputes (
  school_id uuid NOT NULL,
  id uuid NOT NULL,
  invitation_id uuid NOT NULL,
  raised_by uuid NOT NULL,
  reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 1000),
  state text NOT NULL DEFAULT 'open' CHECK (state IN ('open','approved','rejected')),
  reviewed_by uuid,
  reviewed_at timestamptz,
  decision_note text CHECK (decision_note IS NULL OR length(btrim(decision_note)) BETWEEN 1 AND 500),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (school_id,id),
  UNIQUE (school_id,invitation_id),
  FOREIGN KEY (school_id,invitation_id) REFERENCES core.guardian_invitations(school_id,id),
  FOREIGN KEY (school_id,raised_by) REFERENCES core.memberships(school_id,user_id),
  FOREIGN KEY (school_id,reviewed_by) REFERENCES core.memberships(school_id,user_id),
  CHECK (state = 'open' OR (reviewed_by IS NOT NULL AND reviewed_at IS NOT NULL))
);
CREATE INDEX guardian_invitation_disputes_state ON core.guardian_invitation_disputes(school_id,state,created_at DESC);

-- ---------------------------------------------------------------------------
-- Capability functions. Replacing valid_member/teaches/visibility helpers keeps
-- every existing row policy in force while extending the allowed role set.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION core.valid_member(s uuid, u uuid, r text DEFAULT NULL) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, core AS $$
  SELECT core.in_tenant(s) AND EXISTS (
    SELECT 1 FROM core.memberships m JOIN auth.accounts a ON a.id=m.user_id
    WHERE m.school_id=s AND m.user_id=u AND m.active AND a.active
      AND m.revoked_at IS NULL AND m.valid_from <= statement_timestamp()
      AND (m.valid_to IS NULL OR m.valid_to > statement_timestamp())
      AND (r IS NULL OR m.role=r
        OR (r='teacher' AND m.role IN ('grade_lead','school_admin'))
        OR (r='guardian' AND m.role='parent_committee')))
$$;

CREATE OR REPLACE FUNCTION core.school_admin(s uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, core AS $$
  SELECT core.valid_member(s,core.actor(),'school_admin')
$$;
CREATE OR REPLACE FUNCTION core.health_staff(s uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, core AS $$
  SELECT core.valid_member(s,core.actor(),'health_worker')
$$;
CREATE OR REPLACE FUNCTION core.self_student(s uuid, student uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, core AS $$
  SELECT core.in_tenant(s) AND core.valid_member(s,core.actor(),'student') AND EXISTS (
    SELECT 1 FROM core.student_accounts sa JOIN core.students st ON st.school_id=sa.school_id AND st.id=sa.student_id
    WHERE sa.school_id=s AND sa.user_id=core.actor() AND sa.student_id=student AND st.active)
$$;
CREATE OR REPLACE FUNCTION core.leads_grade(s uuid, c uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, core AS $$
  SELECT core.in_tenant(s) AND core.valid_member(s,core.actor(),'grade_lead') AND EXISTS (
    SELECT 1 FROM core.grade_assignments g
    JOIN core.classes cl ON cl.school_id=g.school_id AND cl.id=c
    WHERE g.school_id=s AND g.user_id=core.actor() AND g.active
      AND cl.stage=g.stage AND cl.grade=g.grade)
$$;

CREATE OR REPLACE FUNCTION core.teaches(s uuid, c uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, core AS $$
  SELECT core.valid_member(s,core.actor(),'teacher') AND (
    EXISTS (SELECT 1 FROM core.teaching_assignments t WHERE t.school_id=s AND t.class_id=c
      AND t.teacher_id=core.actor() AND t.active AND t.valid_from <= statement_timestamp()
      AND (t.valid_to IS NULL OR t.valid_to > statement_timestamp()))
    OR core.school_admin(s)
    OR core.leads_grade(s,c))
$$;

CREATE OR REPLACE FUNCTION core.visible_student(s uuid, student uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, core AS $$
  SELECT core.in_tenant(s) AND EXISTS (SELECT 1 FROM core.students st WHERE st.school_id=s AND st.id=student
    AND (core.teaches(s,st.class_id) OR core.linked(s,st.id,core.actor())
      OR core.health_staff(s) OR core.self_student(s,st.id)))
$$;
CREATE OR REPLACE FUNCTION core.visible_class(s uuid, c uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, core AS $$
  SELECT core.teaches(s,c) OR core.health_staff(s) OR EXISTS (
    SELECT 1 FROM core.students st WHERE st.school_id=s AND st.class_id=c
      AND (core.linked(s,st.id,core.actor()) OR core.self_student(s,st.id)))
$$;
CREATE OR REPLACE FUNCTION core.visible_member(s uuid, u uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, core AS $$
  SELECT core.valid_member(s,core.actor()) AND (u=core.actor() OR core.school_admin(s)
    OR EXISTS (SELECT 1 FROM core.guardian_links l WHERE l.school_id=s AND l.guardian_id=u AND core.teacher_for_student(s,l.student_id))
    OR EXISTS (SELECT 1 FROM core.teaching_assignments t WHERE t.school_id=s AND t.teacher_id=u AND core.visible_class(s,t.class_id)))
$$;

-- Own-profile assembly for the student workspace: names and guardians are
-- returned only for the caller's linked student row.
CREATE OR REPLACE FUNCTION core.student_self_context(s uuid)
RETURNS TABLE (student_id uuid, student_name text, class_id uuid, class_name text, stage text, grade smallint, guardians jsonb)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, core AS $$
  SELECT st.id, st.name, c.id, c.name, c.stage, c.grade,
    coalesce((SELECT jsonb_agg(jsonb_build_object('displayName',m.display_name,'verified',l.verified,'active',true) ORDER BY m.display_name)
      FROM core.guardian_links l JOIN core.memberships m ON m.school_id=l.school_id AND m.user_id=l.guardian_id
      WHERE l.school_id=s AND l.student_id=st.id AND l.active AND l.verified AND l.revoked_at IS NULL
        AND (l.valid_to IS NULL OR l.valid_to > statement_timestamp())), '[]'::jsonb)
  FROM core.student_accounts sa
  JOIN core.students st ON st.school_id=sa.school_id AND st.id=sa.student_id
  JOIN core.classes c ON c.school_id=st.school_id AND c.id=st.class_id
  WHERE sa.school_id=s AND sa.user_id=core.actor() AND st.active
    AND core.in_tenant(s) AND core.valid_member(s,core.actor(),'student')
$$;

-- ---------------------------------------------------------------------------
-- Health: health and wellbeing staff see the school roster and may record
-- health/life handovers, but gain no other teaching authority.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION core.visible_health_record(s uuid,n uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,core AS $$
  SELECT core.in_tenant(s) AND core.valid_member(s,core.actor()) AND EXISTS (
    SELECT 1 FROM core.health_life_records r
    JOIN core.students st ON st.school_id=r.school_id AND st.id=r.student_id
    WHERE r.school_id=s AND r.id=n AND st.active
      AND (r.owner_id=core.actor() OR core.health_staff(s) OR core.teaches(s,st.class_id) OR core.linked(s,r.student_id,core.actor())))
$$;

DROP POLICY IF EXISTS health_life_read ON core.health_life_records;
CREATE POLICY health_life_read ON core.health_life_records FOR SELECT TO stsf_app
  USING (core.in_tenant(school_id) AND core.valid_member(school_id,core.actor())
    AND (owner_id=core.actor() OR core.health_staff(school_id) OR EXISTS (
      SELECT 1 FROM core.students st WHERE st.school_id=health_life_records.school_id
        AND st.id=health_life_records.student_id AND st.active
        AND (core.teaches(health_life_records.school_id,st.class_id)
          OR core.linked(health_life_records.school_id,health_life_records.student_id,core.actor())))));

CREATE OR REPLACE FUNCTION core.health_life_command(s uuid,op text,target uuid,expected integer,data jsonb,request uuid,event text) RETURNS uuid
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
    IF NOT (coalesce(core.valid_member(s,core.actor(),'teacher'),false) OR core.health_staff(s)) THEN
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
    SELECT st.class_id INTO v_class FROM core.students st
      WHERE st.school_id=s AND st.id=v_student AND st.active;
    IF v_class IS NULL OR NOT (coalesce(core.teaches(s,v_class),false) OR core.health_staff(s)) THEN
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

-- ---------------------------------------------------------------------------
-- Guardian invitation review stays class-scoped for grade leads; the previous
-- command only checked the role before loading the invitation.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION core.guardian_invitation_command(s uuid,op text,target uuid,expected integer,data jsonb,request uuid,event text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,core AS $$
DECLARE
  gi core.guardian_invitations%ROWTYPE;
  student_class uuid;
  new_id uuid;
BEGIN
  IF op='accept' THEN
    IF data IS NULL OR jsonb_typeof(data)<>'object' OR data->>'tokenHash' IS NULL
      OR event IS DISTINCT FROM 'guardian.invitation_accepted' THEN
      RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid guardian invitation input';
    END IF;
  ELSE
    IF NOT coalesce(core.in_tenant(s) AND core.valid_member(s,core.actor(),'teacher'),false) THEN
      RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Guardian invitation unavailable';
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended('stsf:school:'||s::text,0));
    IF NOT coalesce(core.valid_member(s,core.actor(),'teacher'),false) THEN
      RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Guardian invitation unavailable';
    END IF;
    IF event IS DISTINCT FROM (CASE op WHEN 'create' THEN 'guardian.invitation_created'
        WHEN 'review' THEN 'guardian.invitation_reviewed' END)
      OR request IS NULL OR data IS NULL OR jsonb_typeof(data)<>'object' THEN
      RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid guardian invitation input';
    END IF;
  END IF;
  IF op='create' THEN
    IF data->>'studentId' IS NULL OR data->>'tokenHash' IS NULL OR length(btrim(data->>'tokenHash'))<>64 THEN
      RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid guardian invitation input';
    END IF;
    SELECT st.class_id INTO student_class FROM core.students st
      WHERE st.school_id=s AND st.id=(data->>'studentId')::uuid AND st.active;
    IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Guardian invitation unavailable'; END IF;
    IF NOT core.teaches(s,student_class) THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Guardian invitation unavailable'; END IF;
    IF data->>'guardianAccountId' IS NOT NULL AND NOT coalesce(
      core.valid_member(s,(data->>'guardianAccountId')::uuid,'guardian'),false) THEN
      RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid guardian invitation input';
    END IF;
    INSERT INTO core.guardian_invitations(school_id,id,student_id,invited_guardian_account_id,token_hash)
      VALUES (s,gen_random_uuid(),(data->>'studentId')::uuid,(data->>'guardianAccountId')::uuid,data->>'tokenHash')
      RETURNING id INTO new_id;
    PERFORM core.guardian_invitation_emit(s,new_id,1,event,request);
    RETURN new_id;
  ELSIF op='accept' THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('stsf:school:'||s::text,0));
    SELECT * INTO gi FROM core.guardian_invitations WHERE school_id=s AND token_hash=data->>'tokenHash' FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Guardian invitation unavailable'; END IF;
    IF gi.invited_guardian_account_id IS NULL THEN
      RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Guardian invitation conflict';
    END IF;
    IF gi.state<>'pending' OR gi.expires_at<=clock_timestamp() THEN
      RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Guardian invitation conflict';
    END IF;
    IF EXISTS (SELECT 1 FROM core.guardian_links WHERE school_id=s
        AND guardian_id=gi.invited_guardian_account_id AND student_id=gi.student_id) THEN
      RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Guardian invitation conflict';
    END IF;
    PERFORM set_config('app.actor_id',gi.invited_guardian_account_id::text,true);
    INSERT INTO core.guardian_links(school_id,id,guardian_id,student_id,verified,active)
      VALUES (s,gen_random_uuid(),gi.invited_guardian_account_id,gi.student_id,false,true);
    UPDATE core.guardian_invitations SET state='accepted',accepted_at=clock_timestamp(),version=version+1
      WHERE school_id=s AND id=gi.id;
    PERFORM core.guardian_invitation_emit(s,gi.id,gi.version+1,event,request);
    RETURN gi.id;
  ELSIF op='review' THEN
    IF data->>'approve' NOT IN ('true','false')
      OR (data->>'note' IS NOT NULL AND length(btrim(data->>'note')) NOT BETWEEN 1 AND 500) THEN
      RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid guardian invitation input';
    END IF;
    SELECT * INTO gi FROM core.guardian_invitations WHERE school_id=s AND id=target FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Guardian invitation unavailable'; END IF;
    SELECT st.class_id INTO student_class FROM core.students st
      WHERE st.school_id=s AND st.id=gi.student_id AND st.active;
    IF student_class IS NULL OR NOT core.teaches(s,student_class) THEN
      RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Guardian invitation unavailable';
    END IF;
    IF expected IS DISTINCT FROM gi.version THEN RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Guardian invitation conflict'; END IF;
    IF gi.state<>'accepted' THEN RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Guardian invitation conflict'; END IF;
    IF (data->>'approve')::boolean THEN
      UPDATE core.guardian_links SET verified=true,version=version+1
        WHERE school_id=s AND guardian_id=gi.invited_guardian_account_id AND student_id=gi.student_id AND active AND NOT verified;
      IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid guardian invitation input'; END IF;
    ELSE
      UPDATE core.guardian_links SET active=false,revoked_at=clock_timestamp(),version=version+1
        WHERE school_id=s AND guardian_id=gi.invited_guardian_account_id AND student_id=gi.student_id AND active;
      IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid guardian invitation input'; END IF;
    END IF;
    UPDATE core.guardian_invitations SET
      state=CASE WHEN (data->>'approve')::boolean THEN 'accepted' ELSE 'revoked' END,
      reviewed_by=core.actor(),reviewed_at=clock_timestamp(),review_approved=(data->>'approve')::boolean,
      review_note=data->>'note',version=version+1
      WHERE school_id=s AND id=target;
    PERFORM core.guardian_invitation_emit(s,target,gi.version+1,event,request);
    RETURN target;
  ELSE
    RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid guardian invitation input';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION core.guardian_invitation_dispute_command(s uuid,op text,target uuid,expected integer,data jsonb,request uuid,event text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,core AS $$
DECLARE
  gi core.guardian_invitations%ROWTYPE;
  d core.guardian_invitation_disputes%ROWTYPE;
  new_id uuid;
  v_reason text;
  v_note text;
  v_approve boolean;
BEGIN
  IF request IS NULL OR data IS NULL OR jsonb_typeof(data)<>'object' THEN
    RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid identity dispute input';
  END IF;
  IF op='raise' THEN
    IF event IS DISTINCT FROM 'guardian.invitation_disputed' THEN
      RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid identity dispute input';
    END IF;
    IF NOT coalesce(core.in_tenant(s) AND core.valid_member(s,core.actor(),'guardian'),false) THEN
      RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Identity dispute unavailable';
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended('stsf:school:'||s::text,0));
    IF NOT coalesce(core.valid_member(s,core.actor(),'guardian'),false) THEN
      RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Identity dispute unavailable';
    END IF;
    v_reason := data->>'reason';
    IF v_reason IS NULL OR length(btrim(v_reason)) NOT BETWEEN 1 AND 1000 THEN
      RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid identity dispute input';
    END IF;
    SELECT * INTO gi FROM core.guardian_invitations WHERE school_id=s AND id=target FOR UPDATE;
    IF NOT FOUND OR gi.invited_guardian_account_id IS DISTINCT FROM core.actor() THEN
      RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Identity dispute unavailable';
    END IF;
    IF gi.state<>'revoked' OR gi.review_approved IS NOT FALSE THEN
      RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Identity dispute conflict';
    END IF;
    IF EXISTS (SELECT 1 FROM core.guardian_invitation_disputes WHERE school_id=s AND invitation_id=gi.id) THEN
      RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Identity dispute conflict';
    END IF;
    INSERT INTO core.guardian_invitation_disputes(school_id,id,invitation_id,raised_by,reason)
      VALUES (s,gen_random_uuid(),gi.id,core.actor(),v_reason) RETURNING id INTO new_id;
    INSERT INTO core.audit_events(school_id,id,actor_id,action,aggregate_id,aggregate_version,request_id)
      VALUES (s,gen_random_uuid(),core.actor(),event,new_id,1,request);
    INSERT INTO core.outbox(school_id,id,actor_id,event_type,aggregate_id,aggregate_version,payload)
      VALUES (s,gen_random_uuid(),core.actor(),event,new_id,1,
        jsonb_build_object('disputeId',new_id,'invitationId',gi.id,'state','open'));
    RETURN new_id;
  ELSIF op='resolve' THEN
    IF event IS DISTINCT FROM 'guardian.invitation_dispute_resolved' THEN
      RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid identity dispute input';
    END IF;
    IF NOT coalesce(core.in_tenant(s) AND core.valid_member(s,core.actor(),'school_admin'),false) THEN
      RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Identity dispute unavailable';
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended('stsf:school:'||s::text,0));
    IF NOT coalesce(core.valid_member(s,core.actor(),'school_admin'),false) THEN
      RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Identity dispute unavailable';
    END IF;
    IF data->>'approve' NOT IN ('true','false')
      OR (data->>'note' IS NOT NULL AND length(btrim(data->>'note')) NOT BETWEEN 1 AND 500) THEN
      RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid identity dispute input';
    END IF;
    v_approve := (data->>'approve')::boolean;
    v_note := nullif(btrim(data->>'note'),'');
    SELECT * INTO d FROM core.guardian_invitation_disputes WHERE school_id=s AND id=target FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Identity dispute unavailable'; END IF;
    IF expected IS DISTINCT FROM d.version THEN RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Identity dispute conflict'; END IF;
    IF d.state<>'open' THEN RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Identity dispute conflict'; END IF;
    SELECT * INTO gi FROM core.guardian_invitations WHERE school_id=s AND id=d.invitation_id FOR UPDATE;
    IF NOT FOUND OR gi.state<>'revoked' THEN
      RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Identity dispute conflict';
    END IF;
    IF v_approve THEN
      UPDATE core.guardian_links SET verified=true,active=true,revoked_at=NULL,version=version+1
        WHERE school_id=s AND guardian_id=gi.invited_guardian_account_id AND student_id=gi.student_id;
      IF NOT FOUND THEN
        INSERT INTO core.guardian_links(school_id,id,guardian_id,student_id,verified,active)
          VALUES (s,gen_random_uuid(),gi.invited_guardian_account_id,gi.student_id,true,true);
      END IF;
      UPDATE core.guardian_invitations SET state='accepted',reviewed_by=core.actor(),
        reviewed_at=clock_timestamp(),review_approved=true,
        review_note=coalesce(v_note,'学校管理员复核通过'),version=version+1
        WHERE school_id=s AND id=gi.id;
      UPDATE core.guardian_invitation_disputes SET state='approved',reviewed_by=core.actor(),
        reviewed_at=clock_timestamp(),decision_note=v_note,version=version+1
        WHERE school_id=s AND id=d.id;
    ELSE
      UPDATE core.guardian_invitation_disputes SET state='rejected',reviewed_by=core.actor(),
        reviewed_at=clock_timestamp(),decision_note=v_note,version=version+1
        WHERE school_id=s AND id=d.id;
    END IF;
    INSERT INTO core.audit_events(school_id,id,actor_id,action,aggregate_id,aggregate_version,request_id)
      VALUES (s,gen_random_uuid(),core.actor(),event,d.id,d.version+1,request);
    INSERT INTO core.outbox(school_id,id,actor_id,event_type,aggregate_id,aggregate_version,payload)
      VALUES (s,gen_random_uuid(),core.actor(),event,d.id,d.version+1,
        jsonb_build_object('disputeId',d.id,'invitationId',gi.id,'state',CASE WHEN v_approve THEN 'approved' ELSE 'rejected' END));
    RETURN d.id;
  ELSE
    RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid identity dispute input';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION core.guardian_invitation_dispute_context(s uuid, n uuid DEFAULT NULL)
RETURNS TABLE (id uuid, invitation_id uuid, student_name text, raised_by uuid, raised_by_name text,
  reason text, state text, reviewed_by uuid, reviewed_by_name text, reviewed_at timestamptz,
  decision_note text, created_at timestamptz, version integer)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,core AS $$
  SELECT d.id,d.invitation_id,st.name,d.raised_by,rm.display_name,d.reason,d.state,
    d.reviewed_by,rv.display_name,d.reviewed_at,d.decision_note,d.created_at,d.version
  FROM core.guardian_invitation_disputes d
  JOIN core.guardian_invitations gi ON gi.school_id=d.school_id AND gi.id=d.invitation_id
  JOIN core.students st ON st.school_id=gi.school_id AND st.id=gi.student_id
  JOIN core.memberships rm ON rm.school_id=d.school_id AND rm.user_id=d.raised_by
  LEFT JOIN core.memberships rv ON rv.school_id=d.school_id AND rv.user_id=d.reviewed_by
  WHERE d.school_id=s AND (n IS NULL OR d.id=n) AND core.in_tenant(s)
    AND core.valid_member(s,core.actor())
    AND (core.valid_member(s,core.actor(),'school_admin') OR d.raised_by=core.actor())
  ORDER BY d.created_at DESC
$$;

-- ---------------------------------------------------------------------------
-- Member administration: deactivate/reactivate membership, assign/remove
-- grade scope. Account login is disabled only when no other school has an
-- active membership; sessions for a fully disabled account are removed.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION core.member_admin_command(s uuid,op text,target uuid,expected integer,data jsonb,request uuid,event text) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,core AS $$
DECLARE
  m core.memberships%ROWTYPE;
  v_reason text;
  v_remaining integer;
  v_version integer;
BEGIN
  IF NOT coalesce(core.in_tenant(s) AND core.valid_member(s,core.actor(),'school_admin'),false) THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Member administration unavailable';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('stsf:school:'||s::text,0));
  IF NOT coalesce(core.valid_member(s,core.actor(),'school_admin'),false) THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Member administration unavailable';
  END IF;
  IF op NOT IN ('deactivate','reactivate') OR request IS NULL OR data IS NULL OR jsonb_typeof(data)<>'object'
    OR event IS DISTINCT FROM (CASE op WHEN 'deactivate' THEN 'identity.member_deactivated' ELSE 'identity.member_reactivated' END) THEN
    RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid member administration input';
  END IF;
  v_reason := data->>'reason';
  IF v_reason IS NULL OR length(btrim(v_reason)) NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid member administration input';
  END IF;
  SELECT * INTO m FROM core.memberships WHERE school_id=s AND user_id=target FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Member administration unavailable'; END IF;
  IF expected IS DISTINCT FROM m.version THEN
    RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Member administration conflict';
  END IF;
  IF target=core.actor() THEN
    RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Member administration unavailable';
  END IF;
  IF op='deactivate' THEN
    IF NOT m.active OR m.revoked_at IS NOT NULL THEN
      RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Member administration conflict';
    END IF;
    IF m.role='school_admin' THEN
      SELECT count(*) INTO v_remaining FROM core.memberships
        WHERE school_id=s AND role='school_admin' AND active AND revoked_at IS NULL AND user_id<>target;
      IF v_remaining=0 THEN
        RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Member administration unavailable';
      END IF;
    END IF;
    UPDATE core.memberships SET active=false,revoked_at=clock_timestamp(),version=version+1
      WHERE school_id=s AND user_id=target;
    v_version := m.version+1;
    SELECT count(*) INTO v_remaining FROM core.memberships
      WHERE user_id=target AND active AND revoked_at IS NULL;
    IF v_remaining=0 THEN
      UPDATE auth.accounts SET active=false WHERE id=target;
      DELETE FROM auth.sessions WHERE account_id=target;
    END IF;
    INSERT INTO core.member_admin_events(school_id,id,target_user_id,actor_id,action,reason,request_id)
      VALUES (s,gen_random_uuid(),target,core.actor(),'member_deactivated',btrim(v_reason),request);
  ELSE
    IF m.active AND m.revoked_at IS NULL THEN
      RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Member administration conflict';
    END IF;
    UPDATE core.memberships SET active=true,revoked_at=NULL,version=version+1
      WHERE school_id=s AND user_id=target;
    UPDATE auth.accounts SET active=true WHERE id=target;
    v_version := m.version+1;
    INSERT INTO core.member_admin_events(school_id,id,target_user_id,actor_id,action,reason,request_id)
      VALUES (s,gen_random_uuid(),target,core.actor(),'member_reactivated',btrim(v_reason),request);
  END IF;
  INSERT INTO core.audit_events(school_id,id,actor_id,action,aggregate_id,aggregate_version,request_id)
    VALUES (s,gen_random_uuid(),core.actor(),event,target,v_version,request);
  INSERT INTO core.outbox(school_id,id,actor_id,event_type,aggregate_id,aggregate_version,payload)
    VALUES (s,gen_random_uuid(),core.actor(),event,target,v_version,
      jsonb_build_object('targetUserId',target,'version',v_version,'active',op='reactivate'));
  RETURN v_version;
END $$;

CREATE OR REPLACE FUNCTION core.grade_assignment_command(s uuid,op text,target uuid,stage_in text,grade_in smallint,request uuid,event text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,core AS $$
DECLARE
  m core.memberships%ROWTYPE;
  g core.grade_assignments%ROWTYPE;
  v_id uuid;
BEGIN
  IF NOT coalesce(core.in_tenant(s) AND core.valid_member(s,core.actor(),'school_admin'),false) THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Grade assignment unavailable';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('stsf:school:'||s::text,0));
  IF NOT coalesce(core.valid_member(s,core.actor(),'school_admin'),false) THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Grade assignment unavailable';
  END IF;
  IF op NOT IN ('assign','remove') OR request IS NULL
    OR event IS DISTINCT FROM (CASE op WHEN 'assign' THEN 'identity.grade_assigned' ELSE 'identity.grade_unassigned' END)
    OR stage_in NOT IN ('primary','junior','senior')
    OR grade_in IS NULL OR grade_in NOT BETWEEN 1 AND 6
    OR (stage_in<>'primary' AND grade_in>3) THEN
    RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid grade assignment input';
  END IF;
  SELECT * INTO m FROM core.memberships WHERE school_id=s AND user_id=target FOR UPDATE;
  IF NOT FOUND OR NOT m.active OR m.revoked_at IS NOT NULL OR m.role<>'grade_lead' THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Grade assignment unavailable';
  END IF;
  IF op='assign' THEN
    SELECT * INTO g FROM core.grade_assignments
      WHERE school_id=s AND user_id=target AND stage=stage_in AND grade=grade_in FOR UPDATE;
    IF FOUND AND g.active THEN
      RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Grade assignment conflict';
    END IF;
    IF FOUND THEN
      UPDATE core.grade_assignments SET active=true WHERE school_id=s AND id=g.id;
      v_id := g.id;
    ELSE
      INSERT INTO core.grade_assignments(school_id,id,user_id,stage,grade)
        VALUES (s,gen_random_uuid(),target,stage_in,grade_in) RETURNING id INTO v_id;
    END IF;
    INSERT INTO core.member_admin_events(school_id,id,target_user_id,actor_id,action,stage,grade,request_id)
      VALUES (s,gen_random_uuid(),target,core.actor(),'grade_assigned',stage_in,grade_in,request);
  ELSE
    UPDATE core.grade_assignments SET active=false
      WHERE school_id=s AND user_id=target AND stage=stage_in AND grade=grade_in AND active
      RETURNING id INTO v_id;
    IF v_id IS NULL THEN
      RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Grade assignment conflict';
    END IF;
    INSERT INTO core.member_admin_events(school_id,id,target_user_id,actor_id,action,stage,grade,request_id)
      VALUES (s,gen_random_uuid(),target,core.actor(),'grade_unassigned',stage_in,grade_in,request);
  END IF;
  INSERT INTO core.audit_events(school_id,id,actor_id,action,aggregate_id,aggregate_version,request_id)
    VALUES (s,gen_random_uuid(),core.actor(),event,v_id,1,request);
  INSERT INTO core.outbox(school_id,id,actor_id,event_type,aggregate_id,aggregate_version,payload)
    VALUES (s,gen_random_uuid(),core.actor(),event,v_id,1,
      jsonb_build_object('targetUserId',target,'stage',stage_in,'grade',grade_in,'active',op='assign'));
  RETURN v_id;
END $$;

-- ---------------------------------------------------------------------------
-- RLS and grants for the new identity tables.
-- ---------------------------------------------------------------------------
ALTER TABLE core.grade_assignments ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.grade_assignments FORCE ROW LEVEL SECURITY;
ALTER TABLE core.student_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.student_accounts FORCE ROW LEVEL SECURITY;
ALTER TABLE core.member_admin_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.member_admin_events FORCE ROW LEVEL SECURITY;
ALTER TABLE core.guardian_invitation_disputes ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.guardian_invitation_disputes FORCE ROW LEVEL SECURITY;

REVOKE ALL ON core.grade_assignments,core.student_accounts,core.member_admin_events,core.guardian_invitation_disputes
  FROM PUBLIC,stsf_app,stsf_worker;
CREATE POLICY grade_assignments_read ON core.grade_assignments FOR SELECT TO stsf_app
  USING (core.in_tenant(school_id) AND (core.valid_member(school_id,core.actor(),'school_admin') OR user_id=core.actor()));
CREATE POLICY student_accounts_read ON core.student_accounts FOR SELECT TO stsf_app
  USING (core.in_tenant(school_id) AND (core.valid_member(school_id,core.actor(),'school_admin') OR user_id=core.actor()));
CREATE POLICY member_admin_events_read ON core.member_admin_events FOR SELECT TO stsf_app
  USING (core.in_tenant(school_id) AND core.valid_member(school_id,core.actor(),'school_admin'));
CREATE POLICY guardian_invitation_disputes_read ON core.guardian_invitation_disputes FOR SELECT TO stsf_app
  USING (core.in_tenant(school_id) AND (core.valid_member(school_id,core.actor(),'school_admin') OR raised_by=core.actor()));
GRANT SELECT ON core.grade_assignments,core.student_accounts,core.member_admin_events,core.guardian_invitation_disputes TO stsf_app;

REVOKE ALL ON FUNCTION core.school_admin(uuid),core.health_staff(uuid),core.self_student(uuid,uuid),core.leads_grade(uuid,uuid),
  core.student_self_context(uuid),core.guardian_invitation_dispute_command(uuid,text,uuid,integer,jsonb,uuid,text),
  core.guardian_invitation_dispute_context(uuid,uuid),core.member_admin_command(uuid,text,uuid,integer,jsonb,uuid,text),
  core.grade_assignment_command(uuid,text,uuid,text,smallint,uuid,text)
  FROM PUBLIC,stsf_app,stsf_worker;
GRANT EXECUTE ON FUNCTION core.school_admin(uuid),core.health_staff(uuid),core.self_student(uuid,uuid),core.leads_grade(uuid,uuid),
  core.student_self_context(uuid),core.guardian_invitation_dispute_command(uuid,text,uuid,integer,jsonb,uuid,text),
  core.guardian_invitation_dispute_context(uuid,uuid),core.member_admin_command(uuid,text,uuid,integer,jsonb,uuid,text),
  core.grade_assignment_command(uuid,text,uuid,text,smallint,uuid,text)
  TO stsf_app;