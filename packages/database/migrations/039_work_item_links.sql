-- UC-05 follow-up: an open work item can name up to ten collaborating members
-- and point at the notice / leave request / appointment / support plan it
-- follows up on. Participants are a collaboration record only; they never widen
-- the item's own visibility. Runtime keeps SELECT only on participants and the
-- single SECURITY DEFINER command below is the only write path.

CREATE TABLE core.work_item_participants (
  school_id uuid NOT NULL,
  id uuid NOT NULL,
  work_item_id uuid NOT NULL,
  member_id uuid NOT NULL,
  role text NOT NULL DEFAULT 'collaborator' CHECK (role IN ('collaborator','observer')),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (school_id,id),
  UNIQUE (school_id,work_item_id,member_id),
  FOREIGN KEY (school_id,work_item_id) REFERENCES core.work_items(school_id,id),
  FOREIGN KEY (school_id,member_id) REFERENCES core.memberships(school_id,user_id),
  FOREIGN KEY (school_id,created_by) REFERENCES core.memberships(school_id,user_id)
);
CREATE INDEX work_item_participants_item ON core.work_item_participants(school_id,work_item_id);
CREATE INDEX work_item_participants_member ON core.work_item_participants(school_id,member_id,work_item_id);

-- Composite tenant FKs keep every link inside the same school. Nullable link
-- columns leave existing rows untouched and let an item follow more than one
-- business object at a time.
ALTER TABLE core.work_items
  ADD COLUMN notice_id uuid,
  ADD COLUMN leave_request_id uuid,
  ADD COLUMN appointment_id uuid,
  ADD COLUMN support_plan_id uuid,
  ADD CONSTRAINT work_items_notice_fk FOREIGN KEY (school_id,notice_id) REFERENCES core.notifications(school_id,id),
  ADD CONSTRAINT work_items_leave_request_fk FOREIGN KEY (school_id,leave_request_id) REFERENCES core.leave_requests(school_id,id),
  ADD CONSTRAINT work_items_appointment_fk FOREIGN KEY (school_id,appointment_id) REFERENCES core.appointments(school_id,id),
  ADD CONSTRAINT work_items_support_plan_fk FOREIGN KEY (school_id,support_plan_id) REFERENCES core.support_plans(school_id,id);
CREATE INDEX work_items_notice_link ON core.work_items(school_id,notice_id) WHERE notice_id IS NOT NULL;
CREATE INDEX work_items_leave_request_link ON core.work_items(school_id,leave_request_id) WHERE leave_request_id IS NOT NULL;
CREATE INDEX work_items_appointment_link ON core.work_items(school_id,appointment_id) WHERE appointment_id IS NOT NULL;
CREATE INDEX work_items_support_plan_link ON core.work_items(school_id,support_plan_id) WHERE support_plan_id IS NOT NULL;

-- Participants mirror the item's own read scope exactly: owner, the registrant
-- of an owner_only item, or a current teacher of a class_staff item's class.
ALTER TABLE core.work_item_participants ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.work_item_participants FORCE ROW LEVEL SECURITY;
REVOKE ALL ON core.work_item_participants FROM PUBLIC,stsf_app,stsf_worker;
CREATE POLICY work_item_participants_read ON core.work_item_participants FOR SELECT TO stsf_app
  USING (core.in_tenant(school_id) AND core.valid_member(school_id,core.actor())
    AND EXISTS (SELECT 1 FROM core.work_items w WHERE w.school_id=work_item_participants.school_id
      AND w.id=work_item_participants.work_item_id
      AND (w.owner_id=core.actor()
        OR (w.visibility='class_staff' AND core.teaches(w.school_id,w.class_id))
        OR (w.visibility='owner_only' AND w.created_by=core.actor()))));
GRANT SELECT ON core.work_item_participants TO stsf_app;

