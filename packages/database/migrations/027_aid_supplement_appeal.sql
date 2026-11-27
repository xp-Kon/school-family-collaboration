-- FR-11 closures: an applicant answers a supplement request in place, and a
-- handling teacher reviews an appeal. Both keep the single tenant/actor-bound
-- command path with post-lock reauthorization, optimistic versions and
-- metadata-only events. Nothing here softens the material minimalism of 015:
-- a supplement response only replaces the summary/details/checklist with the
-- same bounded shapes, and an approved appeal still cannot carry missing items.
ALTER TABLE core.aid_applications ADD COLUMN appeal_resolved_at timestamptz;

CREATE OR REPLACE FUNCTION core.aid_command(s uuid,op text,target uuid,expected integer,data jsonb,request uuid,event text) RETURNS uuid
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
      WHEN 'appeal' THEN 'aid.appealed' WHEN 'submit_supplement' THEN 'aid.supplement_submitted'
      WHEN 'resolve_appeal' THEN 'aid.appeal_resolved' END)
    OR request IS NULL OR data IS NULL OR jsonb_typeof(data)<>'object' THEN
    RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid aid application input';
  END IF;
  IF op IN ('start_review','require_supplement','decide','resolve_appeal') THEN
    IF actor_role<>'teacher' THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Aid application unavailable'; END IF;
  ELSIF op IN ('appeal','submit_supplement') THEN
    IF actor_role<>'guardian' THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Aid application unavailable'; END IF;
  ELSE
    RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid aid application input';
  END IF;
  SELECT * INTO a FROM core.aid_applications WHERE school_id=s AND id=target FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Aid application unavailable'; END IF;
  IF op IN ('appeal','submit_supplement') THEN
    IF a.applicant_id<>core.actor() OR NOT coalesce(core.linked(s,a.student_id,a.applicant_id),false) THEN
      RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Aid application unavailable';
    END IF;
  ELSIF NOT coalesce(core.valid_member(s,core.actor(),'teacher'),false)
    OR NOT coalesce(a.handled_by=core.actor() OR EXISTS (
      SELECT 1 FROM core.students st WHERE st.school_id=s AND st.id=a.student_id AND st.active
        AND core.teaches(s,st.class_id)),false) THEN
    -- Only the recorded handler or a current teacher of the student's class
    -- moves an application; another class teacher cannot take it over.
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
  ELSIF op='appeal' THEN
    -- A resolved appeal is final for the applicant: the record never reopens.
    IF a.status NOT IN ('approved','declined') OR a.appeal_resolved_at IS NOT NULL THEN
      RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Aid application conflict';
    END IF;
    IF data->>'reason' IS NULL OR length(btrim(data->>'reason')) NOT BETWEEN 1 AND 1000 THEN
      RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid aid application input';
    END IF;
    new_status := 'appealed';
    UPDATE core.aid_applications SET status=new_status,supplement_note=data->>'reason',version=version+1
      WHERE school_id=s AND id=target;
  ELSIF op='submit_supplement' THEN
    -- Only the applicant answers their own supplement request, and only while
    -- it is still pending. The teacher's request note stays as history.
    IF a.status<>'needs_supplement' THEN
      RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Aid application conflict';
    END IF;
    IF jsonb_typeof(data->'summary') IS DISTINCT FROM 'string'
      OR length(btrim(data->>'summary')) NOT BETWEEN 1 AND 300
      OR (data ? 'details' AND (jsonb_typeof(data->'details') IS DISTINCT FROM 'string'
        OR length(btrim(data->>'details')) NOT BETWEEN 1 AND 1000))
      OR NOT coalesce(core.aid_checklist_valid(data->'checklist'),false) THEN
      RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid aid application input';
    END IF;
    new_status := 'reviewing';
    UPDATE core.aid_applications SET status=new_status,summary=data->>'summary',details=data->>'details',
      checklist=data->'checklist',version=version+1 WHERE school_id=s AND id=target;
  ELSE
    -- resolve_appeal: the handling teacher closes the appeal with a new outcome.
    IF a.status<>'appealed' THEN
      RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Aid application conflict';
    END IF;
    decided := data->>'action';
    IF decided NOT IN ('approve','decline')
      OR data->>'reason' IS NULL OR length(btrim(data->>'reason')) NOT BETWEEN 1 AND 1000
      OR (decided='decline' AND (data->>'remedy' IS NULL OR length(btrim(data->>'remedy')) NOT BETWEEN 1 AND 200))
      OR (decided='approve' AND data->>'remedy' IS NOT NULL) THEN
      RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid aid application input';
    END IF;
    IF decided='approve' AND EXISTS (SELECT 1 FROM jsonb_array_elements(a.checklist) AS e(entry)
        WHERE e.entry->>'state'='missing') THEN
      RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Aid application conflict';
    END IF;
    new_status := CASE decided WHEN 'approve' THEN 'approved' ELSE 'declined' END;
    UPDATE core.aid_applications SET status=new_status,outcome_reason=data->>'reason',
      remedy_channel=CASE WHEN decided='decline' THEN data->>'remedy' ELSE NULL END,
      appeal_resolved_at=clock_timestamp(),handled_by=core.actor(),handled_at=clock_timestamp(),
      version=version+1 WHERE school_id=s AND id=target;
  END IF;
  SELECT version INTO result_version FROM core.aid_applications WHERE school_id=s AND id=target;
  PERFORM core.aid_emit(s,target,result_version,event,request,
    jsonb_build_object('id',target,'status',new_status,'version',result_version));
  RETURN target;
