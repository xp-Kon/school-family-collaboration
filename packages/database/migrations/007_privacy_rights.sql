-- UC-06 privacy rights closed loop. The requester keeps their existing
-- submit-only D1 endpoint; every handler transition passes through the
-- tenant/actor-bound command below, which enforces the honest-outcome
-- invariant: a request can never be marked fulfilled while any scope
-- checklist item is still pending, and a rejection must carry a written
-- reason plus a remedy channel (LC-04).
ALTER TABLE core.privacy_requests
  ADD COLUMN version integer NOT NULL DEFAULT 1 CHECK (version>0),
  ADD COLUMN handled_by uuid,
  ADD COLUMN handled_at timestamptz,
  ADD COLUMN review_note text CHECK (review_note IS NULL OR length(btrim(review_note)) BETWEEN 1 AND 1000),
  ADD COLUMN outcome_reason text CHECK (outcome_reason IS NULL OR length(btrim(outcome_reason)) BETWEEN 1 AND 1000),
  ADD COLUMN remedy_channel text CHECK (remedy_channel IS NULL OR length(btrim(remedy_channel)) BETWEEN 1 AND 200);
ALTER TABLE core.privacy_requests ADD CONSTRAINT privacy_requests_handler_fk
  FOREIGN KEY (school_id,handled_by) REFERENCES core.memberships(school_id,user_id);
ALTER TABLE core.privacy_requests DROP CONSTRAINT privacy_requests_status_check;
ALTER TABLE core.privacy_requests ADD CHECK (status IN ('received','in_review','needs_verification','fulfilled','rejected'));
ALTER TABLE core.privacy_requests ADD CHECK (status='received' OR (handled_by IS NOT NULL AND handled_at IS NOT NULL));
ALTER TABLE core.privacy_requests ADD CHECK (status<>'rejected' OR (outcome_reason IS NOT NULL AND remedy_channel IS NOT NULL));
ALTER TABLE core.privacy_requests ADD CHECK (status<>'needs_verification' OR review_note IS NOT NULL);

-- Per-scope processing checklist (UC-06 deletion scope). Items are created
-- when review starts and must each resolve as done or explicitly retained
-- with a legal basis before fulfillment.
CREATE TABLE core.privacy_request_items (
  school_id uuid NOT NULL,
  id uuid NOT NULL,
  request_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('online_data','derived_and_cache','ai_derived','backup_measures')),
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','done','retained')),
  basis text CHECK (state<>'retained' OR (basis IS NOT NULL AND length(btrim(basis)) BETWEEN 1 AND 500)),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (school_id,id),
  FOREIGN KEY (school_id,request_id) REFERENCES core.privacy_requests(school_id,id),
  UNIQUE (school_id,request_id,kind)
);

CREATE FUNCTION core.privacy_emit(s uuid,n uuid,v integer,event text,request uuid) RETURNS void
LANGUAGE plpgsql SET search_path=pg_catalog,core AS $$
BEGIN
  INSERT INTO core.audit_events(school_id,id,actor_id,action,aggregate_id,aggregate_version,request_id)
    VALUES (s,gen_random_uuid(),core.actor(),event,n,v,request);
  INSERT INTO core.outbox(school_id,id,actor_id,event_type,aggregate_id,aggregate_version,payload)
    VALUES (s,gen_random_uuid(),core.actor(),event,n,v,'{}'::jsonb);
END $$;

