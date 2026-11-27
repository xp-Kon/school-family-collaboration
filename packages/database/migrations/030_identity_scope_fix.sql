-- Follow-up to 029: restore the P1-6 clinic audience and the previous
-- invitation-review compatibility while keeping the new identity capabilities.
--
-- 029 intentionally replaced visibility helpers, but copied the pre-P1-6
-- health policy. Clinic handovers stay owner + currently linked guardians
-- (+ the new health/wellbeing staff); other kinds remain class-teacher visible.
DROP POLICY health_life_read ON core.health_life_records;
CREATE POLICY health_life_read ON core.health_life_records FOR SELECT TO stsf_app
  USING (core.in_tenant(school_id) AND core.valid_member(school_id,core.actor())
    AND (owner_id=core.actor() OR core.health_staff(school_id) OR EXISTS (
      SELECT 1 FROM core.students st WHERE st.school_id=health_life_records.school_id
        AND st.id=health_life_records.student_id AND st.active
        AND ((health_life_records.kind<>'clinic' AND core.teaches(health_life_records.school_id,st.class_id))
          OR core.linked(health_life_records.school_id,health_life_records.student_id,core.actor())))));

CREATE OR REPLACE FUNCTION core.visible_health_record(s uuid,n uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,core AS $$
  SELECT core.in_tenant(s) AND core.valid_member(s,core.actor()) AND EXISTS (
    SELECT 1 FROM core.health_life_records r
    JOIN core.students st ON st.school_id=r.school_id AND st.id=r.student_id
    WHERE r.school_id=s AND r.id=n AND st.active
      AND (r.owner_id=core.actor() OR core.health_staff(s)
        OR (r.kind<>'clinic' AND core.teaches(s,st.class_id))
        OR core.linked(s,r.student_id,core.actor())))
$$;

-- Any teacher capability (teacher, grade lead, school admin) may still review
-- an accepted invitation; only creation remains bound to the student's class.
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