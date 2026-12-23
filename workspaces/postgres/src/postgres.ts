import type { BaseError } from '@leyyo/core';
import type { StoreAny, StoreGroupValue, StoreIndex, StoreScalar, StoreWhere } from '@leyyo/record';
import {
  SqlBuilder,
  SqlDialect,
  type SqlClaimParts,
  SqlRecordStore,
  SqlRecordStoreSetup,
  type SqlRecordStoreOptions,
  type SqlSelectNode,
  type SqlSession,
  sqlText,
} from '@leyyo/record-sql';
import { SqlDatabaseError } from '@leyyo/sql';
import { SqlPostgres } from '@leyyo/sql-postgres';

/** The pg pool of a PostgreSQL database. */
type PgPool = SqlPostgres['native'];

/** A pg client taken from the pool: the promise form of `Pool.connect`. */
type PgClient = PgPool['connect'] extends { (): Promise<infer C>; (callback: never): void }
  ? C
  : never;

// duplicate_table (an index too), duplicate_object (the row type of a table), duplicate_schema.
const TAKEN: readonly unknown[] = ['42P07', '42710', '42P06'];
const UNIQUE_VIOLATION = '23505';

/**
 * Conditions over a `jsonb` column. Paths are `#>` paths, which never step into arrays; strings
 * compare by code point (`COLLATE "C"`).
 * @see Unicode
 */
class PostgresBuilder extends SqlBuilder {
  path(path: string): string {
    return `(${this.root} #> '{${this.segments(path).join(',')}}')`;
  }

  /** `'{}'::jsonb || ...`: one `jsonb_build_object` per present key, nested for an object. */
  protected project(nodes: readonly SqlSelectNode[]): string {
    const parts = nodes.map((n) => {
      const x = this.path(n.path);
      const whole = `jsonb_build_object('${n.key}', ${x})`;
      const object =
        n.children.length === 0
          ? ''
          : `WHEN jsonb_typeof(${x}) = 'object' THEN jsonb_build_object('${n.key}', ${this.project(n.children)}) `;
      return `CASE WHEN ${x} IS NULL THEN '{}'::jsonb ${object}ELSE ${whole} END`;
    });
    return `('{}'::jsonb${parts.map((p) => ` || ${p}`).join('')})`;
  }

  any(part: StoreAny): string {
    const list = this.path(part.any);
    const name = `v${String(this.variables++)}`;
    const outer = this.root;
    this.root = `${name}.e`;
    try {
      const inner = this.where(part.where);
      return (
        `CASE WHEN jsonb_typeof(${list}) = 'array' THEN EXISTS (SELECT 1 FROM ` +
        `jsonb_array_elements(${list}) AS ${name}(e) WHERE jsonb_typeof(${name}.e) = 'object' ` +
        `AND ${inner}) ELSE false END`
      );
    } finally {
      this.root = outer;
    }
  }

  aggregate(value: StoreGroupValue): string {
    if (value.path === undefined) {
      return 'count(*)::float8';
    }
    const x = this.path(value.path);
    if (value.fn === 'count') {
      return `count(CASE WHEN ${x} IS NOT NULL AND jsonb_typeof(${x}) <> 'null' THEN 1 END)::float8`;
    }
    return `${value.fn}(CASE WHEN jsonb_typeof(${x}) = 'number' THEN (${x})::numeric END)::float8`;
  }

  groupKey(path: string): string {
    return this.path(path);
  }

  /**
   * The `jsonb` value itself: PostgreSQL sorts and compares `jsonb` in a B-tree, so one expression
   * is the key of the index, of the order and of `=` (`equals`, `oneOf`) and of the number ranges
   * (`ordered`).
   */
  keys(path: string): readonly string[] {
    return [this.path(path)];
  }

  protected isType(x: string, type: 'string' | 'number' | 'array' | 'object'): string {
    return `jsonb_typeof(${x}) = '${type}'`;
  }

