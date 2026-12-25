import type { StoreRecord, StoreValue } from './collection.ts';
import {
  storeCheck,
  type StoreAfter,
  type StoreCondition,
  type StoreGroup,
  type StoreGroupQuery,
  type StoreGroupResult,
  type StoreGroupValue,
  type StoreOrder,
  type StoreWhere,
} from './query.ts';

const MISSING = Symbol('missing');

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
/**
 * The query AST evaluated in JavaScript, with the semantics of `StoreCondition`: the memory
 * store answers every query with it, and the base runs with it what a driver's store cannot (the
 * scan path of `StoreCollection`). Queries are checked before they get here.
 */
export interface StoreMatcher {
  /** Whether a record matches every part of the conditions. */
  matches(value: StoreValue, where: readonly StoreWhere[]): boolean;
  /**
   * The record with only the selected paths (`StoreQuery.select`): a path inside another one adds
   * nothing, a list or another value on the way is taken whole, a missing path is left out.
   */
  project(value: StoreValue, select: readonly string[]): StoreValue;
  /**
   * The order of two records by the sort keys, in the collation of SQL++: missing, null,
   * false, true, numbers, strings (by UTF-16 code unit), arrays, objects.
   */
  compare(a: StoreValue, b: StoreValue, orderBy: readonly StoreOrder[]): number;
  /**
   * The place of a record in the order of a query, for the `after` of the next page
   * (`StoreQuery.after`): its values at the `orderBy` paths (`undefined` for a missing field) and
   * its key. The record must hold the `orderBy` paths: one read with a `select` that leaves them
   * out has no place.
   */
  position(record: Pick<StoreRecord, 'key' | 'value'>, orderBy: readonly StoreOrder[]): StoreAfter;
  /**
   * The order of a record and a place by the sort keys alone, as `compare`: negative when the
   * record comes before the place, 0 when its order values are those of the place (a tie, which
   * the keys decide). With `sortAs`, both sides are compared as it gives them (`undefined` for a
   * missing field): for a store that sorts two values at one place.
   */
  comparePlace(
    value: StoreValue,
    after: StoreAfter,
    orderBy: readonly StoreOrder[],
    sortAs?: (value: unknown) => unknown,
  ): number;
  /**
   * The direction the key of the record ends an order in: that of its last term, so an order
   * whose terms run one way is the exact reverse of the same order the other way, and an index
   * of the paths read backward gives a descending order as it gives the ascending one forward.
   * Ascending without a term. Every store orders by it, the stores on `@leyyo/document` by the
   * same rule of the document layer.
   */
  keyDirection(orderBy: readonly StoreOrder[]): 'asc' | 'desc';
  /** The items of the window: `offset` skipped, at most `limit` kept. */
  window<T>(items: readonly T[], offset?: unknown, limit?: number): T[];
  /**
   * Whether the groups of the query come in a total order: it has an `orderBy`, a `limit` or an
   * `offset`. Then the `groupBy` paths the order does not name end it, ascending, in every store,
   * so groups that are equal in the order never change places between two pages (the rule of
   * `@leyyo/document`, document-t319).
   */
  hasGroupOrder(query: StoreGroupQuery): boolean;
  /**
   * The groups of the records (which already match the query's conditions): grouped, valued,
   * kept by HAVING, sorted and cut to the window, with how many groups match in all.
   */
  group(values: readonly StoreValue[], query: StoreGroupQuery): StoreGroupResult;
}

class StoreMatcherImpl implements StoreMatcher {
  matches(value: StoreValue, where: readonly StoreWhere[]): boolean {
    return where.every((part) => this._part(value, part));
  }

  project(value: StoreValue, select: readonly string[]): StoreValue {
    const out: Record<string, unknown> = {};
    for (const path of select) {
      const segments = path.split('.');
      let source: unknown = value;
      let target = out;
      for (const [i, segment] of segments.entries()) {
        // Own fields only: `__proto__` would write into the prototype every object shares.
        if (!isObject(source) || !Object.hasOwn(source, segment) || segment === '__proto__') {
          break;
        }
        const next = source[segment];
        if (i === segments.length - 1 || !isObject(next)) {
          target[segment] = structuredClone(next);
          break;
        }
        const existing = target[segment];
        if (existing !== undefined && !isObject(existing)) {
          // A shorter path took the whole value already.
          break;
        }
        target[segment] = existing ?? {};
        target = target[segment] as Record<string, unknown>;
        source = next;
      }
    }
    return out;
  }

  compare(a: StoreValue, b: StoreValue, orderBy: readonly StoreOrder[]): number {
    for (const order of orderBy) {
      const result = this._order(this._valueAt(a, order.path), this._valueAt(b, order.path));
      if (result !== 0) {
        return order.direction === 'asc' ? result : -result;
      }
    }
    return 0;
  }

