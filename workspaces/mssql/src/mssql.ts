import type { BaseError } from '@leyyo/core';
import type {
  StoreAny,
  StoreCondition,
  StoreGroupValue,
  StoreIndex,
  StoreScalar,
} from '@leyyo/record';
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
import { SqlMssql } from '@leyyo/sql-mssql';

// The `type` of an OPENJSON row.
const TYPE = { null: 0, string: 1, number: 2, boolean: 3, array: 4, object: 5 } as const;
/**
 * The collation that compares strings by code point.
 * @see Unicode
 */
const BINARY = 'Latin1_General_100_BIN2_UTF8';
// The rank of each JSON type in the keys of a path: the order of the types.
const RANK = { null: 1, false: 2, true: 3, number: 4, string: 5, array: 6, object: 7 } as const;
// The longest text of a path in an index, in characters (UTF-16 units): three fields (each a rank,
// a number and this text) fit the 1700 bytes of an index key.
const INDEX_CHARS = 250;
// The number key of a value that is no number.
const NO_NUMBER = '0E0';
// The suffixes of the computed columns of a field of an index: its rank, its number, its text.
const KEY_SUFFIXES = ['r', 'n', 't'] as const;
// The comparison of each operator that the keys of a path answer.
const KEYED: Readonly<Record<string, string>> = { eq: '=', gt: '>', gte: '>=', lt: '<', lte: '<=' };

// An object, an index, a column of the name exists already.
const TAKEN: readonly unknown[] = [2714, 1913, 2705];

/** A scope of `any`: the joins its paths need, by path. */
type Scope = Map<string, string>;

/**
 * Conditions over a `json` column. SQL Server has no function that gives the type of a JSON value,
 * so each path is joined once with `OUTER APPLY OPENJSON(parent)` on its last segment: its `t`
 * is the type (missing: NULL), its `v` the value as text (objects and arrays as JSON). Paths never
 * step into arrays: their keys are indexes, never the names of a path.
 *
 * No index reads a join of `OPENJSON`, so the orders, and the equalities and ranges of numbers,
 * booleans, null and short strings on the record itself, are written over the keys of the path
 * instead (`keys`): scalar expressions of `JSON_QUERY` and `JSON_VALUE`, which the computed
 * columns of an index hold (`MssqlDialect.createIndex`) and SQL Server matches by their text.
 */
class MssqlBuilder extends SqlBuilder {
  private readonly _scopes: { readonly root: string; readonly joins: Scope }[] = [];
  private _joins = 0;

  constructor(dialect: SqlDialect, root: string, isInline = false) {
    super(dialect, root, isInline);
    this._scopes.push({ root, joins: new Map() });
  }

  /** The alias of the join of a path, `j0`; its columns are `t` and `v`. */
  path(path: string): string {
    const scope = this._scopes[this._scopes.length - 1];
    if (scope === undefined) {
      return 'NULL';
    }
    const found = scope.joins.get(path);
    if (found !== undefined) {
      return found;
    }
    const alias = `j${String(this._joins++)}`;
    scope.joins.set(path, alias);
    return alias;
  }

  override from(): string {
    return this._from(this._scopes[0]);
  }

  any(part: StoreAny): string {
    const list = this.path(part.any);
    const name = `v${String(this.variables++)}`;
    const scope = { root: `${name}.[value]`, joins: new Map<string, string>() };
    this._scopes.push(scope);
    try {
      const inner = this.where(part.where);
      return (
        `(${list}.t = ${String(TYPE.array)} AND EXISTS (SELECT 1 FROM OPENJSON(${list}.v) ${name}` +
        `${this._from(scope)} WHERE ${name}.[type] = ${String(TYPE.object)} AND ${inner}))`
      );
    } finally {
      this._scopes.pop();
    }
  }

  aggregate(value: StoreGroupValue): string {
    if (value.path === undefined) {
      return 'CAST(COUNT(*) AS float)';
    }
    const x = this.path(value.path);
    if (value.fn === 'count') {
      return `CAST(COUNT(CASE WHEN ${x}.t IS NOT NULL AND ${x}.t <> 0 THEN 1 END) AS float)`;
    }
    return `${value.fn.toUpperCase()}(CASE WHEN ${x}.t = ${String(TYPE.number)} THEN TRY_CAST(${x}.v AS float) END)`;
  }

