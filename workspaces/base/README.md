<!-- prettier-ignore-start -->
<!-- banner:start -->
```text
                                                   ░██
                                                   ░██
░██░████░███████  ░███████  ░███████ ░██░████░████████
░███   ░██    ░██░██    ░██░██    ░██░███   ░██    ░██
░██    ░█████████░██       ░██    ░██░██    ░██    ░██
░██    ░██       ░██    ░██░██    ░██░██    ░██   ░███
░██     ░███████  ░███████  ░███████ ░██     ░█████░██
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

Stability: stable — follows semantic versioning from 1.0.

# @leyyo/record

The records of the Leyyo platform: one contract for leyyo's own persistence. The features of leyyo
(locks, delayed jobs, schedules, webhook deliveries, flow runs, signed links, idempotency keys,
sessions, upload parts, the outbox) keep their state as records: a key, a revision, a few indexed
fields and a JSON body. They write against this package once, and every database that has a record
store runs them: PostgreSQL, MySQL, SQL Server, Oracle (`@leyyo/record-sql` and its drivers),
MongoDB, Couchbase, Cosmos DB, DynamoDB, Firestore (`@leyyo/record-document` and its drivers), and
the memory store of `@leyyo/record/testing`. `@leyyo/entity` builds its repositories on the same
stores.

The package has two layers:

- **Record stores** (`RecordStore`, `StoreCollection`, `recordStores`): a named connection to a
  database and its collections, with writes by CAS, queries checked against the filter operators
  of `@leyyo/entity-types`, claims, expiry, the store's clock, transactions where the database has
  them, and the capabilities a store says it has. A driver package implements them once.
- **Record collections** (`RecordCollection`): a typed collection of system records on a record
  store, below.

## Record stores

```ts
import { recordStores } from '@leyyo/record';
import { PostgresRecordStore } from '@leyyo/record-postgres';

