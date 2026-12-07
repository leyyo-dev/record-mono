import { describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { sqlText } from '@leyyo/record-sql';

describe('shared SQL text', () => {
  test('[entity-t512] a JSON path quotes every segment', () => {
    assert.equal(sqlText.jsonPath([]), '$');
    assert.equal(sqlText.jsonPath(['address', 'city']), '$."address"."city"');
  });

  test('[entity-t513] LIKE values escape the wildcards and the escape, per dialect', () => {
    const value = 'a%b_c\\d[e!f';
    assert.equal(sqlText.likeEscaped(value), 'a\\%b\\_c\\\\d[e!f');
    // SQL Server also takes [ as a wildcard.
    assert.equal(sqlText.likeEscaped(value, '\\', '['), 'a\\%b\\_c\\\\d\\[e!f');
    // MySQL escapes with !.
    assert.equal(sqlText.likeEscaped(value, '!'), 'a!%b!_c\\d[e!!f');
  });
});
