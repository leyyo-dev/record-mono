import type { BaseError } from '@leyyo/core';
import type { StoreIndex } from '@leyyo/record';
import type { SqlBuilder } from './sql-builder.ts';

/** The parts of a claim statement (`SqlDialect.claimable`), each as SQL text but the limit. */
export interface SqlClaimParts {
  readonly columns: string;
  readonly table: string;
  /** The joins of the paths, after the table. */
  readonly from: string;
  readonly where: string;
  readonly order: string;
  readonly limit: number;
}

/** A key an order sorts by (`SqlBuilder.keys` of a path), with the direction of its path. */
export interface SqlOrderKey {
  readonly expression: string;
  readonly direction: 'asc' | 'desc';
}

/** The parts of an ordered read in two steps (`SqlDialect.deferred`), each as SQL text. */
export interface SqlDeferredParts {
  /** The columns of the answer, read of the table `d`. */
  readonly columns: string;
  readonly table: string;
  /** The joins of the paths, after the table. */
  readonly from: string;
  readonly where: string;
  /** The keys the order sorts by, before the key of the record (always last). */
  readonly keys: readonly SqlOrderKey[];
  /** The direction of the key of the record, the last order term (`storeMatcher.keyDirection`). */
  readonly keyDirection: 'asc' | 'desc';
  /** The limit and the offset of the query, when it has them. */
  readonly limit: number | undefined;
  readonly offset: number | undefined;
}

/**
 * What differs between SQL databases for a record store: names, placeholders, the JSON type, row
 * locks, windows, tables and indexes, and how a broken key is told. Each adapter gives one.
 */
export abstract class SqlDialect {
  /** The literal of true in a condition. */
  readonly isTrue: string = 'TRUE';
  /** The literal of false in a condition. */
  readonly isFalse: string = 'FALSE';

  /** Whether the database enforces unique indexes on JSON fields. */
  abstract readonly hasUniqueIndexes: boolean;

  /** A quoted identifier: `"items"`, `` `items` ``, `[items]`. */
  abstract quote(name: string): string;

  /** The placeholder of the parameter at a 1-based position: `$1`, `?`, `@p0`, `:1`. */
  abstract placeholder(position: number): string;

  /**
   * Whether a statement may name one placeholder several times for one bound value (`$1`, `@p0`,
   * `?1`); `false` by default, for the placeholders that stand for a value each (`?`, and Oracle's
   * `:1` bound by position). A value a statement names many times is then bound once
   * (`SqlBuilder.valueKeys`).
   */
  readonly hasNamedPlaceholders: boolean = false;

  /** A parameter holding JSON text, as a value of the JSON column. */
  abstract jsonParam(placeholder: string): string;

  /** A parameter holding a number, as a number. */
  numberParam(placeholder: string): string {
    return placeholder;
  }

  /** The body of the JSON column as read by the driver. */
  abstract value(raw: unknown): Record<string, unknown>;

  /** A group key as read by the driver (JSON text, or the value itself); `null` when missing. */
  abstract groupKey(raw: unknown): unknown;

  /** A number of a group as read by the driver; `null` when there is none. */
  groupValue(raw: unknown): number | null {
    if (raw === null || raw === undefined) {
      return null;
    }
    const value = Number(raw);
    return Number.isFinite(value) ? value : null;
  }

  /** The builder of conditions over the JSON column `root`. */
  abstract builder(root: string, isInline?: boolean): SqlBuilder;

  /** `SELECT columns FROM table AS d WHERE where`, locking the rows until the transaction ends. */
  abstract locked(columns: string, table: string, where: string): string;

  /**
   * As `locked`, for a read after a write that met the row and changed nothing: others may hold it
   * the same way. `locked` by default; a database whose refused insert leaves a shared lock on the
   * row (MySQL) shares this one too, else each of two such transactions waits for the other.
   */
  lockedShared(columns: string, table: string, where: string): string {
    return this.locked(columns, table, where);
  }

  /**
   * Whether the dialect has `claimable`: the database locks rows and skips those locked by others
   * (`FOR UPDATE SKIP LOCKED`, `READPAST`) together with a row limit.
   */
  get hasSkipLocked(): boolean {
    return this.claimable !== undefined;
  }

  /**
   * `SELECT columns FROM table AS d` of at most `limit` rows that match `where`, in `order`,
   * locking them until the transaction ends and skipping rows other transactions hold. A dialect
   * whose database cannot leaves it out, so claims fall back to a CAS loop.
   */
  claimable?(parts: SqlClaimParts): string;

  /**
   * An ordered read in two steps of one statement, for a database whose sort holds the whole rows
   * and fails on big ones (`isSortOverflow`): the key of the record and the order keys of every
   * row that matches, in a derived table that is not sorted where the values are read; that table
   * sorted and windowed, then joined to the table `d` for the `columns`, in that order. So the
   * sort holds keys alone, whatever the size of a value. It reads every row that matches before
   * the window, so it is only the second try of an ordered read that failed
   * (`SqlStoreCollection.readQuery`). A dialect whose database sorts big values by reference, or
   * spills them to disk, leaves it out.
   */
  deferred?(parts: SqlDeferredParts): string;

  /**
   * Whether the error says that a row did not fit the memory of a sort (MySQL's
   * `ER_OUT_OF_SORTMEMORY`), so the read is tried again as `deferred`; false by default.
   */
  isSortOverflow(e: unknown): boolean {
    return e === undefined;
  }

  /**
   * `DELETE` of the rows of `table AS d` that match `where`; `from` is the builder's `from()`, the
   * joins its conditions read (SQL Server's `OUTER APPLY` of a path), empty elsewhere.
   */
  deleteWhere(table: string, where: string, from = ''): string {
    return `DELETE FROM ${table} d${from} WHERE ${where}`;
  }

