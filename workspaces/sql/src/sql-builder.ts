import {
  storeCheck,
  storeMatcher,
  type StoreAfter,
  type StoreAny,
  type StoreCondition,
  type StoreGroupValue,
  type StoreHaving,
  type StoreOrder,
  type StoreScalar,
  type StoreWhere,
} from '@leyyo/record';
import type { SqlDialect } from './sql-dialect.ts';

/**
 * A key of a projected object (`StoreQuery.select`): the path of its value, and the keys below it.
 * Without keys below, the whole value; with them, the object of those keys when the value is an
 * object, else the whole value.
 */
export interface SqlSelectNode {
  /** The key, the last segment of the path. */
  readonly key: string;
  /** The checked, dotted path of the value. */
  readonly path: string;
  /** The keys below it; empty for the whole value. */
  readonly children: readonly SqlSelectNode[];
}

/**
 * The part of the rows after a place that `SqlBuilder.after` writes: `all` of them in one
 * condition; or, for a place whose rows are read in two statements (`SqlBuilder.isSplit`), the
 * `valued` ones (the first order field is there: one range of an index, with its bound) and the
 * `missing` ones (it is not: they come last, whatever their other values).
 */
export type SqlAfterPart = 'all' | 'valued' | 'missing';

/** The operators a `SqlBuilder.seek` is asked for. */
export type SqlSeekOp = 'eq' | 'gt' | 'gte' | 'lt' | 'lte';

// Stands for the JSON of a value where its keys are written (`SqlBuilder.valueKeys`); every one
// becomes a parameter of its own, in the order of the text.
const VALUE_ROOT = '\u0001value\u0001';
// The key of the value in that JSON.
const VALUE_KEY = 'v';

// The comparison of each operator a HAVING takes, over a number of a group.
const HAVING: Readonly<Record<string, string>> = {
  eq: '=',
  'not-eq': '<>',
  gt: '>',
  gte: '>=',
  lt: '<',
  lte: '<=',
};

/**
 * Builds the SQL of checked conditions, orders and groups over the JSON column of a table, with the
 * semantics of `StoreCondition`: paths never step into arrays, a value of another type never
 * matches, strings compare by code point. Values become parameters of the dialect, or literals for
 * index definitions, which take none. Each database writes the JSON expressions; the joining is
 * shared.
 *
 * `keys` is the one writer of the expressions of a path that an index holds: `SqlDialect.createIndex`
 * indexes them, `order` sorts by them and an equality or a range compares them (`seek`, or the
 * dialect's own `equals`), so the text of a statement and the text of the index are the same and
 * the planner of the database matches them.
 * @see Unicode
 */
export abstract class SqlBuilder {
  /** The parameters collected so far, in order. */
  readonly parameters: unknown[] = [];
  /** The dialect whose placeholders it writes. */
  protected readonly dialect: SqlDialect;
  /** The JSON the paths start at (`d.value`, or the element of an `any`). */
  protected root: string;
  /** Values as literals instead of parameters (index definitions). */
  protected readonly isInline: boolean;
  /** Whether `sought` writes the seek of the dialect: not inside a negation. */
  private _isSeeking = true;
  /** The element aliases of `any` made so far, so nested ones get their own names. */
  protected variables = 0;

  /**
   * @param dialect - the dialect of the placeholders.
   * @param root - the JSON column the paths start at.
   * @param isInline - values as literals instead of parameters.
   */
  constructor(dialect: SqlDialect, root: string, isInline = false) {
    this.dialect = dialect;
    this.root = root;
    this.isInline = isInline;
  }

  /** The conditions joined with AND, or the dialect's true for none. */
  where(conditions: readonly StoreWhere[]): string {
    return conditions.length === 0
      ? this.dialect.isTrue
      : conditions.map((c) => `(${this.part(c)})`).join(' AND ');
  }

  /**
   * The expression of the record cut to the paths of `select`, with the semantics of
   * `storeMatcher.project`: a missing path is left out, a list or a scalar on the way is taken
   * whole, a shorter path takes the whole value of a longer one. Read back with
   * `SqlDialect.value`. Built before the conditions, so `?` placeholders keep the text's order.
   */
  select(paths: readonly string[]): string {
    return this.project(this._selectTree(paths, []));
  }

