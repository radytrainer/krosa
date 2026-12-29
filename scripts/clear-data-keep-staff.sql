-- Clears all application data from a LOCAL database. Keeps every staff account with its role, the
-- roles and permissions, and the migration history. Run it through scripts/db-guard.sh.
-- Stored follow-up files are queued: the worker removes them when it runs again.
-- Stop `pnpm dev` first. This cannot be undone without a backup.
\set ON_ERROR_STOP on

BEGIN;

DO $$
DECLARE
  tables text;
BEGIN
  -- Local databases only. The beta database (krosa_beta) and any other name are refused.
  IF current_database() <> 'ssrs' AND current_database() NOT LIKE 'ssrs\_%' THEN
    RAISE EXCEPTION 'Database "%" is not a local ssrs database: nothing was cleared', current_database();
  END IF;

  -- The role that manages accounts (user_roles), not users.role: that one gives no rights.
  IF NOT EXISTS (
    SELECT 1 FROM users u JOIN user_roles r ON r.user_id = u.id
     WHERE r.role_code = 'ADMIN' AND u.role <> 'STUDENT' AND u.status = 'ACTIVE'
  ) THEN
    RAISE EXCEPTION 'No active account with the role Admin: nothing was cleared';
  END IF;

  -- The rows go, the files are still in storage. The queue itself is never cleared here. The tables
  -- are missing in a database without the follow-up files migration.
  IF to_regclass('public.followup_file_deletions') IS NOT NULL THEN
    INSERT INTO followup_file_deletions (attachment_id)
    SELECT id FROM followup_attachments WHERE purged_at IS NULL
    ON CONFLICT DO NOTHING;
  END IF;

  SELECT string_agg(format('%I.%I', schemaname, tablename), ', ')
    INTO tables
    FROM pg_tables
   WHERE schemaname = 'public'
     AND tablename NOT IN ('users', 'user_roles', 'roles', 'permission_sets',
                           'permission_set_items', 'followup_file_deletions',
                           '_prisma_migrations');

  -- No CASCADE: a table that still points at a cleared one must fail, not be emptied silently.
  -- TRUNCATE does not fire the row triggers that make audit_logs and score history append-only.
  EXECUTE 'TRUNCATE TABLE ' || tables;
END $$;

DELETE FROM users WHERE role = 'STUDENT';

UPDATE users SET failed_login_count = 0, locked_until = NULL;

COMMIT;

SELECT r.role_code, u.status, count(*)
  FROM users u LEFT JOIN user_roles r ON r.user_id = u.id
 GROUP BY r.role_code, u.status;
