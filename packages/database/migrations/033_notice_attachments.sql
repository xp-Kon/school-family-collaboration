-- Notification attachments: the class teacher may add up to five small files
-- while a notice is still a draft. After publication the set is frozen: there is
-- no replace, delete or late-add path. Downloads follow the notice visibility
-- rule (the class teacher, or a current recipient of the published version).
--
-- Binary content lives outside PostgreSQL in a local isolated directory. This
-- table stores only bounded metadata, a SHA-256 checksum and a random storage
-- key. The original filename is metadata, never part of a path.
CREATE TABLE core.notice_attachments (
  school_id uuid NOT NULL,
  id uuid NOT NULL,
  notification_id uuid NOT NULL,
  filename text NOT NULL CHECK (length(filename) BETWEEN 1 AND 200
    AND filename !~ '[[:cntrl:]]' AND strpos(filename,'/')=0 AND strpos(filename,chr(92))=0
    AND filename NOT IN ('.','..')),
  mime_type text NOT NULL CHECK (mime_type IN ('application/pdf','image/png','image/jpeg','text/plain')),
  size_bytes integer NOT NULL CHECK (size_bytes BETWEEN 1 AND 2097152),
  sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  storage_key text NOT NULL UNIQUE,
  uploaded_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (school_id,id),
  FOREIGN KEY (school_id,notification_id) REFERENCES core.notifications(school_id,id),
  FOREIGN KEY (school_id,uploaded_by) REFERENCES core.memberships(school_id,user_id)
);
CREATE INDEX notice_attachments_notice ON core.notice_attachments(school_id,notification_id,id);

ALTER TABLE core.notice_attachments ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.notice_attachments FORCE ROW LEVEL SECURITY;

-- Read-only at the table level. The predicate mirrors the notice visibility
-- rule: the teacher of the notice class sees every status; a guardian sees files
-- only on a published, non-hidden notice whose CURRENT content version still
-- lists that guardian as a linked recipient. Withdrawn or hidden notices stop
-- guardian downloads immediately.
CREATE POLICY notice_attachments_read ON core.notice_attachments FOR SELECT TO stsf_app
  USING (core.in_tenant(school_id) AND core.valid_member(school_id,core.actor()) AND EXISTS (
    SELECT 1 FROM core.notifications nt
    WHERE nt.school_id=school_id AND nt.id=notification_id
      AND (core.teaches(school_id,nt.class_id)
        OR (nt.status='published' AND NOT nt.hidden AND EXISTS (
          SELECT 1 FROM core.recipients r
          WHERE r.school_id=school_id AND r.notification_id=notification_id
            AND r.content_version=nt.content_version AND r.guardian_id=core.actor()
            AND core.linked(school_id,r.student_id,r.guardian_id))))));

REVOKE ALL ON core.notice_attachments FROM PUBLIC,stsf_app,stsf_worker;

