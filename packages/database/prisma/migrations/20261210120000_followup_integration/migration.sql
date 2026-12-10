-- Follow-up integration (docs/decisions.md FU1–FU20, docs/integration/follow-up-api.md).
-- Additive: a BOT role and its bearer tokens, a "profile changed" timestamp and the latest term
-- number on students, a record of deleted students, and the Follow-up outbox.
-- PostgreSQL >= 12: ALTER TYPE ... ADD VALUE runs inside the migration's transaction; the new
-- value 'BOT' is not used anywhere below (it may not be until the transaction commits).
-- Revert: prisma/reverts/20261210120000_followup_integration.sql.

-- 1. Tables, columns, indexes.
-- CreateEnum
CREATE TYPE "FollowupPostStatus" AS ENUM ('PENDING', 'SENDING', 'SENT', 'FAILED', 'DEAD', 'SKIPPED');

-- AlterEnum
ALTER TYPE "UserRole" ADD VALUE 'BOT';

-- AlterTable
ALTER TABLE "students" ADD COLUMN     "latest_term_number" SMALLINT,
ADD COLUMN     "profile_updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

-- CreateTable
CREATE TABLE "integration_tokens" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "token_hash" CHAR(64) NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "last_used_at" TIMESTAMPTZ(3),
    "revoked_at" TIMESTAMPTZ(3),
    "revoke_reason" TEXT,

    CONSTRAINT "integration_tokens_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "integration_tokens_revoke_reason_check"
      CHECK ("revoke_reason" IS NULL OR "revoke_reason" IN ('SUPERSEDED', 'REVOKED', 'PASSWORD_RESET', 'DISABLED')),
    CONSTRAINT "integration_tokens_revoked_check"
      CHECK (("revoked_at" IS NULL) = ("revoke_reason" IS NULL))
);

