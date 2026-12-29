-- Student Follow-up, Phase 4 (docs/plan-student-followup.md §8): when a term is released, students with
-- a failed subject get a card or a comment by "System". No existing row changes.

-- 1. The work list: one row per release of a term, saved together with the release. The worker does
-- the work afterwards. CASCADE: goes with its term when an archived generation is deleted.
CREATE TYPE "FollowupRunStatus" AS ENUM ('PENDING', 'DONE', 'FAILED');
CREATE TABLE "followup_release_runs" (
    "id" UUID NOT NULL,
    "term_id" UUID NOT NULL,
    "status" "FollowupRunStatus" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finished_at" TIMESTAMPTZ(3),

    CONSTRAINT "followup_release_runs_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "followup_release_runs_finished_check" CHECK (("status" = 'PENDING') = ("finished_at" IS NULL))
);
CREATE INDEX "followup_release_runs_status_created_at_idx" ON "followup_release_runs"("status", "created_at");
ALTER TABLE "followup_release_runs" ADD CONSTRAINT "followup_release_runs_term_id_fkey"
  FOREIGN KEY ("term_id") REFERENCES "terms"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- 2. "System" is not a user account: an empty author means System. Every existing row keeps its author.
ALTER TABLE "followup_cards" ALTER COLUMN "created_by" DROP NOT NULL;
ALTER TABLE "followup_comments" ALTER COLUMN "author_id" DROP NOT NULL;
ALTER TABLE "followup_card_events" ALTER COLUMN "actor_id" DROP NOT NULL;
-- System only adds a card or moves it back; everything else needs a person.
ALTER TABLE "followup_card_events" ADD CONSTRAINT "followup_card_events_actor_check" CHECK (
  "actor_id" IS NOT NULL OR "type" IN ('ADDED', 'MOVED_BACK'));

-- 3. Which release a System comment belongs to: exactly the comments without a person, never edited,
-- and at most one per card and release, also when the work runs twice.
ALTER TABLE "followup_comments" ADD COLUMN "release_run_id" UUID;
ALTER TABLE "followup_comments" ADD CONSTRAINT "followup_comments_system_check" CHECK (
  ("author_id" IS NULL) = ("release_run_id" IS NOT NULL)
  AND ("release_run_id" IS NULL OR "edited_at" IS NULL));
CREATE UNIQUE INDEX "followup_comments_release_run_id_card_id_key" ON "followup_comments"("release_run_id", "card_id");
ALTER TABLE "followup_comments" ADD CONSTRAINT "followup_comments_release_run_id_fkey"
  FOREIGN KEY ("release_run_id") REFERENCES "followup_release_runs"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
