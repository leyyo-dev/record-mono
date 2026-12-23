import { randomUUID } from 'node:crypto';
import { BaseError, DeveloperError, type ErrorParams } from '@leyyo/core';
import {
  RecordStoreSetup,
  PooledRecordStore,
  StoreAbortedError,
  StoreChangedError,
  StoreCollection,
  StoreExistsError,
  StoreMissingError,
  StoreRegexLimitError,
  StoreUnavailableError,
  type PooledConnectionClass,
  type PooledConnectionRef,
  type StoreCapabilities,
  type StoreClaim,
  type StoreRecordCapabilities,
  type StoreGroupQuery,
  type StoreGroupResult,
  type StoreIndex,
  type StorePatch,
  type StoreQuery,
  type StoreRecord,
  type StoreSchemaState,
  type StoreTransaction,
  type StoreValue,
  type StoreWhere,
  type StoreWriteOptions,
  storeMatcher,
  storePatcher,
} from '@leyyo/record';
import type { SqlBase } from '@leyyo/sql';
import {
  SqlAuthenticationError,
  SqlDeadlockError,
  SqlDuplicateError,
  SqlUnavailableError,
  sqls,
} from '@leyyo/sql';
import { DeferredReads } from './deferred-reads.ts';
import type { SqlAfterPart } from './sql-builder.ts';
import type { SqlDialect } from './sql-dialect.ts';

/** Runs statements: on a connection of the pool, or on the connection of a transaction. */
export interface SqlSession {
  /**
   * Runs one statement with positional parameters; the rows it returns and how many it changed.
   * Errors come out as the errors of `@leyyo/sql` (`SqlBase.mapError`).
   */
  run(sql: string, params?: readonly unknown[]): Promise<SqlRun>;
}

/** What a statement gave. */
export interface SqlRun {
  readonly rows: readonly Record<string, unknown>[];
  readonly affected: number;
}

/**
 * The steps of one transaction on a connection of a driver, for `SqlRecordStore.stepTransaction`:
 * the driver says how, the store runs them in the same order for every database.
 */
export interface SqlTransactionSteps {
  /** Runs one statement on the connection; its errors come out as the driver threw them. */
  run(sql: string, params: readonly unknown[]): Promise<SqlRun>;
  /** Starts the transaction. */
  begin(): Promise<void>;
  /** Commits it; throws when the database did not commit. */
  commit(): Promise<void>;
  /** Rolls it back. */
  rollback(): Promise<void>;
  /** Gives the connection back; `isBroken` when the rollback failed, so it is never used again. */
  release(isBroken: boolean): Promise<void> | void;
}

/** Options a SQL adapter's setup collects, by setup method. */
export interface SqlRecordStoreOptions<Db extends SqlBase> {
  readonly database?: PooledConnectionRef<Db>;
  readonly schema?: string;
}

/** The setup of a SQL adapter: `.database(...)`, `.schema(...)`, `.attach()`. */
export class SqlRecordStoreSetup<
  S extends SqlRecordStore<Db>,
  Db extends SqlBase,
> extends RecordStoreSetup<S, SqlRecordStoreOptions<Db>> {
  /**
   * The database of `@leyyo/sql-*` the tables live in, by its name, a DI token or itself;
   * `main` when left out.
   */
  database(database: PooledConnectionRef<Db>): this {
    return this.set('database', database);
  }

  /** The schema (or the owner) of the tables; the connection's default when left out. */
  schema(schema: string): this {
    return this.set('schema', schema);
  }
}

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;
/**
 * How often a statement that creates a schema, a table or an index runs in all while it loses to
 * other creators: the second run finds what the winner made, the rest are for deadlocks.
 */
const CREATE_TRIES = 5;

/** A new CAS. */
function newCas(): string {
  return randomUUID();
}

/**
 * A record store on a SQL database of `@leyyo/sql`: one table per collection,
 * `(key, value <json>, cas)`, with no typed columns per field. Every condition, order and group
 * runs in SQL on the database's JSON functions. Each adapter (`@leyyo/record-postgres`, `-mysql`,
 * `-mssql`, `-oracle`) gives its dialect and runs transactions on a connection of its driver. The
 * store opens the database when it is not open and never closes it: the database belongs to its own
 * host. Tables and indexes are created by a command (`ensureTable`, `ensureIndex`), never on connect.
 */
export abstract class SqlRecordStore<Db extends SqlBase = SqlBase> extends PooledRecordStore<Db> {
  /** The schema of the tables, or `undefined` for the connection's default. */
  readonly schema: string | undefined;
  /** What differs on this database. */
  abstract readonly dialect: SqlDialect;
  /**
   * The ordered reads of its collections whose sort failed on a row too big for it, so the next
   * ones are sent in two steps at once (`SqlStoreCollection.readQuery`).
   */
  readonly deferring: DeferredReads = new DeferredReads();

