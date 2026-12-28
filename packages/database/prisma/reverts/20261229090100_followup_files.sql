-- Way back for Phase 3 (both migrations). IT DELETES EVERY FILE RECORD: take a backup first. The stored
-- files stay in storage and must be removed there. To undo a deployment, go back to the previous
-- version instead and leave the tables in place. Run through scripts/db-guard.sh. Stops when there are
-- files, unless the same session first ran:
--   SET ssrs.confirm_drop_followup_files = 'yes';
BEGIN;
LOCK TABLE followup_attachments, followup_file_deletions, followup_card_events IN ACCESS EXCLUSIVE MODE;
DO $$ BEGIN
  IF (EXISTS (SELECT 1 FROM followup_attachments) OR EXISTS (SELECT 1 FROM followup_file_deletions))
     AND current_setting('ssrs.confirm_drop_followup_files', true) IS DISTINCT FROM 'yes' THEN
    RAISE EXCEPTION 'there are follow-up files: this script would delete their records';
  END IF;
END $$;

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
    'transcriptExports', (SELECT count(*) FROM "transcript_exports" WHERE generation_id = g.id),
    'followupCards', (SELECT count(*) FROM "followup_cards" WHERE student_id = ANY(v_students)),
    'followupComments', (SELECT count(*) FROM "followup_comments" m
                           JOIN "followup_cards" c ON c.id = m.card_id
                          WHERE c.student_id = ANY(v_students))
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
  DELETE FROM "followup_comment_versions" v USING "followup_comments" m, "followup_cards" c
   WHERE m.id = v.comment_id AND c.id = m.card_id AND c.student_id = ANY(v_students);
  DELETE FROM "followup_comments" m USING "followup_cards" c
   WHERE c.id = m.card_id AND c.student_id = ANY(v_students);
  DELETE FROM "followup_card_events" e USING "followup_cards" c
   WHERE c.id = e.card_id AND c.student_id = ANY(v_students);
  DELETE FROM "followup_cards" WHERE student_id = ANY(v_students);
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
  -- 20261224090100_roles_permissions: what a role may do changes only by migration; a role
  -- assignment is changed, never deleted.
  EXECUTE format('REVOKE INSERT, UPDATE, DELETE ON TABLE "permission_sets", "permission_set_items", "roles" FROM %I', app_role);
  EXECUTE format('REVOKE DELETE ON TABLE "user_roles" FROM %I', app_role);
  -- 20261225090000_followup: nothing is deleted; the earlier texts and the card history never change.
  EXECUTE format('REVOKE DELETE ON TABLE "followup_cards", "followup_comments" FROM %I', app_role);
  EXECUTE format('REVOKE UPDATE, DELETE ON TABLE "followup_comment_versions", "followup_card_events" FROM %I', app_role);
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

DELETE FROM "permission_set_items" WHERE "permission" LIKE 'followup.files.%';
DELETE FROM "followup_card_events" WHERE "attachment_id" IS NOT NULL;
ALTER TABLE "followup_card_events" DROP COLUMN "attachment_id";
DROP TABLE "followup_attachments", "followup_file_deletions";
DROP TYPE "FollowupAttachmentKind", "FollowupAttachmentStatus";

-- PostgreSQL cannot drop enum values: make the type again without the three new ones.
ALTER TABLE "followup_card_events" DROP CONSTRAINT "followup_card_events_detail_check";
ALTER TYPE "FollowupEventType" RENAME TO "FollowupEventType_old";
CREATE TYPE "FollowupEventType" AS ENUM ('ADDED', 'REASON_CHANGED', 'MOVED_OUT', 'MOVED_BACK', 'TUTOR_CHANGED');
ALTER TABLE "followup_card_events" ALTER COLUMN "type" TYPE "FollowupEventType"
  USING "type"::text::"FollowupEventType";
DROP TYPE "FollowupEventType_old";
ALTER TABLE "followup_card_events" ADD CONSTRAINT "followup_card_events_detail_check" CHECK (
  ("type" = 'REASON_CHANGED') = ("old_reason" IS NOT NULL)
  AND ("type" = 'TUTOR_CHANGED' OR ("old_tutor_id" IS NULL AND "new_tutor_id" IS NULL)));

SELECT ssrs_grant_app_role();
DELETE FROM "_prisma_migrations" WHERE "migration_name" IN
  ('20261229090000_followup_file_events', '20261229090100_followup_files');
COMMIT;
