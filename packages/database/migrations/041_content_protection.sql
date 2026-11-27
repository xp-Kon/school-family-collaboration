-- FR-16 follow-up: content protection limits and timeout review. Every upheld
-- report opens (or reopens) a 72-hour review case for its notice. A case counts
-- the upheld reports on the notice, becomes 'locked' at three strikes (manual
-- keep review only, restore is refused) and otherwise waits for a teacher of
-- the notice's class or a school administrator to keep or restore it. A worker
-- sweep marks overdue cases; it writes no audit/outbox rows because audit rows
-- require a real membership actor. All dispositions run through one SECURITY
-- DEFINER command that re-judges role, state and the expected version after the
-- school advisory lock. Business text (notice title/body, notes) never enters
-- audit/outbox metadata.

CREATE TABLE core.content_protection_cases (
  school_id uuid NOT NULL,
  id uuid NOT NULL,
  notice_id uuid NOT NULL,
  strike_count integer NOT NULL CHECK (strike_count >= 1),
  state text NOT NULL CHECK (state IN ('pending','overdue','kept','restored','locked')),
  due_at timestamptz NOT NULL,
  reviewed_by uuid,
  reviewed_at timestamptz,
  note text CHECK (note IS NULL OR length(btrim(note)) BETWEEN 1 AND 500),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (school_id,id),
  UNIQUE (school_id,notice_id),
  FOREIGN KEY (school_id,notice_id) REFERENCES core.notifications(school_id,id),
  FOREIGN KEY (school_id,reviewed_by) REFERENCES core.memberships(school_id,user_id),
  -- Open states carry no decision evidence; kept/restored always carry the
  -- teacher, the time and a written note.
  CHECK (state NOT IN ('pending','overdue','locked')
    OR (reviewed_by IS NULL AND reviewed_at IS NULL AND note IS NULL)),
  CHECK (state NOT IN ('kept','restored')
    OR (reviewed_by IS NOT NULL AND reviewed_at IS NOT NULL AND note IS NOT NULL))
);
CREATE INDEX content_protection_cases_state ON core.content_protection_cases(school_id,state,due_at);
CREATE INDEX content_protection_cases_notice ON core.content_protection_cases(school_id,notice_id);

ALTER TABLE core.content_protection_cases ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.content_protection_cases FORCE ROW LEVEL SECURITY;
REVOKE ALL ON core.content_protection_cases FROM PUBLIC,stsf_app,stsf_worker;

-- A case is readable only by a current teacher of the notice's class or a
-- school administrator. The predicate mirrors the notice read scope, so a
-- guardian can never enumerate protection cases.
CREATE POLICY content_protection_cases_read ON core.content_protection_cases FOR SELECT TO stsf_app
  USING (core.in_tenant(school_id) AND core.valid_member(school_id,core.actor())
    AND EXISTS (SELECT 1 FROM core.notifications nt WHERE nt.school_id=content_protection_cases.school_id
      AND nt.id=content_protection_cases.notice_id
      AND (core.teaches(nt.school_id,nt.class_id) OR core.valid_member(nt.school_id,core.actor(),'school_admin'))));
GRANT SELECT ON core.content_protection_cases TO stsf_app;

-- The report disposition command (018/022) hides the notice and raises the
-- report to 'upheld'. The trigger mirrors that write into exactly one case per
-- notice: strike count is re-derived from persisted upheld reports, three or
-- more strikes lock the case, and every (re)open clears prior review evidence
-- and restarts the 72-hour clock. Trigger functions are not part of the app
-- API surface and are revoked from every runtime role.
CREATE FUNCTION core.content_protection_case_open() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,core AS $$
DECLARE
  strikes integer;
  next_state text;
