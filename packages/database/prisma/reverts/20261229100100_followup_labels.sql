-- Way back for labels and formatted comments (both migrations). IT DELETES EVERY LABEL AND ALL COMMENT
-- FORMATTING (the plain text stays): take a backup first. Run through scripts/db-guard.sh. Stops when
-- there are labels or formatted comments, unless the same session first ran:
--   SET ssrs.confirm_drop_followup_labels = 'yes';
BEGIN;
LOCK TABLE followup_labels, followup_card_labels, followup_card_events, followup_comments,
  followup_comment_versions IN ACCESS EXCLUSIVE MODE;
DO $$ BEGIN
  IF (EXISTS (SELECT 1 FROM followup_labels)
      OR EXISTS (SELECT 1 FROM followup_comments WHERE rich_body IS NOT NULL)
      OR EXISTS (SELECT 1 FROM followup_comment_versions WHERE rich_body IS NOT NULL))
     AND current_setting('ssrs.confirm_drop_followup_labels', true) IS DISTINCT FROM 'yes' THEN
    RAISE EXCEPTION 'there are labels or formatted comments: this script would delete them';
  END IF;
END $$;

DELETE FROM "permission_set_items" WHERE "permission" = 'followup.labels';
DELETE FROM "followup_card_events" WHERE "label_id" IS NOT NULL;
ALTER TABLE "followup_card_events" DROP COLUMN "label_id";
DROP TABLE "followup_card_labels", "followup_labels";
ALTER TABLE "followup_comments" DROP COLUMN "rich_body";
ALTER TABLE "followup_comment_versions" DROP COLUMN "rich_body";

-- PostgreSQL cannot drop enum values: make the type again without the two new ones.
ALTER TABLE "followup_card_events" DROP CONSTRAINT "followup_card_events_detail_check";
ALTER TABLE "followup_card_events" DROP CONSTRAINT "followup_card_events_attachment_check";
ALTER TYPE "FollowupEventType" RENAME TO "FollowupEventType_old";
CREATE TYPE "FollowupEventType" AS ENUM ('ADDED', 'REASON_CHANGED', 'MOVED_OUT', 'MOVED_BACK',
  'TUTOR_CHANGED', 'FILE_ADDED', 'FILE_DELETED', 'FILE_RESTORED');
ALTER TABLE "followup_card_events" ALTER COLUMN "type" TYPE "FollowupEventType"
  USING "type"::text::"FollowupEventType";
DROP TYPE "FollowupEventType_old";
ALTER TABLE "followup_card_events" ADD CONSTRAINT "followup_card_events_detail_check" CHECK (
  ("type" = 'REASON_CHANGED') = ("old_reason" IS NOT NULL)
  AND ("type" = 'TUTOR_CHANGED' OR ("old_tutor_id" IS NULL AND "new_tutor_id" IS NULL)));
ALTER TABLE "followup_card_events" ADD CONSTRAINT "followup_card_events_attachment_check" CHECK (
  ("type" IN ('FILE_ADDED', 'FILE_DELETED', 'FILE_RESTORED')) = ("attachment_id" IS NOT NULL));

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
  -- Phase 3: the row of a file is never deleted, only marked.
  EXECUTE format('REVOKE DELETE ON TABLE "followup_attachments" FROM %I', app_role);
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
DELETE FROM "_prisma_migrations" WHERE "migration_name" LIKE '%\_followup\_label%';
COMMIT;