-- CreateTable
CREATE TABLE "student_deletions" (
    "id" UUID NOT NULL,
    "student_code" TEXT NOT NULL,
    "generation_id" UUID NOT NULL,
    "generation_code" CITEXT NOT NULL,
    "deleted_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "student_deletions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "followup_releases" (
    "id" UUID NOT NULL,
    "term_id" UUID NOT NULL,
    "generation_id" UUID NOT NULL,
    "released_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "requested_by_id" UUID,
    "trigger" TEXT NOT NULL,
    "queued_count" INTEGER NOT NULL,
    "sent_count" INTEGER NOT NULL DEFAULT 0,
    "failed_count" INTEGER NOT NULL DEFAULT 0,
    "dead_count" INTEGER NOT NULL DEFAULT 0,
    "skipped_count" INTEGER NOT NULL DEFAULT 0,
    "no_grade_scale" BOOLEAN NOT NULL DEFAULT false,
    "completed_at" TIMESTAMPTZ(3),

    CONSTRAINT "followup_releases_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "followup_releases_trigger_check" CHECK ("trigger" IN ('TERM', 'SOURCE', 'AFTER_SYNC'))
);

-- CreateTable
CREATE TABLE "followup_posts" (
    "id" UUID NOT NULL,
    "release_id" UUID NOT NULL,
    "student_code" TEXT NOT NULL,
    "idempotency_key" TEXT NOT NULL,
    "failed_subjects" JSONB NOT NULL,
    "status" "FollowupPostStatus" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "last_error_code" TEXT,
    "last_http_status" INTEGER,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sent_at" TIMESTAMPTZ(3),

    CONSTRAINT "followup_posts_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "integration_tokens_token_hash_key" ON "integration_tokens"("token_hash");

-- CreateIndex
CREATE INDEX "integration_tokens_user_id_valid_idx" ON "integration_tokens"("user_id") WHERE (revoked_at IS NULL);

-- CreateIndex
CREATE INDEX "student_deletions_student_code_deleted_at_idx" ON "student_deletions"("student_code", "deleted_at" DESC);

-- CreateIndex
CREATE INDEX "student_deletions_generation_code_deleted_at_idx" ON "student_deletions"("generation_code", "deleted_at" DESC);

-- CreateIndex
CREATE INDEX "followup_releases_term_id_idx" ON "followup_releases"("term_id");

-- CreateIndex
CREATE INDEX "followup_releases_generation_id_idx" ON "followup_releases"("generation_id");

-- CreateIndex
CREATE UNIQUE INDEX "followup_posts_idempotency_key_key" ON "followup_posts"("idempotency_key");

-- CreateIndex
CREATE INDEX "followup_posts_status_created_at_idx" ON "followup_posts"("status", "created_at");

-- CreateIndex
CREATE INDEX "followup_posts_release_id_idx" ON "followup_posts"("release_id");

-- CreateIndex
CREATE INDEX "students_student_code_trgm_idx" ON "students" USING GIN ("student_code" gin_trgm_ops);

-- CreateIndex
CREATE INDEX "students_generation_id_profile_updated_at_id_idx" ON "students"("generation_id", "profile_updated_at", "id");

-- CreateIndex
CREATE INDEX "students_generation_id_study_status_idx" ON "students"("generation_id", "study_status");

-- AddForeignKey
ALTER TABLE "integration_tokens" ADD CONSTRAINT "integration_tokens_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "followup_releases" ADD CONSTRAINT "followup_releases_term_id_fkey" FOREIGN KEY ("term_id") REFERENCES "terms"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "followup_releases" ADD CONSTRAINT "followup_releases_generation_id_fkey" FOREIGN KEY ("generation_id") REFERENCES "generations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "followup_posts" ADD CONSTRAINT "followup_posts_release_id_fkey" FOREIGN KEY ("release_id") REFERENCES "followup_releases"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Backfill, before the trigger exists: the latest term number from the term enrollments (as
-- refreshLatestTerm picks it), and "profile changed" = the last update so far. students has no
-- trigger and updated_at is set by Prisma, so this UPDATE changes nothing else.
UPDATE "students" s
   SET "latest_term_number" = (SELECT max(t.number) FROM "student_terms" x
                                 JOIN "terms" t ON t.id = x.term_id
                                WHERE x.student_id = s.id),
       "profile_updated_at" = s."updated_at";

-- Trigger: profile_updated_at moves only when a field the integration returns changes. "Last
-- seen" markers (last_seen_sync_job_id, source_id) and every other column leave it alone, so a
-- re-sync of unchanged data does not make every student look changed (FU10).
CREATE FUNCTION ssrs_student_profile_touch() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NEW.full_name IS DISTINCT FROM OLD.full_name
     OR NEW.first_name IS DISTINCT FROM OLD.first_name
     OR NEW.last_name IS DISTINCT FROM OLD.last_name
     OR NEW.gender IS DISTINCT FROM OLD.gender
     OR NEW.study_status IS DISTINCT FROM OLD.study_status
     OR NEW.class_name IS DISTINCT FROM OLD.class_name
     OR NEW.program_id IS DISTINCT FROM OLD.program_id
     OR NEW.latest_term_number IS DISTINCT FROM OLD.latest_term_number
     OR NEW.generation_id IS DISTINCT FROM OLD.generation_id THEN
    NEW.profile_updated_at := clock_timestamp();
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER students_profile_touch
BEFORE UPDATE ON "students"
FOR EACH ROW EXECUTE FUNCTION ssrs_student_profile_touch();

-- Trigger: every deleted student account leaves one student_deletions row (code, generation id,
-- generation code; never a name), whoever deletes it: ssrs_delete_student, ssrs_delete_generation
-- or a sheet replacement (FU13). SECURITY DEFINER, owned by the migrating role, so the
-- application role needs no INSERT on student_deletions (it stays SELECT-only). TRUNCATE does not
-- fire it.
CREATE FUNCTION ssrs_student_deletion_record() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  INSERT INTO "student_deletions" (id, student_code, generation_id, generation_code, deleted_at)
  SELECT gen_random_uuid(), OLD.student_code, OLD.generation_id, g.code, now()
    FROM "generations" g WHERE g.id = OLD.generation_id;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION ssrs_student_deletion_record() FROM PUBLIC;

CREATE TRIGGER students_deletion_record
AFTER DELETE ON "students"
FOR EACH ROW EXECUTE FUNCTION ssrs_student_deletion_record();

-- 2. ssrs_delete_generation: the 20261204120000_generation_lifecycle body, plus the deletion of
-- the generation's Follow-up delivery history (before its terms go). Its students are deleted
-- before the generation row, so the trigger above still reads the generation code.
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
  DELETE FROM "followup_posts" p USING "followup_releases" fr
   WHERE fr.id = p.release_id AND fr.generation_id = g.id;
  DELETE FROM "followup_releases" WHERE generation_id = g.id;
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

REVOKE ALL ON FUNCTION ssrs_delete_generation(uuid, uuid, text, text, text) FROM PUBLIC;

-- 3. ssrs_grant_app_role: the 20261204120000_generation_lifecycle body, plus student_deletions
-- read-only for the application role (FU13).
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
  -- 20261210120000_followup_integration: written only by the owner deletion functions.
  EXECUTE format('REVOKE INSERT, UPDATE, DELETE ON TABLE "student_deletions" FROM %I', app_role);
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

-- Re-applies every grant, including the student_deletions REVOKE above (the default privileges
-- gave the application role full access when the table was created).
SELECT ssrs_grant_app_role();
