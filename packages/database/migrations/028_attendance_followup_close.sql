-- A neutral followup draft can be closed after a teacher records that the
-- offline contact check happened. Closing is a terminal decision for that
-- draft: later event/correction commands still invalidate only open drafts,
-- never a closed one. The command sends no message, so no delivery column or
-- destination is introduced here.
ALTER TABLE core.attendance_followups DROP CONSTRAINT IF EXISTS attendance_followups_status_check;
ALTER TABLE core.attendance_followups ADD CONSTRAINT attendance_followups_status_check
  CHECK (status IN ('draft','closed','invalidated'));