-- 005:待接收队列与 claim 的案件状态边界。
-- 001:127-137 与 003:11-18 的 queue_allowed/queue 只校验人员资质、冲突回避与案件存在，
-- 因此任何案件（含 closed、appealed）在 owner 的 write 授权到期后都会重新进入待接收队列，
-- 任意 can_receive 人员 claim 后由 claim 自行写入 write 授权并读到全案正文。
-- 这里把排队与领取收紧到 waiting、received 两个状态；closed/appealed 只能走显式 grant。
-- 其余既有校验（context、purpose、protector 资质、冲突、owner 不可用）原样保留。
-- 只追加新迁移，001/002/003/004 的字节内容不变（setup 会校验已应用迁移的 checksum）。

CREATE OR REPLACE FUNCTION protection.queue_allowed(s uuid,c uuid) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,protection AS $$
  SELECT protection.context_ok(s) AND current_setting('app.purpose',true) IN ('intake','case_support')
    AND EXISTS(SELECT 1 FROM protection.actors WHERE school_id=s AND id=protection.actor() AND active AND role='protector' AND can_receive AND can_write)
    AND NOT EXISTS(SELECT 1 FROM protection.case_conflicts WHERE school_id=s AND case_id=c AND actor_id=protection.actor())
    AND EXISTS(SELECT 1 FROM protection.cases WHERE school_id=s AND id=c AND status IN ('waiting','received'))
    AND NOT protection.owner_available_internal(s,c)
$$;
REVOKE ALL ON FUNCTION protection.queue_allowed(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION protection.queue_allowed(uuid,uuid) TO stsf_protected_app;

CREATE OR REPLACE FUNCTION protection.queue(s uuid) RETURNS TABLE(id uuid,version integer,submitted_at timestamptz,staffing text)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,protection AS $$
  SELECT n.id,n.version,n.submitted_at,CASE WHEN n.owner_id IS NULL THEN 'waiting' ELSE 'unavailable' END
    FROM protection.cases n WHERE n.school_id=s AND n.status IN ('waiting','received') AND protection.queue_allowed(s,n.id)
$$;
REVOKE ALL ON FUNCTION protection.queue(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION protection.queue(uuid) TO stsf_protected_app;

-- Defense in depth: even a direct SQL call reaches claim with the same status guard,
-- so no closed/appealed case can be re-owned through the receiving path.
CREATE OR REPLACE FUNCTION protection.claim(s uuid,c uuid,v integer,g uuid) RETURNS integer
  LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,protection AS $$
DECLARE n protection.cases; BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('stsf:protected:' || s,0));
  IF NOT COALESCE(protection.queue_allowed(s,c),false) THEN RAISE EXCEPTION 'unavailable' USING ERRCODE='P0404'; END IF;
  SELECT * INTO n FROM protection.cases WHERE school_id=s AND id=c FOR UPDATE;
  IF n.status NOT IN ('waiting','received') THEN RAISE EXCEPTION 'unavailable' USING ERRCODE='P0404'; END IF;
  IF n.version<>v THEN RAISE EXCEPTION 'version conflict' USING ERRCODE='P0409'; END IF;
  UPDATE protection.case_access SET revoked_at=clock_timestamp(),version=version+1 WHERE school_id=s AND case_id=c AND actor_id=n.owner_id AND revoked_at IS NULL;
  INSERT INTO protection.case_access(school_id,id,case_id,actor_id,approved_by,permission,expires_at)
    VALUES(s,g,c,protection.actor(),protection.actor(),'write',statement_timestamp()+interval '24 hours');
  UPDATE protection.cases SET owner_id=protection.actor(),received_at=clock_timestamp(),updated_at=clock_timestamp(),version=version+1,
    status=CASE WHEN status='waiting' THEN 'received' ELSE status END WHERE school_id=s AND id=c;
  RETURN v+1;
END $$;
REVOKE ALL ON FUNCTION protection.claim(uuid,uuid,integer,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION protection.claim(uuid,uuid,integer,uuid) TO stsf_protected_app;