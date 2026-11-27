-- Notice review before first publication. The author may assign an eligible
-- reviewer while the notice is still a draft; the reviewer approves or rejects
-- it. Only an approved draft may be published when a reviewer is assigned.
-- Review applies to the first publication only: later major revisions keep the
-- existing flow and do not reopen the review.
--
-- The four review fields stay on the notice row so list and detail reads keep
-- their existing RLS policies: a reviewer sees a draft only when the normal
-- notice policy (same-class teacher, school administrator or grade lead of the
-- class grade) already allows it. Nothing is granted to the worker.

ALTER TABLE core.notifications
  ADD COLUMN reviewer_id uuid,
  ADD COLUMN review_status text NOT NULL DEFAULT 'none' CHECK (review_status IN ('none','pending','approved','rejected')),
  ADD COLUMN reviewed_by uuid,
  ADD COLUMN reviewed_at timestamptz,
  ADD COLUMN review_note text CHECK (review_note IS NULL OR length(btrim(review_note)) BETWEEN 1 AND 500),
  ADD CONSTRAINT notifications_reviewer_fk FOREIGN KEY (school_id,reviewer_id)
    REFERENCES core.memberships(school_id,user_id),
  ADD CONSTRAINT notifications_reviewed_by_fk FOREIGN KEY (school_id,reviewed_by)
    REFERENCES core.memberships(school_id,user_id),
  ADD CONSTRAINT notifications_review_state_check CHECK (
    (review_status = 'none' AND reviewed_by IS NULL AND reviewed_at IS NULL AND review_note IS NULL)
    OR (review_status = 'pending' AND reviewer_id IS NOT NULL AND reviewed_by IS NULL
      AND reviewed_at IS NULL AND review_note IS NULL)
    OR (review_status = 'approved' AND reviewer_id IS NOT NULL AND reviewed_by = reviewer_id
      AND reviewed_at IS NOT NULL)
    OR (review_status = 'rejected' AND reviewer_id IS NOT NULL AND reviewed_by = reviewer_id
      AND reviewed_at IS NOT NULL AND review_note IS NOT NULL)
  );

CREATE INDEX notifications_reviewer_queue ON core.notifications(school_id,reviewer_id,review_status)
  WHERE reviewer_id IS NOT NULL;
CREATE INDEX notifications_review_pending ON core.notifications(school_id,reviewer_id)
  WHERE review_status = 'pending';

