import { defineConfig, devices } from '@playwright/test';
import { WEB_URL } from '../../support/stack.js';

/**
 * QA: photo and files of a follow-up card in a real browser, with screenshots into
 * .claude/scratch/files-shots. Same stack as `pnpm test:e2e` (build first). From e2e/:
 *
 *   E2E_CHANNEL=msedge pnpm exec playwright test --config qa/followup-files/playwright.followup-files.config.ts
 */
export default defineConfig({
  testDir: '.',
  testMatch: /.*\.spec\.ts/,
  globalSetup: '../../global-setup.ts',
  globalTeardown: '../../global-teardown.ts',
  outputDir: '../../test-results/qa-followup-files',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 240_000,
  expect: { timeout: 15_000 },
  reporter: 'list',
  use: { baseURL: WEB_URL, screenshot: 'only-on-failure', trace: 'off' },
  projects: [
    {
      name: 'desktop',
      use: {
        ...devices['Desktop Chrome'],
        viewport: { width: 1366, height: 768 },
        ...(process.env['E2E_CHANNEL'] ? { channel: process.env['E2E_CHANNEL'] } : {}),
      },
    },
  ],
});
