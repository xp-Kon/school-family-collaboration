-- IN-03 受限的学生支持计划（普通域）。Runtime has SELECT only on these tables.
-- All mutations pass through the tenant/actor-bound command below; its school
-- lock also protects hidden rows. Facts (observations) and interpretations are
-- separate tables; no composite score/label/personality column exists anywhere.
CREATE TABLE core.support_plans (
  school_id uuid NOT NULL,
  id uuid NOT NULL,
  student_id uuid NOT NULL,
  owner_id uuid NOT NULL,
  goal text NOT NULL CHECK (length(btrim(goal)) BETWEEN 1 AND 500),
  student_participation text NOT NULL CHECK (length(btrim(student_participation)) BETWEEN 1 AND 1000),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','closed')),
  follows_plan_id uuid,
  version integer NOT NULL DEFAULT 1 CHECK (version>0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (school_id,id),
  FOREIGN KEY (school_id,student_id) REFERENCES core.students(school_id,id),
  FOREIGN KEY (school_id,owner_id) REFERENCES core.memberships(school_id,user_id),
  FOREIGN KEY (school_id,follows_plan_id) REFERENCES core.support_plans(school_id,id),
  CHECK (follows_plan_id IS NULL OR follows_plan_id<>id)
);
CREATE INDEX support_plans_student ON core.support_plans(school_id,student_id,status);
CREATE TABLE core.support_actions (
  school_id uuid NOT NULL,
  id uuid NOT NULL,
  plan_id uuid NOT NULL,
  source text NOT NULL CHECK (source IN ('school_duty','family_voluntary','student_initiated')),
  description text NOT NULL CHECK (length(btrim(description)) BETWEEN 1 AND 1000),
  owner_id uuid NOT NULL,
  review_at timestamptz NOT NULL CHECK (isfinite(review_at)),
  success_criterion text NOT NULL CHECK (length(btrim(success_criterion)) BETWEEN 1 AND 500),
  student_voice text CHECK (length(student_voice) BETWEEN 1 AND 1000),
  status text NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed','accepted','declined')),
  response_note text CHECK (length(response_note)<=1000),
  responded_at timestamptz,
  proposed_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (school_id,id),
  UNIQUE (school_id,plan_id,id),
  FOREIGN KEY (school_id,plan_id) REFERENCES core.support_plans(school_id,id),
  FOREIGN KEY (school_id,owner_id) REFERENCES core.memberships(school_id,user_id),
  FOREIGN KEY (school_id,proposed_by) REFERENCES core.memberships(school_id,user_id),
  -- 学生自发行动必须保存学生本人的适龄表达；其他来源不得代替学生陈述。
  CHECK ((source='student_initiated') = (student_voice IS NOT NULL)),
  CHECK ((status='proposed' AND response_note IS NULL AND responded_at IS NULL)
    OR (status<>'proposed' AND response_note IS NOT NULL AND responded_at IS NOT NULL))
);
CREATE INDEX support_actions_plan ON core.support_actions(school_id,plan_id,created_at,id);
CREATE INDEX support_actions_owner ON core.support_actions(school_id,owner_id,plan_id);
CREATE TABLE core.support_observations (
  school_id uuid NOT NULL,
  id uuid NOT NULL,
  plan_id uuid NOT NULL,
  text text NOT NULL CHECK (length(btrim(text)) BETWEEN 1 AND 1000),
  source text NOT NULL CHECK (length(btrim(source)) BETWEEN 1 AND 500),
  occurred_at timestamptz NOT NULL CHECK (isfinite(occurred_at)),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp() CHECK (isfinite(recorded_at)),
  verification text NOT NULL DEFAULT 'unverified' CHECK (verification IN ('unverified','verified')),
  recorded_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (school_id,id),
  FOREIGN KEY (school_id,plan_id) REFERENCES core.support_plans(school_id,id),
  FOREIGN KEY (school_id,recorded_by) REFERENCES core.memberships(school_id,user_id)
);
CREATE INDEX support_observations_plan ON core.support_observations(school_id,plan_id,created_at,id);
CREATE TABLE core.support_interpretations (
  school_id uuid NOT NULL,
  id uuid NOT NULL,
  plan_id uuid NOT NULL,
  text text NOT NULL CHECK (length(btrim(text)) BETWEEN 1 AND 1000),
  author_id uuid NOT NULL,
  basis text NOT NULL CHECK (length(btrim(basis)) BETWEEN 1 AND 1000),
  basis_observation_ids uuid[] CHECK (basis_observation_ids IS NULL OR cardinality(basis_observation_ids) BETWEEN 1 AND 10),
  uncertainty text NOT NULL CHECK (length(btrim(uncertainty)) BETWEEN 1 AND 500),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (school_id,id),
  FOREIGN KEY (school_id,plan_id) REFERENCES core.support_plans(school_id,id),
  FOREIGN KEY (school_id,author_id) REFERENCES core.memberships(school_id,user_id)
);
CREATE INDEX support_interpretations_plan ON core.support_interpretations(school_id,plan_id,created_at,id);
CREATE TABLE core.support_reviews (
  school_id uuid NOT NULL,
  id uuid NOT NULL,
  plan_id uuid NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('no_improvement','insufficient_information','needs_adjustment','effective_completed')),
  text text NOT NULL CHECK (length(btrim(text)) BETWEEN 1 AND 1000),
  reviewer_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (school_id,id),
  FOREIGN KEY (school_id,plan_id) REFERENCES core.support_plans(school_id,id),
  FOREIGN KEY (school_id,reviewer_id) REFERENCES core.memberships(school_id,user_id)
);
CREATE INDEX support_reviews_plan ON core.support_reviews(school_id,plan_id,created_at,id);

