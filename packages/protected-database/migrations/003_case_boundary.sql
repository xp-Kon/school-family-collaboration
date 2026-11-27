ALTER FUNCTION protection.owner_available(uuid,uuid) RENAME TO owner_available_internal;
REVOKE ALL ON FUNCTION protection.owner_available_internal(uuid,uuid) FROM stsf_protected_app;

CREATE FUNCTION protection.owner_available(s uuid,c uuid) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,protection AS $$
  SELECT protection.case_allowed(s,c) AND protection.owner_available_internal(s,c)
$$;
REVOKE ALL ON FUNCTION protection.owner_available(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION protection.owner_available(uuid,uuid) TO stsf_protected_app;

CREATE OR REPLACE FUNCTION protection.queue_allowed(s uuid,c uuid) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,protection AS $$
  SELECT protection.context_ok(s) AND current_setting('app.purpose',true) IN ('intake','case_support')
    AND EXISTS(SELECT 1 FROM protection.actors WHERE school_id=s AND id=protection.actor() AND active AND role='protector' AND can_receive AND can_write)
    AND NOT EXISTS(SELECT 1 FROM protection.case_conflicts WHERE school_id=s AND case_id=c AND actor_id=protection.actor())
    AND EXISTS(SELECT 1 FROM protection.cases WHERE school_id=s AND id=c)
    AND NOT protection.owner_available_internal(s,c)
$$;

CREATE FUNCTION protection.guard_case_update() RETURNS trigger
  LANGUAGE plpgsql SET search_path=pg_catalog,protection AS $$
DECLARE e record; outstanding integer:=0; reviewed boolean:=false; responded boolean:=false;
BEGIN
  IF current_user<>'stsf_protected_app' THEN RETURN NEW; END IF;
  IF NEW.version<>OLD.version+1 THEN RAISE EXCEPTION 'version conflict' USING ERRCODE='P0409'; END IF;
  IF NEW.status=OLD.status AND NEW.round=OLD.round THEN RETURN NEW; END IF;
  IF protection.is_student(OLD.school_id) THEN
    IF OLD.status<>'closed' OR NEW.status<>'appealed' OR NEW.round<>OLD.round+1
      OR NOT EXISTS(SELECT 1 FROM protection.entries WHERE school_id=OLD.school_id AND case_id=OLD.id
        AND author_id=protection.actor() AND kind='appeal' AND round=NEW.round) THEN
      RAISE EXCEPTION 'transition unavailable' USING ERRCODE='P0409';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.round<>OLD.round OR NOT ((OLD.status IN ('received','appealed') AND NEW.status='in_progress')
    OR (OLD.status='in_progress' AND NEW.status='review_pending')
    OR (OLD.status='review_pending' AND NEW.status='closed')) THEN
    RAISE EXCEPTION 'transition unavailable' USING ERRCODE='P0409';
  END IF;
  IF NEW.status='closed' THEN
    FOR e IN SELECT kind FROM protection.entries WHERE school_id=OLD.school_id AND case_id=OLD.id AND round=OLD.round ORDER BY created_at,id LOOP
      IF e.kind='review' THEN reviewed:=true; END IF;
      IF e.kind='response' THEN responded:=true; END IF;
      IF e.kind='referral' THEN outstanding:=outstanding+1; END IF;
      IF e.kind='receipt' AND outstanding>0 THEN outstanding:=outstanding-1; END IF;
    END LOOP;
    IF NOT reviewed OR NOT responded OR outstanding>0 THEN RAISE EXCEPTION 'review incomplete' USING ERRCODE='P0409'; END IF;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION protection.guard_case_update() FROM PUBLIC;
CREATE TRIGGER guard_case_update BEFORE UPDATE ON protection.cases FOR EACH ROW EXECUTE FUNCTION protection.guard_case_update();
