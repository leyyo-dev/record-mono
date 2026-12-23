import { describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import type { StoreAny, StoreCondition, StoreGroupValue, StoreScalar } from '@leyyo/record';
import { SqlBuilder, SqlDialect, type SqlSeekOp, type SqlSelectNode } from '@leyyo/record-sql';

/** A dialect of `$n` placeholders; nothing else is used by the builder below. */
class TestDialect extends SqlDialect {
  readonly hasUniqueIndexes = false;
  quote(name: string): string {
    return `"${name}"`;
  }
  placeholder(position: number): string {
    return `$${String(position)}`;
  }
  jsonParam(placeholder: string): string {
    return placeholder;
  }
  value(raw: unknown): Record<string, unknown> {
    return raw as Record<string, unknown>;
  }
  groupKey(raw: unknown): unknown {
    return raw;
  }
  builder(root: string, isInline = false): SqlBuilder {
    return new TestBuilder(this, root, isInline);
  }
  locked(): string {
    return '';
  }
  window(): string {
    return '';
  }
  order(expression: string): string {
    return expression;
  }
  createTable(): readonly string[] {
    return [];
  }
  createIndex(): readonly string[] {
    return [];
  }
  isPrimaryKey(): boolean {
    return false;
  }
}

/** Hooks that write what they were asked, so the shared switch shows in the text. */
class HookBuilder extends SqlBuilder {
  path(path: string): string {
    return path;
  }
  any(part: StoreAny): string {
    return part.any;
  }
  aggregate(value: StoreGroupValue): string {
    return value.fn;
  }
  groupKey(path: string): string {
    return path;
  }
  keys(path: string): readonly string[] {
    return [`k(${path})`];
  }
  protected project(nodes: readonly SqlSelectNode[]): string {
    return nodes.map((n) => n.key).join();
  }
  protected isType(x: string, type: string): string {
    return `${type}(${x})`;
  }
  protected isValued(x: string): string {
    return `valued(${x})`;
  }
  protected isNull(x: string): string {
    return `null(${x})`;
  }
  protected isBoolean(x: string, isTrue: boolean): string {
    return `${String(isTrue)}(${x})`;
  }
  protected presence(x: string): string {
    return `t(${x})`;
  }
  protected hasElements(x: string): string {
    return `elements(${x})`;
  }
  protected equals(x: string, value: StoreScalar | undefined): string {
    return `${x} = ${this.param(value)}`;
  }
  protected numberOf(x: string): string {
    return `n(${x})`;
  }
  protected textOf(x: string): string {
    return `s(${x})`;
  }
  protected textValue(value: unknown): string {
    return this.param(String(value));
  }
  protected starts(x: string, value: StoreScalar | undefined): string {
    return `starts(${x}, ${this.textValue(value)})`;
  }
  protected ends(x: string, value: StoreScalar | undefined): string {
    return `ends(${x}, ${this.textValue(value)})`;
  }
  protected contains(x: string, value: StoreScalar | undefined): string {
    return `contains(${x}, ${this.textValue(value)})`;
  }
  protected matches(x: string, value: StoreScalar | undefined): string {
    return `matches(${x}, ${this.textValue(value)})`;
  }
  protected containsAll(x: string, values: readonly StoreScalar[]): string {
    return `all(${x}, ${this.param(values)})`;
  }
  protected containsAny(x: string, values: readonly StoreScalar[]): string {
    return `some(${x}, ${this.param(values)})`;
  }
  protected hasKeys(x: string, keys: readonly string[]): string {
    return `keys(${x}, ${keys.join('|')})`;
  }
}

/** The hooks with a guard that shows its test and its condition. */
class TestBuilder extends HookBuilder {
  protected override guard(test: string, then: string): string {
    return `[${test}: ${then}]`;
  }
}

/** The hooks of a dialect that seeks numbers by a key of the path. */
class SeekBuilder extends HookBuilder {
  protected override seek(x: string, op: SqlSeekOp, value: StoreScalar | null): string | undefined {
    return typeof value === 'number' ? `seek(${x} ${op} ${this.param(value)})` : undefined;
  }
}

/** The text and the parameters of one condition on `x`, with the seek of `SeekBuilder`. */
function soughtOf(
  op: StoreCondition['op'],
  values: readonly StoreScalar[],
  isInline = false,
): { text: string; params: readonly unknown[] } {
  const builder = new SeekBuilder(new TestDialect(), 'v', isInline);
  return { text: builder.compare('x', { op, values }), params: builder.parameters };
}

/** The text of one condition on `x`. */
function textOf(op: StoreCondition['op'], values?: readonly StoreScalar[]): string {
  const builder = new TestBuilder(new TestDialect(), 'v');
  return builder.compare('x', values === undefined ? { op } : { op, values });
}

describe('the operator switch of SqlBuilder', () => {
  test('[entity-t507] every operator has a text from the hooks', () => {
    // A key per operator: the compiler refuses the object when an operator is missing.
    const ops: Record<StoreCondition['op'], readonly StoreScalar[]> = {
      null: [],
      'not-null': [],
      undefined: [],
      'not-undefined': [],
      true: [],
      false: [],
      'empty-array': [],
      'not-empty-array': [],
      eq: [1],
      'not-eq': [1],
      gt: [1],
      gte: [1],
      lt: [1],
      lte: [1],
      between: [1, 2],
      'not-between': [1, 2],
      starts: ['a'],
      'not-starts': ['a'],
      ends: ['a'],
      'not-ends': ['a'],
      contains: ['a'],
      'not-contains': ['a'],
      matches: ['a*'],
      'not-matches': ['a*'],
      in: [1, 2],
      'not-in': [1, 2],
      includes: [1],
      'not-includes': [1],
      intersects: [1],
      'not-intersects': [1],
      exists: ['a'],
      'not-exists': ['a'],
    };
    for (const [op, values] of Object.entries(ops)) {
      const text = textOf(op as StoreCondition['op'], values);
      assert.equal(typeof text, 'string', op);
      assert.ok(text.length > 0, op);
    }
  });

  test('[entity-t508] a negated operator is the NOT of its operator under the same type guard', () => {
    assert.equal(textOf('starts', ['a']), '[string(x): starts(x, $1)]');
    assert.equal(textOf('not-starts', ['a']), '[string(x): NOT (starts(x, $1))]');
    assert.equal(textOf('not-matches', ['a*']), '[string(x): NOT (matches(x, $1))]');
    assert.equal(textOf('not-includes', [1]), '[array(x): NOT (all(x, $1))]');
    assert.equal(textOf('not-intersects', [1]), '[array(x): NOT (some(x, $1))]');
    assert.equal(textOf('empty-array'), '[array(x): NOT (elements(x))]');
    assert.equal(textOf('not-empty-array'), '[array(x): elements(x)]');
    // eq and in match by equality alone; their negations need a value that is there.
    assert.equal(textOf('eq', [1]), 'x = $1');
    assert.equal(textOf('not-eq', [1]), '[valued(x): NOT (x = $1)]');
    assert.equal(textOf('in', [1, 2]), '(x = $1 OR x = $2)');
    assert.equal(textOf('not-in', [1, 2]), '[valued(x): NOT ((x = $1 OR x = $2))]');
    assert.equal(textOf('undefined'), 't(x) IS NULL');
    assert.equal(textOf('not-undefined'), 't(x) IS NOT NULL');
    assert.equal(textOf('not-null'), '(valued(x))');
  });

  test('[entity-t509] ordered operators compare numbers as numbers and strings as text', () => {
    assert.equal(textOf('gt', [5]), '[number(x): n(x) > $1]');
    assert.equal(textOf('lte', ['m']), '[string(x): s(x) <= $1]');
    assert.equal(textOf('not-between', [1, 9]), '[number(x): n(x) NOT BETWEEN $1 AND $2]');
    assert.equal(textOf('between', ['a', 'f']), '[string(x): s(x) BETWEEN $1 AND $2]');
  });

  test('[entity-t510] exists asks every key once, in order', () => {
    assert.equal(textOf('exists', ['a', 'b', 'a']), '[object(x): keys(x, a|b)]');
    assert.equal(textOf('not-exists', ['a']), '[object(x): NOT (keys(x, a))]');
  });

  test('[entity-t511] without an own guard, a condition is a CASE that is false for another type', () => {
    const builder = new HookBuilder(new TestDialect(), 'v');
    assert.equal(
      builder.compare('x', { op: 'contains', values: ['a'] }),
      'CASE WHEN string(x) THEN contains(x, $1) ELSE FALSE END',
    );
  });

  test('[record-t68] the seek of a dialect stands before the exact condition, its parameters in the order of the text; an index definition has none', () => {
    // Equalities and ranges of a value the dialect seeks: (seek AND exact).
    assert.deepEqual(soughtOf('eq', [5]), { text: '(seek(x eq $1) AND x = $2)', params: [5, 5] });
    const range = soughtOf('gt', [5]);
    assert.match(range.text, /^\(seek\(x gt \$1\) AND .*\$2.*\)$/);
    assert.deepEqual(range.params, [5, 5]);
    // Both ends of a between are sought, before the condition.
    const between = soughtOf('between', [1, 9]);
    assert.match(between.text, /^\(seek\(x gte \$1\) AND \(seek\(x lte \$2\) AND /);
    assert.deepEqual(between.params.slice(0, 2), [1, 9]);
    // Each value of an in with its own seek; a value the dialect seeks not, alone.
    assert.deepEqual(soughtOf('in', [5, 'a']), {
      text: '((seek(x eq $1) AND x = $2) OR x = $3)',
      params: [5, 5, 'a'],
    });
    assert.deepEqual(soughtOf('eq', ['a']), { text: 'x = $1', params: ['a'] });
    // The negations are never sought: a seek names what matches.
    assert.doesNotMatch(soughtOf('not-eq', [5]).text, /seek/);
    assert.doesNotMatch(soughtOf('not-between', [1, 9]).text, /seek/);
    assert.doesNotMatch(soughtOf('not-in', [5]).text, /seek/);
    // The conditions of an index definition take the exact condition alone.
    assert.doesNotMatch(soughtOf('eq', [5], true).text, /seek/);
  });
});
