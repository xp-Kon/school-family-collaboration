-- FR-12 governance and co-building. Three additive tables:
--   * governance_proposals: guardian suggestions and teacher-published agenda
--     items. Create/close run only through one tenant/actor-bound command so
--     the school lock plus row version guard the state change (no direct
--     INSERT/UPDATE grant for runtime roles).
--   * governance_feedback: a controlled application-layer INSERT. The SELECT
--     policy is "the author, or a teacher of the same school": family feedback
--     is never public.
--   * rule_versions: append-only version history; a repeated version number is
--     rejected by the unique key (409 at the API), and UPDATE/DELETE are both
--     ungranted and blocked by a trigger.
CREATE TABLE core.governance_proposals (
  school_id uuid NOT NULL,
  id uuid NOT NULL,
  title text NOT NULL CHECK (length(btrim(title)) BETWEEN 1 AND 200),
  body text NOT NULL CHECK (length(btrim(body)) BETWEEN 1 AND 4000),
  kind text NOT NULL CHECK (kind IN ('suggestion','agenda')),
  proposer_id uuid NOT NULL,
  state text NOT NULL DEFAULT 'open' CHECK (state IN ('open','closed')),
  minutes text CHECK (minutes IS NULL OR length(btrim(minutes)) BETWEEN 1 AND 4000),
  closed_by uuid,
  closed_at timestamptz,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (school_id,id),
  FOREIGN KEY (school_id,proposer_id) REFERENCES core.memberships(school_id,user_id),
  FOREIGN KEY (school_id,closed_by) REFERENCES core.memberships(school_id,user_id),
  CHECK (state='open' OR (minutes IS NOT NULL AND closed_by IS NOT NULL AND closed_at IS NOT NULL)),
  CHECK (state='closed' OR (minutes IS NULL AND closed_by IS NULL AND closed_at IS NULL))
);

CREATE TABLE core.governance_feedback (
  school_id uuid NOT NULL,
  id uuid NOT NULL,
  proposal_id uuid NOT NULL,
  author_id uuid NOT NULL,
  text text NOT NULL CHECK (length(btrim(text)) BETWEEN 1 AND 2000),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (school_id,id),
  FOREIGN KEY (school_id,proposal_id) REFERENCES core.governance_proposals(school_id,id),
  FOREIGN KEY (school_id,author_id) REFERENCES core.memberships(school_id,user_id)
);

CREATE TABLE core.rule_versions (
  school_id uuid NOT NULL,
  id uuid NOT NULL,
  rule_key text NOT NULL CHECK (length(btrim(rule_key)) BETWEEN 1 AND 100),
  version_number integer NOT NULL CHECK (version_number > 0),
  content text NOT NULL CHECK (length(btrim(content)) BETWEEN 1 AND 4000),
  effective_from timestamptz NOT NULL,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (school_id,id),
  UNIQUE (school_id,rule_key,version_number),
  FOREIGN KEY (school_id,created_by) REFERENCES core.memberships(school_id,user_id)
);

-- Rule history is append-only for every role, including the migration owner.
CREATE FUNCTION core.rule_versions_append_only() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,core AS $$
BEGIN
  RAISE EXCEPTION USING ERRCODE='55000',MESSAGE='Rule versions are append-only';
END $$;
CREATE TRIGGER rule_versions_append_only BEFORE UPDATE OR DELETE ON core.rule_versions
  FOR EACH ROW EXECUTE FUNCTION core.rule_versions_append_only();

CREATE FUNCTION core.governance_emit(s uuid,n uuid,v integer,event text,request uuid) RETURNS void
LANGUAGE plpgsql SET search_path=pg_catalog,core AS $$
BEGIN
  INSERT INTO core.audit_events(school_id,id,actor_id,action,aggregate_id,aggregate_version,request_id)
    VALUES (s,gen_random_uuid(),core.actor(),event,n,v,request);
  INSERT INTO core.outbox(school_id,id,actor_id,event_type,aggregate_id,aggregate_version,payload)
    VALUES (s,gen_random_uuid(),core.actor(),event,n,v,'{}'::jsonb);
END $$;