  /**
   * The object as JSON text: `{`, a `,"key":value` per present key (the value as JSON text, an
   * object nested), the first comma cut, `}`. SQL Server has no function that builds JSON of a
   * value of any type.
   */
  protected project(nodes: readonly SqlSelectNode[]): string {
    const parts = nodes.map((n) => {
      const x = this.path(n.path);
      const whole = `CONCAT(N',"${n.key}":', ${this.groupKey(n.path)})`;
      const object =
        n.children.length === 0
          ? ''
          : `WHEN ${x}.t = ${String(TYPE.object)} THEN CONCAT(N',"${n.key}":', ${this.project(n.children)}) `;
      return `CASE WHEN ${x}.t IS NULL THEN N'' ${object}ELSE ${whole} END`;
    });
    return `CONCAT(N'{', STUFF(CONCAT(${[...parts, "N''", "N''"].join(', ')}), 1, 1, N''), N'}')`;
  }

  /** The value as JSON text, read back with `JSON.parse`; NULL when missing. */
  groupKey(path: string): string {
    const x = this.path(path);
    return (
      `CASE WHEN ${x}.t = ${String(TYPE.string)} THEN '"' + STRING_ESCAPE(${x}.v, 'json') + '"' ` +
      `WHEN ${x}.t = ${String(TYPE.null)} THEN 'null' ELSE ${x}.v END`
    );
  }

  /**
   * The rank of the JSON type (NULL when missing; null, false, true, numbers, strings, arrays,
   * objects), the number (0 for another type) and the text (the first 250 characters of a string
   * by code point; empty for another type), each without a join: the first character of the value
   * in an array wrapper tells its type. A string is sorted by its first 250 characters.
   */
  keys(path: string): readonly string[] {
    return this.keysAt(this._scopes[this._scopes.length - 1]?.root ?? this.root, path);
  }

  /** The keys of a path of any JSON: the record's (`keys`), or a value's (`valueKeys`). */
  protected override keysAt(root: string, path: string): readonly string[] {
    const at = sqlText.jsonPath(this.segments(path));
    const first = `SUBSTRING(CAST(JSON_QUERY(${root}, '${at}' WITH ARRAY WRAPPER) AS nvarchar(max)), 2, 1)`;
    const value = `JSON_VALUE(${root}, '${at}' RETURNING nvarchar(max))`;
    const rank =
      `CASE WHEN ${first} = N'"' THEN ${String(RANK.string)} WHEN ${first} = N'{' THEN ${String(RANK.object)} ` +
      `WHEN ${first} = N'[' THEN ${String(RANK.array)} WHEN ${first} = N't' THEN ${String(RANK.true)} ` +
      `WHEN ${first} = N'f' THEN ${String(RANK.false)} WHEN ${first} = N'n' THEN ${String(RANK.null)} ` +
      `WHEN ${first} IS NOT NULL THEN ${String(RANK.number)} END`;
    const number = `CASE WHEN ${first} LIKE N'[-0-9]' THEN TRY_CAST(${value} AS float) ELSE 0 END`;
    const text =
      `CAST(CASE WHEN ${first} = N'"' THEN ${value} ELSE N'' END AS nvarchar(${String(INDEX_CHARS)})) ` +
      `COLLATE ${BINARY}`;
    return [rank, number, text];
  }

  /** Over the keys of the path where they answer the condition (`_keyed`), else over its join. */
  override condition(condition: StoreCondition): string {
    return this._keyed(condition) ?? super.condition(condition);
  }

  /**
   * A condition on the record itself over the keys of its path, which an index of the path
   * answers: `eq`, `in`, the ranges and `between` of numbers and of strings shorter than the text
   * key (a longer one is cut there, so it is compared over the join), `true`, `false` and `null`.
   * `undefined` for every other condition, and inside an `any`, whose elements are in no index.
   */
  private _keyed(condition: StoreCondition): string | undefined {
    if (this._scopes.length !== 1 || this.isInline) {
      return undefined;
    }
    const values = condition.values ?? [];
    const isKeyed = (v: StoreScalar | undefined): boolean =>
      typeof v === 'number' || (typeof v === 'string' && v.length < INDEX_CHARS);
    const [rank = '', number = '', text = ''] = this.keys(condition.path);
    const one = (op: string, value: StoreScalar | undefined): string => {
      if (typeof value === 'number') {
        return `(${rank} = ${String(RANK.number)} AND ${number} ${op} ${this.numberValue(value)})`;
      }
      if (typeof value === 'boolean') {
        return `${rank} = ${String(value ? RANK.true : RANK.false)}`;
      }
      const start = this.param(
        String(value),
        (p) => `CAST(${p} AS nvarchar(${String(INDEX_CHARS)}))`,
      );
      return `(${rank} = ${String(RANK.string)} AND ${number} = ${NO_NUMBER} AND ${text} ${op} ${start})`;
    };
    const [first, second] = values;
    const { op } = condition;
    if (op === 'null') {
      return `${rank} = ${String(RANK.null)}`;
    }
    if (op === 'true' || op === 'false') {
      return one('=', op === 'true');
    }
    if (op === 'eq') {
      return isKeyed(first) || typeof first === 'boolean' ? one('=', first) : undefined;
    }
    if (op === 'in') {
      return values.length > 0 && values.every((v) => isKeyed(v) || typeof v === 'boolean')
        ? `(${values.map((v) => one('=', v)).join(' OR ')})`
        : undefined;
    }
    if (op === 'between') {
      return isKeyed(first) && isKeyed(second) && typeof first === typeof second
        ? `(${one('>=', first)} AND ${one('<=', second)})`
        : undefined;
    }
    const compare = KEYED[op];
    return compare !== undefined && compare !== '=' && isKeyed(first)
      ? one(compare, first)
      : undefined;
  }

