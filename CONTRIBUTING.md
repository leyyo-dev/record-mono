# Contributing

A Leyyo monorepo (the leyyo `mon` rules). Its packages live in `workspaces/<folder>` and each has its
own version; the root `workspaces` field lists them in build order. The developer tools (bump, commit,
publish, banner, generate) come from the global leyyo CLI (`npm i -g @leyyo/cli-runner`); nothing
a CI runs needs it.

## Dependencies

- `@leyyo/core` comes from the registry; it is a peer dependency of every package, and a dev
  dependency for its own tests.
- `@leyyo/document` (leyyo/document-mono) is a peer dependency of `@leyyo/record`: the query
  check takes the linear subset of regular expressions (`linearPattern`) from it. It is the base
  package only, no driver.
- `@leyyo/entity-types` (leyyo/entity-mono) is a peer dependency of `@leyyo/record`: the filter
  operators and report functions (`FilterOpItems`, `ReportFnItems`) are the contract the front
  ends share, so the store layer checks against the same lists. It is types and literal lists only.
- Each database has a driver workspace, `@leyyo/record-<database>`, that depends on its driver
  (`@leyyo/document-*` of leyyo/document-mono, `@leyyo/sql-*` of leyyo/sql-mono) and on the shared
  adapter of its kind (`@leyyo/record-document`, `@leyyo/record-sql`).
- `@leyyo/entity` (leyyo/entity-mono) builds its repositories on these stores; nothing here
  depends on it. The store layer and the drivers moved here from leyyo/entity-mono on 2026-12-07
  (`docs/stores.md` of leyyo/common-mono, section 3); their test ids kept their `entity-t` numbers.
- Inside this repository packages resolve to their source through the `@leyyo/record-mono`
  condition (tsconfig `customConditions`, Vitest `resolve.conditions`), in builds to `dist/`.
  Every Leyyo monorepo has its own condition, so packages of another one resolve to their `dist/`.

## Code

English, JSDoc on every export, `.ts` extensions in relative imports, `import type`, full
strictness, no `any`, standard TC39 decorators, `@leyyo/core` imported first. FQNs come from each
package's `src/namespace.ts` (prefix `leyyo.record`, made with `leyyo g fqn leyyo.record -w base`), never
typed by hand: `@Fqn(FQN)`, `@ErrorDef(FQN, { ... })` and `@Config(FQN, ...)` add the class name,
`FQN.of('X')` names anything else.

