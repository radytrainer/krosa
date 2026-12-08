import { defineConfig, devices } from '@playwright/test';
import { WEB_URL } from '../../support/stack.js';

/**
 * QA: "Sync this student" (decisions.md SS1–SS9) in the browser, with screenshots. Reuses the
 * manual-case stack (empty ssrs_test, one admin, sheets from local files). Run from e2e/ with free
 * ports, e.g. E2E_WEB_PORT=3300 E2E_API_PORT=4300 E2E_CHANNEL=msedge.
 */
export default defineConfig({
  testDir: '.',
  testMatch: /.*\.spec\.ts/,
  globalSetup: '../manual/global-setup.ts',
  globalTeardown: '../../global-teardown.ts',
  outputDir: '../../test-results/student-sync',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 300_000,
  expect: { timeout: 20_000 },
  reporter: 'list',
  use: { baseURL: WEB_URL, screenshot: 'only-on-failure', trace: 'off' },
  projects: [
    {
      name: 'edge',
      use: {
        ...devices['Desktop Chrome'],
        viewport: { width: 1366, height: 900 },
        ...(process.env['E2E_CHANNEL'] ? { channel: process.env['E2E_CHANNEL'] } : {}),
      },
    },
  ],
});