  /** SQL Server has no boolean values, so no `CASE` yields a condition: a guard is an AND. */
  protected override guard(test: string, then: string): string {
    return `(${test} AND ${then})`;
  }

  protected isType(x: string, type: 'string' | 'number' | 'array' | 'object'): string {
    return `${x}.t = ${String(TYPE[type])}`;
  }

  protected isValued(x: string): string {
    return `${x}.t IS NOT NULL AND ${x}.t <> ${String(TYPE.null)}`;
  }

  protected isNull(x: string): string {
    return `${x}.t = ${String(TYPE.null)}`;
  }

  protected isBoolean(x: string, isTrue: boolean): string {
    return `(${x}.t = ${String(TYPE.boolean)} AND ${x}.v = '${String(isTrue)}')`;
  }

  protected presence(x: string): string {
    return `${x}.t`;
  }

  protected hasElements(x: string): string {
    return `EXISTS (SELECT 1 FROM OPENJSON(${x}.v))`;
  }

  protected equals(x: string, value: StoreScalar | undefined): string {
    return this._equals(`${x}.t`, `${x}.v`, value);
  }

  protected numberOf(x: string): string {
    return `TRY_CAST(${x}.v AS float)`;
  }

  protected override numberValue(value: number): string {
    return this.param(value, (p) => `CAST(${p} AS float)`);
  }

  protected textOf(x: string): string {
    return `${x}.v COLLATE ${BINARY}`;
  }

  protected textValue(value: unknown): string {
    return this.param(String(value), (p) => `CAST(${p} AS nvarchar(max))`);
  }

  protected starts(x: string, value: StoreScalar | undefined): string {
    return this._like(x, `${sqlText.likeEscaped(String(value), '\\', '[')}%`);
  }

  protected ends(x: string, value: StoreScalar | undefined): string {
    return this._like(x, `%${sqlText.likeEscaped(String(value), '\\', '[')}`);
  }

  protected contains(x: string, value: StoreScalar | undefined): string {
    return this._like(x, `%${sqlText.likeEscaped(String(value), '\\', '[')}%`);
  }

  /**
   * A `/.../` value is a regular expression (REGEXP_LIKE takes no nvarchar(max) pattern); a
   * `*` `?` pattern is a LIKE, its wildcards escaped.
   */
  protected matches(x: string, value: StoreScalar | undefined): string {
    return this.isRegex(value)
      ? `REGEXP_LIKE(${x}.v, ${this.param(this.pattern(value), (p) => `CAST(${p} AS nvarchar(4000))`)})`
      : this._like(
          x,
          this.like(value, (v: string) => sqlText.likeEscaped(v, '\\', '[')),
        );
  }

  protected containsAll(x: string, values: readonly StoreScalar[]): string {
    return `(${values.map((s) => this._element(x, s)).join(' AND ')})`;
  }

  protected containsAny(x: string, values: readonly StoreScalar[]): string {
    return `(${values.map((s) => this._element(x, s)).join(' OR ')})`;
  }

  protected hasKeys(x: string, keys: readonly string[]): string {
    return `(${keys
      .map((k) => `EXISTS (SELECT 1 FROM OPENJSON(${x}.v) e WHERE e.[key] = ${this.textValue(k)})`)
      .join(' AND ')})`;
  }

