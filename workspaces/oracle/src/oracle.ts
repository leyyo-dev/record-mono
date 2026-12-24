import type { BaseError } from '@leyyo/core';
import type { StoreAny, StoreGroupValue, StoreIndex, StoreScalar } from '@leyyo/record';
import {
  SqlBuilder,
  SqlDialect,
  SqlRecordStore,
  SqlRecordStoreSetup,
  type SqlRecordStoreOptions,
  type SqlSeekOp,
  type SqlSelectNode,
  type SqlSession,
  sqlText,
} from '@leyyo/record-sql';
import { SqlOracle } from '@leyyo/sql-oracle';

// The `type()` of numbers: parsed JSON numbers, and the binary ones of OSON.
const NUMBER_TYPES = `('number', 'double', 'float')`;
// The rank of each JSON type in the keys of a path, negative: the order of the types, turned
// around (`OracleBuilder.keys`).
const RANK = {
  null: -1,
  false: -2,
  true: -3,
  number: -4,
  string: -5,
  array: -6,
  object: -7,
} as const;
// The longest string a seek compares by the text key, in bytes: below the text of the key itself,
// so a cut key is never compared with a whole value.
const SEEK_BYTES = 900;
// Before every string, so Oracle's empty string (NULL) still compares and sorts as one.
const MARK = `'"'`;
/** How `RegExp.source` writes an expression without a character. */
const EMPTY_REGEX = '(?:)';
// The longest text of a key of an index, per field.
const INDEX_TEXT = 'VARCHAR2(1000)';
// ORA-00955 (the name is taken), ORA-01408 (the columns are indexed already).
const EXISTING = [-955, -1408];

/** A string as a literal of a JSON path: `"a\"b"`, inside a SQL literal. */
function pathString(value: string): string {
  return JSON.stringify(value).replaceAll("'", "''");
}

/** A statement run in PL/SQL, ignoring the errors of `codes` (21c has no `IF NOT EXISTS`). */
function unlessExists(statement: string, codes: readonly number[]): string {
  const delimiter = ['~', '!', '#', '^', '|'].find((c) => !statement.includes(`${c}'`)) ?? '~';
  const ignored = codes.map((c) => `SQLCODE <> ${String(c)}`).join(' AND ');
  return (
    `BEGIN EXECUTE IMMEDIATE q'${delimiter}${statement}${delimiter}'; ` +
    `EXCEPTION WHEN OTHERS THEN IF ${ignored} THEN RAISE; END IF; END;`
  );
}

/** A path at a root: the JSON it starts at and the path from there. */
interface At {
  readonly root: string;
  readonly segments: readonly string[];
}

/**
 * Conditions over a `JSON` column with the SQL/JSON functions of Oracle. A path is read with
 * `JSON_VALUE`: its type with the `type()` item method (missing: NULL), its value as text or as a
 * number. Lax paths would step into arrays, so a path counts only when each parent is an object.
 */
class OracleBuilder extends SqlBuilder {
  // The paths handed out by `path`, by their alias.
  private readonly _paths = new Map<string, At>();
  // The roots that are elements of an `any` (columns of a JSON_TABLE).
  private readonly _elements = new Set<string>();

  /** An alias of the path at the current root, read back by the other methods. */
  path(path: string): string {
    const alias = `\u0001${String(this._paths.size)}`;
    this._paths.set(alias, { root: this.root, segments: this.segments(path) });
    return alias;
  }

  any(part: StoreAny): string {
    const list = this._at(this.path(part.any));
    const name = `v${String(this.variables++)}`;
    const root = this.root;
    // Oracle chains no JSON_TABLE on a column of another (ORA-40556): an element goes in as text.
    const source = this._elements.has(list.root)
      ? `JSON_SERIALIZE(${list.root} RETURNING CLOB)`
      : list.root;
    this.root = `${name}.e`;
    this._elements.add(this.root);
    try {
      const inner = this.where(part.where);
      return (
        `(${this._type(list)} = 'array' AND EXISTS (SELECT 1 FROM JSON_TABLE(${source}, ` +
        `'${sqlText.jsonPath(list.segments)}[*]' COLUMNS (e JSON PATH '$')) ${name} ` +
        `WHERE JSON_VALUE(${name}.e, '$.type()') = 'object' AND ${inner}))`
      );
    } finally {
      this.root = root;
    }
  }

