-- FR-14 privacy ledger (P0 base, LC-01 / LC-02 / BR-10 / BR-11):
--   * processing_activities: the school's processing register (purpose, lawful
--     basis, data categories, notice version, scope, owner). Teachers create and
--     retire; every teacher of the school reads it. The register holds no
--     student or family data. Writes run only through one tenant/actor-bound
--     command (no INSERT/UPDATE grant for runtime roles).
--   * consent_records: the guardian's OWN consent act, separate from the
--     business receipt table core.responses (read/received/participation).
--     A receipt is never consent. Only the guardian sees their own rows; a
--     controlled application-layer INSERT stamps the caller, and withdrawal is
--     a versioned command that sets withdrawn_at. Rows are never deleted.
--   * retention_policies: per data-category retention days and basis. Teacher
--     managed, readable by every member. A repeat submission for the same
--     category appends a new immutable version (append-only history) because
--     audit and outbox payloads are metadata-only and cannot carry prior
--     business values. Nothing here deletes data automatically: the module only
--     records and displays the policy.

-- Fixed-search-path, immutable element check for the register's text[] column.
CREATE FUNCTION core.ledger_categories_valid(cats text[]) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path=pg_catalog AS $$
  SELECT cats IS NOT NULL AND cardinality(cats) BETWEEN 1 AND 12
    AND NOT EXISTS (SELECT 1 FROM unnest(cats) AS c(v) WHERE c.v IS NULL OR length(btrim(c.v)) NOT BETWEEN 1 AND 60)
$$;

CREATE TABLE core.processing_activities (
  school_id uuid NOT NULL,
  id uuid NOT NULL,
  code text NOT NULL CHECK (length(btrim(code)) BETWEEN 1 AND 60),
  purpose text NOT NULL CHECK (length(btrim(purpose)) BETWEEN 1 AND 500),
  lawful_basis text NOT NULL CHECK (length(btrim(lawful_basis)) BETWEEN 1 AND 200),
  data_categories text[] NOT NULL,
  notice_version text NOT NULL CHECK (length(btrim(notice_version)) BETWEEN 1 AND 60),
  scope text NOT NULL CHECK (length(btrim(scope)) BETWEEN 1 AND 300),
  owner_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','retired')),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (school_id,id),
  UNIQUE (school_id,code),
  FOREIGN KEY (school_id,owner_id) REFERENCES core.memberships(school_id,user_id),
  CHECK (core.ledger_categories_valid(data_categories))
);

CREATE TABLE core.consent_records (
  school_id uuid NOT NULL,
  id uuid NOT NULL,
  guardian_id uuid NOT NULL,
  processing_code text NOT NULL CHECK (length(btrim(processing_code)) BETWEEN 1 AND 60),
  purpose text NOT NULL CHECK (length(btrim(purpose)) BETWEEN 1 AND 200),
  notice_version text NOT NULL CHECK (length(btrim(notice_version)) BETWEEN 1 AND 60),
  granted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  withdrawn_at timestamptz,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (school_id,id),
  FOREIGN KEY (school_id,guardian_id) REFERENCES core.memberships(school_id,user_id),
  CHECK (withdrawn_at IS NULL OR withdrawn_at >= granted_at)
);

CREATE TABLE core.retention_policies (
  school_id uuid NOT NULL,
  id uuid NOT NULL,
  data_category text NOT NULL CHECK (length(btrim(data_category)) BETWEEN 1 AND 60),
  retention_days integer NOT NULL CHECK (retention_days BETWEEN 30 AND 3650),
  basis text NOT NULL CHECK (length(btrim(basis)) BETWEEN 1 AND 300),
  notes text CHECK (notes IS NULL OR length(btrim(notes)) BETWEEN 1 AND 500),
  version integer NOT NULL CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (school_id,id),
  UNIQUE (school_id,data_category,version),
  FOREIGN KEY (school_id) REFERENCES core.schools(school_id)
);

