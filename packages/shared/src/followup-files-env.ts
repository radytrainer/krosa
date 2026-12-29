import { z } from 'zod';
import { EnvValidationError } from './env.js';

const text = (schema: z.ZodString) =>
  z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
    schema.optional(),
  );

/** Where follow-up photos and files are kept. The API and the worker must have the same values. */
export const followupFilesEnvFields = {
  /** Blank: the feature is off. `local` is a folder, for development and tests only. */
  FOLLOWUP_FILES_STORAGE: z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
    z.enum(['local', 's3']).optional(),
  ),
  /** Absolute: the API and the worker start in different folders. */
  FOLLOWUP_FILES_DIR: text(
    z
      .string()
      .trim()
      .regex(/^(?:[A-Za-z]:[\\/]|\/)/, 'must be an absolute path'),
  ),
  FOLLOWUP_FILES_BUCKET: text(
    z
      .string()
      .trim()
      .regex(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/, 'must be a bucket name'),
  ),
  FOLLOWUP_FILES_REGION: text(
    z
      .string()
      .trim()
      .regex(/^[a-z0-9-]+$/, 'must be an AWS region'),
  ),
};

export type FollowupFilesConfig =
  { driver: 'local'; dir: string } | { driver: 's3'; bucket: string; region: string };

interface FollowupFilesEnv {
  NODE_ENV: 'development' | 'test' | 'production';
  FOLLOWUP_FILES_STORAGE?: 'local' | 's3' | undefined;
  FOLLOWUP_FILES_DIR?: string | undefined;
  FOLLOWUP_FILES_BUCKET?: string | undefined;
  FOLLOWUP_FILES_REGION?: string | undefined;
}

/** Null: off. A half-made or forbidden setting is reported to `ctx`, so the process does not start. */
export function followupFilesConfig(
  env: FollowupFilesEnv,
  ctx: z.RefinementCtx,
): FollowupFilesConfig | null {
  const issue = (name: keyof FollowupFilesEnv, message: string) =>
    ctx.addIssue({ code: 'custom', path: [name], message });
  const storage = env.FOLLOWUP_FILES_STORAGE;
  if (storage === 'local') {
    if (env.NODE_ENV === 'production') {
      issue('FOLLOWUP_FILES_STORAGE', 'local is allowed only in development and test');
      return null;
    }
    if (env.FOLLOWUP_FILES_DIR) return { driver: 'local', dir: env.FOLLOWUP_FILES_DIR };
    issue('FOLLOWUP_FILES_DIR', 'is required when FOLLOWUP_FILES_STORAGE is local');
  }
  if (storage === 's3') {
    const { FOLLOWUP_FILES_BUCKET: bucket, FOLLOWUP_FILES_REGION: region } = env;
    if (bucket && region) return { driver: 's3', bucket, region };
    for (const name of ['FOLLOWUP_FILES_BUCKET', 'FOLLOWUP_FILES_REGION'] as const) {
      if (!env[name]) issue(name, 'is required when FOLLOWUP_FILES_STORAGE is s3');
    }
  }
  return null;
}

/** `local` needs a NODE_ENV that someone wrote: unset it reads as development, also on a server. */
export function requireNodeEnvForLocalFiles(
  config: FollowupFilesConfig | null,
  source: Record<string, string | undefined>,
): void {
  if (config?.driver !== 'local' || source['NODE_ENV']) return;
  throw new EnvValidationError([
    'NODE_ENV: must be set to development or test when FOLLOWUP_FILES_STORAGE is local',
  ]);
}
