-- Generation lifecycle (docs/decisions.md GL): delete an archived generation, delete a student
-- account created by mistake. Both deletions run in owner functions (SECURITY DEFINER, owned by
-- the migrating role), EXECUTE-only for the application role. Their trigger bypasses accept only
-- the table owner, so the application role cannot use them by setting the flags itself.
-- Every function here pins search_path (pg_temp last, so a temporary object can never shadow a
-- table or function).
-- Errors: RAISE EXCEPTION 'SSRS:<CODE>' (SQLSTATE P0001; P0002 when the row does not exist).

-- 1. The latest synced roster of each sheet (student IDs listed in ALL, normalized, skipped
-- students included). last_roster_recorded tells "never recorded" from an empty roster.
ALTER TABLE "google_sheet_sources"
  ADD COLUMN "last_roster_codes" TEXT[] NOT NULL DEFAULT '{}',
  ADD COLUMN "last_roster_recorded" BOOLEAN NOT NULL DEFAULT false;

-- 2. Scoped bypasses: the flag names exactly this generation / student, AND the current user is
-- (a member of) the table's owner. Inside the SECURITY DEFINER functions below current_user is
-- the owner; the application role never is.
CREATE FUNCTION ssrs_deleting_generation(p_generation_id uuid, p_table oid) RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT p_generation_id IS NOT NULL
     AND COALESCE(current_setting('ssrs.deleting_generation_id', true), '') = p_generation_id::text
     AND pg_has_role(current_user, (SELECT relowner FROM pg_class WHERE oid = p_table), 'MEMBER')
$$;

CREATE FUNCTION ssrs_deleting_student(p_student_id uuid, p_table oid) RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT p_student_id IS NOT NULL
     AND COALESCE(current_setting('ssrs.deleting_student_id', true), '') = p_student_id::text
     AND pg_has_role(current_user, (SELECT relowner FROM pg_class WHERE oid = p_table), 'MEMBER')
$$;

-- 3. Protected triggers: every existing branch kept; the two bypasses added for DELETE.
CREATE OR REPLACE FUNCTION ssrs_guard_grading_scheme() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.status <> 'DRAFT'
       AND NOT ssrs_replacing_term(
         (SELECT term_id FROM "course_offerings" WHERE id = OLD.offering_id))
       AND NOT ssrs_deleting_generation(
         (SELECT generation_id FROM "course_offerings" WHERE id = OLD.offering_id), TG_RELID) THEN
      RAISE EXCEPTION 'grading scheme % is % and cannot be deleted', OLD.id, OLD.status
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN OLD;
  END IF;

  IF NEW.offering_id <> OLD.offering_id OR NEW.version <> OLD.version THEN
    RAISE EXCEPTION 'grading scheme offering and version are immutable'
      USING ERRCODE = 'check_violation';
  END IF;

  IF NEW.status <> OLD.status AND NOT (
       (OLD.status = 'DRAFT' AND NEW.status = 'PUBLISHED')
    OR (OLD.status = 'PUBLISHED' AND NEW.status = 'ARCHIVED')
  ) THEN
    RAISE EXCEPTION 'invalid grading scheme transition % -> %', OLD.status, NEW.status
      USING ERRCODE = 'check_violation';
  END IF;

  IF OLD.status <> 'DRAFT' AND NEW.total_weight <> OLD.total_weight THEN
    RAISE EXCEPTION 'total weight of a % scheme is immutable', OLD.status
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION ssrs_guard_grading_scheme_item() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  scheme_status "SchemeStatus";
BEGIN
  SELECT status INTO scheme_status FROM "grading_schemes"
    WHERE id = COALESCE(NEW.scheme_id, OLD.scheme_id);
  IF TG_OP = 'DELETE' AND ssrs_replacing_term(
       (SELECT term_id FROM "course_offerings" WHERE id = OLD.offering_id)) THEN
    RETURN OLD;
  END IF;
  IF TG_OP = 'DELETE' AND ssrs_deleting_generation(
       (SELECT generation_id FROM "course_offerings" WHERE id = OLD.offering_id), TG_RELID) THEN
    RETURN OLD;
  END IF;
  -- During a cascaded delete of a draft the parent row may already be gone.
  IF scheme_status IS NOT NULL AND scheme_status <> 'DRAFT' THEN
    RAISE EXCEPTION 'items of a % grading scheme are immutable', scheme_status
      USING ERRCODE = 'check_violation';
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.scheme_id <> OLD.scheme_id THEN
    RAISE EXCEPTION 'grading scheme items cannot move between schemes'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN COALESCE(NEW, OLD);
