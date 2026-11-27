-- Material minimalism: the checklist is an array of at most ten
-- {item,state,note} entries with no other keys, so attachment tokens or
-- uploaded file references can never be smuggled in. Items are unique. This
-- validator is defined first because the table CHECK constraint calls it.
CREATE FUNCTION core.aid_checklist_valid(value jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path=pg_catalog,core AS $$
  SELECT value IS NOT NULL AND jsonb_typeof(value)='array'
    AND jsonb_array_length(value) BETWEEN 1 AND 10
    AND NOT EXISTS (
      SELECT 1 FROM jsonb_array_elements(value) AS e(entry)
      WHERE jsonb_typeof(e.entry)<>'object'
        OR NOT (e.entry ? 'item')
        OR jsonb_typeof(e.entry->'item') IS DISTINCT FROM 'string'
        OR length(btrim(e.entry->>'item')) NOT BETWEEN 1 AND 120
        OR NOT (e.entry ? 'state')
        OR jsonb_typeof(e.entry->'state') IS DISTINCT FROM 'string'
        OR e.entry->>'state' NOT IN ('declared','missing')
        OR EXISTS (SELECT 1 FROM jsonb_object_keys(e.entry) AS k WHERE k NOT IN ('item','state','note'))
        OR (e.entry ? 'note' AND (jsonb_typeof(e.entry->'note') IS DISTINCT FROM 'string'
          OR length(btrim(e.entry->>'note')) NOT BETWEEN 1 AND 200))
    )
    AND (SELECT count(DISTINCT e.entry->>'item') FROM jsonb_array_elements(value) AS e(entry)) = jsonb_array_length(value)
$$;

-- FR-11 restricted aid and equitable support. A guardian applies for one child
-- with a neutral summary and a minimal declared-material checklist; no file
-- attachments are modelled or accepted. Family difficulty details are visible
-- only to the applicant and the handling teacher (all other teacher reads are
-- trimmed to null by the context function; lists stay metadata-only). The
-- applicant keeps the D1 INSERT path for submission; every later transition
-- runs through the single tenant/actor-bound command below (school lock,
-- post-lock reauthorization, optimistic version, metadata-only events).
CREATE TABLE core.aid_applications (
  school_id uuid NOT NULL,
  id uuid NOT NULL,
  student_id uuid NOT NULL,
  applicant_id uuid NOT NULL,
  category text NOT NULL CHECK (category IN ('meal','transport','materials','activity_fee','other')),
  summary text NOT NULL CHECK (length(btrim(summary)) BETWEEN 1 AND 300),
  details text CHECK (details IS NULL OR length(btrim(details)) BETWEEN 1 AND 1000),
  checklist jsonb NOT NULL CHECK (core.aid_checklist_valid(checklist)),
  status text NOT NULL DEFAULT 'submitted'
    CHECK (status IN ('submitted','reviewing','needs_supplement','approved','declined','appealed')),
  review_note text CHECK (review_note IS NULL OR length(btrim(review_note)) BETWEEN 1 AND 1000),
  outcome_reason text CHECK (outcome_reason IS NULL OR length(btrim(outcome_reason)) BETWEEN 1 AND 1000),
  remedy_channel text CHECK (remedy_channel IS NULL OR length(btrim(remedy_channel)) BETWEEN 1 AND 200),
  supplement_note text CHECK (supplement_note IS NULL OR length(btrim(supplement_note)) BETWEEN 1 AND 1000),
  handled_by uuid,
  handled_at timestamptz,
  version integer NOT NULL DEFAULT 1 CHECK (version>0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (school_id,id),
  FOREIGN KEY (school_id,student_id) REFERENCES core.students(school_id,id),
  FOREIGN KEY (school_id,applicant_id) REFERENCES core.memberships(school_id,user_id),
  FOREIGN KEY (school_id,handled_by) REFERENCES core.memberships(school_id,user_id),
  CHECK (status='submitted' OR (handled_by IS NOT NULL AND handled_at IS NOT NULL)),
  CHECK (status<>'needs_supplement' OR supplement_note IS NOT NULL),
  CHECK (status NOT IN ('approved','declined') OR outcome_reason IS NOT NULL),
  CHECK (status<>'declined' OR remedy_channel IS NOT NULL),
  CHECK (status<>'appealed' OR supplement_note IS NOT NULL)
);
CREATE INDEX aid_applications_student ON core.aid_applications(school_id,student_id,status);

CREATE FUNCTION core.aid_emit(s uuid,n uuid,v integer,event text,request uuid,payload jsonb) RETURNS void
LANGUAGE plpgsql SET search_path=pg_catalog,core AS $$
BEGIN
  INSERT INTO core.audit_events(school_id,id,actor_id,action,aggregate_id,aggregate_version,request_id)
    VALUES (s,gen_random_uuid(),core.actor(),event,n,v,request);
  INSERT INTO core.outbox(school_id,id,actor_id,event_type,aggregate_id,aggregate_version,payload)
    VALUES (s,gen_random_uuid(),core.actor(),event,n,v,payload);
END $$;

-- One command for every transition after submission. No caller-supplied
-- participant is trusted: role and scope are judged before the lock, re-judged
-- after it, and the target row is re-checked for applicant/teacher scope under
-- the row lock. Event payloads carry IDs, status and version only.
CREATE FUNCTION core.aid_command(s uuid,op text,target uuid,expected integer,data jsonb,request uuid,event text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,core AS $$
DECLARE
  a core.aid_applications%ROWTYPE;
  actor_role text;
  new_status text;
  decided text;
  result_version integer;
BEGIN
  IF NOT coalesce(core.in_tenant(s) AND core.valid_member(s,core.actor()),false) THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Aid application unavailable';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('stsf:school:'||s::text,0));
  -- Recheck after waiting: membership or role may have changed meanwhile.
  SELECT role INTO actor_role FROM core.memberships WHERE school_id=s AND user_id=core.actor();
  IF actor_role IS NULL OR NOT coalesce(core.valid_member(s,core.actor()),false) THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Aid application unavailable';
  END IF;
  IF event IS DISTINCT FROM (CASE op WHEN 'start_review' THEN 'aid.review_started'
      WHEN 'require_supplement' THEN 'aid.supplement_required' WHEN 'decide' THEN 'aid.decided'
      WHEN 'appeal' THEN 'aid.appealed' END)
    OR request IS NULL OR data IS NULL OR jsonb_typeof(data)<>'object' THEN
    RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid aid application input';
  END IF;
  IF op IN ('start_review','require_supplement','decide') THEN
    IF actor_role<>'teacher' THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Aid application unavailable'; END IF;
  ELSIF op='appeal' THEN
    IF actor_role<>'guardian' THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Aid application unavailable'; END IF;
  ELSE
    RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid aid application input';
  END IF;
  SELECT * INTO a FROM core.aid_applications WHERE school_id=s AND id=target FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Aid application unavailable'; END IF;
  IF op='appeal' THEN
    IF a.applicant_id<>core.actor() OR NOT coalesce(core.linked(s,a.student_id,a.applicant_id),false) THEN
      RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Aid application unavailable';
    END IF;
  ELSIF NOT coalesce(core.valid_member(s,core.actor(),'teacher'),false) THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Aid application unavailable';
  END IF;
  IF expected IS DISTINCT FROM a.version THEN
    RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Aid application conflict';
  END IF;
  IF op='start_review' THEN
    IF a.status NOT IN ('submitted','needs_supplement') THEN
      RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Aid application conflict';
    END IF;
    IF data->>'note' IS NOT NULL AND length(btrim(data->>'note')) NOT BETWEEN 1 AND 1000 THEN
      RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid aid application input';
    END IF;
    new_status := 'reviewing';
    UPDATE core.aid_applications SET status=new_status,review_note=coalesce(data->>'note',review_note),
      handled_by=core.actor(),handled_at=clock_timestamp(),version=version+1 WHERE school_id=s AND id=target;
  ELSIF op='require_supplement' THEN
    IF a.status<>'reviewing' THEN RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Aid application conflict'; END IF;
    IF data->>'note' IS NULL OR length(btrim(data->>'note')) NOT BETWEEN 1 AND 1000 THEN
      RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid aid application input';
    END IF;
    new_status := 'needs_supplement';
    UPDATE core.aid_applications SET status=new_status,supplement_note=data->>'note',
      handled_by=core.actor(),handled_at=clock_timestamp(),version=version+1 WHERE school_id=s AND id=target;
  ELSIF op='decide' THEN
    IF a.status NOT IN ('reviewing','needs_supplement') THEN
      RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Aid application conflict';
    END IF;
    decided := data->>'action';
    IF decided NOT IN ('approve','decline')
      OR data->>'reason' IS NULL OR length(btrim(data->>'reason')) NOT BETWEEN 1 AND 1000
      OR (decided='decline' AND (data->>'remedy' IS NULL OR length(btrim(data->>'remedy')) NOT BETWEEN 1 AND 200))
      OR (decided='approve' AND data->>'remedy' IS NOT NULL) THEN
      RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid aid application input';
    END IF;
    -- Honest outcome: support can never be approved while declared materials
    -- are still missing; a decline is always possible with a written reason.
    IF decided='approve' AND EXISTS (SELECT 1 FROM jsonb_array_elements(a.checklist) AS e(entry)
        WHERE e.entry->>'state'='missing') THEN
      RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Aid application conflict';
    END IF;
    new_status := CASE decided WHEN 'approve' THEN 'approved' ELSE 'declined' END;
    UPDATE core.aid_applications SET status=new_status,outcome_reason=data->>'reason',
      remedy_channel=CASE WHEN decided='decline' THEN data->>'remedy' ELSE NULL END,
      handled_by=core.actor(),handled_at=clock_timestamp(),version=version+1 WHERE school_id=s AND id=target;
  ELSE
    IF a.status NOT IN ('approved','declined') THEN
      RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Aid application conflict';
    END IF;
    IF data->>'reason' IS NULL OR length(btrim(data->>'reason')) NOT BETWEEN 1 AND 1000 THEN
      RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid aid application input';
    END IF;
    new_status := 'appealed';
    UPDATE core.aid_applications SET status=new_status,supplement_note=data->>'reason',version=version+1
      WHERE school_id=s AND id=target;
  END IF;
  SELECT version INTO result_version FROM core.aid_applications WHERE school_id=s AND id=target;
  PERFORM core.aid_emit(s,target,result_version,event,request,
    jsonb_build_object('id',target,'status',new_status,'version',result_version));
  RETURN target;
END $$;

ALTER TABLE core.aid_applications ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.aid_applications FORCE ROW LEVEL SECURITY;
REVOKE ALL ON core.aid_applications FROM PUBLIC,stsf_app,stsf_worker;

-- The applicant reads only their own linked-child applications; teachers see
-- the school worklist (details are trimmed by the context function below).
CREATE POLICY aid_applicant_read ON core.aid_applications FOR SELECT TO stsf_app
  USING (core.in_tenant(school_id) AND applicant_id=core.actor() AND core.linked(school_id,student_id,core.actor()));
CREATE POLICY aid_handler_read ON core.aid_applications FOR SELECT TO stsf_app
  USING (core.in_tenant(school_id) AND core.valid_member(school_id,core.actor(),'teacher'));
-- Submission is the only direct write: the row always starts honest.
CREATE POLICY aid_apply ON core.aid_applications FOR INSERT TO stsf_app
  WITH CHECK (core.in_tenant(school_id) AND applicant_id=core.actor()
    AND core.linked(school_id,student_id,core.actor())
    AND status='submitted' AND handled_by IS NULL AND handled_at IS NULL AND version=1);

-- Family details and internal notes are returned only to the applicant and
-- the teacher currently recorded as handler; every other teacher read is null.
CREATE FUNCTION core.aid_application_context(s uuid,n uuid)
RETURNS TABLE (id uuid,student_id uuid,student_name text,applicant_id uuid,applicant_name text,category text,
  summary text,details text,checklist jsonb,status text,review_note text,outcome_reason text,remedy_channel text,
  supplement_note text,handled_by uuid,handled_by_name text,handled_at timestamptz,version integer,created_at timestamptz,
  details_visible boolean,can_process boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,core AS $$
  SELECT a.id,a.student_id,st.name,a.applicant_id,am.display_name,a.category,a.summary,
    CASE WHEN a.applicant_id=core.actor() OR a.handled_by=core.actor() THEN a.details ELSE NULL END,
    a.checklist,a.status,
    CASE WHEN a.applicant_id=core.actor() OR a.handled_by=core.actor() THEN a.review_note ELSE NULL END,
    a.outcome_reason,a.remedy_channel,
    CASE WHEN a.applicant_id=core.actor() OR a.handled_by=core.actor() THEN a.supplement_note ELSE NULL END,
    a.handled_by,hm.display_name,a.handled_at,a.version,a.created_at,
    a.details IS NOT NULL,
    core.valid_member(s,core.actor(),'teacher') AND a.status IN ('submitted','reviewing','needs_supplement')
    FROM core.aid_applications a
    JOIN core.memberships am ON am.school_id=a.school_id AND am.user_id=a.applicant_id
    LEFT JOIN core.students st ON st.school_id=a.school_id AND st.id=a.student_id
    LEFT JOIN core.memberships hm ON hm.school_id=a.school_id AND hm.user_id=a.handled_by
    WHERE a.school_id=s AND a.id=n AND core.in_tenant(s) AND core.valid_member(s,core.actor())
      AND (a.applicant_id=core.actor() AND core.linked(s,a.student_id,core.actor())
        OR core.valid_member(s,core.actor(),'teacher'))
$$;

REVOKE ALL ON FUNCTION core.aid_command(uuid,text,uuid,integer,jsonb,uuid,text),core.aid_emit(uuid,uuid,integer,text,uuid,jsonb),
  core.aid_application_context(uuid,uuid),core.aid_checklist_valid(jsonb) FROM PUBLIC,stsf_app,stsf_worker;
GRANT SELECT,INSERT ON core.aid_applications TO stsf_app;
GRANT EXECUTE ON FUNCTION core.aid_command(uuid,text,uuid,integer,jsonb,uuid,text),core.aid_application_context(uuid,uuid) TO stsf_app;
-- The pure checklist validator is invoked by the table CHECK on submission, so
-- the app role needs EXECUTE; it reads no table and writes nothing.
GRANT EXECUTE ON FUNCTION core.aid_checklist_valid(jsonb) TO stsf_app;