-- Listing goes through a SECURITY DEFINER function so the uploader display name
-- comes from the tenant membership and the visibility predicate is judged inside
-- the same statement. The storage key never leaves the database.
CREATE FUNCTION core.notice_attachment_context(s uuid,n uuid)
RETURNS TABLE (id uuid, notification_id uuid, filename text, mime_type text, size_bytes integer,
  sha256 text, uploaded_by uuid, uploader_name text, created_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,core AS $$
  SELECT a.id,a.notification_id,a.filename,a.mime_type,a.size_bytes,a.sha256,
    a.uploaded_by,m.display_name,a.created_at
    FROM core.notice_attachments a
    JOIN core.notifications nt ON nt.school_id=a.school_id AND nt.id=a.notification_id
    JOIN core.memberships m ON m.school_id=a.school_id AND m.user_id=a.uploaded_by
    WHERE a.school_id=s AND a.notification_id=n
      AND core.in_tenant(s) AND core.valid_member(s,core.actor())
      AND (core.teaches(s,nt.class_id)
        OR (nt.status='published' AND NOT nt.hidden AND EXISTS (
          SELECT 1 FROM core.recipients r
          WHERE r.school_id=a.school_id AND r.notification_id=a.notification_id
            AND r.content_version=nt.content_version AND r.guardian_id=core.actor()
            AND core.linked(a.school_id,r.student_id,r.guardian_id))))
    ORDER BY a.created_at,a.id
$$;

-- Single write path. Authorization is checked before and after the school
-- advisory lock (a revocation may land while waiting); the notice row lock
-- serializes upload against publish/withdraw. Only a current class teacher can
-- add to a draft, at most five files. 42501 means unavailable, P0001 means a
-- status/limit conflict, 22023 means structurally invalid metadata.
CREATE FUNCTION core.notice_attachment_add(s uuid,n uuid,attachment uuid,filename text,mime text,
  size integer,sha text,storage text,request uuid)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,core AS $$
DECLARE
  nt core.notifications%ROWTYPE;
  existing bigint;
BEGIN
  IF NOT coalesce(core.in_tenant(s) AND core.valid_member(s,core.actor(),'teacher'),false) THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Attachment upload unavailable';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('stsf:school:'||s::text,0));
  IF NOT coalesce(core.in_tenant(s) AND core.valid_member(s,core.actor(),'teacher'),false) THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Attachment upload unavailable';
  END IF;
  SELECT * INTO nt FROM core.notifications WHERE school_id=s AND id=n FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Attachment upload unavailable';
  END IF;
  IF nt.status<>'draft' THEN
    RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Attachment upload conflict';
  END IF;
  IF NOT coalesce(core.teaches(s,nt.class_id),false) THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Attachment upload unavailable';
  END IF;
  SELECT count(*) INTO existing FROM core.notice_attachments WHERE school_id=s AND notification_id=n;
  IF existing>=5 THEN
    RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Attachment upload conflict';
  END IF;
  IF attachment IS NULL OR request IS NULL OR filename IS NULL OR mime IS NULL
    OR size IS NULL OR sha IS NULL OR storage IS NULL
    OR length(btrim(filename)) NOT BETWEEN 1 AND 200 OR filename<>btrim(filename)
    OR filename ~ '[[:cntrl:]]' OR strpos(filename,'/')>0 OR strpos(filename,chr(92))>0
    OR filename IN ('.','..')
    OR mime NOT IN ('application/pdf','image/png','image/jpeg','text/plain')
    OR size<1 OR size>2097152
    OR sha !~ '^[0-9a-f]{64}$'
    OR storage !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    OR split_part(storage,'/',1)<>s::text THEN
    RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid attachment metadata';
  END IF;
  INSERT INTO core.notice_attachments(school_id,id,notification_id,filename,mime_type,size_bytes,sha256,storage_key,uploaded_by)
    VALUES (s,attachment,n,filename,mime,size,sha,storage,core.actor());
  -- Metadata only: the original filename, storage key and bytes never enter
  -- audit, outbox or idempotency records.
  INSERT INTO core.audit_events(school_id,id,actor_id,action,aggregate_id,aggregate_version,request_id)
    VALUES (s,gen_random_uuid(),core.actor(),'notification.attachment_added',attachment,1,request);
  INSERT INTO core.outbox(school_id,id,actor_id,event_type,aggregate_id,aggregate_version,payload)
    VALUES (s,gen_random_uuid(),core.actor(),'notification.attachment_added',attachment,1,
      jsonb_build_object('attachmentId',attachment,'notificationId',n,'sizeBytes',size,
        'mimeType',mime,'version',1));
  RETURN attachment;
END $$;

REVOKE ALL ON FUNCTION core.notice_attachment_context(uuid,uuid),
  core.notice_attachment_add(uuid,uuid,uuid,text,text,integer,text,text,uuid)
  FROM PUBLIC,stsf_app,stsf_worker;
GRANT SELECT ON core.notice_attachments TO stsf_app;
GRANT EXECUTE ON FUNCTION core.notice_attachment_context(uuid,uuid),
  core.notice_attachment_add(uuid,uuid,uuid,text,text,integer,text,text,uuid) TO stsf_app;