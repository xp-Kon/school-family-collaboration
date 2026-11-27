-- Runtime has SELECT only on these tables. All mutations pass through the
-- tenant/actor-bound command below; its school lock also protects hidden rows.
CREATE TABLE core.appointment_slots (
  school_id uuid NOT NULL,
  id uuid NOT NULL,
  class_id uuid NOT NULL,
  host_id uuid NOT NULL,
  starts_at timestamptz NOT NULL CHECK (isfinite(starts_at)),
  ends_at timestamptz NOT NULL CHECK (isfinite(ends_at)),
  capacity integer NOT NULL CHECK (capacity BETWEEN 1 AND 10),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','cancelled')),
  version integer NOT NULL DEFAULT 1 CHECK (version>0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (school_id,id),
  FOREIGN KEY (school_id,class_id) REFERENCES core.classes(school_id,id),
  FOREIGN KEY (school_id,host_id) REFERENCES core.memberships(school_id,user_id),
  CHECK (ends_at>starts_at AND ends_at<=starts_at+interval '4 hours')
);
CREATE INDEX appointment_slots_host_time ON core.appointment_slots(school_id,host_id,starts_at,ends_at) WHERE status='open';
CREATE TABLE core.appointments (
  school_id uuid NOT NULL,
  id uuid NOT NULL,
  slot_id uuid NOT NULL,
  student_id uuid NOT NULL,
  guardian_id uuid NOT NULL,
  topic text NOT NULL CHECK (length(btrim(topic)) BETWEEN 1 AND 500),
  channel text NOT NULL CHECK (channel IN ('in_person','phone')),
  status text NOT NULL DEFAULT 'confirmed' CHECK (status IN ('confirmed','cancelled','completed')),
  version integer NOT NULL DEFAULT 1 CHECK (version>0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (school_id,id),
  FOREIGN KEY (school_id,slot_id) REFERENCES core.appointment_slots(school_id,id),
  FOREIGN KEY (school_id,student_id) REFERENCES core.students(school_id,id),
  FOREIGN KEY (school_id,guardian_id) REFERENCES core.memberships(school_id,user_id)
);
CREATE UNIQUE INDEX appointments_active_student ON core.appointments(school_id,slot_id,student_id) WHERE status<>'cancelled';
CREATE INDEX appointments_guardian ON core.appointments(school_id,guardian_id,slot_id) WHERE status<>'cancelled';
CREATE TABLE core.collaboration_entries (
  school_id uuid NOT NULL,
  id uuid NOT NULL,
  appointment_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('fact','disagreement','review','appeal')),
  text text NOT NULL CHECK (length(btrim(text)) BETWEEN 1 AND 2000),
  source text,
  occurred_at timestamptz CHECK (isfinite(occurred_at)),
  outcome text CHECK (outcome IN ('improved','not_improved','insufficient','adjust')),
  author_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  version integer NOT NULL CHECK (version>1),
  PRIMARY KEY (school_id,id),
  UNIQUE (school_id,appointment_id,version),
  FOREIGN KEY (school_id,appointment_id) REFERENCES core.appointments(school_id,id),
  FOREIGN KEY (school_id,author_id) REFERENCES core.memberships(school_id,user_id),
  CHECK ((kind='fact' AND source IS NOT NULL AND length(btrim(source)) BETWEEN 1 AND 500 AND occurred_at IS NOT NULL AND outcome IS NULL)
    OR (kind='review' AND source IS NULL AND occurred_at IS NULL AND outcome IS NOT NULL)
    OR (kind IN ('disagreement','appeal') AND source IS NULL AND occurred_at IS NULL AND outcome IS NULL))
);
CREATE TABLE core.collaboration_actions (
  school_id uuid NOT NULL,
  id uuid NOT NULL,
  appointment_id uuid NOT NULL,
  description text NOT NULL CHECK (length(btrim(description)) BETWEEN 1 AND 2000),
  owner_id uuid NOT NULL,
  due_at timestamptz NOT NULL CHECK (isfinite(due_at)),
  success_criterion text NOT NULL CHECK (length(btrim(success_criterion)) BETWEEN 1 AND 500),
  status text NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed','accepted','declined')),
  response_note text CHECK (length(response_note)<=2000),
  responded_at timestamptz,
  supersedes_id uuid,
  proposed_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (school_id,id),
  UNIQUE (school_id,appointment_id,id),
  UNIQUE (school_id,supersedes_id),
  FOREIGN KEY (school_id,appointment_id) REFERENCES core.appointments(school_id,id),
  FOREIGN KEY (school_id,appointment_id,supersedes_id) REFERENCES core.collaboration_actions(school_id,appointment_id,id),
  FOREIGN KEY (school_id,owner_id) REFERENCES core.memberships(school_id,user_id),
  FOREIGN KEY (school_id,proposed_by) REFERENCES core.memberships(school_id,user_id),
  CHECK (supersedes_id IS NULL OR supersedes_id<>id),
  CHECK ((status='proposed' AND response_note IS NULL AND responded_at IS NULL)
    OR (status<>'proposed' AND response_note IS NOT NULL AND responded_at IS NOT NULL))
);

CREATE FUNCTION core.visible_appointment_slot(s uuid,n uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,core AS $$
  SELECT core.in_tenant(s) AND EXISTS (SELECT 1 FROM core.appointment_slots sl
    WHERE sl.school_id=s AND sl.id=n AND core.current_teacher(s,sl.class_id,sl.host_id)
      AND ((sl.host_id=core.actor() AND core.teaches(s,sl.class_id))
        OR EXISTS (SELECT 1 FROM core.students st WHERE st.school_id=s AND st.class_id=sl.class_id AND core.linked(s,st.id,core.actor()))))
$$;
CREATE FUNCTION core.visible_appointment(s uuid,n uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,core AS $$
  SELECT core.in_tenant(s) AND EXISTS (SELECT 1 FROM core.appointments a
    JOIN core.appointment_slots sl ON sl.school_id=a.school_id AND sl.id=a.slot_id
    JOIN core.students st ON st.school_id=a.school_id AND st.id=a.student_id
    WHERE a.school_id=s AND a.id=n AND st.active AND st.class_id=sl.class_id
      AND ((sl.host_id=core.actor() AND core.teaches(s,st.class_id))
        OR (a.guardian_id=core.actor() AND core.linked(s,st.id,core.actor()))))
$$;
-- Only context for an already authorized appointment is returned. This does not
-- broaden class/member/slot policies when the other participant loses access.
CREATE FUNCTION core.collaboration_appointment_context(s uuid,n uuid)
RETURNS TABLE (class_id uuid,class_name text,host_id uuid,host_name text,guardian_name text,student_name text,starts_at timestamptz,ends_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,core AS $$
  SELECT sl.class_id,c.name,sl.host_id,h.display_name,g.display_name,st.name,sl.starts_at,sl.ends_at
    FROM core.appointments a JOIN core.appointment_slots sl ON sl.school_id=a.school_id AND sl.id=a.slot_id
    JOIN core.classes c ON c.school_id=sl.school_id AND c.id=sl.class_id
    JOIN core.memberships h ON h.school_id=sl.school_id AND h.user_id=sl.host_id
    JOIN core.memberships g ON g.school_id=a.school_id AND g.user_id=a.guardian_id
    JOIN core.students st ON st.school_id=a.school_id AND st.id=a.student_id
    WHERE a.school_id=s AND a.id=n AND core.visible_appointment(s,n)
$$;

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['appointment_slots','appointments','collaboration_entries','collaboration_actions'] LOOP
    EXECUTE format('ALTER TABLE core.%I ENABLE ROW LEVEL SECURITY',t);
    EXECUTE format('ALTER TABLE core.%I FORCE ROW LEVEL SECURITY',t);
    EXECUTE format('REVOKE ALL ON core.%I FROM PUBLIC,stsf_app,stsf_worker',t);
  END LOOP;
END $$;
CREATE POLICY appointment_slots_read ON core.appointment_slots FOR SELECT TO stsf_app USING (core.visible_appointment_slot(school_id,id));
CREATE POLICY appointments_read ON core.appointments FOR SELECT TO stsf_app USING (core.visible_appointment(school_id,id));
CREATE POLICY collaboration_entries_read ON core.collaboration_entries FOR SELECT TO stsf_app USING (core.visible_appointment(school_id,appointment_id));
CREATE POLICY collaboration_actions_read ON core.collaboration_actions FOR SELECT TO stsf_app USING (core.visible_appointment(school_id,appointment_id));

-- Private helpers: neither runtime role may invoke these directly.
CREATE FUNCTION core.collaboration_time(value text) RETURNS timestamptz
LANGUAGE plpgsql SET search_path=pg_catalog,core AS $$
BEGIN
  IF value IS NULL OR value !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](\.[0-9]+)?(Z|[+-]([01][0-9]|2[0-3]):?[0-5][0-9])$' THEN
    RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid collaboration input';
  END IF;
  RETURN value::timestamptz;
END $$;
CREATE FUNCTION core.collaboration_emit(s uuid,n uuid,v integer,event text,request uuid) RETURNS void
LANGUAGE plpgsql SET search_path=pg_catalog,core AS $$
BEGIN
  INSERT INTO core.audit_events(school_id,id,actor_id,action,aggregate_id,aggregate_version,request_id)
    VALUES (s,gen_random_uuid(),core.actor(),event,n,v,request);
  INSERT INTO core.outbox(school_id,id,actor_id,event_type,aggregate_id,aggregate_version,payload)
    VALUES (s,gen_random_uuid(),core.actor(),event,n,v,'{}'::jsonb);
END $$;

-- No caller-supplied participant/author is trusted. Every command takes the same
-- advisory lock as tenantTransaction, including direct runtime SQL invocations.
-- The function is the only write grant: no mutable identity columns, unrestricted
-- status updates, capacity bypass or editing/deleting old entries are available.
CREATE FUNCTION core.collaboration_command(s uuid,op text,target uuid,expected integer,data jsonb,request uuid,event text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,core AS $$
DECLARE
  sl core.appointment_slots%ROWTYPE;
  a core.appointments%ROWTYPE;
  act core.collaboration_actions%ROWTYPE;
  cancelled record;
  result_id uuid;
  result_version integer;
  class_value uuid;
  student_value uuid;
  owner_value uuid;
  supersedes_value uuid;
  starts_value timestamptz;
  ends_value timestamptz;
  expected_event text;
BEGIN
  IF NOT coalesce(core.in_tenant(s) AND core.valid_member(s,core.actor()),false) THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Collaboration object unavailable';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('stsf:school:'||s::text,0));
  -- Recheck after waiting for authorization-changing transactions.
  IF NOT coalesce(core.valid_member(s,core.actor()),false) THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Collaboration object unavailable';
  END IF;
  expected_event := CASE op WHEN 'create_slot' THEN 'appointment.slot_created' WHEN 'cancel_slot' THEN 'appointment.slot_cancelled'
    WHEN 'book' THEN 'appointment.booked' WHEN 'cancel' THEN 'appointment.cancelled' WHEN 'entry' THEN 'collaboration.entry_added'
    WHEN 'action' THEN 'collaboration.action_proposed' WHEN 'respond' THEN 'collaboration.action_responded'
    WHEN 'review' THEN 'collaboration.reviewed' WHEN 'appeal' THEN 'collaboration.appealed' END;
  IF expected_event IS NULL OR event IS DISTINCT FROM expected_event OR request IS NULL OR data IS NULL OR jsonb_typeof(data)<>'object' THEN
    RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid collaboration input';
  END IF;
  IF op='create_slot' THEN
    class_value := (data->>'classId')::uuid;
    IF NOT coalesce(core.teaches(s,class_value),false) THEN
      RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Collaboration object unavailable';
    END IF;
    starts_value := core.collaboration_time(data->>'startsAt');
    ends_value := core.collaboration_time(data->>'endsAt');
    IF ends_value<=starts_value OR ends_value>starts_value+interval '4 hours' THEN
      RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid collaboration input';
    END IF;
    IF EXISTS (SELECT 1 FROM core.appointment_slots x WHERE x.school_id=s AND x.host_id=core.actor() AND x.status='open'
      AND x.starts_at<ends_value AND x.ends_at>starts_value) THEN
      RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Collaboration conflict';
    END IF;
    result_id := gen_random_uuid(); result_version := 1;
    INSERT INTO core.appointment_slots(school_id,id,class_id,host_id,starts_at,ends_at,capacity)
      VALUES (s,result_id,class_value,core.actor(),starts_value,ends_value,(data->>'capacity')::integer);
  ELSIF op IN ('cancel_slot','book') THEN
    SELECT * INTO sl FROM core.appointment_slots WHERE school_id=s AND id=target FOR UPDATE;
    IF NOT FOUND OR NOT coalesce(core.visible_appointment_slot(s,target),false)
      OR (op='cancel_slot' AND sl.host_id<>core.actor()) THEN
      RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Collaboration object unavailable';
    END IF;
    IF op='book' THEN
      student_value := (data->>'studentId')::uuid;
      IF NOT coalesce(core.linked(s,student_value,core.actor()),false) OR NOT EXISTS (
        SELECT 1 FROM core.students st WHERE st.school_id=s AND st.id=student_value AND st.active AND st.class_id=sl.class_id) THEN
        RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Collaboration object unavailable';
      END IF;
    END IF;
    IF expected IS DISTINCT FROM sl.version OR sl.status<>'open' THEN
      RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Collaboration conflict';
    END IF;
    IF op='cancel_slot' THEN
      UPDATE core.appointment_slots SET status='cancelled',version=version+1 WHERE school_id=s AND id=target;
      -- Includes now-invisible bookings; cancellation discloses no roster/count.
      FOR cancelled IN UPDATE core.appointments SET status='cancelled',version=version+1
        WHERE school_id=s AND slot_id=target AND status='confirmed' RETURNING id,version LOOP
        PERFORM core.collaboration_emit(s,cancelled.id,cancelled.version,'appointment.cancelled',request);
      END LOOP;
      result_id := target; result_version := sl.version+1;
    ELSE
      IF (SELECT count(*) FROM core.appointments x WHERE x.school_id=s AND x.slot_id=target AND x.status<>'cancelled')>=sl.capacity
        OR EXISTS (SELECT 1 FROM core.appointments x JOIN core.appointment_slots other ON other.school_id=x.school_id AND other.id=x.slot_id
          WHERE x.school_id=s AND x.status<>'cancelled' AND (x.guardian_id=core.actor() OR x.student_id=student_value)
            AND other.starts_at<sl.ends_at AND other.ends_at>sl.starts_at) THEN
        RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Collaboration conflict';
      END IF;
      result_id := gen_random_uuid(); result_version := 1;
      INSERT INTO core.appointments(school_id,id,slot_id,student_id,guardian_id,topic,channel)
        VALUES (s,result_id,target,student_value,core.actor(),data->>'topic',data->>'channel');
    END IF;
  ELSE
    SELECT * INTO a FROM core.appointments WHERE school_id=s AND id=target FOR UPDATE;
    IF NOT FOUND OR NOT coalesce(core.visible_appointment(s,target),false) THEN
      RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Collaboration object unavailable';
    END IF;
    SELECT * INTO sl FROM core.appointment_slots WHERE school_id=s AND id=a.slot_id;
    IF (op='review' AND sl.host_id<>core.actor()) OR (op='appeal' AND a.guardian_id<>core.actor()) THEN
      RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Collaboration object unavailable';
    END IF;
    IF expected IS DISTINCT FROM a.version OR (op='appeal' AND a.status<>'completed') OR (op<>'appeal' AND a.status<>'confirmed') THEN
      RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Collaboration conflict';
    END IF;
    result_id := target; result_version := a.version+1;
    IF op IN ('entry','review','appeal') THEN
      IF (SELECT count(*) FROM core.collaboration_entries WHERE school_id=s AND appointment_id=target)>=50 THEN
        RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Collaboration conflict';
      END IF;
      IF op='entry' THEN
        IF NOT coalesce(data->>'kind' IN ('fact','disagreement'),false)
          OR (data->>'kind'='disagreement' AND (data ? 'source' OR data ? 'occurredAt')) THEN
          RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid collaboration input';
        END IF;
        INSERT INTO core.collaboration_entries(school_id,id,appointment_id,kind,text,source,occurred_at,author_id,version)
          VALUES (s,gen_random_uuid(),target,data->>'kind',data->>'text',data->>'source',
            CASE WHEN data->>'kind'='fact' THEN core.collaboration_time(data->>'occurredAt') ELSE NULL END,core.actor(),result_version);
      ELSIF op='review' THEN
        IF NOT EXISTS (SELECT 1 FROM core.collaboration_entries WHERE school_id=s AND appointment_id=target AND kind='fact')
          OR NOT EXISTS (SELECT 1 FROM core.collaboration_actions WHERE school_id=s AND appointment_id=target)
          OR EXISTS (SELECT 1 FROM core.collaboration_actions x WHERE x.school_id=s AND x.appointment_id=target AND x.status='proposed'
            AND NOT EXISTS (SELECT 1 FROM core.collaboration_actions replacement WHERE replacement.school_id=s AND replacement.supersedes_id=x.id)) THEN
          RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Collaboration conflict';
        END IF;
        INSERT INTO core.collaboration_entries(school_id,id,appointment_id,kind,text,outcome,author_id,version)
          VALUES (s,gen_random_uuid(),target,'review',data->>'text',data->>'outcome',core.actor(),result_version);
      ELSE
        INSERT INTO core.collaboration_entries(school_id,id,appointment_id,kind,text,author_id,version)
          VALUES (s,gen_random_uuid(),target,'appeal',data->>'text',core.actor(),result_version);
      END IF;
    ELSIF op='action' THEN
      owner_value := (data->>'ownerId')::uuid;
      supersedes_value := (data->>'supersedesId')::uuid;
      IF owner_value IS NULL OR owner_value NOT IN (sl.host_id,a.guardian_id) THEN
        RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Collaboration object unavailable';
      END IF;
      IF (SELECT count(*) FROM core.collaboration_actions WHERE school_id=s AND appointment_id=target)>=50 THEN
        RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Collaboration conflict';
      END IF;
      IF supersedes_value IS NOT NULL THEN
        SELECT * INTO act FROM core.collaboration_actions WHERE school_id=s AND appointment_id=target AND id=supersedes_value;
        IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Collaboration object unavailable'; END IF;
        IF act.owner_id<>owner_value OR EXISTS (SELECT 1 FROM core.collaboration_actions WHERE school_id=s AND supersedes_id=supersedes_value) THEN
          RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Collaboration conflict';
        END IF;
      END IF;
      INSERT INTO core.collaboration_actions(school_id,id,appointment_id,description,owner_id,due_at,success_criterion,supersedes_id,proposed_by)
        VALUES (s,gen_random_uuid(),target,data->>'description',owner_value,core.collaboration_time(data->>'dueAt'),data->>'successCriterion',supersedes_value,core.actor());
    ELSIF op='respond' THEN
      SELECT * INTO act FROM core.collaboration_actions WHERE school_id=s AND appointment_id=target AND id=(data->>'actionId')::uuid;
      IF NOT FOUND OR act.owner_id<>core.actor() THEN
        RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Collaboration object unavailable';
      END IF;
      IF act.status<>'proposed' OR EXISTS (SELECT 1 FROM core.collaboration_actions WHERE school_id=s AND supersedes_id=act.id) THEN
        RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Collaboration conflict';
      END IF;
      IF NOT coalesce(data->>'decision' IN ('accept','decline'),false) THEN
        RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid collaboration input';
      END IF;
      UPDATE core.collaboration_actions SET status=CASE WHEN data->>'decision'='accept' THEN 'accepted' ELSE 'declined' END,
        response_note=data->>'note',responded_at=clock_timestamp() WHERE school_id=s AND id=act.id;
    ELSIF op<>'cancel' THEN
      RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid collaboration input';
    END IF;
    UPDATE core.appointments SET version=result_version,status=CASE WHEN op='cancel' THEN 'cancelled'
      WHEN op='review' AND data->>'outcome'<>'adjust' THEN 'completed' WHEN op='appeal' THEN 'confirmed' ELSE status END
      WHERE school_id=s AND id=target;
  END IF;
  PERFORM core.collaboration_emit(s,result_id,result_version,event,request);
  RETURN result_id;
END $$;

REVOKE ALL ON FUNCTION core.visible_appointment_slot(uuid,uuid),core.visible_appointment(uuid,uuid),core.collaboration_appointment_context(uuid,uuid),core.collaboration_time(text),core.collaboration_emit(uuid,uuid,integer,text,uuid),core.collaboration_command(uuid,text,uuid,integer,jsonb,uuid,text) FROM PUBLIC,stsf_app,stsf_worker;
GRANT SELECT ON core.appointment_slots,core.appointments,core.collaboration_entries,core.collaboration_actions TO stsf_app;
GRANT EXECUTE ON FUNCTION core.visible_appointment_slot(uuid,uuid),core.visible_appointment(uuid,uuid),core.collaboration_appointment_context(uuid,uuid),core.collaboration_command(uuid,text,uuid,integer,jsonb,uuid,text) TO stsf_app;
