-- One natural person may be both a teacher and a guardian in the same school.
-- The membership row keeps one primary role (and every composite foreign key
-- keeps referencing that single row), while capability checks union the other
-- side when the persisted relationship proves it:
--   * a teacher-capability member with a current verified guardian link may act
--     as a guardian for that child;
--   * a guardian-capability member with a current teaching assignment may act as
--     a teacher for the classes they teach.
-- Acting is explicit: the API only honours the X-Acting-Capability header when
-- the corresponding capability check below is true, and every module still
-- re-checks visibility/role rows. No second membership, no cross-school move.

CREATE OR REPLACE FUNCTION core.valid_member(s uuid, u uuid, r text DEFAULT NULL) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, core AS $$
  SELECT core.in_tenant(s) AND EXISTS (
    SELECT 1 FROM core.memberships m JOIN auth.accounts a ON a.id=m.user_id
    WHERE m.school_id=s AND m.user_id=u AND m.active AND a.active
      AND m.revoked_at IS NULL AND m.valid_from <= statement_timestamp()
      AND (m.valid_to IS NULL OR m.valid_to > statement_timestamp())
      AND (r IS NULL OR m.role=r
        OR (r='teacher' AND m.role IN ('grade_lead','school_admin'))
        OR (r='guardian' AND m.role='parent_committee')
        OR (r='guardian' AND m.role IN ('teacher','grade_lead','school_admin','health_worker')
          AND EXISTS (
            SELECT 1 FROM core.guardian_links l
            JOIN core.students st ON st.school_id=l.school_id AND st.id=l.student_id
            WHERE l.school_id=s AND l.guardian_id=u AND l.verified AND l.active
              AND l.revoked_at IS NULL AND st.active
              AND l.valid_from <= statement_timestamp()
              AND (l.valid_to IS NULL OR l.valid_to > statement_timestamp())))
        OR (r='teacher' AND m.role IN ('guardian','parent_committee')
          AND EXISTS (
            SELECT 1 FROM core.teaching_assignments t
            WHERE t.school_id=s AND t.teacher_id=u AND t.active
              AND t.valid_from <= statement_timestamp()
              AND (t.valid_to IS NULL OR t.valid_to > statement_timestamp())))))
$$;