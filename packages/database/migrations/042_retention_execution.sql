-- Retention execution for the single synthetic category '通知正文'. The
-- policy register from 019 only records intent; this migration adds the one
-- controlled command that actually erases notice content after a previewed,
-- hashed manifest. All other data categories stay registration-only.
--
-- Erasure semantics:
--   * notifications keep their identity, status, recipients and audit trail,
--     but title/body become fixed redaction text and purged_at/purged_by mark
--     who erased the content and when;
--   * notification_versions, notice_discussion and notice_attachment metadata
--     rows are removed. Recipients and responses are metadata-only evidence and
--     stay. Their former FK to notification_versions is dropped so retained
--     receipts do not block erasure; they intentionally no longer join to a
--     content version after a purge;
--   * the append-only discussion trigger permits DELETE only inside the
--     controlled command (transaction-local stsf.retention_purge flag);
--   * every run stores a manifest of ids and SHA-256 hashes, never plaintext.
-- The attachment files themselves live outside PostgreSQL and are removed by
-- the API after the database commit, then re-checked by run verification.

ALTER TABLE core.notifications ADD COLUMN purged_at timestamptz;
ALTER TABLE core.notifications ADD COLUMN purged_by uuid;
ALTER TABLE core.notifications ADD CONSTRAINT notifications_purged_by_fkey
  FOREIGN KEY (school_id,purged_by) REFERENCES core.memberships(school_id,user_id);
ALTER TABLE core.notifications ADD CONSTRAINT notifications_purge_state_check
  CHECK ((purged_at IS NULL AND purged_by IS NULL)
    OR (purged_at IS NOT NULL AND purged_by IS NOT NULL));
CREATE INDEX notifications_retention ON core.notifications(school_id,created_at)
  WHERE purged_at IS NULL;

-- Retained receipts reference the content version they were recorded against.
-- After a retention purge the version row is gone by design; dropping this FK
-- keeps recipient/response metadata as evidence without a dangling hard
-- reference. The remaining FKs (student, guardian, notification) stay intact.
ALTER TABLE core.recipients DROP CONSTRAINT IF EXISTS recipients_school_id_notification_id_content_version_fkey;

-- Same append-only guarantee as before for every runtime path, with one
-- exception: the retention command sets a transaction-local flag while it
-- erases the thread that belongs to the erased notice content.
CREATE OR REPLACE FUNCTION core.notice_discussion_append_only() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,core AS $$
BEGIN
  IF TG_OP='DELETE' AND current_setting('stsf.retention_purge',true)='on' THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION USING ERRCODE='55000',MESSAGE='Notice discussion is append-only';
END $$;

CREATE TABLE core.retention_runs (
  school_id uuid NOT NULL,
  id uuid NOT NULL,
  policy_id uuid NOT NULL,
  policy_version integer NOT NULL CHECK (policy_version > 0),
  preview_hash char(64) NOT NULL CHECK (preview_hash ~ '^[0-9a-f]{64}$'),
  cutoff timestamptz NOT NULL,
  notices_purged integer NOT NULL CHECK (notices_purged >= 0),
  attachments_purged integer NOT NULL CHECK (attachments_purged >= 0),
  versions_purged integer NOT NULL CHECK (versions_purged >= 0),
  discussions_purged integer NOT NULL CHECK (discussions_purged >= 0),
  manifest jsonb NOT NULL CHECK (jsonb_typeof(manifest)='array'
    AND jsonb_array_length(manifest) <= 50),
  executed_by uuid NOT NULL,
  executed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (school_id,id),
  FOREIGN KEY (school_id,policy_id) REFERENCES core.retention_policies(school_id,id),
  FOREIGN KEY (school_id,executed_by) REFERENCES core.memberships(school_id,user_id)
);
CREATE INDEX retention_runs_page ON core.retention_runs(school_id,executed_at DESC,id);

ALTER TABLE core.retention_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.retention_runs FORCE ROW LEVEL SECURITY;
REVOKE ALL ON core.retention_runs FROM PUBLIC,stsf_app,stsf_worker;
CREATE POLICY retention_runs_read ON core.retention_runs FOR SELECT TO stsf_app
  USING (core.in_tenant(school_id) AND core.valid_member(school_id,core.actor(),'teacher'));
GRANT SELECT ON core.retention_runs TO stsf_app;