  protected isValued(x: string): string {
    return `${x} IS NOT NULL AND jsonb_typeof(${x}) <> 'null'`;
  }

  protected isNull(x: string): string {
    return `${x} = 'null'::jsonb`;
  }

  protected isBoolean(x: string, isTrue: boolean): string {
    return `${x} = '${String(isTrue)}'::jsonb`;
  }

  protected presence(x: string): string {
    return x;
  }

  protected hasElements(x: string): string {
    return `jsonb_array_length(${x}) > 0`;
  }

  protected equals(x: string, value: StoreScalar | undefined): string {
    return `${x} = ${this._json(value)}`;
  }

  /** `= ANY` of a `jsonb[]`, one parameter for the list. */
  protected override oneOf(x: string, values: readonly StoreScalar[]): string {
    const list = this.isInline
      ? `ARRAY[${values.map((v) => this._json(v)).join(', ')}]::jsonb[]`
      : this.param(
          values.map((v) => JSON.stringify(v)),
          (p) => `${p}::jsonb[]`,
        );
    return `${x} = ANY(${list})`;
  }

  /**
   * A number range compares the `jsonb` values (numbers compare as numbers there), which is what a
   * B-tree index of the path holds; the type test keeps the other types out, wherever `jsonb`
   * sorts them. A string range stays a comparison of the text by code point (`COLLATE "C"`):
   * `jsonb` compares strings by the collation of the database, so no index of the value serves it.
   */
  protected override ordered(x: string, op: string, value: StoreScalar | undefined): string {
    return typeof value === 'number'
      ? `(${x} ${op} ${this._json(value)} AND ${this.isType(x, 'number')})`
      : super.ordered(x, op, value);
  }

  /** Two `jsonb` comparisons for numbers, as `ordered`. */
  protected override between(
    x: string,
    not: '' | 'NOT ',
    low: StoreScalar | undefined,
    high: StoreScalar | undefined,
  ): string {
    if (typeof low !== 'number') {
      return super.between(x, not, low, high);
    }
    const inside = `${x} >= ${this._json(low)} AND ${x} <= ${this._json(high)}`;
    return not === ''
      ? `(${inside} AND ${this.isType(x, 'number')})`
      : `(NOT (${inside}) AND ${this.isType(x, 'number')})`;
  }

  protected numberOf(x: string): string {
    return `(${x})::numeric`;
  }

  protected textOf(x: string): string {
    return `${this._scalar(x)} COLLATE "C"`;
  }

  protected textValue(value: unknown): string {
    return this.param(String(value), (p) => `${p}::text`);
  }

  protected starts(x: string, value: StoreScalar | undefined): string {
    return `starts_with(${this._scalar(x)}, ${this.textValue(value)})`;
  }

  protected ends(x: string, value: StoreScalar | undefined): string {
    const text = this.textValue(value);
    return `right(${this._scalar(x)}, char_length(${text})) = ${text}`;
  }

  protected contains(x: string, value: StoreScalar | undefined): string {
    return `strpos(${this._scalar(x)}, ${this.textValue(value)}) > 0`;
  }

  /** A `/.../` value is a regular expression; a `*` `?` pattern is a LIKE, its wildcards escaped. */
  protected matches(x: string, value: StoreScalar | undefined): string {
    return this.isRegex(value)
      ? `${this._scalar(x)} ~ ${this.textValue(this.pattern(value))}`
      : `${this._scalar(x)} COLLATE "C" LIKE ${this.textValue(this.like(value, (v: string) => sqlText.likeEscaped(v)))} ESCAPE '\\'`;
  }

  protected containsAll(x: string, values: readonly StoreScalar[]): string {
    return `${x} @> ${this._json(values)}`;
  }