  aggregate(value: StoreGroupValue): string {
    if (value.path === undefined) {
      return 'COUNT(*)';
    }
    const at = this._at(this.path(value.path));
    const t = this._type(at);
    if (value.fn === 'count') {
      return `COUNT(CASE WHEN ${t} <> 'null' THEN 1 END)`;
    }
    return `${value.fn.toUpperCase()}(CASE WHEN ${t} IN ${NUMBER_TYPES} THEN ${this._number(at)} END)`;
  }

  /**
   * `JSON_OBJECT` of the present keys (`ABSENT ON NULL`), each value its JSON text (the array
   * wrapper of `_json` cut off), an object nested; returned as `JSON`, which the driver parses.
   */
  protected project(nodes: readonly SqlSelectNode[], isNested = false): string {
    const entries = nodes.map((n) => {
      const at = this._at(this.path(n.path));
      const t = this._type(at);
      const wrapped = this._json(at, 'CLOB');
      const whole = `SUBSTR(${wrapped}, 2, LENGTH(${wrapped}) - 2)`;
      const object =
        n.children.length === 0
          ? ''
          : `WHEN ${t} = 'object' THEN ${this.project(n.children, true)} `;
      return `KEY '${n.key}' VALUE CASE WHEN ${t} IS NULL THEN NULL ${object}ELSE ${whole} END FORMAT JSON`;
    });
    const returning = `RETURNING ${isNested ? 'CLOB' : 'JSON'}`;
    return entries.length === 0
      ? `JSON_OBJECT(${returning})`
      : `JSON_OBJECT(${entries.join(', ')} ABSENT ON NULL ${returning})`;
  }

  /** The value as JSON text in an array, `["x"]`, read back with `JSON.parse`; NULL when missing. */
  groupKey(path: string): string {
    const at = this._at(this.path(path));
    return `CASE WHEN ${this._type(at)} IS NOT NULL THEN ${this._json(at, 'VARCHAR2(4000)')} END`;
  }

  /**
   * The rank of the JSON type, negative (NULL when missing; -1 null, -2 false, -3 true, -4
   * numbers, -5 strings, -6 arrays, -7 objects), the number (0 for another type) and the text (a
   * string behind its mark, cut to the 1000 bytes an index key takes; the JSON text of a list or
   * an object; the mark alone for the rest); the three are NULL when the path is missing, so a
   * unique index leaves such a record out. The rank is negative because Oracle sorts NULL last in
   * an ascending index and has no `NULLS FIRST` there: the rank descending puts a missing value
   * first, in the order an index of `rank DESC` has (`order`).
   */
  keys(path: string): readonly string[] {
    return this._keys(this._at(this.path(path)));
  }

  /** The keys of a path of any JSON: of a value of a keyset page (`valueKeys`). */
  protected override keysAt(root: string, path: string): readonly string[] {
    return this._keys({ root, segments: this.segments(path) });
  }

  /** The rank is negative, so it sorts descending in an ascending path (`order`). */
  protected override isKeyDescending(index: number): boolean {
    return index === 0;
  }

  /**
   * The keys in the order of an index `(rank DESC, number, text)`: ascending as it stands, missing
   * first; descending the other way round. No `NULLS` word: the defaults are the index's own.
   */
  override order(path: string, direction: 'asc' | 'desc'): string {
    const [rank = '', number = '', text = ''] = this.keys(path);
    return direction === 'asc'
      ? `${rank} DESC, ${number} ASC, ${text} ASC`
      : `${rank} ASC, ${number} DESC, ${text} DESC`;
  }

