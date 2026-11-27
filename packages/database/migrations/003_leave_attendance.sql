CREATE TABLE core.leave_policies (
  school_id uuid NOT NULL REFERENCES core.schools(school_id),
  version text NOT NULL,
  timezone text NOT NULL CHECK (timezone='Asia/Shanghai'),
  term_starts_at timestamptz NOT NULL,
  term_ends_at timestamptz NOT NULL CHECK (term_ends_at>term_starts_at),
  standard_max_hours integer NOT NULL CHECK (standard_max_hours>0),
  extended_max_hours integer NOT NULL CHECK (extended_max_hours>=standard_max_hours),
  PRIMARY KEY (school_id,version)
);
CREATE TABLE core.leave_policy_reviewers (
  school_id uuid NOT NULL,
  policy_version text NOT NULL,
  class_id uuid NOT NULL,
  user_id uuid NOT NULL,
  tier text NOT NULL CHECK (tier IN ('standard','extended')),
  PRIMARY KEY (school_id,policy_version,class_id,user_id),
  FOREIGN KEY (school_id,policy_version) REFERENCES core.leave_policies(school_id,version),
  FOREIGN KEY (school_id,class_id) REFERENCES core.classes(school_id,id),
  FOREIGN KEY (school_id,user_id) REFERENCES core.memberships(school_id,user_id)
);
CREATE TABLE core.leave_requests (
  school_id uuid NOT NULL,
  id uuid NOT NULL,
  student_id uuid NOT NULL,
  class_id uuid NOT NULL,
  applicant_id uuid NOT NULL,
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL CHECK (ends_at>starts_at),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','pending','approved','rejected','withdrawn')),
  version integer NOT NULL DEFAULT 1 CHECK (version>0),
  policy_version text NOT NULL,
  review_tier text NOT NULL CHECK (review_tier IN ('standard','extended')),
  submitted_at timestamptz,
  decided_at timestamptz,
  decided_by uuid,
  decision_note text CHECK (length(decision_note) BETWEEN 1 AND 500),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (school_id,id),
  FOREIGN KEY (school_id,student_id) REFERENCES core.students(school_id,id),
  FOREIGN KEY (school_id,class_id) REFERENCES core.classes(school_id,id),
  FOREIGN KEY (school_id,applicant_id) REFERENCES core.memberships(school_id,user_id),
  FOREIGN KEY (school_id,decided_by) REFERENCES core.memberships(school_id,user_id),
  FOREIGN KEY (school_id,policy_version) REFERENCES core.leave_policies(school_id,version)
);
CREATE INDEX leave_overlap ON core.leave_requests(school_id,student_id,starts_at,ends_at) WHERE status IN ('pending','approved');
CREATE TABLE core.leave_private_details (
  school_id uuid NOT NULL,
  request_id uuid NOT NULL,
  category text NOT NULL CHECK (category IN ('personal','health','other')),
  reason text NOT NULL CHECK (length(reason) BETWEEN 1 AND 2000),
  PRIMARY KEY (school_id,request_id),
  FOREIGN KEY (school_id,request_id) REFERENCES core.leave_requests(school_id,id)
);
CREATE TABLE core.leave_history (
  school_id uuid NOT NULL,
  request_id uuid NOT NULL,
  version integer NOT NULL CHECK (version>0),
  action text NOT NULL CHECK (action IN ('created','submitted','approved','rejected','withdrawn')),
  actor_id uuid NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (school_id,request_id,version),
  FOREIGN KEY (school_id,request_id) REFERENCES core.leave_requests(school_id,id),
  FOREIGN KEY (school_id,actor_id) REFERENCES core.memberships(school_id,user_id)
);
CREATE TABLE core.leave_deliveries (
  school_id uuid NOT NULL,
  request_id uuid NOT NULL,
  request_version integer NOT NULL,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','accepted','failed','unknown','suppressed')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 5),
  last_error text CHECK (last_error IN ('simulated_failure','simulated_timeout')),
  message_code text NOT NULL DEFAULT 'synthetic_leave_status_changed' CHECK (message_code='synthetic_leave_status_changed'),
  accepted_at timestamptz,
  PRIMARY KEY (school_id,request_id,request_version),
  FOREIGN KEY (school_id,request_id,request_version) REFERENCES core.leave_history(school_id,request_id,version)
);
CREATE TABLE core.attendance_records (
  school_id uuid NOT NULL,
  id uuid NOT NULL,
  student_id uuid NOT NULL,
  class_id uuid NOT NULL,
  attendance_date date NOT NULL,
  slot text NOT NULL CHECK (slot IN ('morning','afternoon')),
  kind text NOT NULL CHECK (kind IN ('arrived','departed','absent','late','missing_record')),
  verification text NOT NULL CHECK (verification IN ('pending','verified')),
  version integer NOT NULL DEFAULT 1 CHECK (version>0),
  occurred_at timestamptz NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT now(),
  source text NOT NULL CHECK (length(source) BETWEEN 1 AND 160),
  note text NOT NULL CHECK (length(note)<=2000),
  PRIMARY KEY (school_id,id),
  UNIQUE (school_id,student_id,attendance_date,slot),
  FOREIGN KEY (school_id,student_id) REFERENCES core.students(school_id,id),
  FOREIGN KEY (school_id,class_id) REFERENCES core.classes(school_id,id),
  CHECK (attendance_date=(occurred_at AT TIME ZONE 'Asia/Shanghai')::date)
);
CREATE INDEX attendance_page ON core.attendance_records(school_id,class_id,attendance_date,id);
CREATE TABLE core.attendance_revisions (
  school_id uuid NOT NULL,
  attendance_id uuid NOT NULL,
  id uuid NOT NULL,
  version integer NOT NULL CHECK (version>0),
  action text NOT NULL CHECK (action IN ('record','event','correction')),
  kind text NOT NULL CHECK (kind IN ('arrived','departed','absent','late','missing_record')),
  occurred_at timestamptz NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT now(),
  recorded_by uuid NOT NULL,
  source text NOT NULL CHECK (length(source) BETWEEN 1 AND 160),
  note text NOT NULL CHECK (length(note)<=2000),
  reason text,
  evidence text,
  PRIMARY KEY (school_id,id),
  UNIQUE (school_id,attendance_id,version),
  FOREIGN KEY (school_id,attendance_id) REFERENCES core.attendance_records(school_id,id),
  FOREIGN KEY (school_id,recorded_by) REFERENCES core.memberships(school_id,user_id),
  CHECK ((action='correction' AND length(reason) BETWEEN 1 AND 1000 AND length(evidence) BETWEEN 1 AND 2000 AND reason IS NOT NULL AND evidence IS NOT NULL)
    OR (action<>'correction' AND reason IS NULL AND evidence IS NULL))
);
CREATE TABLE core.attendance_work_items (
  school_id uuid NOT NULL,
  id uuid NOT NULL,
  attendance_id uuid NOT NULL,
  status text NOT NULL CHECK (status IN ('open','resolved')),
  owner_id uuid NOT NULL,
  next_action text NOT NULL CHECK (next_action IN ('verify_observation','verification_completed')),
  version integer NOT NULL DEFAULT 1 CHECK (version>0),
  PRIMARY KEY (school_id,id),
  UNIQUE (school_id,attendance_id),
  FOREIGN KEY (school_id,attendance_id) REFERENCES core.attendance_records(school_id,id),
  FOREIGN KEY (school_id,owner_id) REFERENCES core.memberships(school_id,user_id)
);
CREATE TABLE core.attendance_followups (
  school_id uuid NOT NULL,
  id uuid NOT NULL,
  attendance_id uuid NOT NULL,
  attendance_version integer NOT NULL,
  status text NOT NULL CHECK (status IN ('draft','invalidated')),
  version integer NOT NULL DEFAULT 1 CHECK (version>0),
  message_code text NOT NULL DEFAULT 'verify_attendance_observation' CHECK (message_code='verify_attendance_observation'),
  PRIMARY KEY (school_id,id),
  UNIQUE (school_id,attendance_id,attendance_version),
  FOREIGN KEY (school_id,attendance_id,attendance_version) REFERENCES core.attendance_revisions(school_id,attendance_id,version)
);