  /** One containment per value, joined with OR, so a GIN index of the list serves each. */
  protected containsAny(x: string, values: readonly StoreScalar[]): string {
    return values.length === 0
      ? 'false'
      : `(${values.map((v) => `${x} @> ${this._json([v])}`).join(' OR ')})`;
  }

  /** Containing an element holds only for an array, so no CASE hides it from a GIN index. */
  protected override includes(x: string, values: readonly StoreScalar[]): string {
    return values.length === 0 ? super.includes(x, values) : this.containsAll(x, values);
  }

  /** Unguarded, as `includes`, so a GIN index of the list serves it. */
  protected override intersects(x: string, values: readonly StoreScalar[]): string {
    return this.containsAny(x, values);
  }

  protected hasKeys(x: string, keys: readonly string[]): string {
    return this.isInline
      ? `${x} ?& ARRAY[${keys.map((k) => this.textValue(k)).join(', ')}]::text[]`
      : `${x} ?& ${this.param(keys, (p) => `${p}::text[]`)}`;
  }

  protected override literal(value: unknown): string {
    return `'${String(value).replaceAll("'", "''")}'`;
  }

  /** The scalar at `x` as text. */
  private _scalar(x: string): string {
    return `(${x} #>> '{}')`;
  }

  /** A value as a `jsonb` parameter. */
  private _json(value: unknown): string {
    return this.param(JSON.stringify(value), (p) => `${p}::jsonb`);
  }
}

/** The SQL of PostgreSQL: a `jsonb` column, `$n` placeholders, `FOR UPDATE`, partial indexes. */
class PostgresDialect extends SqlDialect {
  readonly hasUniqueIndexes = true;
  override readonly hasNamedPlaceholders = true;

  quote(name: string): string {
    return `"${name}"`;
  }

  placeholder(position: number): string {
    return `$${String(position)}`;
  }

  jsonParam(placeholder: string): string {
    return `${placeholder}::jsonb`;
  }

  override numberParam(placeholder: string): string {
    return `${placeholder}::numeric`;
  }

  value(raw: unknown): Record<string, unknown> {
    return raw as Record<string, unknown>;
  }

  groupKey(raw: unknown): unknown {
    return raw ?? null;
  }

  builder(root: string, isInline = false): SqlBuilder {
    return new PostgresBuilder(this, root, isInline);
  }

  locked(columns: string, table: string, where: string): string {
    return `SELECT ${columns} FROM ${table} d WHERE ${where} FOR UPDATE`;
  }

  override claimable(p: SqlClaimParts): string {
    return `SELECT ${p.columns} FROM ${p.table} d${p.from} WHERE ${p.where} ORDER BY ${p.order} LIMIT ${String(p.limit)} FOR UPDATE OF d SKIP LOCKED`;
  }

  /** `clock_timestamp()`: the time of the call, not of the transaction's start. */
  override clock(): string {
    return 'SELECT CAST(EXTRACT(EPOCH FROM clock_timestamp()) * 1000 AS bigint) AS t';
  }

  window(limit: number | undefined, offset: number | undefined): string {
    return [
      limit === undefined ? '' : `LIMIT ${String(limit)}`,
      offset === undefined ? '' : `OFFSET ${String(offset)}`,
    ]
      .filter((p) => p !== '')
      .join(' ');
  }

  order(expression: string, direction: 'asc' | 'desc'): string {
    return direction === 'asc' ? `${expression} ASC NULLS FIRST` : `${expression} DESC NULLS LAST`;
  }

  /** The schema of `.schema(...)`, made with the first table that needs it (entity-634). */
  override createSchema(schema: string): readonly string[] {
    return [`CREATE SCHEMA IF NOT EXISTS ${this.quote(schema)}`];
  }

  createTable(table: string, name: string): readonly string[] {
    return [
      `CREATE TABLE IF NOT EXISTS ${table} (key text NOT NULL, value jsonb NOT NULL, ` +
        `cas text NOT NULL, CONSTRAINT "${name}_pkey" PRIMARY KEY (key))`,
    ];
  }

