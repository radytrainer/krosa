-- Way back for formatted reasons. IT DELETES THE FORMATTING OF EVERY REASON (the plain text stays): take
-- a backup first. Run through scripts/db-guard.sh. Stops when there are formatted reasons, unless the
-- same session first ran:
--   SET ssrs.confirm_drop_followup_rich_reason = 'yes';
-- To take the labels back too, run this one first, then 20261229100100_followup_labels.sql.
BEGIN;
LOCK TABLE followup_cards, followup_card_events IN ACCESS EXCLUSIVE MODE;
DO $$ BEGIN
  IF (EXISTS (SELECT 1 FROM followup_cards WHERE rich_reason IS NOT NULL)
      OR EXISTS (SELECT 1 FROM followup_card_events WHERE old_rich_reason IS NOT NULL))
     AND current_setting('ssrs.confirm_drop_followup_rich_reason', true) IS DISTINCT FROM 'yes' THEN
    RAISE EXCEPTION 'there are formatted reasons: this script would delete their formatting';
  END IF;
END $$;

ALTER TABLE "followup_card_events" DROP COLUMN "old_rich_reason";
ALTER TABLE "followup_cards" DROP COLUMN "rich_reason";

DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20261229110000_followup_rich_reason';
COMMIT;
