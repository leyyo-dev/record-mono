import { DeveloperError } from '@leyyo/core';
import { FilterOpItems, ReportFnItems, type FilterOp, type ReportFn } from '@leyyo/entity-types';
import { linearPattern } from '@leyyo/document';

/** A plain value a condition compares with. */
export type StoreScalar = string | number | boolean;

/**
 * One condition: the field at `path` (dotted for nested fields) against the values.
 *
 * - Every operator except `null`, `not-null`, `undefined` and `not-undefined` is false for a field
 *   that is missing or `null`, also the `not-` ones.
 * - Comparisons (`gt` ... `between`) only match a field of the value's own type.
 * - `starts`, `ends`, `contains` and `matches` only match strings; `matches` takes `*` and `?`, or
 *   a regular expression written as `/.../`.
 * - `includes` (all values) and `intersects` (any value) only match arrays; `exists` (all keys)
 *   only matches objects.
 */
export interface StoreCondition {
  readonly path: string;
  readonly op: FilterOp;
  readonly values?: readonly StoreScalar[];
  /**
   * Whether a `matches` value may be a regular expression (`/.../`): set by the repository for a
   * caller's condition on a field of `@Filterable({ isRegex: true })`, never from what a caller
   * sent. The document stores refuse a regular expression without it (`isRegexAllowed` of
   * `@leyyo/document`); the other stores match it as given.
   */
  readonly isRegexAllowed?: boolean;
}

/**
 * One element of the list at `any` (dotted, from the record or from the element around it)
 * matches every condition of `where`, whose paths start at the element:
 * `{ any: 'lines', where: [{ path: 'sku', op: 'eq', values: ['a'] }, { path: 'qty', op: 'gt',
 * values: [1] }] }` matches a record with one line of `a` over 1, not one line of `a` and another
 * over 1. Elements that are not objects never match; a missing field or one that is not a list
 * never matches.
 */
export interface StoreAny {
  readonly any: string;
  readonly where: readonly StoreWhere[];
}

/**
 * Branches joined with OR, each a list of conditions joined with AND:
 * `{ or: [[{ path: 'owner', op: 'eq', values: ['u1'] }], [{ path: 'shared', op: 'true' }]] }`
 * matches a record of `u1` or a shared one. At least two branches, none empty.
 */
export interface StoreOr {
  readonly or: readonly (readonly StoreWhere[])[];
}

/**
 * A part of a query's conditions: a condition, a condition on the elements of a list, or
 * branches joined with OR.
 */
export type StoreWhere = StoreCondition | StoreAny | StoreOr;

/** A sort key. */
export interface StoreOrder {
  readonly path: string;
  readonly direction: 'asc' | 'desc';
}

/**
 * A place in the order of an ordered query, for a keyset page (`StoreQuery.after`): the values of a
 * record at the `orderBy` paths, in their order, and its key. `storeMatcher.position` makes it of a
 * record the caller holds.
 */
export interface StoreAfter {
  /**
   * The values at the `orderBy` paths, one per term, as the record has them: any JSON value, and
   * `undefined` for a missing field. A missing field and a `null` one are two places of the order,
   * so a caller that sends the place as JSON keeps the `undefined` apart (JSON writes it as `null`).
   */
  readonly values: readonly unknown[];
  /** The key of the record. */
  readonly key: string;
}

/**
 * What `find` reads: conditions joined with AND (`StoreOr` for OR), the order and the window.
 *
 * An ordered query is read in a total order: with an `orderBy`, with a `limit` or an `offset` or
 * without, the key of the record is the last order term in every store (ascending, in the
 * store's own order of keys; Firestore's own sort ends with it in the direction of the last
 * `orderBy` term). So records with equal order values come in one order, and the pages of one
 * ordered query never skip or repeat a record that did not change between them. The key is no path of the value: an `orderBy` cannot name it
 * and needs no field that stands for it. Without an `orderBy` a query promises no order, so its
 * pages by `offset` may skip and repeat records; no sort is added to it.
 */