  /** The table in `pg_class` and its indexes in `pg_index`, in the schema or `current_schema()`. */
  override schemaQuery(_table: string, name: string, schema: string | undefined): string {
    const ns = schema === undefined ? 'current_schema()' : `'${schema}'`;
    return (
      "SELECT 'table' AS kind, c.relname AS name, NULL AS detail FROM pg_catalog.pg_class c " +
      'JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace ' +
      `WHERE n.nspname = ${ns} AND c.relname = '${name}' AND c.relkind IN ('r', 'p') ` +
      "UNION ALL SELECT 'index', i.relname, pg_catalog.pg_get_indexdef(x.indexrelid) " +
      'FROM pg_catalog.pg_index x ' +
      'JOIN pg_catalog.pg_class t ON t.oid = x.indrelid ' +
      'JOIN pg_catalog.pg_class i ON i.oid = x.indexrelid ' +
      'JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace ' +
      `WHERE n.nspname = ${ns} AND t.relname = '${name}'`
    );
  }

  /**
   * An expression index on the keys of the paths (`PostgresBuilder.keys`), each `ASC NULLS FIRST`
   * as an ascending order writes it (a missing value first), unique when asked; the conditions of
   * a partial index are written as literals. A record missing a field of a unique index has NULL
   * there, which never conflicts. An index that is not unique ends with the `key` column:
   * PostgreSQL keeps no primary key in an index, and a paged find orders by `paths, key`.
   */
  createIndex(table: string, index: StoreIndex): readonly string[] {
    const sql = new PostgresBuilder(this, '"value"', true);
    if (index.isList === true) {
      // GIN over the elements; `@>` (what intersects and includes run) uses it.
      return [
        `CREATE INDEX IF NOT EXISTS "${index.name}" ON ${table} USING GIN ((${sql.path(index.fields[0] ?? '')}) jsonb_path_ops)`,
      ];
    }
    const fields = [
      ...index.fields.flatMap((f) => sql.keys(f)).map((k) => this.order(`(${k})`, 'asc')),
      ...(index.unique === true ? [] : [this.quote('key')]),
    ].join(', ');
    const where = sql.where(index.where ?? []);
    return [
      `CREATE ${index.unique === true ? 'UNIQUE ' : ''}INDEX IF NOT EXISTS "${index.name}" ON ${table} (${fields})` +
        (where === this.isTrue ? '' : ` WHERE ${where}`),
    ];
  }

  /**
   * `pg_get_indexdef` of a current index of paths: `NULLS FIRST` on its fields (an older one sorted
   * missing values last and had no key at its end), the paths of the fields in their order, the
   * key column at the end of one that is not unique, `UNIQUE` as declared, and a `WHERE` that
   * names the paths of the declared conditions (the values of the conditions are not compared:
   * PostgreSQL rewrites them). The GIN index of a list is told by its one path.
   */
  override isCurrentIndex(index: StoreIndex, detail: unknown): boolean {
    const text = String(detail);
    const at = text.indexOf(' WHERE ');
    const columns = at === -1 ? text : text.slice(0, at);
    const fields = index.fields.map((f) => f.split('.').join(','));
    const same = (a: readonly string[], b: readonly string[]): boolean =>
      a.length === b.length && a.every((v, i) => v === b[i]);
    if (index.isList === true) {
      return same(this._paths(columns), fields.slice(0, 1));
    }
    const isUnique = index.unique === true;
    const conditions = [...new Set(this._wherePaths(index.where ?? []))].sort();
    return (
      text.includes(' NULLS FIRST') &&
      same(this._paths(columns), fields) &&
      text.startsWith('CREATE UNIQUE ') === isUnique &&
      columns.trimEnd().endsWith(', key)') === !isUnique &&
      same(at === -1 ? [] : [...new Set(this._paths(text.slice(at)))].sort(), conditions)
    );
  }

