-- Student Follow-up, Phase 3, part 1: the card history can say a file was added, deleted or
-- restored. On its own because PostgreSQL cannot use a new enum value in the transaction that adds it.
ALTER TYPE "FollowupEventType" ADD VALUE 'FILE_ADDED';
ALTER TYPE "FollowupEventType" ADD VALUE 'FILE_DELETED';
ALTER TYPE "FollowupEventType" ADD VALUE 'FILE_RESTORED';