  /**
   * The keys of the path equal those of the value, or its number or text key is on the value's
   * side of it; a string longer than a seek takes is sought by its rank alone. The exact
   * condition after the seek completes it.
   */
  protected override seek(x: string, op: SqlSeekOp, value: StoreScalar | null): string | undefined {
    const [rank = '', number = '', text = ''] = this._keys(this._at(x));
    if (typeof value === 'number') {
      const compare = { eq: '=', gt: '>', gte: '>=', lt: '<', lte: '<=' }[op];
      return `${rank} = ${String(RANK.number)} AND ${number} ${compare} ${this.numberValue(value)}`;
    }
    if (typeof value === 'string') {
      const typed = `${rank} = ${String(RANK.string)} AND ${number} = 0`;
      if (Buffer.byteLength(value) > SEEK_BYTES) {
        return typed;
      }
      // A cut text is equal to, or on the same side as, the whole one.
      const cut = { eq: '=', gt: '>=', gte: '>=', lt: '<=', lte: '<=' }[op];
      return `${typed} AND ${text} ${cut} ${this.textValue(value)}`;
    }
    if (op !== 'eq') {
      return undefined;
    }
    if (value === null) {
      return `${rank} = ${String(RANK.null)}`;
    }
    return `${rank} = ${String(value ? RANK.true : RANK.false)}`;
  }

  /** Oracle (before 23ai) has no boolean values, so no `CASE` yields a condition: a guard is an AND. */
  protected override guard(test: string, then: string): string {
    return `(${test} AND ${then})`;
  }

  protected isType(x: string, type: 'string' | 'number' | 'array' | 'object'): string {
    const t = this._type(this._at(x));
    return type === 'number' ? `${t} IN ${NUMBER_TYPES}` : `${t} = '${type}'`;
  }

  protected isValued(x: string): string {
    return `${this._type(this._at(x))} <> 'null'`;
  }

  protected isNull(x: string): string {
    return `${this._type(this._at(x))} = 'null'`;
  }

  protected isBoolean(x: string, isTrue: boolean): string {
    const at = this._at(x);
    return `(${this._type(at)} = 'boolean' AND ${this._text(at)} = '${String(isTrue)}')`;
  }

  protected presence(x: string): string {
    return this._type(this._at(x));
  }

  protected hasElements(x: string): string {
    const at = this._at(x);
    return `JSON_EXISTS(${at.root}, '${sqlText.jsonPath(at.segments)}[0]')`;
  }

  protected equals(x: string, value: StoreScalar | undefined): string {
    const at = this._at(x);
    if (typeof value === 'number') {
      return `(${this.isType(x, 'number')} AND ${this._number(at)} = ${this.numberValue(value)})`;
    }
    if (typeof value === 'boolean') {
      return this.isBoolean(x, value);
    }
    return `(${this.isType(x, 'string')} AND ${this.textOf(x)} = ${this.textValue(value)})`;
  }

  protected numberOf(x: string): string {
    return this._number(this._at(x));
  }

  /** Marked, so Oracle's empty string (NULL) still compares as one. */
  protected textOf(x: string): string {
    return `(${MARK} || ${this._text(this._at(x))})`;
  }

  protected textValue(value: unknown): string {
    return `(${MARK} || ${this.param(String(value))})`;
  }

  protected starts(x: string, value: StoreScalar | undefined): string {
    return this._like(x, `${sqlText.likeEscaped(String(value))}%`);
  }

  protected ends(x: string, value: StoreScalar | undefined): string {
    return this._like(x, `%${sqlText.likeEscaped(String(value))}`);
  }

  protected contains(x: string, value: StoreScalar | undefined): string {
    return this._like(x, `%${sqlText.likeEscaped(String(value))}%`);
  }

  /**
   * A `/.../` value is a regular expression (`_regex`); a `*` `?` pattern is a LIKE, its wildcards
   * escaped.
   */
  protected matches(x: string, value: StoreScalar | undefined): string {
    return this.isRegex(value)
      ? this._regex(this._at(x), this.pattern(value))
      : this._like(
          x,
          this.like(value, (v: string) => sqlText.likeEscaped(v)),
        );
  }

  protected containsAll(x: string, values: readonly StoreScalar[]): string {
    return `(${values.map((s) => this._element(this._at(x), s)).join(' AND ')})`;
  }

  protected containsAny(x: string, values: readonly StoreScalar[]): string {
    return `(${values.map((s) => this._element(this._at(x), s)).join(' OR ')})`;
  }

