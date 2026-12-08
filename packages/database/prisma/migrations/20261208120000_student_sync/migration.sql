-- Single-student sync (docs/decisions.md SS1–SS9). A student sync is a SOURCE job of the term's
-- ACTIVE sheet with student_id set: the one-active-per-source and one-active-per-term indexes
-- keep it from running beside a full sync of the term, and the other way round.
--
-- student_change_hash: the hash of the preview the admin confirmed; the job applies nothing when
-- the sheet no longer gives the same changes (STUDENT_SHEET_CHANGED).
--
-- ON DELETE SET NULL: deleting a student (ssrs_delete_student) or a generation
-- (ssrs_delete_generation) keeps working when student jobs name the student. No trigger exists on
-- sync_jobs, so the SET NULL update is never blocked; the CHECK allows a NULL student_id.
-- New columns on an existing table are covered by its table grants: ssrs_grant_app_role() is
-- unchanged.
ALTER TABLE "sync_jobs"
  ADD COLUMN "student_id" uuid NULL REFERENCES "students"("id") ON DELETE SET NULL,
  ADD COLUMN "student_change_hash" text NULL;

ALTER TABLE "sync_jobs"
  ADD CONSTRAINT "sync_jobs_student_job_check" CHECK (
    "student_id" IS NULL OR (
      "scope" = 'SOURCE'
      AND "student_change_hash" IS NOT NULL
      AND "parent_id" IS NULL
      AND "preview_id" IS NULL
      AND "release_after_sync" = false
    )
  ),
  -- A live student job always names its student: deleting the student is refused while the job
  -- is unfinished (ssrs_delete_student: SYNC_RUNNING), and the engine fails a student job
  -- without a student (STUDENT_DELETED) instead of running it as a full sync.
  ADD CONSTRAINT "sync_jobs_student_job_live_check" CHECK (
    "student_change_hash" IS NULL OR "student_id" IS NOT NULL OR "finished_at" IS NOT NULL
  );

CREATE INDEX "sync_jobs_student_id_idx" ON "sync_jobs" ("student_id") WHERE "student_id" IS NOT NULL;
