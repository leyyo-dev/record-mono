import type { BaseError } from '@leyyo/core';
import type { StoreAny, StoreGroupValue, StoreIndex, StoreScalar } from '@leyyo/record';
import {
  SqlBuilder,
  SqlDialect,
  type SqlClaimParts,
  type SqlDeferredParts,
  SqlRecordStore,
  SqlRecordStoreSetup,
  type SqlRecordStoreOptions,
  type SqlSeekOp,
  type SqlSelectNode,
  type SqlSession,
  sqlText,
} from '@leyyo/record-sql';
import { SqlMysql } from '@leyyo/sql-mysql';

/** The mysql2 pool of a MySQL database. */
type MysqlPool = SqlMysql['native'];

// The JSON types of numbers.
const NUMBER_NAMES = ['INTEGER', 'UNSIGNED INTEGER', 'DOUBLE', 'DECIMAL'] as const;
const NUMBER_TYPES = `(${NUMBER_NAMES.map((n) => `'${n}'`).join(', ')})`;
// The error number of an index name that exists already (ER_DUP_KEYNAME).
const DUP_KEYNAME = 1061;
// The error number of a row that does not fit the sort buffer (ER_OUT_OF_SORTMEMORY).
const OUT_OF_SORTMEMORY = 1038;
// The limit of a statement without one: MySQL takes an OFFSET only after a LIMIT, and merges no
// derived table that has a LIMIT.
const NO_LIMIT = '18446744073709551615';
// The longest text of a field in an index, in characters: three fields (each a rank, a number and
// this text) fit the 3072 bytes of an InnoDB index.
const INDEX_CHARS = 250;
// The rank of each JSON type in the keys of a path: the order of the types.
const RANK = { null: 1, boolean: 2, number: 3, string: 4, array: 5, object: 6 } as const;
// How many keys a path has in an index.
const KEYS_PER_FIELD = 3;
// From this length on the paths of an index may be cut by `group_concat_max_len` (1024 bytes by
// default; the paths are ASCII), so only their start is compared.
const PATHS_CUT = 1000;
// The rank of each name of `JSON_TYPE`.
const TYPE_RANKS: Readonly<Record<string, number>> = {
  NULL: RANK.null,
  BOOLEAN: RANK.boolean,
  ...Object.fromEntries(NUMBER_NAMES.map((n) => [n, RANK.number])),
  STRING: RANK.string,
  ARRAY: RANK.array,
  OBJECT: RANK.object,
};

/**
 * A text literal of a key expression, with its character set written out. MySQL keeps the literals
 * of a functional index in the default collation of `utf8mb4` and matches an expression of a
 * statement only when its literals have the same one; a bare literal takes the collation of the
 * connection, so a connection of another collation would never read the index. The `CAST` of the
 * text key names its character set for the same reason.
 */
function text(value: string): string {
  return `_utf8mb4'${value.replaceAll("'", "''")}'`;
}

// The number key of a value that is no number.
const NO_NUMBER = '0E0';

/**
 * Conditions over a `JSON` column. Paths are `JSON_EXTRACT` paths, which never step into arrays;
 * strings compare by code point (`utf8mb4_bin`).
 * @see Unicode
 */
class MysqlBuilder extends SqlBuilder {
  path(path: string): string {
    return `JSON_EXTRACT(${this.root}, ${text(sqlText.jsonPath(this.segments(path)))})`;
  }

  /** `JSON_MERGE_PRESERVE` of one `JSON_OBJECT` per present key, nested for an object. */
  protected project(nodes: readonly SqlSelectNode[]): string {
    const parts = nodes.map((n) => {
      const x = this.path(n.path);
      const whole = `JSON_OBJECT('${n.key}', ${x})`;
      const object =
        n.children.length === 0
          ? ''
          : `WHEN JSON_TYPE(${x}) = 'OBJECT' THEN JSON_OBJECT('${n.key}', ${this.project(n.children)}) `;
      return `CASE WHEN ${x} IS NULL THEN JSON_OBJECT() ${object}ELSE ${whole} END`;
    });
    return `JSON_MERGE_PRESERVE(JSON_OBJECT(), JSON_OBJECT()${parts.map((p) => `, ${p}`).join('')})`;
  }