CREATE FUNCTION core.current_teacher(s uuid,c uuid,u uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,core AS $$
  SELECT core.valid_member(s,u,'teacher') AND EXISTS (SELECT 1 FROM core.teaching_assignments t
    WHERE t.school_id=s AND t.class_id=c AND t.teacher_id=u AND t.active AND t.valid_from<=statement_timestamp()
      AND (t.valid_to IS NULL OR t.valid_to>statement_timestamp()))
$$;
CREATE FUNCTION core.owns_leave(s uuid,n uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,core AS $$
  SELECT core.in_tenant(s) AND EXISTS (SELECT 1 FROM core.leave_requests r WHERE r.school_id=s AND r.id=n
    AND r.applicant_id=core.actor() AND core.linked(s,r.student_id,core.actor()))
$$;
CREATE FUNCTION core.visible_leave(s uuid,n uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,core AS $$
  SELECT core.in_tenant(s) AND EXISTS (SELECT 1 FROM core.leave_requests r JOIN core.students st ON st.school_id=r.school_id AND st.id=r.student_id
    WHERE r.school_id=s AND r.id=n AND ((r.applicant_id=core.actor() AND core.linked(s,r.student_id,core.actor()))
      OR (r.status<>'draft' AND st.active AND st.class_id=r.class_id AND core.teaches(s,r.class_id))))
$$;
CREATE FUNCTION core.can_review_leave(s uuid,n uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,core AS $$
  SELECT core.in_tenant(s) AND EXISTS (SELECT 1 FROM core.leave_requests r
    JOIN core.leave_policy_reviewers p ON p.school_id=r.school_id AND p.policy_version=r.policy_version AND p.class_id=r.class_id
    JOIN core.students st ON st.school_id=r.school_id AND st.id=r.student_id
    WHERE r.school_id=s AND r.id=n AND r.status<>'draft' AND r.applicant_id<>core.actor() AND p.user_id=core.actor()
      AND (r.review_tier='standard' OR p.tier='extended') AND st.active AND st.class_id=r.class_id AND core.teaches(s,r.class_id))
$$;
-- Only an authorized applicant's draft can ask this predicate. The answer is a
-- conflict bit, not another applicant's id, interval, reason or category.
CREATE FUNCTION core.leave_overlaps(s uuid,n uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,core AS $$
  SELECT core.owns_leave(s,n) AND EXISTS (SELECT 1 FROM core.leave_requests mine JOIN core.leave_requests other
    ON other.school_id=mine.school_id AND other.student_id=mine.student_id AND other.id<>mine.id
    WHERE mine.school_id=s AND mine.id=n AND mine.status='draft' AND other.status IN ('pending','approved')
      AND other.starts_at<mine.ends_at AND other.ends_at>mine.starts_at)
$$;
CREATE FUNCTION core.visible_attendance(s uuid,n uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,core AS $$
  SELECT core.in_tenant(s) AND EXISTS (SELECT 1 FROM core.attendance_records r JOIN core.students st ON st.school_id=r.school_id AND st.id=r.student_id
    WHERE r.school_id=s AND r.id=n AND st.active AND ((st.class_id=r.class_id AND core.teaches(s,r.class_id)) OR core.linked(s,r.student_id,core.actor())))
$$;
CREATE FUNCTION core.writes_attendance(s uuid,n uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,core AS $$
  SELECT core.in_tenant(s) AND EXISTS (SELECT 1 FROM core.attendance_records r JOIN core.students st ON st.school_id=r.school_id AND st.id=r.student_id
    WHERE r.school_id=s AND r.id=n AND st.active AND st.class_id=r.class_id AND core.teaches(s,r.class_id))
$$;
CREATE FUNCTION core.matched_leave(s uuid,n uuid) RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,core AS $$
  SELECT l.id FROM core.attendance_records a JOIN core.leave_requests l ON l.school_id=a.school_id AND l.student_id=a.student_id
    WHERE a.school_id=s AND a.id=n AND core.visible_attendance(s,n) AND l.status='approved'
      AND l.starts_at<=a.occurred_at AND l.ends_at>a.occurred_at ORDER BY l.starts_at,l.id LIMIT 1
$$;
-- A reassigned/deactivated owner is never presented as a current responsible teacher.
CREATE FUNCTION core.attendance_owner(s uuid,n uuid) RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,core AS $$
  SELECT t.teacher_id FROM core.attendance_records a JOIN core.teaching_assignments t ON t.school_id=a.school_id AND t.class_id=a.class_id
    LEFT JOIN core.attendance_work_items w ON w.school_id=a.school_id AND w.attendance_id=a.id
    WHERE a.school_id=s AND a.id=n AND core.visible_attendance(s,n) AND core.current_teacher(s,a.class_id,t.teacher_id)
    ORDER BY (t.teacher_id=w.owner_id) DESC,t.teacher_id LIMIT 1
$$;
-- Worker predicate exposes no private columns. The runtime worker never gets a
-- grant on leave_private_details or on attendance source/note/evidence.
CREATE FUNCTION core.deliverable_leave(s uuid,n uuid,v integer) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,core AS $$
  SELECT core.in_tenant(s) AND EXISTS (SELECT 1 FROM core.leave_requests r
    WHERE r.school_id=s AND r.id=n AND r.version=v AND r.status<>'draft' AND core.linked(s,r.student_id,r.applicant_id))
$$;

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['leave_policies','leave_policy_reviewers','leave_requests','leave_private_details','leave_history','leave_deliveries','attendance_records','attendance_revisions','attendance_work_items','attendance_followups'] LOOP
    EXECUTE format('ALTER TABLE core.%I ENABLE ROW LEVEL SECURITY',t);
    EXECUTE format('ALTER TABLE core.%I FORCE ROW LEVEL SECURITY',t);
    EXECUTE format('REVOKE ALL ON core.%I FROM PUBLIC',t);
  END LOOP;
END $$;
CREATE POLICY policies_read ON core.leave_policies FOR SELECT TO stsf_app USING (core.in_tenant(school_id) AND core.valid_member(school_id,core.actor()) AND EXISTS (SELECT 1 FROM core.classes c WHERE c.school_id=leave_policies.school_id));
CREATE POLICY reviewers_read ON core.leave_policy_reviewers FOR SELECT TO stsf_app USING (core.in_tenant(school_id) AND core.visible_class(school_id,class_id) AND core.current_teacher(school_id,class_id,user_id));
CREATE POLICY leave_read ON core.leave_requests FOR SELECT TO stsf_app USING (core.visible_leave(school_id,id));
CREATE POLICY leave_create ON core.leave_requests FOR INSERT TO stsf_app WITH CHECK (core.in_tenant(school_id) AND applicant_id=core.actor() AND core.linked(school_id,student_id,core.actor()) AND status='draft' AND EXISTS (SELECT 1 FROM core.students s WHERE s.school_id=leave_requests.school_id AND s.id=student_id AND s.class_id=leave_requests.class_id));
CREATE POLICY leave_update ON core.leave_requests FOR UPDATE TO stsf_app USING (core.owns_leave(school_id,id) OR core.can_review_leave(school_id,id)) WITH CHECK (core.owns_leave(school_id,id) OR core.can_review_leave(school_id,id));
CREATE POLICY private_read ON core.leave_private_details FOR SELECT TO stsf_app USING (core.owns_leave(school_id,request_id));
CREATE POLICY private_create ON core.leave_private_details FOR INSERT TO stsf_app WITH CHECK (core.owns_leave(school_id,request_id));
CREATE POLICY history_read ON core.leave_history FOR SELECT TO stsf_app USING (core.visible_leave(school_id,request_id));
CREATE POLICY history_create ON core.leave_history FOR INSERT TO stsf_app WITH CHECK (actor_id=core.actor() AND (core.owns_leave(school_id,request_id) OR core.can_review_leave(school_id,request_id)));
CREATE POLICY deliveries_read ON core.leave_deliveries FOR SELECT TO stsf_app USING (core.visible_leave(school_id,request_id));
CREATE POLICY deliveries_create ON core.leave_deliveries FOR INSERT TO stsf_app WITH CHECK ((core.owns_leave(school_id,request_id) OR core.can_review_leave(school_id,request_id)) AND status='queued' AND attempts=0 AND last_error IS NULL AND accepted_at IS NULL);
CREATE POLICY worker_deliveries ON core.leave_deliveries TO stsf_worker USING (core.in_tenant(school_id)) WITH CHECK (core.in_tenant(school_id));
-- Use candidate-row columns here: INSERT ON CONFLICT checks SELECT policies
-- before a STABLE predicate querying attendance_records can see the new row.
CREATE POLICY attendance_read ON core.attendance_records FOR SELECT TO stsf_app USING (core.in_tenant(school_id) AND EXISTS (
  SELECT 1 FROM core.students s WHERE s.school_id=attendance_records.school_id AND s.id=attendance_records.student_id AND s.active
    AND ((s.class_id=attendance_records.class_id AND core.teaches(attendance_records.school_id,attendance_records.class_id))
      OR core.linked(attendance_records.school_id,attendance_records.student_id,core.actor()))));
CREATE POLICY attendance_create ON core.attendance_records FOR INSERT TO stsf_app WITH CHECK (core.in_tenant(school_id) AND core.teaches(school_id,class_id) AND EXISTS (SELECT 1 FROM core.students s WHERE s.school_id=attendance_records.school_id AND s.id=student_id AND s.class_id=attendance_records.class_id AND s.active));
CREATE POLICY attendance_update ON core.attendance_records FOR UPDATE TO stsf_app USING (core.writes_attendance(school_id,id)) WITH CHECK (core.writes_attendance(school_id,id));
CREATE POLICY revisions_read ON core.attendance_revisions FOR SELECT TO stsf_app USING (core.visible_attendance(school_id,attendance_id));
CREATE POLICY revisions_create ON core.attendance_revisions FOR INSERT TO stsf_app WITH CHECK (recorded_by=core.actor() AND core.writes_attendance(school_id,attendance_id));
CREATE POLICY work_read ON core.attendance_work_items FOR SELECT TO stsf_app USING (core.visible_attendance(school_id,attendance_id));
CREATE POLICY work_create ON core.attendance_work_items FOR INSERT TO stsf_app WITH CHECK (owner_id=core.actor() AND core.writes_attendance(school_id,attendance_id));
CREATE POLICY work_update ON core.attendance_work_items FOR UPDATE TO stsf_app USING (core.writes_attendance(school_id,attendance_id)) WITH CHECK (owner_id=core.actor() AND core.writes_attendance(school_id,attendance_id));
CREATE POLICY followup_read ON core.attendance_followups FOR SELECT TO stsf_app USING (core.visible_attendance(school_id,attendance_id));
CREATE POLICY followup_create ON core.attendance_followups FOR INSERT TO stsf_app WITH CHECK (core.writes_attendance(school_id,attendance_id));
CREATE POLICY followup_update ON core.attendance_followups FOR UPDATE TO stsf_app USING (core.writes_attendance(school_id,attendance_id)) WITH CHECK (core.writes_attendance(school_id,attendance_id));

REVOKE ALL ON FUNCTION core.current_teacher(uuid,uuid,uuid),core.owns_leave(uuid,uuid),core.visible_leave(uuid,uuid),core.can_review_leave(uuid,uuid),core.leave_overlaps(uuid,uuid),core.visible_attendance(uuid,uuid),core.writes_attendance(uuid,uuid),core.matched_leave(uuid,uuid),core.attendance_owner(uuid,uuid),core.deliverable_leave(uuid,uuid,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION core.current_teacher(uuid,uuid,uuid),core.owns_leave(uuid,uuid),core.visible_leave(uuid,uuid),core.can_review_leave(uuid,uuid),core.leave_overlaps(uuid,uuid),core.visible_attendance(uuid,uuid),core.writes_attendance(uuid,uuid),core.matched_leave(uuid,uuid),core.attendance_owner(uuid,uuid) TO stsf_app;
GRANT EXECUTE ON FUNCTION core.deliverable_leave(uuid,uuid,integer) TO stsf_worker;
GRANT SELECT ON core.leave_policies,core.leave_policy_reviewers,core.leave_requests,core.leave_private_details,core.leave_history,core.leave_deliveries,core.attendance_records,core.attendance_revisions,core.attendance_work_items,core.attendance_followups TO stsf_app;
GRANT INSERT ON core.leave_requests,core.leave_private_details,core.leave_history,core.leave_deliveries,core.attendance_records,core.attendance_revisions,core.attendance_work_items,core.attendance_followups TO stsf_app;
GRANT UPDATE (status,version,submitted_at,decided_at,decided_by,decision_note,updated_at) ON core.leave_requests TO stsf_app;
GRANT UPDATE (kind,verification,version,occurred_at,recorded_at,source,note) ON core.attendance_records TO stsf_app;
GRANT UPDATE (status,owner_id,next_action,version) ON core.attendance_work_items TO stsf_app;
GRANT UPDATE (status,version) ON core.attendance_followups TO stsf_app;
GRANT SELECT ON core.leave_deliveries TO stsf_worker;
GRANT UPDATE (status,attempts,last_error,accepted_at) ON core.leave_deliveries TO stsf_worker;
