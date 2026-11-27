-- UC-05 follow-up: the responsible owner or the registering teacher may edit an
-- open work item and close it. The write stays narrow: only the mutable business
-- columns are grantable, owner/class/student/creation metadata stay immutable,
-- and owner handover continues to pass through core.relationship_command.
GRANT UPDATE (title,next_action,due_at,state,version) ON core.work_items TO stsf_app;

-- 006 already enabled FORCE RLS on this table; restate it so this policy can
-- never be bypassed by the table owner's own connections.
ALTER TABLE core.work_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.work_items FORCE ROW LEVEL SECURITY;

-- USING judges the existing row, WITH CHECK the new one: both require the same
-- tenant, a CURRENT valid teacher membership and the same owner/registrant as
-- the actor. A revoked member or a reassigned non-owner silently matches no row,
-- so the API reports the item as invisible instead of leaking edit affordances.
CREATE POLICY work_items_update ON core.work_items FOR UPDATE TO stsf_app
  USING (core.in_tenant(school_id) AND core.valid_member(school_id,core.actor(),'teacher')
    AND (owner_id=core.actor() OR created_by=core.actor()))
  WITH CHECK (core.in_tenant(school_id) AND core.valid_member(school_id,core.actor(),'teacher')
    AND (owner_id=core.actor() OR created_by=core.actor()));