-- Consent records are never deleted, by any role: withdrawal is a recorded
-- state change, not an erase. Retention versions are append-only history; a
-- corrected policy is a new row, never an overwrite of the old value.
CREATE FUNCTION core.consent_records_no_delete() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,core AS $$
BEGIN
  RAISE EXCEPTION USING ERRCODE='55000',MESSAGE='Consent records are never deleted';
END $$;
CREATE TRIGGER consent_records_no_delete BEFORE DELETE ON core.consent_records
  FOR EACH ROW EXECUTE FUNCTION core.consent_records_no_delete();
CREATE FUNCTION core.retention_policies_append_only() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,core AS $$
BEGIN
  RAISE EXCEPTION USING ERRCODE='55000',MESSAGE='Retention policies are append-only';
END $$;
CREATE TRIGGER retention_policies_append_only BEFORE UPDATE OR DELETE ON core.retention_policies
  FOR EACH ROW EXECUTE FUNCTION core.retention_policies_append_only();

CREATE FUNCTION core.privacy_ledger_emit(s uuid,n uuid,v integer,event text,request uuid) RETURNS void
LANGUAGE plpgsql SET search_path=pg_catalog,core AS $$
BEGIN
  INSERT INTO core.audit_events(school_id,id,actor_id,action,aggregate_id,aggregate_version,request_id)
    VALUES (s,gen_random_uuid(),core.actor(),event,n,v,request);
  INSERT INTO core.outbox(school_id,id,actor_id,event_type,aggregate_id,aggregate_version,payload)
    VALUES (s,gen_random_uuid(),core.actor(),event,n,v,'{}'::jsonb);
END $$;

