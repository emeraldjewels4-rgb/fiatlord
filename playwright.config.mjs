import { defineConfig } from '@playwright/test';

// Both specs use the .mjs extension. Without a config, discovery depends on
// Playwright's default file pattern, which did not pick up mining.spec.mjs:
// `npm run test:web` reported success while running only the two web9999
// tests. The pattern is pinned here so a spec cannot drop out of the run
// without the count changing.
export default defineConfig({
  testDir: '.',
  testMatch: '**/*.spec.mjs',
});
