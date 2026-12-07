import { defineLeyyoConfig } from '../../vitest.shared.ts';

// The AWS SDK of DynamoDB loads only without the `module` condition.
export default defineLeyyoConfig({
  include: ['test/**/*.test.ts'],
  coverage: ['src/**/*.ts'],
  isWithoutModule: true,
});
