-- FR-15 controlled student import (AT-19: wrong-school rejection, preflight
-- then confirm, partial skips verifiable). The two-step flow is stateless:
-- analyze returns a deterministic preview hash; commit re-computes the same
-- hash over the submitted content, so any edit between the steps is a 409 and
-- the caller must re-analyze. The job table records only counts and the hash:
-- imported names live in core.students, never in an import payload.
CREATE TABLE core.import_jobs (
  school_id uuid NOT NULL,
  id uuid NOT NULL,
  class_id uuid NOT NULL,
  row_count integer NOT NULL CHECK (row_count BETWEEN 1 AND 200),
  created_count integer NOT NULL CHECK (created_count >= 0),
  skipped_count integer NOT NULL CHECK (skipped_count >= 0),
  preview_hash text NOT NULL CHECK (preview_hash ~ '^[0-9a-f]{64}$'),
  status text NOT NULL CHECK (status IN ('applied','failed')),
  created_by uuid NOT NULL,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (school_id,id),
  FOREIGN KEY (school_id,class_id) REFERENCES core.classes(school_id,id),
  FOREIGN KEY (school_id,created_by) REFERENCES core.memberships(school_id,user_id),
  CHECK (created_count + skipped_count <= row_count)
);
CREATE INDEX import_jobs_page ON core.import_jobs(school_id,id);

-- Class-scoped roster creation for the importing teacher only. The existing
-- students_read policy still governs visibility, so a student created here is
-- immediately readable exactly by the teachers of that class.
CREATE POLICY students_import ON core.students FOR INSERT TO stsf_app
  WITH CHECK (core.in_tenant(school_id) AND core.teaches(school_id,class_id));

ALTER TABLE core.import_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.import_jobs FORCE ROW LEVEL SECURITY;
REVOKE ALL ON core.import_jobs FROM PUBLIC,stsf_app,stsf_worker;
-- Metadata-only row: SELECT+INSERT for the application role, no UPDATE/DELETE.
GRANT SELECT,INSERT ON core.import_jobs TO stsf_app;
GRANT INSERT (school_id,id,class_id,name,active) ON core.students TO stsf_app;

-- Teachers see the import log of their own school; guardians see nothing.
-- Cross-tenant rows never appear because the tenant context gates the policy.
CREATE POLICY import_jobs_read ON core.import_jobs FOR SELECT TO stsf_app
  USING (core.in_tenant(school_id) AND core.valid_member(school_id,core.actor(),'teacher'));
CREATE POLICY import_jobs_create ON core.import_jobs FOR INSERT TO stsf_app
  WITH CHECK (core.in_tenant(school_id) AND core.valid_member(school_id,core.actor(),'teacher')
    AND created_by=core.actor());