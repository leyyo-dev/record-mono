import { defineLeyyoConfig } from './vitest.shared.ts';

// Every workspace at once, each as a project with its own config (also for its own `npm test`).
export default defineLeyyoConfig({
  include: ['workspaces/*/test/**/*.test.ts'],
  projects: ['workspaces/*'],
  coverage: ['workspaces/*/src/**/*.ts'],
});