  /**
   * Takes the database, the name, the options of the setup and the class of the database.
   * @throws {DeveloperError} `leyyo.record.sql.invalid-schema`.
   */
  protected constructor(
    tech: string,
    name: string | undefined,
    options: Readonly<Partial<SqlRecordStoreOptions<Db>>>,
    kind: PooledConnectionClass<Db>,
  ) {
    super(tech, name, options.database, kind);
    this.schema = options.schema;
    if (this.schema !== undefined && !IDENTIFIER.test(this.schema)) {
      throw new DeveloperError(
        'leyyo.record.sql.invalid-schema',
        `A schema name is letters, digits and underscores, not starting with a digit: ${this.schema}`,
        {
          connection: this.name,
          driver: this.tech,
          schema: this.schema,
          hint: 'The schema goes into every statement as a plain identifier, so it needs no quoting on any database.',
          fix: "Use a snake_case name: PostgresRecordStore.create().database('main').schema('sales').",
        },
      );
    }
  }

  /** Unique indexes as the dialect has them; transactions always. */
  get capabilities(): StoreCapabilities {
    return { hasUniqueIndexes: this.dialect.hasUniqueIndexes, hasTransactions: true };
  }

  /**
   * Claims with a row lock that skips locked rows where the dialect has one (`hasSkipLocked`),
   * else by a CAS loop; expires in one `DELETE`; the clock is the database's.
   */
  override get recordCapabilities(): StoreRecordCapabilities {
    return {
      claimDue: this.dialect.hasSkipLocked ? 'native' : 'fallback',
      expire: 'native',
      clock: this.dialect.clock() === undefined ? 'none' : 'native',
    };
  }

  /**
   * @throws {DeveloperError} `leyyo.record.store.invalid-collection`.
   */
  collection(name: string): SqlStoreCollection {
    return new SqlStoreCollection(this, name);
  }

  /** The qualified, quoted name of a collection's table. */
  table(name: string): string {
    const table = this.dialect.quote(name);
    return this.schema === undefined ? table : `${this.dialect.quote(this.schema)}.${table}`;
  }

  /** Runs statements on connections of the pool, outside a transaction. */
  session(): SqlSession {
    return {
      run: async (sql, params) => {
        const result = await this.native.execute(sql, params === undefined ? [] : [...params]);
        return { rows: result.rows, affected: result.affected };
      },
    };
  }

  /**
   * Runs the work on one connection in a transaction: committed when it returns, rolled back when
   * it throws, the error coming out as it was thrown.
   */
  abstract inTransaction<T>(work: (session: SqlSession) => Promise<T>): Promise<T>;

  /**
   * Runs the work in a transaction of the driver's steps, for `inTransaction`: begin, the work,
   * commit; a rollback when any of them throws, the error coming out as it was thrown; the
   * connection released in the end, as broken when the rollback failed. The statements' errors
   * come out as the errors of `@leyyo/sql` (`SqlBase.mapError`).
   */
  protected async stepTransaction<T>(
    steps: SqlTransactionSteps,
    work: (session: SqlSession) => Promise<T>,
  ): Promise<T> {
    const database = this.native;
    const session: SqlSession = {
      run: async (sql, params) => {
        try {
          return await steps.run(sql, params ?? []);
        } catch (e) {
          throw database.mapError(e);
        }
      },
    };
    let isBroken = false;
    try {
      await steps.begin();
      const result = await work(session);
      await steps.commit();
      return result;
    } catch (e) {
      try {
        await steps.rollback();
      } catch {
        isBroken = true;
      }
      throw e;
    } finally {
      await steps.release(isBroken);
    }
  }

  /**
   * Runs the work in a transaction (`inTransaction`). The errors of the database (of the
   * session's statements, of BEGIN, COMMIT and ROLLBACK) come out as errors of `@leyyo/record`
   * (`mapError`); an error of the work's own (a `TypeError`, an error of the repository) comes out
   * as it was thrown, never as a database error.
   */
  async transact<T>(params: ErrorParams, work: (session: SqlSession) => Promise<T>): Promise<T> {
    // The errors the session's statements threw: only they, and the transaction's own, are mapped.
    const fromDatabase = new Set<unknown>();
    let own: { readonly error: unknown } | undefined;
    try {
      return await this.inTransaction(async (session) => {
        const watched: SqlSession = {
          run: async (sql, values) => {
            try {
              return await session.run(sql, values);
            } catch (e) {
              fromDatabase.add(e);
              throw e;
            }
          },
        };
        try {
          return await work(watched);
        } catch (e) {
          if (!fromDatabase.has(e)) {
            own = { error: e };
          }
          throw e;
        }
      });
    } catch (e) {
      if (own !== undefined && own.error === e) {
        throw e;
      }
      throw this.mapError(e, params);
    }
  }

  /** Runs a call on the database; its errors come out as errors of `@leyyo/record`. */
  async mapped<T>(params: ErrorParams, call: () => Promise<T>): Promise<T> {
    try {
      return await call();
    } catch (e) {
      throw this.mapError(e, params);
    }
  }