  position(record: Pick<StoreRecord, 'key' | 'value'>, orderBy: readonly StoreOrder[]): StoreAfter {
    return {
      values: orderBy.map((o) => {
        const value = this._valueAt(record.value, o.path);
        return value === MISSING ? undefined : structuredClone(value);
      }),
      key: record.key,
    };
  }

  comparePlace(
    value: StoreValue,
    after: StoreAfter,
    orderBy: readonly StoreOrder[],
    sortAs: (value: unknown) => unknown = (v) => v,
  ): number {
    const seen = (v: unknown): unknown => {
      const sorted = sortAs(v === MISSING ? undefined : v);
      return sorted === undefined ? MISSING : sorted;
    };
    for (const [i, order] of orderBy.entries()) {
      const result = this._order(seen(this._valueAt(value, order.path)), seen(after.values[i]));
      if (result !== 0) {
        return order.direction === 'asc' ? result : -result;
      }
    }
    return 0;
  }

  keyDirection(orderBy: readonly StoreOrder[]): 'asc' | 'desc' {
    return orderBy.at(-1)?.direction ?? 'asc';
  }

  hasGroupOrder(query: StoreGroupQuery): boolean {
    return (
      (query.orderBy ?? []).length > 0 || query.limit !== undefined || query.offset !== undefined
    );
  }

  window<T>(items: readonly T[], offset = 0, limit?: number): T[] {
    return items.slice(offset, limit === undefined ? undefined : offset + limit);
  }

  group(values: readonly StoreValue[], query: StoreGroupQuery): StoreGroupResult {
    const byKey = new Map<string, { keys: unknown[]; docs: StoreValue[] }>();
    for (const doc of values) {
      const keys = query.groupBy.map((p) => {
        const v = this._valueAt(doc, p);
        return v === MISSING ? null : v;
      });
      const id = JSON.stringify(keys);
      const group = byKey.get(id) ?? { keys, docs: [] };
      group.docs.push(doc);
      byKey.set(id, group);
    }
    // Without groupBy, all records are one group, also none.
    if (query.groupBy.length === 0 && byKey.size === 0) {
      byKey.set('[]', { keys: [], docs: [] });
    }
    // A row per group, so the conditions and the order of records apply to it.
    const rows = [...byKey.values()].map(({ keys, docs }) => ({
      keys: Object.fromEntries(keys.map((k, i) => [`g${String(i)}`, k])),
      values: Object.fromEntries(query.values.map((v) => [v.as, this._value(docs, v)])),
    })) as StoreValue[];
    const orders: StoreOrder[] = (query.orderBy ?? []).map((o) => {
      const at = query.groupBy.indexOf(o.by);
      return { path: at === -1 ? `values.${o.by}` : `keys.g${String(at)}`, direction: o.direction };
    });
    // The group keys name a group, so they end the order: groups of equal order values would
    // come as their first records were met, which no store promises.
    if (this.hasGroupOrder(query)) {
      const named = new Set(orders.map((o) => o.path));
      orders.push(
        ...query.groupBy.flatMap((_p, i): StoreOrder[] =>
          named.has(`keys.g${String(i)}`) ? [] : [{ path: `keys.g${String(i)}`, direction: 'asc' }],
        ),
      );
    }
    const having: StoreCondition[] = (query.having ?? []).map((h) => ({
      path: `values.${h.as}`,
      op: h.op,
      ...(h.values === undefined ? {} : { values: h.values }),
    }));
    const found = rows
      .filter((r) => this.matches(r, having))
      .sort((a, b) => this.compare(a, b, orders));
    const groups: StoreGroup[] = this.window(found, query.offset, query.limit).map((r) => ({
      keys: query.groupBy.map((_p, i) => (r['keys'] as Record<string, unknown>)[`g${String(i)}`]),
      values: r['values'] as Record<string, number | null>,
    }));
    return { groups, total: found.length };
  }

  /** The value at a dotted path, or `MISSING`. */
  private _valueAt(doc: StoreValue, path: string): unknown {
    let current: unknown = doc;
    for (const segment of path.split('.')) {
      if (!isObject(current) || !Object.hasOwn(current, segment)) {
        return MISSING;
      }
      current = current[segment];
    }
    return current;
  }

  /** A value of a group: `count` of records (or of those with a value), else over numbers only. */
  private _value(docs: readonly StoreValue[], value: StoreGroupValue): number | null {
    const path = value.path;
    if (value.fn === 'count') {
      return path === undefined
        ? docs.length
        : docs.filter((d) => {
            const v = this._valueAt(d, path);
            return v !== MISSING && v !== null;
          }).length;
    }
    const numbers = docs
      .map((d) => (path === undefined ? MISSING : this._valueAt(d, path)))
      .filter((v): v is number => typeof v === 'number');
    if (numbers.length === 0) {
      return null;
    }
    const sum = numbers.reduce((a, b) => a + b, 0);
    switch (value.fn) {
      case 'sum':
        return sum;
      case 'avg':
        return sum / numbers.length;
      case 'min':
        return Math.min(...numbers);
      case 'max':
        return Math.max(...numbers);
    }
  }

