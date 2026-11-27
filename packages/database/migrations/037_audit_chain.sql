-- Audit integrity chain. core.audit_events stays append-only for the runtime
-- roles; every event inserted by a business command receives a link to the
-- previous event hash of the same school and a SHA-256 over the fixed event
-- columns. Triggers only fill the two new columns and never reject an insert.
-- Historical rows keep NULL hashes so existing row counts and actions do not
-- change meaning.
ALTER TABLE core.audit_events
  ADD COLUMN prev_hash text,
  ADD COLUMN entry_hash text,
  ADD COLUMN chain_seq bigint;
CREATE SEQUENCE core.audit_chain_seq;
CREATE UNIQUE INDEX audit_events_chain_seq ON core.audit_events(chain_seq) WHERE chain_seq IS NOT NULL;
CREATE INDEX audit_events_chain_order ON core.audit_events(school_id,chain_seq);

-- BEFORE INSERT: serialize the school chain for the surrounding transaction,
-- take the last hashed entry (created_at DESC, id DESC), and hash the event.
-- Reading the table here needs definer rights because the runtime role only
-- sees its own audit rows under RLS.
CREATE FUNCTION core.audit_chain_hash() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,core AS $$
DECLARE
  v_prev text;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('stsf:audit:'||NEW.school_id::text,0));
  IF NEW.created_at IS NULL THEN NEW.created_at := clock_timestamp(); END IF;
  NEW.chain_seq := nextval('core.audit_chain_seq');
  SELECT e.entry_hash INTO v_prev FROM core.audit_events e
    WHERE e.school_id=NEW.school_id AND e.entry_hash IS NOT NULL
    ORDER BY e.chain_seq DESC LIMIT 1;
  NEW.prev_hash := coalesce(v_prev,repeat('0',64));
  NEW.entry_hash := encode(sha256(convert_to(concat_ws('|',NEW.prev_hash,NEW.chain_seq,NEW.school_id,NEW.id,NEW.actor_id,
    NEW.action,NEW.aggregate_id,NEW.aggregate_version,NEW.request_id,NEW.created_at),'UTF8')),'hex');
  RETURN NEW;
END $$;

CREATE TRIGGER audit_chain_hash BEFORE INSERT ON core.audit_events
  FOR EACH ROW EXECUTE FUNCTION core.audit_chain_hash();

-- Verification walks the hashed rows in chain order, recomputes every entry
-- hash from the stored columns and checks each prev_hash against the preceding
-- entry hash. A missing link, a changed column or a broken chain head all count
-- as broken; the first broken event id is reported for investigation. Locking
-- the same advisory key keeps a concurrent append from splitting the read.
CREATE FUNCTION core.audit_chain_verify(s uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,core AS $$
DECLARE
  v_prev text := repeat('0',64);
  v_checked integer := 0;
  v_broken integer := 0;
  v_first uuid;
  v_head text;
  v_last timestamptz;
  v_hash text;
  r record;
BEGIN
  IF NOT coalesce(core.valid_member(s,core.actor(),'school_admin'),false) THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Audit chain unavailable';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('stsf:audit:'||s::text,0));
  FOR r IN SELECT school_id,id,actor_id,action,aggregate_id,aggregate_version,request_id,created_at,prev_hash,entry_hash,chain_seq
    FROM core.audit_events WHERE school_id=s AND entry_hash IS NOT NULL ORDER BY chain_seq
  LOOP
    v_checked := v_checked + 1;
    v_hash := encode(sha256(convert_to(concat_ws('|',r.prev_hash,r.chain_seq,r.school_id,r.id,r.actor_id,r.action,
      r.aggregate_id,r.aggregate_version,r.request_id,r.created_at),'UTF8')),'hex');
    IF r.prev_hash IS DISTINCT FROM v_prev OR r.entry_hash IS DISTINCT FROM v_hash THEN
      v_broken := v_broken + 1;
      v_first := coalesce(v_first,r.id);
    END IF;
    v_prev := r.entry_hash;
    v_head := r.entry_hash;
    v_last := r.created_at;
  END LOOP;
  RETURN jsonb_build_object('checked',v_checked,'broken',v_broken,'firstBrokenId',v_first,
    'headHash',v_head,'lastEntryAt',v_last);
END $$;

REVOKE ALL ON FUNCTION core.audit_chain_hash(),core.audit_chain_verify(uuid) FROM PUBLIC,stsf_app,stsf_worker;
GRANT EXECUTE ON FUNCTION core.audit_chain_verify(uuid) TO stsf_app;