  /**
   * A statement whose one row holds the database's clock in milliseconds since the epoch as `t`;
   * `undefined` when the dialect has none (the store then has no clock).
   */
  clock(): string | undefined {
    return undefined;
  }

  /** The window of a query; `isOrdered` tells whether it has an ORDER BY already. */
  abstract window(
    limit: number | undefined,
    offset: number | undefined,
    isOrdered: boolean,
  ): string;

  /** A sort key: missing first in `asc`, last in `desc`. */
  abstract order(expression: string, direction: 'asc' | 'desc'): string;

  /**
   * A condition, beside `key = ?`, that is true only for the very key, for a database whose `=`
   * may ignore spaces at the end (SQL Server; a MySQL column of a `PAD SPACE` collation); it
   * takes the key as its one parameter. `undefined`, the default, where `=` is exact.
   */
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- the default reads nothing; dialects override it
  exactKey(_column: string, _placeholder: string): string | undefined {
    return undefined;
  }

  /**
   * What the `INSERT` of a record ends with, so one whose key is taken inserts no row instead of
   * failing: for a database where a failed statement ends the transaction around it (PostgreSQL),
   * so work that finds the key taken goes on in it. `undefined`, the default, where only the
   * statement is undone. A taken value of a unique index fails either way.
   */
  onTakenKey(): string | undefined {
    return undefined;
  }

  /** The statements that create the table of a collection unless it exists. */
  abstract createTable(table: string, name: string): readonly string[];

  /**
   * The statements that create the schema of the tables unless it exists, run before a table is
   * created (`.schema(...)`); `schema` is a checked identifier. A dialect whose schema is not made
   * this way (a MySQL database, an Oracle user) leaves it out, and the schema must exist.
   */
  createSchema?(schema: string): readonly string[];

  /**
   * A statement on the database's catalog whose rows say what exists of a collection's table: a
   * row with `kind` `table` when the table exists, and a row with `kind` `index` and the `name` of
   * each of its indexes, with a `detail` of its definition that `isCurrentIndex` reads (NULL in
   * the row of the table). `table` is the qualified, quoted name; `name` (the collection) and
   * `schema` are checked identifiers (letters, digits and underscores), so they go into the text
   * as literals; `undefined` schema means the connection's default. A dialect that cannot ask
   * leaves it out, and a start does not check the table (`StoreCollection.inspect`).
   */
  schemaQuery?(table: string, name: string, schema: string | undefined): string;

  /**
   * The statements that create an index of a collection unless it exists. The fields of an index
   * are the `keys` of their paths (`SqlBuilder.keys`), written by the same builder that writes
   * the conditions and the orders, so the statements of the store match the index. Where the
   * database does not carry the primary key in an index (PostgreSQL, Oracle), an index that is
   * not unique ends with the key column, so it also gives the order of a paged find
   * (`paths, key`).
   */
  abstract createIndex(table: string, index: StoreIndex): readonly string[];

  /**
   * Whether an index that exists under the name of `index` is the one `createIndex` makes now,
   * told from the `detail` of its row of `schemaQuery`; `false` for an index of an older
   * definition (other expressions, no key at its end), which `StoreCollection.inspect` then names
   * in `changed`. True by default, for a dialect that cannot tell.
   */
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- the default reads nothing; dialects override it
  isCurrentIndex(_index: StoreIndex, _detail: unknown): boolean {
    return true;
  }

  /**
   * Whether a transaction that only read a table keeps others from making an index on it until it
   * ends (MySQL's metadata lock); false by default: only its writes do.
   */
  readonly isTableHeldByReads: boolean = false;

  /**
   * Whether the plain reads of a transaction show the state of its first read while its writes meet
   * the rows of now (MySQL's default, `REPEATABLE READ`); false by default: a plain read shows what
   * is committed, or the database stops the write as a serialization failure.
   */
  readonly hasSnapshotReads: boolean = false;

  /**
   * Whether a transaction holds a key until its end after an insert the key was taken for, and
   * after a locked read that found nothing (MySQL, SQL Server); false by default.
   */
  readonly isKeyHeldByRefusal: boolean = false;

  /**
   * Whether a transaction holds the row of a write that changed nothing, its CAS being another one
   * (MySQL); false by default.
   */
  readonly isKeyHeldByMiss: boolean = false;

  /**
   * Whether the error of an index statement says the index exists already, for databases without
   * `CREATE INDEX IF NOT EXISTS`; false by default (for every error).
   */
  isExistingIndex(e: unknown): boolean {
    return e === undefined;
  }

  /**
   * Whether the error of a statement that creates a schema, a table or an index unless it exists
   * says that another session made the same object between the check and the creation (SQL
   * Server's `IF ... IS NULL CREATE`, PostgreSQL's `CREATE ... IF NOT EXISTS`): the store runs the
   * statement again. False by default, for a database that checks and creates in one step.
   */
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- the default reads nothing; dialects override it
  isCreateRace(_error: BaseError): boolean {
    return false;
  }

  /** Whether a broken constraint is the primary key (the record's key), not a unique index. */
  abstract isPrimaryKey(constraint: string): boolean;

  /**
   * Whether an error of the database is its limit on a regular expression (MySQL's time and stack
   * limits of a match against a very long text): a client error, `StoreRegexLimitError`, which the
   * repository answers as `InvalidFilterError`. None by default.
   */
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- the default reads nothing; dialects override it
  isRegexLimit(_error: BaseError): boolean {
    return false;
  }
}
