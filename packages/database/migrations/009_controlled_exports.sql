-- FR-15 controlled exports (AT-20 export de-authorization). An export job is a
-- metadata record plus a frozen, restricted payload. Scope stores only
-- non-content localization (classId, date range); the payload is generated
-- server-side at creation and may contain nothing beyond metadata-derivable
-- fields. Every download re-checks CURRENT authorization, so revoking a
-- teacher's membership or class assignment immediately closes delivery.
CREATE TABLE core.export_jobs (
  school_id uuid NOT NULL,
  id uuid NOT NULL,
  requester_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('attendance_summary','class_roster')),
  scope jsonb NOT NULL CHECK (jsonb_typeof(scope)='object'
    AND scope ? 'classId'
    AND (kind<>'class_roster' OR (scope ?| ARRAY['dateFrom','dateTo']) = false)
    AND (kind<>'attendance_summary' OR (scope ? 'dateFrom' AND scope ? 'dateTo'))),
  state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued','ready','delivered','failed')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  ready_at timestamptz,
  version integer NOT NULL DEFAULT 1 CHECK (version>0),
  PRIMARY KEY (school_id,id),
  FOREIGN KEY (school_id,requester_id) REFERENCES core.memberships(school_id,user_id)
);

-- The payload is kept outside application memory in a dedicated column. It is
-- excluded from every runtime SELECT grant below: no caller can read frozen
-- content directly from the table; delivery runs only through the payload
-- context function, which re-judges requester-or-current-teacher scope.
ALTER TABLE core.export_jobs ADD COLUMN export_payload text
  CHECK (export_payload IS NULL OR (state IN ('ready','delivered') AND ready_at IS NOT NULL));

-- Single handler write path (creation and delivery marking), mirroring the
-- privacy command: tenant+teacher scope is judged before and after the
-- advisory lock, and events stay metadata-only.
CREATE FUNCTION core.export_emit(s uuid,n uuid,v integer,event text,request uuid) RETURNS void
LANGUAGE plpgsql SET search_path=pg_catalog,core AS $$
BEGIN
  INSERT INTO core.audit_events(school_id,id,actor_id,action,aggregate_id,aggregate_version,request_id)
    VALUES (s,gen_random_uuid(),core.actor(),event,n,v,request);
  INSERT INTO core.outbox(school_id,id,actor_id,event_type,aggregate_id,aggregate_version,payload)
    VALUES (s,gen_random_uuid(),core.actor(),event,n,v,'{}'::jsonb);
END $$;

CREATE FUNCTION core.export_command(s uuid,op text,target uuid,data jsonb,payload text,request uuid) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,core AS $$
DECLARE
  job core.export_jobs%ROWTYPE;
  new_id uuid;
BEGIN
  IF NOT coalesce(core.in_tenant(s) AND core.valid_member(s,core.actor(),'teacher'),false) THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Export job unavailable';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('stsf:school:'||s::text,0));
  IF NOT coalesce(core.valid_member(s,core.actor(),'teacher'),false) THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Export job unavailable';
  END IF;
  IF request IS NULL OR data IS NULL OR jsonb_typeof(data)<>'object' THEN
    RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid export job input';
  END IF;
  IF op='create' THEN
    IF data->>'kind' NOT IN ('attendance_summary','class_roster') THEN
      RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid export job input';
    END IF;
    new_id:=gen_random_uuid();
    INSERT INTO core.export_jobs(school_id,id,requester_id,kind,scope,state,ready_at,version,export_payload)
      VALUES (s,new_id,core.actor(),data->>'kind',data->'scope','ready',clock_timestamp(),1,payload);
    PERFORM core.export_emit(s,new_id,1,'export.created',request);
    PERFORM core.export_emit(s,new_id,1,'export.ready',request);
    RETURN new_id;
  ELSIF op='deliver' THEN
    SELECT * INTO job FROM core.export_jobs WHERE school_id=s AND id=target FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Export job unavailable'; END IF;
    IF job.state='ready' THEN
      UPDATE core.export_jobs SET state='delivered',version=version+1 WHERE school_id=s AND id=target;
      PERFORM core.export_emit(s,target,job.version+1,'export.delivered',request);
    END IF;
    RETURN target;
  ELSE
    RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid export job input';
  END IF;
END $$;

-- Payload context: an already-created job is returned only to its requester,
-- and only while the requester still currently teaches the scoped class.
CREATE FUNCTION core.export_job_payload(s uuid,n uuid)
RETURNS TABLE (payload text,state text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,core AS $$
  SELECT j.export_payload,j.state FROM core.export_jobs j
    WHERE j.school_id=s AND j.id=n AND j.export_payload IS NOT NULL
      AND core.in_tenant(s) AND core.valid_member(s,core.actor(),'teacher')
      AND core.teaches(s,(j.scope->>'classId')::uuid)
$$;

ALTER TABLE core.export_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.export_jobs FORCE ROW LEVEL SECURITY;
REVOKE ALL ON core.export_jobs FROM PUBLIC,stsf_app,stsf_worker;
-- Metadata-only column grant: export_payload is deliberately omitted, so no
-- runtime role can read frozen export content through the table itself.
GRANT SELECT (school_id,id,requester_id,kind,scope,state,created_at,ready_at,version) ON core.export_jobs TO stsf_app;
CREATE POLICY export_read ON core.export_jobs FOR SELECT TO stsf_app
  USING (core.in_tenant(school_id) AND (requester_id=core.actor()
    OR core.valid_member(school_id,core.actor(),'teacher')));

REVOKE ALL ON FUNCTION core.export_command(uuid,text,uuid,jsonb,text,uuid),core.export_emit(uuid,uuid,integer,text,uuid),core.export_job_payload(uuid,uuid) FROM PUBLIC,stsf_app,stsf_worker;
GRANT EXECUTE ON FUNCTION core.export_command(uuid,text,uuid,jsonb,text,uuid),core.export_job_payload(uuid,uuid) TO stsf_app;