-- No caller-supplied participant is trusted. Every handler command takes the
-- same advisory lock as tenantTransaction and re-checks the teacher scope
-- after waiting, then re-reads the current row version (§5.3, §6.2).
CREATE FUNCTION core.privacy_command(s uuid,op text,target uuid,expected integer,data jsonb,request uuid,event text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,core AS $$
DECLARE
  pr core.privacy_requests%ROWTYPE;
  current_version integer;
BEGIN
  IF NOT coalesce(core.in_tenant(s) AND core.valid_member(s,core.actor(),'teacher'),false) THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Privacy request unavailable';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('stsf:school:'||s::text,0));
  IF NOT coalesce(core.valid_member(s,core.actor(),'teacher'),false) THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Privacy request unavailable';
  END IF;
  IF event IS DISTINCT FROM (CASE op WHEN 'start_review' THEN 'privacy.review_started'
      WHEN 'require_verification' THEN 'privacy.verification_required' WHEN 'record_item' THEN 'privacy.item_recorded'
      WHEN 'fulfill' THEN 'privacy.fulfilled' WHEN 'reject' THEN 'privacy.rejected' END)
    OR request IS NULL OR data IS NULL OR jsonb_typeof(data)<>'object' THEN
    RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid privacy request input';
  END IF;
  SELECT * INTO pr FROM core.privacy_requests WHERE school_id=s AND id=target FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Privacy request unavailable'; END IF;
  IF expected IS DISTINCT FROM pr.version THEN RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Privacy request conflict'; END IF;
  IF op='start_review' THEN
    IF pr.status<>'received' THEN RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Privacy request conflict'; END IF;
    IF data->>'note' IS NOT NULL AND length(btrim(data->>'note')) NOT BETWEEN 1 AND 1000 THEN
      RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid privacy request input';
    END IF;
    INSERT INTO core.privacy_request_items(school_id,id,request_id,kind) VALUES
      (s,gen_random_uuid(),target,'online_data'),(s,gen_random_uuid(),target,'derived_and_cache'),
      (s,gen_random_uuid(),target,'ai_derived'),(s,gen_random_uuid(),target,'backup_measures');
    UPDATE core.privacy_requests SET status='in_review',handled_by=core.actor(),handled_at=clock_timestamp(),
      review_note=data->>'note',version=version+1 WHERE school_id=s AND id=target;
  ELSIF op='require_verification' THEN
    IF pr.status<>'in_review' THEN RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Privacy request conflict'; END IF;
    IF data->>'note' IS NULL OR length(btrim(data->>'note')) NOT BETWEEN 1 AND 1000 THEN
      RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid privacy request input';
    END IF;
    UPDATE core.privacy_requests SET status='needs_verification',review_note=data->>'note',version=version+1
      WHERE school_id=s AND id=target;
  ELSIF op='record_item' THEN
    IF pr.status NOT IN ('in_review','needs_verification') THEN RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Privacy request conflict'; END IF;
    IF data->>'kind' NOT IN ('online_data','derived_and_cache','ai_derived','backup_measures')
      OR data->>'state' NOT IN ('done','retained')
      OR (data->>'state'='retained' AND (data->>'basis' IS NULL OR length(btrim(data->>'basis')) NOT BETWEEN 1 AND 500))
      OR (data->>'state'='done' AND data->>'basis' IS NOT NULL) THEN
      RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid privacy request input';
    END IF;
    UPDATE core.privacy_request_items SET state=data->>'state',basis=data->>'basis'
      WHERE school_id=s AND request_id=target AND kind=data->>'kind';
    IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid privacy request input'; END IF;
    UPDATE core.privacy_requests SET version=version+1 WHERE school_id=s AND id=target;
  ELSIF op='fulfill' THEN
    IF pr.status NOT IN ('in_review','needs_verification') THEN RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Privacy request conflict'; END IF;
    IF EXISTS (SELECT 1 FROM core.privacy_request_items WHERE school_id=s AND request_id=target AND state='pending') THEN
      RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Privacy request conflict';
    END IF;
    UPDATE core.privacy_requests SET status='fulfilled',handled_by=core.actor(),handled_at=clock_timestamp(),version=version+1
      WHERE school_id=s AND id=target;
  ELSIF op='reject' THEN
    IF pr.status NOT IN ('in_review','needs_verification') THEN RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Privacy request conflict'; END IF;
    IF data->>'reason' IS NULL OR length(btrim(data->>'reason')) NOT BETWEEN 1 AND 1000
      OR data->>'remedy' IS NULL OR length(btrim(data->>'remedy')) NOT BETWEEN 1 AND 200 THEN
      RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid privacy request input';
    END IF;
    UPDATE core.privacy_requests SET status='rejected',outcome_reason=data->>'reason',remedy_channel=data->>'remedy',
      handled_by=core.actor(),handled_at=clock_timestamp(),version=version+1 WHERE school_id=s AND id=target;
  ELSE
    RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid privacy request input';
  END IF;
  SELECT version INTO current_version FROM core.privacy_requests WHERE school_id=s AND id=target;
  PERFORM core.privacy_emit(s,target,current_version,event,request);
  RETURN target;
END $$;

ALTER TABLE core.privacy_request_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.privacy_request_items FORCE ROW LEVEL SECURITY;
ALTER TABLE core.privacy_requests FORCE ROW LEVEL SECURITY;
REVOKE ALL ON core.privacy_request_items FROM PUBLIC,stsf_app,stsf_worker;

-- The requester keeps the 001 policy (own linked-student rows only); handlers
-- gain school-wide read access through a separate permissive policy. Item
-- visibility follows the parent request. Predicates stay inline: no visible_*
-- helper is executable by the runtime role.
CREATE POLICY privacy_handler_read ON core.privacy_requests FOR SELECT TO stsf_app
  USING (core.in_tenant(school_id) AND core.valid_member(school_id,core.actor(),'teacher'));
CREATE POLICY privacy_items_read ON core.privacy_request_items FOR SELECT TO stsf_app
  USING (core.in_tenant(school_id) AND core.valid_member(school_id,core.actor())
    AND EXISTS (SELECT 1 FROM core.privacy_requests pr WHERE pr.school_id=school_id AND pr.id=request_id
      AND (pr.actor_id=core.actor() OR core.valid_member(school_id,core.actor(),'teacher'))));

-- Only context for an already authorized request is returned; requester and
-- student names come from tenant rows that the caller may not see through RLS
-- on their own (a handler is not necessarily the student's class teacher).
CREATE FUNCTION core.privacy_request_context(s uuid,n uuid)
RETURNS TABLE (id uuid,actor_id uuid,requester_name text,student_id uuid,student_name text,type text,status text,
  details text,handled_by_name text,handled_at timestamptz,review_note text,outcome_reason text,
  remedy_channel text,created_at timestamptz,version integer)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,core AS $$
  SELECT pr.id,pr.actor_id,am.display_name,pr.student_id,st.name,pr.type,pr.status,pr.details,
    hm.display_name,pr.handled_at,pr.review_note,pr.outcome_reason,pr.remedy_channel,pr.created_at,pr.version
    FROM core.privacy_requests pr
    JOIN core.memberships am ON am.school_id=pr.school_id AND am.user_id=pr.actor_id
    LEFT JOIN core.students st ON st.school_id=pr.school_id AND st.id=pr.student_id
    LEFT JOIN core.memberships hm ON hm.school_id=pr.school_id AND hm.user_id=pr.handled_by
    WHERE pr.school_id=s AND pr.id=n AND core.in_tenant(s) AND core.valid_member(s,core.actor())
      AND (pr.actor_id=core.actor() AND core.linked(s,pr.student_id,core.actor())
        OR core.valid_member(s,core.actor(),'teacher'))
$$;

REVOKE ALL ON FUNCTION core.privacy_command(uuid,text,uuid,integer,jsonb,uuid,text),core.privacy_emit(uuid,uuid,integer,text,uuid),core.privacy_request_context(uuid,uuid) FROM PUBLIC,stsf_app,stsf_worker;
GRANT SELECT ON core.privacy_request_items TO stsf_app;
-- privacy_requests keeps its 001 SELECT+INSERT grants; handler writes run only
-- through core.privacy_command, so no UPDATE grant exists for any runtime role.
GRANT EXECUTE ON FUNCTION core.privacy_command(uuid,text,uuid,integer,jsonb,uuid,text),core.privacy_request_context(uuid,uuid) TO stsf_app;
