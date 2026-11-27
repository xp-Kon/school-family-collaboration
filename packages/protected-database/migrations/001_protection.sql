CREATE SCHEMA protection AUTHORIZATION stsf_protected_migrator;
REVOKE ALL ON SCHEMA protection FROM PUBLIC;
GRANT USAGE ON SCHEMA protection TO stsf_protected_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA protection REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
CREATE TYPE protection.event_code AS ENUM ('login','logout','session','policy','list','queue','read','create','claim','statements','entries','transitions','appeals','grant','revoke','identity','handover');
CREATE TABLE protection.actors (
  school_id uuid NOT NULL, id uuid NOT NULL, actor_key text UNIQUE, display_name text NOT NULL,
  school_name text NOT NULL, role text NOT NULL CHECK(role IN ('student','protector','reference')),
  student_id uuid, active boolean NOT NULL DEFAULT true, can_receive boolean NOT NULL DEFAULT false,
  can_manage_access boolean NOT NULL DEFAULT false, can_write boolean NOT NULL DEFAULT false,
  version integer NOT NULL DEFAULT 1 CHECK(version>0), PRIMARY KEY(school_id,id), UNIQUE(id),
  CHECK ((role='student')=(student_id IS NOT NULL)),
  CHECK (role='protector' OR NOT (can_receive OR can_manage_access OR can_write))
);
CREATE TABLE protection.sessions (
  school_id uuid NOT NULL, token_hash text NOT NULL CHECK(token_hash ~ '^[a-f0-9]{64}$'), actor_id uuid NOT NULL,
  csrf_hash text NOT NULL CHECK(csrf_hash ~ '^[a-f0-9]{64}$'), expires_at timestamptz NOT NULL,
  revoked_at timestamptz, PRIMARY KEY(school_id,token_hash),
  FOREIGN KEY(school_id,actor_id) REFERENCES protection.actors(school_id,id)
);
CREATE TABLE protection.cases (
  school_id uuid NOT NULL, id uuid NOT NULL, student_actor_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'waiting' CHECK(status IN ('waiting','received','in_progress','review_pending','closed','appealed')),
  version integer NOT NULL DEFAULT 1 CHECK(version>0), round integer NOT NULL DEFAULT 1 CHECK(round>0),
  owner_id uuid, submitted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(), received_at timestamptz,
  PRIMARY KEY(school_id,id), FOREIGN KEY(school_id,student_actor_id) REFERENCES protection.actors(school_id,id),
  FOREIGN KEY(school_id,owner_id) REFERENCES protection.actors(school_id,id)
);
CREATE TABLE protection.case_conflicts (
  school_id uuid NOT NULL, case_id uuid NOT NULL, actor_id uuid NOT NULL,
  PRIMARY KEY(school_id,case_id,actor_id), FOREIGN KEY(school_id,case_id) REFERENCES protection.cases(school_id,id),
  FOREIGN KEY(school_id,actor_id) REFERENCES protection.actors(school_id,id)
);
CREATE TABLE protection.case_access (
  school_id uuid NOT NULL, id uuid NOT NULL, case_id uuid NOT NULL, actor_id uuid NOT NULL,
  approved_by uuid NOT NULL, permission text NOT NULL CHECK(permission IN ('read','write')),
  purpose text NOT NULL DEFAULT 'case_support' CHECK(purpose='case_support'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(), expires_at timestamptz NOT NULL,
  revoked_at timestamptz, version integer NOT NULL DEFAULT 1 CHECK(version>0),
  PRIMARY KEY(school_id,id), FOREIGN KEY(school_id,case_id) REFERENCES protection.cases(school_id,id),
  FOREIGN KEY(school_id,actor_id) REFERENCES protection.actors(school_id,id),
  FOREIGN KEY(school_id,approved_by) REFERENCES protection.actors(school_id,id),
  CHECK(expires_at>created_at AND expires_at<=created_at+interval '24 hours')
);
CREATE INDEX access_current ON protection.case_access(school_id,case_id,actor_id);
CREATE TABLE protection.entries (
  school_id uuid NOT NULL, id uuid NOT NULL, case_id uuid NOT NULL, author_id uuid NOT NULL,
  kind text NOT NULL CHECK(kind IN ('statement','observation','protection_action','referral','receipt','review','decision','response','appeal')),
  text text NOT NULL CHECK(length(btrim(text)) BETWEEN 1 AND 4000 AND (kind='statement' OR length(text)<=2000)),
  initial boolean NOT NULL DEFAULT false, round integer NOT NULL CHECK(round>0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(), PRIMARY KEY(school_id,id),
  CHECK(NOT initial OR kind='statement'), FOREIGN KEY(school_id,case_id) REFERENCES protection.cases(school_id,id),
  FOREIGN KEY(school_id,author_id) REFERENCES protection.actors(school_id,id)
);
CREATE UNIQUE INDEX one_initial_statement ON protection.entries(school_id,case_id) WHERE initial;
CREATE INDEX entry_history ON protection.entries(school_id,case_id,created_at DESC,id DESC);
CREATE TABLE protection.audit_events (
  school_id uuid NOT NULL, id uuid NOT NULL, actor_id uuid NOT NULL, code protection.event_code NOT NULL,
  object_id uuid, object_version integer, authorization_version integer NOT NULL, request_id uuid NOT NULL,
  result text NOT NULL CHECK(result IN ('allowed','replayed')), created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(school_id,id), FOREIGN KEY(school_id,actor_id) REFERENCES protection.actors(school_id,id)
);
CREATE TABLE protection.outbox (
  school_id uuid NOT NULL, id uuid NOT NULL, actor_id uuid NOT NULL, code protection.event_code NOT NULL,
  object_id uuid, object_version integer, authorization_version integer NOT NULL, request_id uuid NOT NULL,
  result text NOT NULL CHECK(result='recorded'), created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(school_id,id), FOREIGN KEY(school_id,actor_id) REFERENCES protection.actors(school_id,id)
);
CREATE TABLE protection.idempotency_keys (
  school_id uuid NOT NULL, actor_id uuid NOT NULL, key_hash text NOT NULL CHECK(key_hash ~ '^[a-f0-9]{64}$'),
  body_hash text NOT NULL CHECK(body_hash ~ '^[a-f0-9]{64}$'), code protection.event_code NOT NULL,
  target_id uuid, result_id uuid, result_version integer, created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(school_id,actor_id,key_hash), FOREIGN KEY(school_id,actor_id) REFERENCES protection.actors(school_id,id),
  FOREIGN KEY(school_id,result_id) REFERENCES protection.cases(school_id,id)
);
CREATE TABLE protection.identity_reads (
  school_id uuid NOT NULL, id uuid NOT NULL, case_id uuid NOT NULL, actor_id uuid NOT NULL,
  purpose text NOT NULL CHECK(purpose='safeguarding_response'), reason text NOT NULL CHECK(length(btrim(reason)) BETWEEN 1 AND 300),
  request_id uuid NOT NULL, transaction_id bigint NOT NULL DEFAULT txid_current(),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(), PRIMARY KEY(school_id,id),
  FOREIGN KEY(school_id,case_id) REFERENCES protection.cases(school_id,id),
  FOREIGN KEY(school_id,actor_id) REFERENCES protection.actors(school_id,id)
);

-- No runtime role owns tables or can turn off RLS. Owner policies are used ONLY
-- by narrow SECURITY DEFINER predicates/commands; their caller context is checked.
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['actors','sessions','cases','case_conflicts','case_access','entries','audit_events','outbox','idempotency_keys','identity_reads'] LOOP
    EXECUTE format('ALTER TABLE protection.%I ENABLE ROW LEVEL SECURITY',t);
    EXECUTE format('ALTER TABLE protection.%I FORCE ROW LEVEL SECURITY',t);
    EXECUTE format('CREATE POLICY migration_owner ON protection.%I TO stsf_protected_migrator USING (true) WITH CHECK (true)',t);
  END LOOP;
END $$;
CREATE FUNCTION protection.school() RETURNS uuid LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
  SELECT nullif(current_setting('app.school_id',true),'')::uuid
$$;
CREATE FUNCTION protection.actor() RETURNS uuid LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
  SELECT nullif(current_setting('app.actor_id',true),'')::uuid
$$;
CREATE FUNCTION protection.context_ok(s uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,protection AS $$
  SELECT s=protection.school() AND current_setting('app.purpose',true) IN ('session','policy','case_support','intake','safeguarding_response')
    AND EXISTS(SELECT 1 FROM protection.actors WHERE school_id=s AND id=protection.actor() AND active AND role<>'reference')
$$;
CREATE FUNCTION protection.is_student(s uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,protection AS $$
  SELECT protection.context_ok(s) AND EXISTS(SELECT 1 FROM protection.actors WHERE school_id=s AND id=protection.actor() AND role='student')
$$;
CREATE FUNCTION protection.case_allowed(s uuid,c uuid,write_required boolean DEFAULT false) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,protection AS $$
  SELECT protection.context_ok(s) AND current_setting('app.purpose',true) IN ('case_support','safeguarding_response')
    AND NOT EXISTS(SELECT 1 FROM protection.case_conflicts WHERE school_id=s AND case_id=c AND actor_id=protection.actor())
    AND EXISTS(SELECT 1 FROM protection.cases n WHERE n.school_id=s AND n.id=c AND
      (n.student_actor_id=protection.actor() OR EXISTS(SELECT 1 FROM protection.case_access g JOIN protection.actors a ON a.school_id=g.school_id AND a.id=g.actor_id
        WHERE g.school_id=s AND g.case_id=c AND g.actor_id=protection.actor() AND a.active AND a.role='protector'
        AND g.purpose='case_support' AND g.revoked_at IS NULL AND g.expires_at>statement_timestamp()
        AND (NOT write_required OR (g.permission='write' AND a.can_write)))))
$$;
CREATE FUNCTION protection.can_manage(s uuid,c uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,protection AS $$
  SELECT protection.case_allowed(s,c,true) AND EXISTS(SELECT 1 FROM protection.actors WHERE school_id=s AND id=protection.actor() AND role='protector' AND can_manage_access)
$$;
CREATE FUNCTION protection.owner_available(s uuid,c uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,protection AS $$
  SELECT protection.context_ok(s) AND EXISTS(SELECT 1 FROM protection.cases n JOIN protection.actors a ON a.school_id=n.school_id AND a.id=n.owner_id
    JOIN protection.case_access g ON g.school_id=n.school_id AND g.case_id=n.id AND g.actor_id=a.id
    WHERE n.school_id=s AND n.id=c AND a.active AND a.can_receive AND a.can_write AND g.permission='write'
      AND g.purpose='case_support' AND g.revoked_at IS NULL AND g.expires_at>statement_timestamp()
      AND NOT EXISTS(SELECT 1 FROM protection.case_conflicts x WHERE x.school_id=s AND x.case_id=c AND x.actor_id=a.id))
$$;
CREATE FUNCTION protection.queue_allowed(s uuid,c uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,protection AS $$
  SELECT protection.context_ok(s) AND current_setting('app.purpose',true) IN ('intake','case_support')
    AND EXISTS(SELECT 1 FROM protection.actors WHERE school_id=s AND id=protection.actor() AND active AND role='protector' AND can_receive AND can_write)
    AND NOT EXISTS(SELECT 1 FROM protection.case_conflicts WHERE school_id=s AND case_id=c AND actor_id=protection.actor())
    AND EXISTS(SELECT 1 FROM protection.cases WHERE school_id=s AND id=c) AND NOT protection.owner_available(s,c)
$$;
CREATE FUNCTION protection.queue(s uuid) RETURNS TABLE(id uuid,version integer,submitted_at timestamptz,staffing text)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,protection AS $$
  SELECT n.id,n.version,n.submitted_at,CASE WHEN n.owner_id IS NULL THEN 'waiting' ELSE 'unavailable' END
    FROM protection.cases n WHERE n.school_id=s AND protection.queue_allowed(s,n.id)
$$;
CREATE FUNCTION protection.eligible_grantee(s uuid,c uuid,a uuid,p text) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,protection AS $$
  SELECT protection.can_manage(s,c) AND EXISTS(SELECT 1 FROM protection.actors WHERE school_id=s AND id=a AND active AND role='protector' AND (p='read' OR (p='write' AND can_write)))
    AND NOT EXISTS(SELECT 1 FROM protection.case_conflicts WHERE school_id=s AND case_id=c AND actor_id=a)
$$;
CREATE FUNCTION protection.claim(s uuid,c uuid,v integer,g uuid) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,protection AS $$
DECLARE n protection.cases; BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('stsf:protected:' || s,0));
  IF NOT COALESCE(protection.queue_allowed(s,c),false) THEN RAISE EXCEPTION 'unavailable' USING ERRCODE='P0404'; END IF;
  SELECT * INTO n FROM protection.cases WHERE school_id=s AND id=c FOR UPDATE;
  IF n.version<>v THEN RAISE EXCEPTION 'version conflict' USING ERRCODE='P0409'; END IF;
  UPDATE protection.case_access SET revoked_at=clock_timestamp(),version=version+1 WHERE school_id=s AND case_id=c AND actor_id=n.owner_id AND revoked_at IS NULL;
  INSERT INTO protection.case_access(school_id,id,case_id,actor_id,approved_by,permission,expires_at)
    VALUES(s,g,c,protection.actor(),protection.actor(),'write',statement_timestamp()+interval '24 hours');
  UPDATE protection.cases SET owner_id=protection.actor(),received_at=clock_timestamp(),updated_at=clock_timestamp(),version=version+1,
    status=CASE WHEN status='waiting' THEN 'received' ELSE status END WHERE school_id=s AND id=c;
  RETURN v+1;
END $$;
CREATE FUNCTION protection.handover(s uuid,c uuid,v integer,a uuid,g uuid) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,protection AS $$
DECLARE n protection.cases; BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('stsf:protected:' || s,0));
  IF NOT COALESCE(protection.can_manage(s,c),false) OR NOT COALESCE(protection.eligible_grantee(s,c,a,'write'),false)
    OR a=protection.actor() OR NOT EXISTS(SELECT 1 FROM protection.actors WHERE school_id=s AND id=a AND can_receive) THEN
    RAISE EXCEPTION 'unavailable' USING ERRCODE='P0404'; END IF;
  SELECT * INTO n FROM protection.cases WHERE school_id=s AND id=c FOR UPDATE;
  IF n.version<>v OR n.owner_id IS NULL OR n.owner_id=a THEN RAISE EXCEPTION 'version conflict' USING ERRCODE='P0409'; END IF;
  -- Remove ALL authorizations of the previous owner, not just the receiving grant.
  UPDATE protection.case_access SET revoked_at=clock_timestamp(),version=version+1 WHERE school_id=s AND case_id=c AND actor_id=n.owner_id AND revoked_at IS NULL;
  INSERT INTO protection.case_access(school_id,id,case_id,actor_id,approved_by,permission,expires_at)
    VALUES(s,g,c,a,protection.actor(),'write',statement_timestamp()+interval '24 hours');
  UPDATE protection.cases SET owner_id=a,received_at=clock_timestamp(),updated_at=clock_timestamp(),version=version+1 WHERE school_id=s AND id=c;
  RETURN v+1;
END $$;
CREATE FUNCTION protection.identity(s uuid,c uuid) RETURNS TABLE(student_id uuid,display_name text)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,protection AS $$
  SELECT a.student_id,a.display_name FROM protection.cases n JOIN protection.actors a ON a.school_id=n.school_id AND a.id=n.student_actor_id
    WHERE n.school_id=s AND n.id=c AND protection.can_manage(s,c) AND current_setting('app.purpose',true)='safeguarding_response'
      AND EXISTS(SELECT 1 FROM protection.identity_reads r WHERE r.school_id=s AND r.case_id=c AND r.actor_id=protection.actor() AND r.transaction_id=txid_current())
$$;

CREATE POLICY actor_read ON protection.actors FOR SELECT TO stsf_protected_app USING
  (protection.context_ok(school_id) AND (id=protection.actor() OR role<>'student'));
CREATE POLICY session_read ON protection.sessions FOR SELECT TO stsf_protected_app USING
  (protection.context_ok(school_id) AND actor_id=protection.actor());
CREATE POLICY session_insert ON protection.sessions FOR INSERT TO stsf_protected_app WITH CHECK
  (protection.context_ok(school_id) AND actor_id=protection.actor() AND current_setting('app.purpose',true)='session');
CREATE POLICY session_update ON protection.sessions FOR UPDATE TO stsf_protected_app USING
  (protection.context_ok(school_id) AND actor_id=protection.actor() AND current_setting('app.purpose',true)='session');
CREATE POLICY case_read ON protection.cases FOR SELECT TO stsf_protected_app USING(protection.case_allowed(school_id,id));
CREATE POLICY case_insert ON protection.cases FOR INSERT TO stsf_protected_app WITH CHECK
  (protection.is_student(school_id) AND current_setting('app.purpose',true)='case_support' AND student_actor_id=protection.actor() AND status='waiting' AND owner_id IS NULL AND version=1 AND received_at IS NULL);
CREATE POLICY case_update ON protection.cases FOR UPDATE TO stsf_protected_app USING(protection.case_allowed(school_id,id,true)) WITH CHECK(protection.case_allowed(school_id,id,true));
CREATE POLICY conflict_read ON protection.case_conflicts FOR SELECT TO stsf_protected_app USING(protection.case_allowed(school_id,case_id));
CREATE POLICY conflict_insert ON protection.case_conflicts FOR INSERT TO stsf_protected_app WITH CHECK
  (protection.is_student(school_id) AND protection.case_allowed(school_id,case_id,true) AND actor_id<>protection.actor()
    AND EXISTS(SELECT 1 FROM protection.actors a WHERE a.school_id=case_conflicts.school_id AND a.id=actor_id AND a.active AND a.role<>'student')
    AND EXISTS(SELECT 1 FROM protection.cases n WHERE n.school_id=case_conflicts.school_id AND n.id=case_id AND n.status='waiting' AND n.version=1));
CREATE POLICY grant_read ON protection.case_access FOR SELECT TO stsf_protected_app USING
  (protection.case_allowed(school_id,case_id) AND NOT protection.is_student(school_id) AND (actor_id=protection.actor() OR protection.can_manage(school_id,case_id)));
CREATE POLICY grant_insert ON protection.case_access FOR INSERT TO stsf_protected_app WITH CHECK
  (protection.eligible_grantee(school_id,case_id,actor_id,permission) AND approved_by=protection.actor() AND revoked_at IS NULL AND version=1
    AND expires_at>statement_timestamp() AND expires_at<=statement_timestamp()+interval '24 hours' AND created_at<=clock_timestamp());
CREATE POLICY grant_update ON protection.case_access FOR UPDATE TO stsf_protected_app USING(protection.can_manage(school_id,case_id)) WITH CHECK
  (protection.context_ok(school_id) AND revoked_at IS NOT NULL);
CREATE POLICY entry_read ON protection.entries FOR SELECT TO stsf_protected_app USING
  (protection.case_allowed(school_id,case_id) AND (NOT protection.is_student(school_id) OR kind IN ('statement','response','appeal')));
CREATE POLICY entry_insert ON protection.entries FOR INSERT TO stsf_protected_app WITH CHECK
  (protection.case_allowed(school_id,case_id,true) AND author_id=protection.actor()
    AND ((protection.is_student(school_id) AND kind IN ('statement','appeal')) OR (NOT protection.is_student(school_id) AND kind NOT IN ('statement','appeal'))));
CREATE POLICY audit_insert ON protection.audit_events FOR INSERT TO stsf_protected_app WITH CHECK(protection.context_ok(school_id) AND actor_id=protection.actor());
CREATE POLICY outbox_insert ON protection.outbox FOR INSERT TO stsf_protected_app WITH CHECK(protection.context_ok(school_id) AND actor_id=protection.actor());
CREATE POLICY idempotency_read ON protection.idempotency_keys FOR SELECT TO stsf_protected_app USING(protection.context_ok(school_id) AND actor_id=protection.actor());
CREATE POLICY idempotency_insert ON protection.idempotency_keys FOR INSERT TO stsf_protected_app WITH CHECK(protection.context_ok(school_id) AND actor_id=protection.actor());
CREATE POLICY identity_insert ON protection.identity_reads FOR INSERT TO stsf_protected_app WITH CHECK
  (protection.can_manage(school_id,case_id) AND actor_id=protection.actor() AND current_setting('app.purpose',true)='safeguarding_response');

GRANT SELECT ON protection.actors,protection.sessions,protection.cases,protection.case_conflicts,protection.case_access,protection.entries,protection.idempotency_keys TO stsf_protected_app;
GRANT INSERT ON protection.sessions,protection.cases,protection.case_conflicts,protection.case_access,protection.entries,protection.audit_events,protection.outbox,protection.idempotency_keys,protection.identity_reads TO stsf_protected_app;
GRANT UPDATE(revoked_at) ON protection.sessions TO stsf_protected_app;
GRANT UPDATE(status,version,round,updated_at) ON protection.cases TO stsf_protected_app;
GRANT UPDATE(revoked_at,version) ON protection.case_access TO stsf_protected_app;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA protection FROM PUBLIC;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA protection TO stsf_protected_app;