-- A reviewer must be a current teacher-capability member of the school and
-- either teach the class, be a school administrator, or lead the grade that the
-- class belongs to. The function answers one boolean only; it never exposes
-- directory or assignment rows.
CREATE FUNCTION core.notice_reviewer_eligible(s uuid,u uuid,c uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,core AS $$
  SELECT coalesce(core.valid_member(s,u,'teacher'),false) AND (
    EXISTS (SELECT 1 FROM core.teaching_assignments t
      WHERE t.school_id=s AND t.teacher_id=u AND t.class_id=c AND t.active
        AND t.valid_from<=statement_timestamp() AND (t.valid_to IS NULL OR t.valid_to>statement_timestamp()))
    OR coalesce(core.valid_member(s,u,'school_admin'),false)
    OR (coalesce(core.valid_member(s,u,'grade_lead'),false) AND EXISTS (
      SELECT 1 FROM core.grade_assignments g
      JOIN core.classes cl ON cl.school_id=g.school_id
      WHERE g.school_id=s AND g.user_id=u AND g.active
        AND cl.school_id=s AND cl.id=c AND cl.stage=g.stage AND cl.grade=g.grade)))
$$;

-- Single write path for the three review operations. The school advisory lock
-- serializes commands with every other notice mutation; the notice row is then
-- locked so version and state are judged on fresh values. Errors are signal
-- only: 42501 is unavailable/not authorized, P0001 is a state or version
-- conflict, 22023 is structurally invalid input or an ineligible reviewer.
-- Audit and outbox carry reviewer/status metadata, never notice text.
CREATE FUNCTION core.notice_review_command(s uuid,n uuid,op text,expected integer,data jsonb,request uuid,event text)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,core AS $$
DECLARE
  nt core.notifications%ROWTYPE;
  v_keys integer;
  v_reviewer uuid;
  v_approve boolean;
  v_note text;
  v_status text;
  next_version integer;
BEGIN
  IF NOT coalesce(core.in_tenant(s) AND core.valid_member(s,core.actor(),'teacher'),false) THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Notice review unavailable';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('stsf:school:'||s::text,0));
  IF NOT coalesce(core.in_tenant(s) AND core.valid_member(s,core.actor(),'teacher'),false) THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Notice review unavailable';
  END IF;
  IF request IS NULL OR expected IS NULL OR expected<1 OR expected>2147483646
    OR op IS NULL OR op NOT IN ('assign','submit','decide')
    OR data IS NULL OR jsonb_typeof(data)<>'object' THEN
    RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid notice review input';
  END IF;
  SELECT count(*) INTO v_keys FROM jsonb_object_keys(data);

  IF op='assign' THEN
    IF v_keys<>1 OR NOT (data ? 'reviewerId')
      OR jsonb_typeof(data->'reviewerId') NOT IN ('string','null')
      OR event IS DISTINCT FROM 'notification.reviewer_assigned' THEN
      RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid notice review input';
    END IF;
    IF jsonb_typeof(data->'reviewerId')='string' THEN
      IF (data->>'reviewerId') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
        RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid notice review input';
      END IF;
      v_reviewer := (data->>'reviewerId')::uuid;
    END IF;
  ELSIF op='submit' THEN
    IF v_keys<>0 OR event IS DISTINCT FROM 'notification.review_submitted' THEN
      RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid notice review input';
    END IF;
  ELSE
    IF (v_keys<>1 AND v_keys<>2) OR NOT (data ? 'approve')
      OR jsonb_typeof(data->'approve')<>'boolean'
      OR (v_keys=2 AND NOT (data ? 'note'))
      OR (data ? 'note' AND jsonb_typeof(data->'note') NOT IN ('string','null')) THEN
      RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid notice review input';
    END IF;
    v_approve := (data->>'approve')::boolean;
    IF data ? 'note' AND jsonb_typeof(data->'note')='string' THEN
      v_note := nullif(btrim(data->>'note'),'');
    END IF;
    IF v_note IS NOT NULL AND length(v_note)>500 THEN
      RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid notice review input';
    END IF;
    IF NOT v_approve AND v_note IS NULL THEN
      RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Rejection requires a note';
    END IF;
    IF event IS DISTINCT FROM (CASE WHEN v_approve THEN 'notification.review_approved' ELSE 'notification.review_rejected' END) THEN
      RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid notice review input';
    END IF;
  END IF;

  SELECT * INTO nt FROM core.notifications WHERE school_id=s AND id=n FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Notice review unavailable';
  END IF;
  IF op IN ('assign','submit') THEN
    IF nt.author_id<>core.actor() THEN
      RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Notice review unavailable';
    END IF;
  ELSIF nt.reviewer_id IS DISTINCT FROM core.actor() THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Notice review unavailable';
  END IF;
  IF nt.status<>'draft' OR nt.version IS DISTINCT FROM expected THEN
    RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Notice review conflict';
  END IF;

  IF op='assign' THEN
    IF v_reviewer IS NOT NULL AND NOT coalesce(core.notice_reviewer_eligible(s,v_reviewer,nt.class_id),false) THEN
      RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Reviewer is not eligible for this class';
    END IF;
    v_status := 'none';
    UPDATE core.notifications
      SET reviewer_id=v_reviewer,review_status='none',reviewed_by=NULL,reviewed_at=NULL,review_note=NULL,
        version=version+1,updated_at=clock_timestamp()
      WHERE school_id=s AND id=n
      RETURNING version INTO next_version;
  ELSIF op='submit' THEN
    IF nt.reviewer_id IS NULL OR nt.review_status NOT IN ('none','rejected') THEN
      RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Notice review conflict';
    END IF;
    v_reviewer := nt.reviewer_id;
    v_status := 'pending';
    UPDATE core.notifications
      SET review_status='pending',reviewed_by=NULL,reviewed_at=NULL,review_note=NULL,
        version=version+1,updated_at=clock_timestamp()
      WHERE school_id=s AND id=n
      RETURNING version INTO next_version;
  ELSE
    IF nt.review_status<>'pending' THEN
      RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Notice review conflict';
    END IF;
    v_reviewer := nt.reviewer_id;
    v_status := CASE WHEN v_approve THEN 'approved' ELSE 'rejected' END;
    UPDATE core.notifications
      SET review_status=v_status,reviewed_by=core.actor(),reviewed_at=clock_timestamp(),review_note=v_note,
        version=version+1,updated_at=clock_timestamp()
      WHERE school_id=s AND id=n
      RETURNING version INTO next_version;
  END IF;

  INSERT INTO core.audit_events(school_id,id,actor_id,action,aggregate_id,aggregate_version,request_id)
    VALUES (s,gen_random_uuid(),core.actor(),event,n,next_version,request);
  INSERT INTO core.outbox(school_id,id,actor_id,event_type,aggregate_id,aggregate_version,payload)
    VALUES (s,gen_random_uuid(),core.actor(),event,n,next_version,
      jsonb_build_object('notificationId',n,'reviewerId',v_reviewer,'reviewStatus',v_status,'version',next_version));
  RETURN next_version;
END $$;

REVOKE ALL ON FUNCTION core.notice_reviewer_eligible(uuid,uuid,uuid),
  core.notice_review_command(uuid,uuid,text,integer,jsonb,uuid,text)
  FROM PUBLIC,stsf_app,stsf_worker;
GRANT EXECUTE ON FUNCTION core.notice_reviewer_eligible(uuid,uuid,uuid),
  core.notice_review_command(uuid,uuid,text,integer,jsonb,uuid,text)
  TO stsf_app;