-- Read model for the detail panel: participant names and the four linked ids
-- under the same visibility predicate as the item itself.
CREATE FUNCTION core.work_item_links_context(s uuid,n uuid)
RETURNS TABLE (participants jsonb,notice_id uuid,leave_request_id uuid,appointment_id uuid,support_plan_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,core AS $$
  SELECT coalesce((SELECT jsonb_agg(jsonb_build_object('memberId',p.member_id,'displayName',m.display_name)
      ORDER BY p.created_at,p.member_id)
    FROM core.work_item_participants p
    JOIN core.memberships m ON m.school_id=p.school_id AND m.user_id=p.member_id
    WHERE p.school_id=w.school_id AND p.work_item_id=w.id),'[]'::jsonb),
    w.notice_id,w.leave_request_id,w.appointment_id,w.support_plan_id
    FROM core.work_items w
    WHERE w.school_id=s AND w.id=n AND core.visible_work_item(s,n)
$$;

-- The only write path for participants and links. The owner or registrant may
-- replace the participant set (at most ten current members of the same school)
-- and set/clear the four links on an open item at the expected version. Linked
-- objects must exist in the school and be compatible with the item's class or
-- student. Version bumps once, and audit/outbox carry counts and ids only.
CREATE FUNCTION core.work_item_links_command(s uuid,item uuid,expected integer,data jsonb,request uuid,event text) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,core AS $$
DECLARE
  w core.work_items%ROWTYPE;
  actor_id uuid := core.actor();
  ids uuid[] := ARRAY[]::uuid[];
  participant_id uuid;
  notice_value uuid;
  leave_value uuid;
  appointment_value uuid;
  support_value uuid;
  result_version integer;
BEGIN
  IF NOT coalesce(core.in_tenant(s) AND core.valid_member(s,actor_id),false) THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Work item unavailable';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('stsf:school:'||s::text,0));
  -- Recheck after waiting for membership-changing transactions.
  IF NOT coalesce(core.valid_member(s,actor_id),false) THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Work item unavailable';
  END IF;
  IF request IS NULL OR data IS NULL OR jsonb_typeof(data)<>'object'
    OR event IS DISTINCT FROM 'work_item.updated' THEN
    RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid work item link input';
  END IF;
  SELECT * INTO w FROM core.work_items WHERE school_id=s AND id=item FOR UPDATE;
  IF NOT FOUND OR (w.owner_id<>actor_id AND w.created_by<>actor_id) THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Work item unavailable';
  END IF;
  IF w.state<>'open' OR expected IS DISTINCT FROM w.version THEN
    RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Work item conflict';
  END IF;

  IF data ? 'participantIds' THEN
    IF jsonb_typeof(data->'participantIds')<>'array' OR jsonb_array_length(data->'participantIds')>10 THEN
      RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid work item link input';
    END IF;
    FOR participant_id IN SELECT value::uuid FROM jsonb_array_elements_text(data->'participantIds') AS t(value) LOOP
      IF participant_id = ANY(ids) THEN
        RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid work item link input';
      END IF;
      IF NOT coalesce(core.valid_member(s,participant_id),false) THEN
        RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Work item unavailable';
      END IF;
      ids := ids || participant_id;
    END LOOP;
    DELETE FROM core.work_item_participants WHERE school_id=s AND work_item_id=item;
    FOREACH participant_id IN ARRAY ids LOOP
      INSERT INTO core.work_item_participants(school_id,id,work_item_id,member_id,created_by)
        VALUES (s,gen_random_uuid(),item,participant_id,actor_id);
    END LOOP;
  END IF;

  IF data ? 'noticeId' THEN
    IF jsonb_typeof(data->'noticeId') NOT IN ('null','string') THEN
      RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid work item link input';
    END IF;
    notice_value := NULLIF(data->>'noticeId','')::uuid;
    IF notice_value IS NOT NULL AND NOT EXISTS (SELECT 1 FROM core.notifications nt
      WHERE nt.school_id=s AND nt.id=notice_value AND nt.class_id=w.class_id) THEN
      RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Work item unavailable';
    END IF;
  ELSE
    notice_value := w.notice_id;
  END IF;

  IF data ? 'leaveRequestId' THEN
    IF jsonb_typeof(data->'leaveRequestId') NOT IN ('null','string') THEN
      RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid work item link input';
    END IF;
    leave_value := NULLIF(data->>'leaveRequestId','')::uuid;
    IF leave_value IS NOT NULL AND NOT EXISTS (SELECT 1 FROM core.leave_requests lr
      WHERE lr.school_id=s AND lr.id=leave_value
        AND (lr.class_id=w.class_id OR (w.student_id IS NOT NULL AND lr.student_id=w.student_id))) THEN
      RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Work item unavailable';
    END IF;
  ELSE
    leave_value := w.leave_request_id;
  END IF;

  IF data ? 'appointmentId' THEN
    IF jsonb_typeof(data->'appointmentId') NOT IN ('null','string') THEN
      RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid work item link input';
    END IF;
    appointment_value := NULLIF(data->>'appointmentId','')::uuid;
    IF appointment_value IS NOT NULL AND NOT EXISTS (SELECT 1 FROM core.appointments a
      JOIN core.appointment_slots sl ON sl.school_id=a.school_id AND sl.id=a.slot_id
      WHERE a.school_id=s AND a.id=appointment_value
        AND (sl.class_id=w.class_id OR (w.student_id IS NOT NULL AND a.student_id=w.student_id))) THEN
      RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Work item unavailable';
    END IF;
  ELSE
    appointment_value := w.appointment_id;
  END IF;

  IF data ? 'supportPlanId' THEN
    IF jsonb_typeof(data->'supportPlanId') NOT IN ('null','string') THEN
      RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid work item link input';
    END IF;
    support_value := NULLIF(data->>'supportPlanId','')::uuid;
    IF support_value IS NOT NULL AND NOT EXISTS (SELECT 1 FROM core.support_plans sp
      JOIN core.students st ON st.school_id=sp.school_id AND st.id=sp.student_id
      WHERE sp.school_id=s AND sp.id=support_value AND st.active
        AND (st.class_id=w.class_id OR (w.student_id IS NOT NULL AND sp.student_id=w.student_id))) THEN
      RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Work item unavailable';
    END IF;
  ELSE
    support_value := w.support_plan_id;
  END IF;

  UPDATE core.work_items
    SET notice_id=notice_value,leave_request_id=leave_value,
      appointment_id=appointment_value,support_plan_id=support_value,version=version+1
    WHERE school_id=s AND id=item
    RETURNING version INTO result_version;

  INSERT INTO core.audit_events(school_id,id,actor_id,action,aggregate_id,aggregate_version,request_id)
    VALUES (s,gen_random_uuid(),actor_id,event,item,result_version,request);
  INSERT INTO core.outbox(school_id,id,actor_id,event_type,aggregate_id,aggregate_version,payload)
    VALUES (s,gen_random_uuid(),actor_id,event,item,result_version,
      jsonb_build_object('participants',
        (SELECT count(*)::int FROM core.work_item_participants WHERE school_id=s AND work_item_id=item),
        'noticeId',notice_value,'leaveRequestId',leave_value,'appointmentId',appointment_value,'supportPlanId',support_value));
  RETURN result_version;
END $$;

REVOKE ALL ON FUNCTION core.work_item_links_context(uuid,uuid),core.work_item_links_command(uuid,uuid,integer,jsonb,uuid,text)
  FROM PUBLIC,stsf_app,stsf_worker;
GRANT EXECUTE ON FUNCTION core.work_item_links_context(uuid,uuid),core.work_item_links_command(uuid,uuid,integer,jsonb,uuid,text) TO stsf_app;