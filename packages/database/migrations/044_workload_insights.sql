-- Innovation + FR-15: class-level workload insight aggregates, a negotiation
-- reference budget and a double-reviewed homework conflict day review.
--
-- Nothing here enforces, adjusts or blocks homework. The budget is an explicitly
-- labelled negotiation reference, the review needs a second current teacher of
-- the same class, and the read function returns class-level aggregates only
-- (no student ids or names). Classes with fewer than five active students are
-- suppressed down to a count, so small cohorts cannot be re-identified.

CREATE TABLE core.workload_budgets (
  school_id uuid NOT NULL,
  class_id uuid NOT NULL,
  weekly_minutes integer NOT NULL CHECK (weekly_minutes BETWEEN 60 AND 6000),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  updated_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (school_id,class_id),
  FOREIGN KEY (school_id,class_id) REFERENCES core.classes(school_id,id),
  FOREIGN KEY (school_id,updated_by) REFERENCES core.memberships(school_id,user_id)
);

CREATE TABLE core.workload_conflict_reviews (
  school_id uuid NOT NULL,
  id uuid NOT NULL,
  class_id uuid NOT NULL,
  conflict_date date NOT NULL,
  opened_by uuid NOT NULL,
  opened_note text NOT NULL CHECK (length(btrim(opened_note)) BETWEEN 1 AND 500),
  confirmed_by uuid,
  confirmed_at timestamptz,
  state text NOT NULL DEFAULT 'open' CHECK (state IN ('open','confirmed')),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (school_id,id),
  UNIQUE (school_id,class_id,conflict_date),
  FOREIGN KEY (school_id,class_id) REFERENCES core.classes(school_id,id),
  FOREIGN KEY (school_id,opened_by) REFERENCES core.memberships(school_id,user_id),
  FOREIGN KEY (school_id,confirmed_by) REFERENCES core.memberships(school_id,user_id),
  -- An open review has no confirmer evidence; a confirmed one always has both
  -- the second teacher and the confirmation time.
  CHECK (state <> 'open' OR (confirmed_by IS NULL AND confirmed_at IS NULL)),
  CHECK (state <> 'confirmed' OR (confirmed_by IS NOT NULL AND confirmed_at IS NOT NULL)),
  CHECK (confirmed_by IS NULL OR confirmed_by <> opened_by)
);
CREATE INDEX workload_conflict_reviews_class_date ON core.workload_conflict_reviews(school_id,class_id,conflict_date);

ALTER TABLE core.workload_budgets ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.workload_budgets FORCE ROW LEVEL SECURITY;
ALTER TABLE core.workload_conflict_reviews ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.workload_conflict_reviews FORCE ROW LEVEL SECURITY;
REVOKE ALL ON core.workload_budgets,core.workload_conflict_reviews FROM PUBLIC,stsf_app,stsf_worker;

-- A current teacher of the class (capability, so grade leads and school
-- administrators included by core.teaches) or a school administrator reads.
CREATE POLICY workload_budgets_read ON core.workload_budgets FOR SELECT TO stsf_app
  USING (core.in_tenant(school_id) AND core.valid_member(school_id,core.actor())
    AND (core.teaches(school_id,class_id) OR core.school_admin(school_id)));
CREATE POLICY workload_conflict_reviews_read ON core.workload_conflict_reviews FOR SELECT TO stsf_app
  USING (core.in_tenant(school_id) AND core.valid_member(school_id,core.actor())
    AND (core.teaches(school_id,class_id) OR core.school_admin(school_id)));
GRANT SELECT ON core.workload_budgets,core.workload_conflict_reviews TO stsf_app;

-- The single write path for a class budget. Only a current teacher of the
-- class writes; the expected version serializes after the school advisory
-- lock, 0 creates, and an identical value is a no-op replay. Audit/outbox carry
-- ids, minutes and version only. This is a negotiation reference, never an
-- automatic limit.
CREATE FUNCTION core.workload_budget_command(s uuid,target_class uuid,expected integer,minutes integer,request uuid,event text) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,core AS $$
DECLARE
  b core.workload_budgets%ROWTYPE;
  actor_id uuid := core.actor();
