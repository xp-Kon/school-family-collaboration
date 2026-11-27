CREATE SCHEMA auth;
CREATE SCHEMA core;
REVOKE ALL ON SCHEMA auth, core FROM PUBLIC;

CREATE TABLE auth.accounts (
  id uuid PRIMARY KEY,
  actor_key text NOT NULL UNIQUE,
  display_name text NOT NULL,
  active boolean NOT NULL DEFAULT true
);
CREATE TABLE auth.sessions (
  token_hash text PRIMARY KEY CHECK (length(token_hash) = 64),
  account_id uuid NOT NULL REFERENCES auth.accounts(id),
  csrf_hash text NOT NULL CHECK (length(csrf_hash) = 64),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX sessions_expiry ON auth.sessions(expires_at);

CREATE TABLE core.schools (
  school_id uuid PRIMARY KEY,
  name text NOT NULL
);
CREATE TABLE core.memberships (
  school_id uuid NOT NULL REFERENCES core.schools(school_id),
  id uuid NOT NULL,
  user_id uuid NOT NULL REFERENCES auth.accounts(id),
  display_name text NOT NULL,
  role text NOT NULL CHECK (role IN ('teacher','guardian')),
  active boolean NOT NULL DEFAULT true,
  valid_from timestamptz NOT NULL DEFAULT now(),
  valid_to timestamptz,
  revoked_at timestamptz,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (school_id,id),
  UNIQUE (school_id,user_id),
  CHECK (valid_to IS NULL OR valid_to > valid_from)
);
CREATE TABLE core.classes (
  school_id uuid NOT NULL REFERENCES core.schools(school_id),
  id uuid NOT NULL,
  name text NOT NULL,
  PRIMARY KEY (school_id,id)
);
CREATE TABLE core.teaching_assignments (
  school_id uuid NOT NULL,
  teacher_id uuid NOT NULL,
  class_id uuid NOT NULL,
  active boolean NOT NULL DEFAULT true,
  valid_from timestamptz NOT NULL DEFAULT now(),
  valid_to timestamptz,
  PRIMARY KEY (school_id,teacher_id,class_id),
  FOREIGN KEY (school_id,teacher_id) REFERENCES core.memberships(school_id,user_id),
  FOREIGN KEY (school_id,class_id) REFERENCES core.classes(school_id,id),
  CHECK (valid_to IS NULL OR valid_to > valid_from)
);
CREATE TABLE core.students (
  school_id uuid NOT NULL,
  id uuid NOT NULL,
  class_id uuid NOT NULL,
  name text NOT NULL,
  active boolean NOT NULL DEFAULT true,
  PRIMARY KEY (school_id,id),
  FOREIGN KEY (school_id,class_id) REFERENCES core.classes(school_id,id)
);
CREATE TABLE core.guardian_links (
  school_id uuid NOT NULL,
  id uuid NOT NULL,
  guardian_id uuid NOT NULL,
  student_id uuid NOT NULL,
  verified boolean NOT NULL DEFAULT false,
  active boolean NOT NULL DEFAULT true,
  valid_from timestamptz NOT NULL DEFAULT now(),
  valid_to timestamptz,
  revoked_at timestamptz,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (school_id,id),
  UNIQUE (school_id,guardian_id,student_id),
  FOREIGN KEY (school_id,guardian_id) REFERENCES core.memberships(school_id,user_id),
  FOREIGN KEY (school_id,student_id) REFERENCES core.students(school_id,id),
  CHECK (valid_to IS NULL OR valid_to > valid_from)
);
CREATE TABLE core.notifications (
  school_id uuid NOT NULL,
  id uuid NOT NULL,
  class_id uuid NOT NULL,
  author_id uuid NOT NULL,
  title text NOT NULL CHECK (length(title) BETWEEN 1 AND 160),
  body text NOT NULL CHECK (length(body) BETWEEN 1 AND 10000),
  kind text NOT NULL CHECK (kind IN ('information','receipt','action')),
  due_at timestamptz,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','published','withdrawn')),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  content_version integer NOT NULL DEFAULT 0 CHECK (content_version >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (school_id,id),
  FOREIGN KEY (school_id,class_id) REFERENCES core.classes(school_id,id),
  FOREIGN KEY (school_id,author_id) REFERENCES core.memberships(school_id,user_id)
);
CREATE INDEX notifications_page ON core.notifications(school_id,id);
CREATE TABLE core.notification_versions (
  school_id uuid NOT NULL,
  notification_id uuid NOT NULL,
  content_version integer NOT NULL CHECK (content_version > 0),
  title text NOT NULL,
  body text NOT NULL,
  due_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (school_id,notification_id,content_version),
  FOREIGN KEY (school_id,notification_id) REFERENCES core.notifications(school_id,id)
);
CREATE TABLE core.recipients (
  school_id uuid NOT NULL,
  notification_id uuid NOT NULL,
  content_version integer NOT NULL,
  student_id uuid NOT NULL,
  guardian_id uuid NOT NULL,
  delivery text NOT NULL DEFAULT 'queued' CHECK (delivery IN ('queued','accepted','suppressed')),
  PRIMARY KEY (school_id,notification_id,content_version,student_id,guardian_id),
  FOREIGN KEY (school_id,notification_id,content_version) REFERENCES core.notification_versions(school_id,notification_id,content_version),
  FOREIGN KEY (school_id,student_id) REFERENCES core.students(school_id,id),
  FOREIGN KEY (school_id,guardian_id) REFERENCES core.memberships(school_id,user_id)
);
CREATE INDEX recipients_guardian ON core.recipients(school_id,guardian_id,notification_id,content_version);
CREATE TABLE core.responses (
  school_id uuid NOT NULL,
  notification_id uuid NOT NULL,
  content_version integer NOT NULL,
  student_id uuid NOT NULL,
  guardian_id uuid NOT NULL,
  type text NOT NULL CHECK (type IN ('read','received','participation')),
  value text CHECK (value IN ('yes','no')),
  channel text NOT NULL CHECK (channel IN ('online','phone','paper')),
  recorded_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (school_id,notification_id,content_version,student_id,guardian_id,type),
  FOREIGN KEY (school_id,notification_id,content_version,student_id,guardian_id)
    REFERENCES core.recipients(school_id,notification_id,content_version,student_id,guardian_id),
  FOREIGN KEY (school_id,recorded_by) REFERENCES core.memberships(school_id,user_id),
  CHECK ((type = 'participation' AND value IS NOT NULL) OR (type <> 'participation' AND value IS NULL))
);
CREATE TABLE core.privacy_requests (
  school_id uuid NOT NULL,
  id uuid NOT NULL,
  actor_id uuid NOT NULL,
  student_id uuid NOT NULL,
  type text NOT NULL CHECK (type IN ('access','correction','deletion')),
  details text NOT NULL CHECK (length(details) BETWEEN 1 AND 2000),
  status text NOT NULL DEFAULT 'received' CHECK (status = 'received'),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (school_id,id),
  FOREIGN KEY (school_id,actor_id) REFERENCES core.memberships(school_id,user_id),
  FOREIGN KEY (school_id,student_id) REFERENCES core.students(school_id,id)
);
CREATE TABLE core.audit_events (
  school_id uuid NOT NULL,
  id uuid NOT NULL,
  actor_id uuid NOT NULL,
  action text NOT NULL,
  aggregate_id uuid NOT NULL,
  aggregate_version integer NOT NULL,
  request_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (school_id,id),
  FOREIGN KEY (school_id,actor_id) REFERENCES core.memberships(school_id,user_id)
);
CREATE TABLE core.outbox (
  school_id uuid NOT NULL REFERENCES core.schools(school_id),
  id uuid NOT NULL,
  actor_id uuid NOT NULL,
  event_type text NOT NULL,
  aggregate_id uuid NOT NULL,
  aggregate_version integer NOT NULL,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','processing','completed','failed')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 5),
  available_at timestamptz NOT NULL DEFAULT now(),
  lease_until timestamptz,
  lease_token uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  PRIMARY KEY (school_id,id),
  FOREIGN KEY (school_id,actor_id) REFERENCES core.memberships(school_id,user_id)
);
CREATE INDEX outbox_claim ON core.outbox(school_id,status,available_at,lease_until);
CREATE TABLE core.inbox (
  school_id uuid NOT NULL,
  event_id uuid NOT NULL,
  processed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (school_id,event_id),
  FOREIGN KEY (school_id,event_id) REFERENCES core.outbox(school_id,id)
);
CREATE TABLE core.idempotency_keys (
  school_id uuid NOT NULL,
  actor_id uuid NOT NULL,
  action text NOT NULL,
  key text NOT NULL CHECK (length(key) BETWEEN 1 AND 128),
  body_hash text NOT NULL CHECK (length(body_hash) = 64),
  result jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (school_id,actor_id,action,key),
  FOREIGN KEY (school_id,actor_id) REFERENCES core.memberships(school_id,user_id)
);

-- Narrow, fixed-search-path predicate functions avoid recursive RLS queries. They
-- are owned only by the migration owner, never a login used by API or Worker.
CREATE FUNCTION core.actor() RETURNS uuid LANGUAGE sql STABLE AS $$
  SELECT nullif(current_setting('app.actor_id',true),'')::uuid
$$;
CREATE FUNCTION core.in_tenant(s uuid) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT s = nullif(current_setting('app.school_id',true),'')::uuid AND core.actor() IS NOT NULL
$$;
CREATE FUNCTION core.valid_member(s uuid, u uuid, r text DEFAULT NULL) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, core AS $$
  SELECT core.in_tenant(s) AND EXISTS (
    SELECT 1 FROM core.memberships m JOIN auth.accounts a ON a.id=m.user_id
    WHERE m.school_id=s AND m.user_id=u AND m.active AND a.active
      AND m.revoked_at IS NULL AND m.valid_from <= statement_timestamp()
      AND (m.valid_to IS NULL OR m.valid_to > statement_timestamp()) AND (r IS NULL OR m.role=r))
$$;
CREATE FUNCTION core.teaches(s uuid, c uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, core AS $$
  SELECT core.valid_member(s,core.actor(),'teacher') AND EXISTS (
    SELECT 1 FROM core.teaching_assignments t WHERE t.school_id=s AND t.class_id=c
      AND t.teacher_id=core.actor() AND t.active AND t.valid_from <= statement_timestamp()
      AND (t.valid_to IS NULL OR t.valid_to > statement_timestamp()))
$$;
CREATE FUNCTION core.linked(s uuid, student uuid, guardian uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, core AS $$
  SELECT core.valid_member(s,guardian,'guardian') AND EXISTS (
    SELECT 1 FROM core.guardian_links l JOIN core.students st ON st.school_id=l.school_id AND st.id=l.student_id
    WHERE l.school_id=s AND l.student_id=student AND l.guardian_id=guardian AND st.active
      AND l.active AND l.verified AND l.revoked_at IS NULL AND l.valid_from <= statement_timestamp()
      AND (l.valid_to IS NULL OR l.valid_to > statement_timestamp()))
$$;
CREATE FUNCTION core.visible_student(s uuid, student uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, core AS $$
  SELECT core.in_tenant(s) AND EXISTS (SELECT 1 FROM core.students st WHERE st.school_id=s AND st.id=student
    AND (core.teaches(s,st.class_id) OR core.linked(s,st.id,core.actor())))
$$;
CREATE FUNCTION core.teacher_for_student(s uuid, student uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, core AS $$
  SELECT core.in_tenant(s) AND EXISTS (SELECT 1 FROM core.students st WHERE st.school_id=s AND st.id=student AND core.teaches(s,st.class_id))
$$;
CREATE FUNCTION core.visible_class(s uuid, c uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, core AS $$
  SELECT core.teaches(s,c) OR EXISTS (SELECT 1 FROM core.students st WHERE st.school_id=s AND st.class_id=c AND core.linked(s,st.id,core.actor()))
$$;
CREATE FUNCTION core.teacher_for_notice(s uuid, n uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, core AS $$
  SELECT core.in_tenant(s) AND EXISTS (SELECT 1 FROM core.notifications nt WHERE nt.school_id=s AND nt.id=n AND core.teaches(s,nt.class_id))
$$;
CREATE FUNCTION core.visible_notice(s uuid, n uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, core AS $$
  SELECT core.in_tenant(s) AND EXISTS (SELECT 1 FROM core.notifications nt WHERE nt.school_id=s AND nt.id=n
    AND (core.teaches(s,nt.class_id) OR (nt.status='published' AND EXISTS (
      SELECT 1 FROM core.recipients r WHERE r.school_id=s AND r.notification_id=n
      AND r.content_version=nt.content_version AND r.guardian_id=core.actor()
      AND core.linked(s,r.student_id,r.guardian_id)))))
$$;
CREATE FUNCTION core.current_content(s uuid, n uuid, v integer) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, core AS $$
  SELECT core.in_tenant(s) AND EXISTS (SELECT 1 FROM core.notifications nt WHERE nt.school_id=s AND nt.id=n
    AND nt.status='published' AND nt.content_version=v)
$$;
CREATE FUNCTION core.visible_member(s uuid, u uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, core AS $$
  SELECT core.valid_member(s,core.actor()) AND (u=core.actor()
    OR EXISTS (SELECT 1 FROM core.guardian_links l WHERE l.school_id=s AND l.guardian_id=u AND core.teacher_for_student(s,l.student_id))
    OR EXISTS (SELECT 1 FROM core.teaching_assignments t WHERE t.school_id=s AND t.teacher_id=u AND core.visible_class(s,t.class_id)))
$$;

ALTER TABLE core.schools ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.schools FORCE ROW LEVEL SECURITY;
ALTER TABLE core.memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.memberships FORCE ROW LEVEL SECURITY;
ALTER TABLE core.classes ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.classes FORCE ROW LEVEL SECURITY;
ALTER TABLE core.teaching_assignments ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.teaching_assignments FORCE ROW LEVEL SECURITY;
ALTER TABLE core.students ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.students FORCE ROW LEVEL SECURITY;
ALTER TABLE core.guardian_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.guardian_links FORCE ROW LEVEL SECURITY;
ALTER TABLE core.notifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.notifications FORCE ROW LEVEL SECURITY;
ALTER TABLE core.notification_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.notification_versions FORCE ROW LEVEL SECURITY;
ALTER TABLE core.recipients ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.recipients FORCE ROW LEVEL SECURITY;
ALTER TABLE core.responses ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.responses FORCE ROW LEVEL SECURITY;
ALTER TABLE core.privacy_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.privacy_requests FORCE ROW LEVEL SECURITY;
ALTER TABLE core.audit_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.audit_events FORCE ROW LEVEL SECURITY;
ALTER TABLE core.outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.outbox FORCE ROW LEVEL SECURITY;
ALTER TABLE core.inbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.inbox FORCE ROW LEVEL SECURITY;
ALTER TABLE core.idempotency_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.idempotency_keys FORCE ROW LEVEL SECURITY;

CREATE POLICY schools_read ON core.schools FOR SELECT TO stsf_app USING (core.in_tenant(school_id) AND core.valid_member(school_id,core.actor()));
CREATE POLICY members_read ON core.memberships FOR SELECT TO stsf_app USING (core.in_tenant(school_id) AND core.visible_member(school_id,user_id));
CREATE POLICY classes_read ON core.classes FOR SELECT TO stsf_app USING (core.in_tenant(school_id) AND core.visible_class(school_id,id));
CREATE POLICY teaching_read ON core.teaching_assignments FOR SELECT TO stsf_app USING (core.in_tenant(school_id) AND teacher_id=core.actor() AND core.valid_member(school_id,core.actor(),'teacher'));
CREATE POLICY students_read ON core.students FOR SELECT TO stsf_app USING (core.in_tenant(school_id) AND core.visible_student(school_id,id));
CREATE POLICY links_read ON core.guardian_links FOR SELECT TO stsf_app USING (core.in_tenant(school_id) AND (core.teacher_for_student(school_id,student_id) OR (guardian_id=core.actor() AND core.linked(school_id,student_id,guardian_id))));
CREATE POLICY links_revoke ON core.guardian_links FOR UPDATE TO stsf_app USING (core.in_tenant(school_id) AND core.teacher_for_student(school_id,student_id)) WITH CHECK (core.in_tenant(school_id) AND core.teacher_for_student(school_id,student_id));
CREATE POLICY notices_read ON core.notifications FOR SELECT TO stsf_app USING (core.in_tenant(school_id) AND core.visible_notice(school_id,id));
CREATE POLICY notices_create ON core.notifications FOR INSERT TO stsf_app WITH CHECK (core.in_tenant(school_id) AND author_id=core.actor() AND core.teaches(school_id,class_id));
CREATE POLICY notices_update ON core.notifications FOR UPDATE TO stsf_app USING (core.in_tenant(school_id) AND core.teaches(school_id,class_id)) WITH CHECK (core.in_tenant(school_id) AND core.teaches(school_id,class_id));
CREATE POLICY versions_read ON core.notification_versions FOR SELECT TO stsf_app USING (core.in_tenant(school_id) AND (core.teacher_for_notice(school_id,notification_id) OR (core.current_content(school_id,notification_id,content_version) AND core.visible_notice(school_id,notification_id))));
CREATE POLICY versions_create ON core.notification_versions FOR INSERT TO stsf_app WITH CHECK (core.in_tenant(school_id) AND core.teacher_for_notice(school_id,notification_id));
CREATE POLICY recipients_read ON core.recipients FOR SELECT TO stsf_app USING (core.in_tenant(school_id) AND (core.teacher_for_notice(school_id,notification_id) OR (guardian_id=core.actor() AND core.linked(school_id,student_id,guardian_id) AND core.current_content(school_id,notification_id,content_version))));
CREATE POLICY recipients_create ON core.recipients FOR INSERT TO stsf_app WITH CHECK (core.in_tenant(school_id) AND core.teacher_for_notice(school_id,notification_id) AND core.linked(school_id,student_id,guardian_id));
CREATE POLICY responses_read ON core.responses FOR SELECT TO stsf_app USING (core.in_tenant(school_id) AND (core.teacher_for_notice(school_id,notification_id) OR (guardian_id=core.actor() AND core.linked(school_id,student_id,guardian_id) AND core.current_content(school_id,notification_id,content_version))));
CREATE POLICY responses_create ON core.responses FOR INSERT TO stsf_app WITH CHECK (core.in_tenant(school_id) AND recorded_by=core.actor() AND core.current_content(school_id,notification_id,content_version) AND core.linked(school_id,student_id,guardian_id) AND ((guardian_id=core.actor() AND channel='online') OR (core.teacher_for_notice(school_id,notification_id) AND core.teacher_for_student(school_id,student_id) AND channel IN ('phone','paper'))));
CREATE POLICY privacy_read ON core.privacy_requests FOR SELECT TO stsf_app USING (core.in_tenant(school_id) AND actor_id=core.actor() AND core.linked(school_id,student_id,core.actor()));
CREATE POLICY privacy_create ON core.privacy_requests FOR INSERT TO stsf_app WITH CHECK (core.in_tenant(school_id) AND actor_id=core.actor() AND core.linked(school_id,student_id,core.actor()));
CREATE POLICY audit_read ON core.audit_events FOR SELECT TO stsf_app USING (core.in_tenant(school_id) AND actor_id=core.actor() AND core.valid_member(school_id,core.actor()));
CREATE POLICY audit_create ON core.audit_events FOR INSERT TO stsf_app WITH CHECK (core.in_tenant(school_id) AND actor_id=core.actor() AND core.valid_member(school_id,core.actor()));
CREATE POLICY outbox_read ON core.outbox FOR SELECT TO stsf_app USING (core.in_tenant(school_id) AND actor_id=core.actor() AND core.valid_member(school_id,core.actor()));
CREATE POLICY outbox_create ON core.outbox FOR INSERT TO stsf_app WITH CHECK (core.in_tenant(school_id) AND actor_id=core.actor() AND core.valid_member(school_id,core.actor()));
CREATE POLICY keys_read ON core.idempotency_keys FOR SELECT TO stsf_app USING (core.in_tenant(school_id) AND actor_id=core.actor() AND core.valid_member(school_id,core.actor()));
CREATE POLICY keys_create ON core.idempotency_keys FOR INSERT TO stsf_app WITH CHECK (core.in_tenant(school_id) AND actor_id=core.actor() AND core.valid_member(school_id,core.actor()));

-- Worker cannot read notification bodies, sessions, privacy requests or responses.
CREATE POLICY worker_outbox ON core.outbox TO stsf_worker USING (core.in_tenant(school_id)) WITH CHECK (core.in_tenant(school_id));
CREATE POLICY worker_inbox ON core.inbox TO stsf_worker USING (core.in_tenant(school_id)) WITH CHECK (core.in_tenant(school_id));
CREATE POLICY worker_recipients ON core.recipients TO stsf_worker USING (core.in_tenant(school_id)) WITH CHECK (core.in_tenant(school_id));
CREATE POLICY worker_notices ON core.notifications FOR SELECT TO stsf_worker USING (core.in_tenant(school_id));

REVOKE ALL ON ALL FUNCTIONS IN SCHEMA core FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA auth, core FROM PUBLIC;
GRANT USAGE ON SCHEMA auth, core TO stsf_app;
GRANT USAGE ON SCHEMA core TO stsf_worker;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA core TO stsf_app;
GRANT EXECUTE ON FUNCTION core.actor(),core.in_tenant(uuid),core.valid_member(uuid,uuid,text),core.linked(uuid,uuid,uuid),core.current_content(uuid,uuid,integer) TO stsf_worker;
GRANT SELECT ON auth.accounts TO stsf_app;
GRANT SELECT,INSERT,DELETE ON auth.sessions TO stsf_app;
GRANT SELECT ON core.schools,core.memberships,core.classes,core.teaching_assignments,core.students,core.guardian_links,core.notifications,core.notification_versions,core.recipients,core.responses,core.privacy_requests,core.audit_events,core.outbox,core.idempotency_keys TO stsf_app;
GRANT INSERT ON core.notifications,core.notification_versions,core.recipients,core.responses,core.privacy_requests,core.audit_events,core.outbox,core.idempotency_keys TO stsf_app;
GRANT UPDATE (title,body,due_at,status,version,content_version,updated_at) ON core.notifications TO stsf_app;
GRANT UPDATE (active,revoked_at,version) ON core.guardian_links TO stsf_app;
GRANT SELECT ON core.outbox,core.inbox,core.recipients TO stsf_worker;
GRANT SELECT (school_id,id,status,content_version) ON core.notifications TO stsf_worker;
GRANT UPDATE (status,attempts,available_at,lease_until,lease_token,completed_at) ON core.outbox TO stsf_worker;
GRANT UPDATE (delivery) ON core.recipients TO stsf_worker;
GRANT INSERT ON core.inbox TO stsf_worker;
