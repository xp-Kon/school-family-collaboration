-- FR-03 discussion lock: the class teacher can close a published notice thread.
-- Closing never deletes or edits history: existing messages stay readable, only
-- new inserts stop. The lock is notice metadata, so it is a single boolean on
-- the notice row and every change bumps the notice version.

ALTER TABLE core.notifications ADD COLUMN discussion_locked boolean NOT NULL DEFAULT false;

-- Defense in depth: the insert policy repeats the lock check, so a write that
-- races the lock command is rejected by the database even if the API pre-check
-- observed the unlocked state.
DROP POLICY notice_discussion_create ON core.notice_discussion;
CREATE POLICY notice_discussion_create ON core.notice_discussion FOR INSERT TO stsf_app
  WITH CHECK (core.in_tenant(school_id) AND author_id=core.actor() AND EXISTS (
    SELECT 1 FROM core.notifications nt
    WHERE nt.school_id=school_id AND nt.id=notification_id AND nt.status='published'
      AND NOT nt.discussion_locked
      AND (core.teaches(school_id,nt.class_id)
        OR (NOT nt.hidden AND EXISTS (
          SELECT 1 FROM core.recipients r
          WHERE r.school_id=school_id AND r.notification_id=notification_id
            AND r.content_version=nt.content_version AND r.guardian_id=core.actor()
            AND core.linked(school_id,r.student_id,r.guardian_id))))));

-- Single write path. The caller must be a current teacher capability before and
-- after the school advisory lock (revocation may land while waiting). The
-- notification row lock serializes concurrent lock/unlock/publish commands.
-- 42501 means the notice is unavailable (missing, foreign, or outside the
-- caller's teaching scope); P0001 is a status/version conflict; 22023 is a
-- structurally invalid command.
CREATE FUNCTION core.notice_discussion_lock_command(s uuid,n uuid,expected integer,locked boolean,request uuid,event text)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,core AS $$
DECLARE
  nt core.notifications%ROWTYPE;
  next_version integer;
BEGIN
  IF NOT coalesce(core.in_tenant(s) AND core.valid_member(s,core.actor(),'teacher'),false) THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Discussion lock unavailable';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('stsf:school:'||s::text,0));
  IF NOT coalesce(core.in_tenant(s) AND core.valid_member(s,core.actor(),'teacher'),false) THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Discussion lock unavailable';
  END IF;
  IF locked IS NULL OR expected IS NULL OR expected < 1 OR request IS NULL
    OR event IS DISTINCT FROM (CASE WHEN locked THEN 'discussion.locked' ELSE 'discussion.unlocked' END) THEN
    RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid discussion lock input';
  END IF;
  SELECT * INTO nt FROM core.notifications WHERE school_id=s AND id=n FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Discussion lock unavailable';
  END IF;
  IF nt.status<>'published' OR expected IS DISTINCT FROM nt.version THEN
    RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Discussion lock conflict';
  END IF;
  IF NOT coalesce(core.teaches(s,nt.class_id),false) THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Discussion lock unavailable';
  END IF;
  UPDATE core.notifications SET discussion_locked=locked,version=version+1
    WHERE school_id=s AND id=n
    RETURNING version INTO next_version;
  -- Metadata only: no message text or recipient details enter audit or outbox.
  INSERT INTO core.audit_events(school_id,id,actor_id,action,aggregate_id,aggregate_version,request_id)
    VALUES (s,gen_random_uuid(),core.actor(),event,n,next_version,request);
  INSERT INTO core.outbox(school_id,id,actor_id,event_type,aggregate_id,aggregate_version,payload)
    VALUES (s,gen_random_uuid(),core.actor(),event,n,next_version,
      jsonb_build_object('notificationId',n,'locked',locked,'version',next_version));
  RETURN next_version;
END $$;

REVOKE ALL ON FUNCTION core.notice_discussion_lock_command(uuid,uuid,integer,boolean,uuid,text) FROM PUBLIC,stsf_app,stsf_worker;
GRANT EXECUTE ON FUNCTION core.notice_discussion_lock_command(uuid,uuid,integer,boolean,uuid,text) TO stsf_app;