BEGIN
  IF NOT coalesce(core.in_tenant(s) AND core.valid_member(s,actor_id,'teacher'),false) THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Workload budget unavailable';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('stsf:school:'||s::text,0));
  IF NOT coalesce(core.valid_member(s,actor_id,'teacher'),false) THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Workload budget unavailable';
  END IF;
  IF request IS NULL OR event IS DISTINCT FROM 'workload.budget_updated'
    OR expected IS NULL OR expected < 0 OR expected > 2147483646
    OR minutes IS NULL OR minutes < 60 OR minutes > 6000 THEN
    RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid workload budget input';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM core.classes cl WHERE cl.school_id=s AND cl.id=target_class)
    OR NOT core.teaches(s,target_class) THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Workload budget unavailable';
  END IF;
  SELECT * INTO b FROM core.workload_budgets WHERE school_id=s AND class_id=target_class FOR UPDATE;
  IF FOUND THEN
    IF expected IS DISTINCT FROM b.version THEN
      RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Workload budget conflict';
    END IF;
    -- Same value at the current version is an idempotent replay: no new
    -- version and no duplicate audit/outbox event.
    IF b.weekly_minutes = minutes THEN
      RETURN b.version;
    END IF;
    UPDATE core.workload_budgets SET weekly_minutes=minutes,updated_by=actor_id,
      version=b.version+1,updated_at=clock_timestamp()
      WHERE school_id=s AND class_id=target_class
      RETURNING version INTO b.version;
    INSERT INTO core.audit_events(school_id,id,actor_id,action,aggregate_id,aggregate_version,request_id)
      VALUES (s,gen_random_uuid(),actor_id,event,target_class,b.version,request);
    INSERT INTO core.outbox(school_id,id,actor_id,event_type,aggregate_id,aggregate_version,payload)
      VALUES (s,gen_random_uuid(),actor_id,event,target_class,b.version,
        jsonb_build_object('classId',target_class,'weeklyMinutes',minutes,'version',b.version));
    RETURN b.version;
  END IF;
  IF expected IS DISTINCT FROM 0 THEN
    RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Workload budget conflict';
  END IF;
  INSERT INTO core.workload_budgets(school_id,class_id,weekly_minutes,updated_by)
    VALUES (s,target_class,minutes,actor_id)
    RETURNING version INTO b.version;
  INSERT INTO core.audit_events(school_id,id,actor_id,action,aggregate_id,aggregate_version,request_id)
    VALUES (s,gen_random_uuid(),actor_id,event,target_class,b.version,request);
  INSERT INTO core.outbox(school_id,id,actor_id,event_type,aggregate_id,aggregate_version,payload)
    VALUES (s,gen_random_uuid(),actor_id,event,target_class,b.version,
      jsonb_build_object('classId',target_class,'weeklyMinutes',minutes,'version',b.version));
  RETURN b.version;
END $$;

-- One command for opening and confirming a conflict-day review. Opening is
-- idempotent for the same teacher/date/note; confirming requires a different
-- current teacher of the same class (double review), the open state and the
-- expected version. No delete path exists.
CREATE FUNCTION core.workload_conflict_review_command(s uuid,target uuid,op text,expected integer,data jsonb,request uuid,event text) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,core AS $$
DECLARE
  r core.workload_conflict_reviews%ROWTYPE;
  actor_id uuid := core.actor();
  v_class uuid;
  v_date date;
  v_note text;
  v_confirm_note text;