PostgresRecordStore.create().database('main').attach(); // the record store `main`
const store = recordStores.get('main');
```

- A store is attached once by name (`main` by default) and found with `recordStores.get(name?)`.
- `store.capabilities` says what the database does natively (`hasUniqueIndexes`,
  `hasTransactions`, and `hasConcurrentIndexes`: `ensureIndex` calls may run at the same time and
  are faster for it, only DynamoDB so far; missing means one after the other:
  `collection.ensureIndexes([...])` does the one or the other, and `RecordCollection.ensure` uses
  it); `store.recordCapabilities` how it gives `claimDue`, `expire` and the clock (`native`,
  `fallback` or `none`).
- Tests use `MemoryRecordStore` of `@leyyo/record/testing`; every store runs the shared suites of
  `@leyyo/record-testing`. A memory store is open from its creation, so a test needs no
  `.connect()` (`MemoryRecordStore.create().attach()`); after `close()` its calls fail with
  `StoreUnavailableError`, for a test of a store that is down (record-t10).
- A store may be attached later than the start: inside a bootstrap or a ready hook of the
  application (a driver chosen by the config), or while the application runs. `RecordStoreHost`
  opens it as it is attached, nothing to declare (no `before: [RecordStoreHost]`, though that works
  too, record-t46): it has its health check and closes at shutdown, and a call made while its open
  is under way waits for that open (`store.ensureOpen()`, which every operation calls) instead of
  failing as unavailable. During the start a store that cannot open still stops it, with the
  error of its open (the `ready` or `verify` hook `RecordStoreHost.connectLate`); while the
  application runs the failure is logged as an error and the next call tries again (record-t40 …
  record-t45, record-t47, record-t48). `@leyyo/record` must be imported before
  `lifecycle.start()`, as every package with hooks.

## Connection scope

`store.connectionScope` (`RecordConnectionScope`) says how long the client under a store lives:
`process`, one client shared by every call until shutdown (Node.js), or `request`, one client per
request, for a runtime that forbids reusing a socket across requests (Cloudflare Workers). The
memory store is always `process`; a store over a connection of another package
(`PooledRecordStore`: the document and SQL adapters, ClickHouse of leyyo/entity-mono) takes the `connectionScope` of
that connection (`@leyyo/sql`, `@leyyo/document`), `process` when it does not say (entity-t644).

- With `request`, what `native` of the connection holds (the client of the driver's library) may
  belong to the current request only: read it where it is used, never keep it in a field or across
  requests. The connection itself (`store.native`) is one object for the process.
- **Behaviour change (2026-12-25):** an open that a caller gives up at `CONNECTIONS_OPEN_TIMEOUT_MS` is
  aborted: it fails at once with `StoreUnavailableError` (reason `aborted`), and the next call opens again
  instead of waiting for the hung one (record-t110, record-t111).
- An adapter says which scopes it runs on with the protected getter `connectionScopes`; every
  adapter today runs `process` only. A store whose connection has a scope its adapter does not run
  stops the start at `connect` with the developer error `leyyo.record.store.unsupported-scope`
  (params `connection`, `driver`, `adapter`, `scope`, `scopes`), so a client per request is never kept
  for the process (entity-t644). Leave `connectionScope` out of the options of that connection.
- An adapter author adds `request` only when the adapter never keeps the client beyond a request
  (its statements and transactions included); `connectionScopes` is a getter, since `connect`
  asks it:
  ```ts
  class MyRecordStore extends PooledRecordStore<MyConnection> {
    protected override get connectionScopes(): readonly RecordConnectionScope[] {
      return ['process', 'request'];
    }
  }
  ```
- `RecordConnectionScopeItems` lists the values; the literal is defined as
  `leyyo.record.RecordConnectionScope`, with a text per value.

## Health and metrics

`RecordStoreHost` opens every attached store at the start and gives it a non-critical health check,
`record-store-<name>`
(`ping()` of the store), registered once per process through `healthChecks` of `@leyyo/core` (entity-t385, entity-t386). A
store that cannot be reached makes the service `DEGRADED`, not `DOWN`; the report shows the
store's connection (`required`, `usedBy`). The check runs once the application has imported
`@leyyo/app-infra`, which plugs itself into the core; `@leyyo/record` never depends on it (entity-t750). The
package has no metrics of its own: the stores measure through the areas they are built on
(`@leyyo/document`, `@leyyo/sql`, ...). Tests read the check from the recorder of
`testTool.infra()` (`@leyyo/core/testing`).

## Record collections

System records on any record store of `@leyyo/record`: the jobs, deliveries, leases, upload parts
and idempotency keys that features keep for themselves. A thin layer over `RecordStore` without
the meanings of an entity (no cache, events, outbox, history, trash, isolation or schema
versions), so a feature writes no SQL or document driver of its own: it defines its collection
once and runs on every database the record stores run on.

### Defining a collection

```ts
import { RecordCollection } from '@leyyo/record';

interface Job {
  state: 'pending' | 'done';
  dueAt: number; // milliseconds since the epoch
  claim?: string;
  claimUntil?: number | null;
  expiresAt?: number;
}