  protected hasKeys(x: string, keys: readonly string[]): string {
    const at = this._at(x);
    return `(${keys
      .map((k) => `JSON_EXISTS(${at.root}, '${sqlText.jsonPath(at.segments)}.${pathString(k)}')`)
      .join(' AND ')})`;
  }

  /** An element of the array at the path equals the scalar, of the same type. */
  private _element(at: At, scalar: StoreScalar): string {
    const path = sqlText.jsonPath(at.segments);
    if (typeof scalar === 'boolean' || scalar === '') {
      const literal = typeof scalar === 'boolean' ? String(scalar) : '""';
      return `JSON_EXISTS(${at.root}, '${path}[*]?(@ == ${literal})')`;
    }
    return `JSON_EXISTS(${at.root}, '${path}[*]?(@ == $v)' PASSING ${this.param(scalar)} AS "v")`;
  }

  /**
   * The string at the place matches the expression, as a CLOB (a `VARCHAR2(4000)` reads a longer
   * text as NULL, which never matched; entity-730). An empty text is NULL to `REGEXP_LIKE`, neither
   * a match nor its opposite, so the expression is tried on it here; and JavaScript writes the
   * empty expression as `(?:)`, which Oracle does not read (record-t102).
   */
  private _regex(at: At, pattern: string): string {
    if (pattern === EMPTY_REGEX) {
      return '1 = 1';
    }
    const path = sqlText.jsonPath(at.segments);
    const isEmpty = `JSON_EXISTS(${at.root}, '${path}?(@ == "")')`;
    const isMatch = `REGEXP_LIKE(JSON_VALUE(${at.root}, '${path}' RETURNING CLOB), ${this.param(pattern)}, 'c')`;
    return new RegExp(pattern).test('')
      ? `(${isEmpty} OR ${isMatch})`
      : `(NOT ${isEmpty} AND ${isMatch})`;
  }

  /** The string at `x` is `LIKE` the pattern, escaped with a backslash. */
  private _like(x: string, pattern: string): string {
    return `${this.textOf(x)} LIKE ${this.textValue(pattern)} ESCAPE '\\'`;
  }

  /** Whether the path is there, for the keys of an index that leaves other records out. */
  isPresent(path: string): string {
    return `${this._type(this._at(this.path(path)))} IS NOT NULL`;
  }

  /** The keys of the value at a path (`keys`). */
  private _keys(at: At): readonly string[] {
    const t = this._type(at);
    const path = sqlText.jsonPath(at.segments);
    const rank =
      `CASE WHEN ${t} = 'null' THEN ${String(RANK.null)} ` +
      `WHEN ${t} = 'boolean' AND ${this._text(at)} = 'false' THEN ${String(RANK.false)} ` +
      `WHEN ${t} = 'boolean' THEN ${String(RANK.true)} WHEN ${t} IN ${NUMBER_TYPES} THEN ${String(RANK.number)} ` +
      `WHEN ${t} = 'string' THEN ${String(RANK.string)} WHEN ${t} = 'array' THEN ${String(RANK.array)} ` +
      `WHEN ${t} IS NOT NULL THEN ${String(RANK.object)} END`;
    const number = `CASE WHEN ${t} IN ${NUMBER_TYPES} THEN ${this._number(at)} WHEN ${t} IS NOT NULL THEN 0 END`;
    const text =
      `CASE WHEN ${t} = 'string' THEN ${MARK} || JSON_VALUE(${at.root}, '${path}' RETURNING ${INDEX_TEXT} TRUNCATE) ` +
      `WHEN ${t} IN ('array', 'object') THEN JSON_QUERY(${at.root}, '${path}' RETURNING ${INDEX_TEXT} TRUNCATE) ` +
      `WHEN ${t} IS NOT NULL THEN ${MARK} END`;
    return [rank, number, text];
  }

  protected override when(test: string, then: string): string {
    return `(${test} AND ${then})`;
  }

  /** The path of an alias. */
  private _at(alias: string): At {
    return this._paths.get(alias) ?? { root: this.root, segments: [] };
  }