  any(part: StoreAny): string {
    const list = this.path(part.any);
    const name = `v${String(this.variables++)}`;
    const outer = this.root;
    this.root = `${name}.e`;
    try {
      const inner = this.where(part.where);
      return this.when(
        `JSON_TYPE(${list}) = 'ARRAY'`,
        `EXISTS (SELECT 1 FROM JSON_TABLE(${list}, '$[*]' COLUMNS (e JSON PATH '$')) AS ${name} ` +
          `WHERE JSON_TYPE(${name}.e) = 'OBJECT' AND ${inner})`,
      );
    } finally {
      this.root = outer;
    }
  }

  aggregate(value: StoreGroupValue): string {
    if (value.path === undefined) {
      return 'COUNT(*)';
    }
    const x = this.path(value.path);
    if (value.fn === 'count') {
      return `COUNT(CASE WHEN ${x} IS NOT NULL AND JSON_TYPE(${x}) <> 'NULL' THEN 1 END)`;
    }
    return `${value.fn.toUpperCase()}(CASE WHEN JSON_TYPE(${x}) IN ${NUMBER_TYPES} THEN CAST(${x} AS DOUBLE) END)`;
  }

  groupKey(path: string): string {
    return this.path(path);
  }

  /**
   * MySQL indexes no JSON value, so a path has three keys of plain types: the rank of its JSON
   * type (NULL when missing; null, booleans, numbers, strings, arrays, objects), its number (0
   * for another type) and its text (the first 250 characters of a string, compared by code point;
   * the JSON text of a boolean, a list or an object; empty for a number). They sort a path, an
   * index holds them and `seek` compares them. A string is sorted by its first 250 characters.
   */
  keys(path: string): readonly string[] {
    return this._keys(this.path(path));
  }

  /**
   * The keys of the path equal those of the value, or the number or text key is on the value's
   * side of it; a string longer than an index key is compared by its start, which the exact
   * condition after the seek completes.
   */
  protected override seek(x: string, op: SqlSeekOp, value: StoreScalar | null): string | undefined {
    const [rank = '', number = '', string = ''] = this._keys(x);
    const compare = { eq: '=', gt: '>', gte: '>=', lt: '<', lte: '<=' }[op];
    if (typeof value === 'number') {
      return `${rank} = ${String(RANK.number)} AND ${number} ${compare} ${this.param(value, (p) => `CAST(${p} AS DOUBLE)`)}`;
    }
    if (typeof value === 'string') {
      const start = Array.from(value).slice(0, INDEX_CHARS).join('');
      // A cut text is equal to, or on the same side as, the start of the whole one.
      const cut = { eq: '=', gt: '>=', gte: '>=', lt: '<=', lte: '<=' }[op];
      return `${rank} = ${String(RANK.string)} AND ${number} = ${NO_NUMBER} AND ${string} ${cut} ${this.param(start)}`;
    }
    if (op !== 'eq') {
      return undefined;
    }
    return value === null
      ? `${rank} = ${String(RANK.null)}`
      : `${rank} = ${String(RANK.boolean)} AND ${number} = ${NO_NUMBER} AND ${string} = '${String(value)}'`;
  }

  protected isType(x: string, type: 'string' | 'number' | 'array' | 'object'): string {
    return type === 'number'
      ? `JSON_TYPE(${x}) IN ${NUMBER_TYPES}`
      : `JSON_TYPE(${x}) = '${type.toUpperCase()}'`;
  }

  protected isValued(x: string): string {
    return `${x} IS NOT NULL AND JSON_TYPE(${x}) <> 'NULL'`;
  }

  protected isNull(x: string): string {
    return `JSON_TYPE(${x}) = 'NULL'`;
  }