-- Single write path for proposals. The caller-supplied target id is the new
-- proposal on create; role/kind pairing is judged inside the definer context,
-- after the same advisory lock as the tenant transaction, and re-checked after
-- waiting. Close requires an open row, a fresh expected version and written
-- minutes. Business text never enters audit or outbox payloads.
CREATE FUNCTION core.governance_proposal_command(s uuid,op text,target uuid,expected integer,
  data jsonb,request uuid,event text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,core AS $$
DECLARE
  proposal core.governance_proposals%ROWTYPE;
  current_version integer;
BEGIN
  IF NOT coalesce(core.in_tenant(s) AND core.valid_member(s,core.actor()),false) THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Governance proposal unavailable';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('stsf:school:'||s::text,0));
  IF NOT coalesce(core.valid_member(s,core.actor()),false) THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Governance proposal unavailable';
  END IF;
  IF event IS DISTINCT FROM (CASE op WHEN 'create' THEN 'governance.proposal_created'
      WHEN 'close' THEN 'governance.proposal_closed' END)
    OR request IS NULL OR data IS NULL OR jsonb_typeof(data)<>'object' THEN
    RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid governance proposal input';
  END IF;
  IF op='create' THEN
    IF data->>'kind' NOT IN ('suggestion','agenda')
      OR data->>'title' IS NULL OR length(btrim(data->>'title')) NOT BETWEEN 1 AND 200
      OR data->>'body' IS NULL OR length(btrim(data->>'body')) NOT BETWEEN 1 AND 4000 THEN
      RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid governance proposal input';
    END IF;
    IF (data->>'kind'='suggestion' AND NOT core.valid_member(s,core.actor(),'guardian'))
      OR (data->>'kind'='agenda' AND NOT core.valid_member(s,core.actor(),'teacher')) THEN
      RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Governance proposal unavailable';
    END IF;
    INSERT INTO core.governance_proposals(school_id,id,title,body,kind,proposer_id)
      VALUES (s,target,btrim(data->>'title'),btrim(data->>'body'),data->>'kind',core.actor());
    current_version := 1;
    PERFORM core.governance_emit(s,target,current_version,event,request);
    RETURN target;
  ELSIF op='close' THEN
    IF NOT core.valid_member(s,core.actor(),'teacher') THEN
      RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Governance proposal unavailable';
    END IF;
    IF data->>'minutes' IS NULL OR length(btrim(data->>'minutes')) NOT BETWEEN 1 AND 4000 THEN
      RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid governance proposal input';
    END IF;
    SELECT * INTO proposal FROM core.governance_proposals WHERE school_id=s AND id=target FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Governance proposal unavailable'; END IF;
    IF proposal.state<>'open' OR expected IS DISTINCT FROM proposal.version THEN
      RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='Governance proposal conflict';
    END IF;
    UPDATE core.governance_proposals SET state='closed',minutes=btrim(data->>'minutes'),
      closed_by=core.actor(),closed_at=clock_timestamp(),version=version+1
      WHERE school_id=s AND id=target;
    SELECT version INTO current_version FROM core.governance_proposals WHERE school_id=s AND id=target;
    PERFORM core.governance_emit(s,target,current_version,event,request);
    RETURN target;
  ELSE
    RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid governance proposal input';
  END IF;
END $$;

ALTER TABLE core.governance_proposals ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.governance_proposals FORCE ROW LEVEL SECURITY;
ALTER TABLE core.governance_feedback ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.governance_feedback FORCE ROW LEVEL SECURITY;
ALTER TABLE core.rule_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.rule_versions FORCE ROW LEVEL SECURITY;
REVOKE ALL ON core.governance_proposals,core.governance_feedback,core.rule_versions FROM PUBLIC,stsf_app,stsf_worker;

-- Every valid member reads the proposal board, open and closed alike (minutes
-- become public once written). Writes have no table grant: the command is the
-- only create/close path.
CREATE POLICY governance_proposals_read ON core.governance_proposals FOR SELECT TO stsf_app
  USING (core.in_tenant(school_id) AND core.valid_member(school_id,core.actor()));

-- Visibility is author-only or same-school teacher, enforced for both reads and
-- the controlled application INSERT. A caller may only insert their own row.
CREATE POLICY governance_feedback_read ON core.governance_feedback FOR SELECT TO stsf_app
  USING (core.in_tenant(school_id) AND core.valid_member(school_id,core.actor())
    AND (author_id=core.actor() OR core.valid_member(school_id,core.actor(),'teacher')));
CREATE POLICY governance_feedback_create ON core.governance_feedback FOR INSERT TO stsf_app
  WITH CHECK (core.in_tenant(school_id) AND author_id=core.actor()
    AND core.valid_member(school_id,core.actor())
    AND EXISTS (SELECT 1 FROM core.governance_proposals p
      WHERE p.school_id=school_id AND p.id=proposal_id));

-- Rule versions are readable by every valid member; only a teacher publishes,
-- stamped with their own identity. The append-only trigger and the absent
-- UPDATE grant close the mutation path.
CREATE POLICY rule_versions_read ON core.rule_versions FOR SELECT TO stsf_app
  USING (core.in_tenant(school_id) AND core.valid_member(school_id,core.actor()));
CREATE POLICY rule_versions_create ON core.rule_versions FOR INSERT TO stsf_app
  WITH CHECK (core.in_tenant(school_id) AND core.valid_member(school_id,core.actor(),'teacher')
    AND created_by=core.actor());

-- Proposer and closer names come from membership rows a guardian cannot read
-- through RLS on their own; row visibility is re-judged inside the function.
CREATE FUNCTION core.governance_proposal_context(s uuid,n uuid)
RETURNS TABLE (id uuid,title text,body text,kind text,proposer_id uuid,proposer_name text,state text,
  minutes text,closed_by_name text,closed_at timestamptz,created_at timestamptz,version integer)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,core AS $$
  SELECT p.id,p.title,p.body,p.kind,p.proposer_id,pm.display_name,p.state,p.minutes,
    cm.display_name,p.closed_at,p.created_at,p.version
  FROM core.governance_proposals p
  JOIN core.memberships pm ON pm.school_id=p.school_id AND pm.user_id=p.proposer_id
  LEFT JOIN core.memberships cm ON cm.school_id=p.school_id AND cm.user_id=p.closed_by
  WHERE p.school_id=s AND p.id=n AND core.in_tenant(s) AND core.valid_member(s,core.actor())
$$;

-- Same author-or-teacher visibility as the feedback policy, so a context read
-- can never widen what the table policy hides.
CREATE FUNCTION core.governance_feedback_context(s uuid,n uuid)
RETURNS TABLE (id uuid,proposal_id uuid,author_id uuid,author_name text,text text,created_at timestamptz,version integer)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,core AS $$
  SELECT f.id,f.proposal_id,f.author_id,am.display_name,f.text,f.created_at,f.version
  FROM core.governance_feedback f
  JOIN core.memberships am ON am.school_id=f.school_id AND am.user_id=f.author_id
  WHERE f.school_id=s AND f.id=n AND core.in_tenant(s) AND core.valid_member(s,core.actor())
    AND (f.author_id=core.actor() OR core.valid_member(s,core.actor(),'teacher'))
$$;

-- The append-only trigger function stays invokable (it only raises), so the
-- trigger can fire for runtime roles; everything else is private.
REVOKE ALL ON FUNCTION core.governance_proposal_command(uuid,text,uuid,integer,jsonb,uuid,text),
  core.governance_emit(uuid,uuid,integer,text,uuid),
  core.governance_proposal_context(uuid,uuid),core.governance_feedback_context(uuid,uuid)
  FROM PUBLIC,stsf_app,stsf_worker;
GRANT SELECT ON core.governance_proposals,core.governance_feedback,core.rule_versions TO stsf_app;
GRANT INSERT ON core.governance_feedback,core.rule_versions TO stsf_app;
GRANT EXECUTE ON FUNCTION core.governance_proposal_command(uuid,text,uuid,integer,jsonb,uuid,text),
  core.governance_proposal_context(uuid,uuid),core.governance_feedback_context(uuid,uuid) TO stsf_app;