BEGIN
  SELECT count(*) INTO strikes FROM core.content_reports
    WHERE school_id=NEW.school_id AND notice_id=NEW.notice_id AND status='upheld';
  next_state := CASE WHEN strikes>=3 THEN 'locked' ELSE 'pending' END;
  INSERT INTO core.content_protection_cases(school_id,id,notice_id,strike_count,state,due_at)
    VALUES (NEW.school_id,gen_random_uuid(),NEW.notice_id,strikes,next_state,
      clock_timestamp()+interval '72 hours')
  ON CONFLICT (school_id,notice_id) DO UPDATE SET
    strike_count=EXCLUDED.strike_count,
    state=EXCLUDED.state,
    due_at=EXCLUDED.due_at,
    reviewed_by=NULL,
    reviewed_at=NULL,
    note=NULL,
    version=content_protection_cases.version+1,
    updated_at=clock_timestamp();
  RETURN NEW;
END $$;

CREATE TRIGGER content_reports_protection_open
  AFTER INSERT OR UPDATE ON core.content_reports
  FOR EACH ROW WHEN (NEW.status='upheld')
  EXECUTE FUNCTION core.content_protection_case_open();

-- Worker sweep: no actor, no audit/outbox (audit_events.actor_id references a
-- membership and there is no runtime worker membership). At most fifty pending
-- cases per call; concurrent sweeps skip locked rows and the state predicate
-- keeps every update idempotent.
CREATE FUNCTION core.content_protection_sweep() RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,core AS $$
DECLARE
  moved integer;
BEGIN
  WITH due AS (
    SELECT c.school_id,c.id FROM core.content_protection_cases c
    WHERE c.state='pending' AND c.due_at<=clock_timestamp()
    ORDER BY c.due_at,c.school_id,c.id
    LIMIT 50
    FOR UPDATE SKIP LOCKED
  )
  UPDATE core.content_protection_cases
    SET state='overdue',version=version+1,updated_at=clock_timestamp()
    FROM due
    WHERE content_protection_cases.school_id=due.school_id
      AND content_protection_cases.id=due.id
      AND content_protection_cases.state='pending';
  GET DIAGNOSTICS moved = ROW_COUNT;
  RETURN moved;
END $$;