  /** A part of the conditions: a condition, an `any`, or an `or` of AND lists. */
  part(part: StoreWhere): string {
    if ('or' in part) {
      return part.or.map((branch) => `(${this.where(branch)})`).join(' OR ');
    }
    return 'any' in part ? this.any(part) : this.condition(part);
  }

  /** One condition, with the semantics of `StoreCondition`. */
  condition(condition: StoreCondition): string {
    return this.compare(this.path(condition.path), condition);
  }

  /**
   * The order terms of a path: its `keys`, each in the direction (`SqlDialect.order`), so an index
   * of the path gives the order without a sort.
   */
  order(path: string, direction: 'asc' | 'desc'): string {
    return this.keys(path)
      .map((k) => this.dialect.order(k, direction))
      .join(', ');
  }

  /**
   * Whether the rows after a place are read in two statements: a descending first term after a
   * value that is there. Its rows are the ones at or below the value and, last, the ones without
   * the field (NULL keys), which no single range of an index holds; so the first statement reads
   * the valued rows with a bound on the first key (`after` with `valued`), and the second, only
   * when the first came short of the limit, the rows without the field (`missing`).
   */
  isSplit(orderBy: readonly StoreOrder[], after: StoreAfter): boolean {
    return orderBy[0]?.direction === 'desc' && after.values[0] !== undefined;
  }

  /**
   * The rows strictly after a place in the order `order` writes (`StoreQuery.after`): the paths in
   * their directions, a missing value first in `asc` and last in `desc`, then `key` (the key
   * column) in the direction of the last path (`storeMatcher.keyDirection`). A row comparison
   * written out, over the keys the order sorts by (`keys`) and the same keys of each value of the
   * place (`valueKeys`): one branch per key, the keys before it equal and its own on the far
   * side, and a last one of equal keys and a key column beyond the place's. Joined with OR, so a
   * database that reads ranges of an index reads one per branch; before them stands the bound of
   * the first key where one comparison says it (`asc` after a value, `desc` after a missing one,
   * and `desc` after a value for the `valued` part of a split read, `isSplit`), which is where a
   * database that reads no OR from an index starts its scan. The `missing` part of a split read
   * is the rows whose first key is NULL. Parameters come in the order of the text.
   */
  after(
    orderBy: readonly StoreOrder[],
    after: StoreAfter,
    key: string,
    part: SqlAfterPart = 'all',
  ): string {
    const terms = orderBy.map((o, i) => {
      const value = after.values[i];
      return {
        keys: this.keys(o.path),
        // The keys of the value of the place; none for a missing one, whose first key is NULL.
        of: value === undefined ? undefined : this.valueKeys(value),
        isAscending: o.direction === 'asc',
      };
    });
    type Term = (typeof terms)[number];
    const first = (t: Term): string => t.keys[0] ?? 'NULL';
    const [lead] = terms;
    if (part === 'missing') {
      return `${lead === undefined ? 'NULL' : first(lead)} IS NULL`;
    }
    // The keys of a term equal those of its value: the conditions, in the order of the text.
    const equal = (t: Term): string[] =>
      t.of === undefined
        ? [`${first(t)} IS NULL`]
        : t.keys.map((k, j) => `${k} = ${t.of?.[j]?.() ?? 'NULL'}`);
    // A key on the far side of its value: greater in an ascending term, unless the key itself
    // sorts the other way round (`isKeyDescending`).
    const beyond = (t: Term, j: number, isInclusive = false): string => {
      const isGreater = t.isAscending !== this.isKeyDescending(j);
      const op = `${isGreater ? '>' : '<'}${isInclusive ? '=' : ''}`;
      return `${t.keys[j] ?? 'NULL'} ${op} ${t.of?.[j]?.() ?? 'NULL'}`;
    };
    const parts: string[] = [];
    if (lead?.of !== undefined && (lead.isAscending || part === 'valued')) {
      parts.push(beyond(lead, 0, true));
    } else if (lead?.isAscending === false && lead.of === undefined) {
      parts.push(`${first(lead)} IS NULL`);
    }
    const branches: string[] = [];
    const branch = (before: readonly Term[], write: () => readonly string[]): void => {
      // Written in the order of the text: the equal terms before, then the conditions of its own.
      const conditions = [...before.flatMap((t) => equal(t)), ...write()];
      branches.push(`(${conditions.join(' AND ')})`);
    };
    terms.forEach((t, i) => {
      const before = terms.slice(0, i);
      if (t.of === undefined) {
        // After a missing value come the values in `asc`, nothing in `desc`.
        if (t.isAscending) {
          branch(before, () => [`${first(t)} IS NOT NULL`]);
        }
        return;
      }
      t.keys.forEach((_k, j) => {
        branch(before, () => [
          ...t.keys.slice(0, j).map((k, e) => `${k} = ${t.of?.[e]?.() ?? 'NULL'}`),
          beyond(t, j),
        ]);
      });
      if (!t.isAscending && !(i === 0 && part === 'valued')) {
        // A missing value is the last of a descending term; of the first term it is the
        // `missing` part of a split read.
        branch(before, () => [`${first(t)} IS NULL`]);
      }
    });
    const beyondKey = storeMatcher.keyDirection(orderBy) === 'asc' ? '>' : '<';
    branch(terms, () => [`${key} ${beyondKey} ${this.param(after.key)}`]);
    parts.push(`(${branches.join(' OR ')})`);
    return parts.join(' AND ');
  }

