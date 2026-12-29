-- Trainers may view the academic pages, unreleased marks included (docs/decisions.md RO12). View
-- only: no permission that changes anything. Sheets, syncs, releases and the audit log stay closed.
INSERT INTO "permission_set_items" ("set_code", "permission") VALUES
  ('TRAINER', 'generations.read'),
  ('TRAINER', 'students.read'),
  ('TRAINER', 'monitoring.read');

UPDATE "permission_sets"
   SET "description" = 'Follow-up, single-student sync, and view-only academic pages'
 WHERE "code" = 'TRAINER';