BEGIN
  IF NOT coalesce(core.in_tenant(s) AND core.valid_member(s,actor_id,'teacher'),false) THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Workload conflict review unavailable';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('stsf:school:'||s::text,0));
  IF NOT coalesce(core.valid_member(s,actor_id,'teacher'),false) THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Workload conflict review unavailable';
  END IF;
  IF request IS NULL OR data IS NULL OR jsonb_typeof(data)<>'object'
    OR op IS NULL OR op NOT IN ('open','confirm')
    OR event IS DISTINCT FROM (CASE op WHEN 'open' THEN 'workload.conflict_opened'
      WHEN 'confirm' THEN 'workload.conflict_confirmed' END) THEN
    RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid workload conflict review input';
  END IF;
  IF op='open' THEN
    IF expected IS DISTINCT FROM 0 OR data->>'classId' IS NULL OR data->>'conflictDate' IS NULL THEN
      RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid workload conflict review input';
    END IF;
    v_class := (data->>'classId')::uuid;
    IF data->>'conflictDate' !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' THEN
      RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid workload conflict review input';
    END IF;
    v_date := (data->>'conflictDate')::date;
    v_note := btrim(coalesce(data->>'note',''));
    IF v_note='' OR length(v_note)>500 THEN
      RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid workload conflict review input';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM core.classes cl WHERE cl.school_id=s AND cl.id=v_class)
      OR NOT core.teaches(s,v_class) THEN
      RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Workload conflict review unavailable';
    END IF;
    SELECT * INTO r FROM core.workload_conflict_reviews
      WHERE school_id=s AND class_id=v_class AND conflict_date=v_date;
    IF FOUND THEN
      IF r.state='open' AND r.opened_by=actor_id AND r.opened_note=v_note THEN
        RETURN r.version;
      END IF;
      RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Workload conflict review conflict';
    END IF;
    INSERT INTO core.workload_conflict_reviews(school_id,id,class_id,conflict_date,opened_by,opened_note,state,version)
      VALUES (s,target,v_class,v_date,actor_id,v_note,'open',1);
    INSERT INTO core.audit_events(school_id,id,actor_id,action,aggregate_id,aggregate_version,request_id)
      VALUES (s,gen_random_uuid(),actor_id,event,target,1,request);
    INSERT INTO core.outbox(school_id,id,actor_id,event_type,aggregate_id,aggregate_version,payload)
      VALUES (s,gen_random_uuid(),actor_id,event,target,1,
        jsonb_build_object('reviewId',target,'classId',v_class,'conflictDate',to_char(v_date,'YYYY-MM-DD'),'state','open','version',1));
    RETURN 1;
  END IF;
  -- confirm
  SELECT * INTO r FROM core.workload_conflict_reviews WHERE school_id=s AND id=target FOR UPDATE;
  IF NOT FOUND OR NOT core.teaches(s,r.class_id) THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Workload conflict review unavailable';
  END IF;
  -- Double review: the opener can never confirm their own review.
  IF r.opened_by=actor_id THEN
    RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Workload conflict review conflict';
  END IF;
  IF r.state<>'open' OR expected IS DISTINCT FROM r.version THEN
    RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Workload conflict review conflict';
  END IF;
  IF data ? 'note' AND data->>'note' IS NOT NULL THEN
    v_confirm_note := btrim(data->>'note');
    IF v_confirm_note='' OR length(v_confirm_note)>500 THEN
      RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid workload conflict review input';
    END IF;
  END IF;
  UPDATE core.workload_conflict_reviews
    SET state='confirmed',confirmed_by=actor_id,confirmed_at=clock_timestamp(),
      version=r.version+1,updated_at=clock_timestamp()
    WHERE school_id=s AND id=target
    RETURNING version INTO r.version;
  INSERT INTO core.audit_events(school_id,id,actor_id,action,aggregate_id,aggregate_version,request_id)
    VALUES (s,gen_random_uuid(),actor_id,event,target,r.version,request);
  INSERT INTO core.outbox(school_id,id,actor_id,event_type,aggregate_id,aggregate_version,payload)
    VALUES (s,gen_random_uuid(),actor_id,event,target,r.version,
      jsonb_build_object('reviewId',target,'classId',r.class_id,'state','confirmed','version',r.version));
  RETURN r.version;
END $$;

-- Class-level aggregates only. The window starts on the current Asia/Shanghai
-- date and spans window_days whole days; published homework is apportioned to
-- its due dates with the same deterministic integer split as the workload
-- summary (each full day floor, earliest remainder days +1). A conflict day is
-- a (class,date) whose lower-bound minutes exceed 120. Classes with fewer than
-- five active students contribute only to suppressedClassCount.
CREATE FUNCTION core.workload_insights(s uuid,window_days integer) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,core AS $$
DECLARE
  v_start date;
  v_end date;
  result jsonb;
