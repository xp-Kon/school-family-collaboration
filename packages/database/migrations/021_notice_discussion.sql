-- FR-03 notice discussion: one append-only thread attached to a published
-- notice. A discussion message is a record only. It never becomes a fact,
-- commitment, receipt or approval, and it never mutates the notice, its
-- content versions, recipients or responses. There is no edit or delete
-- endpoint and no UPDATE/DELETE grant for any runtime role.
CREATE TABLE core.notice_discussion (
  school_id uuid NOT NULL,
  id uuid NOT NULL,
  notification_id uuid NOT NULL,
  author_id uuid NOT NULL,
  text text NOT NULL CHECK (length(btrim(text)) BETWEEN 1 AND 2000),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (school_id,id),
  FOREIGN KEY (school_id,notification_id) REFERENCES core.notifications(school_id,id),
  FOREIGN KEY (school_id,author_id) REFERENCES core.memberships(school_id,user_id)
);
CREATE INDEX notice_discussion_page ON core.notice_discussion(school_id,notification_id,id);

-- Defense in depth: even the migration/owner path cannot rewrite history.
CREATE FUNCTION core.notice_discussion_append_only() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,core AS $$
BEGIN
  RAISE EXCEPTION USING ERRCODE='55000',MESSAGE='Notice discussion is append-only';
END $$;
CREATE TRIGGER notice_discussion_append_only BEFORE UPDATE OR DELETE ON core.notice_discussion
  FOR EACH ROW EXECUTE FUNCTION core.notice_discussion_append_only();

ALTER TABLE core.notice_discussion ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.notice_discussion FORCE ROW LEVEL SECURITY;

-- Readers: the school teacher who teaches the notice class (any status), or a
-- guardian who is a current recipient of the published notice and still holds
-- a valid link. The predicate stays inline: no visible_* helper is used here,
-- and a hidden notice (FR-16) stays out of guardian view.
CREATE POLICY notice_discussion_read ON core.notice_discussion FOR SELECT TO stsf_app
  USING (core.in_tenant(school_id) AND EXISTS (
    SELECT 1 FROM core.notifications nt
    WHERE nt.school_id=school_id AND nt.id=notification_id
      AND (core.teaches(school_id,nt.class_id)
        OR (nt.status='published' AND NOT nt.hidden AND EXISTS (
          SELECT 1 FROM core.recipients r
          WHERE r.school_id=school_id AND r.notification_id=notification_id
            AND r.content_version=nt.content_version AND r.guardian_id=core.actor()
            AND core.linked(school_id,r.student_id,r.guardian_id))))));

-- Writes: only a published notice accepts discussion, and the author is always
-- the actor. Discussion is a record; it never writes receipts or approvals.
CREATE POLICY notice_discussion_create ON core.notice_discussion FOR INSERT TO stsf_app
  WITH CHECK (core.in_tenant(school_id) AND author_id=core.actor() AND EXISTS (
    SELECT 1 FROM core.notifications nt
    WHERE nt.school_id=school_id AND nt.id=notification_id AND nt.status='published'
      AND (core.teaches(school_id,nt.class_id)
        OR (NOT nt.hidden AND EXISTS (
          SELECT 1 FROM core.recipients r
          WHERE r.school_id=school_id AND r.notification_id=notification_id
            AND r.content_version=nt.content_version AND r.guardian_id=core.actor()
            AND core.linked(school_id,r.student_id,r.guardian_id))))));

REVOKE ALL ON core.notice_discussion FROM PUBLIC,stsf_app,stsf_worker;

-- Thread views assemble through SECURITY DEFINER context functions so author
-- names come from tenant rows the caller may not see directly. The visibility
-- predicate is re-judged inside each function; the application never joins
-- memberships for display names.
CREATE FUNCTION core.notice_discussion_context(s uuid,n uuid,after uuid,page_size integer)
RETURNS TABLE (id uuid, notification_id uuid, author_id uuid, author_name text, message text, version integer, created_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,core AS $$
  SELECT d.id,d.notification_id,d.author_id,m.display_name,d.text,d.version,d.created_at
    FROM core.notice_discussion d
    JOIN core.notifications nt ON nt.school_id=d.school_id AND nt.id=d.notification_id
    JOIN core.memberships m ON m.school_id=d.school_id AND m.user_id=d.author_id
    WHERE d.school_id=s AND d.notification_id=n
      AND (after IS NULL OR (d.created_at,d.id) > (SELECT x.created_at,x.id FROM core.notice_discussion x
        WHERE x.school_id=s AND x.notification_id=n AND x.id=after))
      AND core.in_tenant(s) AND core.valid_member(s,core.actor())
      AND (core.teaches(s,nt.class_id)
        OR (nt.status='published' AND NOT nt.hidden AND EXISTS (
          SELECT 1 FROM core.recipients r
          WHERE r.school_id=d.school_id AND r.notification_id=d.notification_id
            AND r.content_version=nt.content_version AND r.guardian_id=core.actor()
            AND core.linked(d.school_id,r.student_id,r.guardian_id))))
    ORDER BY d.created_at,d.id
    LIMIT greatest(1,least(page_size,51))
$$;

CREATE FUNCTION core.notice_discussion_item(s uuid,n uuid,m uuid)
RETURNS TABLE (id uuid, notification_id uuid, author_id uuid, author_name text, message text, version integer, created_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,core AS $$
  SELECT d.id,d.notification_id,d.author_id,m2.display_name,d.text,d.version,d.created_at
    FROM core.notice_discussion d
    JOIN core.notifications nt ON nt.school_id=d.school_id AND nt.id=d.notification_id
    JOIN core.memberships m2 ON m2.school_id=d.school_id AND m2.user_id=d.author_id
    WHERE d.school_id=s AND d.notification_id=n AND d.id=m
      AND core.in_tenant(s) AND core.valid_member(s,core.actor())
      AND (core.teaches(s,nt.class_id)
        OR (nt.status='published' AND NOT nt.hidden AND EXISTS (
          SELECT 1 FROM core.recipients r
          WHERE r.school_id=d.school_id AND r.notification_id=d.notification_id
            AND r.content_version=nt.content_version AND r.guardian_id=core.actor()
            AND core.linked(d.school_id,r.student_id,r.guardian_id))))
    LIMIT 1
$$;

REVOKE ALL ON FUNCTION core.notice_discussion_append_only(),core.notice_discussion_context(uuid,uuid,uuid,integer),core.notice_discussion_item(uuid,uuid,uuid) FROM PUBLIC,stsf_app,stsf_worker;
GRANT SELECT,INSERT ON core.notice_discussion TO stsf_app;
GRANT EXECUTE ON FUNCTION core.notice_discussion_context(uuid,uuid,uuid,integer),core.notice_discussion_item(uuid,uuid,uuid) TO stsf_app;