export interface StoreQuery {
  readonly where?: readonly StoreWhere[];
  readonly orderBy?: readonly StoreOrder[];
  readonly limit?: number;
  readonly offset?: number;
  /**
   * A keyset page: only the records strictly after this place in the total order of the query (the
   * `orderBy` terms in their directions, then the key ascending, as the store sorts them), so a
   * loop that hands each page the place of its last record reads every record that stays once,
   * whatever is written or removed in between; a record that leaves an earlier page moves nothing.
   * Only with an `orderBy`, and never with an `offset`. The SQL and memory stores read from the
   * place itself; a document store reads from the first order value and leaves out the records up
   * to the place (`StoreCollection.find`).
   */
  readonly after?: StoreAfter;
  /** Reads its own writes made just before (slower); for tests and read-after-write flows. */
  readonly isConsistent?: boolean;
  /**
   * Only these dotted paths of each record: `['id', 'name', 'brand.id']`; the rest is left out.
   * A path never goes into a list: a list on the way is taken whole. Without it the records are
   * whole. Document stores push it down to the database; the SQL and memory stores leave the
   * rest out after reading.
   */
  readonly select?: readonly string[];
}

/** A value of a group: `fn` over the field at `path` (`count` without a path counts records). */
export interface StoreGroupValue {
  /** Its name in the result, in `having` and in `orderBy`. */
  readonly as: string;
  readonly fn: ReportFn;
  readonly path?: string;
}

/** A condition on a value of a group (HAVING); only the operators of numbers and of null. */
export interface StoreHaving {
  /** The `as` of a value. */
  readonly as: string;
  readonly op: FilterOp;
  readonly values?: readonly StoreScalar[];
}

/** A sort key of groups: a path of `groupBy`, or the `as` of a value. */
export interface StoreGroupOrder {
  readonly by: string;
  readonly direction: 'asc' | 'desc';
}

/**
 * What `aggregate` reads: the records that match `where`, grouped by the fields at `groupBy`
 * (one group of all of them when it is empty), with a value of each group per `values`; the groups
 * that match `having`, in the order and the window. A read of groups with an `orderBy`, a `limit`
 * or an `offset` comes in a total order in every store: the `groupBy` paths the order does not
 * name end it, ascending, so groups that are equal in the order never change places and pages of
 * groups never skip or repeat one (`storeMatcher.hasGroupOrder`). Without the three a read of
 * groups promises no order.
 */
export interface StoreGroupQuery {
  readonly where?: readonly StoreWhere[];
  readonly groupBy: readonly string[];
  readonly values: readonly StoreGroupValue[];
  readonly having?: readonly StoreHaving[];
  readonly orderBy?: readonly StoreGroupOrder[];
  readonly limit?: number;
  readonly offset?: number;
  /** Reads its own writes made just before (slower). */
  readonly isConsistent?: boolean;
}

/** A group: the values of its `groupBy` fields in order (`null` for a missing one) and its values. */
export interface StoreGroup {
  readonly keys: readonly unknown[];
  /** By `as`; `null` when no record of the group has a number at the path. */
  readonly values: Readonly<Record<string, number | null>>;
}

/** The groups of a window, and how many groups match in all. */
export interface StoreGroupResult {
  readonly groups: readonly StoreGroup[];
  readonly total: number;
}

/** The operators a HAVING takes. */
export const HAVING_OPS: ReadonlySet<FilterOp> = new Set([
  'null',
  'not-null',
  'eq',
  'not-eq',
  'gt',
  'gte',
  'lt',
  'lte',
  'between',
  'not-between',
] as FilterOp[]);
/** The name of a value of a group (`as`): letters, digits and `_`, not starting with a digit. */
export const VALUE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** How many values each operator takes; `-1` is one or more. */
export const FILTER_ARITY: Readonly<Record<FilterOp, number>> = {
  null: 0,
  'not-null': 0,
  undefined: 0,
  'not-undefined': 0,
  true: 0,
  false: 0,
  'empty-array': 0,
  'not-empty-array': 0,
  eq: 1,
  'not-eq': 1,
  gt: 1,
  gte: 1,
  lt: 1,
  lte: 1,
  starts: 1,
  'not-starts': 1,
  ends: 1,
  'not-ends': 1,
  matches: 1,
  'not-matches': 1,
  contains: 1,
  'not-contains': 1,
  between: 2,
  'not-between': 2,
  in: -1,
  'not-in': -1,
  includes: -1,
  'not-includes': -1,
  intersects: -1,
  'not-intersects': -1,
  exists: -1,
  'not-exists': -1,
};

