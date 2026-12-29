-- Way back for 20261228090000_trainer_view_access. Run through scripts/db-guard.sh. Trainers lose
-- the pages on their next request; no other data changes.
BEGIN;
DELETE FROM "permission_set_items"
 WHERE "set_code" = 'TRAINER'
   AND "permission" IN ('generations.read', 'students.read', 'monitoring.read');
UPDATE "permission_sets" SET "description" = 'Follow-up, student search and single-student sync'
 WHERE "code" = 'TRAINER';
DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20261228090000_trainer_view_access';
COMMIT;
