import { defineConfig } from '@playwright/test';

// Uses the Chrome already installed on the machine, so no browser download is needed.
export default defineConfig({
  testDir: 'e2e',
  timeout: 30_000,
  fullyParallel: false,
  workers: 1,
  reporter: 'list',
  use: {
    baseURL: 'http://localhost:4173',
    channel: 'chrome',
    launchOptions: {
      // A synthetic camera, granted without a prompt. No real device is opened.
      args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'],
    },
  },
  // The server that is meant for hosting, not the build tool's preview: what is tested is
  // what would be deployed. `pnpm test:web` builds it first.
  webServer: {
    command: 'node ../relay/dist/main.js',
    env: { PORT: '4173', HOST: 'localhost' },
    url: 'http://localhost:4173',
    reuseExistingServer: false,
    timeout: 30_000,
  },
});