- Stores attached after `RecordStoreHost.connect` ran (decided 2026-12-23, record-39, the agent's
  own decision): the host opens what is attached late; the application declares nothing. The pool
  tells the host of every attach (`storePool.watch`, from the moment the host took its list until
  its shutdown hook; `recordStores.$testReset()` ends it too). Since 2026-12-23 that watch is the
  one of `@leyyo/core` 2.0.269 (`createAttachWatch`, a field of the pool as a data-source pool has
  it), and the host's list of late opens, its start flag and the loop of `connectLate` are the
  core's `begin`, `late` and `settle`; the pool is not a `DataSourcePool`, so it makes the watch
  itself, without a reset key of its own (the pool's reset puts it back). The host registers the store with
  `connections` of `@leyyo/core` and begins its open in the attach itself, and gives it its health
  check. `RecordStore.ensureOpen()` (called by `_guarded` of the store and of its collections)
  waits for an open that `connections` knows and that has not ended, so the order of the hooks
  does not matter and no second open is made. `RecordStoreHost.connectLate`, a hook of `ready` and
  of `verify`, waits for the late opens and throws the first failure, so the start fails with the
  store's own error (`StoreUnavailableError` of a driver), never silently; after `verify` a
  failure is logged as an error and the next call opens again. The shutdown hook closes every
  store of the pool, late ones included, and ends the watch. The other way, a hook with
  `before: [RecordStoreHost]`, works (the host is exported) but makes the application know the
  host; it stays allowed. An application that still calls `store.connect()` itself next to the
  host's open makes two `connect()` calls on the store; sharing two concurrent first calls is
  the adapter's (`PooledRecordStore` leaves it to its connection), so the application drops its
  own call.
  After the shutdown `ensureOpen` fails with `StoreUnavailableError` (`op: 'down'`) for a store
  that is not connected, where the operation's own name was given before.

- Paged reads (decided 2026-12-23, record-60; decided by proposal, by the session that works the
  todo, not by the user yet). Found on SQL Server 2025 by file-259: a `find` with `orderBy` and
  `offset` whose order values are equal repeated one record and left another out. Run on the old
  code, the suite test `record-t61` (30 records of two order values, pages of 4 and 7) lost and
  repeated records on SQL Server 2025, PostgreSQL 16 and MySQL 8.4 alike: every one of them says
  that pages are stable only under a unique `ORDER BY` (SQL Server: "the ORDER BY clause contains
  a column or combination of columns that are guaranteed to be unique"; PostgreSQL: different
  `LIMIT`/`OFFSET` values "will give inconsistent results" without a predictable order; MySQL:
  rows with identical `ORDER BY` values come "in any order", differently with a `LIMIT`).
  - The rule: an ordered query with a window (`limit`, `offset` or both) ends its order with the
    key of the record, ascending, in every store; the caller adds no field. The key is a column
    (or the document id), never a path of the value, so an `orderBy` cannot name it and there is
    no second term to leave out. A value field that repeats the key (`id`) in an `orderBy` is
    redundant from now on, not wrong.
  - Where it is done: the SQL stores in `SqlStoreCollection.readQuery` (one place for PostgreSQL,
    MySQL, SQL Server, Oracle and SQLite; `writeClaim` had it already), the memory store in its
    sort. The document stores had it in `@leyyo/document` already, and nothing changed here:
    MongoDB sorts by the paths and `_id`, Couchbase by the paths and `META().id`, Cosmos DB by
    the path and the id (its composite index), CouchDB and DynamoDB never sort in the database
    (the base sorts a scan by the paths, then the key), and Firestore's own sort ends with
    `__name__` by Firestore's rule (Standard edition: "If an order on `__name__` is not
    specified, it is appended by default", in the direction of the last order; the Enterprise
    edition promises no stable order, which is the document driver's to close).
  - Groups (`aggregate`): the SQL stores end the order of an ordered window with the group keys
    the order does not name (`g0 ASC, ...`), which name a group as the key names a record. The
    document drivers sort groups by the given order alone (Couchbase, MongoDB): open in
    leyyo/document-mono.
  - Without an `orderBy`: a find promises no order and so no stable pages, with an `offset` or
    without, and no sort is added. Ordering such a query by the key was weighed and left out: it
    turns "any N that match" into a sort of every match (or, on PostgreSQL, into a walk of the
    primary key that filters, which is slow when few rows match), and on MySQL a sort carries
    the whole JSON value of each row, which is what ran file-mono's chunk links out of sort
    memory (2026-12-02) and why they are read without an order. A paged list gives an `orderBy`;
    a loop that removes what it reads asks for the first page again.
  - Declared indexes stay as they are declared: the layer appends no key to them, and changes no
    index that exists. Measured on the generated statement (`state = 'x'` ordered by `n`,
    `LIMIT 20 OFFSET 40`, index `(state, n)`, 2026-12-23), with and without the key term:
    PostgreSQL 16.15 (200 000 rows, 20 000 matching) takes the index for the condition (bitmap
    scan) and sorts with a top-N heapsort in both, 16 ms each, because the order is
    `ASC NULLS FIRST` over the JSON value and the index is not; MySQL 8.4.13 (100 000 rows) scans
    the table and sorts in both (42 and 44 ms); SQL Server 2025 (10 000 rows) scans the clustered
    index and sorts (TopN Sort) in both, 482 logical reads each. So no declared index served the
    order before, on any of the three, and the key costs one more column in a sort that ran
    anyway. Where an index would serve it: InnoDB and SQL Server (a clustered primary key) carry
    the key in every secondary index, SQLite's tables are `WITHOUT ROWID` and do too; PostgreSQL
    and Oracle do not, and PostgreSQL 13 and later sort only the ties (incremental sort). Oracle
    and SQLite were not measured. An index that serves the order of a paged list is a matter of
    the order expressions matching the index expressions first (open, for leyyo/record-mono).

## Tests

- Vitest; tests live in each package's `test/` folder as `*.test.ts`. Every test name starts with its
  id, `[record-t12] ...`, taken with `leyyo id record N --kind t` (the org's `docs/ids.json`); a
  `describe` title carries none. Tests assert with `node:assert` and `testMatch` of
  `@leyyo/core/testing`.
- Test runs are quiet: test workers write nothing to stdout (`vitest.setup.ts`).
- The record stores pass the shared tests of `@leyyo/record-testing` (`recordStoreSuite`, `recordCollectionSuite`): the
  memory store always, each adapter on a real server when its keys are set, in a place of its own
  that is removed at the end. The keys are those of the root drivers' configs (the leyyo `dsr.7.1`
  rule); a SQL server is `SQL_{DRIVER}_HOST` with `_PORT`, `_DATABASE`, `_USER` and `_PASSWORD`.
  The server tests of `workspaces/base` (`test/servers.test.ts`) run the record collections on every
  server whose keys are set (CouchDB's run in `workspaces/couchdb`, which keeps the driver out of
  the base's dev dependencies). SQLite needs no server: the tests of `workspaces/sqlite` run the
  shared suites every time, each on a database in memory of its own (`isSerialized` of the suite's
  target skips the one test of writes others make during a transaction, which one connection cannot
  have):

  | Keys                                                                | Store                  | Place of a run                                        |
  | ------------------------------------------------------------------- | ---------------------- | ----------------------------------------------------- |
  | `DOCUMENT_COUCHBASE_URL`, `_USERNAME`, `_PASSWORD`                  | Couchbase              | a scope in `DOCUMENT_COUCHBASE_BUCKET` (`leyyo_test`) |
  | `DOCUMENT_MONGODB_URL` (a replica set), `DOCUMENT_MONGODB_DATABASE` | MongoDB                | a database `leyyo_test_…`                             |
  | `SQL_POSTGRES_HOST`, ...                                            | PostgreSQL             | a schema                                              |
  | `SQL_MYSQL_HOST`, ... (a user that may create databases)            | MySQL                  | a database                                            |
  | `SQL_MSSQL_HOST`, ...                                               | SQL Server 2025        | a schema                                              |
  | `SQL_ORACLE_HOST`, ... (a user that may create users, e.g. SYSTEM)  | Oracle 21c and later   | a schema (a user without a password)                  |
  | `FIRESTORE_EMULATOR_HOST`                                           | the Firestore emulator | a project id                                          |
  | `DOCUMENT_DYNAMODB_ENDPOINT`                                        | DynamoDB Local         | a table prefix                                        |
  | `DOCUMENT_COSMOS_ENDPOINT`, `_KEY`, `_DATABASE`                     | Cosmos DB              | a container in `leyyo_test`                           |
  | `DOCUMENT_COUCHDB_URL`, `_USERNAME`, `_PASSWORD`                    | CouchDB                | a database `leyyo_test_…`                             |

  The local servers are the containers of the leyyo catalog (`test-containers/README.md` of
  leyyo/docker-compose; start one with
  `docker compose -f ~/projects/leyyo/docker-compose/test-containers/compose.yaml --profile <name> up -d`),
  whose Env blocks give the variables: `ly-couchbase`, `ly-mongo`, `ly-postgres`, `ly-mysql` (as
  root: it creates databases), `ly-mssql` (SQL Server 2025, limited to 2 GB of memory, or Docker
  kills it), `ly-oracle` (as SYSTEM: it creates a user per run), `ly-firestore-emulator`,
  `ly-dynamodb`, `ly-cosmos` (it does not check the key) and `ly-couchdb`. SQL Server runs emulated on Apple
  silicon, so the server tests of `workspaces/base` need `--no-file-parallelism` on it.

- A run against the real servers is recorded in `docs/real-runs.json`: every suite gated on a
  server's keys says what it runs against (`vitestKit.useRealRun(...)` of `@leyyo/test/vitest`,
  first in its `describe`). Record with a full run, the server keys set and `LEYYO_REAL_RUNS=1`
  (`LEYYO_REAL_RUNS=1 npm test`), never with a filter (`-t`, one file): the line counts the tests
  that ran. Without the switch nothing is written.

- The local Couchbase is shared with other projects: only `leyyo_test`, never `infra` or
  `infra_test`. In `workspaces/base` the drivers are dev dependencies of the tests only; its
  `src` never imports them.

## Before committing

`npm run check` must pass. Packages version on their own: every commit raises the version of
each package it changes and leaves the others as they are. Stage the files (`git add`), then
`leyyo commit "<message>"` raises the build number of the changed packages when needed
(`leyyo bump minor -w <workspace>` and the like for a bigger step). The pre-commit hook
(`leyyo guard`) refuses a commit that leaves a changed package at its version in `HEAD` or moves
the version of a package that did not change.