END;
$$;

CREATE OR REPLACE FUNCTION ssrs_guard_score_revision() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' AND ssrs_purge_allowed(TG_RELID) THEN
    RETURN OLD;
  END IF;
  IF TG_OP = 'DELETE' AND ssrs_replacing_term(
       (SELECT o.term_id FROM "assessment_scores" s
          JOIN "course_offerings" o ON o.id = s.offering_id
         WHERE s.id = OLD.score_id)) THEN
    RETURN OLD;
  END IF;
  IF TG_OP = 'DELETE' AND ssrs_deleting_generation(
       (SELECT o.generation_id FROM "assessment_scores" s
          JOIN "course_offerings" o ON o.id = s.offering_id
         WHERE s.id = OLD.score_id), TG_RELID) THEN
    RETURN OLD;
  END IF;
  IF TG_OP = 'DELETE' AND ssrs_deleting_student(
       (SELECT e.student_id FROM "assessment_scores" s
          JOIN "enrollments" e ON e.id = s.enrollment_id
         WHERE s.id = OLD.score_id), TG_RELID) THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION '% is append-only (% rejected)', TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'insufficient_privilege';
END;
$$;

-- 4. Why a student account may not be deleted (NULL: it may). One rule for the deletion check
-- route and ssrs_delete_student. Read-only.
--   NAME_EDITED > SIGNED_IN > PASSWORD_CHANGED (the account was used; any users.status), then
--   LISTED_IN_ROSTER: in the latest synced ALL of an ACTIVE sheet of the generation; a sheet not
--   synced since this migration falls back to the student's term enrollment seen by its last
--   sync, or an unresolved student issue in its term. Then SYNC_RUNNING: an unfinished sync job
--   of the generation (by generation, sheet or term).
CREATE FUNCTION ssrs_student_deletion_block(p_student_id uuid) RETURNS text
LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT CASE
    WHEN s.name_edited_at IS NOT NULL THEN 'NAME_EDITED'
    WHEN u.last_login_at IS NOT NULL THEN 'SIGNED_IN'
    WHEN u.password_changed_at IS NOT NULL THEN 'PASSWORD_CHANGED'
    -- Roster rule (decisions GL). Reserved spot for a further protection still being decided
    -- (review M1): add its WHEN here, before LISTED_IN_ROSTER, with its own reason code.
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
  FROM "students" s JOIN "users" u ON u.id = s.user_id
  WHERE s.id = p_student_id
$$;

