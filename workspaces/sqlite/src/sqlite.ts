import type { DatabaseSync } from 'node:sqlite';
import {
  storeCheck,
  type StoreAny,
  type StoreGroupValue,
  type StoreIndex,
  type StoreScalar,
} from '@leyyo/record';
import {
  SqlBuilder,
  SqlDialect,
  SqlRecordStore,
  SqlRecordStoreSetup,
  type SqlRecordStoreOptions,
  type SqlSelectNode,
  type SqlSession,
  sqlText,
} from '@leyyo/record-sql';
import { SqlSqlite } from '@leyyo/sql-sqlite';

// The JSON types of numbers, as `json_type` names them.
const NUMBER_TYPES = "('integer', 'real')";
// The rank of each JSON type in the keys of a path: the order of the types.
const RANK = { null: 1, false: 2, true: 3, number: 4, text: 5, array: 6, object: 7 } as const;
// What the definition of a current index of paths holds (`sqlite_master.sql`).
const CURRENT_INDEX = 'CASE json_type(';
// The function that matches a regular expression of `matches` in the process (`storeCheck.test`).
const MATCHES = 'leyyo_matches';
// A schema-qualified table: `"docs"."x"`.
const QUALIFIED = /^("[^"]+")\.("[^"]+")$/;

/** Whether the JSON element `e` equals the JSON element `v` of a value list: type and value. */
const sameElement = (e: string, v: string): string =>
  `((${e}.type = ${v}.type OR (${e}.type IN ${NUMBER_TYPES} AND ${v}.type IN ${NUMBER_TYPES})) ` +
  `AND ${e}.atom IS ${v}.atom)`;

/**
 * Conditions over a JSON text column. A path is the `->` of its quoted labels, the JSON text of
 * the value or NULL when it is missing; labels never step into arrays. Strings compare by code
 * point (SQLite's `BINARY` collation of UTF-8).
 * @see Unicode
 */
class SqliteBuilder extends SqlBuilder {
  path(path: string): string {
    return `(${this.root} -> '${sqlText.jsonPath(this.segments(path))}')`;
  }

  /** One row per present key, gathered by `json_group_object`; nested for an object. */
  protected project(nodes: readonly SqlSelectNode[]): string {
    if (nodes.length === 0) {
      return 'json_object()';
    }
    const rows = nodes.map((n) => {
      const x = this.path(n.path);
      const value =
        n.children.length === 0
          ? x
          : `CASE WHEN json_type(${x}) = 'object' THEN ${this.project(n.children)} ELSE ${x} END`;
      return `SELECT '${n.key}' AS k, ${value} AS v`;
    });
    return `(SELECT json_group_object(p.k, json(p.v)) FROM (${rows.join(' UNION ALL ')}) p WHERE p.v IS NOT NULL)`;
  }

  any(part: StoreAny): string {
    const list = this.path(part.any);
    const name = `v${String(this.variables++)}`;
    const outer = this.root;
    // A scalar element is SQL text, not JSON: only an object is read by the paths.
    this.root = `(CASE WHEN ${name}.type = 'object' THEN ${name}.value END)`;
    try {
      const inner = this.where(part.where);
      return this.when(
        `json_type(${list}) = 'array'`,
        `EXISTS (SELECT 1 FROM json_each(${list}) AS ${name} WHERE ${name}.type = 'object' AND ${inner})`,
      );
    } finally {
      this.root = outer;
    }
  }

  aggregate(value: StoreGroupValue): string {
    if (value.path === undefined) {
      return 'count(*)';
    }
    const x = this.path(value.path);
    if (value.fn === 'count') {
      return `count(CASE WHEN ${this.isValued(x)} THEN 1 END)`;
    }
    return `${value.fn}(CASE WHEN json_type(${x}) IN ${NUMBER_TYPES} THEN ${this._scalar(x)} END)`;
  }

  groupKey(path: string): string {
    return this.path(path);
  }

  /**
   * The rank of the JSON type (NULL when missing; null, false, true, numbers, strings, arrays,
   * objects), then the SQL value (a number, or text by code point; 0 where the rank says it all).
   * The two sort a path, an index holds them and `equals` and `ordered` compare them.
   */
  keys(path: string): readonly string[] {
    return this._keys(this.path(path));
  }

  protected isType(x: string, type: 'string' | 'number' | 'array' | 'object'): string {
    if (type === 'number') {
      return `json_type(${x}) IN ${NUMBER_TYPES}`;
    }
    return `json_type(${x}) = '${type === 'string' ? 'text' : type}'`;
  }

  protected isValued(x: string): string {
    return `${x} IS NOT NULL AND json_type(${x}) <> 'null'`;
  }

