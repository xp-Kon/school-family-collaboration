UPDATE protection.actors SET can_write=true,version=version+1
  WHERE actor_key='protector-reader-a' AND role='protector' AND NOT can_write;

CREATE FUNCTION protection.receivers_available(s uuid,c uuid) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,protection AS $$
  SELECT protection.case_allowed(s,c) AND EXISTS(
    SELECT 1 FROM protection.actors a WHERE a.school_id=s AND a.active AND a.role='protector'
      AND a.can_receive AND a.can_write
      AND NOT EXISTS(SELECT 1 FROM protection.case_conflicts x WHERE x.school_id=s AND x.case_id=c AND x.actor_id=a.id))
$$;
REVOKE ALL ON FUNCTION protection.receivers_available(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION protection.receivers_available(uuid,uuid) TO stsf_protected_app;