export const jobs = RecordCollection.define<Job>({
  namespace: 'delayed', // the feature
  name: 'jobs', // the table is leyyo_delayed_jobs
  store: 'main', // the record store, `main` when left out
  indexes: [{ name: 'state', fields: ['state'] }],
  ttl: 'expiresAt', // indexed as `ttl`
  claims: { due: 'dueAt', token: 'claim', until: 'claimUntil' }, // `due` indexed as `due`
});
```

- **Names.** The table or collection is `{prefix}{namespace}_{name}`; the prefix is
  `RECORD_TABLE_PREFIX` (`RecordsConfig`), `leyyo_` by default, snake_case ending with `_`, or empty.
  Indexes are `ix_{table}_{index}`. Every part is snake_case and every name at most 63 characters
  (PostgreSQL's limit, the shortest): a name that breaks it is the developer error
  `leyyo.record.invalid-name` at `define` (checked with the default prefix) and again at
  `start` with the configured one (`leyyo.record.invalid-prefix` for a prefix of another
  form). `define` reads no config; the name is resolved on first use.
- **`start()`** finds the record store and checks its capabilities (below): a collection with a
  TTL or claims needs the clock, a TTL needs `expire`, claims need `claimDue`. A store that has
  `none` of one stops the start with `leyyo.record.store.no-capability`, naming it. Call it at
  bootstrap after the store connects; any other call finds the store on first use too, without
  the check below.
- **The schema step.** `define` adds the collection to the schema step of its namespace and
  record store in `schemaSteps` of `@leyyo/core`: `records.{namespace}.{store}`, the namespace in
  kebab-case (`records.delayed.main`, `records.caller-session.audit`). So `leyyo run core.schema`
  makes the table and indexes of every collection the application defined, with no code in the
  feature; `--step records.delayed.main` runs one step, `--dry-run` prints its plan, one line per
  collection, with the prefix of the loaded config:

  ```text
  records.delayed.main --dry-run: nothing changed
    collection leyyo_delayed_jobs, index ix_leyyo_delayed_jobs_parked (state, parkedMs, id), index ix_leyyo_delayed_jobs_due (dueAt)
    collection leyyo_delayed_job_refs, index ix_leyyo_delayed_job_refs_ref (ref, jobId), index ix_leyyo_delayed_job_refs_job (jobId)
  ```

  A unique index reads `unique index`, a partial one ends with `partial`. The step runs `ensure()`
  of each collection, which runs up to 3 times by itself (below). A collection defined again with the same
  namespace, name and store (two features, or two copies of one feature store) replaces the one in
  the step, so it is made once and the step is added once. A store name that is not kebab-case is
  `leyyo.record.invalid-store` at `define`.

- **The start makes and checks the schema.** `start()` then makes the table and its indexes where
  `schemaSteps.isOnStart()` of `@leyyo/core` says so (the feature's own key first, then
  `SCHEMA_ON_START`; by default in `development` and `test`, never in `staging`, `production` or a
  run of `leyyo run`), with the retries of `ensure()`, so a developer needs neither the command nor
  `shouldCreateCollections` (entity-t737, entity-t740). A feature with a key of its own (`DELAYED_SCHEMA_ON_START`) hands it
  over at `define`, read when `start()` runs: `schemaOnStart: () =>