BEGIN
  IF NOT coalesce(core.in_tenant(s) AND core.valid_member(s,core.actor(),'teacher'),false) THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Workload insights unavailable';
  END IF;
  IF window_days IS NULL OR window_days NOT IN (7,14,30) THEN
    RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid workload insight window';
  END IF;
  v_start := (now() AT TIME ZONE 'Asia/Shanghai')::date;
  v_end := v_start + (window_days - 1);
  WITH visible AS (
    SELECT c.id,c.name FROM core.classes c
    WHERE c.school_id=s AND core.teaches(s,c.id)
  ), cohort AS (
    SELECT v.id,v.name,
      (SELECT count(*)::int FROM core.students st
        WHERE st.school_id=s AND st.class_id=v.id AND st.active) AS students
    FROM visible v
  ), eligible AS (
    SELECT * FROM cohort WHERE students>=5
  ), assignments AS (
    SELECT a.id,a.class_id,a.subject,a.minutes_min,a.minutes_max,a.due_from,
      (a.due_to - a.due_from + 1) AS span
    FROM core.homework_assignments a
    JOIN eligible e ON e.id=a.class_id
    WHERE a.school_id=s AND a.status='published'
      AND a.due_to>=v_start AND a.due_from<=v_end
  ), daily AS (
    SELECT a.class_id,g.day::date AS day,
      a.minutes_min / a.span
        + CASE WHEN (g.day::date - a.due_from) < (a.minutes_min % a.span) THEN 1 ELSE 0 END AS minutes_min,
      a.minutes_max / a.span
        + CASE WHEN (g.day::date - a.due_from) < (a.minutes_max % a.span) THEN 1 ELSE 0 END AS minutes_max
    FROM assignments a
    -- Bound the series to the window intersection so a wide due range cannot
    -- expand the computation; shares still use the assignment's full span.
    CROSS JOIN LATERAL generate_series(greatest(a.due_from,v_start)::timestamp,
      least(a.due_to,v_end)::timestamp,interval '1 day') AS g(day)
    WHERE g.day::date BETWEEN v_start AND v_end
  ), class_days AS (
    SELECT class_id,day,sum(minutes_min)::int AS minutes_min,sum(minutes_max)::int AS minutes_max
    FROM daily GROUP BY class_id,day
  ), per_class AS (
    SELECT e.id,e.name,e.students,
      (SELECT count(*)::int FROM assignments a WHERE a.class_id=e.id) AS assignment_count,
      (SELECT count(DISTINCT a.subject)::int FROM assignments a WHERE a.class_id=e.id) AS subject_count,
      coalesce((SELECT sum(cd.minutes_min)::int FROM class_days cd WHERE cd.class_id=e.id),0) AS minutes_min_sum,
      coalesce((SELECT sum(cd.minutes_max)::int FROM class_days cd WHERE cd.class_id=e.id),0) AS minutes_max_sum,
      (SELECT count(*)::int FROM class_days cd WHERE cd.class_id=e.id AND cd.minutes_min>120) AS conflict_day_count
    FROM eligible e
  )
  SELECT jsonb_build_object(
    'policyVersion','synthetic-workload-insights-v1',
    'timezone','Asia/Shanghai',
    'thresholdMinutes',120,
    'windowDays',window_days,
    'windowStart',to_char(v_start,'YYYY-MM-DD'),
    'windowEnd',to_char(v_end,'YYYY-MM-DD'),
    'classes',coalesce((SELECT jsonb_agg(jsonb_build_object(
      'classId',p.id,'className',p.name,'studentCount',p.students,
      'assignmentCount',p.assignment_count,'subjectCount',p.subject_count,
      'minutesMinSum',p.minutes_min_sum,'minutesMaxSum',p.minutes_max_sum,
      'minutesMinAvgPerDay',round(p.minutes_min_sum::numeric/window_days,1),
      'minutesMaxAvgPerDay',round(p.minutes_max_sum::numeric/window_days,1),
      'conflictDayCount',p.conflict_day_count) ORDER BY p.name,p.id)
      FROM per_class p),'[]'::jsonb),
    'suppressedClassCount',(SELECT count(*)::int FROM cohort WHERE students<5)
  ) INTO result;
  RETURN result;
END $$;

REVOKE ALL ON FUNCTION core.workload_budget_command(uuid,uuid,integer,integer,uuid,text),
  core.workload_conflict_review_command(uuid,uuid,text,integer,jsonb,uuid,text),
  core.workload_insights(uuid,integer)
  FROM PUBLIC,stsf_app,stsf_worker;
GRANT EXECUTE ON FUNCTION core.workload_budget_command(uuid,uuid,integer,integer,uuid,text),
  core.workload_conflict_review_command(uuid,uuid,text,integer,jsonb,uuid,text),
  core.workload_insights(uuid,integer)
  TO stsf_app;