-- Teacher-only lifecycle for the register. Create stamps the caller's chosen
-- owner (default: the creator), validated as a current teacher of the same
-- school. Retire requires an active row and a fresh expected version. The
-- recorded event covers both versions of the entry; business text never enters
-- audit or outbox payloads.
CREATE FUNCTION core.ledger_activity_command(s uuid,op text,target uuid,expected integer,
  data jsonb,request uuid,event text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,core AS $$
DECLARE
  activity core.processing_activities%ROWTYPE;
  categories text[];
  owner uuid;
  row_version integer;
BEGIN
  IF NOT coalesce(core.in_tenant(s) AND core.valid_member(s,core.actor(),'teacher'),false) THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Processing activity unavailable';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('stsf:school:'||s::text,0));
  IF NOT coalesce(core.valid_member(s,core.actor(),'teacher'),false) THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Processing activity unavailable';
  END IF;
  IF op NOT IN ('create','retire') OR event IS DISTINCT FROM 'ledger.activity_recorded'
    OR request IS NULL OR data IS NULL OR jsonb_typeof(data)<>'object' THEN
    RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid processing activity input';
  END IF;
  IF op='create' THEN
    IF data->>'code' IS NULL OR length(btrim(data->>'code')) NOT BETWEEN 1 AND 60
      OR data->>'purpose' IS NULL OR length(btrim(data->>'purpose')) NOT BETWEEN 1 AND 500
      OR data->>'lawful_basis' IS NULL OR length(btrim(data->>'lawful_basis')) NOT BETWEEN 1 AND 200
      OR data->>'notice_version' IS NULL OR length(btrim(data->>'notice_version')) NOT BETWEEN 1 AND 60
      OR data->>'scope' IS NULL OR length(btrim(data->>'scope')) NOT BETWEEN 1 AND 300
      OR jsonb_typeof(data->'data_categories') IS DISTINCT FROM 'array'
      OR jsonb_array_length(data->'data_categories') NOT BETWEEN 1 AND 12 THEN
      RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid processing activity input';
    END IF;
    SELECT array_agg(btrim(e)) INTO categories FROM jsonb_array_elements_text(data->'data_categories') AS t(e);
    IF NOT core.ledger_categories_valid(categories) THEN
      RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid processing activity input';
    END IF;
    owner := coalesce((data->>'owner_id')::uuid,core.actor());
    IF NOT coalesce(core.valid_member(s,owner,'teacher'),false) THEN
      RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid processing activity input';
    END IF;
    INSERT INTO core.processing_activities(school_id,id,code,purpose,lawful_basis,data_categories,
      notice_version,scope,owner_id)
      VALUES (s,target,btrim(data->>'code'),btrim(data->>'purpose'),btrim(data->>'lawful_basis'),categories,
        btrim(data->>'notice_version'),btrim(data->>'scope'),owner);
    PERFORM core.privacy_ledger_emit(s,target,1,event,request);
    RETURN target;
  END IF;
  SELECT * INTO activity FROM core.processing_activities WHERE school_id=s AND id=target FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Processing activity unavailable'; END IF;
  IF activity.status<>'active' OR expected IS DISTINCT FROM activity.version THEN
    RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Processing activity conflict';
  END IF;
  UPDATE core.processing_activities SET status='retired',version=version+1 WHERE school_id=s AND id=target;
  SELECT version INTO row_version FROM core.processing_activities WHERE school_id=s AND id=target;
  PERFORM core.privacy_ledger_emit(s,target,row_version,event,request);
  RETURN target;
END $$;

-- Withdrawal is the only mutation of a consent record and it can only move
-- forward: the row must belong to the calling guardian, must still be active,
-- and must carry the expected version. A second withdrawal conflicts.
CREATE FUNCTION core.consent_withdraw_command(s uuid,target uuid,expected integer,request uuid,event text)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,core AS $$
DECLARE
  consent core.consent_records%ROWTYPE;
  row_version integer;
BEGIN
  IF NOT coalesce(core.in_tenant(s) AND core.valid_member(s,core.actor(),'guardian'),false) THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Consent record unavailable';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('stsf:school:'||s::text,0));
  IF NOT coalesce(core.valid_member(s,core.actor(),'guardian'),false) THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Consent record unavailable';
  END IF;
  IF event IS DISTINCT FROM 'ledger.consent_withdrawn' OR request IS NULL THEN
    RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid consent record input';
  END IF;
  SELECT * INTO consent FROM core.consent_records WHERE school_id=s AND id=target FOR UPDATE;
  IF NOT FOUND OR consent.guardian_id<>core.actor() THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Consent record unavailable';
  END IF;
  IF consent.withdrawn_at IS NOT NULL OR expected IS DISTINCT FROM consent.version THEN
    RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Consent record conflict';
  END IF;
  UPDATE core.consent_records SET withdrawn_at=clock_timestamp(),version=version+1
    WHERE school_id=s AND id=target;
  SELECT version INTO row_version FROM core.consent_records WHERE school_id=s AND id=target;
  PERFORM core.privacy_ledger_emit(s,target,row_version,event,request);
  RETURN target;
END $$;

-- Teacher defines a retention policy. A repeat submission for the same
-- category appends the next version under the school lock; the previous row is
-- kept as immutable history (BR-11). Nothing is deleted or scheduled here.
CREATE FUNCTION core.retention_policy_command(s uuid,target uuid,data jsonb,request uuid,event text)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,core AS $$
DECLARE
  next_version integer;
BEGIN
  IF NOT coalesce(core.in_tenant(s) AND core.valid_member(s,core.actor(),'teacher'),false) THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Retention policy unavailable';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('stsf:school:'||s::text,0));
  IF NOT coalesce(core.valid_member(s,core.actor(),'teacher'),false) THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Retention policy unavailable';
  END IF;
  IF event IS DISTINCT FROM 'ledger.retention_defined' OR request IS NULL
    OR data IS NULL OR jsonb_typeof(data)<>'object' THEN
    RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid retention policy input';
  END IF;
  IF data->>'data_category' IS NULL OR length(btrim(data->>'data_category')) NOT BETWEEN 1 AND 60
    OR data->>'retention_days' IS NULL OR (data->>'retention_days') !~ '^[0-9]{1,4}$'
    OR (data->>'retention_days')::integer NOT BETWEEN 30 AND 3650
    OR data->>'basis' IS NULL OR length(btrim(data->>'basis')) NOT BETWEEN 1 AND 300
    OR (data->>'notes' IS NOT NULL AND length(btrim(data->>'notes')) NOT BETWEEN 1 AND 500) THEN
    RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid retention policy input';
  END IF;
  SELECT coalesce(max(version),0)+1 INTO next_version FROM core.retention_policies
    WHERE school_id=s AND data_category=btrim(data->>'data_category');
  INSERT INTO core.retention_policies(school_id,id,data_category,retention_days,basis,notes,version)
    VALUES (s,target,btrim(data->>'data_category'),(data->>'retention_days')::integer,
      btrim(data->>'basis'),nullif(btrim(data->>'notes'),''),next_version);
  PERFORM core.privacy_ledger_emit(s,target,next_version,event,request);
  RETURN target;
END $$;

ALTER TABLE core.processing_activities ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.processing_activities FORCE ROW LEVEL SECURITY;
ALTER TABLE core.consent_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.consent_records FORCE ROW LEVEL SECURITY;
ALTER TABLE core.retention_policies ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.retention_policies FORCE ROW LEVEL SECURITY;
REVOKE ALL ON core.processing_activities,core.consent_records,core.retention_policies FROM PUBLIC,stsf_app,stsf_worker;

-- The register is a teacher worklist; the school-wide ledger contains no
-- student or family data, so every teacher of the school reads it.
CREATE POLICY processing_activities_read ON core.processing_activities FOR SELECT TO stsf_app
  USING (core.in_tenant(school_id) AND core.valid_member(school_id,core.actor(),'teacher'));

-- A consent record is the guardian's own act and is visible to nobody else:
-- not the co-guardian, not teachers. The INSERT policy pins the caller as the
-- guardian; withdrawal has no table grant and runs only through the command.
CREATE POLICY consent_records_read ON core.consent_records FOR SELECT TO stsf_app
  USING (core.in_tenant(school_id) AND guardian_id=core.actor()
    AND core.valid_member(school_id,core.actor(),'guardian'));
CREATE POLICY consent_records_create ON core.consent_records FOR INSERT TO stsf_app
  WITH CHECK (core.in_tenant(school_id) AND guardian_id=core.actor()
    AND core.valid_member(school_id,core.actor(),'guardian'));

CREATE POLICY retention_policies_read ON core.retention_policies FOR SELECT TO stsf_app
  USING (core.in_tenant(school_id) AND core.valid_member(school_id,core.actor()));

-- Owner display names come from membership rows that a teacher may not read
-- through RLS; the function re-judges the teacher scope before returning.
CREATE FUNCTION core.processing_activity_context(s uuid,n uuid)
RETURNS TABLE (id uuid,code text,purpose text,lawful_basis text,data_categories text[],notice_version text,
  scope text,owner_id uuid,owner_name text,status text,created_at timestamptz,version integer)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,core AS $$
  SELECT a.id,a.code,a.purpose,a.lawful_basis,a.data_categories,a.notice_version,a.scope,a.owner_id,
    m.display_name,a.status,a.created_at,a.version
  FROM core.processing_activities a
  JOIN core.memberships m ON m.school_id=a.school_id AND m.user_id=a.owner_id
  WHERE a.school_id=s AND a.id=n AND core.in_tenant(s) AND core.valid_member(s,core.actor(),'teacher')
$$;

REVOKE ALL ON FUNCTION core.ledger_activity_command(uuid,text,uuid,integer,jsonb,uuid,text),
  core.consent_withdraw_command(uuid,uuid,integer,uuid,text),
  core.retention_policy_command(uuid,uuid,jsonb,uuid,text),
  core.privacy_ledger_emit(uuid,uuid,integer,text,uuid),
  core.processing_activity_context(uuid,uuid),core.ledger_categories_valid(text[])
  FROM PUBLIC,stsf_app,stsf_worker;
GRANT SELECT ON core.processing_activities,core.retention_policies TO stsf_app;
GRANT SELECT,INSERT ON core.consent_records TO stsf_app;
GRANT EXECUTE ON FUNCTION core.ledger_activity_command(uuid,text,uuid,integer,jsonb,uuid,text),
  core.consent_withdraw_command(uuid,uuid,integer,uuid,text),
  core.retention_policy_command(uuid,uuid,jsonb,uuid,text),
  core.processing_activity_context(uuid,uuid) TO stsf_app;