config.get(DelayedSchemaConfig).onStart`; its `false` keeps the start from making the table,
  `undefined` falls back to `SCHEMA_ON_START` (entity-t740). It then
  checks that the table or collection and its indexes exist, in the database's catalog
  (`StoreCollection.inspect` of `@leyyo/record`). In staging and production a service started
  before `leyyo run core.schema` stops there with the developer error
  `leyyo.record.missing-collection` (params `table`, `hasCollection` and the missing
  `indexes`; the fix names `leyyo run core.schema` with the step, `SCHEMA_ON_START` and the feature
  store's `shouldCreateCollections`), instead of starting and meeting the database's own error at
  its first write. A feature store that makes its collections itself right after the start
  (`shouldCreateCollections`, then `ensure()`) starts them with `start({ shouldCheck: false })`,
  which neither makes nor checks them, or calls `ensure()` first. How each store checks:

  | Store                                     | Check                                                                                                     |
  | ----------------------------------------- | --------------------------------------------------------------------------------------------------------- |
  | PostgreSQL                                | `pg_class` and `pg_index`, in the store's schema or `current_schema()`                                    |
  | MySQL 8                                   | `information_schema.TABLES` and `.STATISTICS`, in the store's schema or `DATABASE()`                      |
  | SQL Server                                | `sys.tables` and `sys.indexes` by `OBJECT_ID` of the table                                                |
  | Oracle                                    | `all_tables` and `all_indexes` of the schema or the current one                                           |
  | MongoDB                                   | `listCollections` and `listIndexes`; MongoDB makes a collection on the first write, but never its indexes |
  | memory                                    | not checked (a collection is made on first use); `.strictSchema(true)` of its setup checks, for tests     |
  | Couchbase, Cosmos DB, DynamoDB, Firestore | not checked: `@leyyo/document` has no way to ask yet, so the first write meets a missing object as before |
  | ClickHouse                                | not checked (a replica; no record collection with a TTL or claims runs on it)                             |

- **`ensure()`** creates the table and its indexes unless they exist, once; never on every
  connect (entity-t737). Pods (or Jobs) that run it together race on PostgreSQL's catalog, where
  `CREATE ... IF NOT EXISTS` fails against a creation still running (`pg_type_typname_nsp_index`,
  `type ... already exists`), so a failed run goes again, up to 3 times in all: the next finds the
  objects. A failure that stays (a missing permission) is thrown by the last try, a developer
  error at once; a feature store needs no retry of its own (entity-t743). **`plan()`** is the collection's line of the
  step's plan.
- **Config first.** A script or a test that uses a record collection outside an application loads
  the config first (`config.load(...)`, as `lifecycle.start` does), since the table prefix is read
  from it; otherwise the first use fails with "Config is read before it is loaded".

### Reading and writing

| Call                                                        | What it does                                                                                                                                                                                                            |
| ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `get(key)`                                                  | the record, or `undefined` (also when it expired)                                                                                                                                                                       |
| `insertIfAbsent(key, value)`                                | `{ isInserted, record }`: inserts, or returns the record there; an expired one is removed first, under its revision                                                                                                     |
| `update(key, value, revision)`                              | replaces at the revision read; `RecordConflictError` (409) when it moved on or is gone                                                                                                                                  |
| `remove(key, revision?)`                                    | removes at the revision read, or as it is without one; `RecordConflictError` the same way                                                                                                                               |
| `upsert(key, value)`                                        | writes the record whether or not one is there; a lost race reads and writes again                                                                                                                                       |
| `modify(key, change)`                                       | reads, hands the value to `change`, writes what comes back at that revision (inserts, replaces, or removes on `undefined`); again on a race                                                                             |
| `insertMany(entries)`                                       | `insertIfAbsent` of each `{ key, value }`, in order: in one transaction, all or none, where the store has them; else one by one (record-t9)                                                                             |
| `join(tx)`                                                  | the collection inside a transaction of its store (below)                                                                                                                                                                |
| `transaction(work)`                                         | runs `work` with the collection joined to a new transaction of its store                                                                                                                                                |
| `find({ where, orderBy, limit, offset?, after?, select? })` | the live records; conditions and orders only on indexed fields (`leyyo.record.not-indexed`), `limit` 1 to 1000, a page with `offset` or, over a set that changes, with `after` (`storeMatcher.position(last, orderBy)`) |
| `count(where?)`                                             | how many live records match, on indexed fields: the total of a paged list                                                                                                                                               |
| `claimDue({ limit, leaseMs, token?, where?, now? })`        | claims the due records atomically (below), at the store's clock or at `now`                                                                                                                                             |
| `expire({ field?, now? })`                                  | removes the expired records, or those whose indexed `field` is at or before `now` (the store's clock without it); how many went                                                                                         |
| `now()`                                                     | the store's clock                                                                                                                                                                                                       |

A record comes as `{ key, value, revision }`; the revision is the store's CAS.

- **Pages.** `find` with `offset` (a whole number from 0; give an `orderBy` with it) and `count`
  with the same conditions make a paged list with its total. `select` reads only the given dotted
  paths of each record, indexed or not, with the key and the revision (the document stores push it
  down; the SQL and memory stores leave the rest out after reading), so a record read so can still
  be removed by its revision or without one (entity-t741).
- **Keyset pages.** `find` with `after` (`{ values, key }` of the last record read:
  `storeMatcher.position(last, orderBy)`) gives the records strictly after that place in the
  order of the query; only with an `orderBy`, never with an `offset`
  (`leyyo.record.store.invalid-after`). A loop over a set that changes while it is read pages so:
  a record that leaves an earlier page moves nothing. The SQL stores seek in the statement; the
  stores on `@leyyo/document` hand the place to the document layer, which seeks where the
  database can (the README of the repository, "Keyset pages"; record-t64, record-t73,
  record-t74). A store of your own gets `after` in `readQuery` and answers it itself; a page
  that comes back with the record of its place is refused as the developer error
  `leyyo.record.store.ignored-after`, which names the store whose find reads no `after`
  (record-t85). The key ends the order in the direction of its last field, in every store
  (`storeMatcher.keyDirection(orderBy)`).
- **A time the caller gives.** A store whose contract passes the time in (a sender's round read
  from `now()` once, a purge before a given time) gives it as `now` to `claimDue` and `expire`;
  `expire({ field })` removes by an indexed time field that is no TTL, so those records never read
  as missing before the purge (entity-t742).
- **Races of the database.** A write the database stops against another one at once and rolls back
  (`StoreAbortedError`; MySQL stops one of two inserts of one key so) runs again:
  `insertIfAbsent` reads again, `update` and `remove` write again, up to 3 times in all; a stale
  revision stays a `RecordConflictError` (entity-t744). A feature store needs no retry of its own
  for them.
- **The store's abort.** `StoreAbortedError` (409) is the one error of every store for "the
  database stopped this call for another write or transaction, nothing of it was written, the
  same call may be tried again": a deadlock or a serialization failure of a SQL database
  (`SqlDeadlockError` of `@leyyo/sql`: PostgreSQL 40001 and 40P01, MySQL 1213 and 1205, SQL Server
  1205 and 3960, Oracle ORA-00060 and ORA-08177) and an aborted or conflicting transaction of a
  document store (`DocumentConflictError` of `@leyyo/document`: Firestore ABORTED, a cancelled
  DynamoDB transaction, Cosmos DB 449, a CouchDB 409 that is no revision of the caller). The
  driver's error is its cause; its params name the store (`connection`, `driver`) and, for a call
  of a collection, `collection` and `key`. It is not `StoreChangedError`: that one says the record
  moved (a CAS, also the one MongoDB or Couchbase checks inside a transaction), so the caller reads
  again before it writes; an abort says nothing about the record. A caller that owns the whole
  transaction tries it again as a whole; nothing here does that for it (record-t93, record-t94).

- **Read, change, write.** `modify(key, (v) => ({ count: (v?.count ?? 0) + 1 }))` is a counter,
  a set, any step that changes a record from its last value: it writes under the revision it
  read, and when another writer got there first it reads again and calls `change` again, up to
  10 times in all, waiting a random 5 to 200 ms (doubling) in between so writers that lost
  together spread out, then throws the `RecordConflictError`; so `change` is a pure function of the
  value it gets. `upsert` is `modify` with a value that does not depend on the last one. Both run
  on every store, by compare-and-set; writers at once lose no change (entity-t801, entity-t802).

- **TTL.** The TTL field holds the time the record expires (milliseconds since the epoch). An
  expired record reads as missing at once (`get`, `find`, `insertIfAbsent`, `claimDue`), whether
  or not `expire` ran; `expire` only frees the space. Run it from a scheduled job.
- **Claims.** `claimDue` claims up to `limit` records whose due field is at or before the store's
  `now`, whose claim is missing, `null` or ran out, and that match `where`, the earliest due first,
  and writes `token` and `now + leaseMs` into them. Claimers at once never get the same record (entity-t700). A
  claimer finishes a record with `update` or `remove` at the revision the claim returned; one that
  dies leaves it to be claimed again when the lease runs out.
- **Clock.** `now()` reads the store's clock and counts on from it for `clockRefreshMs` (10 s by
  default; `0` reads it every time) with the monotonic clock of the process, so due times, leases and
  TTLs are compared with one clock on every pod.

  **Behaviour change (2026-12-25):** a step of the pod's wall clock no longer moves `now()`; one of
  more than 500 ms makes it read the store's clock again (record-t117). Before, the step moved every
  TTL and lease for up to `clockRefreshMs`.

### Durability

A store is `durable` (it keeps its records across a restart of its database: every SQL and
document store, and the memory store as their stand-in in tests) or `ephemeral` (it may lose them:
a cache without disk). A collection says how long its records must live with `durability`:
`durable` by default, so an `ephemeral` store stops its first use with
`leyyo.record.store.ephemeral` (the outbox, flow runs, delayed jobs, scheduler runs, webhook
deliveries); `durability: 'ephemeral'` takes either, for state that may be lost (locks,
idempotency keys, rate counters, sessions). An adapter says its own with the `durability` getter
of `RecordStore` (record-t8).

`insertMany` writes its records with one statement each, in one transaction; a native
multi-row insert is added when a measurement asks for it.

**Behaviour change (2026-12-24):** the transaction of `insertMany` runs again when it lost a race
to another writer (a deadlock, a key taken meanwhile), up to 10 times in all with short random
waits; it wrote nothing before. Until then such a call failed with `StoreAbortedError`, on MySQL
also for keys nobody else wrote while the table was small. Deadlocks to the end are a
`RecordConflictError` (record-t107, record-t108). A transaction of the caller (`transaction`,
`join`) still runs once.

### Transactions

A collection joins a transaction of its record store with `join(tx)`: its reads see the
transaction's own writes, and its writes happen with the rest of the transaction or not at all.
Several collections of one store join the same transaction:

```ts
await recordStores.get().transaction(async (tx) => {
  await jobs.join(tx).upsert(jobKey, job);
  await marks.join(tx).insertIfAbsent(markKey, mark);
});