  /**
   * The entity error of a database error: a taken key or unique index value, a statement or a
   * transaction the database stopped for another one (`SqlDeadlockError`: a deadlock, a
   * serialization failure; `StoreAbortedError`), or an unreachable database. The database's error
   * is the cause. A failed integrity rule (`SqlIntegrityError`: not null, foreign key, check) passes
   * through as it is: it is no clash with another record.
   */
  mapError(e: unknown, params: ErrorParams): unknown {
    const error =
      e instanceof BaseError || this.current === undefined ? e : this.current.mapError(e);
    if (!(error instanceof BaseError)) {
      return error;
    }
    const own = { connection: this.name, driver: this.tech, ...params };
    if (error instanceof SqlDuplicateError) {
      const constraint = error.params['constraint'];
      const index =
        typeof constraint === 'string' && !this.dialect.isPrimaryKey(constraint)
          ? constraint
          : undefined;
      return StoreExistsError.from(error, index === undefined ? own : { ...own, index });
    }
    if (error instanceof SqlDeadlockError) {
      return StoreAbortedError.from(error, own);
    }
    if (error instanceof SqlUnavailableError || error instanceof SqlAuthenticationError) {
      return StoreUnavailableError.from(error, own);
    }
    if (this.dialect.isRegexLimit(error)) {
      return StoreRegexLimitError.from(error, own);
    }
    return error;
  }

  /** The database's clock (`SqlDialect.clock`). */
  protected override async readClock(): Promise<number> {
    const statement = this.dialect.clock() ?? '';
    const result = await this.mapped({ op: 'now' }, () => this.session().run(statement));
    const row = result.rows[0] ?? {};
    const value = Number(row['t'] ?? row['T']);
    if (!Number.isFinite(value)) {
      throw new DeveloperError(
        'leyyo.record.sql.invalid-clock',
        `The clock of the record store ${this.name} (${this.tech}) is not a number`,
        {
          connection: this.name,
          driver: this.tech,
          hint: 'The dialect reads the clock of the database in milliseconds since the epoch, in a column t.',
          fix: 'Fix clock() of the dialect so it answers one row with a number t.',
        },
      );
    }
    return value;
  }

  protected async runTransaction<T>(work: (tx: StoreTransaction) => Promise<T>): Promise<T> {
    return this.transact({ op: 'transaction' }, (session) =>
      work(new SqlStoreTransaction(session)),
    );
  }

  protected lookup(name: string | undefined): unknown {
    return sqls.get(name);
  }
}

/** A transaction on one connection; every statement runs on its session. */
class SqlStoreTransaction implements StoreTransaction {
  private readonly _session: SqlSession;
  private readonly _reads = new WeakSet<StoreRecord>();

  constructor(session: SqlSession) {
    this._session = session;
  }

  async get(collection: StoreCollection, key: string): Promise<StoreRecord | undefined> {
    // Locked until the transaction ends, so its replace or remove does not race.
    const record = await this._of(collection).lockedRead(this._session, key);
    if (record !== undefined) {
      this._reads.add(record);
    }
    return record;
  }

  async insert(collection: StoreCollection, key: string, value: StoreValue): Promise<void> {
    await this._of(collection).insertIn(this._session, key, value);
  }

  async replace(
    collection: StoreCollection,
    record: StoreRecord,
    value: StoreValue,
  ): Promise<void> {
    this._read(collection, record);
    const affected = await this._of(collection).updateIn(
      this._session,
      record.key,
      value,
      record.cas,
    );
    if (affected === 0) {
      throw new StoreChangedError({
        connection: collection.store.name,
        driver: collection.store.tech,
        key: record.key,
        collection: collection.name,
      });
    }
  }

  async remove(collection: StoreCollection, record: StoreRecord): Promise<void> {
    this._read(collection, record);
    const affected = await this._of(collection).deleteIn(this._session, record.key, record.cas);
    if (affected === 0) {
      throw new StoreChangedError({
        connection: collection.store.name,
        driver: collection.store.tech,
        key: record.key,
        collection: collection.name,
      });
    }
  }

  private _of(collection: StoreCollection): SqlStoreCollection {
    if (collection instanceof SqlStoreCollection) {
      return collection;
    }
    throw new DeveloperError(
      'leyyo.record.store.foreign-collection',
      `A transaction of a record store took a collection of another kind: ${collection.name}`,
      {
        collection: collection.name,
        connection: collection.store.name,
        driver: collection.store.tech,
        hint: 'A transaction reads and writes only the collections of its own store.',
        fix: 'Pass a collection of the store that runs the transaction (store.collection(name)).',
      },
    );
  }

  private _read(collection: StoreCollection, record: StoreRecord): void {
    if (!this._reads.has(record)) {
      throw new DeveloperError(
        'leyyo.record.sql.not-read',
        'A transaction replaces or removes only records it read itself',
        {
          key: record.key,
          collection: collection.name,
          hint: 'A record read in the transaction is locked until it ends; one read outside it could change in between.',
          fix: 'Read the record with tx.get(collection, key) inside the same transaction, then replace or remove what it returned.',
        },
      );
    }
  }
}