  /** The type of the value at a path, or NULL when it is missing or a parent is not an object. */
  private _type(at: At): string {
    const type = `JSON_VALUE(${at.root}, '${sqlText.jsonPath(at.segments)}.type()')`;
    const parents = at.segments
      .slice(0, -1)
      .map(
        (_s, i) =>
          `JSON_VALUE(${at.root}, '${sqlText.jsonPath(at.segments.slice(0, i + 1))}.type()') = 'object'`,
      );
    return parents.length === 0 ? type : `CASE WHEN ${parents.join(' AND ')} THEN ${type} END`;
  }

  /** The scalar at a path as text: `true`, `false`, numbers and strings. */
  private _text(at: At): string {
    return `JSON_VALUE(${at.root}, '${sqlText.jsonPath(at.segments)}' RETURNING VARCHAR2(4000))`;
  }

  /** The number at a path. */
  private _number(at: At): string {
    return `JSON_VALUE(${at.root}, '${sqlText.jsonPath(at.segments)}' RETURNING BINARY_DOUBLE)`;
  }

  /** The value at a path as JSON text in an array (`[1]`, `["x"]`, `[[1,2]]`). */
  private _json(at: At, type: string): string {
    return `JSON_QUERY(${at.root}, '${sqlText.jsonPath(at.segments)}' RETURNING ${type} WITH ARRAY WRAPPER)`;
  }
}

/**
 * The SQL of Oracle Database 21c and later: the native `JSON` column, `:1` placeholders,
 * `FOR UPDATE` row locks, `OFFSET ... FETCH` windows. A unique index is a function-based index
 * whose key is NULL outside its conditions and when a field is missing; Oracle leaves such keys out.
 */
class OracleDialect extends SqlDialect {
  override readonly isTrue = '1 = 1';
  override readonly isFalse = '1 = 0';
  readonly hasUniqueIndexes = true;

  quote(name: string): string {
    return `"${name}"`;
  }

  placeholder(position: number): string {
    return `:${String(position)}`;
  }

  jsonParam(placeholder: string): string {
    return `JSON(${placeholder})`;
  }

  /** oracledb gives the `JSON` column parsed already. */
  value(raw: unknown): Record<string, unknown> {
    return (typeof raw === 'string' ? JSON.parse(raw) : raw) as Record<string, unknown>;
  }

  /** The value of `["x"]`. */
  groupKey(raw: unknown): unknown {
    return typeof raw === 'string' ? ((JSON.parse(raw) as unknown[])[0] ?? null) : null;
  }

  builder(root: string, isInline = false): SqlBuilder {
    return new OracleBuilder(this, root, isInline);
  }

  locked(columns: string, table: string, where: string): string {
    return `SELECT ${columns} FROM ${table} d WHERE ${where} FOR UPDATE`;
  }

  /**
   * The UTC time as whole days since the epoch in milliseconds plus the milliseconds of the
   * fraction. Claims run the CAS loop: Oracle refuses `FOR UPDATE SKIP LOCKED` with a row limit
   * (ORA-02014), and a cursor fetching only some rows does not fit the session of a statement.
   */
  override clock(): string {
    return (
      "SELECT ROUND((CAST(SYS_EXTRACT_UTC(SYSTIMESTAMP) AS DATE) - DATE '1970-01-01') * 86400000) " +
      "+ TO_NUMBER(TO_CHAR(SYSTIMESTAMP, 'FF3')) AS t FROM dual"
    );
  }

  window(limit: number | undefined, offset: number | undefined): string {
    if (limit === undefined && offset === undefined) {
      return '';
    }
    return [
      `OFFSET ${String(offset ?? 0)} ROWS`,
      limit === undefined ? '' : `FETCH NEXT ${String(limit)} ROWS ONLY`,
    ]
      .filter((p) => p !== '')
      .join(' ');
  }

  /**
   * Oracle sorts NULL last in ASC and first in DESC; turned around here, for the keys and numbers
   * of groups (the paths of a find are ordered by `OracleBuilder.order`).
   */
  order(expression: string, direction: 'asc' | 'desc'): string {
    return `${expression}${direction === 'asc' ? ' ASC NULLS FIRST' : ' DESC NULLS LAST'}`;
  }

