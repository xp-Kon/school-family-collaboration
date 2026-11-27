-- Fix the workload insight aggregation introduced in 044: the daily CTE needs
-- the assignment's due_to to bound its series; the assignments CTE previously
-- omitted it, so window evaluation failed with SQLSTATE 42703. Behaviour, scope,
-- thresholds and privacy rules are unchanged.

CREATE OR REPLACE FUNCTION core.workload_insights(s uuid,window_days integer) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,core AS $$
DECLARE
  v_start date;
  v_end date;
  result jsonb;
BEGIN
  IF NOT coalesce(core.in_tenant(s) AND core.valid_member(s,core.actor(),'teacher'),false) THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Workload insights unavailable';
  END IF;
  IF window_days IS NULL OR window_days NOT IN (7,14,30) THEN
    RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid workload insight window';
  END IF;
  v_start := (now() AT TIME ZONE 'Asia/Shanghai')::date;
  v_end := v_start + (window_days - 1);
  WITH visible AS (
    SELECT c.id,c.name FROM core.classes c
    WHERE c.school_id=s AND core.teaches(s,c.id)
  ), cohort AS (
    SELECT v.id,v.name,
      (SELECT count(*)::int FROM core.students st
        WHERE st.school_id=s AND st.class_id=v.id AND st.active) AS students
    FROM visible v
  ), eligible AS (
    SELECT * FROM cohort WHERE students>=5
  ), assignments AS (
    SELECT a.id,a.class_id,a.subject,a.minutes_min,a.minutes_max,a.due_from,a.due_to,
      (a.due_to - a.due_from + 1) AS span
    FROM core.homework_assignments a
    JOIN eligible e ON e.id=a.class_id
    WHERE a.school_id=s AND a.status='published'
      AND a.due_to>=v_start AND a.due_from<=v_end
  ), daily AS (
    SELECT a.class_id,g.day::date AS day,
      a.minutes_min / a.span
        + CASE WHEN (g.day::date - a.due_from) < (a.minutes_min % a.span) THEN 1 ELSE 0 END AS minutes_min,
      a.minutes_max / a.span
        + CASE WHEN (g.day::date - a.due_from) < (a.minutes_max % a.span) THEN 1 ELSE 0 END AS minutes_max
    FROM assignments a
    CROSS JOIN LATERAL generate_series(greatest(a.due_from,v_start)::timestamp,
      least(a.due_to,v_end)::timestamp,interval '1 day') AS g(day)
    WHERE g.day::date BETWEEN v_start AND v_end
  ), class_days AS (
    SELECT class_id,day,sum(minutes_min)::int AS minutes_min,sum(minutes_max)::int AS minutes_max
    FROM daily GROUP BY class_id,day
  ), per_class AS (
    SELECT e.id,e.name,e.students,
      (SELECT count(*)::int FROM assignments a WHERE a.class_id=e.id) AS assignment_count,
      (SELECT count(DISTINCT a.subject)::int FROM assignments a WHERE a.class_id=e.id) AS subject_count,
      coalesce((SELECT sum(cd.minutes_min)::int FROM class_days cd WHERE cd.class_id=e.id),0) AS minutes_min_sum,
      coalesce((SELECT sum(cd.minutes_max)::int FROM class_days cd WHERE cd.class_id=e.id),0) AS minutes_max_sum,
      (SELECT count(*)::int FROM class_days cd WHERE cd.class_id=e.id AND cd.minutes_min>120) AS conflict_day_count
    FROM eligible e
  )
  SELECT jsonb_build_object(
    'policyVersion','synthetic-workload-insights-v1',
    'timezone','Asia/Shanghai',
    'thresholdMinutes',120,
    'windowDays',window_days,
    'windowStart',to_char(v_start,'YYYY-MM-DD'),
    'windowEnd',to_char(v_end,'YYYY-MM-DD'),
    'classes',coalesce((SELECT jsonb_agg(jsonb_build_object(
      'classId',p.id,'className',p.name,'studentCount',p.students,
      'assignmentCount',p.assignment_count,'subjectCount',p.subject_count,
      'minutesMinSum',p.minutes_min_sum,'minutesMaxSum',p.minutes_max_sum,
      'minutesMinAvgPerDay',round(p.minutes_min_sum::numeric/window_days,1),
      'minutesMaxAvgPerDay',round(p.minutes_max_sum::numeric/window_days,1),
      'conflictDayCount',p.conflict_day_count) ORDER BY p.name,p.id)
      FROM per_class p),'[]'::jsonb),
    'suppressedClassCount',(SELECT count(*)::int FROM cohort WHERE students<5)
  ) INTO result;
  RETURN result;
END $$;