/** A collection of a SQL record store: a table of its schema. */
export class SqlStoreCollection extends StoreCollection<string> {
  /** `select` is built in the query (`SqlBuilder.select`), so only the paths cross the network. */
  protected override readonly canSelectNatively: boolean = true;
  private readonly _store: SqlRecordStore;

  /**
   * Takes the store and the name.
   * @throws {DeveloperError} `leyyo.record.store.invalid-collection`.
   */
  constructor(store: SqlRecordStore, name: string) {
    super(store, name);
    this._store = store;
  }

  /** The qualified, quoted name of the table. */
  get native(): string {
    return this._store.table(this.name);
  }

  /** The qualified, quoted name of the table. */
  get table(): string {
    return this.native;
  }

  /**
   * Creates the table unless it exists; run by a command, never on connect. Stores that create it
   * at once all succeed (`_create`).
   */
  async ensureTable(): Promise<void> {
    const schema = this._store.schema;
    const ofSchema = schema === undefined ? [] : (this._dialect.createSchema?.(schema) ?? []);
    for (const statement of [...ofSchema, ...this._dialect.createTable(this.table, this.name)]) {
      await this._create(statement);
    }
  }

  /** Reads a record and locks its row until the transaction of the session ends. */
  async lockedRead(session: SqlSession, key: string): Promise<StoreRecord | undefined> {
    const d = this._dialect;
    const rows = await this._run(
      key,
      d.locked(this._columns(), this.table, `d.${d.quote('key')} = ${d.placeholder(1)}`),
      [key],
      session,
    );
    return rows[0] === undefined ? undefined : this._record(rows[0]);
  }

  /**
   * Inserts a row in the session.
   * @throws {StoreExistsError} When the key, or the value of a unique index, is taken.
   */
  async insertIn(session: SqlSession, key: string, value: StoreValue): Promise<string> {
    const d = this._dialect;
    const cas = newCas();
    await this._run(
      key,
      `INSERT INTO ${this.table} (${this._keyColumns()}) VALUES (${d.placeholder(1)}, ` +
        `${d.jsonParam(d.placeholder(2))}, ${d.placeholder(3)})`,
      [key, JSON.stringify(value), cas],
      session,
    );
    return cas;
  }

  /**
   * Updates a row in the session, guarded by a CAS when given; how many rows changed. Placeholders
   * run in the order of the text, for drivers whose `?` have no numbers.
   */
  async updateIn(
    session: SqlSession,
    key: string,
    value: StoreValue,
    cas: string | undefined,
    next = newCas(),
  ): Promise<number> {
    const d = this._dialect;
    const guard = cas === undefined ? '' : ` AND ${d.quote('cas')} = ${d.placeholder(4)}`;
    const result = await this._runAll(
      key,
      `UPDATE ${this.table} SET ${d.quote('value')} = ${d.jsonParam(d.placeholder(1))}, ` +
        `${d.quote('cas')} = ${d.placeholder(2)} WHERE ${d.quote('key')} = ${d.placeholder(3)}${guard}`,
      [JSON.stringify(value), next, key, ...(cas === undefined ? [] : [cas])],
      session,
    );
    return result.affected;
  }

  /** Deletes a row in the session, guarded by a CAS when given; how many rows went. */
  async deleteIn(session: SqlSession, key: string, cas: string | undefined): Promise<number> {
    const d = this._dialect;
    const guard = cas === undefined ? '' : ` AND ${d.quote('cas')} = ${d.placeholder(2)}`;
    const result = await this._runAll(
      key,
      `DELETE FROM ${this.table} WHERE ${d.quote('key')} = ${d.placeholder(1)}${guard}`,
      [key, ...(cas === undefined ? [] : [cas])],
      session,
    );
    return result.affected;
  }

  protected async readOne(key: string): Promise<StoreRecord | undefined> {
    const d = this._dialect;
    const rows = await this._run(
      key,
      `SELECT ${this._columns()} FROM ${this.table} d WHERE d.${d.quote('key')} = ${d.placeholder(1)}`,
      [key],
    );
    return rows[0] === undefined ? undefined : this._record(rows[0]);
  }

  protected async readMany(keys: readonly string[]): Promise<(StoreRecord | undefined)[]> {
    const d = this._dialect;
    const list = keys.map((_k, i) => d.placeholder(i + 1)).join(', ');
    const rows = await this._run(
      undefined,
      `SELECT ${this._columns()} FROM ${this.table} d WHERE d.${d.quote('key')} IN (${list})`,
      keys,
    );
    const byKey = new Map(rows.map((r) => [String(this._field(r, 'key')), this._record(r)]));
    return keys.map((k) => byKey.get(k));
  }

  protected async checkExists(key: string): Promise<boolean> {
    const d = this._dialect;
    const rows = await this._run(
      key,
      `SELECT ${d.quote('key')} FROM ${this.table} WHERE ${d.quote('key')} = ${d.placeholder(1)}`,
      [key],
    );
    return rows.length > 0;
  }

