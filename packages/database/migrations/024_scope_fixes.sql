-- Second authorization pass (backend-review P1-1, P1-2, P1-3, P1-4, P2-7).
-- 022 already replaced relationship_command, content_report_command and
-- guardian_invitation_command; every replacement below is based on the
-- post-022 definition. Earlier migrations stay checksum-locked, so all
-- narrowing lands here as DROP POLICY / CREATE OR REPLACE FUNCTION.

-- P2-7: the subject of a change reads their own row (read-only). apply/cancel
-- still reject the subject in relationship_command, and canApply/canCancel stay
-- false for them.
CREATE OR REPLACE FUNCTION core.visible_relationship_change(s uuid,n uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,core AS $$
  SELECT core.in_tenant(s) AND EXISTS (SELECT 1 FROM core.relationship_changes rc
    WHERE rc.school_id=s AND rc.id=n AND core.valid_member(s,core.actor())
      AND (rc.created_by=core.actor() OR rc.handover_member_id=core.actor() OR rc.subject_member_id=core.actor()))
$$;
DROP POLICY relationship_changes_read ON core.relationship_changes;
CREATE POLICY relationship_changes_read ON core.relationship_changes FOR SELECT TO stsf_app
  USING (core.in_tenant(school_id) AND core.valid_member(school_id,core.actor())
    AND (created_by=core.actor() OR handover_member_id=core.actor() OR subject_member_id=core.actor()));

-- P1-3: privacy handling is scoped to the current teachers of the requested
-- student's class. The requester keeps their own linked-student rows (001
-- privacy_read); every other teacher sees nothing, so detail reads are 404 and
-- fulfill/reject are impossible.
DROP POLICY privacy_handler_read ON core.privacy_requests;
CREATE POLICY privacy_handler_read ON core.privacy_requests FOR SELECT TO stsf_app
  USING (core.in_tenant(school_id) AND core.valid_member(school_id,core.actor(),'teacher')
    AND EXISTS (SELECT 1 FROM core.students st WHERE st.school_id=privacy_requests.school_id
      AND st.id=privacy_requests.student_id AND st.active
      AND core.teaches(privacy_requests.school_id,st.class_id)));
DROP POLICY privacy_items_read ON core.privacy_request_items;
CREATE POLICY privacy_items_read ON core.privacy_request_items FOR SELECT TO stsf_app
  USING (core.in_tenant(school_id) AND core.valid_member(school_id,core.actor())
    AND EXISTS (SELECT 1 FROM core.privacy_requests pr WHERE pr.school_id=school_id AND pr.id=request_id
      AND (pr.actor_id=core.actor()
        OR (core.valid_member(school_id,core.actor(),'teacher') AND EXISTS (
          SELECT 1 FROM core.students st WHERE st.school_id=pr.school_id AND st.id=pr.student_id AND st.active
            AND core.teaches(pr.school_id,st.class_id))))));

CREATE OR REPLACE FUNCTION core.privacy_request_context(s uuid,n uuid)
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
        OR (core.valid_member(s,core.actor(),'teacher') AND EXISTS (
          SELECT 1 FROM core.students st2 WHERE st2.school_id=s AND st2.id=pr.student_id AND st2.active
            AND core.teaches(s,st2.class_id))))
$$;

CREATE OR REPLACE FUNCTION core.privacy_command(s uuid,op text,target uuid,expected integer,data jsonb,request uuid,event text) RETURNS uuid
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
  -- Action-level scope: only a current teacher of the student's class handles
  -- the request. Same-school teaching elsewhere is not authorization.
  IF NOT EXISTS (SELECT 1 FROM core.students st WHERE st.school_id=s AND st.id=pr.student_id AND st.active
      AND core.teaches(s,st.class_id)) THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Privacy request unavailable';
  END IF;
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