  protected isBoolean(x: string, isTrue: boolean): string {
    return `${x} = CAST('${String(isTrue)}' AS JSON)`;
  }

  protected presence(x: string): string {
    return x;
  }

  protected hasElements(x: string): string {
    return `JSON_LENGTH(${x}) > 0`;
  }

  protected equals(x: string, value: StoreScalar | undefined): string {
    return `${x} = ${this._json(value)}`;
  }

  protected numberOf(x: string): string {
    return `CAST(${x} AS DOUBLE)`;
  }

  protected textOf(x: string): string {
    return `JSON_UNQUOTE(${x}) COLLATE utf8mb4_bin`;
  }

  protected textValue(value: unknown): string {
    return this.param(String(value));
  }

  protected starts(x: string, value: StoreScalar | undefined): string {
    return `LEFT(${this.textOf(x)}, CHAR_LENGTH(${this.textValue(value)})) = ${this.textValue(value)}`;
  }

  protected ends(x: string, value: StoreScalar | undefined): string {
    return `RIGHT(${this.textOf(x)}, CHAR_LENGTH(${this.textValue(value)})) = ${this.textValue(value)}`;
  }

  protected contains(x: string, value: StoreScalar | undefined): string {
    return `LOCATE(${this.textValue(value)}, ${this.textOf(x)}) > 0`;
  }

  /**
   * A `/.../` value is a regular expression; a `*` `?` pattern is a LIKE, its wildcards escaped
   * with `!` (no backslash: its meaning in literals depends on the SQL mode).
   */
  protected matches(x: string, value: StoreScalar | undefined): string {
    return this.isRegex(value)
      ? `REGEXP_LIKE(${this.textOf(x)}, ${this.textValue(this.pattern(value))}, 'c')`
      : `${this.textOf(x)} LIKE ${this.textValue(this.like(value, (v: string) => sqlText.likeEscaped(v, '!')))} ESCAPE '!'`;
  }

  protected containsAll(x: string, values: readonly StoreScalar[]): string {
    return `JSON_CONTAINS(${x}, ${this._json(values)})`;
  }

  protected containsAny(x: string, values: readonly StoreScalar[]): string {
    return `JSON_OVERLAPS(${x}, ${this._json(values)})`;
  }

  protected hasKeys(x: string, keys: readonly string[]): string {
    const paths = keys.map((k) =>
      this.textValue(`$."${k.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`),
    );
    return `JSON_CONTAINS_PATH(${x}, 'all', ${paths.join(', ')})`;
  }

  /** A value as a JSON parameter. */
  private _json(value: unknown): string {
    return this.param(JSON.stringify(value), (p) => `CAST(${p} AS JSON)`);
  }

  /** The keys of the JSON at `x` (`keys`). */
  private _keys(x: string): readonly string[] {
    const type = `JSON_TYPE(${x})`;
    const ranks = Object.entries(TYPE_RANKS)
      .map(([name, rank]) => `WHEN ${text(name)} THEN ${String(rank)}`)
      .join(' ');
    const isNumber = `${type} IN (${NUMBER_NAMES.map(text).join(', ')})`;
    return [
      `(CASE ${type} ${ranks} END)`,
      `CAST(CASE WHEN ${isNumber} THEN ${x} ELSE 0 END AS DOUBLE)`,
      `CAST(CASE WHEN ${isNumber} THEN ${text('')} ELSE JSON_UNQUOTE(${x}) END ` +
        `AS CHAR(${String(INDEX_CHARS)}) CHARACTER SET utf8mb4) COLLATE utf8mb4_bin`,
    ];
  }
}

/**
 * The SQL of MySQL 8.0.17 and later: a `JSON` column, `?` placeholders, `FOR UPDATE`, functional
 * indexes.
 */
class MysqlDialect extends SqlDialect {
  readonly hasUniqueIndexes = true;

  quote(name: string): string {
    return `\`${name}\``;
  }

  placeholder(): string {
    return '?';
  }

