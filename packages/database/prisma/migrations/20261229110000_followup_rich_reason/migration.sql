-- Formatted reasons on follow-up cards. No existing row changes: two tables get one empty column each.
-- Empty: a reason from before, plain text, still shown as it is now.

-- The formatting of the reason (a checked document, never HTML); "reason" keeps the plain text.
ALTER TABLE "followup_cards" ADD COLUMN "rich_reason" JSONB;
ALTER TABLE "followup_cards" ADD CONSTRAINT "followup_cards_rich_reason_check"
  CHECK (jsonb_typeof("rich_reason") = 'object' AND octet_length("rich_reason"::text) <= 200000);

-- The formatting of an earlier reason, for the card history.
ALTER TABLE "followup_card_events" ADD COLUMN "old_rich_reason" JSONB;
ALTER TABLE "followup_card_events" ADD CONSTRAINT "followup_card_events_old_rich_reason_check"
  CHECK ("old_rich_reason" IS NULL OR ("type" = 'REASON_CHANGED'
    AND jsonb_typeof("old_rich_reason") = 'object' AND octet_length("old_rich_reason"::text) <= 200000));