/** Operators whose values must be strings. */
export const STRING_OPS: ReadonlySet<FilterOp> = new Set([
  'starts',
  'not-starts',
  'ends',
  'not-ends',
  'matches',
  'not-matches',
  'contains',
  'not-contains',
  'exists',
  'not-exists',
]);

/** Operators whose values are compared by order: numbers or strings, all of one type. */
export const ORDER_OPS: ReadonlySet<FilterOp> = new Set([
  'gt',
  'gte',
  'lt',
  'lte',
  'between',
  'not-between',
]);

/**
 * The type of a filtered field as its operators see it (the leyyo rule `pag.2.5`): `text`,
 * `number` and `boolean` values, `array` lists and `object` maps.
 */
export type FilterFieldType = 'text' | 'number' | 'boolean' | 'array' | 'object';

/** The operators of every type. */
const COMMON_OPS: readonly FilterOp[] = [
  'eq',
  'not-eq',
  'null',
  'not-null',
  'undefined',
  'not-undefined',
];
/** The operators of texts and numbers. */
const ORDERED_OPS: readonly FilterOp[] = [
  'gt',
  'gte',
  'lt',
  'lte',
  'between',
  'not-between',
  'in',
  'not-in',
];

/**
 * The operators each type of field takes (the leyyo rule `pag.2.5`): every type `eq`, `null`,
 * `undefined`; texts and numbers `gt`, `gte`, `lt`, `lte`, `between`, `in`; texts `starts`,
 * `ends`, `matches`, `contains`; booleans `true`, `false`; arrays `includes`, `intersects`,
 * `empty-array`; objects `exists`; each with its `not-`. The same table as `OPS_OF` of
 * `httpListFilter` in `@leyyo/common-http` (which has no `matches`, no arrays and no objects), so
 * both paths take the same operators on a field.
 */
export const FIELD_TYPE_OPS: Readonly<Record<FilterFieldType, ReadonlySet<FilterOp>>> = {
  text: new Set([
    ...COMMON_OPS,
    ...ORDERED_OPS,
    'starts',
    'not-starts',
    'ends',
    'not-ends',
    'matches',
    'not-matches',
    'contains',
    'not-contains',
  ]),
  number: new Set([...COMMON_OPS, ...ORDERED_OPS]),
  boolean: new Set([...COMMON_OPS, 'true', 'false']),
  array: new Set([
    ...COMMON_OPS,
    'includes',
    'not-includes',
    'intersects',
    'not-intersects',
    'empty-array',
    'not-empty-array',
  ]),
  object: new Set([...COMMON_OPS, 'exists', 'not-exists']),
};

/**
 * The JavaScript type of the values a condition on a field of the type takes; the values of an
 * array (its items) and of an object (its keys, already texts) are not bound to one type.
 */
export const FIELD_TYPE_VALUES: Readonly<Partial<Record<FilterFieldType, string>>> = {
  text: 'string',
  number: 'number',
  boolean: 'boolean',
};

const SEGMENT = /^[A-Za-z_][A-Za-z0-9_]*$/;
/**
 * Segments that would reach the prototype of an object when a store or the memory store walks or
 * writes a path (`a.__proto__.x`).
 */