-- 5. Delete an archived generation and everything that belongs to it. Audit rows stay.
CREATE FUNCTION ssrs_delete_generation(
  p_generation_id uuid, p_actor_id uuid, p_ip text, p_user_agent text, p_request_id text
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  g record;
  v_terms uuid[];
  v_sources uuid[];
  v_offerings uuid[];
  v_students uuid[];
  v_users uuid[];
  v_jobs uuid[];
  v_session_ids uuid[];
  v_counts jsonb;
BEGIN
  -- The owner may hold the retention purge flag from elsewhere in this transaction: never here.
  PERFORM set_config('ssrs.allow_append_only_purge', '', true);
  PERFORM pg_advisory_xact_lock(hashtext('ssrs:sync:roster'));

  SELECT id, code, status INTO g FROM "generations" WHERE id = p_generation_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'SSRS:NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;
  IF g.status <> 'ARCHIVED' THEN
    RAISE EXCEPTION 'SSRS:GENERATION_NOT_ARCHIVED' USING ERRCODE = 'P0001';
  END IF;

  SELECT COALESCE(array_agg(id), '{}') INTO v_terms FROM "terms" WHERE generation_id = g.id;
  SELECT COALESCE(array_agg(id), '{}') INTO v_sources
    FROM "google_sheet_sources" WHERE generation_id = g.id;
  SELECT COALESCE(array_agg(id), '{}') INTO v_offerings
    FROM "course_offerings" WHERE generation_id = g.id;
  SELECT COALESCE(array_agg(id), '{}'), COALESCE(array_agg(user_id), '{}')
    INTO v_students, v_users FROM "students" WHERE generation_id = g.id;

  IF EXISTS (SELECT 1 FROM "sync_jobs"
              WHERE finished_at IS NULL
                AND (generation_id = g.id OR source_id = ANY(v_sources) OR term_id = ANY(v_terms)))
     OR EXISTS (SELECT 1 FROM "transcript_exports"
                 WHERE generation_id = g.id AND status IN ('QUEUED', 'RUNNING')) THEN
    RAISE EXCEPTION 'SSRS:GENERATION_BUSY' USING ERRCODE = 'P0001';
  END IF;

  -- Never reach into another generation: its students in our offerings, or ours in theirs.
  IF EXISTS (SELECT 1 FROM "enrollments" e
              WHERE (e.offering_id = ANY(v_offerings) AND NOT (e.student_id = ANY(v_students)))
                 OR (e.student_id = ANY(v_students) AND NOT (e.offering_id = ANY(v_offerings)))) THEN
    RAISE EXCEPTION 'SSRS:CROSS_GENERATION_DATA' USING ERRCODE = 'P0001';
  END IF;
  -- The same for term enrollments and student issues: a term of another generation with one of
  -- our students, or one of our terms with another generation's student.
  IF EXISTS (SELECT 1 FROM "student_terms" x
              WHERE (x.student_id = ANY(v_students) AND NOT (x.term_id = ANY(v_terms)))
                 OR (x.term_id = ANY(v_terms) AND NOT (x.student_id = ANY(v_students))))
     OR EXISTS (SELECT 1 FROM "student_term_issues" i
                 WHERE (i.student_id = ANY(v_students) AND NOT (i.term_id = ANY(v_terms)))
                    OR (i.term_id = ANY(v_terms) AND i.student_id IS NOT NULL
                        AND NOT (i.student_id = ANY(v_students)))) THEN
    RAISE EXCEPTION 'SSRS:CROSS_GENERATION_DATA' USING ERRCODE = 'P0001';
  END IF;

  -- SR1 lock order: users before their sessions.
  PERFORM 1 FROM "users" WHERE id = ANY(v_users) ORDER BY id FOR UPDATE;
  SELECT COALESCE(array_agg(id), '{}') INTO v_session_ids
    FROM "auth_sessions" WHERE user_id = ANY(v_users) AND revoked_at IS NULL;

  SELECT COALESCE(array_agg(id), '{}') INTO v_jobs FROM "sync_jobs"
   WHERE generation_id = g.id OR source_id = ANY(v_sources) OR term_id = ANY(v_terms);

  v_counts := jsonb_build_object(
    'terms', cardinality(v_terms),
    'offerings', cardinality(v_offerings),
    'criteria', (SELECT count(*) FROM "assessment_criteria" WHERE offering_id = ANY(v_offerings)),
    'schemes', (SELECT count(*) FROM "grading_schemes" WHERE offering_id = ANY(v_offerings)),
    'schemeItems', (SELECT count(*) FROM "grading_scheme_items" WHERE offering_id = ANY(v_offerings)),
    'students', cardinality(v_students),
    'users', cardinality(v_users),
    'sessions', (SELECT count(*) FROM "auth_sessions" WHERE user_id = ANY(v_users)),
    'studentTerms', (SELECT count(*) FROM "student_terms" WHERE generation_id = g.id),
    'studentIssues', (SELECT count(*) FROM "student_term_issues" WHERE term_id = ANY(v_terms)),
    'enrollments', (SELECT count(*) FROM "enrollments" WHERE offering_id = ANY(v_offerings)),
    'scores', (SELECT count(*) FROM "assessment_scores" WHERE offering_id = ANY(v_offerings)),
    'scoreRevisions', (SELECT count(*) FROM "assessment_score_revisions" r
                         JOIN "assessment_scores" s ON s.id = r.score_id
                        WHERE s.offering_id = ANY(v_offerings)),
    'sources', cardinality(v_sources),
    'tabMappings', (SELECT count(*) FROM "sheet_tab_mappings" WHERE source_id = ANY(v_sources)),
    'columnMappings', (SELECT count(*) FROM "sheet_column_mappings" c
                         JOIN "sheet_tab_mappings" t ON t.id = c.tab_mapping_id
                        WHERE t.source_id = ANY(v_sources)),
    'previews', (SELECT count(*) FROM "sheet_previews" WHERE source_id = ANY(v_sources)),
    'syncJobs', cardinality(v_jobs),
    'syncErrors', (SELECT count(*) FROM "sync_errors" WHERE job_id = ANY(v_jobs)),
    'termClasses', (SELECT count(*) FROM "term_classes" WHERE term_id = ANY(v_terms)),
    'termPrograms', (SELECT count(*) FROM "term_programs" WHERE term_id = ANY(v_terms)),
    'gradeScales', (SELECT count(*) FROM "grade_scales" WHERE generation_id = g.id),
    'gradeBands', (SELECT count(*) FROM "grade_bands" b
                     JOIN "grade_scales" sc ON sc.id = b.scale_id WHERE sc.generation_id = g.id),
    'chatLinks', (SELECT count(*) FROM "generation_chats" WHERE generation_id = g.id),
    'chatLinkCodes', (SELECT count(*) FROM "chat_link_codes" WHERE generation_id = g.id),
    'notifications', (SELECT count(*) FROM "chat_notifications" WHERE generation_id = g.id),
    'transcriptExports', (SELECT count(*) FROM "transcript_exports" WHERE generation_id = g.id)
  );

  PERFORM set_config('ssrs.deleting_generation_id', g.id::text, true);

  DELETE FROM "assessment_score_revisions" r USING "assessment_scores" s
   WHERE s.id = r.score_id AND s.offering_id = ANY(v_offerings);
  DELETE FROM "assessment_scores" WHERE offering_id = ANY(v_offerings);
  DELETE FROM "enrollments" WHERE offering_id = ANY(v_offerings);
  DELETE FROM "student_term_issues" WHERE term_id = ANY(v_terms);
  DELETE FROM "student_terms" WHERE generation_id = g.id;
  DELETE FROM "sheet_column_mappings" c USING "sheet_tab_mappings" t
   WHERE t.id = c.tab_mapping_id AND t.source_id = ANY(v_sources);
  DELETE FROM "sheet_tab_mappings" WHERE source_id = ANY(v_sources);
  DELETE FROM "sheet_previews" WHERE source_id = ANY(v_sources);
  DELETE FROM "sync_errors" WHERE job_id = ANY(v_jobs);
  DELETE FROM "sync_jobs" WHERE id = ANY(v_jobs);
  DELETE FROM "grading_scheme_items" WHERE offering_id = ANY(v_offerings);
  DELETE FROM "grading_schemes" WHERE offering_id = ANY(v_offerings);
  DELETE FROM "assessment_criteria" WHERE offering_id = ANY(v_offerings);
  DELETE FROM "offering_programs" WHERE offering_id = ANY(v_offerings);
  DELETE FROM "course_offerings" WHERE id = ANY(v_offerings);
  DELETE FROM "students" WHERE id = ANY(v_students);
  -- Sessions and refresh tokens cascade.
  DELETE FROM "users" WHERE id = ANY(v_users) AND role = 'STUDENT';
  DELETE FROM "google_sheet_sources" WHERE id = ANY(v_sources);
  DELETE FROM "chat_notifications" WHERE generation_id = g.id;
  DELETE FROM "chat_link_codes" WHERE generation_id = g.id;
  DELETE FROM "generation_chats" WHERE generation_id = g.id;
  DELETE FROM "transcript_exports" WHERE generation_id = g.id;
  DELETE FROM "grade_bands" b USING "grade_scales" sc
   WHERE sc.id = b.scale_id AND sc.generation_id = g.id;
  DELETE FROM "grade_scales" WHERE generation_id = g.id;
  DELETE FROM "term_classes" WHERE term_id = ANY(v_terms);
  DELETE FROM "term_programs" WHERE term_id = ANY(v_terms);
  DELETE FROM "terms" WHERE id = ANY(v_terms);
  DELETE FROM "generations" WHERE id = g.id;

  INSERT INTO "audit_logs" (id, actor_user_id, actor_type, action, entity_type, entity_id,
                            metadata, ip, user_agent, request_id)
  VALUES (gen_random_uuid(), p_actor_id, 'USER', 'generation.deleted', 'generation', g.id::text,
          jsonb_build_object('code', g.code::text, 'counts', v_counts),
          p_ip, p_user_agent, p_request_id);

  PERFORM set_config('ssrs.deleting_generation_id', '', true);
  RETURN jsonb_build_object('counts', v_counts, 'sessionIds', to_jsonb(v_session_ids));
END;
$$;

-- 6. Delete one student account created by mistake (never used, not in a current roster).
CREATE FUNCTION ssrs_delete_student(
  p_student_id uuid, p_actor_id uuid, p_ip text, p_user_agent text, p_request_id text
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  s record;
  v_user_id uuid;
  v_block text;
  v_session_ids uuid[];
  v_counts jsonb;
BEGIN
  PERFORM set_config('ssrs.allow_append_only_purge', '', true);
  PERFORM pg_advisory_xact_lock(hashtext('ssrs:sync:roster'));

  -- SR1 lock order: the user row first, then the student, then (shared) the generation.
  SELECT user_id INTO v_user_id FROM "students" WHERE id = p_student_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'SSRS:NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;
  PERFORM 1 FROM "users" WHERE id = v_user_id FOR UPDATE;
  SELECT st.id, st.student_code, st.user_id, st.generation_id INTO s
    FROM "students" st WHERE st.id = p_student_id AND st.user_id = v_user_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'SSRS:NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;
  -- Archiving waits for this deletion (and the other way round).
  PERFORM 1 FROM "generations" WHERE id = s.generation_id FOR SHARE;
  IF EXISTS (SELECT 1 FROM "generations" WHERE id = s.generation_id AND status = 'ARCHIVED') THEN
    RAISE EXCEPTION 'SSRS:GENERATION_ARCHIVED' USING ERRCODE = 'P0001';
  END IF;

  v_block := ssrs_student_deletion_block(s.id);
  IF v_block IS NOT NULL THEN
    RAISE EXCEPTION 'SSRS:%', v_block USING ERRCODE = 'P0001';
  END IF;

  SELECT COALESCE(array_agg(id), '{}') INTO v_session_ids
    FROM "auth_sessions" WHERE user_id = s.user_id AND revoked_at IS NULL;

  v_counts := jsonb_build_object(
    'enrollments', (SELECT count(*) FROM "enrollments" WHERE student_id = s.id),
    'scores', (SELECT count(*) FROM "assessment_scores" sc
                 JOIN "enrollments" e ON e.id = sc.enrollment_id WHERE e.student_id = s.id),
    'scoreRevisions', (SELECT count(*) FROM "assessment_score_revisions" r
                         JOIN "assessment_scores" sc ON sc.id = r.score_id
                         JOIN "enrollments" e ON e.id = sc.enrollment_id WHERE e.student_id = s.id),
    'studentTerms', (SELECT count(*) FROM "student_terms" WHERE student_id = s.id),
    'studentIssues', (SELECT count(*) FROM "student_term_issues" WHERE student_id = s.id),
    'sessions', (SELECT count(*) FROM "auth_sessions" WHERE user_id = s.user_id)
  );

  PERFORM set_config('ssrs.deleting_student_id', s.id::text, true);

  DELETE FROM "assessment_score_revisions" r
   USING "assessment_scores" sc, "enrollments" e
   WHERE sc.id = r.score_id AND e.id = sc.enrollment_id AND e.student_id = s.id;
  DELETE FROM "assessment_scores" sc USING "enrollments" e
   WHERE e.id = sc.enrollment_id AND e.student_id = s.id;
  DELETE FROM "enrollments" WHERE student_id = s.id;
  DELETE FROM "student_term_issues" WHERE student_id = s.id;
  DELETE FROM "student_terms" WHERE student_id = s.id;
  DELETE FROM "students" WHERE id = s.id;
  DELETE FROM "users" WHERE id = s.user_id AND role = 'STUDENT';

  INSERT INTO "audit_logs" (id, actor_user_id, actor_type, action, entity_type, entity_id,
                            metadata, ip, user_agent, request_id)
  VALUES (gen_random_uuid(), p_actor_id, 'USER', 'student.deleted', 'student', s.id::text,
          jsonb_build_object('studentCode', s.student_code, 'generationId', s.generation_id,
                             'counts', v_counts),
          p_ip, p_user_agent, p_request_id);

  PERFORM set_config('ssrs.deleting_student_id', '', true);
  RETURN jsonb_build_object('counts', v_counts, 'sessionIds', to_jsonb(v_session_ids));
END;
$$;

REVOKE ALL ON FUNCTION ssrs_delete_generation(uuid, uuid, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION ssrs_delete_student(uuid, uuid, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION ssrs_student_deletion_block(uuid) FROM PUBLIC;

-- 7. The application role may EXECUTE the deletion functions (and the read-only rule); nothing
-- else changes.
CREATE OR REPLACE FUNCTION ssrs_grant_app_role() RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  app_role text := current_database() || '_app';
BEGIN
  IF current_database() LIKE 'prisma_migrate_shadow_db_%' THEN
    RETURN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = app_role) THEN
    RAISE EXCEPTION 'role % does not exist; run the migrations first', app_role;
  END IF;

  -- Backups are taken with --no-privileges, so a restored copy loses this revoke: re-issue it.
  REVOKE EXECUTE ON FUNCTION ssrs_grant_app_role() FROM PUBLIC;

  -- Only named roles may connect; nobody gets TEMPORARY (no temporary tables or functions).
  EXECUTE format('REVOKE ALL ON DATABASE %I FROM PUBLIC', current_database());
  EXECUTE format('REVOKE ALL ON DATABASE %I FROM %I', current_database(), app_role);
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO %I', current_database(), app_role);

  -- Use the schema, never create in it.
  REVOKE CREATE ON SCHEMA public FROM PUBLIC;
  EXECUTE format('REVOKE CREATE ON SCHEMA public FROM %I', app_role);
  EXECUTE format('GRANT USAGE ON SCHEMA public TO %I', app_role);

  -- Data access on every table; nothing on Prisma's migration history; the audit log is
  -- append-only (no UPDATE or DELETE privilege, on top of its trigger).
  EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA public FROM %I', app_role);
  EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO %I', app_role);
  EXECUTE format('REVOKE ALL ON TABLE "_prisma_migrations" FROM %I', app_role);
  EXECUTE format('REVOKE UPDATE, DELETE ON TABLE "audit_logs" FROM %I', app_role);
  -- 20261201120000_transcripts: the transcript settings row is never deleted.
  EXECUTE format('REVOKE DELETE ON TABLE "transcript_settings" FROM %I', app_role);
  EXECUTE format('GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO %I', app_role);
  -- 20261204120000_generation_lifecycle: the owner deletion functions, EXECUTE only.
  REVOKE ALL ON FUNCTION ssrs_delete_generation(uuid, uuid, text, text, text) FROM PUBLIC;
  REVOKE ALL ON FUNCTION ssrs_delete_student(uuid, uuid, text, text, text) FROM PUBLIC;
  REVOKE ALL ON FUNCTION ssrs_student_deletion_block(uuid) FROM PUBLIC;
  EXECUTE format('GRANT EXECUTE ON FUNCTION ssrs_delete_generation(uuid, uuid, text, text, text) TO %I', app_role);
  EXECUTE format('GRANT EXECUTE ON FUNCTION ssrs_delete_student(uuid, uuid, text, text, text) TO %I', app_role);
  EXECUTE format('GRANT EXECUTE ON FUNCTION ssrs_student_deletion_block(uuid) TO %I', app_role);

  -- Tables and sequences created by later migrations (as the same owner) get the same access.
  EXECUTE format(
    'ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO %I',
    app_role);
  EXECUTE format(
    'ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO %I', app_role);
END;
$$;
REVOKE EXECUTE ON FUNCTION ssrs_grant_app_role() FROM PUBLIC;

SELECT ssrs_grant_app_role();
