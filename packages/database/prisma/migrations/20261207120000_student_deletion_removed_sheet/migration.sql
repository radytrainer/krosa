-- Student deletion: protect data of a term with no ACTIVE sheet (docs/decisions.md GL13,
-- review M1). A student with any marks (CLEARED ones too: their history holds real past marks),
-- a teacher comment or a term enrollment in a term with no ACTIVE sheet is not deleted: the data
-- may be all that is left of that term. Every term where the student has data counts, whatever
-- generation it belongs to. A PENDING sheet alone does not count as a sheet. The reason carries
-- the lowest such term number:
--   'TERM_SHEET_REMOVED:<n>'  the term has a DISABLED sheet that once synced (last_synced_at set,
--                             as in packages/sync/src/replacement.ts);
--   'TERM_NO_SHEET:<n>'       no such sheet (never connected, or only PENDING).
-- The lowest term over both wins; in the same term TERM_SHEET_REMOVED wins. ssrs_delete_student
-- raises it as 'SSRS:<reason>'.
--
-- Only the rule function changes. CREATE OR REPLACE keeps its owner and its grants (REVOKE ALL
-- FROM PUBLIC, EXECUTE for the application role from 20261204120000_generation_lifecycle), so
-- ssrs_grant_app_role() is unchanged. Order: NAME_EDITED > SIGNED_IN > PASSWORD_CHANGED >
-- TERM_SHEET_REMOVED / TERM_NO_SHEET > LISTED_IN_ROSTER > SYNC_RUNNING.
CREATE OR REPLACE FUNCTION ssrs_student_deletion_block(p_student_id uuid) RETURNS text
LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT CASE
    WHEN s.name_edited_at IS NOT NULL THEN 'NAME_EDITED'
    WHEN u.last_login_at IS NOT NULL THEN 'SIGNED_IN'
    WHEN u.password_changed_at IS NOT NULL THEN 'PASSWORD_CHANGED'
    WHEN unfed.term_number IS NOT NULL THEN
      (CASE WHEN unfed.removed THEN 'TERM_SHEET_REMOVED:' ELSE 'TERM_NO_SHEET:' END) || unfed.term_number
    WHEN EXISTS (
      SELECT 1 FROM "google_sheet_sources" src
       WHERE src.generation_id = s.generation_id
         AND src.status = 'ACTIVE'
         AND (
           (src.last_roster_recorded AND s.student_code = ANY(src.last_roster_codes))
           OR (NOT src.last_roster_recorded AND (
                 EXISTS (SELECT 1 FROM "student_terms" st
                          WHERE st.student_id = s.id AND st.term_id = src.term_id
                            AND src.last_sync_job_id IS NOT NULL
                            AND st.last_seen_sync_job_id = src.last_sync_job_id)
              OR EXISTS (SELECT 1 FROM "student_term_issues" i
                          WHERE i.term_id = src.term_id AND i.resolved_at IS NULL
                            AND (i.student_id = s.id OR i.student_code = s.student_code))))
         )) THEN 'LISTED_IN_ROSTER'
    WHEN EXISTS (
      SELECT 1 FROM "sync_jobs" j
       WHERE j.finished_at IS NULL
         AND (j.generation_id = s.generation_id
              OR j.source_id IN (SELECT id FROM "google_sheet_sources" WHERE generation_id = s.generation_id)
              OR j.term_id IN (SELECT id FROM "terms" WHERE generation_id = s.generation_id))) THEN 'SYNC_RUNNING'
    ELSE NULL
  END
  FROM "students" s
  JOIN "users" u ON u.id = s.user_id
  -- The lowest term (any generation) with no ACTIVE sheet where the student has data, and
  -- whether that term once had a synced sheet that is now DISABLED.
  LEFT JOIN LATERAL (
    SELECT t.number AS term_number,
           EXISTS (SELECT 1 FROM "google_sheet_sources" d
                    WHERE d.term_id = t.id AND d.status = 'DISABLED'
                      AND d.last_synced_at IS NOT NULL) AS removed
      FROM "terms" t
     WHERE t.id IN (SELECT st.term_id FROM "student_terms" st WHERE st.student_id = s.id
                    UNION
                    SELECT o.term_id FROM "enrollments" e
                      JOIN "course_offerings" o ON o.id = e.offering_id
                     WHERE e.student_id = s.id
                       AND (e.teacher_comment IS NOT NULL
                            OR EXISTS (SELECT 1 FROM "assessment_scores" sc
                                        WHERE sc.enrollment_id = e.id)))
       AND NOT EXISTS (SELECT 1 FROM "google_sheet_sources" src
                        WHERE src.term_id = t.id AND src.status = 'ACTIVE')
     ORDER BY t.number, 2 DESC
     LIMIT 1
  ) unfed ON true
  WHERE s.id = p_student_id
$$;