  protected isNull(x: string): string {
    return `${this._keys(x)[0] ?? ''} = ${String(RANK.null)}`;
  }

  protected isBoolean(x: string, isTrue: boolean): string {
    return `${this._keys(x)[0] ?? ''} = ${String(isTrue ? RANK.true : RANK.false)}`;
  }

  protected presence(x: string): string {
    return x;
  }

  protected hasElements(x: string): string {
    return `json_array_length(${x}) > 0`;
  }

  /**
   * Of the same JSON type, then the same SQL value (`1` and `1.0` are one number), over the keys
   * of the path, so an index of it is read.
   */
  protected equals(x: string, value: StoreScalar | undefined): string {
    const [rank = '', atom = ''] = this._keys(x);
    if (typeof value === 'string') {
      return `(${rank} = ${String(RANK.text)} AND ${atom} = ${this.textValue(value)})`;
    }
    if (typeof value === 'number') {
      return `(${rank} = ${String(RANK.number)} AND ${atom} = ${this.number(value)})`;
    }
    if (typeof value === 'boolean') {
      return this.isBoolean(x, value);
    }
    return this.isNull(x);
  }

  /** Over the keys of the path, as `equals`: the rank is the type test. */
  protected override ordered(x: string, op: string, value: StoreScalar | undefined): string {
    const [rank = '', atom = ''] = this._keys(x);
    return typeof value === 'number'
      ? `(${rank} = ${String(RANK.number)} AND ${atom} ${op} ${this.number(value)})`
      : `(${rank} = ${String(RANK.text)} AND ${atom} ${op} ${this.textValue(value)})`;
  }

  protected numberOf(x: string): string {
    return this._scalar(x);
  }

  protected textOf(x: string): string {
    return this._scalar(x);
  }

  protected textValue(value: unknown): string {
    return this.param(String(value));
  }

  protected starts(x: string, value: StoreScalar | undefined): string {
    return `substr(${this.textOf(x)}, 1, length(${this.textValue(value)})) = ${this.textValue(value)}`;
  }

  protected ends(x: string, value: StoreScalar | undefined): string {
    const t = this.textOf(x);
    return (
      `length(${t}) >= length(${this.textValue(value)}) AND ` +
      `substr(${t}, length(${t}) - length(${this.textValue(value)}) + 1) = ${this.textValue(value)}`
    );
  }

  protected contains(x: string, value: StoreScalar | undefined): string {
    return `instr(${this.textOf(x)}, ${this.textValue(value)}) > 0`;
  }

  /**
   * A `*` `?` pattern is a `GLOB` (case sensitive, unlike SQLite's `LIKE`), its special characters
   * in brackets; a `/.../` value is matched in the process by `storeCheck.test` (`leyyo_matches`),
   * the linear engine for what a caller may send: SQLite has no regular expressions of its own.
   */
  protected matches(x: string, value: StoreScalar | undefined): string {
    if (this.isRegex(value)) {
      return `${MATCHES}(${this.textValue(value)}, ${this.textOf(x)}) = 1`;
    }
    const glob = storeCheck.like(String(value), (c) => ('*?['.includes(c) ? `[${c}]` : c), {
      many: '*',
      one: '?',
    });
    return `${this.textOf(x)} GLOB ${this.textValue(glob)}`;
  }

  /** No element of the values is missing from the array. */
  protected containsAll(x: string, values: readonly StoreScalar[]): string {
    return (
      `NOT EXISTS (SELECT 1 FROM json_each(${this._json(values)}) v WHERE NOT EXISTS ` +
      `(SELECT 1 FROM json_each(${x}) e WHERE ${sameElement('e', 'v')}))`
    );
  }

  protected containsAny(x: string, values: readonly StoreScalar[]): string {
    return (
      `EXISTS (SELECT 1 FROM json_each(${x}) e, json_each(${this._json(values)}) v ` +
      `WHERE ${sameElement('e', 'v')})`
    );
  }

  protected hasKeys(x: string, keys: readonly string[]): string {
    return (
      `NOT EXISTS (SELECT 1 FROM json_each(${this._json(keys)}) k WHERE NOT EXISTS ` +
      `(SELECT 1 FROM json_each(${x}) e WHERE e.key = k.value))`
    );
  }