  protected async writeNew(key: string, value: StoreValue): Promise<string | undefined> {
    return this.insertIn(this._store.session(), key, value);
  }

  protected async writeReplace(
    key: string,
    value: StoreValue,
    options: StoreWriteOptions,
  ): Promise<string | undefined> {
    const cas = newCas();
    const affected = await this.updateIn(this._store.session(), key, value, options.cas, cas);
    await this._matched(key, affected);
    return cas;
  }

  /** In a transaction: the row is updated when it exists, else inserted. */
  protected async writeUpsert(key: string, value: StoreValue): Promise<string | undefined> {
    return this._inTransaction(key, async (session) => {
      const found = await this.lockedRead(session, key);
      if (found === undefined) {
        return this.insertIn(session, key, value);
      }
      const cas = newCas();
      await this.updateIn(session, key, value, undefined, cas);
      return cas;
    });
  }

  /** Reads the row locked, applies the patch and writes it back, in one transaction. */
  protected async writePatch(
    key: string,
    patch: StorePatch,
    options: StoreWriteOptions,
  ): Promise<string | undefined> {
    return this._inTransaction(key, async (session) => {
      const found = await this.lockedRead(session, key);
      if (found === undefined) {
        throw new StoreMissingError({
          connection: this.store.name,
          driver: this.store.tech,
          key,
          collection: this.name,
        });
      }
      if (options.cas !== undefined && options.cas !== found.cas) {
        throw new StoreChangedError({
          connection: this.store.name,
          driver: this.store.tech,
          key,
          collection: this.name,
        });
      }
      const cas = newCas();
      await this.updateIn(session, key, storePatcher.apply(found.value, patch), undefined, cas);
      return cas;
    });
  }

  protected async writeRemove(key: string, options: StoreWriteOptions): Promise<void> {
    const affected = await this.deleteIn(this._store.session(), key, options.cas);
    await this._matched(key, affected);
  }