  /** A scalar at the column of type `type` and value `value` (`e.[type]`, `e.[value]`). */
  private _equals(type: string, value: string, scalar: StoreScalar | undefined): string {
    if (typeof scalar === 'number') {
      return `(${type} = ${String(TYPE.number)} AND TRY_CAST(${value} AS float) = ${this.numberValue(scalar)})`;
    }
    if (typeof scalar === 'boolean') {
      return `(${type} = ${String(TYPE.boolean)} AND ${value} = '${String(scalar)}')`;
    }
    return `(${type} = ${String(TYPE.string)} AND ${value} COLLATE ${BINARY} = ${this.textValue(scalar)})`;
  }

  /** An element of the array at `x` equals the scalar, of the same type. */
  private _element(x: string, scalar: StoreScalar): string {
    return `EXISTS (SELECT 1 FROM OPENJSON(${x}.v) e WHERE ${this._equals('e.[type]', 'e.[value]', scalar)})`;
  }

  /** The string at `x` is `LIKE` the pattern, escaped with a backslash. */
  private _like(x: string, pattern: string): string {
    return `${this.textOf(x)} LIKE ${this.textValue(pattern)} ESCAPE '\\'`;
  }

  protected override when(test: string, then: string): string {
    return `(${test} AND ${then})`;
  }

  /** The joins of a scope: one OPENJSON of the parent per path, on its last segment. */
  private _from(scope: { readonly root: string; readonly joins: Scope } | undefined): string {
    if (scope === undefined) {
      return '';
    }
    return [...scope.joins]
      .map(([path, alias]) => {
        const segments = this.segments(path);
        const last = segments.pop() ?? path;
        return (
          ` OUTER APPLY (SELECT TOP 1 o.[type] AS t, o.[value] AS v FROM OPENJSON(${scope.root}, ` +
          `'${sqlText.jsonPath(segments)}') o WHERE o.[key] = N'${last}') ${alias}`
        );
      })
      .join('');
  }
}

/**
 * The SQL of SQL Server 2025 and Azure SQL: the native `json` column, `@p0` placeholders,
 * `UPDLOCK` row locks, `OFFSET ... FETCH` windows. Unique indexes on JSON fields are not enforced:
 * an index on a computed column counts every NULL, and a filtered index cannot name one.
 */
class MssqlDialect extends SqlDialect {
  override readonly isTrue = '1 = 1';
  override readonly isFalse = '1 = 0';
  readonly hasUniqueIndexes = false;
  override readonly hasNamedPlaceholders = true;

  quote(name: string): string {
    return `[${name}]`;
  }

  placeholder(position: number): string {
    return `@p${String(position - 1)}`;
  }

  jsonParam(placeholder: string): string {
    return `CAST(${placeholder} AS json)`;
  }

  value(raw: unknown): Record<string, unknown> {
    return (typeof raw === 'string' ? JSON.parse(raw) : raw) as Record<string, unknown>;
  }

  groupKey(raw: unknown): unknown {
    return typeof raw === 'string' ? (JSON.parse(raw) as unknown) : null;
  }

  builder(root: string, isInline = false): SqlBuilder {
    return new MssqlBuilder(this, root, isInline);
  }

  locked(columns: string, table: string, where: string): string {
    return `SELECT ${columns} FROM ${table} d WITH (UPDLOCK, ROWLOCK, HOLDLOCK) WHERE ${where}`;
  }

  /** `READPAST` skips the rows other transactions lock; `UPDLOCK` holds the taken ones. */
  override claimable(p: SqlClaimParts): string {
    return `SELECT TOP (${String(p.limit)}) ${p.columns} FROM ${p.table} d WITH (UPDLOCK, READPAST, ROWLOCK)${p.from} WHERE ${p.where} ORDER BY ${p.order}`;
  }

  /** The joins of the paths (`from`) go after the table, as in a `SELECT`. */
  override deleteWhere(table: string, where: string, from = ''): string {
    return `DELETE d FROM ${table} d${from} WHERE ${where}`;
  }

  override clock(): string {
    return "SELECT DATEDIFF_BIG(millisecond, '1970-01-01', SYSUTCDATETIME()) AS t";
  }

  window(limit: number | undefined, offset: number | undefined, isOrdered: boolean): string {
    if (limit === undefined && offset === undefined) {
      return '';
    }
    // OFFSET ... FETCH needs an ORDER BY.
    return [
      isOrdered ? '' : 'ORDER BY (SELECT NULL)',
      `OFFSET ${String(offset ?? 0)} ROWS`,
      limit === undefined ? '' : `FETCH NEXT ${String(limit)} ROWS ONLY`,
    ]
      .filter((p) => p !== '')
      .join(' ');
  }