  /** The keys of the JSON at `x` (`keys`). */
  private _keys(x: string): readonly string[] {
    const rank =
      `(CASE json_type(${x}) WHEN 'null' THEN ${String(RANK.null)} WHEN 'false' THEN ${String(RANK.false)} ` +
      `WHEN 'true' THEN ${String(RANK.true)} WHEN 'integer' THEN ${String(RANK.number)} ` +
      `WHEN 'real' THEN ${String(RANK.number)} WHEN 'text' THEN ${String(RANK.text)} ` +
      `WHEN 'array' THEN ${String(RANK.array)} WHEN 'object' THEN ${String(RANK.object)} END)`;
    return [rank, `ifnull(${this._scalar(x)}, 0)`];
  }

  /** The SQL value of the JSON at `x`: text, a number, 1 or 0 for a boolean, NULL. */
  private _scalar(x: string): string {
    return `(${x} ->> '$')`;
  }

  /** A value as JSON text. */
  private _json(value: unknown): string {
    return this.param(JSON.stringify(value));
  }
}

/**
 * The SQL of SQLite 3.45 and later (the one of `node:sqlite`): JSON text in a `TEXT` column, `?n`
 * placeholders, expression indexes. One connection runs one statement at a time, so a transaction
 * holds the database for the process and reads need no row locks.
 */
class SqliteDialect extends SqlDialect {
  readonly hasUniqueIndexes = true;
  override readonly hasNamedPlaceholders = true;

  quote(name: string): string {
    return `"${name}"`;
  }

  /** Numbered, so a parameter's place in the text does not matter. */
  placeholder(position: number): string {
    return `?${String(position)}`;
  }

  /** `json(...)` checks the text and keeps it minified. */
  jsonParam(placeholder: string): string {
    return `json(${placeholder})`;
  }

  value(raw: unknown): Record<string, unknown> {
    return (typeof raw === 'string' ? JSON.parse(raw) : raw) as Record<string, unknown>;
  }

  /** The JSON text of the key, `null` when it is missing. */
  groupKey(raw: unknown): unknown {
    return typeof raw === 'string' ? JSON.parse(raw) : null;
  }

  builder(root: string, isInline = false): SqlBuilder {
    return new SqliteBuilder(this, root, isInline);
  }

  /** No row locks: the transaction holds the connection, and the file, until it ends. */
  locked(columns: string, table: string, where: string): string {
    return `SELECT ${columns} FROM ${table} d WHERE ${where}`;
  }

  override deleteWhere(table: string, where: string, from = ''): string {
    return `DELETE FROM ${table} AS d${from} WHERE ${where}`;
  }

  /** The time of the statement in milliseconds; the process's clock, for a local file. */
  override clock(): string {
    return "SELECT CAST(unixepoch('subsec') * 1000 AS INTEGER) AS t";
  }

  window(limit: number | undefined, offset: number | undefined): string {
    if (limit === undefined && offset === undefined) {
      return '';
    }
    // SQLite takes an OFFSET only after a LIMIT; -1 is no limit.
    return `LIMIT ${String(limit ?? -1)}${offset === undefined ? '' : ` OFFSET ${String(offset)}`}`;
  }

  order(expression: string, direction: 'asc' | 'desc'): string {
    // SQLite sorts NULL first in ASC and last in DESC already.
    return `${expression} ${direction === 'asc' ? 'ASC' : 'DESC'}`;
  }

  createTable(table: string): readonly string[] {
    return [
      `CREATE TABLE IF NOT EXISTS ${table} ("key" TEXT NOT NULL PRIMARY KEY, ` +
        '"value" TEXT NOT NULL, "cas" TEXT NOT NULL) WITHOUT ROWID',
    ];
  }

  /** The table and its indexes in `sqlite_master` of the schema (an attached database). */
  override schemaQuery(_table: string, name: string, schema: string | undefined): string {
    const master = schema === undefined ? 'sqlite_master' : `"${schema}".sqlite_master`;
    return (
      `SELECT 'table' AS kind, name AS name, NULL AS detail FROM ${master} WHERE type = 'table' AND name = '${name}' ` +
      `UNION ALL SELECT 'index', name, sql FROM ${master} WHERE type = 'index' AND tbl_name = '${name}'`
    );
  }

  /**
   * An expression index on the keys of the paths (`SqliteBuilder.keys`: the rank of the type and
   * the value, so `1` and `"1"` stay apart), unique when asked, partial with the conditions as
   * literals. A record missing a field of a unique index has a NULL rank there, which never
   * conflicts. The tables are `WITHOUT ROWID`, so every index ends with the key by itself.
   * SQLite indexes no elements of a list; the conditions read them with `json_each`.
   */
  createIndex(table: string, index: StoreIndex): readonly string[] {
    if (index.isList === true) {
      return [];
    }
    const sql = new SqliteBuilder(this, '"value"', true);
    const fields = index.fields.flatMap((f) => sql.keys(f)).join(', ');
    const where = sql.where(index.where ?? []);
    // The schema goes on the index's name; the table of an index is never qualified.
    const qualified = QUALIFIED.exec(table);
    const name = qualified === null ? `"${index.name}"` : `${qualified[1] ?? ''}."${index.name}"`;
    const on = qualified === null ? table : (qualified[2] ?? table);
    return [
      `CREATE ${index.unique === true ? 'UNIQUE ' : ''}INDEX IF NOT EXISTS ${name} ON ${on} (${fields})` +
        (where === this.isTrue ? '' : ` WHERE ${where}`),
    ];
  }

