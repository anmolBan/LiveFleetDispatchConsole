import { defineConfig } from 'vitest/config';

export default defineConfig({
  // Several suites share one computer, so waiting for something to happen gets more than the usual second
  test: { testTimeout: 20_000, hookTimeout: 60_000, expect: { poll: { timeout: 10_000 } } },
});
