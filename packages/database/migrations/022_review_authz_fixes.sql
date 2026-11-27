-- Post-review authorization hardening (backend-review P0-1, P1-1, P1-5, P1-6).
-- The earlier migrations are already applied and checksum-locked, so every fix
-- lands here as a replacement. Command signatures and grants stay unchanged;
-- CREATE OR REPLACE preserves the existing EXECUTE/REVOKE decisions.

-- P1-6: a clinic record's minimum audience is its owner and the student's
-- currently linked guardians. Current-class teachers keep reading every other
-- kind, but medical collaboration details are no longer class-wide.
DROP POLICY health_life_read ON core.health_life_records;
CREATE POLICY health_life_read ON core.health_life_records FOR SELECT TO stsf_app
  USING (core.in_tenant(school_id) AND core.valid_member(school_id,core.actor())
    AND (owner_id=core.actor() OR EXISTS (
      SELECT 1 FROM core.students st WHERE st.school_id=health_life_records.school_id
        AND st.id=health_life_records.student_id AND st.active
        AND ((health_life_records.kind<>'clinic' AND core.teaches(health_life_records.school_id,st.class_id))
          OR core.linked(health_life_records.school_id,health_life_records.student_id,core.actor())))));

-- P0-1: relationship_command create gains an actor-to-object scope check per
-- change type, judged after the school lock. apply re-checks the still-live
-- teaching scope for class_transfer and substitute_end, because the authorizing
-- teacher may have been revoked between creation and application.
CREATE OR REPLACE FUNCTION core.relationship_command(s uuid,op text,target uuid,expected integer,data jsonb,request uuid,event text) RETURNS uuid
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
      -- Action-level scope: only a current teacher of the student's class may
      -- propose its transfer. Same-school visibility is not authorization.
      IF NOT core.teaches(s,current_class) THEN
        RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Relationship change unavailable';
      END IF;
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
      -- Ending a substitute assignment requires teaching that class; a
      -- colleague from another class cannot terminate it.
      IF NOT core.teaches(s,source_value) THEN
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
      -- Only a current teacher of the student's class may end that
      -- guardianship link.
      SELECT st.class_id INTO current_class FROM core.students st WHERE st.school_id=s AND st.id=student_value AND st.active;
      IF current_class IS NULL OR NOT core.teaches(s,current_class) THEN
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
      -- A departure affects shared classes: the actor must currently teach at
      -- least one class the subject also teaches.
      IF NOT EXISTS (SELECT 1 FROM core.teaching_assignments t WHERE t.school_id=s AND t.teacher_id=subject
        AND t.active AND t.valid_from<=statement_timestamp() AND (t.valid_to IS NULL OR t.valid_to>statement_timestamp())
        AND core.teaches(s,t.class_id)) THEN
        RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Relationship change unavailable';
      END IF;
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
        -- The authorizing teacher must still teach the class being left; the
        -- assignment may have been revoked after the change was created.
        IF NOT core.teaches(s,current_class) THEN
          RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Relationship change unavailable';
        END IF;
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
        IF NOT core.teaches(s,rc.source_class_id) THEN
          RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Relationship change unavailable';
        END IF;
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

-- P1-1: a notice author can never uphold or dismiss a report filed against
-- their own notice, and a reporter never rules on their own report (the
-- reporter may still appeal an upheld decision). 42501 stays invisible.
CREATE OR REPLACE FUNCTION core.content_report_command(s uuid,n uuid,op text,expected integer,data jsonb,request uuid)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,core AS $$
DECLARE
  report_row core.content_reports%ROWTYPE;
  note_text text;
  next_version integer;
  event_name text;