END $$;

-- The return type gains appeal_resolved_at, so this must be dropped and
-- recreated (CREATE OR REPLACE cannot change a table return type); the new
-- signature is granted back explicitly below.
DROP FUNCTION core.aid_application_context(uuid,uuid);
CREATE FUNCTION core.aid_application_context(s uuid,n uuid)
RETURNS TABLE (id uuid,student_id uuid,student_name text,applicant_id uuid,applicant_name text,category text,
  summary text,details text,checklist jsonb,status text,review_note text,outcome_reason text,remedy_channel text,
  supplement_note text,handled_by uuid,handled_by_name text,handled_at timestamptz,appeal_resolved_at timestamptz,
  version integer,created_at timestamptz,details_visible boolean,can_process boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,core AS $$
  SELECT a.id,a.student_id,st.name,a.applicant_id,am.display_name,a.category,a.summary,
    CASE WHEN a.applicant_id=core.actor() OR a.handled_by=core.actor() THEN a.details ELSE NULL END,
    a.checklist,a.status,
    CASE WHEN a.applicant_id=core.actor() OR a.handled_by=core.actor() THEN a.review_note ELSE NULL END,
    a.outcome_reason,a.remedy_channel,
    CASE WHEN a.applicant_id=core.actor() OR a.handled_by=core.actor() THEN a.supplement_note ELSE NULL END,
    a.handled_by,hm.display_name,a.handled_at,a.appeal_resolved_at,a.version,a.created_at,
    a.details IS NOT NULL,
    -- An appealed application stays actionable for exactly the teachers who may
    -- resolve it; every other status keeps the previous processing window.
    core.valid_member(s,core.actor(),'teacher') AND a.status IN ('submitted','reviewing','needs_supplement','appealed')
      AND (a.handled_by=core.actor() OR EXISTS (SELECT 1 FROM core.students sc WHERE sc.school_id=s AND sc.id=a.student_id
        AND sc.active AND core.teaches(s,sc.class_id)))
    FROM core.aid_applications a
    JOIN core.memberships am ON am.school_id=a.school_id AND am.user_id=a.applicant_id
    LEFT JOIN core.students st ON st.school_id=a.school_id AND st.id=a.student_id
    LEFT JOIN core.memberships hm ON hm.school_id=a.school_id AND hm.user_id=a.handled_by
    WHERE a.school_id=s AND a.id=n AND core.in_tenant(s) AND core.valid_member(s,core.actor())
      AND (a.applicant_id=core.actor() AND core.linked(s,a.student_id,core.actor())
        OR (core.valid_member(s,core.actor(),'teacher')
          AND (a.handled_by=core.actor() OR EXISTS (SELECT 1 FROM core.students sc WHERE sc.school_id=s AND sc.id=a.student_id
            AND sc.active AND core.teaches(s,sc.class_id)))))
$$;

REVOKE ALL ON FUNCTION core.aid_command(uuid,text,uuid,integer,jsonb,uuid,text),core.aid_application_context(uuid,uuid)
  FROM PUBLIC,stsf_app,stsf_worker;
GRANT EXECUTE ON FUNCTION core.aid_command(uuid,text,uuid,integer,jsonb,uuid,text),core.aid_application_context(uuid,uuid) TO stsf_app;