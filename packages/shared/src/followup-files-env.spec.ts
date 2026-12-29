import { z } from 'zod';
import { envFields, parseEnv } from './env.js';
import { followupFilesConfig, followupFilesEnvFields } from './followup-files-env.js';

const schema = z
  .object({ NODE_ENV: envFields.nodeEnv, ...followupFilesEnvFields })
  .transform((env, ctx) => followupFilesConfig(env, ctx));
const load = (env: Record<string, string>) => parseEnv(schema, env);
const S3 = {
  FOLLOWUP_FILES_STORAGE: 's3',
  FOLLOWUP_FILES_BUCKET: 'test-bucket',
  FOLLOWUP_FILES_REGION: 'ap-southeast-1',
};

describe('followupFilesConfig', () => {
  it('is off when unset or blank, whatever else is set', () => {
    expect(load({ NODE_ENV: 'production' })).toBeNull();
    expect(load({ ...S3, FOLLOWUP_FILES_STORAGE: ' ' })).toBeNull();
  });

  it('allows a local folder only in development and test', () => {
    const local = { FOLLOWUP_FILES_STORAGE: 'local', FOLLOWUP_FILES_DIR: '/tmp/files' };
    for (const NODE_ENV of ['development', 'test']) {
      expect(load({ ...local, NODE_ENV })).toEqual({ driver: 'local', dir: '/tmp/files' });
    }
    expect(() => load({ ...local, NODE_ENV: 'production' })).toThrow(/FOLLOWUP_FILES_STORAGE/);
    expect(() => load({ ...local, FOLLOWUP_FILES_DIR: '' })).toThrow(/FOLLOWUP_FILES_DIR/);
    expect(() => load({ ...local, FOLLOWUP_FILES_DIR: 'files' })).toThrow(/absolute/);
  });

  it('needs a bucket and a region for s3', () => {
    expect(load({ ...S3, NODE_ENV: 'production' })).toEqual({
      driver: 's3',
      bucket: 'test-bucket',
      region: 'ap-southeast-1',
    });
    expect(() => load({ FOLLOWUP_FILES_STORAGE: 's3' })).toThrow(
      /FOLLOWUP_FILES_BUCKET[\s\S]*FOLLOWUP_FILES_REGION/,
    );
  });

  it('refuses any other storage without echoing the value', () => {
    expect(() => load({ FOLLOWUP_FILES_STORAGE: 'ftp-secret' })).toThrow(
      /^(?![\s\S]*ftp-secret)[\s\S]*FOLLOWUP_FILES_STORAGE/,
    );
  });
});