-- P1-4: aid worklist and transitions are scoped to the current teachers of the
-- applicant student's class plus the recorded handler. Other teachers see no
-- row in the list, get 404 on detail and cannot review/decide.
DROP POLICY aid_handler_read ON core.aid_applications;
CREATE POLICY aid_handler_read ON core.aid_applications FOR SELECT TO stsf_app
  USING (core.in_tenant(school_id) AND core.valid_member(school_id,core.actor(),'teacher')
    AND (handled_by=core.actor() OR EXISTS (SELECT 1 FROM core.students st
      WHERE st.school_id=aid_applications.school_id AND st.id=aid_applications.student_id AND st.active
        AND core.teaches(aid_applications.school_id,st.class_id))));

CREATE OR REPLACE FUNCTION core.aid_application_context(s uuid,n uuid)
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

-- P1-1: content reports are handled by current teachers of the reported
-- notice's class only. 022's author/reporter conflict checks stay; reporterName
-- is returned only to the reporter themselves.
DROP POLICY reports_read ON core.content_reports;
CREATE POLICY reports_read ON core.content_reports FOR SELECT TO stsf_app
  USING (core.in_tenant(school_id) AND ((core.valid_member(school_id,core.actor(),'teacher')
    AND EXISTS (SELECT 1 FROM core.notifications nt WHERE nt.school_id=content_reports.school_id
      AND nt.id=content_reports.notice_id AND core.teaches(content_reports.school_id,nt.class_id)))
    OR reporter_id=core.actor()));
DROP POLICY reports_handle ON core.content_reports;
CREATE POLICY reports_handle ON core.content_reports FOR UPDATE TO stsf_app
  USING (core.in_tenant(school_id) AND core.valid_member(school_id,core.actor(),'teacher')
    AND EXISTS (SELECT 1 FROM core.notifications nt WHERE nt.school_id=content_reports.school_id
      AND nt.id=content_reports.notice_id AND core.teaches(content_reports.school_id,nt.class_id))
    AND status='pending')
  WITH CHECK (core.in_tenant(school_id) AND core.valid_member(school_id,core.actor(),'teacher')
    AND status IN ('upheld','dismissed') AND handled_by=core.actor() AND handled_at IS NOT NULL
    AND handle_note IS NOT NULL);

CREATE OR REPLACE FUNCTION core.content_report_context(s uuid,n uuid)
RETURNS TABLE (id uuid,notice_id uuid,reporter_id uuid,reporter_name text,reason text,status text,
  handled_by_name text,handled_at timestamptz,handle_note text,uphold_note text,appeal_note text,
  appealed_at timestamptz,created_at timestamptz,version integer)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,core AS $$
  SELECT r.id,r.notice_id,r.reporter_id,
    CASE WHEN r.reporter_id=core.actor() THEN rm.display_name ELSE NULL END,
    r.reason,r.status,
    hm.display_name,r.handled_at,r.handle_note,r.uphold_note,r.appeal_note,r.appealed_at,r.created_at,r.version
  FROM core.content_reports r
  JOIN core.memberships rm ON rm.school_id=r.school_id AND rm.user_id=r.reporter_id
  LEFT JOIN core.memberships hm ON hm.school_id=r.school_id AND hm.user_id=r.handled_by
  WHERE r.school_id=s AND r.id=n AND core.in_tenant(s) AND core.valid_member(s,core.actor())
    AND (r.reporter_id=core.actor() OR (core.valid_member(s,core.actor(),'teacher') AND EXISTS (
      SELECT 1 FROM core.notifications nt WHERE nt.school_id=s AND nt.id=r.notice_id
        AND core.teaches(s,nt.class_id))))
$$;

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
    -- Only a current teacher of the reported notice's class rules on it.
    IF NOT (core.valid_member(s,core.actor(),'teacher') AND EXISTS (
        SELECT 1 FROM core.notifications nt WHERE nt.school_id=s AND nt.id=report_row.notice_id
          AND core.teaches(s,nt.class_id))) THEN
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
    IF NOT (core.valid_member(s,core.actor(),'teacher') AND EXISTS (
        SELECT 1 FROM core.notifications nt WHERE nt.school_id=s AND nt.id=report_row.notice_id
          AND core.teaches(s,nt.class_id))) THEN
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