  jsonParam(placeholder: string): string {
    return `CAST(${placeholder} AS JSON)`;
  }

  value(raw: unknown): Record<string, unknown> {
    return (typeof raw === 'string' ? JSON.parse(raw) : raw) as Record<string, unknown>;
  }

  /** mysql2 gives the JSON of a group key parsed already. */
  groupKey(raw: unknown): unknown {
    return raw ?? null;
  }

  builder(root: string, isInline = false): SqlBuilder {
    return new MysqlBuilder(this, root, isInline);
  }

  locked(columns: string, table: string, where: string): string {
    return `SELECT ${columns} FROM ${table} d WHERE ${where} FOR UPDATE`;
  }

  override claimable(p: SqlClaimParts): string {
    return `SELECT ${p.columns} FROM ${p.table} d${p.from} WHERE ${p.where} ORDER BY ${p.order} LIMIT ${String(p.limit)} FOR UPDATE SKIP LOCKED`;
  }

  /**
   * MySQL packs a `JSON` column into the rows of a sort (since 8.0.20; before, such a sort held
   * row ids), so the sort is done on a derived table `s` that holds no value: the key (`k`) and
   * the order keys (`o0`, `o1`, ...) of the rows that match. Its `LIMIT` keeps MySQL from merging
   * it into the outer query, where the sort would be on the table again; `STRAIGHT_JOIN` keeps
   * `s` first, so it is sorted before the rows are read by their primary key.
   */
  override deferred(p: SqlDeferredParts): string {
    const selected = ['d.`key` AS k', ...p.keys.map((k, i) => `${k.expression} AS o${String(i)}`)];
    const order = [
      ...p.keys.map((k, i) => this.order(`s.o${String(i)}`, k.direction)),
      this.order('s.k', p.keyDirection),
    ];
    const window = this.window(p.limit, p.offset);
    return (
      `SELECT ${p.columns} FROM (SELECT ${selected.join(', ')} FROM ${p.table} d${p.from} ` +
      `WHERE ${p.where} LIMIT ${NO_LIMIT}) s STRAIGHT_JOIN ${p.table} d ON d.\`key\` = s.k ` +
      `ORDER BY ${order.join(', ')}${window === '' ? '' : ` ${window}`}`
    );
  }

  /** Whether the error, or one of its causes, is MySQL's ER_OUT_OF_SORTMEMORY. */
  override isSortOverflow(e: unknown): boolean {
    return this._hasErrno(e, OUT_OF_SORTMEMORY);
  }

  /** MySQL's single-table DELETE takes no alias before 8.0.16; the multi-table form always does. */
  override deleteWhere(table: string, where: string, from = ''): string {
    return `DELETE d FROM ${table} d${from} WHERE ${where}`;
  }

  /** `NOW(3)` read as UTC milliseconds whatever the session's time zone. */
  override clock(): string {
    return 'SELECT CAST(UNIX_TIMESTAMP(NOW(3)) * 1000 AS SIGNED) AS t';
  }

  window(limit: number | undefined, offset: number | undefined): string {
    if (limit === undefined && offset === undefined) {
      return '';
    }
    // MySQL takes an OFFSET only after a LIMIT.
    const rows = limit === undefined ? NO_LIMIT : String(limit);
    return `LIMIT ${rows}${offset === undefined ? '' : ` OFFSET ${String(offset)}`}`;
  }

  order(expression: string, direction: 'asc' | 'desc'): string {
    // MySQL sorts NULL first in ASC and last in DESC already.
    return `${expression} ${direction === 'asc' ? 'ASC' : 'DESC'}`;
  }

  createTable(table: string): readonly string[] {
    return [
      `CREATE TABLE IF NOT EXISTS ${table} (` +
        '`key` VARCHAR(250) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL, ' +
        '`value` JSON NOT NULL, `cas` CHAR(36) NOT NULL, PRIMARY KEY (`key`))',
    ];
  }

