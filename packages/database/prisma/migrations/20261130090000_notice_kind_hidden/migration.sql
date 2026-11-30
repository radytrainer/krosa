-- Hide notices (docs/plan-group-chat-notifications.md N3): a term that stops being fully
-- released can be announced. The CHECK (kind = 'TEST') = (term_id IS NULL) still applies:
-- a TERM_HIDDEN notice always has a term.
ALTER TYPE "ChatNotificationKind" ADD VALUE 'TERM_HIDDEN' BEFORE 'TEST';