  /**
   * SQLite keeps the statement that made an index (`sqlite_master.sql`), so a current index of
   * paths is one whose statement is what `createIndex` writes now, from its columns on: the keys of
   * its fields in their order, its conditions, and `UNIQUE` as declared. An older one indexed the
   * JSON text of the paths; one of another field list or other conditions has another text. The
   * primary key's own index has no text, and a list has no index here.
   */
  override isCurrentIndex(index: StoreIndex, detail: unknown): boolean {
    const [current] = this.createIndex('"t"', index);
    if (typeof detail !== 'string' || current === undefined) {
      return true;
    }
    const body = (statement: string): string => statement.slice(statement.indexOf(' ('));
    return (
      detail.includes(CURRENT_INDEX) &&
      body(detail) === body(current) &&
      detail.startsWith('CREATE UNIQUE ') === (index.unique === true)
    );
  }

  /** SQLite names the index of a taken key only for an index of expressions; never the key. */
  isPrimaryKey(constraint: string): boolean {
    return constraint.startsWith('sqlite_autoindex_');
  }
}

/** The setup of `SqliteRecordStore`: `.database(...)`, `.schema(...)`, `.attach()`. */
export class SqliteRecordStoreSetup extends SqlRecordStoreSetup<SqliteRecordStore, SqlSqlite> {}

/**
 * A record store on SQLite, over a database of `@leyyo/sql-sqlite` (a file, or `:memory:`):
 * `SqliteRecordStore.create().database('main').attach()`. A collection is a table
 * `(key TEXT PRIMARY KEY, value TEXT, cas TEXT)` of the database, or of the attached database
 * given as `.schema(...)`; the value is JSON text, read with SQLite's JSON functions.
 */
export class SqliteRecordStore extends SqlRecordStore<SqlSqlite> {
  readonly dialect: SqlDialect = new SqliteDialect();
  /** The connections `leyyo_matches` is registered on. */
  private readonly _prepared = new WeakSet<DatabaseSync>();

  /** The setup of a SQLite record store. */
  static create(name?: string): SqliteRecordStoreSetup {
    return new SqliteRecordStoreSetup(name, (o, n) => new SqliteRecordStore(n, o));
  }

  protected constructor(
    name: string | undefined,
    options: Readonly<Partial<SqlRecordStoreOptions<SqlSqlite>>>,
  ) {
    super('sqlite', name, options, SqlSqlite);
  }

  /** The statements of the pool, on a connection that knows `leyyo_matches`. */
  override session(): SqlSession {
    const outer = super.session();
    return {
      run: async (sql, params) => {
        this._prepare();
        return outer.run(sql, params);
      },
    };
  }

  /**
   * Stays in the open transaction: SQLite's one connection is held by it, and work outside would
   * wait for its end forever. No other writer runs meanwhile, so a counter blocks nobody; its
   * number is taken back with the records of a rollback.
   */
  override outsideTransaction<T>(work: () => Promise<T>): Promise<T> {
    return work();
  }

  /**
   * Runs the work in a transaction of `@leyyo/sql-sqlite`, which holds the connection until it
   * ends: the other statements of the process wait for it. Inside a transaction of the same
   * database (`sqls`' `transaction`), the work joins it.
   */
  override async inTransaction<T>(work: (session: SqlSession) => Promise<T>): Promise<T> {
    this._prepare();
    // The one connection is held until the end: what the work calls joins, or it would wait for itself.
    return this.native.transaction((tx) => work(this.sessionOf(tx)));
  }

  /**
   * Registers `leyyo_matches` once on the open connection. A closed one is left alone: the
   * statement then fails as unavailable, or opens it on use and registers it with the next one.
   */
  private _prepare(): void {
    const database = this.native;
    if (!database.isConnected) {
      return;
    }
    const native = database.native;
    if (this._prepared.has(native)) {
      return;
    }
    native.function(MATCHES, { deterministic: true }, (value, text) =>
      typeof value === 'string' && typeof text === 'string'
        ? Number(storeCheck.test(value, text))
        : null,
    );
    this._prepared.add(native);
  }
}
