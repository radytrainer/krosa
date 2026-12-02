-- Transcript export (docs/plan-transcript-export.md §2). Additive: new columns with defaults or
-- NULL, two new tables, three new enums. No existing data changes.
--
-- The application role gets the new tables through the default privileges set by
-- 20261118120000_app_role (this migration runs as the same owner), like
-- 20261124120000_group_chat_notices. transcript_settings has no DELETE for the app role (below).

-- CreateEnum
CREATE TYPE "StudyStatus" AS ENUM ('ACTIVE', 'WITHDRAWN', 'DROPPED_OUT');

-- CreateEnum
CREATE TYPE "TranscriptFormat" AS ENUM ('DOCX', 'PDF');

-- CreateEnum
CREATE TYPE "TranscriptExportStatus" AS ENUM ('QUEUED', 'RUNNING', 'SUCCEEDED', 'FAILED', 'EXPIRED');

-- AlterTable
ALTER TABLE "course_offerings"
  ADD COLUMN "transcript_title" TEXT,
  ADD COLUMN "transcript_category" TEXT,
  ADD COLUMN "credits_confirmed_at" TIMESTAMPTZ(3);

-- AlterTable
ALTER TABLE "generations" ADD COLUMN "batch_number" SMALLINT;

-- AlterTable
ALTER TABLE "students"
  ADD COLUMN "study_status" "StudyStatus" NOT NULL DEFAULT 'ACTIVE',
  ADD COLUMN "study_status_date" DATE,
  ADD COLUMN "study_status_reason" TEXT;

-- CreateTable
CREATE TABLE "transcript_settings" (
    "id" SMALLINT NOT NULL,
    "signer_name" TEXT,
    "signer_title" TEXT,
    "place" TEXT NOT NULL DEFAULT 'Phnom Penh',
    "signature" BYTEA,
    "signature_sha256" CHAR(64),
    "signature_width" INTEGER,
    "signature_height" INTEGER,
    "updated_by" UUID,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "transcript_settings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "transcript_exports" (
    "id" UUID NOT NULL,
    "generation_id" UUID NOT NULL,
    "format" "TranscriptFormat" NOT NULL,
    "issue_date" DATE NOT NULL,
    "status" "TranscriptExportStatus" NOT NULL DEFAULT 'QUEUED',
    "progress_current" INTEGER NOT NULL DEFAULT 0,
    "progress_total" INTEGER NOT NULL DEFAULT 0,
    "exported" INTEGER NOT NULL DEFAULT 0,
    "skipped_count" INTEGER NOT NULL DEFAULT 0,
    "skipped" JSONB NOT NULL DEFAULT '[]',
    "zip" BYTEA,
    "zip_size" INTEGER,
    "failure_code" TEXT,
    "failure_message" TEXT,
    "requested_by" UUID,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "queued_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "started_at" TIMESTAMPTZ(3),
    "heartbeat_at" TIMESTAMPTZ(3),
    "finished_at" TIMESTAMPTZ(3),
    "expires_at" TIMESTAMPTZ(3),

    CONSTRAINT "transcript_exports_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "transcript_exports_generation_id_queued_at_idx" ON "transcript_exports"("generation_id", "queued_at" DESC);

-- CreateIndex
CREATE INDEX "transcript_exports_status_idx" ON "transcript_exports"("status");

-- AddForeignKey
ALTER TABLE "transcript_exports" ADD CONSTRAINT "transcript_exports_generation_id_fkey" FOREIGN KEY ("generation_id") REFERENCES "generations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Constraints Prisma cannot express.
ALTER TABLE "course_offerings"
  ADD CONSTRAINT "course_offerings_transcript_category_check"
    CHECK ("transcript_category" IN ('IT_TRAINING', 'GENERAL_TRAINING', 'NONE')),
  ADD CONSTRAINT "course_offerings_transcript_title_check"
    CHECK ("transcript_title" IS NULL
      OR ("transcript_title" = btrim("transcript_title") AND length("transcript_title") BETWEEN 1 AND 200));

ALTER TABLE "generations"
  ADD CONSTRAINT "generations_batch_number_check" CHECK ("batch_number" > 0);

-- Date and reason are set exactly when the student is not ACTIVE.
ALTER TABLE "students"
  ADD CONSTRAINT "students_study_status_check" CHECK (
    ("study_status" = 'ACTIVE') = ("study_status_date" IS NULL)
    AND ("study_status" = 'ACTIVE') = ("study_status_reason" IS NULL)
  ),
  ADD CONSTRAINT "students_study_status_reason_check"
    CHECK ("study_status_reason" IS NULL OR length("study_status_reason") BETWEEN 1 AND 200);

ALTER TABLE "transcript_settings"
  ADD CONSTRAINT "transcript_settings_single_row_check" CHECK ("id" = 1),
  ADD CONSTRAINT "transcript_settings_sha_check"
    CHECK ("signature_sha256" IS NULL OR "signature_sha256" ~ '^[0-9a-f]{64}$'),
  ADD CONSTRAINT "transcript_settings_signature_check" CHECK (
    ("signature" IS NULL) = ("signature_sha256" IS NULL)
    AND ("signature" IS NULL) = ("signature_width" IS NULL)
    AND ("signature" IS NULL) = ("signature_height" IS NULL)
  );

ALTER TABLE "transcript_exports"
  ADD CONSTRAINT "transcript_exports_progress_check"
    CHECK ("progress_current" >= 0 AND "progress_total" >= 0 AND "exported" >= 0 AND "skipped_count" >= 0),
  ADD CONSTRAINT "transcript_exports_failure_message_check"
    CHECK ("failure_message" IS NULL OR length("failure_message") <= 200),
  ADD CONSTRAINT "transcript_exports_zip_check"
    CHECK ("status" = 'SUCCEEDED' OR "zip" IS NULL);

-- One queued or running export per generation.
CREATE UNIQUE INDEX "transcript_exports_one_active_idx" ON "transcript_exports"("generation_id")
  WHERE "status" IN ('QUEUED', 'RUNNING');

-- The settings row is never deleted by the application (the signature is removed by UPDATE):
-- the app role gets SELECT, INSERT, UPDATE only. ssrs_grant_app_role() below is the body of
-- 20261118120000_app_role copied verbatim, plus the one REVOKE DELETE line on
-- transcript_settings, so the revoke survives a re-grant after a restore. A test
-- (packages/database/src/grant-function.spec.ts) checks the two bodies differ only by that line.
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
