-- Expose only a conflict bit for an authorized current recipient, not another
-- guardian's response. The API calls this before inserting under its school lock.
CREATE FUNCTION core.participation_conflicts(school uuid, notice uuid, version integer, student uuid, guardian uuid, value text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, core AS $$
  SELECT CASE WHEN core.in_tenant($1)
    AND core.current_content($1,$2,$3)
    AND core.visible_notice($1,$2)
    AND $6 IN ('yes','no')
    AND core.linked($1,$4,$5)
    AND EXISTS (
      SELECT 1 FROM core.recipients r
      JOIN core.notifications n ON n.school_id=r.school_id AND n.id=r.notification_id
      JOIN core.students st ON st.school_id=r.school_id AND st.id=r.student_id
      WHERE r.school_id=$1 AND r.notification_id=$2 AND r.content_version=$3
        AND r.student_id=$4 AND r.guardian_id=$5 AND st.class_id=n.class_id AND n.kind='action'
        AND ($5=core.actor() OR (core.teaches($1,n.class_id) AND core.teacher_for_student($1,$4))))
  THEN EXISTS (
    SELECT 1 FROM core.responses r
    WHERE r.school_id=$1 AND r.notification_id=$2 AND r.content_version=$3
      AND r.student_id=$4 AND r.guardian_id<>$5 AND r.type='participation' AND r.value<>$6)
  ELSE false END
$$;

REVOKE ALL ON FUNCTION core.participation_conflicts(uuid,uuid,integer,uuid,uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION core.participation_conflicts(uuid,uuid,integer,uuid,uuid,text) TO stsf_app;
