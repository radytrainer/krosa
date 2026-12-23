-- Way back for migration 2. Migration 1 stays: PostgreSQL cannot drop an enum value, and an unused
-- one does no harm. STAFF accounts are kept and refused by the old version.
BEGIN;

CREATE OR REPLACE FUNCTION ssrs_grant_app_role() RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  app_role text := current_database() || '_app';
BEGIN
  IF current_database() LIKE 'prisma_migrate_shadow_db_%' THEN
    RETURN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = app_role) THEN
    RAISE EXCEPTION 'role % does not exist; run the migrations first', app_role;
  END IF;

  -- Backups are taken with --no-privileges, so a restored copy loses this revoke: re-issue it.
  REVOKE EXECUTE ON FUNCTION ssrs_grant_app_role() FROM PUBLIC;

  -- Only named roles may connect; nobody gets TEMPORARY (no temporary tables or functions).
  EXECUTE format('REVOKE ALL ON DATABASE %I FROM PUBLIC', current_database());
  EXECUTE format('REVOKE ALL ON DATABASE %I FROM %I', current_database(), app_role);
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO %I', current_database(), app_role);

  -- Use the schema, never create in it.
  REVOKE CREATE ON SCHEMA public FROM PUBLIC;
  EXECUTE format('REVOKE CREATE ON SCHEMA public FROM %I', app_role);
  EXECUTE format('GRANT USAGE ON SCHEMA public TO %I', app_role);

  -- Data access on every table; nothing on Prisma's migration history; the audit log is
  -- append-only (no UPDATE or DELETE privilege, on top of its trigger).
  EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA public FROM %I', app_role);
  EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO %I', app_role);
  EXECUTE format('REVOKE ALL ON TABLE "_prisma_migrations" FROM %I', app_role);
  EXECUTE format('REVOKE UPDATE, DELETE ON TABLE "audit_logs" FROM %I', app_role);
  -- 20261201120000_transcripts: the transcript settings row is never deleted.
  EXECUTE format('REVOKE DELETE ON TABLE "transcript_settings" FROM %I', app_role);
  EXECUTE format('GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO %I', app_role);
  -- 20261204120000_generation_lifecycle: the owner deletion functions, EXECUTE only.
  REVOKE ALL ON FUNCTION ssrs_delete_generation(uuid, uuid, text, text, text) FROM PUBLIC;
  REVOKE ALL ON FUNCTION ssrs_delete_student(uuid, uuid, text, text, text) FROM PUBLIC;
  REVOKE ALL ON FUNCTION ssrs_student_deletion_block(uuid) FROM PUBLIC;
  EXECUTE format('GRANT EXECUTE ON FUNCTION ssrs_delete_generation(uuid, uuid, text, text, text) TO %I', app_role);
  EXECUTE format('GRANT EXECUTE ON FUNCTION ssrs_delete_student(uuid, uuid, text, text, text) TO %I', app_role);
  EXECUTE format('GRANT EXECUTE ON FUNCTION ssrs_student_deletion_block(uuid) TO %I', app_role);

  -- Tables and sequences created by later migrations (as the same owner) get the same access.
  EXECUTE format(
    'ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO %I',
    app_role);
  EXECUTE format(
    'ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO %I', app_role);
END;
$$;
REVOKE EXECUTE ON FUNCTION ssrs_grant_app_role() FROM PUBLIC;

SELECT ssrs_grant_app_role();

DROP TABLE "user_roles";
DROP FUNCTION ssrs_user_roles_staff_only();
DROP TABLE "roles";
DROP TABLE "permission_set_items";
DROP TABLE "permission_sets";
DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20261224090100_roles_permissions';

COMMIT;