  /** A HAVING condition on the number of a group value. */
  having(x: string, having: StoreHaving): string {
    const [first = 0, second = 0] = (having.values ?? []) as number[];
    if (having.op === 'null') {
      return `${x} IS NULL`;
    }
    if (having.op === 'not-null') {
      return `${x} IS NOT NULL`;
    }
    if (having.op === 'between' || having.op === 'not-between') {
      const not = having.op === 'between' ? '' : 'NOT ';
      return `${x} ${not}BETWEEN ${this.number(first)} AND ${this.number(second)}`;
    }
    const op = HAVING[having.op];
    // The checks of the base let no other operator into a HAVING.
    return op === undefined ? this.dialect.isFalse : `${x} ${op} ${this.number(first)}`;
  }

  /**
   * What the paths need in the FROM clause after the table `d` (joins of the database's JSON
   * functions), with a leading space; none by default. Read after the conditions are built.
   */
  from(): string {
    return '';
  }

  /** The segments of a checked path. */
  protected segments(path: string): string[] {
    return storeCheck.path(path);
  }

  /**
   * The regular expression of a `matches` value, as its source; only for a value written as
   * `/.../` (`isRegex`): a `*` `?` pattern is matched with `LIKE` (`like`), never as an expression.
   */
  protected pattern(value: StoreScalar | undefined): string {
    return storeCheck.pattern(String(value)).source;
  }

  /** Whether a `matches` value is a regular expression (`/.../`). */
  protected isRegex(value: StoreScalar | undefined): boolean {
    return storeCheck.isRegex(String(value));
  }

  /**
   * A `*` `?` pattern of `matches` as a `LIKE` pattern: `%` and `_` for the wildcards, every other
   * character through the dialect's `escape`, so `%`, `_` (and what else the dialect's `LIKE`
   * reads) in the text match only themselves.
   */
  protected like(value: StoreScalar | undefined, escape: (literal: string) => string): string {
    return storeCheck.like(String(value), escape);
  }

  /**
   * A value as a parameter, or as a literal for index definitions; `cast` wraps either (`$1::text`,
   * `'a'::text`).
   */
  protected param(value: unknown, cast?: (placeholder: string) => string): string {
    if (this.isInline) {
      const literal = this.literal(value);
      return cast === undefined ? literal : cast(literal);
    }
    this.parameters.push(value);
    const placeholder = this.dialect.placeholder(this.parameters.length);
    return cast === undefined ? placeholder : cast(placeholder);
  }

  /** A number as a parameter. */
  protected number(value: number): string {
    return this.param(value, (p) => this.dialect.numberParam(p));
  }

  /** A value as a SQL literal, for index definitions. */
  protected literal(value: unknown): string {
    return typeof value === 'number'
      ? `(${String(value)})`
      : `'${String(value).replaceAll("'", "''")}'`;
  }