export const FORBIDDEN_SEGMENTS: readonly string[] = ['__proto__', 'constructor', 'prototype'];
/** Checks queries before a driver sees them, so drivers can trust paths and values. */
export interface StoreCheck {
  /**
   * Checks a path: dotted segments of letters, digits and `_`, not starting with a digit, none of
   * them `__proto__`, `constructor` or `prototype`.
   * @throws {DeveloperError} `leyyo.record.store.invalid-path`.
   */
  path(path: string): string[];
  /**
   * Checks the conditions, the order, the window and the place (`after`) of a query.
   * @throws {DeveloperError} `leyyo.record.store.invalid-path`, `leyyo.record.store.invalid-condition`,
   * `leyyo.record.store.invalid-window`, `leyyo.record.store.invalid-after`.
   */
  query(query: StoreQuery): void;
  /**
   * Checks a query of groups: its conditions, paths, value names (letters, digits and `_`, each
   * once), functions, HAVING on known values with numbers only, sort keys and window.
   * @throws {DeveloperError} `leyyo.record.store.invalid-path`, `leyyo.record.store.invalid-condition`,
   * `leyyo.record.store.invalid-group`, `leyyo.record.store.invalid-window`.
   */
  group(query: StoreGroupQuery): void;
  /**
   * Checks a part of the conditions; the conditions of an `any` need at least one, an `or` at
   * least two branches, none empty.
   * @throws {DeveloperError} `leyyo.record.store.invalid-path`, `leyyo.record.store.invalid-condition`.
   */
  where(part: StoreWhere): void;
  /**
   * Checks one condition: a known operator, the number and the types of its values.
   * @throws {DeveloperError} `leyyo.record.store.invalid-path`, `leyyo.record.store.invalid-condition`.
   * @see ISO 8601
   */
  condition(condition: StoreCondition): void;
  /** Whether a `matches` value is a regular expression (`/.../`) rather than a `*` `?` pattern. */
  isRegex(value: string): boolean;
  /**
   * A `*` `?` pattern as a `LIKE` pattern: `*` is `many`, `?` is `one` (`%` and `_` by default),
   * every other character as `escape` gives it, so the wildcards of `LIKE` in the text match only
   * themselves. Each dialect passes its own escape (and its `ESCAPE` character).
   */
  like(
    value: string,
    escape: (literal: string) => string,
    wildcards?: { readonly many: string; readonly one: string },
  ): string;
  /**
   * Whether the text matches a `matches` value: a regular expression between slashes, or a
   * pattern of the whole text where `*` is any run of characters and `?` one character. A pattern
   * is matched without a regular expression, in at most text × pattern steps (no backtracking
   * blow-up, whatever the pattern). An expression of the linear subset (`linearPattern`, the only
   * ones a caller may send) runs as a state machine in text × 100 steps; any other, which only the
   * service's own code can write, on the engine of JavaScript.
   * @throws {DeveloperError} `leyyo.record.store.invalid-condition` for an expression that does not compile.
   */
  test(value: string, text: string): boolean;
  /**
   * The regular expression of a `matches` value: `*` and `?` as wildcards of the whole string, or
   * the expression between slashes. A store that matches in process uses `test`, which needs no
   * expression for a pattern.
   * @throws {DeveloperError} `leyyo.record.store.invalid-condition` for an expression that does not compile.
   */
  pattern(value: string): RegExp;
}

class StoreCheckImpl implements StoreCheck {
  path(path: string): string[] {
    const segments = path.split('.');
    if (!segments.every((s) => SEGMENT.test(s) && !FORBIDDEN_SEGMENTS.includes(s))) {
      throw new DeveloperError(
        'leyyo.record.store.invalid-path',
        `A record path is not valid: ${path}`,
        {
          path,
          hint: 'Paths go into the queries of every driver and walk the records, so each dotted segment is letters, digits and _, not starting with a digit, and never __proto__, constructor or prototype.',
          fix: "Name a field of the record with dots for nested ones: 'status', 'address.city', 'brand.id'.",
        },
      );
    }
    return segments;
  }

