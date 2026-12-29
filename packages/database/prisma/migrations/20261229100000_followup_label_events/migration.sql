-- Follow-up labels, part 1: the card history can say a label was added or removed. On its own because
-- PostgreSQL cannot use a new enum value in the transaction that adds it.
ALTER TYPE "FollowupEventType" ADD VALUE 'LABEL_ADDED';
ALTER TYPE "FollowupEventType" ADD VALUE 'LABEL_REMOVED';
