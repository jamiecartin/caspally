import { defineConfig, devices } from '@playwright/test';

/** Starts the app with its sample data. The demo test needs `npm run build:demo` first. */
export default defineConfig({
  testDir: 'e2e',
  workers: 1,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : 'list',
  use: { baseURL: 'http://localhost:5173', trace: 'retain-on-failure' },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: [
    { command: 'npm run dev:api', url: 'http://127.0.0.1:8787/api/health', reuseExistingServer: !process.env.CI, timeout: 120_000 },
    { command: 'npm run dev:web', url: 'http://localhost:5173', reuseExistingServer: !process.env.CI },
  ],
});