  /**
   * A counter is a record `{ value }`, read locked and written in one transaction; two first
   * increments at once insert once, the other one tries again.
   */
  protected async writeIncrement(key: string, delta: number, initial: number): Promise<number> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this._inTransaction(key, async (session) => {
          const found = await this.lockedRead(session, key);
          if (found === undefined) {
            await this.insertIn(session, key, { value: initial });
            return initial;
          }
          const next = Number(found.value['value'] ?? 0) + delta;
          await this.updateIn(session, key, { ...found.value, value: next }, undefined);
          return next;
        });
      } catch (e) {
        if (!(e instanceof StoreExistsError) || attempt > 0) {
          throw e;
        }
      }
    }
  }

  /**
   * The rows of a query. An ordered query is read in a total order, with a window (`limit`,
   * `offset`) or without: the key is its last order term, in the direction of the term before it
   * (`storeMatcher.keyDirection`), so rows with equal order values come in one order on every SQL
   * store, its pages never skip or repeat a row that did not change (`OFFSET … FETCH` and
   * `LIMIT … OFFSET` are stable only under a unique `ORDER BY`), and an index of the paths read
   * backward gives a descending order as it gives the ascending one forward. A query without an
   * `orderBy` gets no order, with a window or without: no sort is added to it. A keyset page
   * (`after`) adds the condition of the rows after the place, over the same keys and the key
   * column (`SqlBuilder.after`).
   *
   * A descending first term after a value that is there is read in two statements
   * (`SqlBuilder.isSplit`): the rows that have the field, with a bound on its first key, so the
   * index is read from the place on; then, only when they came short of the limit, the rows
   * without the field, which come last.
   */
  protected async readQuery(query: StoreQuery): Promise<StoreRecord[]> {
    const { after, limit } = query;
    const isSplit =
      after !== undefined && this._dialect.builder('').isSplit(query.orderBy ?? [], after);
    const rows = [...(await this._readRows(query, isSplit ? 'valued' : 'all'))];
    if (isSplit && (limit === undefined || rows.length < limit)) {
      const rest = limit === undefined ? {} : { limit: limit - rows.length };
      rows.push(...(await this._readRows({ ...query, ...rest }, 'missing')));
    }
    return rows.map((r) => this._record(r));
  }

  /**
   * The rows of one statement of `readQuery`. Where the database holds whole rows in a sort and
   * fails on a row too big for it (MySQL, a value of about a mebibyte), the ordered read is tried
   * again in two steps of one statement (`SqlDialect.deferred`): the first try stays the plain
   * statement, because it is the one an index answers without a sort, a page at a time.
   *
   * The store remembers the shape of a read that failed so (its table, conditions and order:
   * `DeferredReads`), and sends the next reads of the shape in two steps at once: every page of a
   * loop would pay the failed try else. The memory is bounded, the plain statement is tried
   * again after a number of reads, and an index made on the table forgets its shapes.
   */
  private async _readRows(
    query: StoreQuery,
    part: SqlAfterPart,
  ): Promise<readonly Record<string, unknown>[]> {
    const plain = this._readStatement(query, part, false);
    const memory = this._store.deferring;
    const twoSteps = (): Promise<readonly Record<string, unknown>[]> => {
      const deferred = this._readStatement(query, part, true);
      return this._run(undefined, deferred.statement, deferred.parameters);
    };
    if (memory.take(this.table, plain.shape)) {
      return twoSteps();
    }
    let rows: readonly Record<string, unknown>[];
    try {
      rows = await this._run(undefined, plain.statement, plain.parameters);
    } catch (e) {
      if (!this._isDeferrable(query, e)) {
        throw e;
      }
      // The database sorted whole rows and one did not fit: the keys sorted alone, then the rows.
      memory.add(this.table, plain.shape);
      return twoSteps();
    }
    // The plain statement is answered (again): the shape is not read in two steps.
    memory.drop(this.table, plain.shape);
    return rows;
  }

  /**
   * Whether an ordered read that failed with `e` is tried again in two steps: the dialect has
   * `deferred` and says the error is a row too big for its sort (`SqlDialect.isSortOverflow`).
   */
  private _isDeferrable(query: Pick<StoreQuery, 'orderBy'>, e: unknown): boolean {
    const d = this._dialect;
    return (query.orderBy ?? []).length > 0 && d.deferred !== undefined && d.isSortOverflow(e);
  }

  /**
   * A statement of `readQuery` with its parameters: the plain `SELECT ... ORDER BY`, or the two
   * steps of the dialect (`SqlDialect.deferred`) for an ordered query when `isDeferred`; `part`
   * is the part of the rows after the place it reads (`SqlBuilder.after`). The `shape` is the
   * text of its conditions and its order, without the place: one for every page of a read.
   */
  private _readStatement(
    query: StoreQuery,
    part: SqlAfterPart,
    isDeferred: boolean,
  ): { statement: string; parameters: readonly unknown[]; shape: string } {
    const d = this._dialect;
    const sql = d.builder('d.' + d.quote('value'));
    // In the order of the text, for `?` placeholders; the joins of the paths come last.
    const value = query.select === undefined ? undefined : sql.select(query.select);
    const matched = sql.where(query.where ?? []);
    const orderBy = query.orderBy ?? [];
    // A keyset page: the rows after the place, over the keys the order sorts by.
    const where =
      query.after === undefined
        ? matched
        : `${matched} AND ${sql.after(orderBy, query.after, `d.${d.quote('key')}`, part)}`;
    const keyDirection = storeMatcher.keyDirection(orderBy);
    const paths = orderBy.map((o) => sql.order(o.path, o.direction));
    const order = paths.length > 0 ? [...paths, this._keyOrder(keyDirection)] : paths;
    const shape = `${matched} ORDER BY ${order.join(', ')}`;
    const deferred = d.deferred?.bind(d);
    if (isDeferred && deferred !== undefined) {
      const statement = deferred({
        columns: this._columns(value),
        table: this.table,
        from: sql.from(),
        where,
        keys: orderBy.flatMap((o) =>
          sql.keys(o.path).map((expression) => ({ expression, direction: o.direction })),
        ),
        keyDirection,
        limit: query.limit,
        offset: query.offset,
      });
      return { statement, parameters: sql.parameters, shape };
    }
    const statement = [
      `SELECT ${this._columns(value)} FROM ${this.table} d${sql.from()} WHERE ${where}`,
      order.length > 0 ? `ORDER BY ${order.join(', ')}` : '',
      d.window(query.limit, query.offset, order.length > 0),
    ]
      .filter((p) => p !== '')
      .join(' ');
    return { statement, parameters: sql.parameters, shape };
  }

  protected async readCount(where: readonly StoreWhere[]): Promise<number> {
    const d = this._dialect;
    const sql = d.builder('d.' + d.quote('value'));
    const condition = sql.where(where);
    const rows = await this._run(
      undefined,
      `SELECT COUNT(*) AS n FROM ${this.table} d${sql.from()} WHERE ${condition}`,
      sql.parameters,
    );
    return Number(rows[0] === undefined ? 0 : (this._field(rows[0], 'n') ?? 0));
  }

  protected async readGroups(query: StoreGroupQuery): Promise<StoreGroupResult> {
    const d = this._dialect;
    const root = 'd.' + d.quote('value');
    // The groups that match, without the window; shared by the page and the total.
    const grouped = (
      select: (sql: ReturnType<SqlDialect['builder']>) => string,
      sql: ReturnType<SqlDialect['builder']>,
    ): string => {
      // Built in the order of the text (for `?` placeholders); the joins of the paths come last.
      const columns = select(sql);
      const where = sql.where(query.where ?? []);
      const groupBy = query.groupBy.map((p) => sql.groupKey(p));
      const having = (query.having ?? []).map((h) => {
        const value = query.values.find((v) => v.as === h.as);
        return value === undefined ? d.isTrue : `(${sql.having(sql.aggregate(value), h)})`;
      });
      return [
        `SELECT ${columns} FROM ${this.table} d${sql.from()} WHERE ${where}`,
        groupBy.length > 0 ? `GROUP BY ${groupBy.join(', ')}` : '',
        having.length > 0 ? `HAVING ${having.join(' AND ')}` : '',
      ]
        .filter((p) => p !== '')
        .join(' ');
    };
    const sql = d.builder(root);
    const statement = grouped(
      (b) =>
        [
          ...query.groupBy.map((p, i) => `${b.groupKey(p)} AS g${String(i)}`),
          ...query.values.map((v, i) => `${b.aggregate(v)} AS a${String(i)}`),
        ].join(', '),
      sql,
    );
    const ordered = new Set<string>();
    const order = (query.orderBy ?? []).map((o) => {
      const at = query.groupBy.indexOf(o.by);
      const alias =
        at === -1 ? `a${String(query.values.findIndex((v) => v.as === o.by))}` : `g${String(at)}`;
      ordered.add(alias);
      return d.order(alias, o.direction);
    });
    // The group keys name a group, so they end the order of every read with an order or a window
    // (`storeMatcher.hasGroupOrder`): groups that are equal in the order never change places, and
    // pages of groups never skip or repeat one (as the key does for records, `readQuery`).
    if (storeMatcher.hasGroupOrder(query)) {
      query.groupBy.forEach((_p, i) => {
        const alias = `g${String(i)}`;
        if (!ordered.has(alias)) {
          order.push(d.order(alias, 'asc'));
        }
      });
    }
    const page = [
      `SELECT * FROM (${statement}) t`,
      order.length > 0 ? `ORDER BY ${order.join(', ')}` : '',
      d.window(query.limit, query.offset, order.length > 0),
    ]
      .filter((p) => p !== '')
      .join(' ');
    const rows = await this._run(undefined, page, sql.parameters);
    const countSql = d.builder(root);
    // Without GROUP BY, an aggregate gives one group, also of no rows.
    const counted = grouped(
      () => (query.groupBy.length > 0 ? '1 AS one' : 'COUNT(*) AS n'),
      countSql,
    );
    const [total] = await this._run(
      undefined,
      `SELECT COUNT(*) AS n FROM (${counted}) t`,
      countSql.parameters,
    );
    return {
      groups: rows.map((r) => ({
        keys: query.groupBy.map((_p, i) => d.groupKey(this._field(r, `g${String(i)}`))),
        values: Object.fromEntries(
          query.values.map((v, i) => [v.as, d.groupValue(this._field(r, `a${String(i)}`))]),
        ),
      })),
      total: Number(total === undefined ? 0 : (this._field(total, 'n') ?? 0)),
    };
  }

  protected writeCollection(): Promise<void> {
    return this.ensureTable();
  }

  /** What exists of the table and its indexes, from the catalog (`SqlDialect.schemaQuery`). */
  protected override async readSchema(
    indexes: readonly StoreIndex[] = [],
  ): Promise<StoreSchemaState | undefined> {
    const d = this._dialect;
    const statement = d.schemaQuery?.(this.table, this.name, this._store.schema);
    if (statement === undefined) {
      return undefined;
    }
    const rows = await this._run(undefined, statement);
    const of = (kind: string): readonly Record<string, unknown>[] =>
      rows.filter((r) => String(this._field(r, 'kind')).trim() === kind);
    const made = new Map(
      of('index').map((r) => [String(this._field(r, 'name')), this._field(r, 'detail')]),
    );
    const details = new Map([...made].map(([name, detail]) => [name.toLowerCase(), detail]));
    // An index that exists under the name with a definition the dialect makes no more.
    const changed = indexes
      .filter((i) => {
        const name = i.name.toLowerCase();
        return details.has(name) && !d.isCurrentIndex(i, details.get(name));
      })
      .map((i) => i.name);
    return { hasCollection: of('table').length > 0, indexes: [...made.keys()], changed };
  }

  /**
   * Claims in one transaction: the due rows locked with `SKIP LOCKED` (`SqlDialect.claimable`), so
   * claimers at once take different rows, then each written with its claim. Without the dialect's
   * statement, or when its sort failed on a row too big for it (`SqlDialect.isSortOverflow`), the
   * CAS loop of `StoreCollection`.
   */
  protected override async writeClaim(claim: StoreClaim): Promise<StoreRecord[]> {
    const d = this._dialect;
    const claimable = d.claimable?.bind(d);
    if (claimable === undefined) {
      return super.writeClaim(claim);
    }
    const locked = this._inTransaction(claim.token, async (session) => {
      const sql = d.builder('d.' + d.quote('value'));
      const where = sql.where(this.claimWhere(claim));
      // The key breaks ties of the due time, so records due at once go in one order everywhere.
      const order = `${sql.order(claim.paths.due, 'asc')}, ${this._keyOrder()}`;
      const statement = claimable({
        columns: this._columns(),
        table: this.table,
        from: sql.from(),
        where,
        order,
        limit: claim.limit,
      });
      const rows = await this._run(undefined, statement, sql.parameters, session);
      const claimed: StoreRecord[] = [];
      for (const row of rows) {
        const record = this._record(row);
        const value = this.claimed(record.value, claim);
        const cas = newCas();
        await this.updateIn(session, record.key, value, undefined, cas);
        claimed.push({ key: record.key, value, cas });
      }
      return claimed;
    });
    try {
      return await locked;
    } catch (e) {
      if (!this._isDeferrable({ orderBy: [{ path: claim.paths.due, direction: 'asc' }] }, e)) {
        throw e;
      }
      // The sort of the due rows held their values and one did not fit: the transaction was
      // rolled back, and the CAS loop claims over `readQuery`, which sorts keys alone.
      return super.writeClaim(claim);
    }
  }

  /** Expires in one `DELETE` of the rows whose field is at or before `now`. */
  protected override async writeExpire(path: string, now: number): Promise<number> {
    const d = this._dialect;
    const sql = d.builder('d.' + d.quote('value'));
    const where = sql.where([{ path, op: 'lte', values: [now] }]);
    const result = await this._runAll(
      undefined,
      d.deleteWhere(this.table, where, sql.from()),
      sql.parameters,
    );
    return result.affected;
  }

  protected async writeIndex(index: StoreIndex): Promise<void> {
    // Another index, another plan: what was remembered of the sorts that failed is forgotten.
    this._store.deferring.clear(this.table);
    for (const statement of this._dialect.createIndex(this.table, index)) {
      try {
        await this._create(statement);
      } catch (e) {
        if (!this._dialect.isExistingIndex(e)) {
          throw e;
        }
      }
    }
  }

  /**
   * Runs a statement that creates something unless it exists. The check and the creation are not
   * one step on every database, so of two stores that run it at once one may fail on what the
   * other just made (`SqlDialect.isCreateRace`), or be stopped as a deadlock. That one runs the
   * same statement again, whose check now sees the winner's object. A name that something else
   * holds (a view) still fails then, and the last error is thrown; every other error at once.
   */
  private async _create(statement: string): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      try {
        await this._run(undefined, statement);
        return;
      } catch (e) {
        const isRace =
          e instanceof StoreAbortedError ||
          (e instanceof BaseError && this._dialect.isCreateRace(e));
        if (!isRace || attempt >= CREATE_TRIES) {
          throw e;
        }
      }
    }
  }

  private get _dialect(): SqlDialect {
    return this._store.dialect;
  }

  /** The key, the value (or the expression that stands for it) and the CAS of a record. */
  private _columns(value = `d.${this._dialect.quote('value')}`): string {
    const d = this._dialect;
    return `d.${d.quote('key')} AS ${d.quote('key')}, ${value} AS ${d.quote('value')}, d.${d.quote('cas')} AS ${d.quote('cas')}`;
  }

  /** The key as an order term: unique, so an order that ends with it is total. */
  private _keyOrder(direction: 'asc' | 'desc' = 'asc'): string {
    return `d.${this._dialect.quote('key')} ${direction === 'asc' ? 'ASC' : 'DESC'}`;
  }

  private _keyColumns(): string {
    const d = this._dialect;
    return `${d.quote('key')}, ${d.quote('value')}, ${d.quote('cas')}`;
  }

  /** A column of a row, also when the driver changed the case of its name (Oracle). */
  private _field(row: Record<string, unknown>, name: string): unknown {
    return name in row ? row[name] : row[name.toUpperCase()];
  }

  private _record(row: Record<string, unknown>): StoreRecord {
    return {
      key: String(this._field(row, 'key')),
      value: this._dialect.value(this._field(row, 'value')),
      cas: String(this._field(row, 'cas')),
    };
  }

  /**
   * Turns a write that matched nothing into the reason.
   * @throws {StoreMissingError} When there is no record of the key.
   * @throws {StoreChangedError} When there is one, with another CAS.
   */
  private async _matched(key: string, matched: number): Promise<void> {
    if (matched > 0) {
      return;
    }
    if (await this.checkExists(key)) {
      throw new StoreChangedError({
        connection: this.store.name,
        driver: this.store.tech,
        key,
        collection: this.name,
      });
    }
    throw new StoreMissingError({
      connection: this.store.name,
      driver: this.store.tech,
      key,
      collection: this.name,
    });
  }

  private async _inTransaction<T>(
    key: string,
    work: (session: SqlSession) => Promise<T>,
  ): Promise<T> {
    return this._store.transact({ key, collection: this.name }, work);
  }

  private async _run(
    key: string | undefined,
    statement: string,
    parameters: readonly unknown[] = [],
    session: SqlSession = this._store.session(),
  ): Promise<readonly Record<string, unknown>[]> {
    return (await this._runAll(key, statement, parameters, session)).rows;
  }

  private async _runAll(
    key: string | undefined,
    statement: string,
    parameters: readonly unknown[] = [],
    session: SqlSession = this._store.session(),
  ): Promise<SqlRun> {
    return this._store.mapped(
      { collection: this.name, ...(key === undefined ? {} : { key }) },
      () => session.run(statement, parameters),
    );
  }
}
