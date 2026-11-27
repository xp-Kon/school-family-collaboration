-- FR-10 德育与成长记录。Growth entries are append-only facts: a work sample,
-- a participation fact, the student's own voice, teacher feedback, or a stage
-- review. There is deliberately NO composite personality score, ranking or
-- label column; the only numeric columns are the fixed version (always 1) and
-- an internal timestamp. Runtime roles receive no UPDATE/DELETE grant, so the
-- absence of a write path is enforced by privileges and policies, not by UI.
CREATE TABLE core.growth_entries (
  school_id uuid NOT NULL,
  id uuid NOT NULL,
  student_id uuid NOT NULL,
  class_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('work','participation','student_voice','teacher_feedback','stage_review')),
  title text NOT NULL CHECK (length(btrim(title)) BETWEEN 1 AND 200),
  text text NOT NULL CHECK (length(btrim(text)) BETWEEN 1 AND 4000),
  occurred_at timestamptz NOT NULL CHECK (isfinite(occurred_at)),
  recorded_by uuid NOT NULL,
  -- Optional age-appropriate wording supplied by the student and relayed by
  -- the recorder; only meaningful on a student_voice entry.
  student_voice_note text CHECK (student_voice_note IS NULL OR length(btrim(student_voice_note)) BETWEEN 1 AND 500),
  version integer NOT NULL DEFAULT 1 CHECK (version=1),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp() CHECK (isfinite(created_at)),
  PRIMARY KEY (school_id,id),
  FOREIGN KEY (school_id,student_id) REFERENCES core.students(school_id,id),
  FOREIGN KEY (school_id,class_id) REFERENCES core.classes(school_id,id),
  FOREIGN KEY (school_id,recorded_by) REFERENCES core.memberships(school_id,user_id),
  CHECK (kind='student_voice' OR student_voice_note IS NULL)
);
CREATE INDEX growth_entries_student ON core.growth_entries(school_id,student_id,id);
CREATE INDEX growth_entries_class ON core.growth_entries(school_id,class_id,id);

-- Names and recorder context come from tenant rows that the caller may not see
-- through RLS on their own; the SECURITY DEFINER context re-judges visibility
-- (current class teacher or currently linked guardian) before returning one
-- row. No view joins students/memberships directly.
CREATE FUNCTION core.growth_entry_context(s uuid,n uuid)
RETURNS TABLE (id uuid,student_id uuid,student_name text,class_id uuid,class_name text,kind text,title text,
  text text,occurred_at timestamptz,recorded_by uuid,recorded_by_name text,student_voice_note text,
  version integer,created_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,core AS $$
  SELECT g.id,g.student_id,st.name,g.class_id,c.name,g.kind,g.title,g.text,g.occurred_at,g.recorded_by,
    m.display_name,g.student_voice_note,g.version,g.created_at
    FROM core.growth_entries g
    JOIN core.students st ON st.school_id=g.school_id AND st.id=g.student_id
    JOIN core.classes c ON c.school_id=g.school_id AND c.id=g.class_id
    JOIN core.memberships m ON m.school_id=g.school_id AND m.user_id=g.recorded_by
    WHERE g.school_id=s AND g.id=n AND core.in_tenant(s) AND core.valid_member(s,core.actor())
      AND (core.teaches(s,g.class_id) OR core.linked(s,g.student_id,core.actor()))
$$;

ALTER TABLE core.growth_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.growth_entries FORCE ROW LEVEL SECURITY;
REVOKE ALL ON core.growth_entries FROM PUBLIC,stsf_app,stsf_worker;

-- Read scope is the current class teacher or a currently linked guardian.
-- Predicates stay inline; no helper is required to be executable by stsf_app.
CREATE POLICY growth_entries_read ON core.growth_entries FOR SELECT TO stsf_app
  USING (core.in_tenant(school_id) AND core.valid_member(school_id,core.actor())
    AND (core.teaches(school_id,class_id) OR core.linked(school_id,student_id,core.actor())));
-- A teacher may append any kind for a student in a class they currently teach.
-- A guardian may append ONLY the student's own voice, only for their currently
-- linked child, and must carry the age-appropriate student wording. A guardian
-- attempt at any other kind fails WITH CHECK (42501 -> uniform 404).
CREATE POLICY growth_entries_append ON core.growth_entries FOR INSERT TO stsf_app
  WITH CHECK (core.in_tenant(school_id) AND core.valid_member(school_id,core.actor())
    AND recorded_by=core.actor()
    AND (core.teaches(school_id,class_id)
      OR (kind='student_voice' AND core.linked(school_id,student_id,core.actor())
        AND student_voice_note IS NOT NULL)));

REVOKE ALL ON FUNCTION core.growth_entry_context(uuid,uuid) FROM PUBLIC,stsf_app,stsf_worker;
-- Minimal grants: append and read only. No UPDATE/DELETE grant exists for any
-- runtime role, so history cannot be rewritten through direct SQL either.
GRANT SELECT,INSERT ON core.growth_entries TO stsf_app;
GRANT EXECUTE ON FUNCTION core.growth_entry_context(uuid,uuid) TO stsf_app;