  /** Whether a record matches a part of the conditions; the semantics of `StoreAny` and `StoreOr` too. */
  private _part(doc: StoreValue, part: StoreWhere): boolean {
    if ('or' in part) {
      return part.or.some((branch) => this.matches(doc, branch));
    }
    if (!('any' in part)) {
      return this._condition(doc, part);
    }
    const list = this._valueAt(doc, part.any);
    return (
      Array.isArray(list) &&
      list.some((item: unknown) => isObject(item) && this.matches(item, part.where))
    );
  }

  /** Whether a record matches a condition; the semantics of `StoreCondition`. */
  private _condition(doc: StoreValue, condition: StoreCondition): boolean {
    const x = this._valueAt(doc, condition.path);
    const values = condition.values ?? [];
    const v = values[0];
    if (condition.op === 'null') {
      return x === null;
    }
    if (condition.op === 'not-null') {
      return x !== MISSING && x !== null;
    }
    if (condition.op === 'undefined') {
      return x === MISSING;
    }
    if (condition.op === 'not-undefined') {
      return x !== MISSING;
    }
    if (x === MISSING || x === null) {
      return false;
    }
    const sameType = typeof x === typeof v;
    const str = typeof x === 'string' ? x : undefined;
    const arr = Array.isArray(x) ? (x as unknown[]) : undefined;
    switch (condition.op) {
      case 'true':
        return x === true;
      case 'false':
        return x === false;
      case 'empty-array':
        return arr?.length === 0;
      case 'not-empty-array':
        return arr !== undefined && arr.length > 0;
      case 'eq':
        return x === v;
      case 'not-eq':
        return x !== v;
      case 'gt':
        return sameType && (x as number) > (v as number);
      case 'gte':
        return sameType && (x as number) >= (v as number);
      case 'lt':
        return sameType && (x as number) < (v as number);
      case 'lte':
        return sameType && (x as number) <= (v as number);
      case 'between':
      case 'not-between': {
        const inside = (x as number) >= (v as number) && (x as number) <= (values[1] as number);
        return sameType && (condition.op === 'between' ? inside : !inside);
      }
      case 'starts':
        return str?.startsWith(v as string) === true;
      case 'not-starts':
        return str !== undefined && !str.startsWith(v as string);
      case 'ends':
        return str?.endsWith(v as string) === true;
      case 'not-ends':
        return str !== undefined && !str.endsWith(v as string);
      case 'contains':
        return str?.includes(v as string) === true;
      case 'not-contains':
        return str !== undefined && !str.includes(v as string);
      case 'matches':
        return str !== undefined && storeCheck.test(v as string, str);
      case 'not-matches':
        return str !== undefined && !storeCheck.test(v as string, str);
      case 'in':
        return values.includes(x as string);
      case 'not-in':
        return !values.includes(x as string);
      case 'includes':
        return arr !== undefined && values.every((i) => arr.includes(i));
      case 'not-includes':
        return arr !== undefined && !values.every((i) => arr.includes(i));
      case 'intersects':
        return arr !== undefined && values.some((i) => arr.includes(i));
      case 'not-intersects':
        return arr !== undefined && !values.some((i) => arr.includes(i));
      case 'exists':
        return isObject(x) && values.every((k) => Object.hasOwn(x, k as string));
      case 'not-exists':
        return isObject(x) && !values.every((k) => Object.hasOwn(x, k as string));
    }
  }

  /** The order of two values (or `MISSING`) in the collation: by rank, then numbers and strings. */
  private _order(x: unknown, y: unknown): number {
    const result = this._rank(x) - this._rank(y);
    if (result === 0 && (typeof x === 'number' || typeof x === 'string')) {
      return x < (y as typeof x) ? -1 : x > (y as typeof x) ? 1 : 0;
    }
    return result;
  }

  /** The collation rank of SQL++: missing, null, false, true, numbers, strings, arrays, objects. */
  private _rank(x: unknown): number {
    if (x === MISSING) return 0;
    if (x === null) return 1;
    if (x === false) return 2;
    if (x === true) return 3;
    if (typeof x === 'number') return 4;
    if (typeof x === 'string') return 5;
    return Array.isArray(x) ? 6 : 7;
  }
}

/** The query AST evaluated in JavaScript. */
export const storeMatcher: StoreMatcher = new StoreMatcherImpl();
