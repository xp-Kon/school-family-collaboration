-- Innovation follow-up: a bounded bipartite class/composition graph for the
-- workload panel. It reuses the same published-homework projection, threshold
-- and Asia/Shanghai window as core.workload_insights, but returns only class
-- names, dates and aggregated minutes (no student, teacher or ranking data).
-- At most 40 edges, 12 dates and 12 classes leave the function; the UI states
-- that the graph is a discussion aid and never auto-adjusts any assignment.

CREATE FUNCTION core.workload_conflict_graph(s uuid,window_days integer) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,core AS $$
DECLARE
  v_start date;
  v_end date;
  result jsonb;
BEGIN
  IF NOT coalesce(core.in_tenant(s) AND core.valid_member(s,core.actor(),'teacher'),false) THEN
    RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='Workload graph unavailable';
  END IF;
  IF window_days IS NULL OR window_days NOT IN (7,14,30) THEN
    RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='Invalid workload graph window';
  END IF;
  v_start := (now() AT TIME ZONE 'Asia/Shanghai')::date;
  v_end := v_start + (window_days - 1);
  WITH visible AS (
    SELECT c.id,c.name FROM core.classes c
    WHERE c.school_id=s AND core.teaches(s,c.id)
  ), assignments AS (
    SELECT a.id,a.class_id,a.minutes_min,a.minutes_max,a.due_from,a.due_to,
      (a.due_to - a.due_from + 1) AS span
    FROM core.homework_assignments a
    JOIN visible v ON v.id=a.class_id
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
  ), edges AS (
    SELECT cd.class_id,v.name AS class_name,cd.day,cd.minutes_min,cd.minutes_max
    FROM class_days cd JOIN visible v ON v.id=cd.class_id
    WHERE cd.minutes_min>120
    ORDER BY cd.day,v.name,cd.class_id
    LIMIT 40
  ), class_nodes AS (
    SELECT DISTINCT class_id,class_name FROM edges ORDER BY class_name,class_id LIMIT 12
  ), date_nodes AS (
    SELECT DISTINCT day FROM edges ORDER BY day LIMIT 12
  )
  SELECT jsonb_build_object(
    'thresholdMinutes',120,
    'classes',coalesce((SELECT jsonb_agg(jsonb_build_object('classId',n.class_id,'className',n.class_name) ORDER BY n.class_name,n.class_id)
      FROM class_nodes n),'[]'::jsonb),
    'dates',coalesce((SELECT jsonb_agg(to_char(d.day,'YYYY-MM-DD') ORDER BY d.day) FROM date_nodes d),'[]'::jsonb),
    'edges',coalesce((SELECT jsonb_agg(jsonb_build_object('classId',e.class_id,'className',e.class_name,
        'date',to_char(e.day,'YYYY-MM-DD'),'minutesMin',e.minutes_min,'minutesMax',e.minutes_max)
        ORDER BY e.day,e.class_name,e.class_id) FROM edges e),'[]'::jsonb),
    'truncated',(SELECT count(*)>40 FROM class_days WHERE minutes_min>120))
  INTO result;
  RETURN result;
END $$;

REVOKE ALL ON FUNCTION core.workload_conflict_graph(uuid,integer) FROM PUBLIC,stsf_app,stsf_worker;
GRANT EXECUTE ON FUNCTION core.workload_conflict_graph(uuid,integer) TO stsf_app;