  /**
   * The table and its indexes in `information_schema`, in the schema or `DATABASE()`. The detail
   * of an index is `parts|non-unique|guarded|paths`: how many key parts it has, whether it is not
   * unique, whether its first part is guarded by conditions (`CASE WHEN`), and the JSON path each
   * part reads, in order (the last path of its expression: the conditions of a guard come first).
   */
  override schemaQuery(_table: string, name: string, schema: string | undefined): string {
    const db = schema === undefined ? 'DATABASE()' : `'${schema}'`;
    // The path of a key part: behind the last quote and `$.` of its expression, up to the
    // backslash that escapes the closing quote there (CHAR(39) is the quote, CHAR(92) the backslash).
    const path =
      "SUBSTRING_INDEX(SUBSTRING_INDEX(EXPRESSION, CONCAT(CHAR(39), '$.'), -1), CHAR(92), 1)";
    const detail =
      "CONCAT_WS('|', COUNT(*), MAX(NON_UNIQUE), " +
      "COALESCE(MAX(SEQ_IN_INDEX = 1 AND EXPRESSION LIKE '(case when %'), 0), " +
      `GROUP_CONCAT(${path} ORDER BY SEQ_IN_INDEX SEPARATOR ','))`;
    return (
      "SELECT 'table' AS kind, TABLE_NAME AS name, NULL AS detail FROM information_schema.TABLES " +
      `WHERE TABLE_SCHEMA = ${db} AND TABLE_NAME = '${name}' ` +
      `UNION ALL SELECT 'index', INDEX_NAME, ${detail} FROM information_schema.STATISTICS ` +
      `WHERE TABLE_SCHEMA = ${db} AND TABLE_NAME = '${name}' GROUP BY INDEX_NAME`
    );
  }

  /**
   * A functional index on the keys of the paths (`MysqlBuilder.keys`), unique when asked. MySQL
   * has no partial indexes: the keys of a record outside the conditions are NULL (so the
   * statements of the store, which write the plain keys, do not read such an index), and the rank
   * of a missing field is NULL, which never conflicts. InnoDB ends every index with the primary
   * key by itself.
   */
  createIndex(table: string, index: StoreIndex): readonly string[] {
    const sql = new MysqlBuilder(this, '`value`', true);
    if (index.isList === true) {
      // A multi-valued index over the elements (as text); JSON_OVERLAPS and JSON_CONTAINS use it.
      return [
        `CREATE INDEX \`${index.name}\` ON ${table} ((CAST(${sql.path(index.fields[0] ?? '')} AS CHAR(${String(INDEX_CHARS)}) ARRAY)))`,
      ];
    }
    const where = sql.where(index.where ?? []);
    const fields = index.fields
      .flatMap((f) => sql.keys(f))
      .map((key) => (where === this.isTrue ? `(${key})` : `((CASE WHEN ${where} THEN ${key} END))`))
      .join(', ');
    return [
      `CREATE ${index.unique === true ? 'UNIQUE ' : ''}INDEX \`${index.name}\` ON ${table} (${fields})`,
    ];
  }

  /**
   * A current index of paths (the detail of `schemaQuery`) has three key parts per field (an
   * older one had one), each reading the path of its field, in the order of the fields; it is
   * unique as declared, and guarded exactly when conditions are declared (the conditions
   * themselves are not compared). The multi-valued index of a list has not changed.
   */
  override isCurrentIndex(index: StoreIndex, detail: unknown): boolean {
    if (index.isList === true) {
      return true;
    }
    const [parts, nonUnique, guarded, ...rest] = String(detail).split('|');
    const paths = rest.join('|');
    const expected = index.fields
      .flatMap((f) =>
        Array.from({ length: KEYS_PER_FIELD }, () => sqlText.jsonPath(f.split('.')).slice(2)),
      )
      .join(',');
    return (
      Number(parts) === index.fields.length * KEYS_PER_FIELD &&
      (nonUnique === '0') === (index.unique === true) &&
      (guarded === '1') === (index.where !== undefined && index.where.length > 0) &&
      // MySQL cuts a long GROUP_CONCAT (`group_concat_max_len`): what came is compared.
      (paths.length >= PATHS_CUT
        ? expected.startsWith(paths.slice(0, PATHS_CUT))
        : paths === expected)
    );
  }