  createTable(table: string, name: string): readonly string[] {
    return [
      unlessExists(
        `CREATE TABLE ${table} ("key" VARCHAR2(250 CHAR) NOT NULL ` +
          `CONSTRAINT "PK_${name}" PRIMARY KEY, "value" JSON NOT NULL, "cas" CHAR(36) NOT NULL)`,
        [-955],
      ),
    ];
  }

  /**
   * The table in `all_tables` and its indexes in `all_indexes`, of the schema or the current one.
   * The detail of an index is `columns|uniqueness`: how many columns it has (`all_ind_columns`) and
   * `UNIQUE` or `NONUNIQUE`. The expressions of its columns are a `LONG` of
   * `all_ind_expressions`, which no statement of one row per index reads, so the paths are not told.
   */
  override schemaQuery(_table: string, name: string, schema: string | undefined): string {
    const owner = schema === undefined ? "SYS_CONTEXT('USERENV', 'CURRENT_SCHEMA')" : `'${schema}'`;
    return (
      `SELECT 'table' AS "kind", table_name AS "name", CAST(NULL AS VARCHAR2(64)) AS "detail" FROM all_tables ` +
      `WHERE owner = ${owner} AND table_name = '${name}' UNION ALL SELECT 'index', i.index_name, ` +
      'TO_CHAR((SELECT COUNT(*) FROM all_ind_columns c WHERE c.index_owner = i.owner ' +
      "AND c.index_name = i.index_name)) || '|' || i.uniqueness FROM all_indexes i " +
      `WHERE i.table_owner = ${owner} AND i.table_name = '${name}'`
    );
  }

  /**
   * A function-based index on the keys of the paths (`OracleBuilder.keys`), the rank descending
   * where the index guards nothing (`OracleBuilder.order`), unique when asked.
   * - An index that is not unique and has no conditions ends with the `key` column: Oracle keeps
   *   no primary key in an index, and a paged find orders by `paths, key`. With it every record is
   *   in the index, also one whose fields are all missing.
   * - A unique index of one field holds the keys as they are, all ascending: they are NULL for a
   *   missing field, and Oracle leaves a key of NULLs out, so such records never conflict. It
   *   answers the conditions of the field, not an order by it (the rank is not descending).
   * - A unique index of several fields, and an index with conditions (Oracle has no partial
   *   index), make every key NULL outside the conditions and when one of the fields is missing.
   *   The statements of the store write the plain keys, so they do not read such an index: it
   *   only guards.
   */
  createIndex(table: string, index: StoreIndex): readonly string[] {
    if (index.isList === true) {
      // A multivalue index over the string elements; JSON_EXISTS with a filter on them uses it.
      // The path is checked by `ensureIndex`.
      const path = (index.fields[0] ?? '')
        .split('.')
        .map((s) => `."${s}"`)
        .join('');
      return [
        unlessExists(
          `CREATE MULTIVALUE INDEX "${index.name}" ON ${table} t (t."value"${path}.string())`,
          EXISTING,
        ),
      ];
    }
    return [
      unlessExists(
        `CREATE ${index.unique === true ? 'UNIQUE ' : ''}INDEX "${index.name}" ON ${table} (${this._indexColumns(index).join(', ')})`,
        EXISTING,
      ),
    ];
  }

  /** The columns of an index of paths, as `createIndex` writes them. */
  private _indexColumns(index: StoreIndex): readonly string[] {
    const sql = new OracleBuilder(this, '"value"', true);
    const hasWhere = index.where !== undefined && index.where.length > 0;
    const isGuard = hasWhere || (index.unique === true && index.fields.length > 1);
    // A descending column is never NULL in the index (Oracle keeps it as `SYS_OP_DESCEND(...)`),
    // so only an index that guards nothing has one.
    const isOrdered = index.unique !== true && !isGuard;
    const tests = isGuard
      ? [
          ...(hasWhere ? [sql.where(index.where ?? [])] : []),
          ...index.fields.map((f) => sql.isPresent(f)),
        ]
          .map((t) => `(${t})`)
          .join(' AND ')
      : undefined;
    const columns = index.fields.flatMap((f) =>
      sql.keys(f).map((key, i) => {
        const guarded = tests === undefined ? key : `CASE WHEN ${tests} THEN ${key} END`;
        return `(${guarded})${i === 0 && isOrdered ? ' DESC' : ''}`;
      }),
    );
    return isOrdered ? [...columns, this.quote('key')] : columns;
  }

