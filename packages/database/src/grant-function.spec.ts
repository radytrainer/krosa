import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * 20261201120000_transcripts redefines ssrs_grant_app_role(). It must keep every statement of
 * 20261118120000_app_role (database, schema, function and table rights) and add only the
 * REVOKE DELETE on transcript_settings: a later re-grant runs the newest body.
 */

const MIGRATIONS = new URL('../prisma/migrations/', import.meta.url);

function grantFunction(migration: string): string[] {
  const sql = readFileSync(new URL(`${migration}/migration.sql`, MIGRATIONS), 'utf8').replace(
    /\r\n/g,
    '\n',
  );
  const start = sql.indexOf('CREATE OR REPLACE FUNCTION ssrs_grant_app_role()');
  const end = sql.indexOf('SELECT ssrs_grant_app_role();', start);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  return sql
    .slice(start, end)
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '');
}

describe('ssrs_grant_app_role() in 20261201120000_transcripts', () => {
  const original = grantFunction('20261118120000_app_role');
  const transcripts = grantFunction('20261201120000_transcripts');

  it('keeps every line of the original, in order', () => {
    expect(transcripts.filter((l) => original.includes(l))).toEqual(original);
  });

  it('adds only the transcript_settings DELETE revoke (and its comment)', () => {
    expect(transcripts.filter((l) => !original.includes(l))).toEqual([
      '-- 20261201120000_transcripts: the transcript settings row is never deleted.',
      `EXECUTE format('REVOKE DELETE ON TABLE "transcript_settings" FROM %I', app_role);`,
    ]);
  });

  it('still holds the database, schema and function rights', () => {
    for (const statement of [
      'REVOKE EXECUTE ON FUNCTION ssrs_grant_app_role() FROM PUBLIC;',
      `EXECUTE format('REVOKE ALL ON DATABASE %I FROM PUBLIC', current_database());`,
      `EXECUTE format('GRANT CONNECT ON DATABASE %I TO %I', current_database(), app_role);`,
      'REVOKE CREATE ON SCHEMA public FROM PUBLIC;',
      `EXECUTE format('GRANT USAGE ON SCHEMA public TO %I', app_role);`,
    ]) {
      expect(transcripts).toContain(statement);
    }
  });
});

describe('ssrs_grant_app_role() in 20261204120000_generation_lifecycle', () => {
  const transcripts = grantFunction('20261201120000_transcripts');
  const lifecycle = grantFunction('20261204120000_generation_lifecycle');

  it('keeps every line of the previous version, in order', () => {
    expect(lifecycle.filter((l) => transcripts.includes(l))).toEqual(transcripts);
  });

  it('adds only the EXECUTE grants on the owner deletion functions', () => {
    expect(lifecycle.filter((l) => !transcripts.includes(l))).toEqual([
      '-- 20261204120000_generation_lifecycle: the owner deletion functions, EXECUTE only.',
      'REVOKE ALL ON FUNCTION ssrs_delete_generation(uuid, uuid, text, text, text) FROM PUBLIC;',
      'REVOKE ALL ON FUNCTION ssrs_delete_student(uuid, uuid, text, text, text) FROM PUBLIC;',
      'REVOKE ALL ON FUNCTION ssrs_student_deletion_block(uuid) FROM PUBLIC;',
      `EXECUTE format('GRANT EXECUTE ON FUNCTION ssrs_delete_generation(uuid, uuid, text, text, text) TO %I', app_role);`,
      `EXECUTE format('GRANT EXECUTE ON FUNCTION ssrs_delete_student(uuid, uuid, text, text, text) TO %I', app_role);`,
      `EXECUTE format('GRANT EXECUTE ON FUNCTION ssrs_student_deletion_block(uuid) TO %I', app_role);`,
    ]);
  });
});

describe('ssrs_grant_app_role() in 20261224090100_roles_permissions', () => {
  const lifecycle = grantFunction('20261204120000_generation_lifecycle');
  const roles = grantFunction('20261224090100_roles_permissions');

  it('keeps every line of the previous version, in order', () => {
    expect(roles.filter((l) => lifecycle.includes(l))).toEqual(lifecycle);
  });

  it('adds only the revokes on the roles and permissions', () => {
    expect(roles.filter((l) => !lifecycle.includes(l))).toEqual([
      '-- 20261224090100_roles_permissions: what a role may do changes only by migration; a role',
      '-- assignment is changed, never deleted.',
      `EXECUTE format('REVOKE INSERT, UPDATE, DELETE ON TABLE "permission_sets", "permission_set_items", "roles" FROM %I', app_role);`,
      `EXECUTE format('REVOKE DELETE ON TABLE "user_roles" FROM %I', app_role);`,
    ]);
  });
});

describe('ssrs_grant_app_role() in 20261229090100_followup_files', () => {
  const followup = grantFunction('20261225090000_followup');
  const files = grantFunction('20261229090100_followup_files');

  it('keeps every line of the previous version, in order', () => {
    expect(files.filter((l) => followup.includes(l))).toEqual(followup);
  });

  it('adds only the DELETE revoke on the file rows', () => {
    expect(files.filter((l) => !followup.includes(l))).toEqual([
      '-- Phase 3: the row of a file is never deleted, only marked.',
      `EXECUTE format('REVOKE DELETE ON TABLE "followup_attachments" FROM %I', app_role);`,
    ]);
  });
});

describe('ssrs_grant_app_role() in 20261229100100_followup_labels', () => {
  const files = grantFunction('20261229090100_followup_files');
  const labels = grantFunction('20261229100100_followup_labels');

  it('keeps every line of the previous version, in order', () => {
    expect(labels.filter((l) => files.includes(l))).toEqual(files);
  });

  it('adds only the DELETE revoke on the label rows', () => {
    expect(labels.filter((l) => !files.includes(l))).toEqual([
      '-- Labels: the row of a label is never deleted, only marked: the card history names it.',
      `EXECUTE format('REVOKE DELETE ON TABLE "followup_labels" FROM %I', app_role);`,
    ]);
  });
});