  /**
   * The keys of a JSON value, as `keys` writes those of a path: each a function that writes the
   * key once more, for a statement that names it several times: with parameters of its own where
   * a placeholder stands for one value (`?`), with the one placeholder of the value where it may be
   * named again (`SqlDialect.hasNamedPlaceholders`). The value is bound as the JSON `{"v": value}` and its keys are
   * those of the path `v` there (`keysAt`), so the database computes them as it does for a record:
   * the cut of a long string, the number of a key and the text of a list are the database's own.
   */
  protected valueKeys(value: unknown): readonly (() => string)[] {
    const json = JSON.stringify({ [VALUE_KEY]: value });
    const bind = (): string => this.param(json, (p) => this.dialect.jsonParam(p));
    // Bound once where a placeholder may be named again, at its first place in the text.
    let bound: string | undefined;
    const root = (): string => (this.dialect.hasNamedPlaceholders ? (bound ??= bind()) : bind());
    return this.keysAt(VALUE_ROOT, VALUE_KEY).map(
      (k) => (): string =>
        k
          .split(VALUE_ROOT)
          .map((text, i) => (i === 0 ? text : `${root()}${text}`))
          .join(''),
    );
  }

  /**
   * The `keys` of a path of the JSON `root` instead of the record's; by default `keys` with the
   * root swapped. A dialect whose `keys` read the root another way overrides it.
   */
  protected keysAt(root: string, path: string): readonly string[] {
    const outer = this.root;
    this.root = root;
    try {
      return this.keys(path);
    } finally {
      this.root = outer;
    }
  }

  /**
   * Whether the key at `index` of a path sorts the other way round than the path (`order`);
   * `false` by default. A dialect that sorts a key descending for an ascending path says so, so
   * `after` compares it on the right side.
   */
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- the default reads nothing; dialects override it
  protected isKeyDescending(_index: number): boolean {
    return false;
  }

  /** A `CASE WHEN test THEN then ELSE false END` in the dialect. */
  protected when(test: string, then: string): string {
    return `CASE WHEN ${test} THEN ${then} ELSE ${this.dialect.isFalse} END`;
  }

  /** The keys of a projection, below the path `parent` (its segments). */
  private _selectTree(paths: readonly string[], parent: readonly string[]): SqlSelectNode[] {
    const below = new Map<string, string[][]>();
    for (const path of paths) {
      const segments = this.segments(path);
      const [key, ...rest] = segments;
      if (key === undefined) {
        continue;
      }
      const found = below.get(key);
      if (found === undefined) {
        below.set(key, [rest]);
      } else {
        found.push(rest);
      }
    }
    return [...below].map(([key, rests]) => {
      const at = [...parent, key];
      // A path that ends here takes the whole value.
      const isWhole = rests.some((r) => r.length === 0);
      return {
        key,
        path: at.join('.'),
        children: isWhole
          ? []
          : this._selectTree(
              rests.map((r) => r.join('.')),
              at,
            ),
      };
    });
  }

  /** The object of the keys of a projection at the root, each read with `path`. */
  protected abstract project(nodes: readonly SqlSelectNode[]): string;

  /** The JSON at a path: SQL NULL when it is missing. */
  abstract path(path: string): string;

