CREATE OR REPLACE FUNCTION core.matched_leave(s uuid,n uuid) RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,core AS $$
  SELECT l.id FROM core.attendance_records a JOIN core.leave_requests l ON l.school_id=a.school_id AND l.student_id=a.student_id
    WHERE a.school_id=s AND a.id=n AND core.visible_attendance(s,n) AND core.visible_leave(s,l.id) AND l.status='approved'
      AND l.starts_at<=a.occurred_at AND l.ends_at>a.occurred_at ORDER BY l.starts_at,l.id LIMIT 1
$$;

CREATE FUNCTION core.leave_class_name(s uuid,n uuid) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,core AS $$
  SELECT c.name FROM core.leave_requests r JOIN core.classes c ON c.school_id=r.school_id AND c.id=r.class_id
    WHERE r.school_id=s AND r.id=n AND core.visible_leave(s,n)
$$;
CREATE FUNCTION core.attendance_class_name(s uuid,n uuid) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,core AS $$
  SELECT c.name FROM core.attendance_records r JOIN core.classes c ON c.school_id=r.school_id AND c.id=r.class_id
    WHERE r.school_id=s AND r.id=n AND core.visible_attendance(s,n)
$$;
REVOKE ALL ON FUNCTION core.leave_class_name(uuid,uuid),core.attendance_class_name(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION core.leave_class_name(uuid,uuid),core.attendance_class_name(uuid,uuid) TO stsf_app;
