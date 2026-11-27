-- docs/09 §3.4 item 16: bound the growth of core.idempotency_keys.
-- A global maintenance query filters by age only, so created_at leads the index.
CREATE INDEX idempotency_keys_created_at ON core.idempotency_keys(created_at);

-- Only the migration owner may execute this SECURITY DEFINER routine, which
-- deletes rows across every school in one bounded statement. PUBLIC keeps no
-- EXECUTE privilege (001 revoked defaults, this routine is created later) and
-- no runtime role gains table-level DELETE. Existing RLS policies, grants and
-- read/write paths are unchanged.
CREATE FUNCTION core.cleanup_idempotency_keys(retention interval)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, core AS $$
DECLARE
  removed integer;
BEGIN
  IF retention IS NULL OR retention <= interval '0' THEN
    RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='Retention must be a positive interval';
  END IF;
  DELETE FROM core.idempotency_keys WHERE created_at < statement_timestamp() - retention;
  GET DIAGNOSTICS removed = ROW_COUNT;
  RETURN removed;
END $$;

REVOKE ALL ON FUNCTION core.cleanup_idempotency_keys(interval) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION core.cleanup_idempotency_keys(interval) TO stsf_worker;