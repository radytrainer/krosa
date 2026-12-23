-- Migration 2 of 2: 20261224090100_roles_permissions
-- Five roles with stored permissions (docs/plan-student-followup.md SF3-SF5). Additive: no existing
-- table, column or row changes.

-- 1. Tables.
CREATE TABLE "permission_sets" (
    "code" TEXT NOT NULL,
    "description" TEXT NOT NULL,

    CONSTRAINT "permission_sets_pkey" PRIMARY KEY ("code"),
    CONSTRAINT "permission_sets_code_check" CHECK ("code" ~ '^[A-Z][A-Z_]{1,39}$')
);

CREATE TABLE "permission_set_items" (
    "set_code" TEXT NOT NULL,
    "permission" TEXT NOT NULL,

    CONSTRAINT "permission_set_items_pkey" PRIMARY KEY ("set_code", "permission"),
    CONSTRAINT "permission_set_items_permission_check" CHECK ("permission" ~ '^[a-z_]+(\.[a-z_]+)+$')
);

CREATE TABLE "roles" (
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "set_code" TEXT NOT NULL,

    CONSTRAINT "roles_pkey" PRIMARY KEY ("code"),
    CONSTRAINT "roles_code_check" CHECK ("code" ~ '^[A-Z][A-Z_]{1,39}$')
);

-- One role per staff account (the primary key is the user). Students need no row: their role
-- follows from users.role = 'STUDENT', so syncs and student creation do not change.
CREATE TABLE "user_roles" (
    "user_id" UUID NOT NULL,
    "role_code" TEXT NOT NULL,
    "assigned_by" UUID,
    "assigned_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "user_roles_pkey" PRIMARY KEY ("user_id")
);

ALTER TABLE "permission_set_items" ADD CONSTRAINT "permission_set_items_set_code_fkey"
  FOREIGN KEY ("set_code") REFERENCES "permission_sets"("code") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "roles" ADD CONSTRAINT "roles_set_code_fkey"
  FOREIGN KEY ("set_code") REFERENCES "permission_sets"("code") ON DELETE RESTRICT ON UPDATE CASCADE;
-- RESTRICT: a staff account with a role cannot be deleted, only disabled.
ALTER TABLE "user_roles" ADD CONSTRAINT "user_roles_user_id_fkey"
  FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "user_roles" ADD CONSTRAINT "user_roles_role_code_fkey"
  FOREIGN KEY ("role_code") REFERENCES "roles"("code") ON DELETE RESTRICT ON UPDATE CASCADE;

-- 2. A student account can never hold a staff role, whatever the application does.
CREATE FUNCTION ssrs_user_roles_staff_only() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NEW.role_code = 'STUDENT'
     OR EXISTS (SELECT 1 FROM "users" WHERE id = NEW.user_id AND role = 'STUDENT') THEN
    RAISE EXCEPTION 'SSRS:STAFF_ONLY' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER user_roles_staff_only
BEFORE INSERT OR UPDATE ON "user_roles"
FOR EACH ROW EXECUTE FUNCTION ssrs_user_roles_staff_only();

-- 3. The roles and what each may do. Manager and Coordinator share one set. The Trainer set is empty
-- until Phase 2 adds search, single-student sync and Follow-up with their pages.
INSERT INTO "permission_sets" ("code", "description") VALUES
  ('ADMIN',    'Accounts and credentials; no student results'),
  ('ACADEMIC', 'Everything about generations, sheets, syncs, releases and students'),
  ('TRAINER',  'Follow-up work; filled in Phase 2'),
  ('STUDENT',  'Own released results');

INSERT INTO "permission_set_items" ("set_code", "permission") VALUES
  ('ADMIN', 'users.manage'),
  ('ADMIN', 'users.credentials.issue'),
  ('ADMIN', 'audit.accounts.read'),
  ('ACADEMIC', 'generations.read'),
  ('ACADEMIC', 'generations.manage'),
  ('ACADEMIC', 'generations.delete'),
  ('ACADEMIC', 'sheets.read'),
  ('ACADEMIC', 'sheets.manage'),
  ('ACADEMIC', 'sync.read'),
  ('ACADEMIC', 'sync.run'),
  ('ACADEMIC', 'scores.release'),
  ('ACADEMIC', 'students.read'),
  ('ACADEMIC', 'students.manage'),
  ('ACADEMIC', 'students.delete'),
  ('ACADEMIC', 'students.search'),
  ('ACADEMIC', 'students.sync_one'),
  ('ACADEMIC', 'monitoring.read'),
  ('ACADEMIC', 'transcripts.read'),
  ('ACADEMIC', 'transcripts.manage'),
  ('ACADEMIC', 'notices.manage'),
  ('ACADEMIC', 'audit.read'),
  ('STUDENT', 'results.own.read');

INSERT INTO "roles" ("code", "name", "set_code") VALUES
  ('ADMIN',       'Admin',       'ADMIN'),
  ('MANAGER',     'Manager',     'ACADEMIC'),
  ('COORDINATOR', 'Coordinator', 'ACADEMIC'),
  ('TRAINER',     'Trainer',     'TRAINER'),
  ('STUDENT',     'Student',     'STUDENT');

-- 4. Account move (SF3): every existing ADMIN account becomes a Manager, with an audit entry. The
-- users rows are not written.
INSERT INTO "user_roles" ("user_id", "role_code")
SELECT "id", 'MANAGER' FROM "users" WHERE "role" = 'ADMIN';

INSERT INTO "audit_logs" ("id", "actor_type", "action", "entity_type", "entity_id", "metadata")
SELECT gen_random_uuid(), 'SYSTEM', 'user.role.assigned', 'user', "user_id"::text,
       jsonb_build_object('role', "role_code", 'via', 'migration')
  FROM "user_roles";

-- 5. Application role rights: the 20261204120000_generation_lifecycle body, plus the four new
-- tables. The application reads roles and permissions but cannot change what a role may do, and it
-- cannot delete a role assignment.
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
  -- 20261224090100_roles_permissions: what a role may do changes only by migration; a role
  -- assignment is changed, never deleted.
  EXECUTE format('REVOKE INSERT, UPDATE, DELETE ON TABLE "permission_sets", "permission_set_items", "roles" FROM %I', app_role);
  EXECUTE format('REVOKE DELETE ON TABLE "user_roles" FROM %I', app_role);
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
