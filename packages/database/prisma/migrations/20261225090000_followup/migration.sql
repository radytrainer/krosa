-- Student Follow-up, Phase 2 (docs/plan-student-followup.md §4 and §6): one card per student,
-- comments with their earlier texts, and the card history. No row of an existing table is changed,
-- except the description of the TRAINER permission set.

-- 1. Tables.
CREATE TYPE "FollowupCardStatus" AS ENUM ('OPEN', 'MOVED_OUT');
CREATE TYPE "FollowupEventType" AS ENUM ('ADDED', 'REASON_CHANGED', 'MOVED_OUT', 'MOVED_BACK', 'TUTOR_CHANGED');

-- One card per student, for ever. RESTRICT: a student with a card cannot be deleted by accident.
CREATE TABLE "followup_cards" (
    "id" UUID NOT NULL,
    "student_id" UUID NOT NULL,
    "status" "FollowupCardStatus" NOT NULL DEFAULT 'OPEN',
    "reason" TEXT NOT NULL,
    "tutor_id" UUID,
    "created_by" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "followup_cards_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "followup_cards_reason_check" CHECK (char_length("reason") BETWEEN 1 AND 1000)
);

-- Markdown, checked by the server before it is stored. edited_at: the "edited" mark.
CREATE TABLE "followup_comments" (
    "id" UUID NOT NULL,
    "card_id" UUID NOT NULL,
    "author_id" UUID NOT NULL,
    "body" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "edited_at" TIMESTAMPTZ(3),

    CONSTRAINT "followup_comments_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "followup_comments_body_check" CHECK (char_length("body") BETWEEN 1 AND 10000)
);

-- The text a comment had before each edit.
CREATE TABLE "followup_comment_versions" (
    "id" UUID NOT NULL,
    "comment_id" UUID NOT NULL,
    "body" TEXT NOT NULL,
    "replaced_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "followup_comment_versions_pkey" PRIMARY KEY ("id")
);

-- Card history. old_reason: only for REASON_CHANGED; the tutor columns: only for TUTOR_CHANGED.
CREATE TABLE "followup_card_events" (
    "id" UUID NOT NULL,
    "card_id" UUID NOT NULL,
    "type" "FollowupEventType" NOT NULL,
    "actor_id" UUID NOT NULL,
    "old_reason" TEXT,
    "old_tutor_id" UUID,
    "new_tutor_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "followup_card_events_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "followup_card_events_detail_check" CHECK (
      ("type" = 'REASON_CHANGED') = ("old_reason" IS NOT NULL)
      AND ("type" = 'TUTOR_CHANGED' OR ("old_tutor_id" IS NULL AND "new_tutor_id" IS NULL)))
);

-- 2. Indexes: one card per student; "my students"; a card's thread and history in order.
CREATE UNIQUE INDEX "followup_cards_student_id_key" ON "followup_cards"("student_id");
CREATE INDEX "followup_cards_tutor_id_idx" ON "followup_cards"("tutor_id");
CREATE INDEX "followup_comments_card_id_created_at_idx" ON "followup_comments"("card_id", "created_at");
CREATE INDEX "followup_comment_versions_comment_id_replaced_at_idx" ON "followup_comment_versions"("comment_id", "replaced_at");
CREATE INDEX "followup_card_events_card_id_created_at_idx" ON "followup_card_events"("card_id", "created_at");

ALTER TABLE "followup_cards" ADD CONSTRAINT "followup_cards_student_id_fkey"
  FOREIGN KEY ("student_id") REFERENCES "students"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "followup_cards" ADD CONSTRAINT "followup_cards_tutor_id_fkey"
  FOREIGN KEY ("tutor_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "followup_cards" ADD CONSTRAINT "followup_cards_created_by_fkey"
  FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "followup_comments" ADD CONSTRAINT "followup_comments_card_id_fkey"
  FOREIGN KEY ("card_id") REFERENCES "followup_cards"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "followup_comments" ADD CONSTRAINT "followup_comments_author_id_fkey"
  FOREIGN KEY ("author_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "followup_comment_versions" ADD CONSTRAINT "followup_comment_versions_comment_id_fkey"
  FOREIGN KEY ("comment_id") REFERENCES "followup_comments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "followup_card_events" ADD CONSTRAINT "followup_card_events_card_id_fkey"
  FOREIGN KEY ("card_id") REFERENCES "followup_cards"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "followup_card_events" ADD CONSTRAINT "followup_card_events_actor_id_fkey"
  FOREIGN KEY ("actor_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "followup_card_events" ADD CONSTRAINT "followup_card_events_old_tutor_id_fkey"
  FOREIGN KEY ("old_tutor_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "followup_card_events" ADD CONSTRAINT "followup_card_events_new_tutor_id_fkey"
  FOREIGN KEY ("new_tutor_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- 3. Permissions (the plan's §3 table). The file permissions come with Phase 3.
INSERT INTO "permission_set_items" ("set_code", "permission") VALUES
  ('ACADEMIC', 'followup.read'),
  ('ACADEMIC', 'followup.create'),
  ('ACADEMIC', 'followup.edit'),
  ('ACADEMIC', 'followup.comment'),
  ('ACADEMIC', 'followup.move'),
  ('ACADEMIC', 'followup.tutor.assign'),
  ('TRAINER', 'students.search'),
  ('TRAINER', 'students.sync_one'),
  ('TRAINER', 'followup.read'),
  ('TRAINER', 'followup.create'),
  ('TRAINER', 'followup.edit'),
  ('TRAINER', 'followup.comment');
UPDATE "permission_sets" SET "description" = 'Follow-up, student search and single-student sync'
 WHERE "code" = 'TRAINER';

-- 4. "Created by mistake" (SF9): a student with a card is never deleted. The 20261207120000 body
-- plus one reason, HAS_FOLLOWUP_CARD, after PASSWORD_CHANGED.
CREATE OR REPLACE FUNCTION ssrs_student_deletion_block(p_student_id uuid) RETURNS text
LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT CASE
    WHEN s.name_edited_at IS NOT NULL THEN 'NAME_EDITED'
    WHEN u.last_login_at IS NOT NULL THEN 'SIGNED_IN'
    WHEN u.password_changed_at IS NOT NULL THEN 'PASSWORD_CHANGED'
    WHEN EXISTS (SELECT 1 FROM "followup_cards" c WHERE c.student_id = s.id) THEN 'HAS_FOLLOWUP_CARD'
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

-- 5. Deleting an archived generation also deletes its cards, comments and history, and counts them.
-- The 20261204120000 body plus those lines.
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

-- 6. Application role rights: the 20261224090100 body plus the follow-up tables.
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

SELECT ssrs_grant_app_role();
