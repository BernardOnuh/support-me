import { defineConfig, devices } from '@playwright/test';
import path from 'path';

/**
 * See https://playwright.dev/docs/test-configuration.
 */
export default defineConfig({
  testDir: path.join(__dirname, 'e2e'),
  testMatch: /.*\.spec\.ts/,
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  workers: process.env.CI ? 1 : undefined,
  reporter: process.env.CI
    ? [['github'], ['html', { outputFolder: path.join(__dirname, 'playwright-report'), open: 'never' }], ['list']]
    : [['html', { outputFolder: path.join(__dirname, 'playwright-report'), open: 'never' }], ['list']],
  use: {
    baseURL: process.env.PLAYWRIGHT_BASE_URL || 'http://localhost:3000',
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
    video: 'off',
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
  ],
  webServer: [
    {
      command: 'node e2e/fixtures/creator-api.mjs',
      url: 'http://127.0.0.1:4400',
      reuseExistingServer: !process.env.CI,
    },
    {
      command: 'npx next dev -p 3000',
      url: 'http://localhost:3000',
      env: {
        NEXT_PUBLIC_E2E: 'true',
        NEXT_PUBLIC_API_URL: 'http://127.0.0.1:4400',
      },
      timeout: 120 * 1000,
      reuseExistingServer: !process.env.CI,
    },
  ],
});