  /**
   * A condition on the JSON expression `x`, the semantics of `StoreCondition`. One operator switch
   * for every database (a template method): what an operator means, its type guard and its
   * negation are here; the JSON expressions come from the database's hooks (`isType`, `equals`,
   * `starts`, `containsAll`, ...). A negated operator matches only a value of the type its operator
   * reads (`not-starts` only strings, `not-in` only a value that is there and not null).
   */
  compare(x: string, condition: Pick<StoreCondition, 'op' | 'values'>): string {
    const values = condition.values ?? [];
    const [first, second] = values as [StoreScalar, StoreScalar];
    const not = (test: string): string => `NOT (${test})`;
    const keys = (): string[] => [...new Set(values.map(String))];
    switch (condition.op) {
      case 'null':
        return this.sought(x, 'eq', null, () => this.isNull(x));
      case 'not-null':
        return `(${this.isValued(x)})`;
      case 'undefined':
        return `${this.presence(x)} IS NULL`;
      case 'not-undefined':
        return `${this.presence(x)} IS NOT NULL`;
      case 'true':
        return this.sought(x, 'eq', true, () => this.isBoolean(x, true));
      case 'false':
        return this.sought(x, 'eq', false, () => this.isBoolean(x, false));
      case 'empty-array':
        return this.guard(this.isType(x, 'array'), not(this.hasElements(x)));
      case 'not-empty-array':
        return this.guard(this.isType(x, 'array'), this.hasElements(x));
      case 'eq':
        return this.sought(x, 'eq', first, () => this.equals(x, first));
      case 'not-eq':
        return this.guard(this.isValued(x), not(this.equals(x, first)));
      case 'gt':
        return this.sought(x, 'gt', first, () => this.ordered(x, '>', first));
      case 'gte':
        return this.sought(x, 'gte', first, () => this.ordered(x, '>=', first));
      case 'lt':
        return this.sought(x, 'lt', first, () => this.ordered(x, '<', first));
      case 'lte':
        return this.sought(x, 'lte', first, () => this.ordered(x, '<=', first));
      case 'between':
        return this.sought(x, 'gte', first, () =>
          this.sought(x, 'lte', second, () => this.between(x, '', first, second)),
        );
      case 'not-between':
        return this.between(x, 'NOT ', first, second);
      case 'starts':
        return this.guard(this.isType(x, 'string'), this.starts(x, first));
      case 'not-starts':
        return this.guard(this.isType(x, 'string'), not(this.starts(x, first)));
      case 'ends':
        return this.guard(this.isType(x, 'string'), this.ends(x, first));
      case 'not-ends':
        return this.guard(this.isType(x, 'string'), not(this.ends(x, first)));
      case 'contains':
        return this.guard(this.isType(x, 'string'), this.contains(x, first));
      case 'not-contains':
        return this.guard(this.isType(x, 'string'), not(this.contains(x, first)));
      case 'matches':
        return this.guard(this.isType(x, 'string'), this.matches(x, first));
      case 'not-matches':
        return this.guard(this.isType(x, 'string'), not(this.matches(x, first)));
      case 'in':
        return this.oneOf(x, values);
      case 'not-in':
        return this.guard(this.isValued(x), not(this._unsought(() => this.oneOf(x, values))));
      case 'includes':
        return this.includes(x, values);
      case 'not-includes':
        return this.guard(this.isType(x, 'array'), not(this.containsAll(x, values)));
      case 'intersects':
        return this.intersects(x, values);
      case 'not-intersects':
        return this.guard(this.isType(x, 'array'), not(this.containsAny(x, values)));
      case 'exists':
        return this.guard(this.isType(x, 'object'), this.hasKeys(x, keys()));
      case 'not-exists':
        return this.guard(this.isType(x, 'object'), not(this.hasKeys(x, keys())));
    }
  }

  /**
   * `then` where `test` holds, else false; `CASE WHEN` by default (`when`), which keeps the
   * database from evaluating `then` on a value of another type.
   */
  protected guard(test: string, then: string): string {
    return this.when(test, then);
  }

  /** An ordered comparison: numbers as numbers, strings by code point; other types never match. */
  protected ordered(x: string, op: string, value: StoreScalar | undefined): string {
    return typeof value === 'number'
      ? this.guard(this.isType(x, 'number'), `${this.numberOf(x)} ${op} ${this.numberValue(value)}`)
      : this.guard(this.isType(x, 'string'), `${this.textOf(x)} ${op} ${this.textValue(value)}`);
  }

  /** `BETWEEN` (or `NOT BETWEEN` with `not`), typed as `ordered`. */
  protected between(
    x: string,
    not: '' | 'NOT ',
    low: StoreScalar | undefined,
    high: StoreScalar | undefined,
  ): string {
    return typeof low === 'number'
      ? this.guard(
          this.isType(x, 'number'),
          `${this.numberOf(x)} ${not}BETWEEN ${this.numberValue(low)} AND ${this.numberValue(high as number)}`,
        )
      : this.guard(
          this.isType(x, 'string'),
          `${this.textOf(x)} ${not}BETWEEN ${this.textValue(low)} AND ${this.textValue(high)}`,
        );
  }

  /** A number to compare a path with; a parameter of the dialect by default (`number`). */
  protected numberValue(value: number): string {
    return this.number(value);
  }

  /** The value equals one of the scalars; an OR of `equals` (each with its `seek`) by default. */
  protected oneOf(x: string, values: readonly StoreScalar[]): string {
    return `(${values.map((v) => this.sought(x, 'eq', v, () => this.equals(x, v))).join(' OR ')})`;
  }