BEGIN
  IF request IS NULL OR data IS NULL OR jsonb_typeof(data)<>'object'
    OR op NOT IN ('uphold','dismiss','appeal') OR expected IS NULL OR expected<1
    OR (SELECT count(*) FROM jsonb_object_keys(data))<>1 THEN
    RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid content report command';
  END IF;
  note_text := btrim(data->>'note');
  IF note_text IS NULL OR length(note_text) NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid content report command';
  END IF;
  IF NOT coalesce(core.in_tenant(s) AND core.valid_member(s,core.actor()),false) THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Content report unavailable';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('stsf:school:'||s::text,0));
  IF NOT coalesce(core.valid_member(s,core.actor()),false) THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Content report unavailable';
  END IF;
  SELECT * INTO report_row FROM core.content_reports WHERE school_id=s AND id=n FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Content report unavailable';
  END IF;
  -- Conflict of interest: the notice author rules on no report about their own
  -- notice, and no reporter rules on their own report. Appeal stays available.
  IF op<>'appeal' AND (report_row.reporter_id=core.actor()
    OR EXISTS (SELECT 1 FROM core.notifications nt WHERE nt.school_id=s
      AND nt.id=report_row.notice_id AND nt.author_id=core.actor())) THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Content report unavailable';
  END IF;
  IF op='appeal' THEN
    IF report_row.reporter_id<>core.actor() THEN
      RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Content report unavailable';
    END IF;
    IF report_row.status<>'upheld' OR expected IS DISTINCT FROM report_row.version THEN
      RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Content report conflict';
    END IF;
    UPDATE core.content_reports SET status='appealed',appeal_note=note_text,
      appealed_at=clock_timestamp(),version=version+1
      WHERE school_id=s AND id=n AND version=expected;
    next_version := expected+1;
    event_name := 'content.report_appealed';
  ELSIF op='uphold' THEN
    IF NOT core.valid_member(s,core.actor(),'teacher') THEN
      RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Content report unavailable';
    END IF;
    IF report_row.status NOT IN ('pending','appealed') OR expected IS DISTINCT FROM report_row.version THEN
      RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Content report conflict';
    END IF;
    UPDATE core.content_reports SET status='upheld',uphold_note=note_text,handled_by=core.actor(),
      handled_at=clock_timestamp(),version=version+1
      WHERE school_id=s AND id=n AND version=expected;
    UPDATE core.notifications SET hidden=true WHERE school_id=s AND id=report_row.notice_id;
    next_version := expected+1;
    event_name := 'content.report_upheld';
  ELSE
    IF NOT core.valid_member(s,core.actor(),'teacher') THEN
      RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Content report unavailable';
    END IF;
    IF report_row.status NOT IN ('pending','appealed') OR expected IS DISTINCT FROM report_row.version THEN
      RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Content report conflict';
    END IF;
    UPDATE core.content_reports SET status='dismissed',handle_note=note_text,handled_by=core.actor(),
      handled_at=clock_timestamp(),version=version+1
      WHERE school_id=s AND id=n AND version=expected;
    -- Overturning the appeal restores guardian visibility only when no other
    -- upheld/appealed report on the same notice still protects it.
    IF report_row.status='appealed' THEN
      UPDATE core.notifications SET hidden=EXISTS (
        SELECT 1 FROM core.content_reports r WHERE r.school_id=s
          AND r.notice_id=report_row.notice_id AND r.id<>n AND r.status IN ('upheld','appealed'))
        WHERE school_id=s AND id=report_row.notice_id;
    END IF;
    next_version := expected+1;
    event_name := 'content.report_dismissed';
  END IF;
  INSERT INTO core.audit_events(school_id,id,actor_id,action,aggregate_id,aggregate_version,request_id)
    VALUES (s,gen_random_uuid(),core.actor(),event_name,n,next_version,request);
  INSERT INTO core.outbox(school_id,id,actor_id,event_type,aggregate_id,aggregate_version,payload)
    VALUES (s,gen_random_uuid(),core.actor(),event_name,n,next_version,
      jsonb_build_object('noticeId',report_row.notice_id));
  RETURN next_version;
END $$;

-- P1-5: acceptance no longer rewrites app.actor_id inside the command. Only the
-- invited guardian account may accept (everyone else, including a null invite
-- target, gets the invisible result); the audit event and the caller's
-- idempotency row therefore share one real session subject.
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
    -- Only the addressed guardian may accept. Everyone else holding the token
    -- (teachers included) gets the uniform invisible result; a token without an
    -- invited account is not acceptable either.
    IF gi.invited_guardian_account_id IS NULL OR core.actor() IS DISTINCT FROM gi.invited_guardian_account_id THEN
      RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Guardian invitation unavailable';
    END IF;
    IF gi.state<>'pending' OR gi.expires_at<=clock_timestamp() THEN
      RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Guardian invitation conflict';
    END IF;
    IF EXISTS (SELECT 1 FROM core.guardian_links WHERE school_id=s
        AND guardian_id=gi.invited_guardian_account_id AND student_id=gi.student_id) THEN
      RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Guardian invitation conflict';
    END IF;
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