// One collection alone:
await jobs.transaction(async (view) => {
  const found = await view.get(jobKey);
  await view.modify(jobKey, (v) => ({ ...v, state: 'done' }));
});
```

- The view has `get`, `insertIfAbsent`, `update`, `remove`, `upsert`, `modify` and `insertMany`, as the
  collection has; an expired record reads as missing there too (entity-t805 to entity-t808).
- Nothing runs again inside a transaction: a record at another revision, or gone, is a
  `RecordConflictError` that rolls the whole transaction back, also when the database finds the
  race at the commit; the caller runs the transaction again if it wants to, with work that
  depends only on what it reads. `modify` there runs `change` once.
- Writes return no revision (the database gives it at the commit); `insertIfAbsent` returns
  `isInserted` and the value. Read the record after the commit for its revision.
- Await each transaction operation inside its callback. A retained transaction or collection view
  rejects operations once the callback exits, with `leyyo.record.store.closed-transaction`.
  Direct transaction methods also reject collections that belong to a different store.
- A collection joins only a transaction of its own store (`leyyo.record.foreign-transaction`). A
  store without transactions (ClickHouse) refuses `transaction` with
  `leyyo.record.store.no-transactions`; `store.capabilities.hasTransactions` says which have them.
- An area whose records must be written with the caller's own work takes the caller's
  transaction and joins it, instead of writing on its own afterwards.
- `tx.afterCommit(work)` runs `work` once the transaction committed, and never after a rollback;
  `store.afterCommit(work)` does it for the open transaction of the call, or at once without one.
  When the store joined a transaction of `@leyyo/sql`, both wait for the commit of that one.
  `store.isInTransaction` tells whether the call has one open.

**Behaviour change (2026-12-25): the open transaction of the database.** On an SQL store a call
inside an open transaction of its database (`@Transactional`, `database.transaction(...)`) runs in
it:

- Nothing is tried again there: `insertMany`, `insertIfAbsent` and claims run once, and a deadlock
  comes out as the `SqlDeadlockError` of `@leyyo/sql`, so `transaction(work, { retries })` of the
  caller runs the whole again. Before, `insertMany` went on after the database had rolled back the
  caller's earlier writes, and those were lost (record-t121).
- `insertIfAbsent` of a taken key leaves the transaction usable, on PostgreSQL too (record-t122).
- `insertMany` is all or none there too: it runs in a savepoint (`store.savepoint(work)`), so a caller
  that catches its error commits the rest without half of it (record-t137). The writes of collections
  and the savepoints of one transaction run one after another, also when they were called at once
  (`Promise.all`), so a write beside an `insertMany` that fails is kept (record-t140). A
  `store.transaction(work)` that runs while a savepoint begins is not kept apart from it: await it first.
- When the transaction (or a savepoint) ends while a write still waits, as after a `Promise.all` one of
  whose writes failed, that write is `leyyo.record.sql.transaction-ended` and nothing of it is written,
  also between the steps of `modify`, `insertIfAbsent`, `insertMany`, `claimDue` and `expire`
  (record-t142, record-t143). A counter counts all the same: it is never part of the transaction.
- Never await inside `store.savepoint(work)` a write that was called outside it (a promise both
  share): it waits for the savepoint, which waits for it. After 15 seconds behind one savepoint the
  write ends with `leyyo.record.sql.savepoint-wait` (record-t144). Behind an `insertMany` there is no
  such limit (record-t147).
- All of this holds from the first use of a store on, also when that use is inside the transaction and
  opens the store (record-t146).
- A write meets the row of now, also one another process committed after the transaction's first
  read, which MySQL's plain reads do not show: after a taken key, and after a lost race of `modify`
  and `upsert`, the record is read with a lock (`StoreCollection.getCurrent`, record-t133). On MySQL it is a
  shared one (`FOR SHARE`), as the refused insert left it, so transactions that meet one taken key at
  once do not deadlock (record-t138).
- Counters (`increment`), tables and indexes always run outside it, on connections of their own: a
  counter in it would block every other writer until the commit and could give a number twice after
  a rollback (record-t123, record-t126).
- `shouldJoinTransaction: false` of a collection keeps all its reads and writes outside, for records
  that other processes must see at once and a rollback must not undo: locks and leases, idempotency
  and message ids, sessions, claims, counts of attempts (record-t125). `store.outsideTransaction(work)`
  does it for one piece of work. It waits for the rows the open transaction
  holds, on MySQL and SQL Server also for its gaps: after a store collection's `upsert` of a new record
  or `patch` of a missing one (on MySQL also a `remove`), a new record of the same table whose key lies
  between the same two keys waits too.
- Such work takes a second connection while the transaction keeps its own. `@leyyo/sql` (from
  2026-12-26 on) leaves one connection of the pool free for it, so counters in many transactions at
  once wait their turn. A pool of one has none to leave: the work fails with
  `leyyo.record.sql.pool-too-small` (record-t134). With an older `@leyyo/sql` keep `pool.max` above the
  number of transactions open at once, or count before the transaction.
- It also cannot wait for the locks of its own transaction: `increment` of a counter whose row the
  transaction holds is `leyyo.record.sql.counter-in-transaction` (record-t136), and a missing index on a
  table it wrote (on MySQL, also read) is `leyyo.record.sql.index-in-transaction`; `ensure()` of what
  exists makes nothing (record-t135). A row is held after a write that changed it and a read with a
  lock, not after an insert that found it there or a write at another revision, but for MySQL (both)
  and SQL Server (the insert), whose locks stay; a rolled back `store.savepoint` gives its rows back
  (record-t139). Through a plain `database.savepoint` it is known only with a `@leyyo/sql` that has
  `rootTransaction` (record-t141); before, the counter waits there until the statement timeout.
- SQLite has one connection, so there everything stays in the open transaction (record-t128).

### Store capabilities

`claimDue`, `expire` and `now` are capabilities of the record store
(`RecordStore.recordCapabilities`), each `native`, `fallback` or `none`:

| Store      | `claimDue`                                                         | `expire`             | clock                                                      |
| ---------- | ------------------------------------------------------------------ | -------------------- | ---------------------------------------------------------- |
| PostgreSQL | native: `FOR UPDATE OF d SKIP LOCKED` with `LIMIT`                 | native: one `DELETE` | native: `clock_timestamp()`                                |
| MySQL 8    | native: `FOR UPDATE SKIP LOCKED` with `LIMIT`                      | native: one `DELETE` | native: `NOW(3)`                                           |
| SQL Server | native: `TOP (n)` with `UPDLOCK, READPAST, ROWLOCK`                | native: one `DELETE` | native: `SYSUTCDATETIME()`                                 |
| Oracle     | fallback: CAS loop (Oracle refuses `SKIP LOCKED` with a row limit) | native: one `DELETE` | native: `SYSTIMESTAMP`                                     |
| MongoDB    | fallback: CAS loop                                                 | fallback: sweep      | native: `localTime` of `hello`                             |
| Couchbase  | fallback: CAS loop                                                 | fallback: sweep      | native: `NOW_MILLIS()`                                     |
| Cosmos DB  | fallback: CAS loop                                                 | fallback: sweep      | native: `GetCurrentTimestamp()`                            |
| Firestore  | fallback: CAS loop                                                 | fallback: sweep      | fallback: the server time of a write (`leyyo_clock/clock`) |
| DynamoDB   | fallback: CAS loop                                                 | fallback: sweep      | fallback: the process clock (no server time)               |
| memory     | fallback: CAS loop                                                 | fallback: sweep      | native: the process clock, or the setup's `.clock(...)`    |
| ClickHouse | none                                                               | none                 | none (a replica, never the owner of records)               |

- The **CAS loop** reads the due records, writes each under the CAS it read (a record another
  claimer took fails its CAS and is left) and reads again while records were lost.
- The **sweep** removes each expired record under its CAS, so one written again meanwhile stays.
- **DynamoDB** has no clock to read: the pods need synchronized clocks (NTP, as on AWS), and a
  lease should be longer than their skew.
- Native TTL indexes (MongoDB, Cosmos DB, DynamoDB, Couchbase) need the document stores to write
  their own expiry form (a BSON date, a `ttl` in seconds, an expiry of the mutation), which
  `@leyyo/document` does not offer yet; until then the sweep removes them, and reads never depend
  on it (entity-t698).

### Testing

`@leyyo/record/testing` has `recordCollectionSuite(create)` on Vitest: writes by revision,
indexed queries, pages, counts and `select`, TTL, claims (also claimers at once) and the time a
caller gives, the clock and the start's strict schema check (with `SCHEMA_ON_START` off), on any
store. It runs on the memory stores always, and on PostgreSQL, MySQL, SQL Server, Oracle, MongoDB
and Couchbase when their keys are set (`test/servers.test.ts`). It loads the
config with default values when nothing loaded it.

### What a feature store implements on it

A feature (idempotency, locks, delayed jobs, webhooks) keeps its own small store in its own
monorepo:

- a `RecordCollection.define` with its namespace, name, the indexes of its queries, its TTL field
  and, for work that waits, its claim fields;
- `start()` at its bootstrap (`start({ shouldCheck: false })` when it makes its collections right
  after, with `shouldCreateCollections`); its schema step comes from `define`, so it needs none of
  its own (`records.{namespace}.{store}`);
- its state changes as `update` / `remove` at the revision it read, treating
  `RecordConflictError` as "someone else got there first";
- times from `now()` (due times, TTLs, leases), never from `Date.now()`;
- a scheduled `expire()` when it has a TTL.