  /** The paths a part of an index definition reads, as `#>` writes them: `meta,a`. */
  private _paths(definition: string): string[] {
    return [...definition.matchAll(/#> '\{([^}]*)\}'/g)].map((m) => m[1] ?? '');
  }

  /** The paths the conditions of an index read, as `#>` writes them; those of an `any` and an `or` too. */
  private _wherePaths(where: readonly StoreWhere[]): string[] {
    return where.flatMap((part) => {
      if ('or' in part) {
        return part.or.flatMap((branch) => this._wherePaths(branch));
      }
      const path = ('any' in part ? part.any : part.path).split('.').join(',');
      return 'any' in part ? [path, ...this._wherePaths(part.where)] : [path];
    });
  }

  /**
   * `IF NOT EXISTS` does not see a creation that is still running, so the later one waits and then
   * fails: on a unique index of the catalog (23505 in `pg_catalog`), or because the name is taken.
   * A 23505 of the table itself (a unique index over records that break it) is no race.
   */
  override isCreateRace(error: BaseError): boolean {
    return error.$causes.some((cause) => {
      const { code, schema } = cause as { code?: unknown; schema?: unknown };
      return TAKEN.includes(code) || (code === UNIQUE_VIOLATION && schema === 'pg_catalog');
    });
  }

  isPrimaryKey(constraint: string): boolean {
    return constraint.endsWith('_pkey');
  }
}

/** The setup of `PostgresRecordStore`: `.database(...)`, `.schema(...)`, `.attach()`. */
export class PostgresRecordStoreSetup extends SqlRecordStoreSetup<
  PostgresRecordStore,
  SqlPostgres
> {}

/**
 * A record store on PostgreSQL, over a database of `@leyyo/sql-postgres`:
 * `PostgresRecordStore.create().database('main').schema('sales').attach()`. A collection is a
 * table `(key text PRIMARY KEY, value jsonb, cas text)` of the schema (`public` when left out).
 */
export class PostgresRecordStore extends SqlRecordStore<SqlPostgres> {
  readonly dialect: SqlDialect = new PostgresDialect();

  /** The setup of a PostgreSQL record store. */
  static create(name?: string): PostgresRecordStoreSetup {
    return new PostgresRecordStoreSetup(name, (o, n) => new PostgresRecordStore(n, o));
  }

  protected constructor(
    name: string | undefined,
    options: Readonly<Partial<SqlRecordStoreOptions<SqlPostgres>>>,
  ) {
    super('postgres', name, options, SqlPostgres);
  }

  /**
   * Runs the work on one pg client between BEGIN and COMMIT, or ROLLBACK when it throws. A
   * transaction that failed on the server answers COMMIT with ROLLBACK: that is an error
   * (`SqlDatabaseError`), never a silent success.
   */
  async inTransaction<T>(work: (session: SqlSession) => Promise<T>): Promise<T> {
    const client: PgClient = await this.native.native.connect();
    return this.stepTransaction(
      {
        run: async (sql, params) => {
          const result = await client.query(sql, [...params]);
          return {
            rows: result.rows as Record<string, unknown>[],
            affected: result.command === 'SELECT' ? 0 : (result.rowCount ?? 0),
          };
        },
        begin: async () => {
          await client.query('BEGIN');
        },
        commit: async () => {
          const commit = await client.query('COMMIT');
          if (commit.command !== 'COMMIT') {
            // The server rolled back (an error of the transaction was caught and the work went on).
            throw new SqlDatabaseError({
              connection: this.native.name,
              driver: this.native.tech,
              op: 'commit',
              command: commit.command,
            });
          }
        },
        rollback: async () => {
          await client.query('ROLLBACK');
        },
        // A client that cannot roll back is not given back to the pool.
        release: (isBroken) => {
          client.release(isBroken);
        },
      },
      work,
    );
  }
}