-- One cutoff rule shared by preview, execute and the database command. The
-- UTC hour anchor keeps a preview's cutoff byte-identical to the cutoff the
-- command recomputes; a run that crosses the hour boundary is rejected as a
-- stale preview (P0001) and must be previewed again.
CREATE FUNCTION core.retention_cutoff(days integer) RETURNS timestamptz
LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
  SELECT date_trunc('hour',statement_timestamp()) - make_interval(days => days)
$$;

-- Preview/execute candidate snapshot. Title is returned for the preview list;
-- body is only ever returned as a SHA-256 hash. The caller must be a current
-- teacher of the school and the policy must be the '通知正文' category.
CREATE FUNCTION core.retention_candidates(s uuid, policy uuid, page_limit integer DEFAULT 50)
RETURNS TABLE (notification_id uuid,title text,status text,created_at timestamptz,
  attachment_ids uuid[],attachment_storage_keys text[],version_ids integer[],discussion_ids uuid[],
  title_hash text,body_hash text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,core AS $$
  WITH p AS (
    SELECT rp.*,core.retention_cutoff(rp.retention_days) AS cut
    FROM core.retention_policies rp
    WHERE rp.school_id=s AND rp.id=policy AND rp.data_category='通知正文'
  )
  SELECT n.id,n.title,n.status,n.created_at,
    coalesce((SELECT array_agg(a.id ORDER BY a.id) FROM core.notice_attachments a
      WHERE a.school_id=s AND a.notification_id=n.id),'{}'::uuid[]),
    coalesce((SELECT array_agg(a.storage_key ORDER BY a.id) FROM core.notice_attachments a
      WHERE a.school_id=s AND a.notification_id=n.id),'{}'::text[]),
    coalesce((SELECT array_agg(v.content_version ORDER BY v.content_version)
      FROM core.notification_versions v WHERE v.school_id=s AND v.notification_id=n.id),'{}'::integer[]),
    coalesce((SELECT array_agg(d.id ORDER BY d.id) FROM core.notice_discussion d
      WHERE d.school_id=s AND d.notification_id=n.id),'{}'::uuid[]),
    encode(sha256(convert_to(n.title,'UTF8')),'hex'),
    encode(sha256(convert_to(n.body,'UTF8')),'hex')
  FROM core.notifications n,p
  WHERE n.school_id=s AND n.status IN ('published','withdrawn')
    AND n.created_at < p.cut AND n.purged_at IS NULL
    AND core.in_tenant(s) AND core.valid_member(s,core.actor(),'teacher')
  ORDER BY n.created_at,n.id
  LIMIT greatest(1,least(coalesce(page_limit,50),51))
$$;

-- Post-purge state for manifest replay verification. Visible to a current
-- teacher of the school even when the notice sits outside the caller's own
-- teaching scope, because run rows themselves are a teacher-wide worklist.
CREATE FUNCTION core.retention_notice_state(s uuid,n uuid)
RETURNS TABLE (found boolean,title text,body text,purged_at timestamptz,
  versions integer,discussions integer,attachments integer)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,core AS $$
  SELECT true,nt.title,nt.body,nt.purged_at,
    (SELECT count(*)::integer FROM core.notification_versions v
      WHERE v.school_id=nt.school_id AND v.notification_id=nt.id),
    (SELECT count(*)::integer FROM core.notice_discussion d
      WHERE d.school_id=nt.school_id AND d.notification_id=nt.id),
    (SELECT count(*)::integer FROM core.notice_attachments a
      WHERE a.school_id=nt.school_id AND a.notification_id=nt.id)
  FROM core.notifications nt
  WHERE nt.school_id=s AND nt.id=n
    AND core.in_tenant(s) AND core.valid_member(s,core.actor(),'teacher')
$$;

-- Single write path for erasure. Authorization is checked before and after the
-- school advisory lock. The policy row must still carry the expected version
-- and the '通知正文' category; the cutoff is recomputed from retention_days.
-- Every manifest notification must belong to the school, be published or
-- withdrawn, still unpurged, older than the cutoff, and carry exactly the
-- content hashes and related ids the preview signed. Any drift is P0001 so the
-- caller must preview again; 42501 is unavailable, 22023 is malformed input.
CREATE FUNCTION core.retention_execute_command(s uuid,policy_id uuid,expected_version integer,
  preview_hash text,manifest jsonb,request uuid)
RETURNS TABLE (run_id uuid,notices_purged integer,attachments_purged integer,
  versions_purged integer,discussions_purged integer,executed_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,core AS $$
DECLARE
  p core.retention_policies%ROWTYPE;
  cut timestamptz;
  entry jsonb;
  nid uuid;
  nt core.notifications%ROWTYPE;
  actual_versions integer[];
  actual_discussions uuid[];
  actual_attachments uuid[];
  seen uuid[] := '{}'::uuid[];
  new_run uuid := gen_random_uuid();
  now_ts timestamptz := clock_timestamp();
  notice_total integer := 0;
  version_total integer := 0;
  discussion_total integer := 0;
  attachment_total integer := 0;
  deleted integer;
  uuid_pattern constant text := '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';
BEGIN
  IF NOT coalesce(core.in_tenant(s) AND core.valid_member(s,core.actor(),'teacher'),false) THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Retention execution unavailable';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('stsf:school:'||s::text,0));
  IF NOT coalesce(core.in_tenant(s) AND core.valid_member(s,core.actor(),'teacher'),false) THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Retention execution unavailable';
  END IF;
  IF policy_id IS NULL OR expected_version IS NULL OR request IS NULL OR manifest IS NULL
    OR preview_hash IS NULL OR preview_hash !~ '^[0-9a-f]{64}$'
    OR jsonb_typeof(manifest)<>'array' OR jsonb_array_length(manifest)>50 THEN
    RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid retention execution input';
  END IF;
  SELECT * INTO p FROM core.retention_policies WHERE school_id=s AND id=policy_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Retention execution unavailable';
  END IF;
  IF p.data_category<>'通知正文' THEN
    RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid retention execution input';
  END IF;
  IF p.version IS DISTINCT FROM expected_version THEN
    RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Retention execution conflict';
  END IF;
  cut := core.retention_cutoff(p.retention_days);
  -- Only this command may erase discussion rows for the notices it purges.
  PERFORM set_config('stsf.retention_purge','on',true);
  FOR entry IN SELECT value FROM jsonb_array_elements(manifest) LOOP
    IF jsonb_typeof(entry)<>'object'
      OR entry->>'notificationId' IS NULL OR entry->>'notificationId' !~ uuid_pattern
      OR entry->>'titleHash' IS NULL OR entry->>'titleHash' !~ '^[0-9a-f]{64}$'
      OR entry->>'bodyHash' IS NULL OR entry->>'bodyHash' !~ '^[0-9a-f]{64}$'
      OR jsonb_typeof(entry->'attachmentIds') IS DISTINCT FROM 'array'
      OR jsonb_typeof(entry->'attachmentStorageKeys') IS DISTINCT FROM 'array'
      OR jsonb_typeof(entry->'versionIds') IS DISTINCT FROM 'array'
      OR jsonb_typeof(entry->'discussionIds') IS DISTINCT FROM 'array'
      OR jsonb_array_length(entry->'attachmentIds') > 5
      OR jsonb_array_length(entry->'attachmentStorageKeys') <> jsonb_array_length(entry->'attachmentIds')
      OR jsonb_array_length(entry->'versionIds') > 100
      OR jsonb_array_length(entry->'discussionIds') > 1000 THEN
      RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid retention execution input';
    END IF;
    IF EXISTS (SELECT 1 FROM jsonb_array_elements_text(entry->'attachmentIds') x WHERE x.value !~ uuid_pattern)
      OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(entry->'discussionIds') x WHERE x.value !~ uuid_pattern)
      OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(entry->'versionIds') x
        WHERE x.value !~ '^[1-9][0-9]{0,8}$')
      OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(entry->'attachmentStorageKeys') x
        WHERE split_part(x.value,'/',1)<>s::text OR split_part(x.value,'/',2) !~ uuid_pattern) THEN
      RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid retention execution input';
    END IF;
    nid := (entry->>'notificationId')::uuid;
    IF nid=ANY(seen) THEN
      RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid retention execution input';
    END IF;
    seen := seen||nid;
    SELECT * INTO nt FROM core.notifications WHERE school_id=s AND id=nid FOR UPDATE;
    IF NOT FOUND OR nt.status NOT IN ('published','withdrawn')
      OR nt.purged_at IS NOT NULL OR nt.created_at>=cut THEN
      RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Retention execution conflict';
    END IF;
    IF encode(sha256(convert_to(nt.title,'UTF8')),'hex') IS DISTINCT FROM entry->>'titleHash'
      OR encode(sha256(convert_to(nt.body,'UTF8')),'hex') IS DISTINCT FROM entry->>'bodyHash' THEN
      RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Retention execution conflict';
    END IF;
    SELECT coalesce(array_agg(v.content_version ORDER BY v.content_version),'{}'::integer[])
      INTO actual_versions FROM core.notification_versions v
      WHERE v.school_id=s AND v.notification_id=nid;
    SELECT coalesce(array_agg(d.id ORDER BY d.id),'{}'::uuid[])
      INTO actual_discussions FROM core.notice_discussion d
      WHERE d.school_id=s AND d.notification_id=nid;
    SELECT coalesce(array_agg(a.id ORDER BY a.id),'{}'::uuid[])
      INTO actual_attachments FROM core.notice_attachments a
      WHERE a.school_id=s AND a.notification_id=nid;
    IF actual_versions IS DISTINCT FROM (SELECT coalesce(array_agg(x::integer ORDER BY x::integer),'{}'::integer[])
        FROM jsonb_array_elements_text(entry->'versionIds') t(x))
      OR actual_discussions IS DISTINCT FROM (SELECT coalesce(array_agg(x::uuid ORDER BY x::uuid),'{}'::uuid[])
        FROM jsonb_array_elements_text(entry->'discussionIds') t(x))
      OR actual_attachments IS DISTINCT FROM (SELECT coalesce(array_agg(x::uuid ORDER BY x::uuid),'{}'::uuid[])
        FROM jsonb_array_elements_text(entry->'attachmentIds') t(x)) THEN
      RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Retention execution conflict';
    END IF;
    DELETE FROM core.notification_versions WHERE school_id=s AND notification_id=nid;
    GET DIAGNOSTICS deleted = ROW_COUNT;
    version_total := version_total + deleted;
    DELETE FROM core.notice_discussion WHERE school_id=s AND notification_id=nid;
    GET DIAGNOSTICS deleted = ROW_COUNT;
    discussion_total := discussion_total + deleted;
    DELETE FROM core.notice_attachments WHERE school_id=s AND notification_id=nid;
    GET DIAGNOSTICS deleted = ROW_COUNT;
    attachment_total := attachment_total + deleted;
    UPDATE core.notifications
      SET title='[已删除]',body='[已按保留策略删除]',purged_at=now_ts,purged_by=core.actor(),
        version=version+1,updated_at=now_ts
      WHERE school_id=s AND id=nid;
    notice_total := notice_total + 1;
  END LOOP;
  INSERT INTO core.retention_runs(school_id,id,policy_id,policy_version,preview_hash,cutoff,
    notices_purged,attachments_purged,versions_purged,discussions_purged,manifest,executed_by,executed_at)
    VALUES (s,new_run,policy_id,p.version,preview_hash,cut,notice_total,attachment_total,
      version_total,discussion_total,manifest,core.actor(),now_ts);
  -- Metadata only: no title, body, discussion text, filename or storage key.
  INSERT INTO core.audit_events(school_id,id,actor_id,action,aggregate_id,aggregate_version,request_id)
    VALUES (s,gen_random_uuid(),core.actor(),'retention.executed',new_run,1,request);
  INSERT INTO core.outbox(school_id,id,actor_id,event_type,aggregate_id,aggregate_version,payload)
    VALUES (s,gen_random_uuid(),core.actor(),'retention.executed',new_run,1,
      jsonb_build_object('runId',new_run,'policyId',policy_id,'policyVersion',p.version,
        'noticesPurged',notice_total,'attachmentsPurged',attachment_total,
        'versionsPurged',version_total,'discussionsPurged',discussion_total));
  RETURN QUERY SELECT new_run,notice_total,attachment_total,version_total,discussion_total,now_ts;
END $$;

REVOKE ALL ON FUNCTION core.retention_cutoff(integer),core.retention_candidates(uuid,uuid,integer),
  core.retention_notice_state(uuid,uuid),
  core.retention_execute_command(uuid,uuid,integer,text,jsonb,uuid)
  FROM PUBLIC,stsf_app,stsf_worker;
GRANT EXECUTE ON FUNCTION core.retention_cutoff(integer),core.retention_candidates(uuid,uuid,integer),
  core.retention_notice_state(uuid,uuid),
  core.retention_execute_command(uuid,uuid,integer,text,jsonb,uuid)
  TO stsf_app;