-- P1-2: guardians only read teaching groups that contain their own child, and
-- only their own child's roster row. Teachers keep the school-wide teaching
-- directory (cross-class groups are academic organisation data).
DROP POLICY teaching_groups_read ON core.teaching_groups;
CREATE POLICY teaching_groups_read ON core.teaching_groups FOR SELECT TO stsf_app
  USING (core.in_tenant(school_id) AND core.valid_member(school_id,core.actor())
    AND (core.valid_member(school_id,core.actor(),'teacher') OR EXISTS (
      SELECT 1 FROM core.teaching_group_members gm WHERE gm.school_id=teaching_groups.school_id
        AND gm.group_id=teaching_groups.id AND core.linked(teaching_groups.school_id,gm.student_id,core.actor()))));
DROP POLICY teaching_group_members_read ON core.teaching_group_members;
CREATE POLICY teaching_group_members_read ON core.teaching_group_members FOR SELECT TO stsf_app
  USING (core.in_tenant(school_id) AND core.valid_member(school_id,core.actor())
    AND (core.valid_member(school_id,core.actor(),'teacher')
      OR core.linked(school_id,student_id,core.actor())));

CREATE OR REPLACE FUNCTION core.teaching_group_context(s uuid,n uuid)
RETURNS TABLE (id uuid,term_id uuid,term_name text,term_state text,name text,subject text,
  teacher_id uuid,teacher_name text,created_at timestamptz,version integer)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,core AS $$
  SELECT g.id,g.term_id,t.name,t.state,g.name,g.subject,g.teacher_id,m.display_name,g.created_at,g.version
    FROM core.teaching_groups g
    JOIN core.academic_terms t ON t.school_id=g.school_id AND t.id=g.term_id
    JOIN core.memberships m ON m.school_id=g.school_id AND m.user_id=g.teacher_id
    WHERE g.school_id=s AND g.id=n AND core.in_tenant(s) AND core.valid_member(s,core.actor())
      AND (core.valid_member(s,core.actor(),'teacher') OR EXISTS (
        SELECT 1 FROM core.teaching_group_members gm WHERE gm.school_id=s AND gm.group_id=g.id
          AND core.linked(s,gm.student_id,core.actor())))
$$;

CREATE OR REPLACE FUNCTION core.teaching_group_members_context(s uuid,g uuid)
RETURNS TABLE (student_id uuid,student_name text,class_id uuid,created_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,core AS $$
  SELECT gm.student_id,st.name,st.class_id,gm.created_at
    FROM core.teaching_group_members gm
    JOIN core.students st ON st.school_id=gm.school_id AND st.id=gm.student_id
    WHERE gm.school_id=s AND gm.group_id=g AND core.in_tenant(s) AND core.valid_member(s,core.actor())
      AND (core.valid_member(s,core.actor(),'teacher') OR core.linked(s,gm.student_id,core.actor()))
    ORDER BY gm.created_at,gm.student_id
$$;-- P0-1 preview: the pre-submit impact preview repeats the create-time action
-- scope of 022 relationship_command. The predicate lives in this definer
-- function (teaching_assignments has its own RLS), so another class's teacher
-- gets the uniform invisible result instead of counts or class names.
CREATE OR REPLACE FUNCTION core.relationship_change_preview(s uuid,ctype text,subject uuid,student uuid,source uuid,target uuid) RETURNS jsonb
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
    IF NOT core.teaches(s,current_class) THEN
      RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Relationship change unavailable';
    END IF;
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
    IF NOT core.teaches(s,source) THEN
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
    IF current_class IS NULL OR NOT core.teaches(s,current_class) THEN
      RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Relationship change unavailable';
    END IF;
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
    -- A departure involves shared classes: the actor must currently teach at
    -- least one class the subject also teaches.
    IF NOT EXISTS (SELECT 1 FROM core.teaching_assignments t WHERE t.school_id=s AND t.teacher_id=subject
        AND t.active AND t.valid_from<=statement_timestamp() AND (t.valid_to IS NULL OR t.valid_to>statement_timestamp())
        AND core.teaches(s,t.class_id)) THEN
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