import { strict as assert } from 'node:assert';
import { describe, test } from 'vitest';

describe('package', () => {
  test('[record-t1] loads', async () => {
    assert.ok(await import('@leyyo/record'));
  });
});
