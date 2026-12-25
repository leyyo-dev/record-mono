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

                    ░██
                    ░██
 ░███████  ░████████░██
░██       ░██    ░██░██
 ░███████ ░██    ░██░██
       ░██░██   ░███░██
 ░███████  ░█████░██░██
                 ░██
                 ░██
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 record
🟩 sql
🟩 stable

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

Stability: stable — follows semantic versioning from 1.0.

# @leyyo/record-sql

The shared part of the record stores on SQL databases: `SqlRecordStore` keeps the records of
`@leyyo/record`'s repositories in a database of `@leyyo/sql`, one table per collection,
`(key, value <json>, cas)`, with no typed columns per field. Applications use the adapter of their
database, not this package:

| Database   | Adapter                  | Database package      | JSON column  |
| ---------- | ------------------------ | --------------------- | ------------ |
| PostgreSQL | `@leyyo/record-postgres` | `@leyyo/sql-postgres` | `jsonb`      |
| MySQL      | `@leyyo/record-mysql`    | `@leyyo/sql-mysql`    | `JSON`       |
| MSSQL      | `@leyyo/record-mssql`    | `@leyyo/sql-mssql`    | `json`, 2025 |
| Oracle     | `@leyyo/record-oracle`   | `@leyyo/sql-oracle`   | `JSON`, 21c+ |

- Every condition, order and group runs in SQL on the database's JSON functions; nothing is parsed or
  filtered in the process. A dialect (`SqlDialect`, `SqlBuilder`) writes what differs: the
  meaning of each operator (its type guard, its negation) is one switch of `SqlBuilder.compare`;
  a dialect gives the JSON expressions it is built of.
- A query with `select` builds the cut record in SQL (`SqlBuilder.select`), so only the selected
  paths cross the network: `jsonb_build_object` on PostgreSQL, `JSON_OBJECT` on MySQL and Oracle,
  JSON text from the `OPENJSON` joins on SQL Server.
- An ordered find is one `SELECT ... ORDER BY`. A dialect whose database holds whole rows in a sort
  and fails on a big one gives `deferred` (the same find as two steps of one statement: the keys
  sorted in a derived table, the rows joined to it) and `isSortOverflow` (the error that asks for
  it); the store sends the plain statement first and the second only after that error, and
  remembers the shape of the read (`DeferredReads`, `SqlRecordStore.deferring`: the table, the
  conditions and the order) so its next pages go in two steps at once, until 64 reads later or
  an index made on the table. MySQL has both; the other dialects leave them out (record-t83,
  record-t89).
- The key column ends every order in the direction of its last path
  (`storeMatcher.keyDirection`), so a descending order is an index of the paths read backward.
  A page by `after` is `SqlBuilder.after`; after a value of a descending first path it is two
  statements (`SqlBuilder.isSplit`: the rows that have the field, bounded by the place, then
  the rows without it when the first came short), in every dialect (record-t88).
- Writes are guarded by the `cas` column; upserts, patches and counters read the row locked in a
  transaction of `@leyyo/sql` (`SqlBase.transaction`), so they keep the limits of its connection
  (`pool.acquireTimeoutMs`, `statementTimeoutMs`) and join a transaction of the same database the caller has open, as
  the single-statement writes do. The errors of the
  database (its statements, BEGIN, COMMIT) come out as errors of `@leyyo/record`; an error of the
  work's own comes out as it was thrown (`SqlRecordStore.transact`). A deadlock or a
  serialization failure (`SqlDeadlockError`) comes out as `StoreAbortedError`, the database's
  error as its cause: the transaction was rolled back and may run again (record-t94). PostgreSQL answers a COMMIT
  of a failed transaction with ROLLBACK: that is a `SqlDatabaseError`, never a success (entity-t495).
- **Behaviour change (2026-12-25):** upserts, patches and claims inside an open transaction of the
  database (`@Transactional`, `database.transaction(...)`) are committed or rolled back with it
  (record-t112). Before, they ran on a second connection: they stayed after a rollback, and waited for a
  row the transaction itself held. On MySQL and Oracle such a write waited without a limit for a
  free connection or for the server (record-t113). A counter, a table and an index are written outside
  it, on a second connection of the pool (record-t123, record-t126; none free in time is
  `leyyo.record.sql.pool-too-small`, record-t134), and a collection with
  `shouldJoinTransaction: false` does everything outside (record-t125). Inside it a deadlock comes out
  as the `SqlDeadlockError` itself and nothing is tried again, so `transaction(work, { retries })`
  works (record-t121). See "Transactions" of `@leyyo/record`.
- `matches` runs a `*` `?` pattern as `LIKE`, the wildcards of `LIKE` in it escaped per dialect;
  only a regular expression (`/.../`) goes to the database's regular expressions.
- `.database(...)` takes the database by its name, a DI token or itself (`PooledRecordStore` of
  `@leyyo/record`; a database of another driver is `leyyo.record.store.wrong-connection`, and a
  database with `connectionScope: 'request'` is `leyyo.record.store.unsupported-scope`: the
  adapters run on a client for the process only);
  `.schema(...)` the schema of the tables. Tables (`ensureTable`) and indexes (`ensureIndex`) are created by a command, never on
  connect (entity-t754). Stores that create the same ones at once (pods that start together) all
  succeed: a creation that lost to another session, or was stopped as a deadlock, runs again, 5
  times at most (`SqlDialect.isCreateRace`, record-t95, record-t96); any other error is thrown at once.