  /** SQL Server sorts NULL first in ASC and last in DESC already. */
  order(expression: string, direction: 'asc' | 'desc'): string {
    return `${expression}${direction === 'asc' ? ' ASC' : ' DESC'}`;
  }

  /**
   * The schema of `.schema(...)`, made with the first table that needs it: `CREATE SCHEMA` must be
   * the only statement of its batch, so it runs through `EXEC` (entity-634).
   */
  override createSchema(schema: string): readonly string[] {
    return [`IF SCHEMA_ID(N'${schema}') IS NULL EXEC(N'CREATE SCHEMA ${this.quote(schema)}')`];
  }

  createTable(table: string, name: string): readonly string[] {
    return [
      `IF OBJECT_ID(N'${table}', N'U') IS NULL CREATE TABLE ${table} (` +
        `[key] nvarchar(250) COLLATE ${BINARY} NOT NULL CONSTRAINT [PK_${name}] PRIMARY KEY, ` +
        '[value] json NOT NULL, [cas] char(36) NOT NULL)',
    ];
  }

  /**
   * The table in `sys.tables` and its indexes in `sys.indexes`, by `OBJECT_ID` of the table. The
   * detail of an index is `columns|definitions`: how many key columns it has, then the definition
   * of each computed one (`sys.computed_columns`), in the order of the key, joined with `|`.
   */
  override schemaQuery(table: string): string {
    const columns =
      'FROM sys.index_columns c WHERE c.object_id = i.object_id AND c.index_id = i.index_id ' +
      'AND c.key_ordinal > 0';
    const definitions =
      "(SELECT STRING_AGG(CAST(cc.definition AS nvarchar(max)), N'|') WITHIN GROUP (ORDER BY c.key_ordinal) " +
      'FROM sys.index_columns c JOIN sys.computed_columns cc ON cc.object_id = c.object_id ' +
      'AND cc.column_id = c.column_id WHERE c.object_id = i.object_id AND c.index_id = i.index_id ' +
      'AND c.key_ordinal > 0)';
    return (
      `SELECT N'table' AS kind, t.name AS name, CAST(NULL AS nvarchar(max)) AS detail FROM sys.tables t WHERE t.object_id = OBJECT_ID(N'${table}') ` +
      `UNION ALL SELECT N'index', i.name, CONCAT((SELECT COUNT(*) ${columns}), N'|', ${definitions}) ` +
      `FROM sys.indexes i WHERE i.object_id = OBJECT_ID(N'${table}') AND i.name IS NOT NULL`
    );
  }

  /**
   * Three computed columns per field, the keys of its path (`MssqlBuilder.keys`; `{index}_0r`,
   * `_0n`, `_0t`: its rank, its number, its text), and an index on them. SQL Server reads an index
   * of computed columns for a statement that writes the same expressions, which the builder does.
   * The number is a `float`, which SQL Server indexes only when it is stored (`PERSISTED`); the
   * other two are computed. The clustered primary key ends every index by itself. The conditions
   * of a partial index are left out, so it covers every record.
   */
  createIndex(table: string, index: StoreIndex): readonly string[] {
    if (index.isList === true) {
      // SQL Server indexes no elements of a JSON list; the conditions read them through OPENJSON.
      return [];
    }
    const sql = new MssqlBuilder(this, '[value]', true);
    const columns = index.fields.flatMap((f, i) =>
      sql.keys(f).map((key, j) => ({
        name: `${index.name}_${String(i)}${KEY_SUFFIXES[j] ?? ''}`,
        key,
        stored: KEY_SUFFIXES[j] === 'n' ? ' PERSISTED' : '',
      })),
    );
    return [
      ...columns.map(
        (c) =>
          `IF COL_LENGTH(N'${table}', N'${c.name}') IS NULL ALTER TABLE ${table} ADD [${c.name}] AS ` +
          `${c.key}${c.stored}`,
      ),
      `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'${index.name}' AND object_id = ` +
        `OBJECT_ID(N'${table}')) CREATE INDEX [${index.name}] ON ${table} (` +
        `${columns.map((c) => `[${c.name}]`).join(', ')})`,
    ];
  }

