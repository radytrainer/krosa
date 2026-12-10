-- Revert of migration 20261210120000_followup_integration (Follow-up integration).
--
-- Restores the state migration 20261208120000_student_sync left:
--   - ssrs_delete_generation, ssrs_grant_app_role: the 20261204120000_generation_lifecycle
--     bodies, word for word (CREATE OR REPLACE keeps their owner and grants; the migration did
--     not change ssrs_delete_student);
--   - the two students triggers (profile touch, deletion record) and their functions dropped; latest_term_number, profile_updated_at and
--     the three new students indexes dropped;
--   - followup_posts, followup_releases, student_deletions, integration_tokens dropped (delivery
--     history, deletion records and bot tokens: none of it is marks, enrollments or audit);
--   - FollowupPostStatus dropped; 'BOT' removed from UserRole (PostgreSQL cannot drop an enum
--     value: the type is rebuilt). Refused while a BOT user exists: disable and delete the bot
--     account first, deliberately;
--   - the migration record: removed, so `prisma migrate deploy` can apply it again.
-- Marks, enrollments, students and audit entries are not touched.
--
-- Run only through the guard, against a database you have approval for, for example:
--   scripts/db-guard.sh ssrs_test "$TEST_DATABASE_URL" psql < packages/database/prisma/reverts/20261210120000_followup_integration.sql

BEGIN;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "users" WHERE "role"::text = 'BOT') THEN
    RAISE EXCEPTION 'a BOT user exists; remove it before reverting 20261210120000_followup_integration';
  END IF;
END $$;

-- 5. Delete an archived generation and everything that belongs to it. Audit rows stay.
CREATE OR REPLACE FUNCTION ssrs_delete_generation(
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

DROP TRIGGER students_profile_touch ON "students";
DROP FUNCTION ssrs_student_profile_touch();
DROP TRIGGER students_deletion_record ON "students";
DROP FUNCTION ssrs_student_deletion_record();

DROP INDEX "students_student_code_trgm_idx";
DROP INDEX "students_generation_id_profile_updated_at_id_idx";
DROP INDEX "students_generation_id_study_status_idx";
ALTER TABLE "students" DROP COLUMN "latest_term_number", DROP COLUMN "profile_updated_at";

DROP TABLE "followup_posts";
DROP TABLE "followup_releases";
DROP TABLE "student_deletions";
DROP TABLE "integration_tokens";
DROP TYPE "FollowupPostStatus";

ALTER TYPE "UserRole" RENAME TO "UserRole_old";
CREATE TYPE "UserRole" AS ENUM ('ADMIN', 'STUDENT');
ALTER TABLE "users" ALTER COLUMN "role" TYPE "UserRole" USING ("role"::text::"UserRole");
DROP TYPE "UserRole_old";

DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20261210120000_followup_integration';

COMMIT;