CREATE FUNCTION core.visible_support_plan(s uuid,n uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,core AS $$
  SELECT core.in_tenant(s) AND EXISTS (SELECT 1 FROM core.support_plans p
    JOIN core.students st ON st.school_id=p.school_id AND st.id=p.student_id
    WHERE p.school_id=s AND p.id=n AND st.active
      AND (core.teaches(s,st.class_id) OR core.linked(s,p.student_id,core.actor())))
$$;
-- Only context for an already authorized plan is returned. This does not
-- broaden class/member policies when a participant loses access.
CREATE FUNCTION core.support_plan_context(s uuid,n uuid)
RETURNS TABLE (student_id uuid,student_name text,class_id uuid,class_name text,owner_name text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,core AS $$
  SELECT p.student_id,st.name,st.class_id,c.name,o.display_name
    FROM core.support_plans p
    JOIN core.students st ON st.school_id=p.school_id AND st.id=p.student_id
    JOIN core.classes c ON c.school_id=st.school_id AND c.id=st.class_id
    JOIN core.memberships o ON o.school_id=p.school_id AND o.user_id=p.owner_id
    WHERE p.school_id=s AND p.id=n AND core.visible_support_plan(s,n)
$$;

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['support_plans','support_actions','support_observations','support_interpretations','support_reviews'] LOOP
    EXECUTE format('ALTER TABLE core.%I ENABLE ROW LEVEL SECURITY',t);
    EXECUTE format('ALTER TABLE core.%I FORCE ROW LEVEL SECURITY',t);
    EXECUTE format('REVOKE ALL ON core.%I FROM PUBLIC,stsf_app,stsf_worker',t);
  END LOOP;
END $$;
-- The visible_support_plan helper above stays private to definer-owned
-- functions; the runtime role never receives EXECUTE on it (the RLS catalog
-- regression asserts this). Policies therefore inline the same predicates
-- instead of calling the helper, so stsf_app row reads still work.
CREATE POLICY support_plans_read ON core.support_plans FOR SELECT TO stsf_app
  USING (core.in_tenant(school_id) AND core.valid_member(school_id,core.actor())
    AND EXISTS (SELECT 1 FROM core.students st WHERE st.school_id=support_plans.school_id
      AND st.id=support_plans.student_id AND st.active
      AND (core.teaches(support_plans.school_id,st.class_id)
        OR core.linked(support_plans.school_id,support_plans.student_id,core.actor()))));
CREATE POLICY support_actions_read ON core.support_actions FOR SELECT TO stsf_app
  USING (core.in_tenant(school_id) AND core.valid_member(school_id,core.actor())
    AND EXISTS (SELECT 1 FROM core.support_plans p JOIN core.students st
      ON st.school_id=p.school_id AND st.id=p.student_id
      WHERE p.school_id=support_actions.school_id AND p.id=support_actions.plan_id AND st.active
        AND (core.teaches(support_actions.school_id,st.class_id)
          OR core.linked(support_actions.school_id,p.student_id,core.actor()))));
CREATE POLICY support_observations_read ON core.support_observations FOR SELECT TO stsf_app
  USING (core.in_tenant(school_id) AND core.valid_member(school_id,core.actor())
    AND EXISTS (SELECT 1 FROM core.support_plans p JOIN core.students st
      ON st.school_id=p.school_id AND st.id=p.student_id
      WHERE p.school_id=support_observations.school_id AND p.id=support_observations.plan_id AND st.active
        AND (core.teaches(support_observations.school_id,st.class_id)
          OR core.linked(support_observations.school_id,p.student_id,core.actor()))));
CREATE POLICY support_interpretations_read ON core.support_interpretations FOR SELECT TO stsf_app
  USING (core.in_tenant(school_id) AND core.valid_member(school_id,core.actor())
    AND EXISTS (SELECT 1 FROM core.support_plans p JOIN core.students st
      ON st.school_id=p.school_id AND st.id=p.student_id
      WHERE p.school_id=support_interpretations.school_id AND p.id=support_interpretations.plan_id AND st.active
        AND (core.teaches(support_interpretations.school_id,st.class_id)
          OR core.linked(support_interpretations.school_id,p.student_id,core.actor()))));
CREATE POLICY support_reviews_read ON core.support_reviews FOR SELECT TO stsf_app
  USING (core.in_tenant(school_id) AND core.valid_member(school_id,core.actor())
    AND EXISTS (SELECT 1 FROM core.support_plans p JOIN core.students st
      ON st.school_id=p.school_id AND st.id=p.student_id
      WHERE p.school_id=support_reviews.school_id AND p.id=support_reviews.plan_id AND st.active
        AND (core.teaches(support_reviews.school_id,st.class_id)
          OR core.linked(support_reviews.school_id,p.student_id,core.actor()))));

-- Private helpers: neither runtime role may invoke these directly.
CREATE FUNCTION core.support_time(value text) RETURNS timestamptz
LANGUAGE plpgsql SET search_path=pg_catalog,core AS $$
BEGIN
  IF value IS NULL OR value !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](\.[0-9]+)?(Z|[+-]([01][0-9]|2[0-3]):?[0-5][0-9])$' THEN
    RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid support input';
  END IF;
  RETURN value::timestamptz;
END $$;
CREATE FUNCTION core.support_emit(s uuid,n uuid,v integer,event text,request uuid) RETURNS void
LANGUAGE plpgsql SET search_path=pg_catalog,core AS $$
BEGIN
  INSERT INTO core.audit_events(school_id,id,actor_id,action,aggregate_id,aggregate_version,request_id)
    VALUES (s,gen_random_uuid(),core.actor(),event,n,v,request);
  INSERT INTO core.outbox(school_id,id,actor_id,event_type,aggregate_id,aggregate_version,payload)
    VALUES (s,gen_random_uuid(),core.actor(),event,n,v,'{}'::jsonb);
END $$;

-- No caller-supplied participant/owner is trusted. Every command takes the same
-- advisory lock as tenantTransaction, including direct runtime SQL invocations.
-- The function is the only write grant: source/owner matrices, confirmation,
-- review conclusions and the action/observation/interpretation caps live here.
CREATE FUNCTION core.support_command(s uuid,op text,target uuid,expected integer,data jsonb,request uuid,event text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,core AS $$
DECLARE
  p core.support_plans%ROWTYPE;
  act core.support_actions%ROWTYPE;
  result_id uuid;
  result_version integer;
  class_value uuid;
  student_value uuid;
  owner_value uuid;
  owner_role text;
  actor_role text;
  follows_value uuid;
  source_value text;
  basis_ids uuid[];
  basis_id uuid;
  outcome_value text;
  expected_event text;
BEGIN
  IF NOT coalesce(core.in_tenant(s) AND core.valid_member(s,core.actor()),false) THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Support object unavailable';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('stsf:school:'||s::text,0));
  -- Recheck after waiting for authorization-changing transactions.
  IF NOT coalesce(core.valid_member(s,core.actor()),false) THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Support object unavailable';
  END IF;
  expected_event := CASE op WHEN 'create_plan' THEN 'support.plan_created' WHEN 'action' THEN 'support.action_proposed'
    WHEN 'respond' THEN 'support.action_responded' WHEN 'observe' THEN 'support.observation_added'
    WHEN 'interpret' THEN 'support.interpretation_added' WHEN 'review' THEN 'support.reviewed' END;
  IF expected_event IS NULL OR event IS DISTINCT FROM expected_event OR request IS NULL OR data IS NULL OR jsonb_typeof(data)<>'object' THEN
    RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid support input';
  END IF;
  SELECT role INTO actor_role FROM core.memberships WHERE school_id=s AND user_id=core.actor();
  IF op='create_plan' THEN
    student_value := (data->>'studentId')::uuid;
    SELECT st.class_id INTO class_value FROM core.students st WHERE st.school_id=s AND st.id=student_value AND st.active;
    IF class_value IS NULL OR NOT coalesce(core.teaches(s,class_value),false) THEN
      RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Support object unavailable';
    END IF;
    IF data ? 'followsPlanId' THEN
      follows_value := (data->>'followsPlanId')::uuid;
      IF NOT EXISTS (SELECT 1 FROM core.support_plans fp WHERE fp.school_id=s AND fp.id=follows_value
        AND fp.student_id=student_value AND core.visible_support_plan(s,follows_value)) THEN
        RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Support object unavailable';
      END IF;
    END IF;
    result_id := gen_random_uuid(); result_version := 1;
    INSERT INTO core.support_plans(school_id,id,student_id,owner_id,goal,student_participation,follows_plan_id)
      VALUES (s,result_id,student_value,core.actor(),data->>'goal',data->>'studentParticipation',follows_value);
    PERFORM core.support_emit(s,result_id,result_version,event,request);
    RETURN result_id;
  END IF;
  SELECT * INTO p FROM core.support_plans WHERE school_id=s AND id=target FOR UPDATE;
  IF NOT FOUND OR NOT coalesce(core.visible_support_plan(s,target),false) THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Support object unavailable';
  END IF;
  IF expected IS DISTINCT FROM p.version OR p.status<>'active' THEN
    RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Support conflict';
  END IF;
  SELECT st.class_id INTO class_value FROM core.students st WHERE st.school_id=s AND st.id=p.student_id AND st.active;
  IF class_value IS NULL THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Support object unavailable';
  END IF;
  result_id := target; result_version := p.version+1;
  IF op='action' THEN
    source_value := data->>'source';
    owner_value := (data->>'ownerId')::uuid;
    SELECT role INTO owner_role FROM core.memberships WHERE school_id=s AND user_id=owner_value;
    IF source_value NOT IN ('school_duty','family_voluntary','student_initiated') THEN
      RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid support input';
    END IF;
    IF owner_role IS NULL THEN
      RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Support object unavailable';
    END IF;
    -- 学校职责只能由当前任教该班的教师负责；把学校职责标为家庭自愿、或由
    -- 学校工作人员承担"家庭自愿"行动，都是被禁止的转移，输入即拒绝。
    IF source_value='school_duty' THEN
      IF owner_role<>'teacher' OR NOT EXISTS (SELECT 1 FROM core.teaching_assignments t
        WHERE t.school_id=s AND t.teacher_id=owner_value AND t.class_id=class_value AND t.active
        AND t.valid_from<=statement_timestamp() AND (t.valid_to IS NULL OR t.valid_to>statement_timestamp())) THEN
        RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid support input';
      END IF;
    ELSIF source_value='family_voluntary' THEN
      IF owner_role<>'guardian' OR NOT coalesce(core.linked(s,p.student_id,owner_value),false) THEN
        RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid support input';
      END IF;
    ELSE
      IF length(btrim(coalesce(data->>'studentVoice',''))) BETWEEN 1 AND 1000 THEN
        NULL; -- student_voice presence is enforced by the table CHECK.
      ELSE
        RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid support input';
      END IF;
      IF NOT ((owner_role='teacher' AND EXISTS (SELECT 1 FROM core.teaching_assignments t
          WHERE t.school_id=s AND t.teacher_id=owner_value AND t.class_id=class_value AND t.active
          AND t.valid_from<=statement_timestamp() AND (t.valid_to IS NULL OR t.valid_to>statement_timestamp())))
        OR (owner_role='guardian' AND coalesce(core.linked(s,p.student_id,owner_value),false))) THEN
        RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid support input';
      END IF;
    END IF;
    -- 监护人只能提出由本人负责的行动，不能替其他监护人或教师认领。
    IF actor_role='guardian' AND owner_value<>core.actor() THEN
      RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Support object unavailable';
    END IF;
    IF (SELECT count(*) FROM core.support_actions WHERE school_id=s AND plan_id=target)>=50 THEN
      RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Support conflict';
    END IF;
    INSERT INTO core.support_actions(school_id,id,plan_id,source,description,owner_id,review_at,success_criterion,
      student_voice,proposed_by)
      VALUES (s,gen_random_uuid(),target,source_value,data->>'description',owner_value,core.support_time(data->>'reviewAt'),
        data->>'successCriterion',data->>'studentVoice',core.actor());
  ELSIF op='respond' THEN
    SELECT * INTO act FROM core.support_actions WHERE school_id=s AND plan_id=target AND id=(data->>'actionId')::uuid;
    IF NOT FOUND OR act.owner_id<>core.actor() THEN
      RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Support object unavailable';
    END IF;
    IF act.status<>'proposed' THEN
      RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Support conflict';
    END IF;
    IF NOT coalesce(data->>'decision' IN ('accept','decline'),false) THEN
      RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid support input';
    END IF;
    UPDATE core.support_actions SET status=CASE WHEN data->>'decision'='accept' THEN 'accepted' ELSE 'declined' END,
      response_note=data->>'note',responded_at=clock_timestamp() WHERE school_id=s AND id=act.id;
  ELSIF op='observe' THEN
    IF NOT coalesce(core.teaches(s,class_value) OR core.linked(s,p.student_id,core.actor()),false) THEN
      RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Support object unavailable';
    END IF;
    IF NOT coalesce(data->>'verification' IN ('unverified','verified'),false) THEN
      RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid support input';
    END IF;
    IF (SELECT count(*) FROM core.support_observations WHERE school_id=s AND plan_id=target)>=50 THEN
      RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Support conflict';
    END IF;
    INSERT INTO core.support_observations(school_id,id,plan_id,text,source,occurred_at,verification,recorded_by)
      VALUES (s,gen_random_uuid(),target,data->>'text',data->>'source',core.support_time(data->>'occurredAt'),
        data->>'verification',core.actor());
  ELSIF op='interpret' THEN
    IF NOT coalesce(core.teaches(s,class_value) OR core.linked(s,p.student_id,core.actor()),false) THEN
      RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Support object unavailable';
    END IF;
    IF data ? 'basisObservationIds' THEN
      IF jsonb_array_length(data->'basisObservationIds')=0 THEN
        basis_ids := NULL;
      ELSE
        SELECT array_agg(value::uuid) INTO basis_ids FROM jsonb_array_elements_text(data->'basisObservationIds') AS value;
        IF basis_ids IS NULL OR cardinality(basis_ids)>10 THEN
          RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid support input';
        END IF;
        FOR basis_id IN SELECT unnest(basis_ids) LOOP
          IF NOT EXISTS (SELECT 1 FROM core.support_observations o WHERE o.school_id=s AND o.plan_id=target AND o.id=basis_id) THEN
            RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Support object unavailable';
          END IF;
        END LOOP;
      END IF;
    ELSE
      basis_ids := NULL;
    END IF;
    IF (SELECT count(*) FROM core.support_interpretations WHERE school_id=s AND plan_id=target)>=50 THEN
      RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Support conflict';
    END IF;
    INSERT INTO core.support_interpretations(school_id,id,plan_id,text,author_id,basis,basis_observation_ids,uncertainty)
      VALUES (s,gen_random_uuid(),target,data->>'text',core.actor(),data->>'basis',basis_ids,data->>'uncertainty');
  ELSIF op='review' THEN
    IF p.owner_id<>core.actor() THEN
      RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Support object unavailable';
    END IF;
    outcome_value := data->>'outcome';
    IF outcome_value NOT IN ('no_improvement','insufficient_information','needs_adjustment','effective_completed') THEN
      RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid support input';
    END IF;
    IF (SELECT count(*) FROM core.support_reviews WHERE school_id=s AND plan_id=target)>=20 THEN
      RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Support conflict';
    END IF;
    INSERT INTO core.support_reviews(school_id,id,plan_id,outcome,text,reviewer_id)
      VALUES (s,gen_random_uuid(),target,outcome_value,data->>'text',core.actor());
    IF outcome_value='effective_completed' THEN
      UPDATE core.support_plans SET status='closed' WHERE school_id=s AND id=target;
    END IF;
  ELSE
    RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid support input';
  END IF;
  UPDATE core.support_plans SET version=result_version,updated_at=clock_timestamp() WHERE school_id=s AND id=target;
  PERFORM core.support_emit(s,result_id,result_version,event,request);
  RETURN result_id;
END $$;

REVOKE ALL ON FUNCTION core.visible_support_plan(uuid,uuid),core.support_plan_context(uuid,uuid),core.support_time(text),core.support_emit(uuid,uuid,integer,text,uuid),core.support_command(uuid,text,uuid,integer,jsonb,uuid,text) FROM PUBLIC,stsf_app,stsf_worker;
GRANT SELECT ON core.support_plans,core.support_actions,core.support_observations,core.support_interpretations,core.support_reviews TO stsf_app;
-- visible_support_plan stays revoked from both runtime roles: the RLS policies
-- inline the same predicates, so only the definer-owned context/command
-- functions (which call the helper internally) are executable by the app.
GRANT EXECUTE ON FUNCTION core.support_plan_context(uuid,uuid),core.support_command(uuid,text,uuid,integer,jsonb,uuid,text) TO stsf_app;
