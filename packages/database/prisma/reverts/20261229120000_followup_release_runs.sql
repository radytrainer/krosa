-- Way back for the automatic add on release. Run through scripts/db-guard.sh. Deletes nothing of a card:
-- it stops when System already added a card, comment or move. The list of release runs goes.
BEGIN;
LOCK TABLE followup_cards, followup_comments, followup_card_events, followup_release_runs IN ACCESS EXCLUSIVE MODE;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM followup_cards WHERE created_by IS NULL)
     OR EXISTS (SELECT 1 FROM followup_comments WHERE author_id IS NULL)
     OR EXISTS (SELECT 1 FROM followup_card_events WHERE actor_id IS NULL) THEN
    RAISE EXCEPTION 'System already added cards, comments or moves: restore a backup instead';
  END IF;
END $$;

ALTER TABLE "followup_comments" DROP CONSTRAINT "followup_comments_system_check";
ALTER TABLE "followup_comments" DROP COLUMN "release_run_id";
ALTER TABLE "followup_card_events" DROP CONSTRAINT "followup_card_events_actor_check";
ALTER TABLE "followup_card_events" ALTER COLUMN "actor_id" SET NOT NULL;
ALTER TABLE "followup_comments" ALTER COLUMN "author_id" SET NOT NULL;
ALTER TABLE "followup_cards" ALTER COLUMN "created_by" SET NOT NULL;
DROP TABLE "followup_release_runs";
DROP TYPE "FollowupRunStatus";

DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20261229120000_followup_release_runs';
COMMIT;
