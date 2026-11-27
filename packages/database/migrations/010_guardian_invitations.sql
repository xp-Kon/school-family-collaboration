-- FR-02 minimal invitation and relationship verification loop. The seed's
-- direct verified=true guardian_links rows predate this slice; from now on a
-- guardian relationship starts as a school-issued invitation, is accepted by
-- the invited guardian with a one-time token, and only becomes verified after
-- an explicit teacher review. No relationship is ever bound by name/phone
-- alone (§5.2, Identity & Relationship module).
CREATE TABLE core.guardian_invitations (
  school_id uuid NOT NULL,
  id uuid NOT NULL,
  student_id uuid NOT NULL,
  invited_guardian_account_id uuid,
  token_hash text NOT NULL,
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','accepted','expired','revoked')),
  expires_at timestamptz NOT NULL DEFAULT clock_timestamp()+interval '7 days',
  accepted_at timestamptz,
  reviewed_by uuid,
  reviewed_at timestamptz,
  review_approved boolean,
  review_note text CHECK (review_note IS NULL OR length(btrim(review_note)) BETWEEN 1 AND 500),
  version integer NOT NULL DEFAULT 1 CHECK (version>0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (school_id,id),
  UNIQUE (token_hash),
  FOREIGN KEY (school_id,student_id) REFERENCES core.students(school_id,id),
  FOREIGN KEY (school_id,invited_guardian_account_id) REFERENCES core.memberships(school_id,user_id),
  FOREIGN KEY (school_id,reviewed_by) REFERENCES core.memberships(school_id,user_id),
  CHECK (state<>'accepted' OR accepted_at IS NOT NULL),
  CHECK (state<>'revoked' OR (accepted_at IS NOT NULL AND reviewed_by IS NOT NULL
    AND reviewed_at IS NOT NULL AND review_approved IS NOT NULL))
);

CREATE FUNCTION core.guardian_invitation_emit(s uuid,n uuid,v integer,event text,request uuid) RETURNS void
LANGUAGE plpgsql SET search_path=pg_catalog,core AS $$
BEGIN
  INSERT INTO core.audit_events(school_id,id,actor_id,action,aggregate_id,aggregate_version,request_id)
    VALUES (s,gen_random_uuid(),core.actor(),event,n,v,request);
  INSERT INTO core.outbox(school_id,id,actor_id,event_type,aggregate_id,aggregate_version,payload)
    VALUES (s,gen_random_uuid(),core.actor(),event,n,v,'{}'::jsonb);
END $$;

-- Single write path for every invitation transition. 'create' and 'review' are
-- teacher-only; 'accept' authorizes on knowledge of the one-time token alone
-- (no session), so the invited guardian is set as the audit actor inside the
-- command after the row is verified (§5.3, §6.2 double-check under lock).
CREATE FUNCTION core.guardian_invitation_command(s uuid,op text,target uuid,expected integer,data jsonb,request uuid,event text) RETURNS uuid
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

ALTER TABLE core.guardian_invitations ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.guardian_invitations FORCE ROW LEVEL SECURITY;
REVOKE ALL ON core.guardian_invitations FROM PUBLIC,stsf_app,stsf_worker;
CREATE POLICY guardian_invitation_read ON core.guardian_invitations FOR SELECT TO stsf_app
  USING (core.in_tenant(school_id) AND (core.valid_member(school_id,core.actor(),'teacher')
    OR invited_guardian_account_id=core.actor()));

REVOKE ALL ON FUNCTION core.guardian_invitation_command(uuid,text,uuid,integer,jsonb,uuid,text),core.guardian_invitation_emit(uuid,uuid,integer,text,uuid) FROM PUBLIC,stsf_app,stsf_worker;
-- Only context for an already authorized invitation is returned; the invited
-- guardian reads their own rows and names come from tenant rows they cannot
-- see through RLS before verification (students, guardian_links).
CREATE FUNCTION core.guardian_invitation_context(s uuid,n uuid)
RETURNS TABLE (id uuid,student_id uuid,invited_guardian_account_id uuid,state text,expires_at timestamptz,
  accepted_at timestamptz,reviewed_by uuid,reviewed_at timestamptz,review_approved boolean,review_note text,
  version integer,created_at timestamptz,student_name text,reviewer_name text,link_verified boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,core AS $$
  SELECT gi.id,gi.student_id,gi.invited_guardian_account_id,gi.state,gi.expires_at,gi.accepted_at,
    gi.reviewed_by,gi.reviewed_at,gi.review_approved,gi.review_note,gi.version,gi.created_at,
    st.name,rm.display_name,l.verified
    FROM core.guardian_invitations gi
    LEFT JOIN core.students st ON st.school_id=gi.school_id AND st.id=gi.student_id
    LEFT JOIN core.memberships rm ON rm.school_id=gi.school_id AND rm.user_id=gi.reviewed_by
    LEFT JOIN core.guardian_links l ON l.school_id=gi.school_id AND l.guardian_id=gi.invited_guardian_account_id
      AND l.student_id=gi.student_id
    WHERE gi.school_id=s AND gi.id=n AND core.in_tenant(s) AND core.valid_member(s,core.actor())
      AND (core.valid_member(s,core.actor(),'teacher') OR gi.invited_guardian_account_id=core.actor())
$$;
-- Reads run under the row-level policy; every write runs only through the command.
GRANT SELECT ON core.guardian_invitations TO stsf_app;
GRANT EXECUTE ON FUNCTION core.guardian_invitation_command(uuid,text,uuid,integer,jsonb,uuid,text),core.guardian_invitation_context(uuid,uuid) TO stsf_app;