  /**
   * A current index of paths (the detail of `schemaQuery`) has three key columns per field (an
   * older one had one, a computed column `{index}_0` of `JSON_VALUE`), each computed of the path
   * of its field, in the order of the fields: the last JSON path of its definition. Where a
   * definition shows no path (a form of `sys.computed_columns` this reads not), only the number
   * of columns is compared.
   */
  override isCurrentIndex(index: StoreIndex, detail: unknown): boolean {
    if (index.isList === true) {
      return true;
    }
    const [count, ...definitions] = String(detail).split('|');
    if (Number(count) !== index.fields.length * KEY_SUFFIXES.length) {
      return false;
    }
    const paths = definitions.map((d) => [...d.matchAll(/'(\$[^']*)'/g)].at(-1)?.[1]);
    if (definitions.length !== Number(count) || paths.some((p) => p === undefined)) {
      return true;
    }
    const expected = index.fields.flatMap((f) =>
      KEY_SUFFIXES.map(() => sqlText.jsonPath(f.split('.'))),
    );
    return paths.every((p, i) => p === expected[i]);
  }

  isPrimaryKey(constraint: string): boolean {
    return constraint.startsWith('PK_');
  }

  /**
   * `IF ... IS NULL CREATE` is two steps, and the check locks nothing: errors 2714 (a table), 1913
   * (an index) and 2705 (a computed column) say another session was faster. A schema fails with
   * 2759 and a constraint with 1750, whose reason (2714) mssql keeps in `precedingErrors`.
   */
  override isCreateRace(error: BaseError): boolean {
    return error.$causes.some((cause) => {
      const { number, precedingErrors } = cause as { number?: unknown; precedingErrors?: unknown };
      const before = Array.isArray(precedingErrors) ? (precedingErrors as unknown[]) : [];
      return (
        TAKEN.includes(number) ||
        before.some((e) => TAKEN.includes((e as { number?: unknown } | undefined)?.number))
      );
    });
  }

  /**
   * Error 19311 of the library's error, the cause of the SQL error: a text over the 2 MB that
   * `REGEXP_LIKE` takes (entity-730). Its engine (RE2) runs in a time linear in the text, so a
   * caller's expression has no time limit to reach on SQL Server 2025; only a long text has.
   */
  override isRegexLimit(error: BaseError): boolean {
    return error.$causes.some((cause) => (cause as { number?: unknown }).number === 19311);
  }
}

/** The setup of `MssqlRecordStore`: `.database(...)`, `.schema(...)`, `.attach()`. */
export class MssqlRecordStoreSetup extends SqlRecordStoreSetup<MssqlRecordStore, SqlMssql> {}

/**
 * A record store on SQL Server 2025 and Azure SQL, over a database of `@leyyo/sql-mssql`:
 * `MssqlRecordStore.create().database('main').schema('sales').attach()`. A collection is a table
 * `(key nvarchar(250) PRIMARY KEY, value json, cas char(36))` on the native `json` type; older
 * versions, which have no such type, are not supported.
 */
export class MssqlRecordStore extends SqlRecordStore<SqlMssql> {
  readonly dialect: SqlDialect = new MssqlDialect();

  /** The setup of a SQL Server record store. */
  static create(name?: string): MssqlRecordStoreSetup {
    return new MssqlRecordStoreSetup(name, (o, n) => new MssqlRecordStore(n, o));
  }

  protected constructor(
    name: string | undefined,
    options: Readonly<Partial<SqlRecordStoreOptions<SqlMssql>>>,
  ) {
    super('mssql', name, options, SqlMssql);
  }

  /** Runs the work in an mssql transaction, rolled back when it throws. */
  async inTransaction<T>(work: (session: SqlSession) => Promise<T>): Promise<T> {
    // Loaded already: the pool of SqlMssql is open, so this import only hands over mssql.
    const { mssql } = await import('@leyyo/sql-mssql/sdk');
    const transaction = new mssql.Transaction(this.native.native);
    return this.stepTransaction(
      {
        run: async (sql, params) => {
          const request = new mssql.Request(transaction);
          params.forEach((value, i) => {
            request.input(`p${String(i)}`, value);
          });
          const result = await request.query(sql);
          const [rows] = result.recordsets as unknown as Record<string, unknown>[][];
          return rows === undefined
            ? { rows: [], affected: result.rowsAffected.reduce((a, b) => a + b, 0) }
            : { rows, affected: 0 };
        },
        begin: async () => {
          await transaction.begin();
        },
        commit: async () => {
          await transaction.commit();
        },
        rollback: async () => {
          await transaction.rollback();
        },
        // The transaction holds its connection of the pool only while it runs.
        release: () => undefined,
      },
      work,
    );
  }
}