  /**
   * The exact condition, after the `seek` of the dialect when it has one: `(seek AND exact)`. The
   * seek is written first, so `?` placeholders keep the order of the text. Index definitions
   * (`isInline`) take the exact condition alone.
   */
  protected sought(
    x: string,
    op: SqlSeekOp,
    value: StoreScalar | null,
    exact: () => string,
  ): string {
    const seek = this.isInline || !this._isSeeking ? undefined : this.seek(x, op, value);
    return seek === undefined ? exact() : `(${seek} AND ${exact()})`;
  }

  /** A condition that is negated: no index answers it, so it is written without a seek. */
  private _unsought(write: () => string): string {
    this._isSeeking = false;
    try {
      return write();
    } finally {
      this._isSeeking = true;
    }
  }

  /**
   * A condition over the `keys` of the path at `x` that every value matching the exact condition
   * matches too (equal to `value`, or on its side of it), written so the database reads it from an
   * index of the path; `undefined` (the default) when the exact condition is such a condition
   * already, or when the dialect has none for the operator or the value.
   */
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- the default reads nothing; dialects override it
  protected seek(_x: string, _op: SqlSeekOp, _value: StoreScalar | null): string | undefined {
    return undefined;
  }

  /** `includes`: an array holding every value; guarded by its type by default. */
  protected includes(x: string, values: readonly StoreScalar[]): string {
    return this.guard(this.isType(x, 'array'), this.containsAll(x, values));
  }

  /** `intersects`: an array holding at least one of the values; guarded by its type by default. */
  protected intersects(x: string, values: readonly StoreScalar[]): string {
    return this.guard(this.isType(x, 'array'), this.containsAny(x, values));
  }

  /** The value at `x` is of the JSON type. */
  protected abstract isType(x: string, type: 'string' | 'number' | 'array' | 'object'): string;

  /** The value at `x` is there and not JSON null. */
  protected abstract isValued(x: string): string;

  /** The value at `x` is JSON null. */
  protected abstract isNull(x: string): string;

  /** The value at `x` is the boolean `isTrue`. */
  protected abstract isBoolean(x: string, isTrue: boolean): string;

  /** The expression that is SQL NULL when the path is missing. */
  protected abstract presence(x: string): string;

  /** The array at `x` has elements (`x` is known to be an array). */
  protected abstract hasElements(x: string): string;

  /** The value at `x` equals the scalar, of the same type. */
  protected abstract equals(x: string, value: StoreScalar | undefined): string;

  /** The number at `x`, for ordered comparisons (`x` is known to be a number). */
  protected abstract numberOf(x: string): string;

  /** The string at `x`, compared by code point (`x` is known to be a string). */
  protected abstract textOf(x: string): string;

  /** A string to compare `textOf` with. */
  protected abstract textValue(value: unknown): string;

  /** The string at `x` starts with the value. */
  protected abstract starts(x: string, value: StoreScalar | undefined): string;

  /** The string at `x` ends with the value. */
  protected abstract ends(x: string, value: StoreScalar | undefined): string;

  /** The string at `x` contains the value. */
  protected abstract contains(x: string, value: StoreScalar | undefined): string;

  /** The string at `x` matches the value: a regular expression (`isRegex`) or a `LIKE` (`like`). */
  protected abstract matches(x: string, value: StoreScalar | undefined): string;

  /** The array at `x` holds every value. */
  protected abstract containsAll(x: string, values: readonly StoreScalar[]): string;

  /** The array at `x` holds at least one of the values. */
  protected abstract containsAny(x: string, values: readonly StoreScalar[]): string;

  /** The object at `x` has every key (`x` is known to be an object). */
  protected abstract hasKeys(x: string, keys: readonly string[]): string;

  /** One element of the list matches every condition; elements that are not objects never do. */
  abstract any(part: StoreAny): string;

  /** A value of a group, as a number: `fn` over numbers only (`count` over values, or rows). */
  abstract aggregate(value: StoreGroupValue): string;

  /** The expression a group key is selected and grouped by; read back with `SqlDialect.groupKey`. */
  abstract groupKey(path: string): string;

  /**
   * The key expressions of a path, in order: what an index of the path holds
   * (`SqlDialect.createIndex`) and what an order sorts by (`order`). Sorted in turn they give the
   * order of the values (missing first); an equality or a range of the dialect compares the same
   * expressions (`seek`, `equals`), so an index of the path serves the three.
   */
  abstract keys(path: string): readonly string[];
}
