-- UC-05 follow-up: open work items carry a business kind, a visibility scope,
-- the rule version they were registered under and an optional evidence
-- reference. Every new column is defaulted or nullable, so existing rows keep
-- their current meaning and the owner/registrant write path stays narrow.
ALTER TABLE core.work_items
  ADD COLUMN kind text NOT NULL DEFAULT 'general'
    CHECK (kind IN ('general','attendance','leave','appointment','support','notice','relationship','privacy','aid','other')),
  ADD COLUMN visibility text NOT NULL DEFAULT 'class_staff'
    CHECK (visibility IN ('class_staff','owner_only')),
  ADD COLUMN rule_version text NOT NULL DEFAULT '校内事项规则 v1'
    CHECK (length(btrim(rule_version)) BETWEEN 1 AND 60),
  ADD COLUMN evidence_ref text
    CHECK (evidence_ref IS NULL OR length(btrim(evidence_ref)) BETWEEN 1 AND 500);

-- 026 already grants the mutable business columns; these four join that list so
-- owner/registrant edits stay limited to business data (owner/class/student and
-- creation metadata remain immutable).
GRANT UPDATE (kind,visibility,rule_version,evidence_ref) ON core.work_items TO stsf_app;

-- Owner/registrant always read the row. A class_staff item additionally opens
-- to current teachers of its class; an owner_only item never widens beyond the
-- owner and the registering teacher.
CREATE OR REPLACE FUNCTION core.visible_work_item(s uuid,n uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,core AS $$
  SELECT core.in_tenant(s) AND EXISTS (SELECT 1 FROM core.work_items w
    WHERE w.school_id=s AND w.id=n AND core.valid_member(s,core.actor())
      AND (w.owner_id=core.actor()
        OR (w.visibility='class_staff' AND core.teaches(s,w.class_id))
        OR (w.visibility='owner_only' AND w.created_by=core.actor())))
$$;

DROP POLICY work_items_read ON core.work_items;
CREATE POLICY work_items_read ON core.work_items FOR SELECT TO stsf_app
  USING (core.in_tenant(school_id) AND core.valid_member(school_id,core.actor())
    AND (owner_id=core.actor()
      OR (visibility='class_staff' AND core.teaches(school_id,class_id))
      OR (visibility='owner_only' AND created_by=core.actor())));

-- Transfer history follows the same per-item visibility; change participants
-- (registrant or interim takeover member) keep reading their own transfers.
DROP POLICY work_item_transfers_read ON core.work_item_transfers;
CREATE POLICY work_item_transfers_read ON core.work_item_transfers FOR SELECT TO stsf_app
  USING (core.in_tenant(school_id) AND core.valid_member(school_id,core.actor())
    AND (EXISTS (SELECT 1 FROM core.work_items w WHERE w.school_id=school_id AND w.id=work_item_id
        AND (w.owner_id=core.actor()
          OR (w.visibility='class_staff' AND core.teaches(school_id,w.class_id))
          OR (w.visibility='owner_only' AND w.created_by=core.actor())))
      OR EXISTS (SELECT 1 FROM core.relationship_changes rc WHERE rc.school_id=school_id AND rc.id=change_id
        AND (rc.created_by=core.actor() OR rc.handover_member_id=core.actor()))));

-- The context helper returns the same columns as before plus the four new ones
-- under the same visibility predicate; DEFINER plus grants are restated because
-- changing the OUT row type requires DROP + CREATE.
DROP FUNCTION core.work_item_context(uuid,uuid);
CREATE FUNCTION core.work_item_context(s uuid,n uuid)
RETURNS TABLE (title text,owner_id uuid,owner_name text,student_id uuid,student_name text,class_id uuid,class_name text,
  state text,next_action text,due_at timestamptz,kind text,visibility text,rule_version text,evidence_ref text,
  version integer,created_by uuid,created_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,core AS $$
  SELECT w.title,w.owner_id,om.display_name,w.student_id,st.name,w.class_id,c.name,w.state,w.next_action,
    w.due_at,w.kind,w.visibility,w.rule_version,w.evidence_ref,w.version,w.created_by,w.created_at
    FROM core.work_items w
    LEFT JOIN core.memberships om ON om.school_id=w.school_id AND om.user_id=w.owner_id
    LEFT JOIN core.students st ON st.school_id=w.school_id AND st.id=w.student_id
    JOIN core.classes c ON c.school_id=w.school_id AND c.id=w.class_id
    WHERE w.school_id=s AND w.id=n AND core.visible_work_item(s,n)
$$;
REVOKE ALL ON FUNCTION core.work_item_context(uuid,uuid) FROM PUBLIC,stsf_app,stsf_worker;
GRANT EXECUTE ON FUNCTION core.work_item_context(uuid,uuid) TO stsf_app;