-- Read model: case fields plus notice title, class name and reviewer name.
-- The same visibility predicate as the table policy is re-judged here so the
-- SECURITY DEFINER bypass cannot widen it. can_review follows the documented
-- affordance: a current class teacher or school administrator on an open case.
CREATE FUNCTION core.content_protection_context(s uuid,n uuid DEFAULT NULL)
RETURNS TABLE (id uuid,notice_id uuid,notice_title text,class_name text,strike_count integer,
  state text,due_at timestamptz,reviewed_by_name text,reviewed_at timestamptz,note text,
  version integer,created_at timestamptz,updated_at timestamptz,can_review boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,core AS $$
  SELECT c.id,c.notice_id,nt.title,cl.name,c.strike_count,c.state,c.due_at,rv.display_name,
    c.reviewed_at,c.note,c.version,c.created_at,c.updated_at,
    c.state IN ('pending','overdue','locked')
  FROM core.content_protection_cases c
  JOIN core.notifications nt ON nt.school_id=c.school_id AND nt.id=c.notice_id
  JOIN core.classes cl ON cl.school_id=nt.school_id AND cl.id=nt.class_id
  LEFT JOIN core.memberships rv ON rv.school_id=c.school_id AND rv.user_id=c.reviewed_by
  WHERE c.school_id=s AND (n IS NULL OR c.id=n)
    AND core.in_tenant(s) AND core.valid_member(s,core.actor())
    AND (core.teaches(s,nt.class_id) OR core.valid_member(s,core.actor(),'school_admin'))
  ORDER BY c.due_at,c.id
$$;

-- One review command for keep/restore. Keep leaves the notice hidden; restore
-- clears notices.hidden, and is refused once the case is locked or has reached
-- the strike limit. Keep stays available on a locked case so the documented
-- manual retention review can close it. 42501 is the uniform invisible result,
-- P0001 a state/version conflict, 22023 a request-shape error.
CREATE FUNCTION core.content_protection_review(s uuid,c uuid,expected integer,data jsonb,request uuid,event text)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,core AS $$
DECLARE
  case_row core.content_protection_cases%ROWTYPE;
  notice_class uuid;
  decision_text text;
  note_text text;
  event_name text;
  next_state text;
BEGIN
  IF request IS NULL OR data IS NULL OR jsonb_typeof(data)<>'object'
    OR expected IS NULL OR expected<1
    OR (SELECT count(*) FROM jsonb_object_keys(data))<>2 THEN
    RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid content protection review';
  END IF;
  decision_text := data->>'decision';
  note_text := btrim(data->>'note');
  IF decision_text IS NULL OR decision_text NOT IN ('keep','restore') OR note_text IS NULL
    OR length(note_text) NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid content protection review';
  END IF;
  event_name := CASE decision_text WHEN 'keep' THEN 'content.protection_kept'
    ELSE 'content.protection_restored' END;
  IF event IS DISTINCT FROM event_name THEN
    RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid content protection review';
  END IF;
  IF NOT coalesce(core.in_tenant(s) AND core.valid_member(s,core.actor()),false) THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Content protection case unavailable';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('stsf:school:'||s::text,0));
  IF NOT coalesce(core.valid_member(s,core.actor()),false) THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Content protection case unavailable';
  END IF;
  SELECT * INTO case_row FROM core.content_protection_cases WHERE school_id=s AND id=c FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Content protection case unavailable';
  END IF;
  SELECT nt.class_id INTO notice_class FROM core.notifications nt
    WHERE nt.school_id=s AND nt.id=case_row.notice_id;
  IF notice_class IS NULL OR NOT (core.teaches(s,notice_class)
    OR core.valid_member(s,core.actor(),'school_admin')) THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Content protection case unavailable';
  END IF;
  IF case_row.state NOT IN ('pending','overdue','locked') OR expected IS DISTINCT FROM case_row.version THEN
    RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Content protection case conflict';
  END IF;
  IF decision_text='restore' AND (case_row.state='locked' OR case_row.strike_count>=3) THEN
    RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Content protection case conflict';
  END IF;
  next_state := CASE decision_text WHEN 'keep' THEN 'kept' ELSE 'restored' END;
  UPDATE core.content_protection_cases
    SET state=next_state,reviewed_by=core.actor(),reviewed_at=clock_timestamp(),note=note_text,
      version=version+1,updated_at=clock_timestamp()
    WHERE school_id=s AND id=c AND version=expected;
  IF decision_text='restore' THEN
    UPDATE core.notifications SET hidden=false WHERE school_id=s AND id=case_row.notice_id;
  END IF;
  INSERT INTO core.audit_events(school_id,id,actor_id,action,aggregate_id,aggregate_version,request_id)
    VALUES (s,gen_random_uuid(),core.actor(),event_name,c,expected+1,request);
  INSERT INTO core.outbox(school_id,id,actor_id,event_type,aggregate_id,aggregate_version,payload)
    VALUES (s,gen_random_uuid(),core.actor(),event_name,c,expected+1,
      jsonb_build_object('noticeId',case_row.notice_id,'strikeCount',case_row.strike_count,
        'state',next_state,'policyVersion','synthetic-content-protection-v1'));
  RETURN expected+1;
END $$;

REVOKE ALL ON FUNCTION core.content_protection_case_open(),
  core.content_protection_context(uuid,uuid),
  core.content_protection_review(uuid,uuid,integer,jsonb,uuid,text)
  FROM PUBLIC,stsf_app,stsf_worker;
REVOKE ALL ON FUNCTION core.content_protection_sweep() FROM PUBLIC,stsf_app;

GRANT EXECUTE ON FUNCTION core.content_protection_context(uuid,uuid),
  core.content_protection_review(uuid,uuid,integer,jsonb,uuid,text) TO stsf_app;
GRANT EXECUTE ON FUNCTION core.content_protection_sweep() TO stsf_worker;