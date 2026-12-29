-- Follow-up labels and formatted comments, part 2. No existing row changes: three existing tables get
-- one empty column each.

-- 1. Labels, one list for all boards. Deleting one marks it: the card history still names it.
CREATE TABLE "followup_labels" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "color" TEXT NOT NULL,
    "created_by" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deleted_at" TIMESTAMPTZ(3),
    "deleted_by" UUID,

    CONSTRAINT "followup_labels_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "followup_labels_name_check" CHECK (char_length("name") BETWEEN 1 AND 40 AND "name" = btrim("name")),
    CONSTRAINT "followup_labels_color_check" CHECK ("color" IN
      ('red', 'orange', 'yellow', 'green', 'teal', 'blue', 'purple', 'pink', 'brown', 'gray')),
    CONSTRAINT "followup_labels_deleted_check" CHECK (("deleted_at" IS NULL) = ("deleted_by" IS NULL))
);

-- The labels on a card now. CASCADE: they go with the card when an archived generation is deleted;
-- nothing else can delete a card.
CREATE TABLE "followup_card_labels" (
    "card_id" UUID NOT NULL,
    "label_id" UUID NOT NULL,
    "added_by" UUID NOT NULL,
    "added_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "followup_card_labels_pkey" PRIMARY KEY ("card_id", "label_id")
);

-- Which label a history entry is about.
ALTER TABLE "followup_card_events" ADD COLUMN "label_id" UUID;
ALTER TABLE "followup_card_events" ADD CONSTRAINT "followup_card_events_label_check" CHECK (
  ("type" IN ('LABEL_ADDED', 'LABEL_REMOVED')) = ("label_id" IS NOT NULL));

-- 2. Indexes: one label per name, whatever its capitals; the cards of a label.
CREATE UNIQUE INDEX "followup_labels_name_key" ON "followup_labels"(lower("name")) WHERE "deleted_at" IS NULL;
CREATE INDEX "followup_card_labels_label_id_idx" ON "followup_card_labels"("label_id");

ALTER TABLE "followup_labels" ADD CONSTRAINT "followup_labels_created_by_fkey"
  FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "followup_labels" ADD CONSTRAINT "followup_labels_deleted_by_fkey"
  FOREIGN KEY ("deleted_by") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "followup_card_labels" ADD CONSTRAINT "followup_card_labels_card_id_fkey"
  FOREIGN KEY ("card_id") REFERENCES "followup_cards"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "followup_card_labels" ADD CONSTRAINT "followup_card_labels_label_id_fkey"
  FOREIGN KEY ("label_id") REFERENCES "followup_labels"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "followup_card_labels" ADD CONSTRAINT "followup_card_labels_added_by_fkey"
  FOREIGN KEY ("added_by") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "followup_card_events" ADD CONSTRAINT "followup_card_events_label_id_fkey"
  FOREIGN KEY ("label_id") REFERENCES "followup_labels"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- 3. Formatted comments: the formatting (a checked document, never HTML). "body" keeps the plain text.
-- Empty: a comment from before, still shown as it is now.
ALTER TABLE "followup_comments" ADD COLUMN "rich_body" JSONB;
ALTER TABLE "followup_comment_versions" ADD COLUMN "rich_body" JSONB;
ALTER TABLE "followup_comments" ADD CONSTRAINT "followup_comments_rich_body_check"
  CHECK (jsonb_typeof("rich_body") = 'object' AND octet_length("rich_body"::text) <= 200000);
ALTER TABLE "followup_comment_versions" ADD CONSTRAINT "followup_comment_versions_rich_body_check"
  CHECK (jsonb_typeof("rich_body") = 'object' AND octet_length("rich_body"::text) <= 200000);

-- 4. Permission: create and delete labels, put them on a card and take them off.
INSERT INTO "permission_set_items" ("set_code", "permission") VALUES
  ('ACADEMIC', 'followup.labels'),
  ('TRAINER', 'followup.labels');

-- 5. Application role rights: the 20261229090100 body plus one line.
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
  -- Labels: the row of a label is never deleted, only marked: the card history names it.
  EXECUTE format('REVOKE DELETE ON TABLE "followup_labels" FROM %I', app_role);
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