  /**
   * A current index of paths (the detail of `schemaQuery`) has three columns per field, and the
   * key where `createIndex` adds it; an older one had one column per field. It is unique as
   * declared. A field list of the same length with other paths is not told: Oracle keeps the
   * expressions of an index where one statement cannot read them. The multivalue index of a list
   * has not changed.
   */
  override isCurrentIndex(index: StoreIndex, detail: unknown): boolean {
    if (index.isList === true) {
      return true;
    }
    const [count, uniqueness] = String(detail).split('|');
    return (
      Number(count) === this._indexColumns(index).length &&
      (uniqueness === undefined || (uniqueness === 'UNIQUE') === (index.unique === true))
    );
  }

  isPrimaryKey(constraint: string): boolean {
    return constraint.startsWith('PK_');
  }

  /**
   * ORA-12733 (an expression over the 512 bytes Oracle takes) of the library's error, the cause of
   * the SQL error (entity-730). The worst expressions the bounds accept run in a time linear in
   * the text, so a long text reaches no limit.
   */
  override isRegexLimit(error: BaseError): boolean {
    return error.$causes.some((cause) => (cause as { errorNum?: unknown }).errorNum === 12733);
  }
}

/** The setup of `OracleRecordStore`: `.database(...)`, `.schema(...)`, `.attach()`. */
export class OracleRecordStoreSetup extends SqlRecordStoreSetup<OracleRecordStore, SqlOracle> {}

/**
 * A record store on Oracle Database 21c and later, over a database of `@leyyo/sql-oracle`:
 * `OracleRecordStore.create().database('main').schema('SALES').attach()`. A collection is a table
 * `("key" VARCHAR2(250 CHAR) PRIMARY KEY, "value" JSON, "cas" CHAR(36))` on the native `JSON`
 * type; older versions, which have no such type, are not supported.
 */
export class OracleRecordStore extends SqlRecordStore<SqlOracle> {
  readonly dialect: SqlDialect = new OracleDialect();

  /** The setup of an Oracle record store. */
  static create(name?: string): OracleRecordStoreSetup {
    return new OracleRecordStoreSetup(name, (o, n) => new OracleRecordStore(n, o));
  }

  protected constructor(
    name: string | undefined,
    options: Readonly<Partial<SqlRecordStoreOptions<SqlOracle>>>,
  ) {
    super('oracle', name, options, SqlOracle);
  }

  /** Runs the work on one connection of the pool in a transaction, rolled back when it throws. */
  async inTransaction<T>(work: (session: SqlSession) => Promise<T>): Promise<T> {
    const database = this.native;
    // Loaded already: the pool of SqlOracle is open, so this import only hands over oracledb.
    const { oracledb } = await import('@leyyo/sql-oracle/sdk');
    const connection = await database.native.getConnection().catch((e: unknown) => {
      throw database.mapError(e);
    });
    return this.stepTransaction(
      {
        run: async (sql, params) => {
          const result = await connection.execute<Record<string, unknown>>(sql, [...params], {
            outFormat: oracledb.OUT_FORMAT_OBJECT,
            autoCommit: false,
          });
          return result.rows === undefined
            ? { rows: [], affected: result.rowsAffected ?? 0 }
            : { rows: result.rows, affected: 0 };
        },
        // Oracle starts a transaction with the first statement.
        begin: () => Promise.resolve(),
        commit: () => connection.commit(),
        rollback: () => connection.rollback(),
        // Closing gives the connection back to the pool; a broken one is dropped by the pool.
        release: async () => {
          await connection.close().catch(() => undefined);
        },
      },
      work,
    );
  }
}