  /** Whether the error, or one of its causes, is MySQL's ER_DUP_KEYNAME. */
  override isExistingIndex(e: unknown): boolean {
    return this._hasErrno(e, DUP_KEYNAME);
  }

  /** Whether the error, or one of its causes, has the MySQL error number. */
  private _hasErrno(e: unknown, number: number): boolean {
    const seen = new Set<unknown>();
    const queue: unknown[] = [e];
    while (queue.length > 0) {
      const error = queue.shift();
      if (typeof error !== 'object' || error === null || seen.has(error)) {
        continue;
      }
      seen.add(error);
      const { errno, cause, $causes } = error as {
        errno?: unknown;
        cause?: unknown;
        $causes?: unknown;
      };
      if (errno === number) {
        return true;
      }
      queue.push(cause, ...(Array.isArray($causes) ? ($causes as unknown[]) : []));
    }
    return false;
  }

  isPrimaryKey(constraint: string): boolean {
    return constraint === 'PRIMARY';
  }

  /**
   * `ER_REGEXP_TIME_OUT` (3699, past `regexp_time_limit`) and `ER_REGEXP_STACK_OVERFLOW` (3698,
   * past `regexp_stack_limit`) of the library's error, the cause of the SQL error (entity-730).
   */
  override isRegexLimit(error: BaseError): boolean {
    return error.$causes.some((cause) => {
      const { code, errno } = cause as { code?: unknown; errno?: unknown };
      return (
        code === 'ER_REGEXP_TIME_OUT' ||
        code === 'ER_REGEXP_STACK_OVERFLOW' ||
        errno === 3699 ||
        errno === 3698
      );
    });
  }
}

/** The setup of `MysqlRecordStore`: `.database(...)`, `.schema(...)`, `.attach()`. */
export class MysqlRecordStoreSetup extends SqlRecordStoreSetup<MysqlRecordStore, SqlMysql> {}

/**
 * A record store on MySQL (8.0.17 and later), over a database of `@leyyo/sql-mysql`:
 * `MysqlRecordStore.create().database('main').attach()`. A collection is a table
 * `(key VARCHAR(250) PRIMARY KEY, value JSON, cas CHAR(36))` of the connection's database, or of
 * the database given as `.schema(...)`.
 */
export class MysqlRecordStore extends SqlRecordStore<SqlMysql> {
  readonly dialect: SqlDialect = new MysqlDialect();

  /** The setup of a MySQL record store. */
  static create(name?: string): MysqlRecordStoreSetup {
    return new MysqlRecordStoreSetup(name, (o, n) => new MysqlRecordStore(n, o));
  }

  protected constructor(
    name: string | undefined,
    options: Readonly<Partial<SqlRecordStoreOptions<SqlMysql>>>,
  ) {
    super('mysql', name, options, SqlMysql);
  }

  /** Runs the work on one connection of the pool in a transaction, rolled back when it throws. */
  async inTransaction<T>(work: (session: SqlSession) => Promise<T>): Promise<T> {
    const pool: MysqlPool = this.native.native;
    const connection = await pool.getConnection();
    return this.stepTransaction(
      {
        run: async (sql, params) => {
          const [result] = await connection.query(sql, [...params]);
          return Array.isArray(result)
            ? { rows: result as Record<string, unknown>[], affected: 0 }
            : { rows: [], affected: result.affectedRows };
        },
        begin: () => connection.beginTransaction(),
        commit: () => connection.commit(),
        rollback: () => connection.rollback(),
        // A connection that cannot roll back is closed, never given back to the pool.
        release: (isBroken) => {
          if (isBroken) {
            connection.destroy();
          } else {
            connection.release();
          }
        },
      },
      work,
    );
  }
}