  query(query: StoreQuery): void {
    for (const part of query.where ?? []) {
      this.where(part);
    }
    for (const order of query.orderBy ?? []) {
      this.path(order.path);
    }
    for (const path of query.select ?? []) {
      this.path(path);
    }
    for (const [name, value] of [
      ['limit', query.limit],
      ['offset', query.offset],
    ] as const) {
      if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) {
        throw new DeveloperError(
          'leyyo.record.store.invalid-window',
          'limit and offset are non-negative integers',
          {
            [name]: value,
            hint: 'limit is how many records to return and offset how many to skip; both are whole numbers from 0.',
            fix: 'Pass whole numbers, e.g. { limit: 20, offset: 40 }, or leave them out.',
          },
        );
      }
    }
    if (query.after !== undefined) {
      this._after(query, query.after);
    }
  }

  /** Checks the place of a keyset page against the order and the window of its query. */
  private _after(query: StoreQuery, after: StoreAfter): void {
    const orderBy = query.orderBy ?? [];
    const fail = (reason: string, hint: string, fix: string): never => {
      throw new DeveloperError('leyyo.record.store.invalid-after', reason, {
        orderBy: orderBy.map((o) => o.path),
        ...(query.offset === undefined ? {} : { offset: query.offset }),
        hint,
        fix,
      });
    };
    const example =
      "{ orderBy: [{ path: 'createdAt', direction: 'asc' }], limit: 100, after: storeMatcher.position(last, orderBy) }";
    if (orderBy.length === 0) {
      fail(
        'after needs an orderBy',
        'after is a place in the order of the query; without an orderBy a query promises no order, so no place in it.',
        `Give the order the pages are read in: ${example}.`,
      );
    }
    if (query.offset !== undefined) {
      fail(
        'after and offset never come together',
        'after says where the page starts by the place of a record, offset by a count of records; together they would mean two starts.',
        `Leave the offset out and hand each page the place of the last record of the one before: ${example}.`,
      );
    }
    const values: unknown = (after as Partial<StoreAfter> | null)?.values;
    const key: unknown = (after as Partial<StoreAfter> | null)?.key;
    if (!Array.isArray(values) || values.length !== orderBy.length) {
      fail(
        'after has one value per orderBy term',
        'The values of after are the values of the last record at the orderBy paths, in their order (undefined for a missing field).',
        `Make it of the last record with storeMatcher.position(last, orderBy): ${example}.`,
      );
    }
    if (typeof key !== 'string' || key === '') {
      fail(
        'after has the key of a record',
        'The key ends the order of every ordered query, so the place of a record is its order values and its key.',
        `Make it of the last record with storeMatcher.position(last, orderBy): ${example}.`,
      );
    }
    if (!(values as unknown[]).every((v) => v === undefined || this._isJson(v))) {
      fail(
        'the values of after are JSON values, or undefined for a missing field',
        'A place holds what a record has at the orderBy paths: null, a boolean, a finite number, a string, a list or an object.',
        `Make it of the last record with storeMatcher.position(last, orderBy): ${example}.`,
      );
    }
  }

  /** Whether a value is one a record holds: JSON, with finite numbers. */
  private _isJson(value: unknown): boolean {
    if (value === null || typeof value === 'string' || typeof value === 'boolean') {
      return true;
    }
    if (typeof value === 'number') {
      return Number.isFinite(value);
    }
    if (Array.isArray(value)) {
      return value.every((v) => this._isJson(v));
    }
    return (
      typeof value === 'object' &&
      Object.getPrototypeOf(value) === Object.prototype &&
      Object.values(value).every((v) => this._isJson(v))
    );
  }

  group(query: StoreGroupQuery): void {
    this.query({
      ...(query.where === undefined ? {} : { where: query.where }),
      ...(query.limit === undefined ? {} : { limit: query.limit }),
      ...(query.offset === undefined ? {} : { offset: query.offset }),
    });
    query.groupBy.forEach((p) => this.path(p));
    if (query.values.length === 0 && query.groupBy.length === 0) {
      throw new DeveloperError(
        'leyyo.record.store.invalid-group',
        'a query of groups has a groupBy or a value',
        {
          hint: 'Groups are made by groupBy paths and measured by values; a query with neither returns nothing.',
          fix: "Add a groupBy path or a value: { groupBy: ['status'], values: [{ as: 'total', fn: 'count' }] }.",
        },
      );
    }
    const names = new Set<string>();
    for (const value of query.values) {
      if (!VALUE_NAME.test(value.as) || names.has(value.as)) {
        throw new DeveloperError(
          'leyyo.record.store.invalid-group',
          'a value has a name of its own: letters, digits and _',
          {
            as: value.as,
            hint: 'The name of a value is a column of the result and is used by HAVING and orderBy, so it is unique and plain.',
            fix: "Give each value a distinct name of letters, digits and _: { as: 'total_amount', fn: 'sum', path: 'amount' }.",
          },
        );
      }
      names.add(value.as);
      if (!(ReportFnItems as readonly string[]).includes(value.fn)) {
        throw new DeveloperError(
          'leyyo.record.store.invalid-group',
          `unknown function ${value.fn}`,
          {
            as: value.as,
            fn: value.fn,
            hint: 'Every driver translates the same few aggregate functions.',
            fix: "Use one of count, sum, avg, min, max: { as: 'total', fn: 'sum', path: 'amount' }.",
          },
        );
      }
      if (value.path !== undefined) {
        this.path(value.path);
      } else if (value.fn !== 'count') {
        throw new DeveloperError('leyyo.record.store.invalid-group', 'only count takes no path', {
          as: value.as,
          fn: value.fn,
          hint: 'count counts records; sum, avg, min and max work on the numbers of a field.',
          fix: `Name the field: { as: '${value.as}', fn: '${value.fn}', path: 'amount' }.`,
        });
      }
    }
    for (const having of query.having ?? []) {
      if (!names.has(having.as)) {
        throw new DeveloperError('leyyo.record.store.invalid-group', 'a HAVING names a value', {
          as: having.as,
          hint: 'HAVING filters the groups by one of their values, named by its as.',
          fix: "Use the as of a value of the query: { having: [{ as: 'total', op: 'gt', values: [10] }] }.",
        });
      }
      if (!HAVING_OPS.has(having.op)) {
        throw new DeveloperError('leyyo.record.store.invalid-group', 'a HAVING compares numbers', {
          as: having.as,
          op: having.op,
          hint: 'The values of groups are numbers, so HAVING takes comparisons with numbers only.',
          fix: "Use eq, not-eq, gt, gte, lt, lte, between, not-between, null or not-null with numbers: { as: 'total', op: 'gte', values: [10] }.",
        });
      }
      this.condition({
        path: having.as,
        op: having.op,
        ...(having.values === undefined ? {} : { values: having.values }),
      });
      if ((having.values ?? []).some((v) => typeof v !== 'number')) {
        throw new DeveloperError('leyyo.record.store.invalid-group', 'a HAVING compares numbers', {
          as: having.as,
          op: having.op,
          hint: 'The values of groups are numbers, so HAVING takes comparisons with numbers only.',
          fix: "Use eq, not-eq, gt, gte, lt, lte, between, not-between, null or not-null with numbers: { as: 'total', op: 'gte', values: [10] }.",
        });
      }
    }
    for (const order of query.orderBy ?? []) {
      if (!names.has(order.by) && !query.groupBy.includes(order.by)) {
        throw new DeveloperError(
          'leyyo.record.store.invalid-group',
          'groups are sorted by a groupBy path or a value',
          {
            by: order.by,
            hint: 'The result holds only the groupBy paths and the values, so only they can sort it.',
            fix: "Sort by one of them: { orderBy: [{ by: 'total', direction: 'desc' }] }.",
          },
        );
      }
    }
  }

  where(part: StoreWhere): void {
    if ('or' in part) {
      if (part.or.length < 2 || part.or.some((b) => b.length === 0)) {
        throw new DeveloperError(
          'leyyo.record.store.invalid-condition',
          'or needs two branches or more, none empty',
          {
            branches: part.or.map((b) => b.length),
            hint: 'or joins branches of conditions; one branch is a plain AND list, and an empty branch would match every record.',
            fix: "Give the or two branches or more, each with a condition: { or: [[{ path: 'a', op: 'eq', values: [1] }], [{ path: 'b', op: 'true' }]] }.",
          },
        );
      }
      for (const branch of part.or) {
        for (const inner of branch) {
          this.where(inner);
        }
      }
      return;
    }
    if (!('any' in part)) {
      this.condition(part);
      return;
    }
    this.path(part.any);
    if (part.where.length === 0) {
      throw new DeveloperError('leyyo.record.store.invalid-condition', 'any needs a condition', {
        path: part.any,
        hint: 'any matches a record when one item of the array meets its conditions; without one it means nothing.',
        fix: `Give the item conditions: { any: '${part.any}', where: [{ path: 'id', op: 'eq', values: ['x'] }] }.`,
      });
    }
    for (const inner of part.where) {
      this.where(inner);
    }
  }

  condition(condition: StoreCondition): void {
    this.path(condition.path);
    const { op } = condition;
    const values = condition.values ?? [];
    const fail = (reason: string, hint: string, fix: string): never => {
      throw new DeveloperError('leyyo.record.store.invalid-condition', reason, {
        path: condition.path,
        op,
        hint,
        fix,
      });
    };
    if (!(FilterOpItems as readonly string[]).includes(op)) {
      fail(
        `unknown operator ${op}`,
        'Every driver translates the same set of filter operators (FilterOpItems of @leyyo/entity-types).',
        "Use one of them: eq, not-eq, gt, gte, lt, lte, between, in, starts, contains, matches, null, ... (e.g. { path: 'status', op: 'eq', values: ['active'] }).",
      );
    }
    const arity = FILTER_ARITY[op];
    if (arity === -1 ? values.length === 0 : values.length !== arity) {
      fail(
        arity === -1
          ? 'the operator takes one or more values'
          : `the operator takes ${String(arity)} values`,
        'Each operator takes a fixed number of values: none (null, true), one (eq, gt), two (between) or a list (in).',
        `Pass ${arity === -1 ? 'one or more values' : `${String(arity)} values`} for ${op}: { path: '${condition.path}', op: '${op}', values: [...] }.`,
      );
    }
    if (!values.every((v) => ['string', 'number', 'boolean'].includes(typeof v))) {
      fail(
        'values are strings, numbers or booleans',
        'Conditions compare plain values that every driver can bind as parameters.',
        'Pass plain values; send a date as its ISO 8601 text and a relation as its id.',
      );
    }
    if (values.some((v) => typeof v === 'number' && !Number.isFinite(v))) {
      fail(
        'numbers are finite',
        'NaN and Infinity have no form in the stores or in JSON.',
        'Check the number before the call (Number.isFinite) and leave the condition out when it is not one.',
      );
    }
    if (STRING_OPS.has(op) && !values.every((v) => typeof v === 'string')) {
      fail(
        'the operator takes strings',
        `${op} compares text (starts, ends, contains, matches and their not- forms).`,
        `Pass strings: { path: '${condition.path}', op: '${op}', values: ['abc'] }.`,
      );
    }
    if (ORDER_OPS.has(op)) {
      const type = typeof values[0];
      if ((type !== 'string' && type !== 'number') || !values.every((v) => typeof v === type)) {
        fail(
          'the operator takes numbers or strings of one type',
          `${op} orders values, so they are all numbers or all strings (dates as ISO 8601 text).`,
          `Pass values of one type: { path: '${condition.path}', op: '${op}', values: [10] }.`,
        );
      }
    }
    if (op.endsWith('matches')) {
      this.pattern(values[0] as string);
    }
  }

  isRegex(value: string): boolean {
    return value.length > 1 && value.startsWith('/') && value.endsWith('/');
  }

  like(
    value: string,
    escape: (literal: string) => string,
    wildcards: { readonly many: string; readonly one: string } = { many: '%', one: '_' },
  ): string {
    let out = '';
    for (const c of value) {
      out += c === '*' ? wildcards.many : c === '?' ? wildcards.one : escape(c);
    }
    return out;
  }

  test(value: string, text: string): boolean {
    if (this.isRegex(value)) {
      // An expression a caller may send (`filterCheck` lets only the linear subset through) never
      // reaches the backtracking engine of JavaScript; only the service's own expressions do.
      return linearPattern.test(value.slice(1, -1), text) ?? this.pattern(value).test(text);
    }
    const p = Array.from(value);
    const t = Array.from(text);
    let pi = 0;
    let ti = 0;
    // The last `*` seen and the text position it was tried at; a mismatch moves it on by one.
    let star = -1;
    let mark = 0;
    while (ti < t.length) {
      if (pi < p.length && (p[pi] === '?' || (p[pi] !== '*' && p[pi] === t[ti]))) {
        pi++;
        ti++;
      } else if (pi < p.length && p[pi] === '*') {
        star = pi++;
        mark = ti;
      } else if (star >= 0) {
        pi = star + 1;
        ti = ++mark;
      } else {
        return false;
      }
    }
    while (pi < p.length && p[pi] === '*') {
      pi++;
    }
    return pi === p.length;
  }

  pattern(value: string): RegExp {
    if (this.isRegex(value)) {
      try {
        return new RegExp(value.slice(1, -1));
      } catch {
        throw new DeveloperError(
          'leyyo.record.store.invalid-condition',
          'The regular expression does not compile',
          {
            pattern: value,
            hint: 'A matches value between slashes is a regular expression; other values use * and ? as wildcards.',
            fix: "Fix the expression ('/^ab.*$/'), or write a wildcard pattern without slashes ('ab*').",
          },
        );
      }
    }
    const escaped = value
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/\*/g, '.*')
      .replace(/\?/g, '.');
    return new RegExp(`^${escaped}$`);
  }
}

/** Checks queries before a driver sees them. */
export const storeCheck: StoreCheck